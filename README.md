# Hazy Desktop

Spotify widgets for the Windows desktop — the Hazy (Spicetify theme) look, with
lyrics rendered word-by-word the way [Spicy Lyrics](https://github.com/Spikerko/spicy-lyrics) does.

- **Main box** – album art, title, Liked Songs heart, and Spicy-style lyrics
- **Queue** – now playing, next in queue, next from the current context
- **Play bar** – shuffle, previous, play/pause, next, repeat, like, seek, volume

Each widget is its own transparent window that sits on the desktop behind your other
windows, on whichever monitor you choose. By default that's the second one; while it isn't
connected the widgets stay hidden rather than moving to the main monitor.

## How it works

```
Spotify ── bridge extension (app/bridge) ──(ws /ws/spotify)──▶ relay (app/server.js) ──(ws /ws/widget)──▶ widgets
```

- `app/bridge/desktop-bridge.js` – runs inside Spotify as a Spicetify extension: player
  state, queue, Liked Songs, lyrics (Spicy Lyrics cache → Spicy Lyrics API → Spotify →
  LRCLIB) and commands. The app writes it into Spicetify's Extensions folder, registers it,
  and runs `spicetify apply` itself when it changes or when a Spotify update has removed it
  (running `spicetify restore backup apply` if spicetify asks for it). It checks the copy
  in Spotify's `Apps\xpui\extensions` and logs every step to `%APPDATA%\Hazy Desktop\hazy.log`.
- `app/server.js` – local relay, LRCLIB fallback.
- `app/main.js` / `app/boot.js` – Electron app: widget windows, tray, settings,
  Spicetify install, and self-update from this repo's releases.
- `app/widgets/spicy/` – port of Spicy Lyrics' "Spring" lyrics renderer.

## Updates

The app updates itself straight from this repo — no releases or build step. Every hour it
reads `app/package.json` on the newest commit of `main`; if the version is higher than its
own, it downloads that commit's `app/` files into `%APPDATA%\Hazy Desktop\app-update\<version>`
and restarts into them (`app/boot.js`, which falls back to the installed copy if an update
fails to start). So shipping an update is: change the code, bump `version` in
`app/package.json`, push to `main`.

Updates reuse the installed `node_modules`, so a version that adds a dependency needs a full
reinstall (the app says so in Settings instead of updating). If an update changes the bridge,
the Spotify extension is re-applied once Spotify has been paused for 20 seconds (or right away,
without starting Spotify, if it's closed), so music is never cut off.

## Licence

GNU AGPL-3.0. The lyrics renderer, its styles and the API response unpacker are ported
from Spicy Lyrics by Spikerko and contributors (AGPL-3.0).
