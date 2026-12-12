# ezstat

A tiny, dependency-free JavaScript/TypeScript client for **[EzStat](https://ezstat.dev/?ref=npm)**, a simple hosted metrics API that is drop-in StatHat compatible.

```bash
npm install ezstat
```
```js
import { EzStat } from "ezstat";
const ez = new EzStat(process.env.EZSTAT_API_KEY);

await ez.count("signups");             // +1, queued and sent in a batch (stat is created on first write)
await ez.value("checkout latency ms", 142);
await ez.batch([
  { stat: "a", count: 1 },
  { stat: "b", value: 1.6, t: 1700000000, ikey: "id-1" },
]);
const stats = await ez.listStats();
const series = await ez.getStat("signups", { from: new Date(Date.now() - 864e5) });
await ez.close();                      // sends what is still waiting (also done at a normal exit)
```
- Single writes use the StatHat-compatible form `POST https://api.ezstat.dev/ez`. `batch` sends JSON `{"ezkey","data":[{stat, count|value, t?, ikey?}]}`. A batch is all-or-nothing.
- By default a rejected write still returns HTTP 200 with `{status:"error", msg:"..."}` (for example past the datapoint quota). The client treats that as a failure and throws `EzStatError` with the `msg`. Pass `{ strict: true }` to send `X-EzStat-Strict: 1`, which turns those rejections into real HTTP errors (429 when the datapoint quota is exceeded).
- There is no alerts API in this client. Manage alerts in the dashboard or through the MCP server.
- Reads use the v1 API with a Bearer key. v1 error bodies are `{error: string}`.
- Stat names: up to 128 characters of letters, numbers, spaces, `.`, `_` and `-`.
- Runs in Node 18+, Bun, Deno, edge runtimes and browsers. Don't ship a secret key to browsers.
- Using AI agents? `npx ezstat-mcp-server` or https://mcp.ezstat.dev.

## Batching (on by default)

Since 0.4.0, `count()` and `value()` keep points in memory and send them together; the call
signatures stay the same. Batching needs Node.js 18 or later and its `http`/`https` modules
(Node, Bun and Deno). In browsers and edge runtimes each point is sent at once, as before.
Pass `batch: false` (or `batching: false`) to send every point at once everywhere.

```js
const ez = new EzStat(process.env.EZSTAT_API_KEY);                 // batching on, 10 s flush interval
await ez.count("page_views");        // resolves true: the point is queued
await ez.value("load_time", 42.5);   // resolves true: the point is queued
await ez.flush();                    // sends what is waiting now and keeps going
await ez.close();                    // sends what is waiting, then stops

const now = new EzStat(process.env.EZSTAT_API_KEY, { batch: false }); // one request per point
const alerts = new EzStat(process.env.EZSTAT_API_KEY, { fast: true });        // 1 s flush interval
const slower = new EzStat(process.env.EZSTAT_API_KEY, { flushIntervalMs: 20000 }); // 20 s, at most 30 s
```

With batching on:

- A batch is sent when it holds 1,000 points or 64 KiB of JSON, or when its oldest point is
  ten seconds old, whichever comes first. A request never carries more than 1,000 points (the
  server takes at most 1,000 points or 1,000,000 bytes per request) or 64 KiB of JSON; more
  points are split.
- The flush interval is 10 seconds by default. `flushIntervalMs` sets it per client, in
  milliseconds; a value above 30 seconds is clamped to 30 seconds, and zero, a negative value
  or a value that is not a number uses the default. `fast: true` uses a 1 second flush interval,
  and an explicit `flushIntervalMs` wins over it. The timed flush waits that interval times a
  factor drawn from `[1 - flushJitter, 1 + flushJitter]` (default 0.2, so 8 to 12 seconds on the
  default interval and 0.8 to 1.2 seconds in fast mode), drawn again for every flush, so
  processes started together do not all flush at the same moment; `flushJitter: 0` turns it off
  and the wait is exactly the interval. A full batch never waits, and the jittered wait is not
  clamped to 30 seconds (a 30 second interval may wait up to 36 seconds).
- Alert delay can be up to the flush interval; use fast mode for alert-critical keys.
- Flush times are randomized by up to 20% to spread load.
- Points still in the buffer when the process is killed or ends without a normal exit are not sent unless flush or close was called first.
- A batch of 10 points or more is compressed with zstd (level 3) when Node has zstd built in
  (Node 22.15 and later); smaller batches go uncompressed. If the server answers 415, or 400
  to a compressed body, the same batch is sent again uncompressed and the client stops
  compressing. `compress: false` turns compression off.
- Each point carries the second it was recorded (`t`). Each batch carries one batch id
  (`"batch": "<sender>:<seq>"`, also sent as the `X-Ez-Batch-Id` header), and each point an
  `ikey` derived from it. A retry sends the same bytes, so a batch that was partly stored before
  an error is not stored twice.
- A batch is retried on 502 and 504, on a timeout and on a lost or refused connection, with
  exponential backoff and jitter (0.5 s doubling, at most 30 s between tries). A 429 or 503 is
  retried with the answer's usable `Retry-After` header when it has one (honoured, up to 300
  seconds), and with the same backoff when it has none. After the last try (five in all,
  `maxTries`) a 429 or 503 without `Retry-After` is not counted failed: its points go back to
  the front of the buffer in their original order with their original `t`, the client waits
  (16 to 30 s with jitter) and sends them again as normal batches; they are dropped, and
  counted as dropped, only if the 10,000-point buffer overflows. An answer whose body says
  "do not retry" (looked for in the first 64 KiB, any case)
  is final whatever its status and counts as failed. Each batch is tried at most five times (`maxTries`). Any other
  answer, 4xx included, is not retried.
