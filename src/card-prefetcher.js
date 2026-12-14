/**
 * Bandwidth-Aware Adaptive Card-Click Waterfall Collapser (`src/card-prefetcher.js` - v1.5.0)
 *
 * Architecture (Su Baizhou v1.5 Rev 2 Approved):
 * 1. ZERO background boot pre-warming and ZERO mouse-hover (`pointerover`) speculative downloads.
 * 2. Two-Lane Bandwidth-Aware Waterfall on real user card selection:
 *    - **Warm Lane** (`!ch.shallow` already in memory, OR `CharacterIdbCache.hasWarmHint(ch.avatar)` is true for the
 *      current account so `characters/get` only needs a 0-byte `HEAD` check):
 *      At `t = 0ms` (desktop left `pointerdown` or mobile/programmatic `onCharacterFetchStarted`), parallelizes
 *      `characters/get` (if `ch.shallow`), `chats/get` (if `ch.chat` is non-empty), AND the character's linked
 *      `worldinfo/get` (`ch.data?.extensions?.world`, verified via `netOpt.isWorldLoadedInSession` & `ctx.getWorldInfoNames`).
 *    - **Cold Lane** (`ch.shallow === true` and not yet cached in local IDB):
 *      At `t = 0ms`, parallelizes ONLY `characters/get` + lightweight `chats/get` (keeping 100% of Cloud outbound
 *      bandwidth dedicated to the multi-MB character download). The instant `characters/get` finishes delivering
 *      (`onCharacterNetworkDelivered`), overlaps `worldinfo/get` with `chats/get` parsing & `printMessages()` DOM layout!
 * 3. Idempotent Re-Click & Rapid-Switch Guards (`[P1-2]` & `[P2-1b]`):
 *    - Clicking the ALREADY selected single-character tile (`!ctx.groupId && String(ctx.characterId) === String(chid)`,
 *      `script.js:889, 904-908`) only opens the right character-edit drawer without calling `getChat()` or emitting
 *      `CHAT_CHANGED`, so `chats/get` and `worldinfo/get` are strictly skipped.
 *    - Tracks `_latestTargetAvatar` so rapid `A -> B` card clicks never prefetch `A`'s worldbook after `B` is clicked.
 */

import { isHostGenerating, resolveEventTypes } from './fast-load-governor.js';

export class CardClickPrefetcher {
  /**
   * @param {() => any} getSettingsFn
   * @param {() => any} getContextFn
   * @param {import('./network-optimizer.js').NetworkSaveOptimizer} netOpt
   * @param {import('./character-idb-cache.js').CharacterIdbCache | null} [charIdbCache]
   */
  constructor(getSettingsFn, getContextFn, netOpt, charIdbCache = null) {
    this._getSettings = getSettingsFn;
    this._getContext = getContextFn;
    this._netOpt = netOpt;
    this._charIdbCache = charIdbCache;

    this._active = false;
    /** @type {Document | undefined} */
    this._doc = undefined;
    this._latestTargetAvatar = '';

    this.stats = {
      clickPrefetchTriggers: 0,
      waterfallCollapseTriggers: 0,
      worldOverlapTriggers: 0,
    };
  }

  /**
   * Attach left-pointerdown critical-path listener, `CHAT_CHANGED` invalidation, and character-fetch/delivery hooks.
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
    this._netOpt?.setCharacterDeliveredHook((avatarUrl, resOk) => {
      this.onCharacterNetworkDelivered(avatarUrl, resOk);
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
      this._latestTargetAvatar = '';
      this._netOpt?.setCharacterFetchHook(null);
      this._netOpt?.setCharacterDeliveredHook(null);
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
   * Check whether a pre-click (`pointerdown`) targets the already-open single character (`script.js:889, 904-908`).
   * Note: Must ONLY be evaluated before `selectCharacterById` runs `setCharacterId(id)` (`script.js:899`),
   * or when `ctx.chat` is non-empty (since switching characters runs `clearChat({ clearData: true })` at `script.js:895`).
   */
  _isAlreadySelectedSingleCharacter(ctx, chid) {
    if (!ctx || ctx.groupId) return false;
    if (ctx.characterId === undefined || ctx.characterId === null || ctx.characterId === '') return false;
    return String(ctx.characterId) === String(chid);
  }

