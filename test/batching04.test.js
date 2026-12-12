// 0.4.0 batching: defaults, compression threshold, fallback, retries, ikeys, buffer bound, opt-out,
// and a mock server that stores part of a batch before a 503 (the engine's lane-commit case).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import {
  EzStat, MAX_BUFFER_POINTS, COMPRESS_MIN_POINTS, FLUSH_INTERVAL_MS, MAX_BATCH_POINTS,
  FAST_FLUSH_INTERVAL_MS, MAX_FLUSH_INTERVAL_MS, backoffMs, batchIkey,
} from "../index.js";
import { Stub, KEY, sleep } from "./helpers.js";

const IKEY_RE = /^[A-Za-z0-9_-]{1,32}$/;

async function withStub(t, run) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  return run(stub);
}

function client(stub, opts = {}) {
  return new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, backoffBaseMs: 20, ...opts });
}

test("batching is on by default; the constants are the 0.4 spec", () => {
  const ez = new EzStat(KEY);
  assert.ok(ez._batcher, "no option: batching on");
  assert.equal(FLUSH_INTERVAL_MS, 10000);
  assert.equal(FAST_FLUSH_INTERVAL_MS, 1000);
  assert.equal(MAX_FLUSH_INTERVAL_MS, 30000);
  assert.equal(MAX_BATCH_POINTS, 1000);
  assert.equal(COMPRESS_MIN_POINTS, 10);
  assert.equal(new EzStat(KEY, { batching: false })._batcher, null);
  assert.equal(new EzStat(KEY, { batch: false })._batcher, null);
});

test("opt-out: batch: false sends each point at once on /ez", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { batch: false });
  const answer = await ez.count("now", 3);
  assert.deepEqual(answer, { status: 200, msg: "ok" });
  assert.equal(stub.requests.length, 1);
  assert.equal(stub.requests[0].url, "/ez");
  assert.match(stub.requests[0].body, /stat=now/);
}));

test("explicit flush sends at once, before the flush timer", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  await ez.count("f");
  const t0 = performance.now();
  await ez.flush();
  assert.equal(stub.requests.length, 1);
  assert.ok(performance.now() - t0 < 1000);
  await ez.close();
}));

test("compression threshold: 9 points plain, 10 points zstd level 3", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  for (let i = 0; i < COMPRESS_MIN_POINTS - 1; i += 1) await ez.count(`p${i}`);
  await ez.flush();
  for (let i = 0; i < COMPRESS_MIN_POINTS; i += 1) await ez.count(`q${i}`);
  await ez.flush();
  const [a, b] = await stub.waitRequests(2);
  assert.equal(a.zstd, false);
  assert.equal(a.headers["content-encoding"], undefined);
  assert.equal(a.items().length, 9);
  assert.equal(b.zstd, true);
  assert.equal(b.headers["content-encoding"], "zstd");
  assert.equal(b.items().length, 10);
  // The wire body is a zstd frame of the JSON.
  const again = zlib.zstdCompressSync(Buffer.from(b.body), { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });
  assert.equal(b.wireBytes, again.length);
  await ez.close();
}));

test("compress: false never compresses", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { compress: false });
  for (let i = 0; i < 50; i += 1) await ez.count(`p${i}`);
  await ez.flush();
  const [a] = await stub.waitRequests(1);
  assert.equal(a.zstd, false);
  await ez.close();
}));

for (const status of [415, 400]) {
  test(`a ${status} to a zstd body: the same batch goes again plain, and later ones stay plain`, async (t) => withStub(t, async (stub) => {
    stub.script.push({ status, headers: {}, body: '{"status":"error","msg":"unsupported"}' });
    const ez = client(stub);
    for (let i = 0; i < 20; i += 1) await ez.count(`p${i}`);
    await ez.flush();
    for (let i = 0; i < 20; i += 1) await ez.count(`r${i}`);
    await ez.flush();
    const [a, b, c] = await stub.waitRequests(3);
    assert.equal(a.zstd, true);
    assert.equal(b.zstd, false);
    assert.equal(a.body, b.body, "same token, same ikeys");
    assert.equal(c.zstd, false, "compression stays off for this client");
    assert.deepEqual(ez.stats(), { sent: 40, failed: 0, dropped: 0 });
    await ez.close();
  }));
}

