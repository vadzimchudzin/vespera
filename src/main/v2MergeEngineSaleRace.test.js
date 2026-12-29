"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Engine } = require("./engine");

test("an overlapping partial-sale reconciliation cannot account for the same sale twice", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-sale-race-"));
  const reads = [];
  const e = new Engine({ userDataDir: dir, settings: { mode: "auto", dryRun: false },
    market: { bars: [], on() {}, start() {}, stop() {} },
    live: { inspectOrder: () => new Promise(resolve => reads.push(resolve)) } });
  t.after(() => { e.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const bet = { mode: "auto", dryRun: false, clientOrderId: "buy-1", tokenId: "123", side: "UP", shares: "10",
    sizeUsd: "4", feeUsd: "0.04", entryPrice: 0.4, slug: "test-round", placedAt: 1 };
  e.journal.write({ type: "order_sent", ...bet });
  e.liveBet = { ...bet };
  const clientOrderId = "sale-1", orderId = `0x${"a".repeat(64)}`;
  e.journal.beginOrder({ mode: "auto", action: "SELL", clientOrderId, positionId: bet.clientOrderId });
  e.journal.attachOrderEvidence(clientOrderId, { orderId, maker: "wallet", tokenId: "123", shares: 10,
    limitPrice: 0.3, feeRate: 0.07, feeExponent: 1 });
  const params = { clientOrderId, orderId, confirm: true };
  const first = e.resolvePendingOrder(params);
  const second = e.resolvePendingOrder(params);
  assert.equal(reads.length, 2);
  const fill = { ok: true, kind: "sold", sale: { orderId, tokenId: "123", shares: "3", proceedsUsd: "1.50", feeUsd: "0.10" },
    evidence: { orderId, status: "MATCHED" } };
  reads[0](fill);
  assert.equal((await first).remainingShares, "7.000000");
  reads[1](fill);
  assert.equal((await second).reason, "pending_order_changed");
  assert.equal(e.liveBet.shares, "7.000000");
  assert.equal(e.liveBet.saleProceedsUsd, "1.500000");
  assert.equal(e.journal.restoreEntries.filter(row => row.type === "sale_progress").length, 1);
});
