import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  activateExtension,
  applyValidatedSettings,
  bootRuntime,
  cleanExtension,
  DEFAULT_SETTINGS,
  disableExtension,
  ensureSettings,
  escapeHtml,
  EXTENSION_NAMESPACE,
  normalizeNumericSetting,
  NUMERIC_BOUNDS,
  pickExportableSettings,
} from '../index.js';
import { CleanupRegistry } from '../src/cleanup.js';
import { DualEndCompatBridge, estimateJsonBytes, formatBytes, verifyBaiBaoKuResponse } from '../src/compat-bridge.js';
import {
  awaitSettingsPersisted,
  FastLoadGovernor,
  isShowMoreStrictlyInViewport,
  restoreHostPresetValuesInMemory,
} from '../src/fast-load-governor.js';
import {
  NetworkSaveOptimizer,
  buildReadCacheSpec,
  fastFingerprint,
  gzipStringNative,
} from '../src/network-optimizer.js';
import {
  SmartIframeAccelerator,
  analyzeMessageBodyFeatures,
  discoverLocalHostAssets,
  isTavernHelperMessageSrcdoc,
  transformTavernHelperMessageSrcdoc,
} from '../src/iframe-accelerator.js';
import { CardClickPrefetcher } from '../src/card-prefetcher.js';
import { bindSingletonMessageFormatterHook } from '../src/stream-gpu-stabilizer.js';
import { extractEntryGroupPrefix, indexWorldEntriesFast } from '../src/worldbook-inspector.js';

