const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('loomweave', {
  platform: process.platform,
  version: process.env.LOOMWEAVE_VERSION || 'dev'
});
