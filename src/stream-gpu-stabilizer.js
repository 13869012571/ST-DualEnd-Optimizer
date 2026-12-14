/**
 * Streaming Reflow Stabilizer & Mobile GPU Compositor Offload (v2 Hardened)
 * - Uses a global Symbol singleton dispatcher (`Symbol.for('st.dualEndOptimizer.msgFormatterV1')`) so
 *   `MessageFormatter.addHook` (`message-formatter.js:184`, which has no `removeHook`) is registered at most
 *   ONCE per page lifetime — zero hook stacking or closure leaks across repeated enable/disable toggles!
 * - Filters out `impersonate` and `dryRun` on `GENERATION_STARTED(type, _opts, dryRun)` (`script.js:4299`),
 *   tracks `_rafId`, and synchronously calls `cancelAnimationFrame` on `GENERATION_ENDED` / `GENERATION_STOPPED` /
 *   `CHAT_CHANGED` / `MESSAGE_SWIPED` / `MESSAGE_DELETED` so late frames never leave stale `min-height`.
 * - Removes redundant `100dvh` override (already native in SillyTavern 1.19.1 `style.css:155,776,1115`).
 */

const GPU_LITE_BODY_CLASS = 'st-deo-gpu-lite';
const FORMATTER_SINGLETON_SYM = Symbol.for('st.dualEndOptimizer.msgFormatterV1');

/**
 * Register a single lifetime dispatcher on `ctx.messageFormatter` and bind the active handler slot.
 * @param {any} messageFormatter
 * @param {(mes: string, ctx: any) => string} activeHandler
 * @returns {() => void} Teardown callback clearing the active handler reference
 */
export function bindSingletonMessageFormatterHook(messageFormatter, activeHandler) {
  if (!messageFormatter || typeof messageFormatter.addHook !== 'function') {
    return () => {};
  }
  let slot = globalThis[FORMATTER_SINGLETON_SYM];
  if (!slot) {
    slot = {
      registeredOn: null,
      handler: null,
    };
    globalThis[FORMATTER_SINGLETON_SYM] = slot;
  }

  if (slot.registeredOn !== messageFormatter) {
    const dispatcher = (mes, fmtCtx) => {
      const fn = globalThis[FORMATTER_SINGLETON_SYM]?.handler;
      if (typeof fn !== 'function') return mes;
      return fn(mes, fmtCtx);
    };
    const stage = messageFormatter.stage?.AFTER_MARKDOWN;
    const order = messageFormatter.order?.LATE ?? 90;
    messageFormatter.addHook(dispatcher, stage ? { stage, order } : undefined);
    slot.registeredOn = messageFormatter;
  }

  slot.handler = activeHandler;
  return () => {
    if (globalThis[FORMATTER_SINGLETON_SYM]?.handler === activeHandler) {
      globalThis[FORMATTER_SINGLETON_SYM].handler = null;
    }
  };
}

export class StreamAndGpuStabilizer {
  /**
   * @param {() => any} getSettingsFn
   */
  constructor(getSettingsFn) {
    this._getSettings = getSettingsFn;
    this._isStreaming = false;
    this._skipCurrentGen = false;
    this._highWaterHeight = 0;
    this._activeMesText = null;
    this._rafId = 0;
  }

  /**
   * Attach streaming & GPU hooks.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(ctx, cleanup) {
    this.syncBodyClasses();

    const ev = ctx.eventTypes || ctx.event_types || {};
    if (ev.GENERATION_STARTED) {
      cleanup.listenEvent(ctx.eventSource, ev.GENERATION_STARTED, (type, _opts, dryRun) => {
        this._onStreamStart(type, dryRun);
      });
    }
    if (ev.STREAM_TOKEN_RECEIVED) {
      cleanup.listenEvent(ctx.eventSource, ev.STREAM_TOKEN_RECEIVED, () => this._onStreamTick());
    }
    for (const endKey of [
      'GENERATION_ENDED',
      'GENERATION_STOPPED',
      'CHAT_CHANGED',
      'MESSAGE_SWIPED',
      'MESSAGE_DELETED',
    ]) {
      if (ev[endKey]) {
        cleanup.listenEvent(ctx.eventSource, ev[endKey], () => this._onStreamEnd());
      }
    }

    if (ctx.messageFormatter && typeof ctx.messageFormatter.addHook === 'function') {
      try {
        const detachFormatter = bindSingletonMessageFormatterHook(ctx.messageFormatter, (mes) => {
          const cfg = this._getSettings?.() || {};
          if (!cfg.enabled || typeof mes !== 'string') return mes;
          return mes.replace(/<style\b[^>]*>\s*<\/style>/gi, '');
        });
        cleanup.add('detach-message-formatter-handler', detachFormatter);
      } catch (err) {
        console.debug('[ST-DualEnd-Optimizer] MessageFormatter hook skipped:', err);
      }
    }

    cleanup.add('teardown-stream-gpu', () => {
      this._onStreamEnd();
      if (typeof document !== 'undefined') {
        document.body?.classList.remove(GPU_LITE_BODY_CLASS);
      }
    });
  }

  syncBodyClasses() {
    if (typeof document === 'undefined' || !document.body) return;
    const cfg = this._getSettings?.() || {};
    document.body.classList.toggle(GPU_LITE_BODY_CLASS, Boolean(cfg.enabled && cfg.enableGpuBlurOffload));
  }

  _onStreamStart(type, dryRun) {
    this._onStreamEnd();
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableStreamStabilizer || dryRun || type === 'impersonate' || type === 'quiet') {
      this._skipCurrentGen = true;
      return;
    }
    this._skipCurrentGen = false;
    this._isStreaming = true;
  }

  _onStreamTick() {
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableStreamStabilizer || this._skipCurrentGen) return;
    if (!this._isStreaming) this._isStreaming = true;
    if (this._rafId) return;

    this._rafId = requestAnimationFrame(() => {
      this._rafId = 0;
      if (!this._isStreaming || this._skipCurrentGen) return;
      const target = document.querySelector('#chat > .mes.last_mes .mes_text');
      if (!(target instanceof HTMLElement)) return;

      if (this._activeMesText && this._activeMesText !== target) {
        this._activeMesText.style.removeProperty('min-height');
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

  _onStreamEnd() {
    this._isStreaming = false;
    this._skipCurrentGen = false;
    if (this._rafId) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._rafId);
      }
      this._rafId = 0;
    }
    if (this._activeMesText && typeof this._activeMesText.style?.removeProperty === 'function') {
      this._activeMesText.style.removeProperty('min-height');
    }
    if (typeof document !== 'undefined') {
      document.querySelectorAll('#chat > .mes .mes_text[style*="min-height"]').forEach((el) => {
        if (el && typeof el.style?.removeProperty === 'function') {
          el.style.removeProperty('min-height');
        }
      });
    }
    this._activeMesText = null;
    this._highWaterHeight = 0;
  }
}
