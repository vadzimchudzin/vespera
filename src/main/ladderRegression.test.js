"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Engine } = require("./engine");
const { ExecutionHost } = require("./executionHost");
const { Journal } = require("./journal");
const { todayPnl } = require("./stats");
const { applySale } = require("./brokers/saleAccounting");

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-ladder-"));
  const make = (dir, settings) => new Engine({ userDataDir: path.join(root, dir), settings,
    market: { on() {}, stop() {}, bars: [] }, live: {} });
  const failures = [];
  async function check(name, runCheck) {
    try { await runCheck(); console.log(`ok ${name}`); }
    catch (error) { failures.push(error); console.error(`failed ${name}: ${error.stack}`); }
  }
  try {
    await check("switching away from a halted book leaves the fresh series immediately usable", async () => {
      const settings = { mode: "auto", dryRun: true, sizingMode: "fixed", fixedStakes: [5] };
      const e = make("mode", settings);
      e.journal.write({ type: "settled", mode: "auto", dryRun: true, status: "loss", pnl: "-5.00" });
      e.risk.onLoss(5);
      assert.equal(e.risk.canOpen(), false);
      await e.setMode("paper");
      const restarted = make("mode", { ...settings, mode: "paper" });
      assert.deepEqual(e.risk.snapshot(), restarted.risk.snapshot());
      assert.equal(e.risk.canOpen(), true);
      e.dispose(); restarted.dispose();
    });
    await check("Paper advances on a fee-driven loss even when the selected token wins", async () => {
      const settings = { mode: "paper", sizingMode: "fixed", fixedStakes: [0.01, 0.10] };
      const e = make("paper-fee", settings);
      e.live.getQuote = async () => ({ ok: true, price: 0.9, feeRate: 0.07, feeExponent: 1 });
      const signal = { signal: "UP", reason: "synthetic" };
      const openTs = 900000;
      await e._openFromSignal(signal, { openTs, closeTs: openTs + 899999, close: 100 });
      assert.equal(e.openBet().sizeUsd, "0.01");
      const settled = e._settleIfOpen({ close: 101, closeTs: e.openBet().roundCloseTs });
      assert.deepEqual([settled.outcome, settled.pnl, settled.balanceAfter], ["UP", "-0.01", "999.99"]);
      assert.equal(settled.status, "loss");
      assert.equal(e.risk.size(0.9).toFixed(2), "0.10");
      const restarted = make("paper-fee", settings);
      assert.deepEqual(restarted.risk.snapshot(), e.risk.snapshot());
      e.dispose(); restarted.dispose();
    });
    await check("Paper and Dry keep the same position open when settlement cannot be saved", async () => {
      for (const mode of ["paper", "auto"]) {
        const settings = { mode, dryRun: true, sizingMode: "fixed", fixedStakes: [5, 10] };
        const dir = `settlement-write-${mode}`;
        const e = make(dir, settings);
        const restored = [];
        try {
          const openTs = Date.now() - 900000;
          e.live.hasPrivateKey = () => true;
          e.live.marketBuy = async ({ dryRun, sizeUsd, side }) => {
            assert.equal(dryRun, true);
            return { sizeUsd, side, price: 0.5, shares: Number(sizeUsd) * 2, feeUsd: "0.18" };
          };
          e.live.getQuote = async () => ({ ok: true, price: 0.5, feeRate: 0.07, feeExponent: 1 });
          await e._openFromSignal({ signal: "UP", reason: "synthetic" }, { openTs, closeTs: openTs + 899999, close: 100 });
          assert.ok(e.openBet());
          const before = e.openBet(), balance = e.paper.balance.toFixed(2);
          const close = { close: 99, closeTs: before.roundCloseTs };
          e.running = true;
          const atomic = e.journal._atomicJson;
          e.journal._atomicJson = () => { throw new Error("synthetic disk failure"); };
          assert.equal(e._settleIfOpen(close), null);
          assert.equal(e.running, false);
          assert.equal(e.status, "paused");
          assert.match(e.pauseReason, /position remains open/);
          assert.deepEqual(e.openBet(), before);
          assert.equal(e.paper.balance.toFixed(2), balance);
          assert.equal(e.risk.step, 1);
          const restart = make(dir, settings);
          restored.push(restart);
          assert.equal(restart.openBet().clientOrderId, before.clientOrderId);
          assert.equal(restart.risk.step, 1);
          restart.dispose();
          e.journal._atomicJson = atomic;
          const rotate = e.journal._rotateIfNeeded;
          // Reaching rotation means the replay checkpoint has already committed.
          e.journal._rotateIfNeeded = () => { throw new Error("synthetic audit-log failure"); };
          assert.equal(e._settleIfOpen(close).status, "loss");
          e.journal._rotateIfNeeded = rotate;
          assert.equal(e.openBet(), null);
          assert.equal(e.risk.step, 2);
          const settled = make(dir, settings);
          restored.push(settled);
          assert.equal(settled.openBet(), null);
          assert.deepEqual(settled.risk.snapshot(), e.risk.snapshot());
          assert.equal(settled.journal.restoreEntries.filter(row => row.type === "settled").length, 1);
        } finally { e.dispose(); for (const instance of restored) instance.dispose(); }
      }
    });
    await check("daily losses survive checkpoint trimming and restart", () => {
      const file = path.join(root, "daily.jsonl");
      const options = { maxMemoryEntries: 2, maxFiles: 1, maxBytes: 100 };
      const j = new Journal(file, options);
      j.write({ type: "settled", mode: "auto", settlementStatus: "final", status: "loss", pnl: "-20.00" });
      j.write({ type: "settled", mode: "auto", settlementStatus: "final", status: "win", pnl: "5.00" });
      j.write({ type: "lot_confirmed", baseUsd: "1.00", resetRisk: true });
      j.write({ type: "settled", status: "win", pnl: "1.00" });
      for (const journal of [j, new Journal(file, options)]) {
        assert.equal(todayPnl(journal.restoreEntries, "live"), -15);
        assert.equal(todayPnl(journal.restoreEntries, "paper"), 1);
      }
    });
    await check("handoff and server restart preserve capped ladder progress and daily headroom", async () => {
      const engineOptions = { market: { on() {}, stop() {}, bars: [] }, live: {} };
      const localDir = path.join(root, "local"), remoteDir = path.join(root, "server");
      const local = new ExecutionHost({ userDataDir: localDir, engineOptions });
      const server = new ExecutionHost({ userDataDir: remoteDir, direct: true, engineOptions });
      let restarted;
      try {
        await local.call("saveSettings", [{ sizingMode: "fixed", fixedStakes: [5, 10, 20],
          maxStakeUsd: 8, maxSeriesLossUsd: 20, dailyLossLimitUsd: 12 }]);
        local.engine.journal.write({ type: "settled", status: "loss", pnl: "-5.10", balanceAfter: "994.90" });
        local.engine.risk.onLoss(5.10);
        await server.importBundle(local.exportBundle());
        server.dispose();
        restarted = new ExecutionHost({ userDataDir: remoteDir, direct: true, engineOptions });
        for (const host of [restarted, local]) {
          assert.equal(host.engine.risk.step, 2);
          assert.equal(host.engine.risk.size(0.5).toFixed(2), "8.00");
          assert.equal(host.engine.todayPnl(), -5.10);
          assert.equal(host.engine._entryBudget().toFixed(2), "6.90");
          assert.equal(host.engine.running, false);
        }
        const ended = restarted.engine;
        ended.confirmLot("5", { resetSeries: true });
        await local.importBundle(restarted.exportBundle());
        assert.equal(local.engine.risk.step, 1);
        assert.equal(local.engine.todayPnl(), -5.10);
      } finally { local.dispose(); server.dispose(); restarted?.dispose(); }
    });
    await check("final settlement uses net position P&L after partial sale and restart", () => {
      const settings = { mode: "auto", dryRun: false, sizingMode: "fixed", fixedStakes: [5, 10, 20] };
      // The losing token can realize a profit (sold high). Conversely a token
      // that pays out can still lose money if most shares were sold low.
      for (const [outcome, sold, proceeds, pnl, status, nextStep] of [
        ["DOWN", "10.000000", "8.000000", "2.70", "win", 1],
        ["UP", "19.000000", "1.000000", "-3.30", "loss", 3],
      ]) {
        const e = make(outcome, settings);
        e.journal.write({ type: "settled", mode: "auto", status: "loss", pnl: "-1.00" });
        const initial = { clientOrderId: `synthetic-buy-${outcome}`, tokenId: "token", side: "UP", slug: "test-round", strike: 100,
          sizeUsd: "5.000000", entryPrice: 0.25, feeUsd: "0.100000", shares: "20.000000" };
        const partial = applySale(initial, { orderId: "sale-1", tokenId: "token", shares: sold, proceedsUsd: proceeds, feeUsd: "0.200000" });
        assert.equal(partial.complete, false);
        e.liveBet = partial.bet;
        e._settleLive({ close: 101, closeTs: Date.now() });
        assert.ok(e.finalPending, "Binance close only creates a durable provisional record");
        e.dispose();
        const resumed = make(outcome, settings);
        assert.equal(resumed.risk.step, 2, "the provisional result cannot change the ladder");
        resumed._finalizeLiveSettlement(outcome);
        const settled = resumed.journal.restoreEntries.at(-1);
        assert.equal(settled.pnl, pnl);
        assert.equal(settled.outcome, outcome);
        assert.equal(settled.status, status);
        assert.equal(resumed.risk.step, nextStep);
        const restarted = make(outcome, settings);
        assert.deepEqual(restarted.risk.snapshot(), resumed.risk.snapshot());
        assert.equal(restarted.todayPnl(), Number((Number(pnl) - 1).toFixed(2)));
        resumed.dispose(); restarted.dispose();
      }
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  if (failures.length) process.exitCode = 1;
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
