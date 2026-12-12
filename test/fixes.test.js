// Tests for the 0.2.0 fix round (npmfix3g). Every server is a stub on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EzStat, MAX_BATCH_BYTES, MAX_BATCH_POINTS, parseRetryAfter, redact, validStatName,
} from "../index.js";
import { KEY, OK, Stub, keyForms, sleep } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.join(here, "..");
const indexHref = pathToFileURL(path.join(pkg, "index.js")).href;

function client(stub, opts = {}) {
  return new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, batch: true, backoffBaseMs: 50, ...opts });
}

async function withStub(t, run) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  return run(stub);
}

function child(script, env = {}, flags = []) {
  const proc = spawn(process.execPath, [...flags, "--input-type=module", "-e", script], {
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (c) => { stdout += c; });
  proc.stderr.on("data", (c) => { stderr += c; });
  return new Promise((resolve) => proc.on("close", (code) => resolve({ code, stdout, stderr })));
}

const jsonEscaped = (s) => JSON.stringify(s).slice(1, -1)
  .replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

// -- items 1, 2, 12: redaction of every escaped form -----------------------------------------

test("items 1, 2, 12: redact covers the key, quote, quote_plus, the form body and the JSON form", () => {
  const key = "a b!'()*~ ünïcødé";
  const strict = encodeURIComponent(key)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const forms = [ // Python quote(key, safe=""), quote_plus(key), the form body, jsonString(key)
    key, strict, strict.replace(/%20/g, "+"),
    new URLSearchParams({ k: key }).toString().slice(2), jsonEscaped(key),
  ];
  assert.equal(new Set(forms).size, 5, "the test key must give five different forms");
  for (const form of forms) {
    assert.equal(redact(`x ${form} y`, key), "x [redacted] y", JSON.stringify(form));
  }
  // A non-ASCII key in the JSON-escaped form the batch body writes (item 1).
  assert.equal(redact(`{"ezkey":"${jsonEscaped("ünïcødé")}"`, "ünïcødé"), '{"ezkey":"[redacted]"');
  // A key with a space and "!" in the form-encoded form the per-point body uses (item 2).
  assert.equal(redact("ezkey=a+b%21&stat=x", "a b!"), "ezkey=[redacted]&stat=x");
  // The forms of the old set are still covered.
  for (const form of keyForms(KEY)) {
    assert.equal(redact(`<${form}>`, KEY), "<[redacted]>", JSON.stringify(form));
  }
});

// -- item 3: the restore keeps the byte count -----------------------------------------------

test("item 3: a put-back batch is kept whole and goes out first, byte for byte", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: { "Retry-After": "1" }, body: '{"status":"error"}' });
  const ez = client(stub, { timeoutMs: 200 });
  await ez.count("first");
  await ez.flush(); // the budget runs out in the Retry-After wait: the batch is put back
  assert.equal(stub.requests.length, 1);
  const b = ez._batcher;
  assert.equal(b._queue.length, 0);
  // Kept whole: either still carried, or already taken again by the background sender, which
  // waits out the Retry-After.
  assert.ok(b._carry || b._busy, "the batch is carried whole");
  if (b._carry) assert.equal(b._carry.tries, 1, "its tries so far still count");
  await ez.count("second");
  await ez.flush(3000);
  const reqs = await stub.waitRequests(3, 4000);
  assert.equal(reqs[1].body, reqs[0].body, "the same token and ikeys go again");
  assert.deepEqual(reqs[2].items().map((p) => p.stat), ["second"]);
  assert.notEqual(JSON.parse(reqs[2].body).batch, JSON.parse(reqs[0].body).batch);
  await ez.close();
}));

// -- item 4: close() does not lose a batch that never started --------------------------------

test("item 4: close() keeps a batch that did not start and counts it", async (t) => withStub(t, async (stub) => {
  const lines = [];
  const ez = client(stub, { onError: (e) => lines.push(e.message) });
  await ez.count("kept");
  const b = ez._batcher;
  const restored = [];
  const realRestore = b._restore.bind(b);
  b._restore = (batch) => { restored.push(batch); return realRestore(batch); };
  b._deliver = async () => ({ started: false }); // nothing was sent
  await ez.close();
  assert.equal(restored.length, 1, "the batch is kept");
  assert.deepEqual(restored[0].items.map((i) => i.data.startsWith('{"stat":"kept","count":1,"t":')), [true]);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 }); // and is not lost silently
  assert.ok(lines.some((l) => l.includes("1 point")), JSON.stringify(lines));
  assert.equal(stub.requests.length, 0);
}));

