// Hazy Desktop — Spotify widgets for the desktop.
// Three transparent, frameless widget windows (main box, queue, play bar) that sit at
// desktop level on your chosen monitor, fed live by the Spicetify desktop-bridge extension.

const { app, BrowserWindow, Tray, Menu, screen, globalShortcut, ipcMain, nativeImage, dialog } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn, execFile } = require("child_process");
const { createRelay } = require("./server");

const APP_VERSION = require("./package.json").version; // version of the code that's running (may be a downloaded update)
const UPDATE_REPO = "YoopYorp/hazy-desktop";           // GitHub repo whose releases carry updates
const UPDATE_ASSET = "hazy-desktop-app.json";
// small log for troubleshooting: %APPDATA%\Hazy Desktop\hazy.log
function logLine(...parts) {
  try {
    const file = path.join(app.getPath("userData"), "hazy.log");
    if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) fs.renameSync(file, file + ".old");
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${parts.join(" ")}\n`);
  } catch (e) {}
}
logLine("start", APP_VERSION, "from", __dirname);
let updateStatus = "Not checked yet";
let extensionStatus = "Not checked yet";

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const HIDE_HOTKEY = "Control+Alt+M";
const EDIT_HOTKEY = "Control+Alt+E";
const WIDGETS = {
  main:    { title: "Now playing", file: "main.html",    min: [420, 260] },
  queue:   { title: "Queue",       file: "queue.html",   min: [240, 240] },
  playbar: { title: "Play bar",    file: "playbar.html", min: [520, 90] },
};
const TINTS = { None: 0, Light: 0.18, Medium: 0.32, Strong: 0.5 };

const configPath = () => path.join(app.getPath("userData"), "layout.json");
let config = { displayId: null, tint: 0.18, lyricsScale: 1, locked: false, hidden: false, desktopLevel: true, widgets: {} };
let settingsWin = null;
const windows = {};
let tray = null;
let relay = null;
let editMode = false;
let spotifyConnected = false;
let extVersion = 0;

// ---------------------------------------------------------------- config
function loadConfig() {
  try { config = { ...config, ...JSON.parse(fs.readFileSync(configPath(), "utf8")) }; } catch (e) {}
}
let saveTimer = null;
function saveConfig() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(configPath()), { recursive: true }); fs.writeFileSync(configPath(), JSON.stringify(config, null, 2)); } catch (e) {}
  }, 300);
}

function targetDisplay() {
  const all = screen.getAllDisplays();
  return all.find((d) => d.id === config.displayId) ||
         all.find((d) => d.id !== screen.getPrimaryDisplay().id) ||
         screen.getPrimaryDisplay();
}

function defaultLayout(display) {
  const wa = display.workArea, m = 24;
  const playbar = { x: wa.x + m, width: wa.width - 2 * m, height: 120 };
  playbar.y = wa.y + wa.height - playbar.height - m;
  const top = wa.y + m, colH = playbar.y - m - top;
  const queueW = Math.max(300, Math.round(wa.width * 0.22));
  const queue = { x: wa.x + wa.width - queueW - m, y: top, width: queueW, height: colH };
  const main = { x: wa.x + m, y: top, width: queue.x - m - (wa.x + m), height: colH };
  return { main: { ...main, visible: true }, queue: { ...queue, visible: true }, playbar: { ...playbar, visible: true } };
}

function ensureLayout(reset) {
  const display = targetDisplay();
  config.displayId = display.id;
  const defaults = defaultLayout(display);
  for (const key of Object.keys(WIDGETS)) {
    const w = config.widgets[key];
    const onScreen = w && screen.getAllDisplays().some((d) => {
      const b = d.workArea;
      return w.x < b.x + b.width && w.x + w.width > b.x && w.y < b.y + b.height && w.y + w.height > b.y;
    });
    if (reset || !w || !onScreen) config.widgets[key] = defaults[key];
  }
  saveConfig();
}

// ---------------------------------------------------------------- desktop-level pinning (Win32)
let win32 = null;
try {
  if (process.platform === "win32") {
    const koffi = require("koffi");
    const user32 = koffi.load("user32.dll");
    win32 = {
      SetWindowPos: user32.func("bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)"),
      FindWindowW: user32.func("intptr_t __stdcall FindWindowW(str16 cls, str16 name)"),
      SetWindowLongPtrW: user32.func("intptr_t __stdcall SetWindowLongPtrW(intptr_t hWnd, int idx, intptr_t value)"),
    };
  }
} catch (e) { console.warn("Win32 helpers unavailable:", e.message); win32 = null; }

const hwndOf = (win) => {
  const buf = win.getNativeWindowHandle();
  return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
};

function pinToDesktop(win) {
  if (!win32 || !config.desktopLevel || editMode || win.isDestroyed()) return;
  try {
    const hwnd = hwndOf(win);
    // owner = the desktop (Progman): keeps widgets visible through Win+D / "Show desktop"
    const progman = win32.FindWindowW("Progman", null);
    if (progman) win32.SetWindowLongPtrW(hwnd, -8 /* GWLP_HWNDPARENT */, progman);
    // bottom of the z-order: behind every normal window
    win32.SetWindowPos(hwnd, 1 /* HWND_BOTTOM */, 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0010 /* NOMOVE|NOSIZE|NOACTIVATE */);
  } catch (e) { console.warn("pin failed:", e.message); }
}

// ---------------------------------------------------------------- widget windows
function createWidget(key) {
  const spec = WIDGETS[key];
  const b = config.widgets[key];
  const win = new BrowserWindow({
    x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height),
    minWidth: spec.min[0], minHeight: spec.min[1],
    frame: false, transparent: true, backgroundColor: "#00000000", hasShadow: false,
    resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    skipTaskbar: true, type: "toolbar", show: false, title: "Hazy " + spec.title,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, "widgets", spec.file));
  win.webContents.on("did-finish-load", () => {
    win.webContents.send("tint", config.tint);
    win.webContents.send("lyrics-scale", config.lyricsScale || 1);
    win.webContents.send("edit-mode", editMode);
  });
  win.once("ready-to-show", () => {
    if (!config.hidden && b.visible !== false) win.showInactive();
    pinToDesktop(win);
    applyLock(win);
  });
  win.on("blur", () => pinToDesktop(win));
  win.on("moved", () => rememberBounds(key));
  win.on("closed", () => { delete windows[key]; });
  windows[key] = win;
}

function rememberBounds(key) {
  const win = windows[key];
  if (!win || win.isDestroyed()) return;
  config.widgets[key] = { ...config.widgets[key], ...win.getBounds() };
  saveConfig();
}

function applyLock(win) {
  // locked = click-through: mouse goes straight to whatever is behind the widget
  win.setIgnoreMouseEvents(config.locked && !editMode);
}

function each(fn) { for (const [key, win] of Object.entries(windows)) if (win && !win.isDestroyed()) fn(win, key); }

function setHidden(hidden) {
  config.hidden = hidden;
  each((win, key) => {
    if (hidden) win.hide();
    else if (config.widgets[key].visible !== false) { win.showInactive(); pinToDesktop(win); }
  });
  saveConfig();
  buildMenu();
  sendSettingsState();
}

function setEditMode(on) {
  editMode = on;
  if (on && config.hidden) setHidden(false);
  each((win) => {
    win.webContents.send("edit-mode", on);
    applyLock(win);
    win.setAlwaysOnTop(on); // easier to arrange while editing
    if (!on) pinToDesktop(win);
  });
  buildMenu();
  sendSettingsState();
}

function setWidgetVisible(key, visible) {
  config.widgets[key].visible = visible;
  const win = windows[key];
  if (win && !win.isDestroyed()) {
    if (visible && !config.hidden) { win.showInactive(); pinToDesktop(win); } else win.hide();
  }
  saveConfig();
  buildMenu();
}

function moveToDisplay(display) {
  config.displayId = display.id;
  ensureLayout(true);
  each((win, key) => win.setBounds(config.widgets[key]));
  buildMenu();
}

function resetLayout() {
  ensureLayout(true);
  each((win, key) => win.setBounds(config.widgets[key]));
}

// resizing is done by the page (transparent windows can't use native resize borders)
const resizeStarts = new Map();
ipcMain.on("resize-start", (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (win) resizeStarts.set(win.id, win.getBounds());
});
ipcMain.on("resize-by", (e, dx, dy) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const start = win && resizeStarts.get(win.id);
  if (!start) return;
  const [minW, minH] = win.getMinimumSize();
  win.setBounds({ x: start.x, y: start.y, width: Math.max(minW, Math.round(start.width + dx)), height: Math.max(minH, Math.round(start.height + dy)) });
});
ipcMain.on("resize-end", (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win) return;
  resizeStarts.delete(win.id);
  const key = Object.keys(windows).find((k) => windows[k] === win);
  if (key) rememberBounds(key);
});
ipcMain.on("open-spotify", () => openSpotify());

// ---------------------------------------------------------------- Spicetify loader (installed by the app)
function run(cmd, args, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout }, (err, stdout, stderr) =>
      resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
  });
}

async function findSpicetify() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || "", "spicetify", "spicetify.exe"),
    path.join(process.env.USERPROFILE || "", "spicetify-cli", "spicetify.exe"),
    path.join(process.env.APPDATA || "", "spicetify", "spicetify.exe"),
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  const r = await run("where", ["spicetify"], 10000);
  return r.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => /\.(exe|cmd|bat)$/i.test(l)) || null;
}

// Makes sure Spicetify has the current loader. Only runs `spicetify apply` (which
// restarts Spotify) when something actually changed — normally just once, ever.
async function ensureSpicetifyLoader() {
  if (process.platform !== "win32") { extensionStatus = "Windows only"; return; }
  try {
    const exe = await findSpicetify();
    if (!exe) { extensionStatus = "Spicetify not found"; return; }
    const cfg = await run(exe, ["-c"], 20000);
    let configPath = cfg.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
    if (!configPath || !fs.existsSync(configPath)) configPath = path.join(process.env.APPDATA || "", "spicetify", "config-xpui.ini");
    const extDir = path.join(path.dirname(configPath), "Extensions");
    fs.mkdirSync(extDir, { recursive: true });

    const loader = fs.readFileSync(path.join(__dirname, "extension", "desktop-bridge.js"), "utf8");
    const target = path.join(extDir, "desktop-bridge.js");
    const norm = (t) => t.replace(/\r\n/g, "\n").trim();
    let changed = false;
    if (!fs.existsSync(target) || norm(fs.readFileSync(target, "utf8")) !== norm(loader)) {
      fs.writeFileSync(target, loader);
      changed = true;
    }
    const ini = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
    const m = ini.match(/^\s*extensions\s*=\s*(.*)$/m);
    const list = m ? m[1].split("|").map((x) => x.trim()).filter(Boolean) : [];
    if (!list.includes("desktop-bridge.js")) {
      await run(exe, ["config", "extensions", "desktop-bridge.js"], 30000);
      changed = true;
    }
    if (!changed) { extensionStatus = "Installed"; return; }

    extensionStatus = "Updating Spotify (spicetify apply)…";
    sendSettingsState();
    if (tray && tray.displayBalloon) tray.displayBalloon({ title: "Hazy Desktop", content: "Updating the Spotify extension – Spotify will restart once." });
    const r = await run(exe, ["apply"], 180000);
    const out = (r.stdout + r.stderr).trim();
    if (r.err && !/success/i.test(out)) {
      extensionStatus = "spicetify apply failed: " + (out.split(/\r?\n/).filter(Boolean).pop() || r.err.message);
    } else extensionStatus = "Installed (just updated)";
  } catch (e) {
    extensionStatus = "Couldn't install: " + e.message;
  } finally {
    logLine("extension:", extensionStatus);
    sendSettingsState();
  }
}

// ---------------------------------------------------------------- self-update (GitHub releases)
const vparts = (v) => String(v || "0").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
const isNewer = (a, b) => { const x = vparts(a), y = vparts(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
let updating = false;

async function checkForUpdates() {
  if (updating) return;
  updating = true;
  try {
    updateStatus = "Checking…";
    sendSettingsState();
    const headers = { "User-Agent": "Hazy-Desktop", Accept: "application/vnd.github+json" };
    const api = process.env.HAZY_UPDATE_API || `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
    const res = await fetch(api, { headers });
    if (res.status === 404) { updateStatus = "Up to date (no releases published)"; return; }
    if (!res.ok) throw new Error("GitHub answered " + res.status);
    const rel = await res.json();
    const latest = String(rel.tag_name || "").replace(/^v/, "");
    if (!isNewer(latest, APP_VERSION)) { updateStatus = "Up to date"; return; }
    const asset = (rel.assets || []).find((a) => a.name === UPDATE_ASSET);
    if (!asset) throw new Error(`release ${latest} has no ${UPDATE_ASSET}`);

    updateStatus = `Downloading ${latest}…`;
    sendSettingsState();
    const bundle = await (await fetch(asset.browser_download_url, { headers: { "User-Agent": "Hazy-Desktop" } })).json();
    if (bundle.version !== latest || !bundle.files || !bundle.files["main.js"]) throw new Error("update file is incomplete");

    const base = path.join(app.getPath("userData"), "app-update");
    const dir = path.join(base, latest);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [rel, b64] of Object.entries(bundle.files)) {
      const out = path.resolve(dir, rel);
      if (!out.startsWith(path.resolve(dir) + path.sep)) throw new Error("bad path in update: " + rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(b64, "base64"));
    }
    fs.writeFileSync(path.join(base, "current.json"), JSON.stringify({ version: latest }));
    // tidy up older downloads
    for (const d of fs.readdirSync(base)) if (d !== latest && d !== "current.json") fs.rmSync(path.join(base, d), { recursive: true, force: true });

    updateStatus = `Updated to ${latest} – restarting`;
    sendSettingsState();
    if (tray && tray.displayBalloon) tray.displayBalloon({ title: "Hazy Desktop", content: `Updated to ${latest}` });
    setTimeout(() => { app.relaunch(); app.exit(0); }, 1500);
  } catch (e) {
    updateStatus = "Update check failed: " + e.message;
  } finally {
    updating = false;
    logLine("update:", updateStatus);
    sendSettingsState();
  }
}

