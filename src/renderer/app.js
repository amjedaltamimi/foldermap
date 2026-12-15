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
  if (s < 8) return 'هلّق';
  if (s < 60) return `قبل ${Math.floor(s)} ث`;
  if (s < 3600) return `قبل ${Math.floor(s / 60)} د`;
  if (s < 86400) return `قبل ${Math.floor(s / 3600)} س`;
  return new Date(t).toLocaleDateString('ar');
}
const fmtDate = (t) => (t ? `<bdi dir="ltr">${new Date(t).toLocaleString('en-GB')}</bdi>` : '—');
const bsz = (b) => `<bdi dir="ltr">${fmtSize(b)}</bdi>`; // keeps "3.2 KB" readable inside Arabic text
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
  if (!S.root) { el.innerHTML = '<div class="empty">افتح مشروع عشان تشوف النشاط</div>'; return; }
  const kText = { added: 'انضاف', modified: 'تعدّل', deleted: 'انحذف' };
  let h = `<div class="act-tools"><b>التغييرات الحيّة</b><span class="spacer"></span><button class="btn small" id="actClear">مسح</button></div>`;
  if (S.since) {
    const s = S.since;
    const tot = s.added.length + s.removed.length + s.modified.length;
    h += `<div class="since"><h4>منذ آخر مرة فتحت المشروع <span class="at" style="color:var(--faint);font-weight:400">(${ago(s.at)})</span></h4>`;
    if (!tot) h += `<div class="note" style="padding:4px;text-align:right">ما في ولا تغيير 👌</div>`;
    else {
      h += `<div class="chips"><span class="chip added">+${s.added.length} جديد</span><span class="chip modified">~${s.modified.length} معدّل</span><span class="chip deleted">−${s.removed.length} محذوف</span></div>`;
      const items = [...s.added.map((x) => ({ ...x, k: 'added' })), ...s.modified.map((x) => ({ ...x, k: 'modified' })), ...s.removed.map((x) => ({ ...x, k: 'deleted' }))].slice(0, 60);
      h += items.map((a) => actRow(a, kText[a.k], '')).join('');
    }
    h += `</div>`;
  }
  if (!S.activity.length) h += `<div class="empty">لسا ما صار ولا تغيير…<br>أي ملف بينضاف أو بيتعدّل أو بينحذف رح يبيّن هون لحظتها.</div>`;
  else h += S.activity.map((a) => actRow(a, kText[a.k] + (a.extra ? ` (+${a.extra} جوّاه)` : '') + (a.n > 1 ? ` ×${a.n}` : ''), ago(a.at))).join('');
  el.innerHTML = h;
  $('#actClear')?.addEventListener('click', () => { S.activity = []; S.since = null; renderActivity(); });
  el.querySelectorAll('.act').forEach((row) => row.addEventListener('click', () => {
    const r = row.dataset.r;
    if (S.nodes.has(r)) { revealPath(parentRel(r)); select(r, true); }
    else toast('العنصر هاد مش موجود هلّق');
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
    const badge = b ? `<span class="badge ${b.k}">${{ added: 'جديد', modified: 'تعدّل', deleted: 'انحذف' }[b.k]} · ${ago(b.at)}</span>` : '';
    const fresh = isDir && !open && n.agg.fresh ? `<span class="fresh" title="عناصر جديدة/معدّلة جوّا">${n.agg.fresh}</span>` : '';
    const g = S.git.files[n.r];
    const gitEl = g ? `<span class="git g-${g}" title="git">${g}</span>` : isDir && n.agg.gitDirty ? `<span class="gitdot" title="فيه تغييرات git جوّا"></span>` : '<span class="git"></span>';
    const meta = n.ig ? 'مُتجاهَل' : isDir ? `<bdi>${n.agg.files}</bdi> ملف · ${bsz(n.agg.size)}` : bsz(n.s);
    html += `<div class="${cls}" data-i="${i}" style="top:${i * ROW_H}px;padding-left:${depth * 18 + 8}px" title="${esc(n.r || S.root)}">${guides}` +
      `<span class="twisty ${open ? 'open' : ''}">${isDir && !n.ig ? '▶' : ''}</span><img class="ic" src="${iconFor(n)}" draggable="false">` +
      `<span class="name">${name}</span>${badge}${fresh}<span class="meta" dir="rtl">${meta}</span>${gitEl}</div>`;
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
    const badge = b ? `<span class="badge ${b.k}">${{ added: 'جديد', modified: 'تعدّل', deleted: 'انحذف' }[b.k]}</span>` : '';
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
  $('#mapDir').title = (d === 'v' ? 'خليها من اليسار لليمين' : 'خليها من فوق لتحت') + ' (Ctrl+L)';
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
  invalidate();
}
function expandAll(rel = '') {
  const n = S.nodes.get(rel); if (!n) return;
  let count = 0;
  const walk = (x) => { if (x.t !== 'd' || x.ig) return; S.expanded.add(x.r); count++; x.kids.forEach(walk); };
  walk(n);
  if (count > 3000) toast(`فتحت ${count} مجلد — ممكن يصير بطيء شوي`);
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
    add('فتح بالبرنامج الافتراضي', () => openDefault(n), { k: 'Enter', icon: iconFor(n) });
    const apps = appsFor(n);
    if (apps.length) { sep(); items.push({ head: 'فتح باستخدام' }); apps.forEach((a) => add(a.name, () => safe(() => window.fm.openWithApp(abs, a.path)), { icon: appIcon(a) })); }
    add('اختيار برنامج آخر…', () => safe(() => window.fm.openWithDialog(abs)));
  } else {
    if (!n.ig) add(S.expanded.has(n.r) ? 'طي' : 'فتح المجلد', () => toggle(n.r), { icon: iconFor(n) });
    if (!n.ig) add('فتح كل اللي جوّاه', () => expandAll(n.r));
    const apps = appsFor(n);
    if (apps.length) { sep(); apps.forEach((a) => add('فتح المجلد بـ ' + a.name, () => safe(() => window.fm.openWithApp(abs, a.path)), { icon: appIcon(a) })); }
    add('فتح في مستكشف الملفات', () => safe(() => window.fm.openDefault(abs)), { icon: S.icons.url('folder') });
  }
  sep();
  if (n.t === 'f') add('إظهار في مستكشف الملفات', () => window.fm.reveal(abs));
  add('فتح Terminal هون', () => safe(() => window.fm.openTerminal(dir)), { icon: S.icons.url('console') });
  if (n.t === 'd' && !n.ig) {
    sep();
    add('ملف جديد…', () => createPrompt(n, false));
    add('مجلد جديد…', () => createPrompt(n, true));
  }
  sep();
  add('نسخ المسار الكامل', () => safe(() => window.fm.copy(abs), 'انتسخ المسار'));
  add('نسخ المسار النسبي', () => safe(() => window.fm.copy(n.r || '.'), 'انتسخ المسار'));
  add('نسخ الاسم', () => safe(() => window.fm.copy(n.name), 'انتسخ الاسم'));
  if (n.r !== '') {
    sep();
    add('إعادة تسمية…', () => renamePrompt(n), { k: 'F2' });
    add('حذف (لسلة المحذوفات)', () => deletePrompt(n), { k: 'Del', danger: true });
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
  $('#modalBox').innerHTML = html;
  $('#modal').classList.remove('hidden');
  const close = () => $('#modal').classList.add('hidden');
  onMount?.($('#modalBox'), close);
  return close;
}
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal' && !S.cloning) $('#modal').classList.add('hidden'); });
function prompt2(title, value, okLabel, onOk, selectUntilDot) {
  modal(`<h3>${esc(title)}</h3><input type="text" id="pIn" dir="ltr" value="${esc(value)}"><div class="btns"><button class="btn primary" id="pOk">${okLabel}</button><button class="btn" id="pCancel">إلغاء</button></div>`, (box, close) => {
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
  prompt2('إعادة تسمية', n.name, 'تسمية', (v) => v !== n.name && safe(async () => {
    await window.fm.rename(absOf(n.r), v);
    const nr = (parentRel(n.r) ? parentRel(n.r) + '/' : '') + v;
    pendingSelect = nr;
  }), n.t === 'f');
}
function createPrompt(n, isDir) {
  prompt2(isDir ? 'مجلد جديد داخل ' + n.name : 'ملف جديد داخل ' + n.name, '', 'إنشاء', (v) => safe(async () => {
    await window.fm.create(absOf(n.r), v, isDir);
    S.expanded.add(n.r);
    pendingSelect = (n.r ? n.r + '/' : '') + v;
  }));
}
function deletePrompt(n) {
  const what = n.t === 'd' ? `المجلد "${n.name}" وكل اللي جوّاه (${n.agg?.files ?? 0} ملف)` : `الملف "${n.name}"`;
  modal(`<h3>حذف</h3><p>متأكد بدك تنقل ${esc(what)} لسلة المحذوفات؟</p><p class="note" style="text-align:right">بتقدر ترجعه من سلة المحذوفات.</p><div class="btns"><button class="btn danger" id="dOk">نقل للسلة</button><button class="btn" id="dCancel">إلغاء</button></div>`, (box, close) => {
    box.querySelector('#dOk').focus();
    box.querySelector('#dOk').onclick = () => { close(); safe(() => window.fm.trash(absOf(n.r)), 'انتقل لسلة المحذوفات'); };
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
  if (!S.root) { el.innerHTML = `<div class="empty">افتح مشروع، واختار أي ملف عشان تشوف تفاصيله ومعاينة إله.</div>`; return; }
  if (!n) { el.innerHTML = `<div class="empty">اختار ملف أو مجلد من الشجرة</div>`; return; }
  const token = ++detailsToken;
  const abs = absOf(n.r);
  const b = activeBadge(n);
  const g = S.git.files[n.r];
  const gitText = { M: 'معدّل', U: 'جديد (مش متتبَّع)', A: 'مضاف', D: 'محذوف', R: 'منقول', C: 'تعارض' }[g];
  let h = `<div class="d-head"><img src="${iconFor(n)}"><div class="t"><div class="n">${esc(n.name)}</div><div class="p">${esc(abs)}</div></div></div>`;
  h += `<div class="actions">`;
  if (n.t === 'f') h += `<button class="btn primary small" data-a="open">فتح</button>`;
  const apps = appsFor(n).slice(0, 3);
  apps.forEach((a, i) => (h += `<button class="btn small" data-a="app${i}">${esc(a.name)}</button>`));
  h += `${n.t === 'f' ? '<button class="btn small" data-a="with">فتح باستخدام…</button>' : '<button class="btn small" data-a="open">المستكشف</button>'}<button class="btn small" data-a="reveal">إظهار</button><button class="btn small" data-a="copy">نسخ المسار</button></div>`;
  h += `<div class="kv" id="kv"><span class="k">النوع</span><span class="v">${n.t === 'd' ? 'مجلد' : (extOf(n.name) || 'ملف').toUpperCase()}</span>`;
  if (n.t === 'd') h += `<span class="k">المحتوى</span><span class="v"><bdi>${n.agg?.files ?? 0}</bdi> ملف · <bdi>${n.agg?.dirs ?? 0}</bdi> مجلد</span><span class="k">الحجم الكلي</span><span class="v">${bsz(n.agg?.size ?? 0)}</span>`;
  else h += `<span class="k">الحجم</span><span class="v">${bsz(n.s)}</span>`;
  if (b) h += `<span class="k">الحالة</span><span class="v"><span class="badge ${b.k}">${{ added: 'جديد', modified: 'تعدّل', deleted: 'انحذف' }[b.k]} · ${ago(b.at)}</span></span>`;
  if (gitText) h += `<span class="k">Git</span><span class="v"><span class="git g-${g}">${g}</span> ${gitText}</span>`;
  h += `</div><div id="pv"></div>`;
  el.innerHTML = h;
  el.querySelectorAll('[data-a]').forEach((btn) => (btn.onclick = () => {
    const a = btn.dataset.a;
    if (a === 'open') safe(() => window.fm.openDefault(abs));
    else if (a === 'with') safe(() => window.fm.openWithDialog(abs));
    else if (a === 'reveal') window.fm.reveal(abs);
    else if (a === 'copy') safe(() => window.fm.copy(abs), 'انتسخ المسار');
    else if (a.startsWith('app')) safe(() => window.fm.openWithApp(abs, apps[+a.slice(3)].path));
  }));
  if (n.ig || (b && b.k === 'deleted')) return;

  if (n.t === 'd') { $('#pv').innerHTML = folderBreakdown(n); return; }
  const info = await window.fm.preview(abs).catch(() => null);
  if (token !== detailsToken || !info) return;
  const kv = $('#kv');
  kv.insertAdjacentHTML('beforeend', `<span class="k">آخر تعديل</span><span class="v">${fmtDate(info.mtime)}</span><span class="k">تاريخ الإنشاء</span><span class="v">${fmtDate(info.ctime)}</span>` +
    (info.lines != null ? `<span class="k">عدد الأسطر</span><span class="v">${info.lines.toLocaleString()}</span>` : ''));
  const url = 'file:///' + abs.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:') + '?v=' + Math.round(info.mtime);
  let pv = '';
  if (info.kind === 'image') pv = `<div class="preview"><img src="${url}"></div>`;
  else if (info.kind === 'video') pv = `<div class="preview"><video src="${url}" controls preload="metadata"></video></div>`;
  else if (info.kind === 'audio') pv = `<div class="preview" style="padding:10px"><audio src="${url}" controls></audio></div>`;
  else if (info.kind === 'pdf') pv = `<div class="preview"><iframe src="${url}"></iframe></div>`;
  else if (info.kind === 'text') {
    const lines = info.text.split('\n').slice(0, 1500);
    pv = `<div class="preview"><pre class="code">${lines.map((l) => `<span>${esc(l) || ' '}</span>`).join('')}</pre></div>${info.truncated || info.text.split('\n').length > 1500 ? '<div class="note">المعاينة مقصوصة — افتح الملف عشان تشوف كلّه</div>' : ''}`;
  } else pv = `<div class="note">ما في معاينة لهالنوع من الملفات — دبل كليك عشان تفتحه</div>`;
  $('#pv').innerHTML = `<div class="sec-title">معاينة</div>` + pv;
}
function folderBreakdown(n) {
  const byExt = new Map();
  const walk = (x) => { for (const k of x.kids) { if (k.t === 'd') walk(k); else { const e = extOf(k.name) || '(بدون)'; const o = byExt.get(e) || { c: 0, s: 0, name: k.name }; o.c++; o.s += k.s; byExt.set(e, o); } } };
  walk(n);
  const arr = [...byExt.entries()].sort((a, b) => b[1].c - a[1].c).slice(0, 14);
  if (!arr.length) return '<div class="note">المجلد فاضي</div>';
  const max = arr[0][1].c;
  return `<div class="sec-title">أنواع الملفات جوّا</div>` + arr.map(([e, o]) =>
    `<div class="ext-row"><img src="${S.icons.file(o.name)}"><span>.${esc(e)}</span><span class="bar"><i style="width:${(o.c / max) * 100}%"></i></span><span class="c">${o.c}</span><span class="s">${fmtSize(o.s)}</span></div>`).join('');
}

// ------------------------------------------------------------------ stats
function renderStats() {
  const el = $('#tab-stats');
  if (!S.rootNode) { el.innerHTML = '<div class="empty">افتح مشروع عشان تشوف الإحصائيات</div>'; return; }
  const a = S.rootNode.agg || { files: 0, dirs: 0, size: 0 };
  const files = [];
  for (const n of S.nodes.values()) if (n.t === 'f' && !(n.badge && n.badge.k === 'deleted')) files.push(n);
  const largest = [...files].sort((x, y) => y.s - x.s).slice(0, 10);
  const recent = [...files].sort((x, y) => y.m - x.m).slice(0, 10);
  let h = `<div class="cards"><div class="card"><b>${a.files.toLocaleString()}</b><span>ملف</span></div><div class="card"><b>${a.dirs.toLocaleString()}</b><span>مجلد</span></div><div class="card"><b>${fmtSize(a.size)}</b><span>الحجم</span></div></div>`;
  h += folderBreakdown(S.rootNode).replace('أنواع الملفات جوّا', 'أنواع الملفات');
  const list = (title, arr, val) => `<div class="sec-title">${title}</div>` + arr.map((n) => `<div class="act" data-r="${esc(n.r)}"><img src="${S.icons.file(n.name)}"><span class="ap">${esc(n.r)}</span><span class="at">${val(n)}</span></div>`).join('');
  h += list('آخر الملفات اللي تعدّلت', recent, (n) => ago(n.m));
  h += list('أكبر الملفات', largest, (n) => fmtSize(n.s));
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
  const mv = (ev) => { const w = Math.max(260, Math.min(innerWidth * 0.6, startW + (ev.clientX - startX))); document.documentElement.style.setProperty('--side-w', w + 'px'); };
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
  ['فتح مجلد', 'Ctrl+O'], ['استنساخ من GitHub', 'Ctrl+Shift+O'], ['بحث', 'Ctrl+F'], ['إظهار/إخفاء اللوحة الجانبية', 'Ctrl+B'], ['تفاصيل العنصر المحدد', 'Space'],
  ['لوحة النشاط', 'Ctrl+Shift+A'], ['الإحصائيات', 'Ctrl+Shift+I'], ['عرض الشجرة / الخريطة', 'Ctrl+1 / Ctrl+2'], ['اتجاه الخريطة (يسار→يمين / فوق→تحت)', 'Ctrl+L'],
  ['فتح الكل / طي الكل', 'Ctrl+E / Ctrl+Shift+E'], ['تنقّل بالعناصر', '↑ ↓ ← →'], ['أول / آخر عنصر', 'Home / End'],
  ['فتح الملف / المجلد', 'Enter'], ['فتح بـ VS Code', 'Ctrl+Enter'], ['إظهار في المستكشف', 'Ctrl+Shift+R'],
  ['إعادة تسمية', 'F2'], ['حذف لسلة المحذوفات', 'Delete'], ['نسخ المسار الكامل / النسبي', 'Ctrl+C / Ctrl+Shift+C'],
  ['ملف جديد / مجلد جديد', 'Ctrl+N / Ctrl+Shift+N'], ['ملاءمة / تكبير / تصغير الخريطة', 'Ctrl+0 / Ctrl+= / Ctrl+-'],
  ['تحديث المشروع', 'F5'], ['ملء الشاشة', 'F11'], ['الإعدادات', 'Ctrl+,'], ['هالقائمة', 'F1'],
];
function showKeys() {
  modal(`<h3>اختصارات لوحة المفاتيح</h3><div class="keys">${SHORTCUTS.map(([a, k]) => `<span>${a}</span><span>${k.split(' / ').map((x) => `<kbd>${esc(x)}</kbd>`).join(' / ')}</span>`).join('')}</div><div class="btns"><button class="btn" id="kClose">تمام</button></div>`,
    (box, close) => (box.querySelector('#kClose').onclick = close));
}
$('#btnKeys').onclick = showKeys;
function updateStatus() {
  const live = $('#stLive');
  live.classList.toggle('off', !S.live);
  live.querySelector('b').textContent = S.live ? 'مراقبة مباشرة' : 'غير مراقَب';
  const a = S.rootNode?.agg;
  $('#stCounts').innerHTML = a ? `<bdi>${a.files.toLocaleString()}</bdi> ملف · <bdi>${a.dirs.toLocaleString()}</bdi> مجلد · ${bsz(a.size)}` : '';
  const changed = Object.keys(S.git.files).length;
  $('#stGit').innerHTML = S.git.repo ? `<bdi dir="ltr">⎇ ${esc(S.git.branch)}</bdi> · <bdi>${changed}</bdi> تغيير مش متسجّل بـ git` : S.root ? 'مش مستودع git' : '';
  $('#stLast').textContent = S.lastEventAt ? 'آخر تغيير: ' + ago(S.lastEventAt) : '';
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
    case 'c': if (e.ctrlKey && n) { const rel = e.shiftKey; safe(() => window.fm.copy(rel ? n.r || '.' : absOf(n.r)), 'انتسخ المسار'); } break;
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
  $('#loadingText').textContent = 'بقرأ الملفات…';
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
  modal(`<h3>استنساخ مستودع من GitHub</h3>
    <div class="row-f"><label>رابط المستودع (لازم يكون public)</label><input type="text" id="cUrl" dir="ltr" placeholder="https://github.com/user/repo" value="${esc(prefill)}"></div>
    <div class="row-f"><label>وين بدك تحطه؟</label><div class="path-row"><input type="text" id="cParent" dir="ltr" value="${esc(parent)}"><button class="btn" id="cPick">اختيار…</button></div></div>
    <div class="row-f"><label>اسم المجلد</label><input type="text" id="cName" dir="ltr" placeholder="بيتعبّى لحاله من الرابط"></div>
    <div class="row-f inline"><input type="checkbox" id="cShallow"><label for="cShallow">نسخة سريعة: آخر نسخة من الكود بس، بدون تاريخ الـcommits (أنسب للمشاريع الكبيرة)</label></div>
    <div class="row-f"><label>رح ينحط هون:</label><div class="dest-preview" id="cDest">—</div></div>
    <div class="field-err" id="cErr"></div>
    <div class="clone-prog hidden" id="cProg"><div class="ph"><span id="cPhase">…</span><span class="d" id="cDetail"></span></div><div class="pbar indet" id="cBar"><i></i></div></div>
    <div class="btns"><button class="btn primary" id="cGo">استنساخ وفتح</button><button class="btn" id="cCancel">إلغاء</button></div>`, (box, close) => {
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
      $b('#cCancel').textContent = busy ? 'إيقاف الاستنساخ' : 'إلغاء';
    };
    const off = window.fm.onCloneProgress((p) => {
      $b('#cPhase').textContent = p.phase + (p.pct != null ? ` ${p.pct}%` : '');
      $b('#cDetail').textContent = p.detail || '';
      $b('#cBar').classList.toggle('indet', p.pct == null);
      if (p.pct != null) $b('#cBar i').style.width = p.pct + '%';
    });
    const go = async () => {
      if (S.cloning) return;
      if (!$b('#cUrl').value.trim()) { $b('#cErr').textContent = 'حط رابط المستودع'; return; }
      setBusy(true);
      try {
        const r = await window.fm.cloneStart({ url: $b('#cUrl').value, parent: $b('#cParent').value.trim(), name: $b('#cName').value.trim(), shallow: $b('#cShallow').checked });
        S.cloning = false; off(); close();
        toast('خلص الاستنساخ ✓', 'ok');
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
  return rec.map((p, i) => `<div class="rec" data-i="${i}"><img src="${S.icons.folder(p.split('\\').pop(), false, true)}"><span class="n">${esc(p.split('\\').pop())}</span><span class="p">${esc(p)}</span>${withRemove ? `<span class="x" data-x="${i}" title="شيلها من القائمة">✕</span>` : ''}</div>`).join('');
}
function renderRecent() {
  const wr = $('#welcomeRecent');
  const h = recentHtml(true);
  wr.innerHTML = h ? `<h3>المشاريع الأخيرة</h3>${h}` : '';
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
  m.innerHTML = h || '<div class="mh">ما في مشاريع لسا</div>';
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
  modal(`<h3>الإعدادات</h3>
    <div class="row-f"><label>كم دقيقة تضل علامة "جديد / تعدّل" ظاهرة على الملف؟</label><input type="number" id="sBadge" min="1" max="1440" value="${s.badgeMinutes}"></div>
    <div class="row-f inline"><input type="checkbox" id="sReveal" ${s.autoReveal ? 'checked' : ''}><label for="sReveal">افتح المجلدات تلقائياً عشان تفرجيني الملفات الجديدة</label></div>
    <div class="row-f inline"><input type="checkbox" id="sSince" ${s.showSinceLast ? 'checked' : ''}><label for="sSince">لما أفتح مشروع، فرجيني شو تغيّر من آخر مرة</label></div>
    <div class="row-f"><label>مجلدات/ملفات بتنتجاهل (اسم بكل سطر) — بتبيّن باهتة بدون محتوى</label><textarea id="sIgnore" rows="5" dir="ltr">${esc(s.ignore.join('\n'))}</textarea></div>
    <div class="sec-title">البرامج اللي لقيتها على جهازك</div>${appsList(detected.filter((a) => a.kind !== 'custom')) || '<div class="note">ما لقيت ولا برنامج معروف</div>'}
    <div class="sec-title">برامجك الخاصة (بتبيّن بقائمة "فتح باستخدام")</div><div id="customList"></div>
    <button class="btn small" id="addApp">+ إضافة برنامج</button>
    <div class="btns"><button class="btn primary" id="sSave">حفظ</button><button class="btn" id="sCancel">إلغاء</button></div>`, (box, close) => {
    const drawCustom = () => {
      box.querySelector('#customList').innerHTML = appsList(custom.map((c) => ({ ...c, rm: true }))) || '<div class="note">ولا برنامج — ضيف مثلاً VLC أو أي إديتور بتحبه</div>';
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
        ignore, customApps: custom,
      });
      S.apps = await window.fm.detectApps();
      close();
      toast('انحفظت الإعدادات', 'ok');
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
  window.fm.onProgress((n) => { $('#loadingText').textContent = `بقرأ الملفات… ${n.toLocaleString()}`; });
  window.fm.onGit((g) => { S.git = g; invalidate(); if (currentTab() === 'details') showDetails(); });
  window.fm.onSinceLast((s) => { S.since = s; if (s.added.length + s.removed.length + s.modified.length) S.unseen += 1; renderActivity(); });
  const start = await window.fm.startupPath();
  if (start) openProject(start);
})();