// -- item 5: close() keeps its budget -------------------------------------------------------

test("item 5: close() keeps its budget when a request is under way and never answers", async (t) => withStub(t, async (stub) => {
  stub.script.push("hang");
  const ez = client(stub, { timeoutMs: 0, flushIntervalMs: 100 }); // the request itself has no timeout
  await ez.count("h");
  await stub.waitRequests(1, 3000); // the flush timer sent it
  const started = performance.now();
  await ez.close(300);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 900, `close took ${elapsed} ms`); // the old wait was budget + 1 s
  await sleep(200);
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
}));

// -- item 6: a wall-clock deadline per request ----------------------------------------------

test("item 6: a trickling answer ends at the deadline, not at a socket inactivity timer", async (t) => withStub(t, async (stub) => {
  stub.script.push("trickle");
  const ez = client(stub, { timeoutMs: 300 });
  await ez.count("t");
  const started = performance.now();
  await ez.flush();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1200, `flush took ${elapsed} ms`);
  assert.equal(stub.requests.length, 1);
  // The flush budget ended: the batch is kept for its retry, not counted failed yet.
  assert.deepEqual(ez.stats(), { sent: 0, failed: 0, dropped: 0 });
  await ez.close(2000);
  assert.equal(ez.stats().sent, 1, "the retry carries the same body and is stored");
  assert.equal(stub.requests[0].body, stub.requests[1].body);
}));

// -- item 7: byte sizes --------------------------------------------------------------------

test("item 7: batch sizes are UTF-8 bytes, not UTF-16 units", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const b = ez._batcher;
  const data = `{"stat":"${"ü".repeat(120)}","count":1,"t":1`; // 133 characters, 253 bytes
  const bytes = Buffer.byteLength(data, "utf8") + 42;
  for (let i = 0; i < 300; i += 1) {
    b._queue.push({ at: 0, seq: i + 1, data, bytes });
    b._qBytes += bytes;
  }
  assert.equal(b._ready(), true);
  const batch = b._takeBatch();
  assert.ok(batch.n < 300, `the byte limit stopped the batch at ${batch.n} points`);
  assert.ok(batch.n <= MAX_BATCH_POINTS);
  assert.ok(Buffer.byteLength(batch.body, "utf8") <= MAX_BATCH_BYTES);
  assert.equal(JSON.parse(batch.body).data.length, batch.n);
  assert.ok(batch.body.startsWith(`{"ezkey":${JSON.stringify(KEY)},"batch":"`));
  assert.equal(b._queue.length, 300 - batch.n, "the rest stays queued");
  b._queue.length = 0;
  b._qBytes = 0;
  await ez.close();
}));

// -- item 8: flush() never posts an empty batch ---------------------------------------------

test("item 8: flush() never posts an empty batch", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 200, headers: {}, body: OK, delay: 400 });
  const ez = client(stub, { timeoutMs: 3000, flushIntervalMs: 300 });
  await ez.count("a");
  const flushing = ez.flush(); // takes the batch and waits for the slow answer
  await sleep(20);
  await ez.count("b"); // recorded after flush() started: not this flush's business
  await flushing;
  await sleep(200);
  const count = stub.requests.length;
  assert.ok(count <= 3, `requests: ${count}`); // the old storm was thousands
  for (const req of stub.requests) {
    assert.ok(JSON.parse(req.body).data.length > 0, "an empty batch was posted");
  }
  const reqs = await stub.waitRequests(2, 4000);
  assert.deepEqual(reqs[1].items().map((p) => ({ stat: p.stat, count: p.count })), [{ stat: "b", count: 1 }]);
  await ez.close();
}));

// -- item 9: one batch per background send, then the wait is evaluated again ----------------

