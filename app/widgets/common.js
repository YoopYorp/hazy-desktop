// Shared data connection + helpers for every widget.
const Hazy = (() => {
  const store = { state: null, lyrics: null, queue: null, spotify: false, relay: false };
  const listeners = { state: [], lyrics: [], queue: [], status: [] };
  let ws = null;

  const emit = (type) => listeners[type].forEach((cb) => cb(store[type], store));

  function connect() {
    ws = new WebSocket("ws://127.0.0.1:8790/ws/widget");
    ws.onopen = () => { store.relay = true; emit("status"); };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "status") { store.spotify = msg.spotify; emit("status"); }
      else if (listeners[msg.type]) { store[msg.type] = msg; emit(msg.type); }
    };
    ws.onclose = () => { store.relay = false; emit("status"); setTimeout(connect, 1500); };
  }

  function command(action, extra = {}) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "command", action, ...extra }));
  }

  // playback position, interpolated locally between updates
  function position() {
    const s = store.state;
    if (!s) return 0;
    const p = s.positionMs + (s.isPlaying ? Date.now() - s.sentAt : 0);
    const d = s.track ? s.track.durationMs : 0;
    return d ? Math.min(Math.max(p, 0), d) : Math.max(p, 0);
  }

  // optimistic local change so buttons react instantly
  function patchState(changes) {
    if (!store.state) return;
    store.state = { ...store.state, positionMs: position(), sentAt: Date.now(), ...changes };
    emit("state");
  }

  const fmt = (ms) => { const s = Math.floor((ms || 0) / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  const esc = (t) => String(t || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  const on = (type, cb) => listeners[type].push(cb);

  // ---- host integration (edit mode, tint, resize grip) ----
  function setupHost(label) {
    const lab = document.createElement("div");
    lab.className = "edit-label"; lab.textContent = label + " · drag to move";
    const grip = document.createElement("div");
    grip.className = "grip"; grip.title = "Drag to resize";
    const gear = document.createElement("button");
    gear.className = "gear"; gear.title = "Settings";
    gear.innerHTML = '<svg viewBox="0 0 24 24"><path d="M19.14 12.94c.04-.31.06-.62.06-.94s-.02-.63-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.48.41l-.36 2.54c-.59.24-1.13.56-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.71 8.87a.48.48 0 0 0 .12.61l2.03 1.58c-.05.31-.09.63-.09.94s.02.63.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.48.48 0 0 0-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"/></svg>';
    gear.addEventListener("click", () => window.hazyHost && hazyHost.openSettings());
    document.body.append(lab, grip, gear);

    if (!window.hazyHost) return;
    hazyHost.onEdit((on) => document.body.classList.toggle("edit", on));
    hazyHost.onTint((v) => document.documentElement.style.setProperty("--tint", v));
    hazyHost.onLyricsScale((v) => document.documentElement.style.setProperty("--SL-LyricsScale", v));

    let sx = 0, sy = 0;
    grip.addEventListener("pointerdown", (e) => {
      sx = e.screenX; sy = e.screenY;
      grip.setPointerCapture(e.pointerId);
      hazyHost.resizeStart();
    });
    grip.addEventListener("pointermove", (e) => {
      if (grip.hasPointerCapture(e.pointerId)) hazyHost.resizeBy(e.screenX - sx, e.screenY - sy);
    });
    const end = (e) => { if (grip.hasPointerCapture(e.pointerId)) { grip.releasePointerCapture(e.pointerId); hazyHost.resizeEnd(); } };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }

  const ICONS = {
    play: '<path d="M8 5v14l11-7z"/>',
    pause: '<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>',
    prev: '<path d="M6 5h2v14H6zM20 5v14L9.5 12z"/>',
    next: '<path d="M16 5h2v14h-2zM4 5v14l10.5-7z"/>',
    shuffle: '<path d="M10.59 9.17 5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>',
    repeat: '<path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/>',
    repeatOne: '<path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z"/>',
    heart: '<path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>',
    heartOutline: '<path d="M16.5 3c-1.74 0-3.41.81-4.5 2.09C10.91 3.81 9.24 3 7.5 3 4.42 3 2 5.42 2 8.5c0 3.78 3.4 6.86 8.55 11.54L12 21.35l1.45-1.32C18.6 15.36 22 12.28 22 8.5 22 5.42 19.58 3 16.5 3zm-4.4 15.55-.1.1-.1-.1C7.14 14.24 4 11.39 4 8.5 4 6.5 5.5 5 7.5 5c1.54 0 3.04.99 3.57 2.36h1.87C13.46 5.99 14.96 5 16.5 5c2 0 3.5 1.5 3.5 3.5 0 2.89-3.14 5.74-7.9 10.05z"/>',
    volume: '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>',
    volumeOff: '<path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/>',
    spotify: '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm4.6 14.4a.62.62 0 0 1-.86.2c-2.35-1.43-5.3-1.76-8.79-.96a.62.62 0 1 1-.28-1.21c3.81-.87 7.09-.5 9.73 1.12.3.18.39.56.2.85zm1.22-2.72a.78.78 0 0 1-1.07.26c-2.69-1.65-6.78-2.13-9.96-1.17a.78.78 0 1 1-.45-1.49c3.63-1.1 8.15-.57 11.23 1.33.37.22.48.7.25 1.07zm.1-2.83C14.7 8.94 9.38 8.77 6.3 9.7a.94.94 0 1 1-.54-1.79c3.53-1.07 9.4-.86 13.1 1.34a.94.94 0 0 1-.94 1.6z"/>',
  };
  const icon = (name, size = 22) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}">${ICONS[name]}</svg>`;

  // Liked Songs heart: keeps a button in sync with the current track, toggles on click
  function bindHeart(btn, size = 20) {
    const draw = () => {
      const s = store.state;
      const liked = !!(s && s.heart);
      btn.innerHTML = icon(liked ? "heart" : "heartOutline", size);
      btn.classList.toggle("on", liked);
      btn.title = liked ? "Remove from Liked Songs" : "Save to Liked Songs";
      btn.classList.toggle("hidden", !(s && s.track));
    };
    btn.classList.add("icon-btn", "heart");
    btn.addEventListener("click", () => {
      const s = store.state;
      if (!s || !s.track) return;
      patchState({ heart: !s.heart });
      btn.classList.remove("pop"); void btn.offsetWidth; btn.classList.add("pop");
      command("heart");
    });
    on("state", draw);
    draw();
  }

  setTimeout(connect, 0);
  return { on, command, position, patchState, fmt, esc, icon, store, setupHost, bindHeart };
})();
