"use strict";

/**
 * Covers what the live-quote work changed:
 *  - EMA series and the maType switch in the strategy
 *  - paper settlement on the real Polymarket payout instead of a flat x2
 *  - order sizing, min-size rejection and the unsupported-timeframe guard
 */

const assert = require("assert");
const { sma, smaSeries, emaSeries, maTypeOf, evaluateBar } = require("./strategy");
const { PaperBroker } = require("./paperBroker");
const { PolymarketAdapter } = require("./brokers/polymarketAdapter");
const { isSupportedTimeframe, resolveUpDown } = require("./brokers/polymarketMarkets");

// ── moving averages ──────────────────────────────────────────────────────────

const closes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

assert.deepStrictEqual(
  smaSeries(closes, 3).slice(0, 4),
  [null, null, 2, 3],
  "SMA series must match the point-wise sma()"
);
for (let i = 0; i < closes.length; i += 1) {
  assert.strictEqual(smaSeries(closes, 4)[i], sma(closes, 4, i), "series and sma() must agree");
}

const e = emaSeries(closes, 3);
assert.strictEqual(e[0], null);
assert.strictEqual(e[1], null);
assert.strictEqual(e[2], 2, "EMA seeds on the SMA of the first period");
assert.strictEqual(e[3], 4 * 0.5 + 2 * 0.5, "EMA steps with k = 2/(period+1)");
// On a step up, EMA reacts faster than SMA — that is the point of the option.
const step = [10, 10, 10, 10, 10, 20];
assert.ok(
  emaSeries(step, 3)[5] > smaSeries(step, 3)[5],
  "EMA must react to a jump faster than SMA"
);

assert.strictEqual(maTypeOf({}), "SMA", "SMA stays the default");
assert.strictEqual(maTypeOf({ maType: "ema" }), "EMA");
assert.strictEqual(maTypeOf({ maType: "nonsense" }), "SMA");

// EMA must actually reach the strategy, not just the chart.
function bar(open, close) {
  return { openTs: 0, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close };
}
const bars = [];
for (let i = 0; i < 40; i += 1) bars.push(bar(100 + i, 101 + i));
const withSma = evaluateBar(bars, bars.length - 1, { fastPeriod: 5, slowPeriod: 20 });
const withEma = evaluateBar(bars, bars.length - 1, { fastPeriod: 5, slowPeriod: 20, maType: "EMA" });
assert.notStrictEqual(withSma.ma20, withEma.ma20, "maType must change the fast line");
assert.ok(Number.isFinite(withEma.ma20) && Number.isFinite(withEma.ma200), "EMA lines are numeric");

// ── real payout instead of a flat x2 ─────────────────────────────────────────

async function payoutCase({ payout, side, settleClose, expectPnl, label }) {
  const broker = new PaperBroker({ startingBalance: "100.00", feeRate: 0, takerFeeRate: 0 });
  await broker.marketBuy({
    side,
    sizeUsd: "10.00",
    clientOrderId: "t1",
    round: { strike: 100, openTs: 1, closeTs: 2 },
    payout,
    price: payout ? 1 / payout : null,
  });
  const settled = broker.settle({ close: settleClose, closeTs: 2 });
  assert.strictEqual(settled.pnl, expectPnl, `${label}: expected ${expectPnl}, got ${settled.pnl}`);
  return settled;
}

