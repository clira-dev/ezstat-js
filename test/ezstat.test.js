// Offline tests for the EzStat JS client. Every server here is a stub bound to 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EzStat, EzStatError, MAX_BATCH_BYTES, MAX_BATCH_POINTS, MAX_TRIES, MAX_RETRY_AFTER,
  USER_AGENT, VERSION, parseRetryAfter, redact, validStatName,
} from "../index.js";
import { Stub, KEY, OK, keyForms, sleep, closedPortUrl } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function client(stub, opts = {}) {
  return new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, batch: true, ...opts });
}

async function withStub(t, run) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  return run(stub);
}

// -- the per-point path is unchanged ---------------------------------------------------------

test("per-point path sends 0.1.0's requests", async (t) => withStub(t, async (stub) => {
  const ez = new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000 });
  await ez.count("page_views");
  await ez.value("load_time", 42.5);
  await ez.count("signups", 5);
  const reqs = await stub.waitRequests(3);
  for (const req of reqs) {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/ez");
    assert.match(req.headers["content-type"], /^application\/x-www-form-urlencoded/);
    assert.equal(req.headers["x-ezstat-strict"], undefined);
  }
  assert.equal(reqs[0].body, new URLSearchParams({ ezkey: KEY, stat: "page_views", count: "1" }).toString());
  assert.equal(reqs[1].body, new URLSearchParams({ ezkey: KEY, stat: "load_time", value: String(42.5) }).toString());
  assert.equal(reqs[2].body, new URLSearchParams({ ezkey: KEY, stat: "signups", count: "5" }).toString());
  assert.deepEqual(ez.stats(), { sent: 3, failed: 0, dropped: 0 });
}));

test("per-point path keeps 0.1.0's error surface", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 500, headers: {}, body: '{"msg":"nope"}' });
  const ez = new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000 });
  await assert.rejects(ez.count("x"), (err) => {
    assert.ok(err instanceof EzStatError);
    assert.equal(err.status, 500);
    assert.equal(err.msg, "nope");
    assert.match(err.message, /^EzStat 500: nope$/);
    return true;
  });
  await assert.rejects(ez.count("bad:name"), (err) => {
    assert.ok(err instanceof EzStatError);
    assert.match(err.message, /Invalid stat name/);
    return true;
  });
  assert.deepEqual(ez.stats(), { sent: 0, failed: 2, dropped: 0 });
}));

test("strict per-point sends the strict header", async (t) => withStub(t, async (stub) => {
  const ez = new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, strict: true });
  await ez.count("s");
  const [req] = await stub.waitRequests(1);
  assert.equal(req.headers["x-ezstat-strict"], "1");
}));

// -- batch triggers --------------------------------------------------------------------------

test("a batch goes out at 100 points without waiting for the timer", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const t0 = performance.now();
  for (let i = 0; i < 100; i += 1) assert.equal(await ez.count(`size_${i}`), true);
  const [req] = await stub.waitRequests(1, 2000);
  assert.ok(req.t - t0 < 500, "a full batch must not wait for the 1 s timer");
  const body = JSON.parse(req.body);
  assert.equal(body.ezkey, KEY);
  assert.deepEqual(body.data.map((p) => p.stat), Array.from({ length: 100 }, (_, i) => `size_${i}`));
  assert.deepEqual(body.data[0], { stat: "size_0", count: 1 });
  assert.equal(await stub.waitStoredPoints(100), 100);
  await sleep(50);
  assert.deepEqual(ez.stats(), { sent: 100, failed: 0, dropped: 0 });
  await ez.close();
}));

test("a batch goes out at 7 KB, and every batch but the last is full", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const names = Array.from({ length: 200 }, (_, i) => `n${String(i).padStart(4, "0")}_` + "x".repeat(113));
  for (const name of names) assert.equal(await ez.value(name, 1.25), true);
  assert.equal(await stub.waitStoredPoints(200, 10000), 200);
  const reqs = stub.requests;
  assert.ok(reqs.length > 3);
  const itemLen = JSON.stringify({ stat: names[0], value: 1.25 }).length;
  for (const req of reqs) {
    assert.ok(Buffer.byteLength(req.body) <= MAX_BATCH_BYTES, "a batch is at most 7 KB");
    assert.ok(req.items().length < MAX_BATCH_POINTS);
  }
  for (const req of reqs.slice(0, -1)) {
    assert.ok(Buffer.byteLength(req.body) + itemLen + 1 > MAX_BATCH_BYTES);
  }
  assert.deepEqual(reqs.flatMap((r) => r.items().map((p) => p.stat)), names);
  await ez.close();
}));