// ---------------------------------------------------------------- settings
function setSetting(key, value) {
  switch (key) {
    case "tint": config.tint = Number(value) || 0; each((w) => w.webContents.send("tint", config.tint)); break;
    case "lyricsScale": config.lyricsScale = Math.min(1.8, Math.max(0.6, Number(value) || 1)); each((w) => w.webContents.send("lyrics-scale", config.lyricsScale)); break;
    case "widget": setWidgetVisible(value.key, !!value.visible); break;
    case "hidden": setHidden(!!value); break;
    case "edit": setEditMode(!!value); break;
    case "locked": config.locked = !!value; each(applyLock); break;
    case "desktopLevel": config.desktopLevel = !!value; if (value) each(pinToDesktop); break;
    case "display": { const d = screen.getAllDisplays().find((x) => x.id === Number(value)); if (d) moveToDisplay(d); break; }
    case "openAtLogin": app.setLoginItemSettings({ openAtLogin: !!value }); break;
  }
  saveConfig();
  buildMenu();
  sendSettingsState();
}

function settingsState() {
  const primary = screen.getPrimaryDisplay().id;
  return {
    tint: config.tint, lyricsScale: config.lyricsScale || 1, locked: config.locked, hidden: config.hidden,
    desktopLevel: config.desktopLevel, editMode, displayId: config.displayId,
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    widgets: Object.fromEntries(Object.entries(WIDGETS).map(([k, w]) => [k, { title: w.title, visible: config.widgets[k].visible !== false }])),
    displays: screen.getAllDisplays().map((d, i) => ({ id: d.id, label: `Display ${i + 1} – ${d.size.width}×${d.size.height}${d.id === primary ? " (main)" : ""}` })),
    tints: TINTS, hotkeys: { hide: HIDE_HOTKEY, edit: EDIT_HOTKEY },
    status: relay ? relay.getStatus() : { spotify: false, extVersion: 0, lyrics: null },
    version: APP_VERSION, updateStatus, extensionStatus,
  };
}

