"use strict";

/**
 * Proxy transport: SOCKS routes, fallback, error codes, clock skew.
 * A local SOCKS5 server stands in for the proxy; nothing leaves the machine.
 */

const assert = require("assert");
const { execFileSync } = require("child_process");
const fs = require("fs");
const https = require("https");
const net = require("net");
const path = require("path");

const certPath = path.join(__dirname, "fixtures/proxy-test-cert.pem");
const keyPath = path.join(__dirname, "fixtures/proxy-test-key.pem");
// Trust only the loopback fixture in a child; Node reads this setting at startup.
if (process.argv[2] !== "--with-fixture-ca") {
  execFileSync(process.execPath, [__filename, "--with-fixture-ca"], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: certPath },
    stdio: "inherit",
  });
  process.exit(0);
}
const {
  ClobClient,
  setProxy,
  currentProxy,
  requestJson,
  describeNetworkError,
  serverNowMs,
} = require("./clobClient");

/**
 * Minimal SOCKS5 server (RFC 1928/1929). `decide({ atyp, host })` returns the
 * reply code; on 0 it grants and either forwards to the loopback TLS fixture
 * or resets after the TLS client sends data, so the test can exercise a
 * failure after CONNECT.
 */
function socksServer({ decide, auth = null, forwardPort = null }) {
  const seen = [];
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.once("data", (hello) => {
      const wantsUserPass = [...hello.slice(2, 2 + hello[1])].includes(2);
      if (auth && !wantsUserPass) return sock.end(Buffer.from([5, 0xff]));
      sock.write(Buffer.from([5, auth ? 2 : 0]));
      const onRequest = (req) => {
        const atyp = req[3];
        let host;
        if (atyp === 1) host = [...req.slice(4, 8)].join(".");
        else if (atyp === 3) host = req.slice(5, 5 + req[4]).toString();
        else host = "ipv6";
        seen.push({ atyp, host });
        const rep = decide({ atyp, host });
        const reply = Buffer.from([5, rep, 0, 1, 0, 0, 0, 0, 0, 0]);
        if (rep !== 0) return sock.end(reply);
        if (forwardPort === null) {
          sock.write(reply);
          sock.once("data", () => sock.resetAndDestroy());
          return;
        }
        const upstream = net.connect(forwardPort, "127.0.0.1", () => {
          sock.write(reply);
          sock.pipe(upstream).pipe(sock);
        });
        upstream.on("error", () => sock.destroy());
        upstream.on("close", () => sock.destroy());
        sock.on("close", () => upstream.destroy());
      };
      if (!auth) return sock.once("data", onRequest);
      sock.once("data", (cred) => {
        const ulen = cred[1];
        const user = cred.slice(2, 2 + ulen).toString();
        const pass = cred.slice(3 + ulen, 3 + ulen + cred[2 + ulen]).toString();
        const good = user === auth.user && pass === auth.pass;
        sock.write(Buffer.from([1, good ? 0 : 1]));
        if (!good) return sock.end();
        sock.once("data", onRequest);
      });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })));
}

const TARGET = "https://localhost:9/time";
const REFUSED = 5;

function httpsFixture({ dropOrder = false } = {}) {
  const received = [];
  const server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      received.push({ method: req.method, path: req.url, body });
      if ((dropOrder && req.method === "POST" && req.url === "/order") || (req.url === "/read/drop-once" && received.length === 1)) {
        req.socket.destroy(); // All request bytes were read, but the client has no response.
        return;
      }
      res.setHeader("Connection", "close");
      res.end(JSON.stringify({ received: true }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    resolve({ server, port, baseUrl: `https://localhost:${port}`, received });
  }));
}

