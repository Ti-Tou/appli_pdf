// Pont sécurisé entre l'interface et le processus principal
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openFile: (opts) => ipcRenderer.invoke('open-file', opts),
  saveFile: (opts) => ipcRenderer.invoke('save-file', opts),
  saveMany: (files) => ipcRenderer.invoke('save-many', files),
  saveExport: (opts) => ipcRenderer.invoke('save-export', opts),
  ocrPage: (opts) => ipcRenderer.invoke('ocr-page', opts),
  ocrWarmUp: (opts) => ipcRenderer.invoke('ocr-warm-up', opts),
  ocrCancel: () => ipcRenderer.invoke('ocr-cancel'),
  setDirty: (v) => ipcRenderer.send('set-dirty', v),
  setTitle: (t) => ipcRenderer.send('set-title', t),
  onMenu: (cb) => ipcRenderer.on('menu', (_e, action) => cb(action)),
  onOpenFile: (cb) => ipcRenderer.on('open-file', (_e, file) => cb(file)),
});
