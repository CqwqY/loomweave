const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.LOOMWEAVE_PORT || 47831);
const MCP_PORT = Number(process.env.LOOMWEAVE_MCP_PORT || 47832);
let mcpProcess = null;

// Software rendering: this box has an old GPU (GT 640, compute 3.0) whose
// driver crashes Electron 45's GPU process. WebGL falls back to SwiftShader,
// which is enough for editor previews and keeps the app stable everywhere.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

function startMcpServer() {
  if (mcpProcess) return;
  const server = path.join(__dirname, '..', 'mcp', 'server.mjs');
  mcpProcess = spawn(process.execPath, [server], {
    env: { ...process.env, LOOMWEAVE_PORT: String(PORT), LOOMWEAVE_MCP_PORT: String(MCP_PORT) },
    stdio: 'ignore'
  });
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

app.whenReady().then(() => {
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
  startMcpServer();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  stopMcpServer();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', stopMcpServer);
