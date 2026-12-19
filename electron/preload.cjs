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
  onWorkspaceChanged: (fn) => { const h = (_e, dir) => fn(dir); ipcRenderer.on('workspace:changed', h); return () => ipcRenderer.removeListener('workspace:changed', h); },

  // Files (always relative to the workspace root)
  listDir: (rel) => ipcRenderer.invoke('fs:list', rel),
  readFile: (rel) => ipcRenderer.invoke('fs:read', rel),
  writeFile: (rel, content) => ipcRenderer.invoke('fs:write', rel, content),
  createFile: (rel) => ipcRenderer.invoke('fs:create', rel),
  createDir: (rel) => ipcRenderer.invoke('fs:mkdir', rel),
  deleteFile: (rel) => ipcRenderer.invoke('fs:delete', rel),
  renameFile: (rel, to) => ipcRenderer.invoke('fs:rename', rel, to),
  fileStats: (rel) => ipcRenderer.invoke('fs:stats', rel),
  onFsChanged: (fn) => { const h = (_e, evt) => fn(evt); ipcRenderer.on('fs:changed', h); return () => ipcRenderer.removeListener('fs:changed', h); },

  // Scene persistence: save/load the LoomWeave document as a file in the workspace
  saveDoc: (rel, json) => ipcRenderer.invoke('doc:save', rel, json),
  loadDoc: (rel) => ipcRenderer.invoke('doc:load', rel)
});
