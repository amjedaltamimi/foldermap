// FolderMap — main process
// Watches a project folder in real time, and handles everything that touches the OS:
// opening files, "Open with", Explorer, terminal, rename/trash/create, settings, git status.

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const chokidar = require('chokidar');

const USER_DIR = app.getPath('userData');
const SETTINGS_FILE = path.join(USER_DIR, 'settings.json');
const SNAP_DIR = path.join(USER_DIR, 'snapshots');

const DEFAULT_SETTINGS = {
  ignore: ['node_modules', '.git', '__pycache__', '.venv', 'venv', '.next', '.cache', '.pytest_cache', '.mypy_cache', '.gradle'],
  badgeMinutes: 10,        // how long the "new" / "modified" badge stays on an item
  autoReveal: true,        // expand folders automatically to show newly added items
  showSinceLast: true,     // list what changed since the previous time the project was opened
  customApps: [],          // [{ name, path }]
  recent: [],              // recently opened project paths
  view: 'tree',
  autoUpdate: true,        // check GitHub for a new version at startup
};

let settings = loadSettings();
let win = null;

// ---------------------------------------------------------------- settings
function loadSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return { ...DEFAULT_SETTINGS, ...s };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
function saveSettings() {
  fs.mkdirSync(USER_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

// ---------------------------------------------------------------- project watcher
const project = {
  root: null,
  watcher: null,
  entries: new Map(), // rel -> [type, size, mtime]
  ready: false,
  queue: [],
  flushTimer: null,
  snapTimer: null,
  gitTimer: null,
};

const toRel = (abs) => path.relative(project.root, abs).split(path.sep).join('/');
const toAbs = (rel) => (rel ? path.join(project.root, ...rel.split('/')) : project.root);

function insideRoot(abs) {
  if (!project.root) return false;
  const r = path.relative(project.root, path.resolve(abs));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

async function closeProject() {
  if (project.watcher) {
    saveSnapshot();
    await project.watcher.close().catch(() => {});
  }
  clearTimeout(project.flushTimer);
  clearTimeout(project.snapTimer);
  clearTimeout(project.gitTimer);
  Object.assign(project, { root: null, watcher: null, entries: new Map(), ready: false, queue: [] });
}

async function openProject(root) {
  root = path.resolve(root);
  const st = await fsp.stat(root).catch(() => null);
  if (!st || !st.isDirectory()) throw new Error('Not a folder: ' + root);

  await closeProject();
  project.root = root;

  settings.recent = [root, ...settings.recent.filter((r) => r.toLowerCase() !== root.toLowerCase())].slice(0, 12);
  saveSettings();
  if (win) win.setTitle('FolderMap — ' + path.basename(root));

  const ignoreSet = new Set(settings.ignore.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const ignoredSeen = new Set();
  const thisRoot = root;

  const watcher = chokidar.watch(root, {
    ignoreInitial: false,
    alwaysStat: true,
    followSymlinks: false,
    ignorePermissionErrors: true,
    awaitWriteFinish: false,
    ignored: (p) => {
      if (p === thisRoot) return false;
      const base = path.basename(p).toLowerCase();
      if (!ignoreSet.has(base)) return false;
      // Remember ignored folders so they still appear (greyed, without content)
      if (!ignoredSeen.has(p) && project.root === thisRoot) {
        ignoredSeen.add(p);
        let isDir = true;
        try { isDir = fs.statSync(p).isDirectory(); } catch {}
        pushEvent('add', p, null, isDir ? 'd' : 'f', true);
      }
      return true;
    },
  });
  project.watcher = watcher;

  let progressTimer = setInterval(() => send('scan-progress', project.entries.size), 300);

  const handle = (kind, type) => (p, stats) => {
    if (project.root !== thisRoot) return;
    pushEvent(kind, p, stats, type);
  };
  watcher
    .on('add', handle('add', 'f'))
    .on('addDir', handle('add', 'd'))
    .on('change', handle('change', 'f'))
    .on('unlink', handle('unlink', 'f'))
    .on('unlinkDir', handle('unlink', 'd'))
    .on('error', () => {})
    .on('ready', () => {
      if (project.root !== thisRoot) return;
      clearInterval(progressTimer);
      project.ready = true;
      project.queue = [];
      const list = [];
      for (const [rel, [t, s, m, ig]] of project.entries) list.push({ r: rel, t, s, m, ig });
      send('tree-init', { root: thisRoot, name: path.basename(thisRoot), entries: list });
      if (settings.showSinceLast) sendSinceLast();
      scheduleGit(50);
      scheduleSnapshot();
    });

  return { root, name: path.basename(root) };
}

function pushEvent(kind, abs, stats, type, ignored = false) {
  const rel = toRel(abs);
  if (kind === 'unlink') {
    if (type === 'd') {
      for (const k of [...project.entries.keys()]) if (k === rel || k.startsWith(rel + '/')) project.entries.delete(k);
    } else project.entries.delete(rel);
  } else {
    project.entries.set(rel, [type, stats ? stats.size : 0, stats ? Math.round(stats.mtimeMs) : 0, ignored || undefined]);
  }
  if (!project.ready) return;

  const e = project.entries.get(rel);
  project.queue.push({ k: kind, r: rel, t: type, s: e ? e[1] : 0, m: e ? e[2] : 0, ig: ignored || undefined });
  if (!project.flushTimer) {
    project.flushTimer = setTimeout(() => {
      project.flushTimer = null;
      const q = project.queue;
      project.queue = [];
      send('tree-events', q);
    }, 120);
  }
  scheduleGit(900);
  scheduleSnapshot();
}

// ---------------------------------------------------------------- "since last open" snapshots
function snapFile(root) {
  return path.join(SNAP_DIR, crypto.createHash('sha1').update(root.toLowerCase()).digest('hex') + '.json');
}
function saveSnapshot() {
  if (!project.root || !project.ready) return;
  try {
    fs.mkdirSync(SNAP_DIR, { recursive: true });
    const obj = { root: project.root, at: Date.now(), e: Object.fromEntries(project.entries) };
    fs.writeFileSync(snapFile(project.root), JSON.stringify(obj));
  } catch {}
}
function scheduleSnapshot() {
  clearTimeout(project.snapTimer);
  project.snapTimer = setTimeout(saveSnapshot, 4000);
}
function sendSinceLast() {
  let prev;
  try { prev = JSON.parse(fs.readFileSync(snapFile(project.root), 'utf8')); } catch { return; }
  const added = [], removed = [], modified = [];
  for (const [rel, [t, , m, ig]] of project.entries) {
    if (ig) continue;
    const p = prev.e[rel];
    if (!p) added.push({ r: rel, t });
    else if (t === 'f' && p[2] !== m) modified.push({ r: rel, t });
  }
  for (const rel of Object.keys(prev.e)) {
    if (!project.entries.has(rel) && !prev.e[rel][3]) removed.push({ r: rel, t: prev.e[rel][0] });
  }
  // keep only top-most added/removed folders to avoid noise
  const prune = (arr) => {
    const dirs = arr.filter((x) => x.t === 'd').map((x) => x.r + '/');
    return arr.filter((x) => !dirs.some((d) => x.r.startsWith(d)));
  };
  send('since-last', { at: prev.at, added: prune(added).slice(0, 300), removed: prune(removed).slice(0, 300), modified: modified.slice(0, 300) });
}

// ---------------------------------------------------------------- git status
function scheduleGit(ms) {
  clearTimeout(project.gitTimer);
  project.gitTimer = setTimeout(runGit, ms);
}
function git(args, cwd) {
  return new Promise((res) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out) => res(err ? null : out));
  });
}
async function runGit() {
  const root = project.root;
  if (!root) return;
  const top = await git(['rev-parse', '--show-toplevel'], root);
  if (!top) return send('git-status', { repo: false, files: {} });
  const topDir = path.resolve(top.trim());
  const out = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root);
  const branch = ((await git(['rev-parse', '--abbrev-ref', 'HEAD'], root)) || '').trim();
  if (out == null || project.root !== root) return;
  const files = {};
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    const p = line.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // skip the "from" path
    let code = 'M';
    if (xy === '??') code = 'U';
    else if (xy.includes('A')) code = 'A';
    else if (xy.includes('D')) code = 'D';
    else if (xy.includes('R')) code = 'R';
    else if (xy.includes('U')) code = 'C'; // conflict
    const abs = path.join(topDir, ...p.split('/'));
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    files[rel.split(path.sep).join('/')] = code;
  }
  send('git-status', { repo: true, branch, files });
}

