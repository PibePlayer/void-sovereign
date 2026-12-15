'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('voidSovereignDesktop', {
  isElectron: true,
  platform: process.platform,
  /**
   * Persist an exported WebM battle recording directly to the user's disk via native Save dialog.
   * @param {ArrayBuffer | Uint8Array} buffer
   * @param {string} suggestedName
   * @returns {Promise<{ saved: boolean; filePath?: string; error?: string }>}
   */
  saveVideoClip: (buffer, suggestedName) => {
    return ipcRenderer.invoke('save-video-clip', { buffer, suggestedName });
  },
});
