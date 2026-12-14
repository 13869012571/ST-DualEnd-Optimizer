/**
 * Dual-End Compatibility Bridge & Four-State BaiBaoKu Health Sentinel (`src/compat-bridge.js` - v1.5.1)
 * - ZERO automatic requests on loopback (`localhost` / `*.localhost` / `127.0.0.1` / `[::1]` / `::1`) so Local ST
 *   DevTools console stays 100% free of 404 noise.
 * - Probes `sillytavern-baibaoku`'s real `GET /api/plugins/baibaoku/v1/status` endpoint (`ST-BaiBai-Book` contract),
 *   strictly requiring `200 OK` + `application/json` + `payload.ok === true && payload.data?.driver?.available === true`.
 * - Distinguishes `online`, `degraded` (plugin mounted but SQLite/vector driver unavailable), `regression_offline`
 *   (previously confirmed online on this origin, now returning 404), `transient` (302 SSO `opaqueredirect`, `401/403`,
 *   `502~504` gateway HTML, or timeout — zero false alarms & zero negative-cache poisoning), and `not_installed`.
 * - Exposes `destroyLocalIdb()` for deterministic `cleanExtension()` uninstall cleanup.
 */

export const IDB_NAME = 'st_dual_end_optimizer_kv_v1';
const IDB_STORE = 'kv';
export const PROBE_CACHE_KEY = 'baibaoku_probe_v3';
const LEGACY_PROBE_CACHE_KEY = 'baibaoku_probe_v2';
const NEGATIVE_PROBE_TTL_MS = 24 * 60 * 60 * 1000;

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
 * Determine whether a hostname is a local loopback origin where automatic `/v1/status` probing must stay silent.
 * Defaults to `true` when `location` is absent (e.g. Node unit tests without explicit `hostnameOverride`).
 * @param {string | null | undefined} [hostnameOverride]
 * @returns {boolean}
 */
export function isLoopbackHost(hostnameOverride) {
  const raw =
    typeof hostnameOverride === 'string'
      ? hostnameOverride
      : (typeof location !== 'undefined' && typeof location?.hostname === 'string' ? location.hostname : '');
  const h = raw.trim().toLowerCase();
  if (!h) return true;
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '127.0.0.1' ||
    h === '[::1]' ||
    h === '::1'
  );
}

/**
 * Classify an HTTP response from `GET /api/plugins/baibaoku/v1/status` strictly matching `ST-BaiBai-Book`'s
 * `Boolean(payload?.ok && payload.data?.driver?.available)` contract (`baibaoku.ts:74-78`, `store.ts:315`):
 * - `online`: `200 OK` + JSON + `payload.ok === true && payload.data?.driver?.available === true`.
 * - `degraded`: valid JSON response where `ok !== true` or `data?.driver?.available !== true` (e.g. driver ABI failure or 500 JSON).
 * - `not_found`: HTTP `404` (server plugin not mounted or `enableServerPlugins: false`).
 * - `transient`: `opaqueredirect` (`status === 0`), `redirected`, `401/403`, or non-JSON `502~504` / HTML gateway page.
 * @param {Response} res
 * @returns {Promise<{
 *   online: boolean,
 *   status: 'online' | 'degraded' | 'not_found' | 'transient',
 *   version: string | null,
 *   driverName: string | null,
 *   reason: string | null
 * }>}
 */
export async function verifyBaiBaoKuResponse(res) {
  if (
    !res ||
    res.type === 'opaqueredirect' ||
    res.redirected === true ||
    res.status === 0 ||
    res.status === 401 ||
    res.status === 403
  ) {
    return {
      online: false,
      status: 'transient',
      version: null,
      driverName: null,
      reason: `auth_or_redirect_${res?.status ?? 0}`,
    };
  }

  if (res.status === 404) {
    return {
      online: false,
      status: 'not_found',
      version: null,
      driverName: null,
      reason: 'http_404',
    };
  }

  const ctype = String(res.headers?.get('content-type') || '').toLowerCase();
  if (!ctype.includes('application/json')) {
    return {
      online: false,
      status: 'transient',
      version: null,
      driverName: null,
      reason: `non_json_http_${res.status}`,
    };
  }

  try {
    const data = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return {
        online: false,
        status: 'transient',
        version: null,
        driverName: null,
        reason: 'invalid_json_root',
      };
    }

    const inner = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : null;
    const driver = inner?.driver && typeof inner.driver === 'object' && !Array.isArray(inner.driver) ? inner.driver : null;
    const rawVer = inner?.version || data.version || inner?.pluginVersion || data.pluginVersion || null;

    if (res.status === 200 && data.ok === true && driver?.available === true) {
      const driverName =
        (typeof driver.name === 'string' && driver.name.trim()) ||
        (typeof driver.type === 'string' && driver.type.trim()) ||
        'ready';
      return {
        online: true,
        status: 'online',
        version: String(rawVer || 'v1'),
        driverName,
        reason: null,
      };
    }

    const errMsg =
      (typeof driver?.error === 'string' && driver.error.trim()) ||
      (typeof data.error?.message === 'string' && data.error.message.trim()) ||
      (typeof data.message === 'string' && data.message.trim()) ||
      (driver?.available === false ? 'driver_unavailable' : `status_not_ready_http_${res.status}`);

    return {
      online: false,
      status: 'degraded',
      version: rawVer ? String(rawVer) : null,
      driverName: null,
      reason: errMsg,
    };
  } catch {
    return {
      online: false,
      status: 'transient',
      version: null,
      driverName: null,
      reason: 'json_parse_error',
    };
  }
}