test("item 9: 2,500 points at once give full batches at once and the rest after the drawn wait", async (t) => withStub(t, async (stub) => {
  const ez = client(stub); // the 10 s default, spread by flushJitter
  for (let i = 0; i < 2500; i += 1) assert.equal(await ez.count(`p${i}`), true);
  const loopEnd = performance.now();
  await stub.waitRequests(2, 3000);
  await sleep(200);
  const early = stub.requests.map((r) => r.items().length);
  assert.ok(early.length >= 2 && early.length <= 4, `requests: ${JSON.stringify(early)}`);
  for (const n of early) assert.ok(n > 0 && n <= MAX_BATCH_POINTS, `requests: ${JSON.stringify(early)}`);
  const reqs = await stub.waitRequests(early.length + 1, 14000); // the timed wait is 8-12 s (flushJitter)
  const tail = reqs.at(-1);
  assert.ok(tail.t - loopEnd >= 7500, `the rest went out after ${tail.t - loopEnd} ms`);
  assert.ok(tail.t - loopEnd < 13000, `the rest went out after ${tail.t - loopEnd} ms`);
  assert.equal(reqs.reduce((sum, r) => sum + r.items().length, 0), 2500);
  await ez.close();
}));

test("item 9: 2,500 points at once give full batches at once and the rest after the interval", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { flushIntervalMs: 800, flushJitter: 0 });
  for (let i = 0; i < 2500; i += 1) assert.equal(await ez.count(`p${i}`), true);
  const loopEnd = performance.now();
  await stub.waitRequests(2, 3000);
  await sleep(200);
  const early = stub.requests.map((r) => r.items().length);
  assert.ok(early.length >= 2 && early.length <= 4, `requests: ${JSON.stringify(early)}`);
  for (const n of early) assert.ok(n > 0 && n <= MAX_BATCH_POINTS, `requests: ${JSON.stringify(early)}`);
  const reqs = await stub.waitRequests(early.length + 1, 5000);
  const tail = reqs.at(-1);
  assert.ok(tail.t - loopEnd >= 500, `the rest went out after ${tail.t - loopEnd} ms`);
  assert.equal(reqs.reduce((sum, r) => sum + r.items().length, 0), 2500);
  await ez.close();
}));

test("item 9: points every 10 ms for 2 s give a few batches, not one per point", async (t) => withStub(t, async (stub) => {
  const ez = client(stub, { flushIntervalMs: 500 });
  for (let i = 0; i < 200; i += 1) {
    await ez.count(`p${i}`);
    await sleep(10);
  }
  await ez.close();
  const sizes = stub.requests.map((r) => r.items().length);
  assert.ok(sizes.length >= 2 && sizes.length <= 8, `requests: ${JSON.stringify(sizes)}`);
  for (const n of sizes) assert.ok(n > 0 && n <= MAX_BATCH_POINTS);
  assert.equal(sizes.reduce((a, b) => a + b, 0), 200);
}));

// -- item 10: Retry-After dates are UTC and take the forms Python takes ---------------------

test("item 10: Retry-After asctime is UTC and 1-digit days and zones are accepted", async () => {
  const script = `
import { parseRetryAfter } from ${JSON.stringify(indexHref)};
const now = Date.parse("2026-12-09T07:00:00.000Z");
process.stdout.write(JSON.stringify({
  asctime: parseRetryAfter("Wed Dec  9 07:00:10 2026", now),
  day1: parseRetryAfter("Wed, 9 Dec 2026 07:00:10 GMT", now),
  numeric: parseRetryAfter("Wed, 09 Dec 2026 07:00:10 +0000", now),
  est: parseRetryAfter("Wed, 09 Dec 2026 07:00:10 EST", now),
  utc: parseRetryAfter("Wed, 09 Dec 2026 07:00:10 UTC", now),
  badZone: parseRetryAfter("Wed, 09 Dec 2026 07:00:10 +2460", now),
}));
`;
  const out = await child(script, { TZ: "America/New_York" }); // east of UTC: local time differs
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout),
    { asctime: 10, day1: 10, numeric: 10, est: 300, utc: 10, badZone: null });
  // RFC 850 is read too, and a past date is 0.
  assert.equal(parseRetryAfter("Sunday, 06-Nov-94 08:49:37 GMT", Date.UTC(1994, 10, 6, 8, 49, 37)), 0);
  assert.equal(parseRetryAfter("soon", Date.now()), null);
  assert.equal(parseRetryAfter("Wed, 09 Dec 2026 07:00:10", Date.parse("2026-12-09T07:00:00Z")), null);
});

// -- item 13: a live batching client is held weakly -----------------------------------------

