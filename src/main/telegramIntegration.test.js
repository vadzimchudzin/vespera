"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { TelegramBot } = require("./telegramBot");
const { ExecutionHost } = require("./executionHost");
const { ExecutionRouter } = require("./executionRouter");
const { createService } = require("../server/service");

const TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk";
const AUTH = "isolated-service-token-" + "a".repeat(40);
const roots = [];
function root() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-tg-integration-"));
  roots.push(dir);
  return dir;
}
const deliveries = [];
async function transport(method, payload) {
  if (method === "getMe") return { id: 123456789, username: "isolated_test_bot" };
  if (method === "getUpdates") return new Promise((resolve) => setTimeout(() => resolve([]), 20));
  if (method === "sendMessage") deliveries.push(payload);
  return true;
}
function engineOptions() {
  return {
    market: { bars: [], on() {}, start() {}, stop() {}, async loadHistory() {} },
    live: { configure() {}, async getQuote() { return null; } },
    telegramTransport: transport,
  };
}
function message(id, text, user = 111) {
  return { update_id: id, message: { from: { id: user }, chat: { id: user, type: "private" }, text } };
}

// Exercise the actual buttons that leave the outbox. Only the network and the
// direction of the test signals are simulated; sizing, fills and accounting are real Paper.
async function paperButtons() {
  const host = new ExecutionHost({ userDataDir: root(), engineOptions: {
    ...engineOptions(), settings: { mode: "paper", locale: "ru", timeframe: "5m", baseUsd: "5.00",
      sizingMode: "double", maxSteps: 8, paperBalance: "2000.00" },
  } });
  const store = host.telegramStore;
  store.update(c => { c.enabled = true; c.admins = ["111"]; c.token = TOKEN; });
  const sent = [];
  const bot = host.telegramBot = new TelegramBot({ host, store, getOwner: () => ({ owner: "local", active: true }),
    transport: async (method, payload) => {
      if (method !== "answerCallbackQuery") sent.push({ method, ...payload });
      return true;
    },
  });
  let seq = 1;
  const latest = () => sent.at(-1);
  const drain = async () => {
    const count = store.read().outbox.length;
    for (let i = 0; i < count; i++) await bot.flushOutbox();
    assert.equal(store.read().outbox.length, 0);
  };
  const key = prefix => latest().reply_markup.inline_keyboard.flat().find(k => k.callback_data.startsWith(prefix));
  async function tap(prefix) {
    const action = key(prefix);
    assert.ok(action, prefix + " missing: " + latest().text);
    assert.ok(Buffer.byteLength(action.callback_data) <= 64);
    const before = sent.length;
    await bot.processUpdate({ update_id: ++seq, callback_query: { id: "tap-" + seq, from: { id: 111 },
      message: { chat: { id: 111, type: "private" }, message_id: latest().message_id || before,
        reply_markup: latest().reply_markup }, data: action.callback_data } });
    await drain();
    assert.ok(sent.length > before);
    return latest().text;
  }
  const e = host.engine;
  let i = 1;
  async function settle(win, stake) {
    const bar = { openTs: i++ * 300000, close: 100 };
    await e._openFromSignal({ signal: "UP", reason: "test" }, bar);
    assert.equal(e.openBet()?.sizeUsd, stake.toFixed(2));
    await e.onBarClose({ openTs: i++ * 300000, closeTs: e.openBet().roundCloseTs, close: win ? 101 : 99 });
    assert.equal(e.openBet(), null);
    await drain();
  }
  try {
    await bot.processUpdate(message(seq, "/menu"));
    await drain();
    assert.equal(key("action:start").style, "success");
    assert.match(await tap("action:ladder"), /Лестница[\s\S]+8  ·  \$640.00/);
    assert.match(latest().text, /Риск с комиссиями: \$1319\.63/);
    assert.match(latest().text, /в минусе на шагах: 5, 6, 7, 8/);
    assert.equal(latest().method, "editMessageText");
    assert.equal(latest().message_id, 1);
    assert.match(await tap("action:trades"), /Пока нет сделок/);
    assert.match(await tap("action:balance"), /2000.00/);
    await tap("action:menu");
    await tap("action:start");
    assert.ok(e.running && e.mode === "paper");
    assert.equal(key("action:stop").style, "danger");
    await settle(false, 5);
    assert.match(latest().text, /шаг 2 из 8/);
    assert.match(await tap("action:ladder"), /Ставка по плану: \$10.00/);
    assert.equal(latest().method, "sendMessage", "keep settlement notification intact");
    await settle(false, 10);
    await settle(true, 20);
    assert.equal(e.risk.step, 1);
    assert.match(await tap("action:trades"), /✅ 1  ·  ❌ 2[\s\S]+\$20.00 → \$19.30/);
    await tap("action:stop");
    assert.equal(e.running, false);
    await tap("action:menu");
    await tap("action:start");
    for (const stake of [5, 10, 20, 40, 80, 160, 320, 640]) await settle(false, stake);
    assert.ok(e.risk.halted && !e.running);
    const pnl = e.todayPnl();
    await tap("action:menu");
    assert.ok(!key("action:start"));
    await tap("action:new");
    await tap("confirm:");
    assert.equal(e.risk.step, 1);
    assert.equal(e.todayPnl(), pnl);
    assert.equal(e.running, false);
    console.log("Paper: loss/loss/win reset; eight losses halted; Telegram menu, ladder, trades, balance, stop and confirmed reset OK");
  } finally { host.dispose(); }
}

