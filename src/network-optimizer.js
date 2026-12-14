/**
 * Network, Giant Settings Payload & Zero-Copy Card-Click Read Waterfall Optimizer (v1.5.0)
 *
 * Key Guarantees (Su Baizhou v1.5 Rev 2 Approved):
 * - Zero fake 200 OK responses on writes: `/api/settings/save` uses Single-Flight + Shared Pending-Latest real
 *   network batching so every caller awaits true disk persistence.
 * - `/api/chats/save` and `/api/worldinfo/edit` are NEVER coalesced or deduplicated, applying only lossless Gzip.
 * - Zero-Copy Read Pipeline (`/api/characters/get`, `/api/chats/get`, `/api/worldinfo/get`):
 *   - Eliminates `createResponseFactory` (`await res.arrayBuffer()` + `rawBuf.slice(0)`) double 22MB memory copies
 *     from all read paths! Single consumers receive the native streaming `Response` directly; concurrent callers
 *     share Single-Flight via on-demand `res.clone()`.
 *   - Integrates `CharacterIdbCache` (`HEAD /characters/<avatar>` ETag-validated persistent Gzip cache) with `t = 0`
 *     validator sampling (zero TOCTOU drift) and unified host-delivery `res.clone()` idle background persistence
 *     covering both desktop `pointerdown` prefetches and direct fetches.
 *   - Tracks session-verified loaded worldbooks (`_loadedWorldNames`, invalidated on any `/api/worldinfo/*` or
 *     `/api/settings/*` write) so `CardClickPrefetcher` never relies on unexposed `ctx.worldInfoCache`.
 *   - Deterministic stream cancellation (`safeCancelResponseBody`) across TTL expiry, LRU eviction, epoch bumps,
 *     and `uninstall()`.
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
 * Safely cancel an unconsumed fetch `Response` body stream so sockets/buffers never leak (`[P2-1a]`).
 * @param {Response | null | undefined} res
 */
