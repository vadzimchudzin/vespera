"use strict";

// An order whose outcome was lost, whose round has closed and which Polymarket has
// purged from GET /data/order, with no confirmed trade naming it anywhere in the
// wallet's trade history: one "Check order" (Telegram) must prove it never filled
// and release the unknown-order lock instead of pausing forever.
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ExecutionHost } = require("./executionHost");
const { PolymarketAdapter } = require("./brokers/polymarketAdapter");
const { orderHash } = require("./brokers/orderSigner");
const { ethers } = require("ethers");

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-closed-round-unfilled-"));
  let host;
  let seenHash;
  let listed = 0;
  const key = "0x" + "22".repeat(32);
  const maker = new ethers.Wallet(key).address;
  let posts = 0;
  const foreignRow = (id) => ({ id, taker_order_id: "0x" + "c".repeat(64), asset_id: "789", side: "BUY", trader_side: "MAKER",
    status: "CONFIRMED", size: "1", price: "0.50", fee_rate_bps: "1000",
    maker_orders: [{ order_id: "0x" + "d".repeat(64), maker_address: maker, asset_id: "789", side: "BUY", matched_amount: "1", price: "0.5", fee_rate_bps: "" }] });
  const venue = new PolymarketAdapter({ privateKey: key, walletAddress: maker, apiKey: "test", apiSecret: "cw==", apiPassphrase: "test", client: {
    configure() {},
    async postOrder(signed) { posts += 1; seenHash = orderHash(signed.order); throw new Error("response_lost"); },
    async getOrder() { return { ok: true, status: 200, json: null }; },
    async getTrade() { throw new Error("not used for a purged order"); },
    async listTrades(filter, cursor) {
      listed += 1;
      assert.equal(filter.maker_address, maker);
      return { ok: true, json: { data: [foreignRow("other-1")], next_cursor: "LTE=" } };
    },
  } });
  venue.getBalance = async () => null;
  venue.getQuote = async () => ({ ok: true, price: 0.42, feeRate: 0.07, feeExponent: 1 });
  venue._sizeFromSignal = async () => ({ tokenId: "123", makerAmount: "4000000", takerAmount: "9520000", side: 0,
    quote: { side: "UP", slug: "btc-updown-5m-1", sizeUsd: "4.00", price: 0.42, limitPrice: 0.42, shares: 9.52, feeUsd: "0", feeRate: 0.07, feeExponent: 1 } });
  const bars = [];
  const options = { market: { bars, on() {}, start() {}, stop() {} }, live: venue };
  try {
    host = new ExecutionHost({ userDataDir: dir, engineOptions: options });
    await host.call("saveSettings", [{ mode: "auto", dryRun: false, baseUsd: "4.00", privateKey: key, walletAddress: maker, apiKey: "test", apiSecret: "cw==", apiPassphrase: "test" }]);
    await host.call("setMode", ["auto"]);
    host.engine.running = true;
    await host.engine._openFromSignal({ signal: "UP", reason: "isolated_test" }, { openTs: 0, closeTs: 899999, open: 99, close: 100, high: 101, low: 98 });
    const pending = host.engine.journal.pendingOrder();
    assert.ok(pending && pending.evidence.orderId === seenHash, "the lost order is pending");
    assert.match(host.engine.pauseReason || "", /order_outcome_unknown/);

    const closeTs = Number(pending.roundCloseTs || pending.round?.closeTs);
    assert.ok(closeTs > 0 && closeTs < Date.now(), "the round is over");

    const result = await host.call("reconcilePendingOrder");
    assert.equal(result.ok, true, `closed round with zero matching trades must release the lock, got ${result.reason}`);
    assert.equal(result.kind, "canceled_unfilled");
    assert.equal(result.clientOrderId, pending.clientOrderId);
    assert.ok(listed >= 1, "the empty trade history was read");
    assert.equal(posts, 1, "reconciliation never repeats POST");
    assert.equal(host.engine.journal.pendingOrder(), null, "the unknown-order lock is released");
    assert.ok(!/order_outcome_unknown/.test(host.engine.pauseReason || ""), "the pause reason is cleared");
    assert.equal(host.engine.liveBet, null, "nothing was booked for an unfilled order");
    const reconciled = host.engine.journal.restoreEntries.find((entry) =>
      entry.type === "order_reconciled_unfilled" && entry.clientOrderId === pending.clientOrderId);
    assert.ok(reconciled, "a durable unfilled reconciliation row is recorded");
    assert.equal(reconciled.resolutionEvidence.status, "CLOSED_ROUND_NO_TRADES");

    assert.deepEqual(await host.call("reconcilePendingOrder"), { ok: false, reason: "no_pending_order" }, "a second tap is harmless");
    console.log("closed-round unfilled reconciliation tests ok");
  } finally {
    host?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
