// Hazy Desktop — Spotify widgets for the desktop.
// Three transparent, frameless widget windows (main box, queue, play bar) that sit at
// desktop level on your chosen monitor, fed live by the Spicetify desktop-bridge extension.

const { app, BrowserWindow, Tray, Menu, screen, globalShortcut, ipcMain, nativeImage, dialog } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn, execFile } = require("child_process");
const { createRelay } = require("./server");

const APP_VERSION = require("./package.json").version; // version of the code that's running (may be a downloaded update)
const UPDATE_REPO = "YoopYorp/hazy-desktop";           // updates come straight from this repo's main branch
const UPDATE_BRANCH = "main";
const GH_API = process.env.HAZY_GH_API || "https://api.github.com";
const GH_RAW = process.env.HAZY_GH_RAW || "https://raw.githubusercontent.com";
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

if (!app.requestSingleInstanceLock()) { logLine("another copy is already running - exiting"); app.quit(); process.exit(0); }

const HIDE_HOTKEY = "Control+Alt+M";
const EDIT_HOTKEY = "Control+Alt+E";
const WIDGETS = {
  main:    { title: "Now playing", file: "main.html",    min: [420, 260] },
  queue:   { title: "Queue",       file: "queue.html",   min: [240, 240] },
  playbar: { title: "Play bar",    file: "playbar.html", min: [520, 90] },
};
const TINTS = { None: 0, Light: 0.18, Medium: 0.32, Strong: 0.5 };

const configPath = () => path.join(app.getPath("userData"), "layout.json");
let config = { monitor: "second", displayId: null, area: null, tint: 0.18, lyricsScale: 1, locked: false, hidden: false, desktopLevel: true, widgets: {} };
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

