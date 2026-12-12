// SDK 0.4.1 MUST 2 (retry classification) and MUST 3 (adaptive batch cap). Local stubs only.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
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

for (const status of [429, 503]) {
  test(`${status} with Retry-After is retried and then stored`, async (t) => withStub(t, async (stub) => {
    stub.script.push({ status, headers: { "Retry-After": "1" }, body: E });
    const ez = client(stub, { timeoutMs: 4000 });
    await ez.count("a");
    await ez.flush();
    assert.equal(stub.requests.length, 2);
    assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
    await ez.close();
  }));
}

test("a body saying do not retry is final, with or without Retry-After", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const body = '{"status":"error","msg":"Do Not Retry, status unknown"}';
  stub.script.push({ status: 503, headers: {}, body });
  await ez.count("a");
  await ez.flush();
  await sleep(100);
  assert.equal(stub.requests.length, 1);
  stub.requests.length = 0;
  stub.script.push({ status: 503, headers: { "Retry-After": "0" }, body });
  await ez.count("a");
  await ez.flush();
  await sleep(100);
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 2, dropped: 0 });
  await ez.close();
}));

test("502 and 504 without Retry-After and a timeout are still retried", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { timeoutMs: 300 });
  for (const action of [{ status: 502, headers: {}, body: E }, { status: 504, headers: {}, body: E }, "hang"]) {
    stub.requests.length = 0;
    stub.script.push(action);
    await ez.count("a");
    await ez.flush(5000);
    await stub.waitRequests(2, 3000);
    await sleep(50);
    assert.equal(stub.requests.length, 2, `${action.status ?? action} was not retried`);
  }
  assert.deepEqual(ez.stats(), { sent: 3, failed: 0, dropped: 0 });
  await ez.close();
}));

// A server that answers 429 + Retry-After to any batch of more than `limit` points.
async function heavyServer(t, limit, codeFor = () => 429) {
  const seen = [];
  const stored = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8")).data;
      seen.push(data.length);
      if (data.length > limit) {
        res.writeHead(codeFor(data), { "Retry-After": "0", "Content-Type": "application/json" });
        return res.end(E);
      }
      stored.push(...data);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":200,"msg":"ok"}');
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen, stored };
}

test("a batch over 100 points refused with 429 + Retry-After lowers the cap to 100 and every point is delivered", async (t) => {
  const srv = await heavyServer(t, 100);
  const ez = new EzStat(KEY, { baseUrl: srv.url, timeoutMs: 3000, compress: false });
  assert.equal(ez.batchPointsCap, 1000);
  for (let i = 0; i < 500; i += 1) await ez.value("v", i);
  await ez.flush(20000);
  assert.equal(ez.batchPointsCap, 100);
  assert.deepEqual(ez.stats(), { sent: 500, failed: 0, dropped: 0 });
  assert.equal(srv.stored.length, 500);
  assert.deepEqual([...srv.stored.map((p) => p.value)].sort((a, b) => a - b), Array.from({ length: 500 }, (_, i) => i));
  assert.deepEqual(srv.stored.map((p) => p.value), Array.from({ length: 500 }, (_, i) => i)); // order kept
  assert.ok(srv.seen.slice(1).every((n) => n <= 100));
  assert.equal(new Set(srv.stored.map((p) => p.ikey)).size, 500);
  assert.ok(srv.stored.every((p) => Number.isInteger(p.t) && p.t > 1.7e9));
  await ez.close();
});

test("the record time t of requeued points is kept", async (t) => {
  const srv = await heavyServer(t, 100);
  const ez = new EzStat(KEY, { baseUrl: srv.url, timeoutMs: 3000, compress: false });
  const real = Date.now;
  Date.now = () => 1_700_000_000_000;
  try { for (let i = 0; i < 150; i += 1) await ez.value("v", i); } finally { Date.now = real; }
  await ez.flush(20000);
  assert.equal(srv.stored.length, 150);
  assert.ok(srv.stored.every((p) => p.t === 1_700_000_000));
  await ez.close();
});

test("a client that never gets such a 429 keeps cap 1000", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  for (let i = 0; i < 300; i += 1) await ez.count("c");
  await ez.flush();
  assert.equal(ez.batchPointsCap, 1000);
  await ez.close();
}));

test("a 429 for a batch of exactly 100 points does not lower the cap and resends the same bytes", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 429, headers: { "Retry-After": "0" }, body: E });
  const ez = client(stub);
  for (let i = 0; i < 100; i += 1) await ez.value("v", i);
  await ez.flush();
  assert.equal(stub.requests.length, 2);
  assert.equal(stub.requests[0].body, stub.requests[1].body);
  assert.equal(ez.batchPointsCap, 1000);
  assert.deepEqual(ez.stats(), { sent: 100, failed: 0, dropped: 0 });
  await ez.close();
}));

test("requeued points obey the buffer bound: the oldest are dropped and counted", async (t) => {
  const srv = await heavyServer(t, 100);
  const dropped = [];
  const ez = new EzStat(KEY, { baseUrl: srv.url, timeoutMs: 3000, compress: false, onDrop: (n) => dropped.push(n) });
  for (let i = 0; i < 1000; i += 1) await ez.value("v", i); // 1000 queued, flush takes them as one batch
  const flushing = ez.flush(20000);
  for (let i = 1000; i < 10500; i += 1) await ez.value("v", i); // fills the buffer while it is out
  await flushing;
  const d = ez.stats().dropped;
  assert.ok(d >= 500, `dropped ${d}`);
  assert.equal(dropped.reduce((a, b) => a + b, 0), d);
  assert.equal(ez.stats().sent + d + ez.stats().failed, 10500);
  await ez.close();
});
