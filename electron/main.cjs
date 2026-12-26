const { app, BrowserWindow, BrowserView, ipcMain, dialog, shell, screen } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { Hub } = require('./hub.cjs');
const { Workspace } = require('./workspace.cjs');
const { Project } = require('./project.cjs');
const { discoverScenes } = require('./scenes.cjs');

const PORT = Number(process.env.LOOMWEAVE_PORT || 47831);
const MCP_PORT = Number(process.env.LOOMWEAVE_MCP_PORT || 47832);
let mcpProcess = null;
let hub = null;
// The workspace is the real project directory. Defaults to the folder that
// contains the app when running from source; a packaged build starts empty
// and asks the user to open one.
const ws = new Workspace({
  // Isolated runs (self-test and automated probes) use a scratch recent list
  // so throwaway workspaces never show up in the user's "最近" menu. Probes
  // use --isolated-recent (without --selftest, which would run the test suite).
  recentFile: (process.argv.includes('--selftest') || process.argv.includes('--isolated-recent'))
    ? path.join(os.tmpdir(), 'loomweave-selftest-recent.json') : undefined,
  onChange: (dir, evt) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (evt) w.webContents.send('fs:changed', evt);
      else w.webContents.send('workspace:changed', dir);
    }
  }
});
// The live preview: serves the workspace + the project's own `three` so the
// entry module runs unchanged inside the editor's viewport iframe.
const project = new Project({
  ws,
  log: (m) => console.log(m)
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
// Last workspace opened in a previous session (the most recent entry), or
// null when there is none or the folder no longer exists.
ipcHandle('workspace:last', () => {
  const first = ws.recent()[0];
  if (!first || !fs.existsSync(first)) return null;
  return first;
});
// Open a bundled example: seeded into ~/LoomWeave/<name> once, then opened
// like any other folder so the user owns (and can edit) the files.
ipcHandle('workspace:openExample', (_e, name) => {
  const safe = String(name || '').replace(/[^a-z0-9_-]+/gi, '');
  const src = path.join(__dirname, '..', 'examples', safe);
  if (!safe || !fs.existsSync(src)) throw new Error('unknown example: ' + name);
  const dst = path.join(os.homedir(), 'LoomWeave', safe);
  if (!fs.existsSync(dst)) fs.cpSync(src, dst, { recursive: true });
  return ws.open(dst);
});
ipcHandle('workspace:examples', () => {
  const dir = path.join(__dirname, '..', 'examples');
  try { return fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, 'loomweave.project.json'))); } catch { return []; }
});
ipcHandle('workspace:open', (dir) => ws.open(dir));
// Close the current workspace without quitting: the editor shows its home
// page. Broadcast separately from workspace:changed (dir === null).
ipcHandle('workspace:close', async () => {
  await project.stop().catch(() => {});
  ws.close();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('workspace:closed');
  return true;
});
ipcHandle('workspace:get', () => ws.root);
ipcHandle('workspace:recent', () => ws.recent());
ipcHandle('workspace:forgetRecent', (_e, dir) => ws.forgetRecent(String(dir || '')));

