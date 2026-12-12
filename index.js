// EzStat client 0.4.3: zero dependencies, Node >= 18 (the per-point path also runs in Deno, Bun,
// edge runtimes and browsers; batching, on by default in Node, uses the Node http/https keep-alive
// agent and Node's built-in zstd when it has one).
// API reference: https://ezstat.dev/docs
const STAT_RE = /^[A-Za-z0-9 ._-]{1,128}$/;

export const VERSION = "0.4.3";
export const MAX_BATCH_POINTS = 1000;
// The server takes 1000 points or 1,000,000 bytes per request; a batch stays far below both.
export const MAX_BATCH_BYTES = 64 * 1024;
export const FLUSH_INTERVAL_MS = 10000;
/** The flush interval of fast mode (`fast: true`). */
export const FAST_FLUSH_INTERVAL_MS = 1000;
/** The longest flush interval a client may ask for: a longer one is clamped to this. */
export const MAX_FLUSH_INTERVAL_MS = 30000;
/**
 * A timed flush waits the client's flush interval times a factor drawn from [1 - j, 1 + j],
 * j = the `flushJitter` option (default 0.2: 8 s to 12 s on the default interval, 0.8 s to 1.2 s
 * in fast mode), drawn again for every flush, so clients started together do not flush in
 * lockstep. 0 turns it off; larger values are capped at 0.5. The drawn wait is not clamped to
 * MAX_FLUSH_INTERVAL_MS: a 30 s interval may wait up to 36 s.
 */
export const FLUSH_JITTER = 0.2;
export const MAX_FLUSH_JITTER = 0.5;
export const MAX_BUFFER_POINTS = 10000;
// Tries per batch, the first included. Retries back off exponentially with jitter.
export const MAX_TRIES = 5;
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 30000;
/** Kept for compatibility: the first retry wait after a failed connect (now the backoff base x 2). */
export const CONNECT_RETRY_WAIT_MS = 1000;
export const MAX_RETRY_AFTER = 300;
/** Batches above this many points that get a 429 with Retry-After lower the client's cap to it. */
const REDUCED_BATCH_POINTS = 100;
const MAX_ANSWER_SCAN = 64 * 1024; // only the first 64 KiB of an answer is read for "do not retry"
/** A batch of this many points or more is sent zstd-compressed (level 3); smaller ones never are. */
export const COMPRESS_MIN_POINTS = 10;
export const ZSTD_LEVEL = 3;
/** A compressed body larger than this goes uncompressed (the server's compressed-body cap). */
export const MAX_COMPRESSED_BYTES = 256 * 1024;
export const USER_AGENT = "ezstat-js/0.4.3";
// What one point's ikey adds to its JSON at most: ,"ikey":"<16 + up to 11 + 1 + up to 3>".
const IKEY_ITEM_BYTES = 41;
// What the batch token adds to the body at most: ,"batch":"<32 hex>:<up to 16 digits>".
const TOKEN_BYTES = 60;
const KEEPALIVE_IDLE_MS = 30000;
// How long a client stays on the Node endpoint after it fell back from the Rust batch endpoint.
const NODE_STICKY_MS = 10 * 60 * 1000;

export class EzStatError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   * @param {unknown} [body]
   * @param {string} [msg]  EzStat's `msg` (from /ez) or `error` (from /api/v1)
   */
  constructor(message, status, body, msg) {
    super(message);
    this.name = "EzStatError";
    this.status = status;
    this.body = body;
    this.msg = msg ?? messageFrom(body);
  }
}

function messageFrom(body) {
  if (body && typeof body === "object") return body.msg ?? body.error;
}

// --- helpers shared by the batching path ----------------------------------------------------

const TRIM_SET = new Set(Array.from(
  "\t\n\u000b\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
  + "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"));
