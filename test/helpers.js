// A raw HTTP/1.1 server on 127.0.0.1 that records requests and plays scripted answers.
// Nothing here leaves the machine.
import http from "node:http";
import zlib from "node:zlib";

export const KEY = "ezk_test_9f3c2a+key/with=odd&chars";
export const OK = '{"status":200,"msg":"ok"}';

export class Stub {
  constructor() {
    this.requests = [];
    this.stored = [];
    this.script = [];
    this.connections = 0;
    this.server = http.createServer((req, res) => this._handle(req, res));
    this.server.keepAliveTimeout = 60000;
    this.server.on("connection", () => { this.connections += 1; });
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = this.server.address().port;
    this.url = `http://127.0.0.1:${this.port}`;
    return this;
  }

  async stop() {
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(resolve));
  }

  _handle(req, res) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      // A zstd body (Content-Encoding: zstd) is decoded, as the server does with decoding on.
      const zstd = req.headers["content-encoding"] === "zstd";
      const body = (zstd ? zlib.zstdDecompressSync(raw) : raw).toString("utf8");
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        zstd,
        wireBytes: raw.length,
        t: performance.now(),
        items: () => JSON.parse(body).data,
      };
      this.requests.push(record);
      const action = this.script.length ? this.script.shift() : { status: 200, headers: {}, body: OK };
      if (action === "hang") return; // read the request, never answer
      if (action === "reset") { req.socket.destroy(); return; }
      if (action === "trickle") { // answer headers, then a byte now and then, never the end
        res.writeHead(200, { "Content-Type": "application/json" });
        const drip = setInterval(() => res.write(" "), 50);
        res.on("close", () => clearInterval(drip));
        return;
      }
      const answer = () => {
        if (action.status >= 200 && action.status < 300) this.stored.push(record);
        res.writeHead(action.status, { "Content-Type": "application/json", ...action.headers });
        res.end(action.body);
      };
      if (action.delay) { setTimeout(answer, action.delay); return; }
      answer();
    });
  }

  async waitRequests(n, timeout = 5000) {
    const end = Date.now() + timeout;
    while (this.requests.length < n) {
      if (Date.now() > end) throw new Error(`stub got ${this.requests.length} requests, wanted ${n}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.requests.slice(0, n);
  }

  async waitStoredPoints(n, timeout = 10000) {
    const end = Date.now() + timeout;
    const count = () => this.stored.reduce((sum, r) => sum + r.items().length, 0);
    while (count() < n) {
      if (Date.now() > end) return count();
      await new Promise((r) => setTimeout(r, 10));
    }
    return count();
  }
}

export function keyForms(key) {
  // The forms the references redact (Python quote/quote_plus, Go QueryEscape/PathEscape), the
  // form encoding the per-point request bodies use, and the JSON form the batch body writes.
  const strict = encodeURIComponent(key)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const json = JSON.stringify(key).slice(1, -1).replace(/[\u007f-\uffff]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return [
    key,
    encodeURIComponent(key),
    encodeURIComponent(key).replace(/%20/g, "+"),
    strict,
    strict.replace(/%20/g, "+"),
    new URLSearchParams({ k: key }).toString().slice(2),
    json,
  ].filter(Boolean);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function closedPortUrl() {
  return "http://127.0.0.1:9/api/ez";
}
