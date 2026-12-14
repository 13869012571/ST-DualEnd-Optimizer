/**
 * ST-DualEnd-Optimizer (星枢 · 酒馆双端兼容与性能优化引擎)
 * Browser-side SillyTavern UI Extension for Local (Windows/macOS) & Cloud (Linux + BaiBaoKu) parity.
 */

import { CleanupRegistry } from './src/cleanup.js';
import { DualEndCompatBridge, formatBytes } from './src/compat-bridge.js';
import { NetworkSaveOptimizer } from './src/network-optimizer.js';
import { ChatDomVirtualizer } from './src/dom-virtualizer.js';
import { StreamAndGpuStabilizer } from './src/stream-gpu-stabilizer.js';
import { FastWorldbookInspector } from './src/worldbook-inspector.js';
import { MobileQuickBar } from './src/mobile-quickbar.js';

export const EXTENSION_NAMESPACE = 'st_dual_end_optimizer';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  enableNetworkGzip: true,
  enableSettingsDedupe: true,
  gzipMinKb: 128,
  enableCssContainment: true,
  enableIframeHibernation: true,
  keepLiveIframeFloors: 2,
  keepHotFloors: 4,
  compactHibernatedIframe: true,
  enableOldFloorFold: false,
  autoFoldOlderThan: 18,
  enableStreamStabilizer: true,
  enableGpuBlurOffload: true,
  enableMobileViewportFix: true,
  enableWorldInfoGuard: true,
  enableMobileQuickBar: true,
});

/** @type {CleanupRegistry | null} */
let activeCleanup = null;
/** @type {boolean} */
let booted = false;
/** @type {DualEndCompatBridge | null} */
let bridgeInstance = null;
/** @type {NetworkSaveOptimizer | null} */
let netOptInstance = null;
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

/**
 * Merge defaults non-destructively into `extensionSettings[EXTENSION_NAMESPACE]`.
 * @param {any} ctx
 * @returns {Record<string, any>}
 */
function ensureSettings(ctx) {
  const root = ctx?.extensionSettings;
  if (!root || typeof root !== 'object') {
    return { ...DEFAULT_SETTINGS };
  }
  if (!root[EXTENSION_NAMESPACE] || typeof root[EXTENSION_NAMESPACE] !== 'object') {
    root[EXTENSION_NAMESPACE] = { ...DEFAULT_SETTINGS };
  } else {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      if (root[EXTENSION_NAMESPACE][k] === undefined) {
        root[EXTENSION_NAMESPACE][k] = v;
      }
    }
  }
  return root[EXTENSION_NAMESPACE];
}

function getSettings() {
  const ctx = getHostContext();
  return ensureSettings(ctx);
}

function persistSettings() {
  const ctx = getHostContext();
  if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
    ctx.saveSettingsDebounced();
  }
}

/**
 * Render settings drawer panel under `#extensions_settings2` or `#extensions_settings`.
 * @param {CleanupRegistry} cleanup
 */
