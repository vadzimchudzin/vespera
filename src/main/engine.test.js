"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { evaluateBar, sma } = require("./strategy");
const { Engine } = require("./engine");
const { MarketData } = require("./marketData");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function equal(actual, expected, msg) {
  assert(actual === expected, msg || `${actual} !== ${expected}`);
}

function stubLive() {
  return {
    async ping() {
      return { ok: false, venue: "polymarket", message: "offline_test", trading: false };
    },
    async getBalance() {
      return null;
    },
    async marketBuy() {
      const err = new Error("auto_not_wired");
      err.code = "auto_not_wired";
      throw err;
    },
    configure() {
      return this;
    },
  };
}

function bar(open, high, low, close, extra = {}) {
  return { open, high, low, close, volume: 1, closed: true, ...extra };
}

function makeTrendBars({ n = 220, close = 110, trend = 0.05 }) {
  const bars = [];
  let c = close;
  for (let i = 0; i < n; i += 1) {
    c += trend;
    const openTs = i * 900_000;
    bars.push(
      bar(c, c + 1, c - 1, c, {
        openTs,
        closeTs: openTs + 899_999,
      })
    );
  }
  return bars;
}

function paintLong(bars, index) {
  if (!bars[index] || !bars[index - 1]) return;
  const ma20Prev = sma(
    bars.map((b) => b.close),
    20,
    index - 1
  );
  const prevTs = bars[index - 1].openTs;
  bars[index - 1] = bar(ma20Prev - 1, ma20Prev - 0.4, ma20Prev - 2, ma20Prev - 1.2, {
    openTs: prevTs,
    closeTs: prevTs + 899_999,
  });
  const ma20 = sma(
    bars.map((b) => b.close),
    20,
    index
  );
  const openTs = bars[index].openTs;
  bars[index] = bar(ma20 - 2, ma20 + 3, ma20 - 4, ma20 + 2, {
    openTs,
    closeTs: openTs + 899_999,
  });
}

function paintShort(bars, index) {
  if (!bars[index] || !bars[index - 1]) return;
  const ma20Prev = sma(
    bars.map((b) => b.close),
    20,
    index - 1
  );
  const prevTs = bars[index - 1].openTs;
  bars[index - 1] = bar(ma20Prev + 1.2, ma20Prev + 2, ma20Prev + 0.4, ma20Prev + 1, {
    openTs: prevTs,
    closeTs: prevTs + 899_999,
  });
  const ma20 = sma(
    bars.map((b) => b.close),
    20,
    index
  );
  const openTs = bars[index].openTs;
  bars[index] = bar(ma20 + 2, ma20 + 4, ma20 - 3, ma20 - 2, {
    openTs,
    closeTs: openTs + 899_999,
  });
}

