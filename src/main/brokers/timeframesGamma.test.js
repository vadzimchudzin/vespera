"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { resolveUpDown } = require(process.env.MARKET_RESOLVER || "./polymarketMarkets");
const { exact } = require("../../../evidence/gamma-public.json");
const assetSet = ["btc", "eth", "sol", "xrp"];
const dec = "2026-12-09T21:48:00Z";
function lookup(seen, override = {}) {
  return { async eventBySlug(slug) {
    seen.push(slug);
    const response = { ...exact, ...override }[slug] || { status: 404, json: null };
    return { ...response, ok: response.status === 200 };
  } };
}
async function check(asset, timeframe, time, options = {}, overrides) {
  const seen = [];
  const result = await resolveUpDown(lookup(seen, overrides), {
    symbol: `${asset.toUpperCase()}USDT`, timeframe, tsMs: Date.parse(time), ...options,
  });
  return { ...result, seen };
}
for (const asset of assetSet) for (const timeframe of ["1h", "4h"]) {
  test(`Gamma ${asset} ${timeframe}: current published round`, async () => {
    const expected = `${asset}-updown-${timeframe}-1796850000`;
    const result = await check(asset, timeframe, dec);
    assert.equal(result.ok, true, JSON.stringify(result.seen));
    assert.equal(result.slug, expected);
    assert.deepEqual(result.seen, [expected]);
  });
}
test("Gamma historical compatibility: legacy hourly Binance and summer four-hour", async () => {
  for (const [tf,time,slug] of [
    ["1h", "2026-10-07T04:15:00Z", "bitcoin-up-or-down-october-7-2026-12am-et"],
    ["4h", "2026-10-07T03:30:00Z", "btc-updown-4h-1791331200"],
  ]) {
    const result = await check("btc", tf, time);
    assert.equal(result.ok, true);
    assert.equal(result.slug, slug);
  }
});
test("Gamma incident replay finds both exact November 26 markets", async () => {
  for (const tf of ["1h", "4h"]) {
    const r = await check("btc", tf, "2026-11-26T09:15:00Z");
    assert.equal(r.ok, true);
    assert.equal(r.slug, `btc-updown-${tf}-1795683600`);
    assert.equal(r.round.acceptingOrders, false, "historical lookup cannot turn a closed event live");
  }
});
test("Gamma four-hour coverage follows US fall-back and does not fill an undocumented gap", async () => {
  for (const [time,start] of [["2026-10-31T09:15:00Z", 1793433600], ["2026-11-01T09:00:00Z", 1793523600]]) {
    const r = await check("btc", "4h", time);
    assert.equal(r.ok, true);
    assert.equal(r.slug, `btc-updown-4h-${start}`);
  }
  const rejected = await check("btc", "4h", "2026-11-01T08:59:59Z");
  assert.equal(rejected.reason, "market_not_found");
});
test("Gamma four-hour round does not roll at UTC midnight", async () => {
  for (const [time,start] of [["2026-12-10T00:00:00Z", 1796850000], ["2026-12-10T00:59:59Z", 1796850000], ["2026-12-10T01:00:00Z", 1796864400]]) {
    const r = await check("btc", "4h", time);
    assert.equal(r.ok, true);
    assert.equal(r.slug, `btc-updown-4h-${start}`);
  }
});
test("Repeated local hour is two distinct epoch markets; a legacy alias must match exact UTC time", async () => {
  const starts = [1793509200, 1793512800];
  const template = exact["btc-updown-1h-1796850000"].json;
  const legacy = "bitcoin-up-or-down-november-1-2026-1am-et";
  const fixture = (slug, start, source) => ({ status: 200, json: {
    ...template, slug, startTime: new Date(start * 1000).toISOString(), endDate: new Date((start + 3600) * 1000).toISOString(),
    markets: [{ ...template.markets[0], slug, endDate: new Date((start + 3600) * 1000).toISOString(), eventStartTime: new Date(start * 1000).toISOString(), resolutionSource: source }],
  } });
  for (const start of starts) {
    const slug = `btc-updown-1h-${start}`;
    const r = await check("btc", "1h", new Date(start * 1000).toISOString(), {}, {
      [slug]: fixture(slug, start, template.markets[0].resolutionSource),
    });
    assert.equal(r.slug, slug);
    assert.equal(r.ok, true);
  }
  const r = await check("btc", "1h", new Date(starts[1]*1000).toISOString(), {}, {
    [legacy]: fixture(legacy, starts[0], "https://www.binance.com/en/trade/BTC_USDT"),
  });
  assert.equal(r.reason, "market_contract_mismatch");
});
test("Explicit UTC candle start cannot silently select a shifted venue round", async () => {
  const r = await check("btc", "4h", "2026-12-10T00:00:00Z", { requireRoundStart: true });
  assert.equal(r.reason, "market_round_start_mismatch");
  assert.equal((await check("btc", "4h", "2026-12-10T01:00:00Z", { requireRoundStart: true })).ok, true);
});
test("Lookup never falls back on HTTP errors or accepts the wrong resolution feed", async () => {
  const slug = "btc-updown-1h-1796850000";
  const failed = await check("btc", "1h", dec, {}, { [slug]: { status: 503 } });
  assert.deepEqual(failed.seen, [slug]);
  assert.equal(failed.reason, "http_503");
  const event = exact[slug].json;
  const mismatch = await check("btc", "1h", dec, {}, { [slug]: { status: 200,
    json: { ...event, markets: [{ ...event.markets[0], resolutionSource: "https://www.binance.com/en/trade/BTC_USDT" }] },
  } });
  assert.deepEqual(mismatch.seen, [slug]);
  assert.equal(mismatch.reason, "market_contract_mismatch");
});

