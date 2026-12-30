// desktop-bridge.js — Hazy Desktop's code that runs inside Spotify.
// The Hazy Desktop app installs this as a Spicetify extension and re-installs it
// itself (spicetify apply) whenever an app update changes it.
// Streams Spotify's player state, lyrics and queue to the widgets over a local
// WebSocket, and carries out commands sent back from the widgets.

(function DesktopBridge() {
  const BRIDGE_VERSION = "__BRIDGE_VERSION__";
  const RELAY_URL = "ws://127.0.0.1:8790/ws/spotify";
  const log = (...a) => console.log("[desktop-bridge]", ...a);

  // Spicetify loads asynchronously; wait only for the player itself.
  DesktopBridge.tries = (DesktopBridge.tries || 0) + 1;
  if (!(window.Spicetify && Spicetify.Player && typeof Spicetify.Player.getProgress === "function")) {
    if (DesktopBridge.tries % 20 === 0) log("still waiting for Spicetify.Player…");
    setTimeout(DesktopBridge, 300);
    return;
  }
  if (window.__hazyBridgeRunning) return;
  window.__hazyBridgeRunning = BRIDGE_VERSION;
  log("loaded", BRIDGE_VERSION);

  const P = Spicetify.Player;
  let ws = null;
  let reconnectDelay = 1000;
  let lastUri = null;
  let lastQueueJson = "";

  // ---------------- helpers ----------------
  const safe = (fn, fallback) => { try { const v = fn(); return v === undefined ? fallback : v; } catch (e) { return fallback; } };

  const toHttps = (u) => {
    if (!u) return "";
    if (u.startsWith("spotify:image:")) return "https://i.scdn.co/image/" + u.slice("spotify:image:".length);
    return u;
  };

  const pickImage = (imgs, prefer) => {
    if (!Array.isArray(imgs) || !imgs.length) return "";
    const want = imgs.find((i) => prefer.test(i.label || ""));
    return toHttps((want || imgs[0]).url);
  };

  // Spicetify copies the player state into Player.data; read the source directly too, in case
  // Player.data hasn't been filled (it only updates on player events).
  const currentItem = () => {
    const d = Spicetify.Player.data;
    const st = safe(() => Spicetify.Player.origin._state, null);
    const api = safe(() => Spicetify.Platform.PlayerAPI._state, null);
    return (d && (d.item || d.track)) || (st && st.item) || (api && api.item) || null;
  };

  // When there's no song to read, tell the app what Spotify does report (goes to hazy.log).
  let lastDiag = 0;
  function diag() {
    if (Date.now() - lastDiag < 30000) return;
    lastDiag = Date.now();
    const st = safe(() => Spicetify.Player.origin._state, null);
    const api = safe(() => Spicetify.Platform.PlayerAPI._state, null);
    send({ type: "diag", info: {
      samePlayer: P === Spicetify.Player,
      dataKeys: Object.keys(Spicetify.Player.data || {}).slice(0, 25),
      hasOrigin: !!safe(() => Spicetify.Player.origin, null),
      stateKeys: Object.keys(st || {}).slice(0, 25),
      stateItem: safe(() => st.item && st.item.uri, null),
      isPaused: safe(() => st.isPaused, null),
      apiItem: safe(() => api && api.item && api.item.uri, null),
      spicetifyVersion: safe(() => Spicetify.Config && Spicetify.Config.version, null),
    } });
  }

  function trackInfo(item) {
    if (!item) return null;
    const m = item.metadata || {};
    const artists = Array.isArray(item.artists) && item.artists.length
      ? item.artists.map((a) => a.name)
      : [m.artist_name, m["artist_name:1"], m["artist_name:2"]].filter(Boolean);
    const image = pickImage(item.images || (item.album && item.album.images), /xlarge/i) ||
      toHttps(m.image_xlarge_url || m.image_large_url || m.image_url || "");
    return {
      uri: item.uri,
      name: item.name || m.title || "",
      artists,
      album: (item.album && item.album.name) || m.album_title || "",
      image,
      durationMs: safe(() => P.getDuration(), 0) || Number(m.duration) || 0,
    };
  }

  function contextName() {
    const d = P.data || {};
    const cm = (d.context && d.context.metadata) || d.context_metadata || {};
    return cm.context_description || cm.title || "";
  }

  function contextUri() {
    const d = Spicetify.Player.data || safe(() => Spicetify.Player.origin._state, null) || {};
    return (d.context && d.context.uri) || d.context_uri || "";
  }

  function sendState() {
    const item = currentItem();
    if (!item) diag();
    send({
      type: "state",
      track: trackInfo(item),
      isPlaying: safe(() => P.isPlaying(), false),
      positionMs: safe(() => P.getProgress(), 0),
      shuffle: safe(() => P.getShuffle(), false),
      repeat: safe(() => P.getRepeat(), 0),          // 0 off, 1 context, 2 track
      volume: safe(() => P.getVolume(), 1),          // 0..1
      heart: currentLiked(),
      contextName: contextName(),
      contextUri: contextUri(),
      extVersion: 3,
      bridgeVersion: BRIDGE_VERSION,
      sentAt: Date.now(),
    });
  }

  // ---------------- Liked Songs ----------------
  // Spotify's own library API (what its heart / "+" button uses); Player.getHeart as a fallback.
  let liked = { uri: null, value: null };
  let likedCheckedAt = 0;

  async function refreshLiked() {
    const it = currentItem();
    if (!it || !it.uri) return;
    const uri = it.uri;
    likedCheckedAt = Date.now();
    let value = null;
    const lib = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
    try {
      if (lib && typeof lib.contains === "function") {
        const r = await lib.contains(uri);
        value = Array.isArray(r) ? !!r[0] : !!r;
      }
    } catch (e) {}
    if (value === null) { const h = safe(() => P.getHeart(), null); if (typeof h === "boolean") value = h; }
    if (liked.uri !== uri || liked.value !== value) { liked = { uri, value }; sendState(); }
  }

  async function toggleLiked() {
    const it = currentItem();
    if (!it || !it.uri) return;
    const uri = it.uri;
    const isLiked = liked.uri === uri ? !!liked.value : false;
    const lib = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
    try {
      if (lib && typeof lib.add === "function" && typeof lib.remove === "function") {
        if (isLiked) await lib.remove({ uris: [uri] }); else await lib.add({ uris: [uri] });
      } else P.toggleHeart();
    } catch (e) {
      try { P.toggleHeart(); } catch (e2) { log("like failed", e2); }
    }
    liked = { uri, value: !isLiked };
    sendState();
    setTimeout(refreshLiked, 800);
  }

  const currentLiked = () => { const it = currentItem(); return it && liked.uri === it.uri ? liked.value : null; };

  // ---------------- queue ----------------
  function normItem(it) {
    if (!it) return null;
    const ct = it.contextTrack || it;
    const m = ct.metadata || it.metadata || {};
    const uri = ct.uri || it.uri || "";
    if (!(uri.startsWith("spotify:track:") || uri.startsWith("spotify:episode:"))) return null;
    if (it.removed || it.blocked) return null;
    let artists = Array.isArray(it.artists) ? it.artists.map((a) => a.name) : [];
    if (!artists.length) artists = [m.artist_name, m["artist_name:1"], m["artist_name:2"]].filter(Boolean);
    const image = pickImage(it.images || (it.album && it.album.images), /small|standard|default/i) ||
      toHttps(m.image_small_url || m.image_url || m.image_large_url || "");
    return {
      uri,
      uid: ct.uid || it.uid || "",
      name: it.name || m.title || "",
      artists,
      image,
      queued: (it.provider || ct.provider || "") === "queue",
      explicit: m.is_explicit === "true" || it.isExplicit === true,
    };
  }

  function readQueue() {
    let raw = null;
    const api = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
    const q = safe(() => api && api.getQueue && api.getQueue(), null);
    if (q && (q.queued || q.nextUp)) raw = [...(q.queued || []), ...(q.nextUp || [])];
    if (!raw && P.data && Array.isArray(P.data.nextItems)) raw = P.data.nextItems;
    if (!raw && Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks)) raw = Spicetify.Queue.nextTracks;
    return (raw || []).map(normItem).filter(Boolean).slice(0, 40);
  }

  function sendQueue(force) {
    const items = readQueue();
    const json = JSON.stringify(items);
    if (!force && json === lastQueueJson) return;
    lastQueueJson = json;
    send({ type: "queue", items, contextName: contextName() });
  }

  // ---------------- lyrics ----------------
  // Lyrics come from Spicy Lyrics' API first (word-by-word timing, background
  // vocals, duets), in Spicy's own format, so the widget can render them the way
  // Spicy Lyrics does. Fallbacks: Spotify's own lyrics, then LRCLIB (in the app).
  const SPICY_API = "https://api.spicylyrics.org/query";
  const SPICY_VERSION = "6.6.10";
  const spicyCache = new Map(); // track id -> Spicy lyrics data, or null when Spicy has none

  // Spicy's API packs its answers (SLObjPack, from spicy-lyrics/src/utils/objpack.ts, AGPL-3.0).
  function unpackSL(packed) {
    const values = packed[0], stream = packed[1];
    let cursor = 0;
    const read = () => { if (cursor >= stream.length) throw new Error("SLObjPack: end of stream"); return stream[cursor++]; };
    const ptr = (p) => { if (!Number.isInteger(p) || p < 0 || p >= values.length) throw new Error("SLObjPack: bad pointer"); return values[p]; };
    const key = () => { const k = ptr(read()); if (typeof k !== "string" || k === "__proto__" || k === "constructor" || k === "prototype") throw new Error("SLObjPack: bad key"); return k; };
    const set = (o, k, v) => Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true });
    function decode(depth) {
      if (depth > 512) throw new Error("SLObjPack: too deep");
      const op = read();
      if (op >= 0) return ptr(op);
      switch (op) {
        case -1: { const n = read(); const ks = []; for (let i = 0; i < n; i++) ks.push(key()); const o = {}; for (let i = 0; i < n; i++) set(o, ks[i], decode(depth + 1)); return o; }
        case -2: { const n = read(); const a = new Array(n); for (let i = 0; i < n; i++) a[i] = decode(depth + 1); return a; }
        case -3: { const n = read(), nk = read(); const ks = []; for (let i = 0; i < nk; i++) ks.push(key());
                   const a = new Array(n); for (let i = 0; i < n; i++) { const o = {}; for (let k = 0; k < nk; k++) set(o, ks[k], decode(depth + 1)); a[i] = o; } return a; }
        case -4: return [];
        case -5: return [decode(depth + 1)];
        case -6: return {};
        default: throw new Error("SLObjPack: unknown opcode " + op);
      }
    }
    return decode(0);
  }

  const isPacked = (d) => Array.isArray(d) && d.length === 2 && Array.isArray(d[0]) && Array.isArray(d[1]);
  const lyricsResult = (json) => {
    const qs = (json && json.queries) || [];
    const q = qs.find((j) => j.operationId === "0") || qs.find((j) => j.operation === "lyrics") || qs.find((j) => j.result && j.result.data !== undefined);
    return q && q.result;
  };
  function storeSpicyResult(id, result) {
    if (!result) return;
    if (result.httpStatus === 200 && result.data) {
      try { spicyCache.set(id, isPacked(result.data) ? unpackSL(result.data) : result.data); } catch (e) { log("unpack failed", e); }
    } else if (result.httpStatus === 404) spicyCache.set(id, null);
  }

  // Reuse whatever Spicy Lyrics itself downloads, so we don't ask its API twice.
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const promise = nativeFetch(input, init);
    try {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const body = init && typeof init.body === "string" ? init.body : "";
      if (/spicylyrics/i.test(url) && /\/query/.test(url) && body.includes('"lyrics"')) {
        const q = (JSON.parse(body).queries || [])[0];
        const id = q && q.operation === "lyrics" && q.variables && q.variables.id;
        if (id) promise.then((res) => res.clone().json()).then((json) => storeSpicyResult(id, lyricsResult(json))).catch(() => {});
      }
    } catch (e) {}
    return promise;
  };

  // Same order Spicy Lyrics uses (src/components/Global/Platform.ts): AuthorizationAPI,
  // then the legacy Cosmos resolver, then Platform.Session.
  async function spotifyToken() {
    const P = Spicetify.Platform || {};
    try {
      const st = P.AuthorizationAPI && typeof P.AuthorizationAPI.getState === "function" && P.AuthorizationAPI.getState();
      if (st && st.token && st.token.accessToken && st.isAuthorized !== false) return st.token.accessToken;
    } catch (e) {}
    try { const r = await Spicetify.CosmosAsync.get("sp://oauth/v2/token"); if (r && r.accessToken) return r.accessToken; } catch (e) {}
    if (P.Session && P.Session.accessToken) return P.Session.accessToken;
    log("no Spotify access token available");
    return null;
  }

  let spicyNote = ""; // why Spicy's API didn't give lyrics, shown in the app's settings

  // Spicy Lyrics keeps every song it has fetched (7 days) in Cache Storage under
  // "SpicyLyrics_LyricsStore_g1" (spicy-lyrics/src/modules/Store.ts). Same origin, so
  // we can read it: that's exactly what Spicy shows, with no extra API call.
  async function spicyStoredLyrics(id) {
    try {
      if (!window.caches) return undefined;
      const cache = await caches.open("SpicyLyrics_LyricsStore_g1");
      const res = await cache.match("/" + id);
      if (!res) return undefined;
      const wrapped = await res.json();
      if (!wrapped || (wrapped.ExpiresAt && wrapped.ExpiresAt < Date.now())) return undefined;
      const c = wrapped.Content;
      if (c && c.Value === "NO_LYRICS") return null;
      return c && c.Type ? c : undefined;
    } catch (e) { return undefined; }
  }

  // Same request Spicy Lyrics makes (spicy-lyrics/src/utils/API/Query.ts + fetchLyrics.ts).
  async function fetchSpicy(id, isCurrent) {
    const token = await spotifyToken();
    if (!token) { spicyNote = "no Spotify access token"; return undefined; }
    const headers = {
      "X-mode": "2",
      "Content-Type": "application/json",
      "SpicyLyrics-Version": SPICY_VERSION,
      "SpicyLyrics-WebAuth": "Bearer " + token,
    };
    try { // Spicy Lyrics' own client-check pass, if it has one
      const pass = JSON.parse(localStorage.getItem("SpicyLyrics_cv_pass") || "null");
      if (pass && typeof pass.v === "string" && pass.until > Date.now()) headers["SL-ClientValidation"] = pass.v;
    } catch (e) {}
    const body = JSON.stringify({ queries: [{ operation: "lyrics", variables: { id, auth: "SpicyLyrics-WebAuth" } }], client: { version: SPICY_VERSION } });

    // 503 = Spicy is still preparing the lyrics ("queued"): retry with backoff like Spicy does.
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) { await sleep(Math.min(16000, 2000 * 2 ** (attempt - 1))); if (!isCurrent()) return undefined; }
      try {
        const res = await nativeFetch(SPICY_API, { method: "POST", headers, body });
        if (res.status === 503) { spicyNote = "queued (503), retrying"; continue; }
        if (!res.ok) { spicyNote = "HTTP " + res.status; log("Spicy API HTTP", res.status); return undefined; }
        const json = await res.json();
        const result = lyricsResult(json);
        if (!result) { spicyNote = "unexpected answer"; log("Spicy API answer", json); return undefined; }
        if (result.httpStatus === 503) { spicyNote = "queued (503), retrying"; continue; }
        if (result.httpStatus === 404) { spicyNote = "no lyrics on Spicy for this song"; spicyCache.set(id, null); return null; }
        if (result.httpStatus !== 200) {
          spicyNote = "lyrics status " + result.httpStatus + (result.clientValidationState === 0 ? " (client check required - open Spicy Lyrics once)" : "");
          log("Spicy API lyrics status", result.httpStatus, result);
          return undefined;
        }
        storeSpicyResult(id, result);
        spicyNote = "";
        return spicyCache.get(id);
      } catch (e) { spicyNote = "request failed: " + (e && e.message); log("Spicy API error", e); return undefined; }
    }
    return undefined;
  }

  // Spotify's own lyrics, converted to Spicy's format.
  async function spotifyLyrics(id) {
    if (!Spicetify.CosmosAsync) return null;
    try {
      const res = await Spicetify.CosmosAsync.get(
        `https://spclient.wg.spotify.com/color-lyrics/v2/track/${id}?format=json&vocalRemoval=false&market=from_token`
      );
      const l = res && res.lyrics;
      if (!l || !Array.isArray(l.lines) || !l.lines.length) return null;
      if (l.syncType === "UNSYNCED") return { Type: "Static", Lines: l.lines.map((x) => ({ Text: x.words || "" })) };
      const lines = l.lines.filter((x) => (x.words || "").trim() && x.words.trim() !== "♪");
      const content = lines.map((x, i) => {
        const start = Number(x.startTimeMs) / 1000;
        const next = lines[i + 1] ? Number(lines[i + 1].startTimeMs) / 1000 : start + 5;
        const end = Number(x.endTimeMs) > 0 ? Number(x.endTimeMs) / 1000 : next;
        return { Type: "Vocal", OppositeAligned: false, Text: x.words, StartTime: start, EndTime: Math.max(start + 0.1, end) };
      });
      return content.length ? { Type: "Line", StartTime: content[0].StartTime, Content: content } : null;
    } catch (e) { return null; }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getLyrics(id, isCurrent) {
    spicyNote = "";
    // 1. what Spicy Lyrics already has stored  2. what it's fetching right now  3. ask its API
    let data = await spicyStoredLyrics(id);
    let how = "Spicy Lyrics (its cache)";
    if (data === undefined) {
      for (let i = 0; i < 6 && !spicyCache.has(id); i++) await sleep(250);
      if (spicyCache.has(id)) { data = spicyCache.get(id); how = "Spicy Lyrics"; }
      else { data = await fetchSpicy(id, isCurrent); how = "Spicy Lyrics (API)"; }
    }
    if (data) { log("lyrics:", how, data.Type); return { source: "Spicy Lyrics", data, note: how }; }
    if (data === null && !spicyNote) spicyNote = "no lyrics on Spicy for this song";
    const spotify = await spotifyLyrics(id);
    log("lyrics:", spotify ? "Spotify " + spotify.Type : "none (the app will try LRCLIB)", spicyNote ? "- Spicy: " + spicyNote : "");
    return spotify ? { source: "Spotify", data: spotify, note: spicyNote } : { source: null, data: null, note: spicyNote };
  }

  async function handleTrackChange(force) {
    const info = trackInfo(currentItem());
    if (!info || !info.uri) return;
    if (info.uri === lastUri && !force) return;
    lastUri = info.uri;
    sendState();
    sendQueue(true);
    refreshLiked();
    if (!info.uri.startsWith("spotify:track:")) { send({ type: "lyrics", uri: info.uri, meta: info, lyrics: null }); return; }
    const id = info.uri.split(":")[2];
    const lyrics = await getLyrics(id, () => lastUri === info.uri);
    if (lastUri !== info.uri) return;
    send({ type: "lyrics", uri: info.uri, meta: info, lyrics });
    if (!lyrics || lyrics.source !== "Spicy Lyrics") watchForSpicy(info, id);
  }

  // Spicy Lyrics often finishes its own download a few seconds after a song starts
  // (or when you open its view). If we had to fall back, keep looking for its
  // word-by-word version and switch to it the moment it lands.
  async function watchForSpicy(info, id) {
    const started = Date.now();
    let retried = false;
    while (lastUri === info.uri && Date.now() - started < 180000) {
      await sleep(1500);
      if (lastUri !== info.uri) return;
      if (spicyCache.has(id) && spicyCache.get(id) === null) return; // Spicy has none for this song
      let data = spicyCache.get(id);
      if (!data) data = await spicyStoredLyrics(id);
      if (!data && !retried && Date.now() - started > 20000) { retried = true; data = await fetchSpicy(id, () => lastUri === info.uri); }
      if (data && data.Type && lastUri === info.uri) {
        log("lyrics: switched to Spicy Lyrics", data.Type);
        send({ type: "lyrics", uri: info.uri, meta: info, lyrics: { source: "Spicy Lyrics", data, note: "Spicy Lyrics (arrived after the fallback)" } });
        return;
      }
    }
  }

  // ---------------- commands ----------------
  function playItem(msg) {
    const d = P.data || {};
    const ctxUri = (d.context && d.context.uri) || d.context_uri || "";
    const api = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
    try {
      if (api && typeof api.skipTo === "function") return api.skipTo({ uri: msg.uri, uid: msg.uid });
    } catch (e) {}
    try {
      if (ctxUri) return P.playUri(ctxUri, {}, { skipTo: { uri: msg.uri, uid: msg.uid } });
    } catch (e) {}
    try { P.playUri(msg.uri); } catch (e) { log("play failed", e); }
  }

  // Play from where the widgets show it: the song Spotify has loaded, or (when it has nothing
  // loaded, or a specific song was clicked) the one the app remembered, in its playlist if possible.
  async function resume(msg) {
    if (!msg.exact && currentItem()) { if (!safe(() => P.isPlaying(), false)) P.togglePlay(); return; }
    const api = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
    const play = (uri, opts) => (api && typeof api.play === "function" ? api.play({ uri }, {}, opts) : P.playUri(uri, {}, opts));
    try {
      if (!msg.contextUri) throw new Error("no context");
      await play(msg.contextUri, { skipTo: msg.uid ? { uri: msg.uri, uid: msg.uid } : { uri: msg.uri } });
    } catch (e) {
      try { await play(msg.uri, {}); } catch (e2) { log("resume failed", e2); return; }
    }
    if (!(msg.positionMs > 3000)) return;
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      const it = currentItem();
      if (it && it.uri === msg.uri && safe(() => P.isPlaying(), false)) { P.seek(Math.round(msg.positionMs)); return; }
    }
  }

  function handleCommand(msg) {
    try {
      switch (msg.action) {
        case "toggle": P.togglePlay(); break;
        case "resume": resume(msg).then(sendState, (e) => log("resume failed", e)); break;
        case "next": P.next(); break;
        case "prev": P.back(); break;
        case "seek": if (typeof msg.positionMs === "number") P.seek(Math.max(2, Math.round(msg.positionMs))); break;
        case "shuffle": P.toggleShuffle(); break;
        case "repeat": P.toggleRepeat(); break;
        case "heart": toggleLiked(); break;
        case "volume": if (typeof msg.value === "number") P.setVolume(Math.min(1, Math.max(0, msg.value))); break;
        case "playItem": playItem(msg); break;
      }
    } catch (e) { log("command failed", msg.action, e); }
    setTimeout(sendState, 150);
    setTimeout(() => sendQueue(false), 600);
  }

  // ---------------- connection ----------------
  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function connect() {
    try { ws = new WebSocket(RELAY_URL); } catch (e) { return scheduleReconnect(); }
    ws.onopen = () => {
      log("connected to widgets app");
      reconnectDelay = 1000;
      handleTrackChange(true);
    };
    ws.onmessage = (ev) => {
      try { const msg = JSON.parse(ev.data); if (msg.type === "command") handleCommand(msg); } catch (e) {}
    };
    ws.onclose = scheduleReconnect;
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }

  function scheduleReconnect() {
    ws = null;
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  }

  // Player events fire even when the Spotify window is minimised, unlike timers
  // which Chromium throttles in the background — so lean on events.
  if (typeof P.addEventListener === "function") {
    P.addEventListener("songchange", () => setTimeout(() => handleTrackChange(false), 100));
    P.addEventListener("onplaypause", sendState);
    let lastProgress = 0;
    P.addEventListener("onprogress", () => {
      const now = Date.now();
      if (now - lastProgress > 1000) { lastProgress = now; sendState(); }
    });
  }
  setInterval(() => {
    try {
      sendState(); handleTrackChange(false); sendQueue(false);
      if (Date.now() - likedCheckedAt > 5000) refreshLiked(); // catches likes made in Spotify itself
    } catch (e) { log("error", e); }
  }, 1000);

  connect();
})();