function paintSkip(bars, index) {
  const c = bars[index - 1].close;
  const openTs = bars[index].openTs;
  bars[index] = bar(c, c + 0.2, c - 0.2, c + 0.1, {
    openTs,
    closeTs: openTs + 899_999,
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vespera-paper-"));
}

function fakeMarket(bars) {
  return {
    bars,
    timer: null,
    listeners: new Set(),
    on(fn) {
      this.listeners.add(fn);
    },
    start() {
      this.timer = 1;
    },
    stop() {
      this.timer = null;
    },
  };
}

async function next(engine, bars, index) {
  await engine.onBarClose(bars[index]);
}

async function run() {
  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 222, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    engine.market.bars = bars.slice(0, 219);
    await engine.start();
    assert(engine.status === "watching", `start watching got ${engine.status}`);
    assert(engine.lastHandledOpenTs === bars[218].openTs, "must ignore already-closed last bar");

    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    assert(engine.paper.openBet, "paper bet after long");
    assert(engine.paper.openBet.side === "UP", "UP");
    assert(engine.paper.openBet.sizeUsd === "1.00", "base size");
    assert(engine.status === "waiting_settlement", "waiting");
    // offline: even odds, fee 2 × 0.07 × 0.25 = $0.035 → $0.04
    assert(engine.paper.balance.toFixed(2) === "998.96", `stake+fee deducted ${engine.paper.balance.toFixed(2)}`);

    engine.stop();
    assert(engine.running === false, "stopped running");
    assert(engine.paper.openBet, "stop keeps open bet");
    assert(engine.status === "waiting_settlement", "stop does not kill round");
    assert(engine.market.timer === 1, "chart keeps streaming after stop");

    engine.market.bars = bars.slice(0, 221);
    bars[220] = bar(bars[219].close, bars[219].close + 5, bars[219].close - 1, bars[219].close + 4, {
      openTs: bars[220].openTs,
      closeTs: bars[220].closeTs,
    });
    await next(engine, bars, 220);
    assert(!engine.paper.openBet, "settled after stop");
    assert(engine.paper.history[0].status === "win", "win");
    assert(engine.paper.balance.toFixed(2) === "1000.96", `balance ${engine.paper.balance.toFixed(2)}`);
    assert(engine.risk.step === 1, "win resets step");
    assert(engine.status === "stopped", "idle after settle while stopped");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 240, close: 110, trend: 0.05 });
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.start();
    const sizes = [];
    for (let k = 0; k < 6; k += 1) {
      const sig = 219 + k * 2;
      const settle = sig + 1;
      paintLong(bars, sig);
      engine.market.bars = bars.slice(0, sig + 1);
      await next(engine, bars, sig);
      assert(engine.paper.openBet, `bet ${k + 1}`);
      sizes.push(engine.paper.openBet.sizeUsd);
      bars[settle] = bar(
        bars[sig].close,
        bars[sig].close + 1,
        bars[sig].close - 5,
        bars[sig].close - 3,
        { openTs: bars[settle].openTs, closeTs: bars[settle].closeTs }
      );
      engine.market.bars = bars.slice(0, settle + 1);
      await next(engine, bars, settle);
      assert(engine.paper.history[0].status === "loss", `loss ${k + 1}`);
    }
    assert(sizes.join(",") === "1.00,2.00,4.00,8.00,16.00,32.00", `sizes ${sizes}`);
    assert(engine.risk.halted === true, "halt after 6");
    assert(engine.risk.canOpen() === false, "no 7th");
    assert(engine.status === "halt", "status halt");

    engine.running = true;
    engine.market.bars = bars;
    const before = engine.journal.entries.filter((e) => e.type === "order_sent").length;
    await engine.start();
    assert(engine.status === "halt", "start while halt does nothing");
    assert(engine.running === false, "start refused");

    engine.confirmLot("1.00");
    assert(engine.risk.halted === false, "lot clears halt");
    await engine.start();
    assert(engine.running === true, "start after lot");
    assert(engine.risk.step === 1, "series reset");
    assert(engine.journal.entries.filter((e) => e.type === "order_sent").length === before, "no extra order on resume");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 222, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    paintSkip(bars, 220);
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.start();
    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    const step = engine.risk.step;
    engine.market.bars = bars.slice(0, 221);
    await next(engine, bars, 220);
    assert(engine.paper.history[0].status === "win" || engine.paper.openBet, "settled or still open");
    if (!engine.paper.openBet) {
      paintSkip(bars, 221);
      engine.market.bars = bars.slice(0, 222);
      const stepAfterWin = engine.risk.step;
      await next(engine, bars, 221);
      assert(engine.risk.step === stepAfterWin, "skip does not change step");
      assert(!engine.paper.openBet, "skip does not open");
    }
    assert(step === 1, "started at 1");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 221, close: 80, trend: -0.05 });
    paintShort(bars, 219);
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.start();
    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    assert(engine.paper.openBet.side === "DOWN", "short");
    engine.market.bars = bars.slice(0, 221);
    await next(engine, bars, 219);
    assert(engine.paper.openBet, "duplicate close ignored");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 221, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.start();
    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    await engine.setMode("auto");
    assert(engine.mode === "paper", "cannot switch mode with open bet");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 221, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    const first = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    await first.start();
    first.market.bars = bars.slice(0, 220);
    await next(first, bars, 219);
    const restored = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 220)),
    });
    assert(restored.paper.openBet, "restore open paper bet");
    assert(restored.paper.openBet.sizeUsd === "1.00", "stake remembered");
    restored.running = false;
    restored.market.bars = bars.slice(0, 221);
    bars[220] = bar(bars[219].close, bars[219].close + 3, bars[219].close - 1, bars[219].close + 2, {
      openTs: bars[220].openTs,
      closeTs: bars[220].closeTs,
    });
    await next(restored, bars, 220);
    assert(restored.paper.history[0].status === "win", "restored bet settles");
  }

  {
    const klinesA = [];
    const klinesB = [];
    for (let i = 0; i < 10; i += 1) {
      const open = i * 900_000;
      const row = [open, "1", "1", "1", "1", "1", open + 899999];
      klinesA.push(row);
      klinesB.push(row);
    }
    klinesB.push([10 * 900_000, "1", "1", "1", "1", "1", 10 * 900_000 + 899999]);
    klinesB.push([11 * 900_000, "1", "1", "1", "1", "1", 11 * 900_000 + 899999]);
    let n = 0;
    const md = new MarketData({
      fetchJson: async () => {
        n += 1;
        return n === 1 ? klinesA : klinesB;
      },
    });
    const closed = [];
    md.on((event, payload) => {
      if (event === "bar_close") closed.push(payload.openTs);
    });
    await md.loadHistory(20, { emitHistory: true });
    md._busy = false;
    const prevLast = md.bars[md.bars.length - 1];
    const prevTs = prevLast.openTs;
    await md.loadHistory(20, { emitHistory: false });
    for (const b of md.bars) {
      if (b.openTs > prevTs) md.emit("bar_close", b);
    }
    assert(closed.length === 2, `missed bars emitted ${closed.length}`);
  }

  {
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    const ev = evaluateBar(bars, 219);
    assert(ev.signal === "UP", ev.reason);
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 221, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    assert(engine.strategyId === "sma200_20", "default SMA200/20");
    assert(engine.strategy().name === "SMA200/20", "display name");
    assert(engine.snapshot().strategies.some((s) => s.id === "sma200_20"), "listed");
    const same = engine.setStrategy("sma200_20");
    assert(same.ok === true, "reselect ok");
    await engine.start();
    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    const blocked = engine.setStrategy("sma200_20");
    assert(blocked.ok === true, "same id while open is ok");
    const chartEntries = engine.snapshot().paperChartEntries;
    assert(chartEntries.length === 1 && chartEntries[0].side === "UP", "only confirmed Paper trade produces an entry");
    assert(chartEntries[0].entryMs === engine.paper.openBet.placedAt, "chart entry uses actual fill time");
    assert(chartEntries[0].status === "open" && chartEntries[0].run.running && chartEntries[0].run.pnl === "0.00", "open trade is not booked as profit or loss");
    await next(engine, bars, 219);
    assert(engine.snapshot().paperChartEntries.length === 1, "duplicate candle does not duplicate Paper entry");
    engine.stop();
    const restored = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars),
    });
    assert(engine.snapshot().paperChartEntries[0].id === chartEntries[0].id, "idle chart retains actual entry history");
    assert(restored.snapshot().paperChartEntries[0].id === chartEntries[0].id, "confirmed entry is restored from journal");
    assert(restored._paperChartEntries("ETHUSDT", "15m").length === 0, "no cross-pair entry");
    assert(restored._paperChartEntries("BTCUSDT", "1m").length === 0, "no cross-timeframe entry");
    assert(restored.snapshot().paperChartEntries[0].run.endedAt >= chartEntries[0].run.startedAt, "known stop time survives restart");
    await next(restored, bars, 220);
    const entry = restored.snapshot().paperChartEntries[0];
    assert(entry.id === chartEntries[0].id && ["win", "loss"].includes(entry.status), "settlement updates the same entry");
    assert(entry.pnl === entry.run.pnl, "settled run net P&L includes the actual first trade and fee");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 222, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m", minCrossTicks: 0 },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 220)),
    });
    engine.tickSize = 0.01;
    engine.market.bars = bars.slice(0, 220);
    engine._replayMarkers(true);
    const before = engine.snapshot().markers.length;
    assert(before > 0, "markers at 0 ticks");
    await engine.applySettings({ minCrossTicks: 2000 });
    assert(engine.snapshot().markers.length === 0, "min-cross slider must drop arrows");
    await engine.applySettings({ minCrossTicks: 0 });
    assert(engine.snapshot().markers.length === before, "0 ticks restores arrows");
    await engine.applySettings({ confirmCount: 8 });
    assert(engine.snapshot().markers.length === 0, "high confirms must drop arrows");
    await engine.applySettings({ confirmCount: 0 });
    assert(engine.snapshot().markers.length === before, "confirm 0 restores arrows");
    await engine.applySettings({ fastPeriod: 10, slowPeriod: 50 });
    assert(engine.snapshot().settings.fastPeriod === 10, "fast SMA saved");
    assert(engine.snapshot().settings.slowPeriod === 50, "slow SMA saved");
    await engine.applySettings({ fastPeriod: 20, slowPeriod: 200 });
    assert(engine.snapshot().markers.length === before, "default SMA periods restore arrows");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.setMode("auto");
    assert(engine.mode === "auto", "auto selected");
    assert(engine.liveBalance.ok === false, "live balance missing");
    assert(engine.liveBalance.value === "0.00", "zeros when unavailable");
    assert(engine.liveBalance.pulsing === true, "pulse zeros");
    await engine.setMode("paper");
    assert(engine.liveBalance.source === "paper", "paper balance restored");
  }

  {
    const md = new MarketData({
      refreshMs: 250,
      fetchJson: async () => [[0, "1", "1", "1", "1", "1", 1]],
    });
    let ticks = 0;
    md.on((event) => {
      if (event === "tick") ticks += 1;
    });
    md._applyTrade(100, 1_000);
    md._applyTrade(101, 1_010);
    assert(ticks === 1, `throttled ticks ${ticks}`);
    md._lastTickEmit = 0;
    md._applyTrade(102, 1_020);
    assert(ticks === 2, "force gap allows next tick");
    assert(md.forming.close === 102, "forming follows last trade");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 222, close: 110, trend: 0.05 });
    paintLong(bars, 219);
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    const notes = [];
    engine.on((evt) => {
      if (evt.type === "notify") notes.push(evt.payload);
    });
    await engine.start();
    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    assert(engine.paper.openBet, "TZ: bet opens on closed S");
    assert(engine.paper.openBet.side === "UP", "UP");
    assert(Number(engine.paper.openBet.roundOpenTs) > bars[219].closeTs, "bet is on S+1");
    assert(notes.some((n) => n.kind === "setup"), "setup notify");
    engine.market.bars = bars.slice(0, 221);
    bars[220] = bar(bars[219].close, bars[219].close + 5, bars[219].close - 1, bars[219].close + 4, {
      openTs: bars[220].openTs,
      closeTs: bars[220].closeTs,
    });
    await next(engine, bars, 220);
    assert(!engine.paper.openBet, "TZ: settles on S+1 close");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 230, close: 110, trend: 0.05 });
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 2, timeframe: "15m" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.applySettings({ maxSteps: 2 });
    await engine.start();
    assert(engine.risk.maxSteps === 2, "maxSteps 2");
    for (let k = 0; k < 2; k += 1) {
      const sig = 219 + k * 2;
      const settle = sig + 1;
      paintLong(bars, sig);
      engine.market.bars = bars.slice(0, sig + 1);
      await next(engine, bars, sig);
      assert(engine.paper.openBet, `bet ${k + 1} of 2`);
      bars[settle] = bar(
        bars[sig].close,
        bars[sig].close + 1,
        bars[sig].close - 5,
        bars[sig].close - 3,
        { openTs: bars[settle].openTs, closeTs: bars[settle].closeTs }
      );
      engine.market.bars = bars.slice(0, settle + 1);
      await next(engine, bars, settle);
    }
    assert(engine.risk.halted === true, "halt after 2");
    assert(engine.status === "halt", "status halt at 2");
  }

  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m", paperBalance: "1000.00" },
      live: stubLive(),
      market: fakeMarket(bars.slice(0, 219)),
    });
    engine.paper.balance = require("./money").Decimal("800.00");
    const snap = engine.resetPaper("1000.00");
    assert(snap.paper.balance === "1000.00", "paper reset");
    assert(engine.risk.step === 1, "series reset");
    engine.notificationsEnabled = false;
    const notes = [];
    engine.on((evt) => {
      if (evt.type === "notify") notes.push(evt.payload);
    });
    engine.notify("setup", "x", "y");
    assert(notes.length === 0, "notify toggle off");
    engine.notificationsEnabled = true;
    engine.notify("setup", "x", "y");
    assert(notes.length === 1, "notify toggle on");
  }

  {
    // Real live settlement waits for Polymarket and books its authoritative outcome.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsp-reconcile-"));
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    const live = { ...stubLive(), async resolvedOutcome() { return { resolved: true, outcome: "DOWN" }; } };
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "auto", baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live,
      market: fakeMarket(bars.slice(0, 219)),
    });
    engine.mode = "auto";
    engine.liveBet = {
      clientOrderId: "live-reconcile-1",
      side: "UP",
      sizeUsd: "10.00",
      payout: 2,
      feeUsd: "0.35",
      strike: 100,
      slug: "btc-updown-15m-1",
      roundCloseTs: 2,
      placedAt: Date.now(),
    };
    const provisional = engine._settleLive({ close: 100, closeTs: 2 });
    if (engine._finalReconcileTimer) clearTimeout(engine._finalReconcileTimer);
    engine._finalReconcileTimer = null;
    assert(provisional.type === "settlement_provisional", "Binance close remains provisional");
    assert(engine.risk.step === 1, "provisional close does not advance series risk");
    assert(!engine.journal.restoreEntries.some((entry) => entry.type === "settled"), "no provisional settlement is booked");
    const logs = [];
    engine.on((evt) => {
      if (evt.type === "log") logs.push(evt.payload.message);
    });
    const result = await engine.reconcileFinalSettlement({ attempts: 1, delayMs: 0 });
    assert(result.settled.outcome === "DOWN" && result.settled.status === "loss", "Polymarket corrects a flat Binance close");
    assert(result.settled.pnl === "-10.35", `final loss includes the taker fee, got ${result.settled.pnl}`);
    assert(result.settled.settlementSource === "polymarket", "authoritative source is retained");
    assert(logs.every((message) => !message.startsWith("settle_mismatch")), "correction is booked, not left as a warning");
  }

  {
    // Auto only trades pairs/timeframes that have a Polymarket round.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsp-auto-market-"));
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    const market = { ...fakeMarket(bars.slice(0, 219)), configured: [], async configure(p) { this.configured.push(p); } };
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "paper", symbol: "ADAUSDT", timeframe: "1h", baseUsd: "1.00", maxSteps: 6 },
      live: stubLive(),
      market,
    });
    await engine.setMode("auto");
    assert(engine.settings.symbol === "BTCUSDT" && engine.settings.timeframe === "15m", "auto moves onto a Polymarket round");
    await engine.applySettings({ symbol: "PEPEUSDT", timeframe: "4h" });
    assert(engine.settings.symbol === "BTCUSDT" && engine.settings.timeframe === "15m", "auto refuses pairs without a round");
    await engine.applySettings({ symbol: "ETHUSDT", timeframe: "5m" });
    assert(engine.settings.symbol === "ETHUSDT" && engine.settings.timeframe === "5m", "supported picks go through");
    const snap = engine.snapshot();
    assert(snap.polymarketTimeframes.join() === "5m,15m,1h,4h", "UI learns verified timeframes for ETH");
    await engine.applySettings({ symbol: "DOGEUSDT", timeframe: "15m" });
    assert(engine.snapshot().polymarketTimeframes.join() === "5m,15m", "unverified hourly pairs retain short-round choices");
    await engine.applySettings({ timeframe: "1h" });
    assert(engine.settings.timeframe === "15m", "DOGE cannot silently use BTC hourly capability");
    assert(snap.symbols.find((x) => x.id === "BTCUSDT").polymarket === true, "BTC flagged");
    assert(snap.symbols.find((x) => x.id === "PEPEUSDT").polymarket === false, "PEPE not flagged");
    await engine.setMode("paper");
    await engine.applySettings({ symbol: "PEPEUSDT", timeframe: "4h" });
    assert(engine.settings.symbol === "PEPEUSDT", "paper keeps the full list");

    const boot = new Engine({
      userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), "vsp-auto-boot-")),
      settings: { mode: "auto", symbol: "PEPEUSDT", timeframe: "1d" },
      live: stubLive(),
      market: fakeMarket([]),
    });
    assert(boot.settings.symbol === "BTCUSDT" && boot.settings.timeframe === "15m", "a saved auto config is fitted at boot");
  }

  {
    // A restart mid-round restores the paper bet with its fee and shares, and the balance after the stake.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsp-restore-"));
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    const first = new Engine({ userDataDir: dir, settings: { mode: "paper" }, live: stubLive(), market: fakeMarket(bars) });
    const order = await first.paper.marketBuy({
      side: "UP",
      sizeUsd: "10.00",
      clientOrderId: "r1",
      round: { strike: 100, openTs: 1, closeTs: 2 },
      price: 0.5,
    });
    first.journal.write({ type: "order_sent", ...order });
    const again = new Engine({ userDataDir: dir, settings: { mode: "paper" }, live: stubLive(), market: fakeMarket(bars) });
    assert(again.paper.balance.toFixed(2) === "989.65", `restored balance after stake + fee, got ${again.paper.balance.toFixed(2)}`);
    const settled = again.paper.settle({ close: 101, closeTs: 2 });
    assert(settled.pnl === "9.65", `restored bet settles with its fee, got ${settled.pnl}`);
    assert(settled.balanceAfter === "1009.65", settled.balanceAfter);
  }

  {
    // An unsettled live bet survives a restart.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsp-restore-live-"));
    const first = new Engine({ userDataDir: dir, settings: { mode: "auto" }, live: stubLive(), market: fakeMarket([]) });
    first.journal.write({ type: "order_sent", mode: "auto", side: "DOWN", sizeUsd: "5.00", shares: 9.8, feeUsd: "0.17", slug: "s", strike: 1, roundCloseTs: 2 });
    const again = new Engine({ userDataDir: dir, settings: { mode: "auto" }, live: stubLive(), market: fakeMarket([]) });
    assert(again.liveBet && again.liveBet.side === "DOWN" && again.liveBet.shares === 9.8, "live bet restored");
  }

  {
    // Entry-price filter and price-aware recovery sizing on a real signal.
    const mk = (settings, price) => {
      const bars = makeTrendBars({ n: 222, close: 110, trend: 0.05 });
      paintLong(bars, 219);
      const live = {
        ...stubLive(),
        async getQuote() {
          return { ok: true, side: "UP", price, payout: 1 / price, feeRate: 0.07, feeExponent: 1, minOrderSize: 5 };
        },
      };
      const engine = new Engine({
        userDataDir: tmpDir(),
        settings: { mode: "paper", baseUsd: "1.00", maxSteps: 6, timeframe: "15m", ...settings },
        live,
        market: fakeMarket(bars.slice(0, 219)),
      });
      return { engine, bars };
    };

    let t = mk({ maxEntryPrice: 0.6 }, 0.72);
    await t.engine.start();
    t.engine.market.bars = t.bars.slice(0, 220);
    await next(t.engine, t.bars, 219);
    assert(!t.engine.paper.openBet, "ask 0.72 above the 0.60 limit is skipped");
    assert(t.engine.journal.entries.some((e) => e.reason === "price_above_max"), "skip is journaled");
    assert(t.engine.risk.step === 1, "a price skip does not touch the series");

    t = mk({ maxEntryPrice: 0.8 }, 0.72);
    await t.engine.start();
    t.engine.market.bars = t.bars.slice(0, 220);
    await next(t.engine, t.bars, 219);
    assert(t.engine.paper.openBet, "ask under the limit trades");

    t = mk({ sizingMode: "recover" }, 0.6);
    t.engine.risk.onLoss(1.03); // one lost $1 bet at 0.50
    await t.engine.start();
    t.engine.market.bars = t.bars.slice(0, 220);
    await next(t.engine, t.bars, 219);
    const bet = t.engine.paper.openBet;
    const expected = t.engine.risk.size(0.6, { rate: 0.07, exponent: 1 }).toFixed(2);
    assert(bet && bet.sizeUsd === expected, `recover stake uses the live price, ${bet && bet.sizeUsd} vs ${expected}`);
    assert(Number(bet.sizeUsd) > 2.5, "recovering at 0.60 needs more than ×2");
    const snap = t.engine.snapshot();
    assert(snap.plan && snap.plan.steps.length === 6, "plan is exposed");
    assert(snap.stats && snap.stats.book === "paper", "stats are exposed");
  }

  {
    // The pair / timeframe cannot move under an open bet.
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    const market = { ...fakeMarket(bars.slice(0, 219)), configured: 0, async configure() { this.configured += 1; } };
    const engine = new Engine({ userDataDir: tmpDir(), settings: { mode: "paper", symbol: "BTCUSDT", timeframe: "15m" }, live: stubLive(), market });
    await engine.paper.marketBuy({ side: "UP", sizeUsd: "1.00", clientOrderId: "x", round: { strike: 100, openTs: 1, closeTs: 2 } });
    let locked = false;
    try {
      await engine.applySettings({ symbol: "ETHUSDT", timeframe: "5m", confirmCount: 2 });
    } catch (err) {
      locked = err.code === "settings_locked";
    }
    assert(locked, "an active-position settings patch is rejected atomically");
    assert(engine.settings.symbol === "BTCUSDT" && engine.settings.timeframe === "15m", "market locked while a bet is open");
    assert(market.configured === 0, "the feed was not switched");
    assert(engine.settings.confirmCount === 0, "a rejected save applies no partial settings");
    engine.paper.settle({ close: 101, closeTs: 2 });
    await engine.applySettings({ symbol: "ETHUSDT" });
    assert(engine.settings.symbol === "ETHUSDT" && market.configured === 1, "unlocked after settlement");
  }

  {
    // The wallet balance of Auto is never the virtual one. After a restart the engine used to put the restored paper book
    // into the wallet figure — the customer saw the demo $1005.13 while the wallet held less — and nothing read the wallet
    // until the first settlement.
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 220, close: 110, trend: 0.05 });
    const earlier = new Engine({ userDataDir: dir, settings: { mode: "paper" }, live: stubLive(), market: fakeMarket(bars.slice(0, 219)) });
    earlier.resetPaper("1005.13");
    earlier.dispose();

    const calls = { ping: 0, balance: 0 };
    let wallet = "85.56";
    let hold = null;
    const live = {
      ...stubLive(),
      async ping() { calls.ping += 1; return { ok: true, message: "reachable" }; },
      async getBalance() {
        calls.balance += 1;
        if (hold) await hold;
        return wallet;
      },
    };
    const engine = new Engine({ userDataDir: dir, settings: { mode: "auto", dryRun: false }, live, market: fakeMarket(bars.slice(0, 219)) });
    assert(engine.snapshot().paper.balance === "1005.13", "the virtual book was restored");
    assert(engine.mode === "auto" && engine.liveBalance.source === "live", "a restarted Auto engine does not start from the paper figure");
    assert(engine.liveBalance.ok === false && engine.liveBalance.reason === "checking" && engine.liveBalance.value !== "1005.13",
      "the wallet is 'checking' until it has been read");
    assert(calls.balance === 0 && calls.ping === 0, "constructing the engine reads nothing");

    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      engine.touchLiveBalance();
      await engine._liveBalanceBusy;
      assert(engine.liveBalance.ok && engine.liveBalance.value === "85.56" && engine.liveBalance.source === "live", "the first look reads the wallet");
      assert(engine.liveBalance.at === now, "the reading is dated");
      assert(calls.balance === 1 && calls.ping === 0, "a background reading asks for the balance only, no full ping");
      assert(engine.snapshot().liveBalance.value === "85.56" && engine.snapshot().paper.balance === "1005.13", "both books stay apart in the snapshot");

      engine.touchLiveBalance();
      assert(!engine._liveBalanceBusy && calls.balance === 1, "a fresh reading is not asked for again");

      now += 31_000;
      wallet = "80.00";
      engine.touchLiveBalance();
      engine.touchLiveBalance();
      await engine._liveBalanceBusy;
      assert(calls.balance === 2 && engine.liveBalance.value === "80.00", "an old reading is renewed, once, however many people look");

      now += 31_000;
      wallet = null;
      engine.touchLiveBalance();
      await engine._liveBalanceBusy;
      assert(engine.liveBalance.ok === true && engine.liveBalance.stale === true && engine.liveBalance.value === "80.00" && engine.liveBalance.reason === "no_balance",
        "a failed reading keeps the last real figure, marked stale — it never turns into zeros or the paper book");
      const failedAt = calls.balance;
      now += 5_000;
      engine.touchLiveBalance();
      assert(calls.balance === failedAt, "no retry before the pause");
      now += 6_000;
      wallet = "79.90";
      engine.touchLiveBalance();
      await engine._liveBalanceBusy;
      assert(calls.balance === failedAt + 1 && engine.liveBalance.value === "79.90" && engine.liveBalance.stale === undefined, "the next answer clears the stale mark");

      // a reading that is still on its way when the account changes is not for the new account
      now += 31_000;
      let release;
      hold = new Promise((resolve) => { release = resolve; });
      wallet = "10.00";
      engine.touchLiveBalance();
      await engine.applySettings({ walletAddress: `0x${"ab".repeat(20)}` });
      assert(engine.liveBalance.ok === false && engine.liveBalance.reason === "checking", "a new wallet starts again from 'checking'");
      hold = null;
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert(engine.liveBalance.ok === false, "the late answer for the old account is dropped");
      wallet = "20.00";
      engine.touchLiveBalance();
      await engine._liveBalanceBusy;
      assert(engine.liveBalance.value === "20.00", "the new account is read on the next look");

      // a reading that is still on its way when Paper is chosen does not come back as the wallet
      now += 31_000;
      hold = new Promise((resolve) => { release = resolve; });
      engine.touchLiveBalance();
      await engine.setMode("paper");
      assert(engine.liveBalance.source === "paper" && engine.liveBalance.value === "1005.13", "Paper shows the virtual book");
      hold = null;
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert(engine.liveBalance.source === "paper", "a late wallet answer does not replace the paper figure");
      const before = calls.balance;
      engine.touchLiveBalance();
      assert(!engine._liveBalanceBusy && calls.balance === before, "Paper never reads the wallet");

      // back in Auto: the explicit switch reads the wallet with a full ping, as before
      wallet = "30.00";
      await engine.setMode("auto");
      assert(calls.ping === 1 && engine.liveBalance.value === "30.00" && engine.liveBalance.source === "live", "choosing Auto reads the wallet");
    } finally {
      Date.now = realNow;
    }
    engine.dispose();
  }

  {
    // Choosing Auto while the wallet is still being read: no paper figure in between.
    let unblock;
    const slow = { ...stubLive(), async ping() { await new Promise((resolve) => { unblock = resolve; }); return { ok: true }; }, async getBalance() { return "12.34"; } };
    const engine = new Engine({ userDataDir: tmpDir(), settings: { mode: "paper", paperBalance: "1005.13" }, live: slow, market: fakeMarket([]) });
    assert(engine.liveBalance.source === "paper" && engine.liveBalance.value === "1005.13", "Paper: the virtual book");
    const switching = engine.setMode("auto");
    assert(engine.liveBalance.source === "live" && engine.liveBalance.ok === false && engine.liveBalance.reason === "checking",
      "while the wallet is read after the switch, Auto shows no paper figure");
    unblock();
    await switching;
    assert(engine.liveBalance.ok && engine.liveBalance.value === "12.34", "…and then the wallet");
    engine.dispose();
  }

  // The first live trade closes and Polymarket confirms its result: the ladder
  // moves to the next step and the next entry is placed by itself, once.
  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 223, close: 110, trend: 0.05 });
    const shift = Date.now() - 5_000 - bars[220].closeTs;
    for (const b of bars) { b.openTs += shift; b.closeTs += shift; }
    paintLong(bars, 219);

    const orders = [];
    let answer = null;
    const live = {
      ...stubLive(),
      hasPrivateKey() { return true; },
      async getQuote() {
        return { ok: true, price: 0.5, minOrderSize: 1, feeRate: 0.07, feeExponent: 1, tokenId: "token-up", slug: "slug" };
      },
      async marketBuy(params) {
        const orderId = `live-${orders.length + 1}`;
        const evidence = { orderId, maker: "wallet", tokenId: "token-up", slug: "slug", side: params.side,
          sizeUsd: params.sizeUsd, limitPrice: 0.5, feeRate: 0.07, feeExponent: 1 };
        if (typeof params.onPrepared === "function") await params.onPrepared(evidence);
        orders.push({ orderId, sizeUsd: params.sizeUsd, side: params.side });
        return { ok: true, live: true, orderId, sizeUsd: params.sizeUsd, price: 0.5, limitPrice: 0.5,
          shares: Number(params.sizeUsd) * 2, payout: 2, feeUsd: "0.01", tokenId: "token-up", slug: "slug", filled: true };
      },
      async resolvedOutcome() { return answer || { resolved: false }; },
    };
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "auto", dryRun: false, baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live,
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.start({ confirmLive: true });
    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    assert(engine.liveBet && engine.liveBet.side === "UP", "live entry opens on the closed signal bar");
    equal(orders.length, 1);
    equal(orders[0].sizeUsd, "1.00", "step 1 uses the base stake");

    // The bar that settles the first trade also carries the next long setup.
    paintLong(bars, 220);
    engine.market.bars = bars.slice(0, 221);
    await next(engine, bars, 220);
    equal(engine.running, false, "no new entry before Polymarket confirms the result");
    assert(engine.finalPending, "the close is provisional until the venue answers");
    if (engine._finalReconcileTimer) clearTimeout(engine._finalReconcileTimer);
    engine._finalReconcileTimer = null;
    equal(engine.risk.step, 1, "the ladder does not move on the Binance close");
    equal(orders.length, 1);

    // Polymarket says the first UP bet lost: step 2 is due, and the setup on
    // the latest closed bar still has an open round to trade.
    answer = { resolved: true, outcome: "DOWN" };
    const final = await engine.reconcileFinalSettlement({ attempts: 1, delayMs: 0 });
    equal(final.ok, true, "final result is applied");
    equal(engine.risk.step, 2, "a confirmed loss advances the ladder");
    for (let i = 0; i < 60 && !engine.liveBet; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await engine._barQueue;
    assert(engine.liveBet, "the second trade opens by itself after the first closes");
    equal(orders.length, 2, `exactly one new order, got ${orders.length}`);
    equal(orders[1].sizeUsd, "2.00", "step 2 doubles the stake");
    equal(orders[1].side, "UP", "the setup is evaluated again on the closed bar");
    assert(engine.liveBet.roundOpenTs > bars[220].closeTs, "the second bet is on the next round, not the finished one");
    equal(engine.liveBet.clientOrderId.endsWith("-2"), true, engine.liveBet.clientOrderId);
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
    equal(orders.length, 2, "the resumed bar is not evaluated twice");
    engine.stop();
    engine.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // If Polymarket answers after the candidate's next round is already over,
  // the ladder must not chase that missed signal.
  {
    const dir = tmpDir();
    const bars = makeTrendBars({ n: 223, close: 110, trend: 0.05 });
    const shift = Date.now() - 5_000 - 900_000 - bars[220].closeTs;
    for (const b of bars) { b.openTs += shift; b.closeTs += shift; }
    paintLong(bars, 219);
    const orders = [];
    let answer = null;
    const live = {
      ...stubLive(),
      hasPrivateKey() { return true; },
      async getQuote() { return { ok: true, price: 0.5, minOrderSize: 1, feeRate: 0.07, feeExponent: 1, tokenId: "token-up", slug: "slug" }; },
      async marketBuy(params) {
        const orderId = `late-${orders.length + 1}`;
        const evidence = { orderId, maker: "wallet", tokenId: "token-up", slug: "slug", side: params.side,
          sizeUsd: params.sizeUsd, limitPrice: 0.5, feeRate: 0.07, feeExponent: 1 };
        if (typeof params.onPrepared === "function") await params.onPrepared(evidence);
        orders.push(orderId);
        return { ok: true, live: true, orderId, sizeUsd: params.sizeUsd, price: 0.5, limitPrice: 0.5,
          shares: Number(params.sizeUsd) * 2, payout: 2, feeUsd: "0.01", tokenId: "token-up", slug: "slug", filled: true };
      },
      async resolvedOutcome() { return answer || { resolved: false }; },
    };
    const engine = new Engine({
      userDataDir: dir,
      settings: { mode: "auto", dryRun: false, baseUsd: "1.00", maxSteps: 6, timeframe: "15m" },
      live,
      market: fakeMarket(bars.slice(0, 219)),
    });
    await engine.start({ confirmLive: true });
    engine.market.bars = bars.slice(0, 220);
    await next(engine, bars, 219);
    equal(orders.length, 1);
    paintLong(bars, 220);
    engine.market.bars = bars.slice(0, 221);
    await next(engine, bars, 220);
    if (engine._finalReconcileTimer) clearTimeout(engine._finalReconcileTimer);
    engine._finalReconcileTimer = null;
    answer = { resolved: true, outcome: "UP" };
    equal((await engine.reconcileFinalSettlement({ attempts: 1, delayMs: 0 })).ok, true);
    for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await engine._barQueue;
    equal(engine.running, true, "the session itself resumes");
    equal(orders.length, 1, "the missed round is not traded after its close");
    equal(engine.liveBet, null);
    assert(engine.journal.entries.some((x) => x.type === "skip" && x.reason === "expired_settlement_signal"));
    equal(engine.risk.step, 1, "a skipped expired setup leaves the ladder on the winning step");
    engine.stop();
    engine.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("paper engine tests ok");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
