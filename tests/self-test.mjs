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
  isHostGenerating,
  isShowMoreStrictlyInViewport,
  normalizeStreamingFpsStep5,
  restoreHostPresetValuesInMemory,
} from '../src/fast-load-governor.js';
import {
  NetworkSaveOptimizer,
  buildReadCacheSpec,
  fastFingerprint,
  gzipStringNative,
} from '../src/network-optimizer.js';
import { CardClickPrefetcher } from '../src/card-prefetcher.js';
import { ChatDomVirtualizer } from '../src/dom-virtualizer.js';
import { StreamAndGpuStabilizer, bindSingletonMessageFormatterHook } from '../src/stream-gpu-stabilizer.js';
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

  // 5. Singleton MessageFormatter dispatcher (0 hook stacking across 20 cycles) & `quiet` generation skip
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

  const streamStab = new StreamAndGpuStabilizer(() => ({ enabled: true, enableStreamStabilizer: true }));
  streamStab._onStreamStart('quiet', false);
  assert.equal(streamStab._skipCurrentGen, true, 'Background quiet summary generations must never lock last_mes min-height');
  streamStab._onStreamStart('impersonate', false);
  assert.equal(streamStab._skipCurrentGen, true);
  streamStab._onStreamStart('normal', false);
  assert.equal(streamStab._skipCurrentGen, false);
  streamStab._onStreamEnd();

  // 6. Strict BaiBaoKu probe validator & lazyLoadCharacters + streamingFps telemetry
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
    powerUserSettings: { chat_truncation: 10, streaming_fps: 15 },
    characters: [{ name: 'Active' }, { name: 'Bg1', shallow: true }, { name: 'Bg2', shallow: true }],
    extensionSettings: { tavern_helper: { render: { depth: 4 } } },
  }));
  const wInfo = mockDiagBridge.measureSettingsWeight();
  assert.equal(wInfo.lazyLoadActive, true);
  assert.equal(wInfo.shallowCharacterCount, 2);
  assert.equal(wInfo.chatTruncation, 10);
  assert.equal(wInfo.streamingFps, 15);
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

  // 8. Pure Host Architecture Verification: zero `iframe-accelerator.js`, legacy key tolerance, step=5 bounds
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(
    fs.existsSync(path.join(repoRoot, 'src', 'iframe-accelerator.js')),
    false,
    'v1.4.0 must completely retire plugin-coupled src/iframe-accelerator.js'
  );
  assert.equal('enableIframeAccelerator' in DEFAULT_SETTINGS, false);
  assert.equal(DEFAULT_SETTINGS.enableMobileQuickBar, false, 'Mobile quickbar must default to false on desktop');
  assert.equal(DEFAULT_SETTINGS.fastStreamingFps, 15);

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
        enableIframeAccelerator: true, // Legacy v1.3.0 saved key
        keepHotFloors: 999,
        fastChatTruncation: 2,
        fastStreamingFps: 17, // Must snap to step=5 -> 15!
        fastThRenderDepth: 999,
        hostPresetBackup: { chatTruncation: 100, thRenderDepth: 0 },
      },
    },
  };
  const merged = ensureSettings(mockSettingsCtx);
  assert.equal(merged.customUserKey, 42, 'ensureSettings must preserve unknown user keys');
  assert.equal(merged.keepHotFloors, 20);
  assert.equal(merged.fastChatTruncation, 5);
  assert.equal(merged.fastStreamingFps, 15, '[P2] fastStreamingFps=17 must snap to step=5 (15)');
  assert.equal(merged.fastThRenderDepth, 30);
  assert.deepEqual(merged.hostPresetBackup, { chatTruncation: 100, thRenderDepth: 0 });

  const exportedCfg = pickExportableSettings(merged);
  assert.equal('hostPresetBackup' in exportedCfg, false, 'Exported profile JSON must never leak machine-local hostPresetBackup');
  assert.equal('enableIframeAccelerator' in exportedCfg, false, 'Exported profile JSON must omit retired v1.3 key');
  assert.equal('customUserKey' in exportedCfg, false);

  const imported = applyValidatedSettings(
    {
      keepHotFloors: -10,
      gzipMinKb: 999999,
      autoFoldOlderThan: 99999,
      fastChatTruncation: 500,
      fastStreamingFps: 23, // Snaps to 25
      fastThRenderDepth: 0,
      enableIframeAccelerator: true,
      enabled: false,
    },
    { ...merged }
  );
  assert.equal(imported.keepHotFloors, 2);
  assert.equal(imported.gzipMinKb, 4096);
  assert.equal(imported.autoFoldOlderThan, 500);
  assert.equal(imported.fastChatTruncation, 200);
  assert.equal(imported.fastStreamingFps, 25, '[P2] Imported fastStreamingFps=23 must snap to step=5 (25)');
  assert.equal(imported.fastThRenderDepth, 1);
  assert.equal(imported.enabled, false);

  assert.equal(normalizeNumericSetting(null, NUMERIC_BOUNDS.gzipMinKb), 128);
  assert.equal(normalizeNumericSetting('', NUMERIC_BOUNDS.keepHotFloors), 4);
  assert.equal(normalizeNumericSetting(false, NUMERIC_BOUNDS.fastChatTruncation), 20);
  assert.equal(normalizeNumericSetting(18, NUMERIC_BOUNDS.fastStreamingFps), 20);
  assert.equal(normalizeStreamingFpsStep5(2, 15), 5);
  assert.equal(normalizeStreamingFpsStep5(104, 15), 100);

  // 9. v1.4.0 FastLoadGovernor suite: incremental v1.2/v1.3 `hostPresetBackup` migration + `streaming_fps` DOM sync + `cleanExtension()` rollback
  const settingsListeners = [];
  let debouncedSaveCalls = 0;
  let autoEmitSave = true;
  const presetDom = {
    elements: {
      chat_truncation: { value: '20' },
      chat_truncation_counter: { value: '20' },
      streaming_fps: { value: '30' },
      streaming_fps_counter: { value: '30' },
    },
    getElementById(id) {
      return this.elements[id] || null;
    },
  };
  // Simulate a user upgrading from v1.2/v1.3 who ALREADY has `{ chatTruncation: 100, thRenderDepth: 0 }` (no `streamingFps` yet!)
  const presetCtx = {
    powerUserSettings: { chat_truncation: 20, streaming_fps: 30 },
    extensionSettings: {
      tavern_helper: { render: { depth: 4 } },
      [EXTENSION_NAMESPACE]: {
        ...DEFAULT_SETTINGS,
        fastChatTruncation: 15,
        fastStreamingFps: 15,
        fastThRenderDepth: 4,
        hostPresetBackup: { chatTruncation: 100, thRenderDepth: 0 },
      },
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

  autoEmitSave = false;
  const timeoutRes = await awaitSettingsPersisted(presetCtx, 30);
  assert.equal(timeoutRes.persisted, false);
  assert.equal(timeoutRes.reason, 'timeout');
  assert.equal(settingsListeners.length, 0, 'Timeout branch must remove SETTINGS_UPDATED listener cleanly');

  autoEmitSave = true;
  const gov = new FastLoadGovernor(
    () => presetCtx.extensionSettings[EXTENSION_NAMESPACE],
    () => presetCtx
  );
  const applyUpgraded = await gov.applyFastLoadPreset({ timeoutMs: 500, doc: /** @type {any} */ (presetDom) });
  assert.equal(applyUpgraded.persisted, true);
  assert.equal(presetCtx.powerUserSettings.chat_truncation, 15);
  assert.equal(presetCtx.powerUserSettings.streaming_fps, 15);
  assert.equal(presetDom.elements.streaming_fps.value, '15');
  assert.equal(presetDom.elements.streaming_fps_counter.value, '15');
  assert.deepEqual(
    presetCtx.extensionSettings[EXTENSION_NAMESPACE].hostPresetBackup,
    { chatTruncation: 100, thRenderDepth: 0, streamingFps: 30 },
    'Field-level incremental backup preserved original 100/0 while backfilling streamingFps=30!'
  );

  // `cleanExtension()` must restore ALL THREE (`chat_truncation=100`, `streaming_fps=30`, `render.depth=0`)!
  globalThis.SillyTavern = { getContext: () => presetCtx };
  await cleanExtension();
  assert.equal(presetCtx.powerUserSettings.chat_truncation, 100, 'cleanExtension restored chat_truncation=100');
  assert.equal(presetCtx.powerUserSettings.streaming_fps, 30, 'cleanExtension restored streaming_fps=30');
  assert.equal(presetCtx.extensionSettings.tavern_helper.render.depth, 0, 'cleanExtension restored render.depth=0');
  assert.equal(EXTENSION_NAMESPACE in presetCtx.extensionSettings, false);
  assert.ok(debouncedSaveCalls >= 3);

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
  const hotFloorImg = makeFakeImg({}, true);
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
  imgGov.optimizeColdFloorImages([/** @type {any} */ ({ querySelectorAll: () => [coldFloorImg, thProtectedImg] })]);
  imgGov.optimizeHotFloorImages([/** @type {any} */ ({ querySelectorAll: () => [hotFloorImg] })]);
  assert.equal(msgTplImg.getAttribute('decoding'), 'async');
  assert.equal(inlineTplImg.getAttribute('loading'), 'lazy');
  assert.equal(coldFloorImg.getAttribute('loading'), 'lazy');
  assert.equal(hotFloorImg.getAttribute('decoding'), 'async');
  assert.equal(hotFloorImg.hasAttribute('loading'), false);
  assert.equal(thProtectedImg.getAttribute('loading'), null);
  assert.equal(imgGov.trackedImageCount, 4);

  coldFloorImg.isConnected = false;
  assert.equal(imgGov.pruneDetachedImages(), 1);
  imgGov.restoreAllImages();
  assert.equal(msgTplImg.getAttribute('decoding'), 'sync');
  assert.equal(inlineTplImg.hasAttribute('decoding'), false);
  assert.equal(hotFloorImg.hasAttribute('decoding'), false);
  assert.equal(imgGov.trackedImageCount, 0);

  const mockWin = { innerWidth: 1280, innerHeight: 800 };
  const clippedByTopBarBtn = {
    getBoundingClientRect: () => ({ top: -12, left: 20, bottom: 24, right: 220, width: 200, height: 36 }),
  };
  const visibleBtn = {
    getBoundingClientRect: () => ({ top: 42, left: 20, bottom: 78, right: 220, width: 200, height: 36 }),
  };
  assert.equal(isShowMoreStrictlyInViewport(/** @type {any} */ (clippedByTopBarBtn), mockWin), false);
  assert.equal(isShowMoreStrictlyInViewport(/** @type {any} */ (visibleBtn), mockWin), true);
  assert.equal(restoreHostPresetValuesInMemory({ powerUserSettings: { chat_truncation: 20 } }, {}), false);

  // 10. SillyTavern custom EventEmitter detach & mid-await bootRuntime disable test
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
  assert.equal(stListeners.length, 1);
  disableExtension();
  assert.equal(stListeners.length, 0);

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
  assert.equal(globalThis.STDualEndBridge, undefined);
  delete globalThis.SillyTavern;

  // 11. `[P1]` Two-Phase FastDOM Zero-Layout-Thrashing & Slash-Command Early-Return Non-Deadlock Suite (`ChatDomVirtualizer`)
  let styleWriteOccurred = false;
  let layoutThrashCount = 0;
  let totalOffsetReads = 0;

  const makeMockFloor = (idx, isLast) => {
    const classSet = new Set(['mes']);
    if (isLast) classSet.add('last_mes');
    const styleMap = new Map();
    return {
      dataset: {},
      getAttribute: (k) => (k === 'mesid' ? String(idx) : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      classList: {
        contains: (c) => classSet.has(c),
        add: (...cs) => {
          styleWriteOccurred = true;
          for (const c of cs) classSet.add(c);
        },
        remove: (...cs) => {
          for (const c of cs) classSet.delete(c);
        },
      },
      style: {
        setProperty: (k, v) => {
          styleWriteOccurred = true;
          styleMap.set(k, v);
        },
        removeProperty: (k) => styleMap.delete(k),
        getPropertyValue: (k) => styleMap.get(k) || '',
      },
      get offsetHeight() {
        totalOffsetReads += 1;
        if (styleWriteOccurred) {
          layoutThrashCount += 1;
        }
        return 320 + (idx % 5) * 10;
      },
    };
  };

  const mock100Floors = Array.from({ length: 100 }, (_, idx) => makeMockFloor(idx, idx === 99));
  const mockVirtDoc = {
    body: { dataset: {} },
    getElementById(id) {
      if (id === 'chat') {
        return {
          ownerDocument: mockVirtDoc,
          querySelectorAll: (sel) => (sel === ':scope > .mes' ? mock100Floors : []),
        };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '#chat > .mes') return mock100Floors;
      return [];
    },
  };

  const virtListeners = new Map();
  const mockVirtCtx = {
    streamingProcessor: null,
    eventTypes: {
      GENERATION_STARTED: 'generation_started',
      GENERATION_ENDED: 'generation_ended',
      GENERATION_STOPPED: 'generation_stopped',
    },
    eventSource: {
      on(evt, fn) {
        if (!virtListeners.has(evt)) virtListeners.set(evt, []);
        virtListeners.get(evt).push(fn);
      },
      removeListener() {},
    },
  };

  const virt = new ChatDomVirtualizer(
    () => ({ enabled: true, enableCssContainment: true, keepHotFloors: 4, enableOldFloorFold: false }),
    /** @type {any} */ ({ peerExtensions: {} }),
    null,
    () => mockVirtCtx
  );

  // `[P1]` Simulate slash command `/echo` firing `GENERATION_STARTED` WITHOUT `deactivateSendButtons()` or `GENERATION_ENDED`:
  assert.equal(isHostGenerating(mockVirtCtx, /** @type {any} */ (mockVirtDoc)), false);
  // Active streaming pauses optimization pass cleanly:
  mockVirtDoc.body.dataset.generating = 'true';
  assert.equal(isHostGenerating(mockVirtCtx, /** @type {any} */ (mockVirtDoc)), true);
  virt.runOptimizePass(/** @type {any} */ (mockVirtDoc));
  assert.equal(virt.coldFloorCount, 0, 'Must pause cold-floor layout measurements while generating');
  assert.equal(totalOffsetReads, 0, 'Zero offsetHeight reads during active streaming');

  // Streaming ends (`delete dataset.generating`), next pass runs with ZERO interleaved read-after-write layout thrashing!
  delete mockVirtDoc.body.dataset.generating;
  virt.runOptimizePass(/** @type {any} */ (mockVirtDoc));
  assert.equal(virt.coldFloorCount, 96, '96 of 100 floors marked cold (keeping last 4 hot)');
  assert.equal(totalOffsetReads, 96, 'All 96 cold floors measured in Phase 1');
  assert.equal(layoutThrashCount, 0, 'ZERO forced synchronous reflows (0 offsetHeight reads after first style/class write)');

  // 12. v1.4.0 CardClickPrefetcher Zero-Contention Critical-Path `/api/chats/get` Suite
  const specA = buildReadCacheSpec(
    '/api/chats/get',
    JSON.stringify({ ch_name: '<b>RawName</b>', file_name: 'chat1.jsonl', avatar_url: 'hero.png' })
  );
  const specB = buildReadCacheSpec(
    '/api/chats/get',
    JSON.stringify({ ch_name: 'RawName', file_name: 'chat1', avatar_url: 'hero.png' })
  );
  assert.equal(specA.key, specB.key);

  const readHitsOnServer = { char: 0, chat: 0, wi: 0, editFormData: 0 };
  let releaseWiFlight = null;
  const wiGate = new Promise((r) => {
    releaseWiFlight = r;
  });

  const prefetchMockHost = {
    fetch: async (input) => {
      const u = typeof input === 'string' ? input : input.url;
      if (u === '/api/characters/edit') {
        readHitsOnServer.editFormData += 1;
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
      data: { extensions: { world: '斗破苍穹' } },
    },
  ];

  const domHandlers = new Map();
  const mockPrefetchDoc = {
    visibilityState: 'visible',
    body: { dataset: {} },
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
      streamingProcessor: null,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 't1' }),
    }),
    readOpt
  );
  prefetcher.install({ eventSource: null, eventTypes: {} }, readCleanup, /** @type {any} */ (mockPrefetchDoc));

  // Verify ZERO `pointerover` hover listener and ZERO boot idle pre-warm timer!
  assert.equal(domHandlers.has('pointerover'), false, 'v1.4.0 must attach ZERO pointerover hover listeners');
  assert.equal(domHandlers.has('pointerdown'), true);

  const makeCardTileTarget = (chid) => ({
    closest(sel) {
      if (sel === '.character_select[data-chid]') {
        return {
          getAttribute: (attr) => (attr === 'data-chid' ? String(chid) : null),
        };
      }
      return null;
    },
  });

  // Touch scroll & right-click trigger 0 prefetches; active generating state also blocks prefetch cleanly
  domHandlers.get('pointerdown')({ pointerType: 'touch', button: 0, target: makeCardTileTarget(0) });
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 2, target: makeCardTileTarget(0) });
  mockPrefetchDoc.body.dataset.generating = 'true';
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 0, target: makeCardTileTarget(0) });
  delete mockPrefetchDoc.body.dataset.generating;
  assert.equal(readHitsOnServer.char, 0, 'Touch scroll, right-click & active generation must trigger 0 prefetches');

  // Empty-chat card (`fresh.png`) prefetches ONLY `characters/get` (0 `chats/get`, 0 `worldinfo/get`)
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 0, target: makeCardTileTarget(1) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readHitsOnServer.char, 1);
  assert.equal(readHitsOnServer.chat, 0);
  assert.equal(readHitsOnServer.wi, 0, 'v1.4.0 must NEVER prematurely fire worldinfo/get during character click');

  // FormData POST to `/api/characters/edit` invalidates cached `fresh.png`
  const fakeFormData = typeof FormData !== 'undefined' ? new FormData() : { nonStringFormData: true };
  await prefetchMockHost.fetch('/api/characters/edit', { method: 'POST', body: /** @type {any} */ (fakeFormData) });
  await prefetchMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: 'fresh.png' }),
  });
  assert.equal(readHitsOnServer.char, 2);

  // Real `POST /api/characters/get` on `dp.png` launches ONLY critical-path `chats/get` in parallel (ZERO `worldinfo/get`!)
  const charResPromise = prefetchMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: 'dp.png' }),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readHitsOnServer.chat, 1, 'Critical-path chats/get launched in parallel');
  assert.equal(readHitsOnServer.wi, 0, 'Zero worldinfo/get bandwidth contention during characters/get');
  assert.equal((await (await charResPromise).json()).avatar, 'dp.png');

  // `getChat()` consumes prefetched `chats/get` once; consume-once guarantees subsequent read hits server fresh
  const chatHitRes = await prefetchMockHost.fetch('/api/chats/get', {
    method: 'POST',
    body: JSON.stringify({ ch_name: '斗破苍穹_sanitized', file_name: 'dp-chat-1', avatar_url: 'dp.png' }),
  });
  assert.equal((await chatHitRes.json())[1].mes, 'hello');
  assert.equal(readHitsOnServer.chat, 1, 'Served from critical-path parallel prefetch');

  await prefetchMockHost.fetch('/api/chats/get', {
    method: 'POST',
    body: JSON.stringify({ ch_name: '斗破苍穹', file_name: 'dp-chat-1', avatar_url: 'dp.png' }),
  });
  assert.equal(readHitsOnServer.chat, 2, 'Consume-once read cache never serves stale chat');

  // Concurrent `/api/worldinfo/get` callers in `NetworkSaveOptimizer` STILL share Single-Flight cleanly
  const wiCaller1 = prefetchMockHost.fetch('/api/worldinfo/get', {
    method: 'POST',
    body: JSON.stringify({ name: '斗破苍穹' }),
  });
  const wiCaller2 = prefetchMockHost.fetch('/api/worldinfo/get', {
    method: 'POST',
    body: JSON.stringify({ name: '斗破苍穹' }),
  });
  releaseWiFlight();
  const [wiRes1, wiRes2] = await Promise.all([wiCaller1, wiCaller2]);
  assert.equal((await wiRes1.json()).entries['0'].content, 'ok');
  assert.equal((await wiRes2.json()).entries['0'].content, 'ok');
  assert.equal(readHitsOnServer.wi, 1, 'Concurrent worldinfo/get callers shared Single-Flight');

  readCleanup.runAll();

  console.log(`ALL_V1_4_TESTS_PASSED (12 suites | 0 layout-thrash across 100 floors | 5000 lorebook entries in ${elapsedMs.toFixed(2)}ms | gzip ${gz.rawBytes}B -> ${gz.gzipBytes}B)`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