const MARKUP_CHARS = /[<>"'&]/g;
const NAME_CHARS = /^[A-Za-z0-9_\-. ]+$/;
const MAX_ABS_NUMBER = 1e15;
// The three HTTP-date forms (RFC 1123, RFC 850, asctime), nothing looser. An HTTP date is
// always UTC, whatever the machine's zone is.
const MONTHS = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
// Zone names Python's email.utils knows, in minutes east of UTC. An unknown name is read as UTC,
// as Python does (it returns a naive datetime, which the caller then takes as UTC).
const ZONE_OFFSETS = {
  UT: 0, UTC: 0, GMT: 0, Z: 0,
  EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420,
  HST: -600, HDT: -540, AKST: -540, AKDT: -480,
  AEST: 600, AEDT: 660, ACST: 570, ACDT: 630, AWST: 480, AWDT: 540, NZST: 720, NZDT: 780,
};
const HTTP_DATE_RE = /^[A-Za-z]{3}, (\d{1,2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ([A-Za-z]{1,5}|[+-]\d{4})$/;
const HTTP_DATE_850_RE = /^[A-Za-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const HTTP_DATE_ASCTIME_RE = /^[A-Za-z]{3} ([A-Za-z]{3}) ( ?\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const MAX_STAT_NAME_LENGTH = 128;

function trimSet(s) {
  let a = 0;
  let b = s.length;
  while (a < b && TRIM_SET.has(s[a])) a += 1;
  while (b > a && TRIM_SET.has(s[b - 1])) b -= 1;
  return s.slice(a, b);
}

// Removes each "<" through the first ">" after it, in one pass, the way the server does.
function stripTags(s) {
  let start = s.indexOf("<");
  if (start === -1) return s;
  let out = "";
  let pos = 0;
  while (start !== -1) {
    const end = s.indexOf(">", start + 1);
    if (end === -1) break;
    out += s.slice(pos, start);
    pos = end + 1;
    start = s.indexOf("<", pos);
  }
  return out + s.slice(pos);
}

/** The server's acceptance rule for stat names. */
export function validStatName(stat) {
  if (typeof stat !== "string" || trimSet(stat) === "") return false;
  const cleaned = trimSet(stripTags(stat).replace(MARKUP_CHARS, ""));
  return cleaned.length > 0 && cleaned.length <= MAX_STAT_NAME_LENGTH && NAME_CHARS.test(cleaned);
}

/** The JSON text for a count or value, or null when the server would refuse it. */
function numberJson(x) {
  if (typeof x === "boolean") return null;
  let n;
  if (typeof x === "number") {
    n = x;
  } else if (typeof x === "string" && x.trim() !== "") {
    n = Number(x);
  } else {
    return null;
  }
  if (!Number.isFinite(n) || Math.abs(n) > MAX_ABS_NUMBER) return null;
  return String(n);
}

/** JSON text with non-ASCII characters escaped, like Python's json.dumps. */
function jsonString(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) =>
    "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function zoneOffsetMinutes(zone) {
  if (/^[+-]\d{4}$/.test(zone)) {
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(3, 5));
    if (hours > 23 || minutes > 59) return NaN;
    return (zone[0] === "-" ? -1 : 1) * (hours * 60 + minutes);
  }
  const known = ZONE_OFFSETS[zone.toUpperCase()];
  return known === undefined ? 0 : known;
}

function httpDatePartsMs(year, monthName, day, hour, minute, second, offset) {
  const month = MONTHS[monthName];
  if (month === undefined || !Number.isFinite(offset)) return null;
  const asUtc = Date.UTC(year, month, day, hour, minute, second);
  const check = new Date(asUtc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== day
    || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second) return null;
  return asUtc - offset * 60000;
}

/** Milliseconds since the epoch for the three HTTP-date forms, always UTC, or null. */
function httpDateMs(text) {
  let m = HTTP_DATE_RE.exec(text);
  if (m) {
    return httpDatePartsMs(+m[3], m[2], +m[1], +m[4], +m[5], +m[6], zoneOffsetMinutes(m[7]));
  }
  m = HTTP_DATE_850_RE.exec(text);
  if (m) {
    const two = +m[3];
    return httpDatePartsMs(two < 50 ? 2000 + two : 1900 + two, m[2], +m[1], +m[4], +m[5], +m[6], 0);
  }
  m = HTTP_DATE_ASCTIME_RE.exec(text);
  if (m) {
    // The asctime form has no zone: HTTP dates are UTC, never local time.
    return httpDatePartsMs(+m[6], m[1], +String(m[2]).trim(), +m[3], +m[4], +m[5], 0);
  }
  return null;
}

/**
 * Seconds to wait from a Retry-After header (delta-seconds or HTTP-date), or null.
 * Waits longer than 300 seconds are treated as 300.
 */
export function parseRetryAfter(header, now = Date.now()) {
  if (header == null) return null;
  const text = String(header).trim();
  if (/^[0-9]+$/.test(text)) {
    // Leading zeros say nothing about the size: "0000005" is 5, not the cap.
    const digits = text.replace(/^0+/, "");
    if (digits.length > 6) return MAX_RETRY_AFTER; // far past the cap: no need to convert it
    return Math.min(Number(digits || "0"), MAX_RETRY_AFTER);
  }
  const when = httpDateMs(text); // only the three HTTP-date forms, all as UTC
  if (when === null || !Number.isFinite(when)) return null;
  const seconds = (when - now) / 1000;
  return Math.min(Math.max(seconds, 0), MAX_RETRY_AFTER);
}

/** Percent-encoding like Python's urllib.parse.quote(key, safe=""): !'()* are escaped too. */
function strictQuote(s) {
  return encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Replaces the API key, as written and in the escaped forms the references redact, with
 * [redacted]: the key, quote(key, safe=""), quote_plus(key), the form encoding the request
 * bodies use, and the JSON-escaped form jsonString() writes.
 */
export function redact(text, key) {
  if (typeof text !== "string" || typeof key !== "string" || key === "") return text;
  let quoted = "";
  let json = "";
  let strict = "";
  let strictPlus = "";
  let form = "";
  try {
    quoted = JSON.stringify(key).slice(1, -1);
    json = jsonString(key).slice(1, -1);
    strict = strictQuote(key);
    strictPlus = strict.replace(/%20/g, "+");
    form = new URLSearchParams({ k: key }).toString().slice(2);
  } catch {
    // A lone surrogate cannot be encoded: the plain form is still redacted.
  }
  const forms = new Set([
    key,
    quoted,
    json,
    strict,
    strictPlus,
    form,
    encodeURIComponent(key),
    encodeURIComponent(key).replace(/%20/g, "+"),
  ]);
  let out = text;
  // The longest form first, so no form can leave a piece of another one behind.
  for (const f of [...forms].sort((a, b) => b.length - a.length)) {
    if (f) out = out.split(f).join("[redacted]");
  }
  return out;
}

function redactDeep(value, key) {
  if (typeof value === "string") return redact(value, key);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, key));
  if (value && typeof value === "object") {
    // Object.fromEntries defines own data properties, so a "__proto__" key stays a key.
    return Object.fromEntries(Object.entries(value)
      .map(([k, v]) => [redact(k, key), redactDeep(v, key)]));
  }
  return value;
}

// A fetch called with `redirect: "error"` throws a TypeError ("fetch failed", cause
// "unexpected redirect") instead of returning the 3xx answer.
function isRedirectError(err) {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth += 1) {
    if (typeof e.message === "string" && /unexpected redirect/i.test(e.message)) return true;
  }
  return false;
}

function redirectRefused(apiKey, status) {
  const code = status >= 300 && status < 400 ? ` (HTTP ${status})` : "";
  return new EzStatError(redact(`EzStat: the redirect was refused${code}`, apiKey), status || undefined);
}

/**
 * The one rule for an error answer to a point write, the same in every SDK: `status` is exactly
 * "error", or `error` is a non-empty string or `true`. Keys are matched exactly (`Status` is not
 * `status`); `{"error":0}`, `[]` and `{}` are not refusals.
 */
function isRefusal(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const error = Object.hasOwn(data, "error") ? data.error : undefined;
  return data.status === "error" || error === true || (typeof error === "string" && error !== "");
}

/** Only this much of an answer to a write is read. */
const MAX_ANSWER_BYTES = 64 * 1024;

/** The first MAX_ANSWER_BYTES of the answer, as text. */
async function readAnswer(res) {
  const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (!reader) return (await res.text()).slice(0, MAX_ANSWER_BYTES);
  const chunks = [];
  let total = 0;
  while (total < MAX_ANSWER_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  if (total >= MAX_ANSWER_BYTES) {
    try { await reader.cancel(); } catch { /* the rest is not used */ }
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return new TextDecoder().decode(all.subarray(0, MAX_ANSWER_BYTES));
}

/**
 * Lets the HTTP client put the connection back in its pool before the caller's next send: the
 * next request issued from the same tick as the end of the answer would otherwise find the
 * connection busy and open a second one.
 */
function yieldToPool() {
  return new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve);
    else setTimeout(resolve, 0);
  });
}

function isErrorAnswer(text) {
  try {
    const parsed = JSON.parse(text);
    return !!parsed && typeof parsed === "object" && parsed.status === "error";
  } catch {
    return false;
  }
}

function monotonic() {
  return performance.now();
}

/** How long flush() and close() may spend: the timeout when it is positive, else 5 s. */
function budgetMs(timeoutMs, arg) {
  const value = arg === undefined || arg === null ? timeoutMs : arg;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 5000;
  return n;
}