- Each client has a batch size cap, `client.batchPointsCap`, starting at 1,000 points. When a
  batch of more than 100 points is refused with 429 and a `Retry-After`, the client lowers its
  cap to 100 for the rest of its life and puts the points of that batch back at the front of
  the buffer, in order and with their original `t`. They go out again in batches of at most
  100 points, and are not counted as failed or dropped (the buffer bound still applies). A 429
  for a batch of 100 points or fewer follows the normal `Retry-After` retry.
- Points still waiting are sent when your program exits normally. That exit flush has about
  `timeoutMs` (5 seconds when it is 0 or less), and a request already under way is ended at
  that deadline. Call `await ez.close()` to send them yourself, for example when a worker shuts
  down, or `await ez.flush()` to send them now and keep going. `process.exit()` and signals do
  not flush: call `close()` first.
- Batches reuse one open connection.
- Up to 10,000 points can wait. If more arrive, for example while the network is down, the
  oldest are dropped, counted in `stats().dropped` (also `ez.dropped`), and passed to
  `onDrop(n, total)` when you give one.
- `count()` and `value()` resolve `true` when the point is queued and `false` for a point the
  client refuses (an invalid stat name or a number that is not finite or is larger than 1e15
  in magnitude). One invalid point does not hold back the others.
- `stats()` returns how many points were `sent`, `failed` and `dropped`. With batching off,
  `stats()` counts `count()` and `value()` calls: `sent` when the write succeeded, `failed`
  otherwise; `batch()` is not counted. With batching on, it counts the points written by
  `count()` and `value()`: `sent` when the server accepted them, `failed` when they were not.
- Your API key never appears in an error message or a log line. Points that could not be sent
  are reported to `onError` when you pass one, and stay silent otherwise. When the exit flush
  could not send points and you set up no `onError`, it writes one line to standard error with
  the number of points only.
- Points with a timestamp or ikey of your own are sent one by one, even with batching on.

## Connections

The per-point path keeps its connection: one `EzStat` client sends its requests, one after the
other, over a single TCP (and TLS) connection, and a burst of parallel requests shares a small
pool. This is the connection pool of `fetch` itself (Node's built-in one; the client adds no
dependency), which closes an idle connection after a few seconds, before a server's own idle
limit.

- On the per-point path (batching off), a request that fails after it was written (the server
  reset the connection, a timeout) is **not** sent again: the server may already have stored
  the point. The call rejects and is counted failed; to send it again safely, give the point an
  `ikey`. Batches are retried safely (see "Batching").