// Which monitor the widgets belong on. "second" (the default) means a non-main monitor, and
// only that: the second screen comes and goes (it's a stream that isn't there while it shows
// something else), so when it's missing the widgets wait, hidden, instead of using the main one.
// "main" only happens when it's picked by hand. Returns null while waiting.
function targetDisplay() {
  const all = screen.getAllDisplays(), primary = screen.getPrimaryDisplay();
  if (config.monitor === "main") return primary;
  const others = all.filter((d) => d.id !== primary.id);
  return others.find((d) => d.id === config.displayId) || others[0] || null; // a stream can come back with a new id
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

const centreIn = (w, b) => {
  const x = w.x + w.width / 2, y = w.y + w.height / 2;
  return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
};

// config.widgets holds the layout as arranged on a monitor whose work area was config.area.
function ensureLayout(display, reset) {
  const defaults = defaultLayout(display);
  if (!config.area) config.area = { ...display.workArea }; // layout saved by a version before 1.3.2
  for (const key of Object.keys(WIDGETS)) {
    const w = config.widgets[key];
    if (reset || !w || !(w.width > 0) || !centreIn(w, config.area)) {
      config.widgets[key] = { ...defaults[key], visible: !w || w.visible !== false };
      if (!reset) config.widgets[key] = { ...config.widgets[key], ...mapRect(defaults[key], display.workArea, config.area) };
    }
  }
  if (reset) config.area = { ...display.workArea };
  saveConfig();
}

// same place on the monitor, even if it came back at another position or resolution
function mapRect(r, from, to) {
  const sx = to.width / from.width, sy = to.height / from.height;
  return {
    x: Math.round(to.x + (r.x - from.x) * sx), y: Math.round(to.y + (r.y - from.y) * sy),
    width: Math.round(r.width * sx), height: Math.round(r.height * sy),
  };
}

const boundsOn = (key, display) => {
  const b = mapRect(config.widgets[key], config.area, display.workArea), [minW, minH] = WIDGETS[key].min;
  return { ...b, width: Math.max(minW, b.width), height: Math.max(minH, b.height) };
};
const shouldShow = (key) => !config.hidden && config.widgets[key].visible !== false && !!targetDisplay();

// Put every widget where it belongs, or hide them all while their monitor isn't there.
let placedOn;
function placeWidgets(reset) {
  const display = targetDisplay();
  if (display) ensureLayout(display, reset);
  const now = display ? `${display.id} ${JSON.stringify(display.workArea)}` : "none";
  if (now !== placedOn) logLine("monitor:", display ? now : "second monitor not connected - widgets hidden until it is");
  placedOn = now;
  each((win, key) => {
    if (display) {
      const b = boundsOn(key, display);
      win.setBounds(b);
      win.setBounds(b); // again: the first one can be off when the monitors' scaling differs
    }
    if (!shouldShow(key)) win.hide();
    else if (!win.isVisible()) { win.showInactive(); pinToDesktop(win); }
  });
  buildMenu();
  sendSettingsState();
}

// Monitors change in bursts (added, moved, resized): hide straight away, place once it settles.
let displayTimer = null;
function onDisplaysChanged() {
  if (!targetDisplay()) each((win) => win.hide());
  clearTimeout(displayTimer);
  displayTimer = setTimeout(() => placeWidgets(false), 700);
}

// ---------------------------------------------------------------- desktop-level pinning (Win32)
let win32 = null;
try {
  if (process.platform === "win32") {
    const koffi = require("koffi");
    const user32 = koffi.load("user32.dll");
    const dwmapi = koffi.load("dwmapi.dll");
    win32 = {
      SetWindowPos: user32.func("bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)"),
      FindWindowW: user32.func("intptr_t __stdcall FindWindowW(str16 cls, str16 name)"),
      SetWindowLongPtrW: user32.func("intptr_t __stdcall SetWindowLongPtrW(intptr_t hWnd, int idx, intptr_t value)"),
      GetWindow: user32.func("intptr_t __stdcall GetWindow(intptr_t hWnd, uint32_t cmd)"),
      IsWindowVisible: user32.func("bool __stdcall IsWindowVisible(intptr_t hWnd)"),
      IsIconic: user32.func("bool __stdcall IsIconic(intptr_t hWnd)"),
      DwmGetWindowAttribute: dwmapi.func("int32_t __stdcall DwmGetWindowAttribute(intptr_t hWnd, uint32_t attr, _Out_ int32_t *value, uint32_t size)"),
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

// Other programs can change the window order without the widgets ever getting (or losing) focus:
// Claude's computer use, for one, hides every open app and shows them all again when it's done,
// which leaves the widgets on top. So look at where they really are, and send them back down.
function isAboveAWindow(hwnd, own) {
  const desktop = win32.FindWindowW("Progman", null);
  let h = hwnd;
  for (let i = 0; i < 2000 && (h = win32.GetWindow(h, 2 /* GW_HWNDNEXT: the one below */)); i++) {
    if (h === desktop) return false;
    if (own.has(h) || !win32.IsWindowVisible(h) || win32.IsIconic(h)) continue;
    const cloaked = [0]; // "visible" but not on screen: suspended Store apps, other virtual desktops
    win32.DwmGetWindowAttribute(h, 14 /* DWMWA_CLOAKED */, cloaked, 4);
    if (!cloaked[0]) return true;
  }
  return false;
}

function keepBehind() {
  if (!win32 || !config.desktopLevel || editMode) return;
  try {
    const own = new Set();
    each((win) => own.add(hwndOf(win)));
    each((win) => { if (win.isVisible() && isAboveAWindow(hwndOf(win), own)) pinToDesktop(win); });
  } catch (e) { console.warn("order check failed:", e.message); }
}

let orderTimer = null;
function orderChanged() { // these come in bursts: one check once they've settled
  if (!orderTimer) orderTimer = setTimeout(() => { orderTimer = null; keepBehind(); }, 50);
}

// ---------------------------------------------------------------- widget windows
function createWidget(key) {
  const spec = WIDGETS[key];
  const display = targetDisplay();
  const b = display ? boundsOn(key, display) : { width: spec.min[0], height: spec.min[1] }; // hidden until its monitor is there
  const win = new BrowserWindow({
    ...b,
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
    if (shouldShow(key)) win.showInactive();
    pinToDesktop(win);
    applyLock(win);
  });
  win.on("blur", () => pinToDesktop(win));
  if (win32) win.hookWindowMessage(0x0047 /* WM_WINDOWPOSCHANGED: shown, raised, moved */, orderChanged);
  win.on("moved", () => rememberBounds(key));
  win.on("closed", () => { delete windows[key]; });
  windows[key] = win;
}

function rememberBounds(key) {
  const win = windows[key];
  if (!win || win.isDestroyed()) return;
  const display = targetDisplay();
  if (!display) return; // Windows shuffling windows around while the monitor is away
  const b = win.getBounds();
  if (!centreIn(b, display.workArea)) { win.setBounds(boundsOn(key, display)); return; } // dragged off its monitor: put it back
  config.widgets[key] = { ...config.widgets[key], ...mapRect(b, display.workArea, config.area) };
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
    else if (shouldShow(key)) { win.showInactive(); pinToDesktop(win); }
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
    if (shouldShow(key)) { win.showInactive(); pinToDesktop(win); } else win.hide();
  }
  saveConfig();
  buildMenu();
}

function moveToDisplay(display) {
  config.monitor = display.id === screen.getPrimaryDisplay().id ? "main" : "second";
  if (config.monitor === "second") config.displayId = display.id;
  placeWidgets(true);
}

function useSecondMonitor() { // also while it isn't connected
  config.monitor = "second";
  placeWidgets(!!targetDisplay());
  saveConfig();
}

function resetLayout() {
  placeWidgets(true);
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
// The Spotify side is a normal Spicetify extension that contains the whole bridge. The app
// writes it, registers it and runs `spicetify apply` itself whenever the bridge changes (after
// an update) or Spotify has dropped it (Spotify updates wipe Spicetify's changes), so nothing
// is ever manual. Every step and spicetify's own output go to hazy.log.
const EXT_NAME = "desktop-bridge.js";
const bridgeCode = () => fs.readFileSync(path.join(__dirname, "bridge", "desktop-bridge.js"), "utf8").replace(/__BRIDGE_VERSION__/g, APP_VERSION);
const extensionHeader = (code) => `// Hazy Desktop ${APP_VERSION} bridge (${require("crypto").createHash("sha1").update(code).digest("hex").slice(0, 10)})`;
const extensionCode = () => { const code = bridgeCode(); return extensionHeader(code) + ". Written by the Hazy Desktop app; it replaces this file when it updates.\n" + code; };
const clean = (t) => String(t || "").replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, "").trim();
const norm = (t) => String(t || "").replace(/\r\n/g, "\n").trim();
const readText = (f) => { try { return fs.readFileSync(f, "utf8"); } catch (e) { return null; } };

async function spotifyRunning() {
  const r = await run("tasklist", ["/FI", "IMAGENAME eq Spotify.exe", "/NH"], 10000);
  return /spotify\.exe/i.test(r.stdout);
}
const musicBusy = () => { const s = relay ? relay.getStatus() : {}; return !!(s.spotify && (s.playing || Date.now() - (s.lastPlayingAt || 0) < 20000)); };

let installing = false;
let pendingApply = false;
async function ensureSpicetifyLoader(force = false) {
  if (process.platform !== "win32") { extensionStatus = "Windows only"; return; }
  if (installing) return;
  installing = true;
  try {
    const exe = await findSpicetify();
    if (!exe) { extensionStatus = "Spicetify not found"; return; }
    const cfg = await run(exe, ["-c"], 20000);
    let configPath = clean(cfg.stdout).split("\n").map((l) => l.trim()).filter(Boolean).pop();
    if (!configPath || !fs.existsSync(configPath)) configPath = path.join(process.env.APPDATA || "", "spicetify", "config-xpui.ini");
    const extDir = path.join(path.dirname(configPath), "Extensions");
    fs.mkdirSync(extDir, { recursive: true });
    logLine("extension: spicetify", exe, "config", configPath);

    const code = extensionCode();
    const header = code.split("\n")[0].split(". Written")[0];
    const stateFile = path.join(app.getPath("userData"), "extension-state.json");
    let st = {}; try { st = JSON.parse(readText(stateFile) || "{}"); } catch (e) {}
    if (st.header !== header) st = { header, attempts: 0 };
    const reasons = [];
    const target = path.join(extDir, EXT_NAME);
    if (norm(readText(target)) !== norm(code)) { fs.writeFileSync(target, code); reasons.push("extension file updated"); }

    const ini = readText(configPath) || "";
    const m = ini.match(/^\s*extensions\s*=\s*(.*)$/m);
    const list = m ? m[1].split("|").map((x) => x.trim()).filter(Boolean) : [];
    if (!list.includes(EXT_NAME)) {
      const r = await run(exe, ["config", "extensions", EXT_NAME], 30000);
      logLine("extension: spicetify config extensions →", clean(r.stdout + r.stderr) || "(no output)");
      reasons.push("added to Spicetify's extension list");
    }

    // what Spotify itself is running (Spicetify copies extensions into Apps\xpui\extensions)
    const sm = ini.match(/^\s*spotify_path\s*=\s*(.*)$/m);
    const spotifyDir = (sm && sm[1].trim()) || path.join(process.env.APPDATA || "", "Spotify");
    const xpuiDir = path.join(spotifyDir, "Apps", "xpui");
    const installedFile = path.join(xpuiDir, "extensions", EXT_NAME);
    const inSpotify = () => (readText(installedFile) || "").includes(header);
    if (!inSpotify()) {
      // Don't restart Spotify over and over if its copy can't be confirmed: two automatic tries per version.
      if (st.attempts < 2) reasons.push(fs.existsSync(xpuiDir) ? "Spotify has an older or no copy" : "Spotify isn't patched by Spicetify (Spotify update?)");
      else logLine("extension: Spotify's copy still not confirmed after", st.attempts, "tries; not retrying automatically");
    }
    if (force) reasons.push("reinstall requested");

    if (!reasons.length) { pendingApply = false; extensionStatus = inSpotify() ? "Installed" : "Installed (couldn't confirm Spotify's copy – try Reinstall)"; return; }

    // Never cut the music off: if Spotify is playing, wait until it's been paused for 20 s.
    // If Spotify is closed, apply without starting it (-n); it picks the change up next launch.
    const running = await spotifyRunning();
    if (running && musicBusy() && !force) {
      if (!pendingApply) logLine("extension: update ready (" + reasons.join(", ") + ") - waiting for Spotify to pause");
      pendingApply = true;
      extensionStatus = "Update ready – applies when Spotify is paused";
      return;
    }
    pendingApply = false;
    const pre = running ? [] : ["-n"];
    const saveState = () => { try { fs.writeFileSync(stateFile, JSON.stringify(st)); } catch (e) {} };
    if (!force) { st.attempts++; saveState(); }
    logLine("extension: applying because", reasons.join(", "));
    extensionStatus = "Updating Spotify (spicetify apply)…";
    sendSettingsState();
    if (running && tray && tray.displayBalloon) tray.displayBalloon({ title: "Hazy Desktop", content: "Updating the Spotify extension – Spotify will restart once." });

    let r = await run(exe, [...pre, "apply"], 180000);
    let out = clean(r.stdout + r.stderr);
    logLine("extension: spicetify", [...pre, "apply"].join(" "), "exit", r.err ? (r.err.code ?? r.err.message) : 0, "\n" + out.slice(-3000));
    if (pre.length && !inSpotify() && /unknown|invalid|usage/i.test(out)) {
      r = await run(exe, ["apply"], 180000);
      out = clean(r.stdout + r.stderr);
      logLine("extension: spicetify apply (without -n) exit", r.err ? (r.err.code ?? r.err.message) : 0, "\n" + out.slice(-3000));
    }
    // After a Spotify update spicetify asks for a fresh backup first; run exactly what it asks for.
    const ask = out.match(/spicetify\s+((?:restore\s+)?backup(?:\s+apply)?)/i);
    if (!inSpotify() && ask) {
      const args = [...pre, ...ask[1].toLowerCase().split(/\s+/)];
      if (!args.includes("apply")) args.push("apply");
      logLine("extension: spicetify asked for", args.join(" "), "- running it");
      r = await run(exe, args, 240000);
      out = clean(r.stdout + r.stderr);
      logLine("extension: spicetify", args.join(" "), "exit", r.err ? (r.err.code ?? r.err.message) : 0, "\n" + out.slice(-3000));
    }

    if (inSpotify()) { st.attempts = 0; saveState(); }
    if (inSpotify()) extensionStatus = running ? "Installed (just updated – Spotify restarted)" : "Installed (just updated – active next time Spotify opens)";
    else if (!fs.existsSync(xpuiDir) && !r.err) extensionStatus = "Installed (couldn't confirm Spotify's copy)";
    else {
      const last = out.split("\n").filter((l) => /error|fail|warn/i.test(l)).pop() || out.split("\n").filter(Boolean).pop() || (r.err && r.err.message) || "unknown";
      extensionStatus = "spicetify apply didn't take: " + last;
    }
  } catch (e) {
    extensionStatus = "Couldn't install: " + e.message;
  } finally {
    installing = false;
    logLine("extension:", extensionStatus);
    sendSettingsState();
  }
}

// ---------------------------------------------------------------- self-update (GitHub releases)
const vparts = (v) => String(v || "0").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
const isNewer = (a, b) => { const x = vparts(a), y = vparts(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
let updating = false;

// Updates come straight from the repo: the newest commit on main is checked every hour and,
// if its app/package.json has a higher version, that commit's app/ files are downloaded into
// %APPDATA%\Hazy Desktop\app-update\<version> and the app restarts into them (see boot.js).
async function checkForUpdates() {
  if (updating) return;
  updating = true;
  try {
    updateStatus = "Checking…";
    sendSettingsState();
    const get = async (url, accept) => {
      const r = await fetch(url, { headers: { "User-Agent": "Hazy-Desktop", ...(accept ? { Accept: accept } : {}) } });
      if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
      return r;
    };
    const sha = (await (await get(`${GH_API}/repos/${UPDATE_REPO}/commits/${UPDATE_BRANCH}`, "application/vnd.github.sha")).text()).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("unexpected answer from GitHub");
    const raw = (p) => `${GH_RAW}/${UPDATE_REPO}/${sha}/${p.split("/").map(encodeURIComponent).join("/")}`;
    const pkg = await (await get(raw("app/package.json"))).json();
    const latest = String(pkg.version || "");
    if (!isNewer(latest, APP_VERSION)) { updateStatus = "Up to date"; return; }
    // downloaded updates reuse the installed node_modules, so a new dependency needs a full reinstall
    const missing = Object.keys(pkg.dependencies || {}).filter((d) => { try { require.resolve(d); return false; } catch (e) { return true; } });
    if (missing.length) { updateStatus = `${latest} is out but needs a full reinstall (new: ${missing.join(", ")})`; return; }

    const tree = await (await get(`${GH_API}/repos/${UPDATE_REPO}/git/trees/${sha}?recursive=1`, "application/vnd.github+json")).json();
    const files = (tree.tree || []).filter((t) => t.type === "blob" && t.path.startsWith("app/"))
      .map((t) => t.path.slice(4)).filter((p) => !/^node_modules\/|^package-lock\.json$/.test(p));
    if (tree.truncated || !files.includes("main.js") || !files.includes("package.json")) throw new Error("couldn't list the update's files");

    updateStatus = `Downloading ${latest}…`;
    sendSettingsState();
    const base = path.join(app.getPath("userData"), "app-update");
    const dir = path.join(base, latest);
    const tmp = dir + ".partial";
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const rel of files) {
      const out = path.resolve(tmp, rel);
      if (!out.startsWith(path.resolve(tmp) + path.sep)) throw new Error("bad path in update: " + rel);
      const buf = Buffer.from(await (await get(raw("app/" + rel))).arrayBuffer());
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    fs.writeFileSync(path.join(base, "current.json"), JSON.stringify({ version: latest, commit: sha }));
    for (const d of fs.readdirSync(base)) if (d !== latest && d !== "current.json") fs.rmSync(path.join(base, d), { recursive: true, force: true });

    updateStatus = `Updated to ${latest} – restarting`;
    sendSettingsState();
    logLine("update: installed", latest, "from", sha.slice(0, 7));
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
    case "display": { if (value === "second") { useSecondMonitor(); break; } const d = screen.getAllDisplays().find((x) => x.id === Number(value)); if (d) moveToDisplay(d); break; }
    case "openAtLogin": app.setLoginItemSettings({ openAtLogin: !!value }); break;
  }
  saveConfig();
  buildMenu();
  sendSettingsState();
}

function settingsState() {
  const primary = screen.getPrimaryDisplay().id, target = targetDisplay();
  return {
    tint: config.tint, lyricsScale: config.lyricsScale || 1, locked: config.locked, hidden: config.hidden,
    desktopLevel: config.desktopLevel, editMode, displayId: target ? target.id : "second",
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    widgets: Object.fromEntries(Object.entries(WIDGETS).map(([k, w]) => [k, { title: w.title, visible: config.widgets[k].visible !== false }])),
    displays: [
      ...screen.getAllDisplays().map((d, i) => ({ id: d.id, label: `Display ${i + 1} – ${d.size.width}×${d.size.height}${d.id === primary ? " (main)" : ""}` })),
      ...(screen.getAllDisplays().length < 2 ? [{ id: "second", label: "Second monitor (not connected)" }] : []),
    ],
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
  const d = (targetDisplay() || screen.getPrimaryDisplay()).workArea;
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
  else if (name === "reinstall-extension") ensureSpicetifyLoader(true);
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
  const displays = screen.getAllDisplays(), target = targetDisplay();
  const menu = Menu.buildFromTemplate([
    { label: !spotifyConnected ? "Spotify not connected"
        : extVersion > 0 && extVersion < 3 ? "Spotify connected – old extension (updating…)"
        : "Spotify connected", enabled: false },
    ...(target ? [] : [{ label: "Waiting for the second monitor", enabled: false }]),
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
      submenu: [...displays.map((d, i) => ({
        label: `Display ${i + 1} (${d.size.width}×${d.size.height})${d.id === screen.getPrimaryDisplay().id ? " – main" : ""}`,
        type: "radio", checked: !!target && d.id === target.id, click: () => moveToDisplay(d),
      })), ...(displays.length < 2 ? [{ label: "Second monitor (not connected)", type: "radio", checked: !target, click: useSecondMonitor }] : [])],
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
  const display = targetDisplay();
  if (display) ensureLayout(display, false);
  else for (const key of Object.keys(WIDGETS)) config.widgets[key] = config.widgets[key] || { visible: true }; // positions follow once the monitor shows up

  relay = createRelay({
    memoryFile: path.join(app.getPath("userData"), "last-played.json"),
    openSpotify,
    getBridge: () => ({ version: APP_VERSION, code: bridgeCode() }),
    onStatus: (up, version) => {
      if (up !== spotifyConnected || (version !== undefined && version !== extVersion)) logLine("spotify bridge:", up ? "connected" : "disconnected", version ? "v" + version : "");
      spotifyConnected = up; if (version !== undefined) extVersion = version; buildMenu(); sendSettingsState();
    },
    onLoaderStatus: (state) => { logLine("spotify loader:", state); sendSettingsState(); },
    onLog: (...a) => logLine(...a),
    onError: (e) => {
      logLine("relay error:", e.code || "", e.message);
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

  // Give a bridge that's already running in Spotify time to reconnect after a restart,
  // so an update doesn't look like "Spotify not connected" and restart Spotify for nothing.
  setTimeout(() => ensureSpicetifyLoader(), process.env.HAZY_GH_API ? 3000 : 25000);
  let downSince = Date.now();
  setInterval(() => {
    if (pendingApply && !musicBusy()) { ensureSpicetifyLoader(); return; }
    if (spotifyConnected) { downSince = Date.now(); return; }
    // still disconnected after 10 min (e.g. a Spotify update wiped Spicetify): check the install again
    if (Date.now() - downSince > 10 * 60000) { downSince = Date.now(); logLine("spotify bridge: not connected for 10 min - checking the extension"); ensureSpicetifyLoader(); }
  }, 60000);
  setTimeout(checkForUpdates, process.env.HAZY_GH_API ? 3000 : 15000); // shortly after start…
  setInterval(checkForUpdates, 60 * 60 * 1000);                       // …and every hour

  if (win32) setInterval(keepBehind, 1000); // for when another window is put below the widgets instead
  placeWidgets(false);
  for (const ev of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(ev, onDisplaysChanged);
});

app.on("second-instance", () => setHidden(false));
app.on("window-all-closed", (e) => e.preventDefault());
app.on("will-quit", () => { globalShortcut.unregisterAll(); if (relay) relay.close(); });
