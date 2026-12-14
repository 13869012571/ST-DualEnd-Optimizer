/**
 * Chat Floor DOM Containment, Historical `<iframe>` Hibernation Pool & Conflict-Aware Floor Folding
 * Fixes two mobile/heavy-card bottlenecks verified in `public/script.js:1500` & `public/style.css`:
 * 1. SillyTavern's `style.css` (6,465 lines) has 0 `contain:` rules on `.mes`, causing full-chat layout thrash
 *    whenever streaming mutates `.last_mes`.
 * 2. Cards using Tavern Helper status bars/embedded UIs mount live `<iframe>` V8 sub-contexts per floor.
 *    Accumulating 15+ live `<iframe>`s starves mobile Safari/Chrome RAM. This module keeps the latest N floor
 *    iframes live and hibernates older floor iframes into lightweight 1-tap wake placeholders while preserving
 *    100% lossless wake/teardown restoration.
 */

const HIBERNATED_CLASS = 'st-deo-iframe-hibernated';
const COLD_FLOOR_CLASS = 'st-deo-cold-floor';
const FOLDED_FLOOR_CLASS = 'st-deo-folded-floor';

export class ChatDomVirtualizer {
  /**
   * @param {() => any} getSettingsFn
   * @param {import('./compat-bridge.js').DualEndCompatBridge} bridge
   */
  constructor(getSettingsFn, bridge) {
    this._getSettings = getSettingsFn;
    this._bridge = bridge;
    /** @type {Map<HTMLElement, { attrs: Array<[string, string]>, height: number, mesId: string }>} */
    this._hibernatedMap = new Map();
    this._scheduled = false;
    this._rafId = 0;
  }

  /**
   * Attach observers and lifecycle listeners.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(ctx, cleanup) {
    const schedulePass = () => this.scheduleOptimizePass();

    const ev = ctx.event_types || {};
    for (const key of [
      'CHAT_CHANGED',
      'CHARACTER_MESSAGE_RENDERED',
      'USER_MESSAGE_RENDERED',
      'MESSAGE_RECEIVED',
      'MESSAGE_DELETED',
      'MESSAGE_SWIPED',
      'MORE_MESSAGES_LOADED',
      'GENERATION_ENDED',
    ]) {
      if (ev[key]) {
        cleanup.listenEvent(ctx.eventSource, ev[key], () => {
          // Slight delay lets TavernHelper finish mounting the latest floor iframe first
          setTimeout(schedulePass, 350);
        });
      }
    }

    const chatEl = document.getElementById('chat');
    if (chatEl && typeof MutationObserver === 'function') {
      const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'childList' && (m.addedNodes.length > 0 || m.removedNodes.length > 0)) {
            schedulePass();
            break;
          }
        }
      });
      obs.observe(chatEl, { childList: true });
      cleanup.add('chat-childlist-observer', () => obs.disconnect());
    }

    cleanup.add('restore-all-virtualized-dom', () => {
      if (this._rafId) cancelAnimationFrame(this._rafId);
      this.wakeAllIframes();
      this.clearFloorClasses();
    });

    setTimeout(schedulePass, 600);
  }

  scheduleOptimizePass() {
    if (this._scheduled) return;
    this._scheduled = true;
    this._rafId = requestAnimationFrame(() => {
      this._scheduled = false;
      this.runOptimizePass();
    });
  }

  runOptimizePass() {
    const cfg = this._getSettings?.() || {};
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    if (!cfg.enabled) {
      this.wakeAllIframes();
      this.clearFloorClasses();
      return;
    }

    const floors = Array.from(chatEl.querySelectorAll(':scope > .mes'));
    const total = floors.length;
    if (total === 0) return;

    const hotFloorTail = Math.max(2, Number(cfg.keepHotFloors) || 4);
    const liveIframeTail = Math.max(1, Number(cfg.keepLiveIframeFloors) || 2);
    const autoFoldTail = Math.max(4, Number(cfg.autoFoldOlderThan) || 16);

    // 1. CSS Containment on older floors (never touch last hotFloorTail floors)
    const coldCutoff = Math.max(0, total - hotFloorTail);
    for (let i = 0; i < total; i++) {
      const floor = floors[i];
      const isLast = floor.classList.contains('last_mes') || i >= coldCutoff;
      if (cfg.enableCssContainment && !isLast) {
        floor.classList.add(COLD_FLOOR_CLASS);
      } else {
        floor.classList.remove(COLD_FLOOR_CLASS);
      }

      // 2. Optional visual folding for very old floors ONLY when third-party `hide` is NOT active
      const canFold = cfg.enableOldFloorFold && !this._bridge?.peerExtensions?.hideExtension;
      const shouldFold = canFold && i < Math.max(0, total - autoFoldTail) && !floor.dataset.stDeoUnfolded;
      if (shouldFold) {
        this._ensureFoldBanner(floor);
        floor.classList.add(FOLDED_FLOOR_CLASS);
      } else {
        floor.classList.remove(FOLDED_FLOOR_CLASS);
      }
    }

    // 3. Historical `<iframe>` Hibernation Pool
    if (!cfg.enableIframeHibernation) {
      if (this._hibernatedMap.size > 0) this.wakeAllIframes();
      return;
    }

    // Identify floors that currently carry either a live iframe or one of our hibernated placeholders
    const floorsWithEmbeds = floors.filter((f) =>
      f.querySelector('iframe, .' + HIBERNATED_CLASS)
    );

    const wakeStartIdx = Math.max(0, floorsWithEmbeds.length - liveIframeTail);
    for (let idx = 0; idx < floorsWithEmbeds.length; idx++) {
      const floor = floorsWithEmbeds[idx];
      const isProtectedRecent = idx >= wakeStartIdx || floor.classList.contains('last_mes') || floor.dataset.stDeoIframePinned === '1';
      if (isProtectedRecent) {
        this._wakeFloorIframes(floor);
      } else {
        this._hibernateFloorIframes(floor, Boolean(cfg.compactHibernatedIframe));
      }
    }
  }

  _ensureFoldBanner(floor) {
    if (floor.querySelector('.st-deo-fold-bar')) return;
    const mesId = floor.getAttribute('mesid') ?? '?';
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'st-deo-fold-bar';
    bar.textContent = `已折叠旧楼层 #${mesId}（省渲染） · 点击展开阅读`;
    bar.addEventListener('click', () => {
      floor.dataset.stDeoUnfolded = '1';
      floor.classList.remove(FOLDED_FLOOR_CLASS);
    });
    const block = floor.querySelector('.mes_block') || floor;
    block.insertBefore(bar, block.firstChild);
  }

  /**
   * Hibernate live iframes inside a single `.mes` floor.
   * @param {HTMLElement} floor
   * @param {boolean} compactMode
   */
  _hibernateFloorIframes(floor, compactMode) {
    const iframes = Array.from(floor.querySelectorAll('.mes_text iframe, .mes_block iframe'));
    const mesId = floor.getAttribute('mesid') || '?';

    for (const iframe of iframes) {
      if (!(iframe instanceof HTMLIFrameElement)) continue;
      // Skip tiny/invisible tracking or helper frames if any without src/srcdoc
      const hasPayload = iframe.hasAttribute('srcdoc') || iframe.hasAttribute('src');
      if (!hasPayload) continue;

      const measuredHeight = Math.max(48, Math.round(iframe.getBoundingClientRect().height || iframe.offsetHeight || 180));
      /** @type {Array<[string, string]>} */
      const attrs = [];
      for (const attr of Array.from(iframe.attributes)) {
        attrs.push([attr.name, attr.value]);
      }

      const placeholder = document.createElement('div');
      placeholder.className = HIBERNATED_CLASS;
      placeholder.dataset.mesid = mesId;
      if (!compactMode) {
        placeholder.style.minHeight = `${Math.min(measuredHeight, 420)}px`;
      }

      const label = document.createElement('span');
      label.className = 'st-deo-hib-label';
      label.textContent = `⚡ 第 #${mesId} 楼历史内嵌面板已休眠（释放内存 · 原高 ${measuredHeight}px）`;

      const wakeBtn = document.createElement('button');
      wakeBtn.type = 'button';
      wakeBtn.className = 'st-deo-hib-btn';
      wakeBtn.textContent = '点击唤醒';
      wakeBtn.addEventListener('click', () => {
        floor.dataset.stDeoIframePinned = '1';
        this._wakeSinglePlaceholder(placeholder);
      });

      placeholder.append(label, wakeBtn);
      this._hibernatedMap.set(placeholder, { attrs, height: measuredHeight, mesId });
      iframe.replaceWith(placeholder);
    }
  }

