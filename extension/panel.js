import { SEL_PREFIX, loadSelection, hasLocation, thumbUrl, accountUrl, byDate, toCsv } from './shared.js';
import { putThumbs, thumbUrls, reloadThumbUrls, collectThumbs, saveSource, loadSource, clearSource } from './idb.js';
import { PROJECT_DIRS, projectPrefix, photoPaths, checkCsv, webpSize } from './import.js';
// ZipWriter, ZipReader: zip.js (classic script, loaded first by panel.html)

const $ = (id) => document.getElementById(id);
// Trash bin (Material "delete" outline), for removing a photo from the selection.
const TRASH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM8 9h8v10H8V9zm7.5-5l-1-1h-5l-1 1H5v2h14V4h-3.5z"/></svg>';
const PIN_OFF_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/><path d="M3.5 3.5l17 17" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>';

const CLOSE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

// × button for a finished status message (import / export result).
function closeButton(onclick) {
  const btn = el('button', { type: 'button', className: 'status-close', title: 'Close', innerHTML: CLOSE_SVG, onclick });
  btn.setAttribute('aria-label', 'Close');
  return btn;
}

// Height/width of a tile, from its decoded preview image; square without one.
const imageRatio = (img) => (img?.naturalWidth ? Math.min(3, Math.max(0.33, img.naturalHeight / img.naturalWidth)) : 1);

// Imported photos: thumbnail/<sha>.webp from the import (object URLs, by sha).
let localThumbs = new Map();

// One masonry tile: the image at its own shape, a status label (always visible), and
// place / date on hover. Resolves once the image is decoded, so its shape is known.
// Imported photos know their shape already and load their image only when scrolled near.
async function tile(r) {
  // The whole tile opens the preview (the trash bin is the only other click target).
  const node = el('div', { className: 'tile', title: 'Preview' });
  node.onclick = () => openViewer(r.id);

  const src = r.imported ? localThumbs.get(r.sha) : r.preview || thumbUrl(r, 240);
  const noPreview = () => el('div', { className: 'nopreview', textContent: 'no preview' });
  let img = null;
  if (src) {
    img = el('img', { src, alt: '' });
    img.onerror = () => img.replaceWith(noPreview());
    node.append(img);
    if (r.imported) img.loading = 'lazy';
    else await img.decode().catch(() => { img = null; });
  } else {
    node.append(noPreview());
  }
  const ratio = r.imported && r.ratio ? Math.min(3, Math.max(0.33, r.ratio)) : imageRatio(img);
  node.style.aspectRatio = `1 / ${ratio}`;

  // Status label, top-left: failed / No location. (Loading photos aren't shown at all.)
  if (r.status === 'error') {
    node.append(el('span', { className: 'pill error', textContent: '⚠ no details', title: r.error || 'Could not fetch details' }));
  } else if (!hasLocation(r)) {
    node.append(el('span', { className: 'pill noloc-pill', innerHTML: `${PIN_OFF_SVG}No location`, title: 'No location found for this photo or any photo from the same day' }));
  }

  // Trash bin: removes the photo from the selection.
  const rm = el('button', { className: 'trash', type: 'button', title: 'Remove', innerHTML: TRASH_SVG });
  rm.setAttribute('aria-label', 'Remove');
  rm.onclick = (e) => {
    e.stopPropagation(); // don't also open the preview
    node.remove(); // update the grid right away; the storage change re-renders the rest
    chrome.storage.local.remove(SEL_PREFIX + r.id);
  };

  const place = el('div', { className: 'line', textContent: r.place || (hasLocation(r) ? `${r.latitude}, ${r.longitude}` : '') });
  const date = el('div', { className: 'line dim', textContent: r.date_local ? r.date_local.replace('T', ' ') : '' });
  node.append(rm, el('div', { className: 'info' }, place, date));
  return { node, ratio };
}

// ---------- masonry layout ----------
// Tiles go, newest first, into whichever column is currently shortest, so the order
// reads roughly left-to-right, top-to-bottom. Columns follow the panel's width.

const MIN_TILE_PX = 130;
let tiles = [];
let columnCount = 0;

