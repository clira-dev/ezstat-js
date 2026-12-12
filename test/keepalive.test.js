// 0.2.2: the per-point path keeps one connection and reuses it. Every server here is a stub
// bound to 127.0.0.1 that counts the TCP connections it accepts; nothing leaves the machine.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EzStat, EzStatError } from "../index.js";

const KEY = "SECRETKEY-abc123";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A server whose behaviour is picked by the stat name in the form body. */
async function counting(extra = {}) {
  const state = { conns: 0, reqs: [], headers: [] };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const stat = new URLSearchParams(raw).get("stat");
      state.reqs.push(stat);
      state.headers.push(req.headers);
      if (stat === "dies") { req.socket.destroy(); return; }
      if (stat === "hang") return;
      if (extra.answer) { extra.answer(stat, req, res); return; }
      res.setHeader("content-type", "application/json");
      if (stat === "bye") { res.end('{"status":"ok"}', () => req.socket.destroy()); return; }
      res.end('{"status":"ok"}');
    });
  });
  server.on("connection", () => { state.conns += 1; });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => { server.closeAllConnections(); server.close(); };
  return state;
}

test("30 sends over one TCP connection", async () => {
  const s = await counting();
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: s.url });
    for (let i = 0; i < 30; i++) await ez.count("signups");
    assert.equal(s.conns, 1);
    assert.equal(s.reqs.length, 30);
    assert.deepEqual(ez.stats(), { sent: 30, failed: 0, dropped: 0 });
  } finally { s.close(); }
});

test("a burst of parallel sends shares a pool that does not grow", async () => {
  const s = await counting();
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: s.url });
    await Promise.all(Array.from({ length: 10 }, () => ez.count("p")));
    const first = s.conns;
    assert.ok(first >= 1 && first <= 10);
    await Promise.all(Array.from({ length: 10 }, () => ez.count("p")));
    assert.equal(s.conns, first, "the second burst reused the first one's connections");
  } finally { s.close(); }
});

test("keepalive: false asks the server to close after every request", async () => {
  const s = await counting();
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: s.url, keepalive: false });
    for (let i = 0; i < 4; i++) await ez.count("signups");
    assert.equal(s.conns, 4);
    assert.ok(s.headers.every((h) => h.connection === "close"));
    const on = new EzStat(KEY, { batch: false, baseUrl: s.url });
    await on.count("x");
    assert.notEqual(s.headers.at(-1).connection, "close");
  } finally { s.close(); }
});

test("a custom fetch gets the Connection header only when keepalive is off", async () => {
  const seen = [];
  const fetchStub = async (url, init) => {
    seen.push(init.headers);
    return new Response('{"status":"ok"}', { status: 200 });
  };
  await new EzStat(KEY, { batch: false, fetch: fetchStub }).count("a");
  await new EzStat(KEY, { batch: false, fetch: fetchStub, keepalive: false }).count("a");
  assert.equal(seen[0].Connection, undefined);
  assert.equal(seen[1].Connection, "close");
});

test("a send after the server closed the connection reconnects, each point stored once", async () => {
  const s = await counting();
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: s.url });
    await ez.count("bye");
    await sleep(100);
    await ez.count("after");
    assert.equal(s.conns, 2);
    assert.deepEqual(s.reqs, ["bye", "after"]);
  } finally { s.close(); }
});

test("a connection that dies after the request was read is not retried: no duplicate", async () => {
  const s = await counting();
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: s.url });
    await ez.count("warm");
    await assert.rejects(ez.count("dies"), (e) => e instanceof Error);
    assert.equal(s.reqs.filter((x) => x === "dies").length, 1, "the server saw the point once");
    await ez.count("after");
    assert.deepEqual(s.reqs, ["warm", "dies", "after"]);
    assert.deepEqual(ez.stats(), { sent: 2, failed: 1, dropped: 0 });
  } finally { s.close(); }
});

test("the timeout still applies on a kept connection", async () => {
  const s = await counting();
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: s.url, timeoutMs: 300 });
    await ez.count("fast");
    const t = Date.now();
    await assert.rejects(ez.count("hang"));
    assert.ok(Date.now() - t < 2000);
    await ez.count("after");
  } finally { s.close(); }
});

test("redirects are still refused and never followed, on a kept connection", async () => {
  const target = await counting();
  const source = await counting({
    answer: (stat, req, res) => { res.statusCode = 307; res.setHeader("location", `${target.url}/ez`); res.end(); },
  });
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: source.url });
    for (let i = 0; i < 3; i++) {
      await assert.rejects(ez.count("a"), (e) => e instanceof EzStatError && /redirect was refused/.test(e.message));
    }
    assert.equal(target.reqs.length, 0);
    assert.equal(source.reqs.length, 3);
  } finally { source.close(); target.close(); }
});

test("one rule for an error answer to a write, and only the first 64 KiB are read", async () => {
  const bodies = new Map();
  const s = await counting({
    answer: (stat, req, res) => { res.setHeader("content-type", "application/json"); res.end(bodies.get(stat)); },
  });
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: s.url });
    const refused = ['{"status":"error"}', '{"error":"x"}', '{"error":"0"}', '{"error":true}'];
    const fine = ['{"status":"ok"}', '{"error":0}', '{"error":[]}', "{}", '{"error":false}', '{"error":""}',
      '{"error":null}', '{"Status":"error"}', '{"Error":"x"}', "[]", "null", "ok", '{"status":"error"'];
    let n = 0;
    for (const b of refused) { bodies.set(`r${n}`, b); await assert.rejects(ez.count(`r${n}`), EzStatError, b); n++; }
    for (const b of fine) { bodies.set(`f${n}`, b); await assert.doesNotReject(ez.count(`f${n}`), b); n++; }
    bodies.set("big", `{"pad":"${"x".repeat(70000)}","status":"error"}`);
    await assert.doesNotReject(ez.count("big"));
    // The connection is still good after the cut-off answer.
    bodies.set("ok", '{"status":"ok"}');
    await assert.doesNotReject(ez.count("ok"));
  } finally { s.close(); }
});

test("the key is not in an error message, whatever the offset of the cut", async () => {
  for (const pad of [150, 188, 192, 196, 199, 200, 205]) {
    const s = await counting({
      answer: (stat, req, res) => {
        res.statusCode = 500;
        res.end(`${"x".repeat(pad)}${KEY} tail`);
      },
    });
    try {
      const ez = new EzStat(KEY, { batch: false, baseUrl: s.url });
      await assert.rejects(ez.count("a"), (e) => {
        for (let n = 4; n <= KEY.length; n++) {
          for (let i = 0; i + n <= KEY.length; i++) assert.ok(!e.message.includes(KEY.slice(i, i + n)), `pad ${pad}`);
        }
        return true;
      });
    } finally { s.close(); }
  }
});
