/**
 * Pure Host Critical-Path Card-Click RTT Collapser (`src/card-prefetcher.js` - v1.4.0)
 *
 * Root cause & v1.4.0 Zero-Contention Architecture (Su Baizhou v1.4 v2 Approved):
 * 1. In SillyTavern (`script.js:875-902` -> `script.js:7634-7647`), clicking a shallow character card runs
 *    `await POST /api/characters/get` (multi-MB) and *then* serially `await POST /api/chats/get` (~50-250 KB)
 *    before `printMessages()` (`script.js:7697`) can render chat text.
 * 2. Eliminates ALL bandwidth-stealing speculative downloads from v1.3.0:
 *    - ZERO boot-time idle pre-warming (`APP_READY` + 2.5s multi-MB background fetch removed).
 *    - ZERO mouse-hover (`pointerover`) speculative downloads.
 *    - ZERO concurrent `/api/worldinfo/get` (`loadWorldInfo`) during `/api/characters/get` (keeping 100% of Cloud
 *      outbound TCP bandwidth dedicated to `characters/get` + lightweight `chats/get` for fastest First Text Paint).
 * 3. Triggers ONLY on a real user card click:
 *    - Desktop left-button `pointerdown` (`pointerType === 'mouse' && button === 0`) on `.character_select[data-chid]`
 *      launches `characters/get` (if `ch.shallow === true`) and `chats/get` (if `ch.chat` is non-empty) in parallel.
 *    - Mobile tap & programmatic `selectCharacterById` fallback: hooks `NetworkSaveOptimizer.setCharacterFetchHook`
 *      so the instant SillyTavern starts a real `POST /api/characters/get`, lightweight `POST /api/chats/get`
 *      runs concurrently in parallel (0 touch-scroll waste + 0 extra RTT).
 * 4. Uses stateless `isHostGenerating(ctx, doc)` (`script.js:4430, 7088`) — immune to slash-command early-return deadlocks.
 */

import { isHostGenerating, resolveEventTypes } from './fast-load-governor.js';

export class CardClickPrefetcher {
  /**
   * @param {() => any} getSettingsFn
   * @param {() => any} getContextFn
   * @param {import('./network-optimizer.js').NetworkSaveOptimizer} netOpt
   */
  constructor(getSettingsFn, getContextFn, netOpt) {
    this._getSettings = getSettingsFn;
    this._getContext = getContextFn;
    this._netOpt = netOpt;

    this._active = false;
    /** @type {Document | undefined} */
    this._doc = undefined;

    this.stats = {
      clickPrefetchTriggers: 0,
      waterfallCollapseTriggers: 0,
    };
  }

  /**
   * Attach left-pointerdown critical-path listener, `CHAT_CHANGED` invalidation, and character-fetch waterfall hook.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   * @param {Document | undefined} [doc]
   */
  install(ctx, cleanup, doc = globalThis.document) {
    this._active = true;
    this._doc = doc;

    const ev = resolveEventTypes(ctx);
    const es = ctx?.eventSource;
    if (es && ev.CHAT_CHANGED) {
      cleanup.listenEvent(es, ev.CHAT_CHANGED, () => {
        this._netOpt?.invalidateReadCache('chats');
      });
    }

    this._netOpt?.setCharacterFetchHook((avatarUrl) => {
      this.onCharacterFetchStarted(avatarUrl);
    });

    if (doc && typeof doc.addEventListener === 'function') {
      cleanup.listenDom(
        doc,
        'pointerdown',
        (e) => {
          const pe = /** @type {PointerEvent} */ (e);
          // Strictly desktop left-button only: ignore right-click (`button !== 0`) and mobile `touch` scrolling!
          if (!pe || pe.pointerType !== 'mouse' || pe.button !== 0) return;
          const cardEl = this._findCharacterTile(pe.target);
          if (!cardEl) return;
          const chid = this._parseChid(cardEl);
          if (chid !== null && this.prefetchCharacterById(chid, { includeChat: true })) {
            this.stats.clickPrefetchTriggers += 1;
          }
        },
        { passive: true }
      );
    }

    cleanup.add('teardown-card-click-prefetcher', () => {
      this._active = false;
      this._doc = undefined;
      this._netOpt?.setCharacterFetchHook(null);
    });
  }

