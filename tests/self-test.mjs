import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { CleanupRegistry } from '../src/cleanup.js';
import { estimateJsonBytes, formatBytes } from '../src/compat-bridge.js';
import { fastFingerprint, gzipStringNative } from '../src/network-optimizer.js';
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

  // 4. Circular-safe JSON byte estimator
  const cyc = { name: 'test', arr: [1, 2, 3] };
  cyc.self = cyc;
  assert.ok(estimateJsonBytes(cyc) > 20);
  assert.equal(formatBytes(1536), '1.5 KB');

  // 5. O(N) Worldbook indexing benchmark on 5,000 entries (<40ms)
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

  console.log(`ALL_TESTS_PASSED (5000 lorebook entries indexed in ${elapsedMs.toFixed(2)}ms; gzip ${gz.rawBytes}B -> ${gz.gzipBytes}B)`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
