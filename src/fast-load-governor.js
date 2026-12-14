/**
 * First-Screen Fast Load Governor, Streaming FPS Budget, Async Image Decoder & Guarded Scroll-Back Paginator (v1.4.0)
 * - Zero silent boot-time hijacking of host sliders (`power_user.chat_truncation`, `power_user.streaming_fps`, or optional `tavern_helper.render.depth`).
 * - Explicit one-click Fast Load Budget preset (`20` initial floors + `15 FPS` step-5 streaming cadence + optional `4` live TavernHelper iframes)
 *   with field-level incremental `hostPresetBackup` snapshot (100% backward-compatible with v1.2/v1.3 backups),
 *   `SETTINGS_UPDATED` real-persistence handshake (`.on` + `removeListener`, never `.once` to avoid `lib/eventemitter.js:190` wrapper leak),
 *   and deterministic `cleanExtension()` rollback.
 * - Stateless `isHostGenerating(ctx, doc)` reads `ctx.streamingProcessor` and `document.body.dataset.generating === 'true'`
 *   (`script.js:4430, 7079, 7088`), eliminating `GENERATION_STARTED` (`script.js:4299`) permanent deadlocks on slash-command / early-return branches.
 * - Off-main-thread `decoding="async"` & `loading="lazy"` on `#message_template` / `#inline_avatar_template` and cold
 *   historical floor images (excluding `.TH-render`), tracked in an in-memory `Map` with detached-node pruning and
 *   zero `data-*` attribute pollution inside `.mes_text`.
 * - Guarded upward-scroll `#show_more_messages` auto-pagination aligned strictly with `utils.js:680-686`
 *   `isElementInViewport` (`rect.top >= 0`) + `scrollTop <= 20` + single-consumption gesture window + `750ms` cooldown.
 */

/**
 * Resolve host event types dictionary across ST 1.18.0 ~ 1.19.1+ (`eventTypes` camelCase & legacy `event_types`).
 * @param {any} ctx
 * @returns {Record<string, string>}
 */
export function resolveEventTypes(ctx) {
  return ctx?.eventTypes || ctx?.event_types || {};
}

/**
 * Stateless check for active SillyTavern generation (`script.js:4430, 5575, 7079, 7088`).
 * Immune to the 5 early-return branches between `GENERATION_STARTED` (`script.js:4299`) and `deactivateSendButtons()`
 * (`script.js:4430`) where slash commands (`/echo`, `/setvar`) exit without emitting `GENERATION_ENDED`.
 * @param {any} ctx
 * @param {Document | null | undefined} [doc]
 * @returns {boolean}
 */
export function isHostGenerating(ctx, doc = globalThis.document) {
  if (Boolean(ctx?.streamingProcessor)) return true;
  if (doc?.body?.dataset?.generating === 'true') return true;
  return false;
}

/**
 * Snap and clamp `streaming_fps` to SillyTavern's native `#streaming_fps` slider contract (`index.html:5353`, `min=5 max=100 step=5`).
 * @param {any} rawVal
 * @param {number} [fallback=15]
 * @returns {number}
 */
export function normalizeStreamingFpsStep5(rawVal, fallback = 15) {
  const num = typeof rawVal === 'number' ? rawVal : (typeof rawVal === 'string' && rawVal.trim() !== '' ? Number(rawVal) : NaN);
  if (!Number.isFinite(num)) return fallback;
  const stepped = Math.round(num / 5) * 5;
  return Math.max(5, Math.min(100, stepped));
}

/**
 * Trigger `ctx.saveSettingsDebounced()` and await SillyTavern's `SETTINGS_UPDATED` (`script.js:8110`),
 * which fires strictly AFTER `fetch('/api/settings/save')` returns `res.ok`.
 * Uses `.on()` + explicit `removeListener()` rather than `.once()` (`lib/eventemitter.js:190`).
 * @param {any} ctx
 * @param {number} [timeoutMs=4500]
 * @returns {Promise<{ persisted: boolean, reason: 'event' | 'no-debouncer' | 'no-eventsource' | 'timeout' }>}
 */