test("All four legacy hourly aliases resolve only against their original Binance contracts", async () => {
  for (const [asset,name] of [["btc","bitcoin"], ["eth","ethereum"], ["sol","solana"], ["xrp","xrp"]]) {
    const r = await check(asset, "1h", "2026-10-07T04:15:00Z");
    assert.equal(r.ok, true);
    assert.equal(r.slug, `${name}-up-or-down-october-7-2026-12am-et`);
  }
});
test("Four-hour spring transition: uncovered historical feeds stay rejected; ET epoch stays calendar-correct", async () => {
  // The March 2026 archive uses the old Chainlink spot feed, and contains
  // overlapping rounds. Assert refusal rather than broadening settlement rules.
  const archive = await check("btc", "4h", "2026-03-08T08:00:00Z");
  assert.equal(archive.reason, "market_contract_mismatch");
  // Hypothetical later spring schedule using the verified 60s TWAP contract.
  for (const [time,start] of [["2027-03-14T07:59:59Z","2027-03-14T05:00:00Z"],
    ["2027-03-14T08:00:00Z","2027-03-14T08:00:00Z"]]) {
    const template = exact["btc-updown-4h-1796850000"].json;
    const slug = `btc-updown-4h-${Date.parse(start) / 1000}`;
    const endDate = new Date(Date.parse(start)+14400000).toISOString();
    const r = await check("btc", "4h", time, {}, { [slug]: { status: 200, json: {
      ...template, slug, startTime: start, endDate,
      markets: [{ ...template.markets[0], slug, eventStartTime: start, endDate }],
    } } });
    assert.equal(r.ok, true);
    assert.equal(r.slug, slug);
  }
});
// Keep the quote transport tied to the exact discovered V3 position.
function quoteBook4h() {
  const market = exact["btc-updown-4h-1796850000"].json.markets[0];
  return {
    async getOrderBook(tokenId) {
      assert.ok(market.positionIds.includes(tokenId));
      return { ok: true, json: { market: market.conditionId, asset_id: tokenId, asks: [{ price: "0.6", size: "100" }] } };
    },
    async clobMarketInfo(conditionId) {
      assert.equal(conditionId, market.conditionId);
      return { ok: true, json: { c: conditionId, v: "v2", t: market.positionIds.map(t => ({ t })), fd: { r: 0.07, e: 1 } } };
    },
  };
}