function mountSettingsUi(cleanup) {
  if (typeof document === 'undefined') return;
  const hostContainer =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!hostContainer) return;

  document.getElementById('st-deo-settings-root')?.remove();

  const cfg = getSettings();
  const wrapper = document.createElement('div');
  wrapper.id = 'st-deo-settings-root';
  wrapper.className = 'inline-drawer';
  wrapper.innerHTML = `
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>星枢 · 酒馆双端优化引擎</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="st-deo-settings-box">
        <div class="st-deo-env-card" id="st-deo-env-report">正在探测本地 / 云端宿主环境...</div>

        <label class="st-deo-check">
          <input type="checkbox" data-key="enabled" ${cfg.enabled ? 'checked' : ''} />
          <span><b>启用星枢双端兼容与性能总开关</b>（关闭即无损还原原生行为）</span>
        </label>

        <div class="st-deo-grid">
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableNetworkGzip" ${cfg.enableNetworkGzip ? 'checked' : ''} />
            <span>巨型设置/存档自动 Gzip 压缩上传（省 ~85% 流量）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableSettingsDedupe" ${cfg.enableSettingsDedupe ? 'checked' : ''} />
            <span><code>saveSettings</code> 指纹去重与并发合并防堵</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableCssContainment" ${cfg.enableCssContainment ? 'checked' : ''} />
            <span>历史楼层 CSS 渲染隔离（<code>content-visibility</code>）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableIframeHibernation" ${cfg.enableIframeHibernation ? 'checked' : ''} />
            <span>旧楼层状态栏 <code>&lt;iframe&gt;</code> 自动休眠池</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="compactHibernatedIframe" ${cfg.compactHibernatedIframe ? 'checked' : ''} />
            <span>休眠面板收拢为紧凑唤醒条</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableStreamStabilizer" ${cfg.enableStreamStabilizer ? 'checked' : ''} />
            <span>流式输出高度单调锁（防折叠块顶跳抖屏）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableGpuBlurOffload" ${cfg.enableGpuBlurOffload ? 'checked' : ''} />
            <span>卸载酒馆 26 层毛玻璃模糊（大幅降低手机发热掉帧）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableMobileViewportFix" ${cfg.enableMobileViewportFix ? 'checked' : ''} />
            <span>移动端软键盘 <code>100dvh</code> 动态视口修正</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableWorldInfoGuard" ${cfg.enableWorldInfoGuard ? 'checked' : ''} />
            <span>原生世界书大分页防爆锁（自动限流 25 条/页）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableOldFloorFold" ${cfg.enableOldFloorFold ? 'checked' : ''} />
            <span>超长历史楼层视觉折叠（已装 <code>hide</code> 时自动礼让）</span>
          </label>
          <label class="st-deo-check">
            <input type="checkbox" data-key="enableMobileQuickBar" ${cfg.enableMobileQuickBar ? 'checked' : ''} />
            <span>显示左下角可拖拽单手悬浮快捷舱（⚡）</span>
          </label>
        </div>

        <div class="st-deo-num-row">
          <span>保留最近几楼的活 <code>&lt;iframe&gt;</code> 状态栏不休眠：</span>
          <input type="number" class="text_pole" min="1" max="10" data-num-key="keepLiveIframeFloors" value="${Number(cfg.keepLiveIframeFloors) || 2}" />
        </div>

        <div class="st-deo-actions">
          <button type="button" class="st-deo-btn" id="st-deo-open-wb">📖 打开巨型世界书速查台</button>
          <button type="button" class="st-deo-btn" id="st-deo-hib-now">🧊 立即休眠旧帧</button>
          <button type="button" class="st-deo-btn" id="st-deo-wake-all">☀ 唤醒全部面板</button>
          <button type="button" class="st-deo-btn" id="st-deo-refresh-diag">🔄 刷新双端诊断</button>
          <button type="button" class="st-deo-btn" id="st-deo-export-cfg">⬇ 导出双端配置</button>
          <button type="button" class="st-deo-btn" id="st-deo-import-cfg">⬆ 导入双端配置</button>
          <input type="file" id="st-deo-import-file" accept=".json,application/json" hidden />
        </div>
      </div>
    </div>
  `;

  hostContainer.appendChild(wrapper);
  cleanup.add('remove-settings-panel', () => wrapper.remove());

  const refreshDiagnosticsCard = async () => {
    const card = wrapper.querySelector('#st-deo-env-report');
    if (!card || !bridgeInstance) return;
    const diag = bridgeInstance.getDiagnostics();
    const net = netOptInstance?.stats;
    const hibCnt = virtualizerInstance?.hibernatedCount ?? 0;

    const endLabel = diag.baibaokuOnline
      ? `☁ 云端增强态（检测到 BaiBaoKu ${diag.baibaokuVersion || 'online'}）`
      : '💻 本地独立态（未装 BaiBaoKu · 已启用 IndexedDB 零膨胀存储桥）';

    const peers = Object.entries(diag.peerExtensions)
      .filter(([, on]) => on)
      .map(([k]) => k)
      .join(', ') || '无';

    const oaiWarn = diag.settingsWeight.oaiBytes > 2 * 1024 * 1024
      ? ` <span style="color:#fbbf24;">（预设内嵌脚本偏重：${formatBytes(diag.settingsWeight.thPresetBytes)}，已自动启用 Gzip + 去重护航）</span>`
      : '';

    card.innerHTML = `
      <div><b>当前运行端：</b>${endLabel}</div>
      <div><b>设置体积审计：</b><code>oai_settings</code> ${formatBytes(diag.settingsWeight.oaiBytes)} + <code>extension_settings</code> ${formatBytes(diag.settingsWeight.extBytes)}${oaiWarn}</div>
      <div><b>协同扩展识别：</b>${peers}</div>
      <div><b>本次会话战果：</b>已压缩请求 ${net?.compressedCount ?? 0} 次 · 拦截重复保存 ${(net?.dedupedSettingsCount ?? 0) + (net?.coalescedSettingsCount ?? 0)} 次 · 累计省流量 <b>${formatBytes(net?.bytesSaved ?? 0)}</b> · 当前休眠旧 <code>&lt;iframe&gt;</code> <b>${hibCnt}</b> 个</div>
    `;
  };

  wrapper.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const settings = getSettings();
    const boolKey = target.dataset.key;
    const numKey = target.dataset.numKey;
    if (boolKey) {
      settings[boolKey] = target.checked;
    } else if (numKey) {
      settings[numKey] = Math.max(1, Math.min(20, Number(target.value) || 2));
    } else {
      return;
    }
    persistSettings();
    streamGpuInstance?.syncBodyClasses();
    virtualizerInstance?.scheduleOptimizePass();
    quickBarInstance?.syncVisibility();
    refreshDiagnosticsCard();
  });

  wrapper.querySelector('#st-deo-open-wb')?.addEventListener('click', () => {
    wbInspectorInstance?.openModal();
  });

  wrapper.querySelector('#st-deo-hib-now')?.addEventListener('click', () => {
    virtualizerInstance?.hibernateNow();
    refreshDiagnosticsCard();
  });

  wrapper.querySelector('#st-deo-wake-all')?.addEventListener('click', () => {
    virtualizerInstance?.wakeAllIframes();
    refreshDiagnosticsCard();
  });

  wrapper.querySelector('#st-deo-refresh-diag')?.addEventListener('click', async () => {
    await bridgeInstance?.probeEnvironment();
    refreshDiagnosticsCard();
  });

  wrapper.querySelector('#st-deo-export-cfg')?.addEventListener('click', () => {
    const payload = {
      schema: EXTENSION_NAMESPACE,
      exportedAt: new Date().toISOString(),
      settings: { ...getSettings() },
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
      const incoming = parsed?.settings && typeof parsed.settings === 'object' ? parsed.settings : parsed;
      const settings = getSettings();
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (incoming[k] !== undefined) {
          settings[k] = incoming[k];
        }
      }
      persistSettings();
      mountSettingsUi(cleanup);
    } catch (err) {
      console.error('[ST-DualEnd-Optimizer] Invalid profile JSON:', err);
    } finally {
      fileInput.value = '';
    }
  });

  refreshDiagnosticsCard();
}