ipcHandle('fs:list', (rel) => ws.list(rel));
ipcHandle('fs:read', (rel) => ws.read(rel));
ipcHandle('fs:write', (rel, content) => ws.write(rel, content));
ipcHandle('fs:create', (rel) => ws.create(rel));
ipcHandle('fs:mkdir', (rel) => ws.mkdir(rel));
ipcHandle('fs:delete', (rel) => ws.remove(rel));
ipcHandle('fs:rename', (rel, to) => ws.rename(rel, to));
ipcHandle('fs:copy', (rel, to) => ws.copy(rel, to));
ipcHandle('fs:stats', (rel) => ws.stats(rel));
// Locate the source that fills a runtime DOM UI element. `needles` are static
// fragments lifted from the element's id / class / visible text (dynamic
// numbers and interpolated values are stripped by the renderer). Returns
// scored line hits inside the workspace so the editor can jump to the code.
const SEARCH_SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'vendor', 'vendor-three', '.tmp']);
ipcHandle('fs:findInFiles', async (needles) => {
  if (!ws.root) return [];
  const list = [...new Set((Array.isArray(needles) ? needles : [])
    .map((n) => String(n || '').trim()).filter((n) => n.length >= 2))].slice(0, 10);
  if (!list.length) return [];
  const lower = list.map((n) => n.toLowerCase());
  const hits = [];
  const walk = async (rel, depth) => {
    if (depth > 6 || hits.length >= 400) return;
    let entries;
    try { entries = await fs.promises.readdir(ws.resolve(rel), { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (SEARCH_SKIP.has(ent.name) || ent.name.startsWith('.')) continue;
      const p = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) { await walk(p, depth + 1); continue; }
      if (!ent.isFile() || !/\.(m?js|cjs|ts|tsx|jsx|html|htm|css|vue|svelte|json|txt|md)$/i.test(ent.name)) continue;
      let text;
      try {
        const st = await fs.promises.stat(ws.resolve(p));
        if (st.size > 1024 * 1024) continue;
        text = await fs.promises.readFile(ws.resolve(p), 'utf8');
      } catch { continue; }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const low = lines[i].toLowerCase();
        let score = 0;
        const matched = [];
        for (let k = 0; k < lower.length; k++) {
          if (low.includes(lower[k])) { score += k < 2 ? 3 : 1; matched.push(list[k]); }
        }
        if (!score) continue;
        hits.push({ path: p, line: i + 1, snippet: lines[i].trim().slice(0, 180), score, matched });
        if (hits.length >= 400) break;
      }
    }
  };
  await walk('', 0);
  const isSource = (p) => /\.(m?js|cjs|ts|tsx|jsx|html|htm|css|vue|svelte)$/i.test(p);
  hits.sort((a, b) => (b.score + (b.matched.length > 1 ? 4 : 0)) - (a.score + (a.matched.length > 1 ? 4 : 0))
    || (isSource(a.path) === isSource(b.path) ? 0 : isSource(a.path) ? -1 : 1));
  return hits.slice(0, 120);
});
// --- built-in AI assistant (OpenAI-compatible) ----------------------------------
// Settings are user-level (not inside the project workspace) so switching
// working directories never loses the model configuration. The API key is
// never echoed back in full and never written to logs.
const AI_SETTINGS_FILE = () => path.join(app.getPath('userData'), 'ai-settings.json');
const AI_DEFAULTS = {
  baseURL: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: '',
  systemPrompt: '你是 LoomWeave 编辑器内的辅助 AI，帮助用户理解与修改 Three.js / 2D 项目源码和场景。回答简洁、给具体文件与行号，不要臆造 API。',
  temperature: 0.3
};
function readAISettings() {
  try { return { ...AI_DEFAULTS, ...JSON.parse(fs.readFileSync(AI_SETTINGS_FILE(), 'utf8')) }; }
  catch { return { ...AI_DEFAULTS }; }
}
function publicAISettings(s) {
  return {
    baseURL: s.baseURL, model: s.model, systemPrompt: s.systemPrompt,
    temperature: s.temperature,
    apiKeyMasked: s.apiKey ? s.apiKey.slice(0, 3) + '****' + s.apiKey.slice(-3) : '',
    hasKey: !!s.apiKey
  };
}
ipcHandle('ai:getSettings', () => publicAISettings(readAISettings()));
ipcHandle('ai:saveSettings', (partial) => {
  const cur = readAISettings();
  const next = { ...cur };
  for (const k of ['baseURL', 'model', 'systemPrompt']) {
    if (typeof partial?.[k] === 'string') next[k] = partial[k].trim() || cur[k];
  }
  if (partial?.temperature !== undefined) {
    const t = Number(partial.temperature);
    if (Number.isFinite(t)) next.temperature = Math.max(0, Math.min(2, t));
  }
  if (typeof partial?.apiKey === 'string') {
    if (partial.apiKey === '__CLEAR__') next.apiKey = '';
    else if (partial.apiKey.trim()) next.apiKey = partial.apiKey.trim();
  }
  if (!/^https?:\/\//i.test(next.baseURL)) throw new Error('API 地址必须以 http:// 或 https:// 开头');
  fs.mkdirSync(path.dirname(AI_SETTINGS_FILE()), { recursive: true });
  fs.writeFileSync(AI_SETTINGS_FILE(), JSON.stringify(next, null, 2), 'utf8');
  return publicAISettings(next);
});
// Per-workspace AI conversation store: one entry per workspace root under
// userData/ai-sessions.json. Switching working directories or restarting the
// app restores each project's own transcript and model history; nothing is
// written into the project folder. Settings stay user-level (above).
const AI_SESSIONS_FILE = () => path.join(app.getPath('userData'), 'ai-sessions.json');
const AI_SESSIONS_MAX = 200;
function readAISessions() {
  try {
    const o = JSON.parse(fs.readFileSync(AI_SESSIONS_FILE(), 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch { return {}; }
}
function aiSessionKey(root) {
  const s = String(root || '').trim();
  if (!s) throw new Error('缺少工作目录');
  return path.resolve(s);
}
ipcHandle('ai:getSession', (root) => {
  const key = aiSessionKey(root);
  const s = readAISessions()[key];
  return s && typeof s === 'object' ? s : null;
});
ipcHandle('ai:saveSession', (root, session) => {
  const key = aiSessionKey(root);
  const all = readAISessions();
  const history = Array.isArray(session?.history) ? session.history : [];
  const ui = Array.isArray(session?.ui) ? session.ui : [];
  // Renderer already trims; hard caps here keep the file bounded even if a
  // future client sends too much.
  all[key] = { updatedAt: Date.now(), history: history.slice(-400), ui: ui.slice(-200) };
  const keys = Object.keys(all);
  if (keys.length > AI_SESSIONS_MAX) {
    keys.sort((a, b) => (all[a]?.updatedAt || 0) - (all[b]?.updatedAt || 0));
    for (const old of keys.slice(0, keys.length - AI_SESSIONS_MAX)) delete all[old];
  }
  fs.mkdirSync(path.dirname(AI_SESSIONS_FILE()), { recursive: true });
  fs.writeFileSync(AI_SESSIONS_FILE(), JSON.stringify(all), 'utf8');
  return { updatedAt: all[key].updatedAt };
});
// Shared model call: OpenAI-compatible /chat/completions, optional tools and
// optional SSE streaming (deltas are pushed to the renderer as 'ai:delta').
const AGENT_SYSTEM = '你可以调用工具查看与修改工作目录中的文件：list_files 列目录，read_file 读文件，search_code 搜索代码，open_file 在编辑器打开并跳转。修改代码必须调用 edit_file 或 write_file，宿主会弹窗请求用户许可；用户拒绝后不要重复尝试同一修改。编辑器内置物理引擎 cannon-es 与渲染引擎 three.js，能力以组件形式挂在场景物体上：用 list_scene 查看场景实体，用 add_component / set_component 给物体添加或调整 Rigidbody（mode dynamic|static|kinematic, mass, drag, angularDrag, gravityScale, useGravity, freezeRotation, lockPosition）、Collider（collision simple|complex, shape box|sphere|capsule|cylinder|mesh, size, radius, height, center, isTrigger, friction, restitution）、MeshRenderer（mesh, color, metalness, roughness, emissive, opacity, wireframe）等组件，这些改动同样先请求许可。项目参数（物理重力/步长、渲染背景/色调映射/雾、自定义条目 gameplay.entries：{name,value} 键值对）存放在项目设置大图 loomweave.settings.json：用 get_project_settings 读取、update_project_settings 修改（同样需要许可）。自定义条目是重复性的简单配置，由人直接增删改（兑换码等也作为普通条目），AI 只在用户要求时补充。回答用中文、简洁。引用代码位置一律写成 相对路径:行号（例如 src/main.js:42），不要用 Markdown 链接包裹，编辑器会自动把它渲染成可点击的跳转卡片；需要直接带用户去看某处时调用 open_file。';
function aiApiMessage(m) {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content ?? '') };
  if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
    return { role: 'assistant', content: m.content == null ? null : String(m.content), tool_calls: m.tool_calls };
  }
  return { role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') };
}
function aiAccumulateToolCalls(acc, deltas) {
  for (const d of deltas || []) {
    const i = Number.isInteger(d.index) ? d.index : acc.length;
    if (!acc[i]) acc[i] = { id: '', type: 'function', function: { name: '', arguments: '' } };
    if (d.id) acc[i].id = d.id;
    if (d.function?.name && !acc[i].function.name) acc[i].function.name = d.function.name;
    if (d.function?.arguments) acc[i].function.arguments += d.function.arguments;
  }
}
async function callAI({ requestId, payload, sender }) {
  const s = readAISettings();
  if (!s.apiKey) throw new Error('未配置 API Key：点顶栏「设置」填写后重试');
  if (!/^https?:\/\//i.test(s.baseURL)) throw new Error('API 地址无效');
  const messages = Array.isArray(payload) ? payload : payload?.messages;
  const tools = !Array.isArray(payload) && Array.isArray(payload?.tools) ? payload.tools : null;
  if (!Array.isArray(messages) || !messages.length) throw new Error('没有消息可发送');
  const stream = !!requestId;
  const url = s.baseURL.replace(/\/+$/, '') + '/chat/completions';
  const body = {
    model: s.model,
    messages: [{ role: 'system', content: AGENT_SYSTEM + '\n' + s.systemPrompt }, ...messages.map(aiApiMessage)],
    temperature: s.temperature
  };
  if (tools && tools.length) { body.tools = tools; body.tool_choice = 'auto'; }
  if (stream) body.stream = true;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + s.apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(stream ? 180000 : 60000)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`AI 接口 ${res.status}: ${errText.slice(0, 240)}`);
  }
  const emit = (delta) => {
    if (!delta || !requestId || !sender || sender.isDestroyed()) return;
    sender.send('ai:delta', { requestId, delta });
  };
  const ct = String(res.headers.get('content-type') || '');
  let content = '';
  const tcAcc = [];
  if (stream && /text\/event-stream/i.test(ct)) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let done = false;
    while (!done) {
      const { value, done: rd } = await reader.read();
      if (rd) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') { done = true; break; }
        let obj;
        try { obj = JSON.parse(data); } catch { continue; }
        const delta = obj?.choices?.[0]?.delta || obj?.choices?.[0]?.message;
        if (!delta) continue;
        if (typeof delta.content === 'string' && delta.content) { content += delta.content; emit(delta.content); }
        if (Array.isArray(delta.tool_calls)) aiAccumulateToolCalls(tcAcc, delta.tool_calls);
      }
    }
  } else {
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('AI 响应解析失败: ' + text.slice(0, 240)); }
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw new Error('AI 返回中没有 choices[0].message');
    if (typeof msg.content === 'string') { content = msg.content; emit(content); }
    else if (Array.isArray(msg.content)) { content = msg.content.map((x) => x?.text || '').join(''); if (content) emit(content); }
    if (Array.isArray(msg.tool_calls)) aiAccumulateToolCalls(tcAcc, msg.tool_calls.map((t, i) => ({ ...t, index: i })));
  }
  const toolCalls = tcAcc.filter(Boolean).map((t) => ({
    id: t.id || 'call_' + Math.random().toString(36).slice(2, 10),
    type: 'function',
    function: { name: t.function.name, arguments: t.function.arguments || '{}' }
  }));
  return { content, toolCalls };
}
ipcHandle('ai:chat', (payload) => callAI({ payload }));
ipcMain.handle('ai:chat-stream', async (_e, requestId, payload) => {
  try { return { ok: true, value: await callAI({ requestId: String(requestId || ''), payload, sender: _e.sender }) }; }
  catch (err) { return { ok: false, error: String(err?.message || err) }; }
});
ipcHandle('shell:openExternal', async (url) => {
  // Only http(s) URLs: the editor never passes file:// or custom schemes here.
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('only http(s) URLs can be opened externally');
  await shell.openExternal(url);
  return true;
});

