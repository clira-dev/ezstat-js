// Redirect hardening (0.2.1). Every server here is a stub bound to 127.0.0.1; nothing leaves
// the machine. A source answers 301/302/303/307/308 pointing at a target (another local port, or
// the same origin). The target must never receive a request, so the key is never re-sent, and
// the call must reject with an EzStatError saying the redirect was refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EzStat, EzStatError, USER_AGENT, VERSION } from "../index.js";
import { KEY, keyForms } from "./helpers.js";

function recorder() {
  const hits = [];
  return {
    hits,
    record(req, body) {
      hits.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization ?? "",
        body,
      });
    },
    containsKey() {
      const forms = keyForms(KEY);
      return this.hits.some((h) => {
        const all = `${h.method} ${h.url} ${h.authorization} ${h.body}`;
        return forms.some((f) => all.includes(f));
      });
    },
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

function bodyOf(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

// Source on one port; target on another port (cross-origin) or on the source itself (same origin).
async function redirectPair(code, { sameOrigin = false } = {}) {
  const target = recorder();
  const source = recorder();
  let targetPort;
  let targetServer = null;
  if (!sameOrigin) {
    targetServer = http.createServer(async (req, res) => {
      target.record(req, await bodyOf(req));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"ok"}');
    });
    targetPort = await listen(targetServer);
  }
  const src = http.createServer(async (req, res) => {
    const body = await bodyOf(req);
    if (sameOrigin && req.url.startsWith("/landed")) {
      target.record(req, body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"ok"}');
      return;
    }
    source.record(req, body);
    const location = sameOrigin
      ? "/landed"
      : `http://127.0.0.1:${targetPort}/landed`;
    res.writeHead(code, { Location: location });
    res.end();
  });
  const srcPort = await listen(src);
  if (sameOrigin) targetPort = srcPort;
  return {
    baseUrl: `http://127.0.0.1:${srcPort}`,
    source,
    target,
    async stop() {
      await close(src);
      if (targetServer) await close(targetServer);
    },
  };
}

function refused(code) {
  return (e) => e instanceof EzStatError
    && /the redirect was refused/.test(e.message)
    && e.message.includes(`HTTP ${code}`)
    && !keyForms(KEY).some((f) => e.message.includes(f));
}

for (const code of [301, 302, 303, 307, 308]) {
  test(`count(): a ${code} from /ez to another local port is refused and nothing reaches the target`, async () => {
    const pair = await redirectPair(code);
    try {
      const ez = new EzStat(KEY, { batch: false, baseUrl: pair.baseUrl });
      await assert.rejects(ez.count("signups", 1), refused(code));
      assert.equal(pair.source.hits.length, 1);
      assert.equal(pair.source.hits[0].method, "POST");
      assert.equal(pair.source.hits[0].url, "/ez");
      assert.equal(pair.target.hits.length, 0, `target got ${JSON.stringify(pair.target.hits)}`);
      assert.equal(pair.target.containsKey(), false);
      assert.deepEqual(ez.stats(), { sent: 0, failed: 1, dropped: 0 });
    } finally {
      await pair.stop();
    }
  });

  test(`listStats(): a ${code} on /api/v1 to the same origin is refused and the Bearer header is not re-sent`, async () => {
    const pair = await redirectPair(code, { sameOrigin: true });
    try {
      const ez = new EzStat(KEY, { batch: false, baseUrl: pair.baseUrl });
      await assert.rejects(ez.listStats(), refused(code));
      assert.equal(pair.source.hits.length, 1);
      assert.equal(pair.source.hits[0].url, "/api/v1/stats");
      assert.equal(pair.target.hits.length, 0, `target got ${JSON.stringify(pair.target.hits)}`);
      assert.equal(pair.target.containsKey(), false);
    } finally {
      await pair.stop();
    }
  });
}

test("batch() through fetch: a 307 from /ez is refused and nothing reaches the target", async () => {
  const pair = await redirectPair(307);
  try {
    const ez = new EzStat(KEY, { batch: false, baseUrl: pair.baseUrl });
    await assert.rejects(ez.batch([{ stat: "a", count: 1 }]), refused(307));
    assert.equal(pair.target.hits.length, 0);
  } finally {
    await pair.stop();
  }
});

test("a custom fetch receives redirect: \"manual\"", async () => {
  const seen = [];
  const custom = async (url, init) => {
    seen.push(init.redirect);
    return new Response('{"status":"ok"}', { status: 200 });
  };
  const ez = new EzStat(KEY, { batch: false, fetch: custom });
  await ez.count("signups");
  await ez.listStats();
  assert.deepEqual(seen, ["manual", "manual"]);
});

test("a custom fetch that ignores the option but reports res.redirected is refused", async () => {
  const custom = async () => {
    const res = new Response('{"status":"ok"}', { status: 200 });
    Object.defineProperty(res, "redirected", { value: true });
    return res;
  };
  const ez = new EzStat(KEY, { batch: false, fetch: custom });
  await assert.rejects(ez.count("signups"), (e) => e instanceof EzStatError && /the redirect was refused/.test(e.message));
});

test("a custom fetch that answers an opaque redirect (status 0) is refused", async () => {
  const custom = async () => ({
    status: 0,
    ok: false,
    type: "opaqueredirect",
    redirected: false,
    headers: new Headers(),
    body: null,
    text: async () => "",
  });
  const ez = new EzStat(KEY, { batch: false, fetch: custom });
  await assert.rejects(ez.count("signups"), (e) => e instanceof EzStatError
    && e.message === "EzStat: the redirect was refused" && e.status === undefined);
});

test("a fetch that throws on a redirect (redirect: \"error\") becomes the refused EzStatError", async () => {
  const custom = async () => {
    throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
  };
  const ez = new EzStat(KEY, { batch: false, fetch: custom });
  await assert.rejects(ez.count("signups"), (e) => e instanceof EzStatError && e.message === "EzStat: the redirect was refused");
});

test("other fetch failures are passed through unchanged", async () => {
  const boom = new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
  const ez = new EzStat(KEY, { batch: false, fetch: async () => { throw boom; } });
  await assert.rejects(ez.count("signups"), (e) => e === boom);
});

test("the version is 0.4.1", () => {
  assert.equal(VERSION, "0.4.1");
  assert.equal(USER_AGENT, "ezstat-js/0.4.1");
});
