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
import {
  allowLocalIdbOpen,
  DualEndCompatBridge,
  estimateJsonBytes,
  formatBytes,
  idbGetRaw,
  isLoopbackHost,
  PROBE_CACHE_KEY,
  verifyBaiBaoKuResponse,
} from '../src/compat-bridge.js';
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
import {
  buildCompressedCharacterPrefix,
  CharacterIdbCache,
  gunzipToArrayBufferSafe,
  probeCharacterHeadValidator,
} from '../src/character-idb-cache.js';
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

  // 6. Strict BaiBaoKu `/v1/status` four-state validator (`ST-BaiBai-Book` `driver.available === true` parity) & telemetry
  assert.equal((await verifyBaiBaoKuResponse(new Response('Unauthorized', { status: 401 }))).status, 'transient');
  assert.equal((await verifyBaiBaoKuResponse({ status: 0, type: 'opaqueredirect', redirected: false, headers: new Headers() })).status, 'transient');
  assert.equal((await verifyBaiBaoKuResponse(new Response('Not Found', { status: 404 }))).status, 'not_found');
  assert.equal(
    (await verifyBaiBaoKuResponse(new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))).status,
    'transient'
  );
  // `[P1-1]` `{ ok: true, data: {} }` missing `driver.available === true` MUST be classified as `degraded`, never `online`!
  const missingDriverBbk = await verifyBaiBaoKuResponse(
    new Response(JSON.stringify({ ok: true, version: '0.7.5', data: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  );
  assert.equal(missingDriverBbk.online, false);
  assert.equal(missingDriverBbk.status, 'degraded');

  const okBbk = await verifyBaiBaoKuResponse(
    new Response(
      JSON.stringify({
        ok: true,
        data: { version: '0.7.5', driver: { available: true, name: 'better-sqlite3' } },
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    )
  );
  assert.deepEqual(okBbk, {
    online: true,
    status: 'online',
    version: '0.7.5',
    driverName: 'better-sqlite3',
    reason: null,
  });

  const mockDiagBridge = new DualEndCompatBridge(() => ({
    chatCompletionSettings: { temp: 1, prompts: 'p'.repeat(4096) },
    powerUserSettings: { chat_truncation: 10, streaming_fps: 15 },
    characters: [{ name: 'Active' }, { name: 'Bg1', shallow: true }, { name: 'Bg2', shallow: true }],
    extensionSettings: { tavern_helper: { render: { depth: 4 } } },
  }));
  // Lazy boot mode (`includeHeavyJson: false`) must NOT serialize heavy settings!
  const lightWInfo = mockDiagBridge.measureSettingsWeight({ includeHeavyJson: false });
  assert.equal(lightWInfo.heavyMeasured, false, 'Closed-drawer boot diagnostic must skip heavy JSON.stringify');
  assert.equal(lightWInfo.oaiBytes, 0);
  assert.equal(lightWInfo.lazyLoadActive, true);

  const wInfo = mockDiagBridge.measureSettingsWeight({ includeHeavyJson: true });
  assert.equal(wInfo.heavyMeasured, true);
  assert.ok(wInfo.oaiBytes > 4096);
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

  // 12. v1.5.0 Zero-Copy Waterfall, Two-Lane Worldbook Overlap & Re-Click Idempotency Suite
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
  let coldCharGate = null;

  const prefetchMockHost = {
    fetch: async (input) => {
      const u = typeof input === 'string' ? input : input.url;
      if (u === '/api/characters/edit') {
        readHitsOnServer.editFormData += 1;
        return new Response('{}', { status: 200 });
      }
      if (u === '/api/characters/get') {
        readHitsOnServer.char += 1;
        if (coldCharGate) {
          await coldCharGate;
        }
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
    () => ({ enabled: true, enableCardPrefetch: true, enableCharacterIdbCache: false, enableNetworkGzip: false, enableSettingsDedupe: false }),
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
      data: { extensions: { world: '不存在的世界书' } },
    },
    {
      name: '热内存卡',
      avatar: 'warm.png',
      chat: 'warm-chat-1',
      shallow: false,
      date_last_chat: 200,
      data: { extensions: { world: '斗破苍穹' } },
    },
  ];

  let activeCharId = undefined;
  let activeChatArr = [];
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
      characterId: activeCharId,
      groupId: null,
      chat: activeChatArr,
      characters: mockCharacters,
      streamingProcessor: null,
      getWorldInfoNames: () => ['斗破苍穹'],
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 't1' }),
    }),
    readOpt
  );
  prefetcher.install({ eventSource: null, eventTypes: {} }, readCleanup, /** @type {any} */ (mockPrefetchDoc));

  // Verify ZERO `pointerover` hover listener and ZERO boot idle pre-warm timer!
  assert.equal(domHandlers.has('pointerover'), false, 'Must attach ZERO pointerover hover listeners');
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

  // Empty-chat cold card (`fresh.png`) with nonexistent worldbook prefetches ONLY `characters/get` (0 `chats/get`, 0 `worldinfo/get`)
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 0, target: makeCardTileTarget(1) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readHitsOnServer.char, 1);
  assert.equal(readHitsOnServer.chat, 0);
  assert.equal(readHitsOnServer.wi, 0);

  // FormData POST to `/api/characters/edit` invalidates cached `fresh.png` and cancels unread stream cleanly
  const fakeFormData = typeof FormData !== 'undefined' ? new FormData() : { nonStringFormData: true };
  await prefetchMockHost.fetch('/api/characters/edit', { method: 'POST', body: /** @type {any} */ (fakeFormData) });
  await prefetchMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: 'fresh.png' }),
  });
  assert.equal(readHitsOnServer.char, 2);

  // Cold card (`dp.png`): at t=0 during `characters/get`, launches `chats/get` in parallel (0 `worldinfo/get` bandwidth contention),
  // AND the instant `characters/get` delivers, cold-lane overlap launches `worldinfo/get` before `printMessages()`!
  let releaseColdChar = null;
  coldCharGate = new Promise((r) => {
    releaseColdChar = r;
  });

  // Simulate `selectCharacterById(0)`: sets `activeCharId = 0` and clears `activeChatArr = []` BEFORE `getChat()`!
  activeCharId = 0;
  activeChatArr = [];
  const charResPromise = prefetchMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: 'dp.png' }),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(readHitsOnServer.chat, 1, 'Mobile/programmatic selectCharacterById must STILL launch chats/get in parallel after setCharacterId');
  assert.equal(readHitsOnServer.wi, 0, 'Cold lane must NOT fire worldinfo/get while characters/get is still downloading');

  releaseColdChar();
  coldCharGate = null;
  const charDeliveredRes = await charResPromise;
  assert.equal((await charDeliveredRes.json()).avatar, 'dp.png');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(readHitsOnServer.wi, 1, 'Cold-lane overlap launched worldinfo/get the instant characters/get finished!');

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

  // Concurrent `/api/worldinfo/get` callers join the already in-flight `worldinfo/get` Single-Flight cleanly!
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
  assert.equal(readHitsOnServer.wi, 1, 'Prefetch + 2 concurrent worldinfo/get callers all shared 1 network request');
  assert.equal(readOpt.isWorldLoadedInSession('斗破苍穹'), true, '[P1-2] Session worldbook tracker recorded 200 OK load');

  // `[P1-2]` Warm card (`warm.png`, chid=2) will NOT re-prefetch `'斗破苍穹'` because `isWorldLoadedInSession` is true!
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 0, target: makeCardTileTarget(2) });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(readHitsOnServer.chat, 3, 'Warm card prefetched chats/get');
  assert.equal(readHitsOnServer.wi, 1, '[P1-2] Session-loaded worldbook was NOT redundantly re-prefetched');

  // `[P1-2]` Re-clicking the ALREADY selected character (`activeCharId = 2`) only opens edit panel -> 0 `chats/get`!
  activeCharId = 2;
  activeChatArr = [{ mes: 'loaded' }];
  const prevChatHits = readHitsOnServer.chat;
  domHandlers.get('pointerdown')({ pointerType: 'mouse', button: 0, target: makeCardTileTarget(2) });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(readHitsOnServer.chat, prevChatHits, '[P1-2] Re-clicking already-open character triggered 0 chats/get');

  // `[P2-2]` Regression: if `/api/worldinfo/edit` fires while `/api/worldinfo/get` is in-flight,
  // the stale pre-edit response MUST NOT repopulate `_loadedWorldNames`!
  await prefetchMockHost.fetch('/api/worldinfo/edit', {
    method: 'POST',
    body: JSON.stringify({ name: '斗破苍穹', data: { entries: {} } }),
  });
  assert.equal(readOpt.isWorldLoadedInSession('斗破苍穹'), false);

  let releaseMidWi = null;
  const midWiGate = new Promise((r) => {
    releaseMidWi = r;
  });
  const midWiHost = {
    fetch: async (u) => {
      if (u === '/api/worldinfo/get') {
        await midWiGate;
        return new Response(JSON.stringify({ entries: {} }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
  };
  const midWiOpt = new NetworkSaveOptimizer(
    () => ({ enabled: true, enableCardPrefetch: true, enableNetworkGzip: false, enableSettingsDedupe: false }),
    () => midWiHost
  );
  const midWiCleanup = new CleanupRegistry();
  midWiOpt.install(midWiCleanup);
  const staleWiFlight = midWiHost.fetch('/api/worldinfo/get', {
    method: 'POST',
    body: JSON.stringify({ name: '星海织梦' }),
  });
  await new Promise((r) => setTimeout(r, 10));
  await midWiHost.fetch('/api/worldinfo/edit', {
    method: 'POST',
    body: JSON.stringify({ name: '星海织梦', data: { entries: {} } }),
  });
  releaseMidWi();
  await (await staleWiFlight).json();
  assert.equal(
    midWiOpt.isWorldLoadedInSession('星海织梦'),
    false,
    '[P2-2] Pre-write in-flight worldinfo/get MUST NOT repopulate _loadedWorldNames after mid-flight edit!'
  );
  midWiCleanup.runAll();

  readCleanup.runAll();

  // 13. v1.5.0 `CharacterIdbCache` End-to-End Suite (HEAD ETag validation, login-redirect rejection, multi-user `idbScopeId`
  //     isolation, `top.chat=None` vs `persistedChat` dynamic tail assembly, TOCTOU guard & `cleanExtension` anti-resurrection)
  const memIdbDatabases = new Map();
  let idbPutDelayHook = null;
  let idbOpenDelayGate = null;
  let idbClosedOnTombstoneCount = 0;
  globalThis.indexedDB = /** @type {any} */ ({
    open(dbName) {
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      (async () => {
        await Promise.resolve();
        if (idbOpenDelayGate) {
          await idbOpenDelayGate;
        }
        if (!memIdbDatabases.has(dbName)) {
          memIdbDatabases.set(dbName, new Map());
          const dbInit = {
            objectStoreNames: { contains: (s) => memIdbDatabases.get(dbName).has(s) },
            createObjectStore: (s) => {
              memIdbDatabases.get(dbName).set(s, new Map());
            },
          };
          req.result = dbInit;
          req.onupgradeneeded?.();
        }
        const stores = memIdbDatabases.get(dbName);
        if (!stores.has('kv')) stores.set('kv', new Map());
        const kvMap = stores.get('kv');
        req.result = {
          objectStoreNames: { contains: (s) => stores.has(s) },
          close() {
            idbClosedOnTombstoneCount += 1;
          },
          transaction(_storeName, _mode) {
            const tx = {
              oncomplete: null,
              onerror: null,
              objectStore() {
                return {
                  get(k) {
                    const r = { result: kvMap.get(k), onsuccess: null, onerror: null };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  },
                  put(v, k) {
                    kvMap.set(k, v);
                    if (idbPutDelayHook) {
                      Promise.resolve(idbPutDelayHook(k)).then(() => tx.oncomplete?.());
                    } else {
                      queueMicrotask(() => tx.oncomplete?.());
                    }
                  },
                  delete(k) {
                    kvMap.delete(k);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  openCursor() {
                    const entries = [...kvMap.entries()];
                    let idx = 0;
                    const r = { result: null, onsuccess: null };
                    const step = () => {
                      if (idx < entries.length) {
                        const [ck, cv] = entries[idx++];
                        r.result = {
                          key: ck,
                          value: cv,
                          delete: () => kvMap.delete(ck),
                          continue: () => queueMicrotask(step),
                        };
                      } else {
                        r.result = null;
                        queueMicrotask(() => tx.oncomplete?.());
                      }
                      r.onsuccess?.();
                    };
                    queueMicrotask(step);
                    return r;
                  },
                };
              },
            };
            return tx;
          },
        };
        req.onsuccess?.();
      })();
      return req;
    },
    deleteDatabase(dbName) {
      const req = { onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        memIdbDatabases.delete(dbName);
        req.onsuccess?.();
      });
      return req;
    },
  });

  // Ensure fresh IDB tombstoning from earlier `cleanExtension()` test is cleared before standalone cache test!
  allowLocalIdbOpen();

  // 13a. Anti-redirect & MIME guards on `probeCharacterHeadValidator` (`[P1-4b]`)
  const loginRedirectVal = await probeCharacterHeadValidator(async () => ({
    status: 200,
    redirected: true,
    type: 'basic',
    headers: new Headers({ 'Content-Type': 'image/png', ETag: 'W/"100-1"' }),
  }), '星海织梦.png');
  assert.equal(loginRedirectVal, null, '[P1-4b] Redirected HEAD response must be rejected');

  const htmlLoginPageVal = await probeCharacterHeadValidator(async () => ({
    status: 200,
    redirected: false,
    type: 'basic',
    headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"100-1"' }),
  }), '星海织梦.png');
  assert.equal(htmlLoginPageVal, null, '[P1-4b] Non-image HEAD response (HTML login page) must be rejected');

  const validPngHeadVal = await probeCharacterHeadValidator(async (_url, opts) => {
    assert.equal(opts.redirect, 'manual', '[P1-4b] HEAD must pass redirect: manual');
    assert.equal(opts.cache, 'no-store');
    return {
      status: 200,
      redirected: false,
      type: 'basic',
      headers: new Headers({ 'Content-Type': 'image/png', ETag: 'W/"1dfd10c-193c4f1a2b0"', 'Content-Length': '31445260' }),
    };
  }, '星海织梦.png');
  assert.equal(validPngHeadVal, 'etag:W/"1dfd10c-193c4f1a2b0"|len:31445260');

  // 13b. Full cycle: Cold Miss -> Idle Worker/Fallback Store -> Cross-Refresh 0-MB Hit (`top.chat=None` live tail sync)
  //      -> Multi-User `idbScopeId` Isolation (`[P1-1]`) -> Server PNG Edit ETag Change Auto-Refresh -> `cleanExtension` Anti-Resurrection (`[P1-4c]`)
  let serverEtag = 'W/"99999-1001"';
  let serverCharPostHits = 0;
  let serverHeadHits = 0;
  let holdHeadGate = null;
  let serverBookVer = 'v1_lore';
  const makeCardJsonPayload = () => {
    // Simulate local workshop PNG where `json_data` has NO `chat` key (`top.chat = None`), plus large `character_book`
    const innerCard = {
      spec: 'chara_card_v3',
      data: {
        name: '星海织梦',
        character_book: { entries: { 1: { content: `${serverBookVer}:${'星'.repeat(20000)}` } } },
        extensions: { world: '星海织梦', tavern_helper: [['scripts', []]] },
      },
    };
    const rawImgData = JSON.stringify(innerCard);
    return JSON.stringify({
      ...innerCard,
      name: '星海织梦',
      avatar: '星海织梦.png',
      json_data: rawImgData,
      chat: '星海织梦 - 2026-12-14@15h00m00s',
      date_added: 1700000000000,
      chat_size: 1024,
      date_last_chat: 1700000001000,
    });
  };

  const idbMockHost = {
    fetch: async (input, init) => {
      const u = typeof input === 'string' ? input : input.url;
      if (init?.method === 'HEAD' && u.startsWith('/characters/')) {
        serverHeadHits += 1;
        if (holdHeadGate) {
          await holdHeadGate;
        }
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            ETag: serverEtag,
            'Content-Length': '31445260',
          },
        });
      }
      if (u === '/api/characters/get') {
        serverCharPostHits += 1;
        const parsedReq = JSON.parse(String(init?.body || '{}'));
        const reqAvatar = parsedReq.avatar_url || '星海织梦.png';
        return new Response(makeCardJsonPayload().replaceAll('星海织梦.png', reqAvatar), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      return new Response('{}', { status: 200 });
    },
  };

  const userASettings = { ...DEFAULT_SETTINGS };
  const userBSettings = { ...DEFAULT_SETTINGS };
  let activeAccountSettings = userASettings;
  let liveSessionShallow = {
    name: '星海织梦',
    avatar: '星海织梦.png',
    shallow: true,
    chat: '星海织梦 - 2026-12-14@16h30m00s_SESSION_LIVE',
    date_added: 1700000000000,
    chat_size: 88888,
    date_last_chat: 1700099999999,
    data: { extensions: { world: '星海织梦' } },
  };

  const secondColdCardShallow = {
    name: '斗破苍穹',
    avatar: '斗破苍穹.png',
    shallow: true,
    chat: '斗破苍穹 - 2026-12-14@16h35m00s',
    date_added: 1700000000000,
    chat_size: 4096,
    date_last_chat: 1700099999000,
    data: { extensions: { world: '斗破苍穹' } },
  };

  const idbCache = new CharacterIdbCache(
    () => activeAccountSettings,
    () => ({ characters: [liveSessionShallow, secondColdCardShallow], eventTypes: {}, eventSource: null }),
    () => {},
    { idleDelayMs: 20, fallbackDelayMs: 30, disableWorker: true }
  );
  const idbNetOpt = new NetworkSaveOptimizer(() => activeAccountSettings, () => idbMockHost, idbCache);
  const idbCleanup = new CleanupRegistry();
  idbNetOpt.install(idbCleanup);
  idbCache.install({ eventTypes: {}, eventSource: null }, idbCleanup);

  assert.equal('idbScopeId' in userASettings, false, '[P1-1] Zero boot-time idbScopeId allocation before first write');
  assert.equal(idbCache.hasWarmHint('星海织梦.png'), false);

  // First click (Cold Miss): hits server (`serverCharPostHits = 1`), schedules idle store
  const coldRes = await idbMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: '星海织梦.png' }),
  });
  const coldObj = await coldRes.json();
  assert.equal(serverCharPostHits, 1);
  assert.ok(coldObj.json_data.includes('v1_lore'));

  const waitUntil = async (pred, maxMs = 1500) => {
    const deadline = Date.now() + maxMs;
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  // Wait for 30ms idle compression + IDB write deterministically
  await waitUntil(() => idbCache.hasWarmHint('星海织梦.png'));
  assert.equal(typeof userASettings.idbScopeId, 'string', '[P1-1] idbScopeId lazily created on first write');
  assert.equal('idbScopeId' in pickExportableSettings(userASettings), false, '[P1-1] Exported profile must strip idbScopeId');
  assert.equal(idbCache.hasWarmHint('星海织梦.png'), true);
  assert.equal(idbCache.stats.cachedCardCount, 1);

  // Simulate F5 refresh with updated `chat_size` & new session timestamp for `top.chat=None` card -> 0-MB IDB Hit!
  liveSessionShallow = {
    ...liveSessionShallow,
    chat: '星海织梦 - 2026-12-14@17h00m00s_AFTER_F5',
    chat_size: 123456,
    date_last_chat: 1700111111111,
  };
  const warmHitRes = await idbMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: '星海织梦.png' }),
  });
  const warmHitObj = await warmHitRes.json();
  assert.equal(serverCharPostHits, 1, 'Validated IDB cache hit served 22MB card with ZERO POST /api/characters/get!');
  assert.equal(warmHitObj.chat, '星海织梦 - 2026-12-14@17h00m00s_AFTER_F5', 'Dynamic tail synced live session chat for top.chat=None card');
  assert.equal(warmHitObj.chat_size, 123456, 'Dynamic tail synced live chat_size');
  assert.equal(warmHitObj.date_last_chat, 1700111111111, 'Dynamic tail synced live date_last_chat');
  assert.equal(warmHitObj.data.extensions.world, '星海织梦');
  assert.ok(warmHitObj.json_data.includes('v1_lore'), 'Full json_data preserved intact');

  // `[P1-1]` Switch to User B on same browser origin (`userBSettings` has no/different `idbScopeId`):
  // MUST NOT see User A's warmHint or hit User A's IDB cache even with identical filename & ETag!
  activeAccountSettings = userBSettings;
  assert.equal(idbCache.hasWarmHint('星海织梦.png'), false, '[P1-1] User B must NOT see User A warmHint');
  const userBRes = await idbMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: '星海织梦.png' }),
  });
  await userBRes.json();
  assert.equal(serverCharPostHits, 2, '[P1-1] User B fetched from server instead of reading User A IDB cache');

  // Switch back to User A:
  // `[P2-1]` Regression 1: User A ALREADY has `idbScopeId` and now clicks a SECOND uncached cold card (`斗破苍穹.png`).
  // Must NOT block `POST /api/characters/get` behind a serial `HEAD` RTT, and must issue strictly 1 `HEAD`!
  activeAccountSettings = userASettings;
  const headBeforeCold2 = serverHeadHits;
  const postBeforeCold2 = serverCharPostHits;
  let releaseHeldHead = null;
  holdHeadGate = new Promise((r) => {
    releaseHeldHead = r;
  });
  const cold2Promise = idbMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: '斗破苍穹.png' }),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    serverCharPostHits,
    postBeforeCold2 + 1,
    '[P2-1] Uncached cold card MUST start POST /api/characters/get immediately without waiting for HEAD!'
  );
  assert.equal(serverHeadHits, headBeforeCold2 + 1, '[P2-1] Cold card issued strictly 1 parallel HEAD probe');
  releaseHeldHead();
  holdHeadGate = null;
  await (await cold2Promise).json();

  // `[P2-1]` Regression 2: Simulate external workshop PNG overwrite changing server ETag (`W/"99999-1002"`) on `星海织梦.png` ->
  // must detect ETag mismatch AND reuse that exact HEAD validator (strictly 1 HEAD, zero duplicate 2nd HEAD)!
  const headBeforeEtagChange = serverHeadHits;
  serverEtag = 'W/"99999-1002"';
  serverBookVer = 'v2_updated_on_disk';
  const etagChangedRes = await idbMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: '星海织梦.png' }),
  });
  const etagChangedObj = await etagChangedRes.json();
  assert.equal(serverCharPostHits, postBeforeCold2 + 2, 'HEAD ETag change detected external PNG edit and bypassed stale cache!');
  assert.equal(serverHeadHits, headBeforeEtagChange + 1, '[P2-1] ETag-mismatch Miss reused sampled HEAD with 0 duplicate HEAD calls!');
  assert.ok(etagChangedObj.json_data.includes('v2_updated_on_disk'));

  // Wait for `etagChangedRes` to store into IDB, then simulate `HEAD` returning 502 (`liveValidator === null`) ->
  // MUST fall back to POST AND issue strictly 1 `HEAD` (no 2nd `HEAD` via `Promise.resolve(null)` reuse)!
  const storedBeforeEtagRefresh = idbCache.stats.idbStoredCount;
  await waitUntil(() => idbCache.stats.idbStoredCount > storedBeforeEtagRefresh && idbCache.hasWarmHint('星海织梦.png'));
  const origIdbFetchForNullHead = idbMockHost.fetch;
  let nullHeadCalls = 0;
  idbMockHost.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input.url;
    if (init?.method === 'HEAD' && u.startsWith('/characters/')) {
      nullHeadCalls += 1;
      return new Response(null, { status: 502 });
    }
    return origIdbFetchForNullHead(input, init);
  };
  // Note: `idbNetOpt` bound `origFetch` at install time, so test directly against a fresh optimizer wrapping this 502 HEAD host
  const nullHeadOpt = new NetworkSaveOptimizer(() => activeAccountSettings, () => idbMockHost, idbCache);
  const nullHeadCleanup = new CleanupRegistry();
  nullHeadOpt.install(nullHeadCleanup);
  const resAfter502Head = await idbMockHost.fetch('/api/characters/get', {
    method: 'POST',
    body: JSON.stringify({ avatar_url: '星海织梦.png' }),
  });
  await resAfter502Head.json();
  assert.equal(nullHeadCalls, 1, '[P2-3] Failed HEAD (null validator) reused Promise.resolve(null) with strictly 1 HEAD call!');
  nullHeadCleanup.runAll();
  idbMockHost.fetch = origIdbFetchForNullHead;

  // `[P2-1]` Round 2 Regression: calling `invalidateAllCharacters()` (or disabling `enableCharacterIdbCache`)
  // WHILE `_executeStoreJob` is mid-compression MUST abort the store via `_storeEpoch` (zero late write-back & zero `idbScopeId` resurrection)!
  const freshScopeSettings = { ...DEFAULT_SETTINGS };
  const midCompressCache = new CharacterIdbCache(
    () => freshScopeSettings,
    () => ({ characters: [liveSessionShallow], eventTypes: {}, eventSource: null }),
    () => {},
    { idleDelayMs: 5, fallbackDelayMs: 5, disableWorker: true }
  );
  let releaseSlowCompress = null;
  const slowCompressGate = new Promise((r) => {
    releaseSlowCompress = r;
  });
  const origCompressMethod = midCompressCache._compressViaWorkerOrFallback.bind(midCompressCache);
  midCompressCache._compressViaWorkerOrFallback = async (buf) => {
    const out = await origCompressMethod(buf);
    await slowCompressGate;
    return out;
  };
  const rawSampleBuf = new TextEncoder().encode(makeCardJsonPayload()).buffer;
  const execPromise = midCompressCache._executeStoreJob({
    avatarUrl: '星海织梦.png',
    rawBufPromise: Promise.resolve(rawSampleBuf),
    headValidatorPromise: Promise.resolve('etag:W/"99999-1003"|len:31445260'),
    startEpoch: 0,
    getCurrentCharEpoch: () => 0,
  });
  await new Promise((r) => setTimeout(r, 25));
  // User clicks "清空本机角色缓存" (`invalidateAllCharacters()`) while compression is in flight!
  await midCompressCache.invalidateAllCharacters();
  releaseSlowCompress();
  await execPromise;
  assert.equal('idbScopeId' in freshScopeSettings, false, '[P2-1] Mid-compression invalidateAllCharacters prevented late idbScopeId allocation');
  assert.equal(midCompressCache.stats.cachedCardCount, 0, '[P2-1] Mid-compression invalidateAllCharacters prevented late IDB write-back');
  assert.equal(midCompressCache.hasWarmHint('星海织梦.png'), false);
  midCompressCache.dispose();

  // `[P1-4c]` Immediately dispose & delete IDB while the 30ms idle store from `etagChangedRes` is still pending ->
  // pending timer must be cancelled and MUST NOT resurrect IndexedDB!
  idbCleanup.runAll();
  globalThis.SillyTavern = { getContext: () => ({ extensionSettings: {} }) };
  await cleanExtension();
  delete globalThis.SillyTavern;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(memIdbDatabases.size, 0, '[P1-4c] Pending idle store must NEVER resurrect deleted IndexedDB after cleanExtension()');
  // Root tombstone check: calling `idbGetRaw` directly after `cleanExtension()` MUST reject without opening/recreating IDB!
  await assert.rejects(() => idbGetRaw('any_key'), /tombstoned/i);
  assert.equal(memIdbDatabases.size, 0, 'Tombstoned openLocalIdb prevented any post-clean DB recreation');
  allowLocalIdbOpen();

  // Direct helper unit check for `persistedChat` preservation & corrupt buffer safety
  const persistedRaw = new TextEncoder().encode(
    JSON.stringify({
      name: '有档卡',
      avatar: 'saved.png',
      chat: '有档卡 - 固定存档',
      json_data: JSON.stringify({ name: '有档卡', chat: '有档卡 - 固定存档' }),
      date_added: 1,
      chat_size: 2,
      date_last_chat: 3,
    })
  ).buffer;
  const built = await buildCompressedCharacterPrefix(persistedRaw);
  assert.equal(built.persistedChat, '有档卡 - 固定存档');
  assert.equal(await gunzipToArrayBufferSafe(new Uint8Array([1, 2, 3, 4])), null, 'Corrupt gzip bytes safely return null');

  // 14. Post-`await idbSetRaw(indexKey)` concurrent `invalidateAllCharacters()` race (`[P2-1]` Round 4),
  //     6-card LRU eviction cap, & mid-`indexedDB.open` tombstone close
  allowLocalIdbOpen();
  const suite14Settings = { ...DEFAULT_SETTINGS };
  const suite14Chars = Array.from({ length: 7 }, (_, i) => ({
    name: `测试卡${i + 1}`,
    avatar: `card_${i + 1}.png`,
    shallow: true,
    chat: `测试卡${i + 1} - 存档`,
    date_added: 1700000000000 + i,
    chat_size: 100 + i,
    date_last_chat: 1700000001000 + i,
  }));
  const suite14Cache = new CharacterIdbCache(
    () => suite14Settings,
    () => ({ characters: suite14Chars, eventTypes: {}, eventSource: null }),
    () => {},
    { idleDelayMs: 5, fallbackDelayMs: 5, disableWorker: true }
  );

  // 14a. Trigger `invalidateAllCharacters()` right while `await idbSetRaw(indexKey, kept)` is suspended
  let releaseIdxPut = null;
  let idxPutReachedResolve = null;
  const idxPutReached = new Promise((r) => {
    idxPutReachedResolve = r;
  });
  idbPutDelayHook = (k) => {
    if (typeof k === 'string' && k.startsWith('__char_cache_idx_v1__::')) {
      idxPutReachedResolve?.();
      idbPutDelayHook = null;
      return new Promise((r) => {
        releaseIdxPut = r;
      });
    }
    return Promise.resolve();
  };
  const raceBuf = new TextEncoder().encode(makeCardJsonPayload().replaceAll('星海织梦.png', 'card_1.png')).buffer;
  const storeRacePromise = suite14Cache._executeStoreJob({
    avatarUrl: 'card_1.png',
    rawBufPromise: Promise.resolve(raceBuf),
    headValidatorPromise: Promise.resolve('etag:W/"111-1"|len:1024'),
    startEpoch: 0,
    getCurrentCharEpoch: () => 0,
  });
  await idxPutReached;
  const clearDuringIdxPutPromise = suite14Cache.invalidateAllCharacters();
  releaseIdxPut();
  const raceStoredResult = await storeRacePromise;
  await clearDuringIdxPutPromise;
  assert.equal(raceStoredResult, false, '[P2-1] Store job aborted when invalidateAllCharacters ran during await idbSetRaw(indexKey)');
  assert.equal(suite14Cache.hasWarmHint('card_1.png'), false, '[P2-1] warmSet must remain empty after mid-idbSetRaw invalidation');
  assert.equal(suite14Cache.stats.cachedCardCount, 0, '[P2-1] stats.cachedCardCount must stay 0 after mid-idbSetRaw invalidation');
  assert.equal(suite14Cache.stats.cachedTotalCompressedBytes, 0, '[P2-1] stats.cachedTotalCompressedBytes must stay 0');

  // 14b. Store 7 distinct cards sequentially -> enforce `MAX_CACHED_CHARACTERS = 6` LRU eviction (card_1 evicted, card_2..card_7 kept)
  for (let i = 0; i < 7; i++) {
    const av = `card_${i + 1}.png`;
    const buf = new TextEncoder().encode(makeCardJsonPayload().replaceAll('星海织梦.png', av)).buffer;
    const ok = await suite14Cache._executeStoreJob({
      avatarUrl: av,
      rawBufPromise: Promise.resolve(buf),
      headValidatorPromise: Promise.resolve(`etag:W/"777-${i + 1}"|len:2048`),
      startEpoch: 0,
      getCurrentCharEpoch: () => 0,
    });
    assert.equal(ok, true);
  }
  assert.equal(suite14Cache.stats.cachedCardCount, 6, 'LRU enforces MAX_CACHED_CHARACTERS = 6');
  assert.equal(suite14Cache.hasWarmHint('card_1.png'), false, 'Oldest 7th card (card_1.png) evicted from warmSet');
  assert.equal(suite14Cache.hasWarmHint('card_7.png'), true, 'Newest card (card_7.png) retained in warmSet');
  const evictedMiss = await suite14Cache.tryServeValidated('card_1.png', async () => new Response(null, {
    status: 200,
    headers: { 'Content-Type': 'image/png', ETag: 'W/"777-1"', 'Content-Length': '2048' },
  }));
  assert.equal(evictedMiss, null, 'Evicted card_1.png removed from IndexedDB');
  const retainedHit = await suite14Cache.tryServeValidated('card_7.png', async () => new Response(null, {
    status: 200,
    headers: { 'Content-Type': 'image/png', ETag: 'W/"777-7"', 'Content-Length': '2048' },
  }));
  assert.ok(retainedHit instanceof Response, 'Retained card_7.png served from IndexedDB');

  // `[P2]` Missing `Blob` capability guard MUST return null cleanly WITHOUT evicting valid IDB entry!
  const savedBlobCtor = globalThis.Blob;
  try {
    // @ts-ignore
    delete globalThis.Blob;
    const noBlobRes = await suite14Cache.tryServeValidated('card_7.png', async () => {
      throw new Error('Should short-circuit before HEAD when Blob unavailable');
    });
    assert.equal(noBlobRes, null);
  } finally {
    globalThis.Blob = savedBlobCtor;
  }
  assert.equal(suite14Cache.hasWarmHint('card_7.png'), true, 'Missing Blob capability must NEVER evict valid cached card');
  suite14Cache.dispose();

  // 14c. Mid-`indexedDB.open` tombstone race (`openLocalIdb` started 1ms before `cleanExtension()`)
  let releaseOpenGate = null;
  idbOpenDelayGate = new Promise((r) => {
    releaseOpenGate = r;
  });
  const countBeforeMidOpen = idbClosedOnTombstoneCount;
  const inFlightGetDuringClean = idbGetRaw('mid_open_key');
  globalThis.SillyTavern = { getContext: () => ({ extensionSettings: {} }) };
  const cleanPromiseMidOpen = cleanExtension();
  idbOpenDelayGate = null;
  releaseOpenGate();
  await assert.rejects(() => inFlightGetDuringClean, /tombstoned/i);
  await cleanPromiseMidOpen;
  delete globalThis.SillyTavern;
  assert.ok(idbClosedOnTombstoneCount > countBeforeMidOpen, 'Mid-open connection immediately closed on tombstone without transaction');
  allowLocalIdbOpen();

  // 14d. Multi-MB (> 2.5 MB, 40x WHATWG TransformStream 64KB highWaterMark) Gzip Backpressure Anti-Deadlock Regression
  //      Verifies BOTH `gzipStringNative` (`settings/save`) and `buildCompressedCharacterPrefix` (`characters/get`)
  //      pipe & drain concurrently via `Blob.stream().pipeThrough(CompressionStream)` with zero backpressure hang!
  const multiMbChunk = Array.from({ length: 12000 }, (_, idx) => `entry_${idx}_${(idx * 2654435761) >>> 0}`).join('|');
  const multiMbSettingsJson = JSON.stringify({
    preset: multiMbChunk.repeat(10),
    version: '1.5.0',
  });
  assert.ok(multiMbSettingsJson.length > 2_200_000, 'Multi-MB settings regression fixture exceeds 2.2 MB');
  const gzMultiMbSettings = await gzipStringNative(multiMbSettingsJson, 2000);
  assert.ok(gzMultiMbSettings && gzMultiMbSettings.gzipBytes > 0 && gzMultiMbSettings.gzipBytes < gzMultiMbSettings.rawBytes, 'Multi-MB settings Gzip completed without backpressure deadlock');

  const multiMbCardBuf = new TextEncoder().encode(
    JSON.stringify({
      name: '巨型回归卡',
      avatar: 'giant_regression.png',
      data: { character_book: { content: multiMbChunk.repeat(12) } },
      json_data: JSON.stringify({ name: '巨型回归卡' }),
      chat: '巨型回归卡 - 存档',
      date_added: 1,
      chat_size: 2,
      date_last_chat: 3,
    })
  ).buffer;
  assert.ok(multiMbCardBuf.byteLength > 2_600_000, 'Multi-MB card regression fixture exceeds 2.6 MB');
  const multiMbPrefix = await buildCompressedCharacterPrefix(multiMbCardBuf, 3000);
  assert.ok(multiMbPrefix && multiMbPrefix.compressedBytes > 0, 'Multi-MB character card prefix Gzip completed without backpressure deadlock');
  const multiMbDecomp = await gunzipToArrayBufferSafe(multiMbPrefix.prefixGzipBytes, 3000);
  assert.ok(multiMbDecomp && multiMbDecomp.byteLength > 2_500_000, 'Multi-MB character card prefix gunzip roundtrip intact');

  // 15. v1.5.1 Four-State BaiBaoKu Health Sentinel, Loopback Priority, Transient Non-Poisoning,
  //     24h Negative Cache + Manual Bypass, Regression Alert + Baseline Reset, & +1200ms Lifecycle Cancellation
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('dev.localhost'), true);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('111.229.209.136'), false);
  assert.equal(isLoopbackHost('tavern.example.com'), false);

  let bbkFetchHits = 0;
  let bbkMockMode = '404';
  const mockBbkFetch = async (url, opts) => {
    assert.equal(url, '/api/plugins/baibaoku/v1/status', 'Must probe real /api/plugins/baibaoku/v1/status endpoint');
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.cache, 'no-store');
    bbkFetchHits += 1;
    if (bbkMockMode === 'online') {
      return new Response(
        JSON.stringify({ ok: true, data: { version: '0.7.5', driver: { available: true, name: 'sqlite-vec' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (bbkMockMode === 'degraded') {
      return new Response(
        JSON.stringify({ ok: true, data: { version: '0.7.5', driver: { available: false, error: 'ERR_DLOPEN_FAILED' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (bbkMockMode === '502_html') {
      return new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
    }
    if (bbkMockMode === '302_redirect') {
      return /** @type {any} */ ({ status: 0, type: 'opaqueredirect', redirected: false, headers: new Headers() });
    }
    return new Response('Not Found', { status: 404 });
  };

  // 15a. `[P1-3]` Stale `extensionSettings.baibai_book` residue WITHOUT live `bbs_generateInterceptor` / DOM host
  //      MUST NOT mark `baibaiBook: true` and MUST NOT trigger automatic network probing on remote hosts!
  const staleResidueBridge = new DualEndCompatBridge(
    () => ({ extensionSettings: { baibai_book: { enabled: false } } }),
    { hostnameOverride: '111.229.209.136', fetchFn: mockBbkFetch, winOverride: {}, docOverride: null }
  );
  await staleResidueBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(staleResidueBridge.peerExtensions.baibaiBook, false, '[P1-3] Stale extensionSettings.baibai_book must NOT false-positive');
  assert.equal(bbkFetchHits, 0, '[P1-3] Remote host without live BaiBaiBook must NOT auto-probe');

  // 15b. Remote Cloud host WITH live `bbs_generateInterceptor`:
  //      - First test `502_html` & `302_redirect` -> `transient` state, ZERO 24h negative-cache poisoning!
  const cloudWin = { bbs_generateInterceptor: () => {} };
  const cloudBridge = new DualEndCompatBridge(
    () => ({ extensionSettings: {} }),
    { hostnameOverride: '111.229.209.136', fetchFn: mockBbkFetch, winOverride: cloudWin, docOverride: null }
  );
  await cloudBridge.kvSet('__meta__', 'baibaoku_probe_v2', { online: false, probedAt: '2026-12-14T00:00:00Z' });
  bbkMockMode = '502_html';
  await cloudBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(bbkFetchHits, 1);
  assert.equal(cloudBridge.baibaokuState, 'transient', '[P1-2] 502 HTML classified as transient');
  assert.equal(await cloudBridge.kvGet('__meta__', PROBE_CACHE_KEY), null, '[P1-2] Transient 502 must NOT write negative cache');

  bbkMockMode = '302_redirect';
  await cloudBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(bbkFetchHits, 2, '[P1-2] Next auto-probe still runs because transient did not write 24h negative cache');
  assert.equal(cloudBridge.baibaokuState, 'transient');

  // 15c. Genuine `404` when never online -> writes 24h `not_installed` negative cache (skips 2nd auto-probe),
  //      AND manual probe (`manualNetworkProbe: true`) bypasses 24h negative cache!
  bbkMockMode = '404';
  await cloudBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(bbkFetchHits, 3);
  assert.equal(cloudBridge.baibaokuState, 'not_installed');
  assert.equal(await cloudBridge.kvGet('__meta__', 'baibaoku_probe_v2'), null, 'Legacy v2 dirty cache purged');
  await cloudBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(bbkFetchHits, 3, '24h not_installed negative cache prevented redundant auto-probe 404');

  // User installs `sillytavern-baibaoku` and clicks `#st-deo-probe-bbk` (`manualNetworkProbe: true`) -> bypasses 24h cache!
  bbkMockMode = 'online';
  const onlineDiag = await cloudBridge.probeEnvironment({ manualNetworkProbe: true });
  assert.equal(bbkFetchHits, 4, '[P1-2] Manual probe bypassed 24h negative cache');
  assert.equal(onlineDiag.baibaokuOnline, true);
  assert.equal(onlineDiag.baibaokuState, 'online');
  assert.equal(onlineDiag.baibaokuVersion, '0.7.5');
  assert.equal(onlineDiag.baibaokuDriverName, 'sqlite-vec');
  assert.equal(onlineDiag.everConfirmedOnline, true);

  // 15d. Driver crash (`available: false`) -> `degraded` state!
  bbkMockMode = 'degraded';
  const degradedDiag = await cloudBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(degradedDiag.baibaokuOnline, false);
  assert.equal(degradedDiag.baibaokuState, 'degraded');
  assert.equal(degradedDiag.baibaokuError, 'ERR_DLOPEN_FAILED');
  assert.equal(degradedDiag.everConfirmedOnline, true, 'everConfirmedOnline baseline preserved across driver failure');

  // 15e. Transient 302 redirect while `everConfirmedOnline === true` -> MUST NOT false-alarm `regression_offline`!
  bbkMockMode = '302_redirect';
  const transientAfterOnline = await cloudBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(transientAfterOnline.baibaokuState, 'transient', '[P1-2] SSO redirect must NOT trigger regression_offline');

  // 15f. Server update resets `enableServerPlugins: false` -> `/v1/status` returns `404` -> triggers `regression_offline`,
  //      and `resetBaiBaoKuAlertBaseline()` clears the alarm cleanly!
  bbkMockMode = '404';
  const regressedDiag = await cloudBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(regressedDiag.baibaokuState, 'regression_offline');
  assert.equal(regressedDiag.everConfirmedOnline, true);

  // `[P2-1]` Loopback (`127.0.0.1`) strictly outranks `everConfirmedOnline === true` on automatic background probes!
  const hitsBeforeLoopback = bbkFetchHits;
  const localLoopbackBridge = new DualEndCompatBridge(
    () => ({ extensionSettings: {} }),
    { hostnameOverride: '127.0.0.1', fetchFn: mockBbkFetch, winOverride: cloudWin, docOverride: null }
  );
  await localLoopbackBridge.probeEnvironment({ autoBackgroundProbe: true });
  assert.equal(bbkFetchHits, hitsBeforeLoopback, '[P2-1] Loopback 127.0.0.1 never auto-probes even when everConfirmedOnline=true in IDB');

  const afterResetDiag = await cloudBridge.resetBaiBaoKuAlertBaseline();
  assert.equal(afterResetDiag.everConfirmedOnline, false);
  assert.equal(afterResetDiag.baibaokuState, 'not_installed');

  // 15g. `bootRuntime()` + immediate `disableExtension()` cancels the `+1200ms` sentinel timer cleanly
  let strayBootProbes = 0;
  const origGlobalFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    if (String(u).includes('/api/plugins/baibaoku/')) strayBootProbes += 1;
    return origGlobalFetch ? origGlobalFetch(u, init) : new Response('{}', { status: 200 });
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {},
      eventTypes: {},
      eventSource: { on() {}, removeListener() {} },
    }),
  };
  await bootRuntime();
  disableExtension();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(strayBootProbes, 0);
  delete globalThis.SillyTavern;
  globalThis.fetch = origGlobalFetch;

  delete globalThis.indexedDB;

  console.log(`ALL_V1_5_1_TESTS_PASSED (15 suites | 4-state BaiBaoKu sentinel + HEAD-ETag IDB cache + 0-copy streams + 0 backpressure deadlock + 0 layout-thrash | 5000 lorebook entries in ${elapsedMs.toFixed(2)}ms)`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
