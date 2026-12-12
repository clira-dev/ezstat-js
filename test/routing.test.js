// L3 routing: a batch goes to the Rust batch endpoint (POST /ez/batch) first and falls back to
// the Node endpoint (POST /api/ez, today's request) only when the Rust attempt stored nothing.
// Every server here is a stub on 127.0.0.1; nothing leaves the machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { EzStat } from "../index.js";
import { Stub, KEY, sleep } from "./helpers.js";

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const E = '{"status":"error"}';

async function withStub(t, run) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  return run(stub);
}

/** Opted in (batchEndpoint: true): the Rust batch endpoint first. */
function client(stub, opts = {}) {
  return new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, backoffBaseMs: 20, batchEndpoint: true, ...opts });
}

const rust = (stub) => stub.requests.filter((r) => r.url === "/ez/batch");
const node = (stub) => stub.requests.filter((r) => r.url === "/api/ez");
const urls = (stub) => stub.requests.map((r) => r.url);

/** Canonical 8-4-4-4-12 lowercase hex, version 7, variant 10xx, first 48 bits = the batch time. */
function assertUuidV7(id, takenAt = Date.now()) {
  assert.match(id, UUID_V7_RE, id);
  const ms = Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16);
  assert.ok(Math.abs(ms - takenAt) < 10000, `the first 48 bits are ${ms}, the batch was taken at ${takenAt}`);
}

/** Today's Node request, as test/ezstat.test.js ("the request shape matches the references") states it. */
function assertNodeRequest(req, body) {
  assert.equal(req.method, "POST");
  assert.equal(req.url, "/api/ez");
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers["accept"], "application/json");
  assert.equal(req.headers["x-ezstat-strict"], "1");
  assert.equal(req.headers["user-agent"], "ezstat-js/0.4.3");
  assert.equal(req.headers["connection"], "keep-alive");
  assert.equal(req.headers["x-ez-batch-id"], body.batch);
  assert.equal(req.headers["content-encoding"], undefined, "a single point goes uncompressed");
  // The Node endpoint never takes the key in a header.
  assert.equal(req.headers["x-api-key"], undefined);
  assert.equal(req.headers["ez-batch-id"], undefined);
  assert.deepEqual(Object.keys(body), ["ezkey", "batch", "data"]);
  assert.equal(body.ezkey, KEY);
  assert.match(body.batch, /^[0-9a-f]{32}:1$/);
  assert.deepEqual(Object.keys(body.data[0]), ["stat", "count", "t", "ikey"]);
  assert.ok(req.body.startsWith(`{"ezkey":${JSON.stringify(KEY)},"batch":"`));
}

// -- (i) the default: the Rust batch endpoint -----------------------------------------------

test("(i) by default a batch goes to /ez/batch: X-Api-Key, a UUIDv7 Ez-Batch-Id, no ezkey/ikey/batch", async (t) => withStub(t, async (stub) => {
  const takenAt = Date.now();
  const ez = client(stub);
  await ez.count("shape", 3);
  await ez.value("gauge", 1.5);
  await ez.flush();
  const [req] = await stub.waitRequests(1);
  assert.equal(req.method, "POST");
  assert.equal(req.url, "/ez/batch");
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers["x-api-key"], KEY);
  assertUuidV7(req.headers["ez-batch-id"], takenAt);
  assert.equal(req.headers["content-encoding"], undefined, "fewer than 10 points go uncompressed");
  const body = JSON.parse(req.body);
  assert.deepEqual(Object.keys(body), ["data"]);
  assert.equal(body.ezkey, undefined);
  assert.equal(body.batch, undefined);
  assert.doesNotMatch(req.body, /ezkey|ikey|"batch"/, "the body carries the points alone");
  assert.deepEqual(body.data.map((p) => Object.keys(p)), [["stat", "count", "t"], ["stat", "value", "t"]]);
  assert.deepEqual(body.data.map((p) => ({ stat: p.stat, count: p.count, value: p.value })), [
    { stat: "shape", count: 3, value: undefined },
    { stat: "gauge", count: undefined, value: 1.5 },
  ]);
  for (const p of body.data) assert.ok(Number.isInteger(p.t) && Math.abs(p.t - Date.now() / 1000) < 5, `t = ${p.t}`);
  assert.equal(node(stub).length, 0, "nothing went to the Node endpoint");
  assert.deepEqual(ez.stats(), { sent: 2, failed: 0, dropped: 0 });
  await ez.close();
}));

