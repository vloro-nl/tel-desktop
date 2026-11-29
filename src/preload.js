// Brug tussen app.vloro.tel en de desktop-app (window.VloroApp), zelfde vorm als de Android-app.
const { contextBridge, ipcRenderer } = require("electron");

const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

contextBridge.exposeInMainWorld("VloroApp", {
  platform: () => platform,
  pushToken: () => "",
  callStarted: (json) => ipcRenderer.send("call", "started", json),
  callActive: () => ipcRenderer.send("call", "active"),
  callEnded: () => ipcRenderer.send("call", "ended"),
  audioRoutes: () => "[]",
  setAudioRoute: () => false,
  audioRoute: () => "default",
  openExternal: (url) => ipcRenderer.send("open-external", url),
  // Alleen desktop: zwevende belkaart
  incoming: (json) => ipcRenderer.send("incoming", json),
  incomingGone: (id) => ipcRenderer.send("incoming-gone", id),
  unread: (n) => ipcRenderer.send("unread", n),
  version: () => (process.argv.find((a) => a.startsWith("--vloro-version=")) || "").split("=")[1] || "",
  checkUpdate: () => ipcRenderer.send("update-check"),
  notify: (json) => ipcRenderer.send("notify", json),
  notifyClose: (tag) => ipcRenderer.send("notify-close", tag),
  status: (json) => ipcRenderer.send("status", json),
});
