"use strict";

const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { TelegramConfigStore } = require("./settingsStore");
const { TelegramBot, TelegramError, addOutbox } = require("./telegramBot");

const TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk";
const dirs = [];

function createStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-telegram-"));
  dirs.push(dir);
  return new TelegramConfigStore(dir);
}

function fakeHost(snapshot = {}) {
  return {
    calls: [],
    async call(method, args = []) {
      this.calls.push({ method, args });
      if (method === "snapshot") return {
        mode: "auto", book: "live", running: false, status: "stopped", strategyId: "sma200_20", strategyName: "SMA 200/20",
        settings: { dryRun: false, baseUsd: "5.00" }, risk: { step: 2, maxSteps: 6, seriesLossUsd: 4 },
        paper: { balance: "1000.00", openBet: null }, liveBalance: { ok: true, value: "47.25", source: "live", pulsing: false },
        strategies: [{ id: "sma200_20" }],
        ...snapshot,
      };
      if (method === "start") return { ok: true };
      if (method === "stop") return { status: "stopped" };
      if (method === "setMode") return { mode: args[0] };
      if (method === "setStrategy") return { strategyId: args[0] };
      return { ok: true };
    },
  };
}

function privateMessage(updateId, userId, text) {
  const id = Number(userId);
  return { update_id: updateId, message: { from: { id }, chat: { id, type: "private" }, text } };
}

function callback(updateId, userId, data) {
  const id = Number(userId);
  return { update_id: updateId, callback_query: { id: `callback-${updateId}`, from: { id }, message: { chat: { id, type: "private" } }, data } };
}

function bot(store, host = fakeHost(), options = {}) {
  return new TelegramBot({ store, host, getOwner: () => ({ owner: options.owner || "server" }), transport: options.transport || (async () => true), now: options.now || Date.now });
}

