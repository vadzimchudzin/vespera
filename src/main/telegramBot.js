"use strict";

const https = require("https");
const { toRussian, keyboardToRussian, guidanceRu } = require("./telegramRu");
const { view: balanceView } = require("../shared/balance");
const crypto = require("crypto");
const { statusText: agentsStatusText, dailyText: agentsDailyText, alertText: agentsAlertText, labText: agentsLabText } = require("./agents/report");

const REQUEST_TIMEOUT_MS = 12_000;
const LONG_POLL_SECONDS = 8;
const MAX_OUTBOX = 1000;
const CONFIRMATION_TTL_MS = 60_000;
const LIVE_SETTINGS = new Set([
  "baseUsd", "maxSteps", "sizingMode", "fixedStakes", "maxStakeUsd", "maxSeriesLossUsd",
  "dailyLossLimitUsd", "maxEntryPrice", "minOpeningAtr", "minCrossTicks", "confirmCount",
  "fastPeriod", "slowPeriod", "maType",
]);

function limit(value) { return value == null ? "?" : Number(value) > 0 ? "$" + value : "off"; }
function button(text, action) { return { text, callback_data: `action:${action}` }; }
function navigation() { return [button("Refresh status", "status"), button("Menu", "menu")]; }

const ICONS = {
  reset: "🛑", menu: "🏠", status: "🔄", balance: "💰", trades: "📊", ladder: "🪜", start: "▶️", stop: "⏹",
  check: "🔎", settlement: "🧾", strategy: "🎯", settings: "⚙️", new: "🔁", help: "❓", admin: "🔐",
};

function decorate(keyboard) {
  return keyboard?.map(row => row.map(key => {
    const action = key.callback_data?.split(":");
    if (action?.[0] !== "action" || !Object.hasOwn(ICONS, action[1])) return key;
    const name = action[1];
    const style = ["stop", "reset"].includes(name) ? "danger" : name === "start" ? "success" :
      ["check", "settlement", "status"].includes(name) ? "primary" : null;
    return { ...key, text: `${ICONS[name]} ${key.text}`, ...(style ? { style } : {}) };
  }));
}

function bookButtons() { return [button("Ladder", "ladder"), button("Trades", "trades")]; }
function usd(value) { return value != null && Number.isFinite(Number(value)) ? "$" + Number(value).toFixed(2) : "—"; }
function seriesLine(risk) {
  return `Series: step ${risk?.step ?? "?"}/${risk?.maxSteps ?? "?"} · loss $${risk?.seriesLossUsd ?? "?"}`;
}

function ladderLines(state, ru) {
  const { risk, plan } = state;
  const lines = [ru ? "🪜 Лестница" : "🪜 Ladder", seriesLine(risk)];
  if (blockedSeries(state)) lines.push(ru ? "⛔ Серия остановлена" : "⛔ Series halted");
  else if (state.orderPending) lines.push(ru ? "Ждём подтверждения ордера" : "Awaiting order confirmation");
  else if (state.liveBet || state.paper?.openBet) {
    lines.push((ru ? "В позиции: " : "Open stake: ") + usd((state.liveBet || state.paper.openBet).sizeUsd));
  } else lines.push((ru ? "Ставка по плану: " : "Planned stake: ") + usd(risk?.size));
  if (!plan) return lines;
  lines.push("", (ru ? "Новая серия при цене " : "Fresh series at price ") + plan.price);
  for (const row of plan.steps) {
    const marker = !blockedSeries(state) && row.step === risk.step ? "▶" : "▫️";
    lines.push(`${marker} ${row.step}  ·  ${usd(row.stake)}` + (row.capped ? (ru ? " · лимит ставки" : " · capped") : ""));
  }
  if (plan.limitedByBudget) lines.push(ru ? "Дальше — лимит потерь серии" : "Series loss limit cuts the plan short");
  lines.push((ru ? "Риск с комиссиями: " : "Risk incl. fees: ") + usd(plan.totalAtRisk));
  const short = plan.steps.filter(row => row.winNet < 0);
  if (short.length) {
    const steps = short.map(row => row.step).join(", ");
    lines.push(ru ? "⚠️ Даже при выигрыше серия в минусе на шагах: " + steps
      : "⚠️ A win still leaves a net series loss at steps: " + steps);
  }
  const balance = balanceView(state);
  const available = balance.book === "dry" ? balance.virtual : balance.state === "ok" ? balance.value : null;
  if (available != null && Number(available) < plan.totalAtRisk) {
    lines.push(ru ? "⚠️ Баланса не хватит на весь план с первого шага." : "⚠️ Balance cannot cover the full plan from step one.");
  }
  lines.push(ru ? "Оценка, не ордер. Цена и лимиты могут изменить вход." : "Estimate only. Prices and limits may change the entry.");
  return lines;
}

function tradeLines(state, ru) {
  const stats = state.stats;
  const lines = [ru ? "📊 Закрытые сделки" : "📊 Settled trades"];
  if (!stats?.count) return [...lines, ru ? "Пока нет сделок" : "No settled trades yet"];
  lines.push(`✅ ${stats.wins}  ·  ❌ ${stats.losses}  ·  P&L ${usd(stats.pnl)}`,
    (ru ? "Комиссии: " : "Fees: ") + usd(stats.fees), "", ru ? "Последние · UTC" : "Recent · UTC");
  for (const row of stats.recent || []) {
    const time = Number.isFinite(row.at) ? new Date(row.at).toISOString().slice(5, 16).replace("T", " ") : "—";
    lines.push(`${time}  ${row.side === "UP" ? "↑" : row.side === "DOWN" ? "↓" : "·"} ${usd(row.sizeUsd)} → ${usd(row.pnl)}`);
  }
  return lines;
}

// Only known reason codes are rendered. The suffix is often a raw exchange/network error.
const GUIDANCE = {
  order_outcome_unknown: "Polymarket has not confirmed the order. Use Check order; do not place it again.",
  resting_order_recovered: "A limit order survived a restart. Use Check order and verify it on Polymarket.",
  order_pending: "An order is being processed. Refresh status before taking another action.",
  final_settlement_pending: "Waiting for Polymarket’s final result. No new entries until it is confirmed.",
  final_settlement_failed: "The final result is unconfirmed. Check settlement in the desktop app; do not restart.",
  checkpoint_failed: "Settlement could not be saved. Check storage and the journal on the executor before restarting.",
  missing_settlement_bar: "The round candle is missing. Check the data feed and settlement in the desktop app.",
  waiting_settlement: "A position is open. Wait for the round result; Stop does not close the position.",
  test_open_bet: "A test position is open. Check it in the desktop app.",
  daily_limit: "Daily loss limit reached. Wait for the next day on the executor. New series does not reset daily losses.",
  halted: "The series is blocked. Review the loss and stake before confirming a new series.",
  budget_exceeded: "Stake and fees exceed the remaining budget. Check series and daily limits before restarting.",
  venue_down: "Polymarket is unavailable. Check connectivity and refresh status.",
  proxy: "The proxy connection failed. Check proxy settings on the executor.",
  geoblocked: "Trading is unavailable in this region. Do not restart live trading.",
  auto_not_wired: "Auto is not configured. Check the connection in the desktop app.",
  insufficient_balance: "Insufficient funds for the stake and fee. Check the wallet and stake.",
  below_min_size: "The stake is below the minimum lot. Review the lot and limits in the desktop app.",
  orders_rejected: "Repeated order rejections. Check the journal and Polymarket account before restarting.",
  processing_error: "Processing failed. Inspect the executor journal before restarting.",
  feed_source_not_binance_com: "The candle source changed. Check the feed in the desktop app.",
  paused: "Check the executor journal and any open orders before restarting.",
  stopped: "No new entries. Check mode and stake before starting.",
  warming_up: "Waiting for candle history. No restart needed.",
  watching: "Waiting for a strategy signal. No action needed.",
  running: "Strategy is active. Stop prevents new entries.",
};

function reasonCode(reason) {
  const code = String(reason || "").split(":", 1)[0];
  if (code === "final_settlement_checkpoint_failed" || code === "settlement_checkpoint_failed") return "checkpoint_failed";
  if (code.startsWith("proxy_")) return "proxy";
  return Object.hasOwn(GUIDANCE, code) ? code : "paused";
}

