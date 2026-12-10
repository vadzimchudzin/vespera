"use strict";
process.env.TZ = "UTC";
const assert = require("node:assert/strict");
const { test, mock } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Engine } = require("./engine");
const { ExecutionHost } = require("./executionHost");
const { Risk } = require("./risk");
const { applySale } = require("./brokers/saleAccounting");
const options = { market: { on() {}, stop() {}, bars: [] }, live: {} };
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-boundary-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("failed reset leaves the current book and series unchanged, successful retry survives restart", t => {
  const dir = temp(t);
  const make = () => new Engine({ userDataDir: dir, settings: { mode: "paper", sizingMode: "fixed", fixedStakes: [5, 10, 20] }, ...options });
  let e = make();
  t.after(() => e.dispose());
  e.paper.balance = e.paper.balance.sub(5);
  e.journal.write({ type: "settled", status: "loss", pnl: "-5", balanceAfter: "995.00" });
  e.risk.onLoss(5);
  const expected = e.risk.snapshot();
  const atomic = e.journal._atomicJson;
  e.journal._atomicJson = () => { throw Error("unwritable checkpoint"); };
  assert.throws(() => e.confirmLot("5", { resetSeries: true }), /unwritable/);
  assert.deepEqual(e.risk.snapshot(), expected);
  assert.throws(() => e.resetPaper("200"), /unwritable/);
  assert.equal(e.paper.balance.toFixed(2), "995.00");
  assert.equal(e.todayPnl(), -5);
  assert.deepEqual(e.risk.snapshot(), expected);
  e.journal._atomicJson = atomic;
  e.journal._rotateIfNeeded = () => { throw Error("unwritable audit log"); };
  e.confirmLot("5", { resetSeries: true });
  assert.equal(e.todayPnl(), -5);
  assert.equal(e.risk.step, 1);
  e.resetPaper("200");
  e.dispose(); e = make();
  assert.equal(e.paper.balance.toFixed(2), "200.00");
  assert.equal(e.todayPnl(), 0);
  assert.equal(e.risk.step, 1);
  assert.equal(e.journal.restoreEntries.filter(row => row.type === "paper_reset").length, 1);
});

test("UTC midnight resets daily headroom without resetting the ladder over handoff", async t => {
  const dir = temp(t);
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T23:59:59.500Z") });
  t.after(() => mock.timers.reset());
  const desk = new ExecutionHost({ userDataDir: path.join(dir, "desk"), engineOptions: options });
  const server = new ExecutionHost({ userDataDir: path.join(dir, "server"), direct: true, engineOptions: options });
  t.after(() => { desk.dispose(); server.dispose(); });
  await desk.call("saveSettings", [{ dailyLossLimitUsd: 6, maxSeriesLossUsd: 9 }]);
  desk.engine.journal.write({ type: "settled", status: "loss", pnl: "-4", balanceAfter: "996.00" });
  desk.engine.risk.onLoss(4);
  await server.importBundle(desk.exportBundle());
  assert.equal(server.engine._entryBudget(), 2);
  mock.timers.tick(500);
  assert.equal(server.engine.todayPnl(), 0);
  assert.equal(server.engine.risk.step, 2);
  assert.equal(server.engine._entryBudget(), 5);
  server.engine.journal.write({ type: "settled", status: "loss", pnl: "-2.01", balanceAfter: "993.99" });
  server.engine.risk.onLoss(2.01);
  await desk.importBundle(server.exportBundle());
  desk.dispose();
  const restarted = new ExecutionHost({ userDataDir: path.join(dir, "desk"), engineOptions: options });
  t.after(() => restarted.dispose());
  assert.equal(restarted.engine.todayPnl(), -2.01);
  assert.equal(restarted.engine.risk.step, 3);
  assert.equal(restarted.engine._entryBudget().toFixed(2), "2.99");
});