test("item 13: a batching client that is dropped can be collected", async () => {
  const script = `
import { EzStat } from ${JSON.stringify(indexHref)};
let gone = false;
const reg = new FinalizationRegistry(() => { if (!gone) { gone = true; process.stdout.write("collected\\n"); } });
function make() {
  const ez = new EzStat("k", { batch: true, baseUrl: "http://127.0.0.1:9" });
  reg.register(ez, "ez");
}
make();
for (let i = 0; i < 5; i += 1) { await new Promise((r) => setTimeout(r, 100)); globalThis.gc(); }
if (!gone) process.stdout.write("kept\\n");
`;
  const out = await child(script, {}, ["--expose-gc"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /collected/);
  assert.doesNotMatch(out.stdout, /kept/);
});

// -- item 16: beforeExit closes a batcher that holds a batch --------------------------------

test("item 16: the exit flush sends a batch the sender holds through a Retry-After wait", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: { "Retry-After": "2" }, body: '{"status":"error"}' });
  const script = `
import { EzStat } from ${JSON.stringify(indexHref)};
const ez = new EzStat(${JSON.stringify(KEY)}, { baseUrl: ${JSON.stringify(stub.url)}, batch: true, timeoutMs: 5000 });
ez.count("exit_busy");
`;
  const started = performance.now();
  const out = await child(script);
  const elapsed = performance.now() - started;
  assert.equal(out.code, 0, out.stderr);
  assert.equal(stub.stored.length, 1, "the point is sent at about 2-3 s");
  assert.ok(elapsed >= 1900 && elapsed < 4500, `the child ran ${elapsed} ms`);
  assert.equal(out.stderr, "");
  assert.ok(!out.stdout.includes(KEY));
}));

test("item 16: with a long Retry-After the held batch is counted failed and one stderr line is written", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: { "Retry-After": "30" }, body: '{"status":"error"}' });
  const script = `
import { EzStat } from ${JSON.stringify(indexHref)};
const ez = new EzStat(${JSON.stringify(KEY)}, { baseUrl: ${JSON.stringify(stub.url)}, batch: true, timeoutMs: 5000 });
ez.count("exit_lost");
`;
  const started = performance.now();
  const out = await child(script);
  const elapsed = performance.now() - started;
  assert.equal(out.code, 0);
  assert.equal(stub.stored.length, 0);
  assert.ok(elapsed < 8000, `the child ran ${elapsed} ms`);
  assert.equal(out.stderr, "ezstat: 1 point was not sent before the program ended\n");
  assert.ok(!out.stderr.includes(KEY));
}));

// -- item 17: the connect phase decides "could not connect" ---------------------------------

function patchHttp(t, { reused = false } = {}) {
  const real = http.request;
  const reqs = [];
  http.request = (url, opts, cb) => {
    const req = new EventEmitter();
    const socket = new EventEmitter();
    socket.connecting = true;
    req.reusedSocket = reused;
    req.setTimeout = () => req;
    req.destroy = (err) => { process.nextTick(() => req.emit("error", err || new Error("destroyed"))); };
    req.end = () => { req.emit("socket", socket); };
    req.socketStub = socket;
    reqs.push(req);
    return req;
  };
  t.after(() => { http.request = real; });
  return reqs;
}

test("item 17: an error before the connect is retried, whatever the code", async (t) => withStub(t, async (stub) => {
  const reqs = patchHttp(t);
  const ez = client(stub);
  const posting = ez._batcher._post({ body: "{}", n: 1, token: "00000000000000000000000000000000:1" }, null);
  await new Promise((r) => setImmediate(r));
  reqs[0].emit("error", Object.assign(new Error("no route"), { code: "EHOSTUNREACH" }));
  const out = await posting;
  assert.equal(out.class, "retry");
  assert.match(out.detail, /could not connect/);
}));

test("item 17: a timeout before the connect is retried too", async (t) => withStub(t, async (stub) => {
  const reqs = patchHttp(t);
  const ez = client(stub);
  const out = await ez._batcher._post({ body: "{}", n: 1, token: "00000000000000000000000000000000:1" }, 20); // the deadline ends the attempt
  assert.equal(out.class, "retry");
  assert.match(out.detail, /timeout/);
}));