function sendSettingsState() {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("settings-state", settingsState());
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return; }
  const d = targetDisplay().workArea;
  settingsWin = new BrowserWindow({
    width: 560, height: 760, x: Math.round(d.x + (d.width - 560) / 2), y: Math.round(d.y + (d.height - 760) / 2),
    title: "Hazy Desktop – Settings", backgroundColor: "#15121f", autoHideMenuBar: true, resizable: true, minWidth: 460, minHeight: 500,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true },
  });
  settingsWin.setMenuBarVisibility(false);
  settingsWin.loadFile(path.join(__dirname, "widgets", "settings.html"));
  settingsWin.on("closed", () => { settingsWin = null; });
}

ipcMain.handle("get-settings", () => settingsState());
ipcMain.on("set-setting", (_e, key, value) => setSetting(key, value));
ipcMain.on("open-settings", () => openSettings());
ipcMain.on("action", (_e, name) => {
  if (name === "reset") resetLayout();
  else if (name === "open-spotify") openSpotify();
  else if (name === "check-updates") checkForUpdates();
  else if (name === "reinstall-extension") ensureSpicetifyLoader();
  else if (name === "quit") app.quit();
  sendSettingsState();
});

// ---------------------------------------------------------------- Spotify
function openSpotify() {
  const exe = path.join(process.env.APPDATA || "", "Spotify", "Spotify.exe");
  // keep Spotify's page running at full speed even when minimised
  const flags = ["--disable-background-timer-throttling", "--disable-renderer-backgrounding"];
  try {
    if (fs.existsSync(exe)) spawn(exe, flags, { detached: true, stdio: "ignore" }).unref();
    else require("electron").shell.openExternal("spotify:");
  } catch (e) {}
}

