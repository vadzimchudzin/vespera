"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ExecutionRouter } = require("./executionRouter");

function host() {
  return {
    engine: { stop() {}, snapshot() { return { running: false, settings: {}, bars: [] }; } },
    idle() { return true; }, quiesce() {}, dispose() {},
    exportBundle() { return { protocol: 1, settings: {}, history: [], checkpoint: { version: 1, entries: [] } }; },
    async importBundle() {},
    async call() { return this.engine.snapshot(); },
  };
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-beat-"));
  const status = { protocol: 1, owner: "local", deviceId: null, version: "test" };
  let stall = false;
  let beats = 0;
  const never = new Promise(() => {});
  const clientFactory = () => ({ async request(route, body) {
    if (route === "/v1/heartbeat") { beats += 1; return { ok: true, connected: true }; }
    if (stall && (route === "/v1/status" || route === "/v1/snapshot")) return never;
    if (route === "/v1/status") return { ...status };
    if (route === "/v1/register") { status.deviceId = body.deviceId; return {}; }
    if (route === "/v1/activate") { status.owner = "server"; status.deviceId = body.deviceId; return {}; }
    if (route === "/v1/snapshot") return { state: { running: true, settings: {}, bars: [] } };
    if (route.startsWith("/v1/events")) return { events: [], cursor: 0 };
    return {};
  } });
  const router = new ExecutionRouter({ userDataDir: root, host: host(), clientFactory, pollMs: 50 });
  try {
    await router.configure({ url: "http://127.0.0.1:8787", token: "test-" + "a".repeat(40) });
    assert.strictEqual((await router.switchMode("server")).ok, true);
    // The server is busy: status and snapshot wait behind a long command, so a poll never finishes.
    stall = true;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const before = beats;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(router.polling, "the poll is stuck behind the busy server");
    assert.ok(beats - before >= 3, `heartbeat kept going while the poll was stuck (${beats - before} beats)`);
  } finally {
    router.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

run().then(() => { console.log("desktop heartbeat tests ok"); process.exit(0); }).catch((err) => { console.error(err); process.exit(1); });
