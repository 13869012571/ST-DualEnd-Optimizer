/**
 * Draggable Mobile One-Thumb Floating Quick Pill (v2 Hardened)
 * - Scoped `<details>` toggle strictly targets `.mes_reasoning_details` and top-level
 *   `.mes_text > details:not([data-st-deo-ignore])` (never touches `.TH-render` or interactive card widgets!).
 * - Respects `env(safe-area-inset-bottom)` and `#send_form` height, and clamps coordinates on `resize` /
 *   `orientationchange` via `CleanupRegistry` so rotating a phone never pushes the pill off-screen.
 */

export class MobileQuickBar {
  /**
   * @param {() => any} getSettingsFn
   * @param {{ virtualizer: import('./dom-virtualizer.js').ChatDomVirtualizer, wbInspector: import('./worldbook-inspector.js').FastWorldbookInspector }} deps
   */
  constructor(getSettingsFn, deps) {
    this._getSettings = getSettingsFn;
    this._virtualizer = deps.virtualizer;
    this._wbInspector = deps.wbInspector;
    this._root = null;
    this._expanded = false;
    this._foldsCollapsed = false;
    this._customPos = null;
  }

  /**
   * Mount quick pill and bind resize clamping + cleanup.
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(cleanup) {
    this.syncVisibility();
    if (typeof window !== 'undefined') {
      const onResize = () => this._clampPositionToViewport();
      cleanup.listenDom(window, 'resize', onResize, { passive: true });
      cleanup.listenDom(window, 'orientationchange', onResize, { passive: true });
    }
    cleanup.add('remove-mobile-quickbar', () => this.destroy());
  }

  syncVisibility() {
    const cfg = this._getSettings?.() || {};
    const shouldShow = Boolean(cfg.enabled && cfg.enableMobileQuickBar);
    if (!shouldShow) {
      this.destroy();
      return;
    }
    if (!this._root) {
      this._mount();
    } else {
      this._clampPositionToViewport();
    }
  }

  _getSafeBottomFloor() {
    if (typeof document === 'undefined') return 68;
    const sendForm = document.getElementById('send_form');
    if (sendForm instanceof HTMLElement && sendForm.offsetHeight > 0) {
      return Math.min(180, Math.max(64, sendForm.offsetHeight + 14));
    }
    return 74;
  }

  _clampPositionToViewport() {
    if (!this._root || typeof window === 'undefined') return;
    const minBottom = this._getSafeBottomFloor();
    if (!this._customPos) {
      this._root.style.left = '12px';
      this._root.style.bottom = `calc(${minBottom}px + env(safe-area-inset-bottom, 0px))`;
      return;
    }
    const maxLeft = Math.max(8, window.innerWidth - 50);
    const maxBottom = Math.max(minBottom, window.innerHeight - 56);
    const clampedLeft = Math.max(8, Math.min(maxLeft, this._customPos.left));
    const clampedBottom = Math.max(minBottom, Math.min(maxBottom, this._customPos.bottom));
    this._customPos = { left: clampedLeft, bottom: clampedBottom };
    this._root.style.left = `${Math.round(clampedLeft)}px`;
    this._root.style.bottom = `${Math.round(clampedBottom)}px`;
  }

  _mount() {
    if (typeof document === 'undefined' || !document.body) return;
    const bar = document.createElement('div');
    bar.id = 'st-deo-quickbar';
    bar.className = 'st-deo-quickbar';

    bar.innerHTML = `
      <button type="button" class="st-deo-qb-toggle" id="st-deo-qb-main" title="星枢快捷舱">⚡</button>
      <div class="st-deo-qb-drawer" id="st-deo-qb-drawer" hidden>
        <button type="button" class="st-deo-qb-item" data-act="top-last" title="跳至最新一楼开头阅读">⬆ 读本楼头</button>
        <button type="button" class="st-deo-qb-item" data-act="bottom" title="跳至聊天最底部">⬇ 跳到底部</button>
        <button type="button" class="st-deo-qb-item" data-act="folds" title="收起或展开近楼思维链与顶层预设折叠块">📂 收放思维链/总结</button>
        <button type="button" class="st-deo-qb-item" data-act="refresh-cold" title="立即刷新历史冷楼层 CSS 渲染隔离">🧊 刷新冷层减负</button>
        <button type="button" class="st-deo-qb-item" data-act="wb" title="打开免卡死巨型世界书速查台">📖 查世界书</button>
      </div>
    `;

    const mainBtn = bar.querySelector('#st-deo-qb-main');
    const drawer = /** @type {HTMLElement} */ (bar.querySelector('#st-deo-qb-drawer'));

    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 12;
    let origBottom = 74;

