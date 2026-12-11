(function () {
  'use strict';

  const dbName = 'shipment-camera';
  const syncTag = 'shipment-photo-upload';
  const dayFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  let database;
  let sending;

  function seoulDay(date) {
    const parts = Object.fromEntries(dayFormatter.formatToParts(date).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function openDB() {
    if (!database) {
      database = new Promise((resolve, reject) => {
        const request = indexedDB.open(dbName, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore('captures', { keyPath: 'id' })
            .createIndex('byStatusAndTime', ['status', 'capturedAt']);
          db.createObjectStore('settings');
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); database = undefined; };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
      }).catch(error => { database = undefined; throw error; });
    }
    return database;
  }

  async function transact(store, mode, run) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const request = run(tx.objectStore(store));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || request.error);
    });
  }

  const byStatus = status => IDBKeyRange.bound([status, ''], [status, '\uffff']);
  const readSettings = () => transact('settings', 'readonly', store => store.get('upload'));
  const saveSettings = settings => transact('settings', 'readwrite', store => store.put(settings, 'upload'));
  const storeCapture = capture => transact('captures', 'readwrite', store => store.add(capture));

  async function saveCapture(blob, code, captured) {
    const capture = {
      id: crypto.randomUUID(), code, capturedAt: captured.toISOString(), day: seoulDay(captured), status: 'pending', blob
    };
    await storeCapture(capture);
    return capture;
  }

  async function totals() {
    const [count, pending, failed] = await Promise.all([
      transact('captures', 'readonly', store => store.count()),
      transact('captures', 'readonly', store => store.index('byStatusAndTime').count(byStatus('pending'))),
      transact('captures', 'readonly', store => store.index('byStatusAndTime').count(byStatus('failed')))
    ]);
    return { count, pending, failed };
  }

  async function finish(capture, result, status) {
    await transact('captures', 'readwrite', store => {
      const request = store.get(capture.id);
      request.onsuccess = () => {
        const current = request.result;
        if (!current || current.status === 'sent') return;
        if (status === 'sent') delete current.blob;
        store.put({ ...current, status, upload: result });
      };
      return request;
    });
  }

  async function drain(onProgress) {
    const settings = await readSettings();
    if (!settings) return 'setup';
    if (navigator.onLine === false) return 'offline';

    while (true) {
      const [capture] = await transact('captures', 'readonly', store =>
        store.index('byStatusAndTime').getAll(byStatus('pending'), 1));
      if (!capture) return 'sent';
      const form = new FormData();
      form.set('id', capture.id);
      form.set('capturedAt', capture.capturedAt);
      form.set('code', capture.code);
      form.set('photo', capture.blob, 'capture.jpg');

      let response;
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 30000);
      try {
        response = await fetch(settings.endpoint, {
          method: 'POST', body: form, headers: { Authorization: `Bearer ${settings.key}` },
          cache: 'no-store', credentials: 'omit', redirect: 'error', signal: abort.signal
        });
      } catch {
        return 'retry';
      } finally {
        clearTimeout(timeout);
      }
      if (response.status === 401 || response.status === 403) return 'unauthorized';
      if ([400, 409, 413, 415, 422].includes(response.status)) {
        await finish(capture, { error: response.status }, 'failed');
      } else if (response.ok) {
        const receipt = await response.json().catch(() => null);
        if (receipt?.id !== capture.id || receipt.day !== capture.day || !receipt.fileId) return 'retry';
        await finish(capture, receipt, 'sent');
      } else {
        return 'retry';
      }
      await onProgress?.();
    }
  }

  function flush(onProgress) {
    if (!sending) {
      const task = () => drain(onProgress);
      sending = (navigator.locks ? navigator.locks.request(syncTag, task) : task())
        .finally(() => { sending = undefined; });
    }
    return sending;
  }

  self.ShipmentQueue = { flush, readSettings, saveSettings, saveCapture, syncTag, totals };
})();
