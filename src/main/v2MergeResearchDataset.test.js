"use strict";

const assert = require("node:assert/strict");
const { MarketData } = require("./marketData");
const { INTERVAL_MS } = require("./markets");

const step = INTERVAL_MS["15m"];
const end = 2000 * step;
const host = { com: "api.binance.com", mirror: "data-api.binance.vision", us: "api.binance.us" };
function rows(url, close) {
  const count = Number(url.searchParams.get("limit"));
  const last = Math.floor(Number(url.searchParams.get("endTime")) / step);
  return Array.from({ length: count }, (_, i) => {
    const openTs = (last - count + i + 1) * step;
    return [openTs, close, close, close, close, "1", openTs + step - 1];
  });
}

async function main() {
  const sources = [];
  const md = new MarketData({ fetchJson: async (raw) => {
    const url = new URL(raw);
    const first = Number(url.searchParams.get("endTime")) === end - 1;
    sources.push([url.hostname, first]);
    if (first && url.hostname === host.com) return rows(url, "100");
    if (url.hostname === host.us) return rows(url, "200");
    throw new Error("unavailable");
  } });
  await assert.rejects(md.loadHistory(1001, { beforeTs: end }), /unavailable/);
  assert.deepEqual(sources.map(([source]) => source), [host.com, host.com, host.mirror, host.com, host.mirror]);
  assert.equal(md.feedStatus().rest, null);

  sources.length = 0;
  const fallback = new MarketData({ fetchJson: async (raw) => {
    const url = new URL(raw);
    const first = Number(url.searchParams.get("endTime")) === end - 1;
    sources.push([url.hostname, first]);
    if (first && url.hostname !== host.us) throw new Error("unavailable");
    return rows(url, url.hostname === host.us ? "200" : "100");
  } });
  const history = await fallback.loadHistory(1001, { beforeTs: end });
  assert.equal(history.length, 1001);
  assert.ok(history.every((bar) => bar.close === 200));
  assert.deepEqual(sources.filter(([, first]) => !first), [[host.us, false]]);
  assert.equal(fallback.feedStatus().rest, null);
  assert.deepEqual(fallback.bars, []);
  console.log("Dated backtests never splice exchanges or change chart feed state when a page fails over");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
