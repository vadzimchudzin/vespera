"use strict";

const assert = require("node:assert/strict");
const { inspectOrder } = require("./orderEvidence");
const { orderHash, buildOrder, signOrder, exchangeDomain, ORDER_TYPES } = require("./orderSigner");
const { ClobClient } = require("./clobClient");
const { PolymarketAdapter } = require("./polymarketAdapter");
const { ethers } = require("ethers");

const hash = "0x" + "a".repeat(64);
const maker = "0x" + "1".repeat(40);
const pending = { side: "UP", prepared: { orderId: hash, maker, tokenId: "123", slug: "btc-updown-15m-1", sizeUsd: "5", limitPrice: 0.6, feeRate: 0.07, feeExponent: 1 } };
const order = { id: hash, maker_address: maker, asset_id: "123", side: "BUY", status: "MATCHED", size_matched: "10", associate_trades: ["t1", "t2"] };
const trades = [0.4, 0.5].map((price, i) => ({ id: `t${i + 1}`, taker_order_id: hash, asset_id: "123", side: "BUY", trader_side: "TAKER", status: "CONFIRMED", size: "5", price: String(price), fee_rate_bps: "700" }));
function client(overrides = {}) {
  return { async getOrder() { return { ok: true, json: order }; }, async getTrade(id) { return { ok: true, json: { data: trades.filter((t) => t.id === id) } }; }, ...overrides };
}
async function run() {
  const fill = await inspectOrder(client(), pending, maker);
  assert.equal(fill.ok, true);
  assert.equal(fill.order.sizeUsd, "4.500000");
  assert.equal(fill.order.shares, 10);
  assert.equal(fill.order.price, 0.45);
  assert.equal(fill.order.feeUsd, "0.17150", "sum per-fill fees, not fee at average price");
  assert.equal(fill.order.partial, true);
  assert.equal((await inspectOrder(client(), {}, maker)).reason, "order_hash_unavailable");
  assert.equal((await inspectOrder(client(), pending, "0x" + "2".repeat(40))).reason, "order_identity_mismatch");
  assert.equal((await inspectOrder(client({ async getOrder() { return { ok: false, status: 404 }; } }), pending, maker)).reason, "order_not_found_unproven");
  for (const [change, reason] of [
    [{ status: "LIVE" }, "order_not_terminal"], [{ size_matched: "0" }, "order_fill_unproven"],
    [{ asset_id: "other" }, "order_identity_mismatch"], [{ size_matched: "11" }, "trade_evidence_incomplete"],
  ]) assert.equal((await inspectOrder(client({ async getOrder() { return { ok: true, json: { ...order, ...change } }; } }), pending, maker)).reason, reason);
  for (const [change, reason] of [
    [{ status: "MINED" }, "trade_not_final"], [{ taker_order_id: "other" }, "trade_identity_mismatch"],
    [{ price: "0.7" }, "trade_amount_invalid"], [{ fee_rate_bps: null }, "order_fee_unproven"],
    [{ fee_rate_bps: "30" }, "order_fee_schedule_mismatch"], [{ size: "5000000" }, "trade_evidence_incomplete"],
  ]) assert.equal((await inspectOrder(client({ async getTrade(id) { return { ok: true, json: [{ ...trades.find((t) => t.id === id), ...change }] }; } }), pending, maker)).reason, reason);

  // Polymarket's answer for the marketable limit of 2026-12-21: the order is purged after the close and
  // the taker row carries fee_rate_bps "0", while 2.056845 USDC left the wallet on-chain (1.995 + 0.061845 fee at 0.05).
  {
    const closeTs = 1797837899999;
    const crossed = { side: "UP", roundOpenTs: 1797837600000, roundCloseTs: closeTs, observedMatched: 5.25,
      prepared: { orderId: hash, maker, tokenId: "123", slug: "btc-updown-5m-1797837600", sizeUsd: "2.100000", limitPrice: 0.4, feeRate: 0.05, feeExponent: 1 } };
    const row = { id: "v1", taker_order_id: hash, asset_id: "123", side: "BUY", trader_side: "TAKER", status: "CONFIRMED", size: "5.25", price: "0.38", fee_rate_bps: "0", maker_orders: [] };
    const purged = (trade) => ({ async getOrder() { return { ok: true, json: null }; }, async getTrade() { throw new Error("unused"); },
      async listTrades() { return { ok: true, json: { data: [trade], next_cursor: "LTE=" } }; } });
    const booked = await inspectOrder(purged(row), crossed, maker, { now: closeTs + 1000 });
    assert.equal(booked.ok, true, `a taker fill reported with a zero rate must reconcile, got ${booked.reason}`);
    assert.equal(booked.order.sizeUsd, "1.995000");
    assert.equal(booked.order.shares, 5.25);
    assert.ok(Math.abs(Number(booked.order.feeUsd) - 0.061845) < 1e-5, `fee is booked at the saved schedule, got ${booked.order.feeUsd}`);
    assert.equal((await inspectOrder(purged({ ...row, fee_rate_bps: "1000" }), crossed, maker, { now: closeTs + 1000 })).reason, "order_fee_schedule_mismatch");
    assert.equal((await inspectOrder(purged({ ...row, fee_rate_bps: "" }), crossed, maker, { now: closeTs + 1000 })).reason, "order_fee_unproven");
    assert.equal((await inspectOrder(purged(row), { ...crossed, prepared: { ...crossed.prepared, feeRate: undefined } }, maker, { now: closeTs + 1000 })).reason, "order_fee_schedule_mismatch");
  }

  // Resting GTC order hit by someone else: we are the MAKER of the trade. The trade's
  // own side/asset/size/price belong to the taker (here: buying the opposite outcome).
  const resting = { side: "UP", prepared: { orderId: hash, maker, tokenId: "123", slug: "btc-updown-5m-1", sizeUsd: "4", limitPrice: 0.42, feeRate: 0.07, feeExponent: 1 } };
  const restOrder = { id: hash, maker_address: maker, asset_id: "123", side: "BUY", status: "CANCELED", size_matched: "6", original_size: "9.52", associate_trades: ["m1"] };
  const makerTrade = { id: "m1", taker_order_id: "0x" + "b".repeat(64), asset_id: "456", side: "BUY", trader_side: "MAKER", status: "CONFIRMED", size: "6", price: "0.58", fee_rate_bps: "700",
    maker_orders: [{ order_id: hash, maker_address: maker, asset_id: "123", side: "BUY", matched_amount: "6", price: "0.42", fee_rate_bps: "0" }] };
  const restClient = (trade, ord = restOrder) => ({ async getOrder() { return { ok: true, json: ord }; }, async getTrade() { return { ok: true, json: [trade] }; } });
  const made = await inspectOrder(restClient(makerTrade), resting, maker);
  assert.equal(made.ok, true, `maker fill must reconcile, got ${made.reason}`);
  assert.equal(made.order.shares, 6);
  assert.equal(made.order.sizeUsd, "2.520000");
  assert.equal(made.order.price, 0.42);
  assert.equal(made.order.feeUsd, "0.00000", "makers pay no taker fee");
  assert.equal(made.order.partial, true);
  for (const change of [{ asset_id: "999" }, { side: "SELL" }, { order_id: "0x" + "c".repeat(64) }, { maker_address: "0x" + "2".repeat(40) }]) {
    const bad = { ...makerTrade, maker_orders: [{ ...makerTrade.maker_orders[0], ...change }] };
    assert.equal((await inspectOrder(restClient(bad), resting, maker)).reason, "trade_identity_mismatch", JSON.stringify(change));
  }
  assert.equal((await inspectOrder(restClient({ ...makerTrade, maker_orders: [{ ...makerTrade.maker_orders[0], price: "0.5" }] }), resting, maker)).reason, "trade_amount_invalid");
  assert.equal((await inspectOrder(restClient({ ...makerTrade, trader_side: "" }), resting, maker)).reason, "trade_identity_mismatch");
  // Part crossed at post (taker), the rest filled from the book (maker).
  const takerPart = { id: "x1", taker_order_id: hash, asset_id: "123", side: "BUY", trader_side: "TAKER", status: "CONFIRMED", size: "2", price: "0.41", fee_rate_bps: "700" };
  const mixed = { async getOrder() { return { ok: true, json: { ...restOrder, size_matched: "8", associate_trades: ["x1", "m1"] } }; },
    async getTrade(id) { return { ok: true, json: [id === "x1" ? takerPart : makerTrade] }; } };
  const both = await inspectOrder(mixed, resting, maker);
  assert.equal(both.ok, true, both.reason);
  assert.equal(both.order.shares, 8);
  assert.equal(both.order.sizeUsd, "3.340000");

  const requests = [];
  const clob = new ClobClient({ apiKey: "test", apiSecret: "cw==", apiPassphrase: "test", walletAddress: maker,
    request: async (url) => { requests.push(url); return { ok: true, json: {} }; } });
  await clob.getOrder(hash);
  await clob.getTrade("trade/?id", maker);
  assert.ok(requests[0].endsWith(`/data/order/${hash}`));
  assert.ok(requests[1].includes("id=trade%2F%3Fid") && requests[1].includes("maker_address="));
  await assert.rejects(clob.getOrder("other"), /invalid_order_hash/);

  const key = "0x" + "11".repeat(32);
  const signer = new ethers.Wallet(key).address;
  for (const signatureType of [0, 1, 2, 3]) {
    const unsigned = buildOrder({ maker: signer, signer, tokenId: "123", makerAmount: "5000000", takerAmount: "10000000", side: 0, signatureType });
    const signed = await signOrder(unsigned, key);
    const message = { ...signed.order };
    delete message.expiration;
    assert.equal(orderHash(unsigned), ethers.utils._TypedDataEncoder.hash(exchangeDomain(false), ORDER_TYPES, message));
    assert.match(orderHash(unsigned, { negRisk: true }), /^0x[a-f0-9]{64}$/);
    assert.notEqual(orderHash(unsigned), orderHash(unsigned, { negRisk: true }));
  }

  let posts = 0;
  const venue = new PolymarketAdapter({ privateKey: key, walletAddress: signer, apiKey: "test", apiSecret: "cw==", apiPassphrase: "test", client: {
    configure() {}, async getOrderBook() { return {ok:true,json:{market:"test-market",asset_id:"123",neg_risk:false}}; }, async clobMarketInfo() { return {ok:true,json:{v:"v1",c:"test-market",t:[{t:"123"}]}}; }, async postOrder() { posts += 1; return { ok: true, status: 200, json: { orderID: hash } }; },
  } });
  await assert.rejects(venue.marketBuy({ tokenId: "123", makerAmount: "5000000", takerAmount: "10000000", side: 0,
    onPrepared: async (evidence) => { assert.match(evidence.orderId, /^0x[a-f0-9]{64}$/); throw new Error("disk_failure"); } }), /disk_failure/);
  assert.equal(posts, 0, "intent evidence must persist before POST");
  let active = true;
  await assert.rejects(venue.marketBuy({ tokenId: "123", makerAmount: "5000000", takerAmount: "10000000", side: 0,
    isActive: () => active, onPrepared: async () => { active = false; } }), /execution_changed/);
  assert.equal(posts, 0, "Stop during durable preparation prevents POST");
  venue._sizeFromSignal = async () => ({ tokenId: "123", makerAmount: "5000000", takerAmount: "10000000", side: 0,
    quote: { sizeUsd: "5.00", limitPrice: 0.5, price: 0.5, feeUsd: "0.175", feeRate: 0.07, feeExponent: 1, side: "UP", slug: "round" } });
  venue.getBalance = async () => null;
  await assert.rejects(venue.marketBuy({ side: "UP", sizeUsd: "5" }), (error) => error.ambiguous === true && error.code === "order_outcome_unknown", "successful response without filled amounts cannot substitute the quote");
  assert.equal(posts, 1);
  // Even plausible FAK fill amounts must belong to the order recorded before POST.
  let preparedId;
  const buy = () => venue.marketBuy({ side: "UP", sizeUsd: "5",
    onPrepared: ({ orderId }) => { preparedId = orderId; } });
  for (const replyId of [hash, undefined]) {
    venue.client.postOrder = async () => ({ ok: true, status: 200,
      json: { success: true, orderID: replyId, makingAmount: "3", takingAmount: "6" } });
    await assert.rejects(buy, (err) => err.ambiguous && err.code === "order_outcome_unknown",
      "wrong or missing FAK hash must leave reconciliation pending");
  }
  venue.client.postOrder = async () => ({ ok: true, status: 200,
    json: { success: true, orderId: preparedId, makingAmount: "3", takingAmount: "6" } });
  const partial = await buy();
  assert.equal(partial.orderId, preparedId);
  assert.equal(partial.sizeUsd, "3.000000");
  assert.equal(partial.partial, true);
  console.log("Authoritative order evidence tests ok");
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