test("a batch goes out after about one second", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const t0 = performance.now();
  await ez.count("tick");
  await ez.count("tick", 2);
  await ez.value("gauge", 3.5);
  const [req] = await stub.waitRequests(1, 3000);
  assert.ok(req.t - t0 >= 900, `sent after ${req.t - t0} ms`);
  assert.ok(req.t - t0 < 2500, `sent after ${req.t - t0} ms`);
  assert.deepEqual(req.items(), [
    { stat: "tick", count: 1 },
    { stat: "tick", count: 2 },
    { stat: "gauge", value: 3.5 },
  ]);
  await ez.close();
}));

test("flush and close send everything now; a closed client refuses new points", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  await ez.count("a");
  await ez.flush();
  await stub.waitRequests(1);
  await ez.count("b");
  await ez.close();
  await stub.waitRequests(2);
  assert.equal(await ez.count("c"), false);
  await sleep(100);
  assert.deepEqual(ez.stats(), { sent: 2, failed: 1, dropped: 0 });
}));

// -- retry rules -----------------------------------------------------------------------------

test("503 with Retry-After in seconds is honoured and the batch arrives once", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: { "Retry-After": "1" }, body: '{"status":"error","msg":"busy, please retry"}' });
  const ez = client(stub, { timeoutMs: 4000 });
  await ez.count("r", 7);
  await ez.flush();
  const [first, second] = await stub.waitRequests(2);
  assert.equal(first.body, second.body);
  assert.ok(second.t - first.t >= 1000, `retried after ${second.t - first.t} ms`);
  assert.ok(second.t - first.t < 4000, `retried after ${second.t - first.t} ms`);
  assert.equal(stub.stored.length, 1);
  assert.deepEqual(ez.stats(), { sent: 1, failed: 0, dropped: 0 });
  await ez.close();
}));

test("429 with Retry-After in seconds is retried", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 429, headers: { "Retry-After": "0" }, body: '{"status":"error","msg":"rate limit exceeded"}' });
  const ez = client(stub);
  await ez.count("r");
  await ez.flush();
  assert.equal((await stub.waitRequests(2)).length, 2);
  assert.equal(ez.stats().sent, 1);
  await ez.close();
}));

test("503 with Retry-After as an HTTP date is honoured", async (t) => withStub(t, async (stub) => {
  // HTTP dates have one-second resolution: aim at the next whole second plus one.
  const when = new Date(Math.ceil(Date.now() / 1000) * 1000 + 1000).toUTCString();
  stub.script.push({ status: 503, headers: { "Retry-After": when }, body: '{"status":"error"}' });
  const ez = client(stub, { timeoutMs: 5000 });
  await ez.count("d");
  await ez.flush();
  const [first, second] = await stub.waitRequests(2);
  assert.ok(second.t - first.t >= 1000, `retried after ${second.t - first.t} ms`);
  assert.ok(second.t - first.t < 3500, `retried after ${second.t - first.t} ms`);
  assert.equal(stub.stored.length, 1);
  assert.equal(ez.stats().sent, 1);
  await ez.close();
}));

test("Retry-After gives up after three tries", async (t) => withStub(t, async (stub) => {
  const busy = { status: 503, headers: { "Retry-After": "0" }, body: '{"status":"error","msg":"busy"}' };
  stub.script.push(busy, busy, busy);
  const lines = [];
  const ez = client(stub, { onError: (e) => lines.push(e.message) });
  await ez.count("r");
  await ez.flush();
  await sleep(300);
  assert.equal(stub.requests.length, 3);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
  assert.ok(lines.some((l) => l.includes("3 tries")), JSON.stringify(lines));
  await ez.close();
}));

test("a timeout is not retried", async (t) => withStub(t, async (stub) => {
  stub.script.push("hang");
  const ez = client(stub, { timeoutMs: 500 });
  await ez.count("t");
  await ez.flush();
  await sleep(1200);
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
  await ez.close();
}));

test("a reset connection is not retried", async (t) => withStub(t, async (stub) => {
  stub.script.push("reset");
  const ez = client(stub);
  await ez.count("t");
  await ez.flush();
  await sleep(1200);
  assert.equal(stub.requests.length, 1);
  assert.equal(ez.stats().failed, 1);
  await ez.close();
}));

test("503 without Retry-After is not retried", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: {}, body: '{"status":"error","msg":"do not retry"}' });
  const ez = client(stub);
  await ez.count("t");
  await ez.flush();
  await sleep(1200);
  assert.equal(stub.requests.length, 1);
  assert.equal(ez.stats().failed, 1);
  await ez.close();
}));