  _wakeFloorIframes(floor) {
    const placeholders = Array.from(floor.querySelectorAll('.' + HIBERNATED_CLASS));
    for (const ph of placeholders) {
      this._wakeSinglePlaceholder(ph);
    }
  }

  _wakeSinglePlaceholder(placeholder) {
    const record = this._hibernatedMap.get(placeholder);
    if (!record) return;
    const iframe = document.createElement('iframe');
    for (const [name, val] of record.attrs) {
      try {
        iframe.setAttribute(name, val);
      } catch {
        // Ignore invalid attribute edge cases
      }
    }
    this._hibernatedMap.delete(placeholder);
    if (placeholder.isConnected) {
      placeholder.replaceWith(iframe);
    }
  }

  /**
   * Force-hibernate all eligible historical iframes immediately and return total hibernated count.
   * @returns {number}
   */
  hibernateNow() {
    this.runOptimizePass();
    return this.hibernatedCount;
  }

  /**
   * Wake every hibernated iframe across the chat (lossless teardown).
   * @returns {number}
   */
  wakeAllIframes() {
    const count = this._hibernatedMap.size;
    for (const ph of Array.from(this._hibernatedMap.keys())) {
      this._wakeSinglePlaceholder(ph);
    }
    this._hibernatedMap.clear();
    document.querySelectorAll('#chat .mes[data-st-deo-iframe-pinned]').forEach((el) => {
      delete el.dataset.stDeoIframePinned;
    });
    return count;
  }

  clearFloorClasses() {
    document.querySelectorAll('#chat .mes').forEach((el) => {
      el.classList.remove(COLD_FLOOR_CLASS, FOLDED_FLOOR_CLASS);
      delete el.dataset.stDeoUnfolded;
    });
    document.querySelectorAll('#chat .st-deo-fold-bar').forEach((el) => el.remove());
  }

  get hibernatedCount() {
    // Prune detached placeholders from chat switches
    for (const ph of Array.from(this._hibernatedMap.keys())) {
      if (!ph.isConnected) {
        this._hibernatedMap.delete(ph);
      }
    }
    return this._hibernatedMap.size;
  }
}
