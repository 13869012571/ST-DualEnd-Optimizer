/**
 * ST-DualEnd-Optimizer v1.5.1 (星枢 · 酒馆双端兼容与性能优化引擎)
 * Pure Host-Compatible Browser-side SillyTavern UI Extension for Local (Windows/macOS) & Cloud (Linux + BaiBaoKu) parity.
 *
 * Lifecycle Contract (`sillytavern-extension-dev`):
 * - `activateExtension()`: strictly synchronous; attaches cancellable one-shot `APP_READY` bootstrap without blocking ST loader.
 * - `disableExtension()`: increments lifecycle epoch, cancels pending boot hooks/timers, deterministically unwinds DOM,
 *   image attribute snapshots, observers, listeners, body classes, and bypasses fetch/formatter while preserving user settings.
 * - `cleanExtension()`: restores snapshotted `hostPresetBackup` values first, calls `disableExtension()`, deletes
 *   `extensionSettings[EXTENSION_NAMESPACE]`, triggers `saveSettingsDebounced()`, and deletes the IndexedDB database.
 * - Zero third-party plugin/preset private template monkey-patching (`HTMLIFrameElement.prototype` 100% untouched).
 */

import { CleanupRegistry } from './src/cleanup.js';
import { allowLocalIdbOpen, DualEndCompatBridge, destroyLocalIdb, formatBytes } from './src/compat-bridge.js';
import { NetworkSaveOptimizer } from './src/network-optimizer.js';
import { ChatDomVirtualizer } from './src/dom-virtualizer.js';
import { StreamAndGpuStabilizer } from './src/stream-gpu-stabilizer.js';
import { FastWorldbookInspector } from './src/worldbook-inspector.js';
import { MobileQuickBar } from './src/mobile-quickbar.js';
import { FastLoadGovernor, resolveEventTypes, restoreHostPresetValuesInMemory } from './src/fast-load-governor.js';
import { CardClickPrefetcher } from './src/card-prefetcher.js';
import { CharacterIdbCache } from './src/character-idb-cache.js';

export const EXTENSION_NAMESPACE = 'st_dual_end_optimizer';
const MAX_HOT_FLOORS = 20;

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  enableCharacterIdbCache: true,
  enableCardPrefetch: true,
  enableNetworkGzip: true,
  enableSettingsDedupe: true,
  gzipMinKb: 128,
  enableCssContainment: true,
  keepHotFloors: 4,
  enableStandaloneIframeLazy: true,
  enableAsyncImageDecode: true,
  enableSmoothScrollBack: true,
  fastChatTruncation: 20,
  fastStreamingFps: 15,
  fastThRenderDepth: 4,
  enableOldFloorFold: false,
  autoFoldOlderThan: 18,
  enableStreamStabilizer: true,
  enableGpuBlurOffload: true,
  enableMobileQuickBar: false,
});

/**
 * Escape untrusted string for safe HTML interpolation.
 * @param {any} raw
 * @returns {string}
 */
export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** @type {CleanupRegistry | null} */
let activeCleanup = null;
/** @type {boolean} */
let booted = false;
/** @type {boolean} */
let explicitlyDisabled = false;
/** @type {number} */
let lifecycleEpoch = 0;
/** @type {(() => void) | null} */
let detachAppReadyFn = null;
/** @type {any} */
let pendingBootTimer = 0;
/** @type {boolean} */
let hasShownBaiBaoKuAlertThisSession = false;
/** @type {(() => void) | null} */
let refreshMountedDiagnosticsFn = null;

/**
 * Emit proactive `toastr.warning` (at most once per browser session for background probes; always on manual click)
 * when server-side `BaiBaoKu` degrades (`driver.available !== true`) or regresses offline (`404` after prior online),
 * preventing silent unnoticed `ST-BaiBai-Book` fallback (`store.ts:315`).
 * @param {any} diag
 * @param {{ isManual?: boolean }} [options]
 */
function maybeNotifyBaiBaoKuHealthAlert(diag, { isManual = false } = {}) {
  if (!diag || !getSettings().enabled) return;
  if (diag.baibaokuState === 'degraded') {
    if (isManual || !hasShownBaiBaoKuAlertThisSession) {
      hasShownBaiBaoKuAlertThisSession = true;
      globalThis.toastr?.warning?.(
        `检测到服务端 BaiBaoKu 驱动异常（${diag.baibaokuError || 'driver 不可用'}），柏宝书跨设备向量记忆已静默退化为单机浏览器模式，请检查服务端插件与 Node 依赖。`,
        '星枢 · 柏宝库健康告警',
        { timeOut: 9000 }
      );
    }
  } else if (diag.baibaokuState === 'regression_offline') {
    if (isManual || !hasShownBaiBaoKuAlertThisSession) {
      hasShownBaiBaoKuAlertThisSession = true;
      globalThis.toastr?.warning?.(
        '此站点曾启用服务端 BaiBaoKu，但当前 /api/plugins/baibaoku/v1/status 返回 404 未挂载！柏宝书跨设备向量记忆已静默退化，请检查 config.yaml enableServerPlugins 与 plugins/baibaoku。',
        '星枢 · 柏宝库掉线告警',
        { timeOut: 9000 }
      );
    }
  } else if (isManual && diag.baibaokuState === 'online') {
    globalThis.toastr?.success?.(
      `已确认服务端 BaiBaoKu (${diag.baibaokuVersion || 'v1'}) 与向量驱动 (${diag.baibaokuDriverName || 'ready'}) 在线就绪`,
      '星枢 · 柏宝库在线'
    );
  }
}

