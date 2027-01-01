// Structured cloning preserves directory handles without copying local files.
export type SavedProject = { id: string; label: string } & (
  | { source: 'direct'; root: FileSystemDirectoryHandle }
  | { source: 'opfs' }
  | { source: 'copy'; archive: Uint8Array }
);

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open('loom-workbench-project', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('projects');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Cannot open project storage.'));
  });
}

export async function savedProject(
  change?: (last: SavedProject | undefined) => SavedProject | undefined,
): Promise<SavedProject | undefined> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('projects', change ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('projects');
      const read = store.get('last');
      let result: SavedProject | undefined;
      read.onsuccess = () => {
        const last = read.result as SavedProject | undefined;
        result = change ? change(last) : last;
        if (!change || last === result) return;
        if (result) store.put(result, 'last');
        else store.delete('last');
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('Project storage unavailable.'));
    });
  } finally {
    db.close();
  }
}
