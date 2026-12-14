/**
 * Chat Floor Off-Screen Containment, First-Paint Quiet Debounce, Two-Phase FastDOM Read/Write Batching & Streaming Freeze (v1.5.0)
 * - ZERO destructive `<iframe>` DOM removal: 100% compatible with third-party renderers (`div.TH-render`),
 *   `blob:` URL lifecycles, and stateful card scripts.
 * - First-Paint Quiet Window (`360ms`): both chat lifecycle events AND `MutationObserver` route through `delayedPass()`,
 *   guaranteeing `printMessages()` First Paint, `ST-Prompt-Template`, and `JS-Slash-Runner` iframe mounts are never preempted on frame 1.
 * - Strict Two-Phase FastDOM Read/Write separation:
 *   - Phase 1 (Read-Only): collects all floor states and measures `floor.offsetHeight` for newly-cold floors
 *     in a single layout pass BEFORE mutating any DOM styles or classes (eliminates 96x Layout Thrashing on 100-floor chats).
 *   - Phase 2 (Write-Only): applies `--st-deo-floor-h`, `content-visibility: auto` (`st-deo-cold-floor`),
 *     optional external fold bars, and image decode attributes with ZERO layout reads.
 * - Stateless streaming freeze via `isHostGenerating(ctx, doc)` (`script.js:4430, 5575, 7079, 7088`) — immune to
 *   slash-command early-return deadlocks, pausing cold-floor passes during active streaming and running an async
 *   `360ms` post-generation pass on `GENERATION_ENDED` / `GENERATION_STOPPED`.
 * - Optional old-floor visual fold mounts its toggle bar inside `.mes_block` BEFORE `.mes_text` (NEVER inside
 *   `.mes_text`), guaranteeing `mesBlock.find('.mes_text').text()` (`script.js:8142`) is 100% unpolluted.
 */

import { isHostGenerating } from './fast-load-governor.js';

const COLD_FLOOR_CLASS = 'st-deo-cold-floor';
const FOLDED_FLOOR_CLASS = 'st-deo-folded-floor';
const FIRST_PAINT_QUIET_DEBOUNCE_MS = 360;

export class ChatDomVirtualizer {
  /**
   * @param {() => any} getSettingsFn
   * @param {import('./compat-bridge.js').DualEndCompatBridge} bridge
   * @param {import('./fast-load-governor.js').FastLoadGovernor | null} [loadGovernor]
   * @param {(() => any) | null} [getContextFn]
   */
  constructor(getSettingsFn, bridge, loadGovernor = null, getContextFn = null) {
    this._getSettings = getSettingsFn;
    this._bridge = bridge;
    this._loadGovernor = loadGovernor;
    this._getContext = getContextFn;
    this._scheduled = false;
    this._rafId = 0;
    this._timerId = 0;
    this.coldFloorCount = 0;
    this.liveIframeCount = 0;
  }

