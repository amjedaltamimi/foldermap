/* FolderMap — renderer
   Builds the tree from the watcher's entries, renders it as a virtualised tree or as a pan/zoom map,
   and shows live "new / modified / deleted" badges, an activity log, stats and file previews. */

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ROW_H = 26;
const DELETED_KEEP_MS = 5000;

const IMG = new Set('png jpg jpeg gif webp bmp ico svg avif'.split(' '));
const VID = new Set('mp4 webm mkv mov avi m4v ogv wmv flv'.split(' '));
const AUD = new Set('mp3 wav ogg flac m4a aac opus wma'.split(' '));

const S = {
  root: null, name: '', nodes: new Map(), rootNode: null,
  expanded: new Set(['']), selected: null, query: '', view: 'tree',
  settings: null, apps: [], icons: null,
  git: { repo: false, files: {}, branch: '' },
  activity: [], unseen: 0, since: null, lastEventAt: 0,
  rows: [], dirty: true, live: false,
};

// ------------------------------------------------------------------ helpers
const extOf = (n) => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1).toLowerCase() : ''; };
const absOf = (rel) => (rel ? S.root + '\\' + rel.split('/').join('\\') : S.root);
const parentRel = (rel) => { const i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); };
const baseName = (rel) => rel.slice(rel.lastIndexOf('/') + 1);
function fmtSize(b) {
  if (b == null) return '';
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return (b >= 100 ? b.toFixed(0) : b.toFixed(1)) + ' ' + u[i];
}
function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 8) return 'just now';
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString('en-GB');
}
const fmtDate = (t) => (t ? new Date(t).toLocaleString('en-GB') : '—');
const bsz = (b) => fmtSize(b);
const plural = (n, word) => `${(n ?? 0).toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind; el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 5000 : 2600);
}
async function safe(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg, 'ok'); return r; }
  catch (e) { toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err'); }
}
const badgeMs = () => (S.settings?.badgeMinutes ?? 10) * 60000;
const iconFor = (n) => (n.t === 'd' ? S.icons.folder(n.name, S.expanded.has(n.r) && n.kids.length > 0, n.r === '') : S.icons.file(n.name));
const kindOf = (name) => { const e = extOf(name); return IMG.has(e) ? 'image' : VID.has(e) ? 'video' : AUD.has(e) ? 'audio' : 'other'; };

// ------------------------------------------------------------------ tree model
function makeNode(rel, t) {
  return { r: rel, name: rel === '' ? S.name : baseName(rel), t, s: 0, m: 0, ig: false, kids: [], sorted: true, parent: null, badge: null, agg: null };
}
function ensure(rel, t = 'd') {
  let n = S.nodes.get(rel);
  if (n) return n;
  n = makeNode(rel, t);
  S.nodes.set(rel, n);
  if (rel !== '') {
    const p = ensure(parentRel(rel), 'd');
    n.parent = p; p.kids.push(n); p.sorted = false;
  }
  return n;
}
function removeNode(n) {
  const stack = [n];
  while (stack.length) { const x = stack.pop(); S.nodes.delete(x.r); stack.push(...x.kids); }
  if (n.parent) n.parent.kids = n.parent.kids.filter((k) => k !== n);
  if (S.selected && !S.nodes.has(S.selected)) S.selected = n.parent ? n.parent.r : null;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function sortKids(n) {
  if (n.sorted) return;
  n.kids.sort((a, b) => (a.t !== b.t ? (a.t === 'd' ? -1 : 1) : collator.compare(a.name, b.name)));
  n.sorted = true;
}
function activeBadge(n) {
  if (!n.badge) return null;
  if (n.badge.k === 'deleted') return n.badge;
  return Date.now() - n.badge.at < badgeMs() ? n.badge : (n.badge = null);
}

// Aggregate counts/sizes and figure out which nodes match the search, in one post-order pass.
function aggregate() {
  const q = S.query.toLowerCase();
  const walk = (n) => {
    let files = 0, dirs = 0, size = 0, fresh = 0, gitDirty = 0, match = !q || n.name.toLowerCase().includes(q);
    let childMatch = false;
    for (const k of n.kids) {
      walk(k);
      if (k.t === 'd') { dirs += 1 + k.agg.dirs; files += k.agg.files; size += k.agg.size; }
      else if (!k.badge || k.badge.k !== 'deleted') { files++; size += k.s; }
      fresh += k.agg.fresh + (activeBadge(k) && k.badge.k !== 'deleted' ? 1 : 0);
      gitDirty += k.agg.gitDirty + (S.git.files[k.r] ? 1 : 0);
      if (k.agg.visible) childMatch = true;
    }
    n.agg = { files, dirs, size, fresh, gitDirty, match, visible: match || childMatch, childMatch };
  };
  if (S.rootNode) walk(S.rootNode);
}

function flatten() {
  const rows = [];
  const searching = !!S.query;
  const walk = (n, depth) => {
    if (searching && !n.agg.visible) return;
    rows.push({ n, depth });
    const open = n.t === 'd' && (searching ? n.agg.childMatch : S.expanded.has(n.r));
    if (open) { sortKids(n); for (const k of n.kids) walk(k, depth + 1); }
  };
  if (S.rootNode) walk(S.rootNode, 0);
  return rows;
}

// ------------------------------------------------------------------ init from watcher
function onInit({ root, name, entries }) {
  S.root = root; S.name = name; S.nodes = new Map(); S.activity = []; S.unseen = 0; S.since = null;
  S.rootNode = makeNode('', 'd'); S.rootNode.name = name; S.nodes.set('', S.rootNode);
  for (const e of entries) {
    if (e.r === '') continue;
    const n = ensure(e.r, e.t);
    n.t = e.t; n.s = e.s; n.m = e.m; n.ig = !!e.ig;
  }
  // expand the first level of the project by default (only if this project wasn't opened before in this session)
  if (!S.expandedByRoot) S.expandedByRoot = {};
  S.expanded = S.expandedByRoot[root] || new Set(['']);
  S.expandedByRoot[root] = S.expanded;
  S.selected = S.selected && S.nodes.has(S.selected) ? S.selected : '';
  S.live = true;
  $('#loading').classList.add('hidden');
  $('#welcome').classList.add('hidden');
  $('#projectInfo').innerHTML = `<b>${esc(name)}</b>${esc(root)}`;
  setView(S.view, true);
  mapState.fitPending = true;
  invalidate();
  renderActivity();
  showDetails();
  updateStatus();
}

function onEvents(list) {
  const now = Date.now();
  const touchedDirs = new Set();
  for (const e of list) {
    let n = S.nodes.get(e.r);
    if (e.k === 'add') {
      const isNew = !n || (n.badge && n.badge.k === 'deleted');
      n = ensure(e.r, e.t);
      n.t = e.t; n.s = e.s; n.m = e.m; n.ig = !!e.ig;
      if (isNew) {
        n.badge = { k: 'added', at: now };
        n.flashAt = now;
        const parentIsNew = n.parent && n.parent.badge && n.parent.badge.k === 'added' && now - n.parent.badge.at < 3000;
        if (!parentIsNew) logActivity('added', e.r, e.t);
        else bumpActivity(n.parent.r);
        if (S.settings.autoReveal) revealPath(n.parent ? n.parent.r : '');
      }
    } else if (e.k === 'change') {
      if (!n) continue;
      n.s = e.s; n.m = e.m;
      if (!n.badge || n.badge.k !== 'added' || now - n.badge.at > 4000) {
        if (!(n.badge && n.badge.k === 'added')) n.badge = { k: 'modified', at: now };
        n.flashAt = now;
        logActivity('modified', e.r, e.t);
      }
    } else if (e.k === 'unlink') {
      if (!n) continue;
      const mark = (x) => { x.badge = { k: 'deleted', at: now }; x.kids.forEach(mark); };
      mark(n);
      const parentDeleted = n.parent && n.parent.badge && n.parent.badge.k === 'deleted';
      if (!parentDeleted) logActivity('deleted', e.r, e.t);
      setTimeout(() => {
        const cur = S.nodes.get(e.r);
        if (cur && cur.badge && cur.badge.k === 'deleted') { removeNode(cur); invalidate(); showDetailsIfGone(); }
      }, DELETED_KEEP_MS);
    }
    touchedDirs.add(parentRel(e.r));
  }
  S.lastEventAt = now;
  invalidate();
  if (S.selected != null && list.some((e) => e.r === S.selected)) showDetails();
}

function revealPath(rel) {
  let cur = rel;
  while (true) {
    const n = S.nodes.get(cur);
    if (n && n.ig) return;
    S.expanded.add(cur);
    if (cur === '') break;
    cur = parentRel(cur);
  }
}

// ------------------------------------------------------------------ activity log
function logActivity(k, r, t) {
  const last = S.activity[0];
  if (last && last.k === k && last.r === r && Date.now() - last.at < 4000) { last.at = Date.now(); last.n = (last.n || 1) + 1; }
  else S.activity.unshift({ k, r, t, at: Date.now(), n: 1, extra: 0 });
  if (S.activity.length > 600) S.activity.length = 600;
  if (currentTab() !== 'activity' || !panelOpen()) S.unseen++;
  scheduleActivity();
}
function bumpActivity(parent) {
  const a = S.activity.find((x) => x.r === parent && x.k === 'added');
  if (a) { a.extra++; scheduleActivity(); }
}
let actTimer = null;
function scheduleActivity() { if (!actTimer) actTimer = setTimeout(() => { actTimer = null; renderActivity(); }, 250); }

function renderActivity() {
  const c = $('#actCount');
  c.textContent = S.unseen; c.classList.toggle('hidden', !S.unseen);
  updatePanelDot();
  if (currentTab() !== 'activity' || !panelOpen()) return;
  S.unseen = 0; c.classList.add('hidden'); updatePanelDot();
  const el = $('#tab-activity');
  if (!S.root) { el.innerHTML = '<div class="empty">Open a project to see its activity</div>'; return; }
  const kText = { added: 'added', modified: 'modified', deleted: 'deleted' };
  let h = `<div class="act-tools"><b>Live changes</b><span class="spacer"></span><button class="btn small" id="actClear">Clear</button></div>`;
  if (S.since) {
    const s = S.since;
    const tot = s.added.length + s.removed.length + s.modified.length;
    h += `<div class="since"><h4>Since you last opened this project <span class="at" style="color:var(--faint);font-weight:400">(${ago(s.at)})</span></h4>`;
    if (!tot) h += `<div class="note" style="padding:4px;text-align:left">No changes 👌</div>`;
    else {
      h += `<div class="chips"><span class="chip added">+${s.added.length} new</span><span class="chip modified">~${s.modified.length} modified</span><span class="chip deleted">−${s.removed.length} deleted</span></div>`;
      const items = [...s.added.map((x) => ({ ...x, k: 'added' })), ...s.modified.map((x) => ({ ...x, k: 'modified' })), ...s.removed.map((x) => ({ ...x, k: 'deleted' }))].slice(0, 60);
      h += items.map((a) => actRow(a, kText[a.k], '')).join('');
    }
    h += `</div>`;
  }
  if (!S.activity.length) h += `<div class="empty">No changes yet…<br>Any file that's added, modified or deleted will show up here instantly.</div>`;
  else h += S.activity.map((a) => actRow(a, kText[a.k] + (a.extra ? ` (+${a.extra} inside)` : '') + (a.n > 1 ? ` ×${a.n}` : ''), ago(a.at))).join('');
  el.innerHTML = h;
  $('#actClear')?.addEventListener('click', () => { S.activity = []; S.since = null; renderActivity(); });
  el.querySelectorAll('.act').forEach((row) => row.addEventListener('click', () => {
    const r = row.dataset.r;
    if (S.nodes.has(r)) { revealPath(parentRel(r)); select(r, true); }
    else toast('That item no longer exists');
  }));
}
function actRow(a, label, time) {
  const icon = a.t === 'd' ? S.icons.folder(baseName(a.r), false, false) : S.icons.file(baseName(a.r));
  return `<div class="act" data-r="${esc(a.r)}" title="${esc(a.r)}"><i class="k ${a.k}"></i><img src="${icon}"><span class="ap">${esc(a.r)}</span><span class="at">${label}${time ? ' · ' + time : ''}</span></div>`;
}