test("(i) a batch of 10 or more points is zstd-compressed on /ez/batch too", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  for (let i = 0; i < 12; i += 1) await ez.count(`p${i}`);
  await ez.flush();
  const [req] = await stub.waitRequests(1);
  assert.equal(req.url, "/ez/batch");
  assert.equal(req.zstd, true);
  assert.equal(req.headers["content-encoding"], "zstd");
  assert.equal(req.items().length, 12);
  assert.equal(node(stub).length, 0);
  await ez.close();
}));

// -- (ii) 404/405/501: the endpoint is not enabled, nothing was stored -----------------------

test("(ii) a 404 on /ez/batch falls back once to today's /ez request, and later batches go straight to /ez", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 404, headers: {}, body: '{"status":"error","msg":"not found"}' });
  const ez = client(stub);
  await ez.count("shape");
  await ez.flush();
  const reqs = await stub.waitRequests(2);
  assert.deepEqual(reqs.map((r) => r.url), ["/ez/batch", "/api/ez"], "one Rust attempt, then the Node endpoint");
  assertNodeRequest(reqs[1], JSON.parse(reqs[1].body));
  assert.deepEqual(JSON.parse(reqs[1].body).data.map((p) => ({ stat: p.stat, count: p.count })), [{ stat: "shape", count: 1 }]);
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });

  // Sticky: the next batch does not try the Rust endpoint again.
  await ez.count("later");
  await ez.flush();
  await stub.waitRequests(3);
  assert.deepEqual(urls(stub), ["/ez/batch", "/api/ez", "/api/ez"]);
  assert.ok(ez._batcher._nodeOnlyUntil - performance.now() > 9 * 60 * 1000, "the client is pinned to the Node endpoint");
  await ez.close();
}));

test("(ii) once the ten minutes are over the next new batch tries the Rust endpoint again", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 404, headers: {}, body: E });
  const ez = client(stub);
  await ez.count("a");
  await ez.flush();
  await stub.waitRequests(2);
  assert.deepEqual(urls(stub), ["/ez/batch", "/api/ez"]);
  ez._batcher._nodeOnlyUntil = performance.now() - 1; // the ten minutes are over
  await ez.count("b");
  await ez.flush();
  await stub.waitRequests(3);
  assert.deepEqual(urls(stub), ["/ez/batch", "/api/ez", "/ez/batch"]);
  await ez.close();
}));

for (const status of [405, 501]) {
  test(`(ii) a ${status} on /ez/batch falls back to the Node endpoint as well`, async (t) => withStub(t, async (stub) => {
    stub.script.push({ status, headers: {}, body: E });
    const ez = client(stub);
    await ez.count("a");
    await ez.flush();
    const reqs = await stub.waitRequests(2);
    assert.deepEqual(reqs.map((r) => r.url), ["/ez/batch", "/api/ez"]);
    assert.equal(JSON.parse(reqs[1].body).ezkey, KEY);
    assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
    await ez.close();
  }));
}

