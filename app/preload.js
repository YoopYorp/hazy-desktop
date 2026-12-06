// Bridges the widget pages / settings page and the Electron main process.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hazyHost", {
  // widgets
  onEdit: (cb) => ipcRenderer.on("edit-mode", (_e, on) => cb(on)),
  onTint: (cb) => ipcRenderer.on("tint", (_e, value) => cb(value)),
  onLyricsScale: (cb) => ipcRenderer.on("lyrics-scale", (_e, value) => cb(value)),
  resizeStart: () => ipcRenderer.send("resize-start"),
  resizeBy: (dx, dy) => ipcRenderer.send("resize-by", dx, dy),
  resizeEnd: () => ipcRenderer.send("resize-end"),
  openSpotify: () => ipcRenderer.send("open-spotify"),
  openSettings: () => ipcRenderer.send("open-settings"),
  // settings page
  getSettings: () => ipcRenderer.invoke("get-settings"),
  onSettings: (cb) => ipcRenderer.on("settings-state", (_e, state) => cb(state)),
  setSetting: (key, value) => ipcRenderer.send("set-setting", key, value),
  action: (name) => ipcRenderer.send("action", name),
});
