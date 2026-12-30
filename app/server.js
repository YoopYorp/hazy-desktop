// server.js — local relay between the Spicetify extension and the widget windows.
//   Spotify (desktop-bridge.js) --ws--> /ws/spotify --> relay --> /ws/widget --> widgets
//   widgets --command--> relay --> Spotify
// Fills in synced lyrics from LRCLIB when Spotify has none.
// Runs inside the Electron main process, or standalone with `node server.js` for testing.

const http = require("http");
const fs = require("fs");
const { WebSocketServer } = require("ws");

const LRC_STAMP = /\[(\d+):(\d+(?:\.\d+)?)\]/g;

// LRC text -> Spicy Lyrics "Line" format (times in seconds)
function parseLrc(lrc) {
  const lines = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(LRC_STAMP)];
    if (!stamps.length) continue;
    const text = raw.replace(LRC_STAMP, "").trim();
    if (!text) continue;
    for (const [, m, s] of stamps) lines.push({ t: Number(m) * 60 + Number(s), text });
  }
  lines.sort((a, b) => a.t - b.t);
  const content = lines.map((l, i) => ({
    Type: "Vocal", OppositeAligned: false, Text: l.text,
    StartTime: l.t, EndTime: lines[i + 1] ? lines[i + 1].t : l.t + 5,
  }));
  return content.length ? { Type: "Line", StartTime: content[0].StartTime, Content: content } : null;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": "hazy-desktop-widgets/1.0 (personal use)" } });
  if (!res.ok) return null;
  return res.json();
}

async function lrclib(meta) {
  const name = meta.name || "";
  const artist = (meta.artists || [])[0] || "";
  if (!name || !artist) return null;
  const params = new URLSearchParams({ track_name: name, artist_name: artist });
  if (meta.album) params.set("album_name", meta.album);
  if (meta.durationMs) params.set("duration", String(Math.round(meta.durationMs / 1000)));

  let hit = await getJson("https://lrclib.net/api/get?" + params).catch(() => null);
  if (!(hit && (hit.syncedLyrics || hit.plainLyrics))) {
    const results = (await getJson("https://lrclib.net/api/search?" +
      new URLSearchParams({ track_name: name, artist_name: artist })).catch(() => null)) || [];
    hit = results.find((r) => r.syncedLyrics) || results.find((r) => r.plainLyrics) || null;
  }
  if (!hit) return null;
  const synced = hit.syncedLyrics ? parseLrc(hit.syncedLyrics) : null;
  if (synced) return { source: "LRCLIB", data: synced };
  if (!hit.plainLyrics) return null;
  return { source: "LRCLIB", data: { Type: "Static", Lines: hit.plainLyrics.split(/\r?\n/).map((Text) => ({ Text })) } };
}

