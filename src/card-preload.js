const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("card", {
  onShow: (fn) => ipcRenderer.on("show", (_e, data) => fn(data)),
  answer: (id) => ipcRenderer.send("card-answer", id),
  decline: (id) => ipcRenderer.send("card-decline", id),
});
