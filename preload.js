'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('crystal', {
  importExport: (name, bytes) => ipcRenderer.invoke('import-export', name, bytes),
  removeExport: (system, target) => ipcRenderer.invoke('remove-export', system, target),
  reviewInterval: (system, target, state, range) => ipcRenderer.invoke('review-interval', system, target, state, range),
  assessConfirmed: (system, target, choices) => ipcRenderer.invoke('assess-confirmed', system, target, choices),
  saveSession: (system, choices) => ipcRenderer.invoke('save-session', system, choices),
  openSession: () => ipcRenderer.invoke('open-session'),
});