// --- embedded browser (project preview) -----------------------------------------
// The preview is a BrowserView: its own renderer process, layered over the
// editor window at a rectangle the editor reports (#preview-browser-host).
// The project's own WebGL context therefore never shares a GPU channel with
// the editor's viewport, which is what deadlocked low-end GPUs when both
// lived in one renderer (host <canvas> + guest <webview>).
//
// Bridge: the BrowserView gets electron/preview-preload.cjs, which exposes
// window.mountLoomWeave() to the project. Its messages ('mounted', 'ready',
// 'click', 'error') arrive here over 'lw:msg' and are forwarded to the editor
// window as 'preview:message'. Calls the other way (editor -> project) are
// 'preview:exec' RPCs answered by 'preview:result'.
let previewView = null;          // BrowserView
let previewBounds = null;       // last non-empty rectangle in window coords
let previewVisible = false;

ipcHandle('preview:open', async (url) => {
  if (typeof url !== 'string' || !/^(https?:\/\/|about:blank)/i.test(url)) throw new Error('preview url must be http(s)');
  const [win] = BrowserWindow.getAllWindows();
  if (!win) throw new Error('no window');
  if (previewView) { await destroyPreview(); }
  const view = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, 'preview-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  });
  previewView = view;
  view.setBackgroundColor('#050505');
  attachConsoleLogging(view.webContents, 'project');
  // Messages from a preload's ipcRenderer.send() arrive on ipcMain, not on the
  // webContents (that channel only carries sendToHost from a guest). Route by
  // sender so a later BrowserView never doubles up with a stale listener.
  const onMsg = (e, type, detail) => {
    if (e.sender !== view.webContents) return;
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('preview:message', type, detail);
  };
  ipcMain.on('lw:msg', onMsg);
  // Pause shortcut while the project BrowserView has focus. The editor is the
  // authority, so the key is relayed as a shortcut message instead of toggling
  // freeze inside the main process. F6 is used rather than Space because Space
  // is commonly a game action (jump) and the preview owns gameplay input.
  view.webContents.on('before-input-event', (ev, input) => {
    if (input.type !== 'keyDown' || input.key !== 'F6' || input.control || input.meta || input.alt) return;
    ev.preventDefault();
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('preview:message', 'shortcut', 'togglePause');
  });
  view.webContents.once('destroyed', () => ipcMain.removeListener('lw:msg', onMsg));
  // Block any window the project tries to open (target=_blank etc.): the
  // preview is a panel, not a browser session.
  view.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:\/\//i.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  win.addBrowserView(view);
  applyPreviewBounds(win);
  view.webContents.loadURL(url).catch((err) => fileLog('project', 'loadURL failed ' + err.message));
  return { ok: true };
});
ipcHandle('preview:close', async () => { await destroyPreview(); return true; });
ipcHandle('preview:reload', async () => { if (previewView) previewView.webContents.reload(); return !!previewView; });
// bounds: { x, y, width, height } in window client coords, or null to hide.
ipcHandle('preview:bounds', async (bounds) => {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || !previewView) return false;
  previewVisible = !!bounds && bounds.width > 0 && bounds.height > 0;
  if (previewVisible) previewBounds = bounds;
  applyPreviewBounds(win);
  return previewVisible;
});
ipcHandle('preview:exec', async (id, method, args) => {
  if (!previewView || !/^[a-zA-Z]+$/.test(String(method))) throw new Error('preview not running');
  const wc = previewView.webContents;
  return wc.executeJavaScript(`window.__loomweave && window.__loomweave[${JSON.stringify(method)}](${(args || []).map((a) => JSON.stringify(a)).join(',')})`, true);
});
function applyPreviewBounds(win) {
  if (!previewView) return;
  if (!previewVisible) { previewView.setBounds({ x: 0, y: -10000, width: 1, height: 1 }); return; }
  const [w, h] = win.getContentSize();
  const b = previewBounds || { x: 0, y: 0, width: w, height: h };
  // Clamp to the content area so a resized window never leaves a stray view.
  const x = Math.max(0, Math.min(b.x, w - 1)), y = Math.max(0, Math.min(b.y, h - 1));
  previewView.setBounds({ x, y, width: Math.max(1, Math.min(b.width, w - x)), height: Math.max(1, Math.min(b.height, h - y)) });
  previewView.setAutoResize({ width: false, height: false, horizontalRatio: false, verticalRatio: false });
}
async function destroyPreview() {
  const v = previewView;
  previewView = null;
  previewVisible = false;
  if (!v) return;
  for (const w of BrowserWindow.getAllWindows()) { try { w.removeBrowserView(v); } catch { /* not attached */ } }
  try { v.webContents.isDestroyed() || v.webContents.close(); } catch { /* ignore */ }
}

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

