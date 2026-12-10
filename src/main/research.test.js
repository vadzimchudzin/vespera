"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { normalizeSettings } = require("../shared/settings");
const { DEFAULTS } = require("./settingsStore");
const { SetupStore, settingsFromEngine } = require("./setupStore");
const { Risk } = require("./risk");
const { ResearchRunner } = require("./researchRunner");
const { INTERVAL_MS } = require("./markets");

const roots = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-research-"));
  roots.push(dir);
  return dir;
}

function fixtureBars() {
  const interval = INTERVAL_MS["1h"];
  const start = Date.UTC(2024, 0, 1);
  const closes = [10, 10, 10, 10, 10, 10, 9, 10, 10.5];
  return closes.map((close, index) => {
    const open = index === 6 ? 9.2 : index === 7 ? 9 : index ? closes[index - 1] : close;
    const low = index === 7 ? 8.9 : Math.min(open, close) - 0.1;
    const high = Math.max(open, close) + 0.1;
    const openTs = start + index * interval;
    return { openTs, closeTs: openTs + interval - 1, open, high, low, close, volume: 1, closed: true };
  });
}

function createSetup(setupStore, { baseUsd = "1.00", ...overrides } = {}) {
  const settings = normalizeSettings({
    ...DEFAULTS,
    symbol: "BTCUSDT",
    timeframe: "1h",
    fastPeriod: 2,
    slowPeriod: 5,
    baseUsd,
    maxSteps: 1,
    ...overrides,
  }, {}, { strict: false });
  const engineLike = {
    settings,
    strategyId: "sma200_20",
    risk: new Risk(settings),
    dailyLossLimit: () => settings.dailyLossLimitUsd,
  };
  return setupStore.saveSetup({ name: `Research ${baseUsd} ${JSON.stringify(overrides)}`, settings: settingsFromEngine(engineLike) });
}

class FakeMarket {
  constructor({ symbol, timeframe }) {
    this.symbol = symbol;
    this.timeframe = timeframe;
    this.bars = [];
    this.listeners = new Set();
    this.starts = 0;
    this.stops = 0;
  }

