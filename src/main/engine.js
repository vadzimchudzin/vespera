"use strict";

const { paperChartEntry } = require("./paperChartEntries");

const { getStrategy, listStrategies, DEFAULT_STRATEGY_ID } = require("./strategies/catalog");
const { Risk } = require("./risk");
const { MarketData } = require("./marketData");
const { INTERVAL_MS, SYMBOLS, TIMEFRAMES, HISTORY_BARS, clampRefreshMs, symbolLabel, fallbackTick, fetchExchangeSymbols } = require("./markets");
const { createVenue } = require("./brokers");
const { Journal } = require("./journal");
const crypto = require("crypto");
const { applySale, positionReady } = require("./brokers/saleAccounting");
const { SIZING_MODES, perDollar } = require("./risk");
const { computeStats, todayPnl, dailyBreakdown } = require("./stats");
const { Decimal } = require("./money");
const { outcomeOf } = require("./paperBroker");
const { isSupportedSymbol, isSupportedMarket, getSupportedTimeframes, fitToPolymarket } = require("./brokers/polymarketMarkets");
const { fastPeriodOf, slowPeriodOf, confirmCountOf, fullBodyOnSOf, maTypeOf } = require("./strategy");
const { normalizeSettings, RISK_FIELDS } = require("../shared/settings");
const { CRYPTO_TAKER_RATE, DEFAULT_EXPONENT } = require("./fees");
const { DEFAULTS } = require("./settingsStore");
const { settingsFromEngine, fingerprint } = require("./setupStore");

const STATUSES = [
  "stopped",
  "warming_up",
  "watching",
  "order_sent",
  "waiting_settlement",
  "halt",
  "paused",
  "daily_limit",
];

// Auto watchdog: CLOB /time every minute; this many failures in a row pause Auto.
const HEALTH_INTERVAL_MS = 60_000;
const VENUE_FAILURE_LIMIT = 3;
// Consecutive order rejections from the CLOB before Auto pauses.
const REJECT_LIMIT = 2;
// Consecutive rounds that a short wallet or the venue's minimum lot made impossible.
// One such round is a per-round condition; a run of them means the account or the lot
// is wrong and a person has to look, so Auto pauses with the real reason.
const FUNDING_SKIP_LIMIT = 3;
// A new round's book can be empty for a second or two after it opens. Re-read it a few
// times instead of pricing the entry (and the minimum lot) from the previous round.
const QUOTE_ATTEMPTS = 3;
const QUOTE_RETRY_MS = 700;
// A resting limit entry is polled this often and never held past the round's close.
const HOLD_POLL_MS = 2000;
const FILL_CHECK_ATTEMPTS = 5;
const RESTING_CANCELED = /^(?:CANCELED|CANCELLED|CANCELED_MARKET_RESOLVED|EXPIRED)$/;
// An unknown entry order is read again every 30 s for up to an hour.
const ORDER_CHECK_MS = 30_000;
const ORDER_CHECK_LIMIT = 120;
const ROUND_CLOSE_MARGIN_MS = 10000;
// A matched resting order is proven from the round's trade history once the round has closed.
const RESTING_PROOF_GRACE_MS = 120000;
const RESTING_PROOF_RETRY = ["trade_not_final", "order_fill_unproven", "order_not_terminal", "trade_lookup_unavailable",
  "order_lookup_unavailable", "trade_evidence_incomplete"];
const FINAL_RECONCILE_ATTEMPTS = 120;
const FINAL_RECONCILE_DELAY_MS = 30_000;
// The wallet balance shown to a person who is looking at the state: how long a reading counts as current, and how long
// to wait before asking again after a failed one.
const LIVE_BALANCE_FRESH_MS = 30_000;
const LIVE_BALANCE_RETRY_MS = 10_000;
// A change of any of these is a different account: the balance read for the old one must not be shown for the new one.
const ACCOUNT_FIELDS = ["privateKey", "walletAddress", "walletType", "apiKey", "apiSecret", "apiPassphrase"];

/** Highest ask to enter at; 1 means no filter. */
function maxEntryPriceOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return 1;
  return Math.max(0.05, Math.round(n * 100) / 100);
}

class Engine {
  constructor({ userDataDir, settings, market, live, holdPollMs, restingProofGraceMs, orderCheckMs, orderCheckLimit } = {}) {
    this.userDataDir = userDataDir;
    this.settings = normalizeSettings({ ...DEFAULTS, ...(settings || {}) }, {}, { strict: false });
    this.running = false;
    this.status = "stopped";
    this.mode = this.settings.mode || "paper";
    if (this.mode === "auto") {
      // Auto only trades pairs/timeframes that have a Polymarket round.
      Object.assign(this.settings, fitToPolymarket(this.settings.symbol || "BTCUSDT", this.settings.timeframe || "15m"));
    }
    this.listeners = new Set();
    this.journal = new Journal(`${userDataDir}/journal.jsonl`);
    this.risk = new Risk({
      baseUsd: this.settings.baseUsd || "1.00",
      maxSteps: this.settings.maxSteps || 6,
      sizingMode: this.settings.sizingMode,
      maxStakeUsd: this.settings.maxStakeUsd,
      fixedStakes: this.settings.fixedStakes,
      maxSeriesLossUsd: this.settings.maxSeriesLossUsd,
    });
    const restored = this.journal.restoreRisk(this.risk.maxSteps);
    this.risk.step = restored.step;
    this.risk.consecutiveLosses = restored.consecutiveLosses;
    this.risk.seriesLossUsd = restored.seriesLossUsd || 0;
    this.risk.halted = restored.halted;
    if (restored.halted) this.risk.lotConfirmed = false;
    this.paper = createVenue("paper", { startingBalance: this.settings.paperBalance || "1000.00" });
    this.finalPending = null;
    // The session was trading when it stopped to wait for the final Polymarket result: it goes on by itself once
    // the result is in. An explicit Stop, a halt or a failed settlement drops it.
    this._resumeAfterFinal = false;
    this._venuePauseBeforeFinal = null;
    this._settlementContinuation = null;
    // An unknown entry order is read again until the venue proves its outcome (see _watchUnknownOrder).
    this._orderCheck = null;
    this.orderCheckMs = Number(orderCheckMs) > 0 ? Number(orderCheckMs) : ORDER_CHECK_MS;
    this.orderCheckLimit = Number(orderCheckLimit) > 0 ? Number(orderCheckLimit) : ORDER_CHECK_LIMIT;
    this._restorePaper();
    this._appliedSettlementIds = new Set(this.journal.restoreEntries
      .filter((entry) => entry.type === "settled" && entry.clientOrderId)
      .map((entry) => entry.clientOrderId));
    this._emittedSettlementIds = new Set();
    this.lastTestOrder = this.journal.restoreEntries.filter((e) => e.type === "test_order").at(-1) || null;
    this.live =
      live ||
      createVenue("auto", {
        apiKey: this.settings.apiKey || "",
        apiSecret: this.settings.apiSecret || "",
        apiPassphrase: this.settings.apiPassphrase || "",
        walletAddress: this.settings.walletAddress || "",
        privateKey: this.settings.privateKey || "",
        walletType: this.settings.walletType || "AUTO",
        symbol: this.settings.symbol || "BTCUSDT",
        timeframe: this.settings.timeframe || "15m",
        clobUrl: this.settings.clobUrl || "https://clob.polymarket.com",
        gammaUrl: this.settings.gammaUrl || "https://gamma-api.polymarket.com",
      });
    this.market =
      market ||
      new MarketData({
        symbol: this.settings.symbol || "BTCUSDT",
        timeframe: this.settings.timeframe || "15m",
        refreshMs: this.settings.refreshMs || 100,
      });
    this.markers = [];
    this.lastEval = null;
    this.pingResult = null;
    this.liveBet = this.liveBet || null;
    this.lastQuote = null;
    // Auto shows the wallet, not the virtual book: until the wallet has been read (a restart, a handoff) the balance
    // is "checking", never the paper number. touchLiveBalance() reads it as soon as somebody looks at the state.
    this.liveBalance = this.mode === "auto" ? this._unreadLiveBalance("checking") : this._paperBalance();
    this._liveBalanceAt = 0;
    this._liveBalanceTriedAt = 0;
    this._liveBalanceBusy = null;
    this._liveBalanceGeneration = 0;
    this.lastHandledOpenTs = null;
    this.pauseReason = null;
    this.venueFailures = 0;
    this.orderRejects = 0;
    this.fundingSkips = 0;
    // Poll cadence for a resting entry; tests shrink it, the app uses HOLD_POLL_MS.
    this.holdPollMs = Number(holdPollMs) > 0 ? Number(holdPollMs) : HOLD_POLL_MS;
    this.restingProofGraceMs = Number(restingProofGraceMs) >= 0 && restingProofGraceMs != null ? Number(restingProofGraceMs) : RESTING_PROOF_GRACE_MS;
    this._healthTimer = null;
    this._healthBusy = false;
    this._opening = false;
    this._disposed = false;
    this._finalReconcileWait = null;
    this._executionGeneration = 0;
    this._barQueue = Promise.resolve();
    this.lastConnect = null;
    this.notificationsEnabled = this.settings.notificationsEnabled !== false;
    this.strategyId = this.settings.strategyId || DEFAULT_STRATEGY_ID;
    this.symbols = SYMBOLS.map((s) => ({ ...s, tickSize: fallbackTick(s.id) }));
    this.tickSize = fallbackTick(this.settings.symbol || "BTCUSDT");
    this._bindMarket();
    if (this.finalPending) this._scheduleFinalReconciliation(0);
  }

  strategy() {
    return getStrategy(this.strategyId);
  }

  activeSetupSnapshot() {
    const store = this.setupStore;
    const ref = store?.value?.activeSetup;
    let settings;
    try { settings = settingsFromEngine(this); }
    catch {
      settings = Object.fromEntries(require("./setupStore").SETUP_FIELDS.map((key) => [key, this.settings[key]]));
      settings.strategyId = this.strategyId;
    }
    const signalTimeframe = this.settings.timeframe || "15m";
    const marketTimeframe = signalTimeframe;
    const currentFingerprint = fingerprint(settings, signalTimeframe, marketTimeframe);
    const version = ref ? store.getVersion(ref.id, ref.version) : null;
    if (!version) return null;
    const modified = currentFingerprint !== version.fingerprint;
    return {
      id: version.id,
      version: version.version,
      name: version.name,
      fingerprint: modified ? currentFingerprint : version.fingerprint,
      modified,
      settings,
      signalTimeframe,
      marketTimeframe,
    };
  }

  setupAttribution() {
    const active = this.activeSetupSnapshot();
    if (active) return structuredClone(active);
    let settings;
    try { settings = settingsFromEngine(this); }
    catch {
      const { SETUP_FIELDS } = require("./setupStore");
      settings = Object.fromEntries(SETUP_FIELDS.map((key) => [key, this.settings[key]]));
      settings.strategyId = this.strategyId;
    }
    const signalTimeframe = this.settings.timeframe || "15m";
    const marketTimeframe = signalTimeframe;
    return {
      id: null,
      version: null,
      name: "Custom",
      fingerprint: fingerprint(settings, signalTimeframe, marketTimeframe),
      modified: true,
      settings,
      signalTimeframe,
      marketTimeframe,
    };
  }

  setStrategy(id) {
    const next = getStrategy(id);
    if (!next || next.enabled === false) {
      this.emit("log", { level: "warn", message: "strategy_unknown" });
      return { ok: false, reason: "unknown" };
    }
    if (next.id === this.strategyId) {
      return { ok: true, strategyId: this.strategyId };
    }
    if (this.paper.openBet) {
      this.emit("log", { level: "warn", message: "strategy_blocked_open_bet" });
      return { ok: false, reason: "open_bet" };
    }
    this.strategyId = next.id;
    this.settings.strategyId = next.id;
    this.markers = [];
    this.lastEval = null;
    this._replayMarkers(true);
    this.journal.write({ type: "strategy", strategyId: next.id });
    this.emit("strategy", { strategyId: next.id });
    return { ok: true, strategyId: next.id };
  }

  broker() {
    return this.mode === "auto" ? this.live : this.paper;
  }

  /** The bet currently in flight, whichever venue placed it. */
  openBet() {
    return this.mode === "auto" ? this.liveBet : this.paper.openBet;
  }

  _testPositionActive() {
    return this.lastTestOrder && !this.lastTestOrder.dryRun && Date.now() <= this.lastTestOrder.roundCloseTs;
  }

  /**
   * One minimum-size order on the current round, placed now, to prove the
   * whole live path (proxy, region, keys, balance, fill) without waiting for
   * a signal. It never touches the series, stats or open-bet state; the
   * position resolves on Polymarket like any other. The first call only
   * prices the order; `confirm: true` places it.
   */
  async testOrder({ side = "UP", confirm = false } = {}) {
    if (this._opening || this.journal.pendingOrder()) return { ok: false, reason: "order_pending" };
    if (this._testPositionActive()) return { ok: false, reason: "test_open_bet" };
    if (confirm) this._executionGeneration += 1;
    this._opening = true;
    try {
      return await this._testOrder({ side, confirm });
    } finally {
      this._opening = false;
    }
  }

  async _testOrder({ side = "UP", confirm = false } = {}) {
    const generation = this._executionGeneration;
    const wanted = side === "DOWN" ? "DOWN" : "UP";
    if (this.mode !== "auto") return { ok: false, reason: "test_auto_only" };
    if (this.openBet()) return { ok: false, reason: "test_open_bet" };
    if (typeof this.live.getQuote !== "function" || typeof this.live.marketBuy !== "function") {
      return { ok: false, reason: "auto_not_wired" };
    }
    const quote = await this.live.getQuote({ side: wanted, tsMs: Date.now() });
    if (!quote || !quote.ok) return { ok: false, reason: (quote && quote.reason) || "no_quote" };
    const tick = Number(quote.tickSize) > 0 ? Number(quote.tickSize) : 0.01;
    const slip = Number.isFinite(Number(this.live.slippage)) ? Number(this.live.slippage) : 0.02;
    // the venue checks the 5-share minimum at the signed ceiling, so size at the ceiling plus a cent
    const ceiling = Math.min(1 - tick, Number(quote.price) + slip);
    const minShares = Number(quote.minOrderSize) > 0 ? Number(quote.minOrderSize) : 5;
    const sizeUsd = (Math.ceil(minShares * ceiling * 100) / 100 + 0.01).toFixed(2);
    if (this.risk.maxStakeUsd > 0 && Number(sizeUsd) > this.risk.maxStakeUsd) {
      return { ok: false, reason: "stake_above_max" };
    }
    const maxTotalCostUsd = this._entryBudget();
    const schedule = { rate: quote.feeRate, exponent: quote.feeExponent };
    const testCost = Math.ceil(Number(sizeUsd) * perDollar(quote.price, schedule).loss * 100 - 1e-9) / 100;
    if (testCost > maxTotalCostUsd + 1e-9) return { ok: false, reason: "budget_exceeded" };
    const dryRun = this.isDryRun();
    const plan = { side: wanted, sizeUsd, price: quote.price, slug: quote.slug, dryRun };
    if (!confirm) return { ok: false, reason: "test_confirm", ...plan };
    if (generation !== this._executionGeneration) return { ok: false, reason: "execution_changed" };
    const clientOrderId = `test-${Date.now()}-${wanted}`;
    const setup = this.setupAttribution();
    const timeframe = this.settings.timeframe || "15m";
    const interval = INTERVAL_MS[timeframe] || 900_000;
    const now = Date.now();
    const longRound = timeframe === "1h" || timeframe === "4h";
    // Unlike a strategy candle, Test Order prices the venue round containing
    // now. Pin the exact quoted interval when sizing and recording that order.
    const roundOpenTs = longRound ? Date.parse(quote.roundStart) : now;
    const roundCloseTs = longRound ? Date.parse(quote.endDate) - 1 : (Math.floor(now / interval) + 1) * interval - 1;
    if (longRound && !(roundOpenTs <= now && now <= roundCloseTs)) {
      return { ok: false, reason: "market_round_start_mismatch" };
    }
    let accepted = false;
    try {
      const round = { openTs: roundOpenTs, closeTs: roundCloseTs };
      if (!dryRun) this.journal.beginOrder({
        mode: "auto", dryRun: false, clientOrderId, side: wanted, sizeUsd,
        round, roundOpenTs: round.openTs, roundCloseTs, strike: quote.strike ?? null,
        test: true, setup, feeRate: quote.feeRate ?? null, feeExponent: quote.feeExponent ?? null,
      });
      const order = await this.live.marketBuy({
        side: wanted,
        sizeUsd,
        clientOrderId,
        round,
        dryRun,
        isActive: () => generation === this._executionGeneration,
        maxTotalCostUsd,
        onPrepared: (evidence) => {
          if (!dryRun) this.journal.attachOrderEvidence(clientOrderId, evidence);
        },
      });
      accepted = true;
      const row = {
        clientOrderId,
        mode: "auto",
        roundCloseTs,
        roundOpenTs: round.openTs,
        strike: quote.strike ?? null,
        side: wanted,
        dryRun,
        sizeUsd: order.sizeUsd,
        price: order.price,
        shares: order.shares,
        feeUsd: order.feeUsd || "0",
        orderId: order.orderId || null,
        orderStatus: order.orderStatus || null,
        tokenId: order.tokenId || quote.tokenId || null,
        slug: order.slug || quote.slug,
        setup,
      };
      this.journal.write({ type: "test_order", ...row });
      this.lastTestOrder = row;
      this.journal.completeOrder(clientOrderId);
      this.emit("log", { level: "info", message: `test_order: ${wanted} $${order.sizeUsd} @ ${order.price}${dryRun ? " (dry run, not sent)" : ` · ${order.orderStatus || "sent"}`}` });
      return { ok: true, ...row };
    } catch (err) {
      if (!err.ambiguous && !accepted) this.journal.completeOrder(clientOrderId);
      else this._pauseUnknownOrder();
      const message = String((err && err.message) || err);
      this.journal.write({ type: "test_order_error", side: wanted, setup, code: (err && err.code) || null, message });
      this.emit("log", { level: "error", message: `test_order_error: ${message}` });
      return { ok: false, reason: (err && err.code) || "order_error", message, ...plan };
    }
  }

