"use strict";

// An order whose outcome was lost, whose round has closed and which Polymarket has
// purged from GET /data/order, filled as MAKER: one "Check order" (Telegram) must
// book it from the confirmed trade history and record the round's result.
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ExecutionHost } = require("./executionHost");
const { PolymarketAdapter } = require("./brokers/polymarketAdapter");
const { orderHash } = require("./brokers/orderSigner");
const { ethers } = require("ethers");

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-closed-round-"));
  let host;
  let seenHash;
  let listed = 0;
  const key = "0x" + "11".repeat(32);
  const maker = new ethers.Wallet(key).address;
  let posts = 0;
  const makerRow = (id, amount, price) => ({ id, taker_order_id: "0x" + "b".repeat(64), asset_id: "456", side: "BUY", trader_side: "MAKER",
    status: "CONFIRMED", size: amount, price: "0.58", fee_rate_bps: "1000",
    maker_orders: [{ order_id: seenHash, maker_address: maker, asset_id: "123", side: "BUY", matched_amount: amount, price, fee_rate_bps: "" }] });
  const venue = new PolymarketAdapter({ privateKey: key, walletAddress: maker, apiKey: "test", apiSecret: "cw==", apiPassphrase: "test", client: {
    configure() {},
    async postOrder(signed) { posts += 1; seenHash = orderHash(signed.order); throw new Error("response_lost"); },
    async getOrder() { return { ok: true, status: 200, json: null }; },
    async getTrade() { throw new Error("not used for a purged order"); },
    async listTrades(filter) {
      listed += 1;
      assert.equal(filter.maker_address, maker);
      return { ok: true, json: { data: [makerRow("m1", "5", "0.42"), makerRow("m2", "2.103447", "0.4200001236066324")], next_cursor: "LTE=" } };
    },
  } });
  venue.getBalance = async () => null;
  venue.getQuote = async () => ({ ok: true, price: 0.42, feeRate: 0.07, feeExponent: 1 });
  venue._sizeFromSignal = async () => ({ tokenId: "123", makerAmount: "4000000", takerAmount: "9520000", side: 0,
    quote: { side: "UP", slug: "btc-updown-5m-1", sizeUsd: "4.00", price: 0.42, limitPrice: 0.42, shares: 9.52, feeUsd: "0", feeRate: 0.07, feeExponent: 1 } });
  venue.resolvedOutcome = async () => ({ resolved: true, outcome: "UP" });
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
    bars.push({ openTs: closeTs - 899_999, closeTs, open: 100, close: 102, high: 103, low: 99 });

    const result = await host.call("reconcilePendingOrder");
    assert.equal(result.ok, true, `closed-round order must reconcile, got ${result.reason}`);
    assert.equal(result.kind, "filled");
    assert.equal(result.fill.shares, 7.103447);
    assert.equal(result.fill.sizeUsd, "2.983448");
    assert.ok(listed >= 1, "fills were read from the trade history");
    assert.equal(posts, 1, "reconciliation never repeats POST");
    assert.equal(host.engine.journal.pendingOrder(), null, "the unknown-order lock is released");
    assert.ok(!/order_outcome_unknown/.test(host.engine.pauseReason || ""));

    for (let i = 0; i < 50 && host.engine.liveBet; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(host.engine.liveBet, null, "the closed round is settled from Polymarket's result");
    const settled = host.engine.journal.restoreEntries.filter((entry) => entry.type === "settled" && entry.clientOrderId === pending.clientOrderId);
    assert.equal(settled.length, 1);
    assert.equal(settled[0].status, "win");

    assert.deepEqual(await host.call("reconcilePendingOrder"), { ok: false, reason: "no_pending_order" }, "a second tap is harmless");
    console.log("closed-round reconciliation tests ok");
  } finally {
    host?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
