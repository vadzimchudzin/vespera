"use strict";

const { INTERVAL_MS } = require("./markets");

// A confirmed fill is placed on the candle containing its execution time,
// not on the preceding signal candle (or a guessed candle across a feed gap).
function paperChartEntry(order, { symbol, timeframe, runId, setup, result, runInfo } = {}) {
  const interval = INTERVAL_MS[timeframe];
  const entryMs = order?.placedAt;
  if (!symbol || !interval || !Number.isFinite(entryMs) || entryMs <= 0 ||
      !order.clientOrderId || !["UP", "DOWN"].includes(order.side) || !(Number(order.sizeUsd) > 0)) return null;
  return {
    id: JSON.stringify([runId || "MAIN", symbol, timeframe, order.clientOrderId]),
    time: Math.floor(entryMs / interval) * interval / 1000,
    entryMs,
    side: order.side,
    size: order.sizeUsd,
    runId: runId || null,
    status: result?.status || null,
    pnl: result?.pnl ?? null,
    run: runInfo || null,
    setup: setup?.name || null,
    version: setup?.version || null,
    modified: setup?.modified === true,
  };
}

module.exports = { paperChartEntry };
