// Small IndexedDB wrapper. Everything stays on this laptop.
//   media: { id, name, type, blob, thumb (small JPEG blob), w, h, dur }
//   shows: { id, name, sections: [{id,name}], slides: [...], homeMedia, updatedAt }
//   meta:  { key, value }
// The database name is separate from Cue Pad's: both apps share one origin on
// GitHub Pages, so they also share IndexedDB.

const DB_NAME = 'cpwt-slides';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ['media', 'shows']) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export async function getAll(name) { return wrap((await store(name)).getAll()); }
export async function getAllKeys(name) { return wrap((await store(name)).getAllKeys()); }
export async function get(name, key) { return wrap((await store(name)).get(key)); }
export async function put(name, value) { return wrap((await store(name, 'readwrite')).put(value)); }
export async function del(name, key) { return wrap((await store(name, 'readwrite')).delete(key)); }

export async function getMeta(key, fallback = null) {
  const row = await get('meta', key);
  return row ? row.value : fallback;
}

export async function setMeta(key, value) {
  return put('meta', { key, value });
}

export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
  } catch {}
  return false;
}

// Media rows that no show refers to any more. Only run at start-up, never
// during a show, so a slide that was deleted while live keeps its picture.
export async function removeUnusedMedia() {
  const shows = await getAll('shows');
  const used = new Set();
  for (const s of shows) {
    if (s.homeMedia) used.add(s.homeMedia);
    for (const sl of s.slides || []) used.add(sl.media);
  }
  let removed = 0;
  for (const id of await getAllKeys('media')) {
    if (!used.has(id)) { await del('media', id); removed++; }
  }
  return removed;
}
