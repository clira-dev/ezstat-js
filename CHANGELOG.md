# Changelog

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
