"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { AgentDesk } = require("./desk");
const { LpLane, LatencyLane } = require("./lanes");

const NOW = Date.UTC(2026, 10, 4, 16);
const turn = () => new Promise((resolve) => setImmediate(resolve));
const root = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-v2-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const noNetwork = { json() { throw new Error("unexpected network call"); } };
class FakeWS { send() {} close() {} }
const market = (cid) => ({ cid, tok: `yes-${cid}`, tok2: `no-${cid}`, slug: cid, ev: cid, rate: 100, v: 0.03, ms: 10, tick: 0.01, size: 20 });

for (const failure of [false, true]) {
  test(`LP ignores a ${failure ? "failed" : "completed"} discovery from before a reset and restart`, async (t) => {
    const dir = root(t), pending = [];
    const lane = new LpLane({ root: dir, net: noNetwork, WebSocketImpl: FakeWS, now: () => NOW,
      build: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
    try {
      lane.start({ capitalUsd: 100 });
      lane.reset();
      lane.start({ capitalUsd: 200 });
      pending[1].resolve([market("current")]);
      await turn();
      assert.equal(lane.status().markets, 1);
      const before = fs.readFileSync(lane.file, "utf8");
      if (failure) pending[0].reject(new Error("abandoned discovery"));
      else pending[0].resolve([market("obsolete")]);
      await turn();
      assert.equal(lane.status().running, true);
      assert.equal(lane.status().error, null);
      assert.equal(lane.life.sockets.size, 1);
      assert.equal(fs.readFileSync(lane.file, "utf8"), before);
      const restored = new LpLane({ root: dir, net: noNetwork, WebSocketImpl: FakeWS, now: () => NOW });
      assert.deepEqual(restored.core.markets.map((m) => m.cid), ["current"]);
    } finally { lane.stop(); }
  });
}

test("AgentDesk keeps V2 balances and reset separate from its paper book, and refuses live mode", (t) => {
  const dir = root(t);
  const open = () => new AgentDesk({ root: dir, net: noNetwork, now: () => NOW, autoTick: false });
  const desk = open();
  assert.equal(desk.status().v2.latency.agentId, "a9");
  assert.equal(desk.status().v2.lp_rewards.agentId, "a10");
  desk.configure({ capitalUsd: 1300 });
  const lat = desk.lanes.latency;
  lat.ledger.realized = 23;
  lat.stop();
  lat._persist();
  desk.dispose();
  const reopened = open();
  try {
    assert.equal(reopened.status().startCapital, 1300);
    assert.equal(reopened.status().pnl, 0);
    assert.equal(reopened.status().v2.pnl, 23);
    assert.throws(() => reopened.configure({ mode: "live" }), { code: "agents_live_requires_certificate" });
    assert.equal(reopened.status().mode, "paper");
    assert.equal(reopened.status().running, false);
    reopened.reset({ scope: "desk", capitalUsd: 1400, confirm: true });
    assert.equal(reopened.status().v2.pnl, 23);
    reopened.reset({ scope: "v2", confirm: true });
    assert.equal(reopened.status().v2.pnl, 0);
    assert.equal(reopened.status().startCapital, 1400);
  } finally { reopened.dispose(); }
  const afterReset = open();
  try {
    assert.equal(afterReset.status().v2.pnl, 0);
    assert.equal(afterReset.status().startCapital, 1400);
  } finally { afterReset.dispose(); }
});

test("LP does not apply a pre-reset book response or socket event to the new paper run", async (t) => {
  const dir = root(t);
  let finishBooks;
  const ws = [];
  class WS extends FakeWS { constructor() { super(); ws.push(this); } }
  const lane = new LpLane({ root: dir, WebSocketImpl: WS, now: () => NOW,
    build: async () => [market("same")], net: { json: () => new Promise((resolve) => { finishBooks = resolve; }) } });
  try {
    lane.start();
    await turn();
    ws[0].onopen();
    const poll = lane._poll();
    assert.equal(typeof finishBooks, "function");
    lane.reset();
    lane.start();
    await turn();
    ws[0].onopen();
    ws[0].onmessage({ data: JSON.stringify({ topic: "activity", payload: { conditionId: "same" } }) });
    finishBooks([{ asset_id: "yes-same", bids: [{ price: "0.49", size: "100" }], asks: [{ price: "0.51", size: "100" }] }]);
    await poll;
    assert.equal(lane.status().rtds.open, false);
    assert.equal(lane.status().rtds.msgs, 0);
    assert.equal(lane.status().lastPollAt, null);
  } finally { lane.stop(); }
});

test("a9 ignores old discovery and sockets after restart and uses position IDs", async (t) => {
  const pending = [], sockets = [];
  class WS extends FakeWS { constructor(url) { super(); this.url = url; sockets.push(this); } }
  const lane = new LatencyLane({ root: root(t), now: () => NOW, WebSocketImpl: WS,
    net: { json: () => new Promise((resolve) => pending.push(resolve)) } });
  const params = { assets: ["btc"], tfs: ["5m"], shadows: [] };
  const gamma = (position) => [{ version: "v2", clobTokenIds: '["10","11"]', positionIds: [position, "21"], outcomes: '["Up","Down"]' }];
  try {
    lane.start({ params });
    lane.reset();
    lane.start({ params });
    pending[1](gamma("20"));
    await turn();
    pending[2]([]);
    await turn();
    pending[0](gamma("99"));
    await turn();
    assert.deepEqual([...lane.subs], ["20"]);
    assert.equal(sockets.length, 2);
    const [clob, binance] = sockets;
    lane.stop();
    lane.start({ params });
    clob.onmessage({ data: "PONG" });
    binance.onmessage({ data: "{}" });
    assert.equal(lane._healthy(NOW), false);
  } finally { lane.stop(); }
});

test("a9 discards a pending settlement across reset and resolves the new run independently", async (t) => {
  const dir = root(t), requests = [];
  const params = { assets: [], shadows: [] }; // no discovery request or real sockets
  const lane = new LatencyLane({ root: dir, now: () => NOW, WebSocketImpl: FakeWS, net: {
    json(url) {
      assert.match(url, /slug=same-window&closed=true$/);
      return new Promise((resolve) => requests.push(resolve));
    },
  } });
  const closed = (up) => [{ umaResolutionStatus: "resolved", outcomes: '["Up","Down"]', outcomePrices: JSON.stringify([up, 1 - up]) }];
  const hold = () => {
    const pos = { id: "position", slug: "same-window", asset: "btc", tf: "5m", sign: 1, end: NOW - 120000,
      px: 0.5, shares: 10, fee: 0.1, cost: 5.1 };
    lane.ledger.trades += 1;
    lane.held.push(pos);
    return pos;
  };
  try {
    lane.start({ params });
    hold();
    const stale = lane._resolve();
    assert.equal(requests.length, 1);
    lane.reset();
    lane.start({ params });
    const current = hold();
    requests[0](closed(1));
    await stale;
    assert.deepEqual(lane.held, [current]);
    assert.equal(lane.status().settled, 0);
    assert.equal(lane.outcomes.has(current.slug), false);
    assert.equal(Object.keys(lane.cert.w).length, 0);
    const fresh = lane._resolve();
    assert.equal(requests.length, 2, "the new run must request a fresh outcome");
    requests[1](closed(0));
    await fresh;
    assert.deepEqual([lane.held.length, lane.status().settled, lane.status().pnl], [0, 1, -5.1]);
    lane.stop();
    const restored = new LatencyLane({ root: dir, now: () => NOW, net: noNetwork });
    assert.deepEqual([restored.held.length, restored.status().settled, restored.status().pnl], [0, 1, -5.1]);
  } finally { lane.stop(); }
});