test("item 17: an error after the connect is retried: the token and ikeys make it safe", async (t) => withStub(t, async (stub) => {
  const reqs = patchHttp(t);
  const ez = client(stub);
  const posting = ez._batcher._post({ body: "{}", n: 1, token: "00000000000000000000000000000000:1" }, null);
  await new Promise((r) => setImmediate(r));
  reqs[0].socketStub.emit("connect");
  reqs[0].emit("error", Object.assign(new Error("unreachable"), { code: "EHOSTUNREACH" }));
  const out = await posting;
  assert.equal(out.class, "retry");
  assert.match(out.detail, /after sending/);
}));

test("item 17: a reused socket counts as connected", async (t) => withStub(t, async (stub) => {
  const reqs = patchHttp(t, { reused: true });
  const ez = client(stub);
  const posting = ez._batcher._post({ body: "{}", n: 1, token: "00000000000000000000000000000000:1" }, null);
  await new Promise((r) => setImmediate(r));
  reqs[0].emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
  const out = await posting;
  assert.equal(out.class, "retry");
  assert.match(out.detail, /after sending/);
}));

// -- item 18: redact before cutting ---------------------------------------------------------

test("item 18: a plain-text answer with the key across character 200 is redacted", async (t) => withStub(t, async (stub) => {
  const text = "x".repeat(190) + KEY + "y".repeat(50);
  stub.script.push({ status: 500, headers: {}, body: text });
  const ez = new EzStat(KEY, { batch: false, baseUrl: stub.url, timeoutMs: 2000 });
  await assert.rejects(ez.count("s"), (err) => {
    for (const form of keyForms(KEY)) {
      assert.ok(!err.message.includes(form), `the key is in the message as ${form}`);
    }
    assert.match(err.message, /^EzStat 500: x{190}\[redact/);
    return true;
  });
}));

test("item 18: an object-valued msg is redacted too", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 401, headers: {}, body: `{"status":"error","msg":{"deep":"bad key ${KEY}"}}` });
  const ez = new EzStat(KEY, { batch: false, baseUrl: stub.url, timeoutMs: 2000 });
  await assert.rejects(ez.count("s"), (err) => {
    const text = `${err.message}\n${JSON.stringify(err.msg)}\n${JSON.stringify(err.body)}`;
    for (const form of keyForms(KEY)) assert.ok(!text.includes(form), `the key is in the error as ${form}`);
    return true;
  });
}));

// -- items 19, 27: how the http module is loaded -------------------------------------------

