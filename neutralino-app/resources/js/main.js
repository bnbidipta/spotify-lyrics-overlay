// Global error boundary logging to neutralinojs.log
window.onerror = function (message, source, lineno, colno, error) {
    const safeMsg = String(message).substring(0, 500);
    try { Neutralino.debug.log(`JS Error: ${safeMsg} at ${source}:${lineno}:${colno}`, 'ERROR'); } catch(e) {}
    return true; // Prevent noisy uncaught trace in DevTools console
};
window.onunhandledrejection = function (event) {
    const reason = String(event.reason && event.reason.message ? event.reason.message : event.reason).substring(0, 500);
    try { Neutralino.debug.log(`JS Unhandled: ${reason}`, 'ERROR'); } catch(e) {}
    if (event.preventDefault) event.preventDefault();
};

// Network connection awareness
window.addEventListener('offline', () => {
    showToast('Network offline — waiting for connection');
});
window.addEventListener('online', () => {
    showToast('Network reconnected');
    pollPlaybackStatusOnce();
});

const BUILTIN_DEFAULT_SPOTIFY_CLIENT_ID = 'ca6cf029ccd648068df4e49165bb139b';

let accessToken = null;
let playbackPollInterval = null;
let lastTrackId = null;
let spotifyClientId = BUILTIN_DEFAULT_SPOTIFY_CLIENT_ID;

// Playback and Synced Lyrics state
let parsedLyrics = [];
let progressMsLastPoll = 0;
let timestampLastPoll = 0;
let isPlaying = false;
let animationFrameId = null;
let lastActiveIndex = -1;

const authSection = document.getElementById('auth-section');
const lyricsSection = document.getElementById('lyrics-section');
const lyricsTextEl = document.getElementById('lyrics-text');
const loginBtn = document.getElementById('login-btn');
const closeBtn = document.getElementById('close-btn');

// Window controls
const pinBtn = document.getElementById('pin-btn');
const lockBtn = document.getElementById('lock-btn');
const settingsBtn = document.getElementById('settings-btn');
const settingsPanel = document.getElementById('settings-panel');
const opacitySlider = document.getElementById('opacity-slider');
const opacityVal = document.getElementById('opacity-val');
const blurSlider = document.getElementById('blur-slider');
const blurVal = document.getElementById('blur-val');
const lyricsContainer = document.getElementById('lyrics-container');

// Update elements
const updateBanner = document.getElementById('update-banner');
const updateLinkBtn = document.getElementById('update-link-btn');
const updateCloseBtn = document.getElementById('update-close-btn');

let isAlwaysOnTop = true;
let isClickThrough = false;

// Premium integrations
let trackDurationMs = 0;
let isTranslationActive = false;
let currentLikedTrackId = null;
let isCurrentTrackLiked = false;

// Manual search fallback
let lastSearchTrackName = '';
let lastSearchArtistName = '';
const manualSearchPanel = document.getElementById('manual-search-panel');
const manualSearchInput = document.getElementById('manual-search-input');
const manualSearchBtn = document.getElementById('manual-search-btn');
const pasteLrcBtn = document.getElementById('paste-lrc-btn');
const lrcPasteArea = document.getElementById('lrc-paste-area');
const lrcPasteActions = document.getElementById('lrc-paste-actions');
const lrcApplyBtn = document.getElementById('lrc-apply-btn');
const lrcCancelBtn = document.getElementById('lrc-cancel-btn');

Neutralino.init();
// Drag from anywhere on the top bar (except its buttons) or the song title, not just the thin handle
Neutralino.window.setDraggableRegion('top-window-bar', { exclude: ['nudge-controls', 'window-controls'] }).catch(() => {});
Neutralino.window.setDraggableRegion('track-meta').catch(() => {});

closeBtn.addEventListener('mousedown', (e) => e.stopPropagation());
loginBtn.addEventListener('mousedown', (e) => e.stopPropagation());
if (updateBanner) updateBanner.addEventListener('mousedown', (e) => e.stopPropagation());
if (pinBtn) pinBtn.addEventListener('mousedown', (e) => e.stopPropagation());
if (lockBtn) lockBtn.addEventListener('mousedown', (e) => e.stopPropagation());
if (settingsBtn) settingsBtn.addEventListener('mousedown', (e) => e.stopPropagation());
if (settingsPanel) settingsPanel.addEventListener('mousedown', (e) => e.stopPropagation());
if (manualSearchPanel) manualSearchPanel.addEventListener('mousedown', (e) => e.stopPropagation());

let currentConfig = {
    window_width: 600,
    window_height: 400,
    window_x: 100,
    window_y: 100,
    always_on_top: true,
    window_opacity: 80,
    window_blur: 12,
    font_size: 10,
    font_family: "Inter",
    line_scale: 1.0,
    sync_offset: 0,
    theme: "dark",
    ambient_glow: true,
    provider_order: ["lrclib", "netease", "lyricsovh"],
    song_offsets: {},
    streamer_mode: false,
    lyric_style: "classic",
    album_colors: true,
    beat_glow: true,
    glow_strength: 70,
    backdrop_strength: 70,
    keep_awake: false
};

// Per-user data folder (%APPDATA%\Overtone); set in initDataDir() before any config/cache I/O
let DATA_DIR = '.';
const dataPath = (name) => `${DATA_DIR}/${name}`;

async function initDataDir() {
    try {
        const appData = await Neutralino.os.getPath('data');
        DATA_DIR = `${appData}/Overtone`;
        try { await Neutralino.filesystem.createDirectory(DATA_DIR); } catch (e) {}
        // One-time migration from "Spotify Lyrics Overlay" (old %APPDATA% folder + old working-dir files)
        try { await Neutralino.filesystem.getStats(dataPath('config.json')); return; } catch (e) {}
        const oldDir = `${appData}/SpotifyLyricsOverlay`;
        for (const [from, name] of [
            [`${oldDir}/spotify_session.dat`, 'spotify_session.dat'],
            [`${oldDir}/musixmatch_token.txt`, 'musixmatch_token.txt'],
            [`${window.NL_PATH}/config.json`, 'config.json'],
            [`${window.NL_PATH}/lyrics_cache.json`, 'lyrics_cache.json'],
        ]) {
            try { await Neutralino.filesystem.copy(from, dataPath(name)); } catch (e) {}
        }
    } catch (e) {
        DATA_DIR = '.';
    }
}

let currentTrackName = '';
let currentArtistName = '';
let currentPrimaryArtist = '';
const EMPTY_TITLE = 'No music playing';
const EMPTY_HINT = 'Play a song in Spotify to see lyrics.';
const SYNC_LIMIT_MS = 2000; // the Settings slider and the top-bar nudge buttons share this range
let currentAlbumArtUrl = '';
let obsServerRunning = false;
let lastObsBroadcastMs = 0;

async function startObsServer() {
    if (obsServerRunning) return;
    try {
        // -ParentPid lets the server exit on its own if Overtone dies
        const command = `"${window.NL_PATH}/obs_server.exe" -Port 5001 -ParentPid ${window.NL_PID}`;
        Neutralino.os.execCommand(command, { background: true });
        obsServerRunning = true;
    } catch (e) {}
}

async function stopObsServer() {
    try {
        await Neutralino.os.execCommand('taskkill /IM obs_server.exe /F >nul 2>&1');
        obsServerRunning = false;
    } catch (e) {}
}

async function updateObsServerState() {
    if (!currentConfig.streamer_mode) return;
    
    const now = Date.now();
    if (now - lastObsBroadcastMs < 200) return;
    lastObsBroadcastMs = now;

    let prevText = '';
    let currentText = '';
    let nextText = '';

    if (parsedLyrics && parsedLyrics.length > 0) {
        if (lastActiveIndex >= 0 && lastActiveIndex < parsedLyrics.length) {
            currentText = parsedLyrics[lastActiveIndex].text || '';
            if (lastActiveIndex > 0) prevText = parsedLyrics[lastActiveIndex - 1].text || '';
            if (lastActiveIndex + 1 < parsedLyrics.length) nextText = parsedLyrics[lastActiveIndex + 1].text || '';
        } else if (parsedLyrics.length === 1) {
            currentText = parsedLyrics[0].text || '';
        }
    }

    const currentProgress = progressMsLastPoll + getEffectiveSyncOffset() + (isPlaying ? (Date.now() - timestampLastPoll) : 0);

    const payload = {
        trackName: currentTrackName || '',
        artistName: currentArtistName || '',
        albumArt: currentAlbumArtUrl || '',
        progressMs: Math.max(0, Math.round(currentProgress)),
        durationMs: trackDurationMs || 0,
        isPlaying: isPlaying,
        prevLine: prevText,
        currentLine: currentText,
        nextLine: nextText
    };

    try {
        await fetch('http://127.0.0.1:5001/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
    } catch (e) {}
}

async function loadConfig() {
    try {
        const content = await Neutralino.filesystem.readFile(dataPath('config.json'));
        if (content) {
            currentConfig = { ...currentConfig, ...JSON.parse(content.replace(/^\uFEFF/, '')) };
            delete currentConfig.telemetry;
            delete currentConfig.autostart;
            delete currentConfig.custom_client_id;
            if (!currentConfig.settings_rev) {
                if (currentConfig.line_scale === 1.2) currentConfig.line_scale = 1.0; // old default -> new default
                currentConfig.settings_rev = 2;
            }
            if (currentConfig.settings_rev < 3) {
                currentConfig.beat_glow = true;
                currentConfig.album_colors = true;
                currentConfig.settings_rev = 3;
            }
            if (currentConfig.settings_rev < 4) {
                // Fisheye was renamed Spotlight; its "Scatter words" option moved to Kinetic (on)
                if (currentConfig.lyric_style === 'fisheye') currentConfig.lyric_style = 'spotlight';
                delete currentConfig.fisheye_scatter;
                currentConfig.kinetic_scatter = true;
                currentConfig.settings_rev = 4;
            }
            isAlwaysOnTop = currentConfig.always_on_top;
        }
    } catch (e) {}
}

async function captureWindowBounds() {
    if (window.NL_MODE !== 'window') return;
    try {
        const size = await Neutralino.window.getSize();
        const pos = await Neutralino.window.getPosition();
        currentConfig.window_width = size.width;
        currentConfig.window_height = size.height;
        currentConfig.window_x = pos.x;
        currentConfig.window_y = pos.y;
    } catch (e) {}
}

async function saveConfig() {
    try {
        await captureWindowBounds();
        await Neutralino.filesystem.writeFile(dataPath('config.json'), JSON.stringify(currentConfig, null, 2));
    } catch (e) {}
}

let windowBoundsSaveTimer = null;
function queueWindowBoundsSave() {
    if (windowBoundsSaveTimer) clearTimeout(windowBoundsSaveTimer);
    windowBoundsSaveTimer = setTimeout(saveConfig, 500);
}

// The font size setting is the real on-screen size. (It used to be scaled down by window size: 22px showed as
// ~13px in a small window.) Text that wouldn't fit is shrunk per song by fitSongFontSize() instead.
function updateResponsiveFontSize() {
    document.documentElement.style.setProperty('--font-size', `${currentConfig.font_size || 10}px`);
    fitSongFontSize(); // the per-song size of one-line styles depends on this, so redo it now, not at the next song
}

function setupWindowBoundsListeners() {
    if (window.NL_MODE === 'window') {
        try {
            Neutralino.events.on('windowMove', () => queueWindowBoundsSave());
            Neutralino.events.on('windowResize', () => {
                updateResponsiveFontSize();
                queueWindowBoundsSave();
            });
        } catch (e) {}
    }
    window.addEventListener('resize', updateResponsiveFontSize);
}

async function restoreWindowGeometry() {
    try {
        if (window.NL_MODE === 'window') {
            const x = currentConfig.window_x !== undefined ? currentConfig.window_x : 100;
            const y = currentConfig.window_y !== undefined ? currentConfig.window_y : 100;
            const w = currentConfig.window_width || 600;
            const h = currentConfig.window_height || 400;

            let isValid = true;
            try {
                const cmd = `"${window.NL_PATH}/window_utils.exe" -Action validate-bounds -X ${x} -Y ${y} -Width ${w} -Height ${h}`;
                const res = await Neutralino.os.execCommand(cmd);
                if (res && res.stdOut) {
                    const data = JSON.parse(res.stdOut.trim());
                    if (data && data.valid === false) isValid = false;
                }
            } catch (e) {}

            await Neutralino.window.setSize({ width: w, height: h });
            if (isValid) {
                await Neutralino.window.move(x, y);
            } else {
                await Neutralino.window.center();
            }
            updateResponsiveFontSize();
        }
    } catch (e) {}
}

// X button, window close, and tray Quit all fully exit (stops helpers so nothing lingers in the tray)
let isExiting = false;
async function handleExit() {
    if (isExiting) return;
    isExiting = true;
    try { await saveConfig(); } catch (e) {}
    if (obsServerRunning) await stopObsServer();
    Neutralino.app.exit();
}
closeBtn.addEventListener('click', handleExit);
Neutralino.events.on('windowClose', handleExit);


// Opacity & Blur Slider Logic
function applyOpacity(val) {
    if (!lyricsContainer) return;
    lyricsContainer.style.opacity = val / 100;
    if (opacityVal) opacityVal.innerText = `${val}%`;
}

// Blur Logic
function applyBlur(val) {
    if (!lyricsContainer) return;
    lyricsContainer.style.backdropFilter = `blur(${val}px)`;
    lyricsContainer.style.webkitBackdropFilter = `blur(${val}px)`;
    if (blurVal) blurVal.innerText = `${val}px`;
}

if (opacitySlider) {
    opacitySlider.addEventListener('input', (e) => {
        currentConfig.window_opacity = parseInt(e.target.value, 10);
        applyOpacity(e.target.value);
    });
    opacitySlider.addEventListener('change', saveConfig);
}
if (blurSlider) {
    blurSlider.addEventListener('input', (e) => {
        currentConfig.window_blur = parseInt(e.target.value, 10);
        applyBlur(e.target.value);
    });
    blurSlider.addEventListener('change', saveConfig);
}

// Button controls UI updates & toggle handlers
function updatePinButton() {
    if (!pinBtn) return;
    if (isAlwaysOnTop) {
        pinBtn.classList.add('active');
        pinBtn.innerText = '📌';
        pinBtn.title = 'Unpin Window (Always on Top: ON)';
    } else {
        pinBtn.classList.remove('active');
        pinBtn.innerText = '📍';
        pinBtn.title = 'Pin Window (Always on Top: OFF)';
    }
}

function updateLockButton() {
    if (!lockBtn) return;
    if (isClickThrough) {
        lockBtn.classList.add('active');
        lockBtn.innerText = '🔒';
        lockBtn.title = 'Unlock Window (Click-Through: ON)';
    } else {
        lockBtn.classList.remove('active');
        lockBtn.innerText = '🔓';
        lockBtn.title = 'Lock Window (Click-Through: OFF)';
    }
}

async function enableClickThrough() {
    isClickThrough = true;
    updateLockButton();
    try {
        const command = `"${window.NL_PATH}/window_utils.exe" -Action enable-clickthrough`;
        await Neutralino.os.execCommand(command);
    } catch (e) {
        console.error("Failed to enable clickthrough", e);
    }
}

async function disableClickThrough() {
    isClickThrough = false;
    updateLockButton();
    try {
        const command = `"${window.NL_PATH}/window_utils.exe" -Action disable-clickthrough`;
        await Neutralino.os.execCommand(command);
    } catch (e) {
        console.error("Failed to disable clickthrough", e);
    }
}

if (pinBtn) {
    pinBtn.addEventListener('click', async () => {
        isAlwaysOnTop = !isAlwaysOnTop;
        currentConfig.always_on_top = isAlwaysOnTop;
        await Neutralino.window.setAlwaysOnTop(isAlwaysOnTop);
        updatePinButton();
        await saveConfig();
    });
}

if (lockBtn) {
    lockBtn.addEventListener('click', async () => {
        if (!isClickThrough) {
            await enableClickThrough();
            showToast("Locked: clicks now pass through. To unlock, right-click the tray icon and choose 'Unlock Window'.", 6000);
        } else {
            await disableClickThrough();
        }
    });
}

function showSettings() {
    if (!settingsPanel) return;
    populateDisplaySelect();
    settingsPanel.style.display = 'flex';
    if (settingsBtn) settingsBtn.classList.add('active');
}

function hideSettings() {
    if (!settingsPanel) return;
    settingsPanel.style.display = 'none';
    if (settingsBtn) settingsBtn.classList.remove('active');
}

function toggleSettings() {
    if (!settingsPanel) return;
    if (settingsPanel.style.display === 'none') {
        showSettings();
    } else {
        hideSettings();
    }
}

if (settingsBtn) {
    settingsBtn.addEventListener('click', toggleSettings);
}

const settingsCloseBtn = document.getElementById('settings-close-btn');
if (settingsCloseBtn) {
    settingsCloseBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    settingsCloseBtn.addEventListener('click', hideSettings);
}

// Global keyboard shortcuts (ESC to close settings or manual search)
window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (settingsPanel && settingsPanel.style.display !== 'none') {
            hideSettings();
        } else if (manualSearchPanel && manualSearchPanel.style.display !== 'none') {
            hideManualSearchPanel();
        }
    }
});

