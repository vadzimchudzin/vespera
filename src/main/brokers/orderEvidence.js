"use strict";

const { takerFee } = require("../fees");

const terminal = new Set(["MATCHED", "CANCELED", "CANCELLED", "CANCELED_MARKET_RESOLVED"]);
const canceled = new Set(["CANCELED", "CANCELLED", "CANCELED_MARKET_RESOLVED"]);
const statusOf = (value) => String(value || "").toUpperCase().replace(/^ORDER_STATUS_|^TRADE_STATUS_/, "");
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const positive = (value) => value != null && value !== "" && Number.isFinite(Number(value)) && Number(value) > 0;
const fail = (reason) => ({ ok: false, reason });
// Venue prices are floats (0.4200001236066324 for a 0.42 limit): compare at a cent's ten-thousandth.
const PRICE_EPS = 1e-6;
const MAX_TRADE_PAGES = 20;

// Our part of one trade, or a failure reason. A resting (GTC) order that someone
// else hits is the MAKER of that trade: the trade's own side/asset/size/price then
// describe the taker (who may even be buying the opposite outcome), and our part
// is our row in maker_orders.
function legsOf(trade, prepared) {
  const role = String(trade.trader_side).toUpperCase();
  if (role === "TAKER") {
    if (!same(trade.taker_order_id, prepared.orderId) || String(trade.asset_id) !== String(prepared.tokenId) ||
        String(trade.side).toUpperCase() !== "BUY") return "trade_identity_mismatch";
    return [{ size: trade.size, price: trade.price, feeBps: trade.fee_rate_bps, taker: true }];
  }
  if (role === "MAKER") {
    const own = (Array.isArray(trade.maker_orders) ? trade.maker_orders : []).filter((m) => m && same(m.order_id, prepared.orderId));
    if (!own.length || own.some((m) => (m.maker_address && !same(m.maker_address, prepared.maker)) ||
        String(m.asset_id) !== String(prepared.tokenId) || String(m.side).toUpperCase() !== "BUY")) return "trade_identity_mismatch";
    // The venue leaves a maker row's fee_rate_bps empty: makers pay no fee on these markets.
    return own.map((m) => ({ size: m.matched_amount, price: m.price, feeBps: m.fee_rate_bps == null || m.fee_rate_bps === "" ? "0" : m.fee_rate_bps, taker: false }));
  }
  return "trade_identity_mismatch";
}

function tally(trades, prepared) {
  if (!positive(prepared.limitPrice) || Number(prepared.limitPrice) >= 1 || !positive(prepared.sizeUsd))
    return fail("order_evidence_invalid");
  const exponent = Number(prepared.feeExponent);
  let shares = 0;
  let spent = 0;
  let fee = 0;
  for (const trade of trades) {
    const legs = legsOf(trade, prepared);
    if (typeof legs === "string") return fail(legs);
    if (statusOf(trade.status) !== "CONFIRMED") return fail("trade_not_final");
    for (const leg of legs) {
      const size = Number(leg.size);
      const price = Number(leg.price);
      if (!positive(leg.size) || !positive(leg.price) || price >= 1 || price > Number(prepared.limitPrice) + PRICE_EPS) return fail("trade_amount_invalid");
      if (leg.feeBps == null || leg.feeBps === "" || !Number.isFinite(Number(leg.feeBps)) || Number(leg.feeBps) < 0) return fail("order_fee_unproven");
      const reported = Number(leg.feeBps) / 10000;
      // Takers pay the market's schedule saved with the order; a maker fill carries
      // the venue's maker rate (zero on crypto rounds) and is booked as reported.
      // The venue's taker rows carry fee_rate_bps "0" while the schedule is charged on
      // top of the notional (checked on-chain), so a zero is booked at the saved
      // schedule; a positive rate that differs from it is still refused.
      const scheduled = Number(prepared.feeRate);
      if (leg.taker && (!Number.isFinite(scheduled) || scheduled < 0 || (reported > 0 && Math.abs(reported - scheduled) > 1e-8))) return fail("order_fee_schedule_mismatch");
      const rate = leg.taker ? scheduled : reported;
      shares += size;
      spent += size * price;
      fee += rate > 0 ? takerFee(size, price, { rate, exponent }) : 0;
    }
  }
  return { ok: true, shares, spent, fee };
}

