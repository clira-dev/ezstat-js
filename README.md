# ezstat

A tiny, dependency-free JavaScript/TypeScript client for **[EzStat](https://ezstat.dev/?ref=npm)**, a simple hosted metrics API that is drop-in StatHat compatible.

```bash
npm install ezstat
```
```js
import { EzStat } from "ezstat";
const ez = new EzStat(process.env.EZSTAT_API_KEY);

await ez.count("signups");             // +1 (stat is created on first write)
await ez.value("checkout latency ms", 142);
await ez.batch([
  { stat: "a", count: 1 },
  { stat: "b", value: 1.6, t: 1700000000, ikey: "id-1" },
]);
const stats = await ez.listStats();
const series = await ez.getStat("signups", { from: new Date(Date.now() - 864e5) });
```
- Single writes use the StatHat-compatible form `POST https://api.ezstat.dev/ez`. `batch` sends JSON `{"ezkey","data":[{stat, count|value, t?, ikey?}]}`. A batch is all-or-nothing.
- By default a rejected write still returns HTTP 200 with `{status:"error", msg:"..."}` (for example past the datapoint quota). The client treats that as a failure and throws `EzStatError` with the `msg`. Pass `{ strict: true }` to send `X-EzStat-Strict: 1`, which turns those rejections into real HTTP errors (429 when the datapoint quota is exceeded).
- There is no alerts API in this client. Manage alerts in the dashboard, or through the MCP server on paid plans.
- Reads use the v1 API with a Bearer key. v1 error bodies are `{error: string}`.
- Stat names: up to 128 characters of letters, numbers, spaces, `.`, `_` and `-`.
- Runs in Node 18+, Bun, Deno, edge runtimes and browsers. Don't ship a secret key to browsers.
- Using AI agents? MCP is on paid plans: `npx ezstat-mcp-server` or https://mcp.ezstat.dev.

## Batching (optional)

By default each `count()` and `value()` call sends one request, exactly as before. Turn on
batching with one option; the call signatures stay the same. Batching needs Node.js 18 or later
and its `http`/`https` modules (Node, Bun and Deno); it is not available in browsers or edge
runtimes.

```js
const ez = new EzStat(process.env.EZSTAT_API_KEY, { batch: true });
await ez.count("page_views");        // resolves true: the point is queued
await ez.value("load_time", 42.5);   // resolves true: the point is queued
await ez.flush();                    // sends what is waiting now and keeps going
await ez.close();                    // sends what is waiting, then stops
```

With batching on:

- Points are kept in memory and sent together. A batch is sent when it holds 100 points,
  when the next point would pass 7 KB, or when its oldest point is one second old, whichever
  comes first.
- Points still waiting are sent when your program exits normally. That exit flush has about
  `timeoutMs` (5 seconds when it is 0 or less), and a request already under way is ended at
  that deadline. Call `await ez.close()` to send them yourself, for example when a worker shuts
  down, or `await ez.flush()` to send them now and keep going. `process.exit()` and signals do
  not flush: call `close()` first.
- Batches reuse one open connection.
- Up to 10,000 points can wait. If more arrive, for example while the network is down, the
  oldest are dropped and counted in `stats().dropped`.
- A batch is sent again only when nothing from it was stored: when the server answers 503 or
  429 with a `Retry-After` header (the client waits that long, up to 300 seconds, plus up to
  one second), or when the connection could not be opened, a connect timeout included. Only a
  failure to connect is retried besides those two answers. Each batch is tried at most three
  times. A batch that timed out or lost its connection after it was sent is not sent again,
  because it may already be stored.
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
- Points with a timestamp or ikey are sent one by one, even with batching on.

## Connections

The per-point path keeps its connection: one `EzStat` client sends its requests, one after the
other, over a single TCP (and TLS) connection, and a burst of parallel requests shares a small
pool. This is the connection pool of `fetch` itself (Node's built-in one; the client adds no
dependency), which closes an idle connection after a few seconds, before a server's own idle
limit. On a benchmark through nginx, a new TLS connection per request cost 88-91% of the
throughput.

- A request that fails after it was written (the server reset the connection, a timeout) is
  **not** sent again: the server may already have stored the point. The call rejects and is
  counted failed; to send it again safely, give the point an `ikey`.
- A redirect is never followed, and the `timeoutMs` applies to each request, as before.
- `keepalive: false` sends `Connection: close` with every request, so the server closes the
  connection after it. A custom `fetch` receives the same header.
- Only the first 64 KiB of the answer to a write are read. An answer is an error when `status`
  is `"error"`, or `error` is a non-empty string or `true` (`{"error":0}`, `[]`, `{}` are not).
- With batching on, the batcher still keeps its own connection, as in 0.2.1.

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
- `opts.batch` (boolean): send points in batches (see above). Off by default.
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

Plans: Free $0 (no card, limited free spots; 10 stats, 300k datapoints/month, 30-day retention), Indie $19, Pro $49, Scale $99 a month. Docs: https://ezstat.dev/docs

MIT licensed.
