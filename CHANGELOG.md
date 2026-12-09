# Changelog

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