function filled(pending, prepared, sums, status, ids, feeSource) {
  const { shares, spent, fee } = sums;
  if (shares + 1e-6 < Number(pending.observedMatched || 0)) return fail("trade_evidence_incomplete");
  return {
    ok: true, kind: "filled",
    order: { side: pending.side, orderId: prepared.orderId, tokenId: prepared.tokenId, slug: prepared.slug,
      sizeUsd: spent.toFixed(6), price: spent / shares, entryPrice: spent / shares, shares, feeUsd: fee.toFixed(5),
      payout: shares / spent, filled: true, partial: spent < Number(prepared.sizeUsd) - 1e-6, orderStatus: status },
    evidence: { orderId: prepared.orderId, status, checkedAt: Date.now(), tradeIds: ids, feeSource },
  };
}

// Once its round has closed the venue answers GET /data/order with an empty body
// (the order is purged), but our trades stay in the trade history. The order can
// no longer fill, so every CONFIRMED trade that names it is the complete fill.
async function inspectFromTradeHistory(client, pending, prepared, now, expectedMatched = null) {
  const closeTs = Number(pending.roundCloseTs || pending.round?.closeTs);
  if (!Number.isFinite(closeTs) || !(closeTs > 0) || now < closeTs) return fail("order_lookup_unavailable");
  if (typeof client.listTrades !== "function") return fail("order_lookup_unavailable");
  const openTs = Number(pending.roundOpenTs || pending.round?.openTs) || closeTs - 15 * 60 * 1000;
  const from = Math.floor(openTs / 1000) - 120;
  const to = Math.ceil(closeTs / 1000) + 120;
  const found = new Map();
  let cursor = "";
  for (let page = 0; page < MAX_TRADE_PAGES; page += 1) {
    // asset_id would filter on the taker's asset (a maker fill's taker often buys the
    // other outcome), so select our trades by the round's time window instead.
    const result = await client.listTrades({ maker_address: prepared.maker, after: from, before: to }, cursor);
    if (!result?.ok || !result.json) return fail("trade_lookup_unavailable");
    const rows = Array.isArray(result.json) ? result.json : result.json.data;
    if (!Array.isArray(rows)) return fail("trade_evidence_invalid");
    for (const trade of rows) {
      if (!trade || typeof trade.id !== "string" || !trade.id) return fail("trade_evidence_invalid");
      const ours = same(trade.taker_order_id, prepared.orderId) ||
        (Array.isArray(trade.maker_orders) && trade.maker_orders.some((m) => m && same(m.order_id, prepared.orderId)));
      if (ours) {
        if (found.has(trade.id)) return fail("trade_evidence_incomplete");
        found.set(trade.id, trade);
      }
    }
    const next = Array.isArray(result.json) ? "" : String(result.json.next_cursor || "");
    if (!next || next === "LTE=") { cursor = null; break; }
    if (next === cursor) return fail("trade_evidence_incomplete");
    cursor = next;
  }
  if (cursor !== null) return fail("trade_evidence_incomplete");
  if (!found.size) {
    // The round is closed, pagination completed and no confirmed trade names the
    // order, while no partial match was ever observed on it. The venue purges
    // such an order from GET /data/order, so its absence here is affirmative
    // evidence it never filled — the same history the fill path above trusts.
    if ((expectedMatched == null || Number(expectedMatched) === 0) &&
        Number(pending.observedMatched || 0) === 0) {
      return { ok: true, kind: "canceled_unfilled", evidence: { orderId: prepared.orderId, maker: prepared.maker,
        tokenId: prepared.tokenId, status: "CLOSED_ROUND_NO_TRADES", matched: 0, tradeIds: [], checkedAt: now } };
    }
    return fail("order_fill_unproven");
  }
  const sums = tally([...found.values()], prepared);
  if (!sums.ok) return sums;
  if (expectedMatched != null && Math.abs(sums.shares - expectedMatched) > 1e-6) return fail("trade_evidence_incomplete");
  if (!(sums.shares > 0) || sums.spent > Number(prepared.sizeUsd) + 1e-6 || !Number.isFinite(sums.spent)) return fail("trade_evidence_incomplete");
  return filled(pending, prepared, sums, "CLOSED_ROUND", [...found.keys()], "confirmed_trade_history_after_close");
}

