// A small wrapper around IndexedDB: what this device keeps when the connection is gone.
// "outbox" holds orders that were not sent yet, "cache" the last loaded screens.
type StoreName = 'outbox' | 'cache';

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('pos', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('outbox', { keyPath: 'id' });
      request.result.createObjectStore('cache');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      opening = null;
      reject(request.error);
    };
  });
  return opening;
}

async function run<T>(name: StoreName, mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(name, mode);
    const request = work(transaction.objectStore(name));
    // Resolved once written to disk, not when the request is merely accepted.
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export const store = {
  all: <T>(name: StoreName) => run<T[]>(name, 'readonly', (s) => s.getAll() as IDBRequest<T[]>),
  get: <T>(name: StoreName, key: string) => run<T | undefined>(name, 'readonly', (s) => s.get(key)),
  put: (name: StoreName, value: unknown, key?: string) => run(name, 'readwrite', (s) => s.put(value, key)),
  delete: (name: StoreName, key: string) => run(name, 'readwrite', (s) => s.delete(key)),
  clear: (name: StoreName) => run(name, 'readwrite', (s) => s.clear()),
};