// --- live project preview ------------------------------------------------------
// A LoomWeave "project" is a working directory with loomweave.project.json.
// The preview server is started on demand and its origin handed to the
// renderer, which loads it in an iframe. `project:status` reports whether the
// open directory is a project so the UI can show the create/scaffold page.
ipcHandle('project:status', async () => {
  let config = null;
  try { config = project.readConfig(); } catch (err) { return { isProject: false, error: String(err.message) }; }
  let origin = null;
  if (config) {
    try { origin = await ensurePreview(); } catch (err) { return { isProject: true, config, error: String(err.message) }; }
  }
  return { isProject: !!config, config, origin, root: ws.root };
});
ipcHandle('project:create', async (opts) => {
  try {
  // opts: { mode: '3d'|'2d', entry?: string, scaffold?: boolean, write?: boolean }
  // `write:false` = open a discovered scene without touching the project on
  // disk: the marker file is only written when the user explicitly creates or
  // links a project. Opening somebody else's repository must never leave a
  // file behind in it.
  const write = opts?.write !== false;
  const mode = opts?.mode === '2d' ? '2d' : '3d';
  const explicitEntry = typeof opts?.entry === 'string' && opts.entry.trim() ? opts.entry.trim().replace(/\\/g, '/').replace(/^\/+/, '') : '';
  if (!ws.root) throw new Error('open a working directory first');
  // A discovered scene passes its real entry; never scaffold over it.
  const entry = explicitEntry || (mode === '2d' ? 'src/main2d.js' : 'src/main.js');
  // Starter template (sample scene) only goes into an EMPTY directory. A
  // folder that already has content (user code, an existing repo) must never
  // get a sample entry injected into it.
  const dirEmpty = !fs.readdirSync(ws.root).length;
  const canScaffold = opts?.scaffold !== false && write;
  if (explicitEntry) {
    // The entry already exists: it is the user's code. Link, do not generate.
    const exists = await fs.promises.stat(ws.resolve(entry)).then(() => true).catch(() => false);
    if (!exists) {
      if (!dirEmpty) throw new Error('目录已有内容：不注入示例模板，请把入口指向已有文件');
      if (canScaffold) project.scaffold(mode, entry);
    }
  } else {
    if (!dirEmpty) throw new Error('目录已有内容：不注入示例场景，请填写已有入口文件后链接');
    if (canScaffold) project.scaffold(mode, entry);
  }
  let config;
  if (write) config = project.writeConfig({ mode, entry, devUrl: opts?.devUrl ?? '' });
  else {
    // Ephemeral config for this session only.
    config = project.normalize({ ...project.readConfig(), mode, entry, devUrl: opts?.devUrl || project.readConfig()?.devUrl || '' });
    project.config = null; // force ensurePreview() to (re)start with this config
  }
  const origin = await ensurePreview(config);
  return { config, origin, persisted: write };
  } catch (err) { console.error('project:create failed', err && err.stack || err); throw err; }
});
ipcHandle('project:open', async () => {
  if (!project.readConfig()) throw new Error('not a LoomWeave project (missing loomweave.project.json)');
  return ensurePreview();
});
ipcHandle('project:config', async (partial) => {
  const config = project.writeConfig(partial || {});
  return { config, origin: await ensurePreview() };
});
ipcHandle('project:stop', async () => { await project.stop(); return true; });
// Scene list for the open directory (entry modules + transitive imports).
// Works for any project; a Vite+TS project gets its .ts entry served through
// our server, which strips types on the fly (see project.cjs transpile).
ipcHandle('project:scenes', async () => {
  if (!ws.root) return { scenes: [], files: 0 };
  return discoverScenes(ws.root);
});