test("(ii) a batch that fell back stays on the Node endpoint for all its retries", async (t) => withStub(t, async (stub) => {
  stub.script.push(
    { status: 404, headers: {}, body: E },
    { status: 503, headers: { "Retry-After": "0" }, body: E },
  );
  const ez = client(stub);
  await ez.count("a");
  await ez.flush();
  const reqs = await stub.waitRequests(3);
  assert.deepEqual(reqs.map((r) => r.url), ["/ez/batch", "/api/ez", "/api/ez"], "the batch never moves back");
  assert.equal(reqs[1].body, reqs[2].body, "the same token and ikeys go again");
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

// -- (iii) the connection was never established ---------------------------------------------

test("(iii) a refused connection on /ez/batch falls back: nothing was sent on that attempt", async (t) => withStub(t, async (stub) => {
  const real = http.request;
  const attempts = [];
  let sockets = 0;
  let refused = 0;
  http.request = (url, opts, cb) => {
    const path = new URL(String(url)).pathname;
    attempts.push(path);
    if (path === "/ez/batch" && refused === 0) {
      refused += 1;
      // A connect failure: the request never gets a socket, so not one byte is written. The SDK
      // sees the error before the socket's "connect" event, exactly as for a real ECONNREFUSED.
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        process.nextTick(() => req.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
      };
      return req;
    }
    const req = real.call(http, url, opts, cb);
    req.on("socket", () => { sockets += 1; });
    return req;
  };
  t.after(() => { http.request = real; });

  const ez = client(stub);
  await ez.count("shape");
  await ez.flush();
  const reqs = await stub.waitRequests(1);
  assert.deepEqual(attempts, ["/ez/batch", "/api/ez"], "the refused Rust attempt, then the Node endpoint");
  assert.equal(sockets, 1, "only the Node request got a socket");
  assertNodeRequest(reqs[0], JSON.parse(reqs[0].body));
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });

  await ez.count("later");
  await ez.flush();
  await stub.waitRequests(2);
  assert.deepEqual(attempts, ["/ez/batch", "/api/ez", "/api/ez"], "sticky after the fallback");
  await ez.close();
}));

test("(iii) a real refused connection: the first attempt is /ez/batch, every later one /api/ez", async (t) => {
  const real = http.request;
  const attempts = [];
  http.request = (url, opts, cb) => {
    attempts.push(new URL(String(url)).pathname);
    return real.call(http, url, opts, cb);
  };
  t.after(() => { http.request = real; });
  // Port 9 on 127.0.0.1 refuses every connection: nothing can be stored anywhere.
  const ez = new EzStat(KEY, { baseUrl: "http://127.0.0.1:9", timeoutMs: 1000, backoffBaseMs: 10, maxTries: 3, batchEndpoint: true });
  await ez.count("t");
  await ez.flush(8000);
  assert.equal(attempts[0], "/ez/batch");
  assert.ok(attempts.length > 1, JSON.stringify(attempts));
  assert.ok(attempts.slice(1).every((p) => p === "/api/ez"), JSON.stringify(attempts));
  await ez.close();
});

// -- (iv), (vii) and the other outcomes that stay on the Rust endpoint -----------------------

test("(iv) a 503 then a 200: two /ez/batch requests with the same Ez-Batch-Id and the same bytes", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: { "Retry-After": "0" }, body: E });
  const ez = client(stub);
  await ez.count("r", 7);
  await ez.flush();
  const [a, b] = await stub.waitRequests(2);
  assert.deepEqual([a.url, b.url], ["/ez/batch", "/ez/batch"]);
  assert.equal(a.headers["ez-batch-id"], b.headers["ez-batch-id"], "the same batch id");
  assertUuidV7(a.headers["ez-batch-id"]);
  assert.equal(a.body, b.body, "the retry is byte-identical");
  assert.equal(node(stub).length, 0, "zero /ez requests");
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

test("(vii) a 429 with Retry-After: 1 is retried on /ez/batch with the same Ez-Batch-Id", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 429, headers: { "Retry-After": "1" }, body: E });
  const ez = client(stub, { timeoutMs: 4000 });
  await ez.count("r");
  await ez.flush();
  const [a, b] = await stub.waitRequests(2);
  assert.deepEqual([a.url, b.url], ["/ez/batch", "/ez/batch"]);
  assert.equal(a.headers["ez-batch-id"], b.headers["ez-batch-id"]);
  assert.equal(a.body, b.body);
  assert.ok(b.t - a.t >= 1000, `retried after ${b.t - a.t} ms`);
  assert.equal(node(stub).length, 0);
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

for (const status of [500, 502, 504]) {
  test(`a ${status} stays on the Rust endpoint: retried there with the same Ez-Batch-Id`, async (t) => withStub(t, async (stub) => {
    stub.script.push({ status, headers: {}, body: E });
    const ez = client(stub);
    await ez.count("r");
    await ez.flush();
    const [a, b] = await stub.waitRequests(2);
    assert.deepEqual([a.url, b.url], ["/ez/batch", "/ez/batch"]);
    assert.equal(a.headers["ez-batch-id"], b.headers["ez-batch-id"]);
    assert.equal(a.body, b.body);
    assert.equal(node(stub).length, 0);
    await ez.close();
  }));
}