// ---------------------------------------------------------------- clone a public git repository
const clone = { proc: null, cancelled: false };

// Accepts "https://github.com/owner/repo", ".../tree/main/x", "owner/repo", "git@github.com:owner/repo.git", or any https git URL.
function normalizeRepoUrl(input) {
  let u = String(input || '').trim().replace(/\s+/g, '');
  if (!u) throw new Error('Enter a repository link');
  if (/^[\w.-]+\/[\w.-]+$/.test(u)) u = 'https://github.com/' + u;
  if (/^github\.com\//i.test(u)) u = 'https://' + u;
  const ssh = u.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(\.git)?$/i);
  if (ssh) u = `https://github.com/${ssh[1]}/${ssh[2]}`;
  let url;
  try { url = new URL(u); } catch { throw new Error('That link is not valid'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The link must start with https');
  if (/(^|\.)github\.com$/i.test(url.hostname)) {
    const [owner, repo] = url.pathname.split('/').filter(Boolean);
    if (!owner || !repo) throw new Error('The link must point to a repository: github.com/owner/repo');
    const name = repo.replace(/\.git$/i, '');
    return { url: `https://github.com/${owner}/${name}.git`, name };
  }
  const name = url.pathname.split('/').filter(Boolean).pop()?.replace(/\.git$/i, '') || 'repo';
  return { url: url.href, name };
}

async function cloneRepo({ url: rawUrl, parent, name, shallow }) {
  if (clone.proc) throw new Error('A clone is already running');
  const { url, name: repoName } = normalizeRepoUrl(rawUrl);
  const folder = (name || repoName).trim();
  if (!folder || /[\\/:*?"<>|]/.test(folder)) throw new Error('Invalid folder name');
  if (!parent || !fs.existsSync(parent)) throw new Error('Choose an existing location to clone into');
  const dest = path.join(parent, folder);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) throw new Error('A non-empty folder with that name already exists: ' + dest);
  const existedBefore = fs.existsSync(dest);

  settings.cloneParent = parent;
  saveSettings();

  const args = ['clone', '--progress'];
  if (shallow) args.push('--depth', '1');
  args.push(url, dest);
  clone.cancelled = false;
  const phases = { 'Counting objects': 'Counting files', 'Compressing objects': 'Compressing', 'Receiving objects': 'Downloading',
    'Resolving deltas': 'Resolving changes', 'Updating files': 'Writing files', 'Enumerating objects': 'Preparing' };
  let lastErr = '';
  return new Promise((resolve, reject) => {
    const proc = spawn('git', args, {
      windowsHide: true,
      // never stop to ask for a username/password: private repos fail with a clear error instead
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: 'echo', SSH_ASKPASS: 'echo' },
    });
    clone.proc = proc;
    send('clone-progress', { phase: 'Connecting to the repository…', pct: null });
    let buf = '';
    proc.stderr.on('data', (d) => {
      buf += d.toString();
      const parts = buf.split(/[\r\n]/);
      buf = parts.pop();
      for (const line of parts) {
        const t = line.replace(/^remote:\s*/, '').trim();
        if (!t) continue;
        const m = t.match(/^([A-Za-z ]+):\s+(\d+)%(.*)$/);
        if (m) send('clone-progress', { phase: phases[m[1]] || m[1], pct: +m[2], detail: m[3].replace(/^\s*\([^)]*\)\s*,?\s*/, '').replace(/,\s*done\.?$/, '').trim() });
        else if (/^(fatal|error):/i.test(t)) lastErr = t;
      }
    });
    proc.on('error', (err) => {
      clone.proc = null;
      reject(new Error(err.code === 'ENOENT' ? 'Git is not installed (get it from git-scm.com)' : err.message));
    });
    proc.on('close', (code) => {
      clone.proc = null;
      if (code === 0) return resolve({ dest });
      // remove the half-cloned folder, but only if the clone created it
      if (!existedBefore && fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
      if (clone.cancelled) return reject(new Error('Clone cancelled'));
      let msg = lastErr || 'Clone failed';
      if (/could not read Username|Authentication failed|terminal prompts disabled|not found|404/i.test(msg)) msg = 'Repository not found or private. Only public repositories can be cloned.';
      else if (/Could not resolve host|unable to access/i.test(msg)) msg = 'No internet connection, or the link is wrong.';
      reject(new Error(msg));
    });
  });
}

// ---------------------------------------------------------------- apps
function detectApps() {
  const L = process.env.LOCALAPPDATA || '';
  const PF = process.env.ProgramFiles || 'C:\\Program Files';
  const PF86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const WIN = process.env.SystemRoot || 'C:\\Windows';
  const known = [
    { id: 'vscode', name: 'VS Code', kind: 'code', paths: [`${L}\\Programs\\Microsoft VS Code\\Code.exe`, `${PF}\\Microsoft VS Code\\Code.exe`] },
    { id: 'cursor', name: 'Cursor', kind: 'code', paths: [`${L}\\Programs\\cursor\\Cursor.exe`] },
    { id: 'windsurf', name: 'Windsurf', kind: 'code', paths: [`${L}\\Programs\\Windsurf\\Windsurf.exe`] },
    { id: 'npp', name: 'Notepad++', kind: 'code', paths: [`${PF}\\Notepad++\\notepad++.exe`, `${PF86}\\Notepad++\\notepad++.exe`] },
    { id: 'sublime', name: 'Sublime Text', kind: 'code', paths: [`${PF}\\Sublime Text\\sublime_text.exe`, `${PF}\\Sublime Text 3\\sublime_text.exe`] },
    { id: 'notepad', name: 'Notepad', kind: 'code', paths: [`${WIN}\\notepad.exe`] },
    { id: 'vlc', name: 'VLC', kind: 'media', paths: [`${PF}\\VideoLAN\\VLC\\vlc.exe`, `${PF86}\\VideoLAN\\VLC\\vlc.exe`] },
    { id: 'potplayer', name: 'PotPlayer', kind: 'media', paths: [`${PF}\\DAUM\\PotPlayer\\PotPlayerMini64.exe`, `${PF86}\\DAUM\\PotPlayer\\PotPlayerMini.exe`] },
    { id: 'mpc', name: 'MPC-HC', kind: 'media', paths: [`${PF}\\MPC-HC\\mpc-hc64.exe`] },
    { id: 'paint', name: 'Paint', kind: 'image', paths: [`${WIN}\\System32\\mspaint.exe`] },
  ];
  const found = [];
  for (const a of known) {
    const p = a.paths.find((x) => x && fs.existsSync(x));
    if (p) found.push({ id: a.id, name: a.name, kind: a.kind, path: p });
  }
  for (const c of settings.customApps) if (c.path && fs.existsSync(c.path)) found.push({ id: 'custom:' + c.path, name: c.name, kind: 'custom', path: c.path });
  return found;
}

function launch(exe, args, opts = {}) {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false, ...opts });
  child.on('error', () => {});
  child.unref();
}

