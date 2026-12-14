/**
 * Card-Click Waterfall Collapser & Polite Idle Top-2 Pre-Warmer (`src/card-prefetcher.js` - v1.3.0)
 *
 * Root cause addressed:
 * With `performance.lazyLoadCharacters: true`, clicking a character card in SillyTavern (`script.js:875-902` ->
 * `script.js:7634-7708` -> `world-info.js:2036-2059`) executes a 3-stage serial `POST` waterfall:
 *   1. `await POST /api/characters/get` (`3.2 ~ 4.4 MB` Gzip on giant cards -> `6.5 ~ 8.8s` on 4 Mbps cloud bandwidth)
 *   2. *then* `await POST /api/chats/get`
 *   3. *then* `printMessages()` -> `CHAT_CHANGED` -> `await POST /api/worldinfo/get` (`1.6 ~ 2.2 MB` Gzip -> `3.5 ~ 4.5s`)
 *
 * Safeguards & Contracts (Su Baizhou v1.3 v2 Approved):
 * 1. Desktop hover (`pointerType === 'mouse'`, `120ms` intent debounce, cancelled on `pointerout`) & left-click
 *    `pointerdown` (`pointerType === 'mouse' && button === 0`) on `.character_select[data-chid]` launch all 3 reads
 *    in parallel — strictly ignoring right-click context menus (`button !== 0`) and mobile touch list-scrolling!
 * 2. Mobile tap & programmatic `selectCharacterById` fallback: hooks `NetworkSaveOptimizer.setCharacterFetchHook`
 *    so the instant a real `POST /api/characters/get` starts, `/api/chats/get` (only if `ch.chat` is non-empty)
 *    and `ctx.loadWorldInfo(world)` launch concurrently in parallel (0 touch-scroll waste + 100% waterfall collapse).
 * 3. Checks `ctx.getWorldInfoNames?.()` (`st-context.js:284`) before warming a worldbook so deleted/missing worldbooks
 *    are skipped cleanly without 404/error spam.
 * 4. Polite idle pre-warm `2500ms` after `APP_READY` warms `characters/get` + `loadWorldInfo` sequentially for at most
 *    the top 2 shallow characters with `date_last_chat > 0` (pausing immediately if generating, hidden, or disabled).
 */