/**
 * Boot runtime subsystems once SillyTavern context is ready.
 */
async function bootRuntime() {
  if (booted) return;
  const ctx = getHostContext();
  if (!ctx) return;

  booted = true;
  const cleanup = new CleanupRegistry();
  activeCleanup = cleanup;

  ensureSettings(ctx);

  bridgeInstance = new DualEndCompatBridge(getHostContext);
  netOptInstance = new NetworkSaveOptimizer(getSettings);
  virtualizerInstance = new ChatDomVirtualizer(getSettings, bridgeInstance);
  streamGpuInstance = new StreamAndGpuStabilizer(getSettings);
  wbInspectorInstance = new FastWorldbookInspector(getHostContext, getSettings);
  quickBarInstance = new MobileQuickBar(getSettings, {
    virtualizer: virtualizerInstance,
    wbInspector: wbInspectorInstance,
  });

  netOptInstance.install(cleanup);
  streamGpuInstance.install(ctx, cleanup);
  virtualizerInstance.install(ctx, cleanup);
  wbInspectorInstance.install(ctx, cleanup);
  quickBarInstance.install(cleanup);

  if (typeof globalThis !== 'undefined') {
    globalThis.STDualEndBridge = {
      kvGet: (ns, k) => bridgeInstance?.kvGet(ns, k),
      kvSet: (ns, k, v) => bridgeInstance?.kvSet(ns, k, v),
      kvRemove: (ns, k) => bridgeInstance?.kvRemove(ns, k),
      getDiagnostics: () => bridgeInstance?.getDiagnostics(),
      openFastWorldbook: (name) => wbInspectorInstance?.openModal(name),
      hibernateOldIframes: () => virtualizerInstance?.hibernateNow(),
      wakeAllIframes: () => virtualizerInstance?.wakeAllIframes(),
    };
    cleanup.add('remove-global-bridge', () => {
      delete globalThis.STDualEndBridge;
    });
  }

  await bridgeInstance.probeEnvironment();
  mountSettingsUi(cleanup);

  const ev = ctx.event_types || {};
  if (ev.APP_READY) {
    cleanup.listenEvent(ctx.eventSource, ev.APP_READY, async () => {
      await bridgeInstance?.probeEnvironment();
      if (!document.getElementById('st-deo-settings-root')) {
        mountSettingsUi(cleanup);
      }
    });
  }
}

/**
 * Synchronous manifest `activate` lifecycle hook (kept synchronous per extension contract).
 */
export function activateExtension() {
  if (typeof document === 'undefined') return;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bootRuntime();
    }, { once: true });
  } else {
    queueMicrotask(() => {
      bootRuntime();
    });
  }
}

export function enableExtension() {
  bootRuntime();
}

export function disableExtension() {
  if (activeCleanup) {
    activeCleanup.runAll();
    activeCleanup = null;
  }
  booted = false;
}

export function cleanExtension() {
  disableExtension();
}

// Auto-boot when imported by SillyTavern revisions that load `js` directly without calling `hooks.activate`
if (typeof window !== 'undefined' && globalThis.SillyTavern) {
  activateExtension();
}
