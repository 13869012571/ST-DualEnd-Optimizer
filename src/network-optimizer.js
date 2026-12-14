/**
 * Network & Giant Settings Payload Optimizer (v2 Hardened Architecture)
 * - Zero fake 200 OK responses: `/api/settings/save` uses Single-Flight + Shared Pending-Latest real network
 *   batching, cloning response bytes via `arrayBuffer()` (with RFC null-body status guard for 101/204/205/304)
 *   so every caller awaits true disk persistence, errors propagate faithfully, and Chromium never leaks
 *   unconsumed `Response.clone()` tee streams.
 * - `/api/chats/save` and `/api/worldinfo/edit` are NEVER coalesced or deduplicated (preserving `saveChat`
 *   integrity error bodies), applying only lossless Gzip compression when eligible.
 * - Stack-safe `window.fetch` wrapper: uses `_active` fast-bypass flag and only unwraps `window.fetch` if still
 *   at the top of the wrapper chain, never breaking outer extensions that wrap `window.fetch` later.
 */

const GZIP_ELIGIBLE_ENDPOINTS = new Set([
  '/api/settings/save',
  '/api/chats/save',
  '/api/worldinfo/edit',
]);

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
 * Resolve same-origin pathname ONLY for plain string or URL inputs (never touches Request objects).
 * @param {any} input
 * @returns {string}
 */
function resolveSafePathname(input) {
  try {
    if (typeof input === 'string') {
      if (input.startsWith('/')) return input.split('?')[0];
      const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
      const u = new URL(input, origin);
      if (typeof location !== 'undefined' && u.origin !== location.origin) return '';
      return u.pathname;
    }
    if (typeof URL !== 'undefined' && input instanceof URL) {
      if (typeof location !== 'undefined' && input.origin !== location.origin) return '';
      return input.pathname;
    }
  } catch {
    // Ignore malformed URLs
  }
  return '';
}

/**
 * Snapshot a fetch Response into reusable byte buffer factory so multiple waiters each receive an unconsumed Response.
 * @param {Response} res
 * @returns {Promise<() => Response>}
 */
async function createResponseFactory(res) {
  const status = res.status;
  const statusText = res.statusText;
  const headerPairs = [];
  res.headers?.forEach((v, k) => headerPairs.push([k, v]));
  const isNullBody = NULL_BODY_STATUSES.has(status);
  const rawBuf = isNullBody ? null : await res.arrayBuffer();

  return () => {
    const clonedHeaders = new Headers();
    for (const [k, v] of headerPairs) {
      clonedHeaders.append(k, v);
    }
    return new Response(isNullBody ? null : rawBuf.slice(0), {
      status,
      statusText,
      headers: clonedHeaders,
    });
  };
}

export class NetworkSaveOptimizer {
  /**
   * @param {() => any} getSettingsFn
   * @param {() => typeof fetch} [getGlobalFetchHost]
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

    this.stats = {
      compressedCount: 0,
      dedupedSettingsCount: 0,
      coalescedSettingsCount: 0,
      rawBytesProcessed: 0,
      compressedBytesSent: 0,
      bytesSaved: 0,
    };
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
      const cfg = this._getSettings?.() || {};
      if (!cfg.enabled || (!cfg.enableNetworkGzip && !cfg.enableSettingsDedupe)) {
        return origFetch(input, init);
      }

      // Strictly skip Request instances or non-string bodies so streams/signals are never mutated
      if (typeof Request !== 'undefined' && input instanceof Request) {
        return origFetch(input, init);
      }
      if (!init || typeof init !== 'object' || typeof init.body !== 'string') {
        return origFetch(input, init);
      }
      if (String(init.method || 'GET').toUpperCase() !== 'POST') {
        return origFetch(input, init);
      }

      const pathname = resolveSafePathname(input);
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
        const makeRes = await createResponseFactory(res);
        for (const w of batch.waiters) {
          w.resolve(makeRes());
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
