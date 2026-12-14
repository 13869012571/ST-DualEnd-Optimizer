/**
 * Streaming Reflow Stabilizer & Mobile GPU Compositor Offload
 * Fixes bottlenecks verified in `public/script.js:3643-3743` & `public/style.css`:
 * 1. `onProgressStreaming` rewrites `.mes_text.innerHTML` on every streaming tick; Markdown balancing and
 *    `<details>` preset blocks cause `.mes_text` height to oscillate up and down, shaking mobile viewports.
 *    We apply a monotonic rAF-batched `min-height` ratchet during active streaming and release cleanly on finish.
 * 2. `public/style.css` applies 26 `backdrop-filter: blur(...)` layers across drawers, modals, and headers,
 *    saturating mobile GPU fill-rate. Toggling `body.st-deo-gpu-lite` replaces blurs with crisp opaque/matte surfaces
 *    and enforces `100dvh` dynamic viewport sizing when mobile virtual keyboards open.
 */

const GPU_LITE_BODY_CLASS = 'st-deo-gpu-lite';
const MOBILE_DVH_BODY_CLASS = 'st-deo-mobile-dvh';

export class StreamAndGpuStabilizer {
  /**
   * @param {() => any} getSettingsFn
   */
  constructor(getSettingsFn) {
    this._getSettings = getSettingsFn;
    this._isStreaming = false;
    this._highWaterHeight = 0;
    this._activeMesText = null;
    this._rafPending = false;
    this._releaseTimer = null;
  }

  /**
   * Attach streaming & GPU hooks.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(ctx, cleanup) {
    this.syncBodyClasses();

    const ev = ctx.event_types || {};
    if (ev.GENERATION_STARTED) {
      cleanup.listenEvent(ctx.eventSource, ev.GENERATION_STARTED, () => this._onStreamStart());
    }
    if (ev.STREAM_TOKEN_RECEIVED) {
      cleanup.listenEvent(ctx.eventSource, ev.STREAM_TOKEN_RECEIVED, () => this._onStreamTick());
    }
    for (const endKey of ['GENERATION_ENDED', 'GENERATION_STOPPED', 'CHAT_CHANGED']) {
      if (ev[endKey]) {
        cleanup.listenEvent(ctx.eventSource, ev[endKey], () => this._onStreamEnd());
      }
    }

    // SillyTavern 1.19.0+ MessageFormatter pipeline guard:
    // Strip empty `<style></style>` tags before DOMPurify to avoid unnecessary 1.19.1 empty style node churn.
    if (ctx.messageFormatter && typeof ctx.messageFormatter.addHook === 'function') {
      try {
        const hookFn = (mes) => {
          const cfg = this._getSettings?.() || {};
          if (!cfg.enabled || typeof mes !== 'string') return mes;
          return mes.replace(/<style\b[^>]*>\s*<\/style>/gi, '');
        };
        const stage = ctx.messageFormatter.stage?.AFTER_MARKDOWN;
        const order = ctx.messageFormatter.order?.LATE ?? 90;
        const removeHook = ctx.messageFormatter.addHook(hookFn, stage ? { stage, order } : undefined);
        if (typeof removeHook === 'function') {
          cleanup.add('remove-message-formatter-hook', removeHook);
        } else if (typeof ctx.messageFormatter.removeHook === 'function') {
          cleanup.add('remove-message-formatter-hook', () => ctx.messageFormatter.removeHook(hookFn));
        }
      } catch (err) {
        console.debug('[ST-DualEnd-Optimizer] MessageFormatter hook skipped:', err);
      }
    }

    cleanup.add('teardown-stream-gpu', () => {
      this._onStreamEnd(true);
      document.body?.classList.remove(GPU_LITE_BODY_CLASS, MOBILE_DVH_BODY_CLASS);
    });
  }

  syncBodyClasses() {
    if (typeof document === 'undefined' || !document.body) return;
    const cfg = this._getSettings?.() || {};
    const on = Boolean(cfg.enabled);
    document.body.classList.toggle(GPU_LITE_BODY_CLASS, on && Boolean(cfg.enableGpuBlurOffload));
    document.body.classList.toggle(MOBILE_DVH_BODY_CLASS, on && Boolean(cfg.enableMobileViewportFix));
  }

  _onStreamStart() {
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableStreamStabilizer) return;
    if (this._releaseTimer) {
      clearTimeout(this._releaseTimer);
      this._releaseTimer = null;
    }
    this._isStreaming = true;
    this._highWaterHeight = 0;
    this._activeMesText = null;
  }

  _onStreamTick() {
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableStreamStabilizer) return;
    if (!this._isStreaming) this._isStreaming = true;
    if (this._rafPending) return;
    this._rafPending = true;

    requestAnimationFrame(() => {
      this._rafPending = false;
      if (!this._isStreaming) return;
      const target = document.querySelector('#chat .mes.last_mes .mes_text');
      if (!(target instanceof HTMLElement)) return;

      if (this._activeMesText && this._activeMesText !== target) {
        this._activeMesText.style.minHeight = '';
        this._highWaterHeight = 0;
      }
      this._activeMesText = target;

      const h = Math.round(target.getBoundingClientRect().height);
      if (h > this._highWaterHeight) {
        this._highWaterHeight = h;
        target.style.minHeight = `${h}px`;
      }
    });
  }

  _onStreamEnd(immediate = false) {
    this._isStreaming = false;
    const release = () => {
      if (this._activeMesText instanceof HTMLElement) {
        this._activeMesText.style.minHeight = '';
      }
      document.querySelectorAll('#chat .mes .mes_text[style*="min-height"]').forEach((el) => {
        if (el instanceof HTMLElement) el.style.minHeight = '';
      });
      this._activeMesText = null;
      this._highWaterHeight = 0;
    };

    if (this._releaseTimer) {
      clearTimeout(this._releaseTimer);
      this._releaseTimer = null;
    }
    if (immediate) {
      release();
    } else {
      this._releaseTimer = setTimeout(release, 180);
    }
  }
}