// System Tray Logic
async function setupSystemTray() {
    if (window.NL_MODE !== 'window') return;
    try {
        const tray = {
            icon: "/resources/icons/trayIcon.png",
            menuItems: [
                { id: "SHOW", text: "Show Overlay" },
                { id: "HIDE", text: "Hide Overlay" },
                { id: "SEP1", text: "-" },
                { id: "PIN", text: "Pin Window (Always on Top)" },
                { id: "UNPIN", text: "Unpin Window" },
                { id: "SEP2", text: "-" },
                { id: "LOCK", text: "Lock Window (Click-Through)" },
                { id: "UNLOCK", text: "Unlock Window" },
                { id: "SEP3", text: "-" },
                { id: "QUIT", text: "Quit App" }
            ]
        };
        await Neutralino.os.setTray(tray);
    } catch (e) {
        console.error("Failed to setup system tray", e);
    }
}

Neutralino.events.on("trayMenuItemClicked", async (event) => {
    switch (event.detail.id) {
        case "SHOW":
            await Neutralino.window.show();
            break;
        case "HIDE":
            await Neutralino.window.hide();
            break;
        case "PIN":
            isAlwaysOnTop = true;
            currentConfig.always_on_top = true;
            await Neutralino.window.setAlwaysOnTop(true);
            updatePinButton();
            await saveConfig();
            break;
        case "UNPIN":
            isAlwaysOnTop = false;
            currentConfig.always_on_top = false;
            await Neutralino.window.setAlwaysOnTop(false);
            updatePinButton();
            await saveConfig();
            break;
        case "LOCK":
            await enableClickThrough();
            break;
        case "UNLOCK":
            await disableClickThrough();
            break;
        case "QUIT":
            await handleExit();
            break;
    }
});

setupSystemTray();

function renderProviderList() {
    const providerListEl = document.getElementById('provider-list');
    if (!providerListEl) return;
    providerListEl.innerHTML = '';
    currentConfig.provider_order.forEach((provider, index) => {
        const item = document.createElement('div');
        item.className = 'provider-item';
        item.addEventListener('mousedown', (e) => e.stopPropagation());
        
        const name = document.createElement('span');
        name.className = 'provider-name';
        name.innerText = provider === 'lyricsovh' ? 'Lyrics.ovh' : provider;
        item.appendChild(name);

        const controls = document.createElement('div');
        controls.className = 'provider-controls';

        if (index > 0) {
            const upBtn = document.createElement('button');
            upBtn.className = 'order-btn';
            upBtn.innerText = '▲';
            upBtn.title = 'Move Up';
            upBtn.addEventListener('click', async () => {
                const temp = currentConfig.provider_order[index];
                currentConfig.provider_order[index] = currentConfig.provider_order[index - 1];
                currentConfig.provider_order[index - 1] = temp;
                renderProviderList();
                await saveConfig();
            });
            controls.appendChild(upBtn);
        }

        if (index < currentConfig.provider_order.length - 1) {
            const downBtn = document.createElement('button');
            downBtn.className = 'order-btn';
            downBtn.innerText = '▼';
            downBtn.title = 'Move Down';
            downBtn.addEventListener('click', async () => {
                const temp = currentConfig.provider_order[index];
                currentConfig.provider_order[index] = currentConfig.provider_order[index + 1];
                currentConfig.provider_order[index + 1] = temp;
                renderProviderList();
                await saveConfig();
            });
            controls.appendChild(downBtn);
        }

        item.appendChild(controls);
        providerListEl.appendChild(item);
    });
}

function applySettings() {
    if (window.NL_MODE === 'window') {
        Neutralino.window.setAlwaysOnTop(currentConfig.always_on_top);
    }
    updatePinButton();
    updateLockButton();

    applyOpacity(currentConfig.window_opacity);
    if (opacitySlider) opacitySlider.value = currentConfig.window_opacity;
    if (opacityVal) opacityVal.innerText = `${currentConfig.window_opacity}%`;

    applyBlur(currentConfig.window_blur);
    if (blurSlider) blurSlider.value = currentConfig.window_blur;
    if (blurVal) blurVal.innerText = `${currentConfig.window_blur}px`;

    document.documentElement.style.setProperty('--font-family', `'${currentConfig.font_family}', sans-serif`);
    const familySelect = document.getElementById('font-family-select');
    if (familySelect) familySelect.value = currentConfig.font_family;

    updateResponsiveFontSize();
    const sizeSlider = document.getElementById('font-size-slider');
    if (sizeSlider) sizeSlider.value = currentConfig.font_size;
    const sizeVal = document.getElementById('font-size-val');
    if (sizeVal) sizeVal.innerText = `${currentConfig.font_size}px`;

    document.documentElement.style.setProperty('--active-scale', currentConfig.line_scale);
    document.querySelectorAll('input[name="line-scale"]').forEach((radio) => {
        radio.checked = parseFloat(radio.value) === currentConfig.line_scale;
    });

    const offsetSlider = document.getElementById('sync-offset-slider');
    if (offsetSlider) offsetSlider.value = currentConfig.sync_offset;
    const offsetVal = document.getElementById('sync-offset-val');
    if (offsetVal) offsetVal.innerText = `${currentConfig.sync_offset > 0 ? '+' : ''}${currentConfig.sync_offset}ms`;

    if (lyricsContainer) {
        lyricsContainer.className = `theme-${currentConfig.theme}`;
    }
    const themeSelect = document.getElementById('theme-select');
    if (themeSelect) themeSelect.value = currentConfig.theme;

    const musixmatchOptinEl = document.getElementById('musixmatch-optin');
    if (musixmatchOptinEl) {
        musixmatchOptinEl.checked = currentConfig.provider_order.includes('musixmatch');
    }

    const streamerModeOptinEl = document.getElementById('streamer-mode-optin');
    const streamerModeInfoEl = document.getElementById('streamer-mode-info');
    if (streamerModeOptinEl) {
        streamerModeOptinEl.checked = !!currentConfig.streamer_mode;
        if (streamerModeInfoEl) {
            streamerModeInfoEl.style.display = currentConfig.streamer_mode ? 'flex' : 'none';
        }
        if (currentConfig.streamer_mode) {
            startObsServer();
        }
    }

    const disconnectBtn = document.getElementById('disconnect-account-btn');
    if (disconnectBtn) {
        disconnectBtn.style.display = accessToken ? 'block' : 'none';
    }

    const ambientGlowCheckbox = document.getElementById('ambient-glow-optin');
    if (ambientGlowCheckbox) {
        ambientGlowCheckbox.checked = currentConfig.ambient_glow !== false;
    }
    updateAmbientBackdrop(currentAlbumArtUrl);

    const lyricStyleSelect = document.getElementById('lyric-style-select');
    if (lyricStyleSelect) lyricStyleSelect.value = currentConfig.lyric_style || 'classic';
    applyLyricStyle();
    const albumColorsCheckbox = document.getElementById('album-colors-optin');
    if (albumColorsCheckbox) albumColorsCheckbox.checked = !!currentConfig.album_colors;
    updateAlbumAccent(currentAlbumArtUrl);
    const beatGlowCheckbox = document.getElementById('beat-glow-optin');
    if (beatGlowCheckbox) beatGlowCheckbox.checked = !!currentConfig.beat_glow;
    applyBeatGlowSetting();
    applyStrengths();
    const keepAwakeCheckbox = document.getElementById('keep-awake-optin');
    if (keepAwakeCheckbox) keepAwakeCheckbox.checked = !!currentConfig.keep_awake;
    const scatterCheckbox = document.getElementById('kinetic-scatter-optin');
    if (scatterCheckbox) scatterCheckbox.checked = !!currentConfig.kinetic_scatter;

    checkAutostartState();

    // Sync Spotify Watcher checkbox with registry state
    checkSpotifyWatcherState();

    renderProviderList();
}
async function checkForUpdates() {
    try {
        if (!navigator.onLine) return;
        const response = await fetch('https://api.github.com/repos/bnbidipta/spotify-lyrics-overlay/releases/latest');
        if (!response.ok) return;
        const data = await response.json();
        if (!data || !data.tag_name) return;
        const latestTag = data.tag_name;
        const latestVersion = latestTag.replace(/^v/, '');
        const currentVersion = window.NL_APPVERSION;
        
        if (isNewerVersion(latestVersion, currentVersion)) {
            if (updateBanner && updateLinkBtn && updateCloseBtn) {
                updateBanner.style.display = 'flex';
                updateLinkBtn.onclick = () => {
                    Neutralino.os.open(data.html_url);
                };
                updateCloseBtn.onclick = () => {
                    updateBanner.style.display = 'none';
                };
            }
        }
    } catch (e) {
        console.debug("Update check skipped (offline or rate-limited):", e.message || e);
    }
}

function isNewerVersion(latest, current) {
    if (!latest || !current) return false;
    const cleanL = latest.replace(/^[^\d]+/, '');
    const cleanC = current.replace(/^[^\d]+/, '');
    const l = cleanL.split('.').map(x => parseInt(x, 10) || 0);
    const c = cleanC.split('.').map(x => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(l.length, c.length); i++) {
        const lVal = l[i] || 0;
        const cVal = c[i] || 0;
        if (lVal > cVal) return true;
        if (lVal < cVal) return false;
    }
    return false;
}