function layout(force = false) {
  const grid = $('grid');
  const cols = Math.max(2, Math.floor((grid.clientWidth + 6) / (MIN_TILE_PX + 6)));
  if (!force && cols === columnCount) return;
  columnCount = cols;
  const columns = Array.from({ length: cols }, () => el('div', { className: 'col' }));
  const heights = new Array(cols).fill(0);
  for (const t of tiles) {
    const i = heights.indexOf(Math.min(...heights));
    columns[i].append(t.node);
    heights[i] += t.ratio + 0.05; // + gap, in tile-width units
  }
  grid.replaceChildren(...columns);
}

// Re-layout on the next frame, not inside the ResizeObserver callback: changing the
// grid there can resize it again in the same pass, which Chrome reports as a
// "ResizeObserver loop completed with undelivered notifications" error.
let layoutFrame = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(layoutFrame);
  layoutFrame = requestAnimationFrame(() => layout());
}).observe(document.getElementById('grid'));

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const all = await loadSelection();
  // Photos still loading their details aren't shown (or counted) until they're done,
  // so each tile appears once, already in its date position.
  const records = all.filter((r) => r.status !== 'pending').sort(byDate);
  const missing = records.filter((r) => r.status === 'ok' && !hasLocation(r)).length;
  const failed = records.filter((r) => r.status === 'error').length;

  const count = $('count');
  count.textContent = `${records.length} selected`;
  if (missing) count.append(' · ', el('span', { className: 'noloc', textContent: `No location: ${missing}` }));

  $('empty').hidden = all.length > 0;
  $('clear').disabled = !all.length;
  selectedCount = all.length;
  hasRecords = records.length > 0;
  $('export').disabled = !hasRecords || exportRunning;
  $('import').disabled = importing || exportRunning;
  $('retry').hidden = !failed;
  $('retry').textContent = `Retry ${failed} failed`;

  if (records.some((r) => r.imported)) {
    localThumbs = await thumbUrls();
    // Imported in another panel: this one's thumbnail list predates it.
    if (records.some((r) => r.imported && !localThumbs.has(r.sha))) {
      reloadThumbUrls();
      localThumbs = await thumbUrls();
    }
  }
  $('sort').disabled = records.length < 2;
  const ordered = newestFirst ? records.slice().reverse() : records;
  const built = await Promise.all(ordered.map(tile));
  if (seq !== renderSeq) return; // a newer render started while images decoded

  // Keep the scroll position across re-renders; a new sort order starts at the top.
  const grid = $('grid');
  const scroll = sortChanged ? 0 : grid.scrollTop;
  sortChanged = false;
  tiles = built;
  layout(true);
  grid.scrollTop = scroll;

  scheduleThumbCleanup(all);

  // The viewer steps through photos in the grid's order.
  byId = new Map(records.map((r) => [r.id, r]));
  viewerIds = ordered.map((r) => r.id);
  if (!$('viewer').hidden) {
    const i = viewerIds.indexOf(currentId);
    if (i < 0) closeViewer();
    else showPhoto(i, false);
  }
}

// ---------- photo viewer ----------
// The panel can't load Google's images itself (no Google cookies here), so the
// Google Photos tab fetches a larger version and sends it back as a data URL.
// Nothing is stored: a few recent images are kept in memory only.

let byId = new Map();
let viewerIds = [];
let currentId = null;
let showSeq = 0;

// Longest side to ask Google for: enough for the panel at this screen's pixel density,
// rounded up to a few fixed sizes so they can be cached and reused.
const VIEWER_SIZES = [800, 1200, 1600, 2048];
const viewerSize = () => {
  const px = Math.max(innerWidth, innerHeight) * (devicePixelRatio || 1);
  return VIEWER_SIZES.find((s) => s >= px) || VIEWER_SIZES.at(-1);
};

const largeCache = new Map(); // "<id>@<size>" -> Promise<data URL>, least recently used first
const LARGE_CACHE_MAX = 12;
function largeImage(r) {
  const key = `${r.id}@${viewerSize()}`;
  let p = largeCache.get(key);
  if (p) largeCache.delete(key); // re-insert below as most recent
  else {
    p = (async () => {
      const tab = await photosTab();
      if (!tab) throw new Error('Open Google Photos in this window to see a larger version.');
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'largeImage', thumb: r.thumb, account: r.account, size: viewerSize() });
      if (!res?.dataUrl) throw new Error(res?.error || 'No image returned');
      return res.dataUrl;
    })();
    p.catch(() => largeCache.delete(key));
  }
  largeCache.set(key, p);
  while (largeCache.size > LARGE_CACHE_MAX) largeCache.delete(largeCache.keys().next().value);
  return p;
}

