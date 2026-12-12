// L3-G2: a bare 429/503 after the last try on the Rust route keeps the batch whole: the same
// Ez-Batch-Id, the same bytes and the same explicit t go again, so the server (which dedupes on
// the id) stores the points once. Local stubs only; nothing leaves the machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EzStat } from "../index.js";
import { Stub, KEY } from "./helpers.js";

const E = '{"status":"error"}';
const bare = (status) => ({ status, headers: {}, body: E });
const T0 = 1_700_000_000_000;

async function withStub(t, fn) {
  const stub = await new Stub().start();
  t.after(() => stub.stop());
  await fn(stub);
}

/** What a server that dedupes on Ez-Batch-Id holds: it stores a batch on arrival, even when it then answers 503. */
function serverStore(stub) {
  const byId = new Map();
  for (const r of stub.requests) {
    if (r.url !== "/ez/batch") continue;
    const id = r.headers["ez-batch-id"];
    if (!byId.has(id)) byId.set(id, r.items());
  }
  return byId;
}

async function newBatcher(ez, n) {
  const real = Date.now;
  Date.now = () => T0;
  try { for (let i = 0; i < n; i += 1) await ez.value("v", i); } finally { Date.now = real; }
  const b = ez._batcher;
  clearTimeout(b._timer);
  b._timer = null;
  return b;
}

const rustClient = (stub) => new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, backoffBaseMs: 20, compress: false, batchEndpoint: true });

for (const status of [503, 429]) {
  test("L3-G2: a bare " + status + " after the last try keeps the batch whole: same Ez-Batch-Id, same bytes, same t, stored once", async (t) => withStub(t, async (stub) => {
    for (let i = 0; i < 5; i += 1) stub.script.push(bare(status)); // the server stored the batch, then answered bare
    const ez = rustClient(stub);
    const b = await newBatcher(ez, 3);
    const batch = b._takeBatch();
    const id = batch.batchId;
    assert.deepEqual(await b._deliver(batch, null), { started: true });
    assert.equal(stub.requests.length, 5);
    assert.equal(b._carry, batch, "the batch is carried whole, not re-formed from the buffer");
    assert.equal(b._queue.length, 0, "nothing was requeued as new points");
    assert.equal(b._pending(), 3);
    assert.deepEqual(ez.stats(), { sent: 0, failed: 0, dropped: 0 });
    b._notBefore = 0;
    await ez.flush(10000); // the stub has recovered: the carried batch goes again first
    assert.deepEqual(ez.stats(), { sent: 3, failed: 0, dropped: 0 });
    assert.equal(stub.requests.length, 6);
    assert.deepEqual([...new Set(stub.requests.map((r) => r.headers["ez-batch-id"]))], [id], "one Ez-Batch-Id across every try");
    assert.equal(new Set(stub.requests.map((r) => r.body)).size, 1, "every try is byte-identical");
    const pts = stub.requests[5].items();
    assert.deepEqual(pts.map((p) => p.value), [0, 1, 2]);
    assert.ok(pts.every((p) => p.t === T0 / 1000), "every point keeps its explicit t");
    const held = serverStore(stub); // 6 arrivals, deduped on the id
    assert.equal(held.size, 1);
    assert.equal([...held.values()].flat().length, 3, "stored once: 0 duplicates");
    await ez.close();
  }));
}

test("L3-G2: a bare 503 that recovers within the tries also stays on one Ez-Batch-Id", async (t) => withStub(t, async (stub) => {
  stub.script.push(bare(503));
  const ez = rustClient(stub);
  await ez.count("a");
  await ez.flush();
  assert.equal(stub.requests.length, 2);
  assert.equal(stub.requests[0].headers["ez-batch-id"], stub.requests[1].headers["ez-batch-id"]);
  assert.equal([...serverStore(stub).values()].flat().length, 1);
  await ez.close();
}));

test("L3-G2: the Node route keeps today's behaviour: a bare 503 after the last try requeues the points", async (t) => withStub(t, async (stub) => {
  for (let i = 0; i < 5; i += 1) stub.script.push(bare(503));
  const ez = new EzStat(KEY, { baseUrl: stub.url, timeoutMs: 2000, backoffBaseMs: 20, compress: false }); // batchEndpoint off
  const b = await newBatcher(ez, 2);
  assert.deepEqual(await b._deliver(b._takeBatch(), null), { started: true });
  assert.equal(b._carry, null);
  assert.equal(b._queue.length, 2);
  await ez.close();
}));
