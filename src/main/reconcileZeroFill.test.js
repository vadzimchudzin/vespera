"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('./engine');
const { inspectOrder } = require('./brokers/orderEvidence');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vespera-zero-fill-'));
  const hash = '0x' + 'a'.repeat(64), maker = '0x' + 'b'.repeat(40);
  const exact = { id: hash, maker_address: maker, asset_id: '123', side: 'BUY', status: 'CANCELED', size_matched: '0', associate_trades: [] };
  let response = { ok: false, status: 503 }, posts = 0;
  const venue = { async getOrder() { return response; }, async getTrade() { return { ok: false }; } };
  const make = () => new Engine({ userDataDir: dir, settings: { mode: 'auto', dryRun: false, entryStyle: 'limit' }, market: { bars: [], on() {}, stop() {} }, live: { hasPrivateKey: () => true, inspectOrder: (pending) => inspectOrder(venue, pending, maker), marketBuy: () => { posts++; throw Error('Must not repost'); } } });
  let e = make();
  const clientOrderId = 'synthetic-canceled-buy';
  const confirm = { clientOrderId, orderId: hash, confirm: true, expectedKind: 'canceled_unfilled' };
  try {
    e.journal.beginOrder({ mode: 'auto', clientOrderId, side: 'UP' });
    e.journal.attachOrderEvidence(clientOrderId, { orderId: hash, maker, tokenId: '123', slug: 'synthetic', sizeUsd: '5', feeExponent: 1 });
    e.journal.write({ type: 'order_live', orderId: hash, clientOrderId });
    assert.equal((await e.inspectPendingOrder()).reason, 'order_lookup_unavailable');
    e.dispose(); e = make();
    for (const bad of [{ id: 'wrong' }, { asset_id: '999' }, { maker_address: 'wrong' }, { side: 'SELL' }, { status: 'LIVE' },
      { status: 'MATCHED' }, { size_matched: null }, { size_matched: ' ' }, { size_matched: '1' }, { size_matched: '1e-999' },
      { associate_trades: undefined }, { associate_trades: ['trade'] }]) {
      response = { ok: true, json: { ...exact, ...bad } };
      assert.equal((await e.resolvePendingOrder(confirm)).ok, false, JSON.stringify(bad));
      assert.ok(e.journal.pendingOrder());
    }
    response = { ok: true, json: exact };
    assert.equal((await inspectOrder(venue, { ...e.journal.pendingOrder(), observedMatched: 1 }, maker)).ok, false);
    assert.equal((await e.inspectPendingOrder()).kind, 'canceled_unfilled');
    assert.equal((await e.resolvePendingOrder({ ...confirm, expectedKind: undefined })).ok, false);
    assert.equal((await e.resolvePendingOrder({ ...confirm, confirm: false })).ok, false);
    response = { ok: true, json: { ...exact, status: 'LIVE' } };
    assert.equal((await e.resolvePendingOrder(confirm)).ok, false, 'confirmation rechecks venue state');
    assert.equal((await e.start({ confirmLive: true })).reason, 'order_outcome_unknown');
    response = { ok: true, json: exact };
    e.journal.completeOrder = () => { throw Error('synthetic pending-file cleanup failure'); };
    assert.equal((await e.resolvePendingOrder(confirm)).reason, 'persistence_failed');
    e.dispose(); e = make(); response = { ok: false, status: 503 };
    assert.ok(e.journal.pendingOrder());
    assert.equal((await e.inspectPendingOrder()).kind, 'canceled_unfilled', 'durable proof survives restart and lookup outage');
    assert.equal((await e.resolvePendingOrder(confirm)).ok, true);
    e.dispose(); e = make();
    assert.equal((await e.resolvePendingOrder(confirm)).alreadyResolved, true);
    assert.equal(e.journal.pendingOrder(), null);
    assert.equal(await e._recoverResting(), null);
    assert.equal(e.journal.restoreEntries.filter(row => row.type === 'order_reconciled_unfilled').length, 1);
    assert.equal(e.openBet(), null);
    assert.equal(e.risk.step, 1);
    assert.equal(e.running, false);
    assert.equal(posts, 0);
    const { emergencyReset } = require('./emergencyReset');
    e.risk.onLoss(5);
    e.running = true;
    e._resumeAfterFinal = true;
    e.journal.beginOrder({ mode: 'auto', clientOrderId: 'reset-test', side: 'UP' });
    e.journal.attachOrderEvidence('reset-test', { orderId: hash, maker, tokenId: '123', feeExponent: 1 });
    assert.equal((await emergencyReset(e)).reason, 'pending');
    assert.equal(e.running, false);
    assert.equal(e._resumeAfterFinal, false);
    assert.equal(e.risk.step, 2);
    assert.ok(e.journal.pendingOrder());
    response = { ok: true, json: { ...exact, status: 'LIVE' } };
    let cancels = 0;
    e.live.probeOrder = async () => ({ ok: true, status: 'LIVE', matched: 0 });
    e.live.cancelOrder = async id => {
      assert.equal(id, hash); cancels++; response = { ok: true, json: exact }; return { ok: true };
    };
    assert.equal((await emergencyReset(e)).ok, true);
    assert.equal(cancels, 1);
    assert.equal(e.journal.pendingOrder(), null);
    assert.equal(e.risk.step, 1);
    assert.equal(e.running, false);
    assert.equal(posts, 0);
    console.log('ok canceled zero fill: fail closed, explicit recheck, durable retry, no repost');
  } finally { e.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(err => { console.error(err); process.exitCode = 1; });
