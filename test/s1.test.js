// SDK 0.4 S1: the 10 s default flush interval, the per-client interval and its 30 s clamp, fast
// mode, the 1,000-point batch cap, the 64 KiB cap, and the statements the docs make. The tests
// that assert a scheduled wait or measure real time around the interval run with flushJitter 0,
// so the interval they set is the wait they see (test/jitter041.test.js covers the jitter).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EzStat, FLUSH_INTERVAL_MS, FAST_FLUSH_INTERVAL_MS, MAX_FLUSH_INTERVAL_MS, MAX_BATCH_POINTS,
  MAX_BATCH_BYTES, MAX_BUFFER_POINTS,
} from "../index.js";
import { Stub, KEY, sleep } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.join(here, "..");

async function withStub(t, run) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  return run(stub);
}

function client(stub, opts = {}) {
  return new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, backoffBaseMs: 20, ...opts });
}

/** The delays the batcher passes to setTimeout while `run` records points. */
async function scheduledWaits(run) {
  const delays = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (cb, ms, ...rest) => { delays.push(ms); return real(cb, ms, ...rest); };
  try {
    await run();
  } finally {
    globalThis.setTimeout = real;
  }
  return delays;
}

test("the default flush interval is 10 s, and the scheduled wait is exactly that", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { flushJitter: 0 });
  assert.equal(FLUSH_INTERVAL_MS, 10000);
  assert.equal(ez.flushIntervalMs, 10000);
  assert.equal(ez._batcher._flushIntervalMs, 10000);
  const delays = await scheduledWaits(() => ez.count("default"));
  assert.equal(delays.length, 1, JSON.stringify(delays));
  assert.ok(delays[0] <= 10000 && delays[0] > 9990, `scheduled wait ${delays[0]} ms`);
  assert.equal(stub.requests.length, 0, "nothing goes out before the interval");
  await ez.close();
}));

test("flushJitter 0: every scheduled wait is the flush interval", async (t) => withStub(t, async (stub) => {
  const clients = [];
  const delays = await scheduledWaits(async () => {
    for (let i = 0; i < 20; i += 1) {
      const ez = client(stub, { flushIntervalMs: 5000, flushJitter: 0 });
      clients.push(ez);
      await ez.count(`j${i}`);
    }
  });
  assert.equal(delays.length, 20, JSON.stringify(delays));
  for (const ms of delays) assert.ok(ms <= 5000 && ms > 4990, `scheduled wait ${ms} ms`);
  assert.ok(Math.max(...delays) - Math.min(...delays) < 10, `waits: ${JSON.stringify(delays)}`);
  await Promise.all(clients.map((ez) => ez.close()));
}));

test("flushIntervalMs is honoured", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { flushIntervalMs: 300, flushJitter: 0 });
  assert.equal(ez.flushIntervalMs, 300);
  const delays = await scheduledWaits(() => ez.count("opt"));
  assert.equal(delays.length, 1, JSON.stringify(delays));
  assert.ok(delays[0] <= 300 && delays[0] > 290, `scheduled wait ${delays[0]} ms`);
  const t0 = performance.now();
  const [req] = await stub.waitRequests(1, 3000);
  assert.ok(req.t - t0 >= 200 && req.t - t0 < 2000, `sent after ${req.t - t0} ms`);
  assert.deepEqual(req.items().map((p) => p.stat), ["opt"]);
  await ez.close();
}));

test("a flush interval above 30 s is clamped to 30 s", async (t) => withStub(t, async (stub) => {
  assert.equal(MAX_FLUSH_INTERVAL_MS, 30000);
  const ez = client(stub, { flushIntervalMs: 60000, flushJitter: 0 });
  assert.equal(ez.flushIntervalMs, 30000);
  const delays = await scheduledWaits(() => ez.count("clamp"));
  assert.equal(delays.length, 1, JSON.stringify(delays));
  assert.ok(delays[0] <= 30000 && delays[0] > 29990, `scheduled wait ${delays[0]} ms`);
  await ez.close();
}));

