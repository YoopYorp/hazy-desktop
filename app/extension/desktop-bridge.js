// Hazy Desktop loader for Spicetify. Installed (and kept up to date) by the Hazy
// Desktop app itself. It fetches the real bridge code from the app over the local
// WebSocket every time Spotify starts, so updating Hazy Desktop never needs
// `spicetify apply`. If the app later serves a newer bridge, Spotify's UI reloads
// once to pick it up (playback isn't interrupted).
(function HazyLoader() {
  if (window.__hazyLoader) return;
  window.__hazyLoader = true;

  const URL_WS = "ws://127.0.0.1:8790/ws/loader";
  let loadedVersion = null;
  let delay = 1000;

  function run(code) {
    try {
      const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      const s = document.createElement("script");
      s.src = url;
      s.onload = () => URL.revokeObjectURL(url);
      s.onerror = () => { URL.revokeObjectURL(url); try { new Function(code)(); } catch (e) { console.error("[hazy-loader]", e); } };
      document.head.appendChild(s);
    } catch (e) {
      try { new Function(code)(); } catch (e2) { console.error("[hazy-loader]", e2); }
    }
  }

  function connect() {
    let ws;
    try { ws = new WebSocket(URL_WS); } catch (e) { return retry(); }
    ws.onopen = () => { delay = 1000; };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type !== "bridge" || !m.code) return;
      if (loadedVersion && loadedVersion !== m.version) { console.log("[hazy-loader] new bridge", m.version, "- reloading"); location.reload(); return; }
      if (loadedVersion) return;
      loadedVersion = m.version;
      console.log("[hazy-loader] starting bridge", m.version);
      run(m.code);
    };
    ws.onclose = retry;
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }

  function retry() {
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 10000);
  }

  connect();
})();
