// 0.4.1 flush jitter: each timed flush waits the client's flush interval x U(1 - j, 1 + j),
// j = flushJitter (default 0.2: 8-12 s on the 10 s default), drawn again for every flush; 0 turns
// it off; size-triggered flushes never wait. The drawn wait is not clamped to 30 s.
// The draw's source is injectable (flushWaitMs(…, random), or the batcher's _random).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EzStat, FLUSH_INTERVAL_MS, FLUSH_JITTER, MAX_FLUSH_JITTER, MAX_FLUSH_INTERVAL_MS,
  MAX_BATCH_POINTS, MAX_BATCH_BYTES, VERSION, USER_AGENT, flushJitterOption, flushWaitMs,
} from "../index.js";
import { Stub, KEY, sleep } from "./helpers.js";

async function withStub(t, run) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  return run(stub);
}

function client(stub, opts = {}) {
  return new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, backoffBaseMs: 20, ...opts });
}

/** A seeded generator in [0, 1) (mulberry32), so the statistics below are reproducible. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Plays the given values in turn, then repeats the last one. */
function sequence(...values) {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

test("0.4.1: version, defaults and constants", () => {
  assert.equal(VERSION, "0.4.1");
  assert.equal(USER_AGENT, "ezstat-js/0.4.1");
  assert.equal(FLUSH_INTERVAL_MS, 10000);
  assert.equal(FLUSH_JITTER, 0.2);
  assert.equal(MAX_FLUSH_JITTER, 0.5);
  assert.equal(new EzStat(KEY).flushJitter, 0.2, "default 0.2");
  assert.equal(new EzStat(KEY, { flushJitter: 0 }).flushJitter, 0);
  assert.equal(new EzStat(KEY, { flushJitter: 0.1 }).flushJitter, 0.1);
});

test("flushJitter is clamped to 0..0.5; anything not a finite number is the default", () => {
  assert.equal(flushJitterOption(0.9), 0.5);
  assert.equal(flushJitterOption(0.5), 0.5);
  assert.equal(flushJitterOption(-1), 0);
  assert.equal(flushJitterOption(0), 0);
  assert.equal(flushJitterOption(0.35), 0.35);
  for (const v of [undefined, null, NaN, Infinity, -Infinity, "0.3", true, {}]) {
    assert.equal(flushJitterOption(v), FLUSH_JITTER, String(v));
  }
  assert.equal(new EzStat(KEY, { flushJitter: 2 }).flushJitter, 0.5);
  assert.equal(new EzStat(KEY, { flushJitter: -0.3 }).flushJitter, 0);
  assert.equal(new EzStat(KEY, { flushJitter: "x" }).flushJitter, 0.2);
});

test("range: every wait is within interval x [0.8, 1.2]; the ends map to the bounds", () => {
  assert.equal(flushWaitMs(10000, 0.2, () => 0), 8000);
  assert.equal(flushWaitMs(10000, 0.2, () => 0.5), 10000);
  const top = flushWaitMs(10000, 0.2, () => 1 - 2 ** -53);
  assert.ok(top > 11999.99 && top <= 12000, String(top));
  // A source that strays outside [0, 1) cannot push the wait outside the band.
  assert.equal(flushWaitMs(10000, 0.2, () => -5), 8000);
  assert.equal(flushWaitMs(10000, 0.2, () => 7), 12000);
  assert.equal(flushWaitMs(10000, 0.2, () => NaN), 10000);
  // The clamp applies here too: 0.9 acts as 0.5.
  assert.equal(flushWaitMs(10000, 0.9, () => 0), 5000);
  const rand = seeded(41);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < 20000; i += 1) {
    const w = flushWaitMs(FLUSH_INTERVAL_MS, FLUSH_JITTER, rand);
    min = Math.min(min, w);
    max = Math.max(max, w);
  }
  assert.ok(min >= 8000 && max <= 12000, `${min}..${max}`);
  // And the band is used, not just one corner of it.
  assert.ok(min < 8010 && max > 11990, `${min}..${max}`);
});

test("mean: the waits average the interval (seeded and Math.random)", () => {
  for (const rand of [seeded(7), Math.random]) {
    let sum = 0;
    const n = 20000;
    for (let i = 0; i < n; i += 1) sum += flushWaitMs(FLUSH_INTERVAL_MS, 0.2, rand);
    const mean = sum / n;
    // sd of U(8000, 12000) is 1155 ms; the sd of a 20,000-draw mean is 8.2 ms.
    assert.ok(Math.abs(mean - 10000) < 100, String(mean));
  }
});