export class DualEndCompatBridge {
  /**
   * @param {() => any} getContextFn
   * @param {{ hostnameOverride?: string, fetchFn?: typeof fetch, winOverride?: any, docOverride?: any }} [options]
   */
  constructor(getContextFn, options = {}) {
    this._getContext = getContextFn;
    this._hostnameOverride = options.hostnameOverride;
    this._fetchFn = options.fetchFn;
    this._winOverride = options.winOverride;
    this._docOverride = options.docOverride;

    this.baibaokuOnline = false;
    this.baibaokuVersion = null;
    this.baibaokuDriverName = null;
    this.baibaokuProbedAt = null;
    /** @type {'unprobed' | 'online' | 'degraded' | 'regression_offline' | 'not_installed' | 'transient'} */
    this.baibaokuState = 'unprobed';
    this.baibaokuError = null;
    this.everConfirmedOnline = false;
    this.isLoopback = isLoopbackHost(this._hostnameOverride);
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

    this._cacheHydrated = false;
    this._notInstalledUntil = 0;
    this._cleanedLegacyProbeKey = false;
    this._probeSeq = 0;
    /** @type {AbortController | null} */
    this._activeProbeController = null;
  }

  /**
   * Abort any in-flight `/api/plugins/baibaoku/v1/status` fetch and invalidate pending async callbacks.
   */
  cancelActiveProbe() {
    this._probeSeq += 1;
    if (this._activeProbeController) {
      try {
        this._activeProbeController.abort();
      } catch {
        // Ignore abort error
      }
      this._activeProbeController = null;
    }
  }

  /**
   * Synchronously sample live host & peer-extension runtime markers.
   * Note (`[P1-3]`): `baibaiBook` strictly checks live runtime evidence (`bbs_generateInterceptor`, `#bbs-app-host`,
   * or `script[src*="ST-BaiBai-Book"]`), ignoring stale `extensionSettings.baibai_book` left behind after uninstall/disable.
   */
  sampleRuntimeEnvironment() {
    const ctx = this._getContext?.() || {};
    this.isLoopback = isLoopbackHost(this._hostnameOverride);
    this.hasMessageFormatter = Boolean(ctx.messageFormatter && typeof ctx.messageFormatter.addHook === 'function');

    const win = this._winOverride ?? (typeof window !== 'undefined' ? window : {});
    const doc = this._docOverride ?? (typeof document !== 'undefined' ? document : null);
    const hasDoc = Boolean(doc);

    this.isMobileDevice = Boolean(
      (typeof win.matchMedia === 'function' && win.matchMedia('(max-width: 1000px)').matches) ||
      (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent))
    );

    const extSettings = ctx.extensionSettings || {};
    const liveBaiBaiBook = Boolean(
      typeof win.bbs_generateInterceptor === 'function' ||
      (hasDoc && (
        (typeof doc.getElementById === 'function' && doc.getElementById('bbs-app-host')) ||
        (typeof doc.querySelector === 'function' && doc.querySelector('script[src*="ST-BaiBai-Book"]'))
      ))
    );

