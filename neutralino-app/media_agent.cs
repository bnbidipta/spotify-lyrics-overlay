// Overtone media agent: long-running helper started by Overtone (os.spawnProcess).
//  - stdout: one JSON object per line
//      {"type":"state", ...}  now-playing of the Spotify desktop app via Windows media controls (no login)
//      {"type":"level","v":0.42,"beat":1}  system-audio loudness (+ beat flag) while beat capture is on
//  - stdin: commands, one per line: play | pause | toggle | next | prev | seek <ms> | beat on|off | awake on|off | refresh
//  - exits when the parent (Overtone) exits (-ParentPid) or stdin closes.
// Built with the stock .NET Framework csc against the WinRT metadata shipped in C:\Windows\System32\WinMetadata.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Windows.Foundation;
using Windows.Media.Control;
using Windows.Storage.Streams;

class MediaAgent {
    static readonly object OutLock = new object();
    static GlobalSystemMediaTransportControlsSessionManager manager;
    static volatile bool beatOn = false;
    static volatile bool awakeWanted = false;
    static volatile bool refreshWanted = false;
    // Commands wake the loop at once; after one, poll fast for a moment so the new state shows immediately
    static readonly AutoResetEvent Wake = new AutoResetEvent(false);
    static DateTime fastUntil = DateTime.MinValue; // "refresh": resend full state incl. cover on the next tick
    // Players whose Windows media session Overtone follows (matched against SourceAppUserModelId). Widen here to support more.
    static readonly string[] AllowedApps = { "Spotify" };
    static readonly System.Collections.Concurrent.ConcurrentQueue<string> Commands = new System.Collections.Concurrent.ConcurrentQueue<string>();

    static void Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        Console.InputEncoding = new UTF8Encoding(false);
        int parentPid = 0;
        for (int i = 0; i < args.Length; i++)
            if (args[i] == "-ParentPid" && i + 1 < args.Length) int.TryParse(args[i + 1], out parentPid);

        if (parentPid > 0) {
            new Thread(() => {
                try { Process.GetProcessById(parentPid).WaitForExit(); } catch { }
                Environment.Exit(0);
            }) { IsBackground = true }.Start();
        }

        // stdin reader: queue commands for the main loop (WinRT calls stay on one thread)
        new Thread(() => {
            try {
                string line;
                while ((line = Console.ReadLine()) != null) { Commands.Enqueue(line.Trim().TrimStart((char)0xFEFF)); Wake.Set(); } // writers may prepend a UTF-8 BOM
            } catch { }
            Environment.Exit(0); // stdin closed: Overtone is gone
        }) { IsBackground = true }.Start();

        new Thread(BeatLoop) { IsBackground = true }.Start();

        try { manager = Await(GlobalSystemMediaTransportControlsSessionManager.RequestAsync()); }
        catch (Exception ex) { Emit("{\"type\":\"error\",\"message\":" + Json(ex.Message) + "}"); return; }
        Emit("{\"type\":\"ready\"}");

        string lastKey = null, lastArtKey = null, lastArtData = null;
        bool artPending = false;
        DateTime artDeadline = DateTime.MinValue, nextArtTry = DateTime.MinValue;
        bool lastAwake = false;
        DateTime lastHeartbeat = DateTime.MinValue;

