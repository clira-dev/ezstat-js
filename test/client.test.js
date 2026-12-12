import { test } from "node:test";
import assert from "node:assert/strict";
import { EzStat, EzStatError } from "../index.js";

function fakeFetch(calls, status = 200, body = '{"status":200,"msg":"ok"}') {
  return async (url, init) => { calls.push({ url, init }); return new Response(body, { status }); };
}

test("count posts the StatHat-compatible /ez form without the strict header by default", async () => {
  const calls = [];
  const ez = new EzStat("KEY", { batch: false, fetch: fakeFetch(calls) });
  assert.deepEqual(await ez.count("signups", 2, { timestamp: 1700000000 }), { status: 200, msg: "ok" });
  assert.equal(calls[0].url, "https://api.ezstat.dev/ez");
  assert.equal(calls[0].init.headers["X-EzStat-Strict"], undefined);
  assert.equal(calls[0].init.body.toString(), "ezkey=KEY&stat=signups&count=2&t=1700000000");
});

test("strict: true sends X-EzStat-Strict: 1", async () => {
  const calls = [];
  const ez = new EzStat("KEY", { batch: false, fetch: fakeFetch(calls), strict: true });
  await ez.count("signups");
  assert.equal(calls[0].init.headers["X-EzStat-Strict"], "1");
});

test("value, optional ikey, and v1 reads", async () => {
  const calls = [];
  const ez = new EzStat("KEY", { batch: false, fetch: fakeFetch(calls, 200, "{}") });
  await ez.value("latency ms", 142.5, { ikey: "k1" });
  await ez.getStat("latency ms", { from: "2026-12-01T00:00:00Z" });
  assert.equal(calls[0].init.body.toString(), "ezkey=KEY&stat=latency+ms&value=142.5&ikey=k1");
  assert.equal(calls[1].url, "https://api.ezstat.dev/api/v1/stats/latency%20ms?from=2026-12-01T00%3A00%3A00Z");
  assert.equal(calls[1].init.headers.Authorization, "Bearer KEY");
});

test("batch posts JSON {ezkey, data:[{stat, count|value, t?, ikey?}]}", async () => {
  const calls = [];
  const ez = new EzStat("KEY", { batch: false, fetch: fakeFetch(calls) });
  await ez.batch([
    { stat: "a", count: 1 },
    { stat: "b", value: 1.6, t: 1700000000, ikey: "id-1" },
  ]);
  assert.equal(calls[0].url, "https://api.ezstat.dev/ez");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    ezkey: "KEY",
    data: [
      { stat: "a", count: 1 },
      { stat: "b", value: 1.6, t: 1700000000, ikey: "id-1" },
    ],
  });
});

test("HTTP 200 with status:'error' is a failure carrying msg", async () => {
  const calls = [];
  const body = '{"status":"error","msg":"datapoint limit reached. Upgrade at /pricing"}';
  const ez = new EzStat("KEY", { batch: false, fetch: fakeFetch(calls, 200, body) });
  await assert.rejects(ez.count("x"), (e) => (
    e instanceof EzStatError
    && e.status === 200
    && e.msg === "datapoint limit reached. Upgrade at /pricing"
  ));
  await assert.rejects(
    ez.batch([]),
    (e) => e instanceof EzStatError && e.msg === "datapoint limit reached. Upgrade at /pricing",
  );
});

test("empty-data-array error body is a failure; strict quota uses 429", async () => {
  const empty = '{"status":"error","msg":"empty data array"}';
  const ezEmpty = new EzStat("KEY", { batch: false, fetch: fakeFetch([], 200, empty) });
  await assert.rejects(ezEmpty.batch([]), (e) => e instanceof EzStatError && e.status === 200 && e.msg === "empty data array");

  const ez429 = new EzStat("KEY", { batch: false, fetch: fakeFetch([], 429, '{"status":"error","msg":"datapoint limit reached"}'), strict: true });
  await assert.rejects(ez429.count("x"), (e) => e instanceof EzStatError && e.status === 429 && e.msg === "datapoint limit reached");
});

test("v1 errors use {error}; bad names never leave the process; no alerts API", async () => {
  const calls = [];
  const ez = new EzStat("KEY", { batch: false, fetch: fakeFetch(calls, 401, '{"error":"bad key"}') });
  await assert.rejects(ez.listStats(), (e) => e instanceof EzStatError && e.status === 401 && e.msg === "bad key");
  await assert.rejects(ez.count("a&b"), /Invalid stat name/);
  await assert.rejects(async () => ez.batch([{ stat: "a&b", count: 1 }]), /Invalid stat name/);
  assert.equal(typeof ez.batch, "function");
  assert.equal(ez.alerts, undefined);
  assert.equal(ez.listAlerts, undefined);
  assert.equal(calls.length, 1);
});
