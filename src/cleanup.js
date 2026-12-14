/**
 * Deterministic cleanup registry for hot enable/disable/uninstall lifecycle.
 */
export class CleanupRegistry {
  constructor() {
    /** @type {Array<{ label: string, fn: () => void }>} */
    this._tasks = [];
  }

  /**
   * Register a deterministic teardown callback.
   * @param {string} label
   * @param {() => void} fn
   */
  add(label, fn) {
    if (typeof fn === 'function') {
      this._tasks.push({ label, fn });
    }
    return fn;
  }

  /**
   * Register a DOM event listener and auto-remove on cleanup.
   * @param {EventTarget | null | undefined} target
   * @param {string} type
   * @param {EventListenerOrEventListenerObject} handler
   * @param {boolean | AddEventListenerOptions} [options]
   */
  listenDom(target, type, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, options);
    this.add(`dom:${type}`, () => {
      try {
        target.removeEventListener(type, handler, options);
      } catch {
        // Ignore teardown errors on detached targets
      }
    });
  }

  /**
   * Register a SillyTavern eventSource listener and pair removal on cleanup.
   * @param {any} eventSource
   * @param {string} eventName
   * @param {(...args: any[]) => any} handler
   */
  listenEvent(eventSource, eventName, handler) {
    if (!eventSource || !eventName || typeof handler !== 'function') return;
    if (typeof eventSource.on === 'function') {
      eventSource.on(eventName, handler);
    }
    this.add(`st-event:${eventName}`, () => {
      try {
        if (typeof eventSource.removeListener === 'function') {
          eventSource.removeListener(eventName, handler);
        } else if (typeof eventSource.off === 'function') {
          eventSource.off(eventName, handler);
        }
      } catch {
        // Ignore teardown mismatch across ST versions
      }
    });
  }

  /**
   * Drain all cleanup tasks in LIFO order.
   */
  runAll() {
    while (this._tasks.length > 0) {
      const task = this._tasks.pop();
      try {
        task.fn();
      } catch (err) {
        console.warn(`[ST-DualEnd-Optimizer] Cleanup task "${task.label}" warning:`, err);
      }
    }
  }

  get size() {
    return this._tasks.length;
  }
}