export function safeCancelResponseBody(res) {
  try {
    if (res && !res.bodyUsed && res.body && typeof res.body.cancel === 'function') {
      const p = res.body.cancel();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {});
      }
    }
  } catch {
    // Ignore stream cancellation errors on closed/synthetic responses
  }
}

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
  if (typeof CompressionStream !== 'function' || typeof Blob !== 'function' || typeof Response !== 'function') {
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
      const stream = new Blob([raw]).stream().pipeThrough(cs);
      const buf = await new Response(stream).arrayBuffer();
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
 * Note: `/api/chats/get` normalizes strictly on `(avatar_url, file_name without .jsonl)` and ignores `ch_name`
 * because `getOneCharacter` (`script.js:1234`) mutates `character.name` via `DOMPurify.sanitize`.
 * @param {string} pathname
 * @param {string} bodyStr
 * @returns {{ domain: 'char' | 'chat' | 'wi', key: string, ttlMs: number, avatarUrl?: string, wiName?: string } | null}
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
      return { domain: 'char', key: `char:${avatar}`, ttlMs: 12000, avatarUrl: avatar };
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
      return { domain: 'wi', key: `wi:${wiName}`, ttlMs: 12000, wiName };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Snapshot a tiny `/api/settings/save` response (`"{}"`) for shared pending-batch waiters.
 * Strictly reserved for tiny write acknowledgements — NEVER used on multi-MB read responses!
 * @param {Response} res
 * @returns {Promise<{ makeRes: () => Response }>}
 */
async function createWriteAckFactory(res) {
  const status = res.status;
  const statusText = res.statusText;
  const headerPairs = [];
  res.headers?.forEach((v, k) => headerPairs.push([k, v]));
  const isNullBody = NULL_BODY_STATUSES.has(status);
  const rawBuf = isNullBody ? null : await res.arrayBuffer();

  return {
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
   * @param {import('./character-idb-cache.js').CharacterIdbCache | null} [charIdbCache]
   */
  constructor(getSettingsFn, getGlobalFetchHost, charIdbCache = null) {
    this._getSettings = getSettingsFn;
    this._host = getGlobalFetchHost ? getGlobalFetchHost() : globalThis;
    this._charIdbCache = charIdbCache;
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

    // Zero-Copy Read Single-Flight, Consume-Once Prefetch & Session Loaded Worldbooks (`[P1-2]`)
    this._epochs = { char: 0, chat: 0, wi: 0 };
    /**
     * @type {Map<string, {
     *   domain: 'char'|'chat'|'wi',
     *   res: Response,
     *   fromIdb: boolean,
     *   headValidatorPromise: Promise<string | null> | null,
     *   startEpoch: number,
     *   expiresAt: number
     * }>}
     */
    this._readReady = new Map();
    /**
     * @type {Map<string, {
     *   domain: 'char'|'chat'|'wi',
     *   epoch: number,
     *   waiters: Array<{
     *     resolve: (payload: { res: Response, fromIdb: boolean, headValidatorPromise: Promise<string | null> | null, startEpoch: number }) => void,
     *     reject: (err: any) => void
     *   }>
     * }>}
     */
    this._readInFlight = new Map();
    /** @type {Set<string>} */
    this._loadedWorldNames = new Set();
    /** @type {((avatarUrl: string) => void) | null} */
    this._onCharacterFetchHook = null;
    /** @type {((avatarUrl: string, resOk: boolean) => void) | null} */
    this._onCharacterDeliveredHook = null;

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
   * Attach or detach `CharacterIdbCache`.
   * @param {import('./character-idb-cache.js').CharacterIdbCache | null} cache
   */
  setCharacterIdbCache(cache) {
    this._charIdbCache = cache || null;
  }

  /**
   * Register listener invoked when a real caller initiates `POST /api/characters/get`.
   * @param {((avatarUrl: string) => void) | null} fn
   */
  setCharacterFetchHook(fn) {
    this._onCharacterFetchHook = typeof fn === 'function' ? fn : null;
  }

  /**
   * Register listener invoked when a non-IDB network `POST /api/characters/get` finishes delivering to host (`[P1-3]`).
   * @param {((avatarUrl: string, resOk: boolean) => void) | null} fn
   */
  setCharacterDeliveredHook(fn) {
    this._onCharacterDeliveredHook = typeof fn === 'function' ? fn : null;
  }

  /**
   * Check whether a worldbook has already been loaded (`200 OK`) during this page session without any intervening write (`[P1-2]`).
   * @param {string} wiName
   * @returns {boolean}
   */
  isWorldLoadedInSession(wiName) {
    return Boolean(typeof wiName === 'string' && wiName && this._loadedWorldNames.has(wiName));
  }

  /**
   * Invalidate read-prefetch entries, cancel unconsumed Response streams (`[P2-1a]`), bump domain epoch,
   * and clear matching session/IDB caches.
   * @param {'characters' | 'chats' | 'worldinfo' | 'settings' | 'all'} scope
   */
  invalidateReadCache(scope = 'all') {
    const clearDomain = (/** @type {'char'|'chat'|'wi'} */ dom) => {
      this._epochs[dom] += 1;
      for (const [k, v] of this._readReady.entries()) {
        if (v.domain === dom) {
          safeCancelResponseBody(v.res);
          this._readReady.delete(k);
        }
      }
      for (const [k, v] of this._readInFlight.entries()) {
        if (v.domain === dom) {
          this._readInFlight.delete(k);
        }
      }
    };

    if (scope === 'characters') {
      clearDomain('char');
      clearDomain('chat');
      this._charIdbCache?.invalidateAllCharacters().catch(() => {});
    } else if (scope === 'chats') {
      clearDomain('chat');
    } else if (scope === 'worldinfo') {
      clearDomain('wi');
      this._loadedWorldNames.clear();
    } else if (scope === 'settings') {
      clearDomain('chat');
      clearDomain('wi');
      this._loadedWorldNames.clear();
    } else {
      clearDomain('char');
      clearDomain('chat');
      clearDomain('wi');
      this._loadedWorldNames.clear();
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
   * Execute underlying fetch (trying `CharacterIdbCache` first for `/api/characters/get`, and sampling `HEAD`
   * validator synchronously at `t = 0` on Miss to prevent TOCTOU drift `[P1-3]`).
   * @param {typeof fetch} origFetch
   * @param {string} pathname
   * @param {any} input
   * @param {RequestInit} init
   * @param {{ domain: 'char'|'chat'|'wi', key: string, ttlMs: number, avatarUrl?: string, wiName?: string }} spec
   * @param {Record<string, any>} cfg
   * @returns {Promise<{ res: Response, fromIdb: boolean, headValidatorPromise: Promise<string | null> | null }>}
   */
  async _fetchReadSource(origFetch, pathname, input, init, spec, cfg) {
    const canUseCharIdb =
      pathname === '/api/characters/get' &&
      Boolean(spec.avatarUrl) &&
      Boolean(this._charIdbCache) &&
      cfg.enableCharacterIdbCache !== false;

    let reusedHeadPromise = null;
    if (canUseCharIdb) {
      const { hitRes, sampledHeadPromise } = await this._charIdbCache.tryServeValidatedWithHead(
        spec.avatarUrl,
        origFetch
      );
      if (hitRes) {
        return { res: hitRes, fromIdb: true, headValidatorPromise: null };
      }
      reusedHeadPromise = sampledHeadPromise;
    }

    // `[P1-3]` & `[P2-1]` Reuse already-sampled `HEAD` validator if available, or launch `HEAD` at `t = 0` alongside `origFetch`!
    const headValidatorPromise = canUseCharIdb
      ? (reusedHeadPromise || this._charIdbCache.probeHead(origFetch, spec.avatarUrl))
      : null;

    const res = await origFetch(input, init);
    return { res, fromIdb: false, headValidatorPromise };
  }

  /**
   * Background prefetch entrypoint for `CardClickPrefetcher` (does NOT trigger `_onCharacterFetchHook`).
   * Zero `arrayBuffer()` copy: stores unconsumed native `Response` (or hands directly to joined host waiter).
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
      waiters: [],
    };
    this._readInFlight.set(spec.key, flightRecord);

    try {
      const { res, fromIdb, headValidatorPromise } = await this._fetchReadSource(
        origFetch,
        pathname,
        pathname,
        init,
        spec,
        cfg
      );
      if (this._readInFlight.get(spec.key) === flightRecord) {
        this._readInFlight.delete(spec.key);
      }

      if (!res || !res.ok) {
        safeCancelResponseBody(res);
        const err = new Error(`prefetch_http_${res?.status ?? 0}`);
        for (const w of flightRecord.waiters) {
          w.reject(err);
        }
        return false;
      }

      // If real host caller(s) joined while in-flight: hand off directly (0 copy for 1 waiter, on-demand clone for >1)!
      if (flightRecord.waiters.length > 0) {
        if (!this._active || this._epochs[spec.domain] !== startEpoch) {
          safeCancelResponseBody(res);
          const staleErr = new Error('prefetch_epoch_invalidated');
          for (const w of flightRecord.waiters) {
            w.reject(staleErr);
          }
          return false;
        }
        this._deliverToWaiters(flightRecord.waiters, { res, fromIdb, headValidatorPromise, startEpoch });
        return true;
      }

      // No consumer joined yet -> store into bounded consume-once ready map ONLY if still valid; else cancel body!
      if (this._active && this._epochs[spec.domain] === startEpoch) {
        this._storeReadyEntry(spec.key, {
          domain: spec.domain,
          res,
          fromIdb,
          headValidatorPromise,
          startEpoch,
          expiresAt: Date.now() + spec.ttlMs,
        });
        return true;
      }

      safeCancelResponseBody(res);
      return false;
    } catch (err) {
      if (this._readInFlight.get(spec.key) === flightRecord) {
        this._readInFlight.delete(spec.key);
      }
      for (const w of flightRecord.waiters) {
        w.reject(err);
      }
      return false;
    }
  }

  _deliverToWaiters(waiters, payload) {
    const count = waiters.length;
    if (count === 1) {
      waiters[0].resolve(payload);
      return;
    }
    for (let i = 0; i < count - 1; i++) {
      waiters[i].resolve({
        ...payload,
        res: payload.res.clone(),
      });
    }
    waiters[count - 1].resolve(payload);
  }

  _pruneExpiredReads() {
    const now = Date.now();
    for (const [k, entry] of this._readReady.entries()) {
      if (now > entry.expiresAt) {
        safeCancelResponseBody(entry.res);
        this._readReady.delete(k);
      }
    }
  }

  _storeReadyEntry(key, value) {
    if (this._readReady.has(key)) {
      const prev = this._readReady.get(key);
      if (prev && prev.res !== value.res) {
        safeCancelResponseBody(prev.res);
      }
      this._readReady.delete(key);
    }
    while (this._readReady.size >= MAX_READY_PREFETCH_ENTRIES) {
      const oldestKey = this._readReady.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this._readReady.get(oldestKey);
      safeCancelResponseBody(oldest?.res);
      this._readReady.delete(oldestKey);
    }
    this._readReady.set(key, value);
  }

  /**
   * Unified post-delivery hook (`[P1-2]`, `[P1-3]`, `[P2-1b]`):
   * - Records session-loaded worldbooks on `200 OK` `/api/worldinfo/get`.
   * - Clones non-IDB `200 OK` `/api/characters/get` responses for idle off-main-thread IDB persistence
   *   and fires cold-lane worldbook overlap callback (covering BOTH prefetched and direct character loads!).
   */
  _finalizeDeliveredRead(origFetch, pathname, spec, cfg, delivered) {
    const { res, fromIdb, headValidatorPromise, startEpoch } = delivered;
    if (!res) return res;

    if (pathname === '/api/worldinfo/get') {
      if (res.ok && spec.wiName && this._active && this._epochs.wi === startEpoch) {
        this._loadedWorldNames.add(spec.wiName);
      }
      return res;
    }

    if (pathname === '/api/characters/get' && spec.avatarUrl && !fromIdb && this._active && this._epochs.char === startEpoch) {
      if (this._onCharacterDeliveredHook) {
        try {
          this._onCharacterDeliveredHook(spec.avatarUrl, Boolean(res.ok));
        } catch {
          // Never disrupt host character load
        }
      }

      if (
        res.ok &&
        this._charIdbCache &&
        cfg.enableCharacterIdbCache !== false
      ) {
        try {
          // Clone synchronously BEFORE host calls `res.json()`, and drain `arrayBuffer()` immediately in background
          // so Chromium's ReadableStream tee buffer never stalls!
          const bgClone = res.clone();
          const rawBufPromise = bgClone.arrayBuffer().catch(() => null);
          const validatorPromise = headValidatorPromise || this._charIdbCache.probeHead(origFetch, spec.avatarUrl);
          this._charIdbCache.scheduleIdleStore({
            avatarUrl: spec.avatarUrl,
            rawBufPromise,
            headValidatorPromise: validatorPromise,
            startEpoch,
            getCurrentCharEpoch: () => this._epochs.char,
          });
        } catch {
          // Ignore clone error on synthetic test Response mocks
        }
      }
    }

    return res;
  }

  async _handleReadEndpoint(origFetch, pathname, input, init, cfg) {
    if (init.signal?.aborted) {
      return origFetch(input, init);
    }

    const spec = buildReadCacheSpec(pathname, /** @type {string} */ (init.body));
    if (!spec) {
      return origFetch(input, init);
    }

    // Even if `enableCardPrefetch` is false, still honor `enableCharacterIdbCache` for `/api/characters/get`!
    if (cfg.enableCardPrefetch === false) {
      if (pathname === '/api/characters/get' && this._charIdbCache && cfg.enableCharacterIdbCache !== false) {
        const startEpoch = this._epochs.char;
        const delivered = await this._fetchReadSource(origFetch, pathname, input, init, spec, cfg);
        return this._finalizeDeliveredRead(origFetch, pathname, spec, cfg, { ...delivered, startEpoch });
      }
      return origFetch(input, init);
    }

    // Notify CardClickPrefetcher immediately on real `/api/characters/get` so mobile/programmatic loads parallelize
    if (pathname === '/api/characters/get' && spec.avatarUrl && this._onCharacterFetchHook) {
      try {
        this._onCharacterFetchHook(spec.avatarUrl);
      } catch {
        // Never allow hook exception to disrupt host character load
      }
    }

    this._pruneExpiredReads();

    // 1. Consume-once warm hit (`take`) — hands unconsumed native Response straight to caller (0 copy!)
    const ready = this._readReady.get(spec.key);
    if (ready) {
      this._readReady.delete(spec.key);
      if (ready.startEpoch === this._epochs[spec.domain]) {
        if (!ready.fromIdb) {
          this.stats.prefetchHits += 1;
          const cLen = Number(ready.res.headers?.get('content-length') || 0);
          if (cLen > 0) this.stats.prefetchBytesServed += cLen;
        }
        return this._finalizeDeliveredRead(origFetch, pathname, spec, cfg, ready);
      }
      safeCancelResponseBody(ready.res);
    }

    // 2. Join active Single-Flight (either from `pointerdown` prefetch or concurrent extension caller)
    const activeFlight = this._readInFlight.get(spec.key);
    if (activeFlight && activeFlight.epoch === this._epochs[spec.domain]) {
      try {
        const joined = await new Promise((resolve, reject) => {
          activeFlight.waiters.push({ resolve, reject });
        });
        if (joined.startEpoch === this._epochs[spec.domain] && !joined.fromIdb) {
          this.stats.prefetchHits += 1;
          const cLen = Number(joined.res.headers?.get('content-length') || 0);
          if (cLen > 0) this.stats.prefetchBytesServed += cLen;
        }
        return this._finalizeDeliveredRead(origFetch, pathname, spec, cfg, joined);
      } catch {
        // If background prefetch failed or epoch bumped, fall through to fresh real fetch below
      }
    }

    // 3. Fresh real request with Zero-Copy direct streaming delivery (clones ONLY if a 2nd concurrent caller joins!)
    const startEpoch = this._epochs[spec.domain];
    const realFlight = {
      domain: spec.domain,
      epoch: startEpoch,
      waiters: [],
    };
    const primaryWaiterPromise = new Promise((resolve, reject) => {
      realFlight.waiters.push({ resolve, reject });
    });
    this._readInFlight.set(spec.key, realFlight);

    (async () => {
      try {
        const { res, fromIdb, headValidatorPromise } = await this._fetchReadSource(
          origFetch,
          pathname,
          input,
          init,
          spec,
          cfg
        );
        if (this._readInFlight.get(spec.key) === realFlight) {
          this._readInFlight.delete(spec.key);
        }
        this._deliverToWaiters(realFlight.waiters, { res, fromIdb, headValidatorPromise, startEpoch });
      } catch (err) {
        if (this._readInFlight.get(spec.key) === realFlight) {
          this._readInFlight.delete(spec.key);
        }
        for (const w of realFlight.waiters) {
          w.reject(err);
        }
      }
    })();

    const delivered = await primaryWaiterPromise;
    return this._finalizeDeliveredRead(origFetch, pathname, spec, cfg, delivered);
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

      // MUST run at the very top BEFORE `Request` / `FormData` / `Uint8Array` early exits!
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
    this._lastSavedSettingsHash = '';
    this._onCharacterFetchHook = null;
    this._onCharacterDeliveredHook = null;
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
    if (
      !this._settingsInFlight &&
      !this._pendingBatch &&
      this._lastSavedSettingsHash &&
      fp === this._lastSavedSettingsHash &&
      typeof Response === 'function'
    ) {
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
      this._lastSavedSettingsHash = res.ok && this._active ? fp : '';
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
        this._lastSavedSettingsHash = res.ok && this._active ? latestFp : '';
        const snap = await createWriteAckFactory(res);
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