export function awaitSettingsPersisted(ctx, timeoutMs = 4500) {
  if (!ctx || typeof ctx.saveSettingsDebounced !== 'function') {
    return Promise.resolve({ persisted: false, reason: 'no-debouncer' });
  }
  const es = ctx.eventSource;
  const ev = resolveEventTypes(ctx);
  const evtName = ev.SETTINGS_UPDATED;
  if (!es || typeof es.on !== 'function' || !evtName) {
    ctx.saveSettingsDebounced();
    return Promise.resolve({ persisted: false, reason: 'no-eventsource' });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timerId = null;

    const detach = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      try {
        if (typeof es.removeListener === 'function') {
          es.removeListener(evtName, onSaved);
        } else if (typeof es.off === 'function') {
          es.off(evtName, onSaved);
        }
      } catch {
        // Ignore teardown mismatch
      }
    };

    function onSaved() {
      if (settled) return;
      settled = true;
      detach();
      resolve({ persisted: true, reason: 'event' });
    }

    timerId = setTimeout(() => {
      if (settled) return;
      settled = true;
      detach();
      resolve({ persisted: false, reason: 'timeout' });
    }, timeoutMs);

    es.on(evtName, onSaved);
    ctx.saveSettingsDebounced();
  });
}

/**
 * Strict viewport check matching `F:\SillyTavern\public\scripts\utils.js:680-686` (`isElementInViewport`),
 * guaranteeing `script.js:1447,1468-1470` preserves `scrollTop(newHeight - prevHeight)` anchor!
 * @param {Element | null | undefined} el
 * @param {any} [win]
 * @returns {boolean}
 */
export function isShowMoreStrictlyInViewport(el, win = globalThis.window) {
  if (!el || typeof el.getBoundingClientRect !== 'function' || !win) return false;
  const rect = el.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return false;
  const vh = win.innerHeight || win.document?.documentElement?.clientHeight || 0;
  const vw = win.innerWidth || win.document?.documentElement?.clientWidth || 0;
  if (vh <= 0 || vw <= 0) return false;
  return rect.top >= 0 && rect.left >= 0 && rect.bottom <= vh && rect.right <= vw;
}

/**
 * Keep native `#chat_truncation` & `#chat_truncation_counter` UI controls synced with `power_user.chat_truncation`.
 * @param {number} val
 * @param {Document | undefined} [doc]
 */
export function syncChatTruncationDom(val, doc = globalThis.document) {
  if (!doc || typeof doc.getElementById !== 'function') return;
  for (const id of ['chat_truncation', 'chat_truncation_counter']) {
    const input = doc.getElementById(id);
    if (input && 'value' in input) {
      input.value = String(val);
    }
  }
}

/**
 * Keep native `#streaming_fps` & `#streaming_fps_counter` UI controls (`index.html:5353-5354`) synced with `power_user.streaming_fps`.
 * @param {number} val
 * @param {Document | undefined} [doc]
 */
export function syncStreamingFpsDom(val, doc = globalThis.document) {
  if (!doc || typeof doc.getElementById !== 'function') return;
  for (const id of ['streaming_fps', 'streaming_fps_counter']) {
    const input = doc.getElementById(id);
    if (input && 'value' in input) {
      input.value = String(val);
    }
  }
}

/**
 * Restore snapshotted host `chat_truncation`, `streaming_fps`, and optional `tavern_helper.render.depth` in memory
 * and clear `hostPresetBackup`. Must be called BEFORE `delete ctx.extensionSettings[EXTENSION_NAMESPACE]` in `cleanExtension()`.
 * @param {any} ctx
 * @param {Record<string, any> | null | undefined} settingsObj
 * @param {Document | undefined} [doc]
 * @returns {boolean} True if a valid snapshot existed and was applied
 */