async function runTests() {
  // 1. CleanupRegistry LIFO order
  const order = [];
  const reg = new CleanupRegistry();
  reg.add('first', () => order.push(1));
  reg.add('second', () => order.push(2));
  assert.equal(reg.size, 2);
  reg.runAll();
  assert.deepEqual(order, [2, 1]);
  assert.equal(reg.size, 0);

  // 2. fastFingerprint determinism & collision sensitivity
  const basePayload = JSON.stringify({ a: 'x'.repeat(250000), v: 1 });
  const mutatedPayload = JSON.stringify({ a: 'x'.repeat(250000), v: 2 });
  assert.equal(fastFingerprint(basePayload), fastFingerprint(basePayload));
  assert.notEqual(fastFingerprint(basePayload), fastFingerprint(mutatedPayload));

  // 3. Native Gzip compression roundtrip compatible with Express body-parser gunzip
  const gz = await gzipStringNative(basePayload);
  assert.ok(gz && gz.gzipBytes < gz.rawBytes * 0.1, 'Expected >90% compression on repetitive JSON');
  const inflated = zlib.gunzipSync(Buffer.from(gz.compressed)).toString('utf8');
  assert.equal(inflated, basePayload);

  // 4. Single-Flight + Shared Pending-Latest real network batching (P0-1 regression test)
  const serverReceived = [];
  let releaseFirstFlight = null;
  const firstFlightGate = new Promise((r) => {
    releaseFirstFlight = r;
  });

  const mockHost = {
    fetch: async (url, init) => {
      const rawBody = init.body instanceof Uint8Array
        ? zlib.gunzipSync(Buffer.from(init.body)).toString('utf8')
        : String(init.body);
      const parsed = JSON.parse(rawBody);
      serverReceived.push({ url, seq: parsed.seq, gzipped: init.body instanceof Uint8Array });
      if (parsed.seq === 1) {
        await firstFlightGate;
      }
      if (parsed.failStatus) {
        return new Response(JSON.stringify({ error: 'disk_full' }), {
          status: parsed.failStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (parsed.nullBody204) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ savedSeq: parsed.seq }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };

  const opt = new NetworkSaveOptimizer(
    () => ({ enabled: true, enableNetworkGzip: true, enableSettingsDedupe: true, gzipMinKb: 16 }),
    () => mockHost
  );
  const netCleanup = new CleanupRegistry();
  opt.install(netCleanup);

  const makeBody = (seq, extra = {}) => JSON.stringify({ seq, pad: 'z'.repeat(40000), ...extra });
  const completionOrder = [];
  const p1 = mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(1) }).then(async (r) => {
    completionOrder.push(1);
    return r.json();
  });
  await new Promise((r) => setTimeout(r, 25));

  const p2 = mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(2) }).then(async (r) => {
    completionOrder.push(2);
    return r.json();
  });
  const p3 = mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(3) }).then(async (r) => {
    completionOrder.push(3);
    return r.json();
  });
  const p4 = mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(4) }).then(async (r) => {
    completionOrder.push(4);
    return r.json();
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(completionOrder, [], 'Queued saves must NEVER resolve prematurely with fake 200 OK');

  releaseFirstFlight();
  const [res1, res2, res3, res4] = await Promise.all([p1, p2, p3, p4]);
  assert.equal(res1.savedSeq, 1);
  assert.equal(res2.savedSeq, 4);
  assert.equal(res3.savedSeq, 4);
  assert.equal(res4.savedSeq, 4);
  assert.equal(completionOrder[0], 1, 'Flight 1 must complete BEFORE batch 2..4 resolves');
  assert.deepEqual(serverReceived.map((x) => x.seq), [1, 4], 'Intermediate seq 2 & 3 coalesced into single write seq=4');
  assert.ok(serverReceived.every((x) => x.gzipped), 'Payloads >16KB were gzipped');

  const p4Dup = await mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(4) });
  assert.equal(p4Dup.status, 200);
  assert.equal(serverReceived.length, 2, 'Idle identical payload deduplicated');

  const p204 = await mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(5, { nullBody204: true }) });
  assert.equal(p204.status, 204);

  const pFail = await mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(6, { failStatus: 500 }) });
  assert.equal(pFail.status, 500);

  const wrappedByUs = mockHost.fetch;
  let outerCalled = 0;
  mockHost.fetch = async (...args) => {
    outerCalled += 1;
    return wrappedByUs(...args);
  };
  netCleanup.runAll();
  assert.notEqual(mockHost.fetch, wrappedByUs, 'Outer extension wrapper preserved intact');
  await mockHost.fetch('/api/settings/save', { method: 'POST', body: makeBody(7) });
  assert.equal(outerCalled, 1);

  // 5. Singleton MessageFormatter dispatcher (0 hook stacking across 20 cycles)
  const registeredHooks = [];
  const fakeFormatter = {
    stage: { AFTER_MARKDOWN: 'afterMarkdown' },
    order: { LATE: 90 },
    addHook(fn, opts) {
      registeredHooks.push({ fn, opts });
    },
  };
  for (let cycle = 0; cycle < 20; cycle++) {
    const detach = bindSingletonMessageFormatterHook(fakeFormatter, (mes) => mes.replace(/<style><\/style>/g, ''));
    assert.equal(registeredHooks[0].fn('hi<style></style>', {}), 'hi');
    detach();
    assert.equal(registeredHooks[0].fn('hi<style></style>', {}), 'hi<style></style>');
  }
  assert.equal(registeredHooks.length, 1, 'MessageFormatter.addHook registered strictly ONCE across 20 enable/disable cycles');

  // 6. Strict BaiBaoKu probe validator & lazyLoadCharacters telemetry
  assert.equal((await verifyBaiBaoKuResponse(new Response('Unauthorized', { status: 401 }))).online, false);
  assert.equal((await verifyBaiBaoKuResponse(new Response('Method Not Allowed', { status: 405 }))).online, false);
  assert.equal(
    (await verifyBaiBaoKuResponse(new Response('<html>ok</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }))).online,
    false
  );
  const okBbk = await verifyBaiBaoKuResponse(
    new Response(JSON.stringify({ ok: true, version: '0.7.5' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  );
  assert.deepEqual(okBbk, { online: true, version: '0.7.5' });

  const mockDiagBridge = new DualEndCompatBridge(() => ({
    powerUserSettings: { chat_truncation: 20 },
    characters: [{ name: 'Active' }, { name: 'Bg1', shallow: true }, { name: 'Bg2', shallow: true }],
    extensionSettings: { tavern_helper: { render: { depth: 4 } } },
  }));
  const wInfo = mockDiagBridge.measureSettingsWeight();
  assert.equal(wInfo.lazyLoadActive, true);
  assert.equal(wInfo.shallowCharacterCount, 2);
  assert.equal(wInfo.chatTruncation, 20);
  assert.equal(wInfo.thRenderDepth, 4);

  // 7. Circular-safe JSON byte estimator & O(N) 5,000-entry Worldbook indexing
  const cyc = { name: 'test', arr: [1, 2, 3] };
  cyc.self = cyc;
  assert.ok(estimateJsonBytes(cyc) > 20);
  assert.equal(formatBytes(1536), '1.5 KB');

  const syntheticEntries = {};
  for (let i = 0; i < 5000; i++) {
    const worldTag = `W0${(i % 4) + 1}_测试界`;
    syntheticEntries[String(i)] = {
      uid: i,
      comment: `${worldTag}/人物_${i}`,
      key: [`角色${i}`, `别名${i}`],
      keysecondary: [],
      content: '设定正文'.repeat(20),
      constant: i % 10 === 0,
      disable: i >= 1200,
      order: 100 + (i % 50),
    };
  }
  const t0 = performance.now();
  const indexed = indexWorldEntriesFast(syntheticEntries);
  const elapsedMs = performance.now() - t0;
  assert.equal(indexed.length, 5000);
  assert.equal(extractEntryGroupPrefix('[系统]EJS控制器'), '系统');
  assert.equal(extractEntryGroupPrefix('W03_房东偶像/夏安歌'), 'W03_房东偶像');
  assert.ok(elapsedMs < 150, `Expected fast O(N) indexing, took ${elapsedMs.toFixed(1)}ms`);

  // 8. Settings validation, default-off quickbar, i18n, CSS & EventEmitter lifecycle
  assert.equal(DEFAULT_SETTINGS.enableMobileQuickBar, false, 'Mobile quickbar must default to false on desktop');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const localeObj = JSON.parse(fs.readFileSync(path.join(repoRoot, 'locales', 'zh-cn.json'), 'utf8'));
  assert.ok(!('zh-cn' in localeObj), 'locales/zh-cn.json must be a flat Record<string, string> for addLocaleData');
  assert.ok(Object.values(localeObj).every((v) => typeof v === 'string' && v.length > 0));

  const cssText = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
  for (const requiredSel of [
    'body.st-deo-gpu-lite #chat',
    'body.st-deo-gpu-lite #top-bar',
    'body.st-deo-gpu-lite #options',
    'body.st-deo-gpu-lite #extensionsMenu',
    'body.st-deo-gpu-lite #shadow_popup',
    'body.st-deo-gpu-lite #character_popup',
    'body.st-deo-gpu-lite .drawer-content',
    'body.st-deo-gpu-lite .draggable',
    'body.st-deo-gpu-lite .info-block',
    '.mes_reasoning_details',
    '.st-deo-preset-status',
    '.st-deo-btn-primary',
  ]) {
    assert.ok(cssText.includes(requiredSel), `Missing required CSS selector in style.css: ${requiredSel}`);
  }

  assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  const mockSettingsCtx = {
    extensionSettings: {
      [EXTENSION_NAMESPACE]: {
        customUserKey: 42,
        keepHotFloors: 999,
        fastChatTruncation: 2,
        fastThRenderDepth: 999,
        hostPresetBackup: { chatTruncation: 100, thRenderDepth: 0 },
      },
    },
  };
  const merged = ensureSettings(mockSettingsCtx);
  assert.equal(merged.customUserKey, 42, 'ensureSettings must preserve unknown user keys');
  assert.equal(merged.keepHotFloors, 20);
  assert.equal(merged.fastChatTruncation, 5);
  assert.equal(merged.fastThRenderDepth, 30);
  assert.deepEqual(merged.hostPresetBackup, { chatTruncation: 100, thRenderDepth: 0 });

  const exportedCfg = pickExportableSettings(merged);
  assert.equal('hostPresetBackup' in exportedCfg, false, 'Exported profile JSON must never leak machine-local hostPresetBackup');
  assert.equal('customUserKey' in exportedCfg, false);

  const imported = applyValidatedSettings(
    { keepHotFloors: -10, gzipMinKb: 999999, autoFoldOlderThan: 99999, fastChatTruncation: 500, fastThRenderDepth: 0, enabled: false },
    { ...merged }
  );
  assert.equal(imported.keepHotFloors, 2);
  assert.equal(imported.gzipMinKb, 4096);
  assert.equal(imported.autoFoldOlderThan, 500);
  assert.equal(imported.fastChatTruncation, 200);
  assert.equal(imported.fastThRenderDepth, 1);
  assert.equal(imported.enabled, false);

  assert.equal(normalizeNumericSetting(null, NUMERIC_BOUNDS.gzipMinKb), 128);
  assert.equal(normalizeNumericSetting('', NUMERIC_BOUNDS.keepHotFloors), 4);
  assert.equal(normalizeNumericSetting(false, NUMERIC_BOUNDS.fastChatTruncation), 20);

  // 9. v1.2.0 FastLoadGovernor suite (P1-1 SETTINGS_UPDATED persistence & timeout listener cleanup; P2-1 cleanExtension rollback; Map detached image pruning; P1-2 scroll-back anti-cascade)
  const settingsListeners = [];
  let debouncedSaveCalls = 0;
  let autoEmitSave = true;
  const presetDom = {
    elements: {
      chat_truncation: { value: '100' },
      chat_truncation_counter: { value: '100' },
    },
    getElementById(id) {
      return this.elements[id] || null;
    },
  };
  const presetCtx = {
    powerUserSettings: { chat_truncation: 100 },
    extensionSettings: {
      tavern_helper: { render: { depth: 0 } },
      [EXTENSION_NAMESPACE]: { ...DEFAULT_SETTINGS, fastChatTruncation: 20, fastThRenderDepth: 4 },
    },
    eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
    eventSource: {
      on(evt, fn) {
        if (evt === 'settings_updated') settingsListeners.push(fn);
      },
      removeListener(evt, fn) {
        if (evt === 'settings_updated') {
          const i = settingsListeners.indexOf(fn);
          if (i !== -1) settingsListeners.splice(i, 1);
        }
      },
    },
    saveSettingsDebounced() {
      debouncedSaveCalls += 1;
      if (autoEmitSave) {
        setTimeout(() => {
          for (const fn of [...settingsListeners]) fn();
        }, 15);
      }
    },
  };

  // P1-1a: Timeout branch must cleanly detach `.on()` listener (`0` leaked listeners) and report persisted=false
  autoEmitSave = false;
  const timeoutRes = await awaitSettingsPersisted(presetCtx, 30);
  assert.equal(timeoutRes.persisted, false);
  assert.equal(timeoutRes.reason, 'timeout');
  assert.equal(settingsListeners.length, 0, 'Timeout branch must remove SETTINGS_UPDATED listener cleanly');

  // P1-1b: Real persistence handshake + single-capture hostPresetBackup
  autoEmitSave = true;
  const gov = new FastLoadGovernor(
    () => presetCtx.extensionSettings[EXTENSION_NAMESPACE],
    () => presetCtx
  );
  const apply1 = await gov.applyFastLoadPreset({ timeoutMs: 500, doc: /** @type {any} */ (presetDom) });
  assert.equal(apply1.persisted, true);
  assert.equal(presetCtx.powerUserSettings.chat_truncation, 20);
  assert.equal(presetDom.elements.chat_truncation.value, '20');
  assert.equal(presetDom.elements.chat_truncation_counter.value, '20');
  assert.equal(presetCtx.extensionSettings.tavern_helper.render.depth, 4);
  assert.deepEqual(presetCtx.extensionSettings[EXTENSION_NAMESPACE].hostPresetBackup, {
    chatTruncation: 100,
    thRenderDepth: 0,
  });
  assert.equal(settingsListeners.length, 0);

  // Re-applying with different fastChatTruncation=15 MUST NOT clobber original 100/0 backup!
  presetCtx.extensionSettings[EXTENSION_NAMESPACE].fastChatTruncation = 15;
  const apply2 = await gov.applyFastLoadPreset({ timeoutMs: 500, doc: /** @type {any} */ (presetDom) });
  assert.equal(apply2.persisted, true);
  assert.equal(presetCtx.powerUserSettings.chat_truncation, 15);
  assert.deepEqual(
    presetCtx.extensionSettings[EXTENSION_NAMESPACE].hostPresetBackup,
    { chatTruncation: 100, thRenderDepth: 0 },
    'Second apply must preserve original pre-preset host snapshot'
  );

  // P2-1: `cleanExtension()` must restore `hostPresetBackup` BEFORE deleting `EXTENSION_NAMESPACE`!
  globalThis.SillyTavern = { getContext: () => presetCtx };
  await cleanExtension();
  assert.equal(presetCtx.powerUserSettings.chat_truncation, 100, 'cleanExtension must restore chat_truncation=100');
  assert.equal(presetCtx.extensionSettings.tavern_helper.render.depth, 0, 'cleanExtension must restore render.depth=0');
  assert.equal(EXTENSION_NAMESPACE in presetCtx.extensionSettings, false, 'cleanExtension must delete extension namespace after restore');
  assert.ok(debouncedSaveCalls >= 4);

  // Image attribute Map snapshot, detached node pruning & restoreAllImages
  const makeFakeImg = (initialAttrs = {}, connected = true) => {
    const attrs = new Map(Object.entries(initialAttrs));
    return {
      isConnected: connected,
      hasAttribute: (k) => attrs.has(k),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      closest: () => null,
    };
  };
  const msgTplImg = makeFakeImg({ decoding: 'sync' }, true);
  const inlineTplImg = makeFakeImg({}, true);
  const coldFloorImg = makeFakeImg({}, true);
  const thProtectedImg = { ...makeFakeImg({}, true), closest: (sel) => (sel === '.TH-render' ? {} : null) };
  const fakeDoc = {
    querySelector(sel) {
      if (sel === '#message_template .avatar img') return msgTplImg;
      if (sel === '#inline_avatar_template .avatar img') return inlineTplImg;
      return null;
    },
  };
  const imgGov = new FastLoadGovernor(
    () => ({ enabled: true, enableAsyncImageDecode: true }),
    () => ({})
  );
  imgGov.syncTemplateImages(/** @type {any} */ (fakeDoc));
  imgGov.optimizeColdFloorImages([
    /** @type {any} */ ({
      querySelectorAll: () => [coldFloorImg, thProtectedImg],
    }),
  ]);
  assert.equal(msgTplImg.getAttribute('decoding'), 'async');
  assert.equal(inlineTplImg.getAttribute('decoding'), 'async');
  assert.equal(inlineTplImg.getAttribute('loading'), 'lazy');
  assert.equal(coldFloorImg.getAttribute('loading'), 'lazy');
  assert.equal(thProtectedImg.getAttribute('loading'), null, 'Must never touch images inside .TH-render');
  assert.equal(imgGov.trackedImageCount, 3);

  // Simulate chat switch detaching coldFloorImg -> pruneDetachedImages must release it
  coldFloorImg.isConnected = false;
  assert.equal(imgGov.pruneDetachedImages(), 1);
  assert.equal(imgGov.trackedImageCount, 2);

  // Restore remaining connected template images back to exact original attributes
  imgGov.restoreAllImages();
  assert.equal(msgTplImg.getAttribute('decoding'), 'sync', 'Restored original decoding="sync"');
  assert.equal(inlineTplImg.hasAttribute('decoding'), false, 'Removed injected decoding');
  assert.equal(inlineTplImg.hasAttribute('loading'), false, 'Removed injected loading');
  assert.equal(imgGov.trackedImageCount, 0);

  // P1-2: Strict viewport & anti-cascade scroll-back guard checks
  const mockWin = { innerWidth: 1280, innerHeight: 800 };
  const clippedByTopBarBtn = {
    getBoundingClientRect: () => ({ top: -12, left: 20, bottom: 24, right: 220, width: 200, height: 36 }),
  };
  const visibleBtn = {
    getBoundingClientRect: () => ({ top: 42, left: 20, bottom: 78, right: 220, width: 200, height: 36 }),
  };
  assert.equal(
    isShowMoreStrictlyInViewport(/** @type {any} */ (clippedByTopBarBtn), mockWin),
    false,
    'Button clipped above top bar (rect.top < 0) must be rejected so showMoreMessages anchor is never skipped'
  );
  assert.equal(isShowMoreStrictlyInViewport(/** @type {any} */ (visibleBtn), mockWin), true);

  assert.equal(
    restoreHostPresetValuesInMemory({ powerUserSettings: { chat_truncation: 20 } }, {}),
    false,
    'restoreHostPresetValuesInMemory returns false when no backup exists'
  );

  // 10. SillyTavern custom EventEmitter (`lib/eventemitter.js:190` + `autoFireAfterEmit`) detach & pre-ready disable test
  const stListeners = [];
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {},
      eventTypes: { APP_READY: 'app_ready' },
      eventSource: {
        on(evt, fn) {
          if (evt === 'app_ready') stListeners.push(fn);
        },
        removeListener(evt, fn) {
          if (evt === 'app_ready') {
            const idx = stListeners.indexOf(fn);
            if (idx !== -1) stListeners.splice(idx, 1);
          }
        },
      },
    }),
  };
  activateExtension();
  assert.equal(stListeners.length, 1, 'APP_READY listener registered via .on()');
  disableExtension();
  assert.equal(stListeners.length, 0, 'disableExtension before APP_READY truly removes listener from EventEmitter');

  // Mid-await bootRuntime -> disableExtension race must leave zero global residue
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {},
      eventTypes: {},
      eventSource: { on() {}, removeListener() {} },
    }),
  };
  const bootPromise = bootRuntime();
  disableExtension();
  await bootPromise;
  assert.equal(globalThis.STDualEndBridge, undefined, 'disableExtension during bootRuntime await must leave zero globals');
  delete globalThis.SillyTavern;

  // 11. v1.3.0 SmartIframeAccelerator suite (P0 full local jQuery blob, nested </head> preservation, base64 scrub, P2 fa-regular & stack-safe prototype restore & [src] guard)
  const makeJsrMessageSrcdoc = (innerBody) => `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*,*::before,*::after{box-sizing:border-box;}</style>
<link rel="stylesheet" href="https://testingcf.jsdelivr.net/npm/@fortawesome/fontawesome-free/css/all.min.css" />
<script src="/scripts/extensions/third-party/JS-Slash-Runner/lib/tailwindcss.min.js"></script>
<script src="https://testingcf.jsdelivr.net/npm/jquery/dist/jquery.min.js"></script>
<script src="https://testingcf.jsdelivr.net/npm/jquery-ui/dist/jquery-ui.min.js"></script>
<link rel="stylesheet" href="https://testingcf.jsdelivr.net/npm/jquery-ui/themes/base/theme.min.css" />
<script src="https://testingcf.jsdelivr.net/npm/jquery-ui-touch-punch"></script>
<script src="https://testingcf.jsdelivr.net/npm/vue/dist/vue.runtime.global.prod.min.js"></script>
<script src="https://testingcf.jsdelivr.net/npm/vue-router/dist/vue-router.global.prod.min.js"></script>
<script src="blob:http://127.0.0.1:8000/predefine-1"></script>
<script src="https://testingcf.jsdelivr.net/gh/N0VI028/JS-Slash-Runner/src/iframe/node_modules/log.js"></script>
<script src="blob:http://127.0.0.1:8000/adjust-viewport-1"></script>
<script src="blob:http://127.0.0.1:8000/adjust-height-1"></script>
</head>
<body>
${innerBody}
</body>
</html>`;

  // 11a. Nested `<!doctype html><html><head>...</head>` + giant base64 image containing random "Vue" & "p-2" substrings
  const nestedVanillaStatusHtml = `<!doctype html><html lang="zh-CN"><head><style>.panel{color:#fff}</style></head><body><img src="data:image/png;base64,sVue99p-2XmxlonUfK3urJgEf7OetcJdW91pc0"/><div id="f-gongfa-rank" class="panel">状态栏</div><script>window.parent.postMessage('ok','*');</script></body></html>`;
  const rawStatusSrcdoc = makeJsrMessageSrcdoc(nestedVanillaStatusHtml);
  assert.equal(isTavernHelperMessageSrcdoc(rawStatusSrcdoc), true);

  const featsVanilla = analyzeMessageBodyFeatures(nestedVanillaStatusHtml);
  assert.equal(featsVanilla.needsTailwind, false, 'Base64 gibberish must not trigger Tailwind');
  assert.equal(featsVanilla.needsVue, false, 'Base64 gibberish must not trigger Vue');
  assert.equal(featsVanilla.needsFontAwesome, false, 'id="f-gongfa-rank" must not trigger FontAwesome');
  assert.equal(featsVanilla.needsJqueryUi, false);

  const mockAssets = {
    jqueryReplacementUrl: 'blob:http://127.0.0.1:8000/local-jquery-full',
    logBlobUrl: 'blob:http://127.0.0.1:8000/local-th-log',
    jqueryUiUrl: 'http://127.0.0.1:8000/sub/lib/jquery-ui.min.js',
    jqueryUiCssUrl: 'http://127.0.0.1:8000/sub/css/jquery-ui.min.css',
    touchPunchUrl: 'http://127.0.0.1:8000/sub/lib/jquery.ui.touch-punch.min.js',
    fontAwesomeCssUrls: [
      'http://127.0.0.1:8000/sub/css/fontawesome.min.css',
      'http://127.0.0.1:8000/sub/css/solid.min.css',
      'http://127.0.0.1:8000/sub/css/brands.min.css',
    ],
    hasCompleteLocalFa: true,
  };

  const txVanilla = transformTavernHelperMessageSrcdoc(rawStatusSrcdoc, mockAssets);
  assert.equal(txVanilla.changed, true);
  assert.equal(txVanilla.strippedTailwind, true);
  assert.equal(txVanilla.cdnRemovedCount, 8, 'All 8 testingcf.jsdelivr.net tags removed or localized to blob:');
  assert.equal(txVanilla.html.includes('testingcf.jsdelivr.net'), false, 'ZERO cross-border CDN URLs remain');
  assert.equal(txVanilla.html.includes('tailwindcss.min.js'), false, '254KB Tailwind JIT compiler stripped');
  assert.equal(txVanilla.html.includes('blob:http://127.0.0.1:8000/local-jquery-full'), true, '[P0] Full real jQuery blob injected for adjust_viewport.js $.css()');
  assert.equal(txVanilla.html.includes('blob:http://127.0.0.1:8000/local-th-log'), true);
  assert.equal(txVanilla.html.includes(nestedVanillaStatusHtml), true, 'Nested user <head>/<body> preserved byte-for-byte');

  // 11b. `[P2]` FontAwesome solid-only localizes to ST 3-pack, while `fa-regular` / `far` preserves CDN `all.min.css`!
  const txFaSolid = transformTavernHelperMessageSrcdoc(
    makeJsrMessageSrcdoc('<style>.x{}</style><i class="fa-solid fa-star"></i>'),
    mockAssets
  );
  assert.equal(txFaSolid.html.includes('http://127.0.0.1:8000/sub/css/solid.min.css'), true);
  assert.equal(txFaSolid.html.includes('testingcf.jsdelivr.net'), false);

  const txFaRegular = transformTavernHelperMessageSrcdoc(
    makeJsrMessageSrcdoc('<style>.x{}</style><i class="fa-regular fa-bell"></i>'),
    mockAssets
  );
  assert.equal(
    txFaRegular.html.includes('testingcf.jsdelivr.net/npm/@fortawesome/fontawesome-free/css/all.min.css'),
    true,
    '[P2] fa-regular must preserve full CDN all.min.css because host lacks regular.min.css'
  );

  // 11c. Card using Tailwind + Vue + jQuery-UI keeps Tailwind & Vue and localizes jQuery-UI
  const txRich = transformTavernHelperMessageSrcdoc(
    makeJsrMessageSrcdoc('<div id="app" class="flex flex-col items-center px-4 rounded-xl" v-if="ready"></div><script>Vue.createApp({});$("#x").draggable();</script>'),
    mockAssets
  );
  assert.equal(txRich.strippedTailwind, false, 'Real Tailwind classes keep tailwindcss.min.js');
  assert.equal(txRich.html.includes('vue.runtime.global.prod.min.js'), true, 'Real Vue app keeps Vue runtime');
  assert.equal(txRich.html.includes('http://127.0.0.1:8000/sub/lib/jquery-ui.min.js'), true, 'jQuery-UI localized to host subpath');

  // 11d. Background `TH-script--*` module iframe (lacks tailwindcss.min.js) is NEVER touched
  const bgScriptHtml = `<!DOCTYPE html><html><head><script src="https://testingcf.jsdelivr.net/npm/vue/dist/vue.runtime.global.prod.min.js"></script><script src="https://testingcf.jsdelivr.net/gh/N0VI028/JS-Slash-Runner/src/iframe/node_modules/log.js"></script></head><body><script type="module">console.log(1)</script></body></html>`;
  assert.equal(isTavernHelperMessageSrcdoc(bgScriptHtml), false);
  assert.equal(transformTavernHelperMessageSrcdoc(bgScriptHtml, mockAssets).changed, false);

  // 11e. `discoverLocalHostAssets`, `[src]` guard, and stack-safe `HTMLIFrameElement.prototype` teardown
  const mockParentDoc = {
    querySelectorAll(sel) {
      if (sel === 'script[src]') {
        return [
          { src: 'https://cloud.example.com/st/lib/jquery-3.5.1.min.js' },
          { src: 'https://cloud.example.com/st/lib/jquery-ui.min.js' },
          { src: 'https://cloud.example.com/st/lib/jquery.ui.touch-punch.min.js' },
        ];
      }
      if (sel === 'link[rel="stylesheet"][href]') {
        return [
          { href: 'https://cloud.example.com/st/css/fontawesome.min.css' },
          { href: 'https://cloud.example.com/st/css/solid.min.css' },
          { href: 'https://cloud.example.com/st/css/brands.min.css' },
          { href: 'https://cloud.example.com/st/css/jquery-ui.min.css' },
        ];
      }
      return [];
    },
  };
  const disc = discoverLocalHostAssets(/** @type {any} */ (mockParentDoc));
  assert.equal(disc.jqueryUrl, 'https://cloud.example.com/st/lib/jquery-3.5.1.min.js');
  assert.equal(disc.hasCompleteLocalFa, true);

  let storedSrcdoc = '';
  const fakeIframeProto = {
    setAttribute(name, value) {
      if (name === 'srcdoc') storedSrcdoc = value;
    },
  };
  Object.defineProperty(fakeIframeProto, 'srcdoc', {
    configurable: true,
    enumerable: true,
    get() {
      return this._val || '';
    },
    set(v) {
      this._val = v;
      storedSrcdoc = v;
    },
  });

  const createdBlobs = [];
  const fakeUrlApi = {
    createObjectURL() {
      const u = `blob:mock/${createdBlobs.length + 1}`;
      createdBlobs.push(u);
      return u;
    },
    revokeObjectURL() {},
  };

  const ifrAccel = new SmartIframeAccelerator(
    () => ({ enabled: true, enableIframeAccelerator: true }),
    {
      iframeProto: fakeIframeProto,
      doc: /** @type {any} */ (mockParentDoc),
      fetchFn: async () => new Response('/* fake full jquery */' + 'x'.repeat(1500), { status: 200 }),
      urlApi: /** @type {any} */ (fakeUrlApi),
    }
  );
  const ifrCleanup = new CleanupRegistry();
  ifrAccel.install(ifrCleanup);
  await new Promise((r) => setTimeout(r, 15));

  // Normal message iframe transforms cleanly
  const msgIframe = Object.create(fakeIframeProto);
  msgIframe.hasAttribute = () => false;
  msgIframe.srcdoc = rawStatusSrcdoc;
  assert.equal(storedSrcdoc.includes('testingcf.jsdelivr.net'), false);
  assert.equal(ifrAccel.stats.acceleratedFrames, 1);

  // `[P2]` Iframe with `[src]` (`use_blob_url` active) is skipped untouched
  const blobSrcIframe = Object.create(fakeIframeProto);
  blobSrcIframe.hasAttribute = (k) => k === 'src';
  blobSrcIframe.srcdoc = rawStatusSrcdoc;
  assert.equal(storedSrcdoc.includes('testingcf.jsdelivr.net'), true, 'Iframe with [src] must not be rewritten');

  // Outer extension wrapping `srcdoc` setter after us must survive `uninstall()` via `_active = false` bypass
  const descAfterUs = Object.getOwnPropertyDescriptor(fakeIframeProto, 'srcdoc');
  let outerSetterCalls = 0;
  Object.defineProperty(fakeIframeProto, 'srcdoc', {
    configurable: true,
    enumerable: true,
    get: descAfterUs.get,
    set(v) {
      outerSetterCalls += 1;
      return descAfterUs.set.call(this, v);
    },
  });
  ifrCleanup.runAll();
  msgIframe.srcdoc = rawStatusSrcdoc;
  assert.equal(outerSetterCalls, 1, 'Outer srcdoc wrapper preserved intact on teardown');
  assert.equal(storedSrcdoc, rawStatusSrcdoc, 'Teardown bypassed transformation cleanly');

  // 12. v1.3.0 CardClickPrefetcher & Read Single-Flight / Top-of-Fetch Write Invalidation suite (`[P1-2]`)
  // 12a. Normalized `buildReadCacheSpec` strips `ch_name` & `.jsonl` (`DOMPurify.sanitize` resilience)
  const specA = buildReadCacheSpec(
    '/api/chats/get',
    JSON.stringify({ ch_name: '<b>RawName</b>', file_name: 'chat1.jsonl', avatar_url: 'hero.png' })
  );
  const specB = buildReadCacheSpec(
    '/api/chats/get',
    JSON.stringify({ ch_name: 'RawName', file_name: 'chat1', avatar_url: 'hero.png' })
  );
  assert.equal(specA.key, specB.key, 'chats/get cache key must be immune to DOMPurify ch_name sanitization and .jsonl suffix');

  // 12b. Top-of-fetch write invalidation across `FormData` (`/api/characters/edit`), `Uint8Array` (`/api/chats/save`),
  //      `invalidationEpoch` mid-flight discard, `/api/worldinfo/get` Single-Flight, mouse-only guards & mobile waterfall collapse
  const readHitsOnServer = { char: 0, chat: 0, wi: 0, editFormData: 0, saveBinary: 0 };
  let releaseWiFlight = null;
  const wiGate = new Promise((r) => {
    releaseWiFlight = r;
  });

  const prefetchMockHost = {
    fetch: async (input, init) => {
      const u = typeof input === 'string' ? input : input.url;
      if (u === '/api/characters/edit') {
        readHitsOnServer.editFormData += 1;
        return new Response('{}', { status: 200 });
      }
      if (u === '/api/chats/save') {
        readHitsOnServer.saveBinary += 1;
        return new Response('{}', { status: 200 });
      }
      if (u === '/api/characters/get') {
        readHitsOnServer.char += 1;
        return new Response(JSON.stringify({ name: '斗破苍穹', avatar: 'dp.png', chat: 'dp-chat-1', shallow: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === '/api/chats/get') {
        readHitsOnServer.chat += 1;
        return new Response(JSON.stringify([{ chat_metadata: {} }, { mes: 'hello' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === '/api/worldinfo/get') {
        readHitsOnServer.wi += 1;
        await wiGate;
        return new Response(JSON.stringify({ entries: { 0: { uid: 0, content: 'ok' } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    },
  };

  const readOpt = new NetworkSaveOptimizer(
    () => ({ enabled: true, enableCardPrefetch: true, enableNetworkGzip: false, enableSettingsDedupe: false }),
    () => prefetchMockHost
  );
  const readCleanup = new CleanupRegistry();
  readOpt.install(readCleanup);

  const mockCharacters = [
    {
      name: '斗破苍穹',
      avatar: 'dp.png',
      chat: 'dp-chat-1',
      shallow: true,
      date_last_chat: 100,
      data: { extensions: { world: '斗破苍穹' } },
    },
    {
      name: '空聊天新卡',
      avatar: 'fresh.png',
      chat: '',
      shallow: true,
      date_last_chat: 0,
      data: { extensions: { world: '已删世界书' } },
    },
  ];

  const domHandlers = new Map();
  const mockPrefetchDoc = {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      domHandlers.set(type, fn);
    },
    removeEventListener(type) {
      domHandlers.delete(type);
    },
  };

  const prefetcher = new CardClickPrefetcher(
    () => ({ enabled: true, enableCardPrefetch: true }),
    () => ({
      characters: mockCharacters,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 't1' }),
      getWorldInfoNames: () => ['斗破苍穹'],
      loadWorldInfo: (name) =>
        prefetchMockHost.fetch('/api/worldinfo/get', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        }),
    }),
    readOpt
  );
  prefetcher.install({ eventSource: null, eventTypes: {} }, readCleanup, /** @type {any} */ (mockPrefetchDoc));

  const makeCardTileTarget = (chid) => ({
    closest(sel) {
      if (sel === '.character_select[data-chid]') {
        return {
          getAttribute: (attr) => (attr === 'data-chid' ? String(chid) : null),
          contains: () => false,
        };
      }
      return null;
    },
  });

  // `[P1-2]` Touch `pointerdown` (mobile scrolling) and right-click (`button: 2`) MUST trigger ZERO prefetches!
  domHandlers.get('pointerdown')({ pointerType: 'touch', button: 0, target: makeCardTileTarget(0) });
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 2, target: makeCardTileTarget(0) });
  assert.equal(readHitsOnServer.char, 0, 'Touch scroll & right-click must trigger 0 prefetches');

  // Empty-chat card (`fresh.png`, `chat: ''`, deleted worldbook `已删世界书`) skips `/api/chats/get` AND deleted worldbook!
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 0, target: makeCardTileTarget(1) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readHitsOnServer.char, 1, 'Prefetched fresh.png character data');
  assert.equal(readHitsOnServer.chat, 0, 'Empty ch.chat must NOT prefetch /api/chats/get');
  assert.equal(readHitsOnServer.wi, 0, 'Deleted worldbook not in getWorldInfoNames() must be skipped');

  // FormData POST to `/api/characters/edit` MUST invalidate cached `fresh.png` at top of `wrappedFetch`!
  const fakeFormData = typeof FormData !== 'undefined' ? new FormData() : { nonStringFormData: true };
  await prefetchMockHost.fetch('/api/characters/edit', { method: 'POST', body: /** @type {any} */ (fakeFormData) });
  assert.equal(readHitsOnServer.editFormData, 1);
  await prefetchMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: 'fresh.png' }),
  });
  assert.equal(readHitsOnServer.char, 2, 'FormData /api/characters/edit invalidated stale character cache');

  // Mobile tap / programmatic `selectCharacterById` waterfall collapse:
  // Real `POST /api/characters/get` on `dp.png` automatically parallel-fires `chats/get` + `worldinfo/get`!
  const charResPromise = prefetchMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: 'dp.png' }),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readHitsOnServer.chat, 1, 'Stage 2 chats/get launched in parallel while Stage 1 characters/get ran');
  assert.equal(readHitsOnServer.wi, 1, 'Stage 3 worldinfo/get launched in parallel while Stage 1 characters/get ran');

  // Concurrent `loadWorldInfo('斗破苍穹')` before `wiGate` releases joins Single-Flight (`readHitsOnServer.wi` stays 1)!
  const secondWiCaller = prefetchMockHost.fetch('/api/worldinfo/get', {
    method: 'POST',
    body: JSON.stringify({ name: '斗破苍穹' }),
  });
  releaseWiFlight();
  const [charRes, wiRes2] = await Promise.all([charResPromise, secondWiCaller]);
  assert.equal((await charRes.json()).avatar, 'dp.png');
  assert.equal((await wiRes2.json()).entries['0'].content, 'ok');
  assert.equal(readHitsOnServer.wi, 1, 'Concurrent worldinfo/get shared Single-Flight without duplicate 2MB download');

  // Subsequent `getChat()` consumes prefetched `chats/get` once (even with sanitized `ch_name`), and binary `chats/save` invalidates any future cache
  const chatHitRes = await prefetchMockHost.fetch('/api/chats/get', {
    method: 'POST',
    body: JSON.stringify({ ch_name: '斗破苍穹_sanitized', file_name: 'dp-chat-1', avatar_url: 'dp.png' }),
  });
  assert.equal((await chatHitRes.json())[1].mes, 'hello');
  assert.equal(readHitsOnServer.chat, 1, 'Served from parallel prefetch cache (0 extra round-trip)');
  assert.ok(readOpt.stats.prefetchHits >= 2);

  // Consume-once proof: a second `/api/chats/get` hits server fresh
  await prefetchMockHost.fetch('/api/chats/get', {
    method: 'POST',
    body: JSON.stringify({ ch_name: '斗破苍穹', file_name: 'dp-chat-1', avatar_url: 'dp.png' }),
  });
  assert.equal(readHitsOnServer.chat, 2, 'Consume-once read cache never serves stale chat on subsequent reads');

  // Hot-floor image `decoding="async"` without `loading="lazy"` + lossless `restoreAllImages`
  const hotFloorImg = makeFakeImg({}, true);
  imgGov.optimizeHotFloorImages([/** @type {any} */ ({ querySelectorAll: () => [hotFloorImg] })]);
  assert.equal(hotFloorImg.getAttribute('decoding'), 'async');
  assert.equal(hotFloorImg.hasAttribute('loading'), false, 'Hot visible floor images must NOT set loading="lazy"');
  imgGov.restoreAllImages();
  assert.equal(hotFloorImg.hasAttribute('decoding'), false);

  readCleanup.runAll();

  console.log(`ALL_V1_3_TESTS_PASSED (12 suites | 5000 lorebook entries in ${elapsedMs.toFixed(2)}ms | gzip ${gz.rawBytes}B -> ${gz.gzipBytes}B)`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
