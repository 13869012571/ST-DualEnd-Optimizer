/**
 * Chat Floor Off-Screen Containment, TavernHelper Render-Depth Synergy & Zero-Pollution Old-Floor Folding (v2)
 * - ZERO destructive `<iframe>` DOM removal (`replaceWith` removed): 100% compatible with `JS-Slash-Runner`
 *   Vue `<Teleport defer :to="element">` (`div.TH-render`), `blob:` URL lifecycles, and stateful card scripts!
 * - Applies `content-visibility: auto` + measured `--st-deo-floor-h` intrinsic height strictly to cold historical
 *   floors that are NOT active tail floors, NOT in edit mode (`.edit_textarea`), and NOT hosting live `<iframe>`s
 *   (so iframe `ResizeObserver` never receives `0px` offscreen rects).
 * - Optional old-floor visual fold mounts its toggle bar inside `.mes_block` BEFORE `.mes_text` (NEVER inside
 *   `.mes_text`), guaranteeing `mesBlock.find('.mes_text').text()` (`script.js:8142`) is 100% unpolluted.
 */

const COLD_FLOOR_CLASS = 'st-deo-cold-floor';
const FOLDED_FLOOR_CLASS = 'st-deo-folded-floor';

export class ChatDomVirtualizer {
  /**
   * @param {() => any} getSettingsFn
   * @param {import('./compat-bridge.js').DualEndCompatBridge} bridge
   * @param {import('./fast-load-governor.js').FastLoadGovernor | null} [loadGovernor]
   */
  constructor(getSettingsFn, bridge, loadGovernor = null) {
    this._getSettings = getSettingsFn;
    this._bridge = bridge;
    this._loadGovernor = loadGovernor;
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
    const delayedPass = () => {
      if (this._timerId) clearTimeout(this._timerId);
      this._timerId = setTimeout(() => {
        this._timerId = 0;
        this.scheduleOptimizePass();
      }, 280);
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
    ]) {
      if (ev[key]) {
        cleanup.listenEvent(ctx.eventSource, ev[key], delayedPass);
      }
    }

    const chatEl = typeof document !== 'undefined' ? document.getElementById('chat') : null;
    if (chatEl && typeof MutationObserver === 'function') {
      const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'childList' && (m.addedNodes.length > 0 || m.removedNodes.length > 0)) {
            this.scheduleOptimizePass();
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
    this._scheduled = true;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = 0;
      this._scheduled = false;
      this.runOptimizePass();
    });
  }

  runOptimizePass() {
    if (typeof document === 'undefined') return;
    const cfg = this._getSettings?.() || {};
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    if (!cfg.enabled) {
      this.clearFloorClasses();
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

    let coldCnt = 0;
    let iframeCnt = 0;
    const coldFloors = [];
    const hotFloors = [];

    for (let i = 0; i < total; i++) {
      const floor = /** @type {HTMLElement} */ (floors[i]);
      const mesId = floor.getAttribute('mesid') ?? String(i);
      const isEditing = Boolean(floor.querySelector('.edit_textarea'));
      const iframes = floor.querySelectorAll('iframe');
      const hasLiveIframe = iframes.length > 0;
      iframeCnt += iframes.length;

      // Apply non-destructive native lazy loading ONLY to standalone non-TavernHelper iframes
      if (cfg.enableStandaloneIframeLazy && hasLiveIframe) {
        iframes.forEach((ifr) => {
          if (!ifr.closest('.TH-render') && !ifr.hasAttribute('loading')) {
            ifr.setAttribute('loading', 'lazy');
          }
        });
      }

      const isProtected =
        floor.classList.contains('last_mes') ||
        i >= coldCutoff ||
        isEditing ||
        hasLiveIframe;

      // 1. Safe CSS Containment with measured intrinsic height (never collapses scrollbars or ResizeObservers)
      if (cfg.enableCssContainment && !isProtected) {
        if (!floor.classList.contains(COLD_FLOOR_CLASS)) {
          const measuredH = Math.round(floor.offsetHeight);
          if (measuredH > 40) {
            floor.style.setProperty('--st-deo-floor-h', `${measuredH}px`);
          }
          floor.classList.add(COLD_FLOOR_CLASS);
        }
        coldCnt += 1;
        coldFloors.push(floor);
      } else {
        floor.classList.remove(COLD_FLOOR_CLASS);
        hotFloors.push(floor);
      }

      // 2. Conflict-aware old-floor visual fold (yields automatically when third-party `hide` is installed)
      const canFold =
        Boolean(cfg.enableOldFloorFold) &&
        !this._bridge?.peerExtensions?.hideExtension &&
        !isEditing &&
        !hasLiveIframe;
      const shouldFold =
        canFold &&
        i < Math.max(0, total - autoFoldTail) &&
        floor.dataset.stDeoUnfolded !== '1';

      if (shouldFold) {
        this._ensureExternalFoldBanner(floor, mesId);
        floor.classList.add(FOLDED_FLOOR_CLASS);
      } else {
        floor.classList.remove(FOLDED_FLOOR_CLASS);
        const existingBar = floor.querySelector(':scope > .mes_block > .st-deo-fold-bar');
        if (existingBar && !canFold) {
          existingBar.remove();
        } else if (existingBar) {
          // Keep mesId label synced after deleteMessage re-indexing
          existingBar.textContent = `已折叠旧楼层 #${mesId}（省渲染） · 点击展开阅读`;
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
   */
  _ensureExternalFoldBanner(floor, mesId) {
    const mesBlock = floor.querySelector(':scope > .mes_block');
    const mesText = mesBlock?.querySelector(':scope > .mes_text');
    if (!mesBlock || !mesText) return;

    let bar = /** @type {HTMLButtonElement | null} */ (
      mesBlock.querySelector(':scope > .st-deo-fold-bar')
    );
    const labelText = `已折叠旧楼层 #${mesId}（省渲染） · 点击展开阅读`;
    if (!bar) {
      bar = document.createElement('button');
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

  clearFloorClasses() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('#chat > .mes').forEach((el) => {
      if (el instanceof HTMLElement) {
        el.classList.remove(COLD_FLOOR_CLASS, FOLDED_FLOOR_CLASS);
        el.style.removeProperty('--st-deo-floor-h');
        delete el.dataset.stDeoUnfolded;
      }
    });
    document.querySelectorAll('#chat .st-deo-fold-bar').forEach((el) => el.remove());
    this.coldFloorCount = 0;
  }
}