test("Adapter quotes the discovered venue market without submitting an order", async () => {
  const { PolymarketAdapter } = require(process.env.MARKET_ADAPTER || "./polymarketAdapter");
  const seen = [];
  const client = {
    ...lookup(seen),
    async price() { return { json: { price: "0.6" } }; },
    async midpoint() { return { json: { mid: "0.59" } }; },
    ...quoteBook4h(),
    async postOrder() { assert.fail("quote must not submit an order"); },
  };
  const adapter = new PolymarketAdapter({ symbol: "BTCUSDT", timeframe: "4h", client });
  const quote = await adapter.getQuote({ side: "UP", tsMs: Date.parse(dec) });
  assert.equal(quote.ok, true, quote.reason);
  assert.equal(quote.slug, "btc-updown-4h-1796850000");
  assert.equal(quote.price, 0.6, "uses simulated CLOB price on actual Gamma market identity");
  assert.equal((await adapter.getQuote({ tsMs: Date.parse(dec), requireRoundStart: true })).reason,
    "market_round_start_mismatch");
});

test("Unconfirmed Engine Test Order reaches preview for a shifted 4h round", async (t) => {
  const { PolymarketAdapter } = require(process.env.MARKET_ADAPTER || "./polymarketAdapter");
  const { Engine } = require(process.env.MARKET_ENGINE || "../engine");
  t.mock.method(Date, "now", () => Date.parse(dec));
  const live = new PolymarketAdapter({ symbol: "BTCUSDT", timeframe: "4h", client: {
    ...lookup([]),
    async price() { return { json: { price: "0.6" } }; },
    async midpoint() { return { json: { mid: "0.59" } }; },
    ...quoteBook4h(),
  } });
  live.marketBuy = async () => assert.fail("unconfirmed preview must not call marketBuy");
  const engine = { mode: "auto", live, risk: {}, openBet: () => null,
    _entryBudget: () => 10, isDryRun: () => true };
  const preview = await Engine.prototype._testOrder.call(engine, { side: "UP" });
  assert.equal(preview.reason, "test_confirm");
  assert.equal(preview.slug, "btc-updown-4h-1796850000");

  // Verify the caller would pass the same venue timestamps. Stop inside a fake
  // boundary method before any receipt, persistence, signing, or order routing.
  Object.assign(engine, { settings: { timeframe: "4h" }, journal: { write() {}, completeOrder() {} }, emit() {}, setupAttribution: () => ({}) });
  let actualRound;
  live.marketBuy = async ({ dryRun, round }) => {
    assert.equal(dryRun, true);
    actualRound = round;
    throw new Error("offline_stop_before_order");
  };
  const stopped = await Engine.prototype._testOrder.call(engine, { side: "UP", confirm: true });
  assert.equal(stopped.message, "offline_stop_before_order");
  assert.deepEqual(actualRound, { openTs: Date.parse("2026-12-09T21:00:00Z"), closeTs: Date.parse("2026-12-10T01:00:00Z") - 1 });
});

test("Four-hour exact UTC legacy fallback is allowed only after venue epoch 404", async () => {
  const template = exact["btc-updown-4h-1796850000"].json;
  const et = template.slug;
  const utc = "btc-updown-4h-1796846400";
  const startTime = "2026-12-09T20:00:00Z", endDate = "2026-12-10T00:00:00Z";
  const legacy = { status: 200, json: { ...template, slug: utc, startTime, endDate,
    markets: [{ ...template.markets[0], slug: utc, eventStartTime: startTime, endDate }],
  } };
  const fallback = await check("btc", "4h", dec, {}, { [et]: { status: 404 }, [utc]: legacy });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.slug, utc);
  assert.deepEqual(fallback.seen, [et, utc]);
  const bad = await check("btc", "4h", dec, {}, { [et]: { status: 200, json: {
    ...template, markets: [{ ...template.markets[0], endDate: "2026-12-10T02:00:00Z" }],
  } }, [utc]: legacy });
  assert.equal(bad.reason, "market_contract_mismatch");
  assert.deepEqual(bad.seen, [et]);
});
