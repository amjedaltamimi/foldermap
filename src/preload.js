const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (ch) => (cb) => {
  const fn = (_e, data) => cb(data);
  ipcRenderer.on(ch, fn);
  return () => ipcRenderer.removeListener(ch, fn);
};

contextBridge.exposeInMainWorld('fm', {
  iconManifest: () => ipcRenderer.invoke('icon-manifest'),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (patch) => ipcRenderer.invoke('save-settings', patch),
  startupPath: () => ipcRenderer.invoke('startup-path'),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  pickExe: () => ipcRenderer.invoke('pick-exe'),
  openProject: (root) => ipcRenderer.invoke('open-project', root),
  closeProject: () => ipcRenderer.invoke('close-project'),
  refreshGit: () => ipcRenderer.invoke('refresh-git'),
  openDefault: (p) => ipcRenderer.invoke('open-default', p),
  openWithApp: (p, exe) => ipcRenderer.invoke('open-with-app', p, exe),
  openWithDialog: (p) => ipcRenderer.invoke('open-with-dialog', p),
  detectApps: () => ipcRenderer.invoke('detect-apps'),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  openTerminal: (dir) => ipcRenderer.invoke('open-terminal', dir),
  copy: (t) => ipcRenderer.invoke('copy-text', t),
  preview: (p) => ipcRenderer.invoke('preview', p),
  rename: (p, name) => ipcRenderer.invoke('rename', p, name),
  trash: (p) => ipcRenderer.invoke('trash', p),
  create: (dir, name, isDir) => ipcRenderer.invoke('create', dir, name, isDir),
  pathForFile: (file) => webUtils.getPathForFile(file),
  cloneStart: (opts) => ipcRenderer.invoke('clone-start', opts),
  cloneCancel: () => ipcRenderer.invoke('clone-cancel'),
  cloneDefaultParent: () => ipcRenderer.invoke('clone-default-parent'),
  pickCloneParent: (current) => ipcRenderer.invoke('pick-clone-parent', current),
  pickExportPath: (name) => ipcRenderer.invoke('pick-export-path', name),
  writeExport: (file, data, isBase64) => ipcRenderer.invoke('write-export', file, data, isBase64),
  iconData: (urls) => ipcRenderer.invoke('icon-data', urls),
  onCloneProgress: on('clone-progress'),
  appVersion: () => ipcRenderer.invoke('app-version'),
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateDownload: () => ipcRenderer.invoke('update-download'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  onUpdate: on('update-state'),
  onInit: on('tree-init'),
  onEvents: on('tree-events'),
  onProgress: on('scan-progress'),
  onGit: on('git-status'),
  onSinceLast: on('since-last'),
});