- A redirect is never followed, and the `timeoutMs` applies to each request, as before.
- `keepalive: false` sends `Connection: close` with every request, so the server closes the
  connection after it. A custom `fetch` receives the same header.
- Only the first 64 KiB of the answer to a write are read. An answer is an error when `status`
  is `"error"`, or `error` is a non-empty string or `true` (`{"error":0}`, `[]`, `{}` are not).
- With batching on, the batcher keeps its own connection.

## API

### `new EzStat(apiKey, opts?)`

- `apiKey` (string): Your EzStat API key
- `opts.baseUrl` (string): Where points are sent. Default `https://api.ezstat.dev`. It is the
  origin only (no `/api/ez` path).
- `opts.timeoutMs` (number): Request timeout in milliseconds. Default 5000. With batching on,
  `0` or less means no timeout for a batch request and a 5 second budget for `flush()` and
  `close()`. Single requests need a positive value: `0` aborts at once and a negative value
  throws.
- `opts.strict` (boolean): send `X-EzStat-Strict: 1`.
- `opts.batch` (boolean): send points in batches (see above). On by default in Node; `false`
  sends each point at once. `opts.batching` is the same option.
- `opts.flushIntervalMs` (number): how long a point may wait before its batch is sent, in
  milliseconds. Default 10000. A value above 30000 is clamped to 30000; zero, a negative value
  and a value that is not a number use the default. Each timed flush waits this value times a
  jitter factor (see `opts.flushJitter`).
- `opts.fast` (boolean): fast mode, a 1000 ms flush interval. An explicit `opts.flushIntervalMs`
  wins over it. Default `false`.
- `opts.compress` (boolean): compress batches of 10 points or more with zstd. Default `true`.
- `opts.maxTries` (number): tries per batch, the first included. Default 5, at most 20.
- `opts.backoffBaseMs` (number): base of the retry backoff. Default 500.
- `opts.flushJitter` (number): spread of the timed flush. Each timed flush waits the client's
  flush interval times a factor drawn from `[1 - flushJitter, 1 + flushJitter]`, again for every
  flush. Default 0.2 (8 to 12 seconds on the default interval); `0` turns it off (exactly the
  interval); values above 0.5 count as 0.5. The jittered wait is not clamped to 30 seconds.
- `opts.onDrop` (function): `(n, total)`, called when the buffer is full and its oldest point
  is dropped.
- `opts.onError` (function): with batching on, one call for each point the client refuses and
  each batch it could not send. The API key never appears in these errors.
- `opts.keepalive` (boolean): reuse the connection between requests (see "Connections").
  Default `true`; `false` sends `Connection: close`.
- `opts.fetch`: a custom fetch for the per-point path.

### `count(stat, count = 1, opts?)`, `value(stat, value, opts?)`

With batching off they send one request and resolve the parsed answer, or reject with
`EzStatError`. With batching on they resolve `true` when the point is queued and `false` when
it is refused. A point with a timestamp or ikey is sent one by one, even with batching on.

### `flush(timeoutMs?)`

With batching on: sends every queued point now, for up to `timeoutMs` milliseconds (defaults
to the client's timeout). It never waits longer: a batch it could not start stays queued, and a
batch it started and could not store is counted failed.

### `close(timeoutMs?)`

With batching on: sends the points still waiting, for up to about `timeoutMs` milliseconds
(defaults to the client's timeout), then stops. Points recorded after `close()` are refused. It
resolves when it is done and never rejects.

### `stats()`

Returns `{ sent, failed, dropped }`: the number of points sent, failed and dropped so far.
`ez.dropped` is the dropped count alone.

### `batch(items)`, `listStats()`, `getStat(name, range?)`

Unchanged from 0.1.0: `batch` writes many points in one JSON request and is all-or-nothing;
`listStats` and `getStat` read the v1 API with a Bearer key.

## Error Handling

With batching off, a failed write rejects with `EzStatError`; the client throws for network
failures and non-200 responses. With batching on, `count()` and `value()` resolve `false` only
for a point they refuse; points that could not be sent are counted in `stats()` and reported to
`onError`.

```js
if (!(await ez.count("page_views"))) {
  // The point was refused (invalid name or number), or the client is closed.
}
```

Docs: https://ezstat.dev/docs

MIT licensed.
