/* Shared by the page and the classic Service Worker. */
(() => {
  const DATABASE = "reorsg-client-builds";
  const STORE = "release";

  async function open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Client Build database is blocked"));
    });
  }

  async function buildState(change) {
    const database = await open();
    try {
      return await new Promise((resolve, reject) => {
        const transaction = database.transaction(STORE, change ? "readwrite" : "readonly");
        const store = transaction.objectStore(STORE);
        const read = store.get("release");
        let answer, failure;
        read.onsuccess = () => {
          answer = read.result ?? {active:null, pending:null};
          if (!change) return;
          try {
            const next = change(answer);
            if (next !== undefined) {
              answer = next;
              store.put(next, "release");
            }
          } catch (error) {
            failure = error;
            transaction.abort();
          }
        };
        transaction.oncomplete = () => resolve(answer);
        transaction.onabort = () => reject(failure ?? transaction.error);
      });
    } finally {
      database.close();
    }
  }

  globalThis.reorsgClientBuildState = buildState;
})();