async function run() {
  const store = createStore();
  store.write({ ...store.read(), token: TOKEN, enabled: true, botUsername: "vespera_test_bot" });
  const disk = fs.readFileSync(store.file, "utf8");
  assert.ok(!disk.includes(TOKEN), "bot token is never stored as plaintext");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(store.keyFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  }

  const host = fakeHost();
  const service = bot(store, host);
  const repeatedAccess = await service.processUpdate(privateMessage(0, "222", "/access"));
  assert.equal(repeatedAccess, true);
  const noticesBeforeDuplicate = store.read().outbox.filter((row) => row.chatId === "111" && /Access requested/.test(row.text)).length;
  await service.processUpdate(privateMessage(0, "222", "/access"));
  assert.equal(store.read().outbox.filter((row) => row.chatId === "111" && /Access requested/.test(row.text)).length, noticesBeforeDuplicate,
    "duplicate access requests do not repeatedly notify the administrator");
  await service.processUpdate(privateMessage(1, "222", "/status"));
  assert.equal(host.calls.length, 0, "unapproved private users cannot control the engine");
  assert.match(store.read().outbox.at(-1).text, /Access is not approved/);
  await service.processUpdate({ update_id: 2, message: { from: { id: 222 }, chat: { id: -100, type: "group" }, text: "/start" } });
  assert.equal(host.calls.length, 0, "group chats are ignored");

  const pairingCode = "A1B2C3D4E5F6";
  store.update((config) => { config.pairing = { hash: crypto.createHash("sha256").update(pairingCode).digest("hex"), expiresAt: Date.now() + 60_000 }; });
  await service.processUpdate(privateMessage(3, "111", `/pair ${pairingCode}`));
  assert.deepEqual(store.read().admins, ["111"], "the first admin is bootstrapped by the one-time code");
  assert.equal(store.read().pairing, null);
  await service.processUpdate(privateMessage(4, "222", "/access"));
  await service.processUpdate(privateMessage(5, "222", "/access"));
  assert.equal(store.read().outbox.filter((row) => row.chatId === "111" && /Access requested/.test(row.text)).length, 1,
    "repeated access requests do not notify the administrator again");
  assert.ok(store.read().requests.some((row) => row.userId === "222"));
  await service.processUpdate(callback(6, "111", "approve:222"));
  assert.ok(store.read().users.includes("222"), "root admin can approve a private access request");
  await service.processUpdate(privateMessage(7, "222", "/status"));
  assert.ok(host.calls.some((call) => call.method === "snapshot"));
  assert.match(store.read().outbox.at(-1).text, /Balance: \$47\.25 · wallet/);
  assert.ok(!/1000\.00/.test(store.read().outbox.at(-1).text), "the virtual book is not the wallet");
  await service.processUpdate(callback(8, "222", "action:admin"));
  assert.match(store.read().outbox.at(-1).text, /Only the root administrator/);

  const startsBefore = host.calls.filter((call) => call.method === "start").length;
  await service.processUpdate(privateMessage(9, "222", "/start"));
  assert.equal(host.calls.filter((call) => call.method === "start").length, startsBefore, "real start waits for confirmation");
  const challenge = store.read().confirmations.at(-1);
  assert.ok(challenge && challenge.action === "live_start");
  await service.processUpdate(callback(10, "222", `confirm:${challenge.id}`));
  assert.equal(host.calls.filter((call) => call.method === "start").length, startsBefore + 1);
  const rebooted = bot(store, host);
  assert.equal(await rebooted.processUpdate(callback(10, "222", `confirm:${challenge.id}`)), false, "a repeated Telegram update remains deduplicated after restart");
  assert.equal(host.calls.filter((call) => call.method === "start").length, startsBefore + 1, "repeat update cannot repeat a dangerous action");
  assert.ok(!store.read().confirmations.some((row) => row.id === challenge.id), "confirmation is consumed before the engine call");

  const adminCount = host.calls.length;
  const localOwnerBot = bot(store, host, { owner: "local" });
  await localOwnerBot.processUpdate(privateMessage(11, "222", "/stop"));
  assert.equal(host.calls.length, adminCount, "Telegram never impersonates or takes over a desktop owner");

  let time = Date.now() + 10_000;
  const retryStore = createStore();
  retryStore.write({ ...retryStore.read(), token: TOKEN, enabled: true });
  addOutbox(retryStore, "111", "durable notice");
  let tries = 0;
  const retryBot = bot(retryStore, fakeHost(), {
    now: () => time,
    transport: async () => {
      tries += 1;
      const error = new Error("429");
      error.retryAfter = 3;
      error.status = 429;
      throw error;
    },
  });
  await retryBot.flushOutbox();
  const pending = retryStore.read().outbox[0];
  assert.equal(tries, 1);
  assert.equal(pending.nextAt, time + 3000, "429 retry-after is durably honored");
  const afterRestart = bot(retryStore, fakeHost(), { now: () => time, transport: async () => { tries += 1; return true; } });
  await afterRestart.flushOutbox();
  assert.equal(tries, 1, "restart does not send before the persisted retry deadline");
  time += 3000;
  await afterRestart.flushOutbox();
  assert.equal(tries, 2);
  assert.equal(retryStore.read().outbox.length, 0, "successful outbox retry is removed durably");

  const deadLetterStore = createStore();
  deadLetterStore.write({ ...deadLetterStore.read(), token: TOKEN, enabled: true });
  addOutbox(deadLetterStore, "222", "permanently undeliverable");
  addOutbox(deadLetterStore, "111", "healthy delivery");
  const deadLetterAttempts = [];
  const deadLetterBot = bot(deadLetterStore, fakeHost(), { transport: async (_method, payload) => {
    deadLetterAttempts.push(payload.chat_id);
    if (String(payload.chat_id) === "222") throw new TelegramError("telegram_api_rejected", { status: 403, permanent: true });
    return true;
  } });
  await deadLetterBot.flushOutbox();
  await deadLetterBot.flushOutbox();
  assert.deepEqual(deadLetterAttempts, ["222", "111"], "a permanent 403 is dead-lettered so healthy recipients continue");
  assert.equal(deadLetterStore.read().deadLetters.length, 1, "permanent delivery failure is retained durably");
  assert.equal(deadLetterBot.status().deadLetterCount, 1);
  assert.match(deadLetterBot.status().lastError, /permanent_403/, "permanent failure remains visible after healthy delivery");

  const lockedStore = createStore();
  lockedStore.write({ ...lockedStore.read(), token: TOKEN, enabled: true, admins: ["111"] });
  const lockedHost = fakeHost();
  await bot(lockedStore, lockedHost, { owner: "local" }).processUpdate(privateMessage(1, "111", "/start"));
  assert.equal(lockedHost.calls.length, 0, "a Telegram identity has no control when local ownership is active");

  const revokedStore = createStore();
  revokedStore.write({ ...revokedStore.read(), token: TOKEN, enabled: true, admins: ["111"], users: ["222"] });
  const revokedHost = fakeHost();
  const revokedBot = bot(revokedStore, revokedHost);
  await revokedBot.processUpdate(privateMessage(1, "222", "/start"));
  const revokedChallenge = revokedStore.read().confirmations.at(-1);
  revokedStore.update((config) => { config.users = []; });
  await revokedBot.processUpdate(callback(2, "222", `confirm:${revokedChallenge.id}`));
  assert.equal(revokedHost.calls.filter((call) => call.method === "start").length, 0,
    "a revoked user cannot consume an earlier live-start confirmation");
  addOutbox(revokedStore, "222", "private financial update");
  addOutbox(revokedStore, "111", "admin update");
  await revokedBot.processUpdate(privateMessage(3, "111", "/revoke 222"));
  assert.ok(!revokedStore.read().outbox.some((row) => row.chatId === "222"), "revoking a user removes queued private financial updates");
  assert.ok(revokedStore.read().outbox.some((row) => row.chatId === "111"), "revocation preserves other users' queued updates");

  const changedStore = createStore();
  changedStore.write({ ...changedStore.read(), token: TOKEN, enabled: true, admins: ["111"], users: ["222"] });
  const changedHost = fakeHost();
  const changedBot = bot(changedStore, changedHost);
  await changedBot.processUpdate(privateMessage(1, "222", "/start"));
  const changedChallenge = changedStore.read().confirmations.at(-1);
  changedHost.call = async function (method, args = []) {
    this.calls.push({ method, args });
    if (method === "snapshot") return { ...await fakeHost().call("snapshot"), settings: { dryRun: false, baseUsd: "50.00" } };
    if (method === "start") return { ok: true };
    return { ok: true };
  };
  await changedBot.processUpdate(callback(2, "222", `confirm:${changedChallenge.id}`));
  assert.equal(changedHost.calls.filter((call) => call.method === "start").length, 0,
    "risk-setting changes invalidate a pending live-start confirmation");

  const unauthorizedStore = createStore();
  const unauthorizedHost = fakeHost();
  const unauthorized = bot(unauthorizedStore, unauthorizedHost, {
    transport: async () => { throw new TelegramError("telegram_api_rejected", { status: 401, permanent: true }); },
  });
  await assert.rejects(TelegramBot.testToken(TOKEN, unauthorized.transport), (error) => error.status === 401);
  const unsafe = await unauthorizedHost.call("snapshot");
  assert.ok(unsafe && !JSON.stringify(unauthorizedStore.read()).includes(TOKEN), "unauthorized token failures never persist credentials");

  const cappedStore = {
    state: { outbox: Array.from({ length: 1000 }, (_, index) => ({ id: String(index) })), lastError: null },
    update(fn) { fn(this.state); },
  };
  assert.equal(addOutbox(cappedStore, "111", "extra"), false, "outbox capacity never evicts undelivered records");
  assert.equal(cappedStore.state.outbox.length, 1000);
  assert.equal(cappedStore.state.lastError, "telegram_outbox_full");

  const menuStore = createStore();
  menuStore.write({ ...menuStore.read(), token: TOKEN, enabled: true, admins: ["111"], users: ["222"] });
  const menuHost = fakeHost();
  const menuBot = bot(menuStore, menuHost);
  menuBot.enqueueEvent({ type: "settled", payload: { side: "UP", status: "win", pnl: "1.25", feeUsd: "0.10", setup: { name: "Verified setup", version: 2, modified: false, fingerprint: "a".repeat(64) } } });
  assert.match(menuStore.read().outbox.at(-1).text, /Setup: Verified setup · v2/);
  await menuBot.processUpdate(privateMessage(1, "111", "/strategy"));
  assert.equal(menuStore.read().outbox.at(-1).keyboard[0][0].callback_data, "strategy:sma200_20");
  await menuBot.processUpdate(callback(2, "111", "strategy:sma200_20"));
  assert.ok(menuHost.calls.some((row) => row.method === "setStrategy" && row.args[0] === "sma200_20"));
  await menuBot.processUpdate(callback(3, "111", "mode:paper"));
  assert.ok(menuHost.calls.some((row) => row.method === "setMode" && row.args[0] === "paper"));
  await menuBot.processUpdate(callback(4, "222", "revoke:111"));
  assert.deepEqual(menuStore.read().admins, ["111"], "approved users cannot revoke administrator access");
  await menuBot.processUpdate(callback(5, "111", "revoke:222"));
  assert.deepEqual(menuStore.read().users, [], "admin revokes access through the button");

  // After «stopped» the bot says when trading goes on again; nothing is said when it never reported a stop.
  const statusStore = createStore();
  statusStore.write({ ...statusStore.read(), token: TOKEN, enabled: true, admins: ["111"] });
  const statusBot = bot(statusStore);
  const texts = (s) => s.read().outbox.map((row) => row.text);
  statusBot.enqueueEvent({ type: "status", payload: "watching" });
  assert.deepEqual(texts(statusStore), [], "a start that follows no reported stop is not announced");
  statusBot.enqueueEvent({ type: "status", payload: "stopped" });
  statusBot.enqueueEvent({ type: "status", payload: "warming_up" });
  statusBot.enqueueEvent({ type: "status", payload: "watching" });
  statusBot.enqueueEvent({ type: "status", payload: "watching" });
  assert.match(texts(statusStore)[0], /^Execution status: stopped\nNo new entries/);
  assert.deepEqual(texts(statusStore).slice(1), ["Execution status: running"]);
  statusBot.enqueueEvent({ type: "status", payload: { status: "paused", pauseReason: "final_settlement_pending:abc" } });
  statusBot.enqueueEvent({ type: "status", payload: "watching" });
  assert.match(texts(statusStore)[2], /^Execution status: paused\nWaiting for Polymarket/);
  assert.deepEqual(texts(statusStore).slice(3), ["Execution status: running"]);

  // The executor's interface language is Russian: the bot speaks Russian, buttons included.
  const ruStore = createStore();
  ruStore.write({ ...ruStore.read(), token: TOKEN, enabled: true, admins: ["111"] });
  const ruHost = fakeHost();
  ruHost.engine = { settings: { locale: "ru" } };
  const ruBot = bot(ruStore, ruHost);
  ruBot.enqueueEvent({ type: "status", payload: "stopped" });
  ruBot.enqueueEvent({ type: "status", payload: "watching" });
  ruBot.enqueueEvent({ type: "status", payload: { status: "paused", pauseReason: "final_settlement_pending:abc" } });
  ruBot.enqueueEvent({ type: "order", payload: { side: "DOWN", sizeUsd: "5.000000", status: "matched", price: 0.48515, feeUsd: "0.18020" } });
  ruBot.enqueueEvent({ type: "settled", payload: { side: "DOWN", status: "loss", pnl: "-5.18", feeUsd: "0.180200", setup: { name: "2 ема", version: 2, modified: true, fingerprint: "d529afb29d84ffff" } } });
  ruBot.enqueueEvent({ type: "signal", payload: { signal: "DOWN", size: "5.00" } });
  ruBot.enqueueEvent({ type: "halt", payload: {} });
  ruBot.notifyDesktop(true);
  ruBot.notifyDesktop(false);
  assert.deepEqual(texts(ruStore), [
    "Торговля: остановлена\nНовых входов нет. Перед стартом проверьте режим и ставку.", "Торговля: работает",
    "Торговля: на паузе\nЖдём окончательный результат раунда на Polymarket. До расчёта новых входов не будет.",
    "Ордер: DOWN · $5.000000 · исполнен по 0.48515 · комиссия $0.18020",
    "Расчёт: DOWN · минус · итог $-5.18 · комиссия $0.180200\nСетап: 2 ема · v2 · изменён · d529afb29d84",
    "Сигнал на вход: DOWN · $5.00",
    "Торговля: остановлена защитой\nСерия заблокирована защитой. Проверьте убыток и ставку, прежде чем подтверждать новую серию.",
    "Приложение на ПК снова на связи. Торгует по-прежнему сервер.",
    "Приложение на ПК отключилось. На сервер это не влияет: он работает как работал. Управление — здесь, в Telegram.",
  ]);
  const seen = texts(ruStore).length;
  await ruBot.processUpdate(privateMessage(1, "111", "/status"));
  await ruBot.processUpdate(privateMessage(2, "111", "/balance"));
  await ruBot.processUpdate(privateMessage(3, "111", "/start"));
  await ruBot.processUpdate(privateMessage(4, "111", "/stop"));
  await ruBot.processUpdate(privateMessage(5, "111", "/new"));
  await ruBot.processUpdate(privateMessage(6, "111", "/mode auto"));
  await ruBot.processUpdate(privateMessage(7, "111", "/strategy"));
  await ruBot.processUpdate(privateMessage(8, "111", "/settings"));
  await ruBot.processUpdate(privateMessage(9, "111", "/menu"));
  await ruBot.processUpdate(privateMessage(10, "111", "/nonsense"));
  await ruBot.processUpdate(privateMessage(11, "222", "/status"));
  const replies = ruStore.read().outbox.slice(seen);
  assert.match(replies[0].text, /^Торговля: остановлена\nИсполнитель: сервер\nНовых входов нет/);
  assert.match(replies[0].text, /Ордера на реальные деньги\.\nРежим: Авто\nСтратегия: SMA 200\/20/);
  assert.match(replies[0].text, /Баланс: \$47.25 · кошелёк Polymarket\nСерия: шаг 2 из 6 · убыток \$4/);
  assert.match(replies[0].text, /Позиция: нет\nСнимок: .* UTC/);
  assert.equal(replies[1].text, "Баланс: $47.25 · кошелёк Polymarket");
  assert.equal(replies[2].text, "Старт на реальные деньги: SMA 200/20 · базовая ставка $5.00 · предел ставки не задан. Подтвердите за 60 секунд.");
  assert.equal(replies[2].keyboard[0][0].text, "Подтвердить старт на реальные деньги");
  assert.match(replies[2].keyboard[0][0].callback_data, /^confirm:[a-f0-9]{24}$/, "the button still carries its action");
  assert.equal(replies[3].text, "Остановлено. Состояние: остановлена.");
  assert.equal(replies[5].text, "Режим: Авто. Торговля не запускалась.");
  assert.equal(replies[6].text, "Стратегия: sma200_20\nДоступны: sma200_20");
  for (const row of replies) {
    const prose = row.text.replace(/\/[a-z]+/g, "");                 // the commands themselves stay as typed
    assert.ok(/[А-Яа-я]/.test(prose) && !/\b(?:the|is|not|refused|Use|Choose|status|Trading)\b/.test(prose), `left in English: ${row.text}`);
    for (const key of (row.keyboard || []).flat()) {
      if (!key.callback_data.startsWith("strategy:")) assert.ok(/[А-Яа-я]/.test(key.text), `button left in English: ${key.text}`);
    }
  }
  const sentTest = [];
  await TelegramBot.testMessage(TOKEN, "111", async (method, payload) => { sentTest.push(payload.text); return { id: 1, username: "b" }; }, true);
  assert.equal(sentTest.at(-1), "Vespera: проверка Telegram — сообщения доходят.");

  // The balance line. Paper is the virtual book; Auto is the Polymarket wallet; a virtual number is never given out as the
  // wallet's. (The customer asked /status after the server restarted and got the demo $1005.13 for his real wallet.)
  async function ask(snapshot, { ru = false, command = "/status" } = {}) {
    const askStore = createStore();
    askStore.write({ ...askStore.read(), token: TOKEN, enabled: true, admins: ["111"] });
    const askHost = fakeHost(snapshot);
    if (ru) askHost.engine = { settings: { locale: "ru" } };
    await bot(askStore, askHost).processUpdate(privateMessage(1, "111", command));
    return askStore.read().outbox.at(-1).text;
  }
  const demo = { paper: { balance: "1005.13", openBet: null } };
  const paperBook = { ok: true, value: "1005.13", source: "paper", pulsing: false };

  assert.match(await ask({ ...demo, mode: "paper", book: "paper", liveBalance: paperBook }), /\nBalance: \$1005\.13 · paper\n/, "Paper shows its virtual book, labelled");
  const restarted = await ask({ ...demo, liveBalance: paperBook });          // an engine that has not read the wallet yet
  assert.match(restarted, /\nBalance: checking\n/);
  assert.ok(!restarted.includes("1005.13"), "a restarted Auto session does not report the paper book as the wallet");
  assert.equal(await ask({ ...demo, liveBalance: paperBook }, { command: "/balance" }), "Balance: checking");
  assert.equal(await ask({ ...demo, liveBalance: { ok: false, value: "0.00", source: "live", pulsing: true, reason: "checking" } }, { command: "/balance" }), "Balance: checking");
  const unreadable = await ask({ ...demo, liveBalance: { ok: false, value: "0.00", source: "live", pulsing: true, reason: "no_balance" } });
  assert.match(unreadable, /\nBalance: unavailable \(no_balance\)\n/, "an unreadable wallet is not shown as $0.00");
  assert.ok(!unreadable.includes("0.00"));
  assert.equal(await ask({ liveBalance: { ok: true, value: "47.25", source: "live", pulsing: false, stale: true, reason: "no_balance", at: 1 } }, { command: "/balance" }),
    "Balance: $47.25 · wallet · last known");
  const dry = await ask({ ...demo, book: "dry", settings: { dryRun: true, baseUsd: "5.00" } });
  assert.match(dry, /\nMode: auto \(dry run\)\nStrategy: SMA 200\/20\nBalance: \$47\.25 · wallet\nDry-run account: \$1005\.13\nSeries:/, "a dry run shows the wallet and, apart, its virtual account");
  assert.equal(await ask({ ...demo, book: "dry", settings: { dryRun: true, baseUsd: "5.00" } }, { command: "/balance" }), "Balance: $47.25 · wallet\nDry-run account: $1005.13");

  assert.match(await ask({ ...demo, liveBalance: paperBook }, { ru: true }), /\nБаланс: проверяю…\n/);
  assert.equal(await ask({ ...demo, liveBalance: { ok: false, value: "0.00", source: "live", pulsing: true, reason: "no_balance" } }, { ru: true, command: "/balance" }), "Баланс: недоступен (no_balance)");
  assert.equal(await ask({ ...demo, book: "dry", settings: { dryRun: true, baseUsd: "5.00" } }, { ru: true, command: "/balance" }),
    "Баланс: $47.25 · кошелёк Polymarket\nПробный счёт (виртуальный): $1005.13");
  assert.equal(await ask({ ...demo, mode: "paper", book: "paper", liveBalance: paperBook }, { ru: true, command: "/balance" }), "Баланс: $1005.13 · виртуальный (Пейпер)");
  assert.equal(await ask({ liveBalance: { ok: true, value: "47.25", source: "live", pulsing: false, stale: true, at: 1 } }, { ru: true, command: "/balance" }),
    "Баланс: $47.25 · кошелёк Polymarket · последнее известное");

  // "Check order" books an unknown order only on the venue's proof and says what it found.
  async function check(answer, { ru = true, via = "button" } = {}) {
    const checkStore = createStore();
    checkStore.write({ ...checkStore.read(), token: TOKEN, enabled: true, admins: ["111"] });
    const checkHost = fakeHost();
    const plain = checkHost.call.bind(checkHost);
    checkHost.call = async (method, args) => (method === "reconcilePendingOrder" ? (checkHost.calls.push({ method, args }), answer) : plain(method, args));
    if (ru) checkHost.engine = { settings: { locale: "ru" } };
    await bot(checkStore, checkHost).processUpdate(via === "button" ? callback(1, "111", "action:check") : privateMessage(1, "111", "/check"));
    return { ...checkStore.read().outbox.at(-1), calls: checkHost.calls.map((c) => c.method) };
  }
  const booked = await check({ ok: true, kind: "filled", clientOrderId: "2026-11-26-5m-1795678500000-UP-1",
    fill: { side: "UP", shares: 9.507585, sizeUsd: "3.993186", price: 0.42000003 }, state: { status: "paused" } });
  assert.deepEqual(booked.calls, ["reconcilePendingOrder"]);
  assert.match(booked.text, /^Ордер подтверждён Polymarket: UP 9\.51 @ 0\.42 \(\$3\.99\)/);
  const unproven = await check({ ok: false, reason: "order_fill_unproven", clientOrderId: "c-1" }, { via: "command" });
  assert.match(unproven.text, /Polymarket пока не подтвердил исполнение[\s\S]+Не отправляйте ордер повторно[\s\S]+c-1/);
  assert.doesNotMatch(unproven.text, /order_fill_unproven/);
  assert.equal(unproven.keyboard[0][0].callback_data, "action:check");
  assert.ok(!unproven.keyboard.flat().some(key => key.callback_data === "action:start"));
  assert.equal((await check({ ok: false, reason: "no_pending_order" }, { ru: false })).text, "No unresolved order.");

  // Refresh rewrites only the bot panel. Retry cannot revert to an older screen,
  // and a deleted panel falls back to a normal message.
  const panelStore = createStore();
  panelStore.write({ ...panelStore.read(), token: TOKEN, enabled: true, admins: ["111"] });
  const methods = [];
  const panelHost = fakeHost({ mode: "paper", book: "paper", plan: {
    price: 0.5, totalAtRisk: 1319.63, steps: [{ step: 1, stake: 5, capped: true }], limitedByBudget: true,
  } });
  const panelBot = bot(panelStore, panelHost, { transport: async (method) => {
    if (method === "answerCallbackQuery") return;
    methods.push(method);
    if (method === "editMessageText") throw new TelegramError("cannot_edit", { status: 400, permanent: true });
  } });
  for (const [id, action] of [[1, "action:trades"], [2, "action:ladder"]]) {
    const update = callback(id, "111", action);
    Object.assign(update.callback_query.message, { message_id: 47, reply_markup: {
      inline_keyboard: [[{ callback_data: "action:balance" }]],
    } });
    await panelBot.processUpdate(update);
  }
  assert.equal(panelStore.read().outbox.length, 1);
  assert.match(panelStore.read().outbox[0].text, /capped[\s\S]+limit cuts[\s\S]+Balance cannot cover/);
  await panelBot.flushOutbox();
  await panelBot.flushOutbox();
  assert.deepEqual(methods, ["editMessageText", "sendMessage"]);
  assert.equal(panelStore.read().outbox.length, 0);

  // A dashboard refresh is read-only; old message buttons never authorize an action.
  const uiStore = createStore();
  uiStore.write({ ...uiStore.read(), token: TOKEN, enabled: true, admins: ["111"], users: ["222"] });
  const snapshot = { status: "paused", pauseReason: "venue_down: private diagnostic", autoResumePending: true,
    settings: { baseUsd: "5.00", dryRun: false, dailyLossLimitUsd: 20, maxSeriesLossUsd: 15 }, todayPnl: "-6.50" };
  const uiHost = fakeHost(snapshot);
  uiHost.engine = { settings: { locale: "ru" } };
  const recorded = [];
  const desired = [];
  uiHost.setTelegramDesiredRunning = (value) => desired.push(value);
  const plainCall = uiHost.call.bind(uiHost);
  uiHost.call = async (method, args) => {
    const answer = await plainCall(method, args);
    if (method === "start" && snapshot.finalPending) return { ok: false, reason: "final_settlement_pending", autoResumePending: true };
    if (method === "reconcileFinalSettlement") return { ok: false, reason: "final_settlement_pending" };
    return answer;
  };
  let clock = Date.UTC(2026, 11, 17, 5, 32);
  const uiBot = bot(uiStore, uiHost, { now: () => clock, transport: async (method) => recorded.push(method) });
  let seq = 0;
  const latest = () => uiStore.read().outbox.at(-1);
  const buttons = () => latest().keyboard.flat().map((key) => key.callback_data);
  const tap = async (data, id = "222") => {
    await uiBot.processUpdate(callback(++seq, id, data));
    return latest().text;
  };
  const menu = await tap("action:menu");
  assert.match(menu, /Polymarket недоступен[\s\S]+автозапуск[\s\S]+Сегодня: \$-6.50 · лимит потерь \$20/);
  assert.doesNotMatch(menu, /Execution:|остановлена/);
  assert.doesNotMatch(menu, /private diagnostic|venue_down/);
  assert.deepEqual(recorded, ["answerCallbackQuery"]);
  assert.ok(buttons().includes("action:stop") && !buttons().some((v) => ["action:admin", "action:start", "action:new"].includes(v)));
  assert.match(await tap("action:status", "333"), /Доступ не подтверждён/);
  assert.equal(uiHost.calls.length, 1);
  snapshot.pauseReason = "order_outcome_unknown: private diagnostic";
  snapshot.autoResumePending = false;
  snapshot.orderPending = true;
  clock += 1000;
  assert.match(await tap("action:status"), /Исход ордера неизвестен[\s\S]+05:32:01 UTC/);
  assert.ok(buttons().includes("action:check") && !buttons().includes("action:start"));
  assert.deepEqual(uiHost.calls.map((call) => call.method), ["snapshot", "snapshot"]);
  assert.match(await tap("action:start"), /Старт отклонён[\s\S]+Проверить ордер/);
  assert.equal(uiStore.read().confirmations.length, 0);
  uiBot.enqueueEvent({ type: "status", payload: "paused", state: snapshot });
  assert.match(latest().text, /Исход ордера неизвестен/);
  assert.doesNotMatch(latest().text, /private diagnostic/);
  assert.ok(buttons().includes("action:check"));
  uiBot.enqueueEvent({ type: "status", payload: "waiting_settlement", state: { running: false } });
  assert.doesNotMatch(latest().text, /Торговля: работает/);

  snapshot.orderPending = false;
  snapshot.finalPending = { clientOrderId: "a", failed: true };
  snapshot.liveBet = { side: "UP", sizeUsd: "5.00", clientOrderId: "a" };
  snapshot.pauseReason = "final_settlement_failed: private diagnostic";
  assert.match(await tap("action:menu"), /не подтвердил итог/);
  snapshot.finalPending.failureReason = "persistence_failed";
  assert.match(await tap("action:status"), /Не удалось сохранить расчёт/);
  delete snapshot.finalPending.failureReason;
  assert.ok(buttons().includes("action:settlement") && !buttons().includes("action:start"));
  await tap("action:start");
  assert.equal(uiStore.read().confirmations.length, 0);
  snapshot.finalPending.failed = false;
  snapshot.pauseReason = "final_settlement_pending";
  assert.match(await tap("action:settlement"), /Ждём окончательный результат/);
  assert.equal(uiHost.calls.at(-1).method, "reconcileFinalSettlement");
  assert.deepEqual(desired, []);
  assert.match(await tap("action:start"), /Старт не сразу/);
  const cancelId = uiStore.read().confirmations.at(-1).id;
  await tap("cancel:" + cancelId, "111");
  assert.equal(uiStore.read().confirmations.length, 1, "only the requester can cancel");
  await tap("cancel:" + cancelId);
  await tap("confirm:" + cancelId);
  await tap("action:start");
  const oldId = uiStore.read().confirmations.at(-1).id;
  snapshot.finalPending.clientOrderId = snapshot.liveBet.clientOrderId = "b";
  await tap("confirm:" + oldId);
  await tap("action:start");
  const expiredId = uiStore.read().confirmations.at(-1).id;
  clock += 60001;
  await tap("confirm:" + expiredId);
  assert.equal(uiHost.calls.filter((c) => c.method === "start").length, 0, "cancel, round change and expiry block the start");
  await tap("action:start");
  const id = uiStore.read().confirmations.at(-1).id;
  assert.match(await tap("confirm:" + id), /Запрошен старт после расчёта/);
  assert.deepEqual(uiHost.calls.at(-1), { method: "start", args: [{ confirmLive: true }] });
  assert.deepEqual(desired, [true]);
  assert.ok(buttons().includes("action:stop"));
  await tap("action:stop");
  assert.deepEqual(desired, [true, false]);
  await tap("confirm:" + id);
  assert.equal(uiHost.calls.filter((c) => c.method === "start").length, 1, "confirmation is single-use");

  for (const [state, expected] of [
    [{ status: "daily_limit", todayPnl: "-20.00", settings: { dailyLossLimitUsd: 20 } }, /следующего дня/],
    [{ status: "halt", risk: { halted: true } }, /Серия заблокирована/],
    [{ status: "paused", pauseReason: "budget_exceeded: hidden" }, /Ставка с комиссией/],
    [{ status: "paused", pauseReason: "unknown_network_failure: hidden" }, /проверьте журнал/],
    [{ status: "warming_up", running: true, barsReady: 7, settings: { slowPeriod: 50 } }, /Свечи: 7 из 50/],
    [{ status: "watching", running: true, feed: { degraded: true } }, /Ждём сигнала[\s\S]+Binance.US/],
  ]) {
    const report = await ask(state, { ru: true });
    assert.match(report, expected);
    assert.doesNotMatch(report, /hidden/);
  }

  // A reset is bound to the server owner, actual exposure and one root tap.
  let resets = 0;
  uiHost.emergencyReset = async () => { resets++; return { ok: false, reason: "pending" }; };
  Object.assign(snapshot, { running: true, autoResumePending: false, finalPending: null,
    orderPending: true, pendingClientOrderId: "pending-a", liveBet: null });
  await tap("action:menu");
  assert.ok(!buttons().includes("action:reset"));
  await tap("action:reset");
  assert.equal(uiStore.read().confirmations.length, 0);
  await tap("action:menu", "111");
  const resetButton = latest().keyboard.flat().find(k => k.callback_data === "action:reset");
  assert.equal(resetButton.style, "danger");
  assert.match(resetButton.text, /Полный сброс/);
  await tap("action:reset", "111");
  assert.equal(latest().keyboard[0][0].style, "danger");
  const stale = buttons()[0];
  snapshot.pendingClientOrderId = "pending-b";
  await tap(stale, "111");
  assert.equal(resets, 0);
  await tap("action:reset", "111");
  const expired = buttons()[0];
  clock += 61000;
  await tap(expired, "111");
  assert.equal(resets, 0);
  await tap("action:reset", "111");
  const confirmReset = buttons()[0];
  await tap(confirmReset, "222");
  assert.equal(resets, 0);
  assert.match(await tap(confirmReset, "111"), /Лестница не сброшена/);
  assert.equal(desired.at(-1), false);
  assert.ok(buttons().includes("action:check"));
  await tap(confirmReset, "111");
  assert.equal(resets, 1);

  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  console.log("telegram bot tests ok");
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