/** @type {DualEndCompatBridge | null} */
let bridgeInstance = null;
/** @type {CharacterIdbCache | null} */
let charIdbCacheInstance = null;
/** @type {NetworkSaveOptimizer | null} */
let netOptInstance = null;
/** @type {CardClickPrefetcher | null} */
let cardPrefetchInstance = null;
/** @type {FastLoadGovernor | null} */
let loadGovernorInstance = null;
/** @type {ChatDomVirtualizer | null} */
let virtualizerInstance = null;
/** @type {StreamAndGpuStabilizer | null} */
let streamGpuInstance = null;
/** @type {FastWorldbookInspector | null} */
let wbInspectorInstance = null;
/** @type {MobileQuickBar | null} */
let quickBarInstance = null;

function getHostContext() {
  if (typeof globalThis !== 'undefined' && globalThis.SillyTavern && typeof globalThis.SillyTavern.getContext === 'function') {
    return globalThis.SillyTavern.getContext();
  }
  return null;
}

export const NUMERIC_BOUNDS = Object.freeze({
  gzipMinKb: { min: 16, max: 4096, fallback: 128 },
  keepHotFloors: { min: 2, max: MAX_HOT_FLOORS, fallback: 4 },
  autoFoldOlderThan: { min: 4, max: 500, fallback: 18 },
  fastChatTruncation: { min: 5, max: 200, fallback: 20 },
  fastStreamingFps: { min: 5, max: 100, step: 5, fallback: 15 },
  fastThRenderDepth: { min: 1, max: 30, fallback: 4 },
});

/**
 * Parse, step-snap (when `bounds.step` is defined), and clamp a numeric setting;
 * rejects null/boolean/empty-string/array/NaN back to `bounds.fallback`.
 * @param {any} val
 * @param {{ min: number, max: number, step?: number, fallback: number }} bounds
 * @returns {number}
 */
export function normalizeNumericSetting(val, bounds) {
  let num = NaN;
  if (typeof val === 'number') {
    num = val;
  } else if (typeof val === 'string' && val.trim() !== '') {
    num = Number(val);
  }
  if (!Number.isFinite(num)) {
    return bounds.fallback;
  }
  const stepped = bounds.step ? Math.round(num / bounds.step) * bounds.step : Math.round(num);
  return Math.max(bounds.min, Math.min(bounds.max, stepped));
}

/**
 * Validate, coerce, and clamp known settings keys into `target` without stripping unknown user fields.
 * @param {any} incoming
 * @param {Record<string, any>} target
 * @returns {Record<string, any>}
 */
export function applyValidatedSettings(incoming, target) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return target;
  }
  for (const [k, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (incoming[k] === undefined) continue;
    if (typeof defVal === 'boolean') {
      if (typeof incoming[k] === 'boolean') {
        target[k] = incoming[k];
      } else if (incoming[k] === 0 || incoming[k] === 1) {
        target[k] = Boolean(incoming[k]);
      }
    } else if (typeof defVal === 'number') {
      target[k] = normalizeNumericSetting(incoming[k], NUMERIC_BOUNDS[k]);
    }
  }
  return target;
}

/**
 * Pick strictly portable `DEFAULT_SETTINGS` keys for JSON profile export (never leaks local `hostPresetBackup` or retired keys).
 * @param {Record<string, any>} settingsObj
 * @returns {Record<string, any>}
 */
export function pickExportableSettings(settingsObj) {
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    out[k] = settingsObj && settingsObj[k] !== undefined ? settingsObj[k] : DEFAULT_SETTINGS[k];
  }
  return out;
}

/**
 * Non-destructive default settings merge & numeric bounds normalization (`extension-contract.md:45`).
 * @param {any} ctx
 * @returns {Record<string, any>}
 */
export function ensureSettings(ctx) {
  const root = ctx?.extensionSettings;
  if (!root || typeof root !== 'object') {
    return { ...DEFAULT_SETTINGS };
  }
  if (!root[EXTENSION_NAMESPACE] || typeof root[EXTENSION_NAMESPACE] !== 'object' || Array.isArray(root[EXTENSION_NAMESPACE])) {
    root[EXTENSION_NAMESPACE] = { ...DEFAULT_SETTINGS };
  } else {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      if (root[EXTENSION_NAMESPACE][k] === undefined) {
        root[EXTENSION_NAMESPACE][k] = v;
      }
    }
    applyValidatedSettings({ ...root[EXTENSION_NAMESPACE] }, root[EXTENSION_NAMESPACE]);
  }
  return root[EXTENSION_NAMESPACE];
}

function getSettings() {
  return ensureSettings(getHostContext());
}

function persistSettings() {
  const ctx = getHostContext();
  if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
    ctx.saveSettingsDebounced();
  }
}

/**
 * Ask user confirmation via SillyTavern Popup API or native confirm fallback.
 * @param {string} title
 * @param {string} message
 * @returns {Promise<boolean>}
 */
async function askUserConfirm(title, message) {
  const ctx = getHostContext();
  if (ctx?.Popup?.show?.confirm) {
    try {
      const res = await ctx.Popup.show.confirm(title, message);
      const affirm = ctx.POPUP_RESULT?.AFFIRMATIVE ?? 1;
      return res === true || res === affirm;
    } catch {
      // Fallback to native confirm
    }
  }
  if (typeof globalThis.confirm === 'function') {
    return Boolean(globalThis.confirm(`${title}\n\n${message}`));
  }
  return false;
}

/**
 * Mount extension drawer inside `#extensions_settings2` or `#extensions_settings`.
 * By default (`preserveOpen = false`), avoids multi-MB `JSON.stringify` settings weight serialization while the
 * drawer is collapsed, lazily computing exact weights the moment the user expands the drawer (`[P2-1c]`).
 * @param {CleanupRegistry} cleanup
 * @param {{ preserveOpen?: boolean }} [options]
 */
