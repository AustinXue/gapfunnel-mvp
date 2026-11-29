import type { ByokSettings, DocumentPages, PersistedWorkspace } from './types';

export const WORKSPACE_STORAGE_KEY = 'gapfunnel_workspace_v1';
export const BYOK_STORAGE_KEY = 'gapfunnel_byok_v1';

const IDB_NAME = 'gapfunnel_pdf_pages_v1';
const IDB_VERSION = 1;
const IDB_STORE = 'pages';

// In-memory fallback cache (also speeds up repeat drawer reads)
const memoryLocalPages = new Map<string, DocumentPages>();

export function loadWorkspace(): PersistedWorkspace | null {
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedWorkspace;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveWorkspace(data: PersistedWorkspace): boolean {
  try {
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

export function clearWorkspaceStorage(): void {
  try {
    localStorage.removeItem(WORKSPACE_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function loadByokSettings(): ByokSettings {
  const defaults: ByokSettings = {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    concurrency: 3,
    useProxy: false,
  };
  try {
    const raw = localStorage.getItem(BYOK_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ByokSettings>;
    return {
      baseUrl: parsed.baseUrl || defaults.baseUrl,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
      model: parsed.model || defaults.model,
      concurrency:
        typeof parsed.concurrency === 'number' && parsed.concurrency >= 1 && parsed.concurrency <= 5
          ? parsed.concurrency
          : 3,
      useProxy: Boolean(parsed.useProxy),
    };
  } catch {
    return defaults;
  }
}

export function saveByokSettings(settings: ByokSettings): void {
  try {
    localStorage.setItem(BYOK_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

/**
 * Completely clear stored API Key from localStorage while keeping endpoint defaults intact (AC-09).
 */
export function clearByokApiKey(): ByokSettings {
  const current = loadByokSettings();
  const updated: ByokSettings = { ...current, apiKey: '' };
  try {
    localStorage.setItem(BYOK_STORAGE_KEY, JSON.stringify(updated));
  } catch {
    // ignore
  }
  return updated;
}

function openPagesDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'doc_id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Persist local PDF extracted pages in IndexedDB with graceful quota fallback.
 */
export async function saveLocalPdfPages(
  docPages: DocumentPages
): Promise<{ persistedToIdb: boolean; quotaExceeded: boolean }> {
  memoryLocalPages.set(docPages.doc_id, docPages);
  const db = await openPagesDb();
  if (!db) return { persistedToIdb: false, quotaExceeded: false };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put(docPages);
      tx.oncomplete = () => {
        db.close();
        resolve({ persistedToIdb: true, quotaExceeded: false });
      };
      tx.onerror = () => {
        const isQuota = tx.error?.name === 'QuotaExceededError';
        db.close();
        resolve({ persistedToIdb: false, quotaExceeded: isQuota });
      };
      tx.onabort = () => {
        const isQuota = tx.error?.name === 'QuotaExceededError';
        db.close();
        resolve({ persistedToIdb: false, quotaExceeded: isQuota });
      };
    } catch (err) {
      db.close();
      const isQuota = (err as { name?: string })?.name === 'QuotaExceededError';
      resolve({ persistedToIdb: false, quotaExceeded: isQuota });
    }
  });
}

export async function getLocalPdfPages(docId: string): Promise<DocumentPages | null> {
  if (memoryLocalPages.has(docId)) {
    return memoryLocalPages.get(docId)!;
  }
  const db = await openPagesDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(docId);
      req.onsuccess = () => {
        const val = (req.result as DocumentPages | undefined) || null;
        if (val) memoryLocalPages.set(docId, val);
        db.close();
        resolve(val);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

/**
 * Delete a single local PDF's pages from both memory and IndexedDB (PRD P0-08 / R2-08 / AC-12).
 */
export async function deleteLocalPdfPages(docId: string): Promise<void> {
  memoryLocalPages.delete(docId);
  const db = await openPagesDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(docId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

/**
 * Clear all local PDF pages from both memory and IndexedDB when clearing workspace (PRD P0-08 / AC-12).
 */
export async function clearAllLocalPdfPages(): Promise<void> {
  memoryLocalPages.clear();
  const db = await openPagesDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