test("a plain 400 (not compressed) is not retried", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 400, headers: {}, body: '{"status":"error","msg":"bad"}' });
  const ez = client(stub);
  await ez.count("x");
  await ez.flush();
  await sleep(100);
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
  await ez.close();
}));

test("retry classification: 502, 504 and 429/503 with Retry-After retried; 400, 401, 403, 404, 409, 413, 422 and 500 not", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { compress: false });
  for (const status of [429, 502, 503, 504]) {
    stub.requests.length = 0;
    const headers = status === 429 || status === 503 ? { "Retry-After": "0" } : {};
    stub.script.push({ status, headers, body: '{"status":"error"}' });
    await ez.count("r");
    await ez.flush();
    assert.equal(stub.requests.length, 2, `HTTP ${status} should be retried once then accepted`);
  }
  for (const status of [400, 401, 403, 404, 409, 413, 422, 500]) {
    stub.requests.length = 0;
    stub.script.push({ status, headers: {}, body: '{"status":"error"}' });
    await ez.count("n");
    await ez.flush();
    await sleep(60);
    assert.equal(stub.requests.length, 1, `HTTP ${status} must not be retried`);
  }
  await ez.close();
}));

test("Retry-After is honoured over the backoff", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 429, headers: { "Retry-After": "1" }, body: '{"status":"error"}' });
  const ez = client(stub, { timeoutMs: 4000 });
  await ez.count("r");
  await ez.flush();
  const [a, b] = await stub.waitRequests(2);
  assert.ok(b.t - a.t >= 1000, `${b.t - a.t} ms`);
  await ez.close();
}));

test("backoff grows exponentially, is capped and has jitter", () => {
  assert.equal(backoffMs(1, () => 0), 500);
  assert.equal(backoffMs(1, () => 1), 1000);
  assert.equal(backoffMs(2, () => 0), 1000);
  assert.equal(backoffMs(3, () => 1), 4000);
  assert.equal(backoffMs(20, () => 1), 30000);
  assert.ok(backoffMs(2) >= 1000 && backoffMs(2) <= 2000);
});

test("ikeys: one token per batch, one ikey per point, the same on every retry", async (t) => withStub(t, async (stub) => {
  stub.script.push(
    { status: 503, headers: { "Retry-After": "0" }, body: '{"status":"error"}' },
    "reset",
    { status: 429, headers: { "Retry-After": "0" }, body: '{"status":"error"}' },
  );
  const ez = client(stub);
  for (let i = 0; i < 30; i += 1) await ez.value(`v${i % 3}`, i);
  await ez.flush(5000);
  const reqs = await stub.waitRequests(4);
  const bodies = reqs.map((r) => JSON.parse(r.body));
  for (const b of bodies) assert.deepEqual(b, bodies[0]);
  const ikeys = bodies[0].data.map((p) => p.ikey);
  assert.equal(new Set(ikeys).size, 30);
  for (const k of ikeys) assert.match(k, IKEY_RE);
  const [sender, seq] = bodies[0].batch.split(":");
  assert.match(sender, /^[0-9a-f]{32}$/);
  assert.equal(ikeys[7], batchIkey(ikeys[0].slice(0, 16), Number(seq), 7));
  assert.deepEqual(ez.stats(), { sent: 30, failed: 0, dropped: 0 });
  await ez.close();
}));

test("batchIkey stays within the server's ikey rule at the largest seq and index", () => {
  const k = batchIkey("abcdefghijklmn_-", Number.MAX_SAFE_INTEGER, 999);
  assert.match(k, IKEY_RE);
});

