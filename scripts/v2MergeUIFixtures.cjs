'use strict';
const http = require('node:http');

// Replace Binance REST responses only; no Vespera IPC handler, store, or calculation is stubbed.
async function installCandles(app, { seed = 350, forward = 200, boundary = Date.UTC(2025, 0, 1) } = {}) {
  await app.evaluate(({ app }, { seed, forward, boundary }) => {
    if (globalThis.vesperaLabCandleFeed) throw new Error('Fixture already installed');
    const req = process.mainModule.require.bind(process.mainModule);
    const { MarketData, INTERVAL_MS } = req(`${app.getAppPath()}/src/main/marketData.js`);
    const { Readable } = req('node:stream');
    const { EventEmitter } = req('node:events');
    const https = req('node:https');
    const originalGet = https.get;
    const originalFetchPage = MarketData.prototype._fetchKlinesPage;
    const markets = new Set();
    const keys = new Map();
    const cursor = new Map();
    function series(symbol, timeframe) {
      const interval = INTERVAL_MS[timeframe];
      if (!interval) throw new Error(`Unsupported fixture timeframe ${timeframe}`);
      const key = `${symbol}:${timeframe}`;
      if (!keys.has(key)) {
        const first = Math.floor(boundary / interval) * interval - seed * interval;
        keys.set(key, Array.from({ length: seed + forward }, (_, i) => {
          const center = 100 + i * 0.03 + Math.sin(i * 0.9) * 2;
          const open = center + Math.sin(i) * 0.6;
          const close = center + Math.cos(i) * 0.6;
          return { openTs: first + i * interval, closeTs: first + (i + 1) * interval - 1,
            open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume: 1, closed: true };
        }));
        cursor.set(key, seed);
      }
      return { key, bars: keys.get(key) };
    }
    https.get = function (input, ...args) {
      const url = typeof input === 'string' || input instanceof URL ? new URL(input) : null;
      if (!url || !['api.binance.com', 'data-api.binance.vision', 'api.binance.us'].includes(url.hostname) || url.pathname !== '/api/v3/klines') {
        return originalGet.call(this, input, ...args);
      }
      const { key, bars } = series(url.searchParams.get('symbol'), url.searchParams.get('interval'));
      const limit = Number(url.searchParams.get('limit'));
      const until = url.searchParams.has('endTime') ? Number(url.searchParams.get('endTime')) : Infinity;
      const rows = bars.slice(0, cursor.get(key)).filter(bar => bar.openTs <= until).slice(-limit)
        .map(b => [b.openTs, String(b.open), String(b.high), String(b.low), String(b.close), String(b.volume), b.closeTs]);
      const socket = new EventEmitter();
      socket.setTimeout = () => socket;
      socket.destroy = () => socket;
      queueMicrotask(() => args.at(-1)(Readable.from([Buffer.from(JSON.stringify(rows))])));
      return socket;
    };
    MarketData.prototype._fetchKlinesPage = function (...args) {
      markets.add(this);
      return originalFetchPage.apply(this, args);
    };
    globalThis.vesperaLabCandleFeed = {
      // Deliberately inject the normalized candle-close event, not a claim that REST/WS live timing is tested.
      publish(n) {
        let sent = 0;
        const active = new Map();
        for (const market of markets) {
          if (!market._wanted) continue;
          const { key } = series(market.symbol, market.timeframe);
          if (!active.has(key)) active.set(key, []);
          active.get(key).push(market);
        }
        for (const [key, subscribers] of active) {
          const start = cursor.get(key);
          const next = keys.get(key).slice(start, start + n);
          for (const bar of next) {
            for (const market of subscribers) {
              market._upsertBar(bar);
              market.emit('bar_close', { ...bar });
              sent++;
            }
          }
          cursor.set(key, start + next.length);
        }
        return { activeMarkets: active.size, sent };
      }
    };
  }, { seed, forward, boundary });
  return { publish: n => app.evaluate((_electron, count) => globalThis.vesperaLabCandleFeed.publish(count), n) };
}

// Test-only emulation for navigation with the dummy local provider; not a hardware or inference test.
async function emulateLocalModelHardware(app) {
  await app.evaluate(({ app }) => {
    const { AIAdvisor } = process.mainModule.require(`${app.getAppPath()}/src/main/aiAdvisor.js`);
    const original = AIAdvisor.prototype.localHardware;
    AIAdvisor.prototype.localHardware = function () {
      const hardware = original.call(this);
      const memoryBytes = Math.max(hardware.memoryBytes, hardware.requirements.memoryBytes);
      return { ...hardware, memoryBytes, eligible: hardware.availableDiskBytes >= hardware.requirements.availableDiskBytes };
    };
  });
}

// Run this after `run` has isolated the process. This is a dummy provider, NOT a real AI model.
async function withOllamaFixture(callback, { patch = { maType: 'EMA' }, explanation = 'Deterministic local provider fixture.' } = {}) {
  const model = 'qwen2.5:1.5b';
  const digest = `sha256:${'a'.repeat(64)}`;
  const server = http.createServer((request, response) => {
    request.resume();
    const payload = {
      '/api/tags': { models: [{ name: model, size: 1_000_000_000, digest }] },
      '/api/show': { license: 'Apache License, Version 2.0', digest },
      '/api/chat': { message: { content: JSON.stringify({ explanation, patch }) } },
    }[request.url];
    response.writeHead(payload ? 200 : 404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload ?? { error: 'fixture endpoint not supported' }));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try { return await callback({ model, url: `http://127.0.0.1:${server.address().port}` }); }
  finally { await new Promise(resolve => server.close(resolve)); }
}
module.exports = { installCandles, withOllamaFixture, emulateLocalModelHardware };
