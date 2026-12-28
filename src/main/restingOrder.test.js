"use strict";

/**
 * Resting limit entries: the order sits on the book for a hold window, is
 * withdrawn when it does not fill, and is never forgotten across a restart.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Engine } = require("./engine");
const { PolymarketAdapter } = require("./brokers/polymarketAdapter");
const { inspectOrder } = require("./brokers/orderEvidence");
const { addressFromPrivateKey, orderHash } = require("./brokers/orderSigner");

const HASH = `0x${"a".repeat(64)}`;
const dirs = [];

function dir() {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-resting-"));
  dirs.push(value);
  return value;
}

const signal = { signal: "UP", reason: "test" };
const bar = { openTs: 0, closeTs: 0, open: 100, close: 101, high: 102, low: 99 };

function engine(overrides = {}) {
  return new Engine({
    userDataDir: dir(),
    holdPollMs: 1,
    settings: { mode: "auto", dryRun: false, baseUsd: "5.00", maxSteps: 6, entryStyle: "limit", holdSeconds: 5 },
    market: { bars: [], on() {}, start() {}, stop() {} },
    live: {
      hasPrivateKey() { return true; },
      async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5, asks: [{ price: "0.5", size: "100" }] }; },
      async marketBuy(p) {
        return { ok: true, live: true, resting: true, orderId: HASH, sizeUsd: p.sizeUsd, shares: 10, limitPrice: 0.5, price: 0.5, tokenId: "t1", slug: "s1" };
      },
      ...overrides,
    },
  });
}

/** A round that closes 10s + slack from now, so the hold deadline is a few ms away. */
function roundBar(slackMs = 60) {
  const closeTs = Date.now() + 10000 + slackMs;
  return { ...bar, openTs: closeTs - 300000, closeTs };
}

function bets(e) {
  return e.markers.filter((m) => !m.virtual);
}