  _findCharacterTile(target) {
    if (!target || typeof target.closest !== 'function') return null;
    return target.closest('.character_select[data-chid]');
  }

  _parseChid(cardEl) {
    if (!cardEl || typeof cardEl.getAttribute !== 'function') return null;
    const raw = cardEl.getAttribute('data-chid');
    if (raw === null || raw === '') return null;
    const num = Number(raw);
    return Number.isInteger(num) && num >= 0 ? num : null;
  }

  _canPrefetchNow() {
    if (!this._active || !this._netOpt) return false;
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || cfg.enableCardPrefetch === false) return false;
    const ctx = this._getContext?.();
    if (!ctx || isHostGenerating(ctx, this._doc)) return false;
    return true;
  }

  /**
   * Trigger critical-path parallel prefetch (`characters/get` + `chats/get` ONLY, zero `worldinfo/get` contention)
   * for `ctx.characters[chid]`.
   * @param {number} chid
   * @param {{ includeChat?: boolean }} [opts]
   * @returns {boolean} True if at least one critical-path prefetch action was dispatched
   */
  prefetchCharacterById(chid, { includeChat = true } = {}) {
    if (!this._canPrefetchNow()) return false;
    const ctx = this._getContext?.();
    const ch = ctx?.characters?.[chid];
    if (!ch || typeof ch !== 'object') return false;
    return this._dispatchCriticalPathPrefetch(ctx, ch, {
      includeCharacterGet: Boolean(ch.shallow),
      includeChat,
    });
  }

  /**
   * Callback invoked by `NetworkSaveOptimizer` the instant SillyTavern starts a real `POST /api/characters/get`
   * (e.g. mobile touch tap after scroll settles, or programmatic `selectCharacterById`), launching lightweight
   * `POST /api/chats/get` concurrently alongside `POST /api/characters/get`.
   * @param {string} avatarUrl
   */
  onCharacterFetchStarted(avatarUrl) {
    if (!avatarUrl || !this._canPrefetchNow()) return;
    const ctx = this._getContext?.();
    const list = ctx?.characters;
    if (!Array.isArray(list)) return;
    const ch = list.find((item) => item && item.avatar === avatarUrl);
    if (!ch) return;
    const fired = this._dispatchCriticalPathPrefetch(ctx, ch, {
      includeCharacterGet: false,
      includeChat: true,
    });
    if (fired) {
      this.stats.waterfallCollapseTriggers += 1;
    }
  }

  _dispatchCriticalPathPrefetch(ctx, ch, { includeCharacterGet, includeChat }) {
    const headers = typeof ctx.getRequestHeaders === 'function'
      ? ctx.getRequestHeaders()
      : { 'Content-Type': 'application/json' };
    let dispatched = false;

    if (includeCharacterGet && ch.shallow === true && typeof ch.avatar === 'string' && ch.avatar) {
      this._netOpt.prefetchRead('/api/characters/get', {
        method: 'POST',
        headers,
        body: JSON.stringify({ avatar_url: ch.avatar }),
      });
      dispatched = true;
    }

    // Never prefetch `/api/chats/get` when `!ch.chat` (brand-new card without existing chat file)
    if (
      includeChat &&
      typeof ch.avatar === 'string' &&
      ch.avatar &&
      typeof ch.chat === 'string' &&
      ch.chat.trim() !== ''
    ) {
      this._netOpt.prefetchRead('/api/chats/get', {
        method: 'POST',
        headers,
        cache: 'no-cache',
        body: JSON.stringify({
          ch_name: String(ch.name ?? ''),
          file_name: ch.chat,
          avatar_url: ch.avatar,
        }),
      });
      dispatched = true;
    }

    return dispatched;
  }
}