async function ensurePreview(explicitConfig) {
  if (explicitConfig) {
    // A session-only config (discovered scene, not persisted): restart the
    // server whenever it differs from what is currently running.
    if (project.server && project.config && JSON.stringify(project.config) === JSON.stringify(explicitConfig)) return project.origin;
    await project.stop();
    return project.startWith(explicitConfig);
  }
  if (project.server) {
    // Restart when the config changed (mode/entry/three) so the shell matches.
    const fresh = project.readConfig();
    if (fresh && JSON.stringify(fresh) === JSON.stringify(project.config)) return project.origin;
    await project.stop();
  }
  return project.start();
}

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
    // Explicit icon: dev mode (`electron .`) has no exe resource to inherit.
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // Never throttle the editor when it is behind another window: the
      // project preview (BrowserView) and the editor exchange RPCs whose
      // timeouts are driven by this renderer's timers.
      backgroundThrottling: false
    }
  });

  win.setMenuBarVisibility(false);
  attachConsoleLogging(win.webContents, 'editor');
  const selftest = process.argv.includes('--selftest');
  // Keep the preview aligned when the window itself changes size.
  win.on('resize', () => applyPreviewBounds(win));
  win.on('closed', () => { destroyPreview(); closeAllPanels(); });
  win.loadFile(path.join(__dirname, '..', 'public', 'index.html'), selftest ? { query: { selftest: '1' } } : undefined);
  mainWindow = win;
  return win;
}

