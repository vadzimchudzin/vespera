"use strict";

// Called only by the server's serialized Telegram handler after owner confirmation.
// Single-position book: never liquidate other positions held by the same wallet.
async function emergencyReset(engine) {
  engine.stop();
  const blocked = reason => ({ ok: false, reason });
  // Stop invalidates the order generation. Let the existing submitter finish
  // its cancel/readback instead of racing it with a second cancellation.
  for (let i = 0; i < 80 && engine._opening; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!engine.isLiveMoney() || engine._opening || engine._starting || engine._saleClosing || engine.running ||
      engine._testPositionActive() || engine.paper.openBet) return blocked("execution_busy");
  if (engine.finalPending || engine._finalReconcileBusy) return blocked("settlement");

  const pending = engine.journal.pendingOrder();
  if (pending) {
    const prepared = pending.prepared || pending.evidence;
    const orderId = prepared?.orderId;
    if (!orderId || pending.test) return blocked("pending");
    const sale = pending.action === "SELL";
    let inspection = await engine.inspectPendingOrder();
    if (engine.journal.pendingOrder() !== pending) return blocked("pending");
    if (!sale && inspection?.reason === "order_not_terminal" && prepared.tokenId) {
      // Inspect and probe both check wallet, order, token and side. Preserve
      // any observed partial match before withdrawing the outstanding rest.
      const probe = await engine._probeResting(orderId, prepared.tokenId);
      if (!probe?.ok || engine.journal.pendingOrder() !== pending) return blocked("pending");
      if (probe.matched > 0) engine.journal.recordOrderMatched(pending.clientOrderId, probe.matched);
      if (["LIVE", "OPEN"].includes(probe.status)) await engine.live.cancelOrder(orderId);
      inspection = await engine.inspectPendingOrder();
    }
    if (!inspection?.ok || inspection.evidence?.orderId !== orderId ||
        !(sale ? ["sold"] : ["filled", "canceled_unfilled"]).includes(inspection.kind)) return blocked("pending");
    const result = await engine.resolvePendingOrder({ clientOrderId: pending.clientOrderId,
      orderId, confirm: true, expectedKind: inspection.kind });
    if (!result?.ok || engine.journal.pendingOrder()) return blocked("pending");
    if (sale && engine.liveBet) return blocked("partial");
  }

  // Never mark a previously journaled resting order as gone on a restart.
  const last = engine.journal.entries.findLast(row => row.type === "order_live" && row.orderId);
  if (last && !engine._restingSettled(last)) {
    await engine._recoverResting();
    if (!engine._restingSettled(last) || engine.journal.pendingOrder()) return blocked("pending");
  }
  const bet = engine.liveBet;
  if (bet && bet.roundCloseTs && bet.roundCloseTs <= Date.now()) {
    const bar = engine.market.bars.find(b => b.closeTs === bet.roundCloseTs);
    if (bar && !engine.finalPending) engine._settleIfOpen(bar);
    if (engine.finalPending) engine.expediteFinalReconciliation();
    return blocked("settlement");
  }
  if (bet) {
    const sale = await engine.closePositionForReset();
    if (engine.journal.pendingOrder()) return blocked("pending");
    if (!sale?.ok) return blocked("sale_failed");
    if (!sale.complete || engine.liveBet) return blocked("partial");
  }
  if (engine.running || engine.finalPending || engine.journal.pendingOrder() ||
      engine.liveBet || engine._opening || engine._finalReconcileBusy) return blocked("execution_busy");
  engine.confirmLot(engine.settings.baseUsd, { resetSeries: true });
  engine.stop();
  return { ok: true };
}

module.exports = { emergencyReset };
