'use strict';

const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');

// Enable hardware-accelerated WebGL on Windows GPUs and allow background Ultra Pre-Render
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-webgl');
app.commandLine.appendSwitch('enable-accelerated-2d-canvas');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

let mainWindow = null;

function isDevMode() {
  return process.env.NODE_ENV === 'development' || process.argv.includes('--dev');
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: '#080c12',
    title: 'Void Sovereign',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  mainWindow = win;

  win.once('ready-to-show', () => {
    win.show();
  });

  // F11 toggles fullscreen cleanly on Windows
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    }
  });

  const distIndex = path.join(__dirname, '../dist/index.html');
  const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';

  if (isDevMode() || !fs.existsSync(distIndex)) {
    win.loadURL(devUrl).catch((err) => {
      console.error('[Void Sovereign] Failed to load dev server URL:', err);
    });
  } else {
    win.loadFile(distIndex).catch((err) => {
      console.error('[Void Sovereign] Failed to load dist/index.html:', err);
    });
  }

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });
}

// IPC: Save exported WebM battle video clip directly to disk
ipcMain.handle('save-video-clip', async (event, payload) => {
  try {
    if (!payload || !payload.buffer) {
      return { saved: false, error: 'Missing video buffer' };
    }

    const rawName =
      typeof payload.suggestedName === 'string' && payload.suggestedName.trim().length > 0
        ? payload.suggestedName.trim()
        : `void-sovereign-battle-${Date.now()}.webm`;
    const safeName = rawName.endsWith('.webm') ? rawName : `${rawName}.webm`;

    const ownerWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const saveResult = await dialog.showSaveDialog(ownerWindow, {
      title: 'Save Battle Clip',
      defaultPath: path.join(app.getPath('videos'), safeName),
      filters: [{ name: 'WebM Video', extensions: ['webm'] }],
    });

    if (saveResult.canceled || !saveResult.filePath) {
      return { saved: false };
    }

    const rawBuffer = payload.buffer;
    const nodeBuffer = Buffer.isBuffer(rawBuffer)
      ? rawBuffer
      : rawBuffer instanceof ArrayBuffer
        ? Buffer.from(rawBuffer)
        : ArrayBuffer.isView(rawBuffer)
          ? Buffer.from(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength)
          : Buffer.from(rawBuffer);

    await fsp.writeFile(saveResult.filePath, nodeBuffer);
    return { saved: true, filePath: saveResult.filePath };
  } catch (err) {
    return {
      saved: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