test("items 19, 27: no literal node: specifier, and batching works on Node", async (t) => withStub(t, async (stub) => {
  const source = fs.readFileSync(path.join(pkg, "index.js"), "utf8");
  assert.doesNotMatch(source, /import\s*\(\s*["']node:/);
  assert.doesNotMatch(source, /require\s*\(\s*["']node:/);
  assert.doesNotMatch(source, /from\s*["']node:/);
  assert.match(source, /getBuiltinModule/);
  const lines = [];
  const ez = client(stub, { onError: (e) => lines.push(e.message) });
  await ez.count("works");
  await ez.flush();
  await stub.waitRequests(1, 2000);
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
  assert.deepEqual(lines, []);
}));

test("item 27: a missing http module is reported as such, not as a bad base URL", async (t) => withStub(t, async (stub) => {
  const fresh = await import(`${indexHref}?fresh=1`);
  const get = process.getBuiltinModule;
  process.getBuiltinModule = () => { throw new Error("no such builtin"); };
  t.after(() => { process.getBuiltinModule = get; });
  const lines = [];
  const ez = new fresh.EzStat(KEY, { baseUrl: stub.url, batch: true, timeoutMs: 2000, onError: (e) => lines.push(e.message) });
  await ez.count("x");
  await ez.flush();
  assert.ok(lines.some((l) => l.includes("the http module could not be loaded")), JSON.stringify(lines));
  assert.ok(!lines.some((l) => l.includes("base URL")), JSON.stringify(lines));
  await ez.close();
}));

// -- item 20: no ReferenceError where process does not exist --------------------------------

test("item 20: with process hidden, batching is off and points go one by one", async () => {
  const script = `
const saved = globalThis.process;
globalThis.process = undefined;
const { EzStat } = await import(${JSON.stringify(indexHref)});
const calls = [];
const fetchImpl = async (url, init) => { calls.push(init); return new Response('{"status":200,"msg":"ok"}', { status: 200 }); };
const ez = new EzStat("k", { batch: true, fetch: fetchImpl });
const answer = await ez.count("x");
globalThis.process = saved;
process.stdout.write(JSON.stringify({ batcher: ez._batcher, calls: calls.length, body: calls[0].body.toString(), answer }));
`;
  const out = await child(script);
  assert.equal(out.code, 0, out.stderr);
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.batcher, null); // batching is off
  assert.equal(parsed.calls, 1);
  assert.equal(parsed.body, "ezkey=k&stat=x&count=1"); // one per-point request, as in 0.1.0
  assert.deepEqual(parsed.answer, { status: 200, msg: "ok" });
});

// -- item 21: a point with a timestamp or ikey goes on the per-point path --------------------

test("item 21: with batching on, a point with a timestamp or ikey is sent one by one", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  assert.deepEqual(await ez.count("t", 1, { timestamp: 1700000000 }), { status: 200, msg: "ok" });
  assert.deepEqual(await ez.value("i", 2, { ikey: "id-1" }), { status: 200, msg: "ok" });
  assert.equal(await ez.count("plain"), true);
  const reqs = await stub.waitRequests(2, 2000);
  for (const req of reqs) {
    assert.equal(req.url, "/ez");
    assert.match(req.headers["content-type"], /^application\/x-www-form-urlencoded/);
  }
  assert.match(reqs[0].body, /stat=t&count=1&t=1700000000/);
  assert.match(reqs[1].body, /stat=i&value=2&ikey=id-1/);
  await ez.flush(); // the plain point still goes in a batch
  await stub.waitRequests(3, 2000);
  assert.equal(stub.requests[2].url, "/api/ez");
  assert.deepEqual(ez.stats(), { sent: 3, failed: 0, dropped: 0 });
  await ez.close();
}));

// -- items 11, 14, 22, 23, 24: README, workflow and types -----------------------------------

test("items 11, 14, 22: the README says what the code does", () => {
  const flat = fs.readFileSync(path.join(pkg, "README.md"), "utf8").replace(/\s+/g, " ");
  for (const sentence of [
    "npm install ezstat",
    "Batching needs Node.js 18 or later",
    "In browsers and edge runtimes each point is sent at once",
    "Pass `batch: false` (or `batching: false`) to send every point at once everywhere.",
    "A batch is sent when it holds 1,000 points or 64 KiB of JSON, or when its oldest point is ten seconds old",
    "A request never carries more than 1,000 points",
    "The flush interval is 10 seconds by default. `flushIntervalMs` sets it per client, in milliseconds; a value above 30 seconds is clamped to 30 seconds",
    "`fast: true` uses a 1 second flush interval, and an explicit `flushIntervalMs` wins over it.",
    "Alert delay can be up to the flush interval; use fast mode for alert-critical keys.",
    "Points still in the buffer when the process is killed or ends without a normal exit are not sent unless flush or close was called first.",
    "A batch of 10 points or more is compressed with zstd (level 3)",
    "Each batch is tried at most five times",
    "Any other answer, 4xx included, is not retried.",
    "`process.exit()` and signals do not flush: call `close()` first.",
    "It is the origin only (no `/api/ez` path).",
    "With batching off, `stats()` counts `count()` and `value()` calls: `sent` when the write succeeded, `failed` otherwise; `batch()` is not counted.",
    "With batching on, it counts the points written by `count()` and `value()`",
    "With batching on, `0` or less means no timeout for a batch request and a 5 second budget for `flush()` and `close()`.",
    "Single requests need a positive value: `0` aborts at once and a negative value throws.",
    "Points with a timestamp or ikey of your own are sent one by one, even with batching on.",
  ]) {
    assert.ok(flat.includes(sentence), `README lacks: ${sentence}`);
  }
  assert.ok(!flat.includes("npm package coming soon"));
  assert.ok(!/\$\d|paid plan|pricing|terms of/i.test(flat), "no pricing or terms wording");
  assert.ok(!flat.includes("the server stamps each point"), "a server claim is still in the README");
});

test("items 15, 23: .github/workflows/release.yml is pinned and bounded", () => {
  const text = fs.readFileSync(path.join(pkg, ".github/workflows/release.yml"), "utf8");
  // The staged ci/release.yml was moved to .github/workflows/release.yml, so its first-line
  // "owner moves it there" comment is gone; the job timeout there is 15, not 10.
  assert.match(text, /timeout-minutes: 15/);
  assert.match(text, /npm install -g "npm@11\.20\.0"/);
  assert.doesNotMatch(text, /npm@\^/);
});

test("items 15, 24: index.d.ts declares every named export and the batch error code", () => {
  const dts = fs.readFileSync(path.join(pkg, "index.d.ts"), "utf8");
  const source = fs.readFileSync(path.join(pkg, "index.js"), "utf8");
  const exported = [...source.matchAll(/^export (?:const|function|class) ([A-Za-z_]+)/gm)].map((m) => m[1]);
  assert.ok(exported.length >= 14, `exports found: ${exported}`);
  for (const name of exported) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(dts), `index.d.ts does not declare ${name}`);
  }
  assert.match(dts, /code: "EZSTAT_BATCH"/);
  assert.match(dts, /onError\?: \(err: EzStatBatchError\) => void/);
});

// -- item 15: keepUnsent is gone -----------------------------------------------------------

test("item 15: _deliver takes the batch and the deadline", () => {
  const ez = new EzStat(KEY, { batch: true });
  assert.equal(ez._batcher._deliver.length, 2);
});

// -- item 25: the invisible characters are written as escapes -------------------------------

test("item 25: the trim set and the escape range are \\u escapes with the same values", () => {
  const source = fs.readFileSync(path.join(pkg, "index.js"), "utf8");
  const block = source.slice(source.indexOf("const TRIM_SET"), source.indexOf("const MARKUP_CHARS"));
  assert.match(block, /\\u00a0\\u1680\\u2000/);
  assert.match(block, /\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff/);
  // No raw invisible character is left in the set: each of them is an escape.
  assert.deepEqual([...block].filter((c) => c.codePointAt(0) > 0x7e), []);
  assert.match(source, /\\u007f-\\uffff/);
  // Same values as before: the decoded set is Python's _TRIM, character for character.
  const m = block.match(/"((?:[^"\\]|\\.)*)"\s*\+\s*"((?:[^"\\]|\\.)*)"/);
  const value = JSON.parse(`"${m[1]}"`) + JSON.parse(`"${m[2]}"`);
  assert.deepEqual([...value].map((c) => c.codePointAt(0)), [
    9, 10, 11, 12, 13, 32, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
    0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
  ]);
  // The server's trim rule is unchanged: each of them is trimmed at either end.
  for (const c of value) {
    assert.equal(validStatName(c), false, `U+${c.codePointAt(0).toString(16)}`);
    assert.equal(validStatName(`${c}x`), true, `U+${c.codePointAt(0).toString(16)} x`);
    assert.equal(validStatName(`x${c}`), true, `x U+${c.codePointAt(0).toString(16)}`);
  }
  assert.equal(validStatName("  ok  "), true);
  assert.equal(validStatName("\u3000"), false);
  assert.equal(validStatName("x\u3000"), true);
  assert.equal(validStatName("\ufeffx"), true);
  assert.equal(validStatName("x\x85"), false);
});

// -- item 26: redactDeep and the close backstop --------------------------------------------

test("item 26: redactDeep keeps a __proto__ key as a key and redacts property names", async () => {
  const body = `{"__proto__":{"polluted":true},"${KEY}":"v","msg":"bad ${KEY}"}`;
  const ez = new EzStat(KEY, {
    batch: false,
    fetch: async () => new Response(body, { status: 401 }),
  });
  await assert.rejects(ez.count("s"), (err) => {
    assert.equal(Object.getPrototypeOf(err.body), Object.prototype, "__proto__ changed the prototype");
    assert.ok(Object.prototype.hasOwnProperty.call(err.body, "__proto__"), "__proto__ is not a key");
    const text = JSON.stringify(err.body);
    assert.ok(!text.includes(KEY), `the key is in the body as a property name: ${text}`);
    assert.match(text, /\[redacted\]/);
    return true;
  });
});

test("item 26: a request closed any other way settles the send", async (t) => withStub(t, async (stub) => {
  const reqs = patchHttp(t);
  const ez = client(stub);
  const posting = ez._batcher._post({ body: "{}", n: 1, token: "00000000000000000000000000000000:1" }, null);
  await new Promise((r) => setImmediate(r));
  reqs[0].emit("close"); // neither an answer nor an error
  const out = await posting;
  assert.equal(out.class, "retry");
  assert.match(out.detail, /closed before an answer/);
}));
