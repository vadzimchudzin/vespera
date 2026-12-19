"use strict";

// Fixtures are Polymarket's own answers for a real resting order (2026-11-26, round
// btc-updown-5m-1795678800): 9.52 UP @ 0.42 GTC, filled as MAKER by four takers who
// bought DOWN @ 0.58, then purged from GET /data/order once the round closed.
const assert = require("node:assert/strict");
const { inspectOrder } = require("./orderEvidence");
const { ClobClient } = require("./clobClient");

const orderId = "0x5fdece0504a9c097f61c55a5028d9727244090771c3f8ffacbb9e421c6912fde";
const maker = "0x4d897C79d782D21e9767D1Cfb3f1A1f1FD4A2d80";
const up = "6755908293952303852930476589984004959246278963956688647310189603073718849163";
const down = "101074864939597992676575991346145581722451518805251776000969158413913864692396";
const openTs = 1795678800000;
const closeTs = 1795679100000;
const pending = {
  side: "UP", clientOrderId: "2026-11-26-5m-1795678500000-UP-1", roundOpenTs: openTs, roundCloseTs: closeTs,
  evidence: { orderId, maker, tokenId: up, slug: "btc-updown-5m-1795678800", side: "UP", sizeUsd: "4.00", limitPrice: 0.42, feeRate: 0.05, feeExponent: 1 },
};
const row = (id, takerOrder, size, mine, minePrice) => ({
  id, taker_order_id: takerOrder, market: "0xa76053caf23fbf8616ac21024a3a8b0e9260e68405b2e2c0864c1b3ab3e24bcd",
  asset_id: down, side: "BUY", size, fee_rate_bps: "1000", price: "0.58", status: "CONFIRMED", match_time: "1795679051",
  outcome: "Down", trader_side: "MAKER", maker_address: maker,
  maker_orders: [{ order_id: orderId, owner: "aa6f2669-7303-7a88-af7f-85581d7c1c34", maker_address: maker,
    matched_amount: mine, price: minePrice, fee_rate_bps: "", asset_id: up, outcome: "Up", side: "BUY" }],
});
const venueTrades = [
  row("d7151c4d-7b41-4798-8bc5-b9e0199f28cc", "0x15f16d18" + "0".repeat(56), "5", "0.68", "0.42"),
  row("96c0cea6-8f4f-4b90-8736-8861aa263377", "0x9925e58f" + "0".repeat(56), "2.103447", "2.103447", "0.4200001236066324"),
  row("8e165530-cc22-41ea-8051-6d1b39e38c4d", "0x2bfbbf08" + "0".repeat(56), "5", "5", "0.42"),
  row("5696db0a-9dac-49c4-99ad-157750a3907f", "0x84d6fd9d" + "0".repeat(56), "1.724138", "1.724138", "0.4200000231999991"),
];
const other = { ...venueTrades[0], id: "other", maker_orders: [{ ...venueTrades[0].maker_orders[0], order_id: "0x" + "9".repeat(64) }] };
const after = closeTs + 60_000;

function purged({ pages = [[...venueTrades, other]], seen = [] } = {}) {
  return {
    async getOrder() { return { ok: true, status: 200, json: null }; },
    async getTrade() { throw new Error("purged order has no associate_trades to look up"); },
    async listTrades(filter, cursor) {
      seen.push({ filter, cursor });
      const index = cursor ? Number(cursor) : 0;
      return { ok: true, json: { data: pages[index], next_cursor: index + 1 < pages.length ? String(index + 1) : "LTE=" } };
    },
  };
}