async function inspectOrder(client, pending, walletAddress, { now = Date.now() } = {}) {
  const prepared = pending?.prepared || pending?.evidence;
  if (!prepared || !/^0x[a-f0-9]{64}$/i.test(prepared.orderId || "")) return fail("order_hash_unavailable");
  if (!same(prepared.maker, walletAddress) || !["UP", "DOWN"].includes(pending.side)) return fail("order_identity_mismatch");
  if (typeof client.getOrder !== "function" || typeof client.getTrade !== "function") return fail("reconciliation_unsupported");
  if (!positive(prepared.feeExponent)) return fail("order_fee_unproven");
  const response = await client.getOrder(prepared.orderId);
  if (response?.ok && response.json == null) return inspectFromTradeHistory(client, pending, prepared, now);
  const closeTs = Number(pending.roundCloseTs || pending.round?.closeTs);
  const closed = closeTs > 0 && now >= closeTs;
  if (!response?.ok && response?.status === 404 && closed) return inspectFromTradeHistory(client, pending, prepared, now);
  if (!response?.ok || !response.json) return fail(response?.status === 404 ? "order_not_found_unproven" : "order_lookup_unavailable");
  const order = response.json;
  if (!same(order.id, prepared.orderId) || !same(order.maker_address, prepared.maker) ||
      String(order.asset_id) !== String(prepared.tokenId) || String(order.side).toUpperCase() !== "BUY") return fail("order_identity_mismatch");
  const status = statusOf(order.status);
  if (!terminal.has(status)) return fail("order_not_terminal");
  // An exact, terminal order response is affirmative evidence. An absent
  // order, an absent trade list, or an empty history cannot prove no fill.
  const exactZero = (value) => value === 0 || (typeof value === "string" && /^0+(?:\.0+)?$/.test(value));
  if (canceled.has(status) && exactZero(order.size_matched) && Array.isArray(order.associate_trades) && !order.associate_trades.length &&
      typeof prepared.tokenId === "string" && prepared.tokenId.length > 0 && Number(pending.observedMatched || 0) === 0) {
    return { ok: true, kind: "canceled_unfilled", evidence: { orderId: prepared.orderId, maker: prepared.maker,
      tokenId: prepared.tokenId, status, matched: 0, tradeIds: [], checkedAt: now } };
  }
  const matched = Number(order.size_matched);
  // Do not substitute history for a contradictory zero or a malformed list.
  if (closed && positive(order.size_matched) && (order.associate_trades == null ||
      (Array.isArray(order.associate_trades) && !order.associate_trades.length))) {
    return inspectFromTradeHistory(client, pending, prepared, now, matched);
  }
  if (!positive(order.size_matched) || !Array.isArray(order.associate_trades) || !order.associate_trades.length) return fail("order_fill_unproven");
  const ids = [...new Set(order.associate_trades)];
  if (ids.length > 100 || ids.some((id) => typeof id !== "string" || !id || id.length > 200)) return fail("order_evidence_invalid");
  const trades = [];
  for (const id of ids) {
    const result = await client.getTrade(id, prepared.maker);
    if (!result?.ok || !result.json) return fail("trade_lookup_unavailable");
    const rows = Array.isArray(result.json) ? result.json : result.json.data;
    if (!Array.isArray(rows)) return fail("trade_evidence_invalid");
    const matches = rows.filter((row) => row?.id === id);
    if (matches.length !== 1) return fail("trade_evidence_incomplete");
    trades.push(matches[0]);
  }
  const sums = tally(trades, prepared);
  if (!sums.ok) return sums;
  if (Math.abs(sums.shares - matched) > 1e-6 || sums.spent > Number(prepared.sizeUsd) + 1e-6 || !Number.isFinite(sums.spent)) return fail("trade_evidence_incomplete");
  return filled(pending, prepared, sums, status, ids, "confirmed_trades_and_saved_schedule");
}

module.exports = { inspectOrder };
