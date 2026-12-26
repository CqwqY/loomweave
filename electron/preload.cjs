const { contextBridge, ipcRenderer } = require('electron');

// File-system bridge. The renderer has nodeIntegration:false, so every disk
// operation goes through these IPC channels to the main process, which
// confines all paths to the currently open workspace root.
contextBridge.exposeInMainWorld('loomweave', {
  platform: process.platform,
  version: process.env.LOOMWEAVE_VERSION || 'dev',

  // Workspace (a real directory on disk)
  pickWorkspace: () => ipcRenderer.invoke('workspace:pick'),
  openWorkspace: (dir) => ipcRenderer.invoke('workspace:open', dir),
  getWorkspace: () => ipcRenderer.invoke('workspace:get'),
  recentWorkspaces: () => ipcRenderer.invoke('workspace:recent'),
  removeRecentWorkspace: (dir) => ipcRenderer.invoke('workspace:forgetRecent', dir),
  lastWorkspace: () => ipcRenderer.invoke('workspace:last'),
  listExamples: () => ipcRenderer.invoke('workspace:examples'),
  openExample: (name) => ipcRenderer.invoke('workspace:openExample', name),
  onWorkspaceChanged: (fn) => { const h = (_e, dir) => fn(dir); ipcRenderer.on('workspace:changed', h); return () => ipcRenderer.removeListener('workspace:changed', h); },
  closeWorkspace: () => ipcRenderer.invoke('workspace:close'),
  onWorkspaceClosed: (fn) => { const h = () => fn(); ipcRenderer.on('workspace:closed', h); return () => ipcRenderer.removeListener('workspace:closed', h); },

  // Files (always relative to the workspace root)
  listDir: (rel) => ipcRenderer.invoke('fs:list', rel),
  readFile: (rel) => ipcRenderer.invoke('fs:read', rel),
  writeFile: (rel, content) => ipcRenderer.invoke('fs:write', rel, content),
  createFile: (rel) => ipcRenderer.invoke('fs:create', rel),
  createDir: (rel) => ipcRenderer.invoke('fs:mkdir', rel),
  deleteFile: (rel) => ipcRenderer.invoke('fs:delete', rel),
  renameFile: (rel, to) => ipcRenderer.invoke('fs:rename', rel, to),
  copyFile: (rel, to) => ipcRenderer.invoke('fs:copy', rel, to),
  fileStats: (rel) => ipcRenderer.invoke('fs:stats', rel),
  findInFiles: (needles) => ipcRenderer.invoke('fs:findInFiles', needles),
  aiGetSettings: () => ipcRenderer.invoke('ai:getSettings'),
  aiSaveSettings: (partial) => ipcRenderer.invoke('ai:saveSettings', partial),
  aiChat: (messages) => ipcRenderer.invoke('ai:chat', messages),
  aiChatStream: (requestId, payload) => ipcRenderer.invoke('ai:chat-stream', requestId, payload),
  aiGetSession: (root) => ipcRenderer.invoke('ai:getSession', root),
  aiSaveSession: (root, session) => ipcRenderer.invoke('ai:saveSession', root, session),
  onAIDelta: (fn) => { const h = (_e, msg) => fn(msg); ipcRenderer.on('ai:delta', h); return () => ipcRenderer.removeListener('ai:delta', h); },
  onFsChanged: (fn) => { const h = (_e, evt) => fn(evt); ipcRenderer.on('fs:changed', h); return () => ipcRenderer.removeListener('fs:changed', h); },
  // Open a URL in the user's default browser (the "external browser" button).
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // Live project preview: a BrowserView owned by the main process (separate
  // renderer, so the project's WebGL never shares the editor's GPU channel).
  previewOpen: (url) => ipcRenderer.invoke('preview:open', url),
  previewClose: () => ipcRenderer.invoke('preview:close'),
  previewBounds: (bounds) => ipcRenderer.invoke('preview:bounds', bounds),
  previewReload: () => ipcRenderer.invoke('preview:reload'),
  // RPC into the project page: resolves with the bridge method's return value.
  previewExec: (id, method, args) => ipcRenderer.invoke('preview:exec', id, method, args),
  onPreviewResult: (fn) => { const h = (_e, msg) => fn(msg); ipcRenderer.on('preview:result', h); return () => ipcRenderer.removeListener('preview:result', h); },
  // Events posted by the project's bridge preload (mounted / ready / click / error).
  onPreviewMessage: (fn) => { const h = (_e, type, detail) => fn(type, detail); ipcRenderer.on('preview:message', h); return () => ipcRenderer.removeListener('preview:message', h); },

  // Live project preview
  projectStatus: () => ipcRenderer.invoke('project:status'),
  projectCreate: (opts) => ipcRenderer.invoke('project:create', opts),
  projectOpen: () => ipcRenderer.invoke('project:open'),
  projectConfig: (partial) => ipcRenderer.invoke('project:config', partial),
  projectStop: () => ipcRenderer.invoke('project:stop'),
  projectScenes: () => ipcRenderer.invoke('project:scenes'),

  // Scene persistence: save/load the LoomWeave document as a file in the workspace
  saveDoc: (rel, json) => ipcRenderer.invoke('doc:save', rel, json),
  loadDoc: (rel) => ipcRenderer.invoke('doc:load', rel),

  // Panel windows (Blender-style tear-out). A panel opened in its own OS
  // window runs this same page with ?panel=<id>; it talks to the main window
  // only through these channels, which the main process relays.
  panelRole: new URLSearchParams(location.search).get('panel') || null,
  panelOpen: (id, bounds) => ipcRenderer.invoke('panel:open', id, bounds),
  panelClose: (id) => ipcRenderer.invoke('panel:close', id),
  panelFocus: (id) => ipcRenderer.invoke('panel:focus', id),
  panelSetBounds: (id, b) => ipcRenderer.invoke('panel:setBounds', id, b),
  panelSend: (to, msg) => ipcRenderer.send('panel:msg', to, msg),
  onPanelMsg: (fn) => { const h = (_e, from, msg) => fn(from, msg); ipcRenderer.on('panel:msg', h); return () => ipcRenderer.removeListener('panel:msg', h); },
  // Main window's screen position (for placing a torn-out panel near its dock).
  windowPosition: () => ipcRenderer.invoke('window:position'),
});