// Imported photos: photo/<sha>.webp read from the imported zip (object URLs, released
// when they drop out of the cache).
const zipPhotos = new Map(); // sha -> Promise<object URL>, least recently used first
function zipPhoto(r) {
  let p = zipPhotos.get(r.sha);
  if (p) zipPhotos.delete(r.sha); // re-insert below as most recent
  else {
    p = (async () => {
      const src = await sourceZip();
      const path = `${src.prefix}photo/${r.sha}.webp`;
      if (!src.reader.entries.has(path)) throw new ZipNeeded('wrong', src.file.name);
      try {
        const blob = await src.reader.blob(path, 'image/webp');
        // Read it now: a slice of a moved or deleted file would only fail inside <img>.
        return URL.createObjectURL(new Blob([await blob.arrayBuffer()], { type: 'image/webp' }));
      } catch {
        if (source === src) source = null; // look for it again next time
        throw new ZipNeeded('unreadable', src.file.name);
      }
    })();
    p.catch(() => zipPhotos.delete(r.sha));
  }
  zipPhotos.set(r.sha, p);
  while (zipPhotos.size > LARGE_CACHE_MAX) {
    const [sha, old] = zipPhotos.entries().next().value;
    zipPhotos.delete(sha);
    old.then(URL.revokeObjectURL, () => {});
  }
  return p;
}

// Viewer message when the zip can't be read, with a button to fix it if a click can.
function zipProblem(err, retry) {
  const msg = $('v-msg');
  msg.replaceChildren(err.message);
  if (!(err instanceof ZipNeeded)) return;
  const fix = err.reason === 'permission' ? 'Allow access' : 'Pick the zip';
  const btn = el('button', { type: 'button', className: 'v-fix', textContent: fix });
  btn.onpointerdown = (e) => e.preventDefault();
  btn.onclick = async () => {
    try {
      if (err.reason === 'wrong') forgetZip();
      if (await sourceZip({ interactive: true, repick: err.reason === 'wrong' })) retry();
    } catch (e) {
      msg.replaceChildren(e.message);
    }
  };
  msg.append(' ', btn);
}

function openViewer(id) {
  const i = viewerIds.indexOf(id);
  if (i < 0) return;
  $('viewer').hidden = false;
  $('viewer').focus();
  showPhoto(i, true);
}

function closeViewer() {
  showSeq++;
  currentId = null;
  $('viewer').hidden = true;
  $('v-img').removeAttribute('src');
}

// fresh = a different photo: reset the image; otherwise just refresh text (after a re-render).
function showPhoto(i, fresh) {
  const r = byId.get(viewerIds[i]);
  if (!r) return closeViewer();
  currentId = r.id;

  $('v-pos').textContent = `${i + 1} / ${viewerIds.length}`;
  $('v-prev').disabled = i === 0;
  $('v-next').disabled = i === viewerIds.length - 1;
  $('v-open').href = accountUrl(r);
  $('v-place').replaceChildren();
  if (r.status === 'error') $('v-place').append(el('span', { className: 'warn', textContent: `⚠ no details: ${r.error || 'could not fetch details'}` }));
  else if (!hasLocation(r)) $('v-place').append(el('span', { className: 'noloc', innerHTML: `${PIN_OFF_SVG}No location` }));
  else $('v-place').textContent = r.place || `${r.latitude}, ${r.longitude}`;
  $('v-date').textContent = r.date_local?.replace('T', ' ') || '';
  if (!fresh) return;

  const seq = ++showSeq;
  const img = $('v-img');
  const msg = $('v-msg');
  msg.replaceChildren();
  if (r.imported) {
    // The 2048 px photo from the imported zip. It's local, so no blurred thumbnail first:
    // the spinner shows only if reading takes a moment. The thumbnail is the fallback
    // when the zip can't be read.
    img.removeAttribute('src');
    img.classList.remove('low');
    $('v-spin').hidden = true;
    const slow = setTimeout(() => { if (seq === showSeq) $('v-spin').hidden = false; }, 150);
    zipPhoto(r)
      .then((url) => {
        if (seq === showSeq) img.src = url;
      })
      .catch((e) => {
        if (seq !== showSeq) return;
        const thumb = localThumbs.get(r.sha);
        if (thumb) img.src = thumb;
        zipProblem(e, () => { if (seq === showSeq) showPhoto(i, true); });
      })
      .finally(() => {
        clearTimeout(slow);
        if (seq !== showSeq) return;
        $('v-spin').hidden = true;
        preloadNeighbours(i);
      });
    return;
  }
  if (r.preview) img.src = r.preview;
  else img.removeAttribute('src');
  img.classList.add('low');
  $('v-spin').hidden = false;

  largeImage(r)
    .then((url) => {
      if (seq !== showSeq) return;
      img.src = url;
      img.classList.remove('low');
    })
    .catch((e) => {
      if (seq !== showSeq) return;
      img.classList.remove('low');
      msg.textContent = `Couldn't load a larger version: ${e.message}`;
    })
    .finally(() => {
      if (seq !== showSeq) return;
      $('v-spin').hidden = true;
      preloadNeighbours(i);
    });
}

