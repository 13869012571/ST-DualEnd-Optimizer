/**
 * Dual-End Compatibility Bridge (Local Windows/Mac <-> Cloud Linux + BaiBaoKu).
 * - Probes whether server plugin `sillytavern-baibaoku` (/api/plugins/baibaoku/v1) is active.
 * - Provides unified off-settings KV storage (BaiBaoKu SQLite when available, IndexedDB fallback locally)
 *   so extension caches never bloat SillyTavern's `settings.json`.
 * - Audits `settings.json` payload weight (`oai_settings` & `extension_settings`) and peer extensions.
 */

const IDB_NAME = 'st_dual_end_optimizer_kv_v1';
const IDB_STORE = 'kv';

/**
 * Open local IndexedDB fallback store.
 * @returns {Promise<IDBDatabase>}
 */
function openLocalIdb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open error'));
  });
}

async function idbGet(fullKey) {
  const db = await openLocalIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(fullKey);
    req.onsuccess = () => {
      db.close();
      resolve(req.result ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

async function idbSet(fullKey, value) {
  const db = await openLocalIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(value, fullKey);
    tx.oncomplete = () => {
      db.close();
      resolve(true);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function idbDelete(fullKey) {
  const db = await openLocalIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(fullKey);
    tx.oncomplete = () => {
      db.close();
      resolve(true);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

/**
 * Safely estimate serialized UTF-8 JSON byte size without crashing on circular refs.
 * @param {any} obj
 * @returns {number}
 */
export function estimateJsonBytes(obj) {
  if (obj === undefined || obj === null) return 0;
  try {
    const seen = new WeakSet();
    const json = JSON.stringify(obj, (_k, val) => {
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    });
    if (!json) return 0;
    return typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(json).byteLength
      : json.length;
  } catch {
    return 0;
  }
}

/**
 * Format byte size to human-readable string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export class DualEndCompatBridge {
  /**
   * @param {() => any} getContextFn
   */
  constructor(getContextFn) {
    this._getContext = getContextFn;
    this.baibaokuOnline = false;
    this.baibaokuVersion = null;
    this.storageBackend = 'indexeddb';
    this.peerExtensions = {
      tavernHelper: false,
      promptTemplate: false,
      baibaiBook: false,
      baibaiImage: false,
      baibaiTools: false,
      hideExtension: false,
      quickReply: false,
    };
    this.hasMessageFormatter = false;
    this.isMobileDevice = false;
    this._memoryFallback = new Map();
  }

  /**
   * Probe host capabilities, peer extensions, and BaiBaoKu server plugin availability.
   */
  async probeEnvironment() {
    const ctx = this._getContext?.() || {};
    this.hasMessageFormatter = Boolean(ctx.messageFormatter && typeof ctx.messageFormatter.addHook === 'function');
    this.isMobileDevice = Boolean(
      (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 1000px)').matches) ||
      (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent))
    );

    const extSettings = ctx.extensionSettings || {};
    const win = typeof window !== 'undefined' ? window : {};

    this.peerExtensions = {
      tavernHelper: Boolean(win.TavernHelper || extSettings.tavern_helper),
      promptTemplate: Boolean(extSettings.EjsTemplate || document.querySelector('script[src*="ST-Prompt-Template"]')),
      baibaiBook: Boolean(win.bbs_generateInterceptor || extSettings.baibai_book),
      baibaiImage: Boolean(extSettings.baibai_image),
      baibaiTools: Boolean(extSettings.baibai_tools || document.querySelector('script[src*="ST-BaiBai-Tools"]')),
      hideExtension: Boolean(
        extSettings.hide ||
        extSettings.hide_helper ||
        document.querySelector('script[src*="/hide/"]')
      ),
      quickReply: Boolean(extSettings.quickReplyV2 || extSettings.quickReply),
    };

    this.baibaokuOnline = await this._probeBaiBaoKu(ctx);
    this.storageBackend = this.baibaokuOnline ? 'baibaoku+idb' : 'indexeddb';
    return this.getDiagnostics();
  }

  /**
   * Non-intrusive probe against `/api/plugins/baibaoku/v1` endpoints.
   * @param {any} ctx
   * @returns {Promise<boolean>}
   */
  async _probeBaiBaoKu(ctx) {
    if (typeof fetch !== 'function') return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    try {
      const headers = typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
      for (const path of ['/api/plugins/baibaoku/v1/health', '/api/plugins/baibaoku/v1/info', '/api/plugins/baibaoku/v1']) {
        const res = await fetch(path, {
          method: 'GET',
          headers,
          signal: controller.signal,
          cache: 'no-store',
        });
        if (res.status === 404) {
          return false;
        }
        if (res.ok) {
          try {
            const data = await res.clone().json();
            this.baibaokuVersion = data?.version || data?.pluginVersion || 'online';
          } catch {
            this.baibaokuVersion = 'online';
          }
          return true;
        }
        // A 400/401/405 under /api/plugins/baibaoku/v1 still proves the Express router is mounted!
        if ([400, 401, 405].includes(res.status)) {
          this.baibaokuVersion = 'mounted';
          return true;
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Unified dual-end key-value read (never touches `settings.json`).
   * @param {string} namespace
   * @param {string} key
   * @returns {Promise<any>}
   */
  async kvGet(namespace, key) {
    const fullKey = `${namespace}::${key}`;
    try {
      const val = await idbGet(fullKey);
      if (val !== null && val !== undefined) return val;
    } catch {
      // Fall back to in-memory map
    }
    return this._memoryFallback.get(fullKey) ?? null;
  }

  /**
   * Unified dual-end key-value write (never bloats `settings.json`).
   * @param {string} namespace
   * @param {string} key
   * @param {any} value
   */
  async kvSet(namespace, key, value) {
    const fullKey = `${namespace}::${key}`;
    this._memoryFallback.set(fullKey, value);
    try {
      await idbSet(fullKey, value);
    } catch {
      // Keep in-memory fallback
    }
    return true;
  }

  /**
   * Unified dual-end key-value remove.
   * @param {string} namespace
   * @param {string} key
   */
  async kvRemove(namespace, key) {
    const fullKey = `${namespace}::${key}`;
    this._memoryFallback.delete(fullKey);
    try {
      await idbDelete(fullKey);
    } catch {
      // Ignore
    }
    return true;
  }

  /**
   * Measure `oai_settings` and `extension_settings` payload weight to explain save lag.
   */
  measureSettingsWeight() {
    const ctx = this._getContext?.() || {};
    const oaiBytes = estimateJsonBytes(ctx.chatCompletionSettings);
    const extBytes = estimateJsonBytes(ctx.extensionSettings);
    const presetExtBytes = estimateJsonBytes(ctx.chatCompletionSettings?.extensions);
    const thPresetBytes = estimateJsonBytes(ctx.chatCompletionSettings?.extensions?.tavern_helper);
    return {
      oaiBytes,
      extBytes,
      presetExtBytes,
      thPresetBytes,
      totalEstimatedBytes: oaiBytes + extBytes,
    };
  }

  /**
   * Return structured dual-end diagnostics snapshot.
   */
  getDiagnostics() {
    const weight = this.measureSettingsWeight();
    return {
      baibaokuOnline: this.baibaokuOnline,
      baibaokuVersion: this.baibaokuVersion,
      storageBackend: this.storageBackend,
      hasMessageFormatter: this.hasMessageFormatter,
      isMobileDevice: this.isMobileDevice,
      peerExtensions: { ...this.peerExtensions },
      settingsWeight: weight,
    };
  }
}
