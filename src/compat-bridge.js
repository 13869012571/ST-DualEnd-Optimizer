/**
 * Dual-End Compatibility Bridge (v2 Hardened)
 * - ZERO automatic boot-time requests to `/api/plugins/baibaoku/...` (eliminates red 404 console spam on Local ST!).
 * - Manual/cached probe requires strict HTTP `200 OK` + `Content-Type: application/json` + parsed JSON object
 *   (eliminates 400/401/405 reverse-proxy/auth false positives).
 * - Exposes `destroyLocalIdb()` for deterministic `cleanExtension()` uninstall cleanup.
 */

export const IDB_NAME = 'st_dual_end_optimizer_kv_v1';
const IDB_STORE = 'kv';
const PROBE_CACHE_KEY = 'baibaoku_probe_v2';

/**
 * Module-level tombstone flag (`[P1-1]` Round 3 root-cause lock):
 * Set synchronously at the start of `destroyLocalIdb()` during `cleanExtension()` so NO late in-flight
 * `idbGetRaw`/`idbSetRaw`/`idbDeleteRaw`/`idbDeleteByPrefix` call can EVER invoke `indexedDB.open` and resurrect
 * a deleted database; cleared explicitly by `allowLocalIdbOpen()` on fresh extension activation/boot.
 */
let _idbTombstoned = false;

export function allowLocalIdbOpen() {
  _idbTombstoned = false;
}

function openLocalIdb() {
  return new Promise((resolve, reject) => {
    if (_idbTombstoned) {
      reject(new Error('IndexedDB tombstoned during cleanExtension'));
      return;
    }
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
    req.onsuccess = () => {
      const db = req.result;
      if (_idbTombstoned) {
        try {
          db?.close?.();
        } catch {
          // Ignore close error
        }
        reject(new Error('IndexedDB tombstoned during cleanExtension'));
        return;
      }
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('IndexedDB open error'));
  });
}