test("the buffer is bounded: overflow drops the oldest, counts it and calls onDrop", async (t) => withStub(t, async (stub) => {
  const drops = [];
  const ez = client(stub, { onDrop: (n, total) => drops.push([n, total]) });
  const b = ez._batcher;
  b._schedule = () => {}; // hold everything in the buffer for this test
  for (let i = 0; i < MAX_BUFFER_POINTS + 25; i += 1) await ez.count(`s${i}`);
  assert.equal(b._queue.length, MAX_BUFFER_POINTS);
  assert.equal(ez.dropped, 25);
  assert.equal(ez.stats().dropped, 25);
  assert.equal(drops.length, 25);
  assert.deepEqual(drops.at(-1), [1, 25]);
  assert.ok(b._queue[0].data.includes('"s25"'), "the oldest were dropped");
  b._queue.length = 0;
  b._qBytes = 0;
  await ez.close();
}));

// -- integration: a mock engine that dedupes on (stat, t, ikey) and can store part of a batch --

class DedupeEngine {
  constructor() {
    this.stored = new Map(); // "stat|t|ikey" -> count of inserts attempted
    this.rows = 0; // rows actually kept
    this.offeredInserts = 0; // rows the engine tried to insert, copies included
    this.maxPoints = 0; // the largest request the engine saw
    this.plan = []; // per request: "ok" | "partial503" | "reset-after-store"
    this.requests = 0;
    this.server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        this.requests += 1;
        let raw = Buffer.concat(chunks);
        if (req.headers["content-encoding"] === "zstd") raw = zlib.zstdDecompressSync(raw);
        const body = JSON.parse(raw.toString("utf8"));
        this.maxPoints = Math.max(this.maxPoints, body.data.length);
        const action = this.plan.length ? this.plan.shift() : "ok";
        // "Lanes": every other point is in a lane that commits before the 503.
        const points = action === "partial503" ? body.data.filter((_, i) => i % 2 === 0) : body.data;
        for (const p of points) {
          assert.ok(p.ikey && /^[A-Za-z0-9_-]{1,32}$/.test(p.ikey), "every batched point carries a valid ikey");
          const k = `${p.stat}|${p.t}|${p.ikey}`;
          this.offeredInserts += 1;
          if (!this.stored.has(k)) { this.stored.set(k, 0); this.rows += 1; }
          this.stored.set(k, this.stored.get(k) + 1);
        }
        if (action === "partial503") {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "0" });
          res.end('{"status":"error","msg":"lane commit failed"}');
          return;
        }
        if (action === "reset-after-store") { req.socket.destroy(); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"status":200,"msg":"ok"}');
      });
    });
  }
  async start() {
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }
  async stop() {
    this.server.closeAllConnections?.();
    await new Promise((r) => this.server.close(r));
  }
  dups() {
    let d = 0;
    for (const n of this.stored.values()) d += n - 1;
    return d; // copies the dedupe dropped
  }
}

test("integration: partial 503s and resets after store give no duplicates and deliver every point after retry", async (t) => {
  const engine = await new DedupeEngine().start();
  t.after(() => engine.stop());
  // 2,500 points: several batches, a partial 503 or a reset-after-store on most requests.
  engine.plan = ["partial503", "ok", "reset-after-store", "partial503", "partial503", "ok",
    "reset-after-store", "ok", "partial503", "ok", "partial503", "ok", "partial503", "ok"];
  const ez = new EzStat(KEY, { baseUrl: engine.url, timeoutMs: 2000, backoffBaseMs: 10 });
  const offered = 2500;
  for (let i = 0; i < offered; i += 1) await ez.count(`stat_${i % 7}`, 1);
  await ez.close(20000);
  const st = ez.stats();
  assert.equal(st.sent, offered, JSON.stringify(st));
  assert.equal(st.failed, 0);
  assert.equal(engine.rows, offered, "stored = offered: all points delivered");
  assert.ok(engine.dups() > 0, "the retries really re-sent stored points");
  assert.ok(engine.maxPoints <= MAX_BATCH_POINTS, `a request carried ${engine.maxPoints} points`);
  // Each distinct (stat, t, ikey) is kept once: 0 dups in storage.
  assert.equal(engine.stored.size, offered);
});