async function run() {
  // Use the actual sizing, signing and evidence paths against a simulated CLOB.
  // $5 at 0.73 signs 6.84 shares for $4.9932, not the display amount $4.99.
  for (const scenario of ["late", "never", "stale", "over-limit", "canceled", "conflicting", "cancel-race"]) {
    const privateKey = "0x" + "11".repeat(32);
    const maker = addressFromPrivateKey(privateKey);
    let id, posts = 0, reads = 0, probes = 0, cancels = 0;
    const canceled = ["canceled", "conflicting"].includes(scenario);
    const venue = new PolymarketAdapter({ privateKey, walletAddress: maker, slippage: 0,
      apiKey: "test", apiSecret: "cw==", apiPassphrase: "test", client: {
        configure() {},
        async postOrder({ order }) {
          posts++;
          id = orderHash(order);
          return { ok: true, status: 200, json: { success: true, orderID: id, status: "live" } };
        },
        async cancelOrder() { cancels++; return { ok: false, status: 400 }; },
        async getOrder() {
          probes++;
          if (scenario === "cancel-race" && !cancels) return { ok: true, json: { id, maker_address: maker,
            asset_id: "123", side: "BUY", original_size: "6.84", status: "LIVE", size_matched: "2" } };
          if (scenario === "cancel-race" && probes > 1) return { ok: true, json: { id, maker_address: maker,
            asset_id: "123", side: "BUY", original_size: "6.84", status: "MATCHED", size_matched: "6.84",
            associate_trades: ["trade"] } };
          return { ok: true, json: { id, maker_address: maker, asset_id: "123", side: "BUY",
            original_size: "6.84", status: canceled ? "CANCELED_MARKET_RESOLVED" : "MATCHED",
            size_matched: canceled ? "0" : scenario === "stale" && probes > 1 ? "5" : "6.84",
            associate_trades: scenario === "canceled" ? [] : ["trade"] } };
        },
        async getTrade() {
          reads++;
          return { ok: true, json: [{ id: "trade", trader_side: "TAKER", taker_order_id: id,
            status: scenario === "never" || (scenario === "late" && reads === 1) ? "MINED" : "CONFIRMED",
            asset_id: "123", side: "BUY", fee_rate_bps: "700", price: scenario === "over-limit" ? "0.74" : "0.73",
            size: ["over-limit", "stale"].includes(scenario) ? "5" : "6.84" }] };
        },
      } });
    venue.getBalance = async () => 100;
    venue.getQuote = async () => ({ ok: true, price: 0.73, tokenId: "123", minOrderSize: 5, tickSize: 0.01,
      feeRate: 0.07, feeExponent: 1, side: "UP", slug: "fixture", asks: [{ price: "0.73", size: "100" }] });
    const e = new Engine({ userDataDir: dir(), holdPollMs: 1, live: venue,
      market: { bars: [], on() {}, start() {}, stop() {} },
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00", entryStyle: "limit", maxEntryPrice: 0.73 } });
    e.running = true;
    if (scenario === "cancel-race") e.settings.holdSeconds = 5;
    // the traded round is the one after the signal bar, 15m long
    const sClose = Date.now() + 10060 - 900_000;
    await e._openFromSignal(signal, { ...bar, openTs: sClose - 899_999, closeTs: sClose });
    assert.equal(posts, 1, scenario);
    assert.equal(cancels, scenario === "cancel-race" ? 1 : 0, "do not cancel a terminal order twice");
    if (scenario === "late" || scenario === "cancel-race") {
      assert.equal(e.liveBet?.sizeUsd, "4.993200", "wait for confirmation and book the exact signed amount");
      assert.equal(reads, scenario === "late" ? 2 : 1);
      assert.equal(e.journal.pendingOrder(), null);
      assert.equal(e.running, true);
    } else if (scenario === "canceled") {
      assert.equal(e.running, true);
      assert.equal(e.journal.pendingOrder(), null);
      assert.equal(bets(e).length, 0);
    } else {
      assert.equal(e.running, false, scenario);
      assert.equal(bets(e).length, 0);
      assert.equal(e.journal.pendingOrder().evidence.sizeUsd, "4.993200");
      if (scenario === "never") assert.ok(reads > 1 && reads <= 5);
    }
    e.dispose();
  }

  // The production case: the venue reports MATCHED without trades while the round is open and
  // purges the order at the close; the real evidence path then books it from the trade history.
  {
    const privateKey = "0x" + "11".repeat(32);
    const maker = addressFromPrivateKey(privateKey);
    let id, closeTs = 0, cancels = 0, pages = 0;
    const venue = new PolymarketAdapter({ privateKey, walletAddress: maker, slippage: 0,
      apiKey: "test", apiSecret: "cw==", apiPassphrase: "test", client: {
        configure() {},
        async postOrder({ order }) { id = orderHash(order); return { ok: true, status: 200, json: { success: true, orderID: id, status: "matched" } }; },
        async cancelOrder() { cancels++; return { ok: false, status: 400 }; },
        async getOrder() {
          if (Date.now() >= closeTs) return { ok: true, json: null };
          return { ok: true, json: { id, maker_address: maker, asset_id: "123", side: "BUY", original_size: "6.84",
            status: "MATCHED", size_matched: "6.84", associate_trades: [] } };
        },
        async getTrade() { throw new Error("no trade id is known before the close"); },
        async listTrades() {
          pages++;
          return { ok: true, json: { next_cursor: "LTE=", data: [{ id: "trade", trader_side: "TAKER", taker_order_id: id,
            status: "CONFIRMED", asset_id: "123", side: "BUY", fee_rate_bps: "700", price: "0.73", size: "6.84" }] } };
        },
      } });
    venue.getBalance = async () => 100;
    venue.getQuote = async () => ({ ok: true, price: 0.73, tokenId: "123", minOrderSize: 5, tickSize: 0.01,
      feeRate: 0.07, feeExponent: 1, side: "UP", slug: "fixture", asks: [{ price: "0.73", size: "100" }] });
    const e = new Engine({ userDataDir: dir(), holdPollMs: 1, live: venue,
      market: { bars: [], on() {}, start() {}, stop() {} },
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00", entryStyle: "limit", maxEntryPrice: 0.73 } });
    e.running = true;
    closeTs = Date.now() + 400;
    await e._openFromSignal(signal, { ...bar, openTs: closeTs - 1800000, closeTs: closeTs - 900000 });
    assert.equal(cancels, 0, "a matched order is not cancelled");
    assert.equal(pages, 1, "the trade history is read once, after the close");
    assert.equal(e.liveBet?.sizeUsd, "4.993200", `the exact confirmed amount is booked (pause: ${e.pauseReason})`);
    assert.equal(e.journal.pendingOrder(), null);
    assert.equal(e.running, true, "trading goes on without a manual Check order");
    assert.ok(e.journal.entries.some((x) => x.type === "order_sent" && x.orderStatus === "CLOSED_ROUND"));
    e.dispose();
  }

  // The venue cancels the order at the round's close: a zero is proven from that
  // view, a late fill is booked from it, and an unproven zero still locks the order.
  for (const outcome of ["zero", "late-fill", "missing"]) {
    let closeTs = 0, probes = 0, posts = 0;
    const e = new Engine({
      userDataDir: dir(), holdPollMs: 1, restingProofGraceMs: 60,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00", maxSteps: 6, entryStyle: "limit", holdSeconds: 5 },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: {
        hasPrivateKey() { return true; },
        async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5, asks: [{ price: "0.5", size: "100" }] }; },
        async marketBuy() { posts++; return { ok: true, live: true, resting: true, orderId: HASH, sizeUsd: "5", shares: 10, limitPrice: 0.5, price: 0.5, tokenId: "t1", slug: "s1" }; },
        async probeOrder() {
          probes += 1;
          if (Date.now() < closeTs) return { ok: true, status: "LIVE", matched: 0, size: 10 };
          if (outcome === "missing") return { ok: true, status: "CANCELED", matched: 0, verifiedZero: false, size: 10 };
          return { ok: true, status: "CANCELED_MARKET_RESOLVED", matched: outcome === "zero" ? 0 : 2,
            verifiedZero: outcome === "zero", size: 10 };
        },
        async cancelOrder() { throw new Error("an unfilled order in an open round is not withdrawn"); },
        async settleResting() { return { filled: true, shares: 2 }; },
      },
    });
    e.journal.beginOrder({ clientOrderId: "delay", mode: "auto", side: "UP" });
    closeTs = Date.now() + 120;
    const attempt = e._restingEntry({ params: { isActive: () => true }, round: { closeTs },
      clientOrderId: "delay", side: "UP" });
    if (outcome === "late-fill") {
      assert.equal((await attempt).shares, 2);
      assert.equal(e.journal.pendingOrder().observedMatched, 2);
    } else if (outcome === "zero") {
      await assert.rejects(attempt, err => err.code === "resting_unfilled");
    } else {
      await assert.rejects(attempt, err => err.ambiguous === true);
      assert.ok(e.journal.pendingOrder());
      assert.equal(e.journal.entries.at(-1).type, "resting_unverified");
    }
    assert.equal(posts, 1);
    e.dispose();
  }

  // A running session whose entry outcome is lost reads it again and goes on once the zero is proven.
  for (const stopped of [false, true]) {
    let proven = false, reads = 0, starts = 0;
    const e = engine({
      async inspectOrder(pending) {
        reads++;
        return proven ? { ok: true, kind: "canceled_unfilled", evidence: { orderId: HASH, maker: "m", tokenId: "t1",
          status: "CLOSED_ROUND_NO_TRADES", matched: 0, tradeIds: [] } } : { ok: false, reason: "order_not_terminal" };
      },
    });
    e.orderCheckMs = 5;
    e.start = async () => { starts++; return { ok: true }; };
    e.journal.beginOrder({ clientOrderId: "lost", mode: "auto", side: "UP" });
    e.journal.attachOrderEvidence("lost", { orderId: HASH, maker: "m", tokenId: "t1" });
    e._pauseUnknownOrder();
    e._watchUnknownOrder();
    assert.equal(e.snapshot().autoResumePending, true);
    await new Promise(r => setTimeout(r, 40));
    assert.ok(reads > 0 && e.journal.pendingOrder(), "unproven outcome keeps the lock");
    assert.equal(starts, 0);
    if (stopped) e.stop();
    proven = true;
    await new Promise(r => setTimeout(r, 60));
    assert.equal(Boolean(e.journal.pendingOrder()), stopped);
    assert.equal(starts, stopped ? 0 : 1);
    assert.equal(e.snapshot().autoResumePending, false);
    e.dispose();
  }

  // The whole path: signal, resting order, unproven at the close, proven later, session goes on.
  {
    let proven = false, starts = 0;
    const e = engine({
      async restingOrder() { return { ok: false, reason: "order_lookup_unavailable" }; },
      async cancelOrder() { return { ok: false, reason: "down" }; },
      async inspectOrder() {
        return proven ? { ok: true, kind: "canceled_unfilled", evidence: { orderId: HASH, maker: "m", tokenId: "t1",
          status: "CLOSED_ROUND_NO_TRADES", matched: 0, tradeIds: [] } } : { ok: false, reason: "order_not_terminal" };
      },
      async marketBuy(p) {
        p.onPrepared?.({ orderId: HASH, maker: "m", tokenId: "t1", sizeUsd: p.sizeUsd });
        return { ok: true, live: true, resting: true, orderId: HASH, sizeUsd: p.sizeUsd, shares: 10, limitPrice: 0.5, price: 0.5, tokenId: "t1", slug: "s1" };
      },
    });
    e.orderCheckMs = 5;
    e.restingProofGraceMs = 1;
    e.running = true;
    const seen = [];
    e.on((evt) => { if (evt.type === "status") seen.push([e.status, e.snapshot().autoResumePending]); });
    const step = e.risk.step;
    // the traded round is the one after the signal bar, 15m long
    const sClose = Date.now() + 10060 - 900_000;
    await e._openFromSignal(signal, { ...bar, openTs: sClose - 899_999, closeTs: sClose });
    assert.ok(e.journal.pendingOrder(), "the outcome is unknown at first");
    assert.deepStrictEqual(seen.at(-1), ["paused", true], "the pause already says the session will go on");
    e.start = async () => { starts++; return { ok: true }; };
    proven = true;
    await new Promise(r => setTimeout(r, 60));
    assert.equal(e.journal.pendingOrder(), null);
    assert.equal(starts, 1);
    assert.equal(e.risk.step, step, "an unfilled order does not move the ladder");
    assert.ok(!seen.some(([status]) => status === "stopped"));
    e.dispose();
  }

  // The snapshot is what the panel reads: a field missing here silently resets the UI
  // to its default while the engine keeps the saved value.
  {
    const e = engine();
    const { settings } = e.snapshot();
    assert.strictEqual(settings.entryStyle, "limit");
    assert.strictEqual(settings.holdSeconds, 5);
  }

  // A resting entry that fills inside the window is booked, never cancelled.
  {
    let probes = 0;
    const e = engine({
      async probeOrder() {
        probes += 1;
        return probes === 1
          ? { ok: true, status: "LIVE", matched: 0, size: 10 }
          : { ok: true, status: "MATCHED", matched: 10, size: 10 };
      },
      async cancelOrder() { throw new Error("must not cancel a filled order"); },
      async settleResting() {
        return { side: "UP", orderId: HASH, sizeUsd: "5.000000", shares: 10, price: 0.5, entryPrice: 0.5, payout: 2, feeUsd: "0.01", filled: true, partial: false, orderStatus: "MATCHED" };
      },
    });
    e.running = true;
    // the traded round is the one after the signal bar, 15m long
    const sClose = Date.now() + 10060 - 900_000;
    await e._openFromSignal(signal, { ...bar, openTs: sClose - 899_999, closeTs: sClose });
    assert.strictEqual(bets(e).length, 1, "the resting fill is booked as a bet");
    assert.strictEqual(e.status, "waiting_settlement");
    assert.ok(e.journal.entries.some((x) => x.type === "order_live" && x.orderId === HASH), "an open resting order is journaled first");
    assert.ok(e.journal.entries.some((x) => x.type === "order_closed" && x.orderId === HASH && x.filled === true));
    assert.ok(!e.journal.entries.some((x) => x.type === "order_cancel"), "a filled order is not withdrawn");
  }

  // An order that never fills is kept on the book until the round closes; the venue
  // cancels it at the close and the round is skipped without Vespera withdrawing it.
  {
    let closeTs = 0;
    const cancelled = [];
    const e = engine({
      async probeOrder() {
        return Date.now() < closeTs
          ? { ok: true, status: "LIVE", matched: 0, size: 10 }
          : { ok: true, status: "CANCELED_MARKET_RESOLVED", matched: 0, verifiedZero: true, size: 10 };
      },
      async cancelOrder(id) { cancelled.push(id); return { ok: true }; },
      async settleResting() { throw new Error("must not settle an empty order"); },
    });
    e.settings.timeframe = "5m";
    e.running = true;
    closeTs = Date.now() + 150;
    await e._openFromSignal(signal, { ...bar, openTs: closeTs - 600000, closeTs: closeTs - 300000 });
    assert.deepStrictEqual(cancelled, [], "an unfilled order in an open round is never withdrawn");
    assert.strictEqual(bets(e).length, 0, "nothing is booked");
    assert.strictEqual(e.running, true, "an unfilled limit does not stop the session");
    assert.strictEqual(e.status, "watching");
    assert.ok(e.journal.entries.some((x) => x.type === "order_hold"), "the hold to the round's close is journaled");
    assert.ok(!e.journal.entries.some((x) => x.type === "order_cancel"), "the venue's own cancel proves the zero");
    assert.ok(e.journal.entries.some((x) => x.type === "order_closed" && x.filled === false));
    assert.ok(!e.journal.pendingOrder(), "a clean skip leaves no pending order behind");
  }

  // A purged order at the round's close proves its zero from the trade history and
  // skips automatically instead of pausing for a manual Check order.
  {
    let closeTs = 0, inspected = 0;
    const e = new Engine({
      userDataDir: dir(), holdPollMs: 1, restingProofGraceMs: 60,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00", maxSteps: 6, entryStyle: "limit", holdSeconds: 5, timeframe: "5m" },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: {
        hasPrivateKey() { return true; },
        async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5, asks: [{ price: "0.5", size: "100" }] }; },
        async marketBuy(p) { return { ok: true, live: true, resting: true, orderId: HASH, sizeUsd: p.sizeUsd, shares: 10, limitPrice: 0.5, price: 0.5, tokenId: "t1", slug: "s1" }; },
        async probeOrder() {
          return Date.now() < closeTs
            ? { ok: true, status: "LIVE", matched: 0, size: 10 }
            : { ok: false, reason: "order_lookup_unavailable" };
        },
        async cancelOrder() { throw new Error("a purged order is not withdrawn by Vespera"); },
        async inspectOrder() { inspected += 1; return { ok: true, kind: "canceled_unfilled", evidence: { orderId: HASH } }; },
        async settleResting() { throw new Error("must not settle an empty order"); },
      },
    });
    e.running = true;
    closeTs = Date.now() + 150;
    await e._openFromSignal(signal, { ...bar, openTs: closeTs - 600000, closeTs: closeTs - 300000 });
    assert.strictEqual(inspected, 1, "the zero is proven from the closed round exactly once");
    assert.strictEqual(bets(e).length, 0, "nothing is booked");
    assert.strictEqual(e.running, true, "a proven zero skips the round without pausing");
    assert.strictEqual(e.status, "watching");
    assert.ok(e.journal.entries.some((x) => x.type === "order_closed" && x.filled === false));
    assert.ok(!e.journal.pendingOrder(), "no pending lock is left behind");
    e.dispose();
  }

  // Reported in the field: the order rested, another trader hit part of it (we are the
  // MAKER of that trade), the window closed and the rest was withdrawn. The confirmed
  // maker trade must book the partial position — not pause with trade_identity_mismatch
  // and not be logged as "Polymarket unavailable".
  {
    const wallet = `0x${"1".repeat(40)}`;
    const venue = new PolymarketAdapter({
      privateKey: `0x${"11".repeat(32)}`, walletAddress: wallet, apiKey: "k", apiSecret: "cw==", apiPassphrase: "p",
      client: {
        configure() {},
        async getOrder() {
          return { ok: true, json: { id: HASH, maker_address: wallet, asset_id: "t1", side: "BUY", status: "CANCELED", size_matched: "6", original_size: "9.52", associate_trades: ["m1"] } };
        },
        async getTrade() {
          return { ok: true, json: [{ id: "m1", taker_order_id: `0x${"b".repeat(64)}`, asset_id: "t2", side: "BUY", trader_side: "MAKER", status: "CONFIRMED",
            size: "6", price: "0.58", fee_rate_bps: "700",
            maker_orders: [{ order_id: HASH, maker_address: wallet, asset_id: "t1", side: "BUY", matched_amount: "6", price: "0.42", fee_rate_bps: "0" }] }] };
        },
      },
    });
    const cancelled = [];
    const e = engine({
      async getQuote() { return { ok: true, price: 0.42, limitPrice: 0.42, sizeUsd: "4.00", feeRate: 0.07, feeExponent: 1, minOrderSize: 5, asks: [{ price: "0.5", size: "100" }] }; },
      async marketBuy(p) {
        p.onPrepared({ orderId: HASH, maker: wallet, tokenId: "t1", slug: "s1",
          sizeUsd: "3.998400", limitPrice: 0.42, feeRate: 0.07, feeExponent: 1 });
        return { ok: true, live: true, resting: true, orderId: HASH, sizeUsd: p.sizeUsd, shares: 9.52, limitPrice: 0.42, price: 0.42, tokenId: "t1", slug: "s1" };
      },
      async probeOrder() { return cancelled.length ? { ok: true, status: "CANCELED", matched: 6, size: 9.52 } : { ok: true, status: "LIVE", matched: 6, size: 9.52 }; },
      async cancelOrder(id) { cancelled.push(id); return { ok: true }; },
      settleResting: (args) => venue.settleResting(args),
    });
    e.running = true;
    // the traded round is the one after the signal bar, 15m long
    const sClose = Date.now() + 10060 - 900_000;
    await e._openFromSignal(signal, { ...bar, openTs: sClose - 899_999, closeTs: sClose });
    assert.deepStrictEqual(cancelled, [HASH], "the unfilled rest is withdrawn");
    assert.strictEqual(bets(e).length, 1, `the partial maker fill is booked (pause: ${e.pauseReason})`);
    assert.strictEqual(e.liveBet.shares, 6);
    assert.strictEqual(bets(e)[0].size, "2.52", "chart shows confirmed collateral, not the planned $5.00");
    assert.strictEqual(e.liveBet.entryPrice, 0.42);
    assert.strictEqual(e.running, true, "a proven fill does not pause the session");
    assert.ok(!e.journal.pendingOrder(), "nothing is left unresolved");
    assert.ok(!e.journal.entries.some((x) => x.type === "venue_failure"), "a reconciled fill is not a venue failure");
  }

  // An ambiguous outcome pauses for a check but is not reported as the venue being down.
  {
    const e = engine({
      async probeOrder() { return { ok: true, status: "CANCELED", matched: 6, size: 10 }; },
      async cancelOrder() { return { ok: true }; },
      async settleResting() { const err = new Error("order_outcome_unknown: trade_lookup_unavailable"); err.code = "order_outcome_unknown"; err.ambiguous = true; throw err; },
    });
    e.running = true;
    // the traded round is the one after the signal bar, 15m long
    const sClose = Date.now() + 10060 - 900_000;
    await e._openFromSignal(signal, { ...bar, openTs: sClose - 899_999, closeTs: sClose });
    assert.strictEqual(e.running, false);
    assert.ok(/order_outcome_unknown/.test(String(e.pauseReason)), e.pauseReason);
    assert.ok(e.journal.pendingOrder(), "the order stays pending until it is reconciled");
    assert.ok(!e.journal.entries.some((x) => x.type === "venue_failure"), "an unknown outcome is not 'Polymarket unavailable'");
  }

  // A matched order whose trades the venue hides until the round closes is booked at the close, not paused.
  {
    let reads = 0, closeTs = 0;
    const e = engine({
      async probeOrder() { return { ok: true, status: "MATCHED", matched: 10, size: 10 }; },
      async cancelOrder() { throw new Error("a matched order is never cancelled"); },
      async settleResting() {
        reads += 1;
        if (Date.now() < closeTs) throw Object.assign(new Error("order_outcome_unknown: order_fill_unproven"), { code: "order_outcome_unknown", reason: "order_fill_unproven", ambiguous: true });
        return { side: "UP", orderId: HASH, sizeUsd: "5.000000", shares: 10, price: 0.5, entryPrice: 0.5, payout: 2, feeUsd: "0.00000", filled: true, partial: false, orderStatus: "CLOSED_ROUND" };
      },
    });
    e.running = true;
    closeTs = Date.now() + 300;
    await e._openFromSignal(signal, { ...bar, openTs: closeTs - 1800000, closeTs: closeTs - 900000 });
    assert.ok(Date.now() >= closeTs, "the proof is read after the round closed");
    assert.strictEqual(reads, 6, "five quick reads, then one read at the close instead of polling the venue");
    assert.strictEqual(bets(e).length, 1, `the fill is booked (pause: ${e.pauseReason})`);
    assert.strictEqual(e.running, true, "a fill proven at the close does not pause the session");
    assert.ok(!e.journal.pendingOrder(), "nothing is left unresolved");
    assert.ok(e.journal.entries.some((x) => x.type === "resting_fill_awaiting_close" && x.matched === 10));
    assert.ok(!e.journal.entries.some((x) => x.type === "order_error"));
    e.dispose();
  }

  // Proof that never arrives still pauses for a check once the grace after the close has passed.
  {
    const e = new Engine({
      userDataDir: dir(), holdPollMs: 1, restingProofGraceMs: 50,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00", maxSteps: 6, entryStyle: "limit", holdSeconds: 5 },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: {
        hasPrivateKey() { return true; },
        async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5, asks: [{ price: "0.5", size: "100" }] }; },
        async marketBuy(p) { return { ok: true, live: true, resting: true, orderId: HASH, sizeUsd: p.sizeUsd, shares: 10, limitPrice: 0.5, price: 0.5, tokenId: "t1", slug: "s1" }; },
        async probeOrder() { return { ok: true, status: "MATCHED", matched: 10, size: 10 }; },
        async settleResting() { throw Object.assign(new Error("order_outcome_unknown: order_fill_unproven"), { code: "order_outcome_unknown", reason: "order_fill_unproven", ambiguous: true }); },
      },
    });
    e.running = true;
    const closeTs = Date.now() + 100;
    await e._openFromSignal(signal, { ...bar, openTs: closeTs - 1800000, closeTs: closeTs - 900000 });
    assert.ok(Date.now() >= closeTs + 40, "reads continue past the close before giving up");
    assert.strictEqual(e.running, false);
    assert.ok(/order_outcome_unknown/.test(String(e.pauseReason)), e.pauseReason);
    assert.ok(e.journal.pendingOrder(), "an unproven fill stays locked for Check order");
    assert.strictEqual(bets(e).length, 0, "nothing is booked without proof");
    e.dispose();
  }

  // Cancellation alone does not show how many shares matched before it.
  {
    let cancelled = false;
    const e = engine({
      async probeOrder() {
        return cancelled ? { ok: false, reason: "order_lookup_unavailable" }
          : { ok: true, status: "CANCELED", matched: 2, size: 10 };
      },
      async cancelOrder() { cancelled = true; return { ok: true }; },
      async settleResting() { throw new Error("unreachable"); },
    });
    e.running = true;
    // the traded round is the one after the signal bar, 15m long
    const sClose = Date.now() + 10060 - 900_000;
    await e._openFromSignal(signal, { ...bar, openTs: sClose - 899_999, closeTs: sClose });
    assert.strictEqual(e.status, "paused");
    assert.ok(e.journal.pendingOrder(), "possibly matched shares must stay locked");
    assert.ok(!e.journal.entries.some((x) => x.type === "order_closed" && x.filled === false));
    const restarted = new Engine({ userDataDir: e.userDataDir, settings: e.settings,
      market: { on() {}, bars: [] }, live: {} });
    assert.strictEqual((await restarted.start({ confirmLive: true })).reason, "order_outcome_unknown");
    e.dispose(); restarted.dispose();
  }

  // A cancel of a matched remainder that fails leaves a live order: the session
  // stops instead of trading blind.
  {
    const e = engine({
      async probeOrder() { return { ok: true, status: "LIVE", matched: 2, size: 10 }; },
      async cancelOrder() { return { ok: false, reason: "cancel_failed_500" }; },
      async settleResting() { throw new Error("unreachable"); },
    });
    e.running = true;
    // the traded round is the one after the signal bar, 15m long
    const sClose = Date.now() + 10060 - 900_000;
    await e._openFromSignal(signal, { ...bar, openTs: sClose - 899_999, closeTs: sClose });
    assert.strictEqual(e.running, false, "an order that may still be live pauses the session");
    assert.ok(/order_outcome_unknown/.test(String(e.pauseReason)), e.pauseReason);
    assert.ok(e.journal.entries.some((x) => x.type === "order_cancel" && x.ok === false));
    assert.strictEqual(bets(e).length, 0);
  }

  // A resting order written by an earlier run is withdrawn before anything new opens.
  {
    const root = dir();
    const seed = new Engine({
      userDataDir: root,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00" },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: { hasPrivateKey() { return true; }, async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5 }; } },
    });
    seed.journal.write({ type: "order_live", mode: "auto", orderId: HASH, side: "UP", sizeUsd: "5.00", limitPrice: 0.5, shares: 10 });

    let cancelled = 0;
    const e = new Engine({
      userDataDir: root,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00" },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: {
        hasPrivateKey() { return true; },
        async getBalance() { return 100; },
        async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5 }; },
        async probeOrder() { return { ok: true, status: cancelled ? "CANCELED" : "LIVE", matched: 0, verifiedZero: true, size: 10 }; },
        async cancelOrder(id) { cancelled += 1; assert.strictEqual(id, HASH); return { ok: true }; },
      },
    });
    const started = await e.start({ confirmLive: true });
    assert.strictEqual(started.ok, true, JSON.stringify(started));
    assert.strictEqual(cancelled, 1, "the leftover order is withdrawn on start");
    assert.ok(e.journal.entries.some((x) => x.type === "order_cancel" && x.reason === "recovered_on_start"));
    e.stop();
  }

  // A fill that happened while the app was down is surfaced, never guessed.
  {
    const root = dir();
    const seed = new Engine({
      userDataDir: root,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00" },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: { hasPrivateKey() { return true; }, async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5 }; } },
    });
    seed.journal.write({ type: "order_live", mode: "auto", orderId: HASH, side: "UP", sizeUsd: "5.00", limitPrice: 0.5, shares: 10 });

    let cancelled = 0;
    const e = new Engine({
      userDataDir: root,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00" },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: {
        hasPrivateKey() { return true; },
        async getBalance() { return 100; },
        async getQuote() { return { ok: true, price: 0.5, minOrderSize: 5 }; },
        async probeOrder() { return { ok: true, status: "MATCHED", matched: 10, size: 10 }; },
        async cancelOrder() { cancelled += 1; return { ok: true }; },
      },
    });
    const started = await e.start({ confirmLive: true });
    assert.strictEqual(started.ok, false, "a recovered fill blocks a silent fresh start");
    assert.strictEqual(started.reason, "resting_order_recovered");
    assert.strictEqual(cancelled, 0, "a filled order is not cancelled");
    assert.ok(/resting_order_recovered/.test(String(e.pauseReason)));
    assert.ok(e.journal.entries.some((x) => x.type === "order_recovered_fill" && x.matched === 10));
  }

  // A later zero must not erase a fill seen before a restart or during cancellation.
  for (const when of ["previous run", "on start", "after cancel"]) {
    const maker = `0x${"1".repeat(40)}`;
    let canceled = false;
    const e = engine({
      walletAddress: maker,
      async probeOrder() {
        const matched = when === "on start" || (when === "after cancel" && canceled) ? 3 : 0;
        return { ok: true, status: canceled || when === "previous run" ? "CANCELED" : "LIVE", matched, size: 10 };
      },
      async cancelOrder() { canceled = true; return { ok: true }; },
    });
    e.journal.write({ type: "order_live", orderId: HASH, clientOrderId: "recover", side: "UP",
      sizeUsd: "5.00", limitPrice: 0.5, tokenId: "123", feeRate: 0.05, feeExponent: 1 });
    if (when === "previous run") e.journal.write({ type: "order_recovered_fill", orderId: HASH, matched: 3 });
    assert.strictEqual((await e.start({ confirmLive: true })).reason, "resting_order_recovered", when);
    const pending = e.journal.pendingOrder();
    assert.strictEqual(pending?.observedMatched, 3, when);
    const stale = {
      async getOrder() { return { ok: true, json: { id: HASH, maker_address: maker, asset_id: "123",
        side: "BUY", status: "CANCELED", size_matched: "0", associate_trades: [] } }; },
      async getTrade() { throw new Error("unexpected trade lookup"); },
    };
    assert.strictEqual((await inspectOrder(stale, pending, maker)).ok, false, when);
    e.dispose();
  }

  // Reported in the field: the order filled as MAKER while the app was down, so every
  // Start stopped with `resting_order_recovered` while "Check order" answered "no
  // unresolved order" — the halt carried no intent, so nothing could ever clear it.
  // The halt must leave an order that Check order can reconcile, and once its fill is
  // booked the same order must never stop a Start again.
  {
    const root = dir();
    const maker = `0x${"1".repeat(40)}`;
    // The round the order belonged to closed while the app was down.
    const roundCloseTs = Date.now() - 300_000;
    const roundOpenTs = roundCloseTs - 900_000;
    const seed = new Engine({
      userDataDir: root,
      settings: { mode: "auto", dryRun: false, baseUsd: "4.00", walletAddress: maker },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: { hasPrivateKey() { return true; }, async getQuote() { return { ok: true, price: 0.42, minOrderSize: 5 }; } },
    });
    seed.journal.write({
      type: "order_live", mode: "auto", orderId: HASH, clientOrderId: "2026-11-26-5m-1795678500000-UP-1",
      side: "UP", sizeUsd: "4.00", limitPrice: 0.42, shares: 9.52, tokenId: "123", slug: "btc-updown-5m-1",
      feeRate: 0.05, feeExponent: 1, roundOpenTs, roundCloseTs, holdMs: 45000,
    });

    // Polymarket's answer for the purged order of a closed round: the fill is proven
    // by our own confirmed trades, and the fee schedule comes from the journal row.
    const makerRow = { id: "m1", taker_order_id: `0x${"b".repeat(64)}`, asset_id: "456", side: "BUY", trader_side: "MAKER",
      status: "CONFIRMED", size: "6", price: "0.58", fee_rate_bps: "1000",
      maker_orders: [{ order_id: HASH, maker_address: maker, asset_id: "123", side: "BUY", matched_amount: "6", price: "0.42", fee_rate_bps: "" }] };
    const venue = {
      async getOrder() { return { ok: true, status: 200, json: null }; },
      async getTrade() { throw new Error("a purged order has no associate_trades"); },
      async listTrades() { return { ok: true, json: { data: [makerRow], next_cursor: "LTE=" } }; },
    };
    let cancelled = 0;
    const e = new Engine({
      userDataDir: root,
      settings: { mode: "auto", dryRun: false, baseUsd: "4.00", walletAddress: maker },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: {
        hasPrivateKey() { return true; },
        async getQuote() { return { ok: true, price: 0.42, minOrderSize: 5 }; },
        async probeOrder() { return { ok: true, status: "MATCHED", matched: 6, size: 9.52 }; },
        async cancelOrder() { cancelled += 1; return { ok: true }; },
        inspectOrder: (pending) => inspectOrder(venue, pending, maker),
      },
    });
    const started = await e.start({ confirmLive: true });
    assert.strictEqual(started.reason, "resting_order_recovered");
    assert.strictEqual(cancelled, 0, "a filled order is never withdrawn");

    const pending = e.journal.pendingOrder();
    assert.ok(pending, `Check order needs an intent, got ${e.pauseReason}`);
    assert.strictEqual(pending.evidence.orderId, HASH);
    assert.strictEqual(pending.evidence.feeExponent, 1, "the fee schedule survives the restart on the order row");
    assert.strictEqual((await e.start({ confirmLive: true })).reason, "order_outcome_unknown", "Start is refused while the order is unresolved");

    makerRow.maker_orders[0].matched_amount = "5";
    assert.strictEqual((await e.inspectPendingOrder()).reason, "trade_evidence_incomplete");
    makerRow.maker_orders[0].matched_amount = "6";
    const inspected = await e.inspectPendingOrder();
    assert.strictEqual(inspected.ok, true, `Check order must reconcile the recovered fill, got ${inspected.reason}`);
    assert.strictEqual(inspected.order.shares, 6);
    const resolved = await e.resolvePendingOrder({ clientOrderId: pending.clientOrderId, orderId: HASH, confirm: true });
    assert.strictEqual(resolved.ok, true, resolved.reason);
    assert.strictEqual(Number(e.liveBet.shares), 6, "the confirmed maker fill is booked");
    assert.strictEqual(e.journal.pendingOrder(), null);

    // The loop that stopped the client: the same order must not halt the next Start.
    const again = await e.start({ confirmLive: true });
    assert.notStrictEqual(again.reason, "resting_order_recovered", "a booked fill no longer blocks trading");
    assert.strictEqual(again.ok, true, JSON.stringify(again));
    e.dispose();
  }

  // Adapter: a GTC answers with a hash, and a missing hash is an unknown outcome.
  {
    const venue = new PolymarketAdapter({
      apiKey: "k", apiSecret: Buffer.from("s").toString("base64"), apiPassphrase: "p",
      walletAddress: "0x1111111111111111111111111111111111111111",
      privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
      slippage: 0,
      client: {
        configure() {},
        async balanceAllowance() { return { ok: true, status: 200, json: { balance: "50000000" } }; },
        async postOrder() { return { ok: true, status: 200, json: { success: true, orderID: HASH, status: "live" } }; },
        async getOrder() { return { ok: true, status: 200, json: { id: HASH, status: "LIVE", size_matched: "0", original_size: "10" } }; },
        async cancelOrder() { return { ok: true, status: 200, json: { canceled: [HASH] } }; },
      },
    });
    venue.getQuote = async () => ({ ok: true, price: 0.5, tickSize: 0.01, minOrderSize: 5, feeRate: 0.07, feeExponent: 1, asks: [{ price: "0.5", size: "100" }], tokenId: "12345678901234567890", slug: "s1" });
    const placed = await venue.marketBuy({ side: "UP", sizeUsd: "5.00", round: { openTs: 1 }, orderType: "GTC" });
    assert.strictEqual(placed.live, true);
    assert.strictEqual(placed.orderId, HASH);
    assert.strictEqual(placed.filled, false, "a resting order is not a fill");
    const probe = await venue.probeOrder(HASH);
    assert.deepStrictEqual([probe.status, probe.matched], ["LIVE", 0]);
    venue.client.getOrder = async () => ({ ok: true, json: { status: "CANCELED", original_size: "10" } });
    assert.strictEqual((await venue.probeOrder(HASH)).ok, false, "missing matched size is not evidence of zero fills");
    assert.strictEqual((await venue.cancelOrder(HASH)).ok, true);

    venue.client.postOrder = async () => ({ ok: true, status: 200, json: { success: true } });
    await assert.rejects(
      () => venue.marketBuy({ side: "UP", sizeUsd: "5.00", round: { openTs: 1 }, orderType: "GTC" }),
      (err) => err.code === "order_outcome_unknown" && err.ambiguous === true,
      "a resting order without a hash is ambiguous, never assumed filled"
    );
  }

  // A resting limit entry with maxEntryPrice below the current ask MUST still post a GTC limit
  // at maxEntryPrice instead of skipping with price_above_max.
  {
    const seen = [];
    const e = new Engine({
      userDataDir: dir(),
      holdPollMs: 1,
      settings: { mode: "auto", dryRun: false, baseUsd: "5.00", maxSteps: 6, entryStyle: "limit", holdSeconds: 5, maxEntryPrice: 0.5 },
      market: { bars: [], on() {}, start() {}, stop() {} },
      live: {
        hasPrivateKey() { return true; },
        async getQuote() { return { ok: true, price: 0.58, minOrderSize: 5, asks: [{ price: "0.58", size: "100" }] }; },
        async marketBuy(p) {
          seen.push(p);
          return { ok: true, live: true, resting: true, orderId: HASH, sizeUsd: p.sizeUsd, shares: 10, limitPrice: p.maxPrice, price: p.maxPrice, tokenId: "t1", slug: "s1" };
        },
        async probeOrder() { return { ok: true, status: "MATCHED", matched: 10, size: 10 }; },
        async settleResting() {
          return { side: "DOWN", orderId: HASH, sizeUsd: "5.000000", shares: 10, price: 0.5, entryPrice: 0.5, payout: 2, feeUsd: "0.01", filled: true, partial: false, orderStatus: "MATCHED" };
        },
      },
    });
    e.running = true;
    await e._openFromSignal({ signal: "DOWN", reason: "test" }, roundBar());
    assert.strictEqual(seen.length, 1, "limit order must be placed even when current ask > maxEntryPrice");
    assert.strictEqual(seen[0].orderType, "GTC");
    assert.strictEqual(seen[0].maxPrice, 0.5);
    assert.ok(!e.journal.entries.some((x) => x.reason === "price_above_max"), "must not skip with price_above_max in limit mode");
    assert.strictEqual(bets(e).length, 1, "filled resting limit order is booked");
  }

  // _sizeFromSignal caps the resting GTC limit price at maxPrice without rounding above it.
  {
    const venue = new PolymarketAdapter({
      privateKey: "0x" + "1".repeat(64),
      walletAddress: "0x" + "2".repeat(40),
      walletType: "DEPOSIT_WALLET",
      apiKey: "k", apiSecret: "s", apiPassphrase: "p",
    });
    venue.getQuote = async () => ({ ok: true, price: 0.58, tickSize: 0.01, minOrderSize: 5, feeRate: 0.07, feeExponent: 1, asks: [{ price: "0.58", size: "100" }], tokenId: "12345678901234567890", slug: "s1" });
    const sized = await venue._sizeFromSignal({ side: "DOWN", sizeUsd: "5.00", round: { openTs: 1 }, maxPrice: 0.50 });
    assert.strictEqual(sized.quote.limitPrice, 0.5, "limit price rests at maxPrice");
    assert.strictEqual(sized.quote.price, 0.5, "expected fill price is capped at maxPrice");
  }

  for (const value of dirs) fs.rmSync(value, { recursive: true, force: true });
  console.log("resting order tests ok");
}

run().catch((err) => {
  for (const value of dirs) fs.rmSync(value, { recursive: true, force: true });
  console.error(err);
  process.exit(1);
});