test("all sizing modes retain cent caps through alternating capped losses, partial sales and wins", t => {
  const dir = temp(t);
  for (const mode of ["fixed", "double", "recover"]) {
    const settings = { mode: "auto", dryRun: false, sizingMode: mode, fixedStakes: [2, 4, 8, 16], baseUsd: "2.00", maxSteps: 4, maxStakeUsd: 3.17 };
    const risk = new Risk(settings);
    let n = 0, e;
    const make = () => new Engine({ userDataDir: path.join(dir, mode), settings, ...options });
    try {
      e = make();
      for (; n < 72; n++) {
        const price = 0.5;
        const size = e.risk.size(price, { rate: 0 }).toNumber();
        assert.equal(size, risk.step === 1 ? 2 : 3.17);
        const won = n % 4 === 3;
        const base = { clientOrderId: `${mode}-${n}`, tokenId: "synthetic", side: "UP", slug: "synthetic", strike: 100, sizeUsd: size.toFixed(2), entryPrice: price, feeUsd: "0.02", shares: (size * 2).toFixed(2) };
        const sale = applySale(base, { orderId: `sale-${n}`, tokenId: base.tokenId, shares: "0.50", proceedsUsd: "0.25", feeUsd: "0.03" });
        assert.equal(sale.complete, false);
        e.liveBet = sale.bet;
        e._settleLive({ close: 101, closeTs: Date.now() });
        assert.ok(e.finalPending);
        const outcome = won ? "UP" : "DOWN";
        const result = e._finalizeLiveSettlement(outcome);
        assert.equal(result.ok, true);
        assert.equal(result.settled.status, won ? "win" : "loss");
        const expected = won ? size - 0.30 : -size + 0.20;
        assert.equal(result.settled.pnl, expected.toFixed(2));
        if (won) risk.onWin(); else risk.onLoss(Number((-expected).toFixed(2)));
        if (n % 7 === 6) { e.dispose(); e = make(); }
        assert.deepEqual(e.risk.snapshot(), risk.snapshot());
        assert.equal(e._finalizeLiveSettlement(outcome).reason, "no_final_settlement_pending");
        assert.deepEqual(e.risk.snapshot(), risk.snapshot());
      }
      assert.equal(e.journal.restoreEntries.filter(x => x.type === "settled").length, 72);
    } finally { e?.dispose(); }
  }
});

test("compaction before timezone handoff keeps losses still in the destination's current day", async t => {
  const dir = temp(t);
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T01:00:00Z") });
  t.after(() => { mock.timers.reset(); process.env.TZ = "UTC"; });
  const desk = new ExecutionHost({ userDataDir: path.join(dir, "desk"), engineOptions: options });
  const server = new ExecutionHost({ userDataDir: path.join(dir, "server"), direct: true, engineOptions: options });
  t.after(() => { desk.dispose(); server.dispose(); });
  const j = desk.engine.journal;
  j.maxMemoryEntries = 2;
  j.write({ ts: "2026-12-08T23:00:00Z", type: "settled", status: "loss", pnl: "-10.00" });
  j.write({ ts: "2026-12-08T23:30:00Z", type: "settled", status: "win", pnl: "1.00" });
  j.write({ type: "lot_confirmed", baseUsd: "1.00", resetRisk: true });
  j.write({ type: "settled", status: "win", pnl: "1.00", balanceAfter: "992.00" });
  assert.equal(desk.engine.todayPnl(), 1);
  const transfer = desk.exportBundle();
  process.env.TZ = "America/New_York";
  await server.importBundle(transfer);
  assert.equal(server.engine.todayPnl(), -8);
});

test("all 20 ladder steps survive restart, halt exactly once, and reset without forgiving daily loss", t => {
  const dir = temp(t);
  for (const sizingMode of ["double", "fixed", "recover"]) {
    const settings = { mode: "paper", sizingMode, maxSteps: 20, fixedStakes: Array.from({ length: 20 }, (_, i) => (i + 1) / 100),
      baseUsd: "0.01", maxStakeUsd: 0.02, dailyLossLimitUsd: 1 };
    const make = () => new Engine({ userDataDir: path.join(dir, sizingMode), settings, ...options });
    let e = make();
    try {
      for (let i = 1; i <= 20; i++) {
        assert.equal(e.risk.canOpen(), true);
        assert.equal(e.risk.step, i);
        const cost = e.risk.size(0.9999).toNumber();
        assert.ok(cost >= 0.01 && cost <= 0.02);
        e.journal.write({ type: "settled", status: "loss", pnl: (-cost).toFixed(2) });
        assert.equal(e.risk.onLoss(cost).halt, i === 20);
        const expected = e.risk.snapshot(0.9999);
        e.dispose(); e = make();
        assert.deepEqual(e.risk.snapshot(0.9999), expected);
      }
      assert.equal(e.risk.canOpen(), false);
      const pnl = e.todayPnl();
      e.confirmLot("0.01", { resetSeries: true });
      assert.equal(e.risk.canOpen(), true);
      assert.equal(e.risk.step, 1);
      assert.equal(e.todayPnl(), pnl);
      e.dispose(); e = make();
      assert.equal(e.risk.canOpen(), true);
      assert.equal(e.risk.step, 1);
      assert.equal(e.todayPnl(), pnl);
    } finally { e.dispose(); }
  }
});
