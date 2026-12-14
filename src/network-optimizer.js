/**
 * Network, Giant Settings Payload & Card-Click Read Waterfall Optimizer (v1.3.0 Hardened)
 * - Zero fake 200 OK responses: `/api/settings/save` uses Single-Flight + Shared Pending-Latest real network
 *   batching, cloning response bytes via `arrayBuffer()` (with RFC null-body status guard for 101/204/205/304)
 *   so every caller awaits true disk persistence, errors propagate faithfully, and Chromium never leaks
 *   unconsumed `Response.clone()` tee streams.
 * - `/api/chats/save` and `/api/worldinfo/edit` are NEVER coalesced or deduplicated (preserving `saveChat`
 *   integrity error bodies), applying only lossless Gzip compression when eligible.
 * - Card-Click Read Broker (`/api/characters/get`, `/api/chats/get`, `/api/worldinfo/get`):
 *   - Top-of-`wrappedFetch` write-through invalidation (runs BEFORE `Request`/`FormData`/`Uint8Array` early returns)
 *     + per-domain `invalidationEpoch` prevents stale write-back from in-flight prefetches.
 *   - Normalized `/api/chats/get` key `(avatar_url, file_name)` ignores `DOMPurify.sanitize` `ch_name` drift.
 *   - Single-Flight in-flight sharing + bounded (max 6) short-TTL **consume-once (`take`)** read cache.
 * - Stack-safe `window.fetch` wrapper: uses `_active` fast-bypass flag and only unwraps `window.fetch` if still
 *   at the top of the wrapper chain, never breaking outer extensions that wrap `window.fetch` later.
 */

const GZIP_ELIGIBLE_ENDPOINTS = new Set([
  '/api/settings/save',
  '/api/chats/save',
  '/api/worldinfo/edit',
]);

const READ_PREFETCH_ENDPOINTS = new Set([
  '/api/characters/get',
  '/api/chats/get',
  '/api/worldinfo/get',
]);

const READ_ONLY_CHARACTER_ROUTES = new Set([
  '/api/characters/all',
  '/api/characters/get',
  '/api/characters/chats',
  '/api/characters/export',
]);

const READ_ONLY_CHAT_ROUTES = new Set([
  '/api/chats/get',
  '/api/chats/group/get',
  '/api/chats/group/info',
  '/api/chats/search',
  '/api/chats/recent',
  '/api/chats/export',
]);

const READ_ONLY_WORLDINFO_ROUTES = new Set([
  '/api/worldinfo/list',
  '/api/worldinfo/get',
]);

const READ_ONLY_SETTINGS_ROUTES = new Set([
  '/api/settings/get',
  '/api/settings/get-snapshots',
]);

const MAX_READY_PREFETCH_ENTRIES = 6;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Fast full-length 64-bit string fingerprint (cyrb53 + exact char length).
 * @param {string} str
 * @param {number} [seed=0]
 * @returns {string}
 */