test("a reset after the request was sent stays on the Rust endpoint: no fallback", async (t) => withStub(t, async (stub) => {
  stub.script.push("reset");
  const ez = client(stub);
  await ez.count("t");
  await ez.flush();
  const [a, b] = await stub.waitRequests(2, 3000);
  assert.deepEqual([a.url, b.url], ["/ez/batch", "/ez/batch"]);
  assert.equal(a.headers["ez-batch-id"], b.headers["ez-batch-id"]);
  assert.equal(a.body, b.body);
  assert.equal(node(stub).length, 0);
  await ez.close();
}));

test("a read timeout after the request was sent stays on the Rust endpoint: no fallback", async (t) => withStub(t, async (stub) => {
  stub.script.push("hang"); // the request is read, never answered
  const ez = client(stub, { timeoutMs: 300 });
  await ez.count("t");
  await ez.flush(5000);
  const [a, b] = await stub.waitRequests(2, 3000);
  assert.deepEqual([a.url, b.url], ["/ez/batch", "/ez/batch"]);
  assert.equal(a.headers["ez-batch-id"], b.headers["ez-batch-id"]);
  assert.equal(a.body, b.body);
  assert.equal(node(stub).length, 0);
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

test("no fallback once an earlier Rust attempt may have stored: a refused connection is retried on /ez/batch", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: { "Retry-After": "0" }, body: E }); // may have stored part
  const real = http.request;
  const attempts = [];
  let rustCalls = 0;
  http.request = (url, opts, cb) => {
    const path = new URL(String(url)).pathname;
    attempts.push(path);
    if (path === "/ez/batch" && (rustCalls += 1) === 2) {
      const req = new EventEmitter(); // no socket: the connection is never established
      req.destroy = () => {};
      req.end = () => {
        process.nextTick(() => req.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
      };
      return req;
    }
    return real.call(http, url, opts, cb);
  };
  t.after(() => { http.request = real; });

  const ez = client(stub);
  await ez.count("r");
  await ez.flush(5000);
  await stub.waitRequests(2); // the 503 and the answer after the refused attempt
  assert.deepEqual(attempts, ["/ez/batch", "/ez/batch", "/ez/batch"], "the batch stays on the Rust endpoint");
  assert.equal(node(stub).length, 0, "the Node endpoint never sees a batch that may be half stored");
  assert.equal(ez._batcher._nodeOnlyUntil, 0, "no fallback, so the client is not pinned");
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

// -- (v) decided refusals -------------------------------------------------------------------

for (const status of [400, 401, 413, 415, 422]) {
  test(`(v) a ${status} on /ez/batch: one request, no retry, no fallback`, async (t) => withStub(t, async (stub) => {
    stub.script.push({ status, headers: {}, body: '{"status":"error","msg":"no"}' });
    const ez = client(stub);
    await ez.count("x");
    await ez.flush();
    await sleep(150);
    assert.equal(stub.requests.length, 1, `HTTP ${status} must not be retried`);
    assert.equal(stub.requests[0].url, "/ez/batch");
    assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
    await ez.close();
  }));
}

// -- (vi) the opt-out: today's request, byte for byte ---------------------------------------

test("(vi) batchEndpoint: false sends today's /api/ez request, unchanged", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { batchEndpoint: false });
  assert.equal(ez.batchEndpoint, false);
  await ez.count("shape");
  await ez.flush();
  const [req] = await stub.waitRequests(1);
  const body = JSON.parse(req.body);
  assertNodeRequest(req, body);
  assert.deepEqual(body.data.map((p) => ({ stat: p.stat, count: p.count })), [{ stat: "shape", count: 1 }]);
  assert.equal(rust(stub).length, 0, "the Rust endpoint is never called");
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

test("(vi) batchEndpoint defaults to false and only true turns it on", () => {
  assert.equal(new EzStat(KEY).batchEndpoint, false);
  assert.equal(new EzStat(KEY, { batchEndpoint: true }).batchEndpoint, true);
  assert.equal(new EzStat(KEY, { batchEndpoint: false }).batchEndpoint, false);
});