export async function idbGetRaw(fullKey) {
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

export async function idbSetRaw(fullKey, value) {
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

export async function idbDeleteRaw(fullKey) {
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
 * Delete all keys starting with `prefix` inside the shared `v1` `'kv'` object store.
 * @param {string} prefix
 * @returns {Promise<number>} Number of deleted records
 */
export async function idbDeleteByPrefix(prefix) {
  if (!prefix) return 0;
  const db = await openLocalIdb();
  return new Promise((resolve, reject) => {
    let deleted = 0;
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) {
          cursor.delete();
          deleted += 1;
        }
        cursor.continue();
      }
    };
    tx.oncomplete = () => {
      db.close();
      resolve(deleted);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

/**
 * Delete the extension's IndexedDB database on `clean` / uninstall.
 * @returns {Promise<void>}
 */
export function destroyLocalIdb() {
  _idbTombstoned = true;
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve();
      return;
    }
    try {
      const req = indexedDB.deleteDatabase(IDB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Compute exact UTF-8 byte length of a JS string without allocating a multi-MB Uint8Array copy.
 * @param {string} str
 * @returns {number}
 */
export function utf8ByteLengthFast(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(str, 'utf8');
  }
  if (typeof Blob === 'function') {
    return new Blob([str]).size;
  }
  return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(str).byteLength : str.length;
}

/**
 * Safely estimate serialized UTF-8 JSON byte size:
 * - Fast path: native C++ `JSON.stringify(obj)` (no JS replacer callback overhead) + zero-copy `utf8ByteLengthFast`.
 * - Fallback path: `WeakSet` circular-reference replacer only when `JSON.stringify` throws.
 * @param {any} obj
 * @returns {number}
 */
export function estimateJsonBytes(obj) {
  if (obj === undefined || obj === null) return 0;
  try {
    const fastJson = JSON.stringify(obj);
    return fastJson ? utf8ByteLengthFast(fastJson) : 0;
  } catch {
    try {
      const seen = new WeakSet();
      const safeJson = JSON.stringify(obj, (_k, val) => {
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        return val;
      });
      return safeJson ? utf8ByteLengthFast(safeJson) : 0;
    } catch {
      return 0;
    }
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

/**
 * Validate whether an HTTP response strictly proves `sillytavern-baibaoku` JSON API is mounted and online.
 * Never treats 400/401/403/404/405/500 gateway responses as positive.
 * @param {Response} res
 * @returns {Promise<{ online: boolean, version: string | null }>}
 */
export async function verifyBaiBaoKuResponse(res) {
  if (!res || res.status !== 200) {
    return { online: false, version: null };
  }
  const ctype = String(res.headers?.get('content-type') || '').toLowerCase();
  if (!ctype.includes('application/json')) {
    return { online: false, version: null };
  }
  try {
    const data = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { online: false, version: null };
    }
    const ver = data.version || data.pluginVersion || (data.ok === true || data.status === 'ok' ? 'online' : null);
    if (!ver && !('plugin' in data) && !('name' in data) && !('databases' in data)) {
      return { online: false, version: null };
    }
    return { online: true, version: String(ver || 'online') };
  } catch {
    return { online: false, version: null };
  }
}

export class DualEndCompatBridge {
  /**
   * @param {() => any} getContextFn
   */
  constructor(getContextFn) {
    this._getContext = getContextFn;
    this.baibaokuOnline = false;
    this.baibaokuVersion = null;
    this.baibaokuProbedAt = null;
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
    /** @type {{ measuredAt: number, oaiBytes: number, extBytes: number, thPresetBytes: number } | null} */
    this._heavyWeightCache = null;
  }

  /**
   * Refresh environment capabilities. By default (`manualNetworkProbe = false`), performs ZERO network calls
   * so Local SillyTavern never logs a 404 in DevTools.
   * @param {{ manualNetworkProbe?: boolean }} [options]
   */
  async probeEnvironment({ manualNetworkProbe = false } = {}) {
    const ctx = this._getContext?.() || {};
    this.hasMessageFormatter = Boolean(ctx.messageFormatter && typeof ctx.messageFormatter.addHook === 'function');
    this.isMobileDevice = Boolean(
      (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 1000px)').matches) ||
      (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent))
    );

    const extSettings = ctx.extensionSettings || {};
    const win = typeof window !== 'undefined' ? window : {};
    const hasDoc = typeof document !== 'undefined';

    this.peerExtensions = {
      tavernHelper: Boolean(win.TavernHelper || extSettings.tavern_helper),
      promptTemplate: Boolean(extSettings.EjsTemplate || (hasDoc && document.querySelector('script[src*="ST-Prompt-Template"]'))),
      baibaiBook: Boolean(win.bbs_generateInterceptor || extSettings.baibai_book),
      baibaiImage: Boolean(extSettings.baibai_image),
      baibaiTools: Boolean(extSettings.baibai_tools || (hasDoc && document.querySelector('script[src*="ST-BaiBai-Tools"]'))),
      hideExtension: Boolean(
        extSettings.hide ||
        extSettings.hide_helper ||
        (hasDoc && document.querySelector('script[src*="/hide/"]'))
      ),
      quickReply: Boolean(extSettings.quickReplyV2 || extSettings.quickReply),
    };

    if (manualNetworkProbe) {
      const result = await this._probeBaiBaoKuExplicit(ctx);
      this.baibaokuOnline = result.online;
      this.baibaokuVersion = result.version;
      this.baibaokuProbedAt = new Date().toISOString();
      await this.kvSet('__meta__', PROBE_CACHE_KEY, {
        online: this.baibaokuOnline,
        version: this.baibaokuVersion,
        probedAt: this.baibaokuProbedAt,
      });
    } else if (this.baibaokuProbedAt === null) {
      const cached = await this.kvGet('__meta__', PROBE_CACHE_KEY);
      if (cached && typeof cached === 'object') {
        this.baibaokuOnline = Boolean(cached.online);
        this.baibaokuVersion = cached.version || null;
        this.baibaokuProbedAt = cached.probedAt || null;
      }
    }

    this.storageBackend = this.baibaokuOnline ? 'baibaoku-detected+idb' : 'indexeddb';
    return this.getDiagnostics({ includeHeavyJson: false });
  }

  /**
   * Explicit user-triggered probe against `/api/plugins/baibaoku/v1`.
   * @param {any} ctx
   * @returns {Promise<{ online: boolean, version: string | null }>}
   */
  async _probeBaiBaoKuExplicit(ctx) {
    if (typeof fetch !== 'function') return { online: false, version: null };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const headers = typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
      for (const endpoint of ['/api/plugins/baibaoku/v1/health', '/api/plugins/baibaoku/v1/info']) {
        const res = await fetch(endpoint, {
          method: 'GET',
          headers,
          signal: controller.signal,
          cache: 'no-store',
        });
        if (res.status === 404) {
          return { online: false, version: null };
        }
        const checked = await verifyBaiBaoKuResponse(res);
        if (checked.online) return checked;
      }
      return { online: false, version: null };
    } catch {
      return { online: false, version: null };
    } finally {
      clearTimeout(timer);
    }
  }

  async kvGet(namespace, key) {
    const fullKey = `${namespace}::${key}`;
    try {
      const val = await idbGetRaw(fullKey);
      if (val !== null && val !== undefined) return val;
    } catch {
      // Fall back to in-memory map
    }
    return this._memoryFallback.get(fullKey) ?? null;
  }

  async kvSet(namespace, key, value) {
    const fullKey = `${namespace}::${key}`;
    this._memoryFallback.set(fullKey, value);
    try {
      await idbSetRaw(fullKey, value);
    } catch {
      // Keep in-memory fallback
    }
    return true;
  }

  async kvRemove(namespace, key) {
    const fullKey = `${namespace}::${key}`;
    this._memoryFallback.delete(fullKey);
    try {
      await idbDeleteRaw(fullKey);
    } catch {
      // Ignore
    }
    return true;
  }

  /**
   * Measure host settings weight.
   * When `includeHeavyJson === false` (closed drawer at boot), skips multi-MB `oai_settings`/`extension_settings`
   * serialization so `APP_READY` stays sub-millisecond; computes and caches for 15s when drawer opens or refreshes.
   * @param {{ includeHeavyJson?: boolean, forceRefreshHeavy?: boolean }} [options]
   */
  measureSettingsWeight({ includeHeavyJson = true, forceRefreshHeavy = false } = {}) {
    const ctx = this._getContext?.() || {};
    let oaiBytes = 0;
    let extBytes = 0;
    let thPresetBytes = 0;
    let heavyMeasured = false;

    const now = Date.now();
    if (includeHeavyJson) {
      if (!forceRefreshHeavy && this._heavyWeightCache && now - this._heavyWeightCache.measuredAt < 15000) {
        oaiBytes = this._heavyWeightCache.oaiBytes;
        extBytes = this._heavyWeightCache.extBytes;
        thPresetBytes = this._heavyWeightCache.thPresetBytes;
        heavyMeasured = true;
      } else {
        oaiBytes = estimateJsonBytes(ctx.chatCompletionSettings);
        extBytes = estimateJsonBytes(ctx.extensionSettings);
        thPresetBytes = estimateJsonBytes(ctx.chatCompletionSettings?.extensions?.tavern_helper);
        this._heavyWeightCache = {
          measuredAt: now,
          oaiBytes,
          extBytes,
          thPresetBytes,
        };
        heavyMeasured = true;
      }
    } else if (this._heavyWeightCache) {
      oaiBytes = this._heavyWeightCache.oaiBytes;
      extBytes = this._heavyWeightCache.extBytes;
      thPresetBytes = this._heavyWeightCache.thPresetBytes;
      heavyMeasured = true;
    }

    const thRenderDepth =
      ctx.extensionSettings?.tavern_helper?.iframe_render?.depth ??
      ctx.extensionSettings?.tavern_helper?.render?.depth ??
      null;
    const chatTruncation =
      typeof ctx.powerUserSettings?.chat_truncation === 'number'
        ? ctx.powerUserSettings.chat_truncation
        : null;
    const streamingFps =
      typeof ctx.powerUserSettings?.streaming_fps === 'number'
        ? ctx.powerUserSettings.streaming_fps
        : null;
    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    const characterCount = chars.length;
    const shallowCharacterCount = chars.filter((c) => c?.shallow === true).length;
    const lazyLoadActive = characterCount > 1 ? shallowCharacterCount > 0 : null;
    return {
      oaiBytes,
      extBytes,
      thPresetBytes,
      heavyMeasured,
      thRenderDepth,
      chatTruncation,
      streamingFps,
      characterCount,
      shallowCharacterCount,
      lazyLoadActive,
      totalEstimatedBytes: oaiBytes + extBytes,
    };
  }

  /**
   * @param {{ includeHeavyJson?: boolean, forceRefreshHeavy?: boolean }} [options]
   */
  getDiagnostics(options = {}) {
    const weight = this.measureSettingsWeight(options);
    return {
      baibaokuOnline: this.baibaokuOnline,
      baibaokuVersion: this.baibaokuVersion,
      baibaokuProbedAt: this.baibaokuProbedAt,
      storageBackend: this.storageBackend,
      hasMessageFormatter: this.hasMessageFormatter,
      isMobileDevice: this.isMobileDevice,
      peerExtensions: { ...this.peerExtensions },
      settingsWeight: weight,
    };
  }
}