// Bind UI changes
const familySelect = document.getElementById('font-family-select');
if (familySelect) {
    familySelect.addEventListener('mousedown', (e) => e.stopPropagation());
    familySelect.addEventListener('change', async (e) => {
        currentConfig.font_family = e.target.value;
        document.documentElement.style.setProperty('--font-family', `'${e.target.value}', sans-serif`);
        fitSongFontSize();
        document.fonts.ready.then(fitSongFontSize); // refit once the new font has loaded (widths change)
        await saveConfig();
    });
}

const sizeSlider = document.getElementById('font-size-slider');
if (sizeSlider) {
    sizeSlider.addEventListener('mousedown', (e) => e.stopPropagation());
    sizeSlider.addEventListener('input', (e) => {
        currentConfig.font_size = parseInt(e.target.value, 10);
        updateResponsiveFontSize();
        const sizeVal = document.getElementById('font-size-val');
        if (sizeVal) sizeVal.innerText = `${e.target.value}px`;
    });
    sizeSlider.addEventListener('change', saveConfig);
}

document.querySelectorAll('input[name="line-scale"]').forEach((radio) => {
    radio.addEventListener('mousedown', (e) => e.stopPropagation());
    radio.addEventListener('change', async (e) => {
        if (!e.target.checked) return;
        currentConfig.line_scale = parseFloat(e.target.value);
        document.documentElement.style.setProperty('--active-scale', String(currentConfig.line_scale));
        fitSongFontSize();
        await saveConfig();
    });
});

const offsetSlider = document.getElementById('sync-offset-slider');
if (offsetSlider) {
    offsetSlider.addEventListener('mousedown', (e) => e.stopPropagation());
    offsetSlider.addEventListener('input', (e) => {
        const val = parseInt(e.target.value, 10);
        if (songKey()) {
            if (!currentConfig.song_offsets) currentConfig.song_offsets = {};
            currentConfig.song_offsets[songKey()] = val;
        } else {
            currentConfig.sync_offset = val;
        }
        const offsetVal = document.getElementById('sync-offset-val');
        if (offsetVal) offsetVal.innerText = `${val > 0 ? '+' : ''}${val}ms`;
    });
    offsetSlider.addEventListener('change', saveConfig);
}

const themeSelect = document.getElementById('theme-select');
if (themeSelect) {
    themeSelect.addEventListener('mousedown', (e) => e.stopPropagation());
    themeSelect.addEventListener('change', async (e) => {
        currentConfig.theme = e.target.value;
        if (lyricsContainer) lyricsContainer.className = `theme-${e.target.value}`;
        updateAmbientBackdrop(currentAlbumArtUrl);
        await saveConfig();
    });
}

function updateAmbientBackdrop(imageUrl) {
    const backdrop = document.getElementById('ambient-backdrop');
    if (!backdrop) return;
    const isGlowEnabled = currentConfig.ambient_glow !== false;
    const isThemeAllowed = currentConfig.theme !== 'transparent';
    if (!isGlowEnabled || !isThemeAllowed || !imageUrl) {
        backdrop.classList.remove('active');
        backdrop.style.backgroundImage = 'none';
        return;
    }
    backdrop.style.backgroundImage = `url("${imageUrl}")`;
    backdrop.classList.add('active');
}

const ambientGlowCheckbox = document.getElementById('ambient-glow-optin');
if (ambientGlowCheckbox) {
    ambientGlowCheckbox.addEventListener('mousedown', (e) => e.stopPropagation());
    ambientGlowCheckbox.addEventListener('change', async (e) => {
        currentConfig.ambient_glow = e.target.checked;
        updateAmbientBackdrop(currentAlbumArtUrl);
        await saveConfig();
    });
}

const musixmatchOptin = document.getElementById('musixmatch-optin');
if (musixmatchOptin) {
    musixmatchOptin.addEventListener('mousedown', (e) => e.stopPropagation());
    musixmatchOptin.addEventListener('change', async (e) => {
        if (e.target.checked) {
            if (!currentConfig.provider_order.includes('musixmatch')) {
                currentConfig.provider_order.push('musixmatch');
            }
        } else {
            currentConfig.provider_order = currentConfig.provider_order.filter(p => p !== 'musixmatch');
        }
        renderProviderList();
        await saveConfig();
    });
}

const streamerModeOptin = document.getElementById('streamer-mode-optin');
const streamerModeInfo = document.getElementById('streamer-mode-info');
const copyObsUrlBtn = document.getElementById('copy-obs-url-btn');

if (streamerModeOptin) {
    streamerModeOptin.addEventListener('mousedown', (e) => e.stopPropagation());
    streamerModeOptin.addEventListener('change', async (e) => {
        currentConfig.streamer_mode = e.target.checked;
        if (streamerModeInfo) {
            streamerModeInfo.style.display = e.target.checked ? 'flex' : 'none';
        }
        if (e.target.checked) {
            await startObsServer();
        } else {
            await stopObsServer();
        }
        await saveConfig();
    });
}

if (copyObsUrlBtn) {
    copyObsUrlBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    copyObsUrlBtn.addEventListener('click', async () => {
        try {
            await Neutralino.clipboard.writeText('http://127.0.0.1:5001/overlay');
            copyObsUrlBtn.innerText = 'Copied!';
            setTimeout(() => { copyObsUrlBtn.innerText = 'Copy OBS Link'; }, 1500);
        } catch (e) {}
    });
}

function setupAccountAndCustomClientListeners() {
    const disconnectBtn = document.getElementById('disconnect-account-btn');

    if (disconnectBtn) {
        disconnectBtn.addEventListener('mousedown', (e) => e.stopPropagation());
        disconnectBtn.addEventListener('click', async () => {
            if (confirm('Log out of Spotify? Lyrics will then follow only the Spotify app on this PC.')) {
                if (playbackPollInterval) clearInterval(playbackPollInterval);
                if (!mediaAgentActive && animationFrameId) cancelAnimationFrame(animationFrameId);
                await clearSession();
                currentSpotifyTrackId = null;
                clearPlaybackUI();
                sendAgent('refresh'); // the media agent takes over again for Spotify on this PC
                showAuthRequired();
            }
        });
    }
}
setupAccountAndCustomClientListeners();

// --- New settings: lyric style, album colours, beat glow, keep awake, connect account ---
function bindSetting(id, event, handler) {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener(event, async (e) => { handler(e); await saveConfig(); });
}
bindSetting('lyric-style-select', 'change', (e) => { currentConfig.lyric_style = e.target.value; applyLyricStyle(); lastActiveIndex = -1; });
bindSetting('album-colors-optin', 'change', (e) => { currentConfig.album_colors = e.target.checked; updateAlbumAccent(currentAlbumArtUrl); });
bindSetting('beat-glow-optin', 'change', (e) => { currentConfig.beat_glow = e.target.checked; applyBeatGlowSetting(); });
bindSetting('kinetic-scatter-optin', 'change', (e) => { currentConfig.kinetic_scatter = e.target.checked; applyLyricStyle(); });
bindSetting('keep-awake-optin', 'change', (e) => { currentConfig.keep_awake = e.target.checked; sendAgent(`awake ${e.target.checked ? 'on' : 'off'}`); });
const connectAccountBtn = document.getElementById('connect-account-btn');
if (connectAccountBtn) {
    connectAccountBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    connectAccountBtn.addEventListener('click', () => performLogin());
}

// --- Start with Windows (per-user Run key, managed by window_utils) ---
async function runAutostartAction(action) {
    const res = await Neutralino.os.execCommand(`"${window.NL_PATH}/window_utils.exe" -Action ${action}`);
    return JSON.parse(res.stdOut.trim());
}
async function checkAutostartState() {
    const checkbox = document.getElementById('autostart-optin');
    if (!checkbox) return;
    try { checkbox.checked = !!(await runAutostartAction('check-autostart')).autostart; } catch (e) {}
}
const autostartCheckbox = document.getElementById('autostart-optin');
if (autostartCheckbox) {
    autostartCheckbox.addEventListener('mousedown', (e) => e.stopPropagation());
    autostartCheckbox.addEventListener('change', async (e) => {
        try {
            const data = await runAutostartAction(e.target.checked ? 'enable-autostart' : 'disable-autostart');
            if (data.error) throw new Error(data.error);
            e.target.checked = !!data.autostart;
        } catch (err) {
            e.target.checked = !e.target.checked;
            showToast('Could not change Start with Windows');
        }
    });
}

// --- Spotify Watcher & Shortcuts ---
async function checkSpotifyWatcherState() {
    const watcherCheckbox = document.getElementById('spotify-watcher-optin');
    if (!watcherCheckbox) return;
    try {
        const cmd = `"${window.NL_PATH}/window_utils.exe" -Action check-spotify-watcher`;
        const res = await Neutralino.os.execCommand(cmd);
        if (res && res.stdOut) {
            const data = JSON.parse(res.stdOut.trim());
            if (data && data.watcher !== undefined) {
                watcherCheckbox.checked = data.watcher;
            }
        }
    } catch (e) {}
}

const spotifyWatcherCheckbox = document.getElementById('spotify-watcher-optin');
if (spotifyWatcherCheckbox) {
    spotifyWatcherCheckbox.addEventListener('mousedown', (e) => e.stopPropagation());
    spotifyWatcherCheckbox.addEventListener('change', async (e) => {
        const enable = e.target.checked;
        try {
            const action = enable ? 'enable-spotify-watcher' : 'disable-spotify-watcher';
            const cmd = `"${window.NL_PATH}/window_utils.exe" -Action ${action}`;
            await Neutralino.os.execCommand(cmd);
        } catch (e) {}
    });
}


// --- Premium overlay control bindings ---
const prevBtn = document.getElementById('prev-btn');
if (prevBtn) {
    prevBtn.addEventListener('click', async () => {
        await controlPlayback('prev', 'previous', 'POST');
    });
}

const playBtn = document.getElementById('play-btn');
if (playBtn) {
    playBtn.addEventListener('click', async () => {
        const action = isPlaying ? 'pause' : 'play';
        isPlaying = !isPlaying;
        playBtn.innerText = isPlaying ? '⏸️' : '▶️';
        await controlPlayback(action, action, 'PUT');
    });
}

const nextBtn = document.getElementById('next-btn');
if (nextBtn) {
    nextBtn.addEventListener('click', async () => {
        await controlPlayback('next', 'next', 'POST');
    });
}

const likeBtn = document.getElementById('like-btn');
if (likeBtn) {
    likeBtn.addEventListener('click', async () => {
        if (!accessToken) { showToast('Log in with Spotify (Settings) to like songs'); return; }
        // The PC reading has no Spotify id: ask Spotify what's playing right now
        if (!currentSpotifyTrackId) {
            try {
                const res = await fetch('https://api.spotify.com/v1/me/player/currently-playing', { headers: { 'Authorization': `Bearer ${accessToken}` } });
                if (res.status === 200) { const d = await res.json(); if (d && d.item && d.item.id) currentSpotifyTrackId = d.item.id; }
            } catch (e) {}
            if (!currentSpotifyTrackId) { showToast("Couldn't find this song on Spotify"); return; }
        }
        const targetLike = !isCurrentTrackLiked;
        isCurrentTrackLiked = targetLike; // optimistic: the heart fills instantly
        updateLikeButtonUI();
        const success = await likeTrack(currentSpotifyTrackId, targetLike);
        if (success) {
            currentLikedTrackId = currentSpotifyTrackId;
            showToast(targetLike ? 'Added to Liked Songs' : 'Removed from Liked Songs');
        } else {
            isCurrentTrackLiked = !targetLike;
            updateLikeButtonUI();
            showToast("Spotify didn't save that. Try logging in again from Settings.");
        }
    });
}

const translateBtn = document.getElementById('translate-btn');
if (translateBtn) {
    translateBtn.addEventListener('click', async () => {
        isTranslationActive = !isTranslationActive;
        translateBtn.classList.toggle('active', isTranslationActive);
        if (isTranslationActive && parsedLyrics.length > 0) {
            const needsTranslation = parsedLyrics.some(l => !l.translation && l.time !== -1);
            if (needsTranslation) {
                await translateLyrics(parsedLyrics);
            }
        }
        renderLyrics(parsedLyrics);
    });
}

// Stop propagation to prevent window dragging when clicking controls
const headerButtons = document.querySelectorAll('#top-window-bar button, #player-bar button');
headerButtons.forEach(btn => {
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
});

// --- Quick-Sync Nudge & Toast Logic ---
let toastTimeout = null;
function showToast(text, ms = 2000) {
    const toastEl = document.getElementById('toast-indicator');
    if (!toastEl) return;
    toastEl.innerText = text;
    toastEl.style.display = 'flex';
    if (toastTimeout) clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
        toastEl.style.display = 'none';
    }, ms);
}

