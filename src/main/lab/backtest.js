"use strict";

// Replays hypotheses over the hourly price history of resolved markets.
// The history is a trade/mid price, not a book: an entry pays the price plus `halfSpread` and the taker fee, an early
// exit receives the price minus both. Time left is measured to the market's scheduled end, never to the moment it
// actually resolved. The forward test on real asks is what finally decides.

const { matches } = require("./rules");

const STEP_H = 4;          // one observation per market per 4 hours
const HALF_SPREAD = 0.01;
const HOUR = 3600;

// Price of the series at or before t (binary search); null before the first point.
function priceAt(points, t) {
  let lo = 0, hi = points.length - 1, found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= t) { found = points[mid][1]; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

// Standard deviation of the hourly prices in the 24 h up to t; null when the market is younger than that.
function volAt(points, t) {
  if (!points.length || t - points[0][0] < 24 * HOUR) return null;
  const values = [];
  for (let h = 0; h <= 24; h++) values.push(priceAt(points, t - h * HOUR));
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
}

// The two sides of a market at one moment, in the shape rules.matches reads.
function observe(market, points, t) {
  const p = priceAt(points, t);
  if (p == null) return null;
  const start = points[0][0];
  const before = t - start >= 24 * HOUR ? priceAt(points, t - 24 * HOUR) : null;
  const move = before == null ? null : p - before;
  const base = { cat: market.cat, left: Math.max(0, (market.end - t) / HOUR), age: (t - start) / HOUR, vol24: volAt(points, t) };
  return [
    { ...base, yes: true, price: p, move24: move },
    { ...base, yes: false, price: 1 - p, move24: move == null ? null : -move },
  ];
}

const feePerShare = (price, rate, exponent = 1) => rate * (price * (1 - price)) ** exponent;

// Market: { id, event, cat, closed (s), end (s), res (payout of the first outcome), rate, exp, points: [[s, price]] }
function prepare(market) {
  const points = market.points;
  if (!points || points.length < 6) return null;
  const obs = [];
  // nothing from the last hour before the close: the outcome may already be in the price
  for (let t = points[0][0] + HOUR; t < market.closed - HOUR; t += STEP_H * HOUR) {
    const sides = observe(market, points, t);
    if (!sides) continue;
    const later = t + 24 * HOUR < market.closed - HOUR ? priceAt(points, t + 24 * HOUR) : null;
    for (const s of sides) obs.push({ ...s, later: later == null ? null : s.yes ? later : 1 - later });
  }
  if (!obs.length) return null;
  return { event: market.event, closed: market.closed, res: market.res, rate: market.rate, exp: market.exp || 1, obs };
}

// Return on the money paid for one trade; null when the price after costs is not a tradable one.
function tradeReturn({ price, later, yes, rule, res, rate, exp, halfSpread = HALF_SPREAD }) {
  const ask = price + halfSpread;
  if (!(ask < 0.995 && ask > 0.005)) return null;
  const cost = ask + feePerShare(ask, rate, exp);
  let proceeds = yes ? res : 1 - res;
  if (rule.exit === "24h" && later != null) {
    const bid = Math.max(0, later - halfSpread);
    proceeds = bid - feePerShare(bid, rate, exp);
  }
  return (proceeds - cost) / cost;
}

// One trade per event: the markets of an event move together, so they are not independent evidence.
function run(rule, dataset) {
  const trades = [], events = new Set();
  for (const m of dataset) {
    if (events.has(m.event)) continue;
    for (const o of m.obs) {
      if (!matches(rule, o)) continue;
      const r = tradeReturn({ price: o.price, later: o.later, yes: o.yes, rule, res: m.res, rate: m.rate, exp: m.exp });
      if (r == null) continue;
      trades.push({ r, closed: m.closed, price: o.price });
      events.add(m.event);
      break;
    }
  }
  return trades;
}

// Mean return and its t statistic. One imaginary total loss is added to the variance: a rule that has not lost yet
// (favourites) must not look riskless.
function stats(returns) {
  const n = returns.length;
  if (n < 2) return { n, mean: n ? returns[0] : 0, t: 0, win: 0 };
  const sum = returns.reduce((a, b) => a + b, 0), mean = sum / n;
  const all = returns.concat(-1), m2 = (sum - 1) / (n + 1);
  const sd = Math.sqrt(all.reduce((a, x) => a + (x - m2) ** 2, 0) / n);
  return { n, mean, t: sd > 0 ? (((sum - 1) / (n + 1)) / sd) * Math.sqrt(n + 1) : 0, win: returns.filter((x) => x > 0).length / n };
}

// Inverse of the normal distribution (Acklam), for the multiple-testing threshold.
function zFor(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (p > 0.5) return -zFor(1 - p);
  if (p < 0.02425) {
    const q = Math.sqrt(-2 * Math.log(p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = 0.5 - p, r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// The oldest 60% of the resolved markets train, the newest 40% test.
function split(markets) {
  const sorted = markets.slice().sort((a, b) => a.closed - b.closed);
  const cut = Math.floor(sorted.length * 0.6);
  return { train: sorted.slice(0, cut), test: sorted.slice(cut) };
}

const GATE = Object.freeze({ trainN: 100, trainT: 2, testN: 60, alpha: 0.1 });

/**
 * Judges one rule. `looks` is how many rules have been shown the test set so far (this one included): the bar rises
 * with every look (Bonferroni), so trying thousands of ideas cannot buy a pass by luck.
 */
function judge(rule, sets, looks, gate = GATE) {
  const train = stats(run(rule, sets.train).map((t) => t.r));
  if (!(train.n >= gate.trainN && train.mean > 0 && train.t >= gate.trainT)) return { pass: false, train, test: null, looked: false };
  const test = stats(run(rule, sets.test).map((t) => t.r));
  const need = zFor(gate.alpha / Math.max(1, looks));
  return { pass: test.n >= gate.testN && test.mean > 0 && test.t >= need, train, test, need, looked: true };
}

module.exports = { priceAt, volAt, observe, prepare, run, stats, zFor, split, judge, tradeReturn, feePerShare, GATE, HALF_SPREAD };