    this.peerExtensions = {
      tavernHelper: Boolean(win.TavernHelper || extSettings.tavern_helper),
      promptTemplate: Boolean(extSettings.EjsTemplate || (hasDoc && doc.querySelector?.('script[src*="ST-Prompt-Template"]'))),
      baibaiBook: liveBaiBaiBook,
      baibaiImage: Boolean(extSettings.baibai_image),
      baibaiTools: Boolean(extSettings.baibai_tools || (hasDoc && doc.querySelector?.('script[src*="ST-BaiBai-Tools"]'))),
      hideExtension: Boolean(
        extSettings.hide ||
        extSettings.hide_helper ||
        (hasDoc && doc.querySelector?.('script[src*="/hide/"]'))
      ),
      quickReply: Boolean(extSettings.quickReplyV2 || extSettings.quickReply),
    };
    return ctx;
  }

  async _hydrateCachedProbeIfNeeded() {
    if (this._cacheHydrated) return;
    this._cacheHydrated = true;
    const cached = await this.kvGet('__meta__', PROBE_CACHE_KEY);
    if (cached && typeof cached === 'object') {
      this.everConfirmedOnline = Boolean(cached.everConfirmedOnline || cached.online);
      this.baibaokuOnline = Boolean(cached.online);
      this.baibaokuVersion = cached.version || null;
      this.baibaokuDriverName = cached.driverName || null;
      this.baibaokuProbedAt = cached.probedAt || null;
      this.baibaokuError = cached.error || null;
      this._notInstalledUntil = Number(cached.notInstalledUntil) || 0;
      if (typeof cached.state === 'string' && cached.state) {
        this.baibaokuState = /** @type {any} */ (cached.state);
      } else if (this.baibaokuOnline) {
        this.baibaokuState = 'online';
      }
    }
  }

  async _persistProbeSnapshot() {
    if (!this._cleanedLegacyProbeKey) {
      this._cleanedLegacyProbeKey = true;
      await this.kvRemove('__meta__', LEGACY_PROBE_CACHE_KEY);
    }
    await this.kvSet('__meta__', PROBE_CACHE_KEY, {
      state: this.baibaokuState,
      online: this.baibaokuOnline,
      version: this.baibaokuVersion,
      driverName: this.baibaokuDriverName,
      error: this.baibaokuError,
      probedAt: this.baibaokuProbedAt,
      everConfirmedOnline: this.everConfirmedOnline,
      notInstalledUntil: this._notInstalledUntil,
    });
  }

  /**
   * Clear `everConfirmedOnline` regression-alert baseline when user intentionally uninstalled server-side `baibaoku`.
   */
  async resetBaiBaoKuAlertBaseline() {
    this.cancelActiveProbe();
    await this._hydrateCachedProbeIfNeeded();
    this.everConfirmedOnline = false;
    if (this.baibaokuState === 'regression_offline') {
      this.baibaokuState = 'not_installed';
      this.baibaokuError = null;
      this._notInstalledUntil = Date.now() + NEGATIVE_PROBE_TTL_MS;
    }
    await this._persistProbeSnapshot();
    this.storageBackend = this.baibaokuOnline ? 'baibaoku-detected+idb' : 'indexeddb';
    return this.getDiagnostics({ includeHeavyJson: false });
  }

  /**
   * Refresh environment capabilities & optional BaiBaoKu health sentinel:
   * - Fast boot (`manualNetworkProbe = false, autoBackgroundProbe = false`): 0 network calls.
   * - Scheduled idle sentinel (`autoBackgroundProbe = true`): strictly silent on loopback (`localhost`/`127.0.0.1`
   *   outranks `everConfirmedOnline`); on remote origins, probes `GET /api/plugins/baibaoku/v1/status` ONLY when
   *   `peerExtensions.baibaiBook` is live at runtime OR `everConfirmedOnline` is true, honoring 24h `not_installed` negative cache.
   * - Explicit user button (`manualNetworkProbe = true`): always probes live, bypassing loopback & 24h negative cache.
   * @param {{ manualNetworkProbe?: boolean, autoBackgroundProbe?: boolean }} [options]
   */
  async probeEnvironment({ manualNetworkProbe = false, autoBackgroundProbe = false } = {}) {
    const ctx = this.sampleRuntimeEnvironment();
    await this._hydrateCachedProbeIfNeeded();

    let shouldFetchLive = false;
    if (manualNetworkProbe) {
      shouldFetchLive = true;
    } else if (autoBackgroundProbe && !this.isLoopback) {
      if (this.everConfirmedOnline) {
        shouldFetchLive = true;
      } else if (this.peerExtensions.baibaiBook) {
        const negativeCacheFresh =
          this.baibaokuState === 'not_installed' &&
          this._notInstalledUntil > Date.now();
        shouldFetchLive = !negativeCacheFresh;
      }
    }

    if (shouldFetchLive) {
      const seq = ++this._probeSeq;
      const checked = await this._probeBaiBaoKuStatus(ctx);
      if (seq !== this._probeSeq) {
        return this.getDiagnostics({ includeHeavyJson: false });
      }

      const nowIso = new Date().toISOString();
      if (checked.status === 'online') {
        this.baibaokuOnline = true;
        this.baibaokuState = 'online';
        this.baibaokuVersion = checked.version;
        this.baibaokuDriverName = checked.driverName;
        this.baibaokuError = null;
        this.baibaokuProbedAt = nowIso;
        this.everConfirmedOnline = true;
        this._notInstalledUntil = 0;
        await this._persistProbeSnapshot();
      } else if (checked.status === 'degraded') {
        this.baibaokuOnline = false;
        this.baibaokuState = 'degraded';
        this.baibaokuVersion = checked.version;
        this.baibaokuDriverName = null;
        this.baibaokuError = checked.reason;
        this.baibaokuProbedAt = nowIso;
        this._notInstalledUntil = 0;
        await this._persistProbeSnapshot();
      } else if (checked.status === 'not_found') {
        this.baibaokuOnline = false;
        this.baibaokuVersion = null;
        this.baibaokuDriverName = null;
        this.baibaokuProbedAt = nowIso;
        if (this.everConfirmedOnline) {
          this.baibaokuState = 'regression_offline';
          this.baibaokuError = 'previously_online_now_404';
          this._notInstalledUntil = 0;
        } else {
          this.baibaokuState = 'not_installed';
          this.baibaokuError = null;
          this._notInstalledUntil = Date.now() + NEGATIVE_PROBE_TTL_MS;
        }
        await this._persistProbeSnapshot();
      } else {
        // `transient` (`opaqueredirect`, `401/403`, `502~504` gateway HTML, or timeout):
        // Never trigger false `regression_offline` and never write 24h `not_installed` negative cache!
        this.baibaokuOnline = false;
        this.baibaokuState = 'transient';
        this.baibaokuError = checked.reason;
        this.baibaokuProbedAt = nowIso;
      }
    }

    this.storageBackend = this.baibaokuOnline ? 'baibaoku-detected+idb' : 'indexeddb';
    return this.getDiagnostics({ includeHeavyJson: false });
  }

  /**
   * Probe `GET /api/plugins/baibaoku/v1/status` with `redirect: 'manual'` & cancellable `AbortController`.
   * @param {any} ctx
   */
  async _probeBaiBaoKuStatus(ctx) {
    const fetchImpl = this._fetchFn ?? (typeof fetch === 'function' ? fetch : null);
    if (typeof fetchImpl !== 'function') {
      return { online: false, status: 'transient', version: null, driverName: null, reason: 'fetch_unavailable' };
    }

    if (this._activeProbeController) {
      try {
        this._activeProbeController.abort();
      } catch {
        // Ignore
      }
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this._activeProbeController = controller;
    let timer = null;

    try {
      const headers = typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
      const fetchPromise = fetchImpl('/api/plugins/baibaoku/v1/status', {
        method: 'GET',
        headers,
        cache: 'no-store',
        redirect: 'manual',
        credentials: 'same-origin',
        ...(controller ? { signal: controller.signal } : {}),
      });
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          try {
            controller?.abort();
          } catch {
            // Ignore
          }
          resolve(null);
        }, 2500);
      });

      const res = /** @type {Response | null} */ (await Promise.race([fetchPromise, timeoutPromise]));
      if (!res) {
        return { online: false, status: 'transient', version: null, driverName: null, reason: 'probe_timeout' };
      }
      return await verifyBaiBaoKuResponse(res);
    } catch {
      return { online: false, status: 'transient', version: null, driverName: null, reason: 'network_error' };
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (this._activeProbeController === controller) {
        this._activeProbeController = null;
      }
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
      baibaokuDriverName: this.baibaokuDriverName,
      baibaokuProbedAt: this.baibaokuProbedAt,
      baibaokuState: this.baibaokuState,
      baibaokuError: this.baibaokuError,
      everConfirmedOnline: this.everConfirmedOnline,
      isLoopback: this.isLoopback,
      storageBackend: this.storageBackend,
      hasMessageFormatter: this.hasMessageFormatter,
      isMobileDevice: this.isMobileDevice,
      peerExtensions: { ...this.peerExtensions },
      settingsWeight: weight,
    };
  }
}
