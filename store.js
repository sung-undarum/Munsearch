// 이 기기의 브라우저(IndexedDB)에만 저장한다.
let db;
const open = () => (db ??= new Promise((ok, no) => {
  const r = indexedDB.open('capture-search', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('sources', { keyPath: 'id' });
    r.result.createObjectStore('images', { keyPath: 'id' });
    r.result.createObjectStore('previews');
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
}));

async function tx(names, mode, fn) {
  const t = (await open()).transaction(names, mode);
  const out = fn(...[].concat(names).map((n) => t.objectStore(n)));
  return new Promise((ok, no) => {
    t.oncomplete = () => ok(out?.result);
    t.onerror = t.onabort = () => no(t.error);
  });
}

export const all = (name) => tx(name, 'readonly', (s) => s.getAll());
export const put = (name, ...items) => tx(name, 'readwrite', (s) => { items.forEach((i) => s.put(i)); });
export const removeSource = (id) => tx('sources', 'readwrite', (s) => { s.delete(id); });
export const removeImages = (ids) => tx(['images', 'previews'], 'readwrite', (a, b) => { ids.forEach((i) => { a.delete(i); b.delete(i); }); });
export const saveResult = (im, preview) => tx(['images', 'previews'], 'readwrite', (a, b) => { a.put(im); b.put(preview, im.id); });
export const preview = (id) => tx('previews', 'readonly', (s) => s.get(id));
export const savePreview = (id, blob) => tx('previews', 'readwrite', (s) => { s.put(blob, id); });
