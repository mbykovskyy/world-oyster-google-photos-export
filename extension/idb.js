// The side panel's IndexedDB (extension origin; the Google Photos tab can't see it):
//   thumbnails: sha -> { blob, at }   imported photos' thumbnail/<sha>.webp, too big for
//                                     chrome.storage (~25 KB each, thousands of them)
//   source:     'zip' -> { handle, name, size }   the imported zip, for copying its photos
//                                     into exports; handle only if the file picker gave one

const DB = 'world-oyster';
const GC_GRACE_MS = 10 * 60 * 1000; // never collect thumbnails this new (an import may be mid-way)

let dbPromise = null;
function db() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 2);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('thumbnails')) d.createObjectStore('thumbnails');
      if (!d.objectStoreNames.contains('source')) d.createObjectStore('source');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

// Runs fn(store) in one transaction; resolves with fn's request result once committed.
function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
  }));
}

// ---------- thumbnails ----------

// entries: [[sha, blob], ...]
export function putThumbs(entries) {
  const at = Date.now();
  return tx('thumbnails', 'readwrite', (s) => { for (const [sha, blob] of entries) s.put({ blob, at }, sha); });
}

// Object URLs for the panel's <img>s, made once per sha and reused across re-renders.
const urls = new Map(); // sha -> object URL
let loaded = null;
export function thumbUrls() {
  loaded ||= db().then((d) => new Promise((resolve, reject) => {
    const req = d.transaction('thumbnails').objectStore('thumbnails').openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve(urls);
      if (!urls.has(c.key)) urls.set(c.key, URL.createObjectURL(c.value.blob));
      c.continue();
    };
    req.onerror = () => reject(req.error);
  }));
  return loaded.catch(() => { loaded = null; return urls; });
}

// After an import: pick up the new thumbnails on the next thumbUrls().
export function reloadThumbUrls() { loaded = null; }

// Delete thumbnails no longer used by any imported photo (removed, cleared, re-imported).
export function collectThumbs(keep) {
  const now = Date.now();
  return tx('thumbnails', 'readwrite', (s) => {
    const req = s.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return;
      if (!keep.has(c.key) && now - c.value.at > GC_GRACE_MS) {
        c.delete();
        const url = urls.get(c.key);
        if (url) { URL.revokeObjectURL(url); urls.delete(c.key); }
      }
      c.continue();
    };
  });
}

// ---------- the imported zip ----------

export const saveSource = (source) => tx('source', 'readwrite', (s) => s.put(source, 'zip'));
export const loadSource = () => tx('source', 'readonly', (s) => s.get('zip')).catch(() => null);
export const clearSource = () => tx('source', 'readwrite', (s) => s.delete('zip')).catch(() => {});