function blockedSeries(state) {
  return state.risk?.halted || state.risk?.lotConfirmed === false || (state.status === "halt" && state.risk?.halted == null);
}
function unresolved(state) {
  return Boolean(state.liveBet || state.paper?.openBet || state.orderPending || state.testPositionActive || state.finalPending);
}

// The only live position for which Start can request a future resume is the very
// same round awaiting its final result. This is still a confirmed real-money Start.
function canArmResume(state) {
  const pending = state.finalPending;
  return state.mode === "auto" && state.settings?.dryRun === false && pending && !pending.failed &&
    !state.autoResumePending && !state.orderPending && !state.testPositionActive && !state.paper?.openBet &&
    (!state.liveBet || (pending.clientOrderId && pending.clientOrderId === state.liveBet.clientOrderId));
}

function diagnosis(state) {
  const reason = state.pauseReason && reasonCode(state.pauseReason);
  if (state.finalPending?.failed) return state.finalPending.failureReason === "persistence_failed" ? "checkpoint_failed" : "final_settlement_failed";
  if (state.finalPending) return "final_settlement_pending";
  if (reason) return reason;
  if (state.orderPending || ["order_sent", "order_live"].includes(state.status)) return state.running ? "order_pending" : "order_outcome_unknown";
  if (state.testPositionActive) return "test_open_bet";
  if (state.liveBet || state.paper?.openBet || state.status === "waiting_settlement") return "waiting_settlement";
  if (blockedSeries(state)) return "halted";
  const daily = state.settings?.dailyLossLimitUsd;
  if (!state.running && daily > 0 && -Number(state.todayPnl) >= daily) return "daily_limit";
  if (state.status === "daily_limit" && (state.todayPnl == null || daily == null)) return "daily_limit";
  if (state.status === "paused") return "paused";

  if (!state.running) return "stopped";
  return ["watching", "warming_up"].includes(state.status) ? state.status : "running";
}

// The balance as the bot says it, from the same rules as the window (shared/balance.js): Paper is the virtual book, Auto
// is the Polymarket wallet, and a dry run adds its virtual account on a line of its own. A number that was not read from
// the wallet is never given out as the wallet's.
function balanceLines(state) {
  const balance = balanceView(state);
  let head;
  if (balance.value != null) head = `Balance: $${balance.value} · ${balance.source === "paper" ? "paper" : "wallet"}${balance.state === "stale" ? " · last known" : ""}`;
  else if (balance.state === "checking") head = "Balance: checking";
  else head = `Balance: unavailable${["no_balance", "server_unreachable", "auto_not_wired", "geoblocked"].includes(balance.reason) ? ` (${balance.reason})` : ""}`;
  return balance.virtual != null ? [head, `Dry-run account: $${balance.virtual}`] : [head];
}

class TelegramError extends Error {
  constructor(code, { status = 0, retryAfter = 0, permanent = false } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
    this.permanent = permanent;
  }
}

function telegramApi(token, method, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS, transport = null, signal = null) {
  if (transport) return Promise.resolve(transport(method, payload, timeoutMs, signal));
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload));
    const request = https.request({
      hostname: "api.telegram.org",
      method: "POST",
      path: `/bot${token}/${method}`,
      headers: { "content-type": "application/json", "content-length": body.length },
      timeout: timeoutMs,
      ...(signal ? { signal } : {}),
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          request.destroy(new TelegramError("telegram_response_too_large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return reject(new TelegramError("telegram_invalid_response", { status: response.statusCode || 0 })); }
        if (method === "editMessageText" && result.error_code === 400 && /^Bad Request: message is not modified/i.test(result.description || "")) {
          return resolve(true);
        }
        if (response.statusCode === 429 || result.error_code === 429) {
          return reject(new TelegramError("telegram_rate_limited", {
            status: 429,
            retryAfter: Math.max(1, Number(result.parameters?.retry_after) || 1),
          }));
        }
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300 || !result.ok) {
          const status = response.statusCode || Number(result.error_code) || 0;
          return reject(new TelegramError("telegram_api_rejected", { status, permanent: status >= 400 && status < 500 }));
        }
        resolve(result.result);
      });
    });
    request.on("timeout", () => request.destroy(new TelegramError("telegram_timeout")));
    request.on("error", (error) => reject(error instanceof TelegramError ? error : new TelegramError("telegram_network_error")));
    request.end(body);
  });
}

function validateToken(token) {
  return typeof token === "string" && /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token);
}

function addOutbox(store, chatId, text, keyboard = undefined, editId = null) {
  if (!chatId || typeof text !== "string" || !text) return false;
  let accepted = false;
  try {
    store.update((config) => {
      // A delayed retry must never overwrite a newer screen for the same message.
      if (editId) config.outbox = config.outbox.filter(row => row.chatId !== String(chatId) || row.editId !== editId);
      if (config.outbox.length >= MAX_OUTBOX) {
        config.lastError = "telegram_outbox_full";
        return;
      }
      config.outbox.push({
        id: crypto.randomUUID(),
        chatId: String(chatId),
        text: text.slice(0, 3900),
        ...(keyboard ? { keyboard } : {}),
        ...(editId ? { editId } : {}),
        attempts: 0,
        nextAt: Date.now(),
      });
      accepted = true;
    });
  } catch {
    try { store.update((config) => { config.lastError = "telegram_storage_unavailable"; }); } catch { /* delivery storage never interrupts execution */ }
  }
  return accepted;
}

function privateIdentity(update) {
  const message = update.message || update.edited_message;
  const user = message?.from;
  const chat = message?.chat;
  if (!user || !chat || chat.type !== "private" || String(chat.id) !== String(user.id)) return null;
  if (!/^\d{1,20}$/.test(String(user.id))) return null;
  return { userId: String(user.id), chatId: String(chat.id), text: String(message.text || "").trim() };
}

function parseSetting(value) {
  const text = value.trim();
  if (text === "true") return true;
  if (text === "false") return false;
  if (/[,;\n]/.test(text)) return text.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean);
  const number = Number(text);
  return text && Number.isFinite(number) ? number : text;
}

class TelegramBot {
  constructor({ store, host, getOwner, serialize = (fn) => fn(), transport = null, now = Date.now, command = null }) {
    this.store = store;
    this.host = host;
    this.getOwner = getOwner;
    this.serialize = serialize;
    this.transport = transport;
    this.now = now;
    this.command = command;
    this.stopped = true;
    this.loopPromise = null;
    this.outboxTimer = null;
    this.waitTimer = null;
    this.wakeWait = null;
    this.pollController = null;
    this.outboxController = null;
    this.flushing = false;
    this.activeToken = null;
    this.generation = 0;
  }

  static async testToken(token, transport = null) {
    if (!validateToken(token)) throw new TelegramError("telegram_token_invalid", { permanent: true });
    const result = await telegramApi(token, "getMe", {}, REQUEST_TIMEOUT_MS, transport);
    if (!result || !Number.isInteger(result.id) || typeof result.username !== "string") throw new TelegramError("telegram_identity_invalid");
    return { id: String(result.id), username: result.username };
  }

  static async testMessage(token, chatId, transport = null, russian = false) {
    if (!validateToken(token)) throw new TelegramError("telegram_token_invalid", { permanent: true });
    const identity = await TelegramBot.testToken(token, transport);
    await telegramApi(token, "sendMessage", { chat_id: chatId, text: russian ? toRussian("Vespera Telegram test message: delivery is working.") : "Vespera Telegram test message: delivery is working." }, REQUEST_TIMEOUT_MS, transport);
    return identity;
  }

  start() {
    const config = this._config();
    if (!config.enabled || !config.token || !this.stopped) return;
    this.stopped = false;
    this.activeToken = config.token;
    const generation = ++this.generation;
    this.loopPromise = this._pollLoop(generation);
    this.outboxTimer = setInterval(() => this.flushOutbox().catch(() => {}), 1000);
    this.outboxTimer.unref?.();
    this.flushOutbox().catch(() => {});
  }