  /**
   * Check whether a linked character worldbook should be prefetched (`[P1-2]`):
   * - Non-empty name
   * - Not already loaded (`200 OK`) during this page session
   * - Confirmed present in `ctx.getWorldInfoNames()` when available (`st-context.js:284`)
   */
  _shouldPrefetchWorld(ctx, worldName) {
    if (typeof worldName !== 'string' || worldName.trim() === '') return false;
    const trimmed = worldName.trim();
    if (this._netOpt?.isWorldLoadedInSession(trimmed)) return false;
    if (typeof ctx?.getWorldInfoNames === 'function') {
      const names = ctx.getWorldInfoNames();
      if (Array.isArray(names) && !names.includes(trimmed)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Trigger critical-path parallel prefetch for `ctx.characters[chid]`.
   * @param {number} chid
   * @param {{ includeChat?: boolean }} [opts]
   * @returns {boolean} True if at least one critical-path prefetch action was dispatched
   */
  prefetchCharacterById(chid, { includeChat = true } = {}) {
    if (!this._canPrefetchNow()) return false;
    const ctx = this._getContext?.();
    const ch = ctx?.characters?.[chid];
    if (!ch || typeof ch !== 'object') return false;

    if (typeof ch.avatar === 'string' && ch.avatar) {
      this._latestTargetAvatar = ch.avatar;
    }

    // `[P1-2]` Clicking the already-selected single character only opens right edit panel (`script.js:904-908`)
    const alreadyOpen = this._isAlreadySelectedSingleCharacter(ctx, chid);
    const isCharWarm = !ch.shallow || Boolean(this._charIdbCache?.hasWarmHint(ch.avatar));

    return this._dispatchCriticalPathPrefetch(ctx, ch, {
      includeCharacterGet: Boolean(ch.shallow),
      includeChat: includeChat && !alreadyOpen,
      includeWorld: isCharWarm && !alreadyOpen,
    });
  }

  /**
   * Callback invoked by `NetworkSaveOptimizer` the instant SillyTavern starts a real `POST /api/characters/get`
   * (e.g. mobile touch tap after scroll settles, or programmatic `selectCharacterById`).
   * @param {string} avatarUrl
   */
  onCharacterFetchStarted(avatarUrl) {
    if (!avatarUrl || !this._canPrefetchNow()) return;
    const ctx = this._getContext?.();
    const list = ctx?.characters;
    if (!Array.isArray(list)) return;
    const chid = list.findIndex((item) => item && item.avatar === avatarUrl);
    if (chid === -1) return;
    const ch = list[chid];

    this._latestTargetAvatar = avatarUrl;
    // Note: in `selectCharacterById` (`script.js:895-901`), `clearChat({ clearData: true })` empties `ctx.chat`
    // and `setCharacterId(id)` sets `ctx.characterId = id` BEFORE `getChat()` calls `unshallowCharacter`.
    // Only skip if `ctx.characterId === chid` AND `ctx.chat` still holds loaded messages (re-click without `clearChat`).
    if (this._isAlreadySelectedSingleCharacter(ctx, chid) && Array.isArray(ctx.chat) && ctx.chat.length > 0) {
      return;
    }

    const isCharWarm = Boolean(this._charIdbCache?.hasWarmHint(avatarUrl));
    const fired = this._dispatchCriticalPathPrefetch(ctx, ch, {
      includeCharacterGet: false,
      includeChat: true,
      includeWorld: isCharWarm,
    });
    if (fired) {
      this.stats.waterfallCollapseTriggers += 1;
    }
  }

  /**
   * Cold-lane overlap callback (`[P1-3]` & `[P2-1b]`): invoked the instant a non-IDB `POST /api/characters/get`
   * finishes delivering to SillyTavern, overlapping `POST /api/worldinfo/get` with `chats/get` parsing & `printMessages()`!
   * @param {string} avatarUrl
   * @param {boolean} resOk
   */
  onCharacterNetworkDelivered(avatarUrl, resOk) {
    if (!resOk || !avatarUrl || avatarUrl !== this._latestTargetAvatar || !this._canPrefetchNow()) {
      return;
    }
    const ctx = this._getContext?.();
    const list = ctx?.characters;
    if (!Array.isArray(list)) return;
    const chid = list.findIndex((item) => item && item.avatar === avatarUrl);
    if (chid === -1) return;
    // Note: in `selectCharacterById` (`script.js:899-901`), `setCharacterId(id)` ALREADY ran BEFORE `getChat()`!
    // Conversely, on re-clicking an already-open character (`script.js:906`), `#chat` already has messages or won't reload,
    // wait: if `ch` was already open AND still `shallow`, `unshallowCharacter` ran without `getChat()`. However, an
    // already-open character can never be `shallow === true` because opening it unshallowed it! Still, check world cleanly:
    const ch = list[chid];
    const fired = this._dispatchCriticalPathPrefetch(ctx, ch, {
      includeCharacterGet: false,
      includeChat: false,
      includeWorld: true,
    });
    if (fired) {
      this.stats.worldOverlapTriggers += 1;
    }
  }

  _dispatchCriticalPathPrefetch(ctx, ch, { includeCharacterGet, includeChat, includeWorld }) {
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

    const worldName = ch?.data?.extensions?.world;
    if (includeWorld && this._shouldPrefetchWorld(ctx, worldName)) {
      this._netOpt.prefetchRead('/api/worldinfo/get', {
        method: 'POST',
        headers,
        cache: 'no-cache',
        body: JSON.stringify({ name: String(worldName).trim() }),
      });
      dispatched = true;
    }

    return dispatched;
  }
}