// Warm up the neighbours so ←/→ feel instant.
function preloadNeighbours(i) {
  for (const j of [i + 1, i - 1]) {
    const n = byId.get(viewerIds[j]);
    if (n) (n.imported ? zipPhoto(n) : largeImage(n)).catch(() => {});
  }
}

function step(delta) {
  const i = viewerIds.indexOf(currentId) + delta;
  if (i >= 0 && i < viewerIds.length) showPhoto(i, true);
}

// Deselecting moves on to the next photo (the one → shows), or the previous one
// if it was the last; closes the viewer when nothing is left.
function deselectCurrent() {
  if (!currentId) return;
  const i = viewerIds.indexOf(currentId);
  chrome.storage.local.remove(SEL_PREFIX + currentId);
  viewerIds.splice(i, 1); // the storage change re-renders too; update now so the next photo shows at once
  if (!viewerIds.length) return closeViewer();
  showPhoto(Math.min(i, viewerIds.length - 1), true);
}

$('v-close').onclick = closeViewer;
$('v-prev').onclick = () => step(-1);
$('v-next').onclick = () => step(1);
$('v-remove').innerHTML = TRASH_SVG;
$('v-remove').onclick = deselectCurrent;
// Keep focus on the viewer, not on the last button clicked (so keys don't "click" it).
for (const b of $('viewer').querySelectorAll('button')) b.onpointerdown = (e) => e.preventDefault();

document.addEventListener('keydown', (e) => {
  if ($('viewer').hidden || e.altKey || e.ctrlKey || e.metaKey) return;
  const action = { ArrowLeft: () => step(-1), ArrowRight: () => step(1), d: deselectCurrent, D: deselectCurrent, Escape: closeViewer }[e.key];
  if (!action) return;
  e.preventDefault();
  action();
});

// ---------- export: one zip, built here ----------
// photos.csv plus photo/, thumbnail/ and icon/<sha>.webp for every selected photo, oldest
// first. Imported photos are copied byte for byte from the imported zip; photos picked
// in Google Photos are downloaded by the Google Photos tab (only it has the Google
// cookies). Progress is kept in storage under "exportProgress" so every panel shows it.

let exportRunning = false; // an export is running, in any panel (from exportProgress)
let exportingHere = false; // in this panel
let hasRecords = false;
let selectedCount = 0;
const STALE_MS = 60000; // no progress for this long = the exporting panel was closed

function renderExport(p) {
  const box = $('export-status');
  exportRunning = exportingHere || (!!p?.running && Date.now() - p.heartbeat < STALE_MS);
  $('export').disabled = exportRunning || !hasRecords;
  $('import').disabled = importing || exportRunning;
  if (!p) return void (box.hidden = true);
  box.hidden = false;
  box.replaceChildren();
  const failed = p.failed || [];
  if (exportRunning) {
    const zipping = p.done >= p.total;
    box.append(zipping ? 'Creating zip…' : `Exporting photo ${p.done + 1} of ${p.total}…`,
      el('progress', { max: p.total || 1, value: p.done }),
      el('div', { className: 'muted', textContent: 'Keep this side panel and the Google Photos tab open until the zip downloads.' }));
  } else if (p.running) {
    box.append(`Export stopped at ${p.done} of ${p.total} (its side panel or Google Photos tab was closed). Click Export to start again.`);
  } else if (p.error) {
    box.append(el('span', { className: 'warn', textContent: `Export failed: ${p.error}` }));
  }
  // A finished export shows no "Exported …" message: only skipped/failed notes, if any.
  if (p.skipped) box.append(el('div', { className: 'muted', textContent: `${p.skipped} skipped: details still loading or failed.` }));
  if (failed.length) {
    const list = el('ul', {}, ...failed.map((f) => el('li', { textContent: `${f.id.slice(0, 16)}…: ${f.error}` })));
    box.append(el('details', {}, el('summary', { className: 'warn', textContent: `${failed.length} failed` }), list));
  }
  // Closing forgets the result (in every panel); a running export can't be closed.
  if (box.childNodes.length && !exportRunning) box.append(closeButton(() => chrome.storage.local.remove('exportProgress')));
  box.hidden = !box.childNodes.length;
}