import { resolveEventTypes } from './fast-load-governor.js';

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
    this._genActive = false;
    this._hoverTimer = 0;
    this._hoveredElem = null;
    this._idleTimer = 0;
    this._epoch = 0;

    this.stats = {
      hoverPrefetchTriggers: 0,
      waterfallCollapseTriggers: 0,
      idlePrewarmedCards: 0,
    };
  }

  /**
   * Attach hover/left-pointerdown listeners, `CHAT_CHANGED` invalidation,character-fetch waterfall hook, and idle pre-warmer.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   * @param {Document | undefined} [doc]
   */
  install(ctx, cleanup, doc = globalThis.document) {
    this._active = true;
    const myEpoch = ++this._epoch;

    const ev = resolveEventTypes(ctx);
    const es = ctx?.eventSource;
    if (es) {
      if (ev.CHAT_CHANGED) {
        cleanup.listenEvent(es, ev.CHAT_CHANGED, () => {
          this._netOpt?.invalidateReadCache('chats');
        });
      }
      if (ev.GENERATION_STARTED) {
        cleanup.listenEvent(es, ev.GENERATION_STARTED, (_type, _opts, dryRun) => {
          if (!dryRun) {
            this._genActive = true;
            this._cancelHoverTimer();
          }
        });
      }
      for (const endEvt of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (ev[endEvt]) {
          cleanup.listenEvent(es, ev[endEvt], () => {
            this._genActive = false;
          });
        }
      }
    }

    this._netOpt?.setCharacterFetchHook((avatarUrl) => {
      this.onCharacterFetchStarted(avatarUrl);
    });

    if (doc && typeof doc.addEventListener === 'function') {
      cleanup.listenDom(
        doc,
        'pointerover',
        (e) => {
          const pe = /** @type {PointerEvent} */ (e);
          if (!pe || pe.pointerType !== 'mouse') return;
          const cardEl = this._findCharacterTile(pe.target);
          if (!cardEl) return;
          if (this._hoveredElem === cardEl && this._hoverTimer) return;
          this._cancelHoverTimer();
          this._hoveredElem = cardEl;
          this._hoverTimer = setTimeout(() => {
            this._hoverTimer = 0;
            if (!this._active || this._hoveredElem !== cardEl) return;
            const chid = this._parseChid(cardEl);
            if (chid !== null && this.prefetchCharacterById(chid, { includeChat: true })) {
              this.stats.hoverPrefetchTriggers += 1;
            }
          }, 120);
        },
        { passive: true }
      );

      const onPointerLeaveOrCancel = (e) => {
        const pe = /** @type {PointerEvent} */ (e);
        if (!this._hoveredElem) return;
        const related = pe?.relatedTarget;
        if (related && typeof this._hoveredElem.contains === 'function' && this._hoveredElem.contains(/** @type {Node} */ (related))) {
          return;
        }
        const leavingTile = this._findCharacterTile(pe?.target);
        if (!leavingTile || leavingTile === this._hoveredElem) {
          this._cancelHoverTimer();
        }
      };

      cleanup.listenDom(doc, 'pointerout', onPointerLeaveOrCancel, { passive: true });
      cleanup.listenDom(doc, 'pointercancel', onPointerLeaveOrCancel, { passive: true });

      cleanup.listenDom(
        doc,
        'pointerdown',
        (e) => {
          const pe = /** @type {PointerEvent} */ (e);
          // `[P1-2]` Strictly desktop left-button only: ignore right-click (`button !== 0`) and mobile `touch` scrolling!
          if (!pe || pe.pointerType !== 'mouse' || pe.button !== 0) return;
          const cardEl = this._findCharacterTile(pe.target);
          if (!cardEl) return;
          this._cancelHoverTimer();
          const chid = this._parseChid(cardEl);
          if (chid !== null && this.prefetchCharacterById(chid, { includeChat: true })) {
            this.stats.hoverPrefetchTriggers += 1;
          }
        },
        { passive: true }
      );
    }

    this._idleTimer = setTimeout(() => {
      this._idleTimer = 0;
      this._runPoliteIdlePrewarm(myEpoch, doc);
    }, 2500);
    if (this._idleTimer && typeof /** @type {any} */ (this._idleTimer).unref === 'function') {
      /** @type {any} */ (this._idleTimer).unref();
    }

    cleanup.add('teardown-card-click-prefetcher', () => {
      this._active = false;
      this._epoch += 1;
      this._genActive = false;
      this._cancelHoverTimer();
      if (this._idleTimer) {
        clearTimeout(this._idleTimer);
        this._idleTimer = 0;
      }
      this._netOpt?.setCharacterFetchHook(null);
    });
  }

  _cancelHoverTimer() {
    if (this._hoverTimer) {
      clearTimeout(this._hoverTimer);
      this._hoverTimer = 0;
    }
    this._hoveredElem = null;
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
    if (!ctx || this._genActive || Boolean(ctx.streamingProcessor)) return false;
    return true;
  }

  _isWorldBookValid(ctx, worldName) {
    if (typeof worldName !== 'string' || !worldName.trim()) return false;
    if (typeof ctx.getWorldInfoNames === 'function') {
      try {
        const names = ctx.getWorldInfoNames();
        if (Array.isArray(names)) {
          return names.includes(worldName);
        }
      } catch {
        // Fall through if host getter throws
      }
    }
    return true;
  }

  /**
   * Trigger parallel prefetch for `ctx.characters[chid]`.
   * @param {number} chid
   * @param {{ includeChat?: boolean }} [opts]
   * @returns {boolean} True if at least one parallel prefetch action was dispatched
   */
  prefetchCharacterById(chid, { includeChat = true } = {}) {
    if (!this._canPrefetchNow()) return false;
    const ctx = this._getContext?.();
    const ch = ctx?.characters?.[chid];
    if (!ch || typeof ch !== 'object') return false;
    return this._dispatchParallelPrefetch(ctx, ch, { includeCharacterGet: Boolean(ch.shallow), includeChat });
  }

  /**
   * Callback invoked by `NetworkSaveOptimizer` the instant SillyTavern starts a real `POST /api/characters/get`
   * (e.g. mobile touch tap after scroll settles, or programmatic `selectCharacterById`), collapsing Stages 2 & 3
   * (`chats/get` + `worldinfo/get`) into parallel execution alongside Stage 1 (`characters/get`)!
   * @param {string} avatarUrl
   */
  onCharacterFetchStarted(avatarUrl) {
    if (!avatarUrl || !this._canPrefetchNow()) return;
    const ctx = this._getContext?.();
    const list = ctx?.characters;
    if (!Array.isArray(list)) return;
    const ch = list.find((item) => item && item.avatar === avatarUrl);
    if (!ch) return;
    const fired = this._dispatchParallelPrefetch(ctx, ch, {
      includeCharacterGet: false,
      includeChat: true,
    });
    if (fired) {
      this.stats.waterfallCollapseTriggers += 1;
    }
  }

  _dispatchParallelPrefetch(ctx, ch, { includeCharacterGet, includeChat }) {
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

    // `[P1-2]` Never prefetch `/api/chats/get` when `!ch.chat` (brand-new card without existing chat file)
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

    const worldName = ch.data?.extensions?.world;
    if (this._isWorldBookValid(ctx, worldName)) {
      if (typeof ctx.loadWorldInfo === 'function') {
        Promise.resolve(ctx.loadWorldInfo(worldName)).catch(() => {});
        dispatched = true;
      } else {
        this._netOpt.prefetchRead('/api/worldinfo/get', {
          method: 'POST',
          headers,
          cache: 'no-cache',
          body: JSON.stringify({ name: worldName }),
        });
        dispatched = true;
      }
    }

    return dispatched;
  }

  async _runPoliteIdlePrewarm(expectedEpoch, doc) {
    if (!this._canPrefetchNow() || this._epoch !== expectedEpoch) return;
    if (doc && doc.visibilityState === 'hidden') return;

    const ctx = this._getContext?.();
    const list = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const candidates = list
      .filter((c) => c && c.shallow === true && typeof c.avatar === 'string' && c.avatar && Number(c.date_last_chat) > 0)
      .sort((a, b) => Number(b.date_last_chat) - Number(a.date_last_chat))
      .slice(0, 2);

    const headers = typeof ctx?.getRequestHeaders === 'function'
      ? ctx.getRequestHeaders()
      : { 'Content-Type': 'application/json' };

    for (const ch of candidates) {
      if (!this._canPrefetchNow() || this._epoch !== expectedEpoch) return;
      if (doc && doc.visibilityState === 'hidden') return;
      if (!ch.shallow) continue;

      await this._netOpt.prefetchRead('/api/characters/get', {
        method: 'POST',
        headers,
        body: JSON.stringify({ avatar_url: ch.avatar }),
      });

      if (!this._canPrefetchNow() || this._epoch !== expectedEpoch) return;
      const worldName = ch.data?.extensions?.world;
      if (this._isWorldBookValid(ctx, worldName)) {
        if (typeof ctx.loadWorldInfo === 'function') {
          await Promise.resolve(ctx.loadWorldInfo(worldName)).catch(() => {});
        } else {
          await this._netOpt.prefetchRead('/api/worldinfo/get', {
            method: 'POST',
            headers,
            cache: 'no-cache',
            body: JSON.stringify({ name: worldName }),
          });
        }
      }
      this.stats.idlePrewarmedCards += 1;
    }
  }
}
