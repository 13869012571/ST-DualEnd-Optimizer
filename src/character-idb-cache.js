/**
 * ETag/HEAD-Validated Persistent IndexedDB Character Card Cache (`src/character-idb-cache.js` - v1.5.0)
 *
 * Pure Host-Compatible Design (Su Baizhou v1.5 Rev 2 Approved):
 * 1. Host Contract (`src/users.js:1065-1085, 1214`): SillyTavern serves `/characters/*` via Express `res.sendFile`,
 *    natively answering `HEAD /characters/<encodeURIComponent(avatar)>` with 0 body bytes and exact `fs.stat`
 *    `ETag` (encoding byte size + millisecond `mtimeMs`), `Last-Modified`, and `Content-Length` — immune to
 *    Windows NTFS `ctimeMs` File System Tunneling.
 * 2. Fail-Closed Security & Anti-Redirect Guard (`[P1-4b]`):
 *    - Sends `redirect: 'manual', cache: 'no-store', credentials: 'same-origin'`.
 *    - Requires HTTP `200 OK`, `!res.redirected`, `res.type !== 'opaqueredirect'`, `content-type: image/*`,
 *      and a non-empty `ETag` (or `Last-Modified` + `Content-Length`). Any 302 login redirect, HTML error page,
 *      timeout, or mismatch immediately returns `null` and falls back to native `POST /api/characters/get`.
 * 3. Multi-User Same-Origin Physical Isolation (`[P1-1]`):
 *    - Scopes all IDB keys and in-memory `warmHints` under `${idbScopeId}::${avatar}` where `idbScopeId` lives in
 *      per-account `ctx.extensionSettings[EXTENSION_NAMESPACE].idbScopeId` (lazily created ONLY on first write,
 *      0 boot writes, and stripped by `pickExportableSettings` on profile export).
 * 4. Streaming Static-Prefix + Live Dynamic-Tail Assembly (`[P1-4a]`):
 *    - Strips top-level dynamic fields (`chat`, `date_added`, `chat_size`, `date_last_chat`) once off-critical-path,
 *      compresses static JSON prefix (without trailing `}`) via Gzip, and on validated cache hit decompresses inside
 *      `try/catch` to `ArrayBuffer` + appends ~150B live dynamic tail via zero-copy `new Blob([prefixBuf, tailBytes])`
 *      with 0 extra main-thread `JSON.parse` / `JSON.stringify` passes on 22MB cards!
 * 5. Off-Main-Thread Transferable Blob Worker + `CHAT_LOADED + 1800ms` Idle Scheduling (`[P1-3]` & `[P1-4c]`):
 *    - Captures `HEAD` validator at `t = 0` alongside `origFetch('/api/characters/get')` to eliminate TOCTOU drift.
 *    - Uses a reusable Blob Web Worker (12s timeout; graceful main-thread fallback if CSP blocks `blob:` Worker)
 *      and shares `compat-bridge.js` `IDB_NAME` v1 `'kv'` store with strict `_disposed` anti-resurrection guards.
 */

import { idbDeleteByPrefix, idbDeleteRaw, idbGetRaw, idbSetRaw } from './compat-bridge.js';
import { isHostGenerating, resolveEventTypes } from './fast-load-governor.js';

export const CHAR_CACHE_KEY_PREFIX = '__char_cache_v1__::';
export const CHAR_CACHE_INDEX_PREFIX = '__char_cache_idx_v1__::';

const MAX_CACHED_CHARACTERS = 6;
const MAX_SINGLE_RAW_BYTES = 40 * 1024 * 1024;
const MAX_SINGLE_COMPRESSED_BYTES = 12 * 1024 * 1024;
const MAX_TOTAL_COMPRESSED_BYTES = 32 * 1024 * 1024;
const DEFAULT_HEAD_TIMEOUT_MS = 2500;
const DEFAULT_COMPRESS_TIMEOUT_MS = 12000;
const POST_CHAT_LOADED_DELAY_MS = 1800;
const FALLBACK_IDLE_DELAY_MS = 2500;
const GENERATING_DEFER_MS = 1500;

function generateRandomScopeId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const p1 = Date.now().toString(36);
  const p2 = Math.random().toString(36).slice(2, 12);
  const p3 = Math.random().toString(36).slice(2, 12);
  return `deo_${p1}_${p2}_${p3}`;
}

/**
 * Probe SillyTavern's native `/characters/<encodeURIComponent(avatarUrl)>` static route via `HEAD`
 * with strict anti-login-redirect (`redirect: 'manual'`, `status === 200`, `image/*`) and validator extraction.
 * @param {typeof fetch} origFetch
 * @param {string} avatarUrl
 * @param {number} [timeoutMs=2500]
 * @returns {Promise<string | null>}
 */