// ---------------------------------------------------------------- preview
const TEXT_EXT = new Set(('txt md markdown json jsonc json5 js mjs cjs jsx ts tsx mts cts py pyw html htm css scss sass less xml svg yml yaml toml ini cfg conf env ' +
  'java kt kts c h cpp cc cxx hpp hh cs go rs php rb swift dart lua r sql sh bash zsh ps1 psm1 bat cmd vue svelte astro gradle properties ' +
  'gitignore gitattributes dockerignore editorconfig npmrc nvmrc lock log csv tsv tex rst graphql gql prisma proto ex exs erl hs scala clj fs vb pl pm ' +
  'makefile dockerfile ipynb rmd tf hcl nix zig v sol asm s m mm groovy cmake').split(/\s+/));
const IMG_EXT = new Set('png jpg jpeg gif webp bmp ico svg avif tif tiff'.split(' '));
const VID_EXT = new Set('mp4 webm mkv mov avi m4v ogv wmv flv'.split(' '));
const AUD_EXT = new Set('mp3 wav ogg flac m4a aac opus wma'.split(' '));

async function readPreview(abs) {
  const st = await fsp.stat(abs);
  const base = path.basename(abs).toLowerCase();
  const ext = base.includes('.') ? base.split('.').pop() : base;
  const info = { size: st.size, mtime: st.mtimeMs, ctime: st.birthtimeMs, dir: st.isDirectory() };
  if (st.isDirectory()) return { ...info, kind: 'dir' };
  if (IMG_EXT.has(ext)) return { ...info, kind: 'image' };
  if (VID_EXT.has(ext)) return { ...info, kind: 'video' };
  if (AUD_EXT.has(ext)) return { ...info, kind: 'audio' };
  if (ext === 'pdf') return { ...info, kind: 'pdf' };
  // sniff the first bytes to decide if it is text
  const fh = await fsp.open(abs, 'r');
  try {
    const len = Math.min(st.size, 256 * 1024);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    const looksBinary = buf.subarray(0, 8000).includes(0);
    if (looksBinary && !TEXT_EXT.has(ext)) return { ...info, kind: 'binary' };
    let text = buf.toString('utf8');
    let lines = null;
    if (st.size <= 5 * 1024 * 1024) {
      const all = len === st.size ? text : await fsp.readFile(abs, 'utf8');
      lines = all.split('\n').length;
    }
    return { ...info, kind: 'text', text, truncated: len < st.size, lines };
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------- IPC
function guard(abs) {
  if (!insideRoot(abs)) throw new Error('This is only allowed inside the open project');
}

function registerIpc() {
  ipcMain.handle('icon-manifest', () => {
    const p = path.join(__dirname, '..', 'node_modules', 'material-icon-theme', 'dist', 'material-icons.json');
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  });
  ipcMain.handle('get-settings', () => settings);
  ipcMain.handle('save-settings', (_e, patch) => {
    settings = { ...settings, ...patch };
    saveSettings();
    return settings;
  });
  ipcMain.handle('startup-path', () => {
    const args = process.argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-'));
    const p = args.find((a) => { try { return fs.statSync(a).isDirectory(); } catch { return false; } });
    return p ? path.resolve(p) : null;
  });
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Choose a project folder' });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('pick-exe', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], title: 'Choose an application', filters: [{ name: 'Programs', extensions: ['exe', 'bat', 'cmd', 'lnk'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('open-project', (_e, root) => openProject(root));
  ipcMain.handle('close-project', () => closeProject());
  ipcMain.handle('refresh-git', () => runGit());
  ipcMain.handle('clone-start', (_e, opts) => cloneRepo(opts));
  ipcMain.handle('clone-cancel', () => { if (clone.proc) { clone.cancelled = true; clone.proc.kill(); } });
  ipcMain.handle('path-exists', (_e, p) => fs.existsSync(p));
  ipcMain.handle('clone-default-parent', () => (settings.cloneParent && fs.existsSync(settings.cloneParent) ? settings.cloneParent : app.getPath('desktop')));

  // ---- map export: the renderer draws the image, main picks where it goes and writes it
  let exportTarget = null;
  ipcMain.handle('pick-export-path', async (_e, baseName) => {
    const r = await dialog.showSaveDialog(win, {
      title: 'Export map',
      defaultPath: path.join(app.getPath('pictures'), (baseName || 'map').replace(/[\\/:*?"<>|]/g, '_') + '-map.png'),
      filters: [{ name: 'PNG image', extensions: ['png'] }, { name: 'SVG image', extensions: ['svg'] }],
    });
    exportTarget = r.canceled ? null : r.filePath;
    return exportTarget;
  });
  ipcMain.handle('write-export', async (_e, filePath, data, isBase64) => {
    if (!exportTarget || filePath !== exportTarget) throw new Error('Pick where to save the image first');
    exportTarget = null;
    await fsp.writeFile(filePath, isBase64 ? Buffer.from(data, 'base64') : data);
  });
  // icons are inlined into the exported SVG; only files that ship with the app can be read
  ipcMain.handle('icon-data', async (_e, urls) => {
    const appDir = path.resolve(__dirname, '..');
    const out = {};
    for (const u of urls.slice(0, 2000)) {
      try {
        const p = path.resolve(require('url').fileURLToPath(u));
        if (!p.startsWith(appDir + path.sep) || !/\.(svg|png)$/i.test(p)) continue;
        const mime = p.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'image/png';
        out[u] = `data:${mime};base64,` + (await fsp.readFile(p)).toString('base64');
      } catch {}
    }
    return out;
  });

  ipcMain.handle('app-version', () => app.getVersion());
  ipcMain.handle('update-check', () => checkForUpdates());
  ipcMain.handle('update-download', async () => {
    if (isPortable) return shell.openExternal(RELEASES_URL);
    const u = getUpdater(); if (!u) return;
    sendUpdate({ state: 'downloading', percent: 0 });
    await u.downloadUpdate();
  });
  ipcMain.handle('update-install', () => {
    const u = getUpdater();
    if (u && update.state === 'ready') setImmediate(() => { saveSnapshot(); u.quitAndInstall(false, true); });
  });

  ipcMain.handle('pick-clone-parent', async (_e, current) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Where should the repository go?', defaultPath: current || undefined });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle('open-default', async (_e, abs) => {
    const err = await shell.openPath(abs);
    if (err) throw new Error(err);
  });
  ipcMain.handle('open-with-app', (_e, abs, exe) => {
    if (/\.(bat|cmd)$/i.test(exe)) launch('cmd.exe', ['/c', exe, abs]);
    else if (/\.lnk$/i.test(exe)) launch('cmd.exe', ['/c', 'start', '""', exe, abs]);
    else launch(exe, [abs]);
  });
  ipcMain.handle('open-with-dialog', (_e, abs) => launch('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', abs]));
  ipcMain.handle('detect-apps', () => detectApps());
  ipcMain.handle('reveal', (_e, abs) => shell.showItemInFolder(abs));
  ipcMain.handle('open-terminal', (_e, dir) => {
    const wt = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'wt.exe');
    if (fs.existsSync(wt)) launch(wt, ['-d', dir]);
    else launch('cmd.exe', ['/c', 'start', 'powershell', '-NoExit'], { cwd: dir });
  });
  ipcMain.handle('copy-text', (_e, t) => clipboard.writeText(String(t)));
  ipcMain.handle('preview', (_e, abs) => readPreview(abs));

  ipcMain.handle('rename', async (_e, abs, newName) => {
    guard(abs);
    if (!newName || /[\\/:*?"<>|]/.test(newName)) throw new Error('Invalid name');
    const dest = path.join(path.dirname(abs), newName);
    guard(dest);
    if (fs.existsSync(dest)) throw new Error('An item with that name already exists');
    await fsp.rename(abs, dest);
  });
  ipcMain.handle('trash', async (_e, abs) => {
    guard(abs);
    if (path.resolve(abs) === project.root) throw new Error('The project root cannot be deleted');
    await shell.trashItem(abs);
  });
  ipcMain.handle('create', async (_e, dir, name, isDir) => {
    guard(dir);
    if (!name || /[\\/:*?"<>|]/.test(name)) throw new Error('Invalid name');
    const dest = path.join(dir, name);
    guard(dest);
    if (fs.existsSync(dest)) throw new Error('Already exists');
    if (isDir) await fsp.mkdir(dest);
    else await fsp.writeFile(dest, '', { flag: 'wx' });
    return dest;
  });
}

// ---------------------------------------------------------------- window
// ---------------------------------------------------------------- updates (GitHub Releases)
// The installed version downloads and installs updates itself. The portable version can't replace
// its own .exe, so it only says that a new version exists and opens the download page.
const RELEASES_URL = 'https://github.com/amjedaltamimi/foldermap/releases/latest';
const isPortable = !!process.env.PORTABLE_EXECUTABLE_DIR;
const update = { state: 'idle', version: null, percent: 0, error: null };
let updater = null;
function sendUpdate(patch) {
  Object.assign(update, patch);
  send('update-state', { ...update, portable: isPortable, current: app.getVersion() });
}
function getUpdater() {
  if (updater || !app.isPackaged) return updater;
  updater = require('electron-updater').autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.on('checking-for-update', () => sendUpdate({ state: 'checking', error: null }));
  updater.on('update-available', (i) => sendUpdate({ state: 'available', version: i.version }));
  updater.on('update-not-available', () => sendUpdate({ state: 'latest' }));
  updater.on('download-progress', (p) => sendUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
  updater.on('update-downloaded', (i) => sendUpdate({ state: 'ready', version: i.version }));
  updater.on('error', (e) => sendUpdate({ state: 'error', error: String(e?.message || e).split('\n')[0] }));
  return updater;
}
async function checkForUpdates() {
  const u = getUpdater();
  if (!u) return sendUpdate({ state: 'dev' });
  if (['downloading', 'ready'].includes(update.state)) return sendUpdate({});
  try { await u.checkForUpdates(); } catch (e) { sendUpdate({ state: 'error', error: String(e?.message || e).split('\n')[0] }); }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#0f1117',
    title: 'FolderMap',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      plugins: true, // built-in PDF viewer for previews
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen());
  });
  // never navigate away from the app when something is dropped on it
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', () => saveSnapshot());
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  if (settings.autoUpdate !== false) setTimeout(checkForUpdates, 5000);
});
app.on('window-all-closed', async () => {
  await closeProject();
  app.quit();
});