// ---- panel windows (Blender-style tear-out) ------------------------------------------
// A panel dragged out of the main window becomes its own OS window running
// the same editor page in "panel mode" (?panel=<id>). The panel window owns
// no state: it renders what the main window broadcasts and sends user
// actions back. The main process relays messages and watches the panel's
// position so dragging it back over its dock re-attaches it.
const PANEL_TITLES = { files: '资源管理器', console: '控制台', hierarchy: '层级', ui: 'UI 编辑', inspector: '检查器' };
const panels = new Map();   // id -> { win, id }
let mainWindow = null;

function closeAllPanels() {
  for (const [id, p] of [...panels]) { try { p.win.destroy(); } catch { /* already gone */ } panels.delete(id); }
}

function relayToMain(from, msg) {
  const wc = mainWindow?.webContents;
  if (wc && !wc.isDestroyed()) wc.send('panel:msg', from, msg);
}
function relayToPanel(id, msg) {
  const wc = panels.get(id)?.win?.webContents;
  if (wc && !wc.isDestroyed()) wc.send('panel:msg', 'main', msg);
}

// Electron's window geometry getters return Rectangle / Size / Point
// objects ({ x, y, width, height }); normalise to pairs so the arithmetic
// below stays simple.
const xy = (v) => (Array.isArray(v) ? v : [v.x, v.y]);
const wh = (v) => (Array.isArray(v) ? v : [v.width, v.height]);

// Dock hot-zone for a panel: the main-window rectangle (screen coordinates)
// where dropping the panel re-attaches it.
function dockZoneFor(id) {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const b = mainWindow.getContentBounds();
  const [w, h] = [b.width, b.height];
  const [px, py] = [b.x, b.y];
  // Zones are a little wider than the docks they stand for: a torn-out panel
  // is dragged by hand, and the highlight must be reachable without pixel aim.
  if (id === 'files') return { x: px, y: py, w: Math.round(w * 0.35), h };
  if (id === 'console') return { x: px + Math.round(w * 0.2), y: py + h - Math.round(h * 0.4), w: Math.round(w * 0.6), h: Math.round(h * 0.4) };
  return { x: px + w - Math.round(w * 0.35), y: py, w: Math.round(w * 0.35), h };  // hierarchy, inspector
}

