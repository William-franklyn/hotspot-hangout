// desktop/main.cjs
// Electron wrapper for Hotspot Hangout.
//
// Goal: a non-technical user (a teacher) installs the app once, double-clicks the
// icon, and the host dashboard opens. No terminal, no Node install, no npm.
//
// How it works:
//   1. We start the EXISTING Node server (server/index.js) as a child process.
//      We reuse Electron's own bundled Node runtime for this (ELECTRON_RUN_AS_NODE),
//      so nothing extra has to be installed on the machine.
//   2. We wait until the server answers on http://127.0.0.1:8080.
//   3. We open a window pointed at the host dashboard.
//   4. We answer the browser's screen-capture request ourselves, because in
//      Electron there is no built-in "choose what to share" picker.

const { app, BrowserWindow, session, desktopCapturer, shell, dialog } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');

const PORT = 8080;
const SERVER = path.join(__dirname, '..', 'server', 'index.js');
let serverProc = null;
let win = null;

// --- start the server as a child process ---
function startServer() {
  serverProc = spawn(process.execPath, [SERVER, '--port', String(PORT)], {
    // ELECTRON_RUN_AS_NODE makes the Electron binary behave as plain Node,
    // so we can run server/index.js with zero external dependencies.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => console.log('[server]', d.toString().trim()));
  serverProc.stderr.on('data', (d) => console.error('[server]', d.toString().trim()));
  serverProc.on('exit', (code) => {
    serverProc = null;
    if (code && !app.isQuitting) {
      dialog.showErrorBox('Hotspot Hangout', `The server stopped unexpectedly (exit code ${code}).`);
    }
  });
}

// --- wait until the server is ready, then run cb() ---
function waitForServer(cb, tries = 0) {
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/info', timeout: 1000 }, (res) => {
    res.resume();
    cb();
  });
  req.on('error', () => {
    if (tries > 60) {
      dialog.showErrorBox('Hotspot Hangout', 'The server did not start in time. Please reopen the app.');
      app.quit();
      return;
    }
    setTimeout(() => waitForServer(cb, tries + 1), 250);
  });
  req.on('timeout', () => req.destroy());
}

// --- the window ---
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    title: 'Hotspot Hangout',
    backgroundColor: '#0d1117',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadURL(`http://127.0.0.1:${PORT}/host`);
  // Keep stray links in the system browser instead of new Electron windows.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  // The dashboard asks for microphone and screen. Grant those automatically so
  // the teacher isn't stuck on permission prompts.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(true));

  // The host page calls navigator.mediaDevices.getDisplayMedia(). A real browser
  // would show a "pick a screen/window" dialog; in Electron we answer it here.
  // v1 shares the whole primary screen (plus system audio on Windows via loopback).
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen', 'window'] })
      .then((sources) => {
        const screen = sources.find((s) => s.id.startsWith('screen')) || sources[0];
        if (!screen) return callback({});
        try {
          // audio:'loopback' captures the computer's own sound (Windows).
          // If the host page didn't ask for audio, no audio track is attached.
          callback({ video: screen, audio: 'loopback' });
        } catch {
          callback({ video: screen });
        }
      })
      .catch(() => callback({}));
  });

  startServer();
  waitForServer(createWindow);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (serverProc) serverProc.kill();
});
app.on('window-all-closed', () => {
  if (serverProc) serverProc.kill();
  app.quit();
});
