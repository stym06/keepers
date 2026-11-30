// Keepers — app controller: folder opening, library state, sidebar, tray, likes, export.
import { walkHandle, walkFileList, buildItems } from './lib/scan.js';
import { indexItems } from './lib/media.js';
import { kv, likes as likesDb } from './lib/db.js';
import { planExport, runExport, MANIFEST_NAME } from './lib/exporter.js';
import { Grid } from './ui/grid.js';
import { Viewer, localStorageGet, localStorageSet } from './ui/viewer.js';
import { h, $, fill, icon, formatBytes, formatDay, dayKey, plural } from './ui/util.js';

const ALBUM = 'Sorted photos and videos';
const canPickDirs = 'showDirectoryPicker' in window;

const state = {
  root: null, // FileSystemDirectoryHandle (null when opened via <input webkitdirectory>)
  rootName: '',
  items: [],
  byId: new Map(),
  likes: new Map(), // like key -> record
  friends: [],
  scope: 'all', // 'all' | 'liked' | 'friend:<id>' | 'dir:<path>'
  type: 'all',
  group: localStorageGet('keepers.group') || 'date',
  order: localStorageGet('keepers.order') || 'desc',
  q: '',
  list: [],
  selection: new Set(),
  lastSelected: null,
  staleList: false,
};

// ------------------------------------------------------------------ screens

function showScreen(name) {
  for (const id of ['welcome', 'indexing', 'app']) $(`#${id}`).hidden = id !== name;
}

function setProgress(title, frac, sub) {
  $('#index-title').textContent = title;
  $('#index-bar').style.width = frac == null ? '100%' : `${Math.round(frac * 100)}%`;
  $('#index-bar').classList.toggle('indeterminate', frac == null);
  $('#index-sub').textContent = sub || ' ';
}

// ------------------------------------------------------------------ opening

async function chooseFolder() {
  if (!canPickDirs) return $('#fallback-input').click();
  let handle;
  try {
    handle = await window.showDirectoryPicker({ id: 'keepers-library', mode: 'read', startIn: 'pictures' });
  } catch (err) {
    if (err.name !== 'AbortError') toast(err.message);
    return;
  }
  await openHandle(handle);
}

async function openHandle(handle) {
  kv.set('lastRoot', handle).catch(() => {});
  showScreen('indexing');
  setProgress(`Looking through “${handle.name}”…`, null);
  try {
    const files = await walkHandle(handle, (n, d) => setProgress(`Looking through “${handle.name}”…`, null, `${plural(n, 'file')} found in ${plural(d + 1, 'folder')}`));
    await loadLibrary(files, handle.name, handle);
  } catch (err) {
    console.error(err);
    showScreen('welcome');
    toast(`Couldn’t open that folder: ${err.message}`);
  }
}

async function openFileList(fileList) {
  const first = fileList[0];
  const rootName = first?.webkitRelativePath?.split('/')[0] || 'Folder';
  showScreen('indexing');
  await loadLibrary(walkFileList(fileList), rootName, null);
}

async function loadLibrary(files, rootName, handle) {
  state.root = handle;
  state.rootName = rootName;
  const items = buildItems(files, rootName);
  if (!items.length) {
    showScreen('welcome');
    toast(`No JPG, ARW or MP4 files found in “${rootName}”.`);
    return;
  }
  const t0 = performance.now();
  await indexItems(items, (done, total) => {
    if (done % 25 === 0 || done === total)
      setProgress(`Reading ${plural(total, 'item')}…`, done / total, `${done.toLocaleString()} of ${total.toLocaleString()}  ·  dates, sizes and camera details`);
  });
  console.info(`[keepers] indexed ${items.length} items in ${Math.round(performance.now() - t0)} ms`);
  state.items = items;
  state.byId = new Map(items.map((it) => [it.id, it]));
  state.selection.clear();
  state.scope = 'all';
  state.q = '';
  $('#search').value = '';
  document.title = `${rootName} — Keepers`;
  showScreen('app');
  renderAll();
}

// ------------------------------------------------------------------ likes

const isLiked = (item) => state.likes.has(item.key);

function itemRecord(item) {
  const m = item.meta || {};
  return {
    key: item.key,
    root: state.rootName,
    id: item.id,
    kind: item.kind,
    dir: item.dir,
    name: item.name,
    files: item.files.map((f) => ({ name: f.name, path: f.path, size: f.size })),
    date: item.date,
    width: item.width,
    height: item.height,
    camera: [m.make, m.model].filter(Boolean).join(' ') || null,
  };
}

