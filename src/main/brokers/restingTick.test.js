"use strict";

const assert = require("assert");
const { PolymarketAdapter } = require("./polymarketAdapter");

function adapterAt(price, tickSize = 0.01) {
  const adapter = new PolymarketAdapter({ client: {}, symbol: "BTCUSDT", timeframe: "15m" });
  adapter.getQuote = async () => ({
    ok: true, acceptingOrders: true, tokenId: "123", side: "UP", slug: "round",
    price, tickSize, minOrderSize: 1, asks: [{ price: String(price), size: "1000" }],
    feeRate: 0.07, feeExponent: 1,
  });
  return adapter;
}

const onTick = (maker, taker, priceMicro) => BigInt(maker) * 1_000_000n === BigInt(priceMicro) * BigInt(taker);

async function run() {
  // The order the client saw rejected: $2.00 resting at 0.42 went out as 2000000 / 4761900 = 0.42000042000042.
  const resting = await adapterAt(0.42)._sizeFromSignal({ sizeUsd: "2.00", slippage: 0, orderType: "GTC" });
  assert.strictEqual(resting.quote.limitPrice, 0.42);
  assert.ok(onTick(resting.makerAmount, resting.takerAmount, 420_000),
    `resting order priced off the tick: ${resting.makerAmount} / ${resting.takerAmount}`);
  assert.strictEqual(resting.takerAmount, "4760000");
  assert.strictEqual(resting.makerAmount, "1999200");

  for (const [tick, dp] of [[0.01, 2], [0.001, 3]]) {
    for (let p = 0.05; p < 0.95; p += 0.07) {
      const price = Number(p.toFixed(dp));
      for (const usd of ["1.00", "2.00", "3.33", "5.17", "7.01", "12.34"]) {
        const order = await adapterAt(price, tick)._sizeFromSignal({ sizeUsd: usd, slippage: 0, orderType: "GTC" });
        const priceMicro = Math.round(order.quote.limitPrice * 1e6);
        assert.ok(onTick(order.makerAmount, order.takerAmount, priceMicro), `$${usd} @ ${price}: ${order.makerAmount} / ${order.takerAmount}`);
        assert.ok(Number(order.makerAmount) <= Number(usd) * 1e6 + 1e-6, "never spends more than the stake");
        assert.strictEqual(Number(order.takerAmount) % 10_000, 0, "shares in whole cents");
      }
    }
  }

  // Marketable (FAK) orders keep the stake as the maker amount.
  const market = await adapterAt(0.42)._sizeFromSignal({ sizeUsd: "2.00", slippage: 0 });
  assert.strictEqual(market.makerAmount, "2000000");
}

run().then(() => console.log("resting tick tests ok")).catch((err) => { console.error(err); process.exit(1); });