test("429 without Retry-After is not retried", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 429, headers: {}, body: '{"status":"error","msg":"limit"}' });
  const ez = client(stub);
  await ez.count("t");
  await ez.flush();
  await sleep(1200);
  assert.equal(stub.requests.length, 1);
  assert.equal(ez.stats().failed, 1);
  await ez.close();
}));

test("an error answer with HTTP 200 is a failure, not retried", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 200, headers: {}, body: '{"status":"error","msg":"invalid ezkey"}' });
  const ez = client(stub);
  await ez.count("t");
  await ez.flush();
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
  await ez.close();
}));

test("a batch that cannot connect is tried three times, about a second apart", async (t) => {
  const lines = [];
  const ez = new EzStat(KEY, { baseUrl: "http://127.0.0.1:9", timeoutMs: 8000, batch: true, onError: (e) => lines.push(e.message) });
  await ez.count("t");
  const started = performance.now();
  await ez.flush();
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 2000, `three tries took ${elapsed} ms`);
  assert.ok(elapsed < 8000, `three tries took ${elapsed} ms`);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
  assert.ok(lines.some((l) => l.includes("could not connect") && l.includes("3 tries")), JSON.stringify(lines));
  await ez.close();
});

// -- connection, request shape, secrecy ------------------------------------------------------

test("batches share one kept-alive connection", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  for (let i = 0; i < 3; i += 1) {
    await ez.count(`k${i}`);
    await ez.flush();
  }
  const reqs = await stub.waitRequests(3);
  assert.equal(reqs.length, 3);
  assert.equal(stub.connections, 1);
  await ez.close();
}));

test("the request shape matches the references", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  await ez.count("shape");
  await ez.flush();
  const [req] = await stub.waitRequests(1);
  assert.equal(req.method, "POST");
  assert.equal(req.url, "/api/ez");
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers["accept"], "application/json");
  assert.equal(req.headers["x-ezstat-strict"], "1");
  assert.equal(req.headers["user-agent"], "ezstat-js/0.2.2");
  assert.equal(req.headers.connection, "keep-alive");
  assert.equal(req.body, `{"ezkey":${JSON.stringify(KEY)},"data":[{"stat":"shape","count":1}]}`);
  await ez.close();
}));

test("the API key never appears in a log line or an error", async (t) => withStub(t, async (stub) => {
  const forms = keyForms(KEY);
  const lines = [];
  stub.script.push(
    { status: 401, headers: {}, body: `{"status":"error","msg":"bad key ${KEY}"}` },
    { status: 503, headers: {}, body: '{"status":"error","msg":"no retry"}' },
    "hang",
    "reset",
  );
  const ez = client(stub, { timeoutMs: 500, onError: (e) => lines.push(e.message) });
  for (let i = 0; i < 4; i += 1) {
    await ez.count(`s${i}`);
    await ez.flush();
  }
  await ez.count("bad:name");
  await ez.close();
  assert.ok(lines.length >= 3, JSON.stringify(lines));
  const text = lines.join("\n") + JSON.stringify(ez.stats());
  for (const form of forms) assert.ok(!text.includes(form), `the key is in the log as ${JSON.stringify(form)}`);
}));

test("the per-point error never carries the key", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 401, headers: {}, body: `{"status":"error","msg":"rejected ${KEY}"}` });
  const ez = new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000 });
  await assert.rejects(ez.count("x"), (err) => {
    const text = `${err.message}\n${JSON.stringify(err.msg)}\n${JSON.stringify(err.body)}`;
    for (const form of keyForms(KEY)) assert.ok(!text.includes(form), `the key is in the error as ${form}`);
    return true;
  });
  assert.equal(redact(`x ${KEY} y`, KEY), "x [redacted] y");
}));

// -- Retry-After parsing and the 300 s cap ---------------------------------------------------

test("a long Retry-After is cut to 300 seconds", () => {
  assert.equal(MAX_RETRY_AFTER, 300);
  assert.equal(parseRetryAfter("9".repeat(400)), 300);
  assert.equal(parseRetryAfter("9".repeat(5000)), 300);
  assert.equal(parseRetryAfter("999999999"), 300);
  assert.equal(parseRetryAfter(String(300)), 300);
  assert.equal(parseRetryAfter("301"), 300);
});

test("Retry-After with leading zeros is its value", () => {
  assert.equal(parseRetryAfter("0000005"), 5);
  assert.equal(parseRetryAfter("0".repeat(12) + "7"), 7);
  assert.equal(parseRetryAfter("0000000"), 0);
  assert.equal(parseRetryAfter("0"), 0);
});