(async () => {
  // Ask 0.70 → payout 1.4286 → a winning $10 returns $4.29, not $10.
  const win = await payoutCase({
    payout: 1 / 0.7,
    side: "UP",
    settleClose: 101,
    expectPnl: "4.29",
    label: "win at 0.70",
  });
  assert.strictEqual(win.status, "win");
  assert.strictEqual(win.balanceAfter, "104.29", "balance follows the real payout");

  // A loss is always the full stake, whatever the price was.
  await payoutCase({
    payout: 1 / 0.7,
    side: "UP",
    settleClose: 99,
    expectPnl: "-10.00",
    label: "loss at 0.70",
  });

  // No quote → the old flat x2 so nothing silently changes offline.
  await payoutCase({
    payout: null,
    side: "UP",
    settleClose: 101,
    expectPnl: "10.00",
    label: "fallback x2",
  });

  // Polymarket resolves "Up" when the end price is >= the start price.
  const flat = await payoutCase({
    payout: 1 / 0.7,
    side: "UP",
    settleClose: 100,
    expectPnl: "4.29",
    label: "flat is UP",
  });
  assert.strictEqual(flat.outcome, "UP");
  await payoutCase({
    payout: 1 / 0.7,
    side: "DOWN",
    settleClose: 100,
    expectPnl: "-10.00",
    label: "flat loses DOWN",
  });

  // Paper charges the crypto taker fee: stake × 0.07 × (1 − p). $10 at 0.50 → $0.35.
  {
    const feeBroker = new PaperBroker({ startingBalance: "100.00" });
    const placed = await feeBroker.marketBuy({
      side: "UP",
      sizeUsd: "10.00",
      clientOrderId: "fee",
      round: { strike: 100, openTs: 1, closeTs: 2 },
      payout: 2,
      price: 0.5,
    });
    assert.strictEqual(placed.feeUsd, "0.35");
    assert.strictEqual(placed.quoteSource, "polymarket");
    const lost = feeBroker.settle({ close: 99, closeTs: 2 });
    assert.strictEqual(lost.pnl, "-10.35", "a loss costs stake + fee");
    await feeBroker.marketBuy({
      side: "UP",
      sizeUsd: "10.00",
      clientOrderId: "fee2",
      round: { strike: 100, openTs: 3, closeTs: 4 },
      price: 0.5,
    });
    const won = feeBroker.settle({ close: 101, closeTs: 4 });
    assert.strictEqual(won.pnl, "9.65", "a win pays 20 shares − stake − fee");

    // A null fee rate from a missing quote must not become a zero fee.
    const nullRate = new PaperBroker({ startingBalance: "100.00" });
    const offline = await nullRate.marketBuy({
      side: "UP",
      sizeUsd: "10.00",
      clientOrderId: "n",
      round: { strike: 1, openTs: 1, closeTs: 2 },
      price: null,
      feeRate: null,
    });
    assert.strictEqual(offline.feeUsd, "0.35", "offline paper charges the fee at even odds");
    assert.strictEqual(offline.payout, 2);
  }

  // ── order sizing ───────────────────────────────────────────────────────────

  const quote = {
    ok: true,
    side: "UP",
    tokenId: "42",
    slug: "btc-updown-15m-1",
    price: 0.5,
    payout: 2,
    minOrderSize: 5,
    tickSize: 0.01,
    acceptingOrders: true,
  };
  const adapter = new PolymarketAdapter({
    apiKey: "k",
    apiSecret: "s",
    apiPassphrase: "p",
    walletAddress: "0xabc",
    privateKey: "0x01",
    slippage: 0, // exact-limit precision checks; slippage has its own cases below
    client: {},
  });
  adapter.getQuote = async () => quote;

  const sized = await adapter._sizeFromSignal({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
  assert.strictEqual(sized.makerAmount, "10000000", "USD is sent in 6-decimal micro units");
  assert.strictEqual(sized.takerAmount, "20000000", "shares = usd / price");
  assert.strictEqual(sized.quote.feeUsd, "0.35000", "20 × 0.07 × 0.5 × 0.5");
  assert.strictEqual(sized.side, 0, "signal orders are BUY");
  assert.strictEqual(sized.quote.shares, 20);

  // $1 at 0.50 is 2 shares — below Polymarket's 5-share floor.
  await assert.rejects(
    () => adapter._sizeFromSignal({ side: "UP", sizeUsd: "1.00", round: { openTs: 1 } }),
    (err) => err.code === "below_min_size" && err.minSizeUsd === 2.5,
    "a lot under the venue minimum must be refused before signing"
  );

  // Thin best ask: the FOK limit sweeps up to the level that covers the stake,
  // and amounts respect the 0.001 tick precision.
  adapter.getQuote = async () => ({
    ...quote,
    price: 0.512,
    tickSize: 0.001,
    feeRate: 0.07,
    asks: [
      { price: "0.530", size: "100" },
      { price: "0.512", size: "5" },
    ],
  });
  const swept = await adapter._sizeFromSignal({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
  assert.strictEqual(swept.quote.price, 0.53, "limit covers the whole stake");
  // Market BUY precision: USD ≤ 2 decimals, shares ≤ 4 decimals.
  assert.strictEqual(swept.makerAmount, "10000000", "the whole stake, in cents");
  assert.strictEqual(swept.takerAmount, "18867900", "10 / 0.53 truncated to 4 decimals");
  assert.strictEqual(Number(swept.makerAmount) % 10_000, 0);
  assert.strictEqual(Number(swept.takerAmount) % 100, 0);
  assert.strictEqual(swept.quote.feeUsd, (18.8679 * 0.07 * 0.53 * 0.47).toFixed(5));

  // Odd stake: $7.777 → $7.77 maker; fee schedule exponent is honoured.
  adapter.getQuote = async () => ({ ...quote, price: 0.6, tickSize: 0.01, feeRate: 0.07, feeExponent: 2, asks: [] });
  const odd = await adapter._sizeFromSignal({ side: "UP", sizeUsd: "7.777", round: { openTs: 1 } });
  assert.strictEqual(odd.makerAmount, "7770000");
  assert.strictEqual(odd.takerAmount, "12950000");
  assert.strictEqual(odd.quote.feeUsd, (12.95 * 0.07 * Math.pow(0.6 * 0.4, 2)).toFixed(5));

  // Live order: the wallet is spent, never overdrawn; the booked fill is what the CLOB reports.
  {
    const fills = [];
    const venue = new PolymarketAdapter({
      apiKey: "k",
      apiSecret: Buffer.from("s").toString("base64"),
      apiPassphrase: "p",
      walletAddress: "0x1111111111111111111111111111111111111111",
      privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
      slippage: 0,
      client: {
        configure() {},
        async balanceAllowance() {
          return { ok: true, status: 200, json: { balance: fills.balance } };
        },
        async postOrder(signed) {
          fills.push(signed);
          const spent = Number(signed.order.makerAmount) / 1e6;
          // fills a hair better than the 0.50 limit, like a real resting ask
          const shares = spent / 0.49;
          return { ok: true, status: 200, json: { success: true, status: "matched", orderID: "0xabc",
            makingAmount: String(Math.round(spent * 1e6)), takingAmount: String(Math.round(shares * 1e6)) } };
        },
      },
    });
    venue.getQuote = async () => ({ ...quote, price: 0.5, tickSize: 0.01, feeRate: 0.07, asks: [] });

    // A wallet that cannot cover the planned stake trades what it holds instead.
    fills.balance = "10100000"; // $10.10 against a $10 stake + $0.35 fee
    const sized = await venue.marketBuy({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
    assert.strictEqual(sized.sizedToBalance, true, "the wallet is spent, not overdrawn");
    assert.ok(Number(sized.sizeUsd) < 10 && Number(sized.sizeUsd) > 9, `stake shrinks to the balance (${sized.sizeUsd})`);
    assert.strictEqual(fills.length, 1);

    // Below the venue's minimum lot there is no valid order at any size.
    fills.balance = "1000000"; // $1.00
    const posted = fills.length;
    await assert.rejects(
      () => venue.marketBuy({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } }),
      (err) => err.code === "insufficient_balance" && /minimum lot/.test(err.message),
      "a wallet under the minimum lot is refused before signing"
    );
    assert.strictEqual(fills.length, posted, "nothing is signed when the lot cannot be covered");

    fills.balance = "50000000";
    const filled = await venue.marketBuy({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
    assert.strictEqual(filled.filled, true);
    assert.strictEqual(filled.shares, 20.408163, "price improvement preserves the actual filled shares");
    assert.strictEqual(filled.sizeUsd, "10.000000");
    assert.strictEqual(filled.limitPrice, 0.5);
    assert.ok(filled.price < 0.5);
  }

  // No fee details on /clob-markets means a fee-free market.
  {
    const free = new PolymarketAdapter({ client: { clobMarketInfo: async () => ({ ok: true, json: { mts: 0.01 } }) } });
    assert.deepStrictEqual(await free._feeSchedule("0x1"), { feeRate: 0, feeExponent: 1 });
    const crypto = new PolymarketAdapter({ client: { clobMarketInfo: async () => ({ ok: true, json: { fd: { r: 0.07, e: 1, to: true } } }) } });
    assert.deepStrictEqual(await crypto._feeSchedule("0x1"), { feeRate: 0.07, feeExponent: 1 });
  }

  // A closed round must never be traded.
  adapter.getQuote = async () => ({ ...quote, acceptingOrders: false });
  await assert.rejects(
    () => adapter._sizeFromSignal({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } }),
    (err) => err.code === "round_closed"
  );

  // Missing credentials still report auto_not_wired.
  const bare = new PolymarketAdapter({ client: {} });
  await assert.rejects(
    () => bare.marketBuy({ side: "UP", sizeUsd: "10.00" }),
    (err) => err.code === "auto_not_wired"
  );

  // ── timeframe guard ────────────────────────────────────────────────────────

  assert.ok(isSupportedTimeframe("5m") && isSupportedTimeframe("15m"));
  assert.ok(!isSupportedTimeframe("1m") && !isSupportedTimeframe("30m"));
  assert.ok(isSupportedTimeframe("1h") && isSupportedTimeframe("4h"));
  const unsupported = await resolveUpDown(
    { eventBySlug: async () => assert.fail("must not call the network for 1m") },
    { symbol: "BTCUSDT", timeframe: "1m", tsMs: Date.now() }
  );
  assert.strictEqual(unsupported.ok, false);
  assert.strictEqual(unsupported.reason, "timeframe_unsupported");
  const noRound = await resolveUpDown(
    { eventBySlug: async () => assert.fail("must not call the network for ADA") },
    { symbol: "ADAUSDT", timeframe: "15m", tsMs: Date.now() }
  );
  assert.strictEqual(noRound.reason, "symbol_unsupported");

  // ── entry price is the ask, not the bid ────────────────────────────────────
  // Polymarket's /price names the resting side: side=buy is the best bid.
  {
    const sides = [];
    const venue = new PolymarketAdapter({
      client: {
        configure() {},
        async price(_t, side) {
          sides.push(side);
          return { ok: true, json: { price: side === "sell" ? "0.80" : "0.79" } };
        },
        async midpoint() { return { ok: true, json: { mid: "0.795" } }; },
        async getOrderBook() {
          return { ok: true, json: { asks: [{ price: "0.82", size: "50" }, { price: "0.80", size: "100" }], bids: [{ price: "0.79", size: "100" }], tick_size: "0.01", min_order_size: "5" } };
        },
        async clobMarketInfo() { return { ok: true, json: { fd: { r: 0.07, e: 1 } } }; },
      },
    });
    venue.resolveRound = async () => ({ ok: true, slug: "s", round: { tokens: { UP: "1", DOWN: "2" }, conditionId: "0x1", acceptingOrders: true } });
    const q = await venue.getQuote({ side: "UP" });
    assert.deepStrictEqual(sides, ["sell"], "asks for the ask side");
    assert.strictEqual(q.price, 0.8, "best ask from the book, not the 0.79 bid");
  }

  // ── FOK slippage: sign above the book, book at the expected fill ───────────
  {
    const venue = new PolymarketAdapter({ client: {} });
    venue.getQuote = async () => ({ ...quote, price: 0.5, tickSize: 0.01, feeRate: 0.07, asks: [] });
    const s = await venue._sizeFromSignal({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
    assert.strictEqual(s.quote.limitPrice, 0.52, "default 2 cents of room");
    assert.strictEqual(s.takerAmount, "19230700", "minimum shares at the ceiling");
    assert.strictEqual(s.quote.price, 0.5, "booked at the ask it will fill at");
    assert.strictEqual(s.quote.shares, 20);
    assert.strictEqual(s.quote.feeUsd, "0.35000");
    const capped = await venue._sizeFromSignal({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 }, maxPrice: 0.51 });
    assert.strictEqual(capped.quote.limitPrice, 0.51, "max entry price caps the slippage");
    venue.getQuote = async () => ({ ...quote, price: 0.98, tickSize: 0.01, feeRate: 0.07, asks: [] });
    const top = await venue._sizeFromSignal({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
    assert.strictEqual(top.quote.limitPrice, 0.99, "never above 1 − tick");
  }

  // ── FAK, and a zero-fill kill is placed once more on a fresh book ─────────
  {
    const posted = [];
    const types = [];
    let replies = [];
    const venue = new PolymarketAdapter({
      apiKey: "k",
      apiSecret: Buffer.from("s").toString("base64"),
      apiPassphrase: "p",
      walletAddress: "0x1111111111111111111111111111111111111111",
      privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
      client: {
        configure() {},
        async balanceAllowance() { return { ok: true, status: 200, json: { balance: "50000000" } }; },
        async postOrder(signed) {
          posted.push(signed.order);
          types.push(signed.orderType);
          return replies.shift();
        },
      },
    });
    let quotes = 0;
    venue.getQuote = async () => {
      quotes += 1;
      return { ...quote, price: quotes === 1 ? 0.5 : 0.53, tickSize: 0.01, feeRate: 0.07, asks: [] };
    };
    const killed = { ok: false, status: 400, json: { error: "order couldn't be fully filled. FOK orders are fully filled or killed." }, raw: "" };
    replies = [killed, { ok: true, status: 200, json: { success: true, status: "matched", orderID: "0x1", makingAmount: "10", takingAmount: "18.867924" } }];
    const ok = await venue.marketBuy({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
    assert.strictEqual(posted.length, 2);
    assert.strictEqual(quotes, 2, "the retry re-reads the book");
    assert.strictEqual(ok.fokRetried, true);
    assert.strictEqual(ok.limitPrice, 0.57, "retry gets double room: 0.53 + 0.04");
    assert.strictEqual(ok.filled, true);
    assert.deepStrictEqual(types, ["FAK", "FAK"], "fill-and-kill: no FOK dust kills");
    assert.strictEqual(ok.partial, false);

    posted.length = 0;
    quotes = 0;
    replies = [killed, killed];
    await assert.rejects(
      () => venue.marketBuy({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } }),
      (err) => err.code === "clob_order_rejected" && /fully filled/.test(err.message)
    );
    assert.strictEqual(posted.length, 2, "one retry only");

    // FAK's own zero-fill message is retried the same way
    posted.length = 0;
    quotes = 0;
    replies = [
      { ok: false, status: 400, json: { error: "no orders found to match with FAK order. FAK orders are partially filled or killed if no match is found." }, raw: "" },
      { ok: true, status: 200, json: { success: true, status: "matched", orderID: "0x2", makingAmount: "6", takingAmount: "11.3207" } },
    ];
    const part = await venue.marketBuy({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } });
    assert.strictEqual(posted.length, 2);
    assert.strictEqual(part.partial, true, "a partial FAK fill is flagged");
    assert.strictEqual(part.sizeUsd, "6.000000", "and booked as filled without dropping micro-units");

    posted.length = 0;
    replies = [{ ok: false, status: 400, json: { error: "not enough balance / allowance" }, raw: "" }];
    await assert.rejects(() => venue.marketBuy({ side: "UP", sizeUsd: "10.00", round: { openTs: 1 } }));
    assert.strictEqual(posted.length, 1, "other rejections are not retried");
  }

  // ── L1 auth, key derivation and proxy signing ──────────────────────────────

  const {
    signClobAuth,
    addressFromPrivateKey,
    signatureTypeFor,
    buildOrder,
    CLOB_AUTH_DOMAIN,
    CLOB_AUTH_TYPES,
    CLOB_AUTH_MESSAGE,
  } = require("./brokers/orderSigner");
  const { ethers } = require("ethers");

  const TEST_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
  const signerAddr = addressFromPrivateKey(TEST_PK);

  const auth = await signClobAuth(TEST_PK, { timestamp: 1790110800, nonce: 0 });
  assert.strictEqual(auth.address, signerAddr);
  assert.strictEqual(
    ethers.utils.verifyTypedData(CLOB_AUTH_DOMAIN, CLOB_AUTH_TYPES, {
      address: auth.address,
      timestamp: "1790110800",
      nonce: 0,
      message: CLOB_AUTH_MESSAGE,
    }, auth.signature),
    signerAddr,
    "the ClobAuth signature must recover to the signing key"
  );

  assert.strictEqual(signatureTypeFor("EOA"), 0);
  assert.strictEqual(signatureTypeFor("POLY_PROXY"), 1);
  assert.strictEqual(signatureTypeFor("POLY_GNOSIS_SAFE"), 2);

  // Wallet address == signer address means a plain EOA.
  const eoa = new PolymarketAdapter({ privateKey: TEST_PK, walletAddress: signerAddr, client: {} });
  assert.strictEqual(eoa.resolvedWalletType(), "EOA");

  // A legacy email account funds from its CREATE2 proxy, so the order must be
  // POLY_PROXY; a Safe is POLY_GNOSIS_SAFE; any other address is a Deposit Wallet.
  const { proxyWalletAddress, safeWalletAddress } = require("./brokers/orderSigner");
  const proxyAddr = proxyWalletAddress(signerAddr);
  const proxy = new PolymarketAdapter({ privateKey: TEST_PK, walletAddress: proxyAddr, client: {} });
  assert.strictEqual(proxy.resolvedWalletType(), "POLY_PROXY");
  const safe = new PolymarketAdapter({ privateKey: TEST_PK, walletAddress: safeWalletAddress(signerAddr), client: {} });
  assert.strictEqual(safe.resolvedWalletType(), "POLY_GNOSIS_SAFE");
  const depositAddr = "0x1111111111111111111111111111111111111111";
  const deposit = new PolymarketAdapter({ privateKey: TEST_PK, walletAddress: depositAddr, client: {} });
  assert.strictEqual(deposit.resolvedWalletType(), "DEPOSIT_WALLET");
  assert.strictEqual(signatureTypeFor("DEPOSIT_WALLET"), 3);
  const forced = new PolymarketAdapter({ privateKey: TEST_PK, walletAddress: depositAddr, walletType: "POLY_PROXY", client: {} });
  assert.strictEqual(forced.resolvedWalletType(), "POLY_PROXY", "an explicit type wins over detection");
  assert.strictEqual(forced.detectedWalletType(), "DEPOSIT_WALLET", "detection is reported even when overridden");
  const keyless = new PolymarketAdapter({ walletAddress: depositAddr, client: {} });
  assert.strictEqual(keyless.detectedWalletType(), null, "no key: nothing detected, not a fake EOA");

  const proxyOrder = buildOrder({
    tokenId: "1",
    makerAmount: "1000000",
    takerAmount: "2000000",
    maker: proxyAddr,
    signer: signerAddr,
    signatureType: signatureTypeFor(proxy.resolvedWalletType()),
  });
  assert.strictEqual(proxyOrder.maker, proxyAddr, "funds come from the proxy wallet");
  assert.strictEqual(proxyOrder.signer, signerAddr, "the exported key signs");
  assert.strictEqual(proxyOrder.signatureType, 1);

  // ── CLOB V2 order signing ───────────────────────────────────────────────────
  {
    const {
      signOrder,
      exchangeDomain,
      ORDER_TYPES,
      TYPED_DATA_SIGN_TYPES,
      ORDER_TYPE_STRING,
      ZERO_BYTES32,
    } = require("./brokers/orderSigner");
    const order = buildOrder({
      tokenId: "123",
      makerAmount: "5200000",
      takerAmount: "10000000",
      maker: proxyAddr,
      signer: signerAddr,
      signatureType: 1,
      timestamp: 1790110800000,
    });
    for (const gone of ["nonce", "feeRateBps", "taker", "expiration"]) {
      assert.ok(!(gone in order), `V2 order has no ${gone}`);
    }
    assert.strictEqual(order.timestamp, "1790110800000");
    assert.strictEqual(order.metadata, ZERO_BYTES32);
    assert.ok(Number(order.salt) <= Number.MAX_SAFE_INTEGER);

    const signed = await signOrder(order, TEST_PK);
    const domain = exchangeDomain(false);
    assert.strictEqual(domain.version, "2");
    assert.strictEqual(domain.verifyingContract, "0xE111180000d2663C0091e4f400237545B87B996B");
    const { salt, maker, signer, tokenId, makerAmount, takerAmount, side, signatureType, timestamp, metadata, builder } = order;
    const msg = { salt, maker, signer, tokenId, makerAmount, takerAmount, side, signatureType, timestamp, metadata, builder };
    assert.strictEqual(ethers.utils.verifyTypedData(domain, ORDER_TYPES, msg, signed.signature), signerAddr);
    assert.strictEqual(
      ethers.utils._TypedDataEncoder.from(ORDER_TYPES).encodeType("Order"),
      ORDER_TYPE_STRING,
      "EIP-712 type string matches the V2 Order struct"
    );
    const negRisk = await signOrder(order, TEST_PK, { negRisk: true });
    assert.notStrictEqual(negRisk.signature, signed.signature, "neg-risk markets sign against their own exchange");

    // Deposit Wallet: ERC-7739 wrapped signature.
    const dwOrder = { ...order, maker: depositAddr, signer: depositAddr, signatureType: 3 };
    const dw = await signOrder(dwOrder, TEST_PK);
    const bytes = ethers.utils.arrayify(dw.signature);
    const typeLen = ORDER_TYPE_STRING.length;
    assert.strictEqual(bytes.length, 65 + 32 + 32 + typeLen + 2, "inner sig + separator + hash + type + length");
    assert.strictEqual((bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1], typeLen);
    const inner = ethers.utils.hexlify(bytes.slice(0, 65));
    const dwMsg = { ...msg, maker: depositAddr, signer: depositAddr, signatureType: 3 };
    const recovered = ethers.utils.verifyTypedData(domain, TYPED_DATA_SIGN_TYPES, {
      contents: dwMsg,
      name: "DepositWallet",
      version: "1",
      chainId: 137,
      verifyingContract: depositAddr,
      salt: ZERO_BYTES32,
    }, inner);
    assert.strictEqual(recovered, signerAddr, "inner TypedDataSign is signed by the account key");
    assert.strictEqual(
      ethers.utils.hexlify(bytes.slice(65, 97)),
      ethers.utils._TypedDataEncoder.hashDomain(domain)
    );
    assert.strictEqual(
      ethers.utils.hexlify(bytes.slice(97, 129)),
      ethers.utils._TypedDataEncoder.hashStruct("Order", ORDER_TYPES, dwMsg)
    );

    // Wire body + auth headers.
    const { ClobClient: Clob } = require("./brokers/clobClient");
    let sent = null;
    const wire = new Clob({
      apiKey: "key",
      apiSecret: Buffer.from("secret").toString("base64"),
      apiPassphrase: "pass",
      walletAddress: proxyAddr,
      signerAddress: signerAddr,
      signatureType: 1,
      request: async (url, opts) => {
        sent = { url, ...opts };
        return { ok: true, status: 200, json: { success: false, errorMsg: "not enough balance / allowance" } };
      },
    });
    const posted = await wire.postOrder(signed);
    assert.strictEqual(posted.ok, false, "success:false is a rejection even on HTTP 200");
    assert.strictEqual(posted.raw, "not enough balance / allowance");
    assert.strictEqual(sent.headers.POLY_ADDRESS, signerAddr, "L2 auth identifies the signer, not the funder");
    assert.strictEqual(sent.body.owner, "key");
    assert.strictEqual(sent.body.order.side, "BUY");
    assert.strictEqual(typeof sent.body.order.salt, "number");
    assert.strictEqual(sent.body.order.signature, signed.signature);
    assert.strictEqual(sent.body.order.timestamp, "1790110800000");
    assert.ok(!("feeRateBps" in sent.body.order) && !("nonce" in sent.body.order));

    await wire.balanceAllowance();
    assert.ok(sent.url.endsWith("/balance-allowance?asset_type=COLLATERAL&signature_type=1"), sent.url);
  }

  // Resolution is read from Gamma once the market closes.
  {
    const resolver = new PolymarketAdapter({
      client: {
        eventBySlug: async () => ({
          ok: true,
          status: 200,
          json: { markets: [{ closed: true, umaResolutionStatus: "resolved", version: "v1", clobTokenIds: '["111","222"]', outcomes: '["Up","Down"]', outcomePrices: '["0","1"]' }] },
        }),
      },
    });
    assert.deepStrictEqual(await resolver.resolvedOutcome("btc-updown-15m-1"), { resolved: true, outcome: "DOWN" });
    assert.deepStrictEqual(await resolver.resolvedOutcome("btc-updown-15m-1", { tokenId: "111", side: "UP" }), { resolved: true, outcome: "DOWN" });
    assert.deepStrictEqual(await resolver.resolvedOutcome("btc-updown-15m-1", { tokenId: "222", side: "UP" }), { resolved: false }, "same market must contain the held outcome token");
    const open = new PolymarketAdapter({
      client: { eventBySlug: async () => ({ ok: true, status: 200, json: { markets: [{ closed: false }] } }) },
    });
    assert.deepStrictEqual(await open.resolvedOutcome("x"), { resolved: false });
    for (const patch of [{ umaResolutionStatus: "proposed" }, { umaResolutionStatus: null }, { outcomePrices: '["0.01","0.99"]' }, { outcomePrices: '["0.5","0.5"]' }]) {
      const pending = new PolymarketAdapter({ client: { eventBySlug: async () => ({ ok: true, json: { markets: [{ closed: true, umaResolutionStatus: "resolved", outcomes: '["Up","Down"]', outcomePrices: '["0","1"]', ...patch }] } }) } });
      assert.deepStrictEqual(await pending.resolvedOutcome("x"), { resolved: false }, "price and closure alone do not prove final resolution");
    }
  }

  // Chainlink auto-resolution without an UMA proposal, as returned by Gamma.
  {
    const slug = "btc-updown-5m-1797442500";
    const bet = { slug, side: "DOWN", tokenId: "222" };
    const market = { slug, version: "v2", positionIds: ["111", "222"], outcomes: '["Up","Down"]',
      closed: true, acceptingOrders: false, automaticallyResolved: true, umaResolutionStatuses: "[]",
      resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomePrices: '["0","1"]' };
    const resolve = (patch = {}, position = bet, event = {}) => {
      const json = { slug, closed: true, markets: [{ ...market, ...patch }], ...event };
      const adapter = new PolymarketAdapter({ client: { eventBySlug: async () => ({ ok: true, json }) } });
      return adapter.resolvedOutcome(slug, position);
    };
    assert.deepStrictEqual(await resolve(), { resolved: true, outcome: "DOWN" });
    assert.deepStrictEqual(await resolve({ outcomePrices: [1, 0], umaResolutionStatuses: [] }), { resolved: true, outcome: "UP" });
    for (const patch of [
      { closed: false }, { acceptingOrders: true }, { automaticallyResolved: "true" }, { automaticallyResolved: false },
      { umaResolutionStatus: "proposed" }, { umaResolutionStatus: "disputed" },
      { umaResolutionStatuses: '["disputed"]' }, { umaResolutionStatuses: "invalid" },
      { slug: "other" }, { resolutionSource: "https://data.chain.link/streams/eth-usd-twap-60s-streams" },
      { positionIds: ["222", "111"] }, { outcomePrices: ["0.01", "0.99"] },
      { outcomePrices: [null, "1"] }, { outcomePrices: [false, true] }, { outcomePrices: ["1", "1"] },
    ]) assert.deepStrictEqual(await resolve(patch), { resolved: false }, JSON.stringify(patch));
    for (const event of [{ slug: "other" }, { closed: false }, { markets: [market, market] }]) {
      assert.deepStrictEqual(await resolve({}, bet, event), { resolved: false });
    }
    assert.deepStrictEqual(await resolve({}, null), { resolved: false });
    assert.deepStrictEqual(await resolve({}, { ...bet, slug: "other" }), { resolved: false });
  }

  // Derivation stores the credentials on the adapter.
  let asked = null;
  const deriving = new PolymarketAdapter({
    privateKey: TEST_PK,
    walletAddress: proxyAddr,
    client: {
      deriveApiKey: async (payload) => {
        asked = payload;
        return { ok: true, apiKey: "A", secret: "B", passphrase: "C" };
      },
      configure: () => {},
    },
  });
  const derived = await deriving.deriveCredentials();
  assert.strictEqual(derived.ok, true);
  assert.strictEqual(deriving.apiKey, "A");
  assert.strictEqual(deriving.apiSecret, "B");
  assert.strictEqual(deriving.apiPassphrase, "C");
  assert.strictEqual(asked.address, signerAddr, "L1 auth is sent for the signer address");
  assert.ok(deriving.hasL2(), "a derived key pair completes L2");

  const noKey = new PolymarketAdapter({ client: {} });
  assert.strictEqual((await noKey.deriveCredentials()).reason, "missing_private_key");

  // ── failures must be reportable, never a hang ─────────────────────────────

  const { requestJson, ClobClient, setProxy, currentProxy } = require("./brokers/clobClient");

  // An unreachable host has to resolve with a reason instead of rejecting —
  // a rejection left the API panel stuck on "signing and asking the CLOB".
  const dead = await requestJson("https://127.0.0.1:1/time", { timeoutMs: 1500 });
  assert.strictEqual(dead.ok, false);
  assert.strictEqual(dead.status, 0);
  assert.ok(dead.networkError, "a network failure is reported, not thrown");

  // A blocked region is a different failure from an unreachable host.
  const blockedClient = new ClobClient({
    request: async (url) =>
      url.includes("/api/geoblock")
        ? { ok: true, status: 200, json: { blocked: true, country: "BY", region: "HM" } }
        : { ok: false, status: 0, json: null, raw: "timeout", networkError: "timeout" },
  });
  const geo = await blockedClient.geoblock();
  assert.deepStrictEqual(
    { ok: geo.ok, blocked: geo.blocked, country: geo.country },
    { ok: true, blocked: true, country: "BY" }
  );

  const blockedVenue = new PolymarketAdapter({ client: blockedClient });
  const blockedPing = await blockedVenue.ping();
  assert.strictEqual(blockedPing.ok, false);
  assert.strictEqual(blockedPing.blocked, true, "ping says the region is blocked");
  assert.ok(blockedPing.message.startsWith("network:"), "and still reports the transport error");

  // Derivation surfaces the reason rather than hanging.
  const blockedDerive = new PolymarketAdapter({ privateKey: TEST_PK, client: blockedClient });
  const failed = await blockedDerive.deriveCredentials();
  assert.strictEqual(failed.ok, false);
  assert.ok(failed.reason, "a failed derive always carries a reason");

  // Proxy toggling is idempotent and clearable.
  setProxy("");
  assert.strictEqual(currentProxy().active, false);
  setProxy("http://127.0.0.1:9");
  assert.strictEqual(currentProxy().url, "http://127.0.0.1:9");
  setProxy("");
  assert.strictEqual(currentProxy().active, false, "clearing the proxy restores direct calls");

  // The agent ships as a runtime dependency, so a proxy URL actually routes.
  setProxy("http://127.0.0.1:9");
  assert.strictEqual(currentProxy().active, true, "https-proxy-agent must load");
  setProxy("");

  // ── proxy formats: HTTP CONNECT and SOCKS5 really route, typos never go direct ──
  {
    const net = require("net");
    const http = require("http");
    const { normalizeProxyUrl } = require("./brokers/clobClient");
    assert.strictEqual(normalizeProxyUrl("1.2.3.4:8080"), "http://1.2.3.4:8080", "host:port is HTTP");
    assert.strictEqual(normalizeProxyUrl(" socks5://h:1 "), "socks5://h:1");
    assert.strictEqual(normalizeProxyUrl(""), "");

    // local target so the test never needs the internet
    const target = net.createServer((s) => s.end()).listen(0, "127.0.0.1");
    await new Promise((r) => target.once("listening", r));
    const targetPort = target.address().port;
    const seen = [];
    const pipeTo = (client, host, port, onReady) => {
      const upstream = net.connect(port, host, () => onReady(upstream));
      upstream.on("error", () => client.destroy());
    };
    const httpProxy = http.createServer();
    httpProxy.on("connect", (req, client) => {
      seen.push(`http ${req.url}`);
      const [host, port] = req.url.split(":");
      pipeTo(client, host, Number(port), (up) => {
        client.write("HTTP/1.1 200 OK\r\n\r\n");
        up.pipe(client);
        client.pipe(up);
      });
    });
    // minimal SOCKS5, no auth, IPv4 / domain CONNECT
    const socks = net.createServer((client) => {
      client.once("data", () => {
        client.write(Buffer.from([5, 0]));
        client.once("data", (req) => {
          let host;
          let off;
          if (req[3] === 1) {
            host = [...req.slice(4, 8)].join(".");
            off = 8;
          } else {
            const len = req[4];
            host = req.slice(5, 5 + len).toString();
            off = 5 + len;
          }
          const port = req.readUInt16BE(off);
          seen.push(`socks ${host}:${port}`);
          pipeTo(client, host, port, (up) => {
            client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            up.pipe(client);
            client.pipe(up);
          });
        });
      });
      client.on("error", () => {});
    });
    await Promise.all([httpProxy, socks].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
    const url = `https://127.0.0.1:${targetPort}/api/geoblock`;
    const hop = async (proxy) => {
      setProxy(proxy);
      return requestJson(url, { timeoutMs: 3000 });
    };
    await hop(`127.0.0.1:${httpProxy.address().port}`);
    await hop(`socks5://127.0.0.1:${socks.address().port}`);
    assert.deepStrictEqual(seen, [`http 127.0.0.1:${targetPort}`, `socks 127.0.0.1:${targetPort}`], "both proxy kinds carry the call");
    const bad = await hop("ftp://127.0.0.1:1");
    assert.ok(/^proxy_unavailable: unsupported proxy scheme/.test(bad.networkError), "unknown scheme is refused, not sent direct");
    setProxy("http://user:secret@127.0.0.1:1");
    assert.ok(!currentProxy().url.includes("secret"), "proxy password is not echoed");
    setProxy("");
    for (const s of [target, httpProxy, socks]) s.close();
  }

  console.log("quote + payout tests ok");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
