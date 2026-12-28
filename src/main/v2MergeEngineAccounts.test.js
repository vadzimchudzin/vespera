"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { AgentDesk } = require("./agents/desk");

const now = Date.UTC(2026, 10, 4, 12);
test("V2 settles a fee-bearing Paper position separately, restores it and refuses live mode", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-v2-accounts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const net = { async json(url) {
    assert.match(url, /slug=v2-test-round/);
    return [{ umaResolutionStatus: "resolved", outcomePrices: '["1","0"]', outcomes: '["Up","Down"]' }];
  } };
  const open = () => new AgentDesk({ root, now: () => now, autoTick: false, net });
  let desk = open();
  desk.configure({ capitalUsd: 1200 });
  const lane = desk.lanes.latency;
  lane.ledger.trades = 1;
  lane.held.push({ slug: "v2-test-round", asset: "BTC", tf: "5m", sign: 1, shares: 10, px: 0.5,
    fee: 0.175, cost: 5.175, end: now - 60001 });
  assert.equal(desk.status().v2.exposure, 5.18);
  await lane._resolve();
  lane._persist();
  const account = () => {
    const s = desk.status();
    assert.equal(s.ok, true);
    assert.deepEqual([s.cash, s.equity, s.pnl, s.trades, s.feesPaid, s.exposure], [1200, 1200, 0, 0, 0, 0]);
    assert.deepEqual([s.v2.pnl, s.v2.latency.settled, s.v2.latency.fees, s.v2.exposure], [4.83, 1, 0.18, 0]);
    assert.equal(s.v2.latency.verdict, "collecting");
  };
  account();
  desk.dispose();
  desk = open();
  t.after(() => desk.dispose());
  account();
  assert.throws(() => desk.configure({ mode: "live" }), { code: "agents_live_requires_certificate" });
  assert.equal(desk.status().running, false);
  desk.reset({ scope: "desk", confirm: true, capitalUsd: 900 });
  assert.equal(desk.status().v2.pnl, 4.83, "desk reset must not reset V2");
  desk.reset({ scope: "v2", confirm: true });
  const s = desk.status();
  assert.deepEqual([s.cash, s.equity, s.v2.pnl, s.v2.latency.settled], [900, 900, 0, 0]);
});