// ------------------------------------------------------------------ rendering orchestration
let raf = 0;
function invalidate() {
  S.dirty = true;
  if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); });
}
function render() {
  if (!S.rootNode) return;
  aggregate();
  S.rows = flatten();
  if (S.view === 'tree') renderTree(true); else renderMap();
  updateStatus();
  if (currentTab() === 'stats' && panelOpen()) renderStats();
}

// ------------------------------------------------------------------ tree view
const treeEl = $('#treeView');
const treeInner = $('#treeInner');
function renderTree() {
  treeInner.style.height = S.rows.length * ROW_H + 'px';
  const top = treeEl.scrollTop, h = treeEl.clientHeight;
  const from = Math.max(0, Math.floor(top / ROW_H) - 10);
  const to = Math.min(S.rows.length, Math.ceil((top + h) / ROW_H) + 10);
  const q = S.query.toLowerCase();
  let html = '';
  const now = Date.now();
  for (let i = from; i < to; i++) {
    const { n, depth } = S.rows[i];
    const b = activeBadge(n);
    const isDir = n.t === 'd';
    const open = isDir && (S.query ? n.agg.childMatch : S.expanded.has(n.r));
    const cls = ['row', isDir ? 'dir' : 'file', n.r === S.selected ? 'sel' : '', n.ig ? 'ignored' : '', b ? b.k : '', n.flashAt && now - n.flashAt < 2200 ? 'flash' : ''].join(' ');
    let guides = '';
    for (let d = 1; d <= depth; d++) guides += `<i class="guide" style="left:${(d - 1) * 18 + 19}px"></i>`;
    let name = esc(n.name);
    if (q) { const at = n.name.toLowerCase().indexOf(q); if (at >= 0) name = esc(n.name.slice(0, at)) + '<mark>' + esc(n.name.slice(at, at + q.length)) + '</mark>' + esc(n.name.slice(at + q.length)); }
    const badge = b ? `<span class="badge ${b.k}">${{ added: 'new', modified: 'modified', deleted: 'deleted' }[b.k]} · ${ago(b.at)}</span>` : '';
    const fresh = isDir && !open && n.agg.fresh ? `<span class="fresh" title="New or modified items inside">${n.agg.fresh}</span>` : '';
    const g = S.git.files[n.r];
    const gitEl = g ? `<span class="git g-${g}" title="git">${g}</span>` : isDir && n.agg.gitDirty ? `<span class="gitdot" title="Uncommitted git changes inside"></span>` : '<span class="git"></span>';
    const meta = n.ig ? 'ignored' : isDir ? `${plural(n.agg.files, 'file')} · ${fmtSize(n.agg.size)}` : fmtSize(n.s);
    html += `<div class="${cls}" data-i="${i}" style="top:${i * ROW_H}px;padding-left:${depth * 18 + 8}px" title="${esc(n.r || S.root)}">${guides}` +
      `<span class="twisty ${open ? 'open' : ''}">${isDir && !n.ig ? '▶' : ''}</span><img class="ic" src="${iconFor(n)}" draggable="false">` +
      `<span class="name">${name}</span>${badge}${fresh}<span class="meta">${meta}</span>${gitEl}</div>`;
  }
  treeInner.innerHTML = html;
}
treeEl.addEventListener('scroll', () => { if (S.view === 'tree') renderTree(); }, { passive: true });
treeEl.addEventListener('click', (e) => {
  const row = e.target.closest('.row'); if (!row) return;
  const { n } = S.rows[+row.dataset.i];
  select(n.r);
  if (n.t === 'd' && !S.query && e.detail === 1) toggle(n.r);
});
treeEl.addEventListener('dblclick', (e) => {
  const row = e.target.closest('.row'); if (!row) return;
  const { n } = S.rows[+row.dataset.i];
  if (n.t === 'f') openDefault(n);
});
treeEl.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.row'); if (!row) return;
  e.preventDefault();
  const { n } = S.rows[+row.dataset.i];
  select(n.r);
  showCtx(n, e.clientX, e.clientY);
});
function scrollRowIntoView(rel) {
  const i = S.rows.findIndex((r) => r.n.r === rel);
  if (i < 0) return;
  const y = i * ROW_H;
  if (y < treeEl.scrollTop + 10) treeEl.scrollTop = y - 40;
  else if (y + ROW_H > treeEl.scrollTop + treeEl.clientHeight - 10) treeEl.scrollTop = y - treeEl.clientHeight + 80;
}

// ------------------------------------------------------------------ map view (pan/zoom node-link tree)
const mapEl = $('#mapView');
const mapCanvas = $('#mapCanvas');
const mapState = { tx: 40, ty: 40, k: 1, fitPending: true, pos: new Map(), bbox: null };
const GAP_COL = 70, ROW_GAP = 38;      // left → right: gap between columns, distance between rows
const LEVEL_H = 96, GAP_X = 18;        // top → bottom: distance between levels, gap between siblings
const STACK_MIN = 5, STACK_INDENT = 26, STACK_ROW = 36; // top → bottom: folders full of files stack them in a column
const mapDir = () => (S.settings?.mapDir === 'v' ? 'v' : 'h');

