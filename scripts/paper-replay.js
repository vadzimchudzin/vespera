"use strict";

// Offline BTCUSDT 5m replay. Pass consecutive Binance spot kline CSVs (microseconds),
// first file for warmup. No saved account, exchange connection or wall-clock waits.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { Engine } = require("../src/main/engine");

function load(file) {
  return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => {
    const [start, open, high, low, close, , end] = line.split(",").map(Number);
    const openTs = start / 1000, closeTs = Math.floor(end / 1000);
    assert.ok([open, high, low, close].every(n => Number.isFinite(n) && n > 0));
    assert.equal(openTs % 300000, 0);
    assert.equal(closeTs - openTs, 299999);
    return { openTs, closeTs, open, high, low, close };
  });
}

async function run([warmup, ...files]) {
  assert.ok(warmup && files.length, "Usage: node scripts/paper-replay.js warmup.csv day1.csv [day2.csv ...]");
  const bars = load(warmup);
  assert.ok(bars.length >= 200);
  const data = files.flatMap(load);
  const all = bars.concat(data);
  for (let i = 1; i < all.length; i++) assert.equal(all[i].openTs - all[i - 1].openTs, 300000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-paper-"));
  const engine = new Engine({ userDataDir: dir, settings: {
    mode: "paper", symbol: "BTCUSDT", timeframe: "5m", strategyId: "sma200_20",
    paperBalance: process.env.REPLAY_BALANCE || "1000.00", sizingMode: "double", baseUsd: "5.00", maxSteps: 8,
  }, market: { bars, on() {}, stop() {} }, live: {} });
  try {
    assert.equal(engine.mode, "paper");
    assert.equal((await engine.start()).ok, true);
    console.log("round_utc,side,step,stake_usd,entry,fee_usd,outcome,result,pnl_usd,balance_usd,next_step");
    let step = 1, processed = 0;
    engine.on(({ type, payload: bet, state }) => {
      if (type === "order") {
        assert.equal(bet.quoteSource, "assumed_0.50");
        assert.equal(Number(bet.sizeUsd), 5 * 2 ** (step - 1));
      }
      if (type !== "settled") return;
      const next = bet.status === "win" ? 1 : Math.min(step + 1, 8);
      assert.equal(state.risk.step, next);
      assert.equal(state.risk.halted, step === 8 && bet.status === "loss");
      console.log([new Date(bet.roundOpenTs).toISOString(), bet.side, step, bet.sizeUsd, bet.entryPrice,
        bet.feeUsd, bet.outcome, bet.status, bet.pnl, bet.balanceAfter, state.risk.halted ? "halt" : next].join(","));
      step = next;
    });
    for (const bar of data) {
      if (!engine.running) break;
      await engine.onBarClose(bar);
      processed++;
    }
    const { stats, paper, status, pauseReason } = engine.snapshot();
    const rejected = engine.journal.entries.filter(row => row.type === "order_error").length;
    console.error(JSON.stringify({ processed, rejected, stats, balance: paper.balance, open: !!paper.openBet, status, pauseReason }));
    engine.stop();
  } finally {
    engine.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