// The panel belongs to the tab whose toolbar button opened it (?tab=<id>); downloads for
// the export and the viewer's larger images go through there. Falls back to any Google
// Photos tab in this window if that tab is gone.
const ownerTabId = Number(new URLSearchParams(location.search).get('tab')) || null;

async function photosTab() {
  if (ownerTabId) {
    const tab = await chrome.tabs.get(ownerTabId).catch(() => null);
    if (tab?.url?.startsWith('https://photos.google.com/')) return tab;
  }
  const tabs = await chrome.tabs.query({ url: 'https://photos.google.com/*', currentWindow: true });
  return tabs.find((t) => t.active) || tabs[0] || null;
}

const dataUrlToBlob = (url) => fetch(url).then((r) => r.blob());

function saveBlob(blob, filename) {
  const a = el('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5 * 60000);
}

// ---------- the imported zip ----------
// Read on demand, never loaded whole: the viewer reads one photo/<sha>.webp at a time,
// Export copies entries from it. Kept for this panel's lifetime; after the panel is
// reopened it comes from the saved file handle (Chrome may ask to allow access again)
// or is picked again.

let source = null; // { file, reader, prefix }

async function useZip(file, reader = null) {
  reader ||= await ZipReader.open(file);
  source = { file, reader, prefix: projectPrefix(reader) };
  return source;
}

// Why the imported zip can't be read: 'permission' (Chrome needs a click to allow access
// again), 'pick' (no handle to it), 'unreadable' (moved or deleted) or 'wrong' (it doesn't
// have the photo). All but 'permission' are fixed by picking the zip again.
const ZIP_MESSAGES = {
  permission: () => 'Chrome needs your permission to read the imported zip again.',
  pick: () => 'Pick the imported zip again to see this photo at full size.',
  unreadable: (name) => `Couldn't read ${name}: it may have been moved or deleted.`,
  wrong: (name) => `${name} doesn't have this photo. Is it the zip you imported?`,
};
class ZipNeeded extends Error {
  constructor(reason, name = 'the imported zip') {
    super(ZIP_MESSAGES[reason](name));
    this.reason = reason;
  }
}

// The imported zip. interactive = called from a click: may ask Chrome for permission,
// or show the file picker (after `explain`, if given, as a Continue/Cancel question).
// repick = skip the remembered zip (it was the wrong one). Resolves null if the user cancels.
async function sourceZip({ interactive = false, explain = null, repick = false } = {}) {
  if (source && !repick) return source;
  const saved = await loadSource();
  if (!repick) {
    const shared = await zipFromPanels();
    if (shared && (!saved || (shared.name === saved.name && shared.size === saved.size))) return useZip(shared);
  }
  if (saved?.handle && !repick) {
    let perm = await saved.handle.queryPermission({ mode: 'read' }).catch(() => 'denied');
    if (perm === 'prompt' && interactive) perm = await saved.handle.requestPermission({ mode: 'read' }).catch(() => 'denied');
    if (perm === 'granted') {
      try { return await useZip(await saved.handle.getFile()); } catch { /* moved or deleted: pick it */ }
    } else if (perm === 'prompt') {
      throw new ZipNeeded('permission', saved.name);
    }
  }
  if (!interactive) throw new ZipNeeded('pick', saved?.name);
  if (explain && !await ask(explain, 'Pick zip')) return null;
  const picked = await pickZip();
  if (!picked) return null;
  if (picked.handle) await saveSource({ handle: picked.handle, name: picked.file.name, size: picked.file.size }).catch(() => {});
  return useZip(picked.file);
}

// Each tab's side panel is its own page with its own memory. A panel that has the zip
// (picked there, or passed on) hands it to any other panel that asks, so while one of
// them is open the others never need a click to read it. 'forget' = the zip was
// replaced or cleared.
const zipChannel = new BroadcastChannel('world-oyster-zip');
zipChannel.addEventListener('message', ({ data }) => {
  if (data?.type === 'want' && source) zipChannel.postMessage({ type: 'have', id: data.id, file: source.file });
  else if (data?.type === 'forget') forgetZip();
});

// The zip from another open panel, or null if none answers in time.
function zipFromPanels(timeout = 300) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const done = (file) => {
      clearTimeout(timer);
      zipChannel.removeEventListener('message', onReply);
      resolve(file);
    };
    const onReply = ({ data }) => { if (data?.type === 'have' && data.id === id && data.file instanceof File) done(data.file); };
    const timer = setTimeout(() => done(null), timeout);
    zipChannel.addEventListener('message', onReply);
    zipChannel.postMessage({ type: 'want', id });
  });
}