test("zero, negative and non-numeric flush intervals use the default", () => {
  for (const value of [0, -1, -1000, NaN, "abc", "", true, {}, []]) {
    const ez = new EzStat(KEY, { flushIntervalMs: value });
    assert.equal(ez.flushIntervalMs, FLUSH_INTERVAL_MS, `flushIntervalMs: ${String(value)}`);
  }
  assert.equal(new EzStat(KEY, { flushIntervalMs: 30000 }).flushIntervalMs, 30000);
  assert.equal(new EzStat(KEY, { flushIntervalMs: 2500 }).flushIntervalMs, 2500);
});

test("fast mode uses a 1 s flush interval; an explicit interval wins over it", async (t) => withStub(t, async (stub) => {
  assert.equal(FAST_FLUSH_INTERVAL_MS, 1000);
  const fast = client(stub, { fast: true, flushJitter: 0 });
  assert.equal(fast.flushIntervalMs, 1000);
  const delays = await scheduledWaits(() => fast.count("fast"));
  assert.equal(delays.length, 1, JSON.stringify(delays));
  assert.ok(delays[0] <= 1000 && delays[0] > 990, `scheduled wait ${delays[0]} ms`);
  const t0 = performance.now();
  const [req] = await stub.waitRequests(1, 4000);
  assert.ok(req.t - t0 >= 850 && req.t - t0 < 3000, `sent after ${req.t - t0} ms`);
  assert.deepEqual(req.items().map((p) => p.stat), ["fast"]);
  await fast.close();

  const both = client(stub, { fast: true, flushIntervalMs: 5000, flushJitter: 0 });
  assert.equal(both.flushIntervalMs, 5000);
  const waits = await scheduledWaits(() => both.count("both"));
  assert.equal(waits.length, 1, JSON.stringify(waits));
  assert.ok(waits[0] <= 5000 && waits[0] > 4990, `scheduled wait ${waits[0]} ms`);
  await both.close();

  const invalid = client(stub, { fast: true, flushIntervalMs: 0 });
  assert.equal(invalid.flushIntervalMs, FLUSH_INTERVAL_MS);
  await invalid.close();
}));

test("early flush: 1,000 waiting points go out at once, in one request of 1,000", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const b = ez._batcher;
  // Small points, so the 64 KiB cap is not what fills the batch: the point count is. The queue
  // holds an item without its closing brace, as add() leaves it.
  const data = '{"stat":"a","count":1,"t":1';
  const push = () => {
    b._queue.push({ at: performance.now(), seq: b._queue.length + 1, data, bytes: 50 });
    b._qBytes += 50;
  };
  for (let i = 0; i < MAX_BATCH_POINTS - 1; i += 1) push();
  assert.equal(b._ready(), false, "999 points wait for the interval");
  push();
  assert.equal(b._ready(), true, "1,000 points are a full batch");
  const t0 = performance.now();
  b._schedule();
  const [req] = await stub.waitRequests(1, 2000);
  assert.ok(req.t - t0 < 1000, `sent after ${req.t - t0} ms, not after the 10 s interval`);
  assert.equal(req.items().length, MAX_BATCH_POINTS);
  assert.ok(Buffer.byteLength(req.body) <= MAX_BATCH_BYTES);
  assert.equal(b._queue.length, 0);
  await ez.close();
  assert.equal(stub.requests.length, 1);
}));

test("2,500 points never put more than 1,000 points in one request", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { flushIntervalMs: 300 });
  for (let i = 0; i < 2500; i += 1) assert.equal(await ez.count(`s${i}`), true);
  await ez.flush(20000);
  assert.equal(await stub.waitStoredPoints(2500, 20000), 2500);
  const reqs = stub.requests;
  assert.ok(reqs.length >= 2, `requests: ${reqs.length}`);
  for (const req of reqs) {
    assert.ok(req.items().length <= MAX_BATCH_POINTS, `${req.items().length} points in one request`);
    assert.ok(Buffer.byteLength(req.body) <= MAX_BATCH_BYTES);
  }
  assert.equal(reqs.reduce((sum, r) => sum + r.items().length, 0), 2500);
  await ez.close();
}));