export function restoreHostPresetValuesInMemory(ctx, settingsObj, doc = globalThis.document) {
  if (!settingsObj || typeof settingsObj !== 'object') return false;
  const backup = settingsObj.hostPresetBackup;
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
    return false;
  }

  let restoredAny = false;
  if (
    typeof backup.chatTruncation === 'number' &&
    Number.isFinite(backup.chatTruncation) &&
    backup.chatTruncation >= 0 &&
    ctx?.powerUserSettings &&
    typeof ctx.powerUserSettings === 'object'
  ) {
    const safeTrunc = Math.min(1000, Math.round(backup.chatTruncation));
    ctx.powerUserSettings.chat_truncation = safeTrunc;
    syncChatTruncationDom(safeTrunc, doc);
    restoredAny = true;
  }

  if (
    typeof backup.streamingFps === 'number' &&
    Number.isFinite(backup.streamingFps) &&
    backup.streamingFps >= 1 &&
    ctx?.powerUserSettings &&
    typeof ctx.powerUserSettings === 'object'
  ) {
    const safeFps = Math.min(100, Math.max(1, Math.round(backup.streamingFps)));
    ctx.powerUserSettings.streaming_fps = safeFps;
    syncStreamingFpsDom(safeFps, doc);
    restoredAny = true;
  }

  if (
    typeof backup.thRenderDepth === 'number' &&
    Number.isFinite(backup.thRenderDepth) &&
    backup.thRenderDepth >= 0 &&
    ctx?.extensionSettings?.tavern_helper?.render &&
    typeof ctx.extensionSettings.tavern_helper.render === 'object'
  ) {
    ctx.extensionSettings.tavern_helper.render.depth = Math.min(1000, Math.round(backup.thRenderDepth));
    restoredAny = true;
  }

  delete settingsObj.hostPresetBackup;
  return restoredAny;
}

export class FastLoadGovernor {
  /**
   * @param {() => any} getSettingsFn
   * @param {() => any} getContextFn
   */
  constructor(getSettingsFn, getContextFn) {
    this._getSettings = getSettingsFn;
    this._getContext = getContextFn;
    /**
     * @type {Map<Element, { hadDecoding: boolean, decoding: string | null, hadLoading: boolean, loading: string | null }>}
     */
    this._trackedImages = new Map();
    this._presetBusy = false;

    // Guarded upward-scroll pagination state (stateless host generation detection via `isHostGenerating`)
    this._lastChatChangedAt = 0;
    this._gestureUntil = 0;
    this._touchStartY = null;
    this._expanding = false;
    this._expandUnlockTimer = 0;
    this._cooldownUntil = 0;
    this._lastExpandedFirstMesId = null;
  }

  get isPresetBusy() {
    return this._presetBusy;
  }

  get trackedImageCount() {
    return this._trackedImages.size;
  }

  /**
   * Install image decoding hooks & guarded scroll-back paginator.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(ctx, cleanup) {
    this._lastChatChangedAt = Date.now();
    this.syncTemplateImages();

    const ev = resolveEventTypes(ctx);
    const es = ctx?.eventSource;

    if (es) {
      if (ev.CHAT_CHANGED) {
        cleanup.listenEvent(es, ev.CHAT_CHANGED, () => {
          this._onChatChanged();
        });
      }
      if (ev.MORE_MESSAGES_LOADED) {
        cleanup.listenEvent(es, ev.MORE_MESSAGES_LOADED, () => {
          this._onMoreMessagesLoaded();
        });
      }
      // Clear any active upward-wheel gesture window on generation attempt, NEVER latching a boolean `_genActive` (`[P1]`)
      if (ev.GENERATION_STARTED) {
        cleanup.listenEvent(es, ev.GENERATION_STARTED, (_type, _opts, dryRun) => {
          if (!dryRun) {
            this._gestureUntil = 0;
          }
        });
      }
    }

    const chatEl = typeof document !== 'undefined' ? document.getElementById('chat') : null;
    if (chatEl) {
      cleanup.listenDom(
        chatEl,
        'wheel',
        (e) => {
          if (e && typeof e.deltaY === 'number' && e.deltaY < -4) {
            this._openUpwardGestureWindow();
            this._tryAutoExpandTop(chatEl);
          }
        },
        { passive: true }
      );
      cleanup.listenDom(
        chatEl,
        'touchstart',
        (e) => {
          const y = e?.touches?.[0]?.clientY;
          this._touchStartY = typeof y === 'number' ? y : null;
        },
        { passive: true }
      );
      cleanup.listenDom(
        chatEl,
        'touchmove',
        (e) => {
          const y = e?.touches?.[0]?.clientY;
          if (typeof y === 'number' && typeof this._touchStartY === 'number' && y - this._touchStartY > 18) {
            this._openUpwardGestureWindow();
            this._tryAutoExpandTop(chatEl);
          }
        },
        { passive: true }
      );
      cleanup.listenDom(
        chatEl,
        'scroll',
        () => {
          this._tryAutoExpandTop(chatEl);
        },
        { passive: true }
      );
    }

    cleanup.add('teardown-fast-load-governor', () => {
      this._clearExpandTimer();
      this._expanding = false;
      this._gestureUntil = 0;
      this._touchStartY = null;
      this._lastExpandedFirstMesId = null;
      this.restoreAllImages();
    });
  }

  _clearExpandTimer() {
    if (this._expandUnlockTimer) {
      clearTimeout(this._expandUnlockTimer);
      this._expandUnlockTimer = 0;
    }
  }

  _onChatChanged() {
    this._clearExpandTimer();
    this._lastChatChangedAt = Date.now();
    this._gestureUntil = 0;
    this._touchStartY = null;
    this._expanding = false;
    this._lastExpandedFirstMesId = null;
    this.pruneDetachedImages();
  }

  _onMoreMessagesLoaded() {
    this._clearExpandTimer();
    this._gestureUntil = 0;
    this._touchStartY = null;
    this._cooldownUntil = Date.now() + 750;
    this._expanding = false;
  }

  _openUpwardGestureWindow() {
    const now = Date.now();
    if (this._expanding || now < this._cooldownUntil) return;
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableSmoothScrollBack) return;
    this._gestureUntil = now + 260;
  }

  /**
   * Attempt guarded `#show_more_messages` trigger when all 6 safety invariants hold.
   * @param {HTMLElement} chatEl
   * @returns {boolean}
   */
  _tryAutoExpandTop(chatEl) {
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableSmoothScrollBack) return false;

