"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DEFAULTS } = require("./settingsStore");
const { SetupStore, SETUP_FIELDS } = require("./setupStore");
const { ResearchRunner } = require("./researchRunner");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-research-gap-"));
  const setupStore = new SetupStore(path.join(root, "setups"));
  const researchDir = path.join(root, "runs");
  const interval = 900_000;
  const bars = Array.from({ length: 140 }, (_, i) => {
    const center = 100 + i * 0.03 + Math.sin(i * 0.9) * 2;
    const open = center + Math.sin(i) * 0.6;
    const close = center + Math.cos(i) * 0.6;
    return { openTs: i * interval, closeTs: (i + 1) * interval - 1, open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, closed: true };
  });
  const settings = { ...Object.fromEntries(SETUP_FIELDS.map((key) => [key, DEFAULTS[key]])),
    fastPeriod: 2, slowPeriod: 5, sizingMode: "fixed", fixedStakes: [1], maxSteps: 1 };
  const a = setupStore.saveSetup({ name: "One dollar", settings });
  const b = setupStore.saveSetup({ name: "Daily budget", settings: { ...settings, dailyLossLimitUsd: 1.03 } });
  let market;
  let runner;
  let seed = bars.slice(0, 5);
  const opts = { root: researchDir, setupStore, marketFactory({ symbol, timeframe }) {
    const listeners = new Set();
    market = { symbol, timeframe, bars: seed, start() {}, stop() {}, async loadHistory() { return this.bars; },
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      emit(event, payload) { for (const fn of listeners) fn(event, payload); } };
    return market;
  } };
  async function emit(event, payload) {
    const stream = runner.streams.values().next().value;
    market.emit(event, payload);
    await stream.queue;
  }
  function snapshot(id) { return runner.researchStatus().runs.find((run) => run.id === id); }
  try {
    runner = new ResearchRunner(opts);
    await runner.setResearchContext({ active: true });
    const refs = [a, b].map(({ id, version }) => ({ id, version }));
    const { runs: [funded, capped] } = await runner.startPaperRuns({ setups: refs, startingBalance: 1.04 });
    let i = 5;
    for (; i < bars.length - 2 && !snapshot(funded.id).openBet; i++) await emit("bar_close", bars[i]);
    const order = snapshot(funded.id).openBet;
    assert.ok(order);
    assert.equal(order.roundOpenTs, bars[i].openTs);
    assert.equal(order.entryPrice, 0.5);
    assert.equal(order.sizeUsd, "1.00");
    assert.equal(order.feeUsd, "0.04", "2 shares * 0.07 * 0.5 * 0.5, rounded up to cents");
    assert.equal(snapshot(funded.id).balance, "0.00");
    assert.equal(snapshot(capped.id).openBet, null, "daily cap includes the fee");
    assert.equal(snapshot(capped.id).balance, "1.04");
    const close = order.strike + (order.side === "UP" ? -1 : 1);
    const exactRound = { ...bars[i], open: order.strike, close, high: Math.max(close, order.strike), low: Math.min(close, order.strike) };
    await emit("bar_close", bars[i + 1]);
    assert.equal(snapshot(funded.id).trades.length, 0, "later candle cannot settle the missed round");
    const before = runner.chartEntries("BTCUSDT", "15m").find((marker) => marker.runId === funded.id);
    assert.equal(before.status, "open");
    assert.equal(before.time, exactRound.openTs / 1000);
    await runner.stopPaperRun({ id: funded.id });
    await emit("history", { bars: [...bars.slice(0, i), exactRound, bars[i + 1]] });
    await emit("history", { bars: [exactRound, bars[i + 1]] });
    const after = snapshot(funded.id);
    assert.equal(after.running, false);
    assert.equal(after.openBet, null);
    assert.equal(after.trades.length, 1);
    assert.equal(after.trades[0].ts, exactRound.closeTs);
    assert.equal(after.trades[0].pnl, "-1.04");
    assert.equal(after.balance, "0.00");
    const marker = runner.chartEntries("BTCUSDT", "15m").find((row) => row.runId === funded.id);
    assert.equal(marker.id, before.id);
    assert.equal(marker.status, "loss");
    assert.equal(marker.setup, a.name);
    assert.equal(marker.version, 1);
    assert.equal(marker.pnl, "-1.04");
    assert.equal(snapshot(capped.id).running, true);
    assert.equal(snapshot(capped.id).trades.length, 0);
    runner.dispose();
    runner = new ResearchRunner(opts);
    assert.deepEqual(snapshot(funded.id), after);
    assert.deepEqual(runner.chartEntries("BTCUSDT", "15m").find((row) => row.runId === funded.id), marker);
    console.log("Parallel Paper recovers the exact missed candle once, updates chart and P&L, and retains the settled run on restart");
  } finally {
    runner?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
