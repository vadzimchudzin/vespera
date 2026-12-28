"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Engine } = require("./engine");
const { SettingsStore, DEFAULTS, SECRET_FIELDS, TelegramConfigStore } = require("./settingsStore");
const { TelegramBot, validateToken } = require("./telegramBot");
const { BridgeClient } = require("./brokers/bridge");
const { setProxy } = require("./brokers/clobClient");
const { toCsv } = require("./stats");
const { SetupStore, settingsFromEngine, validateSetupSettings } = require("./setupStore");
const { ResearchRunner } = require("./researchRunner");
const { syncDirectory } = require("./secretStore");
const { AIAdvisor } = require("./aiAdvisor");
const { AgentDesk } = require("./agents/desk");
const QRCode = require("qrcode");

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  try {
    const dir = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
}

function fault(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

const PORTABLE_KEYS = new Set([...Object.keys(DEFAULTS), "depositToken", "depositChain"]);
// The paper agents' desk: independent of the engine, its book and of any setup activation.
const AGENT_METHODS = new Set(["agentsStatus", "agentsConfigure", "agentsStart", "agentsStop", "agentsKill", "agentsResume",
  "agentsAgent", "agentsReport", "agentsRing", "agentsReset"]);

class ExecutionHost {
  constructor({ userDataDir, direct = false, onEvent = () => {}, engineOptions = {}, agents = true }) {
    this.root = userDataDir;
    this.direct = direct;
    this.onEvent = onEvent;
    this.engineOptions = engineOptions;
    this.telegramStore = new TelegramConfigStore(path.join(userDataDir, "telegram-private"));
    this.pointer = path.join(userDataDir, "execution-state.json");
    let active = userDataDir;
    if (fs.existsSync(this.pointer)) {
      const state = JSON.parse(fs.readFileSync(this.pointer, "utf8"));
      if (!/^book-[a-f0-9-]+$/.test(state.active || "")) throw fault("invalid_execution_state");
      active = path.join(userDataDir, state.active);
      if (!fs.existsSync(active)) throw fault("missing_execution_state");
    }
    this._open(active);
    this.research = new ResearchRunner({
      root: path.join(userDataDir, "research"),
      setupStore: this.setupStore,
      engine: this.engine,
      onEvent: (event) => this.onEvent(event.type === "research_update" || event.type === "research_error"
        ? { ...event, state: this.engine.snapshot() } : event),
      marketFactory: engineOptions.researchMarketFactory,
    });
    this._bindChartResearch();
    this.aiAdvisor = new AIAdvisor({
      root: userDataDir,
      setupStore: this.setupStore,
      research: this.research,
      request: engineOptions.aiRequest,
      direct: this.direct,
    });
    // Paper agents on Polymarket. Their book sits beside the AI budget at the root, so a transfer never carries it:
    // the desktop and the server each keep their own.
    this.agents = agents ? new AgentDesk({
      root: path.join(userDataDir, "agents"),
      ai: this.aiAdvisor,
      net: engineOptions.agentsNet,
      proxy: () => this.outboundProxy(),
      now: engineOptions.agentsNow,
      autoTick: engineOptions.agentsAutoTick,
      locale: () => this.engine?.settings?.locale || "en",
      onEvent: (evt) => {
        this.onEvent(evt);
        try { this.telegramBot?.enqueueEvent(evt); } catch { /* Telegram delivery is isolated from the desk */ }
      },
    }) : null;
    this.bridge = new BridgeClient();
    this.telegramContext = { active: false, command: null, serialize: null, epoch: null };
    this.telegramBot = null;
  }

  // The proxy from the API panel, for the agents and the ring; never on the server (direct).
  outboundProxy() {
    return this.direct ? "" : String(this.engine?.settings?.proxyUrl || "");
  }

  _open(dir) {
    this.store = new SettingsStore(dir);
    this.setupStore = new SetupStore(dir);
    this.activationIntent = path.join(dir, "setup-activation.json");
    this._recoverSetupActivation();
    this._activationRecoveryPending = false;
    if (this.direct) {
      this.store.save({ proxyUrl: "" });
      setProxy("");
    }
    this.engine = new Engine({ userDataDir: dir, settings: this.store.value, ...this.engineOptions });
    this.engine.setupStore = this.setupStore;
    if (this.research) {
      this.research.engine = this.engine;
      this.research.setupStore = this.setupStore;
      this.research.disposed = false;
      this._bindChartResearch();
    }
    if (this.agents) this.agents.disposed = false;
    if (this.aiAdvisor) {
      this.aiAdvisor.setupStore = this.setupStore;
      this.aiAdvisor.research = this.research;
    }
    this.unsubscribe = this.engine.on((evt) => {
      // Engine settings events contain the private settings object.
      const safe = evt.type === "settings" ? { ...evt, payload: null } : evt;
      this.onEvent(safe);
      try { this.telegramBot?.enqueueEvent(evt); } catch { /* Telegram delivery is isolated from execution */ }
    });
  }

  _bindChartResearch() {
    this.engine.researchChartEntries = (symbol, timeframe) => this.research.chartEntries(symbol, timeframe);
  }

  _recoverSetupActivation() {
    if (!fs.existsSync(this.activationIntent)) return;
    let intent;
    try { intent = JSON.parse(fs.readFileSync(this.activationIntent, "utf8")); }
    catch { throw fault("setup_activation_corrupt"); }
    if (!intent || typeof intent !== "object" || Array.isArray(intent) ||
        Object.keys(intent).sort().join(",") !== "id,version,versionTag" ||
        intent.versionTag !== 1 || typeof intent.id !== "string" || !Number.isInteger(intent.version) || intent.version < 1) {
      throw fault("setup_activation_corrupt");
    }
    const version = this.setupStore.getVersion(intent.id, intent.version);
    if (!version) throw fault("setup_activation_target_missing");
    this.store.save(version.settings);
    this.setupStore.setActive({ id: version.id, version: version.version });
    fs.unlinkSync(this.activationIntent);
    syncDirectory(path.dirname(this.activationIntent));
  }

  _clearActivationIntent() {
    fs.unlinkSync(this.activationIntent);
    syncDirectory(path.dirname(this.activationIntent));
  }

  idle() {
    const e = this.engine;
    return !this._activationRecoveryPending && !e.running && !e._opening && !e._starting && !e.paper.openBet && !e.liveBet &&
      !e.journal.pendingOrder() && !e._testPositionActive() && this.research.idle();
  }

  quiesce() {
    if (!this.research.idle()) throw fault("execution_busy");
    this.setTelegramContext({ active: false, command: null });
    this.engine.stop();
    this.research.setResearchContext({ active: false });
    this.agents?.setContext({ active: false });
    if (!this.idle()) throw fault("execution_busy");
    this.engine.market.stop?.();
    return true;
  }

  dispose() {
    this.setTelegramContext({ active: false, command: null });
    this.research.dispose();
    this.agents?.dispose();
    this.engine.dispose();
    this.unsubscribe?.();
  }

  // The desk follows the same ownership as research: it works only on the side that owns execution.
  setResearchContext(context = {}) {
    try { this.agents?.setContext({ active: Boolean(context && context.active) }); } catch { /* the desk never blocks research */ }
    return this.research.setResearchContext(context);
  }

  _agentsCall(method, input = {}) {
    const desk = this.agents;
    if (!desk) return { ok: false, reason: "agents_unavailable" };
    const arg = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    const by = arg.by === "telegram" ? "telegram" : "ui";
    try {
      switch (method) {
        case "agentsStatus": return desk.status();
        case "agentsRing": return desk.ring();
        case "agentsReport": return desk.report({ period: arg.period == null ? "day" : arg.period });
        case "agentsConfigure": return desk.configure(arg);
        case "agentsStart": return desk.start({ by });
        case "agentsStop": return desk.stop({ by });
        case "agentsKill": return desk.kill({ by });
        case "agentsResume": return desk.resume({ by });
        case "agentsAgent": return desk.agent({ id: arg.id, action: arg.action });
        case "agentsReset": return desk.reset({ capitalUsd: arg.capitalUsd, confirm: arg.confirm, scope: arg.scope });
        default: throw fault("unknown_method");
      }
    } catch (error) {
      const code = error && typeof error.code === "string" ? error.code : "";
      if (/^(agents|ai)_[a-z0-9_]{2,60}$/.test(code)) return { ok: false, reason: code };
      throw error;
    }
  }

  async setTelegramContext({ active = false, command = null, serialize = null, epoch = null } = {}) {
    // The service owns its bot lifecycle, including during a refused handoff.
    if (this.telegramRuntime) return;
    this.telegramContext = { active: Boolean(active && typeof command === "function"), command: typeof command === "function" ? command : null,
      serialize: typeof serialize === "function" ? serialize : null, epoch };
    if (this.telegramContext.active && !this.telegramBot) {
      this.telegramBot = new TelegramBot({
        store: this.telegramStore,
        host: this,
        getOwner: () => ({ owner: "local", active: this.telegramContext.active, epoch: this.telegramContext.epoch }),
        command: (method, args) => {
          const context = this.telegramContext;
          if (!context.active || typeof context.command !== "function") throw fault("telegram_owner_inactive");
          return context.command(method, args);
        },
        serialize: (work) => this.telegramContext.serialize ? this.telegramContext.serialize(work) : work(),
        transport: this.engineOptions.telegramTransport || null,
      });
    }
    if (!this.telegramBot) return;
    if (this.telegramContext.active) await this.telegramBot.sync();
    else await this.telegramBot.stop();
  }

  exportBundle() {
    if (!this.idle()) throw fault("execution_busy");
    const settings = {};
    for (const [key, value] of Object.entries(this.engine.settings)) {
      if (PORTABLE_KEYS.has(key)) settings[key] = value;
    }
    const journal = this.engine.journal;
    const cleanRow = (row) => {
      const { order, signature, response, ...safe } = row;
      return safe;
    };
    const checkpoint = JSON.parse(fs.existsSync(journal.statePath)
      ? fs.readFileSync(journal.statePath, "utf8")
      : JSON.stringify({ version: 1, sequence: 0, entries: [] }));
    checkpoint.entries = checkpoint.entries.map(cleanRow);
    return {
      protocol: 1,
      settings,
      history: journal.readAll().slice(-5000).map(cleanRow),
      checkpoint,
      setups: structuredClone(this.setupStore.value),
    };
  }

  async importBundle(bundle) {
    if (!this.idle()) throw fault("execution_busy");
    if (!bundle || bundle.protocol !== 1 || !bundle.settings || !Array.isArray(bundle.history) ||
        !bundle.checkpoint || bundle.checkpoint.version !== 1 || !Array.isArray(bundle.checkpoint.entries)) {
      throw fault("invalid_transfer");
    }
    const settings = {};
    for (const [key, value] of Object.entries(bundle.settings)) if (PORTABLE_KEYS.has(key)) settings[key] = value;
    if (this.direct) settings.proxyUrl = "";
    else settings.proxyUrl = this.store.value.proxyUrl || "";
    const name = `book-${crypto.randomUUID()}`;
    const dir = path.join(this.root, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const store = new SettingsStore(dir);
    store.save(settings);
    const setupStore = new SetupStore(dir);
    setupStore._write(this.setupStore.value);
    setupStore.importLibrary(bundle.setups || { version: 1, setups: [], activeSetup: null });
    fs.writeFileSync(path.join(dir, "journal.jsonl"), bundle.history.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
    for (const file of [store.file, path.join(dir, "journal.jsonl")]) {
      const fd = fs.openSync(file, "r+");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    atomicJson(path.join(dir, "journal.jsonl.state.json"), bundle.checkpoint);
    // Validate restored risk and positions before changing the durable pointer.
    const candidate = new ExecutionHost({ userDataDir: dir, direct: this.direct, engineOptions: this.engineOptions, agents: false });
    if (!candidate.idle()) {
      candidate.dispose();
      throw fault("transfer_has_position");
    }
    candidate.dispose();
    this.dispose();
    atomicJson(this.pointer, { version: 1, active: name });
    this._open(dir);
  }

  _patch(patch = {}) {
    const value = typeof patch === "string" ? { apiKey: patch } : { ...patch };
    if (this.direct) value.proxyUrl = "";
    return value;
  }

  _saveAccepted(patch) {
    const accepted = {};
    for (const key of Object.keys(patch)) accepted[key] = this.engine.settings[key];
    for (const key of ["baseUsd", "maxSteps", "fixedStakes", "fastPeriod", "slowPeriod"]) accepted[key] = this.engine.settings[key];
    this.store.save(accepted);
  }

  // Not exposed to the desktop command API or generic remote RPC.
  async emergencyReset() {
    if (this._activationRecoveryPending) {
      this.engine.stop();
      return { ok: false, reason: "execution_busy" };
    }
    return require("./emergencyReset").emergencyReset(this.engine);
  }

  async call(method, args = []) {
    const e = this.engine;
    if (AGENT_METHODS.has(method)) return this._agentsCall(method, args[0]);
    if (this._activationRecoveryPending && !["snapshot", "warmChart", "getSettings", "listSetups", "exportSetup", "stop", "inspectPendingOrder", "reconcileFinalSettlement"].includes(method)) {
      return { ok: false, reason: "setup_activation_recovery_pending", state: e.snapshot() };
    }
    switch (method) {
      case "snapshot":
        // whoever asks for the state also gets the wallet balance kept current (Auto only, throttled, never waited for)
        e.touchLiveBalance();
        return e.snapshot();
      case "researchStatus": return this.research.researchStatus();
      case "runBacktest": return this.research.runBacktest(args[0] || {});
      case "startPaperRuns": return this.research.startPaperRuns(args[0] || {});
      case "stopPaperRun": {
        const result = await this.research.stopPaperRun(args[0] || {});
        this.onEvent({ type: "research_update", payload: result.run, state: e.snapshot() });
        return result;
      }
      case "researchReport": return this.research.researchReport(args[0] || {});
      case "exportResearch": return this.research.exportResearch(args[0] || {});
      case "aiStatus": return this.aiAdvisor.status();
      case "aiConfigure": return this.aiAdvisor.configure(args[0] || {});
      case "aiModels": return this.aiAdvisor.models().catch((error) => ({ ok: false, reason: /^ai_[a-z0-9_]+$/.test(error?.code || "") ? error.code : "ai_provider_unavailable" }));
      case "aiRecommend": return this.aiAdvisor.recommend(args[0] || {});
      case "aiCreateSetup": return this.aiAdvisor.createSetup(args[0] || {});
      case "aiBacktest": return this.aiAdvisor.backtest(args[0] || {});
      case "aiLocalPull": return this.aiAdvisor.localPull(args[0] || {}).catch((error) => ({ ok: false, reason: /^ai_[a-z0-9_]+$/.test(error?.code || "") ? error.code : "ai_provider_unavailable" }));
      case "warmChart":
        // the server warms its chart when it comes up: the first wallet reading goes out with it
        e.touchLiveBalance();
        return e.warmChart();
      case "start": return this._activationRecoveryPending
        ? { ok: false, reason: "setup_activation_recovery_pending", state: e.snapshot() }
        : e.start(args[0] || {});
      case "stop": e.stop(); return e.snapshot();
      case "inspectPendingOrder": {
        const pending = e.journal.pendingOrder();
        const result = await e.inspectPendingOrder();
        if (e.journal.pendingOrder() !== pending) return { ok: false, reason: "pending_order_changed" };
        return { ...result, clientOrderId: pending?.clientOrderId || null };
      }
      case "resolvePendingOrder": return e.resolvePendingOrder(args[0] || {});
      case "reconcilePendingOrder": {
        // One tap from Telegram: book the order only when the venue's confirmed trades prove
        // the fill, or release it only when the venue proved it never filled.
        const pending = e.journal.pendingOrder();
        if (!pending) return { ok: false, reason: "no_pending_order" };
        const inspected = await e.inspectPendingOrder();
        if (!inspected?.ok || !["filled", "sold", "canceled_unfilled"].includes(inspected.kind) || !inspected.evidence?.orderId) {
          return { ok: false, reason: inspected?.reason || inspected?.kind || "inspection_failed", clientOrderId: pending.clientOrderId };
        }
        const resolved = await e.resolvePendingOrder({ clientOrderId: pending.clientOrderId, orderId: inspected.evidence.orderId, confirm: true,
          ...(inspected.kind === "canceled_unfilled" ? { expectedKind: "canceled_unfilled" } : {}) });
        // A round that closed long ago settles now instead of on the next candle.
        const roundBar = e.liveBet && (e.market?.bars || []).find((bar) => bar.closeTs === e.liveBet.roundCloseTs);
        if (resolved?.ok && roundBar) {
          e._settleIfOpen(roundBar);
          e.expediteFinalReconciliation();
          return { ...resolved, state: e.snapshot(), kind: inspected.kind, fill: inspected.order || inspected.sale || null, clientOrderId: pending.clientOrderId };
        }
        return { ...resolved, kind: inspected.kind, fill: inspected.order || inspected.sale || null, clientOrderId: pending.clientOrderId };
      }
      case "reconcileFinalSettlement": return e.reconcileFinalSettlement({ attempts: 1, manual: true });
      case "setMode":
        await e.setMode(args[0]);
        this.store.save({ mode: e.mode, symbol: e.settings.symbol, timeframe: e.settings.timeframe });
        return e.snapshot();
      case "confirmLot":
        e.confirmLot(args[0], args[1]);
        this.store.save({ baseUsd: e.settings.baseUsd });
        return e.snapshot();
      case "getSettings": {
        const { apiKey, apiSecret, apiPassphrase, privateKey, serverToken, resetNewToken, deviceProof, transferBundle, ...safe } = this.store.value;
        return { ...safe, hasApiKey: Boolean(apiKey), hasApiSecret: Boolean(apiSecret), hasApiPassphrase: Boolean(apiPassphrase), hasPrivKey: Boolean(privateKey) };
      }
      case "saveSettings": {
        const patch = this._patch(args[0]);
        try {
          await e.applySettings(patch);
          this._saveAccepted(patch);
          return e.snapshot();
        } catch (err) {
          if (["invalid_settings", "settings_locked"].includes(err.code)) {
            return { ok: false, reason: err.code, field: err.field || null, message: err.message, state: e.snapshot() };
          }
          throw err;
        }
      }
      case "listSetups": return { ok: true, setups: this.setupStore.listSetups(), activeSetup: e.activeSetupSnapshot() };
      case "saveSetup": {
        const input = args[0] || {};
        // The library editor saves a variant without loading it into the engine, so
        // explicit settings are accepted here; the store validates them like any other.
        const explicit = input.settings && typeof input.settings === "object" ? input.settings : null;
        const settings = explicit ? explicit : settingsFromEngine(e);
        const version = this.setupStore.saveSetup({
          name: input.name,
          id: input.id,
          settings,
          signalTimeframe: input.signalTimeframe || settings.timeframe,
          marketTimeframe: input.marketTimeframe || settings.timeframe,
          // A draft must not silently become the setup the live session is attributed to.
          activate: input.activate === undefined ? !explicit : Boolean(input.activate),
        });
        return { ok: true, setup: version, activeSetup: e.activeSetupSnapshot() };
      }
      case "copySetup": return { ok: true, setup: this.setupStore.copySetup(args[0] || {}) };
      case "renameSetup": {
        // Labels only: renaming never touches settings, fingerprints or the live engine state.
        const renamed = this.setupStore.renameSetup({ id: (args[0] || {}).id, name: (args[0] || {}).name });
        return { ok: true, ...renamed, setups: this.setupStore.listSetups(), activeSetup: e.activeSetupSnapshot() };
      }
      case "deleteSetup": {
        const input = args[0] || {};
        const active = this.setupStore.value.activeSetup;
        // A running series keeps its attribution, but deleting the setup it trades
        // under while money is at stake would leave the operator without a label.
        if (active && active.id === input.id &&
            (e.running || e._opening || e.openBet() || e.paper.openBet || e.liveBet || e._testPositionActive())) {
          return { ok: false, reason: "execution_busy", state: e.snapshot() };
        }
        const deleted = this.setupStore.deleteSetup({ id: input.id });
        return { ok: true, ...deleted, setups: this.setupStore.listSetups(), activeSetup: e.activeSetupSnapshot() };
      }
      case "exportSetup": return this.setupStore.exportSetup(args[0] || {});
      case "importSetup": return { ok: true, setup: this.setupStore.importSetup(args[0] || {}) };
      case "applySetup": {
        const { id, version } = args[0] || {};
        const setup = this.setupStore.getVersion(id, version);
        if (!setup) return { ok: false, reason: "setup_not_found", state: e.snapshot() };
        if (e.running || e._opening || e._starting || e.openBet() || e.paper.openBet || e.liveBet ||
            e._testPositionActive() || e.journal.pendingOrder() || e.finalPending) {
          return { ok: false, reason: "execution_busy", state: e.snapshot() };
        }
        if (e.risk.consecutiveLosses > 0 || e.risk.seriesLossUsd > 0 || e.risk.halted || !e.risk.lotConfirmed) {
          return { ok: false, reason: "series_active", state: e.snapshot() };
        }
        try { validateSetupSettings(setup.settings, { mode: e.mode }); }
        catch (error) { return { ok: false, reason: error.code || "invalid_setup", state: e.snapshot() }; }
        if (setup.settings.symbol !== e.settings.symbol && !e.symbols.some((row) => row.id === setup.settings.symbol)) {
          return { ok: false, reason: "unknown_symbol", state: e.snapshot() };
        }
        const oldSettings = { ...e.settings, fixedStakes: e.settings.fixedStakes?.slice() };
        const oldActive = this.setupStore.value.activeSetup;
        atomicJson(this.activationIntent, { versionTag: 1, id: setup.id, version: setup.version });
        try {
          const strategyResult = e.setStrategy(setup.settings.strategyId);
          if (!strategyResult.ok) throw fault("unknown_strategy");
          await e.applySettings(setup.settings);
          this._saveAccepted(setup.settings);
          this.setupStore.setActive({ id, version: Number(version) });
          this._clearActivationIntent();
          this._activationRecoveryPending = false;
          return { ok: true, activeSetup: e.activeSetupSnapshot(), state: e.snapshot() };
        } catch (error) {
          let rollbackFailed = false;
          try { e.setStrategy(oldSettings.strategyId); } catch { rollbackFailed = true; }
          try { await e.applySettings(oldSettings); } catch { rollbackFailed = true; }
          try { this._saveAccepted(oldSettings); } catch { rollbackFailed = true; }
          try { this.setupStore.setActive(oldActive); } catch { rollbackFailed = true; }
          if (!rollbackFailed) {
            try { this._clearActivationIntent(); } catch { rollbackFailed = true; }
          }
          if (rollbackFailed) {
            this._activationRecoveryPending = true;
            e.stop();
            e.status = "paused";
            return { ok: false, reason: "setup_activation_recovery_pending", state: e.snapshot() };
          }
          return { ok: false, reason: error.code || "setup_apply_failed", state: e.snapshot() };
        }
      }
      case "ping":
      case "connect":
      case "deriveKeys": {
        const patch = this._patch(args[0]);
        // Apply the same active-position lock as ordinary settings edits.
        const credentials = {};
        for (const key of [...SECRET_FIELDS, "walletAddress", "walletType", "proxyUrl"]) {
          if (patch[key] != null && (!SECRET_FIELDS.includes(key) || String(patch[key]).trim())) credentials[key] = patch[key];
        }
        await e.applySettings(credentials);
        this._saveAccepted(credentials);
        if (method === "ping") return e.pingApi(patch);
        if (method === "connect") {
          const res = await e.connect(patch);
          if (res.credentials) this.store.save(res.credentials);
          const { credentials: secrets, ...safe } = res;
          return safe;
        }
        const res = await e.deriveApiKeys(patch);
        if (res.ok) this.store.save({ apiKey: res.apiKey, apiSecret: res.apiSecret, apiPassphrase: res.apiPassphrase });
        return { ok: res.ok, reason: res.reason || null, status: res.status || null, signerAddress: res.signerAddress || null, walletType: res.walletType || null };
      }
      case "testOrder": return this._activationRecoveryPending
        ? { ok: false, reason: "setup_activation_recovery_pending" }
        : e.testOrder(args[0] || {});
      case "setStrategy": {
        if (e._opening || e.openBet() || e.journal.pendingOrder()) throw fault("settings_locked");
        const result = e.setStrategy(args[0]);
        if (result.ok) this.store.save({ strategyId: result.strategyId });
        return { ...result, state: e.snapshot() };
      }
      case "resetPaper": {
        const snap = e.resetPaper(args[0]);
        this.store.save({ paperBalance: e.paper.startingBalance.toFixed(2) });
        return snap;
      }
      case "exportCsv": return toCsv(e.journal.readAll());
      case "depositAssets":
        setProxy(this.direct ? "" : e.settings.proxyUrl);
        return { ok: true, tokens: await this.bridge.assets() };
      case "depositAddress": {
        setProxy(this.direct ? "" : e.settings.proxyUrl);
        const wallet = e.settings.walletAddress || "";
        if (!wallet) return { ok: false, reason: "wallet_missing" };
        const all = await this.bridge.addresses(wallet);
        const address = all[args[0]];
        if (!address) return { ok: false, reason: "type_unsupported" };
        return { ok: true, wallet, address, qr: await QRCode.toDataURL(address, { margin: 1, width: 320, errorCorrectionLevel: "M" }) };
      }
      case "depositStatus":
        setProxy(this.direct ? "" : e.settings.proxyUrl);
        return { ok: true, transactions: await this.bridge.status(args[0]) };
      case "telegramStatus": {
        try {
          const config = this.telegramStore.read();
          const runtime = this.telegramBot?.status() || { enabled: Boolean(config.enabled), connected: false, lastError: config.lastError || null };
          return { enabled: Boolean(config.enabled), connected: runtime.connected, botName: config.botUsername || null,
            hasToken: Boolean(config.token), adminId: config.admins[0] || null, users: config.users.slice(),
            pendingRequests: config.requests.length, failedDeliveries: runtime.deadLetterCount || 0, lastError: runtime.lastError };
        } catch {
          return { enabled: false, connected: false, botName: null, hasToken: false, adminId: null, users: [],
            pendingRequests: 0, failedDeliveries: 0, lastError: "telegram_storage_unavailable" };
        }
      }
      case "telegramConfigure": {
        const input = args[0];
        if (typeof input !== "object" || !input || Array.isArray(input) ||
            (input.enabled !== undefined && typeof input.enabled !== "boolean")) return { ok: false, reason: "telegram_config_invalid" };
        const old = this.telegramStore.read();
        const suppliedToken = Object.prototype.hasOwnProperty.call(input, "token");
        const token = suppliedToken ? input.token : old.token;
        if (suppliedToken && !validateToken(token)) return { ok: false, reason: "telegram_token_invalid" };
        const enabled = input.enabled === undefined ? old.enabled : input.enabled;
        if (enabled && !token) return { ok: false, reason: "telegram_token_required" };
        let identity;
        if (suppliedToken) {
          try { identity = await TelegramBot.testToken(token, this.engineOptions.telegramTransport || null); }
          catch (error) { return { ok: false, reason: error.code || "telegram_unavailable" }; }
        }
        const tokenChanged = Boolean(old.token && token !== old.token);
        if (tokenChanged && this.telegramBot) await this.telegramBot.stop();
        this.telegramStore.update((config) => {
          if (config.token !== token) config.lastUpdateId = null;
          if (tokenChanged) {
            config.admins = [];
            config.users = [];
            config.requests = [];
            config.pairing = null;
            config.confirmations = [];
            config.outbox = [];
            config.deadLetters = [];
            config.lastError = null;
          }
          config.token = token;
          config.enabled = enabled;
          if (identity) config.botUsername = identity.username;
        });
        await this._syncTelegram();
        return { ok: true, enabled, botName: this.telegramStore.read().botUsername || null };
      }
      case "telegramPair": {
        let code = null;
        let expiresAt = null;
        this.telegramStore.update((config) => {
          if (!config.enabled || !config.token || config.admins.length) return;
          const crypto = require("crypto");
          code = crypto.randomBytes(6).toString("hex").toUpperCase();
          expiresAt = Date.now() + 10 * 60_000;
          config.pairing = { hash: crypto.createHash("sha256").update(code).digest("hex"), expiresAt };
        });
        if (code) return { ok: true, code, expiresAt };
        const config = this.telegramStore.read();
        return { ok: false, reason: !config.enabled || !config.token ? "telegram_not_enabled" : "telegram_root_already_paired" };
      }
      case "telegramTest": {
        const config = this.telegramStore.read();
        if (!config.enabled || !config.token) return { ok: false, reason: "telegram_not_enabled" };
        if (!config.admins[0]) return { ok: false, reason: "telegram_admin_not_paired" };
        try {
          const identity = await TelegramBot.testMessage(config.token, config.admins[0], this.engineOptions.telegramTransport || null,
            (this.engine?.settings?.locale || this.store?.value?.locale) === "ru");
          return { ok: true, botName: identity.username };
        } catch (error) { return { ok: false, reason: error.code || "telegram_unavailable" }; }
      }
      case "telegramDisconnect": {
        if (this.telegramBot) await this.telegramBot.stop();
        this.telegramStore.update((config) => {
          config.token = "";
          config.enabled = false;
          config.botUsername = "";
          config.admins = [];
          config.users = [];
          config.requests = [];
          config.pairing = null;
          config.confirmations = [];
          config.outbox = [];
          config.deadLetters = [];
          config.lastUpdateId = null;
          config.lastError = null;
        });
        return { ok: true, disconnected: true };
      }
      default: throw fault("unknown_method");
    }
  }

  async _syncTelegram() {
    if (!this.telegramContext.active || !this.telegramBot) return;
    await this.telegramBot.sync();
  }
}

module.exports = { ExecutionHost, atomicJson, fault };