  async stop() {
    this.stopped = true;
    this.generation += 1;
    this.pollController?.abort();
    this.outboxController?.abort();
    clearTimeout(this.waitTimer);
    this.wakeWait?.();
    this.waitTimer = null;
    this.wakeWait = null;
    clearInterval(this.outboxTimer);
    this.outboxTimer = null;
    this.loopPromise = null;
    this.activeToken = null;
  }

  async sync() {
    const config = this._config();
    if (config.enabled && config.token) {
      if (!this.stopped && this.activeToken !== config.token) await this.stop();
      this.start();
    } else if (!this.stopped) await this.stop();
  }

  status() {
    const config = this._config();
    return { enabled: Boolean(config.enabled), connected: Boolean(config.enabled && config.token && !this.stopped),
      deadLetterCount: (config.deadLetters || []).length, lastError: config.lastError || null };
  }

  _config() { return this.store.read(); }

  _isCurrent(generation) { return !this.stopped && generation === this.generation; }

  async _pollLoop(generation) {
    while (this._isCurrent(generation)) {
      let controller;
      try {
        const config = this._config();
        if (!config.enabled || !config.token) {
          await this._wait(1000, generation);
          continue;
        }
        controller = new AbortController();
        this.pollController = controller;
        const updates = await telegramApi(config.token, "getUpdates", {
          ...(Number.isInteger(config.lastUpdateId) ? { offset: config.lastUpdateId + 1 } : {}),
          timeout: LONG_POLL_SECONDS,
          allowed_updates: ["message", "callback_query"],
        }, (LONG_POLL_SECONDS + 4) * 1000, this.transport, controller.signal);
        if (this.pollController === controller) this.pollController = null;
        if (!this._isCurrent(generation)) break;
        if (!Array.isArray(updates)) throw new TelegramError("telegram_updates_invalid");
        for (const update of updates) {
          if (!this._isCurrent(generation)) break;
          try { await this.processUpdate(update, generation); } catch (error) { if (this._isCurrent(generation)) this._setLastError(error); }
        }
      } catch (error) {
        if (this.pollController === controller) this.pollController = null;
        if (this._isCurrent(generation)) this._setLastError(error);
        if (this._isCurrent(generation)) await this._wait(error.retryAfter ? error.retryAfter * 1000 : 1500, generation);
      }
    }
  }

  _wait(ms, generation) {
    let wake;
    let timer;
    return new Promise((resolve) => {
      wake = resolve;
      this.wakeWait = resolve;
      timer = setTimeout(resolve, ms);
      this.waitTimer = timer;
      timer.unref?.();
    }).finally(() => {
      if (this.wakeWait === wake) this.wakeWait = null;
      if (this.waitTimer === timer) this.waitTimer = null;
    });
  }

  async processUpdate(update, generation = null) {
    if (!update || !Number.isSafeInteger(update.update_id) || update.update_id < 0) return false;
    if (!this._config().enabled) return false;
    const claimed = this.store.update((config) => {
      if (Number.isSafeInteger(config.lastUpdateId) && update.update_id <= config.lastUpdateId) return false;
      config.lastUpdateId = update.update_id;
      return true;
    });
    if (!claimed) return false;
    await this.serialize(async () => {
      if (generation != null && !this._isCurrent(generation)) return;
      if (!this._config().enabled) return;
      const callback = update.callback_query;
      const privateMessage = privateIdentity(update);
      if (callback) return this._callback(callback);
      if (privateMessage) return this._message(privateMessage);
      const message = update.message || update.edited_message;
      if (message?.chat?.type === "private" && message?.from?.id && message.chat.id === message.from.id) return;
    });
    return true;
  }

  _setLastError(error) {
    const code = /^[a-z0-9_:-]{1,80}$/i.test(error?.code || "") ? error.code : "telegram_unavailable";
    try { this.store.update((config) => { config.lastError = code; }); } catch { /* Telegram errors cannot stop execution */ }
  }

  // The interface language of the executor: the bot speaks it too.
  _russian() {
    return (this.host?.engine?.settings?.locale || this.host?.store?.value?.locale || "en") === "ru";
  }

  _say(text) {
    return this._russian() ? toRussian(text) : text;
  }

  async _reply(chatId, text, keyboard, editId = null) {
    const russian = this._russian();
    return addOutbox(this.store, chatId, this._safeText(russian ? toRussian(text) : text), decorate(russian ? keyboardToRussian(keyboard) : keyboard), editId);
  }