// A panel torn from a dock would otherwise open right on top of the main
// window (the tear-out offset is only 40px), which reads as a shrunken,
// mis-shaped viewport rather than a separate window. Park it just outside the
// main window on the side it was torn from, clamped to the screen's work area.
function nudgeOutOfDock(id, bounds) {
  const z = dockZoneFor(id);
  if (!z || !bounds) return bounds;
  const w = Math.max(360, Math.round(bounds.width || 480)), h = Math.max(320, Math.round(bounds.height || 480));
  const main = mainWindow.getContentBounds();
  // The main window's full rectangle (not just the hot-zone) is what the panel
  // must clear; otherwise it floats over the editor like a broken viewport.
  const mainL = main.x, mainR = main.x + main.width;
  const cx = bounds.left + w / 2;
  const overlaps = cx > mainL && cx < mainR;
  if (!overlaps) return bounds;
  const wa = screen.getDisplayMatching({ x: bounds.left, y: bounds.top, width: w, height: h }).workArea;
  const fits = (x) => x >= wa.x && x + w <= wa.x + wa.width;
  // Right-column panels go right of the main window; the explorer goes left;
  // the console goes below if there is room, otherwise right.
  const preferRight = id === 'hierarchy' || id === 'ui' || id === 'inspector' || id === 'console';
  let left = preferRight ? mainR + 16 : mainL - w - 16;
  if (!fits(left)) left = preferRight ? mainL - w - 16 : mainR + 16;
  if (!fits(left)) left = wa.x + wa.width - w;
  let top = bounds.top;
  if (id === 'console') { top = main.y + main.height + 16; if (top + h > wa.y + wa.height) top = bounds.top; }
  top = Math.min(Math.max(top, wa.y), Math.max(wa.y, wa.y + wa.height - h));
  return { ...bounds, left: Math.round(left), top: Math.round(top) };
}

function createPanelWindow(id, bounds) {
  if (panels.has(id)) { panels.get(id).win.focus(); return; }
  // Width/height were already raised to a usable minimum by the caller.
  const width = Math.max(280, Math.round(bounds?.width || 480));
  const height = Math.max(220, Math.round(bounds?.height || 480));
  const win = new BrowserWindow({
    width, height,
    x: bounds?.left, y: bounds?.top,
    minWidth: 280, minHeight: 220,
    title: `${PANEL_TITLES[id] || id} - LoomWeave`,
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    backgroundColor: '#0a0a0a',
    // Frameless with our own title strip: the panel's header doubles as the
    // window's drag handle (webkit-app-region), like Blender's floating areas.
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  win.setMenuBarVisibility(false);
  attachConsoleLogging(win.webContents, 'panel:' + id);
  panels.set(id, { win, id });
  // Tell the main window the panel is live (it hides its docked copy).
  relayToMain(id, { type: 'opened' });
  // Dragging the panel back over its dock: highlight the zone live and
  // re-attach when the drag ends inside it. The zone is only consulted after
  // the window has actually been dragged by the user: a freshly created panel
  // may legitimately open overlapping its own dock, and that must not count
  // as a drop. Dragging is detected by the pointer travelling with the title
  // strip (we see 'moved' events while a key/mouse button is held); we simply
  // require the window to have left the zone at least once before a settle
  // inside it counts as a dock.
  let inZone = false, leftZone = false;
  const zoneHit = () => {
    const z = dockZoneFor(id);
    if (!z) return false;
    const [wx, wy] = xy(win.getPosition()), [ww, whh] = wh(win.getSize());
    const cx = wx + ww / 2, cy = wy + whh / 2;
    return cx >= z.x && cx <= z.x + z.w && cy >= z.y && cy <= z.y + z.h;
  };
  const checkZone = () => {
    const nowIn = zoneHit();
    if (!nowIn) leftZone = true;
    if (nowIn !== inZone) {
      inZone = nowIn;
      relayToMain(id, { type: 'dock-preview', active: inZone });
      win.setBackgroundColor(inZone ? '#2a2a2a' : '#0a0a0a');
    }
  };
  // Seed the flags from the opening position so a panel that is dragged
  // straight into its zone (without ever firing a move while outside it)
  // still counts as a drop. nudgeOutOfDock parks panels outside the zone, so
  // leftZone is normally true from the start.
  leftZone = !zoneHit();
  win.on('moved', checkZone);
  win.on('move', checkZone);
  // Electron has no "move end"; a settle after the last move is it. Only a
  // window that was dragged out of the zone and then brought back docks.
  let settle = null;
  const onSettle = () => { clearTimeout(settle); settle = setTimeout(() => {
    if (inZone && leftZone) { clearTimeout(settle); settle = null; relayToMain(id, { type: 'docked' }); closePanel(id); }
  }, 350); };
  win.on('moved', onSettle);
  win.on('move', onSettle);
  win.on('closed', () => { clearTimeout(settle); panels.delete(id); relayToMain(id, { type: 'closed' }); });
  win.loadFile(path.join(__dirname, '..', 'public', 'index.html'), { query: { panel: id } });
}

function closePanel(id) {
  const p = panels.get(id);
  if (!p) return;
  try { p.win.destroy(); } catch { /* gone */ }
  panels.delete(id);
}

ipcMain.on('panel:msg', (e, to, msg) => {
  if (to === 'main') {
    // Sender is a panel; tag with its id so the main window knows who spoke.
    const from = [...panels.entries()].find(([, p]) => p.win.webContents === e.sender)?.[0];
    if (from) relayToMain(from, msg);
    return;
  }
  relayToPanel(to, msg);
});
ipcHandle('panel:open', (id, bounds) => { const b = nudgeOutOfDock(String(id), bounds); createPanelWindow(String(id), { ...(b || {}), width: Math.max(360, Math.round(b?.width || 480)), height: Math.max(320, Math.round(b?.height || 480)) }); return true; });
ipcHandle('panel:close', (id) => { closePanel(String(id)); return true; });
ipcHandle('panel:focus', (id) => { panels.get(String(id))?.win.focus(); return true; });
// Test hook: move a panel window programmatically (CDP cannot drive OS window
// bounds in Electron), so the drag-to-dock path can be exercised end to end.
ipcMain.handle('panel:setBounds', (e, id, b) => {
  const p = panels.get(String(id)); if (!p || !b) return false;
  try { p.win.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }); return true; } catch { return false; }
});
// ipcHandle strips the event; the sender is what identifies the window.
ipcMain.handle('window:position', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return { ok: false, error: 'no window' };
  const b = w.getContentBounds();
  return { ok: true, value: [b.x, b.y] };
});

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
    // Always from the bundled example: the user's seeded copy may be stale.
    // LOOMWEAVE_SELFTEST_EXAMPLE picks another bundled project (e.g. fps-starter).
    const example = process.env.LOOMWEAVE_SELFTEST_EXAMPLE || 'three-starter';
    fs.cpSync(path.join(__dirname, '..', 'examples', example), tmp, { recursive: true });
    defaultWs = tmp;
  }
  // An explicit workspace (env / selftest) opens directly. A plain launch
  // shows the home page instead: the user picks the last workspace, a recent
  // one, a bundled example or a new folder. Nothing is opened behind their back.
  if (process.env.LOOMWEAVE_WORKSPACE || process.argv.includes('--selftest')) {
    if (fs.existsSync(defaultWs) && fs.statSync(defaultWs).isDirectory()) {
      ws.open(defaultWs).catch(() => {});
    }
  }
}