test("a batch still goes out at once when the waiting points reach 64 KiB", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const b = ez._batcher;
  const name = "k".repeat(120);
  let queued = 0;
  while (!b._ready() && queued < 5000) {
    assert.equal(await ez.count(name), true);
    queued += 1;
  }
  assert.equal(b._ready(), true, "the waiting points reached the byte limit");
  assert.ok(queued < MAX_BATCH_POINTS, `the byte limit fired first, after ${queued} points`);
  const t0 = performance.now();
  const [req] = await stub.waitRequests(1, 2000);
  assert.ok(req.t - t0 < 1000, `sent after ${req.t - t0} ms, not after the 10 s interval`);
  const items = req.items();
  assert.ok(items.length > 0 && items.length <= MAX_BATCH_POINTS, `${items.length} points`);
  assert.ok(Buffer.byteLength(req.body) <= MAX_BATCH_BYTES);
  await ez.close();
}));

test("explicit flush and close still send, whatever the flush interval", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  await ez.count("f1");
  await ez.flush();
  await stub.waitRequests(1, 2000);
  await ez.value("f2", 2);
  await ez.close();
  const reqs = await stub.waitRequests(2, 2000);
  assert.deepEqual(reqs.map((r) => r.items().map((p) => p.stat)), [["f1"], ["f2"]]);
  assert.equal(await ez.count("f3"), false, "a closed client refuses new points");
  assert.deepEqual(ez.stats(), { sent: 2, failed: 1, dropped: 0 });
}));

test("every point keeps the second it was recorded, and a retry re-sends the same t", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 502, headers: {}, body: '{"status":"error"}' });
  const ez = client(stub, { timeoutMs: 5000 });
  const recorded = Math.floor(Date.now() / 1000);
  await ez.count("kept", 1);
  await sleep(1100); // the clock moves on: a re-stamped point would carry a later t
  await ez.flush(10000);
  const [first, second] = await stub.waitRequests(2, 5000);
  assert.equal(first.body, second.body, "the retry sends the same bytes");
  assert.equal(second.items()[0].t, first.items()[0].t, "the retry carries the same t");
  assert.ok(first.items()[0].t >= recorded && first.items()[0].t <= recorded + 2,
    `t = ${first.items()[0].t}, recorded at ${recorded}`);
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

test("the buffer is still bounded at 10,000 points and a batch fits in it", async (t) => withStub(t, async (stub) => {
  const drops = [];
  const ez = client(stub, { onDrop: (n, total) => drops.push([n, total]) });
  const b = ez._batcher;
  b._schedule = () => {}; // hold everything in the buffer for this test
  for (let i = 0; i < MAX_BUFFER_POINTS + 250; i += 1) await ez.count(`o${i}`);
  assert.equal(b._queue.length, MAX_BUFFER_POINTS);
  assert.equal(ez.dropped, 250);
  assert.equal(ez.stats().dropped, 250);
  assert.equal(drops.length, 250);
  assert.deepEqual(drops.at(-1), [1, 250]);
  assert.ok(b._queue[0].data.includes('"o250"'), "the oldest were dropped");
  const batch = b._takeBatch();
  assert.ok(batch.n > 0 && batch.n <= MAX_BATCH_POINTS, `${batch.n} points`);
  assert.equal(b._queue.length, MAX_BUFFER_POINTS - batch.n);
  b._queue.length = 0;
  b._qBytes = 0;
  await ez.close();
}));

test("the README and the CHANGELOG state the new defaults and the two warnings", () => {
  const flat = (name) => fs.readFileSync(path.join(pkg, name), "utf8").replace(/\s+/g, " ");
  const readme = flat("README.md");
  const changelog = flat("CHANGELOG.md");
  for (const doc of [readme, changelog]) {
    for (const sentence of [
      "Alert delay can be up to the flush interval; use fast mode for alert-critical keys.",
      "Points still in the buffer when the process is killed or ends without a normal exit are not sent unless flush or close was called first.",
    ]) {
      assert.ok(doc.includes(sentence), `a doc lacks: ${sentence}`);
    }
  }
  assert.ok(readme.includes("1,000 points") && readme.includes("64 KiB") && readme.includes("10 seconds"));
  assert.ok(changelog.includes("1,000 points") && changelog.includes("64 KiB") && changelog.includes("10 s"));
  assert.ok(readme.includes("clamped to 30 seconds") && readme.includes("1 second flush interval"));
  assert.ok(changelog.includes("clamped to 30 s") && changelog.includes("1 s flush interval"));
  assert.ok(!/\$\d|paid plan|pricing|terms of/i.test(readme), "no pricing or terms wording in the README");
});