  _safeText(value) {
    let text = String(value ?? "");
    const settings = this.host?.engine?.settings || {};
    for (const key of ["apiKey", "apiSecret", "apiPassphrase", "privateKey", "proxyUrl"]) {
      const secret = settings[key];
      if (typeof secret === "string" && secret) text = text.split(secret).join("[redacted]");
    }
    try {
      const token = this._config().token;
      if (token) text = text.split(token).join("[redacted]");
    } catch { /* fail closed when formatting Telegram output */ }
    return text
      .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1[redacted]@")
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]")
      .replace(/\b0x[a-f0-9]{64}\b/gi, "[redacted-key]");
  }

  _root(config) { return config.admins[0] || null; }

  _approved(config, userId) { return this._root(config) === userId || config.users.includes(userId); }

  _ownerSnapshot() {
    const owner = this.getOwner?.() || {};
    return { owner: owner.owner || null, active: owner.active === true, epoch: Number.isInteger(owner.epoch) ? owner.epoch : null };
  }

  _hasOwner() {
    const owner = this._ownerSnapshot();
    return owner.owner === "server" || (owner.owner === "local" && owner.active);
  }

  _call(method, args = []) {
    return this.command ? this.command(method, args) : this.host.call(method, args);
  }

  _riskFingerprint(state, action) {
    const settings = state.settings || {};
    const fields = ["dryRun", "baseUsd", "maxSteps", "sizingMode", "fixedStakes", "maxStakeUsd", "maxSeriesLossUsd", "dailyLossLimitUsd", "maxEntryPrice", "minOpeningAtr", "minCrossTicks", "confirmCount", "fastPeriod", "slowPeriod", "maType", "strategyId", "symbol", "timeframe"];
    const values = Object.fromEntries(fields.map((key) => [key, settings[key] ?? state[key] ?? null]));
    values.mode = state.mode;
    if (action === "emergency_reset") {
      values.target = [state.running, state.orderPending, state.pendingClientOrderId,
        state.liveBet?.clientOrderId, state.liveBet?.tokenId, state.liveBet?.shares,
        settings.walletAddress, state.testPositionActive];
    }
    values.pendingRound = state.finalPending ? [state.finalPending.clientOrderId, state.finalPending.createdAt] : null;
    values.autoResumePending = Boolean(state.autoResumePending);
    values.entryStyle = settings.entryStyle;
    values.holdSeconds = settings.holdSeconds;
    values.risk = state.risk ? {
      step: state.risk.step,
      seriesLossUsd: state.risk.seriesLossUsd,
      halted: state.risk.halted,
    } : null;
    return crypto.createHash("sha256").update(JSON.stringify(values)).digest("hex");
  }

  _panel(chatId, text, rows = [], editId = null) {
    return this._reply(chatId, text, [...rows, navigation()], editId);
  }

  _guidance(code) {
    return this._russian() ? guidanceRu[code] : GUIDANCE[code];
  }

  _details(state, code) {
    const lines = [this._guidance(code)];
    if (state.autoResumePending) lines.push("Auto-resume pending, subject to checks. Stop cancels it.");
    else if (state.finalPending || code === "venue_down") lines.push("Auto-resume is off.");
    if (code === "warming_up" && Number.isInteger(state.barsReady) && state.settings?.slowPeriod) {
      lines.push(`Candles: ${state.barsReady}/${state.settings.slowPeriod}`);
    }
    if (state.feed?.degraded) lines.push("Feed: Binance.US fallback. Signals may differ from Binance.com.");
    return lines;
  }

  _controls(state, code, allowStart = true) {
    const rows = [];
    if (state.running || state.autoResumePending) rows.push([button(state.running ? "Stop" : "Stop auto-resume", "stop")]);
    if (state.finalPending) rows.push([button("Check settlement", "settlement")]);
    if (["order_outcome_unknown", "resting_order_recovered"].includes(code)) rows.push([button("Check order", "check")]);
    if (!allowStart || state.running || state.autoResumePending || blockedSeries(state)) return rows;
    if (canArmResume(state)) rows.push([button("Start after settlement", "start")]);
    else if (!unresolved(state) && !["daily_limit", "checkpoint_failed", "final_settlement_failed", "final_settlement_pending",
      "order_outcome_unknown", "resting_order_recovered", "geoblocked", "waiting_settlement"].includes(code)) {
      rows.push([button(state.mode === "paper" ? "Start Paper" : state.settings?.dryRun ? "Start dry run" : "Start LIVE", "start")]);
    }
    return rows;
  }

  _resetRows(userId, state) {
    return this._root(this._config()) === userId && this._ownerSnapshot().owner === "server" &&
      state.mode === "auto" && state.settings?.dryRun === false ? [[button("Full reset", "reset")]] : [];
  }

  _menuKeyboard(userId, state = {}, code = "stopped") {
    const rows = [...this._controls(state, code), [button("Refresh status", "status"), button("Balance", "balance")], bookButtons()];
    if (!state.running && !state.autoResumePending && !unresolved(state) && code !== "daily_limit") {
      rows.push([button("New series", "new")]);
    }
    rows.push([button("Strategy", "strategy"), button("Settings", "settings")]);
    rows.push([button("Agents", "agents")]);
    rows.push([button("Help", "help"), ...(this._root(this._config()) === userId ? [button("Admin", "admin")] : [])]);
    return [...rows, ...this._resetRows(userId, state)];
  }

  _help(chatId) {
    return this._panel(chatId, [
      "Commands: /menu /status /balance /start /stop /new /check /mode paper|auto /strategy [id] /settings field=value",
      "/ladder shows stakes; /trades shows recent results.",
      "Stop prevents new entries; it does not close a position.",
      "Check order books a fill only on Polymarket evidence.",
      "/settlement checks the final round result. It does not request a start.",
      this._russian() ? "Бумажные агенты: /agents /agents_report /agents_stop /agents_start /lab" : "Paper agents: /agents /agents_report /agents_stop /agents_start /lab",
    ].join("\n"));
  }

  async _message({ userId, chatId, text }) {
    const config = this._config();
    const [command = "", ...params] = text.split(/\s+/);
    const name = command.toLowerCase().split("@")[0];
    if (name === "/pair") return this._pair(userId, chatId, params[0] || "");
    if (name === "/access" || name === "/startbot") return this._requestAccess(userId, chatId);
    const isRoot = this._root(config) === userId;
    const approved = isRoot || config.users.includes(userId);
    if (!approved) return this._reply(chatId, "Access is not approved. Request access to use the shared trading book.", [[{ text: "Request access", callback_data: "access" }]]);
    if (name === "/requests" || name === "/approve" || name === "/deny" || name === "/admins" || name === "/revoke") {
      if (!isRoot) return this._reply(chatId, "Only the root administrator can manage access.");
      return this._adminCommand(name, params, chatId, config);
    }
    if (name === "/status") return this._status(chatId);
    if (["/balance", "/ladder", "/trades"].includes(name)) return this._status(chatId, name.slice(1));
    if (name === "/menu") return this._status(chatId, "menu");
    if (name === "/help") return this._help(chatId);
    if (name === "/start") return this._start(chatId, userId);
    if (name === "/stop") return this._stop(chatId);
    if (name === "/new") return this._newSeries(chatId, userId);
    if (name === "/settlement") return this._checkSettlement(chatId);
    if (name === "/check") return this._checkOrder(chatId);
    if (name === "/mode") return this._mode(chatId, params[0]);
    if (name === "/strategy") return this._strategy(chatId, params[0]);
    if (name === "/settings") return this._settings(chatId, params);
    if (name === "/agents") return this._agents(chatId, "status");
    if (name === "/agents_stop") return this._agents(chatId, "stop");
    if (name === "/agents_start") return this._agents(chatId, "start");
    if (name === "/agents_report") return this._agents(chatId, "report");
    if (name === "/lab") return this._agents(chatId, "lab");
    return this._help(chatId);
  }

  async _pair(userId, chatId, code) {
    let paired = false;
    try {
      this.store.update((config) => {
        const digest = crypto.createHash("sha256").update(String(code)).digest("hex");
        const pair = config.pairing;
        if (!config.token || config.admins.length || !pair || pair.expiresAt <= this.now() || pair.hash !== digest) return;
        config.admins = [userId];
        config.pairing = null;
        paired = true;
      });
    } catch { return this._reply(chatId, "Pairing is unavailable; ask the desktop app to create a new code."); }
    if (paired) return this._panel(chatId, "You are now the root administrator. Use the menu below to control the shared book.");
    await this._reply(chatId, "Pairing code is invalid, expired, or already used.");
  }

  async _requestAccess(userId, chatId) {
    let requested = false;
    let newlyRequested = false;
    let root = null;
    this.store.update((config) => {
      root = this._root(config);
      if (!root || root === userId || config.users.includes(userId)) return;
      if (!config.requests.some((row) => row.userId === userId)) {
        config.requests.push({ userId, requestedAt: this.now() });
        newlyRequested = true;
      }
      requested = true;
    });
    if (!root) return this._reply(chatId, "No root administrator is paired yet. Use the one-time code from the desktop app with /pair CODE.");
    if (!requested) return this._reply(chatId, "This account already has access or has a pending request.");
    await this._reply(chatId, "Access request sent to the root administrator.");
    if (!newlyRequested) return;
    await this._reply(root, `Access requested by Telegram user ${userId}.`, [[
      { text: "Approve", callback_data: `approve:${userId}` },
      { text: "Deny", callback_data: `deny:${userId}` },
    ]]);
  }

  async _adminCommand(name, params, chatId, config) {
    const userId = params[0] || "";
    if (name === "/requests") {
      return this._panel(chatId, config.requests.length ? `Pending requests: ${config.requests.map((r) => r.userId).join(", ")}` : "No pending access requests.");
    }
    if (name === "/admins") return this._panel(chatId, `Root administrator: ${this._root(config) || "none"}\nApproved users: ${config.users.join(", ") || "none"}`, config.users.map((id) => [{ text: `Revoke ${id}`, callback_data: `revoke:${id}` }]));
    if (!/^\d{1,20}$/.test(userId)) return this._panel(chatId, `Usage: ${name} TELEGRAM_USER_ID`);
    if (name === "/revoke") {
      if (userId === this._root(config)) return this._panel(chatId, "The root administrator cannot be revoked here.");
      this.store.update((state) => {
        state.users = state.users.filter((id) => id !== userId);
        state.requests = state.requests.filter((r) => r.userId !== userId);
        state.confirmations = state.confirmations.filter((row) => row.userId !== userId);
        state.outbox = state.outbox.filter((row) => row.chatId !== userId);
        state.deadLetters = (state.deadLetters || []).filter((row) => row.chatId !== userId);
        if (!state.deadLetters.length && /^telegram_delivery_permanent_/.test(state.lastError || "")) state.lastError = null;
      });
      return this._panel(chatId, `Access revoked for ${userId}.`);
    }
    const approved = name === "/approve";
    if (!config.requests.some((row) => row.userId === userId)) return this._panel(chatId, "No pending request exists for that user.");
    this.store.update((state) => {
      state.requests = state.requests.filter((row) => row.userId !== userId);
      if (approved && userId !== this._root(state) && !state.users.includes(userId)) state.users.push(userId);
    });
    return this._panel(chatId, approved ? `Approved ${userId}.` : `Denied ${userId}.`);
  }

  async _callback(callback) {
    const userId = String(callback.from?.id || "");
    const chatId = String(callback.message?.chat?.id || "");
    const callbackId = String(callback.id || "");
    const data = typeof callback.data === "string" ? callback.data : "";
    if (callback.message?.chat?.type !== "private" || !/^\d{1,20}$/.test(userId) || !/^\d{1,20}$/.test(chatId) || chatId !== userId) return;
    const config = this._config();
    // Acknowledge taps without delaying a Stop or holding up the serialized engine.
    if (callbackId) void Promise.resolve().then(() => telegramApi(config.token, "answerCallbackQuery",
      { callback_query_id: callbackId }, REQUEST_TIMEOUT_MS, this.transport)).catch(() => {});
    if (data === "access") return this._requestAccess(userId, chatId);
    if (!this._approved(config, userId)) return this._reply(chatId, "Access is not approved. Use the access-request button in a private chat.", [[{ text: "Request access", callback_data: "access" }]]);
    const root = this._root(config);
    const cancel = /^cancel:([a-f0-9]{24})$/.exec(data);
    if (cancel) {
      this.store.update((state) => {
        state.confirmations = state.confirmations.filter((row) => row.userId !== userId || row.id !== cancel[1]);
      });
      return this._panel(chatId, "Confirmation canceled or no longer valid.");
    }
    if (data.startsWith("strategy:")) return this._strategy(chatId, data.slice(9));
    if (/^mode:(paper|auto)$/.test(data)) return this._mode(chatId, data.slice(5));
    if (/^revoke:\d{1,20}$/.test(data)) {
      if (root !== userId) return this._reply(chatId, "Only the root administrator can manage access.");
      return this._adminCommand("/revoke", [data.slice(7)], chatId, config);
    }
    if (data.startsWith("approve:") || data.startsWith("deny:")) {
      if (root !== userId) return this._reply(chatId, "Only the root administrator can manage access.");
      const [action, target] = data.split(":");
      if (!/^\d{1,20}$/.test(target || "")) return;
      await this._adminCommand(action === "approve" ? "/approve" : "/deny", [target], chatId, config);
      return;
    }
    const agentsMatch = /^agents:(status|stop|start|report|lab)$/.exec(data);
    if (agentsMatch) {
      await this._agents(chatId, agentsMatch[1]);
      if (callbackId) {
        try { await telegramApi(this._config().token, "answerCallbackQuery", { callback_query_id: callbackId }, REQUEST_TIMEOUT_MS, this.transport); } catch { /* not part of command success */ }
      }
      return;
    }
    const actionMatch = /^action:(menu|help|status|balance|ladder|trades|start|stop|reset|new|check|settlement|strategy|settings|agents|admin|requests|users)$/.exec(data);
    if (actionMatch) {
      const action = actionMatch[1];
      if (["admin", "requests", "users"].includes(action) && root !== userId) return this._reply(chatId, "Only the root administrator can manage access.");
      // Only update navigation panels. Never overwrite a trade, warning or confirmation.
      const keys = callback.message.reply_markup?.inline_keyboard?.flat() || [];
      const messageId = callback.message.message_id;
      const editable = Number.isSafeInteger(messageId) && messageId > 0;
      if (["status", "balance", "menu", "ladder", "trades"].includes(action)) {
        const panel = keys.some(key => key.callback_data === "action:balance");
        return this._status(chatId, action, editable && panel ? messageId : null);
      }
      if (action === "help") return this._help(chatId);
      if (action === "start") return this._start(chatId, userId);
      if (action === "stop") return this._stop(chatId);
      if (action === "reset") {
        if (root !== userId || this._ownerSnapshot().owner !== "server") return;
        const state = await this._call("snapshot");
        if (!this._resetRows(userId, state).length) return;
        const text = this._russian()
          ? "Остановить торговлю и автозапуск, отменить ордер Vespera и продать позицию бота по рыночным ценам? Возможен убыток. Лестница сбросится только после сверки. Подтвердите за 60 секунд."
          : "Stop trading and auto-resume, cancel Vespera’s order and sell its position at market prices? Losses are possible. The ladder resets only after verification. Confirm within 60 seconds.";
        return this._confirm(chatId, userId, state, "emergency_reset", text, "Stop and sell");
      }
      if (action === "new") return this._newSeries(chatId, userId);
      if (action === "settlement") return this._checkSettlement(chatId);
      if (action === "check") {
        const retry = keys.some(key => key.callback_data === data && key.text?.endsWith(this._say("Retry check")));
        return this._checkOrder(chatId, editable && retry ? messageId : null);
      }
      if (action === "strategy") return this._strategy(chatId);
      if (action === "settings") return this._settings(chatId, []);
      if (action === "agents") return this._agents(chatId, "status");
      if (action === "admin") return this._panel(chatId, "Administrator tools", [
        [{ text: "Requests", callback_data: "action:requests" }, { text: "Approved users", callback_data: "action:users" }],
      ]);
      if (action === "requests") return this._adminCommand("/requests", [], chatId, config);
      return this._adminCommand("/admins", [], chatId, config);
    }
    const match = /^confirm:([a-f0-9]{24})$/.exec(data);
    if (!match) return;
    if (!this._hasOwner()) return this._serverOnly(chatId);
    const owner = this._ownerSnapshot();
    let snapshot;
    try { snapshot = await this._call("snapshot"); }
    catch { return this._panel(chatId, "Confirmation could not be checked; request a new one."); }
    let confirmation = null;
    this.store.update((state) => {
      if (!this._approved(state, userId)) return;
      const index = state.confirmations.findIndex((row) => row.id === match[1] && row.userId === userId && row.expiresAt > this.now());
      if (index < 0) return;
      const row = state.confirmations[index];
      const currentOwner = this._ownerSnapshot();
      if (row.owner !== owner.owner || row.ownerEpoch !== owner.epoch || row.ownerActive !== owner.active ||
          currentOwner.owner !== owner.owner || currentOwner.epoch !== owner.epoch || currentOwner.active !== owner.active ||
          row.fingerprint !== this._riskFingerprint(snapshot, row.action)) return;
      if (row.action === "emergency_reset") {
        if (this._root(state) !== userId || owner.owner !== "server" ||
            snapshot.mode !== "auto" || snapshot.settings?.dryRun !== false) return;
        confirmation = row;
        state.confirmations = []; // also invalidate any outstanding LIVE start
        return;
      }
      if (snapshot.running || snapshot.autoResumePending) return;
      if (row.action === "live_start") {
        if (snapshot.mode !== "auto" || snapshot.settings?.dryRun !== false || blockedSeries(snapshot)) return;
        if (unresolved(snapshot) && !canArmResume(snapshot)) return;
      } else if (row.action !== "new_series" || unresolved(snapshot)) return;
      confirmation = row;
      state.confirmations.splice(index, 1);
    });
    if (!confirmation) return this._panel(chatId, "Confirmation expired, settings changed, access was revoked, or execution is no longer safe. Request a new confirmation.");
    await this._control(chatId, confirmation.action);
  }

  _requireServer() {
    return this._hasOwner();
  }

  async _serverOnly(chatId) {
    await this._reply(chatId, "Trading control is available only while the server or desktop is the active execution owner. Telegram never takes over a standby engine.");
    return false;
  }

  _locale() {
    return this.host?.engine?.settings?.locale || this.host?.store?.value?.locale || "en";
  }

  _agentsKeyboard() {
    const ru = this._locale() === "ru";
    return [
      [{ text: ru ? "Обновить" : "Refresh", callback_data: "agents:status" }, { text: ru ? "Отчёт за сутки" : "Daily report", callback_data: "agents:report" }],
      [{ text: ru ? "Старт" : "Start", callback_data: "agents:start" }, { text: ru ? "Аварийный стоп" : "Emergency stop", callback_data: "agents:stop" }],
      [{ text: ru ? "Лаборатория" : "Lab", callback_data: "agents:lab" }],
    ];
  }

  // The paper agents' desk of the execution owner. Telegram can stop it at once and clear its own manual stop; the
  // automatic stops (daily loss, drawdown) are cleared only in the app.
  async _agents(chatId, action = "status") {
    if (!this._requireServer()) return this._serverOnly(chatId);
    const locale = this._locale();
    const ru = locale === "ru";
    const clip = (text) => (text.length > 3900 ? `${text.slice(0, 3899)}…` : text);
    const refused = (reason) => {
      if (reason === "agents_halt_desktop_only") return ru ? "Этот стоп снимается только в приложении: «Агенты» → «Снять стоп»." : "Only the app can clear this halt: Agents → Clear halt.";
      return ru ? `Агенты: отказ — ${reason || "agents_error"}.` : `Agents: refused — ${reason || "agents_error"}.`;
    };
    try {
      if (action === "report") {
        const report = await this._call("agentsReport", [{ period: "day" }]);
        if (report?.ok === false) return this._reply(chatId, refused(report.reason));
        return this._reply(chatId, clip(agentsDailyText(report, locale)), this._agentsKeyboard());
      }
      if (action === "stop") {
        const result = await this._call("agentsKill", [{ by: "telegram" }]);
        if (result?.ok === false) return this._reply(chatId, refused(result.reason));
        const head = ru ? "Аварийный стоп принят: новых сделок нет, открытые бумажные позиции ведутся до итога." : "Emergency stop accepted: no new trades; open paper positions are held to resolution.";
        return this._reply(chatId, clip(`${head}\n\n${agentsStatusText(result, locale)}`), this._agentsKeyboard());
      }
      if (action === "start") {
        const current = await this._call("agentsStatus");
        if (current?.ok === false || current?.error) return this._reply(chatId, clip(agentsStatusText(current, locale)));
        const result = await this._call(current.halt ? "agentsResume" : "agentsStart", [{ by: "telegram" }]);
        if (result?.ok === false) return this._reply(chatId, refused(result.reason));
        return this._reply(chatId, clip(agentsStatusText(result, locale)), this._agentsKeyboard());
      }
      const status = await this._call("agentsStatus");
      if (action === "lab" && status?.ok !== false && !status?.error) return this._reply(chatId, clip(agentsLabText(status.lab, locale)), this._agentsKeyboard());
      return this._reply(chatId, clip(agentsStatusText(status, locale)), status?.ok === false || status?.error ? undefined : this._agentsKeyboard());
    } catch (error) {
      return this._reply(chatId, refused(error?.code || "agents_error"));
    }
  }

  async _status(chatId, page = "status", editId = null) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    let state;
    try { state = await this._call("snapshot"); }
    catch { return this._panel(chatId, "Unable to read status. Check the executor and refresh."); }
    if (!state || state.serverStateMissing) return this._panel(chatId, "Unable to read status. Check the executor and refresh.");
    const code = diagnosis(state);
    if (["ladder", "trades", "balance"].includes(page)) {
      const rows = [...this._controls(state, code, false), bookButtons()];
      if (page === "balance") return this._panel(chatId, balanceLines(state).join("\n"), [[button("Refresh balance", "balance")], ...rows], editId);
      const lines = page === "ladder" ? ladderLines(state, this._russian()) : tradeLines(state, this._russian());
      lines.splice(1, 0, `Mode: ${state.mode}${state.mode === "auto" && state.settings?.dryRun ? " (dry run)" : ""}`);
      rows.push([button("Balance", "balance")]);
      return this._panel(chatId, lines.join("\n"), rows, editId);
    }
    const status = code === "stopped" ? "stopped" : state.status || "unknown";
    const settings = state.settings || {};
    const open = state.liveBet || state.paper?.openBet;
    const lines = [
      `Execution: ${this._ownerSnapshot().owner === "local" ? "desktop" : "server"} · ${status} · ${state.running ? "running" : state.autoResumePending ? "waiting" : "stopped"}`,
      ...this._details(state, code),
      "",
      ...(state.mode === "auto" && settings.dryRun === false ? ["Live orders use real money."] : []),
      ...(state.pairLabel ? [`Market: ${state.pairLabel}`] : []),
      `Mode: ${state.mode}${settings.dryRun && state.mode === "auto" ? " (dry run)" : ""}`,
      `Strategy: ${state.strategyName || state.strategyId || "unknown"}`,
      ...balanceLines(state),
      seriesLine(state.risk),
      `Base stake: $${settings.baseUsd ?? "?"} · series loss limit ${limit(settings.maxSeriesLossUsd)}`,
      `Today: ${state.todayPnl == null ? "?" : "$" + state.todayPnl} · daily loss limit ${limit(settings.dailyLossLimitUsd)}`,
      state.orderPending && !open ? (this._russian() ? "Позиция: не подтверждена" : "Position: unconfirmed")
        : `Position: ${open ? `${open.side || "?"} $${open.sizeUsd ?? "?"}` : "none"}`,
      `Snapshot: ${new Date(this.now()).toISOString().slice(0, 19).replace("T", " ")} UTC`,
    ];
    const rows = page === "menu" ? this._menuKeyboard(chatId, state, code) : [
      ...this._controls(state, code), bookButtons(), [button("Balance", "balance")], ...this._resetRows(chatId, state), navigation(),
    ];
    return this._reply(chatId, lines.join("\n"), rows, editId);
  }

  _confirm(chatId, userId, state, action, text, label) {
    const owner = this._ownerSnapshot();
    const fingerprint = this._riskFingerprint(state, action);
    let id = null;
    this.store.update((config) => {
      config.confirmations = config.confirmations.filter((row) => row.expiresAt > this.now()).slice(-19);
      // Tapping Start again while nothing changed reuses the pending request:
      // a second press must not silently invalidate the first confirmation button.
      const existing = config.confirmations.find((row) => row.userId === userId && row.action === action &&
        row.owner === owner.owner && row.ownerEpoch === owner.epoch && row.ownerActive === owner.active &&
        row.fingerprint === fingerprint);
      if (existing) {
        existing.expiresAt = this.now() + CONFIRMATION_TTL_MS;
        id = existing.id;
        return;
      }
      id = crypto.randomBytes(12).toString("hex");
      config.confirmations.push({ id, userId, action, expiresAt: this.now() + CONFIRMATION_TTL_MS,
        owner: owner.owner, ownerEpoch: owner.epoch, ownerActive: owner.active, fingerprint });
    });
    return this._reply(chatId, text, [
      [{ text: label, callback_data: `confirm:${id}`, style: ["live_start", "emergency_reset"].includes(action) ? "danger" : "primary" }],
      [{ text: "Cancel", callback_data: `cancel:${id}` }],
    ]);
  }

  async _start(chatId, userId) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    const state = await this._call("snapshot");
    if (state.running) return this._panel(chatId, "Trading is already running.", [[button("Stop", "stop")]]);
    const code = diagnosis(state);
    if (state.autoResumePending || blockedSeries(state) || code === "daily_limit" || (unresolved(state) && !canArmResume(state))) {
      return this._panel(chatId, ["Start refused.", ...this._details(state, code)].join("\n"), this._controls(state, code));
    }
    if (state.mode === "auto" && !state.settings?.dryRun) {
      const text = `Real-money start requested for ${state.strategyName || state.strategyId || "current strategy"} · base stake $${state.settings?.baseUsd ?? "?"} · max stake $${Number(state.settings?.maxStakeUsd) > 0 ? state.settings.maxStakeUsd : "unlimited"}. Confirm within 60 seconds.`;
      return this._confirm(chatId, userId, state, "live_start", state.finalPending
        ? text + "\nNo immediate start. Resume only after a confirmed result and safety checks." : text, "Confirm LIVE start");
    }
    return this._control(chatId, "paper_start");
  }

  async _stop(chatId) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    const state = await this._call("stop");
    this.host.setTelegramDesiredRunning?.(false);
    this.store.update((config) => {
      config.confirmations = config.confirmations.filter((row) => row.action !== "live_start");
    });
    const lines = [`Stopped. Current status: ${state.status || "stopped"}.`];
    if (unresolved(state) || state.pauseReason) lines.push(...this._details(state, diagnosis(state)));
    return this._panel(chatId, lines.join("\n"));
  }

  async _checkSettlement(chatId) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    let result;
    try { result = await this._call("reconcileFinalSettlement"); }
    catch { return this._panel(chatId, "Settlement check failed. Review it in the desktop app."); }
    if (result?.ok) return this._panel(chatId, "Final result confirmed. Refresh status to check trading.");
    if (result?.reason === "no_final_settlement_pending") return this._panel(chatId, "No result awaiting settlement.");
    if (result?.reason === "final_settlement_pending") return this._panel(chatId, this._guidance("final_settlement_pending"));
    return this._panel(chatId, this._guidance(result?.reason === "persistence_failed" ? "checkpoint_failed" : "final_settlement_failed"));
  }

  // Reconcile an order whose outcome is unknown against Polymarket's confirmed trades.
  // Nothing is booked on a guess: without venue proof the order stays pending.
  async _checkOrder(chatId, editId = null) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    const ru = this._russian();
    let result;
    try { result = await this._call("reconcilePendingOrder"); }
    catch (error) { result = { ok: false, reason: error?.code || "inspection_failed" }; }
    if (result?.reason === "no_pending_order") return this._panel(chatId, ru ? "Неразобранных ордеров нет." : "No unresolved order.");
    if (result?.reason === "canceled_unfilled") {
      return this._panel(chatId, ru
        ? "Polymarket подтвердил отмену ордера без исполнения. Откройте Vespera на компьютере, проверьте ордер и подтвердите его снятие. Торговля не возобновится автоматически."
        : "Polymarket confirmed the order was canceled without a fill. Open Vespera on the desktop, inspect the order, and confirm Release canceled order. Trading will not resume automatically.");
    }
    if (!result?.ok) {
      const unproven = ["order_fill_unproven", "not_found", "not_filled"].includes(result?.reason);
      const title = unproven
        ? (ru ? "⏳ Polymarket пока не подтвердил исполнение." : "⏳ Polymarket has not confirmed a fill yet.")
        : (ru ? "⚠️ Не удалось сверить ордер." : "⚠️ Could not verify the order.");
      const note = ru ? "Не отправляйте ордер повторно. Сверьте историю сделок в Polymarket и повторите проверку позже."
        : "Do not resubmit. Check your Polymarket trade history and retry verification later.";
      return this._panel(chatId, [title, note, result?.clientOrderId].filter(Boolean).join("\n"),
        [[button("Retry check", "check")]], editId);
    }
    if (result?.ok && result?.kind === "canceled_unfilled") {
      return this._panel(chatId, ru
        ? "Polymarket подтвердил: ордер не был исполнен (в закрытом раунде нет сделок по нему). Блокировка снята. Нажмите «Обновить» и Start, чтобы возобновить торговлю."
        : "Polymarket confirmed the order never filled (no trades in the closed round). The lock is released. Press Refresh and Start to resume trading.");
    }
    const fill = result.fill || {};
    const shares = Number(fill.shares);
    const amount = Number(fill.sizeUsd);
    const price = Number(fill.price);
    const what = Number.isFinite(shares) && Number.isFinite(amount)
      ? `${fill.side || ""} ${shares.toFixed(2)} @ ${Number.isFinite(price) ? price.toFixed(2) : "?"} ($${amount.toFixed(2)})`.trim()
      : (result.clientOrderId || "");
    const details = result.state ? this._details(result.state, diagnosis(result.state)) : [];
    return this._panel(chatId, [ru
      ? `Ордер подтверждён Polymarket: ${what}. Запись восстановлена.`
      : `Order confirmed by Polymarket: ${what}. Booked.`, ...details].join("\n"));
  }

  async _newSeries(chatId, userId) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    const state = await this._call("snapshot");
    if (state.running || state.autoResumePending || unresolved(state)) {
      const code = diagnosis(state);
      return this._panel(chatId, ["New series unavailable.", "Stop trading and finish or reconcile any open position/order before starting a new series.",
        ...this._details(state, code)].join("\n"), this._controls(state, code));
    }
    return this._confirm(chatId, userId, state, "new_series", "A new series resets the current loss progression; daily losses and unknown-order locks remain. Confirm within 60 seconds.", "Confirm new series");
  }

  async _mode(chatId, value) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    if (!value || !["paper", "auto"].includes(value.toLowerCase())) return this._panel(chatId, "Usage: /mode paper|auto. Selecting Auto does not start trading.");
    try {
      const state = await this._call("setMode", [value.toLowerCase()]);
      if (state.mode !== value.toLowerCase()) return this._panel(chatId, "Mode switch blocked. Check the current position and orders.");
      if (state.running) return this._status(chatId);
      return this._panel(chatId, `Mode selected: ${state.mode}. Trading was not started.`, this._controls(state, diagnosis(state)));
    } catch (error) { return this._panel(chatId, `Mode unchanged: ${error.code || "settings_locked"}.`); }
  }

  async _strategy(chatId, id) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    const state = await this._call("snapshot");
    if (!id) return this._panel(chatId, `Strategy: ${state.strategyId}\nAvailable: ${(state.strategies || []).map((item) => item.id).join(", ")}`, (state.strategies || []).filter((item) => typeof item.id === "string" && Buffer.byteLength(`strategy:${item.id}`) <= 64).map((item) => [{ text: item.name || item.id, callback_data: `strategy:${item.id}` }]));
    if (!(state.strategies || []).some((item) => item.id === id)) return this._panel(chatId, "Unknown strategy. Use /strategy to list available strategies.");
    try {
      const result = await this._call("setStrategy", [id]);
      return this._panel(chatId, `Strategy selected: ${result.strategyId || id}.`);
    } catch (error) { return this._panel(chatId, `Strategy unchanged: ${error.code || "settings_locked"}.`); }
  }

  async _settings(chatId, params) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    if (!params.length) {
      const state = await this._call("snapshot");
      const settings = state.settings || {};
      const lines = [
        `Mode: ${state.mode}${settings.dryRun && state.mode === "auto" ? " (dry run)" : ""}`,
        `Base stake: $${settings.baseUsd ?? "?"} · series loss limit ${limit(settings.maxSeriesLossUsd)}`,
        `Today: ${state.todayPnl == null ? "?" : "$" + state.todayPnl} · daily loss limit ${limit(settings.dailyLossLimitUsd)}`,
        ...(state.settingsLocked ? ["Settings locked by an order, position or series."] : []),
        `Editable: ${[...LIVE_SETTINGS].join(", ")}. Format: /settings field=value`,
        "Usage: /mode paper|auto. Selecting Auto does not start trading.",
      ];
      return this._panel(chatId, lines.join("\n"), [[{ text: "Paper", callback_data: "mode:paper" }, { text: "Auto", callback_data: "mode:auto" }]]);
    }
    const patch = {};
    for (const item of params) {
      const split = item.indexOf("=");
      if (split < 1) return this._panel(chatId, "Use field=value for each setting.");
      const field = item.slice(0, split);
      if (!LIVE_SETTINGS.has(field)) return this._panel(chatId, `Setting is not remotely editable: ${field}.`);
      patch[field] = parseSetting(item.slice(split + 1));
    }
    const { normalizeSettings } = require("../shared/settings");
    try {
      const snapshot = await this._call("snapshot");
      const validated = normalizeSettings(patch, snapshot.settings, { strict: true });
      const result = await this._call("saveSettings", [validated]);
      if (result?.ok === false) throw Object.assign(new Error(result.reason || "invalid_settings"), { code: result.reason || "invalid_settings", field: result.field });
      return this._panel(chatId, "Settings saved using the shared strict validator. Existing position/series locks still apply.");
    } catch (error) { return this._panel(chatId, `Settings unchanged: ${error.code || "invalid_settings"}${error.field ? ` (${error.field})` : ""}.`); }
  }

  async _emergencyReset(chatId) {
    const ru = this._russian();
    let result;
    try {
      try { this.host.setTelegramDesiredRunning(false); }
      catch (error) {
        // Even a failed persistence write must inhibit new signals.
        await this._call("stop");
        throw error;
      }
      result = await this.host.emergencyReset();
    } catch {
      return this._panel(chatId, ru ? "Сброс не подтверждён. Проверьте статус и сделки в Polymarket."
        : "Reset not confirmed. Check status and Polymarket trades.");
    }
    if (result?.ok) return this._panel(chatId, ru
      ? "Торговля остановлена. Открытых позиций Vespera нет. Лестница сброшена, дневной результат сохранён."
      : "Trading stopped. No open Vespera position. Ladder reset; daily result preserved.");
    const reasons = {
      pending: ["Исход ордера не подтверждён. Не повторяйте ордер.", "Order unverified. Do not resubmit."],
      partial: ["Продана только часть позиции. Остаток открыт.", "Partial sale. The remainder is still open."],
      sale_failed: ["Продажа не подтверждена. Проверьте позицию в Polymarket.", "Sale not confirmed. Check the position on Polymarket."],
      settlement: ["Раунд завершён. Проверьте расчёт.", "Round closed. Check settlement."],
      execution_busy: ["Операция ещё не завершена. Обновите статус.", "Operation unfinished. Refresh status."],
    };
    const reason = reasons[result?.reason] || reasons.execution_busy;
    const rows = result?.reason === "pending" ? [[button("Check order", "check")]]
      : result?.reason === "settlement" ? [[button("Check settlement", "settlement")]] : [];
    return this._panel(chatId, (ru ? "Торговля остановлена. Лестница не сброшена. " :
      "Trading stopped. Ladder not reset. ") + reason[ru ? 0 : 1], rows);
  }

  async _control(chatId, action) {
    if (!this._requireServer()) return this._serverOnly(chatId);
    try {
      if (action === "emergency_reset") return this._emergencyReset(chatId);
      if (action === "paper_start" || action === "live_start") {
        const result = await this._call("start", [{ confirmLive: action === "live_start" }]);
        if (result?.ok) {
          this.host.setTelegramDesiredRunning?.(true);
          return this._panel(chatId, "Trading start accepted. Check /status for the current state.", [[button("Stop", "stop")], bookButtons()]);
        }
        if (reasonCode(result?.reason) === "final_settlement_pending" && result.autoResumePending === true) {
          this.host.setTelegramDesiredRunning?.(true);
          return this._panel(chatId, ["Start after settlement requested.", ...this._details(result, "final_settlement_pending")].join("\n"),
            [[button("Stop auto-resume", "stop")]]);
        }
        return this._panel(chatId, ["Start refused.", this._guidance(reasonCode(result?.reason))].join("\n"));
      }
      if (action === "new_series") {
        const snapshot = await this._call("snapshot");
        if (snapshot.running || snapshot.autoResumePending || unresolved(snapshot)) return this._panel(chatId, "New series refused: trading is active or a position/order is unresolved.");
        await this._call("confirmLot", [snapshot.settings.baseUsd, { resetSeries: true }]);
        return this._panel(chatId, "New series confirmed. Daily loss totals and unknown-order protections were preserved.");
      }
    } catch (error) {
      return this._panel(chatId, `Action refused: ${error.code || "engine_error"}.`);
    }
  }

  enqueueEvent(event) {
    if (!event || !["signal", "order", "settled", "halt", "status", "agents_alert"].includes(event.type)) return;
    const config = this._config();
    if (!config.enabled || !this._hasOwner()) return;
    const recipients = [...new Set([...config.admins, ...config.users])];
    if (!recipients.length) return;
    let text = null;
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
    if (event.type === "agents_alert") text = agentsAlertText(payload, this._locale());
    if (event.type === "signal") text = `Opening signal: ${payload.signal || payload.side || "?"} · $${payload.size ?? "?"}${payload.paper ? " · Paper" : ""}`;
    if (event.type === "order") text = `Order update: ${payload.side || "?"} · $${payload.sizeUsd || "?"} · ${payload.status || payload.orderStatus || "unknown status"}${(payload.price ?? payload.entryPrice) ? ` @ ${payload.price ?? payload.entryPrice}` : ""}${payload.feeUsd ? ` · fee $${payload.feeUsd}` : ""}`;
    if (event.type === "settled") text = `Settlement: ${payload.side || "?"} · ${payload.status || "unknown"} · net P&L $${payload.pnl ?? payload.netPnl ?? "?"} · fee $${payload.feeUsd ?? "?"}`;
    let keyboard;
    if (event.type === "order" || event.type === "settled") {
      keyboard = [bookButtons(), navigation()];
      if (event.state?.running && !blockedSeries(event.state)) keyboard.unshift([button("Stop", "stop")]);
      if (event.state?.risk) {
        text += `\nMode: ${event.state.mode}${event.state.mode === "auto" && event.state.settings?.dryRun ? " (dry run)" : ""}`;
        text += "\n" + seriesLine(event.state.risk);
      }
    }
    if (event.type === "status" || event.type === "halt") {
      // Engine status payloads are strings. Their matching snapshot, not a later
      // engine read, carries the pause cause and the intent to resume.
      const status = event.type === "halt" ? "halt" : typeof event.payload === "string" ? event.payload : payload.status;
      const state = { ...(event.state || payload), status };
      if (["paused", "halt", "daily_limit", "stopped"].includes(status) || (status === "waiting_settlement" && state.running === false)) {
        const code = event.type === "halt" ? "halted" : diagnosis(state);
        if (status === "halt" && code === "stopped") return; // stale status after a lot reset
        text = [`Execution status: ${status}`, ...this._details(state, code)].join("\n");
        keyboard = [...this._controls(state, code, false), navigation()];
        this._stopAnnounced = true;
      } else if (this._stopAnnounced && state.running !== false && ["watching", "order_sent", "order_live", "waiting_settlement"].includes(status)) {
        text = "Execution status: running";
        keyboard = [[button("Stop", "stop")], navigation()];
        this._stopAnnounced = false;
      }
    }
    if (text && payload.setup && ["order", "settled"].includes(event.type)) {
      const setup = payload.setup;
      text += `\nSetup: ${String(setup.name || "Custom").slice(0, 80)}${setup.version != null ? ` · v${setup.version}` : ""}${setup.modified ? " · modified" : ""} · ${String(setup.fingerprint || "").slice(0, 12)}`;
    }
    if (text) for (const recipient of recipients) {
      const reset = event.type === "status" && event.state ? this._resetRows(recipient, event.state) : [];
      this._reply(recipient, text, reset.length ? [...(keyboard || []), ...reset] : keyboard);
    }
  }

  notifyDesktop(connected) {
    try {
      let changed = false;
      this.store.update((config) => {
        if (config.desktopConnected === connected) return;
        config.desktopConnected = connected;
        changed = true;
      });
      if (changed) {
        const root = this._root(this._config());
        if (root) addOutbox(this.store, root, this._say(connected ? "Desktop heartbeat restored. Server remains the execution owner." : "Desktop heartbeat lost. Server execution remains unchanged; Telegram will not take over the desktop."));
      }
    } catch { /* Telegram storage failure must not affect heartbeat ownership */ }
  }

  async flushOutbox() {
    if (this.flushing) return;
    const config = this._config();
    if (!config.enabled || !config.token || !config.outbox.length) return;
    const job = config.outbox.find((item) => item.nextAt <= this.now());
    if (!job) return;
    this.flushing = true;
    this.outboxController = new AbortController();
    try {
      await telegramApi(config.token, job.editId ? "editMessageText" : "sendMessage", {
        chat_id: job.chatId,
        ...(job.editId ? { message_id: job.editId } : {}),
        text: job.text,
        ...(job.keyboard ? { reply_markup: { inline_keyboard: job.keyboard } } : {}),
      }, REQUEST_TIMEOUT_MS, this.transport, this.outboxController.signal);
      this.store.update((state) => {
        state.outbox = state.outbox.filter((item) => item.id !== job.id);
        if (!(state.deadLetters || []).length) state.lastError = null;
      });
    } catch (error) {
      this.store.update((state) => {
        const current = state.outbox.find((item) => item.id === job.id);
        if (!current) return;
        if (job.editId && error.status === 400) {
          // Telegram can no longer edit the original. Deliver the screen as a new message.
          delete current.editId;
          return;
        }
        if (error.permanent || (error.status >= 400 && error.status < 500 && error.status !== 429)) {
          state.outbox = state.outbox.filter((item) => item.id !== job.id);
          state.deadLetters = (state.deadLetters || []).filter((item) => item.id !== job.id);
          state.deadLetters.push({ id: job.id, chatId: job.chatId, error: error.code || `telegram_delivery_${error.status || "rejected"}`, failedAt: this.now() });
          state.deadLetters = state.deadLetters.slice(-100);
          state.lastError = `telegram_delivery_permanent_${error.status || "rejected"}`;
          return;
        }
        current.attempts = (current.attempts || 0) + 1;
        const backoff = error.retryAfter ? error.retryAfter * 1000 : Math.min(60 * 60_000, 1000 * (2 ** Math.min(current.attempts, 12)));
        current.nextAt = this.now() + backoff;
        state.lastError = error.code || "telegram_delivery_unavailable";
      });
    } finally {
      this.flushing = false;
      this.outboxController = null;
    }
  }
}

module.exports = { TelegramBot, TelegramError, telegramApi, validateToken, addOutbox, LIVE_SETTINGS, REQUEST_TIMEOUT_MS };
