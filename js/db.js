// Archivio locale sul telefono (IndexedDB): giri, foto e impostazioni.
// Nessun dato esce dal telefono, tranne gli indirizzi mandati ai servizi di mappe.

const DB_NAME = 'giro';
const VERSION = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('routes')) {
        const s = db.createObjectStore('routes', { keyPath: 'id' });
        s.createIndex('date', 'date');
      }
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    const r = fn(s);
    if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const db = {
  getRoute: id => tx('routes', 'readonly', s => s.get(id)),
  putRoute: route => tx('routes', 'readwrite', s => s.put(route)),
  deleteRoute: id => tx('routes', 'readwrite', s => s.delete(id)),
  allRoutes: () => tx('routes', 'readonly', s => s.getAll()),

  getPhoto: id => tx('photos', 'readonly', s => s.get(id)),
  putPhoto: photo => tx('photos', 'readwrite', s => s.put(photo)),
  deletePhoto: id => tx('photos', 'readwrite', s => s.delete(id)),
  allPhotos: () => tx('photos', 'readonly', s => s.getAll()),

  get: key => tx('kv', 'readonly', s => s.get(key)),
  set: (key, value) => tx('kv', 'readwrite', s => s.put(value, key)),
};

// Chiede al sistema di non cancellare mai i dati dell'app.
export async function persist() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch { /* non supportato */ }
}

export async function usage() {
  try { return await navigator.storage.estimate(); } catch { return null; }
}
