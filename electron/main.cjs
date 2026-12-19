const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { Hub } = require('./hub.cjs');
const { Workspace } = require('./workspace.cjs');

const PORT = Number(process.env.LOOMWEAVE_PORT || 47831);
const MCP_PORT = Number(process.env.LOOMWEAVE_MCP_PORT || 47832);
let mcpProcess = null;
let hub = null;
// The workspace is the real project directory. Defaults to the folder that
// contains the app when running from source; a packaged build starts empty
// and asks the user to open one.
const ws = new Workspace({
  onChange: (dir, evt) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (evt) w.webContents.send('fs:changed', evt);
      else w.webContents.send('workspace:changed', dir);
    }
  }
});

// --- workspace IPC -------------------------------------------------------------
// Wrap every handler so a thrown "path escapes workspace" becomes a clean
// { ok:false, error } instead of an unhandled rejection in the renderer.
function ipcHandle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; }
    catch (err) { return { ok: false, error: String(err?.message || err) }; }
  });
}

ipcHandle('workspace:pick', async () => {
  const r = await dialog.showOpenDialog(BrowserWindow.getAllWindows()[0] || undefined, {
    title: '打开工作目录',
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths?.length) return null;
  return ws.open(r.filePaths[0]);
});
ipcHandle('workspace:open', (dir) => ws.open(dir));
ipcHandle('workspace:get', () => ws.root);
ipcHandle('workspace:recent', () => ws.recent());

ipcHandle('fs:list', (rel) => ws.list(rel));
ipcHandle('fs:read', (rel) => ws.read(rel));
ipcHandle('fs:write', (rel, content) => ws.write(rel, content));
ipcHandle('fs:create', (rel) => ws.create(rel));
ipcHandle('fs:mkdir', (rel) => ws.mkdir(rel));
ipcHandle('fs:delete', (rel) => ws.remove(rel));
ipcHandle('fs:rename', (rel, to) => ws.rename(rel, to));
ipcHandle('fs:stats', (rel) => ws.stats(rel));

// Scene document persistence: a JSON file inside the workspace.
ipcHandle('doc:save', async (rel, json) => {
  const target = rel || 'scene.loomweave.json';
  await ws.write(target, JSON.stringify(json, null, 2));
  return target;
});
ipcHandle('doc:load', async (rel) => {
  const text = await ws.read(rel || 'scene.loomweave.json');
  return JSON.parse(text);
});

// Software rendering: this box has an old GPU (GT 640, compute 3.0) whose
// driver crashes Electron 45's GPU process. WebGL falls back to SwiftShader,
// which is enough for editor previews and keeps the app stable everywhere.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

// Hard guard against instance recursion: if anything ever launches a second
// LoomWeave.exe without ELECTRON_RUN_AS_NODE, it must exit immediately
// instead of opening a window (and spawning yet another child).
if (!process.env.ELECTRON_RUN_AS_NODE) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      const [win] = BrowserWindow.getAllWindows();
      if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    });
  }
}

function startMcpServer() {
  if (mcpProcess) return;
  const server = path.join(__dirname, '..', 'mcp', 'server.mjs');
  // process.execPath is LoomWeave.exe itself inside Electron. Running it
  // without ELECTRON_RUN_AS_NODE would launch another GUI instance (which
  // would in turn spawn another one ...). ELECTRON_RUN_AS_NODE turns the
  // same binary into a plain Node runtime so the MCP server runs headless.
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', LOOMWEAVE_PORT: String(PORT), LOOMWEAVE_MCP_PORT: String(MCP_PORT) };
  delete env.ELECTRON_ENABLE_LOGGING;
  mcpProcess = spawn(process.execPath, [server], { env, stdio: 'ignore' });
  mcpProcess.on('exit', () => { mcpProcess = null; });
}

function stopMcpServer() {
  if (mcpProcess && !mcpProcess.killed) {
    try { mcpProcess.kill(); } catch {}
  }
  mcpProcess = null;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'LoomWeave',
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.setMenuBarVisibility(false);
  const selftest = process.argv.includes('--selftest');
  win.loadFile(path.join(__dirname, '..', 'public', 'index.html'), selftest ? { query: { selftest: '1' } } : undefined);
  return win;
}

function openDefaultWorkspace() {
  // Default workspace: a real project folder in the user's home, seeded from
  // the bundled example on first launch so the user owns the files and can
  // edit them with any tool. Override with LOOMWEAVE_WORKSPACE or "打开".
  const bundled = path.join(__dirname, '..', 'examples', 'three-starter');
  let defaultWs = process.env.LOOMWEAVE_WORKSPACE || path.join(os.homedir(), 'LoomWeave', 'three-starter');
  try {
    if (!process.env.LOOMWEAVE_WORKSPACE && !fs.existsSync(defaultWs) && fs.existsSync(bundled)) {
      fs.cpSync(bundled, defaultWs, { recursive: true });
    }
  } catch { /* fall through: the user can open a folder manually */ }
  // The self-test writes files; run it on a throwaway copy so nothing the
  // user owns is touched.
  if (process.argv.includes('--selftest')) {
    const tmp = path.join(os.tmpdir(), 'loomweave-selftest-' + process.pid);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.cpSync(fs.existsSync(defaultWs) ? defaultWs : bundled, tmp, { recursive: true });
    defaultWs = tmp;
  }
  if (fs.existsSync(defaultWs) && fs.statSync(defaultWs).isDirectory()) {
    ws.open(defaultWs).catch(() => {});
  }
}

app.whenReady().then(() => {
  openDefaultWorkspace();
  if (process.argv.includes('--selftest')) {
    // Headless functional verification: run the in-page self-test and exit
    // with its verdict. Console output is captured by ELECTRON_ENABLE_LOGGING.
    const win = createWindow();
    const timer = setTimeout(() => { console.error('SELFTEST TIMEOUT'); app.exit(2); }, 30000);
    win.webContents.on('console-message', (_e, _level, message) => {
      if (message.startsWith('SELFTEST ')) {
        clearTimeout(timer);
        const payload = message.slice('SELFTEST '.length);
        process.stdout.write(payload + '\n');
        try {
          const r = JSON.parse(payload);
          app.exit(r.ok ? 0 : 1);
        } catch { app.exit(1); }
      }
    });
    return;
  }
  startHub();
  startMcpServer();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function startHub() {
  if (hub) return;
  hub = new Hub({ port: PORT, log: (m) => console.log(m) });
  hub.listen().catch((err) => {
    // Port already in use usually means another LoomWeave instance owns it;
    // the single-instance lock should prevent that, so surface it clearly.
    console.error(`LoomWeave hub failed to listen on ${PORT}: ${err.message}`);
    hub = null;
  });
}

function stopHub() {
  if (!hub) return;
  hub.close();
  hub = null;
}

app.on('window-all-closed', () => {
  stopMcpServer();
  stopHub();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => { stopMcpServer(); stopHub(); });