async function nudgeSync(deltaMs) {
    const currentOffset = getEffectiveSyncOffset();
    const newOffset = Math.max(-SYNC_LIMIT_MS, Math.min(SYNC_LIMIT_MS, currentOffset + deltaMs));
    if (songKey()) {
        if (!currentConfig.song_offsets) currentConfig.song_offsets = {};
        currentConfig.song_offsets[songKey()] = newOffset;
    } else {
        currentConfig.sync_offset = newOffset;
    }
    const offsetSlider = document.getElementById('sync-offset-slider');
    if (offsetSlider) offsetSlider.value = newOffset;
    const offsetVal = document.getElementById('sync-offset-val');
    if (offsetVal) offsetVal.innerText = `${newOffset > 0 ? '+' : ''}${newOffset}ms`;
    showToast(`Sync offset${songKey() ? ' (this song)' : ''}: ${newOffset > 0 ? '+' : ''}${newOffset}ms`);
    await saveConfig();
}

async function resetSync() {
    // Reset what nudging changes: this song's offset while a song is loaded, else the default
    const key = songKey();
    if (key && currentConfig.song_offsets) delete currentConfig.song_offsets[key];
    else currentConfig.sync_offset = 0;
    const effective = getEffectiveSyncOffset();
    const offsetSlider = document.getElementById('sync-offset-slider');
    if (offsetSlider) offsetSlider.value = effective;
    const offsetVal = document.getElementById('sync-offset-val');
    if (offsetVal) offsetVal.innerText = `${effective > 0 ? '+' : ''}${effective}ms`;
    showToast(`Sync offset reset: ${effective > 0 ? '+' : ''}${effective}ms`);
    await saveConfig();
}

const nudgeBackBtn = document.getElementById('nudge-back-btn');
const nudgeFwdBtn = document.getElementById('nudge-fwd-btn');
if (nudgeBackBtn) {
    nudgeBackBtn.addEventListener('click', () => nudgeSync(-500));
    nudgeBackBtn.addEventListener('dblclick', () => resetSync());
}
if (nudgeFwdBtn) {
    nudgeFwdBtn.addEventListener('click', () => nudgeSync(500));
    nudgeFwdBtn.addEventListener('dblclick', () => resetSync());
}

window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT')) return;
    if (e.key === '[') {
        e.preventDefault();
        nudgeSync(-500);
    } else if (e.key === ']') {
        e.preventDefault();
        nudgeSync(500);
    } else if (e.key === '\\') {
        e.preventDefault();
        resetSync();
    }
});

async function spotifyControl(action, method = 'POST', body = null) {
    try {
        const url = `https://api.spotify.com/v1/me/player/${action}`;
        const options = {
            method: method,
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            }
        };
        if (body) options.body = JSON.stringify(body);
        const res = await fetch(url, options);
        if (res.status === 401) {
            await refreshSpotifyToken();
            return spotifyControl(action, method, body);
        }
        return res;
    } catch (err) {
        console.error(`Spotify control ${action} failed`, err);
    }
}

// Spotify replaced /me/tracks with the generic /me/library (URIs) in its February 2026 API change
async function likeTrack(trackId, isLiked) {
    try {
        const url = `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(`spotify:track:${trackId}`)}`;
        const res = await fetch(url, {
            method: isLiked ? 'PUT' : 'DELETE',
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        if (res.status === 401) {
            await refreshSpotifyToken();
            return likeTrack(trackId, isLiked);
        }
        return res.ok;
    } catch (err) {
        console.error(`Spotify like track failed`, err);
    }
    return false;
}

async function checkIsLiked(trackId) {
    try {
        const url = `https://api.spotify.com/v1/me/library/contains?uris=${encodeURIComponent(`spotify:track:${trackId}`)}`;
        const res = await fetch(url, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        if (res.status === 401) {
            await refreshSpotifyToken();
            return checkIsLiked(trackId);
        }
        if (res.ok) {
            const data = await res.json();
            return data[0];
        }
    } catch (err) {
        console.error(`Spotify check liked failed`, err);
    }
    return false;
}

async function checkTrackLikedStatus(trackId) {
    if (currentLikedTrackId === trackId) return;
    currentLikedTrackId = trackId;
    isCurrentTrackLiked = await checkIsLiked(trackId);
    updateLikeButtonUI();
}

function updateLikeButtonUI() {
    const likeBtn = document.getElementById('like-btn');
    if (likeBtn) {
        likeBtn.classList.toggle('liked', isCurrentTrackLiked);
        likeBtn.title = isCurrentTrackLiked ? 'Unlike Track' : 'Like Track';
        const icon = likeBtn.querySelector('.heart-icon');
        if (icon) {
            icon.style.fill = isCurrentTrackLiked ? 'rgb(var(--accent))' : 'none';
            icon.style.stroke = isCurrentTrackLiked ? 'rgb(var(--accent))' : 'rgba(255, 255, 255, 0.85)';
        }
    }
}

async function pollPlaybackStatusOnce() {
    if (!accessToken) return;
    try {
        const response = await fetch('https://api.spotify.com/v1/me/player/currently-playing', {
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        if (response.status === 200) {
            const data = await response.json();
            if (data && data.item) {
                progressMsLastPoll = data.progress_ms;
                timestampLastPoll = Date.now();
                isPlaying = data.is_playing;
                const playBtn = document.getElementById('play-btn');
                if (playBtn) playBtn.innerText = isPlaying ? '⏸️' : '▶️';
            }
        }
    } catch {}
}

// --- Translation & Transliteration Helper ---
async function translateLyrics(lines) {
    try {
        if (!navigator.onLine) return;
        const textToTranslate = lines.map(l => l.text).join('\n');
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(textToTranslate)}`;
        const response = await fetch(url);
        if (!response.ok) return;
        const data = await response.json();
        if (data && data[0]) {
            const translatedParagraph = data[0].map(s => s[0]).join('');
            const translatedLines = translatedParagraph.split('\n');
            lines.forEach((line, idx) => {
                if (translatedLines[idx]) {
                    line.translation = translatedLines[idx].trim();
                }
            });
        }
    } catch (e) {
        console.debug("Translation note:", e.message || e);
    }
}

const devanagariMap = {
    'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au',
    'क': 'ka', 'ख': 'kha', 'ग': 'ga', 'घ': 'gha', 'ङ': 'nga',
    'च': 'cha', 'छ': 'chha', 'ज': 'ja', 'झ': 'jha', 'ञ': 'nya',
    'ट': 'ta', 'ठ': 'tha', 'ड': 'da', 'ढ': 'dha', 'ण': 'na',
    'त': 'ta', 'थ': 'tha', 'द': 'da', 'ध': 'dha', 'न': 'na',
    'प': 'pa', 'फ': 'pha', 'ब': 'ba', 'भ': 'bha', 'म': 'ma',
    'य': 'ya', 'र': 'ra', 'ल': 'la', 'व': 'va', 'श': 'sha', 'ष': 'sha', 'स': 'sa', 'ह': 'ha',
    'ा': 'a', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo', 'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ं': 'n', 'ः': 'h', 'ँ': 'n'
};

function containsDevanagari(text) {
    return /[\u0900-\u097F]/.test(text);
}

function transliterateHindi(text) {
    let result = '';
    for (let char of text) {
        if (devanagariMap[char]) {
            result += devanagariMap[char];
        } else {
            result += char;
        }
    }
    return result
        .replace(/a{3,}/g, 'aa')
        .replace(/e{3,}/g, 'ee')
        .replace(/o{3,}/g, 'oo')
        .replace(/k+h/g, 'kh')
        .replace(/c+h/g, 'ch');
}

function parseEnhancedLrcLine(lineTime, text) {
    const words = [];
    const tags = [];
    let match;
    const tagRegex = /<([0-9]{2}):([0-9]{2})[.:]([0-9]{2,3})>/g;
    
    let lastIndex = 0;
    while ((match = tagRegex.exec(text)) !== null) {
        const tagTime = parseInt(match[1], 10) * 60 * 1000 + parseInt(match[2], 10) * 1000 + parseFloat("0." + match[3]) * 1000;
        tags.push({
            time: tagTime,
            index: match.index,
            rawLength: match[0].length
        });
    }
    
    if (tags.length === 0) return null;
    
    let currentStart = lineTime;
    let pos = 0;
    for (let i = 0; i <= tags.length; i++) {
        const endPos = (i < tags.length) ? tags[i].index : text.length;
        const wordText = text.substring(pos, endPos).trim();
        if (wordText) {
            words.push({
                text: wordText,
                time: currentStart
            });
        }
        if (i < tags.length) {
            currentStart = tags[i].time;
            pos = tags[i].index + tags[i].rawLength;
        }
    }
    
    return words;
}

function escapeHtml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- Secure helpers ---
function base64UrlEncode(buffer) {
    return btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
async function generatePkce() {
    const verifierBytes = crypto.getRandomValues(new Uint8Array(64));
    const verifier = base64UrlEncode(verifierBytes);
    const challenge = base64UrlEncode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    return { verifier, challenge };
}
function toBase64Utf8(str) {
    return btoa(unescape(encodeURIComponent(str)));
}
function fromBase64Utf8(b64) {
    return decodeURIComponent(escape(atob(b64)));
}
async function loadEnv() {
    spotifyClientId = BUILTIN_DEFAULT_SPOTIFY_CLIENT_ID; // built-in public PKCE client ID
}

function updateUI(songInfo, placeholderText) {
    const headerTitle = document.getElementById('header-title');
    if (headerTitle) headerTitle.innerText = songInfo;
    if (placeholderText) displayPlaceholderLyric(placeholderText);
}
function displayPlaceholderLyric(text) {
    lyricsTextEl.innerHTML = '';
    const lineEl = document.createElement('div');
    lineEl.className = 'lyric-line active';
    lineEl.innerText = text;
    lyricsTextEl.appendChild(lineEl);
}
function showAuthRequired() {
    updateAccountUI();
    if (mediaAgentActive) return; // lyrics work without login
    authSection.style.display = 'flex';
    lyricsSection.style.display = 'none';
    const disconnectBtn = document.getElementById('disconnect-account-btn');
    if (disconnectBtn) disconnectBtn.style.display = 'none';
}
function hideAuthRequired() {
    authSection.style.display = 'none';
    lyricsSection.style.display = 'flex';
    updateAccountUI();
}

// --- PKCE Token Exchange via fetch (NO PowerShell, NO secret) ---
let currentSession = {
    accessToken: null,
    refreshToken: null,
    expiresAt: 0
};
let proactiveRefreshTimer = null;
let refreshPromise = null;

async function saveSession(session) {
    currentSession = {
        accessToken: session.accessToken || null,
        refreshToken: session.refreshToken || null,
        expiresAt: session.expiresAt || 0
    };
    accessToken = currentSession.accessToken;

    // 1. Save to localStorage as fallback
    try {
        if (currentSession.accessToken) localStorage.setItem('spotify_access_token', currentSession.accessToken);
        if (currentSession.refreshToken) localStorage.setItem('spotify_refresh_token', currentSession.refreshToken);
        if (currentSession.expiresAt) localStorage.setItem('spotify_token_expires_at', currentSession.expiresAt.toString());
    } catch(e) {}

    // 2. Save encrypted via DPAPI secure_store.exe (survives origin/port changes & restarts)
    try {
        const payload = toBase64Utf8(JSON.stringify(currentSession));
        const cmd = `"${window.NL_PATH}/secure_store.exe" save-b64 spotify_session ${payload}`;
        await Neutralino.os.execCommand(cmd);
    } catch(e) {
        console.warn('Failed to save to secure_store', e);
    }
}

async function loadSession() {
    // 1. Try loading from DPAPI secure_store.exe
    try {
        const cmd = `"${window.NL_PATH}/secure_store.exe" load spotify_session`;
        const res = await Neutralino.os.execCommand(cmd);
        if (res && res.stdOut && res.stdOut.trim()) {
            const rawJson = fromBase64Utf8(res.stdOut.trim());
            const data = JSON.parse(rawJson);
            if (data && (data.accessToken || data.refreshToken)) {
                currentSession = data;
                accessToken = data.accessToken;
                return currentSession;
            }
        }
    } catch(e) {
        console.debug('Secure store note:', e.message || e);
    }

    // 2. Fallback to localStorage
    try {
        const savedToken = localStorage.getItem('spotify_access_token');
        const refreshToken = localStorage.getItem('spotify_refresh_token');
        const expiresAt = parseInt(localStorage.getItem('spotify_token_expires_at') || '0', 10);
        if (savedToken || refreshToken) {
            currentSession = {
                accessToken: savedToken,
                refreshToken: refreshToken,
                expiresAt: expiresAt
            };
            accessToken = savedToken;
            return currentSession;
        }
    } catch(e) {}

    return currentSession;
}

async function clearSession() {
    currentSession = {
        accessToken: null,
        refreshToken: null,
        expiresAt: 0
    };
    accessToken = null;
    if (proactiveRefreshTimer) clearTimeout(proactiveRefreshTimer);

    try {
        localStorage.removeItem('spotify_access_token');
        localStorage.removeItem('spotify_refresh_token');
        localStorage.removeItem('spotify_token_expires_at');
    } catch(e) {}

    try {
        const cmd = `"${window.NL_PATH}/secure_store.exe" clear spotify_session`;
        await Neutralino.os.execCommand(cmd);
    } catch(e) {}
}

function scheduleProactiveRefresh(expiresAt) {
    if (proactiveRefreshTimer) clearTimeout(proactiveRefreshTimer);
    if (!expiresAt) return;
    
    // Refresh 5 minutes (300,000ms) before token expiration, or after at least 10 seconds
    const timeUntilRefresh = Math.max(10000, expiresAt - Date.now() - 300000);
    
    proactiveRefreshTimer = setTimeout(async () => {
        try {
            await refreshSpotifyToken();
        } catch (err) {
            console.warn('Proactive token refresh failed, will retry in 30s:', err);
            if (currentSession.refreshToken) {
                proactiveRefreshTimer = setTimeout(() => refreshSpotifyToken().catch(()=>{}), 30000);
            }
        }
    }, timeUntilRefresh);
}

async function exchangeCodeViaFetch(code, verifier, port) {
    const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: `http://127.0.0.1:${port}/callback`,
        client_id: spotifyClientId,
        code_verifier: verifier
    });
    const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
    });
    if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`);
    return await res.json();
}

async function refreshSpotifyToken() {
    // If a refresh is already in flight, reuse that promise
    if (refreshPromise) return refreshPromise;

    refreshPromise = (async () => {
        try {
            const session = await loadSession();
            const refreshToken = (currentSession && currentSession.refreshToken) || (session ? session.refreshToken : null);
            if (!refreshToken) throw new Error('No refresh token available');

            const body = new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: refreshToken,
                client_id: spotifyClientId
            });

            const res = await fetch('https://accounts.spotify.com/api/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body
            });

            if (!res.ok) {
                let errorData = null;
                try { errorData = await res.json(); } catch(e) {}
                
                // If Spotify explicitly returns 400 with invalid_grant, the token is revoked
                if (res.status === 400 && errorData && errorData.error === 'invalid_grant') {
                    console.error('Refresh token revoked');
                    await clearSession();
                    throw new Error('Refresh token revoked: ' + (errorData.error_description || 'invalid_grant'));
                }
                
                throw new Error(`Token refresh HTTP error: ${res.status}`);
            }

            const data = await res.json();
            const newAccessToken = data.access_token;
            const newRefreshToken = data.refresh_token || refreshToken;
            const expiresAt = Date.now() + ((data.expires_in || 3600) * 1000);

            await saveSession({
                accessToken: newAccessToken,
                refreshToken: newRefreshToken,
                expiresAt: expiresAt
            });

            scheduleProactiveRefresh(expiresAt);
            return newAccessToken;
        } finally {
            refreshPromise = null;
        }
    })();

    return refreshPromise;
}

async function performLogin() {
    if (!spotifyClientId) spotifyClientId = BUILTIN_DEFAULT_SPOTIFY_CLIENT_ID;
    if (mediaAgentActive) showToast('Finish logging in to Spotify in your browser'); else updateUI('Connecting to Spotify...', 'Browser opened for login...');
    loginBtn.disabled = true;
    loginBtn.innerHTML = `<span>Connecting...</span>`;
    try {
        const { verifier, challenge } = await generatePkce();
        const state = crypto.randomUUID();
        const port = 8888;
        sessionStorage.setItem('pkce_verifier', verifier);
        sessionStorage.setItem('oauth_state', state);
        sessionStorage.setItem('oauth_port', port.toString());

        const authUrl = `https://accounts.spotify.com/authorize?client_id=${encodeURIComponent(spotifyClientId)}&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/callback`)}&response_type=code&scope=user-read-currently-playing%20user-modify-playback-state%20user-library-read%20user-library-modify&code_challenge=${challenge}&code_challenge_method=S256&state=${state}&show_dialog=true`;

        // Secure: port and state are validated ints/UUIDs, no user input
        const listenerCommand = `"${window.NL_PATH}/auth_listener.exe" -Port ${port} -ExpectedState ${state}`;
        const listenerPromise = Neutralino.os.execCommand(listenerCommand);
        await Neutralino.os.open(authUrl);
        const result = await listenerPromise;
        if (!result.stdOut) throw new Error(result.stdErr || 'No response from authentication listener');

        let parsed;
        try { parsed = JSON.parse(result.stdOut.trim()); } catch { throw new Error('Invalid auth listener response'); }
        if (parsed.error) throw new Error(parsed.error);
        if (!parsed.code || !parsed.state || parsed.state !== state) throw new Error('State mismatch or missing code');

        const activePort = parsed.port || port;
        const tokenData = await exchangeCodeViaFetch(parsed.code, verifier, activePort);
        const expiresAt = Date.now() + ((tokenData.expires_in || 3600) * 1000);
        await saveSession({
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token,
            expiresAt: expiresAt
        });
        scheduleProactiveRefresh(expiresAt);

        hideAuthRequired();
        // Logged in: Spotify's Web API becomes the now-playing source (sees the phone and other devices too)
        if (!lastTrackId) updateUI('Connecting to Spotify...', 'Logged in. Finding what is playing...');
        startPlaybackMonitoring();
    } catch (err) {
        console.error('Login error', err);
        showToast("Couldn't log in to Spotify. Please try again.", 4000);
        showAuthRequired();
    } finally {
        loginBtn.disabled = false;
        loginBtn.innerHTML = `
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 0C5.373 0 0 5.373 0 12s5.373 12 12 12 12-5.373 12-12S18.627 0 12 0zm5.485 17.307c-.215.353-.675.465-1.028.25-2.82-1.722-6.37-2.112-10.55-1.157-.402.092-.803-.16-.895-.562-.092-.403.16-.804.563-.896 4.573-1.045 8.492-.596 11.66 1.338.353.215.465.674.25 1.027zm1.464-3.254c-.27.44-.848.58-1.288.31-3.228-1.984-8.148-2.558-11.967-1.398-.498.15-1.03-.133-1.18-.63-.152-.498.132-1.03.63-1.182 4.367-1.325 9.79-.687 13.495 1.59.44.27.58.847.31 1.288zm.126-3.39c-3.87-2.298-10.254-2.51-13.963-1.383-.593.18-1.224-.155-1.403-.748-.18-.593.155-1.224.748-1.403 4.26-1.293 11.31-1.043 15.762 1.6C15.22 8.97 15.39 9.72 14.88 10.2c-.44.52-1.2.68-1.8.463z"/></svg>
            <span>Login with Spotify</span>
        `;
    }
}