  /**
   * Attach observers and lifecycle listeners.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(ctx, cleanup) {
    if (!this._getContext) {
      this._getContext = () => ctx;
    }

    const delayedPass = () => {
      if (this._timerId) clearTimeout(this._timerId);
      this._timerId = setTimeout(() => {
        this._timerId = 0;
        this.scheduleOptimizePass();
      }, FIRST_PAINT_QUIET_DEBOUNCE_MS);
    };

    const ev = ctx.eventTypes || ctx.event_types || {};
    for (const key of [
      'CHAT_CHANGED',
      'CHARACTER_MESSAGE_RENDERED',
      'USER_MESSAGE_RENDERED',
      'MESSAGE_RECEIVED',
      'MESSAGE_DELETED',
      'MESSAGE_UPDATED',
      'MESSAGE_SWIPED',
      'MORE_MESSAGES_LOADED',
      'GENERATION_ENDED',
      'GENERATION_STOPPED',
    ]) {
      if (ev[key]) {
        cleanup.listenEvent(ctx.eventSource, ev[key], delayedPass);
      }
    }

    const chatEl = typeof document !== 'undefined' ? document.getElementById('chat') : null;
    if (chatEl && typeof MutationObserver === 'function') {
      const obs = new MutationObserver((mutations) => {
        if (isHostGenerating(this._getContext?.(), chatEl.ownerDocument || globalThis.document)) {
          return;
        }
        for (const m of mutations) {
          if (m.type === 'childList' && (m.addedNodes.length > 0 || m.removedNodes.length > 0)) {
            // Route through `delayedPass()` so `printMessages()` First Paint & extension mounts are NEVER preempted on frame 1!
            delayedPass();
            break;
          }
        }
      });
      obs.observe(chatEl, { childList: true });
      cleanup.add('chat-childlist-observer', () => obs.disconnect());
    }

    cleanup.add('restore-all-virtualized-dom', () => {
      if (this._timerId) {
        clearTimeout(this._timerId);
        this._timerId = 0;
      }
      if (this._rafId) {
        cancelAnimationFrame(this._rafId);
        this._rafId = 0;
      }
      this._scheduled = false;
      this.clearFloorClasses();
    });

    delayedPass();
  }

  scheduleOptimizePass() {
    if (this._scheduled) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.runOptimizePass();
      return;
    }
    this._scheduled = true;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = 0;
      this._scheduled = false;
      this.runOptimizePass();
    });
  }

  /**
   * Two-Phase FastDOM pass: Phase 1 reads all layout geometry (`offsetHeight`), Phase 2 writes all styles/classes.
   * Pauses cleanly without touching layout while host streaming generation is active.
   * @param {Document | undefined} [doc]
   */
  runOptimizePass(doc = globalThis.document) {
    if (!doc || typeof doc.getElementById !== 'function') return;
    const cfg = this._getSettings?.() || {};
    const chatEl = doc.getElementById('chat');
    if (!chatEl) return;

    if (!cfg.enabled) {
      this.clearFloorClasses(doc);
      return;
    }

    if (isHostGenerating(this._getContext?.(), doc)) {
      return;
    }

    const floors = Array.from(chatEl.querySelectorAll(':scope > .mes'));
    const total = floors.length;
    if (total === 0) {
      this.coldFloorCount = 0;
      this.liveIframeCount = 0;
      return;
    }

    const rawHot = typeof cfg.keepHotFloors === 'number' && Number.isFinite(cfg.keepHotFloors) ? Math.round(cfg.keepHotFloors) : 4;
    const rawFold = typeof cfg.autoFoldOlderThan === 'number' && Number.isFinite(cfg.autoFoldOlderThan) ? Math.round(cfg.autoFoldOlderThan) : 18;
    const hotFloorTail = Math.max(2, Math.min(20, rawHot));
    const autoFoldTail = Math.max(4, Math.min(500, rawFold));
    const coldCutoff = Math.max(0, total - hotFloorTail);
    const foldCutoff = Math.max(0, total - autoFoldTail);
    const hideExtActive = Boolean(this._bridge?.peerExtensions?.hideExtension);

    // ==================== PHASE 1: READ-ONLY PASS (ZERO DOM/STYLE MUTATIONS) ====================
    let iframeCnt = 0;
    const plans = new Array(total);

    for (let i = 0; i < total; i++) {
      const floor = /** @type {HTMLElement} */ (floors[i]);
      const mesId = floor.getAttribute('mesid') ?? String(i);
      const isEditing = Boolean(floor.querySelector('.edit_textarea'));
      const iframes = Array.from(floor.querySelectorAll('iframe'));
      const hasLiveIframe = iframes.length > 0;
      iframeCnt += iframes.length;

      const standaloneIframesToLazy = [];
      if (cfg.enableStandaloneIframeLazy && hasLiveIframe) {
        for (const ifr of iframes) {
          if (!ifr.closest?.('.TH-render') && !ifr.hasAttribute('loading')) {
            standaloneIframesToLazy.push(ifr);
          }
        }
      }

      const isProtected =
        floor.classList.contains('last_mes') ||
        i >= coldCutoff ||
        isEditing ||
        hasLiveIframe;

      const wantCold = Boolean(cfg.enableCssContainment && !isProtected);
      const alreadyCold = floor.classList.contains(COLD_FLOOR_CLASS);
      const measuredH = wantCold && !alreadyCold ? Math.round(floor.offsetHeight || 0) : 0;

      const canFold =
        Boolean(cfg.enableOldFloorFold) &&
        !hideExtActive &&
        !isEditing &&
        !hasLiveIframe;
      const shouldFold =
        canFold &&
        i < foldCutoff &&
        floor.dataset?.stDeoUnfolded !== '1';
      const existingBar = floor.querySelector(':scope > .mes_block > .st-deo-fold-bar');

      plans[i] = {
        floor,
        mesId,
        standaloneIframesToLazy,
        wantCold,
        alreadyCold,
        measuredH,
        canFold,
        shouldFold,
        existingBar,
      };
    }

    // ==================== PHASE 2: WRITE-ONLY PASS (ZERO LAYOUT READS) ====================
    let coldCnt = 0;
    const coldFloors = [];
    const hotFloors = [];

    for (let i = 0; i < total; i++) {
      const p = plans[i];
      const { floor, mesId } = p;

      for (const ifr of p.standaloneIframesToLazy) {
        ifr.setAttribute('loading', 'lazy');
      }

      if (p.wantCold) {
        if (!p.alreadyCold) {
          if (p.measuredH > 40) {
            floor.style.setProperty('--st-deo-floor-h', `${p.measuredH}px`);
          }
          floor.classList.add(COLD_FLOOR_CLASS);
        }
        coldCnt += 1;
        coldFloors.push(floor);
      } else {
        if (p.alreadyCold) {
          floor.classList.remove(COLD_FLOOR_CLASS);
        }
        hotFloors.push(floor);
      }

      if (p.shouldFold) {
        this._ensureExternalFoldBanner(floor, mesId, p.existingBar, doc);
        floor.classList.add(FOLDED_FLOOR_CLASS);
      } else {
        floor.classList.remove(FOLDED_FLOOR_CLASS);
        if (p.existingBar && !p.canFold) {
          p.existingBar.remove();
        } else if (p.existingBar) {
          // Keep mesId label synced after deleteMessage re-indexing
          p.existingBar.textContent = `已折叠旧楼层 #${mesId}（省渲染） · 点击展开阅读`;
        }
      }
    }

    this.coldFloorCount = coldCnt;
    this.liveIframeCount = iframeCnt;
    this._loadGovernor?.optimizeColdFloorImages(coldFloors);
    this._loadGovernor?.optimizeHotFloorImages(hotFloors);
  }