async function run() {
  // The order is gone from /data/order after close: our CONFIRMED trades prove the fill.
  const seen = [];
  const got = await inspectOrder(purged({ seen }), pending, maker, { now: after });
  assert.equal(got.ok, true, `closed round must reconcile from trade history, got ${got.reason}`);
  assert.equal(got.kind, "filled");
  assert.equal(got.order.shares, 9.507585);
  assert.equal(got.order.sizeUsd, "3.993186");
  assert.equal(got.order.feeUsd, "0.00000", "maker rows carry an empty fee: makers pay none");
  assert.equal(got.order.partial, true);
  assert.ok(Math.abs(got.order.price - 0.42) < 1e-6);
  assert.deepEqual(got.evidence.tradeIds.sort(), venueTrades.map((t) => t.id).sort(), "another order's trade is not ours");
  assert.equal(seen[0].filter.asset_id, undefined, "asset_id filters on the taker's asset and would hide maker fills");
  assert.ok(seen[0].filter.after <= openTs / 1000 && seen[0].filter.before >= closeTs / 1000);

  // Same answer when the trades span several pages.
  const paged = await inspectOrder(purged({ pages: [venueTrades.slice(0, 2), [other], venueTrades.slice(2)] }), pending, maker, { now: after });
  assert.equal(paged.ok, true, paged.reason);
  assert.equal(paged.order.shares, 9.507585);

  // A purged order may also be a 404. A terminal order can retain the
  // matched amount but lose its links; then history must cover it exactly.
  const missing = { ...purged(), async getOrder() { return { ok: false, status: 404 }; } };
  assert.equal((await inspectOrder(missing, pending, maker, { now: after })).order?.shares, 9.507585);
  assert.equal((await inspectOrder(missing, pending, maker, { now: closeTs - 1 })).ok, false);
  const unlinked = (matched) => ({ ...purged(), async getOrder() {
    return { ok: true, json: { id: orderId, maker_address: maker, asset_id: up, side: "BUY",
      status: "CANCELED", size_matched: matched, associate_trades: null } };
  } });
  assert.equal((await inspectOrder(unlinked("9.507585"), pending, maker, { now: after })).kind, "filled");
  for (const matched of ["0", "9", "10"]) {
    assert.equal((await inspectOrder(unlinked(matched), pending, maker, { now: after })).ok, false);
  }
  const stalled = { ...purged(), async listTrades() {
    return { ok: true, json: { data: venueTrades, next_cursor: "same" } };
  } };
  assert.equal((await inspectOrder(stalled, pending, maker, { now: after })).reason, "trade_evidence_incomplete");

  // While the round is open an empty answer proves nothing: more fills may come.
  assert.equal((await inspectOrder(purged(), pending, maker, { now: closeTs - 1000 })).reason, "order_lookup_unavailable");
  // Closed round, complete history, no trade naming the order and no observed
  // match: affirmative proof the order never filled — the lock can be released.
  const zero = await inspectOrder(purged({ pages: [[other]] }), pending, maker, { now: after });
  assert.equal(zero.ok, true, `closed round with zero trades must prove unfilled, got ${zero.reason}`);
  assert.equal(zero.kind, "canceled_unfilled");
  assert.equal(zero.evidence.status, "CLOSED_ROUND_NO_TRADES");
  assert.equal(zero.evidence.matched, 0);
  assert.deepEqual(zero.evidence.tradeIds, []);
  assert.equal(zero.evidence.orderId, orderId);
  assert.equal(zero.evidence.maker, maker);
  // An observed match or a venue-reported size_matched stays unproven: a real fill may hide.
  const observed = { ...pending, observedMatched: 2 };
  assert.equal((await inspectOrder(purged({ pages: [[other]] }), observed, maker, { now: after })).reason, "order_fill_unproven");
  const matchedVenue = { ...purged({ pages: [[other]] }), async getOrder() {
    return { ok: true, json: { id: orderId, maker_address: maker, asset_id: up, side: "BUY",
      status: "CANCELED", size_matched: "5", associate_trades: null } };
  } };
  assert.equal((await inspectOrder(matchedVenue, pending, maker, { now: after })).reason, "order_fill_unproven");
  // A fill that is not final yet, or a trade lookup that fails, keeps the order pending.
  assert.equal((await inspectOrder(purged({ pages: [[{ ...venueTrades[0], status: "MATCHED" }]] }), pending, maker, { now: after })).reason, "trade_not_final");
  const broken = { ...purged(), async listTrades() { return { ok: false, status: 500 }; } };
  assert.equal((await inspectOrder(broken, pending, maker, { now: after })).reason, "trade_lookup_unavailable");
  // Identity stays strict: our order id on another wallet's or token's row is refused.
  const foreign = { ...venueTrades[0], maker_orders: [{ ...venueTrades[0].maker_orders[0], maker_address: "0x" + "2".repeat(40) }] };
  assert.equal((await inspectOrder(purged({ pages: [[foreign]] }), pending, maker, { now: after })).reason, "trade_identity_mismatch");
  const wrongToken = { ...venueTrades[0], maker_orders: [{ ...venueTrades[0].maker_orders[0], asset_id: down }] };
  assert.equal((await inspectOrder(purged({ pages: [[wrongToken]] }), pending, maker, { now: after })).reason, "trade_identity_mismatch");
  const overLimit = { ...venueTrades[0], maker_orders: [{ ...venueTrades[0].maker_orders[0], price: "0.43" }] };
  assert.equal((await inspectOrder(purged({ pages: [[overLimit]] }), pending, maker, { now: after })).reason, "trade_amount_invalid");

  // While the order still exists the same venue rows (empty maker fee, float price) reconcile too.
  const live = {
    async getOrder() {
      return { ok: true, json: { id: orderId, maker_address: maker, asset_id: up, side: "BUY", status: "CANCELED", size_matched: "9.507585",
        original_size: "9.52", associate_trades: venueTrades.map((t) => t.id) } };
    },
    async getTrade(id) { return { ok: true, json: { data: venueTrades.filter((t) => t.id === id) } }; },
  };
  const direct = await inspectOrder(live, pending, maker, { now: after });
  assert.equal(direct.ok, true, `venue-shaped maker rows must reconcile, got ${direct.reason}`);
  assert.equal(direct.order.sizeUsd, "3.993186");

  const requests = [];
  const clob = new ClobClient({ apiKey: "test", apiSecret: "cw==", apiPassphrase: "test", walletAddress: maker,
    request: async (url) => { requests.push(url); return { ok: true, json: {} }; } });
  await clob.listTrades({ maker_address: maker, after: 1, before: 2 }, "MTAw");
  const sent = new URL(requests[0]);
  assert.equal(sent.pathname, "/data/trades");
  assert.deepEqual(Object.fromEntries(sent.searchParams), { maker_address: maker, before: "2", after: "1", next_cursor: "MTAw" });
  await assert.rejects(clob.listTrades({}), /maker_address_required/);
  console.log("Venue order evidence tests ok");
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