    mainBtn?.addEventListener('pointerdown', (e) => {
      if (!(e instanceof PointerEvent)) return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = bar.getBoundingClientRect();
      origLeft = rect.left;
      origBottom = window.innerHeight - rect.bottom;
      mainBtn.setPointerCapture?.(e.pointerId);
    });

    mainBtn?.addEventListener('pointermove', (e) => {
      if (!dragging || !(e instanceof PointerEvent)) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
      if (!moved) return;
      const minBottom = this._getSafeBottomFloor();
      const nextLeft = Math.max(8, Math.min(window.innerWidth - 50, origLeft + dx));
      const nextBottom = Math.max(minBottom, Math.min(window.innerHeight - 56, origBottom - dy));
      this._customPos = { left: nextLeft, bottom: nextBottom };
      bar.style.left = `${Math.round(nextLeft)}px`;
      bar.style.bottom = `${Math.round(nextBottom)}px`;
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      if (e instanceof PointerEvent) {
        mainBtn?.releasePointerCapture?.(e.pointerId);
      }
    };
    mainBtn?.addEventListener('pointerup', endDrag);
    mainBtn?.addEventListener('pointercancel', endDrag);

    mainBtn?.addEventListener('click', () => {
      if (moved) {
        moved = false;
        return;
      }
      this._expanded = !this._expanded;
      drawer.hidden = !this._expanded;
      bar.classList.toggle('is-open', this._expanded);
    });

    drawer?.addEventListener('click', (e) => {
      const btn = /** @type {HTMLElement | null} */ (
        e.target instanceof HTMLElement ? e.target.closest('[data-act]') : null
      );
      if (!btn) return;
      this._runAction(btn.dataset.act);
    });

    document.body.appendChild(bar);
    this._root = bar;
    this._clampPositionToViewport();
  }

  _runAction(act) {
    const chatEl = document.getElementById('chat');
    if (act === 'bottom' && chatEl) {
      chatEl.scrollTo({ top: chatEl.scrollHeight, behavior: 'smooth' });
      return;
    }
    if (act === 'top-last' && chatEl) {
      const lastMes = chatEl.querySelector(':scope > .mes.last_mes') || chatEl.querySelector(':scope > .mes:last-of-type');
      if (lastMes instanceof HTMLElement) {
        lastMes.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    if (act === 'folds' && chatEl) {
      this._foldsCollapsed = !this._foldsCollapsed;
      // Strictly target reasoning blocks and top-level preset `<details>` on recent floors; NEVER touch `.TH-render`
      const floors = Array.from(chatEl.querySelectorAll(':scope > .mes')).slice(-12);
      for (const floor of floors) {
        const targets = floor.querySelectorAll(
          '.mes_reasoning_details, .mes_text > details:not([data-st-deo-ignore])'
        );
        targets.forEach((d) => {
          if (d instanceof HTMLDetailsElement && !d.closest('.TH-render')) {
            d.open = !this._foldsCollapsed;
          }
        });
      }
      return;
    }
    if (act === 'refresh-cold') {
      this._virtualizer?.runOptimizePass();
      const cnt = this._virtualizer?.coldFloorCount ?? 0;
      globalThis.toastr?.info?.(`已对 ${cnt} 个历史纯文本楼层启用离屏渲染隔离`, '星枢减负');
      return;
    }
    if (act === 'wb') {
      this._expanded = false;
      const drawer = this._root?.querySelector('#st-deo-qb-drawer');
      if (drawer instanceof HTMLElement) drawer.hidden = true;
      this._root?.classList.remove('is-open');
      this._wbInspector?.openModal();
    }
  }

  destroy() {
    if (this._root) {
      this._root.remove();
      this._root = null;
    }
    this._expanded = false;
  }
}