  on(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  async loadHistory() { return this.bars; }
  start() { this.starts += 1; }
  stop() { this.stops += 1; }
  emitBar(bar) {
    this.bars.push(bar);
    for (const callback of this.listeners) callback("bar_close", bar);
  }
}

function engineWith(market) {
  return {
    market,
    symbols: [],
    live: {
      marketBuy() { assert.fail("research must never submit live orders"); },
    },
  };
}

async function run() {
  const now = Date.UTC(2025, 0, 10);
  const bars = fixtureBars();
  const storeRoot = tempDir();
  const setupStore = new SetupStore(storeRoot);
  const one = createSetup(setupStore);
  const two = createSetup(setupStore, { baseUsd: "2.00" });

  const historical = new ResearchRunner({ root: path.join(storeRoot, "history"), setupStore, engine: engineWith(null), now: () => now });
  const first = await historical.runBacktest({ id: one.id, version: one.version, startingBalance: "1000.00", bars });
  const second = await historical.runBacktest({ id: one.id, version: one.version, startingBalance: "1000.00", bars });
  assert.equal(first.run.datasetHash, second.run.datasetHash, "identical candle input has a stable dataset hash");
  const withoutRunIds = (trades) => trades.map(({ clientOrderId, ...trade }) => trade);
  assert.deepEqual(withoutRunIds(first.run.trades), withoutRunIds(second.run.trades), "identical history and setup replay identically");
  assert.ok(first.run.trades.length > 0, "closed-bar fixture generates and settles a paper trade");
  assert.equal(first.run.trades[0].side, "UP");
  assert.equal(first.run.approximate, true, "assumed binary-market pricing is clearly marked approximate");
  const baseline = { id: one.id, version: one.version, startingBalance: "1000.00", bars };
  assert.equal(first.run.trades.length, 1);
  // Fast SMA at signal = (9 + 10)/2 = 9.5, slow SMA = 9.8.
  // Next close 10.5 beats strike 10. $1 buys 2 shares; fee $0.035 rounds
  // upward to $0.04, gross payout $2, profit $0.96.
  assert.deepEqual(first.run.trades.map((t) => [t.sizeUsd, t.entryPrice, t.feeUsd, t.strike, t.settleClose, t.pnl]),
    [["1.00", 0.5, "0.04", 10, 10.5, "0.96"]]);
  assert.equal(first.run.balance, "1000.96");
  const truncated = (await historical.runBacktest({ ...baseline, bars: bars.slice(0, 8) })).run;
  assert.equal(truncated.stats.count, 0);
  assert.equal(truncated.balance, "1000.00");
  assert.equal(truncated.openBet, null);
  const bounded = (await historical.runBacktest({ ...baseline, toTs: bars[8].openTs, sampleSize: 2 })).run;
  assert.equal(bounded.period.fromTs, bars[6].openTs);
  assert.equal(bounded.period.toTs, bars[7].closeTs);
  const boundedPrefix = (await historical.runBacktest({ ...baseline, bars: bars.slice(0, 8), toTs: bars[8].openTs, sampleSize: 2 })).run;
  assert.equal(bounded.datasetHash, boundedPrefix.datasetHash);
  await assert.rejects(historical.runBacktest({ ...baseline, bars: [] }), /research_no_data/);
  await assert.rejects(historical.runBacktest({ ...baseline, fromTs: bars[8].closeTs + 1 }), /research_no_data/);
  const oneBar = (await historical.runBacktest({ ...baseline, sampleSize: 1 })).run;
  assert.equal(oneBar.period.bars, 1);
  assert.equal(oneBar.stats.count, 0);
  const warmed = (await historical.runBacktest({ ...baseline, sampleSize: 2 })).run;
  assert.deepEqual(warmed.period, { fromTs: bars[7].openTs, toTs: bars[8].closeTs, bars: 2, warmupBars: 5, requestedBars: 2, missingBars: 0 });
  assert.equal(warmed.trades[0].pnl, "0.96", "prior candles warm the indicators but do not count against the measured sample");
  const gap = (await historical.runBacktest({ ...baseline, bars: [...bars.slice(0, 8), { ...bars[8], openTs: bars[8].openTs + INTERVAL_MS["1h"], closeTs: bars[8].closeTs + INTERVAL_MS["1h"] }] })).run;
  assert.equal(gap.stats.count, 0);
  assert.equal(gap.period.missingBars, 1);
  assert.equal(gap.balance, "1000.00");
  assert.equal(gap.openBet, null);
  const v2 = setupStore.saveSetup({ id: one.id, name: one.name, settings: { ...one.settings, baseUsd: "3.00" } });
  const secondVersion = (await historical.runBacktest({ ...baseline, version: v2.version })).run;
  assert.equal(secondVersion.trades[0].sizeUsd, "3.00");
  assert.equal(secondVersion.balance, "1002.89");
  assert.equal(first.run.trades[0].setup.fingerprint, one.fingerprint);
  assert.equal(secondVersion.trades[0].setup.fingerprint, v2.fingerprint);
  assert.notEqual(secondVersion.setup.fingerprint, first.run.setup.fingerprint);
  const losingBars = [...bars.slice(0, 8), { ...bars[8], close: 9.9, low: 9.8 }];
  const loss = (await historical.runBacktest({ ...baseline, bars: losingBars })).run;
  assert.equal(loss.trades[0].pnl, "-1.04");
  assert.equal(loss.balance, "998.96");
  assert.equal((await historical.runBacktest({ ...baseline, startingBalance: "1.03" })).run.stats.count, 0);
  for (const overrides of [
    { confirmCount: 1 }, { fullBodyOnS: true }, { minCrossTicks: 2000 }, { minOpeningAtr: 0.5 },
    { slowPeriod: 9 }, { maxEntryPrice: 0.49 },
    { dailyLossLimitUsd: 1.03 }, { maxSeriesLossUsd: 1.03 },
  ]) {
    const setup = createSetup(setupStore, overrides);
    const result = (await historical.runBacktest({ ...baseline, id: setup.id })).run;
    assert.equal(result.stats.count, 0, JSON.stringify(overrides));
  }
  const variedBodies = [[17,15], [10,15], [13,11], [12,10], [15,11], [12,16], [13,11], [12,14], [14,15]];
  const varied = bars.map((b, i) => {
    const [open, close] = variedBodies[i];
    return { ...b, open, close, high: Math.max(open, close) + 0.2, low: Math.min(open, close) - 0.2 };
  });
  const variedInput = { ...baseline, bars: varied, fromTs: bars[7].openTs };
  assert.equal((await historical.runBacktest(variedInput)).run.trades[0].pnl, "0.96");
  for (const overrides of [{ maType: "EMA" }, { fastPeriod: 4 }]) {
    const setup = createSetup(setupStore, overrides);
    assert.equal((await historical.runBacktest({ ...variedInput, id: setup.id })).run.stats.count, 0);
  }
  const rounds = [...losingBars, ...bars.map((b) => ({ ...b, openTs: b.openTs + 9 * INTERVAL_MS["1h"], closeTs: b.closeTs + 9 * INTERVAL_MS["1h"] }))];
  // Two identical pullbacks: first $1 loss; second $2 double, $2.08
  // recovery (1 + 1.04/0.965), $3 fixed, or $1.50 capped.
  for (const [overrides, stake, pnl, balance] of [
    [{ maxSteps: 2 }, "2.00", "1.93", "1000.89"],
    [{ maxSteps: 2, sizingMode: "recover" }, "2.08", "2.00", "1000.96"],
    [{ maxSteps: 2, sizingMode: "fixed", fixedStakes: [1, 3] }, "3.00", "2.89", "1001.85"],
    [{ maxSteps: 2, maxStakeUsd: 1.5 }, "1.50", "1.44", "1000.40"],
    [{ maxSteps: 2, dailyLossLimitUsd: 3.10 }, null, null, "998.96"],
    [{ maxSteps: 2, maxSeriesLossUsd: 3.10 }, null, null, "998.96"],
    [{ maxSteps: 1 }, null, null, "998.96"],
  ]) {
    const setup = overrides.maxSteps === 1 ? one : createSetup(setupStore, overrides);
    const result = (await historical.runBacktest({ ...baseline, id: setup.id, bars: rounds })).run;
    assert.equal(result.trades.length, stake ? 2 : 1, JSON.stringify(overrides));
    assert.equal(result.trades[1]?.sizeUsd ?? null, stake);
    assert.equal(result.trades[1]?.pnl ?? null, pnl);
    assert.equal(result.balance, balance);
  }
  const midnight = createSetup(setupStore, { maxSteps: 2, dailyLossLimitUsd: 2.10 });
  const midnightBars = rounds.map((b) => ({ ...b, openTs: b.openTs + 7 * INTERVAL_MS["1h"], closeTs: b.closeTs + 7 * INTERVAL_MS["1h"] }));
  const midnightResult = (await historical.runBacktest({ ...baseline, id: midnight.id, bars: midnightBars })).run;
  assert.equal(midnightResult.trades.length, 2, "the midnight next-round entry belongs to the new daily budget");
  assert.equal(midnightResult.trades[1].openedAtIso, "2024-01-02T00:00:00.000Z");
  assert.equal(midnightResult.balance, "1000.89");
  historical.dispose();

  const paperRoot = path.join(storeRoot, "paper");
  const feeds = [];
  const marketFactory = (options) => {
    const feed = new FakeMarket(options);
    feeds.push(feed);
    return feed;
  };
  let runner = new ResearchRunner({ root: paperRoot, setupStore, engine: engineWith(null), marketFactory, now: () => now });
  await runner.setResearchContext({ active: true });
  const started = await runner.startPaperRuns({
    setups: [{ id: one.id, version: 1 }, { id: two.id, version: 1 }],
    startingBalance: "1000.00",
  });
  assert.equal(feeds.length, 1, "same symbol/timeframe experiments share one feed");
  assert.equal(runner.researchStatus().streams.length, 1);
  assert.equal(started.runs.length, 2);

  const feed = feeds[0];
  for (const bar of bars.slice(0, 8)) {
    feed.emitBar(bar);
    await runner.streams.get("BTCUSDT:1h").queue;
  }
  const open = runner.researchStatus().runs;
  assert.deepEqual(open.map((item) => item.openBet?.sizeUsd), ["1.00", "2.00"], "each experiment keeps its own risk and open position");
  await runner.stopPaperRun({ id: started.runs[0].id });
  runner.dispose();

  runner = new ResearchRunner({ root: paperRoot, setupStore, engine: engineWith(null), marketFactory, now: () => now });
  assert.equal(runner.researchStatus().runs.length, 2, "paper books restore without starting a live venue");
  assert.ok(runner.researchStatus().runs.every((item) => item.openBet), "unsettled paper positions survive a restart");
  await runner.setResearchContext({ active: true });
  const settlementFeed = feeds.at(-1);
  settlementFeed.emitBar(bars[8]);
  await runner.streams.get("BTCUSDT:1h").queue;

  const settled = runner.researchStatus().runs;
  assert.ok(settled.every((item) => item.trades.length === 1), "restored books persist their settlement trade");
  assert.ok(settled.every((item) => item.openBet === null));
  assert.notEqual(settled[0].trades[0].sizeUsd, settled[1].trades[0].sizeUsd, "settlement does not mix experiment balances");
  assert.deepEqual(settled.map((item) => item.balance), ["1000.96", "1001.93"]);
  runner.dispose();

  const day = runner.researchReport({ period: "day" });
  assert.equal(day.runs.length, 2);
  assert.equal(day.runs[0].fromTs, Date.UTC(2025, 0, 10), "report day boundaries use the injected UTC clock");
  assert.equal(day.runs[0].toTs, now);
  console.log("Research replay and paper isolation tests ok");
}

run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});