test("0 disables: every wait is exactly the interval, whatever the draw", () => {
  for (const r of [0, 0.25, 0.5, 0.999]) assert.equal(flushWaitMs(FLUSH_INTERVAL_MS, 0, () => r), 10000);
  const ez = new EzStat(KEY, { flushJitter: 0 });
  ez._batcher._random = () => 0; // would be 8 s with jitter on
  assert.equal(ez._batcher._flushWait(), FLUSH_INTERVAL_MS);
});

test("the wait is drawn again for every flush, not once per process", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const draws = [];
  const source = sequence(0, 0.5, 0.75, 0.25);
  ez._batcher._random = () => { const r = source(); draws.push(r); return r; };
  const waits = [];
  for (let i = 0; i < 4; i += 1) {
    await ez.count(`d${i}`);
    waits.push(ez._batcher._flushWait());
    assert.equal(ez._batcher._flushWait(), waits[i], "stable until the batch is taken");
    await ez.flush();
  }
  assert.deepEqual(waits, [8000, 10000, 11000, 9000]);
  assert.equal(draws.length, 4, "one draw per flush");
  assert.equal(stub.requests.length, 4);
  await ez.close();
}));

test("clients started together get different waits", () => {
  const waits = new Set();
  for (let i = 0; i < 50; i += 1) waits.add(new EzStat(KEY)._batcher._flushWait());
  assert.ok(waits.size > 40, `only ${waits.size} distinct waits of 50`);
  for (const w of waits) assert.ok(w >= 8000 && w <= 12000, String(w));
});

test("the drawn wait follows the interval in use, and is not clamped to 30 s", () => {
  // Fast mode and an explicit interval are what the wait is drawn around.
  const fast = new EzStat(KEY, { fast: true });
  fast._batcher._random = () => 0;
  assert.equal(fast._batcher._flushWait(), 800);
  const explicit = new EzStat(KEY, { flushIntervalMs: 20000 });
  explicit._batcher._random = () => 1;
  assert.equal(explicit._batcher._flushWait(), 24000);
  // The interval is clamped to 30 s; the wait drawn around it is not.
  const longest = new EzStat(KEY, { flushIntervalMs: 60000 });
  assert.equal(longest.flushIntervalMs, MAX_FLUSH_INTERVAL_MS);
  longest._batcher._random = () => 1;
  assert.equal(longest._batcher._flushWait(), 36000);
});

test("timed flush follows the drawn wait: low draw goes before 10 s, high draw after", async (t) => withStub(t, async (stub) => {
  const early = client(stub);
  early._batcher._random = () => 0; // 8 s
  const t0 = performance.now();
  await early.count("early");
  const [a] = await stub.waitRequests(1, 12000);
  const tookA = a.t - t0;
  assert.ok(tookA >= 7800 && tookA < 8300, `low draw flushed after ${tookA} ms`);
  await early.close();

  const late = client(stub);
  late._batcher._random = () => 0.99; // 11.96 s
  const t1 = performance.now();
  await late.count("late");
  await sleep(11000);
  assert.equal(stub.requests.length, 1, "a high draw has not flushed at 11 s");
  const [, b] = await stub.waitRequests(2, 14000);
  const tookB = b.t - t1;
  assert.ok(tookB >= 11800 && tookB < 13000, `high draw flushed after ${tookB} ms`);
  await late.close();
}));

test("size flush unchanged: a full batch goes at once whatever the drawn wait", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { flushJitter: 0.5 });
  ez._batcher._random = () => 0.999; // a 15 s timed wait
  const t0 = performance.now();
  let queued = 0;
  while (stub.requests.length === 0 && queued < MAX_BATCH_POINTS) {
    assert.equal(await ez.count(`s${queued}`), true);
    queued += 1;
  }
  const [a] = await stub.waitRequests(1, 2000);
  assert.ok(a.t - t0 < 1000, `full batch waited ${a.t - t0} ms`);
  const n = a.items().length;
  assert.ok(n > 0 && n <= MAX_BATCH_POINTS, `${n} points`);
  // It went out because it was full: the point cap or the byte cap filled it.
  // Full by the point cap, or by the 64 KiB cap: the SDK counts each point with a conservative
  // ikey allowance, so the JSON actually sent can be well under 64 KiB; what shows the byte cap
  // filled it is that points were left waiting behind the batch.
  assert.ok(n === MAX_BATCH_POINTS || ez._batcher._queue.length > 0,
    `${n} points, ${Buffer.byteLength(a.body, "utf8")} bytes, ${ez._batcher._queue.length} left`);
  await ez.close();
}));