// For export: the imported zip, checked to hold every imported photo's files.
async function importedZip(imported) {
  const saved = await loadSource();
  const name = saved?.name ? ` (${saved.name})` : '';
  const src = await sourceZip({ interactive: true, explain: `Pick the imported zip${name} again: its photos are copied into the export.` });
  if (!src) return null;
  const missing = imported.filter((r) => photoPaths(src.prefix, r.sha).some((p) => !src.reader.entries.has(p)));
  if (missing.length) {
    source = null;
    throw new Error(`${src.file.name} doesn't have the files of ${missing.length} imported photos. Is it the zip you imported?`);
  }
  return src;
}

function forgetZip() {
  source = null;
  for (const p of zipPhotos.values()) p.then(URL.revokeObjectURL, () => {});
  zipPhotos.clear();
}

async function runExport() {
  if (exportRunning) return;
  exportingHere = true;
  $('export').disabled = $('import').disabled = true;
  const d = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const filename = `world-oyster-export-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}.zip`;
  const all = await loadSelection();
  const imported = all.filter((r) => r.imported);
  const others = all.filter((r) => !r.imported);
  const picked = others.filter((r) => r.status === 'ok' && r.sha && r.thumb);
  const progress = {
    running: true, filename, total: imported.length + picked.length, done: 0, failed: [],
    skipped: others.length - picked.length, heartbeat: Date.now(), finishedAt: null,
  };
  const save = () => chrome.storage.local.set({ exportProgress: { ...progress, heartbeat: Date.now() } });
  let started = false;
  try {
    const source = imported.length ? await importedZip(imported) : null;
    if (imported.length && !source) return; // picking the imported zip was cancelled
    const tab = picked.length ? await photosTab() : null;
    if (picked.length && !tab) throw new Error('open Google Photos in this window: photos picked there are downloaded through it');
    started = true;
    await save();

    // Photos picked in Google Photos: two downloads at a time, through the Google Photos tab.
    const files = new Map(); // id -> { photo, thumbnail, icon } Blobs
    const queue = picked.slice();
    const worker = async () => {
      for (let r; (r = queue.shift());) {
        try {
          const res = await chrome.tabs.sendMessage(tab.id, { type: 'exportFiles', id: r.id });
          if (!res || res.error) throw new Error(res?.error || 'no reply from the Google Photos tab (refresh it after reloading the extension)');
          files.set(r.id, { photo: await dataUrlToBlob(res.photo), thumbnail: await dataUrlToBlob(res.thumbnail), icon: await dataUrlToBlob(res.icon) });
        } catch (err) {
          progress.failed.push({ id: r.id, error: String(err.message || err) });
        }
        progress.done++;
        await save();
      }
    };
    await Promise.all([worker(), worker()]);

    const exported = [...imported, ...picked.filter((r) => files.has(r.id))].sort(byDate);
    if (!exported.length) throw new Error('No photos could be exported');
    const zip = new ZipWriter(d);
    await zip.add('photos.csv', toCsv(exported));
    for (const [i, r] of exported.entries()) {
      if (r.imported) {
        // Copied as is, with the CRC the imported zip already has: nothing is decoded,
        // and stored entries aren't even read until the zip is saved.
        const paths = photoPaths(source.prefix, r.sha);
        for (const [j, dir] of PROJECT_DIRS.entries()) {
          zip.addStored(`${dir}/${r.sha}.webp`, await source.reader.blob(paths[j], 'image/webp'), source.reader.entries.get(paths[j]).crc);
        }
        progress.done++;
      } else {
        const f = files.get(r.id);
        for (const dir of PROJECT_DIRS) await zip.add(`${dir}/${r.sha}.webp`, f[dir]);
        files.delete(r.id); // let the blobs go once they're in the zip
      }
      if (i % 25 === 0) await save(); // heartbeat, so other panels know it's still running
    }
    saveBlob(zip.finish(), filename);
  } catch (err) {
    progress.error = String(err.message || err);
    started = true;
  } finally {
    exportingHere = false;
    if (started) {
      progress.running = false;
      progress.finishedAt = Date.now();
      await save();
    } else {
      renderExport((await chrome.storage.local.get('exportProgress')).exportProgress);
    }
  }
}