  /**
   * Live Polymarket quote for a side. Returns null when the venue cannot
   * price the round (no network, unsupported timeframe, round already closed).
   */
  async _quoteFor(side, round) {
    if (typeof this.live.getQuote !== "function") return null;
    const tsMs = round && round.openTs ? round.openTs : Date.now();
    let quote = null;
    // At the round's first seconds the book can still be empty, and a quote without
    // asks is the previous round's price: sizing and the limit price would then be
    // guesses. Wait for the new book instead of sending an order into nothing.
    for (let attempt = 1; attempt <= QUOTE_ATTEMPTS; attempt += 1) {
      try {
        quote = await this.live.getQuote({ side, tsMs, requireRoundStart: Boolean(round && round.openTs) });
      } catch (err) {
        this.emit("log", { level: "warn", message: `quote_error: ${String(err.message || err)}` });
        quote = null;
      }
      if (!quote || !quote.ok) {
        this.emit("log", { level: "warn", message: `quote_unavailable: ${(quote && quote.reason) || "unknown"}` });
        return null;
      }
      // Only wait when the venue says the book is empty; an unknown depth is priced as before.
      const hasBook = !Array.isArray(quote.asks) || quote.asks.length > 0;
      if (hasBook || attempt === QUOTE_ATTEMPTS) break;
      if (attempt === 1) this.emit("log", { level: "info", message: "quote_wait: the new round has no asks yet, waiting for its book" });
      await new Promise((resolve) => setTimeout(resolve, QUOTE_RETRY_MS));
    }
    const { asks, ...light } = quote;
    this.lastQuote = light;
    return quote;
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(type, payload) {
    const light = type === "tick";
    const msg = { type, payload };
    if (!light) msg.state = this.snapshot();
    for (const fn of this.listeners) fn(msg);
  }

  _bindMarket() {
    this.market.on((event, payload) => {
      if (event === "history") {
        this._replayMarkers(this.markers.length === 0);
        this.emit("history", payload);
      }
      if (event === "bar_close") {
        this.onBarClose(payload).catch((err) => {
          this.pause(`processing_error: ${String(err.message || err)}`);
        });
        this.emit("bar", payload);
      }
      if (event === "tick") {
        this.emit("tick", payload);
      }
      if (event === "health") {
        this.dataHealth = payload;
        this.journal.write({ type: "data_health", ...payload });
        this.emit("log", { level: "info", message: `market_data: ${payload.state}${payload.reason ? ` (${payload.reason})` : ""}` });
      }
      if (event === "error") {
        this.journal.write({ type: "data_error", message: payload });
        this.emit("log", { level: "error", message: payload });
      }
    });
  }

  /**
   * Rebuild the paper balance / open bet and any unsettled live bet from the
   * journal, so a restart mid-round settles with the same stake, shares and fee.
   */
  _restorePaper() {
    const entries = this.journal.restoreEntries;
    const isLive = (e) => e.mode === "auto";
    const reset = entries.findLast((e) => e.type === "paper_reset" && e.balance != null);
    if (reset) {
      this.paper.startingBalance = Decimal(reset.balance);
      this.settings.paperBalance = this.paper.startingBalance.toFixed(2);
    }
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (e.type === "paper_reset") {
        if (e.balance) this.paper.balance = Decimal(e.balance);
        break;
      }
      if (e.type === "settled" && !isLive(e)) {
        if (e.balanceAfter) this.paper.balance = Decimal(e.balanceAfter);
        break;
      }
      if (e.type === "order_sent" && !isLive(e) && e.side && e.sizeUsd) {
        if (e.balanceAfter) this.paper.balance = Decimal(e.balanceAfter);
        this.paper.openBet = {
          clientOrderId: e.clientOrderId,
          side: e.side,
          sizeUsd: e.sizeUsd,
          feeUsd: e.feeUsd || "0",
          payout: e.payout,
          shares: e.shares,
          entryPrice: e.entryPrice,
          strike: e.strike,
          roundOpenTs: e.roundOpenTs,
          roundCloseTs: e.roundCloseTs,
          placedAt: e.placedAt || Date.now(),
          setup: e.setup || null,
          paperMarket: e.paperMarket,
          paperChartRun: e.paperChartRun,
          status: "open",
        };
        break;
      }
    }
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (!isLive(e)) continue;
      if (e.type === "settled") break;
      if (e.type === "sale_progress" && e.bet && e.bet.clientOrderId) {
        this.liveBet = { ...e.bet };
        break;
      }
      if (e.type === "order_sent" && e.side && e.sizeUsd) {
        this.liveBet = {
          dryRun: Boolean(e.dryRun),
          clientOrderId: e.clientOrderId,
          side: e.side,
          sizeUsd: e.sizeUsd,
          payout: e.payout,
          entryPrice: e.price,
          shares: e.shares,
          feeUsd: e.feeUsd,
          orderId: e.orderId,
          tokenId: e.tokenId || null,
          slug: e.slug,
          strike: e.strike,
          roundOpenTs: e.roundOpenTs,
          roundCloseTs: e.roundCloseTs,
          placedAt: e.placedAt || Date.now(),
          setup: e.setup || null,
          status: "open",
        };
        break;
      }
    }
    const pendingSettlements = new Map();
    for (const entry of entries) {
      if (entry.type === "settlement_provisional") pendingSettlements.set(entry.clientOrderId, entry);
      if (entry.type === "settlement_failed" && pendingSettlements.has(entry.clientOrderId)) {
        const current = pendingSettlements.get(entry.clientOrderId);
        pendingSettlements.set(entry.clientOrderId, { ...current, failed: true, failureReason: entry.reason });
      }
      if (entry.type === "settled" && entry.clientOrderId) {
        pendingSettlements.delete(entry.clientOrderId);
      }
    }
    const provisional = [...pendingSettlements.values()].at(-1);
    if (provisional) {
      this.finalPending = provisional;
      this.liveBet = provisional.bet || this.liveBet;
    }
  }

  _replayMarkers(force = false) {
    if (this.markers.length && !force) return;
    this.markers = [];
    const bars = this.market.bars;
    const warm = Math.max(0, this._slowPeriod() - 1);
    for (let i = warm; i < bars.length; i += 1) {
      const ev = this.strategy().evaluate(bars, i, this._evalOptions());
      if (ev.signal) {
        const interval = INTERVAL_MS[this.settings.timeframe || "15m"] || 900_000;
        this.markers.push({
          time: Math.floor((bars[i].openTs + interval) / 1000),
          side: ev.signal,
          size: null,
          virtual: true,
        });
      }
    }
  }

  _ensureMarket() {
    if (typeof this.market.start === "function" && !this.market.timer && !this.market.ws) {
      this.market.start();
    } else if (typeof this.market.start === "function" && !this.market._wanted) {
      this.market.start();
    }
  }

  /**
   * Load live markets from the venue and merge into this.symbols.
   * Silently swallows errors — live trading works without this.
   */
  async _loadLiveMarkets() {
    if (typeof this.live.loadMarkets !== "function") return;
    try {
      const markets = await this.live.loadMarkets();
      if (markets && markets.length) {
        this.emit("log", { level: "info", message: `live_markets_loaded: ${markets.length}` });
      }
    } catch (err) {
      this.emit("log", { level: "warn", message: `live_markets_error: ${String(err.message || err)}` });
    }
  }

  async applySettings(input = {}) {
    const patch = normalizeSettings(input, this.settings);
    const changed = Object.keys(patch).filter((key) => JSON.stringify(patch[key]) !== JSON.stringify(this.settings[key]));
    const tradingFields = new Set([...RISK_FIELDS, "maxEntryPrice", "entryStyle", "holdSeconds", "dailyLossLimitUsd", "dryRun", "symbol", "timeframe", "maType", "fastPeriod", "slowPeriod", "minOpeningAtr", "minCrossTicks", "confirmCount", "fullBodyOnS", "strategyId", "privateKey", "walletAddress", "walletType", "proxyUrl", "apiKey", "apiSecret", "apiPassphrase"]);
    const positionActive = this._opening || this.openBet() || this.liveBet || this.paper.openBet || this._testPositionActive() || this.journal.pendingOrder();
    const lockedField = changed.find((key) =>
      (positionActive && tradingFields.has(key)) ||
      (this.risk.consecutiveLosses > 0 && RISK_FIELDS.includes(key))
    );
    if (lockedField) {
      const err = new Error("settings_locked: finish the position or explicitly confirm a halted new series first");
      err.code = "settings_locked";
      err.field = lockedField;
      throw err;
    }
    if (changed.some((key) => tradingFields.has(key))) this._executionGeneration += 1;
    if (this.mode === "auto") {
      const requestedSymbol = patch.symbol ?? this.settings.symbol ?? "BTCUSDT";
      const requestedTimeframe = patch.timeframe ?? this.settings.timeframe ?? "15m";
      if (!isSupportedMarket(requestedSymbol, requestedTimeframe)) {
        this.emit("log", { level: "warn", message: `market_unsupported_in_auto: ${requestedSymbol} ${requestedTimeframe}` });
        delete patch.symbol;
        delete patch.timeframe;
      }
    }
    // An open bet settles on its own market's next bar; switching the chart
    // under it would settle a BTC strike against an ETH candle.
    const moves =
      (patch.symbol != null && patch.symbol !== this.settings.symbol) ||
      (patch.timeframe != null && patch.timeframe !== this.settings.timeframe);
    if (moves && (this.paper.openBet || this.liveBet)) {
      this.emit("log", { level: "warn", message: "market_blocked_open_bet" });
      this.journal.write({ type: "market_blocked", reason: "open_bet" });
      delete patch.symbol;
      delete patch.timeframe;
    }
    const next = { ...this.settings, ...patch };
    const symbol = next.symbol || this.settings.symbol || "BTCUSDT";
    const timeframe = next.timeframe || this.settings.timeframe || "15m";
    const marketChanged = symbol !== (this.settings.symbol || "BTCUSDT") || timeframe !== (this.settings.timeframe || "15m");
    // Load before mutating risk or credentials; failed market changes reject the whole patch.
    if (marketChanged && typeof this.market.configure === "function") {
      await this.market.configure({ symbol, timeframe, refreshMs: next.refreshMs, emitHistory: false });
    }
    if (patch.refreshMs != null) {
      next.refreshMs = clampRefreshMs(patch.refreshMs);
      if (typeof this.market.setRefreshMs === "function") {
        this.market.setRefreshMs(next.refreshMs);
      }
    }
    if (patch.minCrossTicks != null) {
      next.minCrossTicks = Math.max(0, Number(patch.minCrossTicks) || 0);
    }
    if (patch.minOpeningAtr != null) {
      next.minOpeningAtr = Number(patch.minOpeningAtr);
    }
    if (patch.confirmCount != null) {
      next.confirmCount = confirmCountOf({ confirmCount: patch.confirmCount });
    }
    if (patch.fullBodyOnS != null) {
      next.fullBodyOnS = fullBodyOnSOf({ fullBodyOnS: patch.fullBodyOnS });
    }
    if (patch.maType != null) {
      next.maType = maTypeOf({ maType: patch.maType });
    }
    if (patch.fastPeriod != null || patch.slowPeriod != null) {
      next.fastPeriod = fastPeriodOf(next);
      next.slowPeriod = slowPeriodOf(next);
    }
    if (patch.maxSteps != null) {
      this.risk.maxSteps = Math.max(1, Number(patch.maxSteps) || 1);
    }
    if (patch.sizingMode != null) {
      next.sizingMode = SIZING_MODES.includes(patch.sizingMode) ? patch.sizingMode : "double";
      this.risk.configure({ sizingMode: next.sizingMode });
    }
    if (patch.maxStakeUsd != null) {
      next.maxStakeUsd = Math.max(0, Number(patch.maxStakeUsd) || 0);
      this.risk.configure({ maxStakeUsd: next.maxStakeUsd });
    }
    if (patch.fixedStakes != null || patch.maxSeriesLossUsd != null) {
      const riskPatch = {};
      if (patch.fixedStakes != null) riskPatch.fixedStakes = patch.fixedStakes;
      if (patch.maxSeriesLossUsd != null) riskPatch.maxSeriesLossUsd = patch.maxSeriesLossUsd;
      this.risk.configure(riskPatch);
    }
    if (patch.maxEntryPrice != null) {
      next.maxEntryPrice = maxEntryPriceOf(patch.maxEntryPrice);
    }
    if (patch.dailyLossLimitUsd != null) {
      next.dailyLossLimitUsd = Math.max(0, Number(patch.dailyLossLimitUsd) || 0);
    }
    if (patch.dryRun != null) {
      const on = patch.dryRun !== false;
      if (on !== this.isDryRun()) {
        if (this.liveBet) {
          this.emit("log", { level: "warn", message: "dry_run_blocked_open_bet" });
          next.dryRun = this.isDryRun();
        } else {
          next.dryRun = on;
          if ((this.running || this._waitingForVenue()) && this.mode === "auto") {
            // going live needs the start confirmation
            this.stop();
          }
          // dry and live keep separate series
          this.risk.reset();
          this.journal.write({ type: "dry_run", on });
        }
      } else {
        next.dryRun = on;
      }
    }
    if (patch.notificationsEnabled != null) {
      next.notificationsEnabled = Boolean(patch.notificationsEnabled);
      this.notificationsEnabled = next.notificationsEnabled;
    }
    if (patch.baseUsd != null) {
      next.baseUsd = Decimal(patch.baseUsd).toFixed(2);
      this.risk.baseUsd = Decimal(next.baseUsd);
    }
    if (ACCOUNT_FIELDS.some((key) => changed.includes(key))) this._forgetLiveBalance();
    this.settings = next;
    if (typeof this.live.configure === "function") {
      this.live.configure({
        apiKey: next.apiKey,
        apiSecret: next.apiSecret,
        apiPassphrase: next.apiPassphrase,
        walletAddress: next.walletAddress,
        privateKey: next.privateKey,
        walletType: next.walletType,
        proxyUrl: next.proxyUrl,
        symbol,
        timeframe,
      });
    }
    if (marketChanged && typeof this.market.configure === "function") {
      this.tickSize = this._tickFor(symbol);
      this.markers = [];
      this.lastEval = null;
      this.lastHandledOpenTs = null;
      this._replayMarkers(true);
      this.emit("history", { bars: this.market.bars, forming: this.market.forming });
    } else if (
      patch.minOpeningAtr != null ||
      patch.minCrossTicks != null ||
      patch.confirmCount != null ||
      patch.fullBodyOnS != null ||
      patch.fastPeriod != null ||
      patch.slowPeriod != null ||
      patch.maType != null
    ) {
      this._replayMarkers(true);
    }
    this.emit("settings", this.settings);
    return this.snapshot();
  }

  async warmChart() {
    try {
      if (typeof this.market.loadHistory === "function") {
        await this.market.loadHistory(HISTORY_BARS);
      }
      this._ensureMarket();
      if (typeof this.market.fetchJson === "function") {
        try {
          this.symbols = await fetchExchangeSymbols(this.market.fetchJson);
        } catch {
          this.symbols = SYMBOLS.map((s) => ({ ...s, tickSize: fallbackTick(s.id) }));
        }
      }
      this.tickSize = this._tickFor(this.settings.symbol);
      this._replayMarkers(true);
      this.emit("history", { bars: this.market.bars, forming: this.market.forming });
    } catch (err) {
      this.journal.write({ type: "data_error", message: String(err.message || err) });
      this.emit("log", { level: "error", message: String(err.message || err) });
    }
    return this.snapshot();
  }

  /** Auto without dry run spends real money. */
  isLiveMoney() {
    return this.mode === "auto" && !this.isDryRun();
  }

  isDryRun() {
    return this.settings.dryRun !== false;
  }

  _book() {
    if (this.mode !== "auto") return "paper";
    return this.isDryRun() ? "dry" : "live";
  }

  dailyLossLimit() {
    return Math.max(0, Number(this.settings.dailyLossLimitUsd) || 0);
  }

  todayPnl() {
    return todayPnl(this.journal.restoreEntries, this._book());
  }

  _dailyLimitHit() {
    const limit = this.dailyLossLimit();
    return limit > 0 && -this.todayPnl() >= limit - 1e-9;
  }

  /**
   * @param {{ confirmLive?: boolean }} opts real-money Auto must be confirmed
   *   explicitly on every start; the UI shows what is at stake first.
   */
  async start(opts = {}, continuation = null) {
    if (this._starting) return { ok: false, reason: "start_pending" };
    this._starting = true;
    try {
      return await this._start(opts, continuation);
    } finally {
      this._starting = false;
    }
  }

  async _start(opts, continuation) {
    const generation = this._executionGeneration;
    if (this._disposed || (continuation && continuation.generation !== generation)) return { ok: false, reason: "execution_changed" };
    if (this.mode === "auto" && this._testPositionActive()) return { ok: false, reason: "test_open_bet" };
    if (this.journal.pendingOrder()) {
      this._pauseUnknownOrder();
      return { ok: false, reason: "order_outcome_unknown" };
    }
    // A resting order can outlive the process: settle it before anything new is opened.
    const recovered = await this._recoverResting();
    if (recovered && /^resting_order_recovered/.test(String(this.pauseReason || ""))) {
      this.running = false;
      this.status = "paused";
      return { ok: false, reason: "resting_order_recovered" };
    }
    if (generation !== this._executionGeneration) return { ok: false, reason: "execution_changed" };
    if (this.finalPending) {
      this.running = false;
      this.status = "paused";
      if (this.finalPending.failed) {
        this.pauseReason = `final_settlement_failed: ${this.finalPending.failureReason}`;
        this.emit("status", this.status);
        return { ok: false, reason: "final_settlement_failed" };
      }
      this.pauseReason = "final_settlement_pending: waiting for Polymarket resolution";
      // Start asked while the result is awaited (a restart of the server, the operator): trading goes on after it.
      // Real money still needs the explicit confirmation of this Start.
      if (opts.confirmLive || !this.isLiveMoney()) {
        this._resumeAfterFinal = true;
        if (!this._settlementContinuation || this._settlementContinuation.generation !== generation) {
          this._settlementContinuation = { generation, openTs: null };
        }
      }
      this.emit("status", this.status);
      return { ok: false, reason: "final_settlement_pending", autoResumePending: this._resumeAfterFinal };
    }
    if (this.risk.halted || !this.risk.lotConfirmed) {
      this.running = false;
      this.status = "halt";
      this.emit("status", this.status);
      return { ok: false, reason: "halted" };
    }
    if (this.running) return { ok: true };
    if (this._dailyLimitHit()) {
      this.status = "daily_limit";
      this.journal.write({ type: "start_refused", reason: "daily_limit" });
      this.emit("status", this.status);
      return { ok: false, reason: "daily_limit" };
    }
    if (this.isLiveMoney() && typeof this.live.region === "function") {
      // a broken proxy fails every order the same way; refuse instead of failing on the first signal
      if (typeof this.live.health === "function") {
        const h = await this.live.health();
        if (h && !h.ok && /^proxy_/.test(String(h.code || ""))) {
          this.journal.write({ type: "start_refused", reason: h.code, detail: h.reason || null });
          return { ok: false, reason: h.code, detail: h.reason || null };
        }
      }
      // an unknown answer does not block: the order error still pauses Auto
      const geo = await this.live.region();
      if (geo && geo.ok && geo.blocked) {
        this.journal.write({ type: "start_refused", reason: "geoblocked", country: geo.country || null });
        return { ok: false, reason: "geoblocked", country: geo.country || null };
      }
    }
    if (this.isLiveMoney() && !opts.confirmLive) {
      return { ok: false, reason: "live_confirm_required" };
    }
    if (generation !== this._executionGeneration) return { ok: false, reason: "execution_changed" };
    this.pauseReason = null;
    this.venueFailures = 0;
    this.orderRejects = 0;
    this.fundingSkips = 0;
    this.running = true;
    this.status = "warming_up";
    this.emit("status", this.status);
    if (typeof this.market.loadHistory === "function" && this.market.bars.length < this._slowPeriod()) {
      try {
        await this.market.loadHistory(HISTORY_BARS);
      } catch (err) {
        this.journal.write({ type: "data_error", message: String(err.message || err) });
        this.emit("log", { level: "error", message: `history_unavailable: ${String(err.message || err)}` });
      }
    }
    if (generation !== this._executionGeneration) return { ok: false, reason: "execution_changed" };
    if (this._feedDegraded()) {
      const feed = this._feedStatus();
      this.journal.write({ type: "data_health", event: "feed_fallback_binance_us", rest: feed.rest, ws: feed.ws });
      // Warn only: the owner decided real money keeps trading on the Binance.US fallback (2026-12-01).
      this.emit("log", { level: "warn", message: "feed_fallback_binance_us: candles come from Binance.US, a different exchange than Binance.com; signals can differ from the customer's chart" });
    }
    const last = this.market.bars[this.market.bars.length - 1];
    if (last && this.openBet()) {
      this._settleIfOpen(last);
      if (!this.running) return { ok: false, reason: this.pauseReason || "halted", autoResumePending: this._resumeAfterFinal };
    }
    // An automatic continuation already has a bar watermark. A close that
    // arrived during Start's venue checks may still be waiting in the bar queue.
    if (last && !continuation) this.lastHandledOpenTs = last.openTs;
    this._ensureMarket();
    if (this.market.bars.length < this._slowPeriod()) {
      this.status = "warming_up";
    } else {
      this.status = this.openBet() ? "waiting_settlement" : "watching";
    }
    if (this.mode !== "auto") this._activePaperChartRun = { id: crypto.randomUUID(), startedAt: Date.now() };
    this.journal.write({ type: "start", mode: this.mode, dryRun: this.mode === "auto" ? this.isDryRun() : undefined });
    this.emit("status", this.status);
    this._startHealth();
    return { ok: true };
  }

  _startHealth() {
    this._stopHealth();
    if (this.mode !== "auto" || typeof this.live.health !== "function") return;
    this._healthTimer = setInterval(() => {
      this._healthTick().catch(() => {});
    }, HEALTH_INTERVAL_MS);
    if (typeof this._healthTimer.unref === "function") this._healthTimer.unref();
  }

  _stopHealth() {
    if (this._healthTimer) clearInterval(this._healthTimer);
    this._healthTimer = null;
  }

  _waitingForVenue() {
    return !this.running && !this.finalPending && this.mode === "auto" && this.pauseReason?.startsWith("venue_down:");
  }

  async _healthTick() {
    const recovering = this._waitingForVenue();
    if ((!this.running && !recovering) || this._healthBusy || this.mode !== "auto" || typeof this.live.health !== "function") return;
    this._healthBusy = true;
    const generation = this._executionGeneration;
    try {
      const res = await this.live.health();
      if (generation !== this._executionGeneration) return;
      if (res && res.ok) {
        if (recovering) {
          if (this._opening || this._testPositionActive() || this.journal.pendingOrder() || this.risk.halted || this._dailyLimitHit()) return;
          if (this.isLiveMoney() && typeof this.live.region === "function") {
            const region = await this.live.region({ maxAgeMs: 0 });
            if (!region || !region.ok || region.blocked || generation !== this._executionGeneration) return;
          }
          if (this._opening || this._testPositionActive() || this.journal.pendingOrder() || this.risk.halted || this._dailyLimitHit()) return;
          if (!this._waitingForVenue() || !this.risk.lotConfirmed) return;
          this.running = true;
          this.pauseReason = null;
          this.status = this.openBet() ? "waiting_settlement" : "watching";
          this.journal.write({ type: "auto_resumed", reason: "venue_recovered" });
          this.emit("status", this.status);
        }
        this._venueOk();
      } else this._venueFailed(`health: ${(res && res.reason) || "unreachable"}`);
    } catch (err) {
      if (generation === this._executionGeneration) this._venueFailed(`health: ${String(err.message || err)}`);
    } finally {
      this._healthBusy = false;
    }
  }

  _feedStatus() {
    return typeof this.market.feedStatus === "function" ? this.market.feedStatus() : null;
  }

  /** True when candles come from Binance.US, a different exchange than Binance.com. */
  _feedDegraded() {
    return Boolean(this._feedStatus()?.degraded);
  }

  _venueOk() {
    this.venueFailures = 0;
  }

  _venueFailed(reason) {
    this.venueFailures += 1;
    this.journal.write({ type: "venue_failure", reason, count: this.venueFailures });
    this.emit("log", { level: "warn", message: `venue_failure ${this.venueFailures}/${VENUE_FAILURE_LIMIT}: ${reason}` });
    if (this.venueFailures >= VENUE_FAILURE_LIMIT) this.pause(`venue_down: ${reason}`);
  }

  /** Stop Auto and say why. Settlement of an open bet continues; Start resumes. */
  pause(reason) {
    if (!this.running) return;
    this._executionGeneration += 1;
    this._endPaperChartRun();
    this.running = false;
    if (!reason.startsWith("venue_down:")) this._stopHealth();
    this.pauseReason = reason;
    this.status = "paused";
    this.journal.write({ type: "auto_paused", reason });
    this.emit("log", { level: "error", message: `auto_paused: ${reason}` });
    this.notify("halt", "Auto paused", reason);
    this.emit("status", this.status);
  }

  /** Halt used while starting, when pause() would be a no-op because nothing runs yet. */
  _haltResting(reason) {
    this._executionGeneration += 1;
    this.running = false;
    this._stopHealth();
    this.pauseReason = reason;
    this.status = "paused";
    this.journal.write({ type: "auto_paused", reason });
    this.emit("log", { level: "error", message: `auto_paused: ${reason}` });
    this.notify("halt", "Auto paused", reason);
    this.emit("status", this.status);
  }

  _hitDailyLimit() {
    this._executionGeneration += 1;
    this._endPaperChartRun();
    this.running = false;
    this._stopHealth();
    this.status = "daily_limit";
    const pnl = this.todayPnl().toFixed(2);
    this.journal.write({ type: "daily_limit", pnl, limit: this.dailyLossLimit() });
    this.notify("halt", "Daily loss limit", `Today $${pnl}, limit $${this.dailyLossLimit()} \u2014 stopped until tomorrow`);
    this.emit("status", this.status);
  }

  stop() {
    this._cancelOrderCheck();
    this._executionGeneration += 1;
    this._resumeAfterFinal = false;
    this._venuePauseBeforeFinal = null;
    this._settlementContinuation = null;
    this._stopHealth();
    if (!this.journal.pendingOrder() && !this.finalPending) this.pauseReason = null;
    this._endPaperChartRun();
    this.running = false;
    this.status = this.openBet() ? "waiting_settlement" : "stopped";
    this.journal.write({ type: "stop" });
    this.emit("status", this.status);
  }

  async setMode(mode) {
    if (this._opening || this.journal.pendingOrder()) {
      this.emit("log", { level: "warn", message: "mode_blocked_order_pending" });
      return this.snapshot();
    }
    if (mode === this.mode) {
      if (mode === "auto") {
        await this.refreshLiveBalance();
        await this._loadLiveMarkets();
      }
      return this.snapshot();
    }
    if (this.openBet() || this.liveBet || this.paper.openBet) {
      this.emit("log", { level: "warn", message: "mode_blocked_open_bet" });
      return this.snapshot();
    }
    // A paused watchdog must not start another book on a later recovery.
    if (this._waitingForVenue()) this.stop();
    this._endPaperChartRun();
    this.mode = mode;
    // Auto never shows the figure of the book it came from: from here on the wallet is "checking" until it has been read.
    this._forgetLiveBalance();
    this._executionGeneration += 1;
    this.risk.reset();
    if (this.running) {
      // Switching books mid-run would start Auto without its confirmation.
      this.running = false;
      this._stopHealth();
      this.status = "stopped";
    }
    this.journal.write({ type: "mode", mode });
    if (mode === "auto") {
      const fit = fitToPolymarket(this.settings.symbol || "BTCUSDT", this.settings.timeframe || "15m");
      if (fit.symbol !== this.settings.symbol || fit.timeframe !== this.settings.timeframe) {
        this.journal.write({ type: "market_adjusted", from: `${this.settings.symbol} ${this.settings.timeframe}`, to: `${fit.symbol} ${fit.timeframe}` });
        this.emit("log", { level: "warn", message: `market_adjusted: ${fit.symbol} ${fit.timeframe} (no Polymarket round for the previous pick)` });
        await this.applySettings(fit);
      }
    }
    if (mode === "auto") {
      await this.refreshLiveBalance();
      await this._loadLiveMarkets();
    } else {
      this._forgetLiveBalance();
      this.liveBalance = this._paperBalance();
    }
    this.emit("mode", mode);
    return this.snapshot();
  }

  confirmLot(baseUsd, { resetSeries = false } = {}) {
    if (this._opening || this.openBet() || this.liveBet || this.paper.openBet || this.journal.pendingOrder() || this._testPositionActive()) {
      const err = new Error("settings_locked: a position or order is active");
      err.code = "settings_locked";
      throw err;
    }
    const accepted = normalizeSettings({ baseUsd }, this.settings);
    if (resetSeries && this.running) {
      const err = new Error("settings_locked: Stop before starting a new series");
      err.code = "settings_locked";
      throw err;
    }
    if (!resetSeries && !this.risk.halted && this.risk.consecutiveLosses > 0 && accepted.baseUsd !== this.risk.baseUsd.toFixed(2)) {
      const err = new Error("settings_locked: base cannot change mid-series");
      err.code = "settings_locked";
      throw err;
    }
    baseUsd = accepted.baseUsd;
    const resetRisk = this.risk.halted || resetSeries;
    const nextBase = Decimal(baseUsd).toFixed(2);
    this._writeReplayCheckpoint({ type: "lot_confirmed", baseUsd: nextBase, resetRisk });
    if (resetSeries) this.risk.reset();
    this.risk.confirmLot(baseUsd);
    this.settings.baseUsd = nextBase;
    if (this.running) {
      this.status = this.paper.openBet ? "waiting_settlement" : "watching";
      this._ensureMarket();
    }
    this.emit("status", this.status);
  }

  resetPaper(startingBalance) {
    if (this.mode !== "paper" || this.paper.openBet || this.liveBet || this._opening || this.journal.pendingOrder()) {
      this.emit("log", { level: "warn", message: "reset_blocked_open_bet" });
      return this.snapshot();
    }
    const start = startingBalance ?? this.paper.startingBalance;
    this._writeReplayCheckpoint({ type: "paper_reset", balance: Decimal(start).toFixed(2) });
    this.paper.reset(start);
    this._activePaperChartRun = this.running ? { id: crypto.randomUUID(), startedAt: Date.now() } : null;
    this.settings.paperBalance = this.paper.startingBalance.toFixed(2);
    this.risk.reset();
    this.emit("balance", { ok: true, value: this.paper.balance.toFixed(2), source: "paper" });
    return this.snapshot();
  }

  notify(kind, title, body) {
    if (!this.notificationsEnabled) return;
    this.emit("notify", { kind, title, body, at: Date.now() });
  }

  /**
   * One-button setup: store the wallet / key / type, fetch the CLOB keys from
   * the private key when needed, and run every check a live order depends on.
   * Each check is { id, status: ok|warn|fail|skip, ...data }; a failed check
   * skips the ones that depend on it. Secrets are returned only for main.js
   * to persist and never reach the window.
   */
  async connect(patch = {}) {
    const keep = (v) => v != null && String(v).trim() !== "";
    for (const key of ["apiKey", "apiSecret", "apiPassphrase", "privateKey"]) {
      if (keep(patch[key])) this.settings[key] = String(patch[key]).trim();
    }
    if (patch.walletAddress != null) this.settings.walletAddress = String(patch.walletAddress).trim();
    if (patch.walletType != null) this.settings.walletType = patch.walletType;
    if (patch.proxyUrl != null) this.settings.proxyUrl = String(patch.proxyUrl).trim();
    const manualKeys = keep(patch.apiKey) || keep(patch.apiSecret) || keep(patch.apiPassphrase);
    if (typeof this.live.configure === "function") {
      this.live.configure({
        apiKey: this.settings.apiKey,
        apiSecret: this.settings.apiSecret,
        apiPassphrase: this.settings.apiPassphrase,
        walletAddress: this.settings.walletAddress,
        privateKey: this.settings.privateKey,
        walletType: this.settings.walletType,
        proxyUrl: this.settings.proxyUrl,
        symbol: this.settings.symbol,
        timeframe: this.settings.timeframe,
      });
    }

    const checks = [];
    const add = (c) => {
      checks.push(c);
      return c.status === "ok" || c.status === "warn";
    };
    const skip = (id) => checks.push({ id, status: "skip" });
    let credentials = null;

    // 1. network / region
    const health = typeof this.live.health === "function" ? await this.live.health() : { ok: false, reason: "unsupported" };
    const netOk = add(
      health.ok
        ? { id: "network", status: "ok", latencyMs: health.latencyMs }
        : { id: "network", status: "fail", reason: health.reason, code: health.code || null, blocked: /^geoblocked/.test(String(health.reason)) }
    );

    // 1b. region: reads work from a blocked IP, only orders are refused, so ask explicitly
    if (netOk && typeof this.live.region === "function") {
      const geo = await this.live.region({ maxAgeMs: 0 });
      add(
        geo && geo.ok
          ? { id: "region", status: geo.blocked ? "fail" : "ok", country: geo.country || null, ip: geo.ip || null, proxied: Boolean(this.settings.proxyUrl) }
          : { id: "region", status: "warn", reason: (geo && geo.reason) || "unknown" }
      );
    }

    // 2. signing key
    const signer = typeof this.live.signerAddress === "function" ? this.live.signerAddress() : null;
    const keyOk = add(
      signer
        ? { id: "key", status: "ok", address: signer }
        : { id: "key", status: "fail", reason: this.settings.privateKey ? "invalid" : "missing" }
    );

    // 3. wallet address
    const wallet = this.settings.walletAddress || "";
    const walletOk = add(
      /^0x[0-9a-fA-F]{40}$/.test(wallet)
        ? { id: "wallet", status: "ok", address: wallet }
        : { id: "wallet", status: "fail", reason: wallet ? "invalid" : "missing" }
    );

    // 4. wallet type
    let walletTypeOk = false;
    if (keyOk && walletOk) {
      const detected = this.live.detectedWalletType();
      const used = this.live.resolvedWalletType();
      const identity = this.live.walletSigningCheck?.();
      walletTypeOk = add({ id: "walletType", status: identity?.ok === false ? "fail" : identity?.verified === false || used !== detected ? "warn" : "ok", used, detected,
        ...(identity?.reason ? { reason: identity.reason } : identity?.verified === false ? { reason: "deposit_wallet_authorization_unverified" } : {}),
      });
    } else skip("walletType");

    // 5. CLOB keys: derive unless the user typed their own
    let l2Ok = false;
    if (netOk && keyOk && walletOk && walletTypeOk) {
      if (!manualKeys && typeof this.live.deriveCredentials === "function") {
        const res = await this.live.deriveCredentials();
        if (res.ok) {
          this.settings.apiKey = res.apiKey;
          this.settings.apiSecret = res.apiSecret;
          this.settings.apiPassphrase = res.apiPassphrase;
          credentials = { apiKey: res.apiKey, apiSecret: res.apiSecret, apiPassphrase: res.apiPassphrase };
        } else {
          add({ id: "clobKeys", status: "fail", reason: res.reason || "derive_failed" });
        }
      }
      if (!checks.some((c) => c.id === "clobKeys")) {
        const acct = await this.live.account();
        if (acct.ok) {
          l2Ok = add({ id: "clobKeys", status: "ok", source: manualKeys ? "manual" : "derived" });
          this._lastAccount = acct;
        } else {
          add({ id: "clobKeys", status: "fail", reason: acct.reason, httpStatus: acct.status || null });
        }
      }
    } else skip("clobKeys");

    // 6. current round and price
    let quote = null;
    if (netOk) {
      const q = typeof this.live.getQuote === "function" ? await this.live.getQuote({ side: "UP", tsMs: Date.now() }) : null;
      if (q && q.ok) {
        quote = q;
        const { asks, ...light } = q;
        this.lastQuote = light;
        add({ id: "market", status: "ok", slug: q.slug, price: q.price, minOrderSize: q.minOrderSize, feeRate: q.feeRate });
      } else {
        add({ id: "market", status: "fail", reason: (q && q.reason) || "no_quote" });
      }
    } else skip("market");

    // 7. balance against what the series needs
    if (l2Ok) {
      const acct = this._lastAccount;
      const price = quote ? quote.price : 0.5;
      const schedule = quote ? { rate: quote.feeRate, exponent: quote.feeExponent } : undefined;
      const minShares = quote ? Number(quote.minOrderSize) || 5 : 5;
      const minStake = Math.ceil(minShares * price * 100) / 100;
      const firstStake = Math.max(this.risk.baseUsd.toNumber(), minStake);
      const perDollarFee = perDollar(price, schedule).fee;
      const firstNeed = Number((firstStake * (1 + perDollarFee)).toFixed(2));
      const series = this.risk.plan(price, schedule);
      const seriesNeed = series.steps.reduce((sum, s) => sum + s.stake * (1 + perDollarFee), 0);
      const bal = acct.balanceUsd;
      add({
        id: "balance",
        status: bal == null ? "warn" : bal < firstNeed ? "fail" : bal < seriesNeed ? "warn" : "ok",
        balance: bal,
        firstNeed,
        seriesNeed: Number(seriesNeed.toFixed(2)),
        baseBelowMin: this.risk.baseUsd.toNumber() < minStake,
        minStake,
      });
      // 8. exchange allowance
      const positionMarket = quote?.exchangeVersion === 3;
      const allowance = positionMarket
        ? acct.positionAllowanceMicro != null && BigInt(acct.positionAllowanceMicro) < BigInt(Math.ceil(firstNeed * 1e6))
          ? "insufficient" : acct.positionExchange
        : quote?.negRisk ? acct.negRiskExchange : acct.exchange;
      add({
        id: "allowance",
        status: allowance === "set" ? "ok" : allowance === "zero" || positionMarket ? "fail" : "warn",
        state: allowance || "unknown",
        ...(positionMarket ? { exchangeVersion: 3 } : {}),
      });
    } else {
      skip("balance");
      skip("allowance");
    }

    const ready = checks.every((c) => c.status === "ok" || c.status === "warn");
    this.lastConnect = { at: Date.now(), ready, checks };
    this.journal.write({
      type: "connect",
      ready,
      checks: checks.map((c) => `${c.id}:${c.status}`).join(" "),
    });
    if (this.mode === "auto") await this.refreshLiveBalance();
    this.emit("connect", this.lastConnect);
    return { ...this.lastConnect, credentials };
  }

  async pingApi(creds = {}) {
    const patch = typeof creds === "string" ? { apiKey: creds } : creds || {};
    const keep = (value) => value != null && String(value) !== "";
    if (keep(patch.apiKey)) this.settings.apiKey = patch.apiKey;
    if (keep(patch.apiSecret)) this.settings.apiSecret = patch.apiSecret;
    if (keep(patch.apiPassphrase)) this.settings.apiPassphrase = patch.apiPassphrase;
    if (patch.walletAddress != null) this.settings.walletAddress = patch.walletAddress;
    if (patch.proxyUrl != null) this.settings.proxyUrl = patch.proxyUrl;
    if (patch.walletType != null) this.settings.walletType = patch.walletType;
    if (keep(patch.privateKey)) this.settings.privateKey = patch.privateKey;
    if (typeof this.live.configure === "function") {
      this.live.configure({
        apiKey: this.settings.apiKey,
        apiSecret: this.settings.apiSecret,
        apiPassphrase: this.settings.apiPassphrase,
        walletAddress: this.settings.walletAddress,
        privateKey: this.settings.privateKey,
        walletType: this.settings.walletType,
        proxyUrl: this.settings.proxyUrl,
        symbol: this.settings.symbol,
        timeframe: this.settings.timeframe,
      });
    } else if (keep(patch.apiKey)) {
      this.live.apiKey = patch.apiKey;
    }
    const paper = await this.paper.ping();
    const live = await this.live.ping();
    this.pingResult = { paper, live, at: Date.now() };
    this.journal.write({ type: "api_ping", paper, live: { ...live, apiKey: undefined } });
    if (this.mode === "auto") {
      await this.refreshLiveBalance();
      await this._loadLiveMarkets();
    }
    this.emit("ping", this.pingResult);
    return this.pingResult;
  }

  /**
   * Pull the L2 credentials from the CLOB using the stored signing key.
   * Polymarket has no UI for these, so the app derives them itself.
   */
  async deriveApiKeys(patch = {}) {
    if (patch.privateKey != null && String(patch.privateKey) !== "") {
      this.settings.privateKey = patch.privateKey;
    }
    if (patch.walletAddress != null) this.settings.walletAddress = patch.walletAddress;
    if (patch.walletType != null) this.settings.walletType = patch.walletType;
    if (patch.proxyUrl != null) this.settings.proxyUrl = patch.proxyUrl;
    if (typeof this.live.configure === "function") {
      this.live.configure({
        privateKey: this.settings.privateKey,
        walletAddress: this.settings.walletAddress,
        walletType: this.settings.walletType,
      });
    }
    if (typeof this.live.deriveCredentials !== "function") {
      return { ok: false, reason: "unsupported_venue" };
    }
    const res = await this.live.deriveCredentials();
    if (!res.ok) {
      this.journal.write({ type: "derive_keys", ok: false, reason: res.reason });
      this.emit("log", { level: "error", message: `derive_keys_failed: ${res.reason}` });
      return res;
    }
    this.settings.apiKey = res.apiKey;
    this.settings.apiSecret = res.apiSecret;
    this.settings.apiPassphrase = res.apiPassphrase;
    this.journal.write({
      type: "derive_keys",
      ok: true,
      signerAddress: res.signerAddress,
      walletType: res.walletType,
    });
    await this.pingApi({});
    return res;
  }

  /** The virtual book as a balance reading: what Paper shows. */
  _paperBalance() {
    return { ok: true, value: this.paper.balance.toFixed(2), source: "paper", pulsing: false };
  }

  /** The wallet could not be read (yet): zeros for the old consumers, `pulsing` so nobody takes them for a balance. */
  _unreadLiveBalance(reason) {
    return { ok: false, value: "0.00", source: "live", pulsing: true, reason };
  }

  /** The wallet figure no longer applies (another account, another mode): drop it and any read still in flight. */
  _forgetLiveBalance() {
    this._liveBalanceGeneration += 1;
    this._liveBalanceAt = 0;
    this._liveBalanceTriedAt = 0;
    this._liveBalanceBusy = null;
    if (this.mode === "auto") this.liveBalance = this._unreadLiveBalance("checking");
  }

  /**
   * Read the wallet balance from Polymarket. `light` asks only for the balance (one request); otherwise the venue is
   * pinged first, which also refreshes the connection state and names the reason when the venue is unreachable.
   * A reading already in flight is joined, not repeated. A failed reading never wipes a figure read earlier: that one
   * stays, marked `stale`, until the wallet answers again.
   */
  refreshLiveBalance({ light = false } = {}) {
    if (this.mode !== "auto") {
      this.liveBalance = this._paperBalance();
      return Promise.resolve(this.liveBalance);
    }
    if (this._liveBalanceBusy) return this._liveBalanceBusy;
    const read = this._readLiveBalance(light).finally(() => {
      if (this._liveBalanceBusy === read) this._liveBalanceBusy = null;
    });
    this._liveBalanceBusy = read;
    return read;
  }

  async _readLiveBalance(light) {
    const generation = this._liveBalanceGeneration;
    const known = this.liveBalance.source === "live" && this.liveBalance.ok && this._liveBalanceAt > 0 ? this.liveBalance : null;
    if (!known) {
      this.liveBalance = this._unreadLiveBalance("checking");
      this.emit("balance", this.liveBalance);
    }
    this._liveBalanceTriedAt = Date.now();
    let value = null;
    let reason = null;
    try {
      if (!light) {
        const live = await this.live.ping();
        this.pingResult = { ...(this.pingResult || {}), live, at: Date.now() };
        if (!live.ok) reason = live.message || "unreachable";
      }
      if (!reason) {
        const bal = typeof this.live.getBalance === "function" ? await this.live.getBalance() : null;
        if (bal == null || bal === "") reason = "no_balance";
        else value = String(bal);
      }
    } catch (err) {
      reason = String(err.message || err);
    }
    // the mode, the account or the whole engine changed while the venue was answering: this reading is not for them
    if (generation !== this._liveBalanceGeneration || this.mode !== "auto" || this._disposed) return this.liveBalance;
    if (value != null) {
      this._liveBalanceAt = Date.now();
      this.liveBalance = { ok: true, value, source: "live", pulsing: false, at: this._liveBalanceAt };
    } else if (known) {
      this.liveBalance = { ...known, stale: true, reason };
    } else {
      this.liveBalance = this._unreadLiveBalance(reason);
    }
    this.emit("balance", this.liveBalance);
    return this.liveBalance;
  }

  /**
   * Keep the wallet balance current for whoever is looking at the state: called when a snapshot is asked for. Does
   * nothing in Paper, while a reading is in flight, or while the last one is still fresh; never waits for the venue.
   */
  touchLiveBalance() {
    if (this.mode !== "auto" || this._disposed || this._liveBalanceBusy) return;
    const wait = this.liveBalance.ok && !this.liveBalance.stale ? LIVE_BALANCE_FRESH_MS : LIVE_BALANCE_RETRY_MS;
    if (this._liveBalanceTriedAt && Date.now() - this._liveBalanceTriedAt < wait) return;
    this.refreshLiveBalance({ light: true }).catch(() => {});
  }

  _fastPeriod() {
    return fastPeriodOf(this.settings);
  }

  _slowPeriod() {
    return slowPeriodOf(this.settings);
  }

  /** Price for previews: the last live quote when there is one, else even odds. */
  _planPrice() {
    const p = this.lastQuote && Number(this.lastQuote.price);
    return p > 0 && p < 1 ? p : 0.5;
  }

  _planSchedule() {
    if (!this.lastQuote) return undefined;
    return { rate: this.lastQuote.feeRate, exponent: this.lastQuote.feeExponent };
  }

  _evalOptions() {
    return {
      minOpeningAtr: this.settings.minOpeningAtr,
      minCrossTicks: this.settings.minCrossTicks,
      tickSize: this.tickSize,
      confirmCount: confirmCountOf(this.settings),
      fastPeriod: this._fastPeriod(),
      slowPeriod: this._slowPeriod(),
      fullBodyOnS: fullBodyOnSOf(this.settings),
      maType: maTypeOf(this.settings),
    };
  }

  _tickFor(symbol) {
    const id = symbol || this.settings.symbol || "BTCUSDT";
    const row = (this.symbols || []).find((s) => s.id === id);
    const n = Number(row && row.tickSize);
    if (Number.isFinite(n) && n > 0) return n;
    return fallbackTick(id);
  }

  /**
   * Close out a live Polymarket bet when its round bar closes.
   * Money settles on the venue; this keeps the series, journal and chart
   * markers in sync and refreshes the real balance afterwards.
   */
  _settleLive(bar) {
    const bet = this.liveBet;
    if (!bet) return null;
    // While a sale may have reached the venue, no competing settlement may
    // consume the unreconciled original balance.
    if (this.journal.pendingOrder()?.action === "SELL") return null;
    if (this.finalPending && this.finalPending.clientOrderId === bet.clientOrderId) return this.finalPending;
    if (bet.roundCloseTs && bar.closeTs && bar.closeTs < bet.roundCloseTs) return null;
    if (!bet.dryRun) {
      const close = Number(bar.close);
      const pending = {
        type: "settlement_provisional",
        mode: "auto",
        clientOrderId: bet.clientOrderId,
        slug: bet.slug,
        bet: { ...bet },
        bar: { close, closeTs: bar.closeTs, openTs: bar.openTs },
        provisionalOutcome: outcomeOf(close, Number(bet.strike)),
        createdAt: Date.now(),
      };
      try {
        this.journal.write(pending);
      } catch (err) {
        this.running = false;
        this.status = "paused";
        this.pauseReason = "final_settlement_checkpoint_failed: live result remains blocked";
        this.emit("log", { level: "error", message: `${this.pauseReason}: ${String(err.message || err)}` });
        this.emit("status", this.status);
        return null;
      }
      // An outage and a settlement are independent gates. Invalidate in-flight
      // watchdog responses and restore the outage checks only after finality.
      this._executionGeneration += 1;
      this._venuePauseBeforeFinal = this._waitingForVenue() ? this.pauseReason : null;
      this._resumeAfterFinal = this.running || Boolean(this._venuePauseBeforeFinal);
      this.finalPending = pending;
      this._settlementContinuation = this.running ? { generation: this._executionGeneration, openTs: null } : null;
      this.running = false;
      this._stopHealth();
      this.status = "paused";
      this.pauseReason = "final_settlement_pending: waiting for Polymarket resolution";
      this.emit("log", { level: "warn", message: `settlement_provisional: ${bet.slug || bet.clientOrderId} awaiting Polymarket resolution` });
      this.emit("status", this.status);
      this._scheduleFinalReconciliation(FINAL_RECONCILE_DELAY_MS);
      return pending;
    }
    const strike = Number(bet.strike);
    const close = Number(bar.close);
    const outcome = outcomeOf(close, strike);
    const won = bet.side === outcome;
    const size = Number(bet.sizeUsd);
    const entry = Number(bet.entryPrice);
    const shares =
      Number(bet.shares) > 0
        ? Number(bet.shares)
        : entry > 0 && entry < 1
          ? size / entry
          : size * (Number(bet.payout) > 1 ? Number(bet.payout) : 2);
    // taker fee is charged in USDC at match time, so it is lost on either outcome
    const fee = Number(bet.feeUsd) > 0 ? Number(bet.feeUsd) : 0;
    const net = (won ? shares - size : -size) - fee;
    const pnl = Decimal(net);
    const settled = {
      ...bet,
      mode: "auto",
      status: net >= -1e-9 ? "win" : "loss",
      outcome,
      settleClose: close,
      settledAt: Date.now(),
      holdMs: Date.now() - bet.placedAt,
      pnl: pnl.toFixed(2),
    };
    try { this._writeSimulatedSettlement(settled); }
    catch (err) { return this._pauseForSettlementWrite(err); }
    this.liveBet = null;
    if (settled.status === "win") this.risk.onWin();
    else this.risk.onLoss(-Number(settled.pnl));
    this._markResult(settled);
    this.status = this.risk.halted ? "halt" : this.running ? "watching" : "stopped";
    this.emit("settled", settled);
    this.notify(
      settled.status,
      settled.status === "win" ? "Win" : "Loss",
      `${settled.side} \u00b7 $${settled.pnl} \u00b7 live`
    );
    if (this.risk.halted) {
      this.running = false;
      this.journal.write({ type: "halt" });
      this.emit("halt", this.risk.snapshot());
      this.notify("halt", "Series halted", `${this.risk.maxSteps} losses \u2014 confirm lot`);
    }
    this.refreshLiveBalance().catch(() => {});
    // Dry runs retain their immediate Binance-close settlement behavior.
    return settled;
  }

  /** A round that closed long ago need not wait for the regular polling delay. */
  expediteFinalReconciliation() {
    if (this._disposed || !this.finalPending || this._finalReconcileBusy) return;
    if (this._finalReconcileTimer) clearTimeout(this._finalReconcileTimer);
    this._finalReconcileTimer = null;
    this._scheduleFinalReconciliation(0);
  }

  /** Keep final-result polling independent of the trading Start/Stop state. */
  _scheduleFinalReconciliation(delayMs = FINAL_RECONCILE_DELAY_MS) {
    if (this._disposed || !this.finalPending || this._finalReconcileTimer) return;
    this._finalReconcileTimer = setTimeout(() => {
      this._finalReconcileTimer = null;
      this.reconcileFinalSettlement().catch((err) => {
        this.emit("log", { level: "error", message: `final_settlement_error: ${String(err.message || err)}` });
      });
    }, Math.max(0, delayMs));
    if (this._finalReconcileTimer && typeof this._finalReconcileTimer.unref === "function") this._finalReconcileTimer.unref();
  }

  async reconcileFinalSettlement({ attempts = FINAL_RECONCILE_ATTEMPTS, delayMs = FINAL_RECONCILE_DELAY_MS, manual = false } = {}) {
    if (this._disposed) return { ok: false, reason: "disposed" };
    if (!this.finalPending) return { ok: false, reason: "no_final_settlement_pending" };
    if (this._finalReconcileBusy) return { ok: false, reason: "final_settlement_pending" };
    this._finalReconcileBusy = true;
    try {
      let left = Math.max(1, Number(attempts) || 1);
      while (this.finalPending && left > 0) {
        if (this._disposed) return { ok: false, reason: "disposed" };
        left -= 1;
        let result = null;
        try {
          if (this.finalPending.slug && typeof this.live.resolvedOutcome === "function") {
            result = await this.live.resolvedOutcome(this.finalPending.slug, this.finalPending.bet);
          }
        } catch (err) {
          if (this._disposed) return { ok: false, reason: "disposed" };
          this.finalPending.lastReason = String(err.code || err.message || "venue_unavailable");
        }
        if (this._disposed) return { ok: false, reason: "disposed" };
        if (result && result.resolved === true && ["UP", "DOWN"].includes(result.outcome)) {
          return this._finalizeLiveSettlement(result.outcome);
        }
        if (left > 0 && !(await this._waitFinalReconciliation(delayMs))) return { ok: false, reason: "disposed" };
      }
      if (this.finalPending) {
        // A one-shot UI probe is not the last attempt of the background resolver.
        if (manual) {
          if (this.finalPending.failed) return { ok: false, reason: "final_settlement_failed" };
          // The scheduled poll may have fired while this request was in flight.
          this._scheduleFinalReconciliation();
          return { ok: false, reason: "final_settlement_pending" };
        }
        return this._failFinalSettlement(this.finalPending.lastReason || "polymarket_outcome_unavailable");
      }
      return { ok: true };
    } finally {
      this._finalReconcileBusy = false;
    }
  }

  _failFinalSettlement(reason) {
    const pending = this.finalPending;
    pending.failed = true;
    pending.failureReason = reason;
    this._resumeAfterFinal = false;
    this._venuePauseBeforeFinal = null;
    this._settlementContinuation = null;
    this.running = false;
    this.status = "paused";
    this.pauseReason = `final_settlement_failed: ${reason}`;
    try {
      this.journal.write({
        type: "settlement_failed", mode: "auto", clientOrderId: pending.clientOrderId, slug: pending.slug, reason,
      });
    } catch { /* retain the in-memory lock if persistence is unavailable */ }
    this.emit("log", { level: "error", message: this.pauseReason });
    this.emit("status", this.status);
    return { ok: false, reason };
  }

  _waitFinalReconciliation(delayMs) {
    if (this._disposed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const wait = { timer: null, resolve: null };
      const finish = (keepPolling) => {
        if (this._finalReconcileWait === wait) this._finalReconcileWait = null;
        wait.resolve = null;
        resolve(keepPolling && !this._disposed);
      };
      wait.resolve = finish;
      const delay = Math.max(0, Number(delayMs) || 0);
      wait.timer = setTimeout(() => finish(true), delay);
      if (delay > 0 && typeof wait.timer.unref === "function") wait.timer.unref();
      this._finalReconcileWait = wait;
    });
  }

  dispose() {
    if (this._disposed) return;
    this._endPaperChartRun();
    this._cancelOrderCheck();
    this._disposed = true;
    this._executionGeneration += 1;
    this._liveBalanceGeneration += 1;
    this._stopHealth();
    if (this._finalReconcileTimer) clearTimeout(this._finalReconcileTimer);
    this._finalReconcileTimer = null;
    if (this._finalReconcileWait) {
      clearTimeout(this._finalReconcileWait.timer);
      this._finalReconcileWait.resolve?.(false);
      this._finalReconcileWait = null;
    }
    this.market.stop?.();
  }

  _finalizeLiveSettlement(outcome) {
    if (this._disposed) return { ok: false, reason: "disposed" };
    const pending = this.finalPending;
    if (!pending) return { ok: false, reason: "no_final_settlement_pending" };
    const bet = pending.bet;
    const found = () => this.journal.restoreEntries.find((entry) =>
      entry.type === "settled" && entry.clientOrderId === pending.clientOrderId && entry.settlementStatus === "final");
    let settled = found();
    if (!settled) {
      const won = bet.side === outcome;
      const size = Number(bet.sizeUsd);
      const entry = Number(bet.entryPrice);
      const shares = Number(bet.shares) > 0
        ? Number(bet.shares)
        : entry > 0 && entry < 1 ? size / entry : size * (Number(bet.payout) > 1 ? Number(bet.payout) : 2);
      const fee = Number(bet.feeUsd) > 0 ? Number(bet.feeUsd) : 0;
      const proceeds = Number(bet.saleProceedsUsd) || 0;
      const sellFee = Number(bet.saleFeeUsd) || 0;
      const net = (won ? shares : 0) + proceeds - size - fee - sellFee;
      const pnl = Decimal(net);
      const row = {
        ...bet,
        feeUsd: (fee + sellFee).toFixed(6),
        mode: "auto",
        // The winner determines the payout for remaining shares, not the
        // profitability of the full position including confirmed sales.
        status: net >= -1e-9 ? "win" : "loss",
        outcome,
        provisionalOutcome: pending.provisionalOutcome,
        barClose: pending.bar && pending.bar.close,
        settledAt: Date.now(),
        settlementStatus: "final",
        settlementSource: "polymarket",
        pnl: pnl.toFixed(2),
      };
      try {
        settled = this.journal.write({ type: "settled", ...row });
      } catch {
        settled = found();
        if (!settled) return this._failFinalSettlement("persistence_failed");
      }
    }
    if (!this._appliedSettlementIds.has(pending.clientOrderId)) {
      if (settled.status === "win") this.risk.onWin();
      else this.risk.onLoss(-Number(settled.pnl));
      this._appliedSettlementIds.add(pending.clientOrderId);
    }
    this.liveBet = null;
    this.finalPending = null;
    if (this._finalReconcileTimer) clearTimeout(this._finalReconcileTimer);
    this._finalReconcileTimer = null;
    // Go on only if nothing but the wait for this result stopped the session.
    const continuation = this._settlementContinuation;
    const resume = this._resumeAfterFinal && !this.running && !this.risk.halted && this.risk.lotConfirmed &&
      String(this.pauseReason || "").startsWith("final_settlement_pending") &&
      (continuation?.generation === this._executionGeneration || Boolean(this._venuePauseBeforeFinal));
    const venuePause = resume && this._venuePauseBeforeFinal;
    this._venuePauseBeforeFinal = null;
    this._resumeAfterFinal = false;
    if (!resume || venuePause) this._settlementContinuation = null;
    this.pauseReason = venuePause || null;
    this._markResult(settled);
    // about to start again: «stopped» is not announced in between (the server would take it for a wish to stop)
    this.status = this.risk.halted ? "halt" : this.running ? "watching" : venuePause ? "paused" : resume ? "warming_up" : "stopped";
    const generation = this._executionGeneration;
    if (!this._emittedSettlementIds.has(settled.clientOrderId)) {
      this._emittedSettlementIds.add(settled.clientOrderId);
      this.emit("settled", settled);
      this.notify(settled.status, settled.status === "win" ? "Win" : "Loss", `${settled.side} · $${settled.pnl} · live · final`);
    }
    if (this.risk.halted) {
      this.running = false;
      this.journal.write({ type: "halt" });
      this.emit("halt", this.risk.snapshot());
    }
    this.refreshLiveBalance().catch(() => {});
    this.emit("status", this.status);
    if (resume && generation === this._executionGeneration) {
      if (venuePause && this._dailyLimitHit()) {
        this.pauseReason = null;
        this._hitDailyLimit();
      } else if (venuePause) {
        this._startHealth();
        this._healthTick().catch(() => {});
      } else this._resumeAfterSettlement(continuation, generation);
    }
    return { ok: true, settled };
  }

  /** The final result is in and the session was trading before the wait: start again, with every check of Start. */
  _resumeAfterSettlement(continuation, generation = this._executionGeneration) {
    Promise.resolve()
      .then(() => generation === this._executionGeneration && this.start({ confirmLive: true }, continuation))
      .then((result) => {
        if (generation !== this._executionGeneration) return;
        if (result && result.ok) {
          this.emit("log", { level: "info", message: "auto_resumed: trading goes on after the final settlement" });
          // Serialize with incoming closes. A newer bar handled by the resumed
          // session wins over an older candidate captured while it was paused.
          return this._queueBarWork(() => this._evaluateSettlementBar(continuation));
        }
        const reason = (result && result.reason) || "start_refused";
        this._resumeNotStarted();
        this.emit("log", { level: "warn", message: `auto_resume_refused: ${reason}` });
        this.notify("halt", "Auto not resumed", String(reason));
      })
      .catch((err) => {
        if (this._settlementContinuation === continuation && continuation.generation === this._executionGeneration) {
          this.pause(`processing_error: ${String(err.message || err)}`);
          this._resumeNotStarted();
        }
        this.emit("log", { level: "error", message: `auto_resume_error: ${String(err.message || err)}` });
      })
      .finally(() => {
        if (this._settlementContinuation === continuation) this._settlementContinuation = null;
      });
  }

  _evaluateSettlementBar(continuation) {
    if (!this.running || this._settlementContinuation !== continuation ||
        continuation.generation !== this._executionGeneration) return;
    const bars = this.market.bars;
    const index = bars.length - 1;
    const bar = bars[index];
    if (!bar || bar.closed === false) return;
    if (continuation.openTs != null && bar.openTs < continuation.openTs) return;
    if (this.lastHandledOpenTs == null || bar.openTs > this.lastHandledOpenTs) {
      this.lastHandledOpenTs = bar.openTs;
    }
    return this._evaluateEntryBar(bar, bars, index, true);
  }

  _signalDeadline(bar, index, resumed) {
    if (!resumed || index !== this.market.bars.length - 1) return Infinity;
    const interval = INTERVAL_MS[this.settings.timeframe || "15m"] || 900_000;
    return (bar.closeTs || bar.openTs + interval - 1) + interval + 1;
  }

  _resumeNotStarted() {
    if (this.running || this.status !== "warming_up") return;
    this.status = "stopped";
    this.emit("status", this.status);
  }

  _writeReplayCheckpoint(row) {
    // The audit append can fail after the replay checkpoint is already durable.
    const prior = this.journal.restoreEntries;
    try { this.journal.write(row); }
    catch (err) {
      const next = this.journal.restoreEntries;
      if (next === prior || !Object.entries(row).every(([key, value]) => next.at(-1)?.[key] === value)) throw err;
    }
  }

  _endPaperChartRun() {
    const run = this._activePaperChartRun;
    this._activePaperChartRun = null;
    if (!run?.balanceBefore) return; // No confirmed entries for this run.
    try {
      this.journal.write({ type: "paper_run_end", runId: run.id, endedAt: Date.now() });
    } catch { /* A missing chart timestamp must not prevent Stop or settlement. */ }
  }

  _writeSimulatedSettlement(settled) {
    const start = settled.paperChartRun?.balanceBefore;
    const paperRunPnl = start == null ? undefined : Decimal(settled.balanceAfter).sub(Decimal(start)).toFixed(2);
    this._writeReplayCheckpoint(paperRunPnl === undefined
      ? { type: "settled", ...settled }
      : { type: "settled", ...settled, paperRunPnl });
  }

  _pauseForSettlementWrite(err) {
    this._endPaperChartRun();
    this.running = false;
    this._executionGeneration += 1;
    this._stopHealth();
    this.status = "paused";
    this.pauseReason = "settlement_checkpoint_failed: position remains open";
    this.emit("log", { level: "error", message: `${this.pauseReason}: ${String(err.message || err)}` });
    this.emit("status", this.status);
    return null;
  }

  _settleIfOpen(bar) {
    const bet = this.openBet();
    if (bet && bet.roundCloseTs && bar.closeTs > bet.roundCloseTs) {
      const target = this.market.bars.find((b) => b.closeTs === bet.roundCloseTs);
      if (!target) {
        this.pause("missing_settlement_bar: waiting for the original round candle");
        return null;
      }
      bar = target;
    }
    if (this.mode === "auto") return this._settleLive(bar);
    if (!this.paper.openBet) return null;
    let settled;
    try { settled = this.paper.settle(bar, (row) => this._writeSimulatedSettlement(row)); }
    catch (err) { return this._pauseForSettlementWrite(err); }
    if (!settled) return null;
    if (settled.status === "win") this.risk.onWin();
    else this.risk.onLoss(-Number(settled.pnl));
    this.status = this.risk.halted ? "halt" : this.running ? "watching" : "stopped";
    this.emit("settled", settled);
    this.notify(
      settled.status,
      settled.status === "win" ? "Win" : "Loss",
      `${settled.side} · $${settled.pnl} · bal $${settled.balanceAfter}`
    );
    if (this.risk.halted) {
      this._endPaperChartRun();
      this.running = false;
      this.journal.write({ type: "halt" });
      this.emit("halt", this.risk.snapshot());
      this.notify("halt", "Series halted", `${this.risk.maxSteps} losses — confirm lot`);
    }
    return settled;
  }

  async onBarClose(bar) {
    return this._queueBarWork(() => this._processBarClose(bar));
  }

  _queueBarWork(work) {
    const next = this._barQueue.then(work);
    this._barQueue = next.catch(() => {});
    return next;
  }

  async _processBarClose(bar) {
    if (this.markers.length > HISTORY_BARS) this.markers.splice(0, this.markers.length - HISTORY_BARS);
    const bars = this.market.bars;
    let index = bars.findIndex((b) => b.openTs === bar.openTs);
    if (index < 0) {
      bars.push(bar);
      bars.sort((a, b) => a.openTs - b.openTs);
      index = bars.findIndex((b) => b.openTs === bar.openTs);
    }

    if (this.lastHandledOpenTs != null && bar.openTs <= this.lastHandledOpenTs) {
      return;
    }
    this.lastHandledOpenTs = bar.openTs;
    this._settleIfOpen(bar);

    if (!this.running) {
      const continuation = this._settlementContinuation;
      // While the authoritative result is awaited, this close is the newest
      // signal candidate. Nothing older is traded retrospectively.
      if (continuation?.generation === this._executionGeneration && this.finalPending && bar.closed !== false) {
        continuation.openTs = bar.openTs;
      }
      return;
    }
    // A fresh close handled by the resumed session supersedes the candidate
    // captured while it was paused: it must not be evaluated twice.
    if (this._settlementContinuation) this._settlementContinuation = null;
    return this._evaluateEntryBar(bar, bars, index);
  }

  async _evaluateEntryBar(bar, bars, index, resumed = false) {
    const interval = INTERVAL_MS[this.settings.timeframe || "15m"] || 900_000;
    if (bar.recovered && Date.now() >= bar.openTs + 2 * interval) {
      this.journal.write({ type: "skip", reason: "expired_recovered_signal", openTs: bar.openTs });
      return;
    }
    if (this._dailyLimitHit()) {
      this._hitDailyLimit();
      return;
    }
    if (this.risk.halted) {
      this.status = "halt";
      this.emit("status", this.status);
      return;
    }
    if (bars.length < this._slowPeriod()) {
      this.status = "warming_up";
      this.emit("status", this.status);
      return;
    }
    if (this.openBet()) return;

    const firstRequired = Math.max(0, index - Math.max(this._slowPeriod(), confirmCountOf(this.settings) + 2) + 1);
    for (let i = firstRequired + 1; i <= index; i += 1) {
      if (bars[i].openTs - bars[i - 1].openTs !== interval) {
        this.journal.write({ type: "skip", reason: "history_gap", openTs: bar.openTs });
        this.status = "warming_up";
        return;
      }
    }

    const ev = this.strategy().evaluate(bars, index, this._evalOptions());
    this.lastEval = { ...ev, bar };
    if (!ev.signal) {
      this.risk.onSkip();
      this.status = "watching";
      this.journal.write({
        type: "skip",
        reason: ev.reason,
        openTs: bar.openTs,
        o: bar.open,
        h: bar.high,
        l: bar.low,
        c: bar.close,
        ma20: ev.ma20,
        ma200: ev.ma200,
        signal: ev.signal,
      });
      this.emit("skip", this.lastEval);
      return;
    }
    // The result may resolve after more than one bar has closed. The pattern
    // is still valid, but its round is over: do not chase it.
    if (Date.now() >= this._signalDeadline(bar, index, resumed)) {
      this.risk.onSkip();
      this.status = "watching";
      this.journal.write({
        type: "skip", reason: "expired_settlement_signal", openTs: bar.openTs,
        signal: ev.signal, ma20: ev.ma20, ma200: ev.ma200,
      });
      this.emit("skip", { ...ev, reason: "expired_settlement_signal", bar });
      return;
    }
    await this._openFromSignal(ev, bar);
  }

  async _openFromSignal(ev, bar) {
    if (this._opening || this.journal.pendingOrder()) return null;
    this._opening = true;
    try {
      return await this._executeSignal(ev, bar);
    } finally {
      this._opening = false;
    }
  }

  _pauseUnknownOrder({ watch = false } = {}) {
    this._executionGeneration += 1;
    this._endPaperChartRun();
    this.running = false;
    this._stopHealth();
    this.pauseReason = "order_outcome_unknown: check the order on Polymarket before resuming";
    this.status = "paused";
    // Armed before the events go out: they must already say that the session intends to go on.
    if (watch) this._watchUnknownOrder();
    this.emit("log", { level: "error", message: this.pauseReason });
    this.emit("status", this.status);
  }

  _orderCheckPending() {
    const check = this._orderCheck;
    return Boolean(check && !this._disposed && check.generation === this._executionGeneration &&
      this.journal.pendingOrder() === check.pending);
  }

  _cancelOrderCheck() {
    if (this._orderCheck) clearTimeout(this._orderCheck.timer);
    this._orderCheck = null;
  }

  /**
   * A running session lost the outcome of its entry order. The venue often proves it minutes later, so keep reading
   * it (never posting or cancelling) under the same lock. Once proven, the result is booked by the Check order path
   * and the session starts again with every check of Start. Stop or any other execution change drops the watch.
   */
  _watchUnknownOrder() {
    this._cancelOrderCheck();
    const pending = this.journal.pendingOrder();
    if (!pending || pending.test || pending.action === "SELL") return;
    const check = { pending, generation: this._executionGeneration, attempts: 0, timer: null };
    const next = () => {
      check.timer = setTimeout(tick, this.orderCheckMs);
      check.timer.unref?.();
    };
    const tick = async () => {
      if (this._orderCheck !== check || !this._orderCheckPending()) return;
      const orderId = (pending.prepared || pending.evidence)?.orderId;
      check.attempts += 1;
      try {
        const inspected = orderId ? await this.inspectPendingOrder() : null;
        if (this._orderCheck !== check || !this._orderCheckPending()) return;
        if (inspected?.ok && ["canceled_unfilled", "filled"].includes(inspected.kind)) {
          let resolved;
          this._resolvingForResume = true;
          try {
            resolved = await this.resolvePendingOrder({
              clientOrderId: pending.clientOrderId, orderId, confirm: true,
              expectedKind: inspected.kind === "canceled_unfilled" ? inspected.kind : undefined,
            });
          } finally { this._resolvingForResume = false; }
          if (this._orderCheck !== check || check.generation !== this._executionGeneration) return;
          if (resolved.ok) {
            this._orderCheck = null;
            const result = await this.start({ confirmLive: true });
            if (result?.ok) {
              this.emit("log", { level: "info", message: `auto_resumed: order outcome proven (${inspected.kind}), the series continues` });
            } else if (result?.reason !== "final_settlement_pending") {
              this.notify("halt", "Auto not resumed", String(result?.reason || "start_refused"));
              this.emit("status", this.status);
            }
            return;
          }
        }
      } catch (err) {
        this.emit("log", { level: "warn", message: `order_check_error: ${String(err.message || err)}` });
      }
      if (this._orderCheck !== check) return;
      if (check.attempts < this.orderCheckLimit) return next();
      this._orderCheck = null;
      this.notify("halt", "Order still unproven", "Automatic checks ended. Use Check order.");
      this.emit("status", this.status);
    };
    this._orderCheck = check;
    next();
  }

  async inspectPendingOrder() {
    const pending = this.journal.pendingOrder();
    if (!pending) return { ok: false, reason: "no_pending_order" };
    const savedZero = this.journal.restoreEntries.find(row => row.type === "order_reconciled_unfilled" && row.clientOrderId === pending.clientOrderId &&
      row.orderId === (pending.prepared || pending.evidence)?.orderId);
    if (savedZero) return { ok: true, kind: "canceled_unfilled", evidence: savedZero.resolutionEvidence };
    if (typeof this.live.inspectOrder !== "function") return { ok: false, reason: "unsupported_inspection" };
    try {
      return await this.live.inspectOrder(pending);
    } catch (err) {
      return { ok: false, reason: String(err.code || err.message || "inspection_failed") };
    }
  }

  _finishUnfilledOrder(pending, orderId, inspected) {
    const clientOrderId = pending.clientOrderId;
    const e = inspected?.evidence;
    const prepared = pending.prepared || pending.evidence;
    if (!prepared || !/^0x[a-f0-9]{64}$/i.test(orderId) || prepared.orderId !== orderId || e?.orderId !== orderId ||
        !e.maker || e.maker !== prepared.maker || !e.tokenId || e.tokenId !== prepared.tokenId ||
        !["CANCELED", "CANCELLED", "CANCELED_MARKET_RESOLVED", "CLOSED_ROUND_NO_TRADES"].includes(e.status) || e.matched !== 0 ||
        !Array.isArray(e.tradeIds) || e.tradeIds.length || Number(pending.observedMatched || 0) > 0 || this.openBet()) {
      return { ok: false, reason: "invalid_zero_fill_evidence" };
    }
    if (this.journal.restoreEntries.some(row => ["order_sent", "test_order"].includes(row.type) && row.clientOrderId === clientOrderId)) {
      return { ok: false, reason: "conflicting_fill_evidence" };
    }
    const find = () => this.journal.restoreEntries.find(row => row.type === "order_reconciled_unfilled" && row.clientOrderId === clientOrderId && row.orderId === orderId);
    let recorded = find();
    if (!recorded) {
      try { recorded = this.journal.write({ type: "order_reconciled_unfilled", clientOrderId, orderId, resolutionEvidence: e }); }
      catch { recorded = find(); }
      if (!recorded) return { ok: false, reason: "persistence_failed" };
    }
    try { this.journal.completeOrder(clientOrderId); }
    catch { return { ok: false, reason: "persistence_failed" }; }
    this.running = false;
    this._stopHealth();
    this.pauseReason = null;
    this.status = this.risk.halted ? "halt" : "stopped";
    if (!this._resolvingForResume) this.emit("status", this.status);
    return { ok: true, kind: "canceled_unfilled", state: this.snapshot() };
  }

  async resolvePendingOrder({ clientOrderId, orderId, confirm = false, expectedKind } = {}) {
    const pending = this.journal.pendingOrder();
    if (!pending) {
      const existing = this.journal.restoreEntries.find((entry) =>
        ["order_sent", "test_order", "order_reconciled_unfilled"].includes(entry.type) && entry.clientOrderId === clientOrderId);
      if (existing && (!orderId || existing.orderId === orderId)) return { ok: true, alreadyResolved: true, order: existing };
      return { ok: false, reason: "no_pending_order" };
    }
    if (this._opening || this._saleClosing) return { ok: false, reason: "order_submission_in_progress" };
    if (pending.action === "SELL") return this._resolveSale({ clientOrderId, orderId, confirm });
    if (pending.clientOrderId !== clientOrderId) return { ok: false, reason: "client_order_id_mismatch" };
    if (confirm !== true || !orderId) return { ok: false, reason: "confirmation_required" };
    const savedZero = this.journal.restoreEntries.find(row => row.type === "order_reconciled_unfilled" && row.clientOrderId === clientOrderId && row.orderId === orderId);
    if (savedZero && expectedKind === "canceled_unfilled") return this._finishUnfilledOrder(pending, orderId, { evidence: savedZero.resolutionEvidence });
    const inspected = await this.inspectPendingOrder();
    if (this.journal.pendingOrder() !== pending || this._opening) {
      return { ok: false, reason: "pending_order_changed" };
    }
    if (expectedKind === "canceled_unfilled" || inspected?.kind === "canceled_unfilled") {
      if (expectedKind !== "canceled_unfilled" || !inspected?.ok || inspected.kind !== expectedKind) {
        return { ok: false, reason: inspected?.reason || "reconciliation_kind_changed" };
      }
      return this._finishUnfilledOrder(pending, orderId, inspected);
    }
    if (!inspected || inspected.ok !== true) return { ok: false, reason: (inspected && inspected.reason) || "inspection_failed" };
    if (inspected.kind !== "filled" || !inspected.order || !inspected.evidence) {
      return { ok: false, reason: inspected.kind === "not_found" ? "not_found" : (inspected.reason || "not_filled") };
    }
    const order = inspected.order;
    const evidence = inspected.evidence;
    if (String(evidence.orderId || "") !== String(orderId) || String(order.orderId || "") !== String(orderId)) {
      return { ok: false, reason: "order_id_mismatch" };
    }
    const sizeUsd = Number(order.sizeUsd);
    const price = Number(order.price);
    const shares = Number(order.shares);
    const feeUsd = Number(order.feeUsd);
    const side = String(order.side || "").toUpperCase();
    if (!["UP", "DOWN"].includes(side) || (pending.side && side !== pending.side) ||
        !(sizeUsd > 0) || !(price > 0 && price < 1) || !(shares > 0) ||
        !(feeUsd >= 0) || !Number.isFinite(feeUsd) || !order.slug) {
      return { ok: false, reason: "invalid_fill_evidence" };
    }
    const durable = {
      ...pending,
      mode: "auto",
      dryRun: false,
      side,
      sizeUsd: String(order.sizeUsd),
      price,
      shares,
      feeUsd: String(order.feeUsd),
      orderId,
      tokenId: order.tokenId || pending.evidence?.tokenId || null,
      slug: order.slug,
      entryPrice: price,
      placedAt: Date.now(),
      status: "open",
      resolvedFromUnknown: true,
      resolutionEvidence: evidence,
    };
    const event = pending.test
      ? { type: "test_order", ...durable, roundCloseTs: pending.roundCloseTs }
      : {
          type: "order_sent",
          ...durable,
          roundOpenTs: pending.roundOpenTs || (pending.round && pending.round.openTs),
          roundCloseTs: pending.roundCloseTs || (pending.round && pending.round.closeTs),
          strike: pending.strike ?? (pending.round && pending.round.strike),
        };
    let persisted = this.journal.restoreEntries.find((entry) => entry.type === event.type && entry.clientOrderId === clientOrderId);
    if (!persisted) {
      try {
        persisted = this.journal.write(event);
      } catch (err) {
        persisted = this.journal.restoreEntries.find((entry) => entry.type === event.type && entry.clientOrderId === clientOrderId);
        if (!persisted) return { ok: false, reason: "persistence_failed" };
      }
    }
    if (pending.test) {
      this.lastTestOrder = persisted;
    } else {
      this.liveBet = {
        dryRun: false,
        clientOrderId,
        side,
        sizeUsd: durable.sizeUsd,
        payout: shares / sizeUsd,
        entryPrice: price,
        shares,
        feeUsd: durable.feeUsd,
        orderId,
        tokenId: durable.tokenId,
        slug: durable.slug,
        strike: durable.strike,
        roundOpenTs: durable.roundOpenTs,
        roundCloseTs: durable.roundCloseTs,
        placedAt: durable.placedAt,
        setup: durable.setup || null,
        status: "open",
      };
    }
    try {
      this.journal.completeOrder(clientOrderId);
    } catch {
      // The durable fill row is sufficient to safely finish this on retry.
    }
    this.running = false;
    this._stopHealth();
    this.pauseReason = null;
    this.status = this.risk.halted ? "halt" : (pending.test ? "stopped" : "waiting_settlement");
    this.emit("log", { level: "info", message: `order_reconciled: ${clientOrderId} ${pending.test ? "test" : "live"} fill restored; press Start to resume` });
    this.emit("status", this.status);
    return { ok: true, order: persisted, state: this.snapshot() };
  }

  // Close at the currently executable book price. Any ambiguous result remains
  // durably locked; a second order is never sent until venue evidence is final.
  async closePositionForReset() {
    if (this._saleClosing || this._opening || this._starting || this.finalPending || this._finalReconcileBusy || this._testPositionActive())
      return { ok: false, reason: "execution_busy" };
    if (this.journal.pendingOrder()) return { ok: false, reason: "order_pending" };
    this.stop();
    if (this.paper.openBet) return { ok: false, reason: "paper_position_open" };
    const bet = this.liveBet;
    if (!bet) return { ok: true, complete: true };
    if (bet.dryRun) return { ok: false, reason: "dry_position_open" };
    if (!positionReady(bet) || typeof this.live.submitSale !== "function")
      return { ok: false, reason: "sale_not_ready" };
    this._saleClosing = true;
    const clientOrderId = `reset-sale-${crypto.randomUUID()}`;
    try {
      this.journal.beginOrder({ mode: "auto", action: "SELL", clientOrderId, positionId: bet.clientOrderId });
      const generation = this._executionGeneration;
      const result = await this.live.submitSale({ tokenId: bet.tokenId, shares: bet.shares,
        isActive: () => !this._disposed && generation === this._executionGeneration,
        onPrepared: (evidence) => this.journal.attachOrderEvidence(clientOrderId, evidence) });
      if (!result?.ok) {
        if (!result?.ambiguous) this.journal.completeOrder(clientOrderId);
        else this._pauseUnknownOrder();
        return { ok: false, reason: result?.reason || "sale_failed" };
      }
      return await this._resolveSale({ clientOrderId, orderId: result.evidence.orderId, confirm: true });
    } catch {
      // Even a local exception might have happened after submission. Keep lock.
      this._pauseUnknownOrder();
      return { ok: false, reason: "sale_outcome_unknown" };
    } finally { this._saleClosing = false; }
  }

  async _resolveSale({ clientOrderId, orderId, confirm }) {
    const pending = this.journal.pendingOrder();
    if (!pending || pending.action !== "SELL") return { ok: false, reason: "no_pending_sale" };
    if (pending.clientOrderId !== clientOrderId) return { ok: false, reason: "client_order_id_mismatch" };
    if (confirm !== true || !orderId || orderId !== pending.evidence?.orderId) return { ok: false, reason: "confirmation_required" };
    const find = () => this.journal.restoreEntries.find(e => ["sale_progress", "settled"].includes(e.type) && e.saleClientOrderId === clientOrderId);
    let recorded = find();
    if (!recorded) {
      if (!this.liveBet || this.liveBet.clientOrderId !== pending.positionId || this.finalPending)
        return { ok: false, reason: "sale_position_mismatch" };
      const inspected = await this.inspectPendingOrder();
      // A concurrent resolver may have consumed this intent while we read venue evidence.
      if (this.journal.pendingOrder() !== pending) return { ok: false, reason: "pending_order_changed" };
      if (!inspected?.ok || inspected.kind !== "sold" || inspected.sale?.orderId !== orderId || inspected.evidence?.orderId !== orderId)
        return { ok: false, reason: inspected?.reason || "sale_unconfirmed" };
      recorded = find();
      if (!recorded) {
        const calculated = applySale(this.liveBet, inspected.sale);
        if (!calculated.ok) return calculated;
        const row = calculated.complete
          ? { type: "settled", ...calculated.settled, saleClientOrderId: clientOrderId, saleEvidence: inspected.evidence }
          : { type: "sale_progress", mode: "auto", saleClientOrderId: clientOrderId, positionId: pending.positionId,
              bet: calculated.bet, saleEvidence: inspected.evidence };
        try { recorded = this.journal.write(row); } catch { recorded = find(); }
        if (!recorded) return { ok: false, reason: "persistence_failed" };
      }
    }
    if (recorded.type === "settled") {
      if (!this._appliedSettlementIds.has(pending.positionId)) {
        if (recorded.status === "win") this.risk.onWin(); else this.risk.onLoss(-Number(recorded.pnl));
        this._appliedSettlementIds.add(pending.positionId);
      }
      this.liveBet = null;
    } else this.liveBet = { ...recorded.bet };
    try { this.journal.completeOrder(clientOrderId); } catch { /* checkpoint allows safe retry */ }
    this.running = false;
    this._stopHealth();
    this.pauseReason = null;
    this.status = this.liveBet ? "waiting_settlement" : this.risk.halted ? "halt" : "stopped";
    this.emit("status", this.status);
    return { ok: true, complete: !this.liveBet, remainingShares: this.liveBet?.shares || "0", state: this.snapshot() };
  }

  async _executeSignal(ev, bar) {
    const generation = this._executionGeneration;
    if (this.mode === "auto" && this._testPositionActive()) return null;
    if (this.openBet()) return null;
    if (!this.risk.canOpen()) {
      this.status = this.risk.halted ? "halt" : "watching";
      this.emit("status", this.status);
      return null;
    }
    if (this.mode === "auto" && !this.isDryRun() && this._feedDegraded()) {
      // Trade on, but record that this signal came from Binance.US candles.
      const feed = this._feedStatus();
      this.journal.write({ type: "data_health", event: "signal_on_binance_us", signal: ev.signal, openTs: bar.openTs, rest: feed?.rest || null, ws: feed?.ws || null });
      this.emit("log", { level: "warn", message: "signal_on_binance_us: this signal comes from Binance.US candles; trading continues" });
    }
    const interval = INTERVAL_MS[this.settings.timeframe || "15m"] || 900_000;
    const sClose = bar.closeTs || bar.openTs + interval - 1;
    const round = {
      strike: bar.close,
      openTs: sClose + 1,
      closeTs: sClose + interval,
    };
    // The stake depends on the entry price (recovery sizing), so price first.
    const quote = await this._quoteFor(ev.signal, round);
    if (generation !== this._executionGeneration) return null;
    if (this.mode === "auto" && !quote) {
      // No price means no order: say so and count it, never skip rounds silently.
      this.journal.write({ type: "skip", reason: "venue_unavailable", signal: ev.signal, openTs: bar.openTs });
      this.notify("halt", "Round skipped", `${ev.signal}: Polymarket quote unavailable`);
      this.status = "watching";
      this._venueFailed("no quote at signal");
      return null;
    }
    if (this.mode === "auto") this._venueOk();
    const schedule = quote ? { rate: quote.feeRate, exponent: quote.feeExponent } : undefined;
    const maxPrice = maxEntryPriceOf(this.settings.maxEntryPrice);
    const isRestingLimit = this.mode === "auto" && this.settings.entryStyle === "limit";
    if (quote && maxPrice < 1 && Number(quote.price) > maxPrice && !isRestingLimit) {
      this.risk.onSkip();
      this.status = "watching";
      this.journal.write({ type: "skip", reason: "price_above_max", price: quote.price, maxEntryPrice: maxPrice, signal: ev.signal, openTs: bar.openTs });
      this.emit("log", { level: "info", message: `skip_price: ${ev.signal} ask ${quote.price} > ${maxPrice}` });
      this.emit("skip", { ...ev, reason: "price_above_max", bar });
      return null;
    }
    const entryPrice = quote
      ? (isRestingLimit && maxPrice < 1 ? Math.min(Number(quote.price), maxPrice) : Number(quote.price))
      : undefined;
    const planned = this.risk.size(entryPrice, schedule).toFixed(2);
    const maxTotalCostUsd = this._entryBudget();
    // The venue refuses an order below its minimum lot (5 shares by default). Sizing
    // below it used to raise below_min_size at submission and pause Auto, so a stake
    // that merely needed the lot floor stopped trading for the rest of the session.
    // Paper books any size and only warns about the live lot; the floor is a live rule.
    const lot = this.mode === "auto"
      ? this._lotFloor(quote, entryPrice, planned, maxTotalCostUsd, { maxPrice, orderType: isRestingLimit ? "GTC" : "FAK" })
      : { ok: true, size: planned, raised: false };
    if (!lot.ok) {
      this.risk.onSkip();
      this.status = "watching";
      this.journal.write({
        type: "skip", reason: lot.reason, signal: ev.signal, openTs: bar.openTs,
        plannedUsd: planned, minStakeUsd: lot.minStakeUsd, minOrderSize: lot.minOrderSize,
        price: entryPrice ?? null,
      });
      this.emit("log", {
        level: "warn",
        message: `skip_lot: stake $${planned} is under the $${lot.minStakeUsd} minimum lot (${lot.minOrderSize} shares at ${entryPrice ?? "?"})`,
      });
      this.emit("skip", { ...ev, reason: lot.reason, bar });
      return null;
    }
    const size = lot.size;
    if (lot.raised) {
      this.journal.write({ type: "stake_raised_to_lot", plannedUsd: planned, sizeUsd: size, minOrderSize: lot.minOrderSize, price: entryPrice ?? null });
      this.emit("log", {
        level: "info",
        message: `stake_to_lot: $${planned} raised to $${size} for the ${lot.minOrderSize}-share minimum at ${entryPrice ?? "?"}`,
      });
    }
    const lossCost = Math.ceil((lot.estimatedCost ?? Number(size) * perDollar(entryPrice, schedule).loss) * 100 - 1e-9) / 100;
    if (lossCost > maxTotalCostUsd + 1e-9) {
      this.pause("budget_exceeded: stake and fee exceed the remaining series or daily budget");
      this.journal.write({ type: "budget_blocked", sizeUsd: size, lossCost, remainingUsd: maxTotalCostUsd });
      return null;
    }
    if (this.risk.isCapped(entryPrice, schedule)) {
      const needed = this.risk.rawSize(entryPrice, schedule).toFixed(2);
      this.journal.write({ type: "stake_capped", needed, cap: this.risk.maxStakeUsd, step: this.risk.step });
      this.emit("log", { level: "warn", message: `stake_capped: needed $${needed}, cap $${this.risk.maxStakeUsd} — a win may not recover the series` });
    }
    const clientOrderId = `${new Date(bar.openTs).toISOString().slice(0, 10)}-${this.settings.timeframe || "15m"}-${bar.openTs}-${ev.signal}-${this.risk.step}`;
    const setup = this.setupAttribution();
    const marker = {
      time: Math.floor(round.openTs / 1000),
      side: ev.signal,
      size,
      virtual: this.mode !== "auto",
    };
    this.journal.write({
      type: "setup",
      reason: ev.reason,
      openTs: bar.openTs,
      o: bar.open,
      h: bar.high,
      l: bar.low,
      c: bar.close,
      ma20: ev.ma20,
      ma200: ev.ma200,
      signal: ev.signal,
    });
    this.notify("setup", `${ev.signal} setup`, `${this.strategy().name} · $${size} · S+1`);

    if (this.mode === "auto") {
      // Live trading path — requires L2 + privateKey in the venue
      const liveReady = typeof this.live.hasPrivateKey === "function"
        ? this.live.hasPrivateKey()
        : Boolean(this.settings.privateKey);

      if (!liveReady) {
        this.journal.write({ type: "auto_blocked", reason: "no_private_key" });
        this.emit("log", { level: "warn", message: "auto_blocked: privateKey not set" });
        this.status = "watching";
        this.markers.push({ ...marker, virtual: true });
        this.emit("signal", { ...ev, paper: true, size });
        return null;
      }

      let accepted = false;
      try {
        this.status = "order_sent";
        this.emit("status", this.status);
        const dryRun = this.isDryRun();
        if (!dryRun) this.journal.beginOrder({
          mode: "auto", dryRun: false, clientOrderId, side: ev.signal, sizeUsd: size,
          round, strike: round.strike, roundOpenTs: round.openTs, roundCloseTs: round.closeTs,
          setup,
          feeRate: quote && quote.feeRate, feeExponent: quote && quote.feeExponent,
        });
        const liveParams = {
          side: ev.signal,
          sizeUsd: size,
          clientOrderId,
          round,
          dryRun,
          maxPrice,
          raiseToMinLot: true,
          maxStakeUsd: this.risk.maxStakeUsd,
          maxTotalCostUsd,
          isActive: () => generation === this._executionGeneration,
          onPrepared: (evidence) => {
            if (!dryRun) this.journal.attachOrderEvidence(clientOrderId, evidence);
          },
        };
        // A resting entry is the same order, held on the book instead of killed at submit.
        const order = this.settings.entryStyle === "limit"
          ? await this._restingEntry({ params: liveParams, side: ev.signal, round, clientOrderId })
          : await this.live.marketBuy(liveParams);
        accepted = true;
        this.orderRejects = 0;
        this.fundingSkips = 0;
        if (order.fokRetried) this.emit("log", { level: "warn", message: "order_retried: first order was not filled, placed again on a fresh book" });
        if (order.sizedToBalance) {
          // The wallet could not cover the planned stake, so the order went out at what it
          // held — a smaller position in the same round instead of a skipped one.
          this.journal.write({ type: "order_sized_to_balance", requested: size, sizeUsd: order.sizeUsd, balanceUsd: order.balanceUsd ?? null });
          this.emit("log", { level: "warn", message: `order_sized_to_balance: $${order.sizeUsd} of $${size} — the wallet held $${order.balanceUsd ?? "?"}` });
        }
        if (order.partial) {
          this.journal.write({ type: "partial_fill", requested: size, filled: order.sizeUsd, shares: order.shares });
          this.emit("log", { level: "warn", message: `partial_fill: $${order.sizeUsd} of $${size} filled, booked as filled` });
        }
        const placedAt = Date.now();
        this.liveBet = {
          dryRun,
          clientOrderId,
          side: ev.signal,
          sizeUsd: order.sizeUsd || size,
          payout: order.payout || (quote && quote.payout) || null,
          entryPrice: order.price || (quote && quote.price) || null,
          shares: order.shares || null,
          feeUsd: order.feeUsd || null,
          orderId: order.orderId || null,
          tokenId: order.tokenId || (quote && quote.tokenId) || null,
          slug: order.slug || (quote && quote.slug) || null,
          strike: round.strike,
          roundOpenTs: round.openTs,
          roundCloseTs: round.closeTs,
          placedAt,
          status: "open",
          setup,
        };
        this.markers.push({ ...marker, size: Number(this.liveBet.sizeUsd).toFixed(2) });
        this.journal.write({
          type: "order_sent", ...order, mode: "auto", dryRun, clientOrderId,
          strike: round.strike, roundOpenTs: round.openTs, roundCloseTs: round.closeTs, placedAt,
          setup,
        });
        this.journal.completeOrder(clientOrderId);
        this.status = "waiting_settlement";
        this.emit("order", { ...order, setup, live: !dryRun });
        this.notify(
          "order",
          `${dryRun ? "Dry run" : "Live"} ${ev.signal}`,
          `$${order.sizeUsd || size} @ ${order.price || "?"} · strike ${Number(bar.close).toFixed(2)}`
        );
        return order;
      } catch (err) {
        if (!err.ambiguous && !accepted) this.journal.completeOrder(clientOrderId);
        if (err && ["resting_unfilled", "below_min_stake", "price_above_max"].includes(err.code)) {
          this.risk.onSkip();
          this.status = "watching";
          this.journal.write({ type: "skip", reason: err.code, signal: ev.signal, openTs: bar.openTs });
          this.emit("skip", { ...ev, reason: err.code, bar });
          return null;
        }
        const message = String(err.message || err);
        const wasRunning = this.running;
        this.journal.write({ type: "order_error", mode: "auto", code: err.code || null, message });
        this.status = "watching";
        this.emit("log", { level: "error", message: `live_order_error: ${message}` });
        this._onOrderError(err, message);
        if (err.code === "budget_exceeded") this.pause("budget_exceeded: refreshed order cost exceeds the remaining budget");
        if (err.ambiguous || accepted) this._pauseUnknownOrder({ watch: wasRunning });
        return null;
      }
    }

    // Paper path. The first fill starts the ledger baseline, so a restored
    // position settling before this run's first fill is never counted in it.
    const paperRun = this._activePaperChartRun;
    const balanceBefore = this.paper.balance.toFixed(2);
    try {
      this.status = "order_sent";
      const order = await this.paper.marketBuy({
        side: ev.signal,
        sizeUsd: size,
        clientOrderId,
        round,
        price: quote ? quote.price : null,
        feeRate: quote ? quote.feeRate : null,
        feeExponent: quote ? quote.feeExponent : null,
        quoteSource: quote ? "polymarket" : "assumed_0.50",
      });
      this.paper.openBet.setup = setup;
      this.paper.openBet.paperMarket = { symbol: this.settings.symbol || "BTCUSDT", timeframe: this.settings.timeframe || "15m" };
      if (paperRun) {
        paperRun.balanceBefore ??= balanceBefore;
        this.paper.openBet.paperChartRun = { ...paperRun, pnlBeforeFill: Decimal(balanceBefore).sub(Decimal(paperRun.balanceBefore)).toFixed(2) };
      }
      const attributedOrder = { ...order, setup, paperMarket: this.paper.openBet.paperMarket,
        paperChartRun: this.paper.openBet.paperChartRun };
      if (quote && Number(quote.minOrderSize) > 0 && Number(order.shares) < Number(quote.minOrderSize)) {
        // Paper still books it, but the same lot would be refused live.
        const minUsd = (Number(quote.minOrderSize) * Number(order.entryPrice)).toFixed(2);
        this.journal.write({ type: "paper_below_live_min", shares: order.shares, minOrderSize: quote.minOrderSize, minUsd });
        this.emit("log", {
          level: "warn",
          message: `paper_below_live_min: ${order.shares} shares < ${quote.minOrderSize}; live needs at least $${minUsd}`,
        });
      }
      this.journal.write({ type: "order_sent", ...attributedOrder });
      this.status = "waiting_settlement";
      this.emit("order", attributedOrder);
      this.notify(
        "order",
        `Paper ${ev.signal}`,
        `$${size} + fee $${order.feeUsd} · strike ${Number(bar.close).toFixed(2)}`
      );
      return attributedOrder;
    } catch (err) {
      this.journal.write({ type: "order_error", message: String(err.message || err) });
      this.status = "watching";
      this.emit("log", { level: "error", message: String(err.message || err) });
      return null;
    }
  }

  /**
   * Decide whether a failed live order should stop Auto. Anything that will
   * fail the same way on the next signal pauses; transient issues are counted.
   */
  _onOrderError(err, message) {
    const code = err && err.code;
    const status = err && err.response ? Number(err.response.status) : null;
    if (code === "auto_not_wired" || code === "geoblocked") {
      this.pause(`${code}: ${message}`);
      return;
    }
    // A short wallet or a stake the venue's minimum lot cannot buy is a condition of
    // this round, not a broken session: skip it, count it, and pause only when it keeps
    // repeating — pausing here stopped trading until a person pressed Start again.
    if (code === "insufficient_balance" || code === "below_min_size") {
      this.fundingSkips += 1;
      this.journal.write({ type: "funding_skip", code, message, consecutive: this.fundingSkips });
      this.emit("log", {
        level: "warn",
        message: `funding_skip ${this.fundingSkips}/${FUNDING_SKIP_LIMIT}: ${message}`,
      });
      if (this.fundingSkips >= FUNDING_SKIP_LIMIT) {
        this.fundingSkips = 0;
        this.pause(`${code}: ${message}`);
      }
      return;
    }
    // wrong proxy address, login or scheme: the next order fails identically
    if (err && /^proxy_(auth|invalid|host)$/.test(String(err.networkCode || ""))) {
      this.pause(`${err.networkCode}: ${message}`);
      return;
    }
    if (code === "round_closed" || code === "resting_unfilled") return;
    // The venue answered; only the fill is unproven. The caller pauses for a check of
    // the order — counting it as "Polymarket unavailable" points at the wrong problem.
    if (err && err.ambiguous) return;
    if (code === "clob_order_rejected" && status !== 0 && !(status >= 500)) {
      this.orderRejects += 1;
      if (this.orderRejects >= REJECT_LIMIT) this.pause(`orders_rejected: ${message}`);
      return;
    }
    this._venueFailed(`order: ${message}`);
  }

  /**
   * A resting order is written to the journal before the process can die, so a
   * restart finds it. Nothing is opened until it is withdrawn: a fill that
   * happened while Vespera was down is surfaced, never guessed.
   */
  async _recoverResting() {
    const entries = Array.isArray(this.journal.entries) ? this.journal.entries : [];
    const opened = entries.filter((e) => e && e.type === "order_live" && e.orderId);
    if (!opened.length) return null;
    const last = opened[opened.length - 1];
    if (this._restingSettled(last)) return null;
    // Older builds logged matches without a pending intent. A stale zero must
    // not erase that evidence, even after another restart.
    let observedMatched = 0;
    for (const row of entries) {
      if (row?.type === "order_recovered_fill" && row.orderId === last.orderId && row.matched > observedMatched) {
        observedMatched = Number(row.matched);
      }
    }
    const remember = (probe) => {
      if (probe?.ok && probe.matched > observedMatched) {
        observedMatched = probe.matched;
        this.journal.write({ type: "order_recovered_fill", orderId: last.orderId, matched: observedMatched });
      }
    };
    const probe = await this._probeResting(last.orderId, last.tokenId);
    remember(probe);
    if (observedMatched > 0) {
      // Leave the order findable: without a pending intent no reconciliation could
      // ever book it, and every later Start would stop on the same order again.
      this._adoptRestingAsPending(last, observedMatched);
      this._haltResting(`resting_order_recovered: ${last.orderId} matched ${observedMatched} shares while Vespera was not running; check the order before trading`);
      return last.orderId;
    }
    if (this._restingClosedUnfilled(probe)) {
      this.journal.write({ type: "order_closed", orderId: last.orderId, filled: false });
      return last.orderId;
    }
    const cancelled = await Promise.resolve().then(() => this.live.cancelOrder(last.orderId))
      .catch((err) => ({ ok: false, reason: String((err && err.message) || err) }));
    this.journal.write({
      type: "order_cancel", orderId: last.orderId, ok: Boolean(cancelled.ok),
      reason: cancelled.ok ? "recovered_on_start" : cancelled.reason,
    });
    const final = cancelled.ok ? await this._probeResting(last.orderId, last.tokenId) : null;
    if (this._restingClosedUnfilled(final)) {
      this.journal.write({ type: "order_closed", orderId: last.orderId, filled: false });
      this.emit("log", { level: "warn", message: `resting_recovered: withdrew ${last.orderId} left over from the previous run` });
    } else {
      const reason = final?.reason || cancelled.reason || final?.status || "unknown";
      remember(final);
      this._adoptRestingAsPending(last, observedMatched);
      this._haltResting(`resting_order_recovered: ${last.orderId} has an unverified final fill (${reason}); check the order before trading`);
    }
    return last.orderId;
  }

  /**
   * A resting order is finished once any outcome for it is durable: it was closed
   * inline, its fill was booked, or its release was confirmed. Judging it by
   * `order_closed` alone left every resolved fill looking unresolved — Start then
   * stopped on `resting_order_recovered` forever, and no reconciliation could clear
   * it because by then there was no pending order left to check.
   */
  _restingSettled(row) {
    if (!row?.orderId) return false;
    const same = (entry) => entry && (entry.orderId === row.orderId ||
      (row.clientOrderId && entry.clientOrderId === row.clientOrderId));
    const done = (entry) => same(entry) &&
      ["order_closed", "order_sent", "settled", "order_reconciled_unfilled"].includes(entry.type);
    // `order_closed` is a diagnostic row and lives only in the log tail, so both
    // sources are consulted; the checkpoint carries the money-moving ones.
    return (Array.isArray(this.journal.entries) && this.journal.entries.some(done)) ||
      this.journal.restoreEntries.some(done);
  }

  /** Give a recovered resting order the durable intent reconciliation needs. */
  _adoptRestingAsPending(row, observedMatched) {
    if (this.journal.pendingOrder() || !row?.clientOrderId) return null;
    if (!/^0x[a-f0-9]{64}$/i.test(row.orderId || "")) return null;
    // Orders journaled before the fee schedule travelled with the order carry none.
    // Check order needs a schedule to price a taker fill; without one the lock could
    // never be cleared, so the documented crypto schedule is assumed and said out loud.
    // A maker fill — what a resting order usually gets — pays no fee either way, and a
    // taker leg whose rate differs is still refused rather than booked.
    const assumed = !(Number(row.feeExponent) > 0);
    const feeRate = assumed ? CRYPTO_TAKER_RATE : row.feeRate;
    const feeExponent = assumed ? DEFAULT_EXPONENT : row.feeExponent;
    const maker = this.settings.walletAddress || this.live.walletAddress || "";
    // Without the wallet the venue's answer could not be matched to this order, so a
    // lock built from it would never clear; the halt alone is the honest state then.
    if (!maker) return null;
    try {
      this.journal.beginOrder({
        mode: "auto", dryRun: false, clientOrderId: row.clientOrderId, side: row.side, observedMatched,
        sizeUsd: row.sizeUsd, round: row.roundOpenTs ? { openTs: row.roundOpenTs, closeTs: row.roundCloseTs } : undefined,
        roundOpenTs: row.roundOpenTs ?? null, roundCloseTs: row.roundCloseTs ?? null,
        feeRate, feeExponent,
      });
      this.journal.attachOrderEvidence(row.clientOrderId, {
        orderId: row.orderId, maker, tokenId: row.tokenId, slug: row.slug, side: row.side,
        sizeUsd: row.sizeUsd, limitPrice: row.limitPrice, feeRate, feeExponent,
      });
      if (assumed) {
        this.emit("log", {
          level: "warn",
          message: `resting_fee_assumed: ${row.orderId} was journaled without a fee schedule; using ${CRYPTO_TAKER_RATE}/${DEFAULT_EXPONENT}`,
        });
      }
      return this.journal.pendingOrder();
    } catch (err) {
      try { this.journal.completeOrder(row.clientOrderId); } catch { /* a half-made lock is worse than none */ }
      this.emit("log", { level: "warn", message: `resting_adopt_failed: ${String(err.message || err)}` });
      return null;
    }
  }

  _probeResting(orderId, tokenId) {
    return Promise.resolve().then(() => this.live.probeOrder(orderId, tokenId))
      .catch(() => ({ ok: false, reason: "order_lookup_unavailable" }));
  }

  _restingClosedUnfilled(probe) {
    return Boolean(probe?.ok && probe.verifiedZero && probe.matched === 0 && RESTING_CANCELED.test(probe.status));
  }

  /**
   * Resting limit entry. The order is posted as GTC and held on the book for
   * holdSeconds (never past the round's close), then cancelled if it has not
   * filled. Nothing is booked until the venue's own trades prove the fill, and a
   * cancel that fails keeps the order id in the journal and pauses rather than
   * pretending the round is over.
   */
  async _restingEntry({ params, side, round, clientOrderId }) {
    const placed = await this.live.marketBuy({ ...params, orderType: "GTC" });
    if (!placed.live) return placed; // dry run books the simulated fill straight away
    const orderId = placed.orderId;
    const closeTs = Number(round && round.closeTs) || 0;
    const holdMs = Math.max(5, Number(this.settings.holdSeconds) || 45) * 1000;
    const deadline = Math.min(Date.now() + holdMs, closeTs ? closeTs - ROUND_CLOSE_MARGIN_MS : Infinity);
    let terminal = false;
    let observedMatched = 0;
    const remember = (probe) => {
      if (probe?.ok && probe.matched > observedMatched) {
        observedMatched = probe.matched;
        this.journal.recordOrderMatched(clientOrderId, probe.matched);
      }
    };
    try {
      const evidence = this.journal.pendingOrder()?.evidence;
      this.journal.write({
        type: "order_live", mode: "auto", orderId, clientOrderId, side,
        sizeUsd: evidence?.sizeUsd ?? placed.sizeUsd, limitPrice: placed.limitPrice, shares: placed.shares,
        tokenId: placed.tokenId, slug: placed.slug,
        // Kept with the order so a restart can rebuild the intent that proves the fill:
        // reconciliation refuses an order whose fee schedule it cannot check.
        feeRate: evidence?.feeRate, feeExponent: evidence?.feeExponent,
        roundOpenTs: round && round.openTs, roundCloseTs: closeTs || null, holdMs,
      });
      this.emit("log", {
        level: "info",
        message: `order_live: resting ${placed.shares ?? "?"} shares at ${placed.limitPrice ?? "?"} for up to ${Math.round(holdMs / 1000)}s`,
      });
      this.status = "order_live";
      this.emit("status", this.status);
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, this.holdPollMs));
        const probe = await this._probeResting(orderId, placed.tokenId);
        if (probe?.ok) {
          remember(probe);
          if (RESTING_CANCELED.test(probe.status) || (probe.size && probe.matched >= probe.size - 1e-6)) {
            terminal = true;
            break;
          }
        }
        if (typeof params.isActive === "function" && !params.isActive()) break;
        if (Date.now() >= deadline) break;
      }
      let heldOpen = false;
      if (!terminal) {
        const stopped = () => typeof params.isActive === "function" && !params.isActive();
        const holdable = observedMatched === 0 && closeTs && Date.now() < closeTs;
        if (holdable && !stopped()) {
          // An unfilled resting limit is still the price we chose. Keep it on the
          // book until the round closes instead of withdrawing it: the market may
          // still fill it, and at the close the venue cancels the order itself.
          // A late fill is booked from the round's trade history at the close; a
          // zero is proven from the venue's terminal view or the closed round's
          // trade history.
          this.journal.write({ type: "order_hold", orderId, clientOrderId, reason: "unfilled_kept_until_round_close" });
          this.emit("log", { level: "info", message: "resting_hold: no fill yet — keeping the order until the round closes" });
          heldOpen = true;
          for (;;) {
            await new Promise(resolve => setTimeout(resolve, this.holdPollMs));
            const probe = await this._probeResting(orderId, placed.tokenId);
            if (probe?.ok) {
              remember(probe);
              if (RESTING_CANCELED.test(probe.status) || (probe.size && probe.matched >= probe.size - 1e-6)) {
                terminal = true;
                break;
              }
            }
            if (stopped()) break;
            if (closeTs && Date.now() >= closeTs) break;
          }
        }
        if (!terminal && (stopped() || observedMatched > 0 || !holdable)) {
          // The session was stopped, a partial match leaves a remainder to withdraw,
          // or there is no round close to wait for: cancel and read back.
          const cancelled = await this.live.cancelOrder(orderId);
          this.journal.write({
            type: "order_cancel", orderId, ok: Boolean(cancelled.ok),
            reason: cancelled.ok ? "hold_window_closed" : cancelled.reason,
          });
          // A fill can beat the cancellation. The receipt alone proves neither
          // outcome: always read back the order and require terminal evidence.
          if (!cancelled.ok) this.emit("log", { level: "warn", message: `resting_cancel_failed: ${cancelled.reason}` });
        }
      }
      // A successful cancel can precede the final order view. Read again
      // without another cancel or POST; a late match wins over a stale zero.
      // An order held to the round's close gets its zero proven after the close
      // (the venue marks the order canceled when the market resolves) — within
      // the same grace the fill path uses.
      let probe;
      for (let attempt = 1; ; attempt++) {
        probe = await this._probeResting(orderId, placed.tokenId);
        remember(probe);
        if (observedMatched > 0 || this._restingClosedUnfilled(probe) ||
            probe?.reason === "order_identity_mismatch" || !params.isActive()) break;
        if (heldOpen && observedMatched === 0 && closeTs) {
          if (Date.now() >= closeTs + this.restingProofGraceMs) break;
        } else if (attempt >= FILL_CHECK_ATTEMPTS ||
            (closeTs && Date.now() + this.holdPollMs >= closeTs)) break;
        await new Promise(resolve => setTimeout(resolve, this.holdPollMs));
        if (!params.isActive()) break;
      }
      if (observedMatched === 0 && this._restingClosedUnfilled(probe)) {
        this.journal.write({ type: "order_closed", orderId, filled: false });
        this.emit("log", { level: "info", message: "resting_unfilled: nothing matched inside the hold window" });
        const err = new Error("resting_unfilled");
        err.code = "resting_unfilled";
        throw err;
      }
      if (observedMatched === 0) {
        if (heldOpen) {
          // The round has closed with the order still unproven: the venue purges it
          // from GET /data/order. Prove the zero from the closed round's trade
          // history instead of pausing for a manual Check order.
          const proof = await this.inspectPendingOrder().catch(() => null);
          if (proof?.ok && proof.kind === "canceled_unfilled") {
            this.journal.write({ type: "order_closed", orderId, filled: false });
            this.emit("log", { level: "info", message: "resting_unfilled: no fill through the whole round — proven from the trade history after the close" });
            const err = new Error("resting_unfilled");
            err.code = "resting_unfilled";
            throw err;
          }
        }
        this.journal.write({ type: "resting_unverified", clientOrderId,
          status: probe?.status || null, reason: probe?.reason || "missing_terminal_zero",
          matched: probe?.matched ?? null, verifiedZero: Boolean(probe?.verifiedZero) });
        throw new Error(probe?.reason || "resting_final_fill_unverified");
      }
      // A match can precede its confirmed trades. Retry reads only, under the
      // original pending lock; never submit again or extend the hold window.
      // The venue often shows no trades on a matched order until its round has
      // closed, so an unproven fill waits for the close and is then proven from
      // the round's trade history instead of pausing for a manual Check order.
      let awaitClose = false;
      let settled;
      for (let attempt = 1; ; attempt++) {
        try {
          settled = await this.live.settleResting({ orderId, pending: this.journal.pendingOrder() });
          break;
        } catch (err) {
          if (!RESTING_PROOF_RETRY.includes(err.reason) || !params.isActive()) throw err;
          if (!awaitClose && (attempt >= FILL_CHECK_ATTEMPTS || (closeTs && Date.now() + this.holdPollMs >= closeTs))) {
            if (!closeTs || err.reason !== "order_fill_unproven") throw err;
            awaitClose = true;
            this.journal.write({ type: "resting_fill_awaiting_close", clientOrderId, orderId, matched: observedMatched });
            this.emit("log", { level: "warn", message: `resting_fill_awaiting_close: ${observedMatched} shares matched, the fill is proven from trade history when the round closes` });
          }
          if (awaitClose && Date.now() + this.holdPollMs >= closeTs + this.restingProofGraceMs) throw err;
          do {
            await new Promise((resolve) => setTimeout(resolve, this.holdPollMs));
            if (!params.isActive()) throw err;
          } while (awaitClose && Date.now() < closeTs);
        }
      }
      if (!settled?.filled) throw new Error("resting_trade_evidence_missing");
      this.journal.write({ type: "order_closed", orderId, filled: true, shares: settled.shares });
      return settled;
    } catch (err) {
      if (err?.ambiguous || err?.code === "resting_unfilled") throw err;
      // The venue already accepted the order. Any local failure after that
      // point must leave the durable reconciliation lock intact.
      throw Object.assign(new Error(`order_outcome_unknown: ${orderId} (${err?.message || err})`), {
        code: "order_outcome_unknown", ambiguous: true,
      });
    } finally {
      this.resting = null;
      if (this.status === "order_live") this.status = "watching";
    }
  }

  _markResult(settled) {
    const marker = [...this.markers].reverse().find((m) => m.side === settled.side && !m.result);
    if (marker) marker.result = settled.status;
  }

  _entryBudget() {
    const series = Number(this.risk.maxSeriesLossUsd) > 0
      ? Math.max(0, this.risk.maxSeriesLossUsd - this.risk.seriesLossUsd) : Infinity;
    const daily = this.dailyLossLimit() > 0
      ? Math.max(0, this.dailyLossLimit() + this.todayPnl()) : Infinity;
    return Math.min(series, daily);
  }

  /**
   * The venue's minimum lot is a property of the round, not of the strategy: at an
   * ask of 0.70 five shares cost $3.50, so a $1 lot cannot be placed there at all.
   * Raise the stake to the lot when the caps and the budget allow it, otherwise
   * skip the round — never send an order the venue is certain to refuse.
   */
  _lotFloor(quote, price, plannedUsd, budgetUsd, options = {}) {
    const size = Number(plannedUsd);
    const minOrderSize = Number(quote && quote.minOrderSize);
    if (!(minOrderSize > 0) || !(Number(price) > 0 && Number(price) < 1)) {
      return { ok: true, size: plannedUsd, raised: false };
    }
    if (typeof this.live.fitEntryLot === "function") {
      let fitted;
      try { fitted = this.live.fitEntryLot(quote, plannedUsd, { ...options, maxStakeUsd: this.risk.maxStakeUsd }); }
      catch (err) {
        if (err.code !== "price_above_max") throw err;
        return { ok: false, reason: err.code, minOrderSize };
      }
      if (!fitted.ok) return { ...fitted, minOrderSize };
      const raised = Number(fitted.size) > size;
      if (raised && Math.ceil(fitted.estimatedCost * 100 - 1e-9) / 100 > budgetUsd + 1e-9)
        return { ok: false, reason: "below_min_stake", minStakeUsd: Number(fitted.size), minOrderSize };
      return { ...fitted, raised, minOrderSize };
    }
    // A marketable buy is priced at the ask plus slippage, so the lot costs at least this.
    const minStakeUsd = Math.ceil(minOrderSize * Number(price) * 100 - 1e-9) / 100;
    if (size >= minStakeUsd - 1e-9) return { ok: true, size: plannedUsd, raised: false };
    if (Number(this.risk.maxStakeUsd) > 0 && minStakeUsd > Number(this.risk.maxStakeUsd) + 1e-9) {
      return { ok: false, reason: "below_min_stake", minStakeUsd, minOrderSize };
    }
    const schedule = quote ? { rate: quote.feeRate, exponent: quote.feeExponent } : undefined;
    const lotCost = Math.ceil(minStakeUsd * perDollar(Number(price), schedule).loss * 100 - 1e-9) / 100;
    if (Number.isFinite(budgetUsd) && lotCost > Number(budgetUsd) + 1e-9) {
      return { ok: false, reason: "below_min_stake", minStakeUsd, minOrderSize };
    }
    return { ok: true, size: minStakeUsd.toFixed(2), raised: true, minStakeUsd, minOrderSize };
  }

  _paperChartEntries(symbol, timeframe) {
    const entries = new Map();
    const orders = new Map();
    const settled = new Map();
    const ended = new Map();
    const pnl = new Map();
    for (const row of this.journal.restoreEntries) {
      if (row.type === "paper_reset") { orders.clear(); settled.clear(); ended.clear(); pnl.clear(); }
      if (row.type === "paper_run_end") ended.set(row.runId, row.endedAt);
      if (row.mode === "auto" || !row.clientOrderId) continue;
      if (row.type === "settled" && ["win", "loss"].includes(row.status)) {
        settled.set(row.clientOrderId, row);
        if (row.paperChartRun?.id && row.paperRunPnl != null) pnl.set(row.paperChartRun.id, row.paperRunPnl);
        if (row.paperMarket && !orders.has(row.clientOrderId)) orders.set(row.clientOrderId, row);
      }
      if (row.type === "order_sent" && row.accepted === true) {
        orders.set(row.clientOrderId, row);
        if (row.paperChartRun?.id && row.paperChartRun.pnlBeforeFill != null) pnl.set(row.paperChartRun.id, row.paperChartRun.pnlBeforeFill);
      }
    }
    for (const order of orders.values()) {
      const market = order.paperMarket || order.setup?.settings;
      if (market?.symbol !== symbol || market.timeframe !== timeframe) continue;
      const result = settled.get(order.clientOrderId) ||
        (this.paper.openBet?.clientOrderId === order.clientOrderId ? { status: "open" } : null);
      const run = order.paperChartRun;
      const runInfo = run ? {
        startedAt: run.startedAt,
        endedAt: ended.get(run.id) ?? null,
        running: this.running && this._activePaperChartRun?.id === run.id,
        pnl: pnl.get(run.id) ?? null,
      } : null;
      const marker = paperChartEntry(order, { symbol, timeframe, setup: order.setup, result, runInfo });
      if (marker) entries.set(marker.id, marker);
    }
    for (const marker of this.researchChartEntries?.(symbol, timeframe) || []) entries.set(marker.id, marker);
    return [...entries.values()].sort((a, b) => a.entryMs - b.entryMs || a.id.localeCompare(b.id)).slice(-200);
  }

  snapshot() {
    const forming = this.market.forming
      ? {
          time: Math.floor(this.market.forming.openTs / 1000),
          open: this.market.forming.open,
          high: this.market.forming.high,
          low: this.market.forming.low,
          close: this.market.forming.close,
        }
      : null;
    const lastClose = forming
      ? forming.close
      : this.market.bars.length
        ? this.market.bars[this.market.bars.length - 1].close
        : null;
    return {
      version: require("../../package.json").version,
      running: this.running,
      autoResumePending: Boolean(this._resumeAfterFinal || this._waitingForVenue() || this._orderCheckPending()),
      status: this.status,
      mode: this.mode,
      strategyId: this.strategyId,
      strategyName: this.strategy().name,
      strategies: listStrategies(),
      symbols: (this.symbols && this.symbols.length ? this.symbols : SYMBOLS).map((s) => ({
        ...s,
        polymarket: isSupportedSymbol(s.id),
      })),
      timeframes: TIMEFRAMES,
      polymarketTimeframes: getSupportedTimeframes(this.settings.symbol || "BTCUSDT"),
      settings: {
        symbol: this.settings.symbol || "BTCUSDT",
        timeframe: this.settings.timeframe || "15m",
        baseUsd: this.risk.baseUsd.toFixed(2),
        maxSteps: this.risk.maxSteps,
        sizingMode: this.risk.sizingMode,
        maxStakeUsd: this.risk.maxStakeUsd,
        fixedStakes: this.risk.fixedStakes.slice(),
        maxSeriesLossUsd: this.risk.maxSeriesLossUsd,
        maxEntryPrice: maxEntryPriceOf(this.settings.maxEntryPrice),
        dryRun: this.isDryRun(),
        dailyLossLimitUsd: this.dailyLossLimit(),
        theme: ["glass-dark", "glass-light", "glass-blue"].includes(this.settings.theme) ? this.settings.theme : "glass-dark",
        locale: this.settings.locale || "en",
        strategyId: this.strategyId,
        minOpeningAtr: Number(this.settings.minOpeningAtr || 0),
        minCrossTicks: Number(this.settings.minCrossTicks || 0),
        venue: "polymarket",
        confirmCount: confirmCountOf(this.settings),
        fastPeriod: this._fastPeriod(),
        slowPeriod: this._slowPeriod(),
        fullBodyOnS: fullBodyOnSOf(this.settings),
        maType: maTypeOf(this.settings),
        entryStyle: this.settings.entryStyle === "limit" ? "limit" : "market",
        holdSeconds: Math.max(5, Math.min(600, Number(this.settings.holdSeconds) || 45)),
        apiKey: this.settings.apiKey ? "set" : "",
        hasApiKey: Boolean(this.settings.apiKey),
        hasApiSecret: Boolean(this.settings.apiSecret),
        hasApiPassphrase: Boolean(this.settings.apiPassphrase),
        walletAddress: this.settings.walletAddress || "",
        hasPrivKey: Boolean(this.settings.privateKey),
        walletType: this.settings.walletType || "AUTO",
        detectedWalletType:
          typeof this.live.detectedWalletType === "function" ? this.live.detectedWalletType() : null,
        proxyUrl: this.settings.proxyUrl || "",
        signerAddress: typeof this.live.signerAddress === "function" ? this.live.signerAddress() : null,
        refreshMs: clampRefreshMs(this.settings.refreshMs || 100),
        notificationsEnabled: this.notificationsEnabled !== false,
        paperBalance: this.settings.paperBalance || "1000.00",
        tickSize: this.tickSize,
      },
      activeSetup: this.activeSetupSnapshot(),
      pairLabel: `${symbolLabel(this.settings.symbol || "BTCUSDT")} · ${this.settings.timeframe || "15m"}`,
      lastPrice: lastClose,
      risk: this.risk.snapshot(this._planPrice(), this._planSchedule()),
      plan: this.risk.plan(this._planPrice(), this._planSchedule()),
      stats: computeStats(this.journal.entries, { book: this._book(), maxSteps: this.risk.maxSteps }),
      book: this._book(),
      daily: dailyBreakdown(this.journal.entries, this._book(), 14),
      pauseReason: this.pauseReason,
      settingsLocked: Boolean(this._opening || this.openBet() || this._testPositionActive() || this.journal.pendingOrder() || this.risk.consecutiveLosses > 0),
      orderPending: Boolean(this._opening || this.journal.pendingOrder()),
      pendingClientOrderId: this.journal.pendingOrder()?.clientOrderId || null,
      finalPending: this.finalPending ? { ...this.finalPending, bet: this.finalPending.bet ? { ...this.finalPending.bet } : null } : null,
      testPositionActive: Boolean(this._testPositionActive()),
      lastConnect: this.lastConnect || null,
      paper: this.paper.snapshot(),
      liveBalance: this.liveBalance,
      liveBet: this.liveBet,
      quote: this.lastQuote,
      ping: this.pingResult,
      lastEval: this.lastEval,
      markers: this.markers.slice(-200),
      paperChartEntries: this._paperChartEntries(this.settings.symbol || "BTCUSDT", this.settings.timeframe || "15m"),
      todayPnl: this.todayPnl().toFixed(2),
      feed: this._feedStatus(),
      barsReady: this.market.bars.length,
      bars: this.market.bars.map((b) => ({
        time: Math.floor(b.openTs / 1000),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
      })),
      forming,
      log: this.journal.tail(40),
    };
  }
}

module.exports = { Engine, STATUSES };