    const now = Date.now();
    // Guard 1: active upward gesture + not in single-flight or post-load cooldown
    if (this._expanding || now < this._cooldownUntil || now > this._gestureUntil) {
      return false;
    }
    // Guard 2: settle window after CHAT_CHANGED (prevents firing before printMessages scrolls to bottom)
    if (now - this._lastChatChangedAt < 900) {
      return false;
    }
    // Guard 3 (`[P1]`): stateless host generation check (immune to slash-command early-return deadlocks)
    const doc = chatEl.ownerDocument || globalThis.document;
    const liveCtx = this._getContext?.();
    if (isHostGenerating(liveCtx, doc)) {
      return false;
    }
    // Guard 4: strict top scroll zone (`<= 20px`)
    if (typeof chatEl.scrollTop !== 'number' || chatEl.scrollTop > 20) {
      return false;
    }
    // Guard 5: `#show_more_messages` present inside `#chat` AND strictly inside browser viewport (`rect.top >= 0`)
    const win = doc?.defaultView || globalThis.window;
    const showMoreBtn = chatEl.querySelector('#show_more_messages');
    if (!(showMoreBtn instanceof HTMLElement) || !isShowMoreStrictlyInViewport(showMoreBtn, win)) {
      return false;
    }
    // Guard 6: first displayed `.mes` has `mesid > 0` and progressed since previous expansion
    const firstFloor = chatEl.querySelector(':scope > .mes');
    const rawMesId = firstFloor?.getAttribute('mesid');
    const firstMesId = rawMesId !== null && rawMesId !== undefined && rawMesId !== '' ? Number(rawMesId) : NaN;
    if (!Number.isInteger(firstMesId) || firstMesId <= 0 || firstMesId === this._lastExpandedFirstMesId) {
      return false;
    }

    // Consume gesture window IMMEDIATELY so inertial wheel events cannot cascade!
    this._gestureUntil = 0;
    this._touchStartY = null;
    this._expanding = true;
    this._lastExpandedFirstMesId = firstMesId;

    this._clearExpandTimer();
    this._expandUnlockTimer = setTimeout(() => {
      this._expandUnlockTimer = 0;
      this._gestureUntil = 0;
      this._cooldownUntil = Date.now() + 750;
      this._expanding = false;
    }, 4500);