        while (true) {
            string cmd;
            while (Commands.TryDequeue(out cmd)) HandleCommand(cmd);
            if (refreshWanted) { refreshWanted = false; lastKey = null; lastArtKey = null; lastArtData = null; }

            bool awakeNow = false;
            try {
                var s = PickSession();
                if (s == null) {
                    if (lastKey != "none") { Emit("{\"type\":\"state\",\"active\":false}"); lastKey = "none"; lastArtKey = null; }
                } else {
                    var props = Await(s.TryGetMediaPropertiesAsync());
                    var tl = s.GetTimelineProperties();
                    var pb = s.GetPlaybackInfo();
                    bool playing = pb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
                    awakeNow = playing;

                    // Extrapolate position from the player's last timeline update
                    double pos = tl.Position.TotalMilliseconds;
                    if (playing) pos += (DateTimeOffset.Now - tl.LastUpdatedTime).TotalMilliseconds;
                    double dur = (tl.EndTime - tl.StartTime).TotalMilliseconds;
                    if (dur > 0 && pos > dur) pos = dur;
                    if (pos < 0) pos = 0;

                    string title = props.Title ?? "", artist = props.Artist ?? "", album = props.AlbumTitle ?? "";
                    string trackKey = s.SourceAppUserModelId + "|" + title + "|" + artist;
                    string key = trackKey + "|" + playing + "|" + Math.Round(tl.Position.TotalMilliseconds) + "|" + tl.LastUpdatedTime.Ticks;
                    bool heartbeat = (DateTime.UtcNow - lastHeartbeat).TotalSeconds >= 5;

                    // Spotify publishes the new cover a moment after the new title, so retry for up to 5s
                    // until the thumbnail differs from the previous track's (or time runs out).
                    DateTime now = DateTime.UtcNow;
                    if (trackKey != lastArtKey) { lastArtKey = trackKey; artPending = true; artDeadline = now.AddSeconds(5); nextArtTry = now; }
                    string art = null;
                    if (artPending && now >= nextArtTry) {
                        nextArtTry = now.AddMilliseconds(500);
                        string a = ReadThumbnail(props);
                        if ((a != null && a != lastArtData) || now >= artDeadline) {
                            art = a ?? "";
                            if (a != null) lastArtData = a;
                            artPending = false;
                        }
                    }

                    if (key != lastKey || heartbeat || art != null) {
                        var sb = new StringBuilder();
                        sb.Append("{\"type\":\"state\",\"active\":true");
                        sb.Append(",\"app\":").Append(Json(s.SourceAppUserModelId));
                        sb.Append(",\"title\":").Append(Json(title));
                        sb.Append(",\"artist\":").Append(Json(artist));
                        sb.Append(",\"album\":").Append(Json(album));
                        sb.Append(",\"playing\":").Append(playing ? "true" : "false");
                        sb.Append(",\"positionMs\":").Append(Math.Round(pos));
                        sb.Append(",\"durationMs\":").Append(Math.Round(Math.Max(0, dur)));
                        sb.Append(",\"canSeek\":").Append(pb.Controls.IsPlaybackPositionEnabled ? "true" : "false");
                        if (art != null) sb.Append(",\"art\":").Append(Json(art));
                        sb.Append("}");
                        Emit(sb.ToString());
                        lastKey = key;
                        lastHeartbeat = DateTime.UtcNow;
                    }
                }
            } catch { /* session vanished mid-read; retry next tick */ }

            // Keep the display awake only while music plays and the user asked for it
            bool wantAwake = awakeWanted && awakeNow;
            if (wantAwake != lastAwake) {
                SetThreadExecutionState(wantAwake ? (ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED) : ES_CONTINUOUS);
                lastAwake = wantAwake;
            }

            Wake.WaitOne(DateTime.UtcNow < fastUntil ? 40 : 250);
        }
    }

    static bool Allowed(GlobalSystemMediaTransportControlsSession s) {
        string id = s.SourceAppUserModelId ?? "";
        foreach (string app in AllowedApps) if (id.IndexOf(app, StringComparison.OrdinalIgnoreCase) >= 0) return true;
        return false;
    }

    // Among allowed players, prefer one that is actually playing; else the first one open (paused).
    static GlobalSystemMediaTransportControlsSession PickSession() {
        GlobalSystemMediaTransportControlsSession paused = null;
        foreach (var s in manager.GetSessions()) {
            try {
                if (!Allowed(s)) continue;
                if (s.GetPlaybackInfo().PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing) return s;
                if (paused == null) paused = s;
            } catch { }
        }
        return paused;
    }

    static void HandleCommand(string cmd) {
        if (string.IsNullOrEmpty(cmd)) return;
        string[] p = cmd.Split(' ');
        switch (p[0]) {
            case "beat": beatOn = p.Length > 1 && p[1] == "on"; return;
            case "awake": awakeWanted = p.Length > 1 && p[1] == "on"; return;
            case "refresh": refreshWanted = true; return;
        }
        bool ok = false;
        string app = null;
        fastUntil = DateTime.UtcNow.AddSeconds(2);
        try {
            var s = PickSession();
            if (s != null) {
                app = s.SourceAppUserModelId;
                switch (p[0]) {
                    case "play": ok = Await(s.TryPlayAsync()); break;
                    case "pause": ok = Await(s.TryPauseAsync()); break;
                    case "toggle": ok = Await(s.TryTogglePlayPauseAsync()); break;
                    case "next": ok = Await(s.TrySkipNextAsync()); break;
                    case "prev": ok = Await(s.TrySkipPreviousAsync()); break;
                    case "seek":
                        long ms;
                        if (p.Length > 1 && long.TryParse(p[1], out ms))
                            ok = Await(s.TryChangePlaybackPositionAsync(TimeSpan.FromMilliseconds(ms).Ticks));
                        break;
                }
            }
        } catch { }
        Emit("{\"type\":\"ack\",\"cmd\":" + Json(p[0]) + ",\"ok\":" + (ok ? "true" : "false") + ",\"app\":" + Json(app) + "}");
    }

    static string ReadThumbnail(GlobalSystemMediaTransportControlsSessionMediaProperties props) {
        try {
            if (props.Thumbnail == null) return null;
            var stream = Await(props.Thumbnail.OpenReadAsync());
            if (stream.Size == 0 || stream.Size > 4 * 1024 * 1024) return null;
            var reader = new DataReader(stream);
            uint n = Await(reader.LoadAsync((uint)stream.Size));
            byte[] bytes = new byte[n];
            reader.ReadBytes(bytes);
            string type = string.IsNullOrEmpty(stream.ContentType) ? "image/png" : stream.ContentType;
            return "data:" + type + ";base64," + Convert.ToBase64String(bytes);
        } catch { return null; }
    }

    // WinRT async without System.Runtime.WindowsRuntime (that bridge needs the SDK's unified Windows.winmd)
    static T Await<T>(IAsyncOperation<T> op) {
        while (op.Status == AsyncStatus.Started) Thread.Sleep(2);
        if (op.Status != AsyncStatus.Completed) throw new Exception("WinRT async " + op.Status);
        return op.GetResults();
    }

    static void Emit(string line) {
        lock (OutLock) { Console.Out.Write(line + "\n"); Console.Out.Flush(); }
    }

    static string Json(string s) {
        if (s == null) return "null";
        var sb = new StringBuilder("\"");
        foreach (char c in s) {
            switch (c) {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.Append('"').ToString();
    }

    // ---------------- Beat detection: WASAPI loopback of the default output device ----------------
    // Reads what the PC is already playing (no microphone, nothing stored). Runs only while beat capture is on.
    static void BeatLoop() {
        while (true) {
            if (!beatOn) { Thread.Sleep(200); continue; }
            try { CaptureUntilOff(); } catch { Thread.Sleep(2000); } // device change / error: retry
        }
    }

    static void CaptureUntilOff() {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice device;
        Check(enumerator.GetDefaultAudioEndpoint(0 /*eRender*/, 1 /*eMultimedia*/, out device));
        object clientObj;
        Guid iidAudioClient = typeof(IAudioClient).GUID;
        Check(device.Activate(ref iidAudioClient, 0x17 /*CLSCTX_ALL*/, IntPtr.Zero, out clientObj));
        var client = (IAudioClient)clientObj;

        IntPtr fmtPtr;
        Check(client.GetMixFormat(out fmtPtr));
        try {
            ushort tag = (ushort)Marshal.ReadInt16(fmtPtr, 0);
            int channels = Marshal.ReadInt16(fmtPtr, 2);
            int sampleRate = Marshal.ReadInt32(fmtPtr, 4);
            int bits = Marshal.ReadInt16(fmtPtr, 14);
            bool isFloat = tag == 3 || (tag == 0xFFFE && bits == 32); // extensible mix formats are float32 in practice

            Check(client.Initialize(0 /*shared*/, 0x00020000 /*AUDCLNT_STREAMFLAGS_LOOPBACK*/, 2000000 /*200ms*/, 0, fmtPtr, IntPtr.Zero));
            object capObj;
            Guid iidCapture = typeof(IAudioCaptureClient).GUID;
            Check(client.GetService(ref iidCapture, out capObj));
            var capture = (IAudioCaptureClient)capObj;
            Check(client.Start());

            try {
                // Energy in ~23ms windows, low-passed to favour kick/bass; beat = spike above the ~1s average.
                int window = Math.Max(256, sampleRate / 43);
                double acc = 0, lp = 0, alpha = 1 - Math.Exp(-2 * Math.PI * 150.0 / sampleRate);
                int count = 0;
                var history = new double[43];
                int hIdx = 0, hFill = 0;
                double peak = 1e-6;
                DateTime lastBeat = DateTime.MinValue, lastEmit = DateTime.MinValue;
                float[] fbuf = new float[4096];
                short[] sbuf = new short[4096];

                while (beatOn) {
                    uint packet;
                    Check(capture.GetNextPacketSize(out packet));
                    if (packet == 0) {
                        Thread.Sleep(10);
                        if ((DateTime.UtcNow - lastEmit).TotalMilliseconds > 500) { Emit("{\"type\":\"level\",\"v\":0,\"beat\":0}"); lastEmit = DateTime.UtcNow; }
                        continue;
                    }
                    while (packet > 0) {
                        IntPtr data; uint frames; uint flags; ulong devPos, qpc;
                        Check(capture.GetBuffer(out data, out frames, out flags, out devPos, out qpc));
                        bool silent = (flags & 0x2) != 0;
                        int samples = (int)frames * channels;
                        if (!silent) {
                            if (isFloat) { if (fbuf.Length < samples) fbuf = new float[samples]; Marshal.Copy(data, fbuf, 0, samples); }
                            else { if (sbuf.Length < samples) sbuf = new short[samples]; Marshal.Copy(data, sbuf, 0, samples); }
                        }
                        for (int f = 0; f < frames; f++) {
                            double mono = 0;
                            if (!silent) {
                                for (int c = 0; c < channels; c++) {
                                    int idx = f * channels + c;
                                    mono += isFloat ? fbuf[idx] : sbuf[idx] / 32768.0;
                                }
                                mono /= channels;
                            }
                            lp += alpha * (mono - lp);
                            acc += lp * lp;
                            if (++count >= window) {
                                double energy = acc / count;
                                acc = 0; count = 0;
                                double avg = 0;
                                int n = Math.Max(1, hFill);
                                for (int i = 0; i < n; i++) avg += history[i];
                                avg /= n;
                                history[hIdx] = energy; hIdx = (hIdx + 1) % history.Length; if (hFill < history.Length) hFill++;

                                peak = Math.Max(energy, peak * 0.995); // slowly decaying normaliser
                                double level = Math.Min(1.0, Math.Sqrt(energy / peak));
                                bool beat = hFill > 10 && energy > avg * 1.45 && energy > 1e-5
                                            && (DateTime.UtcNow - lastBeat).TotalMilliseconds > 280;
                                if (beat) lastBeat = DateTime.UtcNow;
                                if (beat || (DateTime.UtcNow - lastEmit).TotalMilliseconds >= 50) {
                                    Emit("{\"type\":\"level\",\"v\":" + level.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) + ",\"beat\":" + (beat ? 1 : 0) + "}");
                                    lastEmit = DateTime.UtcNow;
                                }
                            }
                        }
                        Check(capture.ReleaseBuffer(frames));
                        Check(capture.GetNextPacketSize(out packet));
                    }
                }
            } finally {
                client.Stop();
            }
        } finally {
            Marshal.FreeCoTaskMem(fmtPtr);
        }
    }

    static void Check(int hr) { if (hr < 0) Marshal.ThrowExceptionForHR(hr); }

    const uint ES_CONTINUOUS = 0x80000000, ES_SYSTEM_REQUIRED = 0x00000001, ES_DISPLAY_REQUIRED = 0x00000002;
    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient {
        int Initialize(int shareMode, int streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
        int GetBufferSize(out uint frames);
        int GetStreamLatency(out long latency);
        int GetCurrentPadding(out uint padding);
        int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
        int GetMixFormat(out IntPtr format);
        int GetDevicePeriod(out long defaultPeriod, out long minPeriod);
        int Start();
        int Stop();
        int Reset();
        int SetEventHandle(IntPtr handle);
        int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient {
        int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        int ReleaseBuffer(uint frames);
        int GetNextPacketSize(out uint frames);
    }
}