export async function probeCharacterHeadValidator(origFetch, avatarUrl, timeoutMs = DEFAULT_HEAD_TIMEOUT_MS) {
  if (typeof origFetch !== 'function' || typeof avatarUrl !== 'string' || !avatarUrl.trim()) {
    return null;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timerId = null;
  try {
    const fetchPromise = origFetch(`/characters/${encodeURIComponent(avatarUrl)}`, {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'manual',
      credentials: 'same-origin',
      ...(controller ? { signal: controller.signal } : {}),
    });

    const timeoutPromise = new Promise((resolve) => {
      timerId = setTimeout(() => {
        try {
          controller?.abort();
        } catch {
          // Ignore abort error
        }
        resolve(null);
      }, timeoutMs);
    });

    const res = /** @type {Response | null} */ (await Promise.race([fetchPromise, timeoutPromise]));
    if (!res || res.status !== 200 || res.redirected === true || res.type === 'opaqueredirect') {
      return null;
    }

    const ctype = String(res.headers?.get('content-type') || '').toLowerCase();
    if (!ctype.startsWith('image/')) {
      return null;
    }

    const etag = String(res.headers?.get('etag') || '').trim();
    const lastMod = String(res.headers?.get('last-modified') || '').trim();
    const cLen = String(res.headers?.get('content-length') || '').trim();

    if (etag && cLen) {
      return `etag:${etag}|len:${cLen}`;
    }
    if (etag) {
      return `etag:${etag}`;
    }
    if (lastMod && cLen) {
      return `lm:${lastMod}|len:${cLen}`;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

/**
 * Pure helper (runs identically inside Web Worker or main-thread fallback):
 * Parses raw `/api/characters/get` UTF-8 ArrayBuffer, extracts `persistedChat` from `json_data`,
 * strips the 4 dynamic top-level fields (`chat`, `date_added`, `chat_size`, `date_last_chat`),
 * and Gzip-compresses the static JSON prefix (without trailing `}`).
 * @param {ArrayBuffer} rawBuf
 * @param {number} [timeoutMs=12000]
 * @returns {Promise<{
 *   prefixGzipBytes: Uint8Array,
 *   rawBytes: number,
 *   compressedBytes: number,
 *   persistedChat: string | null,
 *   fallbackMeta: { chat: string, date_added: number, chat_size: number, date_last_chat: number }
 * } | null>}
 */
export async function buildCompressedCharacterPrefix(rawBuf, timeoutMs = DEFAULT_COMPRESS_TIMEOUT_MS) {
  if (
    !rawBuf ||
    !(rawBuf instanceof ArrayBuffer) ||
    rawBuf.byteLength < 10 ||
    rawBuf.byteLength > MAX_SINGLE_RAW_BYTES ||
    typeof CompressionStream !== 'function' ||
    typeof Blob !== 'function' ||
    typeof Response !== 'function'
  ) {
    return null;
  }

  let timerId = null;
  try {
    const rawByteLength = rawBuf.byteLength;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(rawBuf);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    let persistedChat = null;
    if (typeof parsed.json_data === 'string' && parsed.json_data.length > 2) {
      try {
        const inner = JSON.parse(parsed.json_data);
        if (typeof inner?.chat === 'string' && inner.chat.trim() !== '') {
          persistedChat = inner.chat;
        }
      } catch {
        // Ignore malformed json_data
      }
    }

    const fallbackMeta = {
      chat: typeof parsed.chat === 'string' ? parsed.chat : '',
      date_added: typeof parsed.date_added === 'number' && Number.isFinite(parsed.date_added) ? parsed.date_added : 0,
      chat_size: typeof parsed.chat_size === 'number' && Number.isFinite(parsed.chat_size) ? parsed.chat_size : 0,
      date_last_chat: typeof parsed.date_last_chat === 'number' && Number.isFinite(parsed.date_last_chat) ? parsed.date_last_chat : 0,
    };

    const staticClone = { ...parsed };
    delete staticClone.chat;
    delete staticClone.date_added;
    delete staticClone.chat_size;
    delete staticClone.date_last_chat;

    if (Object.keys(staticClone).length === 0) {
      return null;
    }

    const staticJson = JSON.stringify(staticClone);
    if (!staticJson || !staticJson.startsWith('{') || !staticJson.endsWith('}') || staticJson.length < 3) {
      return null;
    }

    const prefixStr = staticJson.slice(0, -1);
    const prefixRaw = new TextEncoder().encode(prefixStr);

    const compressPromise = (async () => {
      const cs = new CompressionStream('gzip');
      const stream = new Blob([prefixRaw]).stream().pipeThrough(cs);
      const outBuf = await new Response(stream).arrayBuffer();
      return new Uint8Array(outBuf);
    })();

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error('char_gzip_timeout')), timeoutMs);
    });

    const compressed = /** @type {Uint8Array} */ (await Promise.race([compressPromise, timeoutPromise]));
    if (!compressed || compressed.byteLength === 0 || compressed.byteLength > MAX_SINGLE_COMPRESSED_BYTES) {
      return null;
    }

    return {
      prefixGzipBytes: compressed,
      rawBytes: rawByteLength,
      compressedBytes: compressed.byteLength,
      persistedChat,
      fallbackMeta,
    };
  } catch {
    return null;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

/**
 * Decompress `prefixGzipBytes` into an `ArrayBuffer` with timeout guard inside `try/catch`.
 * @param {Uint8Array | ArrayBuffer} gzipData
 * @param {number} [timeoutMs=6000]
 * @returns {Promise<ArrayBuffer | null>}
 */
export async function gunzipToArrayBufferSafe(gzipData, timeoutMs = 6000) {
  if (
    !gzipData ||
    typeof DecompressionStream !== 'function' ||
    typeof Blob !== 'function' ||
    typeof Response !== 'function'
  ) {
    return null;
  }
  const view = gzipData instanceof Uint8Array ? gzipData : new Uint8Array(gzipData);
  if (view.byteLength === 0) return null;

  let timerId = null;
  try {
    const decompressPromise = (async () => {
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([view]).stream().pipeThrough(ds);
      return new Response(stream).arrayBuffer();
    })();

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error('char_gunzip_timeout')), timeoutMs);
    });

    const buf = /** @type {ArrayBuffer} */ (await Promise.race([decompressPromise, timeoutPromise]));
    return buf && buf.byteLength > 2 ? buf : null;
  } catch {
    return null;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

const WORKER_SCRIPT_SOURCE = `
const MAX_RAW = ${MAX_SINGLE_RAW_BYTES};
const MAX_GZ = ${MAX_SINGLE_COMPRESSED_BYTES};

self.onmessage = async (ev) => {
  const { id, rawBuf, timeoutMs } = ev.data || {};
  let timerId = null;
  try {
    if (!rawBuf || rawBuf.byteLength < 10 || rawBuf.byteLength > MAX_RAW || typeof CompressionStream !== 'function' || typeof Blob !== 'function' || typeof Response !== 'function') {
      self.postMessage({ id, ok: false });
      return;
    }
    const rawBytes = rawBuf.byteLength;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(rawBuf);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      self.postMessage({ id, ok: false });
      return;
    }
    let persistedChat = null;
    if (typeof parsed.json_data === 'string' && parsed.json_data.length > 2) {
      try {
        const inner = JSON.parse(parsed.json_data);
        if (typeof inner?.chat === 'string' && inner.chat.trim() !== '') {
          persistedChat = inner.chat;
        }
      } catch {}
    }
    const fallbackMeta = {
      chat: typeof parsed.chat === 'string' ? parsed.chat : '',
      date_added: typeof parsed.date_added === 'number' && Number.isFinite(parsed.date_added) ? parsed.date_added : 0,
      chat_size: typeof parsed.chat_size === 'number' && Number.isFinite(parsed.chat_size) ? parsed.chat_size : 0,
      date_last_chat: typeof parsed.date_last_chat === 'number' && Number.isFinite(parsed.date_last_chat) ? parsed.date_last_chat : 0,
    };
    const staticClone = { ...parsed };
    delete staticClone.chat;
    delete staticClone.date_added;
    delete staticClone.chat_size;
    delete staticClone.date_last_chat;
    if (Object.keys(staticClone).length === 0) {
      self.postMessage({ id, ok: false });
      return;
    }
    const staticJson = JSON.stringify(staticClone);
    if (!staticJson || !staticJson.startsWith('{') || !staticJson.endsWith('}') || staticJson.length < 3) {
      self.postMessage({ id, ok: false });
      return;
    }
    const prefixRaw = new TextEncoder().encode(staticJson.slice(0, -1));
    const compressPromise = (async () => {
      const cs = new CompressionStream('gzip');
      const stream = new Blob([prefixRaw]).stream().pipeThrough(cs);
      return new Response(stream).arrayBuffer();
    })();
    const timeoutPromise = new Promise((_, rej) => {
      timerId = setTimeout(() => rej(new Error('timeout')), timeoutMs || 12000);
    });
    const gzBuf = await Promise.race([compressPromise, timeoutPromise]);
    if (!gzBuf || gzBuf.byteLength === 0 || gzBuf.byteLength > MAX_GZ) {
      self.postMessage({ id, ok: false });
      return;
    }
    self.postMessage(
      { id, ok: true, gzBuf, rawBytes, compressedBytes: gzBuf.byteLength, persistedChat, fallbackMeta },
      [gzBuf]
    );
  } catch {
    self.postMessage({ id, ok: false });
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
};
`;

export class CharacterIdbCache {
  /**
   * @param {() => any} getSettingsFn
   * @param {() => any} getContextFn
   * @param {(() => void) | null} [persistSettingsFn]
   * @param {{ idleDelayMs?: number, fallbackDelayMs?: number, disableWorker?: boolean }} [options]
   */
  constructor(getSettingsFn, getContextFn, persistSettingsFn = null, options = {}) {
    this._getSettings = getSettingsFn;
    this._getContext = getContextFn;
    this._persistSettings = persistSettingsFn;
    this._idleDelayMs = typeof options.idleDelayMs === 'number' ? options.idleDelayMs : POST_CHAT_LOADED_DELAY_MS;
    this._fallbackDelayMs = typeof options.fallbackDelayMs === 'number' ? options.fallbackDelayMs : FALLBACK_IDLE_DELAY_MS;
    this._disableWorker = Boolean(options.disableWorker);

    this._disposed = false;
    this._storeEpoch = 0;
    /** @type {Document | undefined} */
    this._doc = undefined;
    /** @type {Map<string, Set<string>>} */
    this._warmAvatarsByScope = new Map();
    /** @type {Set<any>} */
    this._pendingTimers = new Set();
    /** @type {Map<string, () => void>} */
    this._chatLoadedWaiters = new Map();

    // Reusable off-main-thread Blob Worker state
    this._worker = null;
    this._workerBlobUrl = '';
    this._workerBroken = false;
    this._workerReqSeq = 0;
    /** @type {Map<number, { resolve: (v: any) => void, timer: any }>} */
    this._workerPending = new Map();

    // Serialize index updates per instance so concurrent background writes never clobber LRU index
    this._writeChain = Promise.resolve();

    this.stats = {
      idbHits: 0,
      idbMisses: 0,
      idbBytesServed: 0,
      idbStoredCount: 0,
      cachedCardCount: 0,
      cachedTotalCompressedBytes: 0,
    };
  }

  /**
   * Attach `CHAT_LOADED` idle trigger & hydrate warm-hint index for existing `idbScopeId` (0 boot disk writes).
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   * @param {Document | undefined} [doc]
   */
  install(ctx, cleanup, doc = globalThis.document) {
    this._disposed = false;
    this._doc = doc;

    const ev = resolveEventTypes(ctx);
    const es = ctx?.eventSource;
    if (es && ev.CHAT_LOADED) {
      cleanup.listenEvent(es, ev.CHAT_LOADED, () => {
        for (const notify of [...this._chatLoadedWaiters.values()]) {
          try {
            notify();
          } catch {
            // Ignore waiter error
          }
        }
      });
    }

    cleanup.add('dispose-character-idb-cache', () => {
      this.dispose();
    });

    // Hydrate warm-hint set in background ONLY if account already has an `idbScopeId` (0 writes!)
    const existingScope = this._readExistingScopeId();
    if (existingScope) {
      this._hydrateWarmHintsForScope(existingScope).catch(() => {});
    }
  }

  /**
   * Read account-local `idbScopeId` without creating or writing anything (`[P1-1]`).
   * @returns {string}
   */
  _readExistingScopeId() {
    const cfg = this._getSettings?.();
    if (cfg && typeof cfg.idbScopeId === 'string' && cfg.idbScopeId.trim().length >= 8) {
      return cfg.idbScopeId.trim();
    }
    return '';
  }

  /**
   * Lazily allocate `idbScopeId` inside per-account `extensionSettings[EXTENSION_NAMESPACE]` on first real write (`[P1-1]`).
   * @returns {string}
   */
  _ensureScopeIdForWrite() {
    if (this._disposed) return '';
    const cfg = this._getSettings?.();
    if (!cfg || typeof cfg !== 'object') return '';
    if (typeof cfg.idbScopeId === 'string' && cfg.idbScopeId.trim().length >= 8) {
      return cfg.idbScopeId.trim();
    }
    const freshId = generateRandomScopeId();
    cfg.idbScopeId = freshId;
    try {
      this._persistSettings?.();
    } catch {
      // Ignore debounced save error
    }
    return freshId;
  }

  _getWarmSet(scopeId) {
    let s = this._warmAvatarsByScope.get(scopeId);
    if (!s) {
      s = new Set();
      this._warmAvatarsByScope.set(scopeId, s);
    }
    return s;
  }

  /**
   * Unified guard checking active lifecycle, `_storeEpoch` invalidation generation, live user toggle,
   * and optional external character write epoch (`[P2-1]`).
   * @param {number} startStoreEpoch
   * @param {{ startEpoch: number, getCurrentCharEpoch: () => number } | null} [job]
   * @returns {boolean}
   */
  _isStoreStillAllowed(startStoreEpoch, job = null) {
    if (this._disposed || this._storeEpoch !== startStoreEpoch) return false;
    const cfg = this._getSettings?.();
    if (!cfg?.enabled || cfg.enableCharacterIdbCache === false) return false;
    if (job && job.getCurrentCharEpoch() !== job.startEpoch) return false;
    return true;
  }

  async _hydrateWarmHintsForScope(scopeId) {
    if (!scopeId || this._disposed) return;
    const startStoreEpoch = this._storeEpoch;
    const idxList = await idbGetRaw(`${CHAR_CACHE_INDEX_PREFIX}${scopeId}`);
    if (!this._isStoreStillAllowed(startStoreEpoch) || this._readExistingScopeId() !== scopeId || !Array.isArray(idxList)) {
      return;
    }
    const warmSet = this._getWarmSet(scopeId);
    let totalBytes = 0;
    for (const item of idxList) {
      if (item && typeof item.avatar === 'string' && item.avatar) {
        warmSet.add(item.avatar);
        totalBytes += Number(item.compressedBytes) || 0;
      }
    }
    this.stats.cachedCardCount = warmSet.size;
    this.stats.cachedTotalCompressedBytes = totalBytes;
  }

  /**
   * Synchronous `O(1)` check used by `CardClickPrefetcher` to decide whether `characters/get` is likely warm
   * for the CURRENT logged-in account (`[P1-1]`).
   * @param {string} avatarUrl
   * @returns {boolean}
   */
  hasWarmHint(avatarUrl) {
    if (this._disposed || typeof avatarUrl !== 'string' || !avatarUrl) return false;
    const cfg = this._getSettings?.();
    if (!cfg?.enabled || cfg.enableCharacterIdbCache === false) return false;
    const scopeId = this._readExistingScopeId();
    if (!scopeId) return false;
    return Boolean(this._warmAvatarsByScope.get(scopeId)?.has(avatarUrl));
  }

  /**
   * Probe `HEAD /characters/<encodeURIComponent(avatarUrl)>` validator.
   * @param {typeof fetch} origFetch
   * @param {string} avatarUrl
   * @returns {Promise<string | null>}
   */
  probeHead(origFetch, avatarUrl) {
    return probeCharacterHeadValidator(origFetch, avatarUrl, DEFAULT_HEAD_TIMEOUT_MS);
  }

  /**
   * Attempt to serve `POST /api/characters/get` from IndexedDB after strict `HEAD` validator verification
   * and zero-JSON-parse dynamic tail assembly (`[P1-4a]`, `[P1-4b]`, `[P2-1]`).
   * - Cold-card fast path (`!hasWarmHint(avatarUrl)`): checks local IDB first (~1ms) BEFORE issuing any network `HEAD`,
   *   so uncached cold cards experience ZERO serial `HEAD` RTT delay before `POST /api/characters/get` starts!
   * - Warm-card parallel path (`hasWarmHint(avatarUrl)`): launches `HEAD` + local IDB read concurrently, and if ETag
   *   changed or record evicted, returns `sampledHeadPromise` so caller reuses the exact `HEAD` result with ZERO duplicate `HEAD` requests!
   * @param {string} avatarUrl
   * @param {typeof fetch} origFetch
   * @returns {Promise<{ hitRes: Response | null, sampledHeadPromise: Promise<string | null> | null }>}
   */
  async tryServeValidatedWithHead(avatarUrl, origFetch) {
    if (this._disposed || typeof avatarUrl !== 'string' || !avatarUrl) {
      return { hitRes: null, sampledHeadPromise: null };
    }
    const startStoreEpoch = this._storeEpoch;
    if (
      !this._isStoreStillAllowed(startStoreEpoch) ||
      typeof DecompressionStream !== 'function' ||
      typeof Blob !== 'function' ||
      typeof Response !== 'function'
    ) {
      return { hitRes: null, sampledHeadPromise: null };
    }

    const scopeId = this._readExistingScopeId();
    if (!scopeId) {
      this.stats.idbMisses += 1;
      return { hitRes: null, sampledHeadPromise: null };
    }

    const ctx = this._getContext?.();
    const chars = Array.isArray(ctx?.characters) ? ctx.characters : null;
    const live = chars ? chars.find((c) => c && c.avatar === avatarUrl) : null;
    // `[P1-4a]` Guard 1: require live character entry in `ctx.characters`
    if (!live || typeof live !== 'object') {
      this.stats.idbMisses += 1;
      return { hitRes: null, sampledHeadPromise: null };
    }

    const entryKey = `${CHAR_CACHE_KEY_PREFIX}${scopeId}::${avatarUrl}`;
    const likelyWarm = Boolean(this._warmAvatarsByScope.get(scopeId)?.has(avatarUrl));

    // Only speculate `HEAD` in parallel when `warmHints` indicates a local IDB record exists;
    // for cold cards, check ~1ms local `idbGetRaw` first so `POST /api/characters/get` is NEVER blocked by a serial `HEAD` RTT!
    let headPromise = likelyWarm ? this.probeHead(origFetch, avatarUrl) : null;
    let record = null;
    try {
      record = await idbGetRaw(entryKey);
    } catch {
      record = null;
    }

    if (!this._isStoreStillAllowed(startStoreEpoch)) {
      return { hitRes: null, sampledHeadPromise: headPromise };
    }

    if (
      !record ||
      typeof record !== 'object' ||
      typeof record.validator !== 'string' ||
      !record.validator ||
      !(record.prefixGzipBytes instanceof Uint8Array || record.prefixGzipBytes instanceof ArrayBuffer)
    ) {
      this._warmAvatarsByScope.get(scopeId)?.delete(avatarUrl);
      this.stats.idbMisses += 1;
      return { hitRes: null, sampledHeadPromise: headPromise };
    }

    if (!headPromise) {
      headPromise = this.probeHead(origFetch, avatarUrl);
    }

    let liveValidator = null;
    try {
      liveValidator = await headPromise;
    } catch {
      liveValidator = null;
    }
    // Always wrap settled `liveValidator` (even when `null`) in a resolved Promise so caller NEVER fires a 2nd redundant `HEAD`!
    const reusableHeadPromise = Promise.resolve(liveValidator);

    if (!this._isStoreStillAllowed(startStoreEpoch)) {
      return { hitRes: null, sampledHeadPromise: reusableHeadPromise };
    }

    if (!liveValidator || liveValidator !== record.validator) {
      if (liveValidator !== null) {
        // Server PNG changed on disk -> evict stale IDB entry asynchronously and reuse `reusableHeadPromise` (0 duplicate HEAD!)
        this._evictSingleEntry(scopeId, avatarUrl).catch(() => {});
      }
      this.stats.idbMisses += 1;
      return { hitRes: null, sampledHeadPromise: reusableHeadPromise };
    }

    // `[P1-4a]` Guard 2: resolve non-empty `effectiveChat` so `String(getData.chat)` can NEVER become `"undefined"`!
    const persistedChat =
      typeof record.persistedChat === 'string' && record.persistedChat.trim() !== ''
        ? record.persistedChat
        : null;
    const liveChat =
      typeof live.chat === 'string' && live.chat.trim() !== ''
        ? live.chat
        : null;
    const fallbackChat =
      typeof record.fallbackMeta?.chat === 'string' && record.fallbackMeta.chat.trim() !== ''
        ? record.fallbackMeta.chat
        : null;
    const effectiveChat = persistedChat ?? liveChat ?? fallbackChat;
    if (typeof effectiveChat !== 'string' || effectiveChat.trim() === '') {
      this._evictSingleEntry(scopeId, avatarUrl).catch(() => {});
      this.stats.idbMisses += 1;
      return { hitRes: null, sampledHeadPromise: reusableHeadPromise };
    }

    // `[P1-4a]` Guard 3: decompress inside `try/catch` and verify leading `'{'` (`0x7b`) before constructing Response
    const prefixBuf = await gunzipToArrayBufferSafe(record.prefixGzipBytes);
    if (!this._isStoreStillAllowed(startStoreEpoch)) {
      return { hitRes: null, sampledHeadPromise: reusableHeadPromise };
    }
    if (!prefixBuf || prefixBuf.byteLength <= 2 || new Uint8Array(prefixBuf, 0, 1)[0] !== 0x7b) {
      this._evictSingleEntry(scopeId, avatarUrl).catch(() => {});
      this.stats.idbMisses += 1;
      return { hitRes: null, sampledHeadPromise: reusableHeadPromise };
    }

    const tailObj = {
      chat: effectiveChat,
      date_added:
        typeof live.date_added === 'number' && Number.isFinite(live.date_added)
          ? live.date_added
          : (Number(record.fallbackMeta?.date_added) || 0),
      chat_size:
        typeof live.chat_size === 'number' && Number.isFinite(live.chat_size)
          ? live.chat_size
          : (Number(record.fallbackMeta?.chat_size) || 0),
      date_last_chat:
        typeof live.date_last_chat === 'number' && Number.isFinite(live.date_last_chat)
          ? live.date_last_chat
          : (Number(record.fallbackMeta?.date_last_chat) || 0),
    };
    const tailBytes = new TextEncoder().encode(',' + JSON.stringify(tailObj).slice(1));
    const fullBlob = new Blob([prefixBuf, tailBytes], { type: 'application/json; charset=utf-8' });

    if (!this._isStoreStillAllowed(startStoreEpoch)) {
      return { hitRes: null, sampledHeadPromise: reusableHeadPromise };
    }
    this._getWarmSet(scopeId).add(avatarUrl);
    this._touchLruTimestamp(scopeId, avatarUrl).catch(() => {});
    this.stats.idbHits += 1;
    this.stats.idbBytesServed += fullBlob.size;

    const hitRes = new Response(fullBlob, {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
    return { hitRes, sampledHeadPromise: null };
  }

  /**
   * Convenience wrapper returning the validated cached `Response` or `null`.
   * @param {string} avatarUrl
   * @param {typeof fetch} origFetch
   * @returns {Promise<Response | null>}
   */
  async tryServeValidated(avatarUrl, origFetch) {
    const { hitRes } = await this.tryServeValidatedWithHead(avatarUrl, origFetch);
    return hitRes;
  }

  /**
   * Schedule off-critical-path idle compression & IDB persistence after a real network `/api/characters/get` delivery (`[P1-3]`).
   * @param {{
   *   avatarUrl: string,
   *   rawBufPromise: Promise<ArrayBuffer | null>,
   *   headValidatorPromise: Promise<string | null>,
   *   startEpoch: number,
   *   getCurrentCharEpoch: () => number
   * }} job
   */
  scheduleIdleStore(job) {
    if (this._disposed || !job?.avatarUrl || !job.rawBufPromise || !job.headValidatorPromise) return;
    const startStoreEpoch = this._storeEpoch;
    if (!this._isStoreStillAllowed(startStoreEpoch, job)) return;

    const waiterKey = `${job.avatarUrl}::${Date.now()}::${Math.random()}`;
    let triggered = false;
    let fallbackTimer = null;
    let postLoadTimer = null;

    const cleanupWaiter = () => {
      this._chatLoadedWaiters.delete(waiterKey);
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        this._pendingTimers.delete(fallbackTimer);
        fallbackTimer = null;
      }
      if (postLoadTimer !== null) {
        clearTimeout(postLoadTimer);
        this._pendingTimers.delete(postLoadTimer);
        postLoadTimer = null;
      }
    };

    const launchWhenNotGenerating = (attempt = 0) => {
      if (!this._isStoreStillAllowed(startStoreEpoch, job)) return;
      if (attempt < 4 && isHostGenerating(this._getContext?.(), this._doc)) {
        const deferTimer = setTimeout(() => {
          this._pendingTimers.delete(deferTimer);
          launchWhenNotGenerating(attempt + 1);
        }, GENERATING_DEFER_MS);
        this._pendingTimers.add(deferTimer);
        return;
      }
      this._executeStoreJob(job, startStoreEpoch).catch(() => {});
    };

    const onChatLoadedSignal = () => {
      if (triggered || this._disposed) return;
      triggered = true;
      cleanupWaiter();
      postLoadTimer = setTimeout(() => {
        this._pendingTimers.delete(postLoadTimer);
        postLoadTimer = null;
        launchWhenNotGenerating(0);
      }, this._idleDelayMs);
      this._pendingTimers.add(postLoadTimer);
    };

    this._chatLoadedWaiters.set(waiterKey, onChatLoadedSignal);
    fallbackTimer = setTimeout(() => {
      if (triggered || this._disposed) return;
      triggered = true;
      cleanupWaiter();
      launchWhenNotGenerating(0);
    }, this._fallbackDelayMs);
    this._pendingTimers.add(fallbackTimer);
  }

  async _compressViaWorkerOrFallback(rawBuf) {
    if (this._disposed) return null;
    if (
      !this._disableWorker &&
      !this._workerBroken &&
      typeof Worker === 'function' &&
      typeof Blob === 'function' &&
      typeof URL?.createObjectURL === 'function'
    ) {
      try {
        if (!this._worker) {
          const blob = new Blob([WORKER_SCRIPT_SOURCE], { type: 'application/javascript' });
          this._workerBlobUrl = URL.createObjectURL(blob);
          this._worker = new Worker(this._workerBlobUrl);
          this._worker.onmessage = (ev) => {
            const data = ev?.data;
            if (!data || typeof data.id !== 'number') return;
            const slot = this._workerPending.get(data.id);
            if (!slot) return;
            this._workerPending.delete(data.id);
            clearTimeout(slot.timer);
            if (!data.ok || !data.gzBuf) {
              slot.resolve(null);
              return;
            }
            slot.resolve({
              prefixGzipBytes: new Uint8Array(data.gzBuf),
              rawBytes: data.rawBytes,
              compressedBytes: data.compressedBytes,
              persistedChat: data.persistedChat ?? null,
              fallbackMeta: data.fallbackMeta,
            });
          };
          this._worker.onerror = () => {
            this._workerBroken = true;
            this._terminateWorker();
          };
        }

        // Slice only if fallback might be needed? No: if Worker fails first time due to CSP, `onerror` fires before transfer or rejects.
        // To guarantee zero data loss on first-ever CSP `blob:` Worker rejection, keep a safe reference only before worker is proven alive,
        // OR clone once only on first probe; once `_workerProven = true`, 100% zero-copy Transferable `[rawBuf]`!
        const useTransfer = Boolean(this._workerProven);
        const bufForWorker = useTransfer ? rawBuf : rawBuf.slice(0);

        const workerRes = await new Promise((resolve) => {
          const reqId = ++this._workerReqSeq;
          const timer = setTimeout(() => {
            this._workerPending.delete(reqId);
            resolve('__WORKER_FAILED__');
          }, DEFAULT_COMPRESS_TIMEOUT_MS + 500);
          this._workerPending.set(reqId, {
            resolve: (val) => {
              this._workerProven = true;
              resolve(val);
            },
            timer,
          });
          try {
            this._worker.postMessage(
              { id: reqId, rawBuf: bufForWorker, timeoutMs: DEFAULT_COMPRESS_TIMEOUT_MS },
              [bufForWorker]
            );
          } catch {
            clearTimeout(timer);
            this._workerPending.delete(reqId);
            this._workerBroken = true;
            this._terminateWorker();
            resolve('__WORKER_FAILED__');
          }
        });

        if (workerRes !== '__WORKER_FAILED__') {
          return workerRes;
        }
        if (useTransfer) {
          return null;
        }
      } catch {
        this._workerBroken = true;
        this._terminateWorker();
      }
    }

    if (this._disposed) return null;
    return buildCompressedCharacterPrefix(rawBuf, DEFAULT_COMPRESS_TIMEOUT_MS);
  }

  async _executeStoreJob(job, startStoreEpoch = this._storeEpoch) {
    if (!this._isStoreStillAllowed(startStoreEpoch, job)) return false;

    const [validator, rawBuf] = await Promise.all([job.headValidatorPromise, job.rawBufPromise]);
    if (
      !this._isStoreStillAllowed(startStoreEpoch, job) ||
      !validator ||
      !rawBuf ||
      rawBuf.byteLength < 10 ||
      rawBuf.byteLength > MAX_SINGLE_RAW_BYTES
    ) {
      return false;
    }

    const prepared = await this._compressViaWorkerOrFallback(rawBuf);
    if (!prepared || !this._isStoreStillAllowed(startStoreEpoch, job)) {
      return false;
    }

    let storedOk = false;
    this._writeChain = this._writeChain
      .then(async () => {
        // `[P1-4c]` & `[P2-1]` Anti-resurrection & `_storeEpoch`/toggle check right before touching IndexedDB!
        if (!this._isStoreStillAllowed(startStoreEpoch, job)) return;
        const scopeId = this._ensureScopeIdForWrite();
        if (!scopeId || !this._isStoreStillAllowed(startStoreEpoch, job)) return;

        const indexKey = `${CHAR_CACHE_INDEX_PREFIX}${scopeId}`;
        const existingIdx = await idbGetRaw(indexKey).catch(() => null);
        if (!this._isStoreStillAllowed(startStoreEpoch, job)) return;

        /** @type {Array<{ avatar: string, compressedBytes: number, lastAccessedAt: number }>} */
        const olderEntries = Array.isArray(existingIdx)
          ? existingIdx.filter((x) => x && typeof x.avatar === 'string' && x.avatar !== job.avatarUrl)
          : [];
        olderEntries.sort((a, b) => (b.lastAccessedAt || 0) - (a.lastAccessedAt || 0));

        const maxExistingTs = olderEntries.reduce((m, x) => Math.max(m, Number(x.lastAccessedAt) || 0), 0);
        const now = Math.max(Date.now(), maxExistingTs + 1);
        // Monotonic Lamport-style timestamp (`>= maxExistingTs + 1`) guarantees strict LRU ordering even across backward NTP clock jumps
        const list = [
          {
            avatar: job.avatarUrl,
            compressedBytes: prepared.compressedBytes,
            lastAccessedAt: now,
          },
          ...olderEntries,
        ];

        // Enforce MAX_CACHED_CHARACTERS (6) & MAX_TOTAL_COMPRESSED_BYTES (32MB)
        const kept = [];
        const evicted = [];
        let runningBytes = 0;

        for (const item of list) {
          const sz = Number(item.compressedBytes) || 0;
          if (kept.length < MAX_CACHED_CHARACTERS && runningBytes + sz <= MAX_TOTAL_COMPRESSED_BYTES) {
            kept.push(item);
            runningBytes += sz;
          } else {
            evicted.push(item.avatar);
          }
        }

        if (!kept.some((x) => x.avatar === job.avatarUrl)) {
          return;
        }

        const warmSet = this._getWarmSet(scopeId);
        for (const oldAvatar of evicted) {
          warmSet.delete(oldAvatar);
          if (this._isStoreStillAllowed(startStoreEpoch, job)) {
            await idbDeleteRaw(`${CHAR_CACHE_KEY_PREFIX}${scopeId}::${oldAvatar}`).catch(() => {});
          }
        }

        if (!this._isStoreStillAllowed(startStoreEpoch, job)) return;

        await idbSetRaw(`${CHAR_CACHE_KEY_PREFIX}${scopeId}::${job.avatarUrl}`, {
          validator,
          prefixGzipBytes: prepared.prefixGzipBytes,
          compressedBytes: prepared.compressedBytes,
          rawBytes: prepared.rawBytes,
          persistedChat: prepared.persistedChat,
          fallbackMeta: prepared.fallbackMeta,
          storedAt: now,
        });

        if (!this._isStoreStillAllowed(startStoreEpoch, job)) {
          if (!this._disposed) {
            await idbDeleteRaw(`${CHAR_CACHE_KEY_PREFIX}${scopeId}::${job.avatarUrl}`).catch(() => {});
          }
          return;
        }
        await idbSetRaw(indexKey, kept);
        if (!this._isStoreStillAllowed(startStoreEpoch, job)) {
          return;
        }

        warmSet.clear();
        for (const item of kept) {
          warmSet.add(item.avatar);
        }
        this.stats.idbStoredCount += 1;
        this.stats.cachedCardCount = kept.length;
        this.stats.cachedTotalCompressedBytes = runningBytes;
        storedOk = true;
      })
      .catch(() => {});

    await this._writeChain;
    return storedOk;
  }

  async _touchLruTimestamp(scopeId, avatarUrl) {
    if (this._disposed || !scopeId || !avatarUrl) return;
    const startStoreEpoch = this._storeEpoch;
    this._writeChain = this._writeChain
      .then(async () => {
        if (!this._isStoreStillAllowed(startStoreEpoch)) return;
        const indexKey = `${CHAR_CACHE_INDEX_PREFIX}${scopeId}`;
        const list = await idbGetRaw(indexKey).catch(() => null);
        if (!this._isStoreStillAllowed(startStoreEpoch) || !Array.isArray(list)) return;
        let touched = false;
        const maxTs = list.reduce((m, x) => Math.max(m, Number(x?.lastAccessedAt) || 0), 0);
        const nextTs = Math.max(Date.now(), maxTs + 1);
        for (const item of list) {
          if (item && item.avatar === avatarUrl) {
            item.lastAccessedAt = nextTs;
            touched = true;
          }
        }
        if (touched && this._isStoreStillAllowed(startStoreEpoch)) {
          await idbSetRaw(indexKey, list).catch(() => {});
        }
      })
      .catch(() => {});
    return this._writeChain;
  }

  async _evictSingleEntry(scopeId, avatarUrl) {
    if (!scopeId || !avatarUrl) return;
    this._warmAvatarsByScope.get(scopeId)?.delete(avatarUrl);
    if (this._disposed) return;
    const startStoreEpoch = this._storeEpoch;
    this._writeChain = this._writeChain
      .then(async () => {
        if (this._disposed || this._storeEpoch !== startStoreEpoch) return;
        await idbDeleteRaw(`${CHAR_CACHE_KEY_PREFIX}${scopeId}::${avatarUrl}`).catch(() => {});
        if (this._disposed || this._storeEpoch !== startStoreEpoch) return;
        const indexKey = `${CHAR_CACHE_INDEX_PREFIX}${scopeId}`;
        const list = await idbGetRaw(indexKey).catch(() => null);
        if (!this._disposed && this._storeEpoch === startStoreEpoch && Array.isArray(list)) {
          const next = list.filter((x) => x && x.avatar !== avatarUrl);
          if (this._disposed || this._storeEpoch !== startStoreEpoch) return;
          await idbSetRaw(indexKey, next).catch(() => {});
          if (this._disposed || this._storeEpoch !== startStoreEpoch) return;
          this.stats.cachedCardCount = next.length;
          this.stats.cachedTotalCompressedBytes = next.reduce((s, x) => s + (Number(x.compressedBytes) || 0), 0);
        }
      })
      .catch(() => {});
    return this._writeChain;
  }

  /**
   * Immediately bump `_storeEpoch` (aborting any in-flight Worker/compression store jobs `[P2-1]`),
   * clear warm hints, cancel pending timers, and delete all cached character records from IDB.
   * @returns {Promise<void>}
   */
  async invalidateAllCharacters() {
    this._storeEpoch += 1;
    const clearEpoch = this._storeEpoch;
    this._cancelPendingTimersAndWaiters();
    for (const set of this._warmAvatarsByScope.values()) {
      set.clear();
    }
    this.stats.cachedCardCount = 0;
    this.stats.cachedTotalCompressedBytes = 0;
    if (this._disposed) return;

    this._writeChain = this._writeChain
      .then(async () => {
        if (this._disposed) return;
        await idbDeleteByPrefix(CHAR_CACHE_KEY_PREFIX).catch(() => {});
        if (this._disposed) return;
        await idbDeleteByPrefix(CHAR_CACHE_INDEX_PREFIX).catch(() => {});
        if (!this._disposed && this._storeEpoch === clearEpoch) {
          for (const set of this._warmAvatarsByScope.values()) {
            set.clear();
          }
          this.stats.cachedCardCount = 0;
          this.stats.cachedTotalCompressedBytes = 0;
        }
      })
      .catch(() => {});
    return this._writeChain;
  }

  _cancelPendingTimersAndWaiters() {
    this._chatLoadedWaiters.clear();
    for (const timer of this._pendingTimers) {
      clearTimeout(timer);
    }
    this._pendingTimers.clear();
  }

  _terminateWorker() {
    for (const [, slot] of this._workerPending.entries()) {
      clearTimeout(slot.timer);
      slot.resolve('__WORKER_FAILED__');
    }
    this._workerPending.clear();
    if (this._worker) {
      try {
        this._worker.terminate();
      } catch {
        // Ignore
      }
      this._worker = null;
    }
    if (this._workerBlobUrl && typeof URL?.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(this._workerBlobUrl);
      } catch {
        // Ignore
      }
      this._workerBlobUrl = '';
    }
    this._workerProven = false;
  }

  /**
   * Deterministic teardown called by `disableExtension()` BEFORE `cleanExtension()` calls `destroyLocalIdb()` (`[P1-4c]`).
   */
  dispose() {
    this._disposed = true;
    this._storeEpoch += 1;
    this._doc = undefined;
    this._cancelPendingTimersAndWaiters();
    this._terminateWorker();
    this._warmAvatarsByScope.clear();
  }
}