test("Retry-After as a date is measured from now and capped", () => {
  const now = Date.parse("2026-12-09T06:00:00.000Z");
  assert.equal(parseRetryAfter("Wed, 09 Dec 2026 06:00:10 GMT", now), 10);
  assert.equal(parseRetryAfter("Wed, 09 Dec 2026 05:00:00 GMT", now), 0);
  assert.equal(parseRetryAfter("Wed, 09 Dec 2027 06:00:00 GMT", now), 300);
});

test("an unusable Retry-After is null", () => {
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("soon"), null);
  assert.equal(parseRetryAfter("-5"), null);
});

// -- validation, stats, process end ---------------------------------------------------------

test("invalid points are refused locally and the rest still go", async (t) => withStub(t, async (stub) => {
  const ez = client(stub);
  const refused = [
    await ez.count("bad:name"), await ez.count(""), await ez.count("   "), await ez.count("x".repeat(129)),
    await ez.count("ok\x1c"), await ez.count("ok\x00"), await ez.count("<b></b>"),
    await ez.value("v", NaN), await ez.value("v", Infinity), await ez.value("v", true),
    await ez.value("v", 1e16), await ez.count("v", "abc"), await ez.count(null),
  ];
  assert.deepEqual(refused, refused.map(() => false));
  assert.equal(await ez.count("x".repeat(128)), true);
  assert.equal(await ez.count("<b>tagged</b> name"), true);
  assert.equal(await ez.value("ok.name-1_2 3", -0.5), true);
  assert.equal(await ez.value("big", 1e15), true);
  await ez.flush();
  const [req] = await stub.waitRequests(1);
  assert.equal(req.items().length, 4);
  await sleep(50);
  assert.deepEqual(ez.stats(), { sent: 4, failed: refused.length, dropped: 0 });
  await ez.close();
}));

test("the stat name rule matches the server rule", () => {
  const cases = new Map([
    ["page_views", true], [" padded ", true], ["a.b-c_d e", true], ["<i>x</i>", true], ["a&b", true],
    ["<x>", false], ["a/b", false], ["naïve", false], ["　", false], ["x　", true],
    ["x\x85", false], ["﻿x", true], ["a".repeat(128), true], ["a".repeat(129), false],
    ["<" + "a".repeat(200) + ">ok", true], ["ok<a/b>", true], ["ok<", true], ["<<>>", false],
  ]);
  for (const [name, ok] of cases) assert.equal(validStatName(name), ok, JSON.stringify(name));
});

test("the batch endpoint is the references' and the version is 0.2.2", () => {
  assert.equal(VERSION, "0.2.2");
  assert.equal(USER_AGENT, "ezstat-js/0.2.2");
  assert.equal(MAX_BATCH_POINTS, 100);
  assert.equal(MAX_BATCH_BYTES, 7168);
  assert.equal(MAX_TRIES, 3);
});

test("points still waiting are sent when the program ends normally", async (t) => withStub(t, async (stub) => {
  const index = pathToFileURL(path.join(here, "..", "index.js")).href;
  const script = `
import { EzStat } from ${JSON.stringify(index)};
const ez = new EzStat(${JSON.stringify(KEY)}, { baseUrl: ${JSON.stringify(stub.url)}, batch: true, timeoutMs: 2000 });
ez.count("exit_a");
ez.value("exit_b", 2);
`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);
  const [req] = await stub.waitRequests(1, 3000);
  assert.deepEqual(req.items(), [{ stat: "exit_a", count: 1 }, { stat: "exit_b", value: 2 }]);
  assert.ok(!(stdout + stderr).includes(KEY), "the key is in the child's output");
}));

test("a flush budget that runs out leaves the batch queued", async (t) => withStub(t, async (stub) => {
  stub.script.push({ status: 503, headers: { "Retry-After": "5" }, body: '{"status":"error"}' });
  const ez = client(stub, { timeoutMs: 1000 });
  await ez.count("late");
  const started = performance.now();
  await ez.flush();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2500, `flush took ${elapsed} ms`);
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 0, dropped: 0 });
  await ez.close();
}));

test("an onError that records points cannot recurse", async (t) => withStub(t, async (stub) => {
  const lines = [];
  const ez = client(stub, { onError: () => lines.push("line") && ez.count("sdk_errors") });
  await ez.close();
  assert.equal(await ez.count("page_view"), false);
  assert.equal(lines.length, 1, `only the outer line is reported: ${JSON.stringify(lines)}`);
  assert.deepEqual(ez.stats(), { sent: 0, failed: 2, dropped: 0 });
}));
