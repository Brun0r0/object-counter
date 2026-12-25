/** Saved counts, kept only on this device (IndexedDB). */
const STORE = 'counts';

function open() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('object-counter', 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run(mode, action) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

/** entry: { name, date, total, corrections, photo, thumbnail, markers, radius } */
export const saveCount = (entry) => run('readwrite', (store) => store.add(entry));
export const deleteCount = (id) => run('readwrite', (store) => store.delete(id));
export const listCounts = async () => (await run('readonly', (store) => store.getAll())).reverse();