// ---- file log -------------------------------------------------------------------------------
// Everything the main process, the editor page and the project's webview print
// (errors and warnings included) is appended to loomweave.log in the user data
// folder so a misbehaving session can be inspected after the fact.
const LOG_FILE = path.join(app.getPath('userData'), 'loomweave.log');
let logStream = null;
function fileLog(tag, msg) {
  const line = `${new Date().toISOString()} [${tag}] ${msg}\n`;
  try {
    if (!logStream) { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' }); }
    logStream.write(line);
  } catch { /* disk full / permission: nothing more we can do */ }
  console.log(`[${tag}] ${msg}`);
}
// Main-process errors: uncaught exceptions and rejected promises.
process.on('uncaughtException', (err) => fileLog('main', 'UNCAUGHT ' + ((err && err.stack) || err)));
process.on('unhandledRejection', (reason) => fileLog('main', 'UNHANDLED ' + ((reason && reason.stack) || reason)));
// Mirror the editor page's console (errors/warnings) into the file.
function attachConsoleLogging(wc, tag) {
  wc.on('console-message', (_e, level, message, line, sourceId) => {
    const lvl = ['debug', 'info', 'warn', 'error'][level] || level;
    if (level >= 2) fileLog(tag, `${lvl} ${message} (${sourceId}:${line})`);
  });
  wc.on('render-process-gone', (_e, details) => fileLog(tag, `RENDERER GONE ${details.reason} (exit ${details.exitCode})`));
  wc.on('preload-error', (_e, p, err) => fileLog(tag, `PRELOAD ERROR ${p}: ${err && err.message}`));
}

app.whenReady().then(() => {
  fileLog('main', 'start ' + app.getVersion() + ' argv=' + JSON.stringify(process.argv.slice(1)));
  openDefaultWorkspace();
  if (process.argv.includes('--selftest')) {
    // Headless functional verification: run the in-page self-test and exit
    // with its verdict. Console output is captured by ELECTRON_ENABLE_LOGGING.
    const win = createWindow();
    const timer = setTimeout(() => { console.error('SELFTEST TIMEOUT'); app.exit(2); }, 75000);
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