(async () => {
  // ── socks5:// goes to the proxy by name first (remote DNS) ────────────────
  {
    const { server, seen, port } = await socksServer({ decide: () => 0 });
    setProxy(`socks5://127.0.0.1:${port}`);
    const res = await requestJson(TARGET, { timeoutMs: 3000 });
    assert.deepStrictEqual(seen, [
      { atyp: 3, host: "localhost" },
      { atyp: 3, host: "localhost" },
    ], "the TLS reset retries GET on the same route, without IPv4 fallback");
    assert.strictEqual(currentProxy().route, "remote");
    assert.strictEqual(res.errorCode, "proxy_dropped", res.raw);
    server.close();
  }

  // ── actual HTTPS requests through the local SOCKS server ──────────────────
  {
    const fixture = await httpsFixture();
    const { server, seen, port } = await socksServer({
      decide: ({ atyp }) => (atyp === 3 ? REFUSED : 0),
      forwardPort: fixture.port,
    });
    setProxy(`socks5h://127.0.0.1:${port}`);
    const body = { order: { tokenId: "42" } };
    const order = { method: "POST", path: "/order", body: JSON.stringify(body) };
    try {
      // A refused CONNECT sends no HTTP bytes. Trying the IPv4 route is safe.
      const posted = await requestJson(`${fixture.baseUrl}/order`, { method: "POST", body, timeoutMs: 3000 });
      assert.strictEqual(posted.ok, true, posted.raw);
      assert.deepStrictEqual(fixture.received, [order], "only the accepted route delivered the order");
      assert.deepStrictEqual(seen.map((s) => s.atyp), [3, 1], "name refused, IPv4 tried");
      assert.strictEqual(seen[1].host, "127.0.0.1", "fallback resolves IPv4 only");
      assert.strictEqual(currentProxy().route, "ipv4", "working route remembered");
      const read = await requestJson(`${fixture.baseUrl}/time`, { timeoutMs: 3000 });
      assert.strictEqual(read.ok, true, read.raw);
      assert.deepStrictEqual(seen.map((s) => s.atyp), [3, 1, 1], "next call goes straight to IPv4");
    } finally {
      server.close();
      fixture.server.close();
    }
  }

  {
    const fixture = await httpsFixture({ dropOrder: true });
    const { server, seen, port } = await socksServer({ decide: () => 0, forwardPort: fixture.port });
    setProxy(`socks5h://127.0.0.1:${port}`);
    try {
      // The read may be retried once after the server drops the response,
      // but both tunnels must use the original, remote DNS route.
      const read = await requestJson(`${fixture.baseUrl}/read/drop-once`, { timeoutMs: 3000 });
      assert.strictEqual(read.ok, true, read.raw);
      assert.deepStrictEqual(fixture.received.map((req) => req.method), ["GET", "GET"]);
      assert.deepStrictEqual(seen.map((s) => s.atyp), [3, 3]);
      assert.strictEqual(currentProxy().route, "remote");

      const body = { order: { tokenId: "42" } };
      const posted = await requestJson(`${fixture.baseUrl}/order`, { method: "POST", body, timeoutMs: 3000 });
      assert.strictEqual(posted.ok, false);
      assert.strictEqual(posted.status, 0, "the client got no HTTP response");
      assert.strictEqual(posted.errorCode, "proxy_dropped", posted.raw);
      assert.deepStrictEqual(fixture.received.filter((req) => req.method === "POST"), [
        { method: "POST", path: "/order", body: JSON.stringify(body) },
      ], "the first attempt delivered the full POST and no duplicate reached the server");
      assert.deepStrictEqual(seen.map((s) => s.atyp), [3, 3, 3], "no second tunnel for an ambiguous POST");
      assert.strictEqual(currentProxy().route, "remote");
    } finally {
      server.close();
      fixture.server.close();
    }
  }

  // ── proxy cannot reach Polymarket on any route: clear code, both reasons ──
  {
    const { server, seen, port } = await socksServer({ decide: () => REFUSED });
    setProxy(`socks5://127.0.0.1:${port}`);
    const res = await requestJson(TARGET, { timeoutMs: 3000 });
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(res.errorCode, "proxy_target_refused");
    assert.ok(/ConnectionRefused; ipv4: .*ConnectionRefused/.test(res.networkError), res.networkError);
    server.close();
  }

  // ── login ───────────────────────────────────────────────────────────────
  {
    const { server, seen, port } = await socksServer({ decide: () => 0, auth: { user: "u", pass: "p" } });
    setProxy(`socks5://u:wrong@127.0.0.1:${port}`);
    const bad = await requestJson(TARGET, { timeoutMs: 3000 });
    assert.strictEqual(bad.errorCode, "proxy_auth", bad.networkError);
    assert.ok(!currentProxy().url.includes("wrong"), "password never echoed");
    setProxy(`socks5://u:p@127.0.0.1:${port}`);
    await requestJson(TARGET, { method: "POST", timeoutMs: 3000 });
    assert.strictEqual(seen.length, 1, "right login reaches CONNECT");
    server.close();
  }

  // ── nothing listening at the proxy address ────────────────────────────────
  {
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, "127.0.0.1", r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));
    setProxy(`socks5://127.0.0.1:${port}`);
    const res = await requestJson(TARGET, { timeoutMs: 3000 });
    assert.strictEqual(res.errorCode, "proxy_down", res.networkError);
  }

  // ── bad scheme never goes direct ──────────────────────────────────────────
  {
    setProxy("ftp://127.0.0.1:21");
    const res = await requestJson(TARGET);
    assert.strictEqual(res.errorCode, "proxy_invalid");
    setProxy("");
  }

  assert.strictEqual(describeNetworkError("connect ETIMEDOUT 1.2.3.4:443", { proxied: false }), "timeout");
  assert.strictEqual(describeNetworkError("getaddrinfo ENOTFOUND clob.polymarket.com", { proxied: false }), "dns");
  assert.strictEqual(describeNetworkError("Proxy connection timed out", { proxied: true }), "proxy_timeout");

  // ── L2 timestamps follow the CLOB clock, not a drifting PC clock ─────────
  {
    const serverSec = Math.floor(Date.now() / 1000) - 120;
    const client = new ClobClient({ request: async () => ({ ok: true, status: 200, json: serverSec, raw: String(serverSec) }) });
    await client.time();
    assert.ok(Math.abs(serverNowMs() / 1000 - serverSec) < 3, "clock skew applied");
  }

  console.log("proxy tests ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