function mountSettingsUi(cleanup, { preserveOpen = false } = {}) {
  if (typeof document === 'undefined') return;
  const hostContainer =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!hostContainer) return;

  document.getElementById('st-deo-settings-root')?.remove();

  const cfg = getSettings();
  const safeHotFloors = normalizeNumericSetting(cfg.keepHotFloors, NUMERIC_BOUNDS.keepHotFloors);
  const safeFastTrunc = normalizeNumericSetting(cfg.fastChatTruncation, NUMERIC_BOUNDS.fastChatTruncation);
  const safeFastFps = normalizeNumericSetting(cfg.fastStreamingFps, NUMERIC_BOUNDS.fastStreamingFps);
  const safeFastDepth = normalizeNumericSetting(cfg.fastThRenderDepth, NUMERIC_BOUNDS.fastThRenderDepth);
  const wrapper = document.createElement('div');
  wrapper.id = 'st-deo-settings-root';
  wrapper.className = 'inline-drawer';
  if (preserveOpen) {
    wrapper.dataset.drawerOpen = '1';
  }
  const iconStateClass = preserveOpen ? 'up' : 'down';
  const contentDisplayAttr = preserveOpen ? ' style="display: block;"' : '';
  wrapper.innerHTML = `
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>星枢 · 酒馆双端优化引擎</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-${iconStateClass} ${iconStateClass}"></div>
    </div>
    <div class="inline-drawer-content"${contentDisplayAttr}>
      <div class="st-deo-settings-box">
        <div class="st-deo-env-card" id="st-deo-env-report">正在汇总双端运行态诊断...</div>
        <div class="st-deo-preset-status" id="st-deo-preset-status" hidden></div>

        <label class="st-deo-check">
          <input type="checkbox" data-key="enabled" ${cfg.enabled ? 'checked' : ''} />
          <span><b>启用星枢双端兼容与性能总开关</b>（纯酒馆宿主级优化，关闭即无损还原）</span>
        </label>

        <div class="st-deo-grid">
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableCharacterIdbCache" ${cfg.enableCharacterIdbCache !== false ? 'checked' : ''} />
            <span>角色卡体 <code>HEAD ETag</code> 强校验本机缓存（改卡即刻刷新 · 省去每次刷新重拉数 MB 角色卡）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableCardPrefetch" ${cfg.enableCardPrefetch ? 'checked' : ''} />
            <span>点卡关键路径自适应并流（零拷贝流式直通 · 热卡同步并流世界书，冷卡避让小水管）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableAsyncImageDecode" ${cfg.enableAsyncImageDecode ? 'checked' : ''} />
            <span>全楼层图片异步解码与冷楼层懒加载（防慢外链动图卡主线程）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableSmoothScrollBack" ${cfg.enableSmoothScrollBack ? 'checked' : ''} />
            <span>上滑到顶顺滑自动续载旧楼层（视口严锚 + 防惯性刷爆锁）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableNetworkGzip" ${cfg.enableNetworkGzip ? 'checked' : ''} />
            <span>巨型设置/存档自动 Gzip 压缩上传（省 ~85% 流量）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableSettingsDedupe" ${cfg.enableSettingsDedupe ? 'checked' : ''} />
            <span><code>saveSettings</code> 真实落盘批次共享与指纹去重</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableCssContainment" ${cfg.enableCssContainment ? 'checked' : ''} />
            <span>历史纯文本楼层离屏渲染隔离（<code>content-visibility</code>，两阶段读写零抖动，不影响任何记忆插件读取 <code>ctx.chat</code>）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableStandaloneIframeLazy" ${cfg.enableStandaloneIframeLazy ? 'checked' : ''} />
            <span>非助手托管独立外置 <code>&lt;iframe&gt;</code> 原生懒加载</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableStreamStabilizer" ${cfg.enableStreamStabilizer ? 'checked' : ''} />
            <span>流式输出高度单调锁（防折叠块顶跳抖屏，自动跳过后台静默总结）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableGpuBlurOffload" ${cfg.enableGpuBlurOffload ? 'checked' : ''} />
            <span>卸载酒馆 26 层毛玻璃模糊（大幅降低手机发热掉帧）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableOldFloorFold" ${cfg.enableOldFloorFold ? 'checked' : ''} />
            <span>超长历史楼层外部折叠条（已装 <code>hide</code> 时自动礼让）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableMobileQuickBar" ${cfg.enableMobileQuickBar ? 'checked' : ''} />
            <span>显示左下角可拖拽单手悬浮快捷舱（⚡，桌面端默认关闭）</span>
          </label>
        </div>

        <div class="st-deo-num-row">
          <span>一键轻载档目标首屏楼层数（<code>chat_truncation</code>）：</span>
          <input type="number" class="text_pole" min="5" max="200" data-num-key="fastChatTruncation" value="${safeFastTrunc}" />
        </div>
        <div class="st-deo-num-row">
          <span>一键轻载档流式排版刷新率（<code>streaming_fps</code>，步进 5）：</span>
          <input type="number" class="text_pole" min="5" max="100" step="5" data-num-key="fastStreamingFps" value="${safeFastFps}" />
        </div>
        <div class="st-deo-num-row">
          <span>一键轻载档可选助手渲染深度（<code>render.depth</code>）：</span>
          <input type="number" class="text_pole" min="1" max="30" data-num-key="fastThRenderDepth" value="${safeFastDepth}" />
        </div>
        <div class="st-deo-num-row">
          <span>保留末尾几层活跃热楼层不做离屏隔离：</span>
          <input type="number" class="text_pole" min="2" max="${MAX_HOT_FLOORS}" data-num-key="keepHotFloors" value="${safeHotFloors}" />
        </div>

        <div class="st-deo-actions">
          <button type="button" class="st-deo-btn st-deo-btn-primary" id="st-deo-apply-fast">🚀 一键套用首屏轻载预算</button>
          <button type="button" class="st-deo-btn" id="st-deo-restore-fast" hidden>↩ 还原套用前宿主原值</button>
          <button type="button" class="st-deo-btn" id="st-deo-open-wb">📖 打开巨型世界书速查台</button>
          <button type="button" class="st-deo-btn" id="st-deo-probe-bbk">☁ 探测云端 BaiBaoKu 插件</button>
          <button type="button" class="st-deo-btn" id="st-deo-reset-bbk-baseline" hidden>🔕 重置柏宝库告警基线</button>
          <button type="button" class="st-deo-btn" id="st-deo-clear-char-cache">🗑 清空本机角色缓存</button>
          <button type="button" class="st-deo-btn" id="st-deo-fix-wip" hidden>🛡 重置世界书分页为安全值(25)</button>
          <button type="button" class="st-deo-btn" id="st-deo-refresh-diag">🔄 刷新诊断</button>
          <button type="button" class="st-deo-btn" id="st-deo-export-cfg">⬇ 导出双端配置</button>
          <button type="button" class="st-deo-btn" id="st-deo-import-cfg">⬆ 导入双端配置</button>
          <input type="file" id="st-deo-import-file" accept=".json,application/json" hidden />
        </div>
      </div>
    </div>
  `;

  hostContainer.appendChild(wrapper);
  cleanup.add('remove-settings-panel', () => wrapper.remove());

  const isDrawerCurrentlyOpen = () => {
    if (wrapper.dataset.drawerOpen === '1') return true;
    const contentEl = /** @type {HTMLElement | null} */ (wrapper.querySelector('.inline-drawer-content'));
    return Boolean(contentEl && contentEl.style?.display && contentEl.style.display !== 'none');
  };

  const refreshDiagnosticsCard = ({ includeHeavyJson = isDrawerCurrentlyOpen(), forceRefreshHeavy = false } = {}) => {
    if (!wrapper.isConnected || !bridgeInstance) return;
    const card = wrapper.querySelector('#st-deo-env-report');
    if (!card) return;
    const diag = bridgeInstance.getDiagnostics({ includeHeavyJson, forceRefreshHeavy });
    const net = netOptInstance?.stats;
    const idbStats = charIdbCacheInstance?.stats;
    const prefStats = cardPrefetchInstance?.stats;
    const coldCnt = virtualizerInstance?.coldFloorCount ?? 0;
    const liveIfr = virtualizerInstance?.liveIframeCount ?? 0;
    const wiPerPage = wbInspectorInstance?.getNativePerPage() ?? 0;
    const currentSettings = getSettings();

    const wipBtn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-fix-wip'));
    if (wipBtn) {
      wipBtn.hidden = !(wiPerPage > 50);
    }

    const restoreBtn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-restore-fast'));
    if (restoreBtn) {
      const hasBackup = Boolean(
        currentSettings.hostPresetBackup &&
        typeof currentSettings.hostPresetBackup === 'object' &&
        !Array.isArray(currentSettings.hostPresetBackup)
      );
      restoreBtn.hidden = !hasBackup;
    }

    const resetBbkBtn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-reset-bbk-baseline'));
    if (resetBbkBtn) {
      resetBbkBtn.hidden = diag.baibaokuState !== 'regression_offline';
    }

    let endLabel = '💻 本地/标准态（本机回环零 404 静默模式 · 使用 IndexedDB 独立存储桥）';
    if (diag.baibaokuState === 'online' || diag.baibaokuOnline) {
      endLabel = `<span style="color:#34d399;">☁ 云端增强态（已确认 BaiBaoKu ${escapeHtml(diag.baibaokuVersion || 'v1')} 在线 · 向量驱动 ${escapeHtml(diag.baibaokuDriverName || 'ready')}）</span>`;
    } else if (diag.baibaokuState === 'degraded') {
      endLabel = `<span style="color:#f87171;font-weight:600;">🔴 BaiBaoKu 后端异常（插件已挂载但向量驱动不可用：${escapeHtml(diag.baibaokuError || 'driver_unavailable')} · 柏宝书已静默降级单机模式）</span>`;
    } else if (diag.baibaokuState === 'regression_offline') {
      endLabel = `<span style="color:#f87171;font-weight:600;">🔴 BaiBaoKu 回归掉线告警（此前在线但当前 /v1/status 返回 404 · 柏宝书跨端向量已静默降级，请核查 enableServerPlugins；若系主动卸载可点下方重置告警基线）</span>`;
    } else if (diag.baibaokuState === 'transient') {
      endLabel = `<span style="color:#fbbf24;">⏳ 状态待复核（登录态未就绪或网关瞬断：${escapeHtml(diag.baibaokuError || 'transient')} · 未写负缓存，可稍后手动重探）</span>`;
    } else if (diag.baibaokuState === 'not_installed') {
      if (!diag.isLoopback && diag.peerExtensions.baibaiBook) {
        endLabel = `<span style="color:#fbbf24;">☁ 远端标准态（检测到柏宝书运行中但未挂载服务端 BaiBaoKu · 当前走浏览器本地 IndexedDB 降级存储）</span>`;
      } else {
        endLabel = '💻 本地独立态（已确认未挂载服务端 BaiBaoKu · 使用浏览器 IndexedDB 独立存储桥）';
      }
    } else if (!diag.isLoopback) {
      endLabel = '☁ 远端运行态（使用 IndexedDB 独立存储桥 · 闲时自动巡检 BaiBaoKu 状态）';
    }

    const peers = Object.entries(diag.peerExtensions)
      .filter(([, on]) => on)
      .map(([k]) => escapeHtml(k))
      .join(', ') || '无';

    const w = diag.settingsWeight;
    let settingsWeightLine = '<code>oai_settings</code> / <code>extension_settings</code>（展开面板自动按需审计，启动零阻塞）';
    if (w.heavyMeasured) {
      const oaiWarn = w.oaiBytes > 2 * 1024 * 1024
        ? ` <span style="color:#fbbf24;">（预设内嵌脚本 ${escapeHtml(formatBytes(w.thPresetBytes))}，已由 Gzip + 真实批次去重护航）</span>`
        : '';
      settingsWeightLine = `<code>oai_settings</code> ${escapeHtml(formatBytes(w.oaiBytes))} + <code>extension_settings</code> ${escapeHtml(formatBytes(w.extBytes))}${oaiWarn}`;
    }

    const thDepthText = w.thRenderDepth === 0 ? '0（全量不限）' : String(w.thRenderDepth ?? '-');
    const thDepthNote = diag.peerExtensions.tavernHelper
      ? ` · 页面活帧 <b>${Number(liveIfr) || 0}</b> 个（助手渲染深度=<b>${escapeHtml(thDepthText)}</b>）`
      : '';

    let lazyBadge = '<span style="color:#94a3b8;">单卡/待判定</span>';
    if (w.lazyLoadActive === true) {
      lazyBadge = `<span style="color:#34d399;">已开启角色懒加载（${Number(w.shallowCharacterCount)}/${Number(w.characterCount)} 卡按需浅载）</span>`;
    } else if (w.lazyLoadActive === false) {
      lazyBadge = `<span style="color:#fbbf24;">⚠ 未开启 lazyLoadCharacters（每次 F5 全量拉取 ${Number(w.characterCount)} 张卡 JSON，建议在 config.yaml 开启）</span>`;
    }

    const truncVal = w.chatTruncation;
    const truncText = truncVal === 0 ? '0（全量不截断）' : (truncVal !== null ? `${Number(truncVal)} 楼` : '未知');
    const fpsVal = w.streamingFps;
    const fpsText = fpsVal !== null ? `${Number(fpsVal)} FPS` : '默认';
    const heavyFloorBudget =
      (truncVal !== null && (truncVal === 0 || truncVal > 30)) ||
      (diag.peerExtensions.tavernHelper && (w.thRenderDepth === 0 || (typeof w.thRenderDepth === 'number' && w.thRenderDepth > 8)));
    const budgetHint = heavyFloorBudget
      ? ` <span style="color:#fbbf24;">（切卡同步渲染偏重，建议点下方「🚀 一键套用首屏轻载预算」）</span>`
      : ` <span style="color:#34d399;">（首屏轻载已就绪）</span>`;

    const wipWarn = wiPerPage > 50
      ? `<div style="color:#f87171;">⚠ 检测到原生世界书每页条数为 <b>${Number(wiPerPage) || 0}</b>，打开巨型世界书易卡死，建议点击下方按钮重置为 25。</div>`
      : '';

    card.innerHTML = `
      <div><b>当前运行端：</b>${endLabel}</div>
      <div><b>首屏与流式审计：</b>服务端角色列表 ${lazyBadge} · 当前首屏楼层 <b>${escapeHtml(truncText)}</b> · 流式刷新率 <b>${escapeHtml(fpsText)}</b>${budgetHint}</div>
      <div><b>设置体积审计：</b>${settingsWeightLine}</div>
      <div><b>协同扩展识别：</b>${peers}${thDepthNote}</div>
      <div><b>点卡秒进引擎：</b>本机 ETag 校验命中 <b>${Number(idbStats?.idbHits) || 0}</b> 次（省下载 <b>${escapeHtml(formatBytes(idbStats?.idbBytesServed ?? 0))}</b> · 已缓存 <b>${Number(idbStats?.cachedCardCount) || 0}</b> 卡 / ${escapeHtml(formatBytes(idbStats?.cachedTotalCompressedBytes ?? 0))}） · 并流触发 <b>${(Number(prefStats?.clickPrefetchTriggers) || 0) + (Number(prefStats?.waterfallCollapseTriggers) || 0) + (Number(prefStats?.worldOverlapTriggers) || 0)}</b> 次（单飞命中 <b>${Number(net?.prefetchHits) || 0}</b> 次）</div>
      <div><b>本次会话减负：</b>Gzip 压缩 ${Number(net?.compressedCount) || 0} 次 · 合并/拦截冗余保存 ${(Number(net?.dedupedSettingsCount) || 0) + (Number(net?.coalescedSettingsCount) || 0)} 次 · 省上传流量 <b>${escapeHtml(formatBytes(net?.bytesSaved ?? 0))}</b> · 离屏隔离冷楼层 <b>${Number(coldCnt) || 0}</b> 层</div>
      ${wipWarn}
    `;
  };

  // Lazily measure multi-MB settings JSON the moment the user expands the drawer!
  wrapper.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => {
    setTimeout(() => {
      if (!wrapper.isConnected) return;
      const iconEl = wrapper.querySelector('.inline-drawer-icon');
      const contentEl = /** @type {HTMLElement | null} */ (wrapper.querySelector('.inline-drawer-content'));
      const openNow = Boolean(
        (iconEl && iconEl.classList.contains('up')) ||
        (contentEl && contentEl.style?.display && contentEl.style.display !== 'none')
      );
      wrapper.dataset.drawerOpen = openNow ? '1' : '0';
      if (openNow) {
        refreshDiagnosticsCard({ includeHeavyJson: true });
      }
    }, 0);
  });

  wrapper.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const settings = getSettings();
    const boolKey = target.dataset.key;
    const numKey = target.dataset.numKey;
    if (boolKey) {
      settings[boolKey] = target.checked;
      if ((boolKey === 'enableCharacterIdbCache' || boolKey === 'enabled') && !target.checked) {
        charIdbCacheInstance?.invalidateAllCharacters().catch(() => {});
        netOptInstance?.invalidateReadCache('characters');
      }
    } else if (numKey && NUMERIC_BOUNDS[numKey]) {
      const clamped = normalizeNumericSetting(target.value, NUMERIC_BOUNDS[numKey]);
      settings[numKey] = clamped;
      target.value = String(clamped);
    } else {
      return;
    }
    persistSettings();
    streamGpuInstance?.syncBodyClasses();
    loadGovernorInstance?.syncTemplateImages();
    virtualizerInstance?.runOptimizePass();
    quickBarInstance?.syncVisibility();
    refreshDiagnosticsCard();
  });

  const setPresetButtonsLocked = (locked, statusMsg = '') => {
    const applyBtn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-apply-fast'));
    const restoreBtn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-restore-fast'));
    const statusBox = /** @type {HTMLElement | null} */ (wrapper.querySelector('#st-deo-preset-status'));
    if (applyBtn) applyBtn.disabled = locked;
    if (restoreBtn) restoreBtn.disabled = locked;
    if (statusBox) {
      if (statusMsg) {
        statusBox.textContent = statusMsg;
        statusBox.hidden = false;
      } else {
        statusBox.textContent = '';
        statusBox.hidden = true;
      }
    }
  };

  wrapper.querySelector('#st-deo-apply-fast')?.addEventListener('click', async () => {
    if (!loadGovernorInstance || loadGovernorInstance.isPresetBusy) return;
    setPresetButtonsLocked(true, '⏳ 正在等待首屏与流式轻载配置落盘…');
    try {
      const res = await loadGovernorInstance.applyFastLoadPreset({ timeoutMs: 4500 });
      if (!wrapper.isConnected || activeCleanup !== cleanup) return;
      if (!res.persisted) {
        setPresetButtonsLocked(
          false,
          '⚠ 等待设置写入磁盘回执超时，为防丢失配置未自动刷新。请确认网络正常并稍后手动刷新页面。'
        );
        globalThis.toastr?.warning?.('等待设置落盘回执超时，未自动刷新页面', '星枢首屏轻载');
        refreshDiagnosticsCard();
        return;
      }
      setPresetButtonsLocked(false, '');
      refreshDiagnosticsCard();
      if (res.needsReloadForTavernHelper) {
        const ok = await askUserConfirm(
          '首屏与流式轻载预算已落盘',
          `已将首屏楼层设为 ${res.appliedTruncation} 楼、流式刷新率设为 ${res.appliedStreamingFps} FPS、助手渲染深度设为 ${res.appliedThDepth} 楼并写入磁盘。\n\n是否立即刷新页面让可选的助手深度同步生效？`
        );
        if (ok && typeof location !== 'undefined') {
          location.reload();
        }
      } else {
        globalThis.toastr?.success?.(
          `已将首屏楼层设为 ${res.appliedTruncation} 楼、流式刷新率设为 ${res.appliedStreamingFps} FPS 并完成落盘`,
          '星枢首屏轻载'
        );
      }
    } catch (err) {
      console.error('[ST-DualEnd-Optimizer] Failed to apply fast load preset:', err);
      if (wrapper.isConnected) setPresetButtonsLocked(false, '');
    }
  });

  wrapper.querySelector('#st-deo-restore-fast')?.addEventListener('click', async () => {
    if (!loadGovernorInstance || loadGovernorInstance.isPresetBusy) return;
    setPresetButtonsLocked(true, '⏳ 正在将还原后的宿主原值写入磁盘…');
    try {
      const res = await loadGovernorInstance.restoreFastLoadPreset({ timeoutMs: 4500 });
      if (!wrapper.isConnected || activeCleanup !== cleanup) return;
      if (!res.persisted) {
        setPresetButtonsLocked(
          false,
          '⚠ 等待还原配置写入磁盘超时，为防丢数据未自动刷新，请稍后手动刷新页面。'
        );
        refreshDiagnosticsCard();
        return;
      }
      setPresetButtonsLocked(false, '');
      refreshDiagnosticsCard();
      if (res.needsReloadForTavernHelper) {
        const ok = await askUserConfirm(
          '宿主原值已还原落盘',
          '已恢复套用前的首屏楼层、流式刷新率与渲染深度并写入磁盘。是否立即刷新页面？'
        );
        if (ok && typeof location !== 'undefined') {
          location.reload();
        }
      } else {
        globalThis.toastr?.success?.('已还原套用前的宿主首屏与流式加载原值', '星枢首屏轻载');
      }
    } catch (err) {
      console.error('[ST-DualEnd-Optimizer] Failed to restore fast load preset:', err);
      if (wrapper.isConnected) setPresetButtonsLocked(false, '');
    }
  });

  wrapper.querySelector('#st-deo-open-wb')?.addEventListener('click', () => {
    wbInspectorInstance?.openModal();
  });

  wrapper.querySelector('#st-deo-probe-bbk')?.addEventListener('click', async () => {
    const btn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-probe-bbk'));
    if (btn) btn.disabled = true;
    try {
      const diag = await bridgeInstance?.probeEnvironment({ manualNetworkProbe: true });
      if (!wrapper.isConnected || activeCleanup !== cleanup) return;
      refreshDiagnosticsCard();
      maybeNotifyBaiBaoKuHealthAlert(diag, { isManual: true });
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  });

  wrapper.querySelector('#st-deo-reset-bbk-baseline')?.addEventListener('click', async () => {
    const btn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-reset-bbk-baseline'));
    if (btn) btn.disabled = true;
    try {
      await bridgeInstance?.resetBaiBaoKuAlertBaseline();
      if (!wrapper.isConnected || activeCleanup !== cleanup) return;
      globalThis.toastr?.info?.('已重置此站点的 BaiBaoKu 掉线告警基线', '星枢 · 柏宝库哨兵');
      refreshDiagnosticsCard();
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  });

  wrapper.querySelector('#st-deo-clear-char-cache')?.addEventListener('click', async () => {
    const btn = /** @type {HTMLButtonElement | null} */ (wrapper.querySelector('#st-deo-clear-char-cache'));
    if (btn) btn.disabled = true;
    try {
      netOptInstance?.invalidateReadCache('characters');
      await charIdbCacheInstance?.invalidateAllCharacters();
      globalThis.toastr?.success?.('已清空本机缓存的角色卡数据', '星枢点卡缓存');
      refreshDiagnosticsCard({ includeHeavyJson: true });
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  });

  wrapper.querySelector('#st-deo-fix-wip')?.addEventListener('click', () => {
    if (wbInspectorInstance?.resetNativePerPageToSafe()) {
      globalThis.toastr?.success?.('已将原生世界书每页显示条数重置为 25', '星枢防卡死保护');
      refreshDiagnosticsCard();
    }
  });

  wrapper.querySelector('#st-deo-refresh-diag')?.addEventListener('click', async () => {
    await bridgeInstance?.probeEnvironment({ manualNetworkProbe: false });
    virtualizerInstance?.runOptimizePass();
    refreshDiagnosticsCard({ includeHeavyJson: true, forceRefreshHeavy: true });
  });

  wrapper.querySelector('#st-deo-export-cfg')?.addEventListener('click', () => {
    if (typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') return;
    const payload = {
      schema: EXTENSION_NAMESPACE,
      version: '1.5.1',
      exportedAt: new Date().toISOString(),
      settings: pickExportableSettings(getSettings()),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'st-dual-end-optimizer-profile.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  });

  const fileInput = /** @type {HTMLInputElement | null} */ (wrapper.querySelector('#st-deo-import-file'));
  wrapper.querySelector('#st-deo-import-cfg')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!wrapper.isConnected || activeCleanup !== cleanup) return;
      const incoming = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
        ? parsed.settings
        : parsed;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw new Error('Profile root must be a JSON object');
      }
      const wasOpen = isDrawerCurrentlyOpen();
      const settings = getSettings();
      applyValidatedSettings(incoming, settings);
      persistSettings();
      streamGpuInstance?.syncBodyClasses();
      loadGovernorInstance?.syncTemplateImages();
      virtualizerInstance?.runOptimizePass();
      quickBarInstance?.syncVisibility();
      mountSettingsUi(cleanup, { preserveOpen: wasOpen });
    } catch (err) {
      console.error('[ST-DualEnd-Optimizer] Invalid profile JSON:', err);
    } finally {
      fileInput.value = '';
    }
  });

  refreshMountedDiagnosticsFn = () => refreshDiagnosticsCard();
  cleanup.add('clear-mounted-diagnostics-hook', () => {
    refreshMountedDiagnosticsFn = null;
  });
  refreshDiagnosticsCard({ includeHeavyJson: preserveOpen, forceRefreshHeavy: preserveOpen });
}

/**
 * Asynchronous runtime initialization (guarded by `lifecycleEpoch` against mid-await `disableExtension()` races).
 */
export async function bootRuntime() {
  if (booted || explicitlyDisabled) return;
  allowLocalIdbOpen();
  const ctx = getHostContext();
  if (!ctx) return;

  const myEpoch = ++lifecycleEpoch;
  booted = true;
  const cleanup = new CleanupRegistry();
  activeCleanup = cleanup;

  ensureSettings(ctx);

  const bridge = new DualEndCompatBridge(getHostContext);
  const charIdbCache = new CharacterIdbCache(getSettings, getHostContext, persistSettings);
  const netOpt = new NetworkSaveOptimizer(getSettings, undefined, charIdbCache);
  const cardPrefetch = new CardClickPrefetcher(getSettings, getHostContext, netOpt, charIdbCache);
  const loadGovernor = new FastLoadGovernor(getSettings, getHostContext);
  const virtualizer = new ChatDomVirtualizer(getSettings, bridge, loadGovernor, getHostContext);
  const streamGpu = new StreamAndGpuStabilizer(getSettings);
  const wbInspector = new FastWorldbookInspector(getHostContext);
  const quickBar = new MobileQuickBar(getSettings, {
    virtualizer,
    wbInspector,
  });

  bridgeInstance = bridge;
  charIdbCacheInstance = charIdbCache;
  netOptInstance = netOpt;
  cardPrefetchInstance = cardPrefetch;
  loadGovernorInstance = loadGovernor;
  virtualizerInstance = virtualizer;
  streamGpuInstance = streamGpu;
  wbInspectorInstance = wbInspector;
  quickBarInstance = quickBar;

  netOpt.install(cleanup);
  charIdbCache.install(ctx, cleanup);
  cardPrefetch.install(ctx, cleanup);
  loadGovernor.install(ctx, cleanup);
  streamGpu.install(ctx, cleanup);
  virtualizer.install(ctx, cleanup);
  wbInspector.install(ctx, cleanup);
  quickBar.install(cleanup);

  cleanup.add('cancel-baibaoku-probe', () => bridge.cancelActiveProbe());

  if (typeof globalThis !== 'undefined') {
    globalThis.STDualEndBridge = {
      kvGet: (ns, k) => bridgeInstance?.kvGet(ns, k),
      kvSet: (ns, k, v) => bridgeInstance?.kvSet(ns, k, v),
      kvRemove: (ns, k) => bridgeInstance?.kvRemove(ns, k),
      getDiagnostics: () => bridgeInstance?.getDiagnostics(),
      probeBaiBaoKu: () => bridgeInstance?.probeEnvironment({ manualNetworkProbe: true }),
      resetBaiBaoKuBaseline: () => bridgeInstance?.resetBaiBaoKuAlertBaseline(),
      openFastWorldbook: (name) => wbInspectorInstance?.openModal(name),
      applyFastLoadPreset: () => loadGovernorInstance?.applyFastLoadPreset(),
      restoreFastLoadPreset: () => loadGovernorInstance?.restoreFastLoadPreset(),
      clearCharacterCache: () => {
        netOptInstance?.invalidateReadCache('characters');
        return charIdbCacheInstance?.invalidateAllCharacters();
      },
    };
    cleanup.add('remove-global-bridge', () => {
      delete globalThis.STDualEndBridge;
    });
  }

  await bridge.probeEnvironment({ manualNetworkProbe: false });
  // If `disableExtension()` ran while awaiting `probeEnvironment`, abort UI mount cleanly!
  if (myEpoch !== lifecycleEpoch || !booted || explicitlyDisabled || activeCleanup !== cleanup) {
    return;
  }
  mountSettingsUi(cleanup);

  // `+1200ms` post-boot idle sentinel (`loading_order: 15 < ST-BaiBai-Book loading_order: 100`):
  // Re-samples live `baibaiBook` runtime markers after late extensions mount; strictly silent on loopback (`localhost`/`127.0.0.1`).
  const bbkAutoTimer = setTimeout(async () => {
    if (myEpoch !== lifecycleEpoch || !booted || explicitlyDisabled || activeCleanup !== cleanup) return;
    if (!getSettings().enabled) return;
    const diag = await bridge.probeEnvironment({ autoBackgroundProbe: true });
    if (myEpoch !== lifecycleEpoch || !booted || explicitlyDisabled || activeCleanup !== cleanup) return;
    if (!getSettings().enabled) return;
    refreshMountedDiagnosticsFn?.();
    maybeNotifyBaiBaoKuHealthAlert(diag, { isManual: false });
  }, 1200);
  cleanup.add('clear-baibaoku-auto-timer', () => clearTimeout(bbkAutoTimer));
}

/**
 * Manifest `activate` hook: strictly synchronous (`extension-contract.md:37`).
 */
export function activateExtension() {
  explicitlyDisabled = false;
  allowLocalIdbOpen();
  if (booted) return;

  const ctx = getHostContext();
  const appReadyEvent = resolveEventTypes(ctx).APP_READY;
  if (ctx?.eventSource && typeof ctx.eventSource.on === 'function' && appReadyEvent && !detachAppReadyFn) {
    const es = ctx.eventSource;
    const onReady = () => {
      if (detachAppReadyFn) {
        detachAppReadyFn();
      }
      if (explicitlyDisabled || booted) return;
      bootRuntime();
    };
    detachAppReadyFn = () => {
      detachAppReadyFn = null;
      try {
        if (typeof es.removeListener === 'function') {
          es.removeListener(appReadyEvent, onReady);
        } else if (typeof es.off === 'function') {
          es.off(appReadyEvent, onReady);
        }
      } catch {
        // Ignore teardown mismatch
      }
    };
    es.on(appReadyEvent, onReady);
  }

  if (typeof document !== 'undefined' && document.readyState === 'complete' && !pendingBootTimer) {
    pendingBootTimer = setTimeout(() => {
      pendingBootTimer = 0;
      if (!explicitlyDisabled && !booted && document.getElementById('extensions_settings')) {
        bootRuntime();
      }
    }, 0);
  }
}

export function enableExtension() {
  explicitlyDisabled = false;
  bootRuntime();
}

/**
 * Manifest `disable` hook: invalidates pending async boot epoch, cancels pending `APP_READY`/timer,
 * and tears down active runtime hooks/UI while keeping saved user settings intact.
 */
export function disableExtension() {
  explicitlyDisabled = true;
  lifecycleEpoch += 1;
  if (pendingBootTimer) {
    clearTimeout(pendingBootTimer);
    pendingBootTimer = 0;
  }
  if (detachAppReadyFn) {
    detachAppReadyFn();
  }
  if (activeCleanup) {
    activeCleanup.runAll();
    activeCleanup = null;
  }
  bridgeInstance = null;
  charIdbCacheInstance = null;
  netOptInstance = null;
  cardPrefetchInstance = null;
  loadGovernorInstance = null;
  virtualizerInstance = null;
  streamGpuInstance = null;
  wbInspectorInstance = null;
  quickBarInstance = null;
  booted = false;
}

/**
 * Manifest `clean` hook: restores `hostPresetBackup` BEFORE removing the extension namespace,
 * unwinds active runtime hooks, triggers settings persistence, and deletes IndexedDB database.
 */
export async function cleanExtension() {
  const ctx = getHostContext();
  if (ctx?.extensionSettings?.[EXTENSION_NAMESPACE]) {
    restoreHostPresetValuesInMemory(ctx, ctx.extensionSettings[EXTENSION_NAMESPACE]);
  }
  disableExtension();
  if (ctx?.extensionSettings && EXTENSION_NAMESPACE in ctx.extensionSettings) {
    delete ctx.extensionSettings[EXTENSION_NAMESPACE];
    if (typeof ctx.saveSettingsDebounced === 'function') {
      ctx.saveSettingsDebounced();
    }
  }
  hasShownBaiBaoKuAlertThisSession = false;
  await destroyLocalIdb();
}

// Fallback bootstrap for ST builds that dynamically import `manifest.js` without invoking `hooks.activate`
if (typeof window !== 'undefined' && globalThis.SillyTavern) {
  activateExtension();
}