  /**
   * Mount fold bar strictly OUTSIDE `.mes_text` (as a preceding sibling inside `.mes_block`)
   * so `mesBlock.find('.mes_text').text()` (`script.js:8142`) is never polluted!
   * @param {HTMLElement} floor
   * @param {string} mesId
   * @param {Element | null} [existingBar]
   * @param {Document} [doc]
   */
  _ensureExternalFoldBanner(floor, mesId, existingBar = null, doc = globalThis.document) {
    const mesBlock = floor.querySelector(':scope > .mes_block');
    const mesText = mesBlock?.querySelector(':scope > .mes_text');
    if (!mesBlock || !mesText) return;

    let bar = /** @type {HTMLButtonElement | null} */ (
      existingBar || mesBlock.querySelector(':scope > .st-deo-fold-bar')
    );
    const labelText = `已折叠旧楼层 #${mesId}（省渲染） · 点击展开阅读`;
    if (!bar) {
      bar = doc.createElement('button');
      bar.type = 'button';
      bar.className = 'st-deo-fold-bar';
      bar.addEventListener('click', () => {
        floor.dataset.stDeoUnfolded = '1';
        floor.classList.remove(FOLDED_FLOOR_CLASS);
      });
      mesBlock.insertBefore(bar, mesText);
    }
    bar.textContent = labelText;
  }

  clearFloorClasses(doc = globalThis.document) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    doc.querySelectorAll('#chat > .mes').forEach((el) => {
      if (el && el.classList) {
        el.classList.remove(COLD_FLOOR_CLASS, FOLDED_FLOOR_CLASS);
        el.style?.removeProperty?.('--st-deo-floor-h');
        if (el.dataset) {
          delete el.dataset.stDeoUnfolded;
        }
      }
    });
    doc.querySelectorAll('#chat .st-deo-fold-bar').forEach((el) => el.remove?.());
    this.coldFloorCount = 0;
  }
}