// ---------------------------------------------------------------- tray
function trayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15" fill="#4ea8ff"/>
    <path d="M9 12h14M9 17h12M9 22h9" stroke="#120f1e" stroke-width="3" stroke-linecap="round"/></svg>`;
  return nativeImage.createFromDataURL("data:image/svg+xml;base64," + Buffer.from(svg).toString("base64")).resize({ width: 16, height: 16 });
}

function buildMenu() {
  if (!tray) return;
  const displays = screen.getAllDisplays();
  const menu = Menu.buildFromTemplate([
    { label: !spotifyConnected ? "Spotify not connected"
        : extVersion > 0 && extVersion < 3 ? "Spotify connected – old extension (updating…)"
        : "Spotify connected", enabled: false },
    { type: "separator" },
    { label: "Settings…", click: openSettings },
    { type: "separator" },
    { label: config.hidden ? `Show widgets\t${HIDE_HOTKEY}` : `Hide widgets\t${HIDE_HOTKEY}`, click: () => setHidden(!config.hidden) },
    { label: `Edit layout (move / resize)\t${EDIT_HOTKEY}`, type: "checkbox", checked: editMode, click: (i) => setEditMode(i.checked) },
    { label: "Click-through (lock)", type: "checkbox", checked: config.locked, click: (i) => setSetting("locked", i.checked) },
    { type: "separator" },
    ...Object.entries(WIDGETS).map(([key, spec]) => ({
      label: "Show " + spec.title.toLowerCase(), type: "checkbox", checked: config.widgets[key].visible !== false,
      click: (i) => setSetting("widget", { key, visible: i.checked }),
    })),
    {
      label: "Background tint",
      submenu: Object.entries(TINTS).map(([name, v]) => ({
        label: name, type: "radio", checked: Math.abs(config.tint - v) < 0.001,
        click: () => setSetting("tint", v),
      })),
    },
    {
      label: "Monitor",
      submenu: displays.map((d, i) => ({
        label: `Display ${i + 1} (${d.size.width}×${d.size.height})${d.id === screen.getPrimaryDisplay().id ? " – main" : ""}`,
        type: "radio", checked: d.id === config.displayId, click: () => moveToDisplay(d),
      })),
    },
    { label: "Reset layout", click: resetLayout },
    { label: "Stay on desktop (behind windows, survives Win+D)", type: "checkbox", checked: config.desktopLevel,
      click: (i) => setSetting("desktopLevel", i.checked) },
    { type: "separator" },
    { label: "Open Spotify", click: openSpotify },
    { label: "Start with Windows", type: "checkbox", checked: app.getLoginItemSettings().openAtLogin,
      click: (i) => setSetting("openAtLogin", i.checked) },
    { label: "Quit", click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip("Hazy Desktop – " + (spotifyConnected ? "connected" : "waiting for Spotify"));
}

// ---------------------------------------------------------------- startup
app.whenReady().then(() => {
  loadConfig();
  ensureLayout(false);

  relay = createRelay({
    getBridge: () => ({
      version: APP_VERSION,
      code: fs.readFileSync(path.join(__dirname, "bridge", "desktop-bridge.js"), "utf8").replace("__BRIDGE_VERSION__", APP_VERSION),
    }),
    onStatus: (up, version) => { spotifyConnected = up; if (version !== undefined) extVersion = version; buildMenu(); sendSettingsState(); },
    onError: (e) => {
      dialog.showErrorBox("Hazy Desktop", e.code === "EADDRINUSE"
        ? "Port 8790 is already in use. Close the old relay (relay.py / start-relay.bat) and start Hazy Desktop again."
        : "Relay error: " + e.message);
      app.quit();
    },
  });

  for (const key of Object.keys(WIDGETS)) createWidget(key);

  tray = new Tray(trayIcon());
  tray.on("click", () => setHidden(!config.hidden));
  buildMenu();

  globalShortcut.register(HIDE_HOTKEY, () => setHidden(!config.hidden));
  globalShortcut.register(EDIT_HOTKEY, () => setEditMode(!editMode));

  if (process.env.HAZY_OPEN_SETTINGS) openSettings(); // for testing

  ensureSpicetifyLoader();
  setTimeout(checkForUpdates, process.env.HAZY_UPDATE_API ? 3000 : 15000); // shortly after start…
  setInterval(checkForUpdates, 6 * 60 * 60 * 1000);    // …and every 6 hours

  screen.on("display-removed", () => { ensureLayout(false); each((win, key) => win.setBounds(config.widgets[key])); buildMenu(); });
  screen.on("display-added", buildMenu);
});

app.on("second-instance", () => setHidden(false));
app.on("window-all-closed", (e) => e.preventDefault());
app.on("will-quit", () => { globalShortcut.unregisterAll(); if (relay) relay.close(); });