function createRelay({ port = 8790, host = "127.0.0.1", onStatus = () => {}, onError = () => {}, getBridge = null, onLoaderStatus = () => {}, onLog = () => {}, memoryFile = null, openSpotify = () => {} } = {}) {
  const server = http.createServer((req, res) => {
    const path = (req.url || "").split("?")[0];
    if (path === "/bridge.js" && getBridge) {
      // the Spicetify loader inside Spotify loads the bridge from here
      try {
        const bridge = getBridge();
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" });
        res.end(bridge.code);
      } catch (e) { res.writeHead(500); res.end(String(e)); }
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Hazy Desktop relay is running");
  });
  const wss = new WebSocketServer({ noServer: true });
  const widgets = new Set();
  const last = {}; // latest state / queue / lyrics, replayed to widgets that connect later
  let spotify = null;
  let extVersion = 0;
  let lyricsInfo = null;
  let loaderState = "not seen yet";
  let lastPlayingAt = 0;
  let loggedTrack;
  let hasLiveTrack = false; // Spotify itself has a song loaded right now
  let pendingPlay = null;   // play was pressed while Spotify was closed: sent once it's up

  // ---- the last song, kept so the widgets show it paused (like Spotify does) instead of going
  // blank while Spotify is closed, still starting, or has nothing loaded
  if (memoryFile) {
    try {
      const m = JSON.parse(fs.readFileSync(memoryFile, "utf8"));
      if (m.state && m.state.track && m.state.track.uri) {
        last.state = { ...m.state, isPlaying: false };
        if (m.queue && Array.isArray(m.queue.items)) last.queue = m.queue;
        if (m.lyrics && m.lyrics.uri === m.state.track.uri) { last.lyrics = m.lyrics; lyricsInfo = m.lyrics.info || null; }
      }
    } catch (e) { /* nothing remembered yet */ }
  }
  let saveTimer = null, savedKey = "", savedAt = 0;
  function saveNow() {
    clearTimeout(saveTimer); saveTimer = null;
    if (!memoryFile || !(last.state && last.state.track)) return;
    savedAt = Date.now();
    try {
      fs.writeFileSync(memoryFile + ".tmp", JSON.stringify({ state: last.state, queue: last.queue, lyrics: last.lyrics }));
      fs.renameSync(memoryFile + ".tmp", memoryFile);
    } catch (e) { onLog("couldn't save the last song:", e.message); }
  }
  // state arrives every second: save when something changes, and the position every 15 s
  function remember() {
    const s = last.state;
    const key = [s && s.track && s.track.uri, s && s.isPlaying, last.queue && last.queue.items.length, last.lyrics && last.lyrics.uri].join("|");
    if (key === savedKey && Date.now() - savedAt < 15000) return;
    savedKey = key;
    if (!saveTimer) saveTimer = setTimeout(saveNow, 1000);
  }
  const paused = () => ({ ...last.state, isPlaying: false, sentAt: Date.now() });
  const remembered = () => !!(last.state && last.state.track);

  function sendPlay(item) {
    const s = last.state || {};
    const target = item ? { uri: item.uri, uid: item.uid, positionMs: 0, exact: true } : { uri: s.track && s.track.uri, positionMs: s.positionMs || 0 };
    if (spotify && spotify.readyState === 1 && target.uri) spotify.send(JSON.stringify({ type: "command", action: "resume", contextUri: s.contextUri || "", ...target }));
  }
  function flushPendingPlay() {
    if (!pendingPlay) return;
    const p = pendingPlay;
    pendingPlay = null;
    if (Date.now() - p.at < 90000) sendPlay(p.item);
  }

  function onCommand(msg) {
    const up = spotify && spotify.readyState === 1;
    if (up && msg.action === "toggle" && !hasLiveTrack && remembered()) return sendPlay(null);
    if (up) return spotify.send(JSON.stringify(msg));
    if (!remembered()) return;
    if (msg.action === "toggle" || msg.action === "playItem") {
      // Spotify is closed: open it, then carry on from here
      const opening = pendingPlay && Date.now() - pendingPlay.at < 15000;
      pendingPlay = { at: Date.now(), item: msg.action === "playItem" ? msg : null };
      if (!opening) { onLog("play pressed while Spotify is closed - opening it"); openSpotify(); }
    }
    broadcast(last.state = paused()); // nothing changed yet, so undo the widget's instant feedback
  }

  const broadcast = (msg) => {
    const data = JSON.stringify(msg);
    for (const w of widgets) if (w.readyState === 1) w.send(data);
  };

  const VALID_TYPES = ["Syllable", "Line", "Static"];
  const usable = (l) => !!(l && l.data && VALID_TYPES.includes(l.data.Type) &&
    (Array.isArray(l.data.Content) ? l.data.Content.length : Array.isArray(l.data.Lines) && l.data.Lines.length));

  // The first version of the extension sent { source, synced, lines: [{ t (ms), text }] }.
  function fromOldFormat(l) {
    if (!l || !Array.isArray(l.lines) || !l.lines.length) return null;
    const rows = l.lines.filter((x) => (x.text || "").trim() && x.text.trim() !== "♪");
    if (!rows.length) return null;
    if (!l.synced) return { source: l.source || "Spotify", data: { Type: "Static", Lines: rows.map((x) => ({ Text: x.text })) } };
    const content = rows.map((x, i) => ({
      Type: "Vocal", OppositeAligned: false, Text: x.text,
      StartTime: x.t / 1000, EndTime: (rows[i + 1] ? rows[i + 1].t : x.t + 5000) / 1000,
    }));
    return { source: l.source || "Spotify", data: { Type: "Line", StartTime: content[0].StartTime, Content: content } };
  }

  async function resolveLyrics(msg) {
    let lyrics = msg.lyrics;
    const note = (lyrics && lyrics.note) || "";
    if (lyrics && !usable(lyrics)) lyrics = fromOldFormat(lyrics);
    if (!usable(lyrics) && msg.meta) lyrics = await lrclib(msg.meta).catch(() => null);
    if (!usable(lyrics)) lyrics = null;
    const current = last.state && last.state.track && last.state.track.uri;
    if (current && current !== msg.uri) return; // track changed while we looked
    const info = {
      source: lyrics ? lyrics.source : "none",
      type: lyrics ? lyrics.data.Type : "",
      spicy: lyrics && lyrics.source === "Spicy Lyrics" ? (lyrics.note || "ok") : (note || "not available"),
      track: msg.meta ? `${msg.meta.name} – ${(msg.meta.artists || []).join(", ")}` : "",
    };
    last.lyrics = { type: "lyrics", uri: msg.uri, lyrics, info };
    lyricsInfo = info;
    broadcast(last.lyrics);
    remember();
  }

  function onSpotify(ws) {
    if (spotify && spotify !== ws) { try { spotify.close(); } catch (e) {} }
    spotify = ws;
    broadcast({ type: "status", spotify: true });
    onStatus(true);
    hasLiveTrack = false;
    // Spotify puts its last song back a few seconds after opening; if it doesn't, start it ourselves
    setTimeout(() => { if (spotify === ws) flushPendingPlay(); }, 8000);
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(data); } catch (e) { return; }
      if (msg.type === "state" || msg.type === "queue") {
        if (msg.type === "state") {
          hasLiveTrack = !!msg.track;
          if (hasLiveTrack) flushPendingPlay();
        }
        if (msg.type === "state" && msg.isPlaying) lastPlayingAt = Date.now();
        if (msg.type === "state") {
          const t = msg.track ? `${msg.track.name} – ${(msg.track.artists || []).join(", ")}` : "none";
          if (t !== loggedTrack) { loggedTrack = t; onLog("spotify track:", t, msg.isPlaying ? "(playing)" : "(paused)"); }
        }
        if (hasLiveTrack || !remembered()) last[msg.type] = msg;
        else if (msg.type === "state") last.state = paused();
        broadcast(last[msg.type] || msg);
        if (hasLiveTrack) remember();
        if (msg.type === "state" && (msg.extVersion || 1) !== extVersion) { extVersion = msg.extVersion || 1; onStatus(true, extVersion); }
      }
      else if (msg.type === "lyrics") resolveLyrics(msg);
      else if (msg.type === "diag") onLog("spotify diag:", JSON.stringify(msg.info));
    });
    ws.on("close", () => {
      if (spotify !== ws) return;
      spotify = null;
      extVersion = 0;
      hasLiveTrack = false;
      if (remembered()) { broadcast(last.state = paused()); saveNow(); }
      broadcast({ type: "status", spotify: false });
      onStatus(false, 0);
    });
  }

  function onWidget(ws) {
    widgets.add(ws);
    ws.send(JSON.stringify({ type: "status", spotify: !!spotify }));
    for (const k of ["state", "queue", "lyrics"]) if (last[k]) ws.send(JSON.stringify(last[k]));
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(data); } catch (e) { return; }
      if (msg.type === "command") onCommand(msg);
    });
    ws.on("close", () => widgets.delete(ws));
  }

  // The Spicetify loader connects here and gets the current bridge code to run inside Spotify.
  function onLoader(ws) {
    try {
      const bridge = getBridge && getBridge();
      if (bridge) ws.send(JSON.stringify({ type: "bridge", version: bridge.version, code: bridge.code }));
    } catch (e) {}
    loaderState = "connected";
    ws.on("message", (data) => {
      try { const m = JSON.parse(data); if (m.type === "loader-status") { loaderState = m.stage + (m.detail ? ": " + m.detail : ""); onLoaderStatus(loaderState); } } catch (e) {}
    });
    ws.on("close", () => { loaderState = "disconnected (Spotify closed?)"; });
    ws.on("error", () => {});
  }

  server.on("upgrade", (req, socket, head) => {
    const path = (req.url || "").split("?")[0];
    const handlers = { "/ws/spotify": onSpotify, "/ws/widget": onWidget, "/ws/loader": onLoader };
    if (!handlers[path]) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => handlers[path](ws));
  });
  // Right after an update restart the old process can still hold the port for a moment.
  let listenTries = 0;
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE" && ++listenTries <= 20) { setTimeout(() => server.listen(port, host), 500); return; }
    onError(e);
  });
  server.listen(port, host);

  return {
    isSpotifyConnected: () => !!spotify,
    getStatus: () => ({ spotify: !!spotify, extVersion, lyrics: lyricsInfo, loader: loaderState,
      playing: !!(spotify && last.state && last.state.isPlaying), lastPlayingAt }),
    close: () => { saveNow(); for (const w of widgets) w.terminate(); if (spotify) spotify.terminate(); wss.close(); server.close(); },
  };
}

module.exports = { createRelay, parseLrc };

if (require.main === module) {
  const fs = require("fs"), path = require("path");
  createRelay({
    onStatus: (up) => console.log("Spotify", up ? "connected" : "disconnected"),
    onError: (e) => console.error(e.message),
    onLog: (...a) => console.log(...a),
    getBridge: () => ({ version: "dev", code: fs.readFileSync(path.join(__dirname, "bridge", "desktop-bridge.js"), "utf8").replace(/__BRIDGE_VERSION__/g, "dev") }),
  });
  console.log("Relay listening on ws://127.0.0.1:8790");
}