let lyricsCache = {};

async function loadLyricsCache() {
    try {
        const content = await Neutralino.filesystem.readFile(dataPath('lyrics_cache.json'));
        if (!content || !content.trim()) {
            lyricsCache = {};
            return;
        }
        try {
            lyricsCache = JSON.parse(content);
        } catch (parseErr) {
            console.warn("Corrupted lyrics_cache.json detected, resetting cache.", parseErr);
            lyricsCache = {};
            try {
                await Neutralino.filesystem.writeFile(dataPath('lyrics_cache.json'), JSON.stringify({}, null, 2));
            } catch {}
        }
    } catch (e) {
        lyricsCache = {};
    }
}

async function saveLyricsCache() {
    try {
        await Neutralino.filesystem.writeFile(dataPath('lyrics_cache.json'), JSON.stringify(lyricsCache, null, 2));
    } catch (e) {
        console.error("Failed to save lyrics_cache.json", e);
    }
}

async function getCachedLyrics(trackName, artistName) {
    const key = `${trackName.toLowerCase()} - ${artistName.toLowerCase()}`;
    if (lyricsCache[key]) {
        lyricsCache[key].last_accessed = Date.now();
        await saveLyricsCache();
        return lyricsCache[key].data;
    }
    return null;
}

async function cacheLyrics(trackName, artistName, data) {
    const key = `${trackName.toLowerCase()} - ${artistName.toLowerCase()}`;
    const keys = Object.keys(lyricsCache);
    if (keys.length >= 50) {
        let oldestKey = null;
        let oldestTime = Infinity;
        for (let k of keys) {
            const time = lyricsCache[k].last_accessed || 0;
            if (time < oldestTime) {
                oldestTime = time;
                oldestKey = k;
            }
        }
        if (oldestKey) {
            delete lyricsCache[oldestKey];
        }
    }
    lyricsCache[key] = {
        last_accessed: Date.now(),
        data: data
    };
    await saveLyricsCache();
}

let consecutiveIdleCount = 0;

function clearPlaybackUI() {
    updateUI(EMPTY_TITLE, EMPTY_HINT);
    isPlaying = false;
    parsedLyrics = [];
    lastTrackId = null;
    currentLikedTrackId = null;
    currentTrackName = '';
    currentArtistName = '';
    currentPrimaryArtist = '';
    currentAlbumArtUrl = '';
    trackDurationMs = 0;
    progressMsLastPoll = 0;
    updateAmbientBackdrop('');
    updateAlbumAccent('');
    const headerArt = document.getElementById('header-album-art');
    if (headerArt) headerArt.style.display = 'none';
    const playBtn = document.getElementById('play-btn');
    if (playBtn) playBtn.innerText = '▶️';
    const progressBar = document.getElementById('progress-bar');
    if (progressBar) progressBar.style.width = '0%';
}

// Spotify's servers report nothing for a paused or long-idle PC session: show the local Spotify app instead
function handleApiIdle() {
    apiIdle = true;
    if (agentLocalSpotify && lastAgentState) { applyAgentState(lastAgentState); return; }
    consecutiveIdleCount++;
    isPlaying = false;
    const playBtn = document.getElementById('play-btn');
    if (playBtn) playBtn.innerText = '▶️';
    // Keep a briefly paused track visible (~30s / 10 polls)
    if (consecutiveIdleCount > 10 || !lastTrackId) clearPlaybackUI();
}

