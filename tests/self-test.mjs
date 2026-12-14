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
import { NetworkSaveOptimizer, fastFingerprint, gzipStringNative } from '../src/network-optimizer.js';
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

  console.log(`ALL_V1_2_TESTS_PASSED (10 suites | 5000 lorebook entries in ${elapsedMs.toFixed(2)}ms | gzip ${gz.rawBytes}B -> ${gz.gzipBytes}B)`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