    showMoreBtn.click();
    return true;
  }

  /**
   * Snapshot original `decoding`/`loading` attributes once in memory before patching.
   * @param {Element} img
   * @param {{ decoding?: string, loading?: string }} attrs
   */
  _patchImageAttr(img, attrs) {
    if (!img || typeof img.getAttribute !== 'function' || typeof img.setAttribute !== 'function') return;
    if (!this._trackedImages.has(img)) {
      this._trackedImages.set(img, {
        hadDecoding: img.hasAttribute('decoding'),
        decoding: img.getAttribute('decoding'),
        hadLoading: img.hasAttribute('loading'),
        loading: img.getAttribute('loading'),
      });
    }
    if (attrs.decoding) {
      img.setAttribute('decoding', attrs.decoding);
    }
    if (attrs.loading) {
      img.setAttribute('loading', attrs.loading);
    }
  }

  /**
   * Prune detached `<img>` nodes from `_trackedImages` so switched/deleted chats never retain DOM references.
   * @returns {number} Number of pruned detached entries
   */
  pruneDetachedImages() {
    let pruned = 0;
    for (const img of this._trackedImages.keys()) {
      if (img && img.isConnected === false) {
        this._trackedImages.delete(img);
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Apply or unwind off-main-thread image decoding on SillyTavern's core avatar templates.
   * @param {Document | undefined} [doc]
   */
  syncTemplateImages(doc = globalThis.document) {
    this.pruneDetachedImages();
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableAsyncImageDecode) {
      this.restoreAllImages();
      return;
    }
    if (!doc || typeof doc.querySelector !== 'function') return;

    const msgAvatarImg = doc.querySelector('#message_template .avatar img');
    if (msgAvatarImg) {
      this._patchImageAttr(msgAvatarImg, { decoding: 'async' });
    }
    const inlineAvatarImg = doc.querySelector('#inline_avatar_template .avatar img');
    if (inlineAvatarImg) {
      this._patchImageAttr(inlineAvatarImg, { decoding: 'async', loading: 'lazy' });
    }
  }

  /**
   * Apply async decoding & lazy loading to images inside cold historical floors (strictly skipping `.TH-render`).
   * @param {Element[]} coldFloors
   */
  optimizeColdFloorImages(coldFloors) {
    this.pruneDetachedImages();
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableAsyncImageDecode || !Array.isArray(coldFloors)) return;

    for (const floor of coldFloors) {
      if (!floor || typeof floor.querySelectorAll !== 'function') continue;
      const imgs = floor.querySelectorAll('.mes_block img');
      imgs.forEach((img) => {
        if (!img.closest?.('.TH-render')) {
          this._patchImageAttr(img, { decoding: 'async', loading: 'lazy' });
        }
      });
    }
  }

  /**
   * Apply off-main-thread `decoding="async"` (without `loading="lazy"`) to visible hot-floor images
   * (strictly skipping `.TH-render`) so slow external GIFs never block main-thread rasterization.
   * @param {Element[]} hotFloors
   */
  optimizeHotFloorImages(hotFloors) {
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableAsyncImageDecode || !Array.isArray(hotFloors)) return;

    for (const floor of hotFloors) {
      if (!floor || typeof floor.querySelectorAll !== 'function') continue;
      const imgs = floor.querySelectorAll('.mes_block img');
      imgs.forEach((img) => {
        if (!img.closest?.('.TH-render')) {
          this._patchImageAttr(img, { decoding: 'async' });
        }
      });
    }
  }

  /**
   * Restore original `decoding` and `loading` attributes on all tracked images and empty the tracking map.
   */
  restoreAllImages() {
    for (const [img, snap] of this._trackedImages.entries()) {
      try {
        if (snap.hadDecoding && snap.decoding !== null) {
          img.setAttribute('decoding', snap.decoding);
        } else {
          img.removeAttribute('decoding');
        }
        if (snap.hadLoading && snap.loading !== null) {
          img.setAttribute('loading', snap.loading);
        } else {
          img.removeAttribute('loading');
        }
      } catch {
        // Ignore detached or non-DOM test nodes
      }
    }
    this._trackedImages.clear();
  }

  /**
   * Explicit user action: incrementally snapshot untouched host defaults, apply fast first-screen floor,
   * step-5 aligned `streaming_fps`, and optional TavernHelper render depth, then await `SETTINGS_UPDATED`.
   * @param {{ timeoutMs?: number, doc?: Document }} [options]
   */
  async applyFastLoadPreset({ timeoutMs = 4500, doc = globalThis.document } = {}) {
    if (this._presetBusy) {
      return { ok: false, busy: true, persisted: false, reason: 'busy' };
    }
    const ctx = this._getContext?.();
    const settings = this._getSettings?.();
    if (!ctx || !settings) {
      return { ok: false, busy: false, persisted: false, reason: 'no-context' };
    }

    this._presetBusy = true;
    try {
      const rawTrunc = typeof settings.fastChatTruncation === 'number' && Number.isFinite(settings.fastChatTruncation)
        ? Math.round(settings.fastChatTruncation)
        : 20;
      const rawDepth = typeof settings.fastThRenderDepth === 'number' && Number.isFinite(settings.fastThRenderDepth)
        ? Math.round(settings.fastThRenderDepth)
        : 4;
      const targetTrunc = Math.max(5, Math.min(200, rawTrunc));
      const targetFps = normalizeStreamingFpsStep5(settings.fastStreamingFps, 15);
      const targetDepth = Math.max(1, Math.min(30, rawDepth));

      if (
        !settings.hostPresetBackup ||
        typeof settings.hostPresetBackup !== 'object' ||
        Array.isArray(settings.hostPresetBackup)
      ) {
        settings.hostPresetBackup = {};
      }
      const backup = settings.hostPresetBackup;

      // Field-level incremental capture: preserves original v1.2/v1.3 backups while backfilling newly added fields (`streamingFps`)
      if (backup.chatTruncation === undefined) {
        backup.chatTruncation = typeof ctx.powerUserSettings?.chat_truncation === 'number'
          ? ctx.powerUserSettings.chat_truncation
          : null;
      }
      if (backup.streamingFps === undefined) {
        backup.streamingFps = typeof ctx.powerUserSettings?.streaming_fps === 'number'
          ? ctx.powerUserSettings.streaming_fps
          : null;
      }
      if (backup.thRenderDepth === undefined) {
        backup.thRenderDepth = typeof ctx.extensionSettings?.tavern_helper?.render?.depth === 'number'
          ? ctx.extensionSettings.tavern_helper.render.depth
          : null;
      }

      let changedTruncation = false;
      let changedStreamingFps = false;
      let changedThDepth = false;

      if (ctx.powerUserSettings && typeof ctx.powerUserSettings === 'object') {
        ctx.powerUserSettings.chat_truncation = targetTrunc;
        syncChatTruncationDom(targetTrunc, doc);
        changedTruncation = true;

        ctx.powerUserSettings.streaming_fps = targetFps;
        syncStreamingFpsDom(targetFps, doc);
        changedStreamingFps = true;
      }

      if (ctx.extensionSettings?.tavern_helper?.render && typeof ctx.extensionSettings.tavern_helper.render === 'object') {
        ctx.extensionSettings.tavern_helper.render.depth = targetDepth;
        changedThDepth = true;
      }

      const needsReloadForTavernHelper = Boolean(
        changedThDepth && typeof globalThis !== 'undefined' && globalThis.TavernHelper
      );

      const persistRes = await awaitSettingsPersisted(ctx, timeoutMs);
      return {
        ok: persistRes.persisted,
        busy: false,
        persisted: persistRes.persisted,
        reason: persistRes.reason,
        changedTruncation,
        changedStreamingFps,
        changedThDepth,
        appliedTruncation: targetTrunc,
        appliedStreamingFps: targetFps,
        appliedThDepth: targetDepth,
        needsReloadForTavernHelper,
      };
    } finally {
      this._presetBusy = false;
    }
  }

  /**
   * Explicit user action: restore `hostPresetBackup` back to host settings and await `SETTINGS_UPDATED` persistence.
   * @param {{ timeoutMs?: number, doc?: Document }} [options]
   */
  async restoreFastLoadPreset({ timeoutMs = 4500, doc = globalThis.document } = {}) {
    if (this._presetBusy) {
      return { ok: false, busy: true, persisted: false, reason: 'busy' };
    }
    const ctx = this._getContext?.();
    const settings = this._getSettings?.();
    if (!ctx || !settings) {
      return { ok: false, busy: false, persisted: false, reason: 'no-context' };
    }

    this._presetBusy = true;
    try {
      const hadThBackup = typeof settings.hostPresetBackup?.thRenderDepth === 'number';
      const restored = restoreHostPresetValuesInMemory(ctx, settings, doc);
      if (!restored) {
        return { ok: false, busy: false, persisted: false, reason: 'no-backup' };
      }
      const needsReloadForTavernHelper = Boolean(
        hadThBackup && typeof globalThis !== 'undefined' && globalThis.TavernHelper
      );
      const persistRes = await awaitSettingsPersisted(ctx, timeoutMs);
      return {
        ok: persistRes.persisted,
        busy: false,
        persisted: persistRes.persisted,
        reason: persistRes.reason,
        needsReloadForTavernHelper,
      };
    } finally {
      this._presetBusy = false;
    }
  }
}
