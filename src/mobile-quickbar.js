/**
 * Draggable Mobile One-Thumb Floating Quick Pill
 * Designed specifically for mobile SillyTavern sessions with long bare-prose floors + preset `<details>` folds
 * + card status bar iframes (placed on bottom-left by default so right-edge companion drawers never collide).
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
  }

  /**
   * Mount quick pill and bind cleanup.
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(cleanup) {
    this.syncVisibility();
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
    }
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
        <button type="button" class="st-deo-qb-item" data-act="folds" title="一键收起或展开思维链/小总结等折叠块">📂 收放折叠</button>
        <button type="button" class="st-deo-qb-item" data-act="hibernate" title="立即休眠历史楼层内嵌 iframe 释放内存">🧊 休眠旧帧</button>
        <button type="button" class="st-deo-qb-item" data-act="wb" title="打开免卡死巨型世界书速查台">📖 查世界书</button>
      </div>
    `;

    const mainBtn = bar.querySelector('#st-deo-qb-main');
    const drawer = /** @type {HTMLElement} */ (bar.querySelector('#st-deo-qb-drawer'));

    // Touch / pointer drag support (bottom-left default, avoids right-side companion widgets)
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
      const nextLeft = Math.max(6, Math.min(window.innerWidth - 52, origLeft + dx));
      const nextBottom = Math.max(52, Math.min(window.innerHeight - 56, origBottom - dy));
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
      const act = btn.dataset.act;
      this._runAction(act);
    });

    document.body.appendChild(bar);
    this._root = bar;
  }

  _runAction(act) {
    const chatEl = document.getElementById('chat');
    if (act === 'bottom' && chatEl) {
      chatEl.scrollTo({ top: chatEl.scrollHeight, behavior: 'smooth' });
      return;
    }
    if (act === 'top-last' && chatEl) {
      const lastMes = chatEl.querySelector('.mes.last_mes') || chatEl.querySelector('.mes:last-of-type');
      if (lastMes instanceof HTMLElement) {
        lastMes.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    if (act === 'folds' && chatEl) {
      this._foldsCollapsed = !this._foldsCollapsed;
      const detailsList = chatEl.querySelectorAll('.mes_text details, .mes_reasoning_details');
      detailsList.forEach((d) => {
        if (d instanceof HTMLDetailsElement) {
          d.open = !this._foldsCollapsed;
        }
      });
      return;
    }
    if (act === 'hibernate') {
      const cnt = this._virtualizer?.hibernateNow() ?? 0;
      if (typeof window !== 'undefined' && window.toastr?.info) {
        window.toastr.info(`当前共休眠 ${cnt} 个历史楼层内嵌面板`, '星枢内存减负');
      }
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
