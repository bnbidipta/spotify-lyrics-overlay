# Overtone

<p align="center">
  <img src="neutralino-app/resources/icons/appIcon.png" width="128" height="128" alt="Overtone app icon" />
</p>

<p align="center">
  <a href="https://bnbidipta.github.io/spotify-lyrics-overlay/"><strong>Landing page »</strong></a>
</p>

<p align="center">
  <a href="https://github.com/bnbidipta/spotify-lyrics-overlay/releases"><img src="https://img.shields.io/github/v/release/bnbidipta/spotify-lyrics-overlay.svg" alt="Release" /></a>
  <img src="https://img.shields.io/badge/Download-~1.5_MB-success.svg" alt="Download about 1.5 MB" />
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License MIT" /></a>
</p>

**Overtone** floats synced lyrics for whatever you're playing on Spotify in a small, always-on-top window on your Windows desktop. It's built on **Neutralinojs** (the WebView2 already in Windows) plus a few small C# helpers, so the download is about 1.5 MB.

<p align="center">
  <img src="docs/preview.png" width="450" alt="Overtone overlay showing synced lyrics" />
</p>

## Features

**Lyrics**
- Synced lyrics that follow the song line by line, with word-by-word highlighting.
- Five lyric styles:
  - **Classic:** a scrolling list.
  - **Minimal:** one big line.
  - **Kinetic:** words spring in one by one.
  - **Fisheye:** only the word being sung, magnified. Optionally each word lands at a random spot.
  - **Typewriter:** the current line types out letter by letter.
- Lyrics are fetched from four sources, in an order you choose: Lrclib, NetEase, Lyrics.ovh and Musixmatch (Musixmatch is off by default). If nothing is found, you can search by hand or paste your own `.lrc` file.
- English translation of lyrics. Hindi lyrics also get a Roman-letter version.
- Sync tuning:
  - Nudge the lyrics earlier or later with `[` and `]`; `\` resets.
  - A sync offset slider sets the default for all songs.
  - Each song remembers its own offset.
- The last 50 songs' lyrics are kept locally, so replays load instantly.

**Player**
- Hover the window to show the cover, a progress bar, previous / play-pause / next, and a like button that adds the song to your Liked Songs. Click any lyric line to jump there.
- Without logging in, Overtone follows the Spotify app on this PC through Windows media controls.
- Log in with Spotify to also follow playback on your phone and other devices, and to use the like button. The login needs no client secret (PKCE).

**Look**
- Dark, AMOLED, light and transparent themes.
- Adjustable opacity and blur.
- Four fonts: Segoe UI, Inter, Sora and Poppins.
- Font size, plus a size multiplier for the current line.
- Album cover background: a soft wash of the current cover behind the lyrics.
- Album colour accents: the highlight colour follows the cover.
- Beat-synced edge glow, which pulses with the music playing on your PC.

**Window**
- Drag it by the top bar and resize it from the corner.
- Pin it on top, or lock it so clicks pass through to the windows underneath.
- It remembers its position on each monitor.
- Optional: start with Windows, open and close together with Spotify, and keep the screen awake while music plays.
- **Streamer mode:** an OBS browser source at `http://127.0.0.1:5001/overlay` that updates live.

## Quick start

1. Download the installer or the `.zip` from [Releases](https://github.com/bnbidipta/spotify-lyrics-overlay/releases).
2. Open **Overtone** and play a song in Spotify.
3. Optional: in **Settings → Spotify account**, click **Login with Spotify** to follow your phone and other devices, and to enable the like button.

Settings, the lyrics cache and your login live in `%APPDATA%\Overtone`. Your Spotify login is encrypted for your Windows account with Windows' built-in data protection (DPAPI). Close the window, or choose **Quit** from the tray icon, to exit completely.

## How it works

| Part | What it does |
|---|---|
| `resources/` (HTML, CSS, `js/main.js`) | The overlay window: UI, lyric styles, sync, settings |
| `media_agent.cs` | Reads what Spotify is playing from Windows media controls, runs play/pause/next instantly, captures audio for the beat glow, and keeps the screen awake |
| `fetch_lyrics.cs` | Queries the lyric sources in parallel and returns the first good synced match |
| `auth_listener.cs` | Receives the Spotify login callback on `127.0.0.1` |
| `secure_store.cs` | Encrypts and decrypts the saved login with DPAPI |
| `window_utils.cs` | Click-through, start with Windows, display list |
| `spotify_watcher.cs` | Opens and closes Overtone with Spotify |
| `obs_server.cs` | Serves the OBS overlay and pushes updates over WebSocket |

## Building

You need:
- Node.js
- the [WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (preinstalled on Windows 10/11)
- the .NET Framework `csc.exe` (ships with Windows)
- optionally [Inno Setup 6](https://jrsoftware.org/isinfo.php), for the installer

```powershell
cd neutralino-app; npm install; npx @neutralinojs/neu update; cd ..
./build.ps1          # app + C# helpers + zip (+ installer if Inno Setup is installed)
```

CI (`.github/workflows/build.yml`) runs the same `build.ps1` on every push to `main` and every version tag. `build_and_push.ps1` builds, then commits, tags and pushes a release.

```
├── neutralino-app/
│   ├── resources/            # index.html, styles.css, js/main.js, icons/
│   ├── neutralino.config.json
│   ├── media_agent.cs        # now playing, controls, beat capture, keep awake
│   ├── fetch_lyrics.cs       # multi-source lyrics fetcher
│   ├── auth_listener.cs      # Spotify login callback listener
│   ├── secure_store.cs       # DPAPI login storage
│   ├── window_utils.cs       # click-through, autostart, displays
│   ├── spotify_watcher.cs    # open/close with Spotify
│   └── obs_server.cs         # OBS overlay server
├── docs/                     # landing page (GitHub Pages)
├── build.ps1                 # build + package
├── build_and_push.ps1        # build + release
└── installer.iss             # Inno Setup installer
```

## Roadmap

- Finish polishing features and design in the current app.
- Then rebuild natively in C# with **WinUI 3** and **Win2D**, for lower memory use, real Windows acrylic translucency and GPU-drawn lyric animations. The C# helpers carry over.

## Disclaimer

Overtone is not affiliated with, endorsed by, or sponsored by Spotify. Lyrics come from third-party services (Lrclib, NetEase, Lyrics.ovh and optionally Musixmatch) and are subject to their terms.

## License

[MIT](LICENSE.txt)