function startPlaybackMonitoring() {
    if (playbackPollInterval) clearInterval(playbackPollInterval);
    startLyricsSyncLoop();
    playbackPollInterval = setInterval(async () => {
        if (!accessToken) return;

        // Proactive token refresh if within 60s of expiration
        if (currentSession && currentSession.expiresAt && Date.now() > currentSession.expiresAt - 60000) {
            try { await refreshSpotifyToken(); } catch(e) {}
        }

        try {
            if (!navigator.onLine) return;
            const response = await fetch('https://api.spotify.com/v1/me/player/currently-playing', {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (response.status === 204) { handleApiIdle(); return; }
            if (response.status === 401) {
                try {
                    await refreshSpotifyToken();
                    return;
                } catch (refreshErr) {
                    console.error('Refresh on 401 failed', refreshErr);
                    if (refreshErr.message && (refreshErr.message.includes('revoked') || !currentSession.refreshToken)) {
                        accessToken = null;
                        await clearSession();
                        clearInterval(playbackPollInterval);
                        if (animationFrameId) cancelAnimationFrame(animationFrameId);
                        showAuthRequired();
                        return;
                    }
                    // Transient network glitch: retry on next poll interval without logging out!
                    return;
                }
            }
            if (response.status === 429) return;
            const data = await response.json();
            if (!data || !data.item) { handleApiIdle(); return; }

            const track = data.item;
            if (!track || !track.name) { handleApiIdle(); return; }

            // Valid active playback data received
            apiIdle = false;
            if (agentLocalPlaying) return; // this PC is playing: the media agent already shows it, faster
            const artistsList = (track.artists && Array.isArray(track.artists) && track.artists.length > 0)
                ? track.artists.map(a => a.name).filter(Boolean)
                : ['Unknown Artist'];
            const images = (track.album && track.album.images) || [];
            await applyPlayback({
                trackId: track.id || track.uri || `track_${track.name}_${artistsList[0]}`,
                trackName: track.name || 'Unknown Track',
                artistName: artistsList.join(', '),
                primaryArtist: artistsList[0] || 'Unknown Artist',
                artUrl: images.length ? images[0].url : '',
                thumbUrl: images.length ? images[Math.min(2, images.length - 1)].url : '',
                progressMs: data.progress_ms,
                playing: data.is_playing,
                durationMs: track.duration_ms || 0,
                spotifyId: track.id || null
            });
        } catch (err) {
            if (err.name === 'TypeError' || String(err).includes('fetch') || !navigator.onLine) {
                console.debug('Playback poll network wait:', err.message);
            } else {
                console.warn('Playback poll notice:', err);
            }
        }
    }, 3000);
}

// Shared now-playing handler: fed by the Spotify Web API when logged in (any device), else by the media agent (Spotify on this PC)
let fetchingTrackId = null;
let currentSpotifyTrackId = null;
async function applyPlayback(info) {
    consecutiveIdleCount = 0;
    progressMsLastPoll = info.progressMs;
    timestampLastPoll = Date.now();
    isPlaying = info.playing;
    const playBtn = document.getElementById('play-btn');
    if (playBtn) playBtn.innerText = isPlaying ? '⏸️' : '▶️';

    trackDurationMs = info.durationMs || 0;
    currentTrackName = info.trackName;
    currentArtistName = info.artistName;
    currentPrimaryArtist = info.primaryArtist || info.artistName || '';
    if (info.artUrl !== undefined && info.artUrl !== currentAlbumArtUrl) {
        currentAlbumArtUrl = info.artUrl || '';
        updateAmbientBackdrop(currentAlbumArtUrl);
        updateAlbumAccent(currentAlbumArtUrl);
        const headerArt = document.getElementById('header-album-art');
        const thumb = info.thumbUrl || info.artUrl;
        if (headerArt) {
            if (thumb) { headerArt.src = thumb; headerArt.style.display = 'block'; }
            else headerArt.style.display = 'none';
        }
    }
    const headerTitle = document.getElementById('header-title');
    const songInfo = info.artistName ? `${info.trackName} - ${info.artistName}` : info.trackName;
    if (headerTitle) headerTitle.innerText = songInfo;

    const trackId = info.trackId;
    const lyricsMissing = !parsedLyrics || parsedLyrics.length === 0;
    if ((trackId === lastTrackId && !lyricsMissing) || fetchingTrackId === trackId) return;

    lastTrackId = trackId;
    fetchingTrackId = trackId;
    try {
        const offset = getEffectiveSyncOffset();
        const offsetSlider = document.getElementById('sync-offset-slider');
        if (offsetSlider) offsetSlider.value = offset;
        const offsetVal = document.getElementById('sync-offset-val');
        if (offsetVal) offsetVal.innerText = `${offset > 0 ? '+' : ''}${offset}ms`;

        updateUI(songInfo, 'Searching for lyrics...');
        lastActiveIndex = -1;
        resolveLikeTarget(info);

        const cached = await getCachedLyrics(info.trackName, info.primaryArtist);
        let result;
        if (cached) {
            result = { lines: cached.lines };
        } else {
            lastSearchTrackName = info.trackName;
            lastSearchArtistName = info.primaryArtist;
            result = await fetchLyrics(info.trackName, info.primaryArtist);
        }
        if (lastTrackId !== trackId) return; // track changed while fetching
        parsedLyrics = result.lines;
        if (isTranslationActive) await translateLyrics(parsedLyrics);
        renderLyrics(parsedLyrics);
        fitSongFontSize();
        updateUI(songInfo, null);
        const isError = result.lines.length === 0 || (result.lines.length === 1 && result.lines[0].text === "Lyrics not found for this track.");
        if (isError) {
            showManualSearchPanel(info.primaryArtist, info.trackName);
        } else {
            hideManualSearchPanel();
            if (!cached) { try { await cacheLyrics(info.trackName, info.primaryArtist, result); } catch {} }
        }
    } finally {
        if (fetchingTrackId === trackId) fetchingTrackId = null;
    }
}

// The like button needs a Spotify track id; the media agent doesn't know it, so ask Spotify (only when connected)
async function resolveLikeTarget(info) {
    currentSpotifyTrackId = info.spotifyId || null;
    if (!accessToken) return;
    if (!currentSpotifyTrackId) {
        try {
            const res = await fetch('https://api.spotify.com/v1/me/player/currently-playing', {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (res.status !== 200) return;
            const data = await res.json();
            if (data && data.item && data.item.id && data.item.name.toLowerCase().trim() === (info.trackName || '').toLowerCase().trim()) currentSpotifyTrackId = data.item.id;
        } catch (e) {}
    }
    if (currentSpotifyTrackId) checkTrackLikedStatus(currentSpotifyTrackId);
}

// --- Media agent: Spotify desktop via Windows media controls (no login) + beat capture + keep-awake ---
let mediaAgent = null;
let mediaAgentActive = false;
let mediaAgentBuffer = '';
let mediaAgentRestarts = 0;
let agentLocalSpotify = false;   // Spotify desktop app is open on this PC
let agentLocalPlaying = false;   // ...and playing
let lastAgentState = null;
let agentArt = '';
let apiIdle = true;              // the Web API's last poll found nothing playing

async function startMediaAgent() {
    try {
        mediaAgentBuffer = '';
        mediaAgent = await Neutralino.os.spawnProcess(`"${window.NL_PATH}/media_agent.exe" -ParentPid ${window.NL_PID}`);
    } catch (e) {
        mediaAgent = null;
        onMediaAgentUnavailable();
    }
}

function sendAgent(command) {
    if (!mediaAgent) return;
    Neutralino.os.updateSpawnedProcess(mediaAgent.id, 'stdIn', command + '\n').catch(() => {});
}

Neutralino.events.on('spawnedProcess', (evt) => {
    if (!mediaAgent || !evt.detail || evt.detail.id !== mediaAgent.id) return;
    if (evt.detail.action === 'stdOut') {
        mediaAgentBuffer += evt.detail.data;
        let nl;
        while ((nl = mediaAgentBuffer.indexOf('\n')) >= 0) {
            const line = mediaAgentBuffer.slice(0, nl).trim();
            mediaAgentBuffer = mediaAgentBuffer.slice(nl + 1);
            if (line) { try { handleAgentMessage(JSON.parse(line)); } catch (e) {} }
        }
    } else if (evt.detail.action === 'exit') {
        mediaAgent = null;
        mediaAgentActive = false;
        if (isExiting) return;
        if (mediaAgentRestarts++ < 3) setTimeout(startMediaAgent, 2000);
        else onMediaAgentUnavailable();
    }
});

function onMediaAgentUnavailable() {
    mediaAgentActive = false;
    if (accessToken) startPlaybackMonitoring();
    else showAuthRequired();
}

function handleAgentMessage(msg) {
    switch (msg.type) {
        case 'ready':
            mediaAgentActive = true;
            mediaAgentRestarts = 0;
            hideAuthRequired();
            if (!lastTrackId) updateUI(EMPTY_TITLE, EMPTY_HINT);
            sendAgent(`beat ${currentConfig.beat_glow ? 'on' : 'off'}`);
            sendAgent(`awake ${currentConfig.keep_awake ? 'on' : 'off'}`);
            startLyricsSyncLoop();
            break;
        case 'state':
            if (msg.art !== undefined) agentArt = msg.art || '';
            msg.receivedAt = Date.now();
            lastAgentState = msg;
            agentLocalSpotify = !!(msg.active && msg.title);
            agentLocalPlaying = agentLocalSpotify && !!msg.playing;
            // Spotify playing on this PC: this is instant (~250ms), so it wins even when logged in.
            // Otherwise, logged in, the Web API is the source (phone/Connect) unless it reports nothing.
            if (accessToken && !apiIdle && !agentLocalPlaying) return;
            applyAgentState(msg);
            break;
        case 'level':
            beatGlowTarget = msg.beat ? 1 : Math.max(beatGlowTarget, (msg.v || 0) * 0.55);
            break;
        case 'error':
            onMediaAgentUnavailable();
            break;
    }
}

// Playback controls go through Windows media controls when available (works without Premium/login)
function applyAgentState(msg) {
    if (!msg.active || !msg.title) {
        if (lastTrackId) clearPlaybackUI();
        return;
    }
    const artist = msg.artist || '';
    const primaryArtist = artist.split(/,| & | feat\.? | ft\.? /i)[0].trim() || artist;
    applyPlayback({
        trackId: `${msg.title}|${artist}`,
        trackName: msg.title,
        artistName: artist,
        primaryArtist,
        artUrl: agentArt,
        // a cached state may be seconds old: advance the position by the time since it arrived
        progressMs: (msg.positionMs || 0) + (msg.playing ? Date.now() - msg.receivedAt : 0),
        playing: !!msg.playing,
        durationMs: msg.durationMs || 0,
        spotifyId: null
    });
}

// Local Spotify is controlled instantly through Windows; playback on another device (phone) needs the Web API.
function useAgentControls() {
    if (!mediaAgentActive) return false;
    if (!accessToken) return true;
    return agentLocalPlaying || (agentLocalSpotify && !isPlaying);
}
async function controlPlayback(agentCmd, spotifyAction, method) {
    if (useAgentControls()) sendAgent(agentCmd);
    else await spotifyControl(spotifyAction, method);
    setTimeout(pollPlaybackStatusOnce, 300);
}

// --- Beat-synced edge glow, confined to this window ---
let beatGlowLevel = 0;
let beatGlowTarget = 0;
const beatGlowEl = document.getElementById('beat-glow');
function applyBeatGlowSetting() {
    updateBeatGlowVisibility();
    sendAgent(`beat ${currentConfig.beat_glow ? 'on' : 'off'}`);
}
function updateBeatGlowVisibility() {
    if (beatGlowEl) beatGlowEl.classList.toggle('on', !!currentConfig.beat_glow && isPlaying);
}
function tickBeatGlow() {
    if (!currentConfig.beat_glow || !beatGlowEl) return;
    updateBeatGlowVisibility();
    beatGlowLevel = Math.max(beatGlowTarget, beatGlowLevel * 0.9);
    beatGlowTarget *= 0.75;
    beatGlowEl.style.setProperty('--level', beatGlowLevel.toFixed(3));
}

// --- Album-cover colours: the most vivid hue of the artwork drives --accent ---
function updateAlbumAccent(url) {
    const container = document.getElementById('lyrics-container');
    if (container) container.dataset.albumColors = currentConfig.album_colors ? 'on' : 'off';
    if (!url || !currentConfig.album_colors) {
        document.documentElement.style.removeProperty('--accent');
        return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
        try {
            const size = 32;
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = size;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, size, size);
            const px = ctx.getImageData(0, 0, size, size).data;
            const buckets = Array.from({ length: 12 }, () => ({ score: 0, r: 0, g: 0, b: 0 }));
            for (let i = 0; i < px.length; i += 4) {
                const r = px[i], g = px[i + 1], b = px[i + 2];
                const max = Math.max(r, g, b), min = Math.min(r, g, b);
                const v = max / 255, sat = max ? (max - min) / max : 0;
                if (v < 0.25 || sat < 0.25) continue;
                let h = 0;
                if (max === r) h = ((g - b) / (max - min)) % 6;
                else if (max === g) h = (b - r) / (max - min) + 2;
                else h = (r - g) / (max - min) + 4;
                const bucket = buckets[Math.floor(((h * 60 + 360) % 360) / 30)];
                const w = sat * v;
                bucket.score += w; bucket.r += r * w; bucket.g += g * w; bucket.b += b * w;
            }
            const best = buckets.reduce((a, c) => (c.score > a.score ? c : a));
            if (best.score < 1) { document.documentElement.style.removeProperty('--accent'); return; }
            let r = best.r / best.score, g = best.g / best.score, b = best.b / best.score;
            const lift = 220 / Math.max(r, g, b, 1); // keep it bright enough to read over the dark glass
            if (lift > 1) { r *= lift; g *= lift; b *= lift; }
            // Dark hues (deep blue, purple) still read poorly over a tinted backdrop: mix toward white up to ~60% luminance
            const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
            if (lum < 0.6) { const t = (0.6 - lum) / (1 - lum); r += (255 - r) * t; g += (255 - g) * t; b += (255 - b) * t; }
            document.documentElement.style.setProperty('--accent', `${Math.round(Math.min(255, r))}, ${Math.round(Math.min(255, g))}, ${Math.round(Math.min(255, b))}`);
        } catch (e) {
            document.documentElement.style.removeProperty('--accent');
        }
    };
    img.src = url;
}

// --- Lyric styles ---
function applyLyricStyle() {
    const style = currentConfig.lyric_style || 'classic';
    if (!lyricsTextEl) return;
    [...lyricsTextEl.classList].filter(c => c.startsWith('style-')).forEach(c => lyricsTextEl.classList.remove(c));
    lyricsTextEl.classList.add(`style-${style}`); // keeps .untimed
    lyricsTextEl.classList.toggle('single-line', isSingleLineStyle(style));
    lyricsTextEl.classList.toggle('scatter', style === 'kinetic' && !!currentConfig.kinetic_scatter);
    const scatterRow = document.getElementById('kinetic-scatter-row');
    if (scatterRow) scatterRow.style.display = style === 'kinetic' ? '' : 'none';
    fitSongFontSize();
}

// Glow strength and background intensity sliders (10-100%)
// Collapsible settings sections: remember which are open (per viewer; Appearance open on first run)
(function setupSettingsSections() {
    let open;
    try { open = JSON.parse(localStorage.getItem('settings_open_sections') || 'null'); } catch (e) { open = null; }
    if (!Array.isArray(open)) open = ['appearance'];
    document.querySelectorAll('.settings-section').forEach(sec => {
        sec.open = open.includes(sec.dataset.section);
        sec.querySelector('summary').addEventListener('mousedown', (e) => e.stopPropagation());
        sec.addEventListener('toggle', () => {
            const now = [...document.querySelectorAll('.settings-section[open]')].map(x => x.dataset.section);
            try { localStorage.setItem('settings_open_sections', JSON.stringify(now)); } catch (e) {}
        });
    });
})();

function updateSubSettings() {
    document.querySelectorAll('.sub-setting[data-depends]').forEach(el => {
        const box = document.getElementById(el.dataset.depends);
        el.style.display = box && !box.checked ? 'none' : '';
    });
}
document.querySelectorAll('.sub-setting[data-depends]').forEach(el => {
    const box = document.getElementById(el.dataset.depends);
    if (box) box.addEventListener('change', updateSubSettings);
});

function applyStrengths() {
    updateSubSettings();
    const root = document.documentElement.style;
    root.setProperty('--glow-strength', String((currentConfig.glow_strength || 70) / 100));
    root.setProperty('--backdrop-strength', String((currentConfig.backdrop_strength || 70) / 100));
    [['glow-strength', currentConfig.glow_strength], ['backdrop-strength', currentConfig.backdrop_strength]].forEach(([id, v]) => {
        const slider = document.getElementById(`${id}-slider`);
        const label = document.getElementById(`${id}-val`);
        if (slider) slider.value = v;
        if (label) label.innerText = `${v}%`;
    });
}
[['glow-strength-slider', 'glow_strength'], ['backdrop-strength-slider', 'backdrop_strength']].forEach(([id, key]) => {
    const slider = document.getElementById(id);
    if (!slider) return;
    slider.addEventListener('mousedown', (e) => e.stopPropagation());
    slider.addEventListener('input', (e) => { currentConfig[key] = parseInt(e.target.value, 10); applyStrengths(); });
    slider.addEventListener('change', saveConfig);
});

// --- Display picker ---
let knownDisplays = [];
async function populateDisplaySelect() {
    const select = document.getElementById('display-select');
    if (!select || window.NL_MODE !== 'window') return;
    try {
        const res = await Neutralino.os.execCommand(`"${window.NL_PATH}/window_utils.exe" -Action list-displays`);
        knownDisplays = JSON.parse(res.stdOut.trim());
        const pos = await Neutralino.window.getPosition();
        const size = await Neutralino.window.getSize();
        const cx = pos.x + size.width / 2, cy = pos.y + size.height / 2;
        select.innerHTML = '';
        knownDisplays.forEach((d, i) => {
            const opt = document.createElement('option');
            opt.value = String(i);
            opt.textContent = `Display ${i + 1}${d.primary ? ' (main)' : ''} - ${d.width}x${d.height}`;
            if (cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height) opt.selected = true;
            select.appendChild(opt);
        });
        select.disabled = knownDisplays.length < 2;
    } catch (e) {}
}

const displaySelect = document.getElementById('display-select');
if (displaySelect) {
    displaySelect.addEventListener('mousedown', (e) => e.stopPropagation());
    displaySelect.addEventListener('change', async (e) => {
        const d = knownDisplays[parseInt(e.target.value, 10)];
        if (!d) return;
        try {
            const size = await Neutralino.window.getSize();
            const w = Math.min(size.width, d.width), h = Math.min(size.height, d.height);
            await Neutralino.window.setSize({ width: w, height: h });
            await Neutralino.window.move(Math.round(d.x + (d.width - w) / 2), Math.round(d.y + (d.height - h) / 2));
            queueWindowBoundsSave(); // remembered; validate-bounds re-centres on the main display if it's unplugged
        } catch (err) {}
    });
}

function updateAccountUI() {
    const connectBtn = document.getElementById('connect-account-btn');
    const disconnectBtn = document.getElementById('disconnect-account-btn');
    const likeBtn = document.getElementById('like-btn');
    if (connectBtn) connectBtn.style.display = accessToken ? 'none' : 'block';
    if (disconnectBtn) disconnectBtn.style.display = accessToken ? 'block' : 'none';
    if (likeBtn) likeBtn.style.display = accessToken ? '' : 'none';
}

async function fetchLyrics(trackName, artistName) {
    try {
        // Secure UTF-8 Base64 args - safe for non-ASCII track and artist names
        const payload = toBase64Utf8(JSON.stringify({
            track: (trackName || '').substring(0, 200),
            artist: (artistName || '').substring(0, 200),
            providers: currentConfig.provider_order
        }));
        const command = `chcp 65001 >nul && "${window.NL_PATH}/fetch_lyrics.exe" -EncodedArgs ${payload}`;
        const result = await Neutralino.os.execCommand(command);
        if (!result.stdOut) throw new Error('Empty lyrics response');
        let data;
        try { data = JSON.parse(result.stdOut.trim()); } catch { throw new Error('Invalid lyrics JSON'); }
        if (data && data.lyrics) {
            if (data.synced) return { synced: true, lines: parseSyncedLyrics(data.lyrics) };
            else return { synced: false, lines: parsePlainLyrics(data.lyrics) };
        }
    } catch (err) { console.debug('Lyrics query note:', err.message || err); }
    return { synced: false, lines: [{ time: -1, text: "Lyrics not found for this track." }] };
}

function parseSyncedLyrics(syncedLyrics) {
    if (!syncedLyrics) return [];
    const lines = syncedLyrics.split('\n');
    const parsed = [];
    const tagRegex = /\[(\d+):(\d+)(?:[\.:](\d+))?\]/g;
    
    for (let line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        
        // Match all timestamp tags in the line (supports multiple e.g. [00:12.34][00:15.34] text)
        const timestamps = [];
        let match;
        tagRegex.lastIndex = 0;
        while ((match = tagRegex.exec(trimmed)) !== null) {
            const minutes = parseInt(match[1], 10);
            const seconds = parseInt(match[2], 10);
            const msStr = match[3] || '0';
            const ms = parseInt(msStr.padEnd(3, '0').substring(0, 3), 10);
            const totalMs = (minutes * 60 + seconds) * 1000 + ms;
            timestamps.push(totalMs);
        }
        
        if (timestamps.length > 0) {
            const rawText = trimmed.replace(/\[\d+:\d+(?:[\.:]\d+)?\]/g, '').trim();
            if (rawText) {
                const words = parseEnhancedLrcLine(timestamps[0], rawText);
                for (let totalMs of timestamps) {
                    if (words) {
                        const cleanText = rawText.replace(/<[0-9]{2}:[0-9]{2}[.:][0-9]{2,3}>/g, '').trim();
                        parsed.push({ time: totalMs, text: cleanText, words });
                    } else {
                        parsed.push({ time: totalMs, text: rawText });
                    }
                }
            }
        }
    }
    
    // Sort all parsed lines by timestamp ascending
    parsed.sort((a, b) => a.time - b.time);
    return parsed;
}

function parsePlainLyrics(plainLyrics) {
    if (!plainLyrics) return [];
    return plainLyrics.split('\n').map(l => ({ time: -1, text: l.trim() })).filter(l => l.text);
}

// Most providers time whole lines only. Spread the words across most of the line (85% of the time until
// the next line, at most 0.7s a word so an instrumental gap doesn't stretch them) so the word-level styles
// (Kinetic, Typewriter) work on every timed song. ponytail: even spacing, not real vocal timing; real
// word timing (NetEase "yrc") would be the upgrade.
function estimateWordTimes(text, start, next) {
    const words = text.split(/\s+/).filter(Boolean);
    const gap = next > start ? (next - start) * 0.85 : Infinity;
    const step = Math.min(gap, words.length * 700) / Math.max(1, words.length);
    return words.map((w, i) => ({ text: w, time: Math.round(start + i * step) }));
}

// Typewriter types letter by letter: each letter (grapheme, so Devanagari clusters stay whole) gets a time
// spread over 85% of its word's duration (at most 0.6s a word).
const graphemes = (typeof Intl !== 'undefined' && Intl.Segmenter) ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
function letterSpans(text, start, end) {
    const chars = graphemes ? [...graphemes.segment(text)].map(g => g.segment) : Array.from(text);
    const step = Math.min(Math.max(0, end - start), 600) * 0.85 / Math.max(1, chars.length);
    return chars.map((c, i) => `<span class="ch" data-time="${Math.round(start + i * step)}">${escapeHtml(c)}</span>`).join('');
}

function renderLyrics(parsedLines) {
    lyricsTextEl.innerHTML = '';
    lyricsTextEl.classList.toggle('untimed', !parsedLines.some(l => l.time !== -1));

    parsedLines.forEach((line, index) => {
        const el = document.createElement('div');
        el.className = 'lyric-line';
        const nextTimed = parsedLines.slice(index + 1).find(l => l.time !== -1);
        const realWords = line.words && line.words.length > 0;
        const words = realWords ? line.words
            : (line.time !== -1 && line.text) ? estimateWordTimes(line.text, line.time, nextTimed ? nextTimed.time : -1) : null;

        if (words) {
            const cls = realWords ? 'word' : 'word est';
            const lineEnd = nextTimed ? nextTimed.time : words[words.length - 1].time + 700;
            el.innerHTML = words.map((w, i) => {
                const end = i + 1 < words.length ? words[i + 1].time : lineEnd;
                return `<span class="${cls}" data-time="${w.time}">${letterSpans(w.text, w.time, end)}</span>`;
            }).join(' ');
        } else {
            el.innerText = line.text || (line.time !== -1 ? '\u266A' : ' '); // timed empty line = instrumental break
        }

        if (isTranslationActive && line.translation) {
            const transDiv = document.createElement('span');
            transDiv.className = 'translation-text';
            
            if (containsDevanagari(line.text)) {
                const translit = transliterateHindi(line.text);
                transDiv.innerText = `${translit}\n(${line.translation})`;
            } else {
                transDiv.innerText = line.translation;
            }
            el.appendChild(transDiv);
        }

        if (line.time !== -1) {
            el.dataset.time = line.time;
            el.title = `Click to play from ${formatTime(line.time)}`;
            el.addEventListener('click', async (e) => {
                e.stopPropagation();
                await seekToLyricLine(line.time, el);
            });
        }
        el.id = `line-${index}`;
        lyricsTextEl.appendChild(el);
    });
}

function formatTime(ms) {
    const totalSecs = Math.floor(Math.max(0, ms) / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

async function seekToLyricLine(timeMs, el) {
    if ((!accessToken && !mediaAgentActive) || timeMs < 0) return;

    if (el) {
        el.classList.add('seeking');
        setTimeout(() => el.classList.remove('seeking'), 400);
    }

    // Optimistic progress update for immediate response
    const effectiveOffset = getEffectiveSyncOffset();
    progressMsLastPoll = Math.max(0, timeMs - effectiveOffset);
    timestampLastPoll = Date.now();
    highlightActiveLyric(timeMs);

    showToast(`Jumped to ${formatTime(timeMs)}`);

    try {
        if (useAgentControls()) sendAgent(`seek ${Math.max(0, Math.round(timeMs))}`);
        else await spotifyControl(`seek?position_ms=${timeMs}`, 'PUT');
    } catch (err) {
        console.warn('Click-to-seek failed:', err);
    }
}

// Per-song offsets are keyed by title|artist so they apply whichever source (PC or Spotify servers) reported the song
function songKey() {
    return currentTrackName ? `${currentTrackName}|${currentPrimaryArtist}`.toLowerCase().trim() : null;
}

function getEffectiveSyncOffset() {
    const key = songKey();
    if (key && currentConfig.song_offsets && currentConfig.song_offsets[key] !== undefined) {
        return currentConfig.song_offsets[key];
    }
    return currentConfig.sync_offset;
}

// User scroll tracking to prevent scroll hijacking
let lastUserScrollTime = 0;
if (lyricsTextEl) {
    ['wheel', 'touchmove', 'pointerdown'].forEach(evt => {
        lyricsTextEl.addEventListener(evt, () => {
            lastUserScrollTime = Date.now();
        }, { passive: true });
    });
}

function startLyricsSyncLoop() {
    if (animationFrameId) cancelAnimationFrame(animationFrameId);
    function update() {
        tickBeatGlow();
        if (accessToken || mediaAgentActive) {
            let currentProgress = progressMsLastPoll + getEffectiveSyncOffset();
            if (isPlaying) currentProgress += (Date.now() - timestampLastPoll);
            highlightActiveLyric(currentProgress);

            const progressBar = document.getElementById('progress-bar');
            if (progressBar && trackDurationMs > 0) {
                const pct = Math.min(100, (currentProgress / trackDurationMs) * 100);
                progressBar.style.width = `${pct}%`;
            }

            if (currentConfig.streamer_mode) {
                updateObsServerState();
            }
        }
        animationFrameId = requestAnimationFrame(update);
    }
    animationFrameId = requestAnimationFrame(update);
}

// Single-line styles start at the same size as Classic's current line and keep ONE size per song: shrunk
// only if the song's longest line (Spotlight and scattered Kinetic: longest word) wouldn't fit, so it never jumps.
function isSingleLineStyle(style) { return ['minimal', 'kinetic', 'spotlight', 'typewriter'].includes(style); }
function fitSongFontSize() {
    lyricsTextEl.style.removeProperty('--single-size');
    const style = currentConfig.lyric_style;
    if (!isSingleLineStyle(style) || lyricsTextEl.classList.contains('untimed') || !parsedLyrics.length) return;
    // Same starting size as Classic's current line: font size x "Current line size"
    const rootStyle = getComputedStyle(document.documentElement);
    const base = (parseFloat(rootStyle.getPropertyValue('--font-size')) || 13) * (parseFloat(rootStyle.getPropertyValue('--active-scale')) || 1);
    // Spotlight and scattered Kinetic show words on their own, so fit the longest word instead of the longest line
    const words = style === 'spotlight' || lyricsTextEl.classList.contains('scatter');
    const texts = words ? parsedLyrics.flatMap(l => (l.text || '').split(/\s+/)) : parsedLyrics.map(l => l.text || '');
    const longest = [...new Set(texts)].filter(Boolean).sort((x, y) => y.length - x.length).slice(0, 6); // ponytail: char count as a width proxy
    const probe = document.createElement('div');
    probe.className = 'lyric-line';
    probe.style.cssText = `position:absolute;visibility:hidden;left:0;top:0;transition:none;animation:none;transform:none;font-weight:700;${words ? 'white-space:nowrap;width:max-content;' : `width:${lyricsTextEl.clientWidth * 0.9}px;max-width:none;`}`;
    lyricsTextEl.appendChild(probe);
    const roomH = lyricsTextEl.clientHeight - 16, roomW = lyricsTextEl.clientWidth * 0.9;
    let size = Math.round(base);
    for (const t of longest) {
        probe.textContent = t;
        probe.style.fontSize = `${size}px`;
        while (size > 11 && (probe.offsetHeight > roomH || (words && probe.offsetWidth > roomW))) { size--; probe.style.fontSize = `${size}px`; }
    }
    probe.remove();
    lyricsTextEl.style.setProperty('--single-size', `${size}px`);
    lastScatterLine = null; // sizes changed: lay the current line out again
}
window.addEventListener('resize', () => { clearTimeout(fitSongFontSize.t); fitSongFontSize.t = setTimeout(fitSongFontSize, 150); });

// Kinetic "Scatter words": when a line starts, give each of its words a random spot inside the window that
// doesn't overlap the words already placed (best of 40 tries), so the words don't jump while the line plays.
var lastScatterLine = null; // var: may be read before this line runs
function scatterLine(lineEl) {
    if (!lyricsTextEl.classList.contains('scatter') || lineEl === lastScatterLine) return;
    lastScatterLine = lineEl;
    const W = lyricsTextEl.clientWidth, H = lyricsTextEl.clientHeight, gap = 6;
    const rand = (lo, hi) => hi > lo ? lo + Math.random() * (hi - lo) : (lo + hi) / 2;
    const placed = [];
    const overlap = (a, b) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l) + gap) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t) + gap);
    lineEl.querySelectorAll('.word').forEach(span => {
        const w = span.offsetWidth, h = span.offsetHeight;
        let best = null, bestCost = Infinity;
        for (let i = 0; i < 40 && bestCost > 0; i++) {
            const x = rand(w / 2 + 8, W - w / 2 - 8), y = rand(h / 2 + 4, H - h / 2 - 4);
            const box = { l: x - w / 2, r: x + w / 2, t: y - h / 2, b: y + h / 2, x, y };
            const cost = placed.reduce((sum, p) => sum + overlap(box, p), 0);
            if (cost < bestCost) { best = box; bestCost = cost; }
        }
        placed.push(best);
        span.style.setProperty('--fx', `${best.x}px`);
        span.style.setProperty('--fy', `${best.y}px`);
    });
}

function centerLyricLine(el) {
    const listRect = lyricsTextEl.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const top = lyricsTextEl.scrollTop + (elRect.top - listRect.top) - (lyricsTextEl.clientHeight - elRect.height) / 2;
    lyricsTextEl.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    const container = document.getElementById('lyrics-container');
    if (container && container.scrollTop) container.scrollTop = 0;
    if (document.scrollingElement && document.scrollingElement.scrollTop) document.scrollingElement.scrollTop = 0;
}

function highlightActiveLyric(currentProgress) {
    let activeIndex = -1;
    for (let i = 0; i < parsedLyrics.length; i++) {
        const t = parsedLyrics[i].time;
        if (t !== -1 && t <= currentProgress) {
            activeIndex = i;
        }
    }

    if (activeIndex !== -1) {
        if (activeIndex !== lastActiveIndex) {
            if (lastActiveIndex !== -1) {
                const prev = document.getElementById(`line-${lastActiveIndex}`);
                if (prev) prev.classList.remove('active');
            }
            lyricsTextEl.querySelectorAll('.lyric-line').forEach((lineEl, i) => {
                const d = Math.abs(i - activeIndex);
                lineEl.classList.toggle('past', i < activeIndex);
                lineEl.classList.toggle('near-1', d === 1);
                lineEl.classList.toggle('near-2', d === 2);
            });
            const activeEl = document.getElementById(`line-${activeIndex}`);
            if (activeEl) {
                activeEl.classList.add('active');
                // Only auto-scroll if user hasn't manually scrolled in the last 3 seconds
                if (Date.now() - lastUserScrollTime > 3000) {
                    // Scroll only the lyrics list. scrollIntoView would also scroll the overflow:hidden
                    // container/page and push the top bar (drag handle, settings, close) out of view.
                    centerLyricLine(activeEl);
                }
            }
            lastActiveIndex = activeIndex;
        }
        
        const activeEl = document.getElementById(`line-${activeIndex}`);
        if (activeEl) {
            // .active = already sung; .cur = being sung now
            const wordSpans = activeEl.querySelectorAll('.word');
            let cur = -1;
            wordSpans.forEach((span, i) => {
                const sung = currentProgress >= parseInt(span.getAttribute('data-time'), 10);
                span.classList.toggle('active', sung);
                if (sung) cur = i;
            });
            wordSpans.forEach((span, i) => span.classList.toggle('cur', i === cur));
            scatterLine(activeEl);
            // Typewriter: reveal letters by time; the caret follows the last typed letter
            if (currentConfig.lyric_style === 'typewriter') {
                let last = null;
                activeEl.querySelectorAll('.ch').forEach(ch => {
                    const on = currentProgress >= parseInt(ch.dataset.time, 10);
                    ch.classList.toggle('on', on);
                    ch.classList.remove('caret');
                    if (on) last = ch;
                });
                if (last) last.classList.add('caret');
            }
        }
    } else if (parsedLyrics.length > 0 && parsedLyrics[0].time > 0) {
        // Song is in instrumental intro before the first lyric line
        if (lastActiveIndex !== -1) {
            const prev = document.getElementById(`line-${lastActiveIndex}`);
            if (prev) prev.classList.remove('active');
            lastActiveIndex = -1;
        }
    }
}

// Resize logic
const resizeHandle = document.getElementById('resize-handle');
let isResizing=false, startWidth, startHeight, startX, startY;
resizeHandle.addEventListener('pointerdown', async (e)=>{
    isResizing=true;
    try {
        const size = await Neutralino.window.getSize();
        startWidth=size.width; startHeight=size.height; startX=e.screenX; startY=e.screenY;
        resizeHandle.setPointerCapture(e.pointerId);
    } catch{}
    e.preventDefault();
});
resizeHandle.addEventListener('pointermove', async (e)=>{
    if(!isResizing) return;
    const diffX=e.screenX-startX, diffY=e.screenY-startY;
    try { 
        await Neutralino.window.setSize({ width: Math.max(280,startWidth+diffX), height: Math.max(180,startHeight+diffY) }); 
        updateResponsiveFontSize();
    } catch{}
});
const stopResizing = (e)=>{ if(isResizing){ isResizing=false; try{ resizeHandle.releasePointerCapture(e.pointerId);}catch{}}};
resizeHandle.addEventListener('pointerup', stopResizing);
resizeHandle.addEventListener('pointercancel', stopResizing);
window.addEventListener('blur', stopResizing);

async function onStart() {
    await initDataDir();
    await loadConfig();
    await loadLyricsCache();
    await restoreWindowGeometry();
    applySettings();
    setupWindowBoundsListeners();
    checkForUpdates();
    await loadEnv();
    updateAccountUI();
    startMediaAgent();

    const session = await loadSession();
    if (session && session.refreshToken) {
        // If access token is missing or expires within 5 minutes, refresh it now
        if (!session.accessToken || Date.now() > (session.expiresAt - 300000)) {
            try {
                hideAuthRequired();
                if (!mediaAgentActive) updateUI('Connecting to Spotify...', 'Refreshing your login...');
                await refreshSpotifyToken();
                startPlaybackMonitoring();
            } catch (err) {
                console.error('Failed to refresh on start:', err);
                if (err.message && (err.message.includes('revoked') || !session.refreshToken)) {
                    showAuthRequired();
                    return;
                }
                // If offline / transient error, attempt playback monitoring with existing token or wait
                startPlaybackMonitoring();
            }
        } else {
            accessToken = session.accessToken;
            scheduleProactiveRefresh(session.expiresAt);
            hideAuthRequired();
            if (!mediaAgentActive) updateUI('Connecting to Spotify...', 'Restoring your login...');
            startPlaybackMonitoring();
        }
    } else {
        showAuthRequired();
    }
}
function setupContextMenu() {
    const contextMenu=document.getElementById('context-menu');
    const copyBtn=document.getElementById('copy-lyrics-btn');
    window.addEventListener('contextmenu',(e)=>{
        e.preventDefault();
        const hasNoLyrics = parsedLyrics.length===0 || (parsedLyrics.length===1 && parsedLyrics[0].text==="Lyrics not found for this track.");
        if (hasNoLyrics) { copyBtn.classList.add('disabled'); copyBtn.querySelector('span').innerText='No Lyrics to Copy'; }
        else { copyBtn.classList.remove('disabled'); copyBtn.querySelector('span').innerText='Copy Lyrics'; }
        contextMenu.style.left=`${e.clientX}px`; contextMenu.style.top=`${e.clientY}px`; contextMenu.style.display='block';
    });
    window.addEventListener('click',(e)=>{ if(e.target.closest('#copy-lyrics-btn')) return; contextMenu.style.display='none'; });
    copyBtn.addEventListener('click', async ()=>{
        if(copyBtn.classList.contains('disabled')) return;
        try {
            const text = parsedLyrics.map(l=>l.text).join('\n');
            await Neutralino.clipboard.writeText(text);
            copyBtn.querySelector('span').innerText='Copied!'; copyBtn.style.color='#1DB954';
            setTimeout(()=>{ copyBtn.querySelector('span').innerText='Copy Lyrics'; copyBtn.style.color=''; contextMenu.style.display='none'; },1000);
        } catch { contextMenu.style.display='none'; }
    });
}
setupContextMenu();
setupManualSearch();
loginBtn.onclick = performLogin;
onStart();

// ─── Manual Search Fallback ───
function showManualSearchPanel(artistName, trackName) {
    if (!manualSearchPanel) return;
    manualSearchInput.value = `${artistName} - ${trackName}`;
    manualSearchPanel.style.display = 'block';
    // Reset LRC paste state
    lrcPasteArea.style.display = 'none';
    lrcPasteActions.style.display = 'none';
    lrcPasteArea.value = '';
}

function hideManualSearchPanel() {
    if (!manualSearchPanel) return;
    manualSearchPanel.style.display = 'none';
    lrcPasteArea.style.display = 'none';
    lrcPasteActions.style.display = 'none';
    lrcPasteArea.value = '';
}

async function performManualSearch() {
    const query = manualSearchInput.value.trim();
    if (!query) return;

    // Parse "Artist - Title" or just use as title
    let artist, title;
    const dashIndex = query.indexOf(' - ');
    if (dashIndex > 0) {
        artist = query.substring(0, dashIndex).trim();
        title = query.substring(dashIndex + 3).trim();
    } else {
        artist = lastSearchArtistName || '';
        title = query;
    }

    if (!title) return;

    // Show searching state
    displayPlaceholderLyric('Searching...');
    hideManualSearchPanel();

    const result = await fetchLyrics(title, artist);
    parsedLyrics = result.lines;
    if (isTranslationActive) {
        await translateLyrics(parsedLyrics);
    }
    renderLyrics(parsedLyrics);

    const isError = result.lines.length===0 || (result.lines.length===1 && result.lines[0].text==="Lyrics not found for this track.");
    if (isError) {
        showManualSearchPanel(artist, title);
    } else {
        // Cache under both original and manual search keys
        try { await cacheLyrics(title, artist, result); } catch {}
        if (lastSearchTrackName && lastSearchArtistName) {
            try { await cacheLyrics(lastSearchTrackName, lastSearchArtistName, result); } catch {}
        }
    }
}

function applyPastedLrc(lrcContent) {
    if (!lrcContent || !lrcContent.trim()) return;

    const isSynced = /^\[\d+:\d+/.test(lrcContent.trim());
    if (isSynced) {
        parsedLyrics = parseSyncedLyrics(lrcContent);
    } else {
        parsedLyrics = parsePlainLyrics(lrcContent);
    }

    if (parsedLyrics.length === 0) {
        parsedLyrics = [{ time: -1, text: 'Could not parse pasted content.' }];
    }

    if (isTranslationActive) {
        translateLyrics(parsedLyrics);
    }
    renderLyrics(parsedLyrics);
    hideManualSearchPanel();

    // Cache the pasted lyrics for this track
    if (lastSearchTrackName && lastSearchArtistName) {
        const result = { synced: isSynced, lines: parsedLyrics };
        try { cacheLyrics(lastSearchTrackName, lastSearchArtistName, result); } catch {}
    }
}

function setupManualSearch() {
    if (!manualSearchBtn) return;

    // Search button click
    manualSearchBtn.addEventListener('click', performManualSearch);

    // Enter key in search input
    manualSearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            performManualSearch();
        }
    });

    // Paste LRC toggle
    pasteLrcBtn.addEventListener('click', () => {
        const isVisible = lrcPasteArea.style.display !== 'none';
        lrcPasteArea.style.display = isVisible ? 'none' : 'block';
        lrcPasteActions.style.display = isVisible ? 'none' : 'flex';
        if (!isVisible) lrcPasteArea.focus();
    });

    // Apply pasted LRC
    lrcApplyBtn.addEventListener('click', () => {
        applyPastedLrc(lrcPasteArea.value);
    });

    // Cancel paste
    lrcCancelBtn.addEventListener('click', () => {
        lrcPasteArea.style.display = 'none';
        lrcPasteActions.style.display = 'none';
        lrcPasteArea.value = '';
    });
}
