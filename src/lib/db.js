// IndexedDB persistence. Everything stays on this machine, in this browser.
//
//   kv     – settings and the last-opened folder handle
//   likes  – the "Sorted photos and videos" album (one record per liked item)
//   meta   – cached EXIF/MP4 metadata, keyed by file fingerprint
//   thumbs – cached thumbnail JPEG blobs, keyed by file fingerprint

const DB_NAME = 'keepers';
const DB_VERSION = 1;
let dbp;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of ['kv', 'meta', 'thumbs']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      if (!db.objectStoreNames.contains('likes')) db.createObjectStore('likes', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

const wrap = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

async function tx(store, mode, fn) {
  const db = await open();
  const t = db.transaction(store, mode);
  const result = fn(t.objectStore(store));
  await new Promise((resolve, reject) => {
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  return result instanceof IDBRequest ? result.result : result;
}

export const kv = {
  get: async (k) => wrap((await open()).transaction('kv').objectStore('kv').get(k)),
  set: (k, v) => tx('kv', 'readwrite', (s) => s.put(v, k)),
  del: (k) => tx('kv', 'readwrite', (s) => s.delete(k)),
};

export const likes = {
  all: async () => wrap((await open()).transaction('likes').objectStore('likes').getAll()),
  put: (rec) => tx('likes', 'readwrite', (s) => s.put(rec)),
  putMany: (recs) => tx('likes', 'readwrite', (s) => recs.forEach((r) => s.put(r))),
  delMany: (keys) => tx('likes', 'readwrite', (s) => keys.forEach((k) => s.delete(k))),
};

export const metaCache = {
  async getMany(keys) {
    const db = await open();
    const store = db.transaction('meta').objectStore('meta');
    return Promise.all(keys.map((k) => wrap(store.get(k))));
  },
  putMany: (entries) => tx('meta', 'readwrite', (s) => entries.forEach(([k, v]) => s.put(v, k))),
};

export const thumbCache = {
  get: async (k) => wrap((await open()).transaction('thumbs').objectStore('thumbs').get(k)),
  put: (k, blob) => tx('thumbs', 'readwrite', (s) => s.put(blob, k)).catch(() => {}),
  clear: () => tx('thumbs', 'readwrite', (s) => s.clear()),
};

export async function clearCaches() {
  await tx('meta', 'readwrite', (s) => s.clear());
  await thumbCache.clear();
}
