# Hazy Desktop

Spotify widgets for the Windows desktop — the Hazy (Spicetify theme) look, with
lyrics rendered word-by-word the way [Spicy Lyrics](https://github.com/Spikerko/spicy-lyrics) does.

- **Main box** – album art, title, Liked Songs heart, and Spicy-style lyrics
- **Queue** – now playing, next in queue, next from the current context
- **Play bar** – shuffle, previous, play/pause, next, repeat, like, seek, volume

Each widget is its own transparent window that sits on the desktop behind your other
windows, on whichever monitor you choose.

## How it works

```
Spotify ── Spicetify loader ──(ws://127.0.0.1:8790/ws/loader)──▶ bridge code from the app
        └─ bridge (app/bridge) ──(ws /ws/spotify)──▶ relay (app/server.js) ──(ws /ws/widget)──▶ widgets
```

- `app/extension/desktop-bridge.js` – tiny Spicetify loader; the app installs it into
  Spicetify itself and runs `spicetify apply` only when it changes.
- `app/bridge/desktop-bridge.js` – runs inside Spotify: player state, queue, Liked Songs,
  lyrics (Spicy Lyrics cache → Spicy Lyrics API → Spotify → LRCLIB) and commands.
- `app/server.js` – local relay, LRCLIB fallback.
- `app/main.js` / `app/boot.js` – Electron app: widget windows, tray, settings,
  Spicetify install, and self-update from this repo's releases.
- `app/widgets/spicy/` – port of Spicy Lyrics' "Spring" lyrics renderer.

## Updates

The app checks this repo's latest release every 6 hours. A release needs an asset named
`hazy-desktop-app.json`, built with:

```
node tools/build-update.js
```

(after bumping `version` in `app/package.json`), and a tag `v<version>`.

## Licence

GNU AGPL-3.0. The lyrics renderer, its styles and the API response unpacker are ported
from Spicy Lyrics by Spikerko and contributors (AGPL-3.0).