function renderMap() {
  const searching = !!S.query;
  const pos = new Map();
  // 1) collect the visible part of the tree
  const walk = (n, depth) => {
    if (searching && !n.agg.visible) return null;
    const open = n.t === 'd' && (searching ? n.agg.childMatch : S.expanded.has(n.r));
    const kids = [];
    if (open) { sortKids(n); for (const k of n.kids) { const p = walk(k, depth + 1); if (p) kids.push(p); } }
    const p = { n, depth, kids, open, x: 0, y: 0, w: 0, h: 0 };
    pos.set(n.r, p);
    return p;
  };
  const rootP = S.rootNode ? walk(S.rootNode, 0) : null;
  mapState.pos = pos;
  if (!rootP) { $('#mapNodes').innerHTML = ''; $('#mapLinks').innerHTML = ''; return; }
  const dir = mapDir();
  mapEl.classList.toggle('vertical', dir === 'v');

  // 2) render the nodes, then measure them once
  const now = Date.now();
  let html = '';
  for (const p of pos.values()) {
    const n = p.n, b = activeBadge(n), isDir = n.t === 'd';
    const cls = ['mnode', isDir ? 'dir' : 'file', n.r === '' ? 'root' : '', n.r === S.selected ? 'sel' : '', n.ig ? 'ignored' : '', b ? b.k : '', b && b.k === 'added' && now - b.at < 4000 ? 'pulse' : ''].join(' ');
    const kidsCount = isDir && !p.open && n.kids.length ? `<span class="kids">${n.agg.files + n.agg.dirs}</span>` : '';
    const fresh = isDir && !p.open && n.agg.fresh ? `<span class="fresh">${n.agg.fresh}</span>` : '';
    const badge = b ? `<span class="badge ${b.k}">${{ added: 'new', modified: 'modified', deleted: 'deleted' }[b.k]}</span>` : '';
    const g = S.git.files[n.r];
    const tg = isDir && n.kids.length && !n.ig ? `<span class="tg">${p.open ? '−' : '+'}</span>` : '';
    html += `<div class="${cls}" data-r="${esc(n.r)}" title="${esc(n.r || S.root)}"><img src="${iconFor(n)}" draggable="false"><span class="lbl">${esc(n.name)}</span>${kidsCount}${fresh}${badge}${g ? `<span class="git g-${g}">${g}</span>` : ''}${tg}</div>`;
  }
  const nodesEl = $('#mapNodes');
  nodesEl.innerHTML = html;
  const els = [...nodesEl.children];
  for (const el of els) { const p = pos.get(el.dataset.r); p.w = el.offsetWidth; p.h = el.offsetHeight; }

  // 3) layout
  if (dir === 'h') {
    const colW = [];
    for (const p of pos.values()) colW[p.depth] = Math.max(colW[p.depth] || 0, p.w);
    const colX = [0];
    for (let d = 1; d < colW.length; d++) colX[d] = colX[d - 1] + colW[d - 1] + GAP_COL;
    let leaf = 0;
    const place = (p) => {
      p.kids.forEach(place);
      p.x = colX[p.depth];
      p.y = p.kids.length ? (p.kids[0].y + p.kids[p.kids.length - 1].y) / 2 : leaf++ * ROW_GAP;
    };
    place(rootP);
  } else {
    const stacked = (p) => p.kids.length >= STACK_MIN && p.kids.every((k) => !k.kids.length);
    const width = (p) => {
      p.kids.forEach(width);
      if (!p.kids.length) p.sw = p.w;
      else if (stacked(p)) p.sw = Math.max(p.w, STACK_INDENT + Math.max(...p.kids.map((k) => k.w)));
      else p.sw = Math.max(p.w, p.kids.reduce((s, k) => s + k.sw, 0) + GAP_X * (p.kids.length - 1));
      p.stack = stacked(p);
    };
    width(rootP);
    const place = (p, left, y) => {
      p.y = y;
      if (!p.kids.length) { p.x = left + (p.sw - p.w) / 2; return; }
      if (p.stack) {
        p.x = left;
        p.kids.forEach((k, i) => { k.x = left + STACK_INDENT; k.y = y + p.h / 2 + 30 + i * STACK_ROW; });
        return;
      }
      const total = p.kids.reduce((s, k) => s + k.sw, 0) + GAP_X * (p.kids.length - 1);
      let cur = left + (p.sw - total) / 2;
      for (const k of p.kids) { place(k, cur, y + LEVEL_H); cur += k.sw + GAP_X; }
      const c1 = p.kids[0], c2 = p.kids[p.kids.length - 1];
      p.x = (c1.x + c1.w / 2 + c2.x + c2.w / 2) / 2 - p.w / 2;
    };
    place(rootP, 0, 0);
  }
  for (const el of els) { const p = pos.get(el.dataset.r); el.style.left = p.x + 'px'; el.style.top = p.y + 'px'; }
  // keep the folder that was just opened or closed under the mouse: shift the view by however far the layout moved it
  const anchor = mapState.anchor; mapState.anchor = null;
  const np = anchor && pos.get(anchor.r);
  if (np && !mapState.fitPending) { mapState.tx -= (np.x - anchor.x) * mapState.k; mapState.ty -= (np.y - anchor.y) * mapState.k; }

  // 4) links
  let paths = '', minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pos.values()) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x + p.w);
    minY = Math.min(minY, p.y - p.h / 2); maxY = Math.max(maxY, p.y + p.h / 2);
    if (!p.kids.length) continue;
    for (const c of p.kids) {
      const hot = activeBadge(c.n) && c.n.badge.k === 'added' ? ' class="hot"' : '';
      let d;
      if (dir === 'h') {
        const x1 = p.x + p.w + 9, x2 = c.x, mx = (x1 + x2) / 2;
        d = `M${x1},${p.y} C${mx},${p.y} ${mx},${c.y} ${x2},${c.y}`;
      } else if (p.stack) {
        const x1 = p.x + 13, y1 = p.y + p.h / 2;
        d = `M${x1},${y1} V${c.y - 6} Q${x1},${c.y} ${x1 + 6},${c.y} H${c.x}`;
      } else {
        const x1 = p.x + p.w / 2, y1 = p.y + p.h / 2 + 9, x2 = c.x + c.w / 2, y2 = c.y - c.h / 2, my = (y1 + y2) / 2;
        d = `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
      }
      paths += `<path${hot} d="${d}"/>`;
    }
  }
  const svg = $('#mapLinks');
  svg.setAttribute('width', maxX + 40); svg.setAttribute('height', maxY + 40);
  svg.innerHTML = paths;
  mapState.bbox = { minX, minY, w: maxX - minX, h: maxY - minY };
  if (mapState.fitPending && S.view === 'map') { mapState.fitPending = false; fitMap(); }
  applyMapTransform();
}
function applyMapTransform() {
  mapCanvas.style.transform = `translate(${mapState.tx}px,${mapState.ty}px) scale(${mapState.k})`;
}
function fitMap() {
  const bb = mapState.bbox; if (!bb) return;
  const W = mapEl.clientWidth, H = mapEl.clientHeight;
  const k = Math.min(1.2, Math.max(0.15, Math.min((W - 80) / (bb.w + 20), (H - 80) / (bb.h + 20))));
  mapState.k = k;
  if (mapDir() === 'h') { mapState.tx = 40 - bb.minX * k; mapState.ty = (H - bb.h * k) / 2 - bb.minY * k; }
  else { mapState.tx = (W - bb.w * k) / 2 - bb.minX * k; mapState.ty = 40 - bb.minY * k; }
  applyMapTransform();
}
function setMapDir(d) {
  S.settings.mapDir = d;
  window.fm.saveSettings({ mapDir: d });
  $('#mapDir').textContent = d === 'v' ? '⇄' : '⇅';
  $('#mapDir').title = (d === 'v' ? 'Switch to left → right' : 'Switch to top → bottom') + ' (Ctrl+L)';
  mapState.fitPending = true;
  if (S.view !== 'map') setView('map'); else invalidate();
}
function zoomAt(factor, cx, cy) {
  const k = Math.min(3, Math.max(0.08, mapState.k * factor));
  const f = k / mapState.k;
  mapState.tx = cx - (cx - mapState.tx) * f;
  mapState.ty = cy - (cy - mapState.ty) * f;
  mapState.k = k;
  applyMapTransform();
}
function centerOn(rel) {
  const p = mapState.pos.get(rel); if (!p) return;
  mapState.tx = mapEl.clientWidth / 2 - (p.x + p.w / 2) * mapState.k;
  mapState.ty = mapEl.clientHeight / 2 - p.y * mapState.k;
  applyMapTransform();
}
mapEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = mapEl.getBoundingClientRect();
  if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top);
}, { passive: false });
let pan = null;
mapEl.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || e.target.closest('.mnode') || e.target.closest('.map-tools')) return;
  pan = { x: e.clientX, y: e.clientY, tx: mapState.tx, ty: mapState.ty };
  mapEl.classList.add('panning');
});
window.addEventListener('mousemove', (e) => {
  if (!pan) return;
  mapState.tx = pan.tx + e.clientX - pan.x; mapState.ty = pan.ty + e.clientY - pan.y;
  applyMapTransform();
});
window.addEventListener('mouseup', () => { pan = null; mapEl.classList.remove('panning'); });
$('#mapNodes').addEventListener('click', (e) => {
  const el = e.target.closest('.mnode'); if (!el) return;
  const n = S.nodes.get(el.dataset.r); if (!n) return;
  select(n.r);
  if (n.t === 'd' && !S.query && e.detail === 1 && !n.ig) toggle(n.r);
});
$('#mapNodes').addEventListener('dblclick', (e) => {
  const el = e.target.closest('.mnode'); if (!el) return;
  const n = S.nodes.get(el.dataset.r);
  if (n && n.t === 'f') openDefault(n);
});
$('#mapNodes').addEventListener('contextmenu', (e) => {
  const el = e.target.closest('.mnode'); if (!el) return;
  e.preventDefault();
  const n = S.nodes.get(el.dataset.r); if (!n) return;
  select(n.r);
  showCtx(n, e.clientX, e.clientY);
});
$('#mapFit').onclick = fitMap;
$('#mapDir').onclick = () => setMapDir(mapDir() === 'v' ? 'h' : 'v');
$('#mapZoomIn').onclick = () => zoomAt(1.25, mapEl.clientWidth / 2, mapEl.clientHeight / 2);
$('#mapZoomOut').onclick = () => zoomAt(0.8, mapEl.clientWidth / 2, mapEl.clientHeight / 2);
$('#mapCenter').onclick = () => S.selected != null && centerOn(S.selected);
// ------------------------------------------------------------------ export the map as PNG / SVG
// Rebuilds the visible map as a standalone SVG (boxes, links, icons, badges), then rasterises it for PNG.
async function exportMap() {
  if (!S.root) return;
  if (S.view !== 'map') { setView('map'); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); }
  const file = await window.fm.pickExportPath(S.rootNode?.name || 'project');
  if (!file) return;
  try {
    const svg = await buildMapSvg();
    if (/\.svg$/i.test(file)) await window.fm.writeExport(file, svg.text, false);
    else await window.fm.writeExport(file, await svgToPngBase64(svg), true);
    toast('Map exported ✓', 'ok');
  } catch (e) { toast('Could not export the map: ' + (e.message || e), 'err'); }
}
async function buildMapSvg() {
  const PAD = 40;
  const nodes = [...$('#mapNodes').children];
  const bb = mapState.bbox;
  const ox = PAD - bb.minX, oy = PAD - bb.minY;
  const W = Math.ceil(bb.w + PAD * 2), H = Math.ceil(bb.h + PAD * 2);
  const icons = await window.fm.iconData([...new Set(nodes.map((n) => n.querySelector('img')?.src).filter(Boolean))]);
  const ctx = document.createElement('canvas').getContext('2d');
  const fit = (text, font, max) => {
    ctx.font = font;
    if (ctx.measureText(text).width <= max) return text;
    while (text.length > 1 && ctx.measureText(text + '…').width > max) text = text.slice(0, -1);
    return text + '…';
  };
  const x = (v) => Math.round(v * 10) / 10;
  let body = '';
  for (const el of nodes) {
    const p = mapState.pos.get(el.dataset.r); if (!p) continue;
    const cs = getComputedStyle(el);
    const nx = p.x + ox, ny = p.y - el.offsetHeight / 2 + oy, w = el.offsetWidth, h = el.offsetHeight;
    const border = el.classList.contains('sel') && !el.classList.contains('added') && !el.classList.contains('modified')
      ? (el.classList.contains('root') ? '#4f6fe0' : '#2d3345') : cs.borderTopColor;
    body += `<g opacity="${cs.opacity}">`;
    if (el.classList.contains('added')) body += `<rect x="${x(nx - 3)}" y="${x(ny - 3)}" width="${w + 6}" height="${h + 6}" rx="11" fill="none" stroke="rgba(63,214,138,.25)" stroke-width="4"/>`;
    body += `<rect x="${x(nx + .5)}" y="${x(ny + .5)}" width="${w - 1}" height="${h - 1}" rx="8" fill="${cs.backgroundColor}" stroke="${border}"/>`;
    for (const c of el.children) {
      if (c.classList.contains('tg')) continue;
      const cx = nx + c.offsetLeft, cy = ny + c.offsetTop, cw = c.offsetWidth, ch = c.offsetHeight;
      if (c.tagName === 'IMG') { if (icons[c.src]) body += `<image x="${x(cx)}" y="${x(cy)}" width="${cw}" height="${ch}" href="${icons[c.src]}"/>`; continue; }
      const st = getComputedStyle(c);
      if (st.backgroundColor !== 'rgba(0, 0, 0, 0)') {
        const bw = parseFloat(st.borderTopWidth) || 0;
        body += `<rect x="${x(cx + bw / 2)}" y="${x(cy + bw / 2)}" width="${x(cw - bw)}" height="${x(ch - bw)}" rx="${parseFloat(st.borderTopLeftRadius) || 0}" fill="${st.backgroundColor}"${bw ? ` stroke="${st.borderTopColor}" stroke-width="${bw}"` : ''}/>`;
      }
      const font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
      const padL = parseFloat(st.paddingLeft) || 0, padR = parseFloat(st.paddingRight) || 0;
      const text = fit(c.textContent, font, cw - padL - padR + 1);
      const deco = st.textDecorationLine.includes('line-through') ? ' text-decoration="line-through"' : '';
      body += `<text x="${x(cx + padL)}" y="${x(cy + ch / 2)}" dominant-baseline="central" fill="${st.color}" font-family="${esc(st.fontFamily)}" font-size="${st.fontSize}" font-weight="${st.fontWeight}"${deco}>${esc(text)}</text>`;
    }
    body += '</g>';
  }
  const links = [...$('#mapLinks').children].map((l) => {
    const hot = l.classList.contains('hot');
    return `<path d="${l.getAttribute('d')}" fill="none" stroke="${hot ? 'rgba(63,214,138,.65)' : '#39405a'}" stroke-width="${hot ? 2 : 1.5}"/>`;
  }).join('');
  const text = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
    + `<rect width="100%" height="100%" fill="#0f1117"/><g transform="translate(${x(ox)},${x(oy)})">${links}</g>${body}</svg>`;
  return { text, W, H };
}
async function svgToPngBase64({ text, W, H }) {
  const scale = Math.max(0.25, Math.min(2, 16000 / Math.max(W, H), Math.sqrt(200e6 / (W * H)) ));
  const img = new Image();
  img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(text)));
  await img.decode();
  const c = document.createElement('canvas');
  c.width = Math.round(W * scale); c.height = Math.round(H * scale);
  const g = c.getContext('2d');
  g.scale(scale, scale);
  g.drawImage(img, 0, 0, W, H);
  return c.toDataURL('image/png').split(',')[1];
}
$('#mapExport').onclick = exportMap;
// ------------------------------------------------------------------ updates
// A small card under the top bar: "new version available" → download progress → "restart to update".
S.update = { manual: false, dismissed: null };
function renderUpdate(u) {
  const card = $('#updateCard');
  if (S.update.manual && ['latest', 'error', 'dev'].includes(u.state)) {
    S.update.manual = false;
    if (u.state === 'latest') toast(`You have the latest version (${u.current}) ✓`, 'ok');
    else if (u.state === 'dev') toast('Updates are checked in the installed app only');
    else toast("Couldn't check for updates: " + u.error, 'err');
  }
  const show = ['available', 'downloading', 'ready'].includes(u.state) && S.update.dismissed !== u.state + u.version;
  card.classList.toggle('hidden', !show);
  if (!show) return;
  if (u.state === 'available') {
    card.innerHTML = `<b>FolderMap ${esc(u.version)} is available</b><span>You have ${esc(u.current)}.</span>
      <div class="u-btns"><button class="btn primary small" id="uGo">${u.portable ? 'Download' : 'Download and install'}</button><button class="btn ghost small" id="uLater">Later</button></div>`;
    card.querySelector('#uGo').onclick = () => window.fm.updateDownload();
  } else if (u.state === 'downloading') {
    card.innerHTML = `<b>Downloading update… ${u.percent}%</b><div class="pbar"><i style="width:${u.percent}%"></i></div>`;
  } else {
    card.innerHTML = `<b>Update ready</b><span>Restart FolderMap to finish installing ${esc(u.version)}.</span>
      <div class="u-btns"><button class="btn primary small" id="uGo">Restart now</button><button class="btn ghost small" id="uLater">Later</button></div>`;
    card.querySelector('#uGo').onclick = () => window.fm.updateInstall();
  }
  card.querySelector('#uLater')?.addEventListener('click', () => { S.update.dismissed = u.state + u.version; card.classList.add('hidden'); });
}
window.fm.onUpdate(renderUpdate);



// ------------------------------------------------------------------ selection, toggling, views
function select(rel, scroll) {
  if (S.selected === rel) { if (scroll) afterSelectScroll(rel); return; }
  S.selected = rel;
  invalidate();
  showDetails();
  if (scroll) requestAnimationFrame(() => requestAnimationFrame(() => afterSelectScroll(rel)));
}
function afterSelectScroll(rel) { if (S.view === 'tree') scrollRowIntoView(rel); else centerOn(rel); }
function toggle(rel, force) {
  const open = force ?? !S.expanded.has(rel);
  if (open) S.expanded.add(rel); else S.expanded.delete(rel);
  const p = mapState.pos.get(rel);
  if (S.view === 'map' && p) mapState.anchor = { r: rel, x: p.x, y: p.y };
  invalidate();
}
function expandAll(rel = '') {
  const n = S.nodes.get(rel); if (!n) return;
  let count = 0;
  const walk = (x) => { if (x.t !== 'd' || x.ig) return; S.expanded.add(x.r); count++; x.kids.forEach(walk); };
  walk(n);
  if (count > 3000) toast(`Expanded ${count} folders, this may be a little slow`);
  mapState.fitPending = true;
  invalidate();
}
function collapseAll() { S.expanded = new Set(['']); if (S.root) S.expandedByRoot[S.root] = S.expanded; mapState.fitPending = true; invalidate(); }
function setView(v, silent) {
  S.view = v;
  $$('#viewSeg button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  if (!S.root) return;
  $('#treeView').classList.toggle('hidden', v !== 'tree');
  $('#mapView').classList.toggle('hidden', v !== 'map');
  if (v === 'map') mapState.fitPending = mapState.fitPending || !mapState.everShown, mapState.everShown = true;
  if (!silent) window.fm.saveSettings({ view: v });
  invalidate();
  (v === 'tree' ? treeEl : mapEl).focus();
}
$$('#viewSeg button').forEach((b) => (b.onclick = () => setView(b.dataset.view)));
$('#btnExpand').onclick = () => expandAll(S.selected && S.nodes.get(S.selected)?.t === 'd' ? S.selected : '');
$('#btnCollapse').onclick = collapseAll;

// ------------------------------------------------------------------ search
let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { S.query = e.target.value.trim(); mapState.fitPending = true; treeEl.scrollTop = 0; invalidate(); }, 120);
});
$('#search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.target.value = ''; S.query = ''; invalidate(); (S.view === 'tree' ? treeEl : mapEl).focus(); }
  if (e.key === 'Enter') { const first = S.rows.find((r) => r.n.agg.match && r.n.r !== ''); if (first) { select(first.n.r, true); } }
});

// ------------------------------------------------------------------ open actions
async function openDefault(n) { await safe(() => window.fm.openDefault(absOf(n.r))); }
function appsFor(n) {
  const k = n.t === 'd' ? 'dir' : kindOf(n.name);
  return S.apps.filter((a) => a.kind === 'custom' || a.kind === 'code' && (n.t === 'd' ? ['vscode', 'cursor', 'windsurf', 'sublime'].includes(a.id) : true) ||
    a.kind === 'media' && (k === 'video' || k === 'audio') || a.kind === 'image' && k === 'image');
}
const appIcon = (a) => S.icons.url(a.kind === 'media' ? 'video' : a.kind === 'image' ? 'image' : a.id === 'vscode' ? 'vscode' : a.id === 'notepad' ? 'document' : 'console') ;

// ------------------------------------------------------------------ context menu
const ctx = $('#ctxMenu');
function showCtx(n, x, y) {
  const abs = absOf(n.r);
  const dir = n.t === 'd' ? abs : absOf(parentRel(n.r));
  const items = [];
  const add = (label, fn, opts = {}) => items.push({ label, fn, ...opts });
  const sep = () => items.push({ sep: true });
  if (n.t === 'f') {
    add('Open with default app', () => openDefault(n), { k: 'Enter', icon: iconFor(n) });
    const apps = appsFor(n);
    if (apps.length) { sep(); items.push({ head: 'Open with' }); apps.forEach((a) => add(a.name, () => safe(() => window.fm.openWithApp(abs, a.path)), { icon: appIcon(a) })); }
    add('Choose another app…', () => safe(() => window.fm.openWithDialog(abs)));
  } else {
    if (!n.ig) add(S.expanded.has(n.r) ? 'Collapse' : 'Expand', () => toggle(n.r), { icon: iconFor(n) });
    if (!n.ig) add('Expand everything inside', () => expandAll(n.r));
    const apps = appsFor(n);
    if (apps.length) { sep(); apps.forEach((a) => add('Open folder in ' + a.name, () => safe(() => window.fm.openWithApp(abs, a.path)), { icon: appIcon(a) })); }
    add('Open in File Explorer', () => safe(() => window.fm.openDefault(abs)), { icon: S.icons.url('folder') });
  }
  sep();
  if (n.t === 'f') add('Show in File Explorer', () => window.fm.reveal(abs));
  add('Open terminal here', () => safe(() => window.fm.openTerminal(dir)), { icon: S.icons.url('console') });
  if (n.t === 'd' && !n.ig) {
    sep();
    add('New file…', () => createPrompt(n, false));
    add('New folder…', () => createPrompt(n, true));
  }
  sep();
  add('Copy full path', () => safe(() => window.fm.copy(abs), 'Path copied'));
  add('Copy relative path', () => safe(() => window.fm.copy(n.r || '.'), 'Path copied'));
  add('Copy name', () => safe(() => window.fm.copy(n.name), 'Name copied'));
  if (n.r !== '') {
    sep();
    add('Rename…', () => renamePrompt(n), { k: 'F2' });
    add('Delete (to Recycle Bin)', () => deletePrompt(n), { k: 'Del', danger: true });
  }
  ctx.innerHTML = `<div class="mh path" title="${esc(abs)}">${esc(n.r || S.root)}</div><div class="sep"></div>` + items.map((it, i) =>
    it.sep ? '<div class="sep"></div>' : it.head ? `<div class="mh">${it.head}</div>` :
      `<div class="mi${it.danger ? ' danger' : ''}" data-i="${i}">${it.icon ? `<img src="${it.icon}">` : '<span style="width:16px"></span>'}<span>${esc(it.label)}</span>${it.k ? `<span class="k">${it.k}</span>` : ''}</div>`).join('');
  ctx.classList.remove('hidden');
  const r = ctx.getBoundingClientRect();
  ctx.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  ctx.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  ctx.querySelectorAll('.mi').forEach((el) => (el.onclick = () => { hideMenus(); items[+el.dataset.i].fn(); }));
}
function hideMenus() { ctx.classList.add('hidden'); $('#recentMenu').classList.add('hidden'); }
window.addEventListener('mousedown', (e) => { if (!e.target.closest('.menu') && !e.target.closest('#btnRecent')) hideMenus(); });
window.addEventListener('blur', hideMenus);

// ------------------------------------------------------------------ modals
function modal(html, onMount) {
  $('#modalBox').className = 'modal-box';
  $('#modalBox').innerHTML = html;
  $('#modal').classList.remove('hidden');
  const close = () => $('#modal').classList.add('hidden');
  onMount?.($('#modalBox'), close);
  return close;
}
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal' && !S.cloning) $('#modal').classList.add('hidden'); });
function prompt2(title, value, okLabel, onOk, selectUntilDot) {
  modal(`<h3>${esc(title)}</h3><input type="text" id="pIn" value="${esc(value)}"><div class="btns"><button class="btn primary" id="pOk">${okLabel}</button><button class="btn" id="pCancel">Cancel</button></div>`, (box, close) => {
    const inp = box.querySelector('#pIn');
    inp.focus();
    const dot = value.lastIndexOf('.');
    inp.setSelectionRange(0, selectUntilDot && dot > 0 ? dot : value.length);
    const ok = async () => { const v = inp.value.trim(); if (!v) return; close(); await onOk(v); };
    box.querySelector('#pOk').onclick = ok;
    box.querySelector('#pCancel').onclick = close;
    inp.onkeydown = (e) => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') close(); };
  });
}
function renamePrompt(n) {
  prompt2('Rename', n.name, 'Rename', (v) => v !== n.name && safe(async () => {
    await window.fm.rename(absOf(n.r), v);
    const nr = (parentRel(n.r) ? parentRel(n.r) + '/' : '') + v;
    pendingSelect = nr;
  }), n.t === 'f');
}
function createPrompt(n, isDir) {
  prompt2(isDir ? 'New folder in ' + n.name : 'New file in ' + n.name, '', 'Create', (v) => safe(async () => {
    await window.fm.create(absOf(n.r), v, isDir);
    S.expanded.add(n.r);
    pendingSelect = (n.r ? n.r + '/' : '') + v;
  }));
}
function deletePrompt(n) {
  const what = n.t === 'd' ? `the folder "${n.name}" and everything in it (${plural(n.agg?.files ?? 0, 'file')})` : `the file "${n.name}"`;
  modal(`<h3>Delete</h3><p>Move ${esc(what)} to the Recycle Bin?</p><p class="note" style="text-align:left">You can restore it from the Recycle Bin.</p><div class="btns"><button class="btn danger" id="dOk">Move to Recycle Bin</button><button class="btn" id="dCancel">Cancel</button></div>`, (box, close) => {
    box.querySelector('#dOk').focus();
    box.querySelector('#dOk').onclick = () => { close(); safe(() => window.fm.trash(absOf(n.r)), 'Moved to the Recycle Bin'); };
    box.querySelector('#dCancel').onclick = close;
  });
}
let pendingSelect = null;
setInterval(() => { if (pendingSelect && S.nodes.has(pendingSelect)) { const r = pendingSelect; pendingSelect = null; select(r, true); } }, 200);

// ------------------------------------------------------------------ details panel
let detailsToken = 0;
function showDetailsIfGone() { if (S.selected != null && !S.nodes.has(S.selected)) { S.selected = null; showDetails(); } }
async function showDetails() {
  const el = $('#tab-details');
  if (currentTab() !== 'details' || !panelOpen()) return;
  const n = S.selected != null ? S.nodes.get(S.selected) : null;
  if (!S.root) { el.innerHTML = `<div class="empty">Open a project and select any file to see its details and a preview.</div>`; return; }
  if (!n) { el.innerHTML = `<div class="empty">Select a file or folder</div>`; return; }
  const token = ++detailsToken;
  const abs = absOf(n.r);
  const b = activeBadge(n);
  const g = S.git.files[n.r];
  const gitText = { M: 'modified', U: 'untracked', A: 'added', D: 'deleted', R: 'renamed', C: 'conflict' }[g];
  let h = `<div class="d-head"><img src="${iconFor(n)}"><div class="t"><div class="n">${esc(n.name)}</div><div class="p">${esc(abs)}</div></div></div>`;
  h += `<div class="actions">`;
  if (n.t === 'f') h += `<button class="btn primary small" data-a="open">Open</button>`;
  const apps = appsFor(n).slice(0, 3);
  apps.forEach((a, i) => (h += `<button class="btn small" data-a="app${i}">${esc(a.name)}</button>`));
  h += `${n.t === 'f' ? '<button class="btn small" data-a="with">Open with…</button>' : '<button class="btn small" data-a="open">Explorer</button>'}<button class="btn small" data-a="reveal">Reveal</button><button class="btn small" data-a="copy">Copy path</button></div>`;
  h += `<div class="kv" id="kv"><span class="k">Type</span><span class="v">${n.t === 'd' ? 'Folder' : (extOf(n.name) || 'File').toUpperCase()}</span>`;
  if (n.t === 'd') h += `<span class="k">Contents</span><span class="v">${plural(n.agg?.files ?? 0, 'file')} · ${plural(n.agg?.dirs ?? 0, 'folder')}</span><span class="k">Total size</span><span class="v">${bsz(n.agg?.size ?? 0)}</span>`;
  else h += `<span class="k">Size</span><span class="v">${bsz(n.s)}</span>`;
  if (b) h += `<span class="k">Status</span><span class="v"><span class="badge ${b.k}">${{ added: 'new', modified: 'modified', deleted: 'deleted' }[b.k]} · ${ago(b.at)}</span></span>`;
  if (gitText) h += `<span class="k">Git</span><span class="v"><span class="git g-${g}">${g}</span> ${gitText}</span>`;
  h += `</div><div id="pv"></div>`;
  el.innerHTML = h;
  el.querySelectorAll('[data-a]').forEach((btn) => (btn.onclick = () => {
    const a = btn.dataset.a;
    if (a === 'open') safe(() => window.fm.openDefault(abs));
    else if (a === 'with') safe(() => window.fm.openWithDialog(abs));
    else if (a === 'reveal') window.fm.reveal(abs);
    else if (a === 'copy') safe(() => window.fm.copy(abs), 'Path copied');
    else if (a.startsWith('app')) safe(() => window.fm.openWithApp(abs, apps[+a.slice(3)].path));
  }));
  if (n.ig || (b && b.k === 'deleted')) return;

  if (n.t === 'd') { $('#pv').innerHTML = folderBreakdown(n); return; }
  const info = await window.fm.preview(abs).catch(() => null);
  if (token !== detailsToken || !info) return;
  const kv = $('#kv');
  kv.insertAdjacentHTML('beforeend', `<span class="k">Modified</span><span class="v">${fmtDate(info.mtime)}</span><span class="k">Created</span><span class="v">${fmtDate(info.ctime)}</span>` +
    (info.lines != null ? `<span class="k">Lines</span><span class="v">${info.lines.toLocaleString()}</span>` : ''));
  const url = 'file:///' + abs.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:') + '?v=' + Math.round(info.mtime);
  let pv = '';
  if (info.kind === 'image') pv = `<div class="preview"><img src="${url}"></div>`;
  else if (info.kind === 'video') pv = `<div class="preview"><video src="${url}" controls preload="metadata"></video></div>`;
  else if (info.kind === 'audio') pv = `<div class="preview" style="padding:10px"><audio src="${url}" controls></audio></div>`;
  else if (info.kind === 'pdf') pv = `<div class="preview"><iframe src="${url}"></iframe></div>`;
  else if (info.kind === 'text') {
    const lines = info.text.split('\n').slice(0, 1500);
    pv = `<div class="preview"><pre class="code">${lines.map((l) => `<span>${esc(l) || ' '}</span>`).join('')}</pre></div>${info.truncated || info.text.split('\n').length > 1500 ? '<div class="note">Preview truncated, open the file to see all of it</div>' : ''}`;
  } else pv = `<div class="note">No preview for this file type, double-click to open it</div>`;
  $('#pv').innerHTML = `<div class="sec-title">Preview</div>` + pv;
}
function folderBreakdown(n) {
  const byExt = new Map();
  const walk = (x) => { for (const k of x.kids) { if (k.t === 'd') walk(k); else { const e = extOf(k.name) || '(none)'; const o = byExt.get(e) || { c: 0, s: 0, name: k.name }; o.c++; o.s += k.s; byExt.set(e, o); } } };
  walk(n);
  const arr = [...byExt.entries()].sort((a, b) => b[1].c - a[1].c).slice(0, 14);
  if (!arr.length) return '<div class="note">This folder is empty</div>';
  const max = arr[0][1].c;
  return `<div class="sec-title">File types inside</div>` + arr.map(([e, o]) =>
    `<div class="ext-row"><img src="${S.icons.file(o.name)}"><span>.${esc(e)}</span><span class="bar"><i style="width:${(o.c / max) * 100}%"></i></span><span class="c">${o.c}</span><span class="s">${fmtSize(o.s)}</span></div>`).join('');
}

// ------------------------------------------------------------------ stats
function renderStats() {
  const el = $('#tab-stats');
  if (!S.rootNode) { el.innerHTML = '<div class="empty">Open a project to see its stats</div>'; return; }
  const a = S.rootNode.agg || { files: 0, dirs: 0, size: 0 };
  const files = [];
  for (const n of S.nodes.values()) if (n.t === 'f' && !(n.badge && n.badge.k === 'deleted')) files.push(n);
  const largest = [...files].sort((x, y) => y.s - x.s).slice(0, 10);
  const recent = [...files].sort((x, y) => y.m - x.m).slice(0, 10);
  let h = `<div class="cards"><div class="card"><b>${a.files.toLocaleString()}</b><span>files</span></div><div class="card"><b>${a.dirs.toLocaleString()}</b><span>folders</span></div><div class="card"><b>${fmtSize(a.size)}</b><span>size</span></div></div>`;
  h += folderBreakdown(S.rootNode).replace('File types inside', 'File types');
  const list = (title, arr, val) => `<div class="sec-title">${title}</div>` + arr.map((n) => `<div class="act" data-r="${esc(n.r)}"><img src="${S.icons.file(n.name)}"><span class="ap">${esc(n.r)}</span><span class="at">${val(n)}</span></div>`).join('');
  h += list('Recently modified', recent, (n) => ago(n.m));
  h += list('Largest files', largest, (n) => fmtSize(n.s));
  el.innerHTML = h;
  el.querySelectorAll('.act').forEach((row) => (row.onclick = () => { revealPath(parentRel(row.dataset.r)); select(row.dataset.r, true); }));
}

// ------------------------------------------------------------------ side tabs, status bar
const currentTab = () => $('.tabs button.on').dataset.tab;
function openTab(tab) {
  $$('.tabs [data-tab]').forEach((x) => x.classList.toggle('on', x.dataset.tab === tab));
  $$('.tab-body').forEach((x) => x.classList.toggle('hidden', x.id !== 'tab-' + tab));
  setPanel(true);
  if (tab === 'activity') { S.unseen = 0; renderActivity(); }
  if (tab === 'stats') renderStats();
  if (tab === 'details') showDetails();
}
$$('.tabs [data-tab]').forEach((b) => (b.onclick = () => openTab(b.dataset.tab)));

// ------------------------------------------------------------------ collapsible / resizable side panel
const side = $('#side');
const panelOpen = () => !side.classList.contains('collapsed');
function setPanel(open, persist = true) {
  if (open === panelOpen()) return;
  side.classList.toggle('collapsed', !open);
  $('#btnPanel').classList.toggle('on', open);
  if (open) { renderActivity(); if (currentTab() === 'details') showDetails(); if (currentTab() === 'stats') renderStats(); }
  updatePanelDot();
  if (persist) window.fm.saveSettings({ sidePanel: open });
  setTimeout(() => invalidate(), 200); // the view area changed size
}
function updatePanelDot() { $('#btnPanel').textContent = !panelOpen() && S.unseen ? '◧•' : '◧'; }
$('#btnPanel').onclick = () => setPanel(!panelOpen());
$('#sideClose').onclick = () => setPanel(false);
$('#sideResizer').addEventListener('mousedown', (e) => {
  e.preventDefault();
  side.classList.add('resizing');
  const startX = e.clientX, startW = side.offsetWidth;
  const mv = (ev) => { const w = Math.max(260, Math.min(innerWidth * 0.6, startW - (ev.clientX - startX))); document.documentElement.style.setProperty('--side-w', w + 'px'); };
  const up = () => {
    side.classList.remove('resizing');
    window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up);
    window.fm.saveSettings({ sideWidth: side.offsetWidth }); invalidate();
  };
  window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
});
window.addEventListener('resize', () => invalidate());

// ------------------------------------------------------------------ shortcuts help
const SHORTCUTS = [
  ['Open folder', 'Ctrl+O'], ['Clone from GitHub', 'Ctrl+Shift+O'], ['Search', 'Ctrl+F'], ['Toggle side panel', 'Ctrl+B'], ['Details of selected item', 'Space'],
  ['Activity panel', 'Ctrl+Shift+A'], ['Stats panel', 'Ctrl+Shift+I'], ['Tree / Map view', 'Ctrl+1 / Ctrl+2'], ['Map direction (→ / ↓)', 'Ctrl+L'],
  ['Expand all / Collapse all', 'Ctrl+E / Ctrl+Shift+E'], ['Move between items', '↑ ↓ ← →'], ['First / last item', 'Home / End'],
  ['Open file / toggle folder', 'Enter'], ['Open in VS Code', 'Ctrl+Enter'], ['Show in File Explorer', 'Ctrl+Shift+R'],
  ['Rename', 'F2'], ['Delete to Recycle Bin', 'Delete'], ['Copy full / relative path', 'Ctrl+C / Ctrl+Shift+C'],
  ['New file / New folder', 'Ctrl+N / Ctrl+Shift+N'], ['Fit / zoom in / zoom out the map', 'Ctrl+0 / Ctrl+= / Ctrl+-'], ['Export map as PNG / SVG', 'Ctrl+Shift+S'],
  ['Refresh project', 'F5'], ['Full screen', 'F11'], ['Settings', 'Ctrl+,'], ['This list', 'F1'],
];
function showKeys() {
  modal(`<h3>Keyboard shortcuts</h3><div class="keys">${SHORTCUTS.map(([a, k]) => `<span>${a}</span><span>${k.split(' / ').map((x) => `<kbd>${esc(x)}</kbd>`).join(' / ')}</span>`).join('')}</div><div class="btns"><button class="btn" id="kClose">Got it</button><button class="btn ghost" id="kTour">Show the walkthrough</button></div>`,
    (box, close) => { box.querySelector('#kClose').onclick = close; box.querySelector('#kTour').onclick = showTour; });
}
// ------------------------------------------------------------------ first-run walkthrough
function tourSteps() {
  const fi = (n) => `<img src="${S.icons.file(n)}">`;
  const fo = (n, open) => `<img src="${S.icons.folder(n, open)}">`;
  const k = (s) => s.split(' / ').map((x) => `<kbd>${esc(x)}</kbd>`).join(' / ');
  const row = (pad, icon, name, extra = '') => `<div class="t-row" style="padding-left:${pad * 16 + 8}px">${icon}<span>${name}</span>${extra}</div>`;
  const node = (x, y, icon, name, cls = '') => `<div class="t-node ${cls}" style="left:${x}px;top:${y}px">${icon}<span>${name}</span></div>`;
  return [
    {
      title: 'Welcome to FolderMap',
      text: 'FolderMap draws any project folder as a tree or a mind map, and keeps it up to date while you work. This quick tour shows you the basics in under a minute.',
      art: `<div class="t-hero"><img src="logo.svg"><div><b>FolderMap</b><span>See your project. Watch it grow.</span></div></div>`,
    },
    {
      title: 'Open a project',
      text: 'There are four ways to start. Whichever you pick, FolderMap reads the folder and starts watching it right away.',
      art: `<div class="t-ways">
        <div><b>📂</b><span>Open folder</span>${k('Ctrl+O')}</div>
        <div><b>🖱️</b><span>Drag a folder onto the window</span></div>
        <div><b>📁</b><span>Right-click a folder in File Explorer → <i>Open with FolderMap</i></span></div>
        <div><b>⬇️</b><span>Clone from GitHub</span>${k('Ctrl+Shift+O')}</div></div>`,
    },
    {
      title: 'Tree or map, your choice',
      text: 'The tree is great for browsing. The map shows the whole structure at a glance: drag to move around, scroll to zoom, and click a folder to open or close it.',
      art: `<div class="t-views">
        <div class="t-pane"><div class="t-cap">Tree ${k('Ctrl+1')}</div>
          ${row(0, fo('src', true), 'src')}${row(1, fo('components', true), 'components')}${row(2, fi('App.tsx'), 'App.tsx')}${row(1, fi('index.ts'), 'index.ts')}${row(0, fi('package.json'), 'package.json')}</div>
        <div class="t-pane"><div class="t-cap">Map ${k('Ctrl+2')} · direction ${k('Ctrl+L')}</div>
          <svg class="t-links" viewBox="0 0 260 130"><path d="M62 65 C 90 65, 90 30, 112 30"/><path d="M62 65 C 90 65, 90 100, 112 100"/><path d="M172 30 C 190 30, 190 18, 202 18"/><path d="M172 30 C 190 30, 190 46, 202 46"/></svg>
          ${node(6, 54, fo('src', true), 'src', 'root')}${node(112, 19, fo('components', true), 'ui')}${node(112, 89, fi('index.ts'), 'index.ts')}${node(202, 7, fi('App.tsx'), 'App')}${node(202, 35, fi('Card.tsx'), 'Card')}</div></div>`,
    },
    {
      title: 'See changes live',
      text: 'When a file is added or edited, it lights up and gets a badge, and its folders get a dot so you can find it. Badges fade after a while (you can set how long in Settings). Next time you open the project, the Activity panel lists everything that changed while FolderMap was closed.',
      art: `<div class="t-pane wide">
        ${row(0, fo('src', true), 'src', '<i class="t-dot"></i>')}
        <div class="t-hl added">${row(1, fi('api.ts'), 'api.ts', '<span class="badge added">new · just now</span>')}</div>
        <div class="t-hl modified">${row(1, fi('helpers.py'), 'helpers.py', '<span class="badge modified">modified · 2m ago</span>')}</div>
        ${row(1, fi('styles.css'), 'styles.css')}
        <div class="t-legend"><span><i class="lg" style="background:var(--added)"></i>New</span><span><i class="lg" style="background:var(--modified)"></i>Modified</span><span><i class="lg" style="background:var(--deleted)"></i>Deleted</span><span class="t-git"><b>U</b> <b class="m">M</b> git status</span></div></div>`,
    },
    {
      title: 'Open and manage files',
      text: 'Double-click a file to open it in its default app: videos in your player, images in your viewer, code in your editor. Right-click anything for more: open with VS Code or another app, create files and folders, rename, copy paths or delete.',
      art: `<div class="t-menu-wrap"><div class="t-pane narrow">${row(0, fi('demo.mp4'), 'demo.mp4')}<div class="t-hl sel">${row(0, fi('index.html'), 'index.html')}</div>${row(0, fi('photo.png'), 'photo.png')}</div>
        <div class="t-menu"><div>Open with default app</div><div class="h">Open with</div><div>VS Code</div><div>Choose another app…</div><hr><div>New file…</div><div>New folder…</div><div>Rename… <kbd>F2</kbd></div><div>Delete <kbd>Del</kbd></div></div></div>`,
    },
    {
      title: 'Panels and shortcuts',
      text: 'The side panel stays out of the way until you need it. Select a file and press Space for its details and a preview. Almost everything has a shortcut, and F1 lists them all.',
      art: `<div class="t-keys">
        <span>Show or hide the side panel</span><span>${k('Ctrl+B')}</span>
        <span>Details and preview of the selected file</span><span>${k('Space')}</span>
        <span>Activity: what changed</span><span>${k('Ctrl+Shift+A')}</span>
        <span>Stats: file types and sizes</span><span>${k('Ctrl+Shift+I')}</span>
        <span>Search</span><span>${k('Ctrl+F')}</span>
        <span>All keyboard shortcuts</span><span>${k('F1')}</span></div>`,
    },
  ];
}
function showTour() {
  const steps = tourSteps();
  let i = 0;
  if (!S.settings.tourSeen) window.fm.saveSettings({ tourSeen: true }).then((s) => (S.settings = s));
  modal('', (box, close) => {
    box.classList.add('tour');
    const draw = () => {
      const st = steps[i], last = i === steps.length - 1;
      box.innerHTML = `<div class="t-art">${st.art}</div>
        <div class="t-body"><div class="t-step">Step ${i + 1} of ${steps.length}</div><h3>${st.title}</h3><p>${st.text}</p></div>
        <div class="t-foot"><div class="t-dots">${steps.map((_, j) => `<i class="${j === i ? 'on' : ''}" data-j="${j}"></i>`).join('')}</div>
          ${last ? '' : '<button class="btn ghost" id="tSkip">Skip</button>'}${i ? '<button class="btn" id="tBack">Back</button>' : ''}
          <button class="btn primary" id="tNext">${last ? 'Get started' : 'Next'}</button></div>`;
      box.querySelector('#tNext').onclick = () => (last ? finish() : go(i + 1));
      box.querySelector('#tBack')?.addEventListener('click', () => go(i - 1));
      box.querySelector('#tSkip')?.addEventListener('click', finish);
      box.querySelectorAll('.t-dots i').forEach((d) => (d.onclick = () => go(+d.dataset.j)));
      box.querySelector('#tNext').focus();
    };
    const go = (j) => { i = Math.max(0, Math.min(steps.length - 1, j)); draw(); };
    const onKey = (e) => {
      if ($('#modal').classList.contains('hidden')) return document.removeEventListener('keydown', onKey, true);
      if (e.key === 'ArrowRight') { e.preventDefault(); go(i + 1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(i - 1); }
    };
    const finish = () => { document.removeEventListener('keydown', onKey, true); close(); };
    if (S.tourKey) document.removeEventListener('keydown', S.tourKey, true);
    S.tourKey = onKey;
    document.addEventListener('keydown', onKey, true);
    draw();
  });
}

$('#btnKeys').onclick = showKeys;
$('#btnTour').onclick = (e) => { e.preventDefault(); showTour(); };
function updateStatus() {
  const live = $('#stLive');
  live.classList.toggle('off', !S.live);
  live.querySelector('b').textContent = S.live ? 'Watching live' : 'Not watching';
  const a = S.rootNode?.agg;
  $('#stCounts').innerHTML = a ? `${plural(a.files, 'file')} · ${plural(a.dirs, 'folder')} · ${fmtSize(a.size)}` : '';
  const changed = Object.keys(S.git.files).length;
  $('#stGit').innerHTML = S.git.repo ? `⎇ ${esc(S.git.branch)} · ${plural(changed, 'uncommitted change')}` : S.root ? 'Not a git repository' : '';
  $('#stLast').textContent = S.lastEventAt ? 'Last change: ' + ago(S.lastEventAt) : '';
}
// tick: refresh relative times and expire badges
setInterval(() => { if (S.rootNode) { invalidate(); if (currentTab() === 'activity') renderActivity(); } }, 15000);

// ------------------------------------------------------------------ keyboard
document.addEventListener('keydown', (e) => {
  const inInput = e.target.matches('input, textarea');
  const key = e.key.toLowerCase();
  if (!$('#modal').classList.contains('hidden')) { if (e.key === 'Escape' && !S.cloning) $('#modal').classList.add('hidden'); return; }
  if (e.ctrlKey && e.shiftKey && key === 'o') { e.preventDefault(); showClone(); return; }
  if (e.ctrlKey && !e.shiftKey && key === 'o') { e.preventDefault(); openFolder(); return; }
  if (e.ctrlKey && key === 'f') { e.preventDefault(); $('#search').focus(); $('#search').select(); return; }
  if (e.ctrlKey && key === 'b') { e.preventDefault(); setPanel(!panelOpen()); return; }
  if (e.ctrlKey && key === ',') { e.preventDefault(); $('#btnSettings').click(); return; }
  if (e.key === 'F1') { e.preventDefault(); showKeys(); return; }
  if (e.key === 'Escape') { hideMenus(); if (!inInput && window.innerWidth <= 1100) setPanel(false); }
  if (inInput || !S.rootNode) return;
  if (e.ctrlKey && key === '1') { e.preventDefault(); setView('tree'); return; }
  if (e.ctrlKey && key === '2') { e.preventDefault(); setView('map'); return; }
  if (e.ctrlKey && key === 'e') { e.preventDefault(); e.shiftKey ? collapseAll() : $('#btnExpand').click(); return; }
  if (e.ctrlKey && e.shiftKey && key === 'a') { e.preventDefault(); openTab('activity'); return; }
  if (e.ctrlKey && e.shiftKey && key === 'i') { e.preventDefault(); openTab('stats'); return; }
  if (e.ctrlKey && e.shiftKey && key === 's') { e.preventDefault(); exportMap(); return; }
  if (e.ctrlKey && key === 'l') { e.preventDefault(); setMapDir(mapDir() === 'v' ? 'h' : 'v'); return; }
  if (e.ctrlKey && key === '0') { e.preventDefault(); if (S.view === 'map') fitMap(); return; }
  if (e.ctrlKey && (key === '=' || key === '+')) { e.preventDefault(); if (S.view === 'map') $('#mapZoomIn').click(); return; }
  if (e.ctrlKey && key === '-') { e.preventDefault(); if (S.view === 'map') $('#mapZoomOut').click(); return; }
  if (e.key === 'F5') { e.preventDefault(); openProject(S.root); return; }
  const n = S.selected != null ? S.nodes.get(S.selected) : null;
  const idx = S.rows.findIndex((r) => r.n.r === S.selected);
  const move = (i) => { const r = S.rows[Math.max(0, Math.min(S.rows.length - 1, i))]; if (r) select(r.n.r, true); };
  switch (e.key) {
    case 'ArrowDown': e.preventDefault(); move(idx + 1); break;
    case 'ArrowUp': e.preventDefault(); move(idx - 1); break;
    case 'ArrowRight': e.preventDefault(); if (n?.t === 'd' && !S.expanded.has(n.r)) toggle(n.r, true); else move(idx + 1); break;
    case 'ArrowLeft': e.preventDefault(); if (n?.t === 'd' && S.expanded.has(n.r) && n.r !== '') toggle(n.r, false); else if (n?.parent) select(n.parent.r, true); break;
    case 'Home': e.preventDefault(); move(0); break;
    case 'End': e.preventDefault(); move(S.rows.length - 1); break;
    case 'PageDown': e.preventDefault(); move(idx + 20); break;
    case 'PageUp': e.preventDefault(); move(idx - 20); break;
    case ' ': e.preventDefault(); if (panelOpen() && currentTab() === 'details') setPanel(false); else openTab('details'); break;
    case 'Enter':
      if (!n) break;
      if (e.ctrlKey) { const code = S.apps.find((a) => a.id === 'vscode') || S.apps.find((a) => a.kind === 'code'); if (code) safe(() => window.fm.openWithApp(absOf(n.r), code.path)); }
      else if (n.t === 'f') openDefault(n); else toggle(n.r);
      break;
    case 'F2': if (n && n.r) renamePrompt(n); break;
    case 'Delete': if (n && n.r) deletePrompt(n); break;
    case 'c': if (e.ctrlKey && n) { const rel = e.shiftKey; safe(() => window.fm.copy(rel ? n.r || '.' : absOf(n.r)), 'Path copied'); } break;
    case 'n': case 'N':
      if (e.ctrlKey && n) { e.preventDefault(); const dir = n.t === 'd' && !n.ig ? n : n.parent || S.rootNode; createPrompt(dir, e.shiftKey); }
      break;
    case 'r': case 'R': if (e.ctrlKey && e.shiftKey && n) { e.preventDefault(); window.fm.reveal(absOf(n.r)); } break;
  }
});

// ------------------------------------------------------------------ open project, recent, drag & drop
async function openProject(p) {
  if (!p) return;
  $('#welcome').classList.add('hidden');
  $('#treeView').classList.add('hidden'); $('#mapView').classList.add('hidden');
  $('#loading').classList.remove('hidden');
  $('#loadingText').textContent = 'Reading files…';
  S.live = false; S.git = { repo: false, files: {}, branch: '' }; S.query = ''; $('#search').value = '';
  S.selected = '';
  const r = await safe(() => window.fm.openProject(p));
  if (!r) { $('#loading').classList.add('hidden'); if (!S.rootNode) $('#welcome').classList.remove('hidden'); else setView(S.view, true); return; }
  S.settings = await window.fm.getSettings();
  renderRecent();
}
async function openFolder() { const p = await window.fm.pickFolder(); if (p) openProject(p); }
$('#btnOpen').onclick = openFolder;
$('#btnOpen2').onclick = openFolder;

// ------------------------------------------------------------------ clone from GitHub
function repoNameFromUrl(u) {
  u = (u || '').trim().replace(/\/+$/, '');
  const ssh = u.match(/[:/]([\w.-]+)\/([\w.-]+?)(\.git)?$/);
  const gh = u.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)/i);
  const name = gh ? gh[2] : ssh ? ssh[2] : /^[\w.-]+\/[\w.-]+$/.test(u) ? u.split('/')[1] : '';
  return name.replace(/\.git$/i, '');
}
async function showClone(prefill = '') {
  if (S.cloning) return;
  const parent = await window.fm.cloneDefaultParent();
  modal(`<h3>Clone a repository from GitHub</h3>
    <div class="row-f"><label>Repository link (must be public)</label><input type="text" id="cUrl" placeholder="https://github.com/user/repo" value="${esc(prefill)}"></div>
    <div class="row-f"><label>Where should it go?</label><div class="path-row"><input type="text" id="cParent" value="${esc(parent)}"><button class="btn" id="cPick">Browse…</button></div></div>
    <div class="row-f"><label>Folder name</label><input type="text" id="cName" placeholder="Filled in from the link"></div>
    <div class="row-f inline"><input type="checkbox" id="cShallow"><label for="cShallow">Fast clone: latest version only, without the commit history (best for large projects)</label></div>
    <div class="row-f"><label>It will be cloned to:</label><div class="dest-preview" id="cDest">—</div></div>
    <div class="field-err" id="cErr"></div>
    <div class="clone-prog hidden" id="cProg"><div class="ph"><span id="cPhase">…</span><span class="d" id="cDetail"></span></div><div class="pbar indet" id="cBar"><i></i></div></div>
    <div class="btns"><button class="btn primary" id="cGo">Clone and open</button><button class="btn" id="cCancel">Cancel</button></div>`, (box, close) => {
    const $b = (s) => box.querySelector(s);
    let nameTouched = false;
    const upd = () => {
      if (!nameTouched) $b('#cName').value = repoNameFromUrl($b('#cUrl').value);
      const name = $b('#cName').value.trim(), par = $b('#cParent').value.trim().replace(/[\\/]+$/, '');
      $b('#cDest').textContent = name && par ? par + '\\' + name : '—';
      $b('#cErr').textContent = '';
    };
    $b('#cUrl').oninput = upd;
    $b('#cParent').oninput = upd;
    $b('#cName').oninput = () => { nameTouched = true; upd(); };
    $b('#cPick').onclick = async () => { const p = await window.fm.pickCloneParent($b('#cParent').value); if (p) { $b('#cParent').value = p; upd(); } };
    upd();
    $b('#cUrl').focus();
    const setBusy = (busy) => {
      S.cloning = busy;
      box.querySelectorAll('input, #cPick').forEach((el) => (el.disabled = busy));
      $b('#cGo').disabled = busy;
      $b('#cProg').classList.toggle('hidden', !busy);
      $b('#cCancel').textContent = busy ? 'Stop clone' : 'Cancel';
    };
    const off = window.fm.onCloneProgress((p) => {
      $b('#cPhase').textContent = p.phase + (p.pct != null ? ` ${p.pct}%` : '');
      $b('#cDetail').textContent = p.detail || '';
      $b('#cBar').classList.toggle('indet', p.pct == null);
      if (p.pct != null) $b('#cBar i').style.width = p.pct + '%';
    });
    const go = async () => {
      if (S.cloning) return;
      if (!$b('#cUrl').value.trim()) { $b('#cErr').textContent = 'Enter a repository link'; return; }
      setBusy(true);
      try {
        const r = await window.fm.cloneStart({ url: $b('#cUrl').value, parent: $b('#cParent').value.trim(), name: $b('#cName').value.trim(), shallow: $b('#cShallow').checked });
        S.cloning = false; off(); close();
        toast('Clone complete ✓', 'ok');
        openProject(r.dest);
      } catch (e) {
        setBusy(false);
        $b('#cErr').textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      }
    };
    $b('#cGo').onclick = go;
    box.querySelectorAll('input[type=text]').forEach((el) => (el.onkeydown = (e) => { if (e.key === 'Enter') go(); }));
    $b('#cCancel').onclick = () => { if (S.cloning) window.fm.cloneCancel(); else { off(); close(); } };
  });
}
$('#btnClone').onclick = () => showClone();
$('#btnClone2').onclick = () => showClone();
function recentHtml(withRemove) {
  const rec = S.settings?.recent || [];
  if (!rec.length) return '';
  return rec.map((p, i) => `<div class="rec" data-i="${i}"><img src="${S.icons.folder(p.split('\\').pop(), false, true)}"><span class="n">${esc(p.split('\\').pop())}</span><span class="p">${esc(p)}</span>${withRemove ? `<span class="x" data-x="${i}" title="Remove from list">✕</span>` : ''}</div>`).join('');
}
function renderRecent() {
  const wr = $('#welcomeRecent');
  const h = recentHtml(true);
  wr.innerHTML = h ? `<h3>Recent projects</h3>${h}` : '';
  wr.querySelectorAll('.rec').forEach((el) => (el.onclick = async (e) => {
    const rec = S.settings.recent;
    if (e.target.dataset.x != null) {
      e.stopPropagation();
      S.settings = await window.fm.saveSettings({ recent: rec.filter((_, i) => i !== +e.target.dataset.x) });
      return renderRecent();
    }
    openProject(rec[+el.dataset.i]);
  }));
}
$('#btnRecent').onclick = () => {
  const m = $('#recentMenu');
  const h = recentHtml(false);
  m.innerHTML = h || '<div class="mh">No recent projects yet</div>';
  m.querySelectorAll('.rec').forEach((el) => (el.onclick = () => { hideMenus(); openProject(S.settings.recent[+el.dataset.i]); }));
  m.classList.toggle('hidden');
};
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#dropOverlay').classList.remove('hidden'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropOverlay').classList.add('hidden'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; $('#dropOverlay').classList.add('hidden');
  const f = e.dataTransfer.files[0];
  if (f) return openProject(window.fm.pathForFile(f));
  const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
  if (/github\.com\/[\w.-]+\/[\w.-]+/i.test(text || '')) showClone(text.trim());
});

// ------------------------------------------------------------------ settings
$('#btnSettings').onclick = async () => {
  const s = (S.settings = await window.fm.getSettings());
  const detected = (S.apps = await window.fm.detectApps());
  const appsList = (list) => list.map((a, i) => `<div class="app-item"><b>${esc(a.name)}</b><span class="p">${esc(a.path)}</span>${a.rm ? `<button class="btn small" data-rm="${i}">✕</button>` : ''}</div>`).join('');
  let custom = [...s.customApps];
  modal(`<h3>Settings</h3>
    <div class="row-f"><label>How many minutes the "new / modified" badge stays on a file</label><input type="number" id="sBadge" min="1" max="1440" value="${s.badgeMinutes}"></div>
    <div class="row-f inline"><input type="checkbox" id="sReveal" ${s.autoReveal ? 'checked' : ''}><label for="sReveal">Expand folders automatically to reveal new files</label></div>
    <div class="row-f inline"><input type="checkbox" id="sSince" ${s.showSinceLast ? 'checked' : ''}><label for="sSince">When opening a project, show what changed since last time</label></div>
    <div class="row-f inline"><input type="checkbox" id="sUpdate" ${s.autoUpdate !== false ? 'checked' : ''}><label for="sUpdate">Check for updates when FolderMap starts</label><button class="btn small" id="sCheck" style="margin-left:auto">Check now</button></div>
    <div class="row-f"><label>Ignored folders and files (one name per line). They appear dimmed, without their contents.</label><textarea id="sIgnore" rows="5">${esc(s.ignore.join('\n'))}</textarea></div>
    <div class="sec-title">Apps found on this computer</div>${appsList(detected.filter((a) => a.kind !== 'custom')) || '<div class="note">No known apps found</div>'}
    <div class="sec-title">Your apps (shown in the "Open with" menu)</div><div id="customList"></div>
    <button class="btn small" id="addApp">+ Add app</button>
    <div class="note" style="margin-top:14px">FolderMap ${esc(await window.fm.appVersion())}</div>
    <div class="btns"><button class="btn primary" id="sSave">Save</button><button class="btn" id="sCancel">Cancel</button></div>`, (box, close) => {
    box.querySelector('#sCheck').onclick = () => { S.update.manual = true; S.update.dismissed = null; window.fm.updateCheck(); };
    const drawCustom = () => {
      box.querySelector('#customList').innerHTML = appsList(custom.map((c) => ({ ...c, rm: true }))) || '<div class="note">None yet. Add any app you like, Photoshop or another editor for example.</div>';
      box.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => { custom.splice(+b.dataset.rm, 1); drawCustom(); }));
    };
    drawCustom();
    box.querySelector('#addApp').onclick = async () => {
      const p = await window.fm.pickExe(); if (!p) return;
      const name = p.split('\\').pop().replace(/\.(exe|bat|cmd|lnk)$/i, '');
      custom.push({ name, path: p }); drawCustom();
    };
    box.querySelector('#sCancel').onclick = close;
    box.querySelector('#sSave').onclick = async () => {
      const ignore = box.querySelector('#sIgnore').value.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
      const ignoreChanged = ignore.join('|') !== s.ignore.join('|');
      S.settings = await window.fm.saveSettings({
        badgeMinutes: Math.max(1, +box.querySelector('#sBadge').value || 10),
        autoReveal: box.querySelector('#sReveal').checked,
        showSinceLast: box.querySelector('#sSince').checked,
        autoUpdate: box.querySelector('#sUpdate').checked,
        ignore, customApps: custom,
      });
      S.apps = await window.fm.detectApps();
      close();
      toast('Settings saved', 'ok');
      if (ignoreChanged && S.root) openProject(S.root);
      invalidate();
    };
  });
};

// ------------------------------------------------------------------ boot
(async function boot() {
  S.icons = new IconResolver(await window.fm.iconManifest());
  S.settings = await window.fm.getSettings();
  S.view = S.settings.view || 'tree';
  $('#mapDir').textContent = mapDir() === 'v' ? '⇄' : '⇅';
  if (S.settings.sideWidth) document.documentElement.style.setProperty('--side-w', S.settings.sideWidth + 'px');
  if (S.settings.sidePanel) setPanel(true, false);
  S.apps = await window.fm.detectApps();
  setView(S.view, true);
  renderRecent();
  showDetails();
  window.fm.onInit(onInit);
  window.fm.onEvents(onEvents);
  window.fm.onProgress((n) => { $('#loadingText').textContent = `Reading files… ${n.toLocaleString()}`; });
  window.fm.onGit((g) => { S.git = g; invalidate(); if (currentTab() === 'details') showDetails(); });
  window.fm.onSinceLast((s) => { S.since = s; if (s.added.length + s.removed.length + s.modified.length) S.unseen += 1; renderActivity(); });
  const start = await window.fm.startupPath();
  if (start) openProject(start);
  if (!S.settings.tourSeen) showTour();
})();