async function run() {
  let router;
  let service;
  try {
    await paperButtons();
    const desktopRoot = root();
    const host = new ExecutionHost({ userDataDir: desktopRoot, engineOptions: engineOptions() });
    router = new ExecutionRouter({ userDataDir: desktopRoot, host, pollMs: 100000 });
    assert.equal((await router.dispatch("telegramConfigure", [{ token: TOKEN, enabled: true }])).ok, true);
    const status = await router.dispatch("telegramStatus");
    assert.equal(status.hasToken, true);
    assert.equal(status.botName, "isolated_test_bot");
    assert.ok(!JSON.stringify(status).includes(TOKEN));
    const pairing = await router.dispatch("telegramPair");
    assert.equal(pairing.ok, true);
    await host.telegramBot.processUpdate(message(1, `/pair ${pairing.code}`));
    assert.equal((await router.dispatch("telegramStatus")).adminId, "111");
    assert.equal((await router.dispatch("telegramTest")).ok, true);
    assert.ok(deliveries.some((item) => String(item.chat_id) === "111"));
    await host.telegramBot.processUpdate(message(2, "/start"));
    assert.equal(host.engine.running, true, "local bot starts the existing Paper engine through the router");
    await host.telegramBot.processUpdate(message(3, "/stop"));
    assert.equal(host.engine.running, false);
    assert.equal((await router.dispatch("telegramConfigure", [{ enabled: false }])).ok, true, "toggle works without re-entering saved token");
    assert.equal((await router.dispatch("telegramStatus")).hasToken, true);

    const serverRoot = root();
    service = createService({
      userDataDir: serverRoot, token: AUTH, telegramTransport: transport,
      hostFactory: (options) => new ExecutionHost({ ...options, engineOptions: engineOptions() }),
    });
    await new Promise((resolve) => service.server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${service.server.address().port}`;
    await router.configure({ url, token: AUTH });
    assert.equal((await router.switchMode("server")).ok, true);
    assert.equal((await router.dispatch("telegramStatus")).hasToken, false, "bot credentials are not cloned with the trading book");
    assert.equal((await router.dispatch("telegramConfigure", [{ token: TOKEN, enabled: true }])).ok, true);
    const serverPair = await router.dispatch("telegramPair");
    assert.equal(serverPair.ok, true);
    await service.host.telegramBot.processUpdate(message(1, `/pair ${serverPair.code}`));
    await service.host.telegramBot.processUpdate(message(2, "/start"));
    assert.equal(service.host.engine.running, true, "server Telegram starts the existing server engine");
    assert.equal(service.owner.desiredRunning, true, "Telegram start persists server restart intent");
    assert.equal(host.engine.running, false, "desktop remains standby");
    service.host.engine.settings.locale = "ru";
    service.host.engine.pause("budget_exceeded: private venue detail");
    const pause = service.host.telegramStore.read().outbox.at(-1);
    assert.match(pause.text, /Ставка с комиссией/);
    assert.doesNotMatch(pause.text, /private venue detail/);
    const refresh = pause.keyboard.flat().find((key) => key.callback_data === "action:status");
    assert.ok(refresh, "a real engine pause links to a fresh snapshot");
    await service.host.telegramBot.processUpdate({ update_id: 3, callback_query: {
      id: "tap", from: { id: 111 }, message: { chat: { id: 111, type: "private" } }, data: refresh.callback_data,
    } });
    const refreshed = service.host.telegramStore.read().outbox.at(-1);
    assert.match(refreshed.text, /Исполнитель: сервер[\s\S]+Ставка с комиссией/);
    assert.equal(service.host.engine.running, false, "refreshing status cannot resume a paused engine");
    assert.equal(host.engine.running, false);
    await service.host.telegramBot.processUpdate(message(4, "/stop"));
    assert.equal(service.owner.desiredRunning, false);
    const queuedBefore = service.host.telegramStore.read().outbox.length;
    service.host.engine.emit("order", { side: "UP", sizeUsd: "5.00", price: 0.5, feeUsd: "0.18" });
    assert.equal(service.host.telegramStore.read().outbox.length, queuedBefore + 1, "one engine event creates one notification per recipient");
    service.host.engine.paper.openBet = { side: "UP", sizeUsd: "5.00" };
    assert.equal((await router.switchMode("local")).ok, false);
    assert.equal(service.owner.owner, "server");
    assert.equal(service.host.telegramBot.stopped, false, "refused handoff does not disable the server bot");
    service.host.engine.paper.openBet = null;
    await host.telegramBot.processUpdate(message(4, "/start"));
    assert.equal(host.engine.running, false, "standby local bot cannot start a duplicate engine");
    assert.ok(!JSON.stringify(host.exportBundle()).includes(TOKEN));

    // Exercise the root-only reset through the service's real serializer.
    // No venue calls: the simulated live book has no exposure.
    const e = service.host.engine;
    e.mode = "auto";
    e.settings.dryRun = false;
    e.risk.onLoss(5);
    e.running = true;
    service.host.setTelegramDesiredRunning(true);
    const rootTap = (update_id, data) => service.host.telegramBot.processUpdate({ update_id, callback_query: {
      id: String(update_id), from: { id: 111 }, message: { chat: { id: 111, type: "private" } }, data,
    } });
    await rootTap(5, "action:reset");
    const challenge = service.host.telegramStore.read().confirmations.at(-1);
    assert.equal(challenge.action, "emergency_reset");
    assert.ok(e.running && service.owner.desiredRunning);
    await rootTap(6, "confirm:" + challenge.id);
    assert.equal(service.owner.desiredRunning, false);
    assert.equal(e.running, false);
    assert.equal(e.risk.step, 1);
    assert.match(service.host.telegramStore.read().outbox.at(-1).text, /Лестница сброшена/);
    assert.equal((await router.dispatch("telegramDisconnect")).ok, true);
    assert.equal((await router.dispatch("telegramStatus")).hasToken, false);
    assert.equal((await router.dispatch("telegramStatus")).adminId, null);
    console.log("Telegram local/server integration tests ok");
  } finally {
    router?.dispose();
    await service?.close();
    for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
