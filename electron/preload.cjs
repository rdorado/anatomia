/**
 * Hardened preload bridge exposing a narrow typed API to the renderer.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  getBackendUrl: () => ipcRenderer.invoke('anatomia:get-backend-url'),
  getAppInfo: () => ipcRenderer.invoke('anatomia:get-app-info'),
  saveExportFiles: (payload) => ipcRenderer.invoke('anatomia:save-export-files', payload),
  revealFile: (filePath) => ipcRenderer.invoke('anatomia:reveal-file', filePath),
});