export function fastFingerprint(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${len}:${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Compress UTF-8 string into Gzip Uint8Array via native CompressionStream with timeout & anti-expansion guard.
 * @param {string} text
 * @param {number} [timeoutMs=2500]
 * @returns {Promise<{ compressed: Uint8Array, rawBytes: number, gzipBytes: number } | null>}
 */
export async function gzipStringNative(text, timeoutMs = 2500) {
  if (typeof CompressionStream !== 'function' || typeof Response !== 'function') {
    return null;
  }
  const encoder = new TextEncoder();
  const raw = encoder.encode(text);
  const rawBytes = raw.byteLength;
  if (rawBytes === 0) return null;

  let timerId = null;
  try {
    const compressPromise = (async () => {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      await writer.write(raw);
      await writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return new Uint8Array(buf);
    })();

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error('gzip_timeout')), timeoutMs);
    });

    const compressed = /** @type {Uint8Array} */ (await Promise.race([compressPromise, timeoutPromise]));
    if (!compressed || !compressed.byteLength || compressed.byteLength >= rawBytes) {
      return null;
    }
    return {
      compressed,
      rawBytes,
      gzipBytes: compressed.byteLength,
    };
  } catch {
    return null;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

/**
 * Resolve same-origin pathname across string, URL, OR Request objects (used at top of `wrappedFetch` for write invalidation).
 * @param {any} input
 * @returns {string}
 */
export function resolveSameOriginPathname(input) {
  try {
    const raw =
      typeof Request !== 'undefined' && input instanceof Request
        ? input.url
        : input;
    if (typeof raw === 'string') {
      if (raw.startsWith('/')) return raw.split('?')[0];
      const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
      const u = new URL(raw, origin);
      if (typeof location !== 'undefined' && u.origin !== location.origin) return '';
      return u.pathname;
    }
    if (typeof URL !== 'undefined' && raw instanceof URL) {
      if (typeof location !== 'undefined' && raw.origin !== location.origin) return '';
      return raw.pathname;
    }
  } catch {
    // Ignore malformed URLs
  }
  return '';
}

/**
 * Build normalized read-cache specification for `/api/characters/get`, `/api/chats/get`, `/api/worldinfo/get`.
 * Note `[P1-2]`: `/api/chats/get` normalizes strictly on `(avatar_url, file_name without .jsonl)` and ignores `ch_name`
 * because `getOneCharacter` (`script.js:1234`) mutates `character.name` via `DOMPurify.sanitize`.
 * @param {string} pathname
 * @param {string} bodyStr
 * @returns {{ domain: 'char' | 'chat' | 'wi', key: string, ttlMs: number, avatarUrl?: string } | null}
 */
export function buildReadCacheSpec(pathname, bodyStr) {
  if (!READ_PREFETCH_ENDPOINTS.has(pathname) || typeof bodyStr !== 'string' || !bodyStr) {
    return null;
  }
  try {
    const parsed = JSON.parse(bodyStr);
    if (!parsed || typeof parsed !== 'object') return null;

    if (pathname === '/api/characters/get') {
      const avatar = typeof parsed.avatar_url === 'string' ? parsed.avatar_url.trim() : '';
      if (!avatar) return null;
      return { domain: 'char', key: `char:${avatar}`, ttlMs: 60000, avatarUrl: avatar };
    }

    if (pathname === '/api/chats/get') {
      const avatar = typeof parsed.avatar_url === 'string' ? parsed.avatar_url.trim() : '';
      const rawFile = typeof parsed.file_name === 'string' ? parsed.file_name.trim() : '';
      if (!avatar || !rawFile) return null;
      const cleanFile = rawFile.replace(/\.jsonl$/i, '');
      if (!cleanFile) return null;
      return { domain: 'chat', key: `chat:${avatar}\0${cleanFile}`, ttlMs: 12000, avatarUrl: avatar };
    }

    if (pathname === '/api/worldinfo/get') {
      const wiName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
      if (!wiName) return null;
      return { domain: 'wi', key: `wi:${wiName}`, ttlMs: 30000 };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Snapshot a fetch Response into reusable byte buffer factory so multiple waiters each receive an unconsumed Response.
 * @param {Response} res
 * @returns {Promise<{ makeRes: () => Response, byteLength: number }>}
 */
async function createResponseFactory(res) {
  const status = res.status;
  const statusText = res.statusText;
  const headerPairs = [];
  res.headers?.forEach((v, k) => headerPairs.push([k, v]));
  const isNullBody = NULL_BODY_STATUSES.has(status);
  const rawBuf = isNullBody ? null : await res.arrayBuffer();
  const byteLength = rawBuf ? rawBuf.byteLength : 0;

  return {
    byteLength,
    makeRes: () => {
      const clonedHeaders = new Headers();
      for (const [k, v] of headerPairs) {
        clonedHeaders.append(k, v);
      }
      return new Response(isNullBody ? null : rawBuf.slice(0), {
        status,
        statusText,
        headers: clonedHeaders,
      });
    },
  };
}

export class NetworkSaveOptimizer {
  /**
   * @param {() => any} getSettingsFn
   * @param {() => any} [getGlobalFetchHost]
   */
  constructor(getSettingsFn, getGlobalFetchHost) {
    this._getSettings = getSettingsFn;
    this._host = getGlobalFetchHost ? getGlobalFetchHost() : globalThis;
    this._active = false;
    this._origFetch = null;
    this._wrappedFetch = null;
    this._gzipSupported = typeof CompressionStream === 'function';
    this._gzipRejectedByProxy = false;
    this._lastSavedSettingsHash = '';
    this._settingsInFlight = false;
    /**
     * @type {{
     *   latestInput: string | URL,
     *   latestInit: RequestInit,
     *   waiters: Array<{ resolve: (r: Response) => void, reject: (e: any) => void }>
     * } | null}
     */
    this._pendingBatch = null;

    // Read Single-Flight & Consume-Once Prefetch state
    this._epochs = { char: 0, chat: 0, wi: 0 };
    /**
     * @type {Map<string, { domain: 'char'|'chat'|'wi', makeRes: () => Response, expiresAt: number, byteLength: number }>}
     */
    this._readReady = new Map();
    /**
     * @type {Map<string, { domain: 'char'|'chat'|'wi', epoch: number, consumed: boolean, promise: Promise<{ makeRes: () => Response, byteLength: number }> }>}
     */
    this._readInFlight = new Map();
    /** @type {((avatarUrl: string) => void) | null} */
    this._onCharacterFetchHook = null;

    this.stats = {
      compressedCount: 0,
      dedupedSettingsCount: 0,
      coalescedSettingsCount: 0,
      rawBytesProcessed: 0,
      compressedBytesSent: 0,
      bytesSaved: 0,
      prefetchHits: 0,
      prefetchBytesServed: 0,
    };
  }

  /**
   * Register listener invoked when a real caller initiates `POST /api/characters/get`.
   * @param {((avatarUrl: string) => void) | null} fn
   */
  setCharacterFetchHook(fn) {
    this._onCharacterFetchHook = typeof fn === 'function' ? fn : null;
  }

  /**
   * Invalidate read-prefetch entries & bump domain epoch so in-flight prefetches from before a write are discarded.
   * @param {'characters' | 'chats' | 'worldinfo' | 'settings' | 'all'} scope
   */
  invalidateReadCache(scope = 'all') {
    const clearDomain = (/** @type {'char'|'chat'|'wi'} */ dom) => {
      this._epochs[dom] += 1;
      for (const [k, v] of this._readReady.entries()) {
        if (v.domain === dom) this._readReady.delete(k);
      }
      for (const [k, v] of this._readInFlight.entries()) {
        if (v.domain === dom) this._readInFlight.delete(k);
      }
    };

    if (scope === 'characters') {
      clearDomain('char');
      clearDomain('chat');
    } else if (scope === 'chats') {
      clearDomain('chat');
    } else if (scope === 'worldinfo') {
      clearDomain('wi');
    } else if (scope === 'settings') {
      clearDomain('chat');
      clearDomain('wi');
    } else {
      clearDomain('char');
      clearDomain('chat');
      clearDomain('wi');
    }
  }

  _checkTopLevelWriteInvalidation(input, init) {
    const pathname = resolveSameOriginPathname(input);
    if (!pathname || !pathname.startsWith('/api/')) return pathname;

    const rawMethod =
      (init && init.method) ||
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
    const method = String(rawMethod || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') return pathname;

    if (pathname.startsWith('/api/characters/') && !READ_ONLY_CHARACTER_ROUTES.has(pathname)) {
      this.invalidateReadCache('characters');
    } else if (pathname.startsWith('/api/chats/') && !READ_ONLY_CHAT_ROUTES.has(pathname)) {
      this.invalidateReadCache('chats');
    } else if (pathname.startsWith('/api/worldinfo/') && !READ_ONLY_WORLDINFO_ROUTES.has(pathname)) {
      this.invalidateReadCache('worldinfo');
    } else if (pathname.startsWith('/api/settings/') && !READ_ONLY_SETTINGS_ROUTES.has(pathname)) {
      this.invalidateReadCache('settings');
    }
    return pathname;
  }

  /**
   * Background prefetch entrypoint for `CardClickPrefetcher` (does NOT trigger `_onCharacterFetchHook`).
   * No-op if entry is already warm or in-flight.
   * @param {string} pathname
   * @param {RequestInit} init
   * @returns {Promise<boolean>}
   */
  async prefetchRead(pathname, init) {
    if (!this._active || !this._origFetch) return false;
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || cfg.enableCardPrefetch === false) return false;
    if (!init || typeof init.body !== 'string') return false;

    const spec = buildReadCacheSpec(pathname, init.body);
    if (!spec) return false;

    this._pruneExpiredReads();
    if (this._readReady.has(spec.key) || this._readInFlight.has(spec.key)) {
      return false;
    }

    const origFetch = this._origFetch;
    const startEpoch = this._epochs[spec.domain];
    const flightRecord = {
      domain: spec.domain,
      epoch: startEpoch,
      consumed: false,
      promise: /** @type {any} */ (null),
    };

    flightRecord.promise = (async () => {
      const res = await origFetch(pathname, init);
      if (!res || !res.ok) {
        throw new Error(`prefetch_http_${res?.status ?? 0}`);
      }
      return createResponseFactory(res);
    })();

    this._readInFlight.set(spec.key, flightRecord);

    try {
      const snap = await flightRecord.promise;
      if (this._readInFlight.get(spec.key) === flightRecord) {
        this._readInFlight.delete(spec.key);
      }
      // Store into bounded ready map ONLY if still active, no write bumped epoch, and no real consumer already took it!
      if (this._active && this._epochs[spec.domain] === startEpoch && !flightRecord.consumed) {
        this._storeReadyEntry(spec.key, {
          domain: spec.domain,
          makeRes: snap.makeRes,
          byteLength: snap.byteLength,
          expiresAt: Date.now() + spec.ttlMs,
        });
        return true;
      }
      return false;
    } catch {
      if (this._readInFlight.get(spec.key) === flightRecord) {
        this._readInFlight.delete(spec.key);
      }
      return false;
    }
  }

  _pruneExpiredReads() {
    const now = Date.now();
    for (const [k, entry] of this._readReady.entries()) {
      if (now > entry.expiresAt) {
        this._readReady.delete(k);
      }
    }
  }

  _storeReadyEntry(key, value) {
    if (this._readReady.has(key)) {
      this._readReady.delete(key);
    }
    while (this._readReady.size >= MAX_READY_PREFETCH_ENTRIES) {
      const oldestKey = this._readReady.keys().next().value;
      if (oldestKey === undefined) break;
      this._readReady.delete(oldestKey);
    }
    this._readReady.set(key, value);
  }

  async _handleReadEndpoint(origFetch, pathname, input, init, cfg) {
    if (cfg.enableCardPrefetch === false || init.signal?.aborted) {
      return origFetch(input, init);
    }

    const spec = buildReadCacheSpec(pathname, /** @type {string} */ (init.body));
    if (!spec) {
      return origFetch(input, init);
    }

    // Notify CardClickPrefetcher immediately on real `/api/characters/get` so Stages 2 & 3 fire in parallel (`[P1-2]`)
    if (pathname === '/api/characters/get' && spec.avatarUrl && this._onCharacterFetchHook) {
      try {
        this._onCharacterFetchHook(spec.avatarUrl);
      } catch {
        // Never allow hook exception to disrupt host character load
      }
    }

    this._pruneExpiredReads();

    // 1. Consume-once warm hit (`take`)
    const ready = this._readReady.get(spec.key);
    if (ready) {
      this._readReady.delete(spec.key);
      this.stats.prefetchHits += 1;
      this.stats.prefetchBytesServed += ready.byteLength;
      return ready.makeRes();
    }

    // 2. Join active Single-Flight (either from hover/waterfall prefetch or concurrent extension caller)
    const activeFlight = this._readInFlight.get(spec.key);
    if (activeFlight && activeFlight.epoch === this._epochs[spec.domain]) {
      activeFlight.consumed = true;
      try {
        const snap = await activeFlight.promise;
        if (activeFlight.epoch === this._epochs[spec.domain]) {
          this.stats.prefetchHits += 1;
          this.stats.prefetchBytesServed += snap.byteLength;
          return snap.makeRes();
        }
      } catch {
        // If background prefetch failed, fall through to fresh real fetch below
      }
    }

    // 3. Fresh real network request wrapped in Single-Flight so concurrent `/api/worldinfo/get` callers share it
    const startEpoch = this._epochs[spec.domain];
    const realFlight = {
      domain: spec.domain,
      epoch: startEpoch,
      consumed: true,
      promise: (async () => {
        const res = await origFetch(input, init);
        return createResponseFactory(res);
      })(),
    };
    this._readInFlight.set(spec.key, realFlight);

    try {
      const snap = await realFlight.promise;
      return snap.makeRes();
    } finally {
      if (this._readInFlight.get(spec.key) === realFlight) {
        this._readInFlight.delete(spec.key);
      }
    }
  }

  /**
   * Install stack-safe `fetch` wrapper.
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(cleanup) {
    const host = this._host;
    if (!host || typeof host.fetch !== 'function') return;
    this._active = true;

    if (this._wrappedFetch) {
      cleanup?.add('deactivate-window-fetch', () => this.uninstall());
      return;
    }

    const origFetch = host.fetch.bind(host);
    this._origFetch = origFetch;

    const wrappedFetch = async (input, init) => {
      if (!this._active) {
        return origFetch(input, init);
      }

      // `[P1-2]` MUST run at the very top BEFORE `Request` / `FormData` / `Uint8Array` early exits!
      const pathname = this._checkTopLevelWriteInvalidation(input, init);

      const cfg = this._getSettings?.() || {};
      if (!cfg.enabled) {
        return origFetch(input, init);
      }

      // Strictly skip Request instances or non-string bodies for body-inspecting read/gzip paths
      if (typeof Request !== 'undefined' && input instanceof Request) {
        return origFetch(input, init);
      }
      if (!init || typeof init !== 'object' || typeof init.body !== 'string') {
        return origFetch(input, init);
      }
      if (String(init.method || 'GET').toUpperCase() !== 'POST') {
        return origFetch(input, init);
      }

      if (READ_PREFETCH_ENDPOINTS.has(pathname)) {
        return this._handleReadEndpoint(origFetch, pathname, input, init, cfg);
      }

      if (!cfg.enableNetworkGzip && !cfg.enableSettingsDedupe) {
        return origFetch(input, init);
      }

      if (!GZIP_ELIGIBLE_ENDPOINTS.has(pathname)) {
        return origFetch(input, init);
      }

      if (pathname === '/api/settings/save' && cfg.enableSettingsDedupe) {
        return this._handleSettingsSave(origFetch, input, init, cfg);
      }

      // `/api/chats/save` and `/api/worldinfo/edit`: never coalesce/dedupe, only compress transparently
      return this._sendPossiblyCompressed(origFetch, input, init, cfg);
    };

    this._wrappedFetch = wrappedFetch;
    host.fetch = wrappedFetch;
    cleanup?.add('deactivate-window-fetch', () => this.uninstall());
  }

  uninstall() {
    this._active = false;
    this._onCharacterFetchHook = null;
    this.invalidateReadCache('all');
    const host = this._host;
    // Unwrap only if still at top of wrapper stack; otherwise `_active = false` keeps outer wrappers unbroken!
    if (host && this._wrappedFetch && this._origFetch && host.fetch === this._wrappedFetch) {
      host.fetch = this._origFetch;
      this._origFetch = null;
      this._wrappedFetch = null;
    }
  }

  async _handleSettingsSave(origFetch, input, init, cfg) {
    const bodyStr = /** @type {string} */ (init.body);
    const fp = fastFingerprint(bodyStr);

    // Safe deduplication ONLY when idle (no in-flight write, no pending batch) and byte-identical to last confirmed 200 OK disk snapshot
    if (!this._settingsInFlight && !this._pendingBatch && this._lastSavedSettingsHash && fp === this._lastSavedSettingsHash) {
      this.stats.dedupedSettingsCount += 1;
      this.stats.bytesSaved += bodyStr.length;
      return new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    // Single-Flight + Shared Pending-Latest Batch (ZERO fake premature 200 OKs!)
    if (this._settingsInFlight) {
      if (!this._pendingBatch) {
        this._pendingBatch = {
          latestInput: input,
          latestInit: init,
          waiters: [],
        };
      } else {
        this.stats.coalescedSettingsCount += 1;
        this.stats.bytesSaved += String(this._pendingBatch.latestInit?.body || '').length;
        this._pendingBatch.latestInput = input;
        this._pendingBatch.latestInit = init;
      }
      return new Promise((resolve, reject) => {
        this._pendingBatch.waiters.push({ resolve, reject });
      });
    }

    this._settingsInFlight = true;
    try {
      const res = await this._sendPossiblyCompressed(origFetch, input, init, cfg);
      this._lastSavedSettingsHash = res.ok ? fp : '';
      return res;
    } catch (err) {
      this._lastSavedSettingsHash = '';
      throw err;
    } finally {
      this._settingsInFlight = false;
      this._drainPendingBatch(origFetch);
    }
  }

  _drainPendingBatch(origFetch) {
    if (this._settingsInFlight || !this._pendingBatch) return;
    const batch = this._pendingBatch;
    this._pendingBatch = null;
    this._settingsInFlight = true;

    const latestBody = /** @type {string} */ (batch.latestInit.body);
    const latestFp = fastFingerprint(latestBody);
    const currentCfg = this._getSettings?.() || {};

    (async () => {
      try {
        const res = await this._sendPossiblyCompressed(origFetch, batch.latestInput, batch.latestInit, currentCfg);
        this._lastSavedSettingsHash = res.ok ? latestFp : '';
        const snap = await createResponseFactory(res);
        for (const w of batch.waiters) {
          w.resolve(snap.makeRes());
        }
      } catch (err) {
        this._lastSavedSettingsHash = '';
        for (const w of batch.waiters) {
          w.reject(err);
        }
      } finally {
        this._settingsInFlight = false;
        this._drainPendingBatch(origFetch);
      }
    })();
  }

  async _sendPossiblyCompressed(origFetch, input, init, cfg) {
    const bodyStr = /** @type {string} */ (init.body);
    const rawKb = typeof cfg.gzipMinKb === 'number' && Number.isFinite(cfg.gzipMinKb) ? Math.round(cfg.gzipMinKb) : 128;
    const clampedKb = Math.max(16, Math.min(4096, rawKb));
    const minBytes = clampedKb * 1024;

    // Clone headers so caller's `init.headers` object is never mutated
    const copiedHeaders = new Headers(init.headers || {});
    if (
      !this._gzipSupported ||
      !cfg.enableNetworkGzip ||
      this._gzipRejectedByProxy ||
      copiedHeaders.has('Content-Encoding') ||
      bodyStr.length < minBytes
    ) {
      return origFetch(input, init);
    }

    const gz = await gzipStringNative(bodyStr, 2500);
    if (!gz) {
      return origFetch(input, init);
    }

    copiedHeaders.set('Content-Encoding', 'gzip');
    if (!copiedHeaders.has('Content-Type')) {
      copiedHeaders.set('Content-Type', 'application/json; charset=utf-8');
    }

    const compressedInit = {
      ...init,
      headers: copiedHeaders,
      body: gz.compressed,
    };

    const res = await origFetch(input, compressedInit);
    if (res.status === 415 || res.status === 400) {
      this._gzipRejectedByProxy = true;
      console.warn('[ST-DualEnd-Optimizer] Upstream rejected gzip request body; retrying uncompressed JSON.');
      return origFetch(input, init);
    }

    if (res.ok) {
      this.stats.compressedCount += 1;
      this.stats.rawBytesProcessed += gz.rawBytes;
      this.stats.compressedBytesSent += gz.gzipBytes;
      this.stats.bytesSaved += Math.max(0, gz.rawBytes - gz.gzipBytes);
    }
    return res;
  }
}