$('export').onclick = () => runExport();

chrome.storage.local.get('exportProgress').then(({ exportProgress }) => renderExport(exportProgress));
setInterval(() => chrome.storage.local.get('exportProgress').then(({ exportProgress }) => renderExport(exportProgress)), 5000);

$('retry').onclick = async () => {
  const items = {};
  for (const r of await loadSelection()) if (r.status === 'error') items[SEL_PREFIX + r.id] = { ...r, status: 'pending', error: null };
  await chrome.storage.local.set(items);
};

let clearArmed = null;
$('clear').onclick = async () => {
  const btn = $('clear');
  if (!clearArmed) {
    btn.textContent = 'Click again to clear';
    clearArmed = setTimeout(() => { clearArmed = null; btn.textContent = 'Clear all'; }, 3000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  btn.textContent = 'Clear all';
  importStatus();
  const keys = (await loadSelection()).map((r) => SEL_PREFIX + r.id);
  // The last export's notes ("3 failed", "2 skipped") are about photos no longer selected;
  // a running export keeps its progress.
  if (!exportRunning) keys.push('exportProgress');
  await chrome.storage.local.remove(keys);
  if (!exportRunning) { forgetZip(); clearSource(); zipChannel.postMessage({ type: 'forget' }); }
};

// ---------- import: a project zip (photos.csv, photo/, thumbnail/, icon/) ----------
// Replaces the whole selection. See import.js for what the zip must hold. The tiles use
// the zip's thumbnails, copied into IndexedDB; Export copies the photos from the zip.

let importing = false;

// Modal question; resolves to true for the OK button, false for Cancel / Esc.
function ask(text, ok = 'Continue') {
  const dlg = $('ask');
  $('ask-text').textContent = text;
  $('ask-ok').textContent = ok;
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => { dlg.onclose = () => resolve(dlg.returnValue === 'ok'); });
}

function importStatus(...content) {
  const box = $('import-status');
  box.replaceChildren(...content);
  box.hidden = !content.length;
}

// { file, handle } or null if cancelled. The file-access picker gives a handle that can be
// kept, so a later export can read the zip again without picking it; where that picker
// isn't available, the plain file input (no handle) is used.
async function pickZip() {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await showOpenFilePicker({ types: [{ description: 'Project zip', accept: { 'application/zip': ['.zip'] } }] });
      return { file: await handle.getFile(), handle };
    } catch (e) {
      if (e.name === 'AbortError') return null; // cancelled
      console.warn('[World Oyster] File-access picker failed, using the plain file picker (the zip can\'t be remembered):', e.name, e.message);
    }
  } else {
    console.warn('[World Oyster] No file-access picker (showOpenFilePicker) in the side panel, using the plain file picker (the zip can\'t be remembered).');
  }
  return new Promise((resolve) => {
    const input = $('zip-input');
    input.value = '';
    input.onchange = () => resolve(input.files[0] ? { file: input.files[0], handle: null } : null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

$('import').onclick = async () => {
  if (selectedCount) {
    const n = selectedCount === 1 ? '1 photo' : `${selectedCount} photos`;
    if (!await ask(`The ${n} in the current selection will be cleared before the import.`)) return;
  }
  importStatus();
  const picked = await pickZip();
  if (picked) await importZip(picked);
};

async function importZip({ file, handle }) {
  if (importing || exportRunning) return;
  importing = true;
  $('import').disabled = true;
  try {
    importStatus(`Reading ${file.name}…`);
    const reader = await ZipReader.open(file);
    const prefix = projectPrefix(reader);
    const missing = (sha) => photoPaths(prefix, sha).filter((p) => !reader.entries.has(p)).map((p) => p.slice(prefix.length));
    const { rows, errors } = await checkCsv(await reader.text(`${prefix}photos.csv`), missing);
    if (errors) {
      importStatus(el('span', { className: 'warn', textContent: `Nothing imported: ${file.name} has problems.` }),
        el('ul', {}, ...errors.map((m) => el('li', { textContent: m }))), closeButton(() => importStatus()));
      return;
    }

    // Thumbnails first (into IndexedDB), then the records: the selection only changes
    // once everything is in place.
    const progress = el('progress', { max: rows.length, value: 0 });
    importStatus(`Importing ${rows.length} photos…`, progress);
    const ratios = new Map();
    for (let i = 0; i < rows.length; i += 100) {
      const batch = await Promise.all(rows.slice(i, i + 100).map(async ({ sha }) => {
        const buf = await (await reader.blob(`${prefix}thumbnail/${sha}.webp`)).arrayBuffer();
        const size = webpSize(buf);
        if (size?.[0]) ratios.set(sha, size[1] / size[0]);
        return [sha, new Blob([buf], { type: 'image/webp' })];
      }));
      await putThumbs(batch);
      progress.value = i + batch.length;
    }
    reloadThumbUrls();
    await saveSource({ handle, name: file.name, size: file.size })
      .catch((e) => {
        console.warn('[World Oyster] Couldn\'t save the zip\'s file handle (the zip can\'t be remembered):', e?.name, e?.message);
        return saveSource({ handle: null, name: file.name, size: file.size });
      })
      .catch(() => {});
    if (handle) console.info('[World Oyster] Zip file handle saved: it can be read again after the panel is reopened.');
    forgetZip();
    zipChannel.postMessage({ type: 'forget' }); // other panels drop the previous zip
    await useZip(file, reader);

    const addedAt = Date.now();
    const items = {};
    for (const r of rows) {
      items[SEL_PREFIX + r.id] = {
        ...r, account: null, thumb: null, preview: null, status: 'ok', error: null, addedAt,
        imported: true, ratio: ratios.get(r.sha) ?? null,
      };
    }
    const old = (await loadSelection()).map((r) => SEL_PREFIX + r.id).filter((k) => !(k in items));
    if (!exportRunning) old.push('exportProgress');
    await chrome.storage.local.remove(old);
    await chrome.storage.local.set(items);
    importStatus(`Imported ${rows.length} photos from ${file.name}.`, closeButton(() => importStatus()));
  } catch (err) {
    importStatus(el('span', { className: 'warn', textContent: `Import failed: ${err.message || err}` }), closeButton(() => importStatus()));
  } finally {
    importing = false;
    $('import').disabled = exportRunning;
  }
}

// Thumbnails of photos no longer imported (removed, cleared, replaced) are deleted a
// little after the selection settles.
let cleanupTimer = 0;
function scheduleThumbCleanup(all) {
  clearTimeout(cleanupTimer);
  cleanupTimer = setTimeout(() => {
    if (!importing) collectThumbs(new Set(all.filter((r) => r.imported).map((r) => r.sha))).catch(() => {});
  }, 5000);
}

$('enabled').onchange = (e) => chrome.storage.local.set({ enabled: e.target.checked });

// ---------- sort order ----------
// By date taken: newest first (default) or oldest first. Kept in storage ("sortOrder"),
// so every panel uses the same order and it survives reopening the panel.

let newestFirst = true;
let sortChanged = false;

function renderSort() {
  const btn = $('sort');
  $('sort-label').textContent = newestFirst ? 'Newest' : 'Oldest';
  btn.classList.toggle('oldest', !newestFirst);
  btn.title = newestFirst ? 'Sorted by date, newest first. Click for oldest first' : 'Sorted by date, oldest first. Click for newest first';
}

$('sort').onclick = () => chrome.storage.local.set({ sortOrder: newestFirst ? 'oldest' : 'newest' });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if ('enabled' in changes) $('enabled').checked = changes.enabled.newValue !== false;
  if ('exportProgress' in changes) renderExport(changes.exportProgress.newValue);
  if ('sortOrder' in changes) {
    newestFirst = changes.sortOrder.newValue !== 'oldest';
    sortChanged = true;
    renderSort();
  }
  if ('sortOrder' in changes || Object.keys(changes).some((k) => k.startsWith(SEL_PREFIX))) render();
});

chrome.storage.local.get(['enabled', 'sortOrder']).then(({ enabled, sortOrder }) => {
  $('enabled').checked = enabled !== false;
  newestFirst = sortOrder !== 'oldest';
  renderSort();
  render();
});