/** Set liked state for many items. Returns the new state. Persists to IndexedDB. */
function setLiked(items, liked, { silent = false } = {}) {
  const changed = items.filter((it) => isLiked(it) !== liked);
  if (!changed.length) return liked;
  if (liked) {
    const recs = changed.map((item) => ({ ...itemRecord(item), likedAt: Date.now() }));
    for (const r of recs) state.likes.set(r.key, r);
    likesDb.putMany(recs).catch((e) => toast(`Couldn’t save: ${e.message}`));
  } else {
    for (const it of changed) state.likes.delete(it.key);
    likesDb.delMany(changed.map((it) => it.key)).catch((e) => toast(`Couldn’t save: ${e.message}`));
  }
  grid.refresh(changed.map((it) => it.id));
  viewer.refresh();
  renderSidebar();
  renderTray();
  renderViewHead();
  if (state.scope === 'liked') {
    if (viewer.isOpen) state.staleList = true;
    else recompute({ keepScroll: true });
  }
  if (!silent) {
    const what = changed.length === 1 ? (changed[0].kind === 'video' ? 'Video' : 'Photo') : plural(changed.length, 'item');
    toast(liked ? `${what} added to ${ALBUM}` : `${what} removed from ${ALBUM}`, {
      action: 'Undo',
      onAction: () => setLiked(changed, !liked, { silent: true }),
    });
  }
  return liked;
}

const toggleLike = (item) => setLiked([item], !isLiked(item));

// ------------------------------------------------------------------ view

function itemsInScope() {
  let list = state.items;
  const friend = activeFriend();
  if (state.scope === 'liked') list = list.filter(isLiked);
  else if (friend) list = friendItems(friend);
  else if (state.scope.startsWith('dir:')) {
    const d = state.scope.slice(4);
    list = list.filter((it) => it.dir === d || it.dir.startsWith(`${d}/`));
  }
  return list;
}

