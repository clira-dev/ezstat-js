// SDK 0.4.1 judge's ruling: a bare 429/503 is retried with backoff, then its points go back into
// the buffer (never failed). "do not retry" stays final. Local stubs only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EzStat } from "../index.js";
import { Stub, KEY, sleep } from "./helpers.js";

async function withStub(t, fn) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  await fn(stub);
}
function client(stub, opts = {}) {
  return new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, backoffBaseMs: 20, compress: false, ...opts });
}
const E = '{"status":"error"}';
const bare = (status) => ({ status, headers: {}, body: E });

for (const status of [503, 429]) {
  test(`a bare ${status} is retried and the points are stored exactly once`, async (t) => withStub(t, async (stub) => {
    stub.script.push(bare(status));
    const ez = client(stub);
    await ez.count("a");
    await ez.flush();
    assert.equal(stub.requests.length, 2);
    assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
    assert.equal(await stub.waitStoredPoints(1), 1);
    await ez.close();
  }));

  test(`a bare ${status} that never recovers: points go back with their t, failed stays 0, then stored once`, async (t) => withStub(t, async (stub) => {
    for (let i = 0; i < 5; i += 1) stub.script.push(bare(status));
    const ez = client(stub);
    const real = Date.now;
    Date.now = () => 1_700_000_000_000;
    try { for (let i = 0; i < 3; i += 1) await ez.value("v", i); } finally { Date.now = real; }
    const b = ez._batcher;
    clearTimeout(b._timer);
    b._timer = null;
    const batch = b._takeBatch();
    assert.deepEqual(await b._deliver(batch, null), { started: true });
    assert.equal(stub.requests.length, 5);
    assert.deepEqual(ez.stats(), { sent: 0, failed: 0, dropped: 0 });
    assert.equal(ez.batchPointsCap, 1000, "the cap is only lowered by 429 + Retry-After");
    assert.equal(b._pending(), 3);
    assert.ok(b._notBefore > performance.now(), "the client waits before it sends again");
    b._notBefore = 0;
    await ez.flush(10000); // the stub has recovered
    assert.deepEqual(ez.stats(), { sent: 3, failed: 0, dropped: 0 });
    assert.equal(await stub.waitStoredPoints(3), 3);
    const pts = stub.stored.flatMap((r) => r.items());
    assert.deepEqual(pts.map((p) => p.value), [0, 1, 2]);
    assert.ok(pts.every((p) => p.t === 1_700_000_000));
    await ez.close();
  }));
}

test("requeue on a full buffer drops only the oldest points, counted as dropped", async (t) => withStub(t, async (stub) => {
  for (let i = 0; i < 5; i += 1) stub.script.push(bare(503));
  const drops = [];
  const ez = client(stub, { onDrop: (n) => drops.push(n) });
  for (let i = 0; i < 10; i += 1) await ez.value("old", i);
  const b = ez._batcher;
  clearTimeout(b._timer);
  b._timer = null;
  b._schedule = () => {}; // no background sender: the test drives the batch by hand
  const batch = b._takeBatch(); // 10 points in flight
  for (let i = 0; i < 9995; i += 1) await ez.value("new", i); // buffer: 9,995 queued
  await b._deliver(batch, null);
  assert.equal(b._pending(), 10000);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 0, dropped: 5 });
  assert.deepEqual(drops, [5]);
  assert.equal(b._queue[0].data.includes('"value":5'), true, "the five oldest were dropped");
  b._queue = [];
  b._qBytes = 0;
  await ez.close(100);
}));

test("do not retry in the body of a 503 is final even without Retry-After", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: {}, body: '{"status":"error","msg":"Do not retry"}' });
  const ez = client(stub);
  await ez.count("a");
  await ez.flush();
  await sleep(100);
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
  await ez.close();
}));

test("no retry storm: after exhaustion the client waits, and the waits grow", async (t) => withStub(t, async (stub) => {
  for (let i = 0; i < 200; i += 1) stub.script.push(bare(503));
  const ez = client(stub, { backoffBaseMs: 40, flushInterval: 50 });
  await ez.count("a");
  const flushing = ez.flush(1500);
  await flushing;
  await sleep(1500);
  const ts = stub.requests.map((r) => r.t);
  assert.ok(ts.length >= 2 && ts.length <= 12, `${ts.length} requests in ~3 s`);
  const gaps = ts.slice(1).map((v, i) => v - ts[i]);
  assert.ok(gaps[1] > gaps[0] * 0.9 || gaps[2] > gaps[0], `gaps ${gaps.join(",")}`);
  assert.equal(ez.stats().failed, 0);
  await ez.close(100);
}));
