# Changelog

## 0.4.3 (2026-12-12)

- New opt-in `batchEndpoint` option (default off). When on, batches go to the Rust `/ez/batch` route with an `X-Api-Key` header and an `Ez-Batch-Id`; with the option off, requests are unchanged.
- Retry idempotency (only when `batchEndpoint` is on): after a bare 429/503 on the last try, the batch is kept whole and sent again with the same `Ez-Batch-Id`, the same bytes and the same `t`, instead of requeueing its points under a new id. This prevents duplicate batches on transient 429/503 responses.

## 0.4.2

- Test wording cleanup.

## 0.4.1

- Retry rule: 502, 504, timeouts and lost connections are retried as before. A 429 or 503 with
  a usable `Retry-After` is retried after that wait; without one it is retried with the same
  exponential backoff and jitter (five tries in all). After the last try the points of a bare
  429/503 are not failed or lost: they go back to the front of the buffer in order with their
  original `t`, the client waits before it sends again, and they are dropped (counted as
  dropped) only if the 10,000-point buffer overflows. An answer whose body says "do not retry"
  (first 64 KiB, any case) is final whatever its status and counts as failed.
- Adaptive batch cap: `client.batchPointsCap` starts at 1,000. A batch of more than 100 points
  refused with 429 and `Retry-After` lowers the cap to 100 for the rest of the client's life;
  its points go back to the front of the buffer in order with their original `t` and leave as
  batches of at most 100 points. They are not counted failed or dropped.
- Flush jitter: a timed flush now waits the client's flush interval times a factor drawn
  uniformly from 0.8 to 1.2 (8 s to 12 s on the default 10 s interval, 0.8 s to 1.2 s in fast
  mode), drawn again for every flush (not once per process), so clients started together no
  longer flush in lockstep. New option `flushJitter` (default 0.2; `0` turns it off; clamped to
  0..0.5). The jittered wait is not clamped to 30 s: a 30 s interval may wait up to 36 s.
  Full (1,000-point / 64 KiB) batches still go out at once; retries and backoff are unchanged.
- New exports `FLUSH_JITTER`, `MAX_FLUSH_JITTER`, `flushJitterOption()` and `flushWaitMs()`.

## 0.4.0 (unreleased)

- Batching is on by default in Node (Node, Bun, Deno). `batch: false` (or `batching: false`)
  sends each point at once, as 0.2 did by default. Browsers and edge runtimes still send each
  point at once. With batching on, `count()` and `value()` resolve `true` (queued) or `false`
  (refused) instead of the server's answer.
- A batch goes out when it holds 1,000 points or 64 KiB of JSON, or when its oldest point is
  10 s old, on `flush()`, on `close()` and at a normal process exit. Requests carry at most
  1,000 points and 64 KiB of JSON (was 7 KB); larger sets are split.
- The flush interval is 10 s by default and is set per client with `flushIntervalMs`
  (milliseconds): above 30 s it is clamped to 30 s, and zero, a negative value or a value that
  is not a number uses the default. `fast: true` uses a 1 s flush interval, and an explicit
  `flushIntervalMs` wins over it.
- Alert delay can be up to the flush interval; use fast mode for alert-critical keys.
- Flush times are randomized by up to 20% to spread load.
- Points still in the buffer when the process is killed or ends without a normal exit are not sent unless flush or close was called first.
- Batches of 10 points or more are zstd-compressed (level 3) when Node has zstd built in; single
  points and small batches go uncompressed. A 415, or a 400 to a compressed body, sends the same
  batch again uncompressed and turns compression off for the client. `compress: false` opts out.
- One batch id per request (`"batch": "<sender>:<seq>"` in the body and the `X-Ez-Batch-Id`
  header) and one `ikey` per point derived from it; every point carries the second it was
  recorded (`t`). A retry re-sends the same bytes, so a partly stored batch is not stored twice.
- Retries: 429, 502, 503, 504, timeouts and network errors (also after the request was written),
  with exponential backoff and jitter (0.5 s base, 30 s cap, `Retry-After` honoured), at most 5
  tries (`maxTries`). Other 4xx answers are not retried. A batch put back by a flush or close
  budget keeps its bytes and its tries.
- `onDrop(n, total)` callback and `ez.dropped` getter for points dropped when the 10,000-point
  buffer is full; `stats().dropped` as before.
- README: the Batching section; no pricing wording.

## 0.2.2 (unreleased)

- Keep-alive is the default for the per-point path: sequential sends go over one TCP connection and
  parallel ones share a pool (`fetch`'s own). The client waits one tick after reading an answer so
  `fetch` has put the connection back before the next send (0.2.1 opened a second connection for
  every other send). `keepalive: false` sends `Connection: close` (a custom `fetch` gets the header too).
- A request that fails after it was written is not sent again, so a point is never counted twice;
  the call rejects and is counted failed. Use an `ikey` to send it again safely.
- Only the first 64 KiB of the answer to a write are read; one rule for an error answer in every SDK:
  `status` is `"error"`, or `error` is a non-empty string or `true` (`{"error":0}`, `[]`, `{}` and
  `{"Status":"error"}` are not). Reads (`/api/v1`) keep the `status` check.
- README: the Connections section and the `keepalive` option.

## 0.2.1 (unreleased)

- Redirects are refused on every request that goes through `fetch` (the per-point `POST /ez`,
  `batch()` and the `/api/v1` reads). `_send()` now passes `redirect: "manual"` to `fetch`,
  including a custom `fetch` given in the options. Before, fetch's default `redirect: "follow"`
  re-sent a 307 or 308 answer to a POST, with the key in the body, to the redirect target, and a
  same-origin redirect kept the `Authorization: Bearer` header.
- A 3xx answer, an opaque redirect (browsers), a response that reports `redirected`, or a fetch
  that throws on a redirect (`redirect: "error"`) rejects with an `EzStatError` whose message is
  `EzStat: the redirect was refused (HTTP <status>)`, with the key redacted.
- The opt-in batcher is unchanged: it uses Node's `http.request`, which does not follow redirects.
- Not released; no tag.
