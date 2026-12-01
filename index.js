// EzStat client: zero dependencies, works in Node >= 18, Deno, Bun, edge runtimes and browsers.
// API reference: https://ezstat.dev/docs
const STAT_RE = /^[A-Za-z0-9 ._-]{1,128}$/;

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

export class EzStat {
  /**
   * @param {string} apiKey
   * @param {{baseUrl?: string, timeoutMs?: number, fetch?: typeof fetch, strict?: boolean}} [opts]
   *   `strict: true` sends `X-EzStat-Strict: 1`, so a rejected write is a real HTTP
   *   error (429 when the datapoint quota is exceeded) instead of HTTP 200.
   *   Either way, a 200 body with `status: "error"` is treated as a failure.
   */
  constructor(apiKey, opts = {}) {
    if (!apiKey) throw new Error("EzStat: apiKey is required (get one at https://ezstat.dev)");
    this.apiKey = apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.ezstat.dev").replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.strict = Boolean(opts.strict);
    this._fetch = opts.fetch ?? globalThis.fetch;
  }

  /** Add to a counter stat (created on first write). */
  count(stat, count = 1, opts = {}) { return this._ez(stat, { count: String(count) }, opts); }

  /** Record a value on a value stat (created on first write). */
  value(stat, value, opts = {}) { return this._ez(stat, { value: String(value) }, opts); }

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
    const res = await this._fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    const msg = messageFrom(data);
    const ezFailed = data && typeof data === "object" && data.status === "error";
    if (!res.ok || ezFailed) {
      throw new EzStatError(`EzStat ${res.status}: ${msg ?? text.slice(0, 200)}`, res.status, data, msg);
    }
    return data;
  }
}

export default EzStat;