function currentList() {
  let list = itemsInScope();
  if (state.type !== 'all') list = list.filter((it) => it.kind === state.type);
  if (state.q) {
    const q = state.q.toLowerCase();
    list = list.filter((it) => it.files.some((f) => f.path.toLowerCase().includes(q)));
  }
  const dir = state.order === 'asc' ? 1 : -1;
  return [...list].sort((a, b) => (a.date - b.date) * dir || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function buildSections(list) {
  const sections = [];
  if (state.group === 'folder') {
    const byDir = new Map();
    for (const it of list) {
      if (!byDir.has(it.dir)) byDir.set(it.dir, []);
      byDir.get(it.dir).push(it);
    }
    for (const [dir, items] of byDir) {
      const first = items[0].date;
      const last = items[items.length - 1].date;
      const range = dayKey(first) === dayKey(last) ? formatDay(first) : `${formatDay(Math.min(first, last))} – ${formatDay(Math.max(first, last))}`;
      sections.push({
        key: `dir:${dir}`,
        title: dir ? dir.split('/').pop() : state.rootName,
        subtitle: `${dir || '/'}   ·   ${range}   ·   ${summary(items)}`,
        items,
        sortDate: items[0].date,
      });
    }
    // order folders by the date of their first item (matches the chosen order)
    const sign = state.order === 'asc' ? 1 : -1;
    sections.sort((a, b) => (a.sortDate - b.sortDate) * sign);
  } else {
    let cur = null;
    for (const it of list) {
      const k = dayKey(it.date);
      if (!cur || cur.key !== k) sections.push((cur = { key: k, title: formatDay(it.date), items: [] }));
      cur.items.push(it);
    }
    for (const s of sections) s.subtitle = summary(s.items);
  }
  return sections;
}

function summary(items) {
  const v = items.filter((i) => i.kind === 'video').length;
  const p = items.length - v;
  return [p && plural(p, 'photo'), v && plural(v, 'video')].filter(Boolean).join(', ');
}

function recompute({ keepScroll = false } = {}) {
  state.list = currentList();
  state.listIndex = new Map(state.list.map((it, i) => [it.id, i]));
  // drop selections that are no longer visible
  for (const id of state.selection) if (!state.listIndex.has(id)) state.selection.delete(id);
  grid.setSections(buildSections(state.list), { keepScroll });
  renderEmpty();
  renderViewHead();
  renderTray();
}

function renderAll() {
  renderSidebar();
  renderToolbar();
  recompute();
}

// ------------------------------------------------------------------ friend lists

const activeFriend = () => state.friends.find((friend) => state.scope === `friend:${friend.id}`);
const friendItems = (friend) => state.items.filter((item) => friend.keys.has(item.key));

function openFriends(items = []) {
  const dlg = $('#friend-dialog');
  const name = h('input', { type: 'text', maxlength: 80, required: true, placeholder: 'Friend’s name', 'aria-label': 'Friend’s name' });
  const choices = h('div', { class: 'friend-choices' });
  const error = h('p', { class: 'small', role: 'status' });
  const renderChoices = () => fill(choices, ...state.friends.map((friend) => {
    const count = items.filter((item) => friend.keys.has(item.key)).length;
    const input = h('input', { type: 'checkbox', checked: count === items.length });
    input.indeterminate = count > 0 && count < items.length;
    input.onchange = () => save(state.friends.map((list) => {
      if (list !== friend) return list;
      const keys = new Set(list.keys);
      for (const item of items) {
        if (input.checked) keys.add(item.key);
        else keys.delete(item.key);
      }
      return { ...list, keys };
    }));
    return h('label', { class: 'opt' }, input, friend.name);
  }));
  dlg.oncancel = (event) => {
    if (name.disabled) event.preventDefault();
  };
  async function save(friends) {
    const controls = [...dlg.querySelectorAll('button, input')];
    controls.forEach((control) => control.disabled = true);
    error.textContent = '';
    try {
      await kv.set('friendLists', friends);
      state.friends = friends;
      renderSidebar();
      if (activeFriend() && viewer.isOpen) state.staleList = true;
      else if (activeFriend()) recompute({ keepScroll: true });
    } catch {
      error.textContent = 'Couldn’t save changes in this browser.';
    } finally {
      controls.forEach((control) => control.disabled = false);
      if (items.length) renderChoices();
    }
  }
  const form = h('form', { class: 'friend-create', onsubmit: async (event) => {
    event.preventDefault();
    const label = name.value.trim();
    if (!label) return name.focus();
    if (state.friends.some((friend) => friend.name.toLowerCase() === label.toLowerCase())) {
      error.textContent = 'A list with that name already exists.';
      return;
    }
    await save([...state.friends, { id: crypto.randomUUID(), name: label, keys: new Set(items.map((item) => item.key)) }]);
    if (!error.textContent) name.value = '';
  } }, name, h('button', { class: 'btn', type: 'submit' }, 'Create list'));
  fill(dlg,
    h('h2', {}, items.length ? 'Add to friend lists' : 'New friend list'),
    items.length ? h('p', {}, 'Choose who should receive the selected items. Clear a checkbox to remove them from that list.') : null,
    choices, form, error,
    h('div', { class: 'dlg-actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dlg.close() }, 'Done')),
  );
  if (items.length) renderChoices();
  dlg.showModal();
}

// ------------------------------------------------------------------ sidebar

function renderSidebar() {
  const sb = $('#sidebar');
  const all = state.items;
  const likedHere = all.filter(isLiked);
  const elsewhere = state.likes.size - likedHere.length;

  const entry = (scope, ic, label, count, extra = {}) =>
    h(
      'button',
      {
        class: `sb-item${state.scope === scope ? ' on' : ''}${extra.cls ? ` ${extra.cls}` : ''}`,
        style: extra.depth ? { paddingLeft: `${14 + extra.depth * 14}px` } : null,
        title: extra.title || label,
        onclick: () => setScope(scope),
        type: 'button',
      },
      icon(ic),
      h('span', { class: 'sb-label' }, label),
      h('span', { class: 'sb-count' }, count.toLocaleString()),
    );

  // folder tree with subtree counts
  const counts = new Map();
  for (const it of all) {
    const parts = it.dir ? it.dir.split('/') : [];
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      counts.set(p, (counts.get(p) || 0) + 1);
    }
  }
  const dirs = [...counts.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  fill(sb,
    h('div', { class: 'sb-head' }, 'Library'),
    entry('all', 'images', 'All photos & videos', all.length),
    h('div', { class: 'sb-head' }, 'Album'),
    entry('liked', 'heart', ALBUM, likedHere.length, {
      cls: 'album',
      title: elsewhere > 0 ? `${ALBUM} — plus ${elsewhere} liked item(s) from other folders` : ALBUM,
    }),
    h('div', { class: 'sb-head' }, 'Friend lists'),
    ...state.friends.map((friend) => entry(`friend:${friend.id}`, 'images', friend.name, friendItems(friend).length)),
    h('button', { class: 'sb-item', type: 'button', onclick: () => openFriends() }, '+ New friend list'),
    dirs.length ? h('div', { class: 'sb-head' }, 'Folders') : null,
    ...dirs.map((d) => {
      const depth = d.split('/').length - 1;
      return entry(`dir:${d}`, depth ? 'folder' : 'folderOpen', d.split('/').pop(), counts.get(d), { depth, title: d });
    }),
    h(
      'div',
      { class: 'sb-foot' },
      icon('shield'),
      h('div', {}, h('strong', {}, state.rootName), h('br'), 'Originals are read-only. Likes are saved in this browser.'),
    ),
  );
}

function setScope(scope) {
  if (state.scope === scope) return;
  state.scope = scope;
  state.selection.clear();
  renderSidebar();
  recompute();
}

// ------------------------------------------------------------------ toolbar

function renderToolbar() {
  for (const b of $('#type-filter').children) b.classList.toggle('on', b.dataset.type === state.type);
  for (const b of $('#group-filter').children) b.classList.toggle('on', b.dataset.group === state.group);
  const o = $('#order');
  fill(o, icon('sort'), h('span', {}, state.order === 'desc' ? 'Newest' : 'Oldest'));
  o.title = state.order === 'desc' ? 'Showing newest first — click for oldest first' : 'Showing oldest first — click for newest first';
}

function renderViewHead() {
  const head = $('#view-head');
  const list = state.list;
  const bytes = list.reduce((s, it) => s + it.size, 0);
  const friend = activeFriend();
  const friendPicker = h('select', {
    class: 'friend-picker',
    'aria-label': 'Friend lists',
    onchange: (event) => setScope(event.target.value),
  }, h('option', { value: 'all' }, 'All photos & videos'),
  ...state.friends.map((list) => h('option', { value: `friend:${list.id}` }, list.name)));
  friendPicker.value = friend ? state.scope : 'all';
  let title;
  let ic;
  if (state.scope === 'liked') {
    title = ALBUM;
    ic = 'heart';
  } else if (friend) {
    title = friend.name;
    ic = 'images';
  } else if (state.scope.startsWith('dir:')) {
    title = state.scope.slice(4).split('/').pop();
    ic = 'folderOpen';
  } else {
    title = state.rootName;
    ic = 'images';
  }
  const dates = list.length ? [Math.min(...list.map((i) => i.date)), Math.max(...list.map((i) => i.date))] : null;
  const range = dates ? (dayKey(dates[0]) === dayKey(dates[1]) ? formatDay(dates[0]) : `${formatDay(dates[0])} – ${formatDay(dates[1])}`) : '';
  head.className = `view-head${state.scope === 'liked' ? ' album' : ''}`;
  fill(head,
    h('div', { class: 'vh-icon' }, icon(ic)),
    h(
      'div',
      { class: 'vh-text' },
      h('div', { class: 'vh-title' }, title),
      h('div', { class: 'vh-sub' }, [summary(list) || 'Nothing here', list.length ? formatBytes(bytes) : null, range].filter(Boolean).join('   ·   ')),
    ),
    state.friends.length ? friendPicker : null,
    friend && friendItems(friend).length
      ? h('button', { class: 'btn primary', type: 'button', onclick: () => openExport(friend) }, icon('export'), 'Export list…')
      : state.scope === 'liked' && list.length
      ? h('button', { class: 'btn primary', type: 'button', onclick: () => openExport() }, icon('export'), `Export ${plural(list.length, 'item')}…`)
      : null,
  );
}

function renderEmpty() {
  const e = $('#empty');
  const none = state.list.length === 0;
  e.hidden = !none;
  $('#scroller').hidden = none;
  if (!none) return;
  if (state.scope === 'liked' && !state.q && state.type === 'all') {
    fill(e,
      h('div', { class: 'empty-heart' }, icon('heart')),
      h('h2', {}, 'Nothing sorted yet'),
      h('p', {}, 'Open a photo and press ', h('kbd', {}, 'L'), ' or click ', h('b', {}, '♥ Like'), '. Liked photos and videos collect here, ready to export.'),
      h('button', { class: 'btn', type: 'button', onclick: () => setScope('all') }, 'Browse all photos'),
    );
  } else if (activeFriend() && !state.q && state.type === 'all') {
    fill(e, h('h2', {}, 'No items in this list from this folder'),
      h('p', {}, 'Open a photo and choose Friend lists to add it.'),
      h('button', { class: 'btn', type: 'button', onclick: () => setScope('all') }, 'Browse all photos'));
  } else {
    fill(e, h('h2', {}, 'No matches'), h('p', {}, 'Try a different filter or search.'));
  }
}

// ------------------------------------------------------------------ tray

function renderTray() {
  const left = $('#tray-left');
  const sel = [...state.selection].map((id) => state.byId.get(id)).filter(Boolean);
  if (sel.length) {
    const allLiked = sel.every(isLiked);
    fill(left,
      h('span', { class: 'tray-count' }, `${plural(sel.length, 'item')} selected`),
      h('button', { class: 'btn like', type: 'button', onclick: () => setLiked(sel, !allLiked) }, icon('heart'), allLiked ? 'Unlike' : 'Like'),
      h('button', { class: 'btn', type: 'button', onclick: () => openFriends(sel) }, 'Friend lists…'),
      h('button', { class: 'btn ghost', type: 'button', onclick: clearSelection }, 'Clear'),
    );
  } else {
    const liked = state.items.filter(isLiked);
    const bytes = liked.reduce((s, it) => s + it.size, 0);
    fill(left,
      h(
        'button',
        { class: 'tray-album', type: 'button', onclick: () => setScope('liked'), title: `Show ${ALBUM}` },
        h('span', { class: 'tray-heart' }, icon('heart')),
        h('span', {}, h('b', {}, liked.length.toLocaleString()), ` in ${ALBUM}`, liked.length ? h('span', { class: 'muted' }, `  ·  ${formatBytes(bytes)}`) : null),
      ),
      h('span', { class: 'tray-hint' }, 'Tip: open a photo and press ', h('kbd', {}, 'L'), ' to like · ', h('kbd', {}, '⇧L'), ' like & next'),
    );
  }
  const n = state.items.filter(isLiked).length;
  const ex = $('#export');
  fill(ex, icon('export'), h('span', {}, 'Export sorted'), n ? h('span', { class: 'pill' }, n.toLocaleString()) : null);
  ex.disabled = n === 0;
}

// ------------------------------------------------------------------ selection

function selectItem(item, { range }) {
  const sel = state.selection;
  if (range && state.lastSelected && state.listIndex.has(state.lastSelected)) {
    const a = state.listIndex.get(state.lastSelected);
    const b = state.listIndex.get(item.id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    for (let i = lo; i <= hi; i++) sel.add(state.list[i].id);
  } else if (sel.has(item.id)) sel.delete(item.id);
  else sel.add(item.id);
  state.lastSelected = item.id;
  grid.refresh();
  renderTray();
}

function selectGroup(items) {
  const all = items.every((it) => state.selection.has(it.id));
  for (const it of items) all ? state.selection.delete(it.id) : state.selection.add(it.id);
  grid.refresh();
  renderTray();
}

function clearSelection() {
  state.selection.clear();
  grid.refresh();
  renderTray();
}

// ------------------------------------------------------------------ export

async function openExport(friend) {
  const dlg = $('#export-dialog');
  const items = (friend ? friendItems(friend) : state.items.filter(isLiked)).sort((a, b) => a.date - b.date);
  const manifestName = friend ? `friend-list-${friend.id}.json` : MANIFEST_NAME;
  const pairs = items.filter((it) => it.raw && it.files.length > 1).length;
  const opts = { pairMode: 'both', keepFolders: true };

  if (!canPickDirs || !state.root) {
    fill(dlg,
      h('h2', {}, 'Export needs Chrome or Edge'),
      h('p', {}, 'Copying files into a folder uses the File System Access API, which this browser doesn’t support yet. Open Keepers in Chrome, Edge, Arc or Brave — your likes are kept per browser.'),
      h('div', { class: 'dlg-actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dlg.close() }, 'OK')),
    );
    return dlg.showModal();
  }

  const summaryEl = h('div', { class: 'ex-summary' });
  const update = () => {
    const plan = planExport(items, opts);
    const photos = items.filter((i) => i.kind === 'photo').length;
    fill(summaryEl,
      h('div', { class: 'ex-big' }, plural(plan.files.length, 'file')),
      h('div', { class: 'ex-small' }, `${formatBytes(plan.bytes)}  ·  ${plural(photos, 'photo')}, ${plural(items.length - photos, 'video')}`),
    );
  };
  const radio = (name, value, label, desc) =>
    h(
      'label',
      { class: 'opt' },
      h('input', { type: 'radio', name, value, checked: opts[name] === value || String(opts[name]) === value, onchange: () => ((opts[name] = value === 'true' ? true : value === 'false' ? false : value), update()) }),
      h('span', {}, h('b', {}, label), desc ? h('small', {}, desc) : null),
    );

  fill(dlg,
    h('h2', {}, icon('export'), `Export ${friend?.name ?? ALBUM}`),
    h('p', { class: 'muted' }, 'Liked files are copied into a folder you choose. Originals stay exactly where they are.'),
    summaryEl,
    pairs
      ? h(
          'fieldset',
          {},
          h('legend', {}, `${plural(pairs, 'photo')} shot as RAW + JPG`),
          radio('pairMode', 'both', 'Both files', 'Keep the .ARW for editing and the .JPG for sharing'),
          radio('pairMode', 'jpg', 'JPG only', 'Smaller, ready to share'),
          radio('pairMode', 'raw', 'RAW only', 'For editing in Lightroom, Capture One…'),
        )
      : null,
    h(
      'fieldset',
      {},
      h('legend', {}, 'Folder layout'),
      radio('keepFolders', 'true', 'Keep subfolders', 'e.g. Photos/Trip/DSC01234.JPG — avoids name clashes'),
      radio('keepFolders', 'false', 'Everything in one folder', 'Duplicate names get “(2)” added'),
    ),
    h('p', { class: 'muted small' }, `A ${manifestName} file listing the selection is written alongside. Files already in the destination are skipped, so you can re-run an export safely.`),
    h(
      'div',
      { class: 'dlg-actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => pickAndRun() }, 'Choose destination folder…'),
    ),
  );
  update();
  dlg.showModal();

  async function pickAndRun() {
    let dest;
    try {
      dest = await window.showDirectoryPicker({ id: 'keepers-export', mode: 'readwrite', startIn: 'pictures' });
    } catch (err) {
      if (err.name !== 'AbortError') toast(err.message);
      return;
    }
    await exportTo(dest, items, opts, dlg, friend, manifestName);
  }
}

async function exportTo(dest, items, opts, dlg, friend, manifestName) {
  if (state.root) {
    const inside = await state.root.resolve(dest).catch(() => null);
    if (inside) {
      toast('That folder is inside the library you’re sorting — pick a folder outside it.');
      return null;
    }
  }
  const plan = planExport(items, opts);
  const ac = new AbortController();
  const bar = h('div', { class: 'progress-bar' });
  const label = h('div', { class: 'ex-current' }, ' ');
  const counts = h('div', { class: 'ex-counts' });
  const t0 = performance.now();
  dlg && fill(dlg,
    h('h2', {}, `Copying to “${dest.name}”…`),
    h('div', { class: 'progress' }, bar),
    counts,
    label,
    h('div', { class: 'dlg-actions' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => ac.abort() }, 'Cancel')),
  );
  dlg?.addEventListener('cancel', (e) => e.preventDefault(), { once: true });

  const manifest = {
    app: 'Keepers',
    album: friend?.name ?? ALBUM,
    exportedAt: new Date().toISOString(),
    source: state.rootName,
    options: opts,
    items: items.map((it) => ({ ...(friend ? itemRecord(it) : state.likes.get(it.key)), exported: plan.files.filter((f) => f.item === it).map((f) => f.dest) })),
  };

  let result;
  try {
    result = await runExport(dest, plan, {
      signal: ac.signal,
      manifest,
      manifestName,
      onProgress: (p) => {
        bar.style.width = `${p.totalBytes ? (p.bytes / p.totalBytes) * 100 : 100}%`;
        const secs = (performance.now() - t0) / 1000;
        const rate = p.bytes / Math.max(secs, 0.1);
        const eta = rate > 0 ? (p.totalBytes - p.bytes) / rate : 0;
        counts.textContent = `${p.done.toLocaleString()} of ${p.total.toLocaleString()} files  ·  ${formatBytes(p.bytes)} of ${formatBytes(p.totalBytes)}${secs > 2 && eta > 1 ? `  ·  about ${Math.ceil(eta)}s left` : ''}`;
        label.textContent = p.current || ' ';
      },
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      dlg?.close();
      toast('Export cancelled. Run it again any time — finished files are skipped.');
      return null;
    }
    throw err;
  }

  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  dlg && fill(dlg,
    h('div', { class: 'ex-done' }, icon('check')),
    h('h2', { class: 'center' }, result.failed.length ? 'Export finished with problems' : 'Export complete'),
    h(
      'p',
      { class: 'center' },
      `${plural(result.copied, 'file')} copied (${formatBytes(result.bytes)}) to “${dest.name}” in ${secs}s.`,
      result.skipped ? ` ${plural(result.skipped, 'file')} already there were skipped.` : '',
    ),
    result.failed.length ? h('ul', { class: 'ex-failed' }, ...result.failed.map((f) => h('li', {}, h('b', {}, f.path), ` — ${f.error}`))) : null,
    h('div', { class: 'dlg-actions center' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dlg.close() }, 'Done')),
  );
  return result;
}

// ------------------------------------------------------------------ toast

let toastTimer;
function toast(msg, { action, onAction, ms = 4200 } = {}) {
  const t = $('#toast');
  fill(t,
    h('span', {}, msg),
    action
      ? h('button', { type: 'button', onclick: () => { onAction(); t.classList.remove('show'); } }, action)
      : null,
  );
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ------------------------------------------------------------------ help

function openHelp() {
  const dlg = $('#help-dialog');
  const k = (keys, what) => h('div', { class: 'k-row' }, h('div', { class: 'k-keys' }, ...keys.map((x) => h('kbd', {}, x))), h('div', {}, what));
  fill(dlg,
    h('h2', {}, 'Keyboard shortcuts'),
    h(
      'div',
      { class: 'k-cols' },
      h('div', {}, h('h4', {}, 'Viewer'), k(['←', '→'], 'Previous / next'), k(['L'], 'Like / unlike'), k(['⇧', 'L'], 'Like and go to next'), k(['Space'], 'Next photo · play/pause video'), k(['Z'], 'Actual size / fit'), k(['I'], 'Details panel'), k(['S'], 'Slideshow'), k(['F'], 'Full screen'), k(['Esc'], 'Back to library')),
      h('div', {}, h('h4', {}, 'Library'), k(['Click'], 'Open'), k(['⇧', 'Click'], 'Select a range'), k(['L'], 'Like selected'), k(['⌘/Ctrl', 'A'], 'Select all'), k(['Esc'], 'Clear selection'), k(['+', '−'], 'Bigger / smaller thumbnails'), k(['/'], 'Filter by name'), k(['?'], 'This help')),
    ),
    h('p', { class: 'muted small' }, 'Swipe left/right with two fingers, or drag, to flip through photos. Pinch to zoom.'),
    h('div', { class: 'dlg-actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dlg.close() }, 'Got it')),
  );
  dlg.showModal();
}

// ------------------------------------------------------------------ wiring

const grid = new Grid($('#scroller'), {
  isLiked,
  isSelected: (it) => state.selection.has(it.id),
  selectionActive: () => state.selection.size > 0,
  onOpen: (it) => viewer.open(state.list, state.listIndex.get(it.id)),
  onLike: toggleLike,
  onSelect: selectItem,
  onSelectGroup: selectGroup,
});

const viewer = new Viewer({
  isLiked,
  onFriends: (item) => openFriends([item]),
  onLike: toggleLike,
  onClose: (item) => {
    if (state.staleList) {
      state.staleList = false;
      recompute({ keepScroll: true });
    }
    if (item && state.listIndex.has(item.id)) grid.scrollToItem(item);
    $('#scroller').focus({ preventScroll: true });
  },
});

function setRowHeight(px) {
  px = Math.max(110, Math.min(340, px));
  $('#size').value = px;
  grid.setRowHeight(px);
  localStorageSet('keepers.size', String(px));
}

function wire() {
  $('#choose').onclick = chooseFolder;
  $('#open-other').onclick = chooseFolder;
  $('#fallback-input').onchange = (e) => e.target.files.length && openFileList(e.target.files);
  $('#export').onclick = () => openExport();
  $('#help').append(icon('keyboard'));
  $('#help').onclick = openHelp;
  $('#rescan').append(icon('refresh'));
  $('#rescan').onclick = () => (state.root ? openHandle(state.root) : chooseFolder());
  $('.search-ic').append(icon('search'));

  for (const b of $('#type-filter').children)
    b.onclick = () => {
      state.type = b.dataset.type;
      renderToolbar();
      recompute();
    };
  for (const b of $('#group-filter').children)
    b.onclick = () => {
      state.group = b.dataset.group;
      localStorageSet('keepers.group', state.group);
      renderToolbar();
      recompute();
    };
  $('#order').onclick = () => {
    state.order = state.order === 'desc' ? 'asc' : 'desc';
    localStorageSet('keepers.order', state.order);
    renderToolbar();
    recompute();
  };
  let qTimer;
  $('#search').oninput = (e) => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      state.q = e.target.value.trim();
      recompute();
    }, 120);
  };
  $('#search').onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.target.value = '';
      state.q = '';
      recompute();
      $('#scroller').focus();
    }
  };

  const saved = Number(localStorageGet('keepers.size'));
  if (saved) setRowHeight(saved);
  $('#size').oninput = (e) => setRowHeight(Number(e.target.value));

  document.addEventListener('keydown', (e) => {
    if (viewer.isOpen || $('#app').hidden || document.querySelector('dialog[open]')) return;
    if (e.target.closest('input, textarea')) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      for (const it of state.list) state.selection.add(it.id);
      grid.refresh();
      renderTray();
    } else if (e.key === 'Escape' && state.selection.size) clearSelection();
    else if (!mod && (e.key === 'l' || e.key === 'L') && state.selection.size) {
      const sel = [...state.selection].map((id) => state.byId.get(id));
      setLiked(sel, !sel.every(isLiked));
    } else if (!mod && (e.key === '+' || e.key === '=')) setRowHeight(grid.rowHeight + 30);
    else if (!mod && (e.key === '-' || e.key === '_')) setRowHeight(grid.rowHeight - 30);
    else if (e.key === '/') {
      e.preventDefault();
      $('#search').focus();
    } else if (e.key === '?') openHelp();
  });

  // Drag & drop a folder onto the window (Chromium).
  const drop = $('#drop');
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    depth++;
    drop.hidden = false;
  });
  window.addEventListener('dragleave', () => {
    if (--depth <= 0) {
      depth = 0;
      drop.hidden = true;
    }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    drop.hidden = true;
    const item = [...e.dataTransfer.items].find((i) => i.kind === 'file');
    if (!item?.getAsFileSystemHandle) return toast('Dropping folders needs Chrome or Edge — use “Choose photo folder…” instead.');
    const handle = await item.getAsFileSystemHandle();
    if (handle?.kind !== 'directory') return toast('Drop a folder, not a single file.');
    openHandle(handle);
  });
}

async function boot() {
  wire();
  try {
    state.friends = (await kv.get('friendLists')) ?? [];
    if (state.items.length) renderSidebar();
  } catch (err) {
    console.warn('Could not load friend lists', err);
  }
  try {
    for (const r of await likesDb.all()) state.likes.set(r.key, r);
  } catch (err) {
    console.warn('IndexedDB unavailable — likes will not persist', err);
  }

  if (!canPickDirs) {
    const n = $('#browser-note');
    n.hidden = false;
    n.textContent = 'Heads-up: this browser can open folders read-only. To export your sorted photos, use Chrome, Edge, Arc or Brave.';
  }

  // Offer to reopen the last folder (permission must be re-granted with a click).
  const last = await kv.get('lastRoot').catch(() => null);
  if (last && canPickDirs) {
    const rec = $('#recent');
    rec.hidden = false;
    const n = [...state.likes.values()].filter((l) => l.root === last.name).length;
    fill(rec,
      h(
        'button',
        {
          class: 'recent-btn',
          type: 'button',
          onclick: async () => {
            try {
              const perm = await last.requestPermission({ mode: 'read' });
              if (perm === 'granted') openHandle(last);
            } catch (err) {
              toast(`Couldn’t reopen: ${err.message}`);
            }
          },
        },
        icon('folderOpen'),
        h('span', {}, 'Reopen ', h('b', {}, `“${last.name}”`)),
        n ? h('span', { class: 'recent-likes' }, icon('heart', 'tiny'), n.toLocaleString()) : null,
      ),
    );
  }
}

// Automation hook for tests and power users: load files / export without OS pickers.
window.keepers = {
  state,
  loadFiles: (files, rootName = 'Folder') => loadLibrary(files, rootName, null),
  openHandle,
  exportTo: (dest, opts = { pairMode: 'both', keepFolders: true }) => {
    const dlg = $('#export-dialog');
    if (!dlg.open) dlg.showModal();
    return exportTo(dest, state.items.filter(isLiked), opts, dlg);
  },
  setLiked: (ids, liked = true) => setLiked(ids.map((id) => state.byId.get(id)), liked, { silent: true }),
};

boot();