/** One request's timeout: null means no timeout. */
function requestTimeoutMs(timeoutMs) {
  const n = Number(timeoutMs);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The client's flush interval in ms. An explicit `flushIntervalMs` wins over `fast`: a positive
 * number is honoured and clamped to MAX_FLUSH_INTERVAL_MS, zero, a negative value and anything
 * that is not a number fall back to the default. Without an interval option, `fast: true` gives
 * FAST_FLUSH_INTERVAL_MS and anything else the default.
 */
function resolveFlushIntervalMs(opts) {
  const raw = opts.flushIntervalMs;
  if (raw !== undefined && raw !== null) {
    const n = typeof raw === "number" ? raw : (typeof raw === "string" ? Number(raw) : NaN);
    if (Number.isNaN(n) || n <= 0) return FLUSH_INTERVAL_MS;
    return Math.min(n, MAX_FLUSH_INTERVAL_MS);
  }
  return opts.fast ? FAST_FLUSH_INTERVAL_MS : FLUSH_INTERVAL_MS;
}

// Lazily loaded so that a browser bundle of the per-point path never asks for node:http.
// No literal "node:" specifier: a bundler would resolve it at build time. Node's own
// process.getBuiltinModule is used when present, else a dynamic import of a computed name.
let httpModule = null;
let httpsModule = null;
async function builtinModule(name) {
  const get = globalThis.process && typeof globalThis.process.getBuiltinModule === "function"
    ? globalThis.process.getBuiltinModule
    : null;
  if (get) return get.call(globalThis.process, name);
  return (await import(/* webpackIgnore: true */ /* @vite-ignore */ name)).default;
}
async function loadHttp(protocol) {
  if (protocol === "https:") {
    if (!httpsModule) httpsModule = await builtinModule("node:https");
    return httpsModule;
  }
  if (!httpModule) httpModule = await builtinModule("node:http");
  return httpModule;
}

let zlibModule;
async function loadZlib() {
  if (zlibModule === undefined) {
    try {
      const z = await builtinModule("node:zlib");
      zlibModule = z && typeof z.zstdCompressSync === "function" ? z : null;
    } catch {
      zlibModule = null; // no zstd here: every batch goes uncompressed
    }
  }
  return zlibModule;
}

function randomBytes(n) {
  const out = new Uint8Array(n);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  const get = globalThis.process && typeof globalThis.process.getBuiltinModule === "function"
    ? globalThis.process.getBuiltinModule : null;
  const c = get ? get.call(globalThis.process, "node:crypto") : null;
  if (c && typeof c.randomFillSync === "function") return c.randomFillSync(out);
  for (let i = 0; i < n; i += 1) out[i] = Math.floor(Math.random() * 256);
  return out;
}

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The wait before retry number `tries` (1 = the first retry): exponential, capped, with jitter. */
export function backoffMs(tries, random = Math.random, baseMs = BACKOFF_BASE_MS) {
  const cap = Math.min(BACKOFF_MAX_MS, baseMs * 2 ** Math.max(tries, 1));
  return cap / 2 + random() * (cap / 2);
}

/**
 * The `flushJitter` option as used: a finite number clamped to 0..MAX_FLUSH_JITTER; anything
 * else (missing, not a number) is the default, FLUSH_JITTER.
 */
export function flushJitterOption(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return FLUSH_JITTER;
  return Math.min(MAX_FLUSH_JITTER, Math.max(0, value));
}

/**
 * The wait of one timed flush: `intervalMs` times a factor drawn uniformly from
 * [1 - jitter, 1 + jitter] with `random` (a value in [0, 1), as Math.random gives). A jitter of
 * 0 gives the interval itself. Size-triggered flushes never wait for this.
 */
export function flushWaitMs(intervalMs = FLUSH_INTERVAL_MS, jitter = FLUSH_JITTER, random = Math.random) {
  const j = flushJitterOption(jitter);
  if (j === 0) return intervalMs;
  let r = Number(random());
  if (!Number.isFinite(r)) r = 0.5;
  r = Math.min(1, Math.max(0, r));
  return intervalMs * (1 + j * (2 * r - 1));
}

/**
 * The ikey of point `index` of a batch: the sender's 16-character prefix, the batch sequence in
 * base 36, "-", the index. 1 to 32 characters of [A-Za-z0-9_-], as the server requires. The same
 * batch always carries the same ikeys, so a retry after a partial store is deduplicated.
 */
export function batchIkey(prefix, seq, index) {
  return `${prefix}${seq.toString(36)}-${index}`;
}

/**
 * A UUIDv7 as canonical 8-4-4-4-12 lowercase hex: the first 48 bits are `ms` (Unix milliseconds),
 * then the version nibble 7, 74 random bits and the variant 10xx.
 */
function uuidV7(ms, bytes = randomBytes(10)) {
  const b = new Uint8Array(16);
  let t = Math.floor(ms);
  for (let i = 5; i >= 0; i -= 1) { b[i] = t % 256; t = Math.floor(t / 256); }
  b.set(bytes.subarray(0, 10), 6);
  b[6] = (b[6] & 0x0f) | 0x70; // version 7
  b[8] = (b[8] & 0x3f) | 0x80; // variant 10xx
  const hex = Buffer.from(b).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// --- routing: the Rust batch endpoint, the Node endpoint only as a fallback ------------------
//
// With `batchEndpoint` (OFF by default; opt in with batchEndpoint: true, and not before L2 is live, because a batch sent there gets no Node/Supabase copy) a batch goes to POST {baseUrl}/ez/batch first. That request
// carries the API key in `X-Api-Key`, the batch's UUIDv7 in `Ez-Batch-Id` and a body of
// {"data":[{"stat":..,"count"|"value":..,"t":..}, ..]}: no ezkey, no batch token, no per-point
// ikey, every point with the `t` it was recorded with. The `Ez-Batch-Id` is drawn once, when the
// batch is taken, and every retry of that batch sends the same id and the same bytes.
//
// A batch falls back to the Node endpoint (POST {baseUrl}/api/ez, today's request: the ezkey, the
// batch token and the per-point ikeys in the body) ONLY when the Rust attempt provably stored
// nothing:
//   (a) the connection was never established (ECONNREFUSED, a DNS failure, a connect timeout
//       before any request byte was written), or
//   (b) the answer was HTTP 404, 405 or 501 (the endpoint is not enabled on this server).
// Every other outcome stays on the Rust endpoint and is retried there with the same
// `Ez-Batch-Id`: a 2xx, any other 4xx (400, 401, 413, 415, 422 are decided: no retry, no
// fallback), a 429 (with Retry-After), a 5xx, and a read timeout or a reset after the request was
// sent. A batch that has been sent to the Node endpoint once stays there for all its retries and
// never moves back; after a fallback the client keeps to the Node endpoint for ten minutes, then
// the next new batch tries the Rust endpoint again. The two endpoints dedupe on different
// identities, so this rule is what keeps a batch from being stored twice: a batch falls back only
// while no attempt of it on the Rust endpoint can have stored anything.

// --- the batcher (on by default) ------------------------------------------------------------

const LIVE = new Set(); // WeakRef<Batcher>: batchers that may still have points at process end
let exitHookInstalled = false;
let exitFlushing = false;

function hasExitHooks() {
  return typeof process !== "undefined" && typeof process.on === "function";
}

function liveBatchers() {
  const out = [];
  for (const ref of LIVE) {
    const b = ref.deref();
    if (b) out.push(b);
    else LIVE.delete(ref); // the client was collected: nothing left to flush
  }
  return out;
}

function registerExitHook(batcher) {
  LIVE.add(batcher._liveRef);
  if (exitHookInstalled || !hasExitHooks()) return;
  exitHookInstalled = true;
  process.on("beforeExit", () => {
    // A batch the sender holds while it waits out a Retry-After or a connect wait counts too.
    const open = liveBatchers()
      .filter((b) => !b._closed && (b._pending() > 0 || b._busy));
    if (!open.length || exitFlushing) return undefined; // synchronous: lets the process exit
    exitFlushing = true;
    return (async () => {
      try {
        for (const b of open) {
          const before = b._counts.failed;
          await b.close();
          const lost = b._counts.failed - before;
          if (lost > 0 && !b._client.onError) {
            const what = lost === 1 ? "1 point was" : `${lost} points were`;
            process.stderr.write(`ezstat: ${what} not sent before the program ended\n`);
          }
        }
      } catch {
        // Never turn an unsent point into a crash at exit.
      } finally {
        exitFlushing = false;
      }
    })();
  });
}

class Batcher {
  constructor(client) {
    this._client = client;
    this._counts = client._counts;
    this._closed = false;
    this._closing = false;
    this._deadline = 0;
    this._queue = []; // {at, seq, data}
    this._qBytes = 0;
    this._seq = 0;
    this._notBefore = 0;
    this._timer = null;
    // The wait of the next timed flush, drawn when first needed after the last batch was taken
    // (so again for every flush); _random is the draw's source, replaceable in tests.
    this._waitMs = null;
    this._random = Math.random;
    this._busy = null; // {done, resolve}
    this._waiters = new Set();
    this._agents = new Map();
    this._lastUsed = 0;
    this._prefixCacheKey = null;
    this._prefixCache = "";
    // One sender identity per client: the batch token is "<sender>:<seq>", and every point's ikey
    // is derived from the token, so a retried batch is the same batch to the server.
    const id = randomBytes(16);
    this._sender = Buffer.from(id).toString("hex");
    this._ikeyPrefix = base64url(id.subarray(0, 12)); // 16 characters
    this._batchSeq = 0;
    this._carry = null; // a batch that was taken but must go out again, unchanged
    this._nodeOnlyUntil = 0; // until when new batches go straight to the Node endpoint
    this._compress = client._compress; // turned off for good when the server refuses zstd
    this._flushIntervalMs = client.flushIntervalMs; // the interval each timed wait is drawn around
    this._closePromise = null;
    this._reporting = false;
    this._liveRef = new WeakRef(this);
    registerExitHook(this);
  }

  _prefix() {
    const key = String(this._client.apiKey);
    if (this._prefixCacheKey !== key) {
      this._prefixCacheKey = key;
      this._prefixCache = `{"ezkey":${jsonString(key)}`;
      this._prefixCacheBytes = Buffer.byteLength(this._prefixCache, "utf8") + TOKEN_BYTES + 9;
    }
    return this._prefixCache;
  }

  /** The bytes the body holds besides its points, at most. */
  _prefixBytes() {
    this._prefix();
    return this._prefixCacheBytes;
  }

  /** Points not sent yet: the queue and a batch waiting to go out again. */
  _pending() {
    return this._queue.length + (this._carry ? this._carry.n : 0);
  }

  /** Queue one point. True when queued, false when refused (counted failed). */
  async add(stat, field, number) {
    const num = numberJson(number);
    if (!validStatName(stat)) {
      return this._refuse("stat name is not valid (letters, numbers, spaces, dot, underscore, "
        + "hyphen; at most 128 characters)");
    }
    if (num === null) {
      return this._refuse(`${field} is not a finite number of magnitude 1e15 or less`);
    }
    if (this._closed) return this._refuse("client is closed");
    // The point carries the second it was recorded, so a retry stores the same (time, ikey) and
    // the server's ikey dedupe drops the copy.
    const t = Math.floor(Date.now() / 1000);
    const item = `{"stat":${jsonString(stat)},"${field}":${num},"t":${t}`; // closed when taken
    // UTF-8 bytes, as the references count them, with the ikey and the closing brace.
    const bytes = Buffer.byteLength(item, "utf8") + IKEY_ITEM_BYTES + 1;
    if (this._prefixBytes() + bytes + 2 > MAX_BATCH_BYTES) {
      return this._refuse("point is too large for one request");
    }
    if (this._pending() >= MAX_BUFFER_POINTS && this._queue.length) {
      const old = this._queue.shift();
      this._qBytes -= old.bytes;
      this._counts.dropped += 1;
      this._dropped(1);
    }
    this._seq += 1;
    this._queue.push({ at: monotonic(), seq: this._seq, data: item, bytes });
    this._qBytes += bytes;
    this._schedule();
    return true;
  }

  _refuse(why) {
    this._counts.failed += 1;
    this._report(`point not queued: ${why}`);
    return false;
  }

  _dropped(n) {
    const cb = this._client.onDrop;
    if (typeof cb !== "function") return;
    try { cb(n, this._counts.dropped); } catch { /* a callback never breaks recording */ }
  }

  _ready() {
    if (this._carry) return true;
    const n = this._queue.length;
    if (n >= this._client._batchPointsCap) return true;
    return this._prefixBytes() + this._qBytes + Math.max(n - 1, 0) + 2 > MAX_BATCH_BYTES;
  }

  /** The wait of the next timed flush: the client's interval times the drawn factor, drawn once
   * per flush and the same until a batch is taken. */
  _flushWait() {
    if (this._waitMs === null) {
      this._waitMs = flushWaitMs(this._flushIntervalMs, this._client.flushJitter, this._random);
    }
    return this._waitMs;
  }

  /** A batch should go out now: full, past the byte limit, or its oldest point has waited the drawn wait. */
  _due() {
    if (this._carry) return true;
    if (!this._queue.length) return false;
    return this._ready() || monotonic() - this._queue[0].at >= this._flushWait();
  }

  _takeBatch(upTo = Infinity) {
    if (this._carry) {
      // A batch that already went out (or was put back) goes again byte for byte: same token,
      // same ikeys, so the server can tell it is the same batch.
      const carried = this._carry;
      this._carry = null;
      return carried;
    }
    if (!this._queue.length) return null;
    const seq = this._batchSeq + 1;
    const token = `${this._sender}:${seq}`;
    const prefix = `${this._prefix()},"batch":"${token}","data":[`;
    const parts = [prefix];
    // A new batch goes to the Rust endpoint unless the client is still pinned to the Node one
    // after a fallback. Its body holds the points alone: no ezkey, no batch token, no ikey.
    const rust = this._client.batchEndpoint && monotonic() >= this._nodeOnlyUntil;
    const rustParts = rust ? ['{"data":['] : null;
    let size = this._prefixBytes() + 2;
    let n = 0;
    const items = [];
    while (this._queue.length && n < this._client._batchPointsCap) {
      const it = this._queue[0];
      if (it.seq > upTo) break;
      const extra = it.bytes + (n ? 1 : 0);
      if (n && size + extra > MAX_BATCH_BYTES) break;
      this._queue.shift();
      this._qBytes -= it.bytes;
      items.push(it);
      if (n) parts.push(",");
      parts.push(`${it.data},"ikey":"${batchIkey(this._ikeyPrefix, seq, n)}"}`);
      if (rustParts) rustParts.push(n ? "," : "", `${it.data}}`);
      size += extra;
      n += 1;
    }
    if (n === 0) return null; // a batch with no points is never sent
    this._batchSeq = seq;
    this._waitMs = null; // the next timed flush draws its own wait
    parts.push("]}");
    const batch = {
      body: parts.join(""), n, items, token, tries: 0, zbody: undefined, route: "node",
      rustSent: false, // an attempt on the Rust endpoint may have stored part of this batch
    };
    if (rust) {
      // Both bodies are built once, here: a retry (on either endpoint) sends the same bytes.
      batch.route = "rust";
      batch.rustBody = `${rustParts.join("")}]}`;
      batch.batchId = uuidV7(Date.now());
      batch.rustZbody = undefined;
    }
    return batch;
  }

  /** The points of a batch the server refused as too heavy go back to the front, unchanged. */
  _requeue(batch) {
    this._queue.unshift(...batch.items);
    for (const it of batch.items) this._qBytes += it.bytes;
    // The buffer bound still holds: the oldest points are dropped and counted as ever.
    let dropped = 0;
    while (this._queue.length > MAX_BUFFER_POINTS) {
      this._qBytes -= this._queue.shift().bytes;
      dropped += 1;
    }
    if (dropped) {
      this._counts.dropped += dropped;
      this._dropped(dropped);
    }
  }

  /** A batch that did not go out (or must go again) is kept whole and sent first. */
  _restore(batch) {
    this._carry = batch;
  }

  _schedule() {
    if (this._closed || this._closing) return;
    if (this._timer) {
      // A full batch must not wait for the flush timer.
      if (this._pending() && this._ready()) {
        clearTimeout(this._timer);
        this._timer = null;
        this._backgroundSend().catch(() => {});
      }
      return;
    }
    let wait = 0;
    if (this._queue.length && !this._ready()) {
      // The time the oldest point still has to wait: its interval times the drawn factor.
      wait = Math.max(0, this._queue[0].at + this._flushWait() - monotonic());
    }
    const t = setTimeout(() => {
      this._timer = null;
      this._backgroundSend().catch(() => {});
    }, wait);
    if (t.unref) t.unref(); // never keeps the process alive: beforeExit flushes instead
    this._timer = t;
  }

  async _backgroundSend() {
    if (this._closed || this._closing || this._busy) return;
    try {
      await this._withSendLock(null, async () => {
        // Readiness is tested before every take, the first included: one batch per call, then
        // the wait is evaluated again, as Python _run and Go run/sendNext do.
        if (this._closed || this._closing || !this._due()) return;
        const batch = this._takeBatch();
        if (!batch) return;
        await this._deliver(batch, null);
      });
    } catch {
      // Counted inside; a background sender never throws into the app.
    }
    if (this._pending() && !this._closed) this._schedule();
  }

  /** Sends every point queued so far, for at most `timeoutMs` ms. */
  async flush(timeoutMs) {
    const budget = budgetMs(this._client.timeoutMs, timeoutMs);
    const deadline = monotonic() + budget;
    const upTo = this._seq; // points recorded later are not this flush's business
    await this._withSendLock(deadline, async () => {
      while (!this._closed && !this._closing) {
        const batch = this._takeBatch(upTo);
        if (!batch) return;
        const result = await this._deliver(batch, deadline);
        if (!result.started) {
          this._restore(batch); // the budget ran out: the batch goes again, unchanged
          return;
        }
      }
    });
  }

  /** Sends what is still queued, for at most `timeoutMs` ms, then stops. Never rejects. */
  close(timeoutMs) {
    if (this._closePromise) return this._closePromise;
    this._closePromise = this._close(timeoutMs);
    return this._closePromise;
  }

  async _close(timeoutMs) {
    const budget = budgetMs(this._client.timeoutMs, timeoutMs);
    this._closed = true;
    this._closing = true;
    this._deadline = monotonic() + budget;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._wakeAll();
    // Every wait ends at the close deadline. A request already under way may have no timeout of
    // its own (timeout 0): it is destroyed at the deadline, so close keeps its budget.
    if (this._busy) {
      const left = this._deadline - monotonic();
      if (left > 0) await Promise.race([this._busy.done, this._sleep(left, true)]);
      if (this._busy) {
        // Still sending when the budget ended: what is queued behind it will not go out.
        const queued = this._pending();
        this._queue = [];
        this._qBytes = 0;
        this._carry = null;
        if (queued > 0) this._fail(queued, "the client was closed before they could go");
        this._abortActive();
        await Promise.race([this._busy.done, this._sleep(100, true)]);
        this._dropConnections();
        this._leaveLive();
        return;
      }
    }
    try {
      await this._withSendLock(this._deadline, async () => {
        while (true) {
          const batch = this._takeBatch();
          if (!batch) return;
          const result = await this._deliver(batch, this._deadline);
          if (!result.started) this._restore(batch); // not sent: kept whole
          if (!result.started || monotonic() >= this._deadline) return;
        }
      });
    } catch {
      // Never reject out of close().
    }
    // What is still queued cannot go out now: count it instead of losing it silently.
    const left = this._pending();
    if (left > 0) {
      this._queue = [];
      this._qBytes = 0;
      this._carry = null;
      this._fail(left, "the client was closed before they could go");
    }
    this._dropConnections();
    this._leaveLive();
  }

  _leaveLive() {
    LIVE.delete(this._liveRef);
  }

  /** Ends the request that is under way, so a close deadline is kept. */
  _abortActive() {
    const req = this._active;
    if (!req) return;
    try { req.destroy(new Error("the client was closed")); } catch { /* already gone */ }
  }

  _dropConnections() {
    for (const agent of this._agents.values()) {
      try { agent.destroy(); } catch { /* already closed */ }
    }
    this._agents.clear();
    this._lastUsed = 0;
  }

  // -- one batch on the wire ---------------------------------------------------------------

  async _withSendLock(deadline, fn) {
    while (this._busy) {
      if (deadline !== null) {
        const left = deadline - monotonic();
        if (left <= 0) return undefined; // the sender holds it: the points stay queued
        await Promise.race([this._busy.done, this._sleep(Math.min(left, 100), true)]);
      } else {
        await this._busy.done;
      }
    }
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    this._busy = { done, resolve };
    try {
      return await fn();
    } finally {
      this._busy = null;
      resolve();
      this._wakeAll();
      if (!this._closed && this._pending()) this._schedule();
    }
  }

  /**
   * Sends one batch, retrying 502, 504, timeouts and network errors, and 429 and 503 (with Retry-After or without), with exponential
   * backoff and jitter (a Retry-After is honoured), at most MAX_TRIES tries in all. Every try
   * sends the same body: the same batch token and the same per-point ikeys, so a batch that was
   * partly stored before an error is not stored twice. Other answers are not retried. After the last try a bare 429/503 puts its points back
   * into the buffer instead of failing them.; a batch on the Rust endpoint is kept
   * whole instead (same Ez-Batch-Id, same bytes), so a partial commit is deduped, never stored twice.
   * A batch on the Rust endpoint (see the routing rule above) is retried there with the same
   * `Ez-Batch-Id`; it goes to the Node endpoint only when the Rust attempt stored nothing.
   */
  async _deliver(batch, deadline) {
    const n = batch.n;
    let tries = batch.tries || 0;
    while (true) {
      const maySend = await this._waitUntil(this._notBefore, deadline);
      if (!maySend) {
        if (deadline !== null && !this._closing) {
          batch.tries = tries; // put back whole; its tries so far still count
          return { started: false };
        }
        this._fail(n, "the client was closed while it waited");
        return { started: true };
      }
      tries += 1;
      const out = await this._post(batch, this._attemptTimeout(deadline));
      // A Rust attempt that is not provably empty may have stored part of the batch.
      if (batch.route === "rust" && out.class !== "fallback") batch.rustSent = true;
      if (out.class === "accepted") {
        this._counts.sent += n;
        return { started: true };
      }
      if (out.class === "fallback") {
        if (batch.rustSent) {
          // An earlier attempt on the Rust endpoint may have stored part of this batch, and the
          // Node endpoint dedupes on another identity: no fallback now. A connect failure is
          // retried on the Rust endpoint like any other; a 404/405/501 is final.
          out.class = out.status === undefined ? "retry" : "failed";
        } else {
          // The Rust attempt stored nothing (no connection, or 404/405/501): this batch goes to
          // the Node endpoint now and for all its retries, and the client stays there for ten
          // minutes.
          batch.route = "node";
          this._nodeOnlyUntil = monotonic() + NODE_STICKY_MS;
          tries -= 1; // not a try of this batch: the same points go out again at once
          continue;
        }
      }
      if (out.class === "encoding") {
        // The server does not take zstd bodies: send this batch and every later one plain. The
        // same JSON bytes go, so the token and the ikeys are unchanged. Not counted as a try.
        this._compress = false;
        tries -= 1;
        continue;
      }
      if (out.class === "retry" && out.status === 429 && !out.bare && n > REDUCED_BATCH_POINTS
        && batch.route !== "rust") {
        // Nothing was stored: the batch is heavier than the server will take. Cap this client at
        // 100 points for good and put the points back, in order, to leave as smaller batches.
        this._client._batchPointsCap = REDUCED_BATCH_POINTS;
        this._notBefore = monotonic() + out.wait + Math.random() * 1000;
        this._requeue(batch);
        return { started: true };
      }
      let detail = out.detail;
      if (out.class === "retry") {
        const wait = out.wait !== undefined && out.wait !== null
          ? out.wait + Math.random() * 1000
          : backoffMs(tries, Math.random, this._client.backoffBaseMs);
        this._notBefore = monotonic() + wait;
        if (tries < this._client.maxTries) continue;
        if (out.bare) {
          // Still a bare 429/503 after the last try: nothing was stored and every point is kept. The
          // points go back to the front with their `t`, the batch cap stays, and the client waits
          // the backoff step set above (15-30 s) before it sends again. Only an overflow of the
          // buffer drops (the oldest points, counted as dropped).
          if (batch.route === "rust") {
            // L3-G2: on the Rust route an earlier attempt may have stored part of the batch (a
            // proxy 503 after a partial commit), and the server dedupes on Ez-Batch-Id. Re-forming
            // the points into a new batch would draw a new id and store them twice, so the batch
            // is kept whole (same Ez-Batch-Id, same bytes, same t) and goes again first.
            this._restore(batch);
            return { started: true };
          }
          this._requeue(batch);
          return { started: true };
        }
        detail = `${detail} (${tries} tries)`;
      }
      this._fail(n, detail);
      return { started: true };
    }
  }

  async _waitUntil(when, deadline) {
    while (true) {
      const now = monotonic();
      let limit = null;
      if (this._closing) limit = this._deadline;
      if (deadline !== null && (limit === null || deadline < limit)) limit = deadline;
      if (limit !== null && (now >= limit || when > limit)) return now >= when && now < limit;
      if (now >= when) return true;
      const left = when - now;
      const untilLimit = limit === null ? Infinity : limit - now;
      await this._sleep(Math.min(left, untilLimit, 250), deadline !== null || this._closing);
    }
  }

  _attemptTimeout(deadline) {
    const limit = requestTimeoutMs(this._client.timeoutMs);
    if (deadline === null) return limit;
    const left = deadline - monotonic();
    if (left <= 0) return 1;
    return limit === null ? left : Math.min(limit, left);
  }

  _sleep(ms, ref) {
    return new Promise((resolve) => {
      let t;
      const done = () => {
        clearTimeout(t);
        this._waiters.delete(done);
        resolve();
      };
      t = setTimeout(done, ms);
      if (!ref && t.unref) t.unref();
      this._waiters.add(done);
    });
  }

  _wakeAll() {
    const waiters = [...this._waiters];
    this._waiters.clear();
    for (const w of waiters) w();
  }

  _agent(protocol, mod) {
    if (this._lastUsed && monotonic() - this._lastUsed > KEEPALIVE_IDLE_MS) this._dropConnections();
    let agent = this._agents.get(protocol);
    if (!agent) {
      agent = new mod.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
      this._agents.set(protocol, agent);
    }
    return agent;
  }

  /** The Node endpoint: the body carries the ezkey, the batch token and the per-point ikeys. */
  _batchUrl() {
    return `${this._client.baseUrl}/api/ez`;
  }

  /** The Rust batch endpoint: the key in a header, the points alone in the body. */
  _rustUrl() {
    return `${this._client.baseUrl}/ez/batch`;
  }

  /** Sends one batch and sorts the answer into an outcome class. Never rejects. */
  async _post(batch, timeout) {
    const route = batch.route === "rust" ? "rust" : "node";
    const rust = route === "rust";
    const plain = rust ? batch.rustBody : batch.body;
    const cache = rust ? "rustZbody" : "zbody"; // the compressed bytes, kept for the retries
    let body = plain;
    let compressed = false;
    if (this._compress && batch.n >= COMPRESS_MIN_POINTS) {
      if (batch[cache] === undefined) {
        batch[cache] = null;
        const z = await loadZlib();
        if (z) {
          try {
            const out = z.zstdCompressSync(Buffer.from(plain, "utf8"), {
              params: { [z.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
            });
            if (out.length <= MAX_COMPRESSED_BYTES) batch[cache] = out;
          } catch {
            batch[cache] = null; // goes plain
          }
        }
      }
      if (batch[cache]) {
        body = batch[cache];
        compressed = true;
      }
    }
    let url;
    try {
      url = new URL(rust ? this._rustUrl() : this._batchUrl());
    } catch {
      return { class: "failed", detail: "base URL is not valid" };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { class: "failed", detail: "base URL is not an http(s) URL" };
    }
    // The module first: a missing one is reported as such, never as a bad base URL.
    let mod;
    try {
      mod = await loadHttp(url.protocol);
    } catch {
      return { class: "failed", detail: "the http module could not be loaded" };
    }
    let agent;
    try {
      agent = this._agent(url.protocol, mod);
    } catch {
      return { class: "failed", detail: "the http module could not be loaded" };
    }
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let connected = false; // did the socket reach the server before anything was sent?
      let hardTimer = null;
      const finish = (out) => {
        if (settled) return;
        settled = true;
        if (hardTimer !== null) clearTimeout(hardTimer);
        this._active = null;
        resolve(out);
      };
      const onAnswer = (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", () => finish({ class: "failed", detail: "the answer could not be read" }));
        res.on("end", () => {
          this._lastUsed = monotonic();
          finish(this._sort(res.statusCode, Buffer.concat(chunks).subarray(0, MAX_ANSWER_SCAN).toString("utf8"),
            res.headers["retry-after"], compressed, route));
        });
      };
      // The Rust endpoint takes the key in a header; the Node one takes it in the body, as ever.
      const headers = rust
        ? {
          "Content-Type": "application/json",
          "X-Api-Key": this._client.apiKey,
          "Ez-Batch-Id": batch.batchId,
          ...(compressed ? { "Content-Encoding": "zstd" } : {}),
        }
        : {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-EzStat-Strict": "1",
          "User-Agent": USER_AGENT,
          "X-Ez-Batch-Id": batch.token,
          ...(compressed ? { "Content-Encoding": "zstd" } : {}),
        };
      let req;
      try {
        req = mod.request(url, { method: "POST", agent, headers }, onAnswer);
      } catch (err) {
        // A key that cannot be a header value: nothing left the process, so nothing is retried
        // and nothing falls back. The message never carries the key.
        return finish({
          class: "failed",
          detail: redact(`the request could not be built (${err.code || err.message})`, this._client.apiKey),
        });
      }
      this._active = req; // close() ends it at its deadline
      req.on("socket", (socket) => {
        if (req.reusedSocket || !socket.connecting) {
          connected = true;
          return;
        }
        socket.on(url.protocol === "https:" ? "secureConnect" : "connect", () => {
          connected = true;
        });
      });
      if (timeout !== null) {
        // A socket inactivity timer is not a deadline: name lookup, a connect and a trickling
        // answer can all outrun it. This timer ends the attempt whatever the phase.
        hardTimer = setTimeout(() => {
          timedOut = true;
          req.destroy(new Error("timeout"));
        }, timeout);
        if (hardTimer.unref) hardTimer.unref(); // never keeps the process alive
      }
      req.on("error", (err) => {
        this._dropConnections();
        if (!connected) {
          // Nothing was sent, whatever the code says: a connect failure, a timeout during the
          // connect and a TLS handshake failure included, is tried again. On the Rust endpoint
          // nothing was stored either, so this batch may go to the Node endpoint.
          const detail = `could not connect (${timedOut ? "timeout" : err.code || err.message})`;
          return finish({ class: rust ? "fallback" : "retry", detail });
        }
        // Sent, then no answer: tried again on the same endpoint. The same token and ikeys (or
        // the same Ez-Batch-Id) go, so the server drops whatever part it already stored.
        if (timedOut) return finish({ class: "retry", detail: "timed out after sending" });
        return finish({ class: "retry", detail: "connection lost after sending" });
      });
      req.on("close", () => {
        // A request closed any other way must not hold the send lock for ever. Nothing proves
        // that no byte reached the server, so this is never a fallback.
        finish({ class: "retry", detail: "the connection closed before an answer" });
      });
      req.end(body);
    });
  }

  _sort(status, text, retryAfterHeader, compressed = false, route = "node") {
    const rust = route === "rust";
    if (status >= 200 && status < 300) {
      if (isErrorAnswer(text)) return { class: "failed", detail: `HTTP ${status} with an error answer` };
      return { class: "accepted", detail: "" };
    }
    if (rust) {
      // 404, 405 and 501: the Rust endpoint is not enabled on this server and nothing was
      // stored, so this batch may go to the Node endpoint (see the routing rule above).
      if (status === 404 || status === 405 || status === 501) {
        return { class: "fallback", detail: `HTTP ${status}`, status };
      }
      // 415 and 400 to a zstd body are decided refusals here: the batch is not sent again.
    } else if (compressed && (status === 415 || status === 400)) {
      // 415: the server knows no zstd. 400 to a compressed body: a server with decoding off read
      // the zstd bytes as JSON. Either way the batch goes again uncompressed.
      return { class: "encoding", detail: `HTTP ${status}` };
    }
    // A body that says "do not retry" is final, whatever the status and any Retry-After.
    if (/do not retry/i.test(text.slice(0, MAX_ANSWER_SCAN))) {
      return { class: "failed", detail: `HTTP ${status} (the answer says do not retry)` };
    }
    if (status === 429 || status === 503) {
      // With Retry-After the server says when to come back; without, the backoff decides.
      const seconds = parseRetryAfter(retryAfterHeader);
      // Without a usable Retry-After it is retried with the 502/504 backoff (`bare`), and after
      // the last try its points go back into the buffer and are kept.
      if (seconds === null) return { class: "retry", detail: `HTTP ${status} without Retry-After`, status, wait: null, bare: true };
      return { class: "retry", detail: `HTTP ${status}`, status, wait: seconds * 1000 };
    }
    if (status === 502 || status === 504) {
      return { class: "retry", detail: `HTTP ${status}`, status, wait: null };
    }
    // The Rust endpoint dedupes partial commits by Ez-Batch-Id, so any other 5xx is retried
    // there too. The Node endpoint keeps today's rule: only 502 and 504 are.
    if (rust && status >= 500) return { class: "retry", detail: `HTTP ${status}`, status, wait: null };
    return { class: "failed", detail: `HTTP ${status}` };
  }

  _fail(n, why) {
    this._counts.failed += n;
    this._report(`batch of ${n} point${n === 1 ? "" : "s"} not sent: ${why}`);
  }

  _report(message) {
    if (typeof this._client.onError !== "function") return; // silent, as the references are
    if (this._reporting) return; // a handler that records points cannot recurse for ever
    this._reporting = true;
    try {
      const err = new Error(redact(message, this._client.apiKey));
      err.code = "EZSTAT_BATCH";
      this._client.onError(err);
    } catch {
      // An error handler must never turn an unsent point into a crash.
    } finally {
      this._reporting = false;
    }
  }
}

// --- the client -----------------------------------------------------------------------------

export class EzStat {
  /**
   * @param {string} apiKey
   * @param {{baseUrl?: string, timeoutMs?: number, fetch?: typeof fetch, strict?: boolean,
   *          batch?: boolean, flushIntervalMs?: number, fast?: boolean, flushJitter?: number,
   *          batchEndpoint?: boolean, onError?: (err: Error) => void}} [opts]
   *   `strict: true` sends `X-EzStat-Strict: 1`, so a rejected write is a real HTTP
   *   error (429 when the datapoint quota is exceeded) instead of HTTP 200.
   *   Either way, a 200 body with `status: "error"` is treated as a failure.
   *   Batching is on by default in Node: points are kept in memory and sent together (see the
   *   README). `batch: false` (or `batching: false`) sends every point at once.
   *   `flushIntervalMs` is how long a point may wait before its batch goes out (default 10000,
   *   clamped to 30000; zero, negative and non-numeric values use the default). `fast: true` uses
   *   1000 instead; an explicit `flushIntervalMs` wins over it.
   *   `onDrop(n, total)` is called when the buffer is full and its oldest points are dropped.
   *   `compress: false` never compresses batches.
   *   `batchEndpoint` (default false, opt-in) sends batches to the Rust batch endpoint
   *   `POST {baseUrl}/ez/batch` first, with the key in `X-Api-Key` and a UUIDv7 in
   *   `Ez-Batch-Id`, and falls back to the Node endpoint only when that attempt stored nothing
   *   (see the routing rule above). `batchEndpoint: false` sends every batch to the Node
   *   endpoint, exactly as before.
   *   `flushJitter` (default 0.2) spreads timed flushes: each waits the flush interval in use
   *   times a factor drawn from [1 - flushJitter, 1 + flushJitter], again for every flush; 0 turns
   *   it off, at most 0.5. The drawn wait is not clamped to 30000.
   *   `keepalive: false` asks the server to close the connection after each request (sent as
   *   `Connection: close`); by default `fetch` keeps the connection open and reuses it.
   */
  constructor(apiKey, opts = {}) {
    if (!apiKey) throw new Error("EzStat: apiKey is required (get one at https://ezstat.dev)");
    this.apiKey = apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.ezstat.dev").replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.strict = Boolean(opts.strict);
    this.keepAlive = opts.keepalive !== false;
    this._fetch = opts.fetch ?? globalThis.fetch;
    this.onError = typeof opts.onError === "function" ? opts.onError : null;
    this.onDrop = typeof opts.onDrop === "function" ? opts.onDrop : null;
    // How long the oldest waiting point may wait before its batch is sent.
    this.flushIntervalMs = resolveFlushIntervalMs(opts);
    // Tries per batch (the first included) and the backoff base; the defaults suit most uses.
    this.maxTries = Number.isInteger(opts.maxTries) && opts.maxTries >= 1 ? Math.min(opts.maxTries, 20) : MAX_TRIES;
    this.backoffBaseMs = Number.isFinite(opts.backoffBaseMs) && opts.backoffBaseMs >= 0 ? opts.backoffBaseMs : BACKOFF_BASE_MS;
    // Each timed flush waits the interval in use times U(1 - j, 1 + j): default 0.2, 0 off, at most 0.5.
    this.flushJitter = flushJitterOption(opts.flushJitter);
    this._compress = opts.compress !== false;
    // Routing: the Rust batch endpoint first only when opted in (default off); off keeps every batch on the
    // Node endpoint.
    this.batchEndpoint = opts.batchEndpoint === true;
    this._counts = { sent: 0, failed: 0, dropped: 0 };
    this._batchPointsCap = MAX_BATCH_POINTS; // lowered to 100 for good by a 429 on a bigger batch
    // Batching is on unless `batch: false` or `batching: false`. It needs Node's http/https and
    // its exit hook: without them (a browser, an edge runtime) points go one by one.
    const batching = opts.batch !== undefined ? opts.batch : opts.batching;
    this._batcher = batching !== false && hasExitHooks() ? new Batcher(this) : null;
  }

  /** Add to a counter stat (created on first write). With batching on, resolves true when queued. */
  count(stat, count = 1, opts = {}) {
    if (this._batcher && !opts.timestamp && !opts.ikey) return this._batcher.add(stat, "count", count);
    return this._ez(stat, { count: String(count) }, opts).then(
      (data) => { this._tally(true); return data; },
      (err) => { this._tally(false); throw err; },
    );
  }

  /** Record a value on a value stat (created on first write). With batching on, resolves true when queued. */
  value(stat, value, opts = {}) {
    if (this._batcher && !opts.timestamp && !opts.ikey) return this._batcher.add(stat, "value", value);
    return this._ez(stat, { value: String(value) }, opts).then(
      (data) => { this._tally(true); return data; },
      (err) => { this._tally(false); throw err; },
    );
  }

  /**
   * Write many points in one request. The body is
   * `{ ezkey, data: [{ stat, count|value, t?, ikey? }] }`. The batch is all-or-nothing.
   * @param {Array<{stat: string, count?: number, value?: number, t?: number|Date, timestamp?: number|Date, ikey?: string}>} items
   */
  batch(items) {
    const data = (items ?? []).map((item) => this._batchItem(item));
    return this._send(`${this.baseUrl}/ez`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this._strictHeaders() },
      body: JSON.stringify({ ezkey: this.apiKey, data }),
    });
  }

  /** With batching on: send every point queued so far, for at most `timeoutMs` ms. */
  async flush(timeoutMs) {
    if (this._batcher) await this._batcher.flush(timeoutMs);
  }

  /** With batching on: send what is still queued, for at most `timeoutMs` ms, then stop. */
  async close(timeoutMs) {
    if (this._batcher) await this._batcher.close(timeoutMs);
  }

  /** How many points were sent, failed and dropped so far. */
  stats() {
    return { sent: this._counts.sent, failed: this._counts.failed, dropped: this._counts.dropped };
  }

  /** The most points one batch holds now: 1000, or 100 after the server refused a bigger batch. */
  get batchPointsCap() {
    return this._batchPointsCap;
  }

  /** Points dropped because the buffer was full (the oldest go first). */
  get dropped() {
    return this._counts.dropped;
  }

  _tally(ok) {
    this._counts[ok ? "sent" : "failed"] += 1;
  }

  /** List the account's stats (v1 API). */
  listStats() { return this._v1("GET", "/api/v1/stats"); }

  /** Read one stat; from/to are ISO 8601 strings or Dates (v1 API). */
  getStat(name, { from, to } = {}) {
    const qs = new URLSearchParams();
    if (from) qs.set("from", from instanceof Date ? from.toISOString() : from);
    if (to) qs.set("to", to instanceof Date ? to.toISOString() : to);
    const q = qs.toString();
    return this._v1("GET", `/api/v1/stats/${encodeURIComponent(name)}${q ? `?${q}` : ""}`);
  }

  _batchItem(item) {
    const stat = item && item.stat;
    if (!STAT_RE.test(stat ?? "")) {
      throw new EzStatError(`Invalid stat name "${stat ?? ""}": max 128 chars of letters, numbers, spaces, . _ -`);
    }
    if (item.count == null && item.value == null) {
      throw new EzStatError(`Batch item "${stat}" needs count or value`);
    }
    const out = { stat };
    if (item.count != null) out.count = Number(item.count);
    if (item.value != null) out.value = Number(item.value);
    const ts = item.t ?? item.timestamp;
    if (ts != null) out.t = Math.floor(ts instanceof Date ? ts.getTime() / 1000 : ts);
    if (item.ikey != null) out.ikey = String(item.ikey);
    return out;
  }

  _strictHeaders() {
    return this.strict ? { "X-EzStat-Strict": "1" } : {};
  }

  async _ez(stat, fields, { timestamp, ikey } = {}) {
    if (!STAT_RE.test(stat)) throw new EzStatError(`Invalid stat name "${stat}": max 128 chars of letters, numbers, spaces, . _ -`);
    const body = new URLSearchParams({ ezkey: this.apiKey, stat, ...fields });
    if (timestamp) body.set("t", String(Math.floor(timestamp instanceof Date ? timestamp.getTime() / 1000 : timestamp)));
    if (ikey) body.set("ikey", String(ikey));
    return this._send(`${this.baseUrl}/ez`, { method: "POST", body, headers: this._strictHeaders() });
  }

  _v1(method, path) {
    return this._send(`${this.baseUrl}${path}`, { method, headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" } });
  }

  async _send(url, init) {
    // Redirects are not followed. With fetch's default `redirect: "follow"`, a 307 or 308 answer
    // to a POST is re-sent, with the key in the body, to the redirect target, and a same-origin
    // redirect keeps the Authorization header. `redirect: "manual"` is set after `init`, so it
    // reaches a custom fetch too. A 3xx answer, an opaque redirect (browsers), or a fetch that
    // reports it followed a redirect anyway is refused as an EzStatError.
    const write = init.method === "POST";
    // Keep-alive is the default (fetch reuses the connection); keepalive: false asks to close it.
    const headers = this.keepAlive ? init.headers : { ...init.headers, Connection: "close" };
    let res;
    try {
      res = await this._fetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      if (isRedirectError(err)) throw redirectRefused(this.apiKey, 0);
      throw err;
    }
    if (res.type === "opaqueredirect" || res.redirected || (res.status >= 300 && res.status < 400)) {
      try { await res.body?.cancel(); } catch { /* the answer is not used */ }
      throw redirectRefused(this.apiKey, res.status);
    }
    // A write's answer is small: only its first 64 KiB are read. A read (/api/v1) is read whole.
    const text = write ? await readAnswer(res) : await res.text();
    await yieldToPool();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    const cleanBody = redactDeep(data, this.apiKey);
    const msg = messageFrom(cleanBody);
    const ezFailed = write ? isRefusal(data) : (data && typeof data === "object" && data.status === "error");
    if (!res.ok || ezFailed) {
      // The API key never appears in an error message (a server can echo it): redact first,
      // then cut to 200 characters. An object or array msg is redacted too.
      const shown = msg ?? redact(text, this.apiKey).slice(0, 200);
      const message = redact(`EzStat ${res.status}: ${shown}`, this.apiKey);
      throw new EzStatError(message, res.status, cleanBody, msg);
    }
    return data;
  }
}

export default EzStat;
