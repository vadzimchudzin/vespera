(() => {
  const $ = (id) => document.getElementById(id);
  const t = (key) => (window.VSP_I18N[state.locale] || window.VSP_I18N.en)[key] || key;
  // "one|few|many" unit forms (RU needs three); a plain unit is used as is.
  const plural = (n, forms) => {
    const f = String(forms).split("|");
    if (f.length < 3) return f.length === 2 ? (n === 1 ? f[0] : f[1]) : f[0];
    const m10 = n % 10;
    const m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return f[0];
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return f[1];
    return f[2];
  };
  // Venue responses end up in innerHTML; never let them inject markup.
  const esc = (value) =>
    String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  const state = {
    locale: "en",
    theme: "glass-dark",
    running: false,
    mode: "paper",
    snapshot: null,
    openMenu: null,
    pairLabel: "",
    chromeKey: "",
    saveTimer: 0,
    queuedSettingsPatch: {},
    settingsSaveQueue: Promise.resolve(),
    savingPanel: false,
    depositTimer: 0,
    telegramTimer: 0,
    telegramDraftDirty: false,
    execution: null,
    executionBusy: false,
    setupLibrary: null,
    selectedSetupId: "",
    selectedSetupVersionId: "",
    setupBusy: false,
    setupRequestId: 0,
    researchTimer: 0,
    researchRequestId: 0,
    researchPolling: false,
    researchReportRequestId: 0,
    researchRuns: [],
    researchSetups: [],
    researchSelectedPaper: [],
    researchPeriod: "day",
    researchPeriodInitialized: false,
    researchSort: "netPnl",
    researchSortDirection: "desc",
    researchBusy: "",
    researchReport: null,
    aiTimer: 0,
    aiRequestId: 0,
    aiPolling: false,
    aiBusy: false,
    aiRecommendationsKey: "",
    aiLocalStatus: null,
    aiDirtyFields: new Set(),
    panelKind: null,
    panelKey: "",
  };
  window.addEventListener("beforeunload", () => {
    clearInterval(state.researchTimer);
    state.researchRequestId += 1;
    state.researchReportRequestId += 1;
  }, { once: true });

  function applyI18n() {
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.documentElement.lang = state.locale;
    $("panelClose").setAttribute("aria-label", t("close"));
    $("panelClose").title = t("close");
    $("btnClose").setAttribute("aria-label", t("closeWindow"));
    $("btnClose").title = t("closeWindow");
    const menu = $("btnMenu");
    if (menu) menu.title = t("menu");
    const lamp = $("statusLamp");
    if (lamp && lamp.dataset.status) lamp.title = statusLabel(lamp.dataset.status);
  }

  const THEMES = ["glass-dark", "glass-light", "glass-blue"];

  function applyTheme() {
    if (!THEMES.includes(state.theme)) state.theme = "glass-dark";
    document.documentElement.setAttribute("data-theme", state.theme);
    if (window.VesperaChart && window.VesperaChart.applyTheme) {
      window.VesperaChart.applyTheme();
    }
  }

  function statusLabel(status) {
    return (
      {
        stopped: t("stopped"),
        warming_up: t("warming"),
        watching: t("watching"),
        order_sent: t("orderSent"),
        waiting_settlement: t("waiting"),
        halt: t("halt"),
        paused: t("paused"),
        daily_limit: t("dailyLimitHit"),
      }[status] || status
    );
  }

  function executionErrorText(error, message) {
    const code = typeof error === "string" ? error : error?.code || error?.reason;
    const key = `executionError_${code || ""}`;
    if (code && t(key) !== key) return t(key);
    return message || (typeof error === "object" && error?.message) || t("executionOfflineHint");
  }

  function executionState() {
    return state.execution || state.snapshot?.execution || null;
  }

  function executionUnavailable(execution = executionState()) {
    return Boolean(execution && ((execution.mode === "server" && !execution.connected) || execution.blocked));
  }

  function executionLabel(execution = executionState()) {
    if (!execution || execution.mode === "local") return t("executionLocal");
    return execution.connected ? t("executionServer") : t("executionOffline");
  }

  function paintExecution(execution = executionState()) {
    if (!execution) return;
    state.execution = execution;
    const badge = $("executionBadge");
    const badgeText = $("executionBadgeText");
    const telegramRuntime = $("telegramRuntimeHint");
    if (telegramRuntime) telegramRuntime.textContent = execution.mode === "server" ? t("telegramRuntimeServer") : t("telegramRuntimeLocal");
    const mode = execution.mode === "server" ? (execution.connected ? "server" : "offline") : "local";
    if (badge) {
      badge.dataset.mode = mode;
      badge.title = execution.error ? executionErrorText(execution.error, "") :
        mode === "server" ? t("executionServerHint") : mode === "offline" ? t("executionOfflineHint") : t("executionLocalHint");
    }
    if (badgeText) badgeText.textContent = executionLabel(execution);
    const staleBanner = $("executionStaleBanner");
    if (staleBanner) staleBanner.hidden = !(execution.mode === "server" && !execution.connected && Boolean(state.snapshot));
    const section = $("executionSection");
    if (section) {
      const url = $("executionUrl");
      const token = $("executionToken");
      const button = $("executionConnect");
      const retry = $("executionRetry");
      const showNewToken = $("executionShowToken");
      const toggle = $("zeroModeToggle");
      const output = $("executionMessage");
      const serverActive = execution.mode === "server";
      const locked = serverActive || state.executionBusy || execution.switching;
      if (url) {
        if (document.activeElement !== url && execution.url) url.value = execution.url;
        url.disabled = locked;
      }
      if (token) {
        if (!token.value) token.placeholder = execution.hasToken ? t("serverTokenSaved") : "";
        token.disabled = state.executionBusy || Boolean(execution.switching) || Boolean(execution.pendingTarget);
      }
      if (button) {
        button.disabled = state.executionBusy || Boolean(execution.switching);
        button.textContent = t("serverConnectSave");
      }
      if (showNewToken) showNewToken.hidden = !execution.hasResetCredential;
      if (retry) {
        retry.hidden = !execution.pendingTarget;
        retry.disabled = state.executionBusy || Boolean(execution.switching);
      }
      if (toggle) {
        toggle.classList.toggle("on", serverActive);
        toggle.setAttribute("aria-pressed", String(serverActive));
        toggle.disabled = state.executionBusy || Boolean(execution.switching) || (serverActive && !execution.connected);
      }
      const hint = $("executionStatusHint");
      if (hint) {
        const offline = execution.mode === "server" && !execution.connected;
        hint.textContent = execution.error ? executionErrorText(execution.error, "") :
          offline ? t("executionOfflineHint") : serverActive ? t("executionServerHint") : t("executionLocalHint");
        hint.classList.toggle("warn", offline || Boolean(execution.error));
      }
      const routeHint = $("executionRouteHint");
      if (routeHint) routeHint.hidden = !serverActive;
      if (output && (!output.dataset.manual || !execution.connected)) {
        output.hidden = true;
        output.textContent = "";
        delete output.dataset.manual;
      }
    }
    const unavailable = executionUnavailable(execution);
    const lamp = $("statusLamp");
    if (lamp && state.snapshot) {
      lamp.dataset.status = unavailable ? "paused" : state.snapshot.status;
      if (unavailable) lamp.title = t("executionOfflineHint");
    }
    const run = $("btnRun");
    if (run) {
      run.disabled = unavailable || state.executionBusy;
      run.title = unavailable ? t("executionOfflineHint") : "";
    }
    document.querySelectorAll("#modeSeg button, #strategyList button").forEach((button) => {
      button.disabled = unavailable || state.executionBusy;
    });
    document.querySelectorAll("#chromePicks button").forEach((button) => {
      button.disabled = unavailable || state.executionBusy;
    });
    updateSettingsLockUi(state.snapshot);
  }

  function executionResult(reply) {
    if (reply && reply.execution) state.execution = reply.execution;
    else if (reply && reply.mode && typeof reply.connected === "boolean") state.execution = reply;
    if (reply && reply.state) renderSnap(reply.state);
    else paintExecution();
    return reply;
  }

  function validExecutionUrl(value) {
    try {
      const parsed = new URL(String(value || "").trim());
      const loopback = ["127.0.0.1", "[::1]"].includes(parsed.hostname.toLowerCase());
      return !parsed.username && !parsed.password && !parsed.search && !parsed.hash && ["", "/"].includes(parsed.pathname) &&
        (parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback));
    } catch {
      return false;
    }
  }

  function showExecutionMessage(message, isError = false) {
    const output = $("executionMessage");
    if (!output) return;
    output.textContent = message;
    output.hidden = false;
    output.dataset.manual = "1";
    output.classList.toggle("warn", isError);
  }

  async function configureExecution() {
    if (executionState()?.mode === "server" && !$("executionToken")?.value) {
      if (!window.vespera?.getExecution) return;
      state.executionBusy = true;
      paintExecution();
      showExecutionMessage(t("executionChecking"));
      try {
        const execution = await window.vespera.getExecution();
        state.execution = execution;
        showExecutionMessage(execution.error ? executionErrorText(execution.error) : execution.connected ? t("executionServerHint") : t("executionOfflineHint"), Boolean(execution.error) || !execution.connected);
      } catch (error) {
        showExecutionMessage(executionErrorText(error), true);
      } finally {
        state.executionBusy = false;
        paintExecution();
      }
      return;
    }
    if (!window.vespera?.configureExecution) {
      showExecutionMessage(t("executionOfflineHint"), true);
      return;
    }
    const url = $("executionUrl").value.trim();
    const token = $("executionToken").value;
    if (!validExecutionUrl(url)) {
      showExecutionMessage(t("executionInvalidUrl"), true);
      $("executionUrl").focus();
      return;
    }
    state.executionBusy = true;
    paintExecution();
    showExecutionMessage(t("executionChecking"));
    try {
      const reply = executionResult(await window.vespera.configureExecution({ url, token }));
      $("executionToken").value = "";
      if (reply?.ok === false) {
        showExecutionMessage(executionErrorText(reply.reason, reply.message), true);
      } else {
        showExecutionMessage(executionState()?.connected ? t("executionServerHint") : t("executionOfflineHint"), !executionState()?.connected);
      }
    } catch (error) {
      showExecutionMessage(executionErrorText(error?.code, error?.message), true);
    } finally {
      $("executionToken").value = "";
      state.executionBusy = false;
      paintExecution();
    }
  }

  async function resetExecutionAccess() {
    if (state.executionBusy || !window.vespera?.resetExecutionAccess) return;
    const code = $("executionResetCode").value;
    if (!code) { showExecutionMessage(t("executionError_reset_code_invalid"), true); return; }
    if (!window.confirm(t("resetDevicesConfirm"))) return;
    state.executionBusy = true; paintExecution(); showExecutionMessage(t("executionBusy"));
    try {
      const result = executionResult(await window.vespera.resetExecutionAccess({ url: $("executionUrl").value.trim(), token: $("executionToken").value, code }));
      if (!result?.ok) showExecutionMessage(executionErrorText(result?.reason, result?.message), true);
      else {
        $("executionNewToken").value = result.newToken;
        $("executionNewTokenBox").hidden = false;
        $("executionToken").value = "";
        showExecutionMessage(t("resetDevicesDone"));
      }
    } catch (error) { showExecutionMessage(executionErrorText(error), true); }
    finally { $("executionResetCode").value = ""; state.executionBusy = false; paintExecution(); }
  }

  async function switchExecutionMode(mode) {
    const execution = executionState() || { mode: "local" };
    if (mode === execution.mode || state.executionBusy) return;
    if (mode === "server" && !execution.configured) {
      showExecutionMessage(t("executionConnectFirst"), true);
      return;
    }
    const confirmation = mode === "server" ? t("executionSwitchServerConfirm") : t("executionSwitchLocalConfirm");
    if (!window.confirm(confirmation)) return;
    if (!window.vespera?.setExecutionMode) {
      showExecutionMessage(t("executionOfflineHint"), true);
      return;
    }
    state.executionBusy = true;
    paintExecution();
    showExecutionMessage(t("executionBusy"));
    try {
      const reply = executionResult(await window.vespera.setExecutionMode(mode));
      if (!reply || reply.ok === false) {
        showExecutionMessage(executionErrorText(reply?.reason, reply?.message), true);
      } else {
        showExecutionMessage(mode === "server" ? t("executionServerHint") : t("executionLocalHint"));
      }
    } catch (error) {
      showExecutionMessage(executionErrorText(error?.code, error?.message), true);
    } finally {
      state.executionBusy = false;
      paintExecution();
    }
  }

  async function retryExecutionTransfer() {
    const target = executionState()?.pendingTarget;
    if (!target || state.executionBusy || !window.vespera?.setExecutionMode) return;
    state.executionBusy = true;
    paintExecution();
    showExecutionMessage(t("executionBusy"));
    try {
      const reply = executionResult(await window.vespera.setExecutionMode(target));
      if (!reply || reply.ok === false) showExecutionMessage(executionErrorText(reply?.reason, reply?.message), true);
      else showExecutionMessage(target === "server" ? t("executionServerHint") : t("executionLocalHint"));
    } catch (error) {
      showExecutionMessage(executionErrorText(error), true);
    } finally {
      state.executionBusy = false;
      paintExecution();
    }
  }

  function money(n) {
    return Number(n).toLocaleString(state.locale || undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function reasonText(reason) {
    if (!reason) return "";
    if (String(reason).startsWith("budget_exceeded")) return t("reason_budget_exceeded");
    return t(`reason_${reason}`) !== `reason_${reason}` ? t(`reason_${reason}`) : String(reason).replace(/_/g, " ");
  }

  function setupAttributionText(setup) {
    if (!setup) return "";
    const name = setup.name || (setup.id ? t("setupActive") : t("setupModified"));
    const version = setup.id && setup.version != null ? ` v${setup.version}` : "";
    const modified = setup.modified && setup.id ? ` · ${t("setupLogModified")}` : "";
    return `${name}${version}${modified}`;
  }

  // One malformed journal row must never stop the whole window from starting.
  function logLine(row) {
    try {
      return logLineUnsafe(row);
    } catch {
      return { when: "", title: String((row && row.type) || "?"), detail: "", kind: "unknown" };
    }
  }

  function logLineUnsafe(row) {
    const when = String(row.ts || "").slice(11, 19);
    const type = row.type;
    let title = type;
    let detail = "";
    if (type === "start") title = t("logStart");
    else if (type === "stop") title = t("logStop");
    else if (type === "mode") {
      title = t("logMode");
      detail = row.mode === "auto" ? t("auto") : t("paper");
    } else if (type === "skip") {
      title = t("logSkip");
      detail = reasonText(row.reason);
    } else if (type === "setup") {
      title = t("logSetup");
      detail = [row.signal || row.side, reasonText(row.reason)].filter(Boolean).join(" · ");
    } else if (type === "order_sent") {
      title = t("logOrder");
      detail = `${row.side || ""} · $${row.sizeUsd || ""}`.trim();
    } else if (type === "settled") {
      title = row.status === "win" ? t("logWin") : t("logLoss");
      const n = Number(row.pnl);
      detail = `${row.side || ""} · ${Number.isFinite(n) ? `${n < 0 ? "\u2212" : "+"}$${Math.abs(n).toFixed(2)}` : ""}`.trim();
    } else if (type === "test_order") {
      title = row.dryRun ? t("logTestDry") : t("logTest");
      detail = `${row.side || ""} \u00b7 $${row.sizeUsd || ""} @ ${row.price || ""}`;
    } else if (type === "test_order_error") {
      title = t("logTestFail");
      detail = row.message || "";
    } else if (type === "halt") title = t("logHalt");
    else if (type === "lot_confirmed") {
      title = t("logLot");
      detail = row.baseUsd ? `$${row.baseUsd}` : "";
    } else if (type === "api_ping") title = t("logPing");
    else if (type === "data_error" || type === "order_error") {
      title = t("logError");
      detail = row.message || "";
    } else if (type === "strategy") {
      title = t("logStrategy");
      detail = row.strategyId || "";
    } else if (type === "auto_blocked") {
      title = t("logError");
      detail = reasonText(row.reason);
    } else if (type === "paper_reset") {
      title = t("logReset");
      detail = row.balance ? `$${row.balance}` : "";
    } else if (type === "auto_paused") {
      title = t("logPaused");
      detail = row.reason || "";
    } else if (type === "daily_limit") {
      title = t("dailyLimitHit");
      detail = `$${row.pnl} / $${row.limit}`;
    } else if (type === "venue_failure") {
      title = t("logVenueFailure");
      detail = `${row.count} \u00b7 ${row.reason || ""}`;
    } else if (type === "connect") {
      title = !row.ready ? t("connectNotReady") : t(String(row.checks).includes(":warn") ? "connectWarnings" : "connectReady");
    } else if (type === "start_refused") {
      title = t("logStartRefused");
      detail = `${reasonText(row.reason)}${row.country ? ` (${row.country})` : ""}`;
    } else if (type === "dry_run") {
      title = row.on ? t("logDryOn") : t("logDryOff");
    } else if (type === "stake_capped") {
      title = t("logCapped");
      detail = `$${row.needed} \u2192 $${row.cap}`;
    } else if (type === "data_health") {
      title = t("logFeed");
      detail = reasonText(row.event || row.reason || row.state);
    } else if (type === "auto_resumed") {
      title = t("logAutoResumed");
      detail = reasonText(row.reason);
    } else if (type === "budget_blocked") {
      title = t("logBudgetBlocked");
      detail = `$${row.lossCost} > $${row.remainingUsd}`;
    } else if (type === "derive_keys") {
      title = t("logDeriveKeys");
      detail = row.ok === false ? reasonText(row.reason) : "";
    } else if (type === "market_adjusted") {
      title = t("logMarketAdjusted");
      detail = `${row.from} \u2192 ${row.to}`;
    } else if (type === "market_blocked") {
      title = t("logMarketBlocked");
      detail = reasonText(row.reason);
    } else if (type === "paper_below_live_min") {
      title = t("logBelowMin");
      detail = `${row.shares} < ${row.minOrderSize} \u00b7 $${row.minUsd}`;
    } else if (type === "order_live") {
      title = t("logOrderLive");
      detail = `${row.shares ?? "?"} @ ${row.limitPrice ?? "?"} · ${Math.round(Number(row.holdMs || 0) / 1000)}s`;
    } else if (type === "order_cancel") {
      title = t("logOrderCancel");
      detail = row.ok ? String(row.reason || "") : `✗ ${row.reason || ""}`;
    } else if (type === "stake_raised_to_lot") {
      title = t("logStakeToLot");
      detail = `$${row.plannedUsd} \u2192 $${row.sizeUsd} \u00b7 ${row.minOrderSize} ${t("sharesShort")}`;
    } else if (type === "funding_skip") {
      title = t("logFundingSkip");
      detail = `${row.consecutive}/3 \u00b7 ${row.message || reasonText(row.code)}`;
    } else if (type === "order_sized_to_balance") {
      title = t("logSizedToBalance");
      detail = `$${row.sizeUsd} / $${row.requested}${row.balanceUsd ? ` \u00b7 $${row.balanceUsd}` : ""}`;
    } else if (type === "partial_fill") {
      title = t("logPartialFill");
      detail = `$${row.filled} / $${row.requested}`;
    } else if (type === "settlement_failed") {
      title = t("logSettlementFailed");
      detail = reasonText(row.reason || row.code);
    }
    if (type === "order_sent" || type === "settled") {
      const setup = setupAttributionText(row.setup);
      if (setup) detail = [detail, setup].filter(Boolean).join(" · ");
    }
    if (type === "order_sent" && row.dryRun) title = t("logDryOrder");
    const kind = type === "settled" ? (row.status === "win" ? "win" : "loss") : type;
    return { when, title, detail, kind };
  }

  function logNote(text) {
    const log = $("log");
    if (!log) return;
    const div = document.createElement("div");
    div.className = "log-row log-halt";
    div.textContent = text;
    log.prepend(div);
  }

  function renderLog(snap) {
    const log = $("log");
    log.innerHTML = "";
    const rows = snap.log || [];
    if (!rows.length) {
      log.textContent = t("logEmpty");
      return;
    }
    rows.slice(0, 16).forEach((row) => {
      const line = logLine(row);
      const div = document.createElement("div");
      div.className = `log-row log-${line.kind}`;
      const time = document.createElement("span");
      time.className = "log-time";
      time.textContent = line.when;
      const body = document.createElement("span");
      body.className = "log-body";
      body.textContent = line.detail ? `${line.title} · ${line.detail}` : line.title;
      div.appendChild(time);
      div.appendChild(body);
      log.appendChild(div);
    });
  }

  // A disconnected zero is only a footer placeholder; the shared wallet/Paper balance stays unchanged.
  function paintBalance(snap) {
    const el = $("bal");
    const status = $("balStatus");
    const view = window.VesperaBalance.view(snap);
    const account = snap.settings;
    const hasReadCredentials = account?.hasApiKey && account.hasApiSecret && account.hasApiPassphrase;
    const disconnected = view.source === "live" && view.value == null && !snap.serverStateMissing
      && account?.hasPrivKey === false && !hasReadCredentials;
    const checking = !disconnected && view.value == null && view.state === "checking";
    const unavailable = !disconnected && view.value == null && !checking;
    el.classList.toggle("disconnected", disconnected);
    el.classList.toggle("pulse", checking || unavailable);
    el.classList.toggle("bad", unavailable);
    el.classList.toggle("stale", view.state === "stale");
    const amount = disconnected ? "$0.00" : view.value != null ? `$${money(view.value)}` : "—";
    if (el.textContent !== amount) el.textContent = amount;
    const statusText = disconnected ? t("balanceAccountDisconnected") : "";
    if (status.textContent !== statusText) status.textContent = statusText;
    if (disconnected) el.title = statusText;
    else if (view.state === "stale") el.title = `${t("staleBalance")}${view.reason ? ` (${view.reason})` : ""}`;
    else if (checking) el.title = t("checkingBalance");
    else if (unavailable) el.title = `${t("noBalance")}${view.reason ? ` (${view.reason})` : ""}`;
    else el.title = view.virtual != null ? `${t("dryBalanceHint")} $${money(view.virtual)}` : "";
  }

  function renderSnap(snap) {
    if (!snap) return;
    const execution = snap.execution || state.execution;
    if (execution?.mode === "server" && !execution.connected && state.snapshot) {
      snap = { ...state.snapshot, execution, executionStale: true };
    } else if (execution) {
      snap = { ...snap, execution, executionStale: false };
    }
    state.snapshot = snap;
    if (execution) state.execution = execution;
    state.running = snap.running;
    state.mode = snap.mode;
    const lamp = $("statusLamp");
    if (lamp) {
      lamp.dataset.status = snap.status;
      lamp.dataset.on = snap.running ? "1" : "0";
      lamp.title = snap.autoResumePending
        ? t(snap.finalPending ? "waitingForFinal" : "waitingForVenue")
        : statusLabel(snap.status) + (snap.pauseReason ? ` \u2014 ${snap.pauseReason}` : "");
    }
    const feedBadge = $("feedBadge");
    if (feedBadge) {
      // Candles from Binance.US are a different exchange than Binance.com: say so in the header.
      const degraded = Boolean(snap.feed && snap.feed.degraded);
      if (feedBadge.hidden === degraded) feedBadge.hidden = !degraded;
      const text = t("feedBadgeText");
      const label = $("feedBadgeText");
      if (label && label.textContent !== text) label.textContent = text;
      const hint = t("feedBadgeHint");
      if (feedBadge.title !== hint) feedBadge.title = hint;
    }
    const badge = $("moneyBadge");
    if (badge) {
      const auto = snap.mode === "auto";
      badge.hidden = !auto;
      // only touch what changed, so the collapse animation is not restarted every tick
      const book = snap.book === "live" ? "live" : "dry";
      if (badge.dataset.book !== book) badge.dataset.book = book;
      const text = book === "live" ? t("badgeLive") : t("badgeDry");
      const label = badge.querySelector(".mb-text");
      if (label && label.textContent !== text) label.textContent = text;
      const hint = book === "live" ? t("badgeLiveHint") : t("badgeDryHint");
      if (badge.title !== hint) {
        badge.title = hint;
        badge.setAttribute("aria-label", `${text}. ${hint}`);
      }
    }
    paintChromePicks(snap);
    paintBalance(snap);
    $("series").textContent = `${snap.risk.step}/${snap.risk.maxSteps} · $${snap.risk.size}`;
    const pnl = Number(snap.todayPnl);
    $("pnl").textContent = `${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`;
    $("pnl").style.color = pnl > 0 ? "var(--pos)" : pnl < 0 ? "var(--neg)" : "var(--ink)";
    const canStop = snap.running || snap.autoResumePending;
    $("btnRun").textContent = canStop ? t("stop") : t("start");
    $("btnRun").classList.toggle("stop", Boolean(canStop));
    document.querySelectorAll("#modeSeg button").forEach((b) => {
      b.classList.toggle("on", b.dataset.mode === snap.mode);
    });
    if (snap.pairLabel && snap.pairLabel !== state.pairLabel) {
      if (state.pairLabel && window.VesperaChart && window.VesperaChart.reset) {
        window.VesperaChart.reset();
      }
      state.pairLabel = snap.pairLabel;
    }
    renderStrategies(snap);
    if (window.VesperaChart) {
      if (window.VesperaChart.setRefreshMs) window.VesperaChart.setRefreshMs(snap.settings?.refreshMs);
      window.VesperaChart.render(snap);
    }
    renderLog(snap);
    if ($("panelBody")?.querySelector("#planBox")) state.paintPlan?.(snap);
    updateSettingsLockUi(snap);
    if ($("setupActiveLabel")) {
      renderActiveSetupLabel();
      renderSetupTimeframeMeta();
      updateSetupSafety();
    }
    paintExecution(execution);
    if (!$("panel").hidden && (state.panelKind === "stats" || state.panelKind === "journal")) {
      const key = panelSnapshotKey(state.panelKind, snap);
      if (key !== state.panelKey) {
        const body = $("panelBody");
        const scroll = body.scrollTop;
        const exportMessage = $("exportOut")?.textContent;
        openPanel(state.panelKind);
        body.scrollTop = scroll;
        if (exportMessage && $("exportOut")) $("exportOut").textContent = exportMessage;
      }
    }
  }

  function panelSnapshotKey(kind, snap) {
    return JSON.stringify(kind === "journal" ? snap.log : [snap.book, snap.mode, snap.risk, snap.paper?.balance, snap.todayPnl, snap.stats, snap.daily]);
  }

  function renderStrategies(snap) {
    const host = $("strategyList");
    if (!host) return;
    const list = snap.strategies || [];
    const active = snap.strategyId;
    host.innerHTML = "";
    list.forEach((s) => {
      const btn = document.createElement("button");
      btn.className = "strategy-chip";
      btn.dataset.id = s.id;
      btn.textContent = s.name;
      if (s.id === active) btn.classList.add("active");
      if (s.enabled === false) btn.classList.add("soon");
      btn.onclick = async () => {
        if (!window.vespera || s.enabled === false) return;
        const res = await window.vespera.setStrategy(s.id);
        if (res && res.state) renderSnap(res.state);
        if (res && res.ok === false && res.reason === "open_bet") {
          const log = $("log");
          const div = document.createElement("div");
          div.className = "log-row";
          div.textContent = t("strategyBlocked");
          log.prepend(div);
        }
      };
      host.appendChild(btn);
    });
  }

  function themeKey(id) {
    return { "glass-dark": "glassDark", "glass-light": "glassLight", "glass-blue": "glassBlue" }[id] || "glassDark";
  }

  function closeMenus() {
    document.querySelectorAll(".v-menu.open").forEach((m) => m.classList.remove("open"));
    state.openMenu = null;
  }

  /** Coin / network mark: bundled SVG, or a letter badge when there is none. */
  function coinMark(icon, label) {
    if (icon) {
      const img = document.createElement("img");
      img.className = "coin";
      img.src = `assets/crypto/${icon}.svg`;
      img.alt = "";
      return img;
    }
    const span = document.createElement("span");
    span.className = "coin coin-letter";
    span.textContent = String(label || "?").charAt(0).toUpperCase();
    return span;
  }

  function fillOpt(node, opt) {
    node.textContent = "";
    if (opt.icon !== undefined) node.appendChild(coinMark(opt.icon, opt.label));
    const label = document.createElement("span");
    label.className = "v-opt-label";
    label.textContent = opt.label;
    node.appendChild(label);
    if (opt.note) {
      const note = document.createElement("span");
      note.className = "v-opt-note";
      note.textContent = opt.note;
      node.appendChild(note);
    }
  }

  function buildSelect(id, options, value, onChange) {
    const wrap = document.createElement("div");
    wrap.className = "v-select";
    wrap.dataset.id = id;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "v-select-btn";
    const current = options.find((o) => o.value === value) || options[0];
    const face = document.createElement("span");
    face.className = "v-face";
    if (current) fillOpt(face, current);
    const chev = document.createElement("span");
    chev.className = "chev";
    chev.textContent = "▾";
    btn.append(face, chev);
    const menu = document.createElement("div");
    menu.className = "v-menu";
    options.forEach((opt) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "v-opt";
      if (opt.icon !== undefined || opt.note) fillOpt(item, opt);
      else item.textContent = opt.label;
      if (opt.tag) {
        const tag = document.createElement("span");
        tag.className = "v-opt-tag";
        tag.textContent = opt.tag;
        item.appendChild(tag);
      }
      if (opt.dim) item.classList.add("dim");
      if (opt.title) item.title = opt.title;
      if (opt.value === value) item.classList.add("on");
      item.onclick = (e) => {
        e.stopPropagation();
        fillOpt(face, opt);
        wrap.dataset.value = opt.value;
        menu.querySelectorAll(".v-opt").forEach((n) => n.classList.remove("on"));
        item.classList.add("on");
        closeMenus();
        if (onChange) onChange(opt.value);
      };
      menu.appendChild(item);
    });
    wrap.dataset.value = current ? current.value : "";
    btn.onclick = (e) => {
      e.stopPropagation();
      const open = menu.classList.contains("open");
      closeMenus();
      if (!open) {
        menu.classList.add("open");
        state.openMenu = wrap;
      }
    };
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    return wrap;
  }

  function helpBtn(hintKey) {
    const tip = String(t(hintKey) || "").replace(/"/g, "&quot;");
    return `<button type="button" class="help" data-tip="${tip}" aria-label="${tip}">?</button>`;
  }

  function hideTip() {
    const el = $("vspTip");
    if (el) el.hidden = true;
  }

  function showTip(btn) {
    const el = $("vspTip");
    if (!el || !btn) return;
    const text = btn.getAttribute("data-tip") || "";
    if (!text) return;
    el.textContent = text;
    el.hidden = false;
    const r = btn.getBoundingClientRect();
    const pad = 10;
    const tw = Math.min(320, window.innerWidth - 24);
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - tw - pad));
    el.style.width = `${tw}px`;
    el.style.left = `${left}px`;
    el.style.top = "0px";
    const h = el.offsetHeight || 48;
    let top = r.top - h - 8;
    if (top < pad) top = r.bottom + 8;
    if (top + h > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - h - pad);
    el.style.top = `${top}px`;
  }

  function confirmPanelDismissal() {
    const kind = state.panelKind;
    if (kind === "settings" && (state.savingPanel || state.setupBusy)) return false;
    const dirty = (kind === "settings" && (setupDraftChanged() || state.telegramDraftDirty || $("panelBody").dataset.groupSaveError === "true")) ||
      (kind === "ai" && (state.aiDirtyFields?.size || $("aiApiKey")?.value));
    return !dirty || window.confirm(t("discardPanelChanges"));
  }

  function closePanel() {
    if (!confirmPanelDismissal()) return false;
    state.telegramDraftDirty = false;
    const returnFocus = state.panelTrigger;
    state.panelTrigger = null;
    clearInterval(state.depositTimer);
    state.depositTimer = 0;
    clearInterval(state.telegramTimer);
    state.telegramTimer = 0;
    clearInterval(state.researchTimer);
    state.researchTimer = 0;
    state.researchRequestId += 1;
    clearInterval(state.aiTimer);
    state.aiTimer = 0;
    state.aiRequestId += 1;
    $("panel").hidden = true;
    state.setupRequestId += 1;
    state.panelKind = null;
    $("panelBody").removeAttribute("data-panel-kind");
    highlightPanel("chart");
    state.panelKey = "";
    $("backdrop").hidden = true;
    const foot = $("panelFoot");
    if (foot) {
      foot.hidden = true;
      foot.innerHTML = "";
    }
    closeMenus();
    hideTip();
    returnFocus?.focus({ preventScroll: true });
    return true;
  }

  function researchError(error) {
    // The Electron bridge wraps thrown codes in an IPC exception. Never expose
    // transport messages (or remote response bodies) to the user.
    const source = String(error?.reason || error?.code || error?.message || "");
    const code = source.match(/\b(?:invalid_research_|duplicate_research_|research_)[a-z_]+\b/)?.[0]
      || source.match(/\b(?:setup_not_found|invalid_starting_balance)\b/)?.[0];
    const key = {
      research_no_data: "researchNoData",
      research_run_limit: "researchRunLimit",
      research_stream_limit: "researchStreamLimit",
      research_owner_inactive: "researchOwnerInactive",
      research_run_not_found: "researchRunMissing",
      research_busy: "researchBusyError",
      research_stream_error: "researchStreamError",
      invalid_research_bar: "researchStreamError",
      invalid_research_bars: "researchStreamError",
      invalid_research_period: "researchPeriodError",
      invalid_research_sample: "researchInvalidSample",
      invalid_research_setups: "researchMaxSetups",
      duplicate_research_setup: "researchDuplicateSetup",
      invalid_starting_balance: "researchInvalidBalance",
      setup_not_found: "researchSetupMissing",
    }[code];
    return t(key || "researchFailed");
  }

  function researchMessage(message, isError = false, outputId = "researchStatusMessage") {
    const output = $(outputId);
    if (!output) return;
    output.textContent = message || "";
    output.classList.toggle("warn", Boolean(isError));
  }

  function researchNumber(value, digits = 2) {
    const number = Number(value);
    return Number.isFinite(number)
      ? new Intl.NumberFormat(state.locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(number)
      : "—";
  }

  function researchModeLabel(mode) {
    if (mode === "backtest") return t("researchModeBacktest");
    if (mode === "paper") return t("paper");
    return esc(mode || "\u2014");
  }

  function researchUsd(value) {
    const number = Number(value);
    return Number.isFinite(number)
      ? new Intl.NumberFormat(state.locale, { style: "currency", currency: "USD" }).format(number)
      : "—";
  }

  function aiActionMessage(reply, fallback = t("aiFailed")) {
    const reason = reply?.lastreason || reply?.reason || reply?.error || reply?.code || reply?.message?.match(/\bai_[a-z0-9_]+\b/)?.[0];
    if (typeof reason !== "string" || !reason) return fallback;
    const localized = t(`aiError_${reason}`);
    return localized === `aiError_${reason}` ? fallback : localized;
  }

  function aiSetMessage(message, isError = false) {
    const output = $("aiStatusMessage");
    if (!output) return;
    output.textContent = message || "";
    output.classList.toggle("warn", Boolean(isError));
  }

  // Tag only the action that is awaiting a request, not the disabled peer controls.
  function markActionBusy(button) {
    button?.setAttribute("aria-busy", "true");
    return () => button?.removeAttribute("aria-busy");
  }

  function aiSetBusy(busy) {
    state.aiBusy = Boolean(busy);
    const unavailable = state.aiBusy || Boolean(state.aiLocalStatus?.busy);
    document.querySelectorAll(".ai-card input, .ai-card select").forEach((control) => {
      control.disabled = unavailable;
    });
    document.querySelectorAll(".ai-actions button").forEach((button) => {
      button.disabled = unavailable || button.dataset.aiUnavailable === "true";
    });
    ["aiSaveButton", "aiLoadModelsButton", "aiRequestButton"].forEach((id) => {
      const button = $(id);
      if (button) button.disabled = unavailable;
    });
    const pullButton = $("aiLocalPullButton");
    if (pullButton) pullButton.disabled = unavailable || executionState()?.mode === "server" || state.aiLocalStatus?.localHardware?.eligible === false;
    const status = $("aiBackendStatus");
    if (status && state.aiLocalStatus?.busy) status.textContent = t("aiBusy");
  }

  function hydrateAiField(id, value, checkbox = false) {
    const control = $(id);
    if (!control || state.aiDirtyFields.has(id)) return;
    if (checkbox) control.checked = value === true;
    else control.value = value;
  }

  function formatAiHardware(info) {
    if (!info) return t("aiLocalPullMissing");
    const gib = 1024 ** 3;
    const formatGiB = (bytes) => Number.isFinite(Number(bytes)) && Number(bytes) >= 0
      ? `${(Number(bytes) / gib).toFixed(1)} GiB` : "—";
    const diskBytes = Number(info.availableDiskBytes);
    const disk = Number.isFinite(diskBytes) && diskBytes >= 1024 ** 4
      ? t("aiDiskAtLeast") : formatGiB(info.availableDiskBytes);
    return `${t("aiRam")}: ${formatGiB(info.memoryBytes)} · ${t("aiDiskReported")}: ${disk} · ${t("aiLocalNotConfirmed")}`;
  }

  function aiAppendField(parent, labelText, valueText, pre = false) {
    const wrapper = document.createElement("div");
    wrapper.className = "ai-detail";
    const label = document.createElement("strong");
    label.textContent = labelText;
    const value = document.createElement(pre ? "pre" : "p");
    value.textContent = valueText || "—";
    wrapper.append(label, value);
    parent.appendChild(wrapper);
  }

  function renderAiRecommendations(recommendations) {
    const host = $("aiRecommendations");
    if (!host) return;
    const rows = Array.isArray(recommendations) ? recommendations : [];
    const key = JSON.stringify(rows);
    if (key === state.aiRecommendationsKey) return;
    state.aiRecommendationsKey = key;
    host.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = t("aiNoRecommendations");
      host.appendChild(empty);
      return;
    }
    rows.forEach((recommendation) => {
      const card = document.createElement("article");
      card.className = "ai-recommendation";
      const heading = document.createElement("div");
      heading.className = "ai-recommendation-heading";
      const title = document.createElement("strong");
      title.textContent = `${t("aiRecommendation")} · ${recommendation.status || "—"}`;
      const time = document.createElement("span");
      const createdAt = recommendation.createdAt ? new Date(recommendation.createdAt) : null;
      time.textContent = createdAt && Number.isFinite(createdAt.getTime()) ? createdAt.toLocaleString(state.locale) : "";
      heading.append(title, time);
      card.appendChild(heading);
      const setupRef = recommendation.setupRef;
      if (setupRef) aiAppendField(card, t("aiBasedOnVersion"), `${setupRef.id} · v${setupRef.version}`);
      aiAppendField(card, t("aiExplanation"), recommendation.explanation);
      const patch = recommendation.patch == null ? "—" : typeof recommendation.patch === "string"
        ? recommendation.patch : JSON.stringify(recommendation.patch, null, 2);
      aiAppendField(card, t("aiPatch"), String(patch).slice(0, 12000), true);
      if (recommendation.error) aiAppendField(card, t("aiStatus"), aiActionMessage({ reason: recommendation.error }));
      const actions = document.createElement("div");
      actions.className = "ai-actions";
      if (recommendation.status === "proposed" && !recommendation.candidateSetup && recommendation.patch) {
        const create = document.createElement("button");
        create.className = "ghost";
        create.type = "button";
        create.textContent = t("aiCreateCandidate");
        create.dataset.aiUnavailable = "false";
        create.disabled = state.aiBusy || Boolean(state.aiLocalStatus?.busy);
        create.addEventListener("click", () => createAiCandidate(recommendation, create));
        actions.appendChild(create);
      }
      if (recommendation.candidateSetup) {
        const backtest = document.createElement("button");
        backtest.className = "ok";
        backtest.type = "button";
        backtest.textContent = t("aiBacktest");
        backtest.dataset.aiUnavailable = "false";
        backtest.disabled = state.aiBusy || Boolean(state.aiLocalStatus?.busy);
        backtest.addEventListener("click", () => backtestAiCandidate(recommendation, backtest));
        actions.appendChild(backtest);
      }
      card.appendChild(actions);
      host.appendChild(card);
    });
  }

  function renderAiStatus(status) {
    state.aiLocalStatus = status || null;
    const backend = $("aiBackendStatus");
    const spend = $("aiSpendStatus");
    const keyInput = $("aiApiKey");
    const hardware = $("aiHardwareStatus");
    const config = status?.config || {};
    if (backend) backend.textContent = status?.busy ? t("aiBusy") : status?.ok === false
      ? aiActionMessage(status, t("aiUnavailable")) : `${t("aiStatus")}: ${config.enabled ? t("aiActive") : t("aiInactive")}`;
    if (spend) spend.textContent = `${t("aiSpent")}: $${Number(status?.spentTodayUsd || 0).toFixed(2)}`;
    if (keyInput) keyInput.placeholder = status?.hasKey ? t("aiKeySaved") : "";
    if (hardware) {
      const info = status?.localHardware;
      const installed = info && [info.daemonAvailable, info.ollamaAvailable, info.installed, info.available].some((value) => value === true);
      hardware.textContent = info ? `${t("aiHardware")}: ${formatAiHardware(info)}` : t("aiLocalPullMissing");
      hardware.classList.toggle("warn", !installed);
    }
    const executionHint = $("aiExecutionHint");
    if (executionHint) executionHint.hidden = executionState()?.mode !== "server";
    renderAiRecommendations(status?.recommendations);
    aiSetBusy(state.aiBusy);
  }

  async function refreshAiStatus(requestId = state.aiRequestId) {
    if (requestId !== state.aiRequestId || $("panelBody")?.dataset.panelKind !== "ai") return;
    if (typeof window.vespera?.aiStatus !== "function") {
      aiSetMessage(t("aiUnavailable"), true);
      return;
    }
    if (state.aiPolling) return;
    state.aiPolling = true;
    try {
      const status = await window.vespera.aiStatus();
      if (requestId !== state.aiRequestId || $("panelBody")?.dataset.panelKind !== "ai") return;
      if (status?.ok === false) aiSetMessage(aiActionMessage(status, t("aiUnavailable")), true);
      renderAiStatus(status);
    } catch {
      if (requestId === state.aiRequestId) aiSetMessage(t("aiUnavailable"), true);
    } finally {
      state.aiPolling = false;
    }
  }

  function populateAiSetups(setups, selectedValue = "") {
    const select = $("aiSetupVersion");
    if (!select) return;
    select.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = t("researchSelectSetup");
    select.appendChild(placeholder);
    (setups || []).forEach((setup) => (setup.versions || []).forEach((version) => {
      const option = document.createElement("option");
      option.value = `${setup.id}\u0000${version.version}`;
      option.textContent = `${version.name || setup.name || t("setupActive")} · v${version.version}`;
      select.appendChild(option);
    }));
    if (selectedValue) select.value = selectedValue;
  }

  function updateAiProviderFields() {
    const local = $("aiProvider")?.value === "local";
    if ($("aiKeyField")) $("aiKeyField").hidden = local;
    if ($("aiLocalFields")) $("aiLocalFields").hidden = !local;
  }

  function resetAiModelOptions() {
    const select = $("aiModelSelect");
    const option = document.createElement("option");
    option.value = "";
    option.textContent = t("aiChooseModel");
    select.replaceChildren(option);
    return select;
  }

  function aiCatalogueSettingsChanged() {
    const saved = state.aiLocalStatus?.config;
    const provider = $("aiProvider").value;
    if (provider !== saved?.provider) return true;
    return provider === "local" && $("aiLocalUrl").value.trim().replace(/\/+$/, "") !== saved.localUrl;
  }

  async function initializeAiPanel() {
    const body = $("panelBody");
    const requestId = ++state.aiRequestId;
    state.aiRecommendationsKey = "";
    state.aiDirtyFields = new Set();
    ["aiProvider", "aiModel", "aiEnabled", "aiDailyBudget", "aiRequestBudget", "aiMaxTokens", "aiTimeout", "aiLocalUrl"].forEach((id) => {
      const control = $(id);
      if (!control) return;
      ["input", "change"].forEach((eventName) => control.addEventListener(eventName, () => state.aiDirtyFields.add(id)));
    });
    $("aiProvider").onchange = () => {
      resetAiModelOptions();
      updateAiProviderFields();
    };
    $("aiLocalUrl").addEventListener("input", () => {
      if ($("aiProvider").value === "local") resetAiModelOptions();
    });
    $("aiModelSelect").onchange = () => {
      if (!$("aiModelSelect").value) return;
      $("aiModel").value = $("aiModelSelect").value;
      state.aiDirtyFields.add("aiModel");
    };
    if (typeof window.vespera?.listSetups === "function") {
      try {
        const library = await window.vespera.listSetups();
        if (requestId !== state.aiRequestId || body.dataset.panelKind !== "ai") return;
        const setups = Array.isArray(library?.setups) ? library.setups : [];
        const active = library?.activeSetup;
        const activeRow = setups.find((setup) => String(setup.id) === String(active?.id));
        const version = activeRow?.versions?.find((item) => String(item.version) === String(active?.version)) || activeRow?.versions?.slice(-1)[0];
        populateAiSetups(setups, version ? `${activeRow.id}\u0000${version.version}` : "");
      } catch {
        populateAiSetups([]);
      }
    } else populateAiSetups([]);
    const statusPromise = typeof window.vespera?.aiStatus === "function" ? window.vespera.aiStatus().catch(() => null) : Promise.resolve(null);
    const status = await statusPromise;
    if (requestId !== state.aiRequestId || body.dataset.panelKind !== "ai") return;
    const config = status?.config || {};
    hydrateAiField("aiProvider", config.provider === "local" ? "local" : "openrouter");
    hydrateAiField("aiModel", config.model || "");
    hydrateAiField("aiEnabled", config.enabled === true, true);
    hydrateAiField("aiDailyBudget", Number.isFinite(Number(config.dailyBudgetUsd)) ? config.dailyBudgetUsd : 1);
    hydrateAiField("aiRequestBudget", Number.isFinite(Number(config.maxRequestUsd)) ? config.maxRequestUsd : 0.25);
    hydrateAiField("aiMaxTokens", Number.isFinite(Number(config.maxTokens)) ? config.maxTokens : 512);
    hydrateAiField("aiTimeout", Number.isFinite(Number(config.timeoutMs)) ? Math.max(1, Math.round(config.timeoutMs / 1000)) : 30);
    hydrateAiField("aiLocalUrl", config.localUrl || "http://127.0.0.1:11434");
    updateAiProviderFields();
    renderAiStatus(status);
    $("aiSaveButton").onclick = async () => {
      if (state.aiBusy) return;
      const dailyBudgetUsd = Number($("aiDailyBudget").value);
      const maxRequestUsd = Number($("aiRequestBudget").value);
      const maxTokens = Number($("aiMaxTokens").value);
      const timeoutSeconds = Number($("aiTimeout").value);
      if (![dailyBudgetUsd, maxRequestUsd].every((value) => Number.isFinite(value) && value >= 0) ||
        !Number.isInteger(maxTokens) || maxTokens < 1 || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
        aiSetMessage(t("aiFailed"), true);
        return;
      }
      const input = {
        provider: $("aiProvider").value,
        model: $("aiModel").value.trim(),
        enabled: $("aiEnabled").checked,
        dailyBudgetUsd,
        maxRequestUsd,
        maxTokens,
        timeoutMs: Math.round(timeoutSeconds * 1000),
        localUrl: $("aiLocalUrl").value.trim() || "http://127.0.0.1:11434",
      };
      const catalogueChanged = aiCatalogueSettingsChanged();
      const key = $("aiApiKey").value;
      if (key) input.key = key;
      aiSetBusy(true);
      const clearBusy = markActionBusy($("aiSaveButton"));
      try {
        if (typeof window.vespera?.aiConfigure !== "function") throw new Error(t("aiUnavailable"));
        const result = await window.vespera.aiConfigure(input);
        if (!result || result.ok === false) { aiSetMessage(aiActionMessage(result), true); return; }
        if (requestId !== state.aiRequestId) return;
        $("aiApiKey").value = "";
        if (catalogueChanged) resetAiModelOptions();
        state.aiDirtyFields.clear();
        if (result.config) hydrateAiField("aiLocalUrl", result.config.localUrl);
        renderAiStatus(result);
        aiSetMessage(aiActionMessage(result, t("aiSettingsSaved")));
        await refreshAiStatus(requestId);
      } catch (error) { aiSetMessage(aiActionMessage(error), true); }
      finally { clearBusy(); aiSetBusy(false); }
    };
    $("aiLoadModelsButton").onclick = async () => {
      if (state.aiBusy) return;
      if (aiCatalogueSettingsChanged()) {
        aiSetMessage(t("aiSaveBeforeModels"), true);
        return;
      }
      aiSetBusy(true);
      const clearBusy = markActionBusy($("aiLoadModelsButton"));
      try {
        if (typeof window.vespera?.aiModels !== "function") throw new Error(t("aiUnavailable"));
        const result = await window.vespera.aiModels();
        if (requestId !== state.aiRequestId || body.dataset.panelKind !== "ai") return;
        const select = resetAiModelOptions();
        if (!result || result.ok === false) { aiSetMessage(aiActionMessage(result), true); return; }
        const currentModel = $("aiModel").value.trim();
        (result.models || []).forEach((model) => {
          const option = document.createElement("option");
          option.value = model.id || model.name || "";
          if (!option.value) return;
          option.textContent = model.id && model.name && model.name !== model.id ? `${model.name} · ${model.id}` : option.value;
          select.appendChild(option);
        });
        if (!result.models?.length) { aiSetMessage(t("aiNoModels"), true); return; }
        select.value = [...select.options].some((option) => option.value === currentModel) ? currentModel : "";
        aiSetMessage("");
      } catch (error) { aiSetMessage(aiActionMessage(error), true); }
      finally { clearBusy(); aiSetBusy(false); }
    };
    $("aiRequestButton").onclick = async () => {
      if (state.aiBusy) return;
      const [id, version] = String($("aiSetupVersion").value || "").split("\u0000");
      if (!id || !version) return aiSetMessage(t("researchSelectSetup"), true);
      aiSetBusy(true);
      const clearBusy = markActionBusy($("aiRequestButton"));
      try {
        if (typeof window.vespera?.aiRecommend !== "function") throw new Error(t("aiUnavailable"));
        const result = await window.vespera.aiRecommend({ id, version: Number(version), locale: state.locale });
        if (!result || result.ok === false) { aiSetMessage(aiActionMessage(result), true); return; }
        aiSetMessage(t("aiRequest"));
        state.aiRecommendationsKey = "";
        await refreshAiStatus(requestId);
      } catch (error) { aiSetMessage(aiActionMessage(error), true); }
      finally { clearBusy(); aiSetBusy(false); }
    };
    $("aiLocalPullButton").onclick = async () => {
      if (state.aiBusy || !window.confirm(t("aiLocalPullConfirm"))) return;
      aiSetBusy(true);
      const clearBusy = markActionBusy($("aiLocalPullButton"));
      try {
        if (typeof window.vespera?.aiLocalPull !== "function") throw new Error(t("aiUnavailable"));
        const result = await window.vespera.aiLocalPull({ model: "qwen2.5:1.5b", confirm: true });
        if (!result || result.ok === false) { aiSetMessage(aiActionMessage(result), true); return; }
        $("aiProvider").value = "local";
        $("aiModel").value = result.model || "qwen2.5:1.5b";
        state.aiDirtyFields.add("aiProvider");
        state.aiDirtyFields.add("aiModel");
        updateAiProviderFields();
        aiSetMessage(aiActionMessage(result, t("aiLocalPull")));
        await refreshAiStatus(requestId);
      } catch (error) { aiSetMessage(aiActionMessage(error), true); }
      finally { clearBusy(); aiSetBusy(false); }
    };
    await refreshAiStatus(requestId);
    if (requestId === state.aiRequestId) state.aiTimer = setInterval(() => refreshAiStatus(requestId), 2000);
  }

  async function createAiCandidate(recommendation, button) {
    if (state.aiBusy || !window.confirm(t("aiCreateConfirm"))) return;
    const name = $("aiCandidateName").value.trim();
    if (!name) return aiSetMessage(t("aiCandidateName"), true);
    aiSetBusy(true);
    const clearBusy = markActionBusy(button);
    try {
      if (typeof window.vespera?.aiCreateSetup !== "function") throw new Error(t("aiUnavailable"));
      const result = await window.vespera.aiCreateSetup({ recommendationId: recommendation.id, name, confirm: true });
      if (!result || result.ok === false) { aiSetMessage(aiActionMessage(result), true); return; }
      aiSetMessage(t("aiCandidateCreated"));
      state.aiRecommendationsKey = "";
      await refreshAiStatus();
    } catch (error) { aiSetMessage(aiActionMessage(error), true); }
    finally { clearBusy(); aiSetBusy(false); }
  }

  async function backtestAiCandidate(recommendation, button) {
    if (state.aiBusy) return;
    const startingBalance = Number($("aiStartingBalance").value);
    if (!Number.isFinite(startingBalance) || startingBalance <= 0) return aiSetMessage(t("researchInvalidBalance"), true);
    aiSetBusy(true);
    const clearBusy = markActionBusy(button);
    try {
      if (typeof window.vespera?.aiBacktest !== "function") throw new Error(t("aiUnavailable"));
      const result = await window.vespera.aiBacktest({ recommendationId: recommendation.id, startingBalance });
      if (!result || result.ok === false) { aiSetMessage(aiActionMessage(result), true); return; }
      aiSetMessage(t("aiBacktestDone"));
      await refreshAiStatus();
    } catch (error) { aiSetMessage(aiActionMessage(error), true); }
    finally { clearBusy(); aiSetBusy(false); }
  }

  function researchSetupsHtml(select) {
    if (!select) return;
    const previous = select.value;
    const rows = state.researchSetups.flatMap((setup) => (setup.versions || []).map((version) => ({ setup, version })));
    select.replaceChildren();
    if (!rows.length) {
      const option = document.createElement("option");
      option.textContent = t("researchNoSetups");
      option.disabled = true;
      select.appendChild(option);
      select.selectedIndex = 0;
      return;
    }
    rows.forEach(({ setup, version }) => {
      const option = document.createElement("option");
      option.value = `${setup.id}\u0000${version.version}`;
      option.textContent = `${version.name || setup.name || t("setupActive")} · v${version.version}`;
      option.selected = previous === option.value;
      select.appendChild(option);
    });
    if (!select.value) select.selectedIndex = 0;
  }

  function renderResearchPaperVersions(container) {
    container.replaceChildren();
    const selected = new Set(state.researchSelectedPaper);
    for (const setup of state.researchSetups) {
      for (const version of setup.versions || []) {
        const label = document.createElement("label");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = `${setup.id}\u0000${version.version}`;
        checkbox.checked = selected.has(checkbox.value);
        label.append(checkbox, document.createTextNode(`${version.name || setup.name || t("setupActive")} · v${version.version}`));
        container.append(label);
      }
    }
    if (!container.childElementCount) container.textContent = t("researchNoSetups");
  }

  function researchStat(run, names) {
    const stats = run?.stats || {};
    for (const name of names) {
      const value = run?.[name] ?? stats[name];
      if (value != null && Number.isFinite(Number(value))) return Number(value);
    }
    return null;
  }

  function researchMetric(run, metric) {
    if (metric === "netPnl") return researchStat(run, ["netPnl", "netPnL", "pnl", "profit"]);
    if (metric === "drawdown") return researchStat(run, ["maxDrawdown", "drawdown", "maxDrawdownPct"]);
    if (metric === "fees") return researchStat(run, ["fees", "totalFees"]);
    if (metric === "winRate") return researchStat(run, ["winRate"]);
    if (metric === "trades") {
      const trades = run?.trades ?? run?.stats?.trades ?? run?.stats?.tradeCount ?? run?.stats?.count;
      return Array.isArray(trades) ? trades.length : Number.isFinite(Number(trades)) ? Number(trades) : null;
    }
    return null;
  }

  function renderResearchRuns() {
    renderResearchJournal();
    const host = $("researchRuns");
    if (!host) return;
    const runs = [...state.researchRuns].sort((a, b) => {
      const left = researchMetric(a, state.researchSort);
      const right = researchMetric(b, state.researchSort);
      if (left == null && right == null) return String(a.name || a.id).localeCompare(String(b.name || b.id));
      if (left == null) return 1;
      if (right == null) return -1;
      return (left - right) * (state.researchSortDirection === "asc" ? 1 : -1);
    });
    if (!runs.length) {
      host.innerHTML = `<p class="hint">${t("researchNoRuns")}</p>`;
      return;
    }
    const sort = (key, label) => `<button type="button" class="research-sort" data-research-sort="${key}" aria-label="${t("researchSortBy")} ${label}">${label}${state.researchSort === key ? (state.researchSortDirection === "asc" ? " ↑" : " ↓") : ""}</button>`;
    const rows = runs.map((run) => {
      const stats = run.stats || {};
      const openBet = run.openBet && typeof run.openBet === "object" ? researchUsd(run.openBet.amount ?? run.openBet.stake ?? run.openBet.sizeUsd) : run.openBet ? t("researchOpen") : t("researchNone");
      const trades = researchMetric(run, "trades");
      const pnl = researchMetric(run, "netPnl");
      const drawdown = researchMetric(run, "drawdown");
      const fees = researchMetric(run, "fees");
      const winRate = researchMetric(run, "winRate");
      const versionNumber = run.version ?? run.setup?.version;
      const version = versionNumber == null ? "—" : `v${versionNumber}`;
      const period = run.period && typeof run.period === "object" ? `${run.period.bars ?? 0} ${t("researchSamples")}${run.period.fromTs != null ? ` · ${new Date(run.period.fromTs).toLocaleDateString(state.locale, { timeZone: "UTC" })}` : ""}${run.period.toTs != null ? ` – ${new Date(run.period.toTs).toLocaleDateString(state.locale, { timeZone: "UTC" })}` : ""}` : "—";
      const hash = run.datasetHash ? `<span class="research-hash" title="${esc(run.datasetHash)}">${esc(String(run.datasetHash))}</span>` : "—";
      const status = run.running || run.status === "running" ? t("researchRunning")
        : run.status === "error" ? esc(researchError({ code: run.error }))
          : run.status === "stopped" ? t("researchStoppedStatus")
            : run.status === "complete" || !run.status ? t("researchComplete") : esc(run.status);
      const approximate = run.approximate ? `<span class="research-approx-badge">${t("researchApproximate")}</span>` : "";
      const pnlClass = pnl == null ? "" : pnl < 0 ? "neg" : "pos";
      const ddValue = drawdown == null ? "—" : `${researchNumber(drawdown)}${stats.maxDrawdownPct === drawdown ? "%" : ""}`;
      const stop = run.mode === "paper" && (run.running || run.status === "running")
        ? `<button class="ghost research-stop" type="button" data-research-stop="${esc(run.id)}">${t("stop")}</button>` : "";
      return `<tr${["paper", "backtest"].includes(run.mode) ? ` class="research-run-${run.mode}"` : ""}>
        <td><strong>${esc(run.name || run.setup?.name || run.id || "—")}</strong><small>${["paper", "backtest"].includes(run.mode) ? `<span class="research-journal-mode ${run.mode}">${researchModeLabel(run.mode)}</span>` : researchModeLabel(run.mode)} · ${version} · ${status}</small>${approximate}<small>${t("researchBalance")}: ${researchUsd(run.balance)} · ${t("researchOpenBet")}: ${esc(openBet)}</small><small>${t("researchPeriodSample")}: ${esc(period)}</small><small>${t("researchDataset")}: ${hash}</small></td>
        <td class="${pnlClass}">${pnl == null ? "—" : researchUsd(pnl)}</td>
        <td>${ddValue}</td><td>${fees == null ? "—" : researchUsd(fees)}</td><td>${trades == null ? "—" : researchNumber(trades, 0)}</td><td>${winRate == null ? "—" : `${researchNumber(winRate * 100)}%`}</td><td>${stop}</td>
      </tr>`;
    }).join("");
    host.innerHTML = `<div class="research-table-wrap"><table class="research-table"><thead><tr><th>${t("researchRun")}</th><th>${sort("netPnl", t("researchNetPnl"))}</th><th>${sort("drawdown", t("researchDrawdown"))}</th><th>${sort("fees", t("researchFees"))}</th><th>${sort("trades", t("researchTrades"))}</th><th>${sort("winRate", t("researchWinRate"))}</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
    host.querySelectorAll("[data-research-sort]").forEach((button) => {
      button.onclick = () => {
        const key = button.dataset.researchSort;
        if (state.researchSort === key) state.researchSortDirection = state.researchSortDirection === "asc" ? "desc" : "asc";
        else { state.researchSort = key; state.researchSortDirection = "desc"; }
        renderResearchRuns();
      };
    });
    host.querySelectorAll("[data-research-stop]").forEach((button) => {
      button.onclick = async () => {
        if (typeof window.vespera?.stopPaperRun !== "function") return researchMessage(t("researchUnavailable"), true);
        button.disabled = true;
        try {
          const result = await window.vespera.stopPaperRun({ id: button.dataset.researchStop });
          if (result?.ok === false) throw result;
          researchMessage(t("researchStopped"));
          await refreshResearchStatus();
        } catch (error) { researchMessage(researchError(error), true); }
        finally { button.disabled = false; }
      };
    });
  }

  function renderResearchJournal() {
    const host = $("researchJournal");
    if (!host) return;
    const runs = state.researchRuns.filter((run) => ["paper", "backtest"].includes(run.mode));
    const run = runs.find((item) => item.id === state.researchJournalRun) || runs.at(-1);
    if (state.researchJournalRun !== run?.id) state.researchJournalPage = 0;
    state.researchJournalRun = run?.id;
    const label = (item) => `${researchModeLabel(item.mode)} · ${item.setup?.name ?? item.name ?? "—"} · v${item.setup?.version ?? "—"} · ${item.id.slice(0, 8)}`;
    const time = (value) => Number.isFinite(value) && Number.isFinite(new Date(value).getTime())
      ? `<time datetime="${new Date(value).toISOString()}">${new Date(value).toISOString().slice(0, 19).replace("T", " ")}</time>` : "—";
    const usd = (value) => value == null || value === "" ? "—" : researchUsd(value);
    const direction = (value) => {
      const key = String(value || "").toLowerCase();
      return key === "up" ? t("researchJournalUp") : key === "down" ? t("researchJournalDown") : "—";
    };
    let content = `<p class="hint">${t("researchNoRuns")}</p>`;
    if (run) {
      const trades = [ ...(Array.isArray(run.trades) ? run.trades : []), ...(run.openBet ? [run.openBet] : []) ];
      trades.sort((a, b) => (a.placedAt ?? a.settledAt ?? a.ts ?? Infinity) - (b.placedAt ?? b.settledAt ?? b.ts ?? Infinity));
      const pageSize = 25;
      const pageCount = Math.max(1, Math.ceil(trades.length / pageSize));
      const page = Math.min(state.researchJournalPage ?? 0, pageCount - 1);
      state.researchJournalPage = page;
      const rows = trades.slice(page * pageSize, (page + 1) * pageSize).map((trade) => {
        const result = { open: t("researchJournalPending"), win: t("researchJournalWin"), loss: t("researchJournalLoss") }[trade.status];
        return `<tr><td>${time(trade.placedAt)}</td><td>${direction(trade.side)}</td><td>${usd(trade.sizeUsd)}</td><td>${usd(trade.feeUsd)}</td><td>${time(trade.settledAt ?? trade.ts)}</td><td>${esc(result ?? "—")}${trade.outcome ? `<small>${t("researchJournalMarketSide")}: ${direction(trade.outcome)}</small>` : ""}</td><td>${usd(trade.pnl)}</td></tr>`;
      }).join("");
      content = `<label class="research-journal-picker">${t("researchJournalChoose")}<select id="researchJournalRun">${[...runs].reverse().map((item) => `<option value="${esc(item.id)}"${item.id === run.id ? " selected" : ""}>${esc(label(item))}</option>`).join("")}</select></label>
        <div class="research-journal-identity"><span class="research-journal-mode ${run.mode}">${researchModeLabel(run.mode)}</span><strong>${esc(run.setup?.name ?? run.name ?? "—")} · v${esc(run.setup?.version ?? "—")}</strong><code>${esc(run.id)}</code></div>
        <p class="hint">${t("researchJournalModel")}</p>
        ${rows ? `<div class="research-table-wrap"><table class="research-table research-journal-table"><thead><tr>${["Entry", "Side", "Stake", "Fee", "Settlement", "Outcome", "Net"].map((key) => `<th scope="col">${t(`researchJournal${key}`)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="hint">${t(Array.isArray(run.trades) ? "researchJournalEmpty" : "researchJournalUnavailable")}</p>`}
        ${pageCount > 1 ? `<nav class="research-journal-pages" aria-label="${t("researchJournalTitle")}"><button type="button" class="ghost" data-journal-step="-1"${page === 0 ? " disabled" : ""}>${t("researchJournalPrevious")}</button><span>${page + 1} / ${pageCount}</span><button type="button" class="ghost" data-journal-step="1"${page === pageCount - 1 ? " disabled" : ""}>${t("researchJournalNext")}</button></nav>` : ""}`;
    }
    if (host.renderedMarkup === content) return;
    const focused = host.contains(document.activeElement) ? document.activeElement : null;
    host.innerHTML = content;
    host.renderedMarkup = content;
    const select = $("researchJournalRun");
    if (select) select.onchange = () => {
      state.researchJournalRun = select.value;
      state.researchJournalPage = 0;
      renderResearchJournal();
    };
    host.querySelectorAll("[data-journal-step]").forEach((button) => {
      button.onclick = () => {
        state.researchJournalPage += Number(button.dataset.journalStep);
        renderResearchJournal();
      };
    });
    if (focused) {
      const direction = Number(focused.dataset.journalStep);
      const nextFocus = focused.id === "researchJournalRun" ? select
        : host.querySelector(`[data-journal-step="${direction}"]:not(:disabled)`) || host.querySelector("[data-journal-step]:not(:disabled)") || select;
      nextFocus?.focus({ preventScroll: true });
    }
  }

  function renderResearchReport() {
    const host = $("researchReport");
    if (!host) return;
    const value = state.researchReport?.report ?? state.researchReport;
    const runs = Array.isArray(value?.runs) ? value.runs : null;
    if (!value || (runs && !runs.length) || (Array.isArray(value) && !value.length) || (typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length)) {
      host.innerHTML = `<p class="hint">${t("researchNoReport")}</p>`;
      return;
    }
    if (runs) {
      host.innerHTML = `<div class="research-table-wrap"><table class="research-table research-report-table"><thead><tr><th>${t("researchRun")}</th><th>${t("researchTrades")}</th><th>${t("researchWinRate")}</th><th>${t("researchNetPnl")}</th><th>${t("researchFees")}</th><th>${t("researchDrawdown")}</th></tr></thead><tbody>${runs.map((run) => {
        const stats = run.stats || {};
        const pnl = Number(stats.pnl);
        const version = Number(run.setup?.version ?? run.setupVersion ?? state.researchRuns.find((item) => item.id === run.id)?.setup?.version);
        const modeAndVersion = `${researchModeLabel(run.mode)}${Number.isInteger(version) && version > 0 ? ` · v${version}` : ""}`;
        return `<tr><td>${esc(run.name || run.id)}<small>${modeAndVersion}</small></td><td>${esc(stats.count ?? 0)}</td><td>${stats.winRate == null ? "—" : `${researchNumber(Number(stats.winRate) * 100)}%`}</td><td class="${pnl < 0 ? "neg" : "pos"}">${Number.isFinite(pnl) ? researchUsd(pnl) : "—"}</td><td>${researchUsd(stats.fees)}</td><td>${researchUsd(stats.maxDrawdown)}</td></tr>`;
      }).join("")}</tbody></table></div>`;
      return;
    }
    const rows = Array.isArray(value) ? value : typeof value === "object" ? Object.entries(value).map(([key, item]) => ({ label: key, value: item })) : [{ label: t("researchReportsTitle"), value }];
    host.innerHTML = `<div class="research-report-grid">${rows.map((row, index) => {
      if (row && typeof row === "object") {
        const entries = Object.entries(row);
        return `<article>${entries.map(([key, item]) => `<span>${esc(key)}</span><strong>${esc(typeof item === "object" && item !== null ? JSON.stringify(item) : item)}</strong>`).join("")}</article>`;
      }
      return `<article><span>${index + 1}</span><strong>${esc(row)}</strong></article>`;
    }).join("")}</div>`;
  }

  async function refreshResearchStatus() {
    if ($("panel")?.hidden || $("panelBody")?.dataset.panelKind !== "research") return;
    if (state.researchPolling) return;
    state.researchPolling = true;
    const requestId = state.researchRequestId;
    if (typeof window.vespera?.researchStatus !== "function") {
      researchMessage(t("researchUnavailable"), true);
      state.researchRuns = [];
      renderResearchRuns();
      state.researchPolling = false;
      return;
    }
    try {
      const result = await window.vespera.researchStatus();
      if (requestId !== state.researchRequestId || $("panelBody")?.dataset.panelKind !== "research") return;
      if (!result || result.ok === false) throw result || new Error(t("researchFailed"));
      state.researchRuns = Array.isArray(result.runs) ? result.runs : [];
      if (!state.researchPeriodInitialized && ["day", "week", "month"].includes(result.reportPeriod)) {
        state.researchPeriod = result.reportPeriod;
        state.researchPeriodInitialized = true;
        if ($("researchPeriod")) $("researchPeriod").value = state.researchPeriod;
      }
      const streams = Array.isArray(result.streams) ? result.streams.length : Number(result.streams) || 0;
      const streamEl = $("researchStreams");
      if (streamEl) streamEl.textContent = t("researchStreams").replace("{count}", String(streams));
      renderResearchRuns();
    } catch (error) {
      if (requestId === state.researchRequestId) researchMessage(researchError(error), true);
    } finally { state.researchPolling = false; }
  }

  async function refreshResearchReport(period = state.researchPeriod, { background = false } = {}) {
    const requestId = ++state.researchReportRequestId;
    const host = $("researchReport");
    if (host && !background) host.innerHTML = `<p class="hint">${t("researchLoading")}</p>`;
    if (typeof window.vespera?.researchReport !== "function") {
      state.researchReport = null;
      renderResearchReport();
      return;
    }
    try {
      const result = await window.vespera.researchReport({ period });
      if (requestId !== state.researchReportRequestId || $("panelBody")?.dataset.panelKind !== "research") return;
      if (result?.ok === false) throw result;
      state.researchReport = result;
      renderResearchReport();
    } catch (error) {
      if (requestId !== state.researchReportRequestId || $("panelBody")?.dataset.panelKind !== "research") return;
      state.researchReport = null;
      renderResearchReport();
      researchMessage(researchError(error), true);
    }
  }

  async function initializeResearchPanel() {
    const body = $("panelBody");
    body.dataset.panelKind = "research";
    const requestId = ++state.researchRequestId;
    const backtestSelect = $("researchBacktestSetup");
    const paperSelect = $("researchPaperSetups");
    const isCurrent = () => requestId === state.researchRequestId && state.panelKind === "research";
    const selectedPaper = () => [...paperSelect.querySelectorAll("input:checked")].map((input) => input.value);
    const updateSelection = () => {
      state.researchSelectedPaper = selectedPaper();
      $("researchSelectionCount").textContent = t(state.researchSelectedPaper.length ? "researchSelectedCount" : "researchSelectedZero")
        .replace("{count}", String(state.researchSelectedPaper.length));
    };
    const actionButton = (id, busy) => {
      const button = $(id);
      if (button) button.disabled = Boolean(busy);
    };
    const readLibrary = async () => {
      if (typeof window.vespera?.listSetups !== "function") throw new Error(t("researchUnavailable"));
      const library = await window.vespera.listSetups();
      if (!library || library.ok === false) throw new Error(library?.message || library?.reason || t("researchFailed"));
      if (!isCurrent()) return;
      state.researchSetups = Array.isArray(library.setups) ? library.setups : [];
      researchSetupsHtml(backtestSelect);
      renderResearchPaperVersions(paperSelect);
    };
    try { await readLibrary(); }
    catch (error) {
      if (!isCurrent()) return;
      state.researchSetups = [];
      researchSetupsHtml(backtestSelect);
      renderResearchPaperVersions(paperSelect);
      researchMessage(error.message || t("researchUnavailable"), true);
    }
    if (!isCurrent()) return;

    const backtestMessage = (message, error) => researchMessage(message, error, "researchBacktestMessage");
    const paperMessage = (message, error) => researchMessage(message, error, "researchPaperMessage");
    paperSelect.onchange = (event) => {
      if (selectedPaper().length > 10) {
        event.target.checked = false;
        paperMessage(t("researchMaxSetups"), true);
      } else {
        if ($("researchPaperMessage").classList.contains("warn")) paperMessage("");
      }
      updateSelection();
    };
    updateSelection();
    $("researchBacktestButton").onclick = async () => {
      if (state.researchBusy) return;
      const [id, version] = String(backtestSelect.value || "").split("\u0000");
      const startingBalance = Number($("researchStartingBalance").value);
      const sampleSize = Number($("researchSampleSize").value);
      const from = $("researchFrom").value;
      const to = $("researchTo").value;
      if (!id || !version) return backtestMessage(t("researchSelectSetup"), true);
      if (!Number.isFinite(startingBalance) || startingBalance <= 0) return backtestMessage(t("researchInvalidBalance"), true);
      if (!Number.isInteger(sampleSize) || sampleSize < 1 || sampleSize > 5000) return backtestMessage(t("researchInvalidSample"), true);
      if (from && to && from > to) return backtestMessage(t("researchInvalidDates"), true);
      if (typeof window.vespera?.runBacktest !== "function") return backtestMessage(t("researchUnavailable"), true);
      state.researchBusy = "backtest"; actionButton("researchBacktestButton", true); actionButton("researchPaperButton", true);
      const clearBusy = markActionBusy($("researchBacktestButton"));
      backtestMessage(t("researchBacktestWorking"));
      try {
        const result = await window.vespera.runBacktest({
          id, version: Number(version), startingBalance, sampleSize,
          fromTs: from ? Date.parse(`${from}T00:00:00.000Z`) : undefined,
          toTs: to ? Date.parse(`${to}T00:00:00.000Z`) + 86_400_000 : undefined,
        });
        if (!result || result.ok === false) throw result || new Error(t("researchFailed"));
        if (!isCurrent()) return;
        backtestMessage(t(["complete", "completed"].includes(result.run?.status) ? "researchBacktestComplete" : "researchBacktestStarted"));
        await refreshResearchStatus();
      } catch (error) { if (isCurrent()) backtestMessage(researchError(error), true); }
      finally { clearBusy(); state.researchBusy = ""; actionButton("researchBacktestButton", false); actionButton("researchPaperButton", false); }
    };
    $("researchPaperButton").onclick = async () => {
      if (state.researchBusy) return;
      const selected = selectedPaper();
      const startingBalance = Number($("researchStartingBalance").value);
      if (!selected.length) return paperMessage(t("researchSelectSetup"), true);
      if (!Number.isFinite(startingBalance) || startingBalance <= 0) return paperMessage(t("researchInvalidBalance"), true);
      if (typeof window.vespera?.startPaperRuns !== "function") return paperMessage(t("researchUnavailable"), true);
      const setups = selected.map((value) => { const [id, version] = value.split("\u0000"); return { id, version: Number(version) }; });
      state.researchBusy = "paper"; actionButton("researchPaperButton", true); actionButton("researchBacktestButton", true);
      const clearBusy = markActionBusy($("researchPaperButton"));
      paperMessage(t("researchPaperWorking"));
      try {
        const result = await window.vespera.startPaperRuns({ setups, startingBalance });
        if (!result || result.ok === false) throw result || new Error(t("researchFailed"));
        if (!isCurrent()) return;
        paperMessage(t("researchPaperStarted"));
        await refreshResearchStatus();
      } catch (error) { if (isCurrent()) paperMessage(researchError(error), true); }
      finally { clearBusy(); state.researchBusy = ""; actionButton("researchPaperButton", false); actionButton("researchBacktestButton", false); }
    };
    $("researchPeriod").value = state.researchPeriod;
    $("researchPeriod").onchange = () => {
      state.researchPeriod = ["day", "week", "month"].includes($("researchPeriod").value) ? $("researchPeriod").value : "day";
      refreshResearchReport(state.researchPeriod);
    };
    $("researchExportButton").onclick = async () => {
      if (typeof window.vespera?.exportResearch !== "function") return researchMessage(t("researchUnavailable"), true);
      const clearBusy = markActionBusy($("researchExportButton"));
      actionButton("researchExportButton", true);
      try {
        const result = await window.vespera.exportResearch({ period: state.researchPeriod });
        if (result?.reason === "cancelled") return researchMessage(t("researchExportCancelled"));
        if (!result || result.ok === false) throw result || new Error(t("researchFailed"));
        researchMessage(result.count === 0 ? t("researchExportEmpty") : t("researchExported"));
      } catch (error) { researchMessage(researchError(error), true); }
      finally { clearBusy(); actionButton("researchExportButton", false); }
    };
    await refreshResearchStatus();
    await refreshResearchReport(state.researchPeriod);
    if (requestId === state.researchRequestId && body.dataset.panelKind === "research") {
      // Periodic reports depend on settled trades as well as the UTC reporting window.
      const reportKey = () => JSON.stringify([
        new Date().toISOString().slice(0, 10),
        state.researchRuns.map((run) => [run.id, researchMetric(run, "trades")]),
      ]);
      let lastReportKey = reportKey();
      state.researchTimer = setInterval(async () => {
        await refreshResearchStatus();
        if (requestId !== state.researchRequestId || body.dataset.panelKind !== "research") return;
        const nextReportKey = reportKey();
        if (nextReportKey !== lastReportKey) {
          lastReportKey = nextReportKey;
          await refreshResearchReport(state.researchPeriod, { background: true });
        }
      }, 2000);
    }
  }

  function saveSettingsSerial(patch) {
    const run = state.settingsSaveQueue.catch(() => {}).then(() => {
      if (executionUnavailable()) {
        const error = new Error(t("executionOfflineHint"));
        error.code = executionState()?.error || "remote_unavailable";
        throw error;
      }
      if (!window.vespera) return null;
      return window.vespera.saveSettings(patch).then(applySettingsReply);
    });
    state.settingsSaveQueue = run.catch(() => {});
    return run;
  }

  function settingError(message, field) {
    const box = $("settingsError");
    if (!box) return;
    box.textContent = message;
    box.hidden = false;
    if (field) {
      const input = $(({ baseUsd: "base", maxSteps: "steps", maxSeriesLossUsd: "maxSeriesLoss" })[field] || field);
      if (input) {
        input.setAttribute("aria-invalid", "true");
        input.focus();
      }
    }
  }

  function clearSettingError() {
    const box = $("settingsError");
    if (box) {
      box.textContent = "";
      box.hidden = true;
    }
    $("panelBody")?.querySelectorAll('[aria-invalid="true"]').forEach((el) => el.removeAttribute("aria-invalid"));
  }

  function localizedSettingsError(err) {
    if (err && err.code === "settings_locked") return t("settingsLocked");
    if (err && err.code === "budget_exceeded") return t("reason_budget_exceeded");
    if (err && err.code === "invalid_settings") {
      const field = err.field || "";
      const key = `invalid_${field}`;
      return t(key) !== key ? t(key) : `${t("invalidSettings")}${field ? ` ${field}` : ""}`;
    }
    return `${t("settingsSaveFailed")}${err && err.message ? `: ${err.message}` : ""}`;
  }

  function applySettingsReply(reply) {
    if (reply && reply.ok === false) {
      if (reply.state && reply.state.settings) {
        state.snapshot = reply.state;
        renderSnap(reply.state);
      }
      const error = new Error(reply.message || reply.reason || "Settings save failed");
      error.code = reply.reason;
      error.field = reply.field;
      throw error;
    }
    return reply;
  }

  function canStartNewSeries(snap) {
    return Boolean(
      snap && !snap.running && Number(snap.risk?.consecutiveLosses) > 0 &&
      !snap.orderPending && !snap.testPositionActive && !snap.liveBet && !snap.paper?.openBet
    );
  }

  function updateSettingsLockUi(snap) {
    if (snap?.settings?.sizingMode === "fixed" && $("base")?.disabled && $("steps")?.disabled) {
      $("base").value = snap.settings.baseUsd;
      $("steps").value = snap.settings.maxSteps;
    }
    const notice = $("settingsLockNotice");
    if (notice) {
      notice.hidden = !snap?.settingsLocked;
      const reason = snap?.settingsLockReason;
      notice.textContent = reason
        ? (t(`settingsLock_${reason}`) !== `settingsLock_${reason}` ? t(`settingsLock_${reason}`) : String(reason))
        : t("settingsLocked");
    }
    const button = $("newSeries");
    if (button) button.hidden = !canStartNewSeries(snap) || $("panelBody")?.querySelector("[data-settings-tab].on")?.dataset.settingsTab !== "stakes";
    const blocked = executionUnavailable();
    if (typeof document !== "undefined") {
      document.querySelectorAll("#panelBody input, #panelBody textarea, #panelBody select, #panelBody button, #panelFoot button").forEach((el) => {
        if (el.closest("#executionSection") || el.matches("[data-settings-tab], #settingsDone")) return;
        if (blocked) {
          if (el.dataset.executionDisabled == null) el.dataset.executionDisabled = String(el.disabled);
          el.disabled = true;
        } else if (el.dataset.executionDisabled != null) {
          el.disabled = el.dataset.executionDisabled === "true";
          delete el.dataset.executionDisabled;
        }
      });
    }
  }

  async function flushQueuedSettings() {
    clearTimeout(state.saveTimer);
    state.saveTimer = 0;
    const queued = state.queuedSettingsPatch;
    state.queuedSettingsPatch = {};
    if (!Object.keys(queued).length) return state.settingsSaveQueue;
    try {
      const current = state.snapshot?.settings || {};
      const normalized = window.VesperaSettings.normalizeSettings(queued, current, { strict: true });
      const snap = await saveSettingsSerial(normalized);
      if (!snap || !snap.settings) return snap;
      state.snapshot = snap;
      updateSettingsLockUi(snap);
      if (window.VesperaChart?.setRefreshMs) window.VesperaChart.setRefreshMs(snap.settings.refreshMs);
      if (queued.minCrossTicks != null || queued.minOpeningAtr != null || queued.confirmCount != null || queued.fullBodyOnS != null || queued.fastPeriod != null || queued.slowPeriod != null || queued.maType != null) {
        renderSnap(snap);
      }
      const panel = $("panelBody");
      if (panel && !$("panel").hidden) state.paintPlan?.(snap);
      return snap;
    } catch (err) {
      if (!$("panel").hidden) settingError(localizedSettingsError(err), err && err.field);
      throw err;
    }
  }

  function setupReasonText(reason, fallbackKey = "setupFailed") {
    if (!reason) return t(fallbackKey);
    const code = typeof reason === "string" ? reason : reason.code || reason.reason;
    const key = `setupError_${code || ""}`;
    return code && t(key) !== key ? t(key) : `${t(fallbackKey)}${code ? `: ${code}` : ""}`;
  }

  function setupSelectedVersion() {
    const setup = state.setupLibrary?.setups?.find((item) => String(item.id) === state.selectedSetupId);
    const version = setup?.versions?.find((item) => String(item.version) === state.selectedSetupVersionId);
    return setup && version ? { setup, version } : null;
  }

  function activeSetupForUi() {
    if (state.snapshot && Object.hasOwn(state.snapshot, "activeSetup")) return state.snapshot.activeSetup;
    return state.setupLibrary?.activeSetup || null;
  }

  function renderActiveSetupLabel() {
    const label = $("setupActiveLabel");
    if (!label) return;
    const active = activeSetupForUi();
    label.textContent = active
      ? `${t("setupActive")}: ${active.name || ""} · v${active.version}${active.modified ? ` · ${t("setupModified")}` : ""}`
      : t("setupModified");
  }

  function renderSetupTimeframeMeta() {
    const meta = $("setupTimeframeMeta");
    if (!meta) return;
    const selected = setupSelectedVersion();
    const settings = selected?.version.settings || state.snapshot?.settings || {};
    const signalTimeframe = selected?.version.signalTimeframe || settings.timeframe || "—";
    const marketTimeframe = selected?.version.marketTimeframe || settings.marketTimeframe || "—";
    const details = [
      `${t("setupSignalTimeframe")}: ${signalTimeframe}`,
      `${t("setupMarketTimeframe")}: ${marketTimeframe}`,
    ];
    if (signalTimeframe !== "—" && signalTimeframe === marketTimeframe) details.push(t("setupSameTimeframe"));
    const snap = state.snapshot;
    if (snap?.mode === "auto" && ["1h", "4h"].includes(signalTimeframe)) {
      const setupSymbol = settings.symbol;
      const currentSymbol = snap.settings?.symbol;
      const pair = snap.symbols?.find((symbol) => symbol.id === setupSymbol)?.label || setupSymbol || "";
      const supported = Array.isArray(snap.polymarketTimeframes) && setupSymbol && setupSymbol === currentSymbol
        ? snap.polymarketTimeframes
        : null;
      if (supported) {
        const key = supported.includes(signalTimeframe) ? "setupAutoPairSupported" : "setupAutoPairUnsupported";
        details.push(t(key).replace("{pair}", pair).replace("{timeframes}", supported.join(", ")).replace("{timeframe}", signalTimeframe));
      } else {
        details.push(t("setupAutoPairOnly"));
      }
    }
    meta.textContent = details.join(" · ");
  }

  function setupDraftChanged() {
    const editor = $("setupEditor");
    return Boolean(editor && !editor.hidden && [...editor.querySelectorAll("input, select")]
      .some((field) => field.value !== field.dataset.initialValue));
  }

  function confirmCloseSetupEditor() {
    return !state.setupBusy && (!setupDraftChanged() || window.confirm(t("discardPanelChanges")));
  }

  function closeSetupEditor() {
    state.setupDraft = null;
    const editor = $("setupEditor");
    if (editor) editor.hidden = true;
    const button = $("setupEditButton");
    if (button) button.classList.remove("on");
  }

  /**
   * Opens the selected version as a draft. Nothing is applied to the engine: this
   * exists so a variant can be prepared while the session keeps trading.
   */
  function openSetupEditor() {
    // Fields the library editor exposes: the numbers that decide trades. Everything else
    // in a version (fixedStakes, notifications, dryRun) is carried over untouched.
    const SETUP_EDIT_FIELDS = [
    { key: "baseUsd", label: "base", kind: "number" },
    { key: "maxSteps", label: "maxSteps", kind: "number" },
    { key: "sizingMode", label: "sizing", kind: "select", options: [["double", "sizingDouble"], ["fixed", "sizingFixed"], ["recover", "sizingRecover"]] },
    { key: "fastPeriod", label: "fastPeriod", kind: "number" },
    { key: "slowPeriod", label: "slowPeriod", kind: "number" },
    { key: "maType", label: "maType", kind: "select", options: [["SMA", "SMA"], ["EMA", "EMA"]] },
    { key: "confirmCount", label: "confirmCount", kind: "number" },
    { key: "minCrossTicks", label: "minCross", kind: "number" },
    { key: "minOpeningAtr", label: "minOpening", kind: "number" },
    { key: "maxEntryPrice", label: "maxEntryPrice", kind: "number" },
    { key: "maxStakeUsd", label: "maxStake", kind: "number" },
    { key: "maxSeriesLossUsd", label: "maxSeriesLoss", kind: "number" },
    { key: "dailyLossLimitUsd", label: "dailyLimit", kind: "number" },
    { key: "entryStyle", label: "entryStyle", kind: "select", options: [["market", "entryStyleMarket"], ["limit", "entryStyleLimit"]] },
    { key: "holdSeconds", label: "holdSeconds", kind: "number" },
    { key: "timeframe", label: "timeframe", kind: "select", options: null },
  ];
    const selected = setupSelectedVersion();
    if (!selected) return;
    const draft = structuredClone(selected.version.settings || {});
    const timeframes = Array.isArray(state.snapshot?.timeframes) && state.snapshot.timeframes.length
      ? state.snapshot.timeframes
      : ["1m", "5m", "15m", "1h", "4h", "1d"];
    const host = $("setupEditorFields");
    host.replaceChildren();
    SETUP_EDIT_FIELDS.forEach((field) => {
      const limits = (window.VesperaSettings?.LIMITS || {})[field.key];
      const wrap = document.createElement("label");
      wrap.className = "field";
      const caption = document.createElement("span");
      caption.className = "field-label";
      caption.textContent = t(field.label);
      wrap.appendChild(caption);
      let input;
      if (field.kind === "select") {
        input = document.createElement("select");
        const options = field.options || timeframes.map((tf) => [tf, tf]);
        options.forEach(([value, label]) => {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = label === value ? value : t(label);
          input.appendChild(option);
        });
        input.value = String(draft[field.key] ?? options[0][0]);
      } else {
        input = document.createElement("input");
        input.type = "number";
        if (limits) {
          input.min = String(limits.min);
          input.max = String(limits.max);
          input.step = String(limits.step);
        }
        input.value = String(draft[field.key] ?? (limits ? limits.default : ""));
      }
      input.dataset.setupField = field.key;
      input.dataset.initialValue = input.value;
      const sync = () => {
        draft[field.key] = field.kind === "number" ? Number(input.value) : input.value;
      };
      input.oninput = sync;
      input.onchange = sync;
      wrap.appendChild(input);
      host.appendChild(wrap);
    });
    state.setupDraft = draft;
    setSetupStatus("");
    $("setupEditor").hidden = false;
    $("setupEditButton").classList.add("on");
    host.querySelector("input, select")?.focus();
  }

  async function saveSetupDraft() {
    const selected = setupSelectedVersion();
    if (!selected || !state.setupDraft) return;
    const nameInput = $("setupNameInput");
    const name = String(nameInput?.value || selected.version.name || selected.setup.name || "").trim();
    if (state.setupBusy) return;
    const invalid = [...$("setupEditorFields").querySelectorAll("input")].find((field) => !field.value || !field.validity.valid);
    if (invalid) {
      setSetupStatus(t("setupEditInvalid"), true);
      invalid.focus();
      return;
    }
    state.setupBusy = true;
    bodySetupControlsDisabled(true);
    const save = $("setupEditSave");
    const cancel = $("setupEditCancel");
    const requestId = state.setupRequestId;
    const isCurrent = () => save.isConnected && state.panelKind === "settings" && state.setupRequestId === requestId;
    save.disabled = cancel.disabled = true;
    const clearBusy = markActionBusy(save);
    setSetupStatus(t("setupVersionSaving"));
    try {
      // activate: false — a draft is a saved variant, not a switch of the live setup.
      const result = await window.vespera.saveSetup({
        id: selected.setup.id,
        name,
        settings: { ...state.setupDraft, ...window.VesperaSettings.normalizeSettings(state.setupDraft, {}, { strict: true }) },
        activate: false,
      });
      if (!result || result.ok === false) throw { code: result?.reason || "setup_save_failed", message: result?.message };
      const saved = result.setup;
      if (!isCurrent()) return;
      closeSetupEditor();
      setSetupStatus(t("setupVersionSaved").replace("{version}", String(saved.version)).replace("{name}", saved.name), false, true);
      $("setupStatusMessage").scrollIntoView({ block: "nearest" });
      const library = await window.vespera.listSetups().catch(() => null);
      if (!isCurrent()) return;
      if (library && library.ok !== false) state.setupLibrary = library;
      if (saved) {
        state.selectedSetupId = String(saved.id);
        state.selectedSetupVersionId = String(saved.version);
      }
      renderSetupLibrary();
    } catch (error) {
      const code = error?.code || error?.reason || error?.message?.match(/\binvalid_setup(?:_[a-zA-Z]+)?\b/)?.[0];
      if (isCurrent()) setSetupStatus((code === "invalid_settings" || code?.startsWith("invalid_setup")) ? t("setupEditInvalid") : setupReasonText(code, "setupFailed"), true);
    } finally {
      state.setupBusy = false;
      clearBusy();
      save.disabled = cancel.disabled = false;
      bodySetupControlsDisabled(false);
    }
  }

  function setupApplyBlocked() {
    if (!state.snapshot) return true;
    const snap = state.snapshot;
    return Boolean(
      snap.running || snap.orderPending || snap.testPositionActive || snap.finalPending || snap.liveBet ||
      snap.paper?.openBet || snap.settingsLocked || Number(snap.risk?.consecutiveLosses) > 0
    );
  }

  function updateSetupSafety() {
    const blocked = setupApplyBlocked();
    const button = $("setupApplyButton");
    const notice = $("setupSafetyNotice");
    if (button) button.disabled = blocked || state.setupBusy || !setupSelectedVersion();
    if (notice) {
      notice.hidden = !blocked;
      notice.textContent = t("setupApplyLocked");
    }
    return !blocked;
  }

  function renderSetupLibrary() {
    const select = $("setupVersionSelect");
    if (!select) return;
    const setups = state.setupLibrary?.setups || [];
    const rows = setups.flatMap((setup) => (setup.versions || []).map((version) => ({ setup, version })));
    if (!rows.some(({ setup, version }) => String(setup.id) === state.selectedSetupId && String(version.version) === state.selectedSetupVersionId)) {
      const active = activeSetupForUi();
      const activeRow = rows.find(({ setup, version }) => String(setup.id) === String(active?.id) && String(version.version) === String(active?.version));
      const latestRow = rows.find(({ setup }) => String(setup.id) === String(active?.id)) || rows[0];
      const row = activeRow || latestRow;
      state.selectedSetupId = row ? String(row.setup.id) : "";
      state.selectedSetupVersionId = row ? String(row.version.version) : "";
    }

    select.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement("option");
      empty.value = "";
      empty.textContent = t("setupNone");
      select.appendChild(empty);
    } else {
      rows.forEach(({ setup, version }) => {
        const option = document.createElement("option");
        option.value = `${setup.id}\u0000${version.version}`;
        option.textContent = `${version.name || setup.name} · v${version.version}`;
        option.selected = String(setup.id) === state.selectedSetupId && String(version.version) === state.selectedSetupVersionId;
        select.appendChild(option);
      });
    }

    const selected = setupSelectedVersion();
    const name = $("setupNameInput");
    if (name && selected && document.activeElement !== name) name.value = selected.version.name || selected.setup.name || "";
    renderActiveSetupLabel();
    renderSetupTimeframeMeta();
    const hasSelection = Boolean(selected);
    ["setupCopyButton", "setupExportButton", "setupRenameButton", "setupDeleteButton"].forEach((id) => {
      const button = $(id);
      if (button) button.disabled = state.setupBusy || !hasSelection;
    });
    updateSetupSafety();
    bodySetupControlsDisabled(state.setupBusy);
  }

  function bodySetupControlsDisabled(disabled) {
    document.querySelectorAll("#settingsSetupCard [data-setup-control], #settingsSetupCard [data-setup-action]").forEach((el) => {
      if (el.dataset.setupAction === "apply") return;
      const needsSelection = ["copy", "export", "rename", "delete", "edit"].includes(el.dataset.setupAction);
      el.disabled = disabled || (needsSelection && !setupSelectedVersion());
    });
    updateSetupSafety();
  }

  function setSetupStatus(message, isError = false, saved = false) {
    for (const status of [$("setupStatusMessage"), $("setupEditorStatus")]) {
      if (!status) continue;
      status.textContent = message;
      status.classList.toggle("warn", isError);
      status.classList.toggle("save-confirmed", saved);
      status.hidden = !message;
    }
  }

  async function refreshSetupLibrary({ keepStatus = false } = {}) {
    if (!$("settingsSetupCard") || $("panel").hidden) return;
    const requestId = ++state.setupRequestId;
    const isCurrent = () => requestId === state.setupRequestId && !$("panel").hidden && $("settingsGroup-strategy")?.hidden === false;
    const select = $("setupVersionSelect");
    if (select && !state.setupLibrary) {
      select.replaceChildren();
      const loading = document.createElement("option");
      loading.textContent = t("setupLoading");
      select.appendChild(loading);
    }
    if (!keepStatus) setSetupStatus("");
    try {
      if (typeof window.vespera?.listSetups !== "function") throw { code: "api_unavailable" };
      const result = await window.vespera.listSetups();
      if (!isCurrent()) return;
      if (!result || result.ok === false) throw { code: result?.reason || "list_failed" };
      state.setupLibrary = result;
      if (state.snapshot) state.snapshot = { ...state.snapshot, activeSetup: result.activeSetup || null };
      renderSetupLibrary();
    } catch (error) {
      if (!isCurrent()) return;
      state.setupLibrary = null;
      renderSetupLibrary();
      const message = error?.code === "api_unavailable"
        ? t("setupUnavailable")
        : setupReasonText(error?.reason || error?.code, "setupUnavailable");
      setSetupStatus(message, true);
      const button = $("setupApplyButton");
      if (button) button.disabled = true;
    }
  }

  async function runSetupAction(action, button) {
    if (state.setupBusy) return;
    const card = $("settingsSetupCard");
    const panelIsCurrent = () => state.panelKind === "settings" && card?.isConnected;
    const selected = setupSelectedVersion();
    const name = $("setupNameInput")?.value.trim() || "";
    if (["save", "new", "copy", "rename"].includes(action) && !name) {
      setSetupStatus(t("setupNameRequired"), true);
      $("setupNameInput")?.focus();
      return;
    }
    if (action === "apply" && !updateSetupSafety()) {
      setSetupStatus(t("setupApplyLocked"), true);
      return;
    }
    if (["apply", "copy", "export", "rename", "delete"].includes(action) && !selected) return;
    if (action === "delete" && !window.confirm(t("setupDeleteConfirm"))) return;

    const method = {
      save: "saveSetup", new: "saveSetup", apply: "applySetup", copy: "copySetup", import: "importSetup", export: "exportSetup",
      rename: "renameSetup", delete: "deleteSetup",
    }[action];
    if (typeof window.vespera?.[method] !== "function") {
      setSetupStatus(t("setupUnavailable"), true);
      return;
    }

    state.setupBusy = true;
    const clearBusy = markActionBusy(button);
    setSetupStatus(["save", "new"].includes(action) ? t("setupVersionSaving") : "");
    bodySetupControlsDisabled(true);
    const strategyControls = ["save", "new"].includes(action)
      ? [...document.querySelectorAll("#settingsGroup-strategy input, #settingsGroup-strategy textarea, #settingsGroup-strategy select, #settingsGroup-strategy button")]
        .filter((control) => !control.closest("#settingsSetupCard"))
        .map((control) => ({ control, disabled: control.disabled }))
      : [];
    strategyControls.forEach(({ control }) => { control.disabled = true; });
    try {
      let result;
      if (action === "save" || action === "new") {
        await flushQueuedSettings();
        await state.settingsSaveQueue;
        result = await window.vespera.saveSetup({ name, ...(action === "save" && selected ? { id: selected.setup.id } : {}) });
      } else if (action === "apply") {
        result = await window.vespera.applySetup({ id: selected.setup.id, version: selected.version.version });
      } else if (action === "copy") {
        result = await window.vespera.copySetup({ id: selected.setup.id, version: selected.version.version, name });
      } else if (action === "import") {
        result = await window.vespera.importSetup();
      } else if (action === "rename") {
        result = await window.vespera.renameSetup({ id: selected.setup.id, name });
      } else if (action === "delete") {
        result = await window.vespera.deleteSetup({ id: selected.setup.id });
      } else {
        result = await window.vespera.exportSetup({ id: selected.setup.id, version: selected.version.version });
      }
      if (!result || result.ok === false) {
        if (result?.state?.settings) {
          state.snapshot = result.state;
          renderSnap(result.state);
        }
        throw { reason: result?.reason || "action_failed" };
      }

      const returnedSetup = result.setup || result;
      let preferredId = returnedSetup.id;
      const preferredVersion = returnedSetup.version?.version || returnedSetup.version || returnedSetup.versionNumber;
      const activeTab = $("panelBody")?.querySelector("[data-settings-tab].on")?.dataset.settingsTab || "strategy";
      if (result.activeSetup && state.snapshot) {
        state.snapshot = { ...state.snapshot, activeSetup: result.activeSetup };
        renderActiveSetupLabel();
      }
      if (action === "apply" && result.state?.settings) {
        state.snapshot = result.state;
        renderSnap(result.state);
      }
      if (panelIsCurrent()) {
        if (action === "export") setSetupStatus(t("setupExported"));
        else if (action === "apply") setSetupStatus(t("setupApplied"));
        else if (action === "import") setSetupStatus(t("setupImported"));
        else if (action === "copy") setSetupStatus(t("setupCopied"));
        else if (action === "rename") setSetupStatus(t("setupRenamed"));
        else if (action === "delete") setSetupStatus(t("setupDeleted"));
        else if (preferredVersion) setSetupStatus(t("setupVersionSaved").replace("{version}", String(preferredVersion)).replace("{name}", returnedSetup.name || name), false, true);
        else setSetupStatus(t("setupDone"));
      }

      if (!["export", "apply"].includes(action) && panelIsCurrent()) {
        const previousIds = new Set((state.setupLibrary?.setups || []).map((setup) => String(setup.id)));
        // A deleted setup cannot stay selected: drop the reference so the library
        // falls back to the active or first remaining setup.
        if (action === "delete") {
          state.selectedSetupId = "";
          state.selectedSetupVersionId = "";
        }
        if (action === "save") preferredId = preferredId || selected?.setup.id;
        if (action === "apply") preferredId = selected.setup.id;
        await refreshSetupLibrary({ keepStatus: true });
        if (!panelIsCurrent()) return;
        if (["save", "new"].includes(action) && preferredId) {
          const setup = state.setupLibrary?.setups?.find((item) => String(item.id) === String(preferredId));
          state.selectedSetupId = setup ? String(setup.id) : state.selectedSetupId;
          const latest = setup?.versions?.find((version) => String(version.version) === String(preferredVersion || setup.latestVersion)) || setup?.versions?.at(-1);
          if (latest) state.selectedSetupVersionId = String(latest.version);
      } else if (action === "copy" || action === "import") {
          const newlyAdded = state.setupLibrary?.setups?.find((setup) => !previousIds.has(String(setup.id)) && (!preferredId || String(setup.id) === String(preferredId))) ||
            state.setupLibrary?.setups?.find((setup) => String(setup.id) === String(preferredId));
          if (newlyAdded) {
            state.selectedSetupId = String(newlyAdded.id);
            const latest = newlyAdded.versions?.find((version) => String(version.version) === String(preferredVersion || newlyAdded.latestVersion)) || newlyAdded.versions?.at(-1);
            if (latest) state.selectedSetupVersionId = String(latest.version);
          }
        }
        renderSetupLibrary();
      }
      if (action === "apply" && panelIsCurrent()) {
        openPanel("settings");
        $("panelBody")?.querySelector(`[data-settings-tab="${activeTab}"]`)?.click();
      }
    } catch (error) {
      if (panelIsCurrent()) setSetupStatus(setupReasonText(error?.reason || error?.code, "setupFailed"), true);
    } finally {
      state.setupBusy = false;
      clearBusy();
      strategyControls.forEach(({ control, disabled }) => { control.disabled = disabled; });
      bodySetupControlsDisabled(false);
    }
  }

  function queueDebouncedSettings(patch, ms = 80) {
    state.queuedSettingsPatch = { ...state.queuedSettingsPatch, ...patch };
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => flushQueuedSettings().catch(() => {}), ms);
  }

  function debounceSave(patch, ms = 80) {
    queueDebouncedSettings(patch, ms);
  }

  function paintChromePicks(snap) {
    const hostSym = $("hdrSym");
    const hostTf = $("hdrTf");
    if (!hostSym || !hostTf || !snap) return;
    const s = snap.settings || {};
    const auto = snap.mode === "auto";
    const pmTfs = snap.polymarketTimeframes || ["5m", "15m"];
    // Auto lists only what Polymarket has rounds for; Paper lists everything,
    // Polymarket pairs first, the rest dimmed (no real quote, priced at 0.50).
    const rows = (snap.symbols || []).filter((x) => !auto || x.polymarket);
    const ordered = auto ? rows : [...rows.filter((x) => x.polymarket), ...rows.filter((x) => !x.polymarket)];
    const symbols = ordered.map((x) => ({
      value: x.id,
      label: x.label,
      tag: !auto && x.polymarket ? "P" : "",
      dim: !x.polymarket,
      title: x.polymarket ? t("pmRound") : t("pmNoRound"),
    }));
    const tfs = (snap.timeframes || ["1m", "5m", "15m", "1h", "4h", "1d"])
      .filter((tf) => !auto || pmTfs.includes(tf))
      .map((tf) => ({
        value: tf,
        label: tf,
        tag: !auto && pmTfs.includes(tf) ? "P" : "",
        dim: !pmTfs.includes(tf),
        title: pmTfs.includes(tf) ? t("pmRound") : t("pmNoRound"),
      }));
    const key = `${s.symbol || ""}|${s.timeframe || ""}|${symbols.length}|${tfs.length}|${state.locale}|${snap.mode}`;
    if (state.chromeKey === key && hostSym.firstChild && hostTf.firstChild) return;
    state.chromeKey = key;
    hostSym.innerHTML = "";
    hostTf.innerHTML = "";
    const onMarket = async (patch) => {
      if (!window.vespera) return;
      let next;
      try {
        next = await saveSettingsSerial(patch);
      } catch (err) {
        state.chromeKey = "";
        logNote(localizedSettingsError(err));
        if (state.snapshot) renderSnap(state.snapshot);
        return;
      }
      if (!next || !next.settings) return;
      const refused =
        (patch.symbol != null && next.settings.symbol !== patch.symbol) ||
        (patch.timeframe != null && next.settings.timeframe !== patch.timeframe);
      if (refused) {
        // the engine kept the old market: rebuild the pickers so they show it again
        state.chromeKey = "";
        const openBet = (next.paper && next.paper.openBet) || next.liveBet;
        logNote(t(openBet || next.mode !== "auto" ? "marketBlocked" : "marketAutoOnly"));
      }
      renderSnap(next);
    };
    hostSym.appendChild(
      buildSelect("hdr-sym", symbols.length ? symbols : [{ value: "BTCUSDT", label: "BTC/USDT" }], s.symbol || "BTCUSDT", (v) =>
        onMarket({ symbol: v })
      )
    );
    hostTf.appendChild(buildSelect("hdr-tf", tfs, s.timeframe || "15m", (v) => onMarket({ timeframe: v })));
  }

  function openSheet(show) {
    if (show && state.panelKind && !closePanel()) return;
    $("sheet").hidden = !show;
    $("backdrop").hidden = !show;
  }

  function captureSettingsDraft(body) {
    return {
      group: body.querySelector("[data-settings-tab].on")?.dataset.settingsTab || "interface",
      controls: [...body.querySelectorAll("input, textarea, select")].filter((el) => el.id).map((el) => ({
        id: el.id,
        value: el.value,
        checked: el.type === "checkbox" ? el.checked : undefined,
        invalid: el.getAttribute("aria-invalid"),
      })),
      buttons: [...body.querySelectorAll("#sizingSeg button, #maTypeSeg button, .settings-group [data-theme]")].map((el) => ({
        selector: el.matches("#sizingSeg button") ? "sizing" : el.matches("#maTypeSeg button") ? "ma" : "theme",
        value: el.dataset.sizing || el.dataset.ma || el.dataset.theme,
        on: el.classList.contains("on"),
      })),
      toggles: [...body.querySelectorAll(".settings-group .toggle")].map((el) => ({ id: el.id, on: el.classList.contains("on") })),
      pair: $("telegramPairCode")?.hidden ? null : {
        code: $("telegramPairCode")?.querySelector("code")?.textContent || "",
        expiresAt: $("telegramPairCode")?.lastElementChild?.dataset.expiresAt || "",
        expiry: $("telegramPairCode")?.lastElementChild?.textContent || "",
      },
      error: { text: $("settingsError")?.textContent || "", hidden: $("settingsError")?.hidden !== false },
    };
  }

  function restoreSettingsDraft(body, draft) {
    const activeTab = body.querySelector(`[data-settings-tab="${draft.group}"]`);
    if (activeTab) activeTab.click();
    draft.controls.forEach(({ id, value, checked, invalid }) => {
      const control = $(id);
      if (!control) return;
      control.value = value;
      if (checked !== undefined) control.checked = checked;
      if (invalid) control.setAttribute("aria-invalid", invalid);
      else control.removeAttribute("aria-invalid");
    });
    draft.buttons.forEach(({ selector, value, on }) => {
      const attribute = selector === "sizing" ? "sizing" : selector === "ma" ? "ma" : "theme";
      const container = selector === "sizing" ? $("sizingSeg") : selector === "ma" ? $("maTypeSeg") : $("settingsThemeSeg");
      container?.querySelectorAll(`button[data-${attribute}]`).forEach((el) => {
        if (el.dataset[attribute] === value) {
          el.classList.toggle("on", on);
          if (el.hasAttribute("aria-pressed")) el.setAttribute("aria-pressed", String(on));
        }
      });
    });
    draft.toggles.forEach(({ id, on }) => {
      const toggle = $(id);
      if (!toggle) return;
      toggle.classList.toggle("on", on);
      toggle.setAttribute("aria-pressed", String(on));
    });
    const mode = $("sizingSeg")?.querySelector("button.on")?.dataset.sizing || "double";
    if ($("base")) $("base").disabled = mode === "fixed";
    if ($("steps")) $("steps").disabled = mode === "fixed";
    if ($("fixedStakes")) $("fixedStakes").disabled = mode !== "fixed";
    if ($("fixedModeHint")) $("fixedModeHint").hidden = mode !== "fixed";
    if ($("sizingWarning")) {
      $("sizingWarning").hidden = mode === "double";
      $("sizingWarning").textContent = mode === "fixed" ? t("fixedWarning") : mode === "recover" ? t("recoverWarning") : "";
    }
    if ($("maxEntryVal")) $("maxEntryVal").textContent = Number($("maxEntry")?.value) >= 100 ? t("off") : `\u2264 ${(Number($("maxEntry")?.value || 100) / 100).toFixed(2)}`;
    if ($("openingVal")) $("openingVal").textContent = `${(Number($("opening")?.value || 0) / 20).toFixed(2)} ATR`;
    if ($("confirmsVal")) $("confirmsVal").textContent = `${Number($("confirms")?.value || 0)} ${plural(Number($("confirms")?.value || 0), t("confirmCountUnit"))}`;
    if ($("fastPeriodVal")) $("fastPeriodVal").textContent = `${t("fastGeneric")} ${$("fastPeriod")?.value || "20"}`;
    if ($("slowPeriodVal")) $("slowPeriodVal").textContent = `${t("slowGeneric")} ${$("slowPeriod")?.value || "200"}`;
    if ($("refreshVal")) $("refreshVal").textContent = `${$("refresh")?.value || "100"} ${t("refreshUnit")}`;
    if ($("settingsError")) {
      $("settingsError").textContent = draft.error.text;
      $("settingsError").hidden = draft.error.hidden;
    }
    if (draft.pair?.code && $("telegramPairCode")) {
      const codeContainer = $("telegramPairCode");
      const label = document.createElement("span");
      label.className = "hint";
      label.textContent = t("telegramPairInstructions");
      const code = document.createElement("code");
      code.textContent = draft.pair.code;
      const expiry = document.createElement("span");
      expiry.className = "hint";
      expiry.dataset.expiresAt = draft.pair.expiresAt;
      const expiresAt = Number(draft.pair.expiresAt);
      expiry.textContent = Number.isFinite(expiresAt) && expiresAt > 0
        ? t("telegramPairExpires").replace("{time}", new Date(expiresAt).toLocaleTimeString(state.locale))
        : draft.pair.expiry;
      codeContainer.replaceChildren(label, code, expiry);
      codeContainer.hidden = false;
    }
    body.querySelectorAll("#settingsLangSeg button").forEach((button) => {
      button.classList.toggle("on", button.dataset.lang === state.locale);
    });
    state.paintSettingsSaveButton?.(draft.group);
    updateSettingsLockUi(state.snapshot);
  }

  function highlightPanel(kind) {
    document.querySelectorAll(".rail-item").forEach((button) => {
      button.classList.toggle("on", button.dataset.panel === kind);
    });
  }

  function openPanel(kind) {
    if (state.panelKind && state.panelKind !== kind) {
      if (!confirmPanelDismissal()) return false;
      state.telegramDraftDirty = false;
    }
    if (!state.panelKind) {
      const focus = document.activeElement;
      state.panelTrigger = focus?.closest("#sheet") ? $("btnMenu") : focus;
    }
    highlightPanel(kind);
    $("sheet").hidden = true;
    state.aiRequestId += 1;
    state.researchRequestId += 1;
    state.researchReportRequestId += 1;
    state.setupRequestId += 1;
    const body = $("panelBody");
    body.dataset.panelKind = kind;
    delete body.dataset.groupSaveError;
    const title = $("panelTitle");
    const foot = $("panelFoot");
    $("panel").hidden = false;
    body.scrollTop = 0;
    if (!$("panel").contains(document.activeElement)) $("panelClose").focus({ preventScroll: true });
    $("panel").classList.toggle("research-panel", kind === "research");
    $("panel").classList.toggle("ai-panel", kind === "ai");
    state.panelKind = kind;
    state.panelKey = kind === "stats" || kind === "journal" ? panelSnapshotKey(kind, state.snapshot || {}) : "";
    $("backdrop").hidden = false;
    clearInterval(state.depositTimer);
    state.depositTimer = 0;
    clearInterval(state.telegramTimer);
    state.telegramTimer = 0;
    clearInterval(state.researchTimer);
    state.researchTimer = 0;
    clearInterval(state.aiTimer);
    state.aiTimer = 0;
    if (foot) {
      foot.hidden = true;
      foot.innerHTML = "";
    }
    closeMenus();

    if (kind === "ai") {
      title.textContent = t("aiTitle");
      body.innerHTML = `
        <div class="research-warning" role="note"><strong>${t("aiScope")}</strong><span>${t("aiSafety")}</span></div>
        <section class="research-card ai-card">
          <div class="research-section-heading"><h3>${t("aiProvider")}</h3><span class="research-stream-count" id="aiSpendStatus"></span></div>
          <div class="field"><label for="aiProvider">${t("aiProvider")}</label><select id="aiProvider"><option value="openrouter">${t("aiOpenRouter")}</option><option value="local">${t("aiOllama")}</option></select></div>
          <div class="field" id="aiKeyField"><label for="aiApiKey">${t("aiApiKey")}</label><input id="aiApiKey" type="password" autocomplete="new-password" spellcheck="false" /></div>
          <div class="field"><label for="aiModel">${t("aiModel")}</label><input id="aiModel" type="text" autocomplete="off" spellcheck="false" /><div class="ai-model-row"><select id="aiModelSelect" aria-label="${t("aiModel")}"><option value="">${t("aiNoModels")}</option></select><button class="ghost" id="aiLoadModelsButton" type="button">${t("aiLoadModels")}</button></div><span class="hint">${t("aiModelsHint")}</span></div>
          <label class="ai-enabled"><input id="aiEnabled" type="checkbox" /><span>${t("aiEnabled")}</span></label>
          <div class="research-grid">
            <div class="field"><label for="aiDailyBudget">${t("aiDailyBudget")}</label><input id="aiDailyBudget" type="number" min="0" max="1000" step="0.01" /></div>
            <div class="field"><label for="aiRequestBudget">${t("aiRequestBudget")}</label><input id="aiRequestBudget" type="number" min="0" max="10" step="0.01" /></div>
            <div class="field"><label for="aiMaxTokens">${t("aiMaxTokens")}</label><input id="aiMaxTokens" type="number" min="1" max="4096" step="1" /></div>
            <div class="field"><label for="aiTimeout">${t("aiTimeout")}</label><input id="aiTimeout" type="number" min="1" max="120" step="1" /></div>
          </div>
          <div id="aiLocalFields" hidden>
            <div class="field"><label for="aiLocalUrl">${t("aiLocalUrl")}</label><input id="aiLocalUrl" type="url" /></div>
            <p class="hint">${t("aiLocalNotes")}</p>
            <p class="hint warn" id="aiExecutionHint" hidden>${t("aiExecutionLocalOnly")}</p>
            <p class="hint" id="aiHardwareStatus" role="status"></p>
            <p class="hint">${t("aiLicense")}</p>
            <button class="ghost" id="aiLocalPullButton" type="button">${t("aiLocalPull")}</button>
          </div>
          <button class="ok" id="aiSaveButton" type="button">${t("aiSave")}</button>
          <div class="hint" id="aiBackendStatus" role="status" aria-live="polite"></div>
          <div class="hint" id="aiStatusMessage" role="status" aria-live="polite"></div>
        </section>
        <section class="research-card ai-card">
          <h3>${t("aiRequest")}</h3>
          <div class="field"><label for="aiSetupVersion">${t("aiSetupVersion")}</label><select id="aiSetupVersion"></select></div>
          <button class="ok" id="aiRequestButton" type="button">${t("aiRequest")}</button>
        </section>
        <section class="research-card ai-card">
          <h3>${t("aiTitle")}</h3>
          <div class="field"><label for="aiCandidateName">${t("aiCandidateName")}</label><input id="aiCandidateName" type="text" maxlength="80" value="${t("aiCandidateDefault")}" /></div>
          <div class="field"><label for="aiStartingBalance">${t("aiStartingBalance")}</label><input id="aiStartingBalance" type="number" min="0.01" step="0.01" value="1000" /></div>
          <p class="hint warn">${t("aiDatasetWarning")}</p>
          <button class="ghost" id="aiOpenResearch" type="button">${t("aiOpenResearch")}</button>
          <div id="aiRecommendations"><p class="hint">${t("aiNoRecommendations")}</p></div>
        </section>
      `;
      $("aiOpenResearch").onclick = () => {
        if (openPanel("research") === false) return;
        $("panelClose").focus({ preventScroll: true });
      };
      initializeAiPanel();
      return;
    }

    if (kind === "research") {
      title.textContent = t("researchTitle");
      body.innerHTML = `
        <div class="research-warning" role="note"><strong>${t("researchApproxTitle")}</strong><span>${t("researchApproxHint")}</span></div>
        <p class="hint research-notify">${t("researchNotifications")}</p>
        <div class="research-card"><div class="field research-paper-balance"><label for="researchStartingBalance">${t("researchStartingBalance")}</label><input id="researchStartingBalance" aria-describedby="researchBalanceHint" type="number" min="0.01" step="0.01" value="1000" /><span class="hint" id="researchBalanceHint">${t("researchSharedBalanceHint")}</span></div></div>
        <section class="research-card">
          <h3>${t("researchBacktestTitle")}</h3>
          <p class="hint">${t("researchBacktestHint")}</p>
          <div class="field"><label for="researchBacktestSetup">${t("researchBacktestSetup")}</label><select id="researchBacktestSetup"></select></div>
          <div class="research-grid research-history-grid">
            <div class="field"><label for="researchSampleSize">${t("researchSampleSize")}</label><input id="researchSampleSize" type="number" min="1" max="5000" step="1" value="5000" /></div>
            <div class="field"><label for="researchFrom">${t("researchFrom")}</label><input id="researchFrom" type="date" /></div>
            <div class="field"><label for="researchTo">${t("researchTo")}</label><input id="researchTo" type="date" /></div>
          </div>
          <p class="hint">${t("researchSampleHint")}</p>
          <button class="ok" id="researchBacktestButton" type="button">${t("researchBacktest")}</button>
          <p id="researchBacktestMessage" class="hint research-action-message" role="status" aria-live="polite"></p>
        </section>
        <section class="research-card">
          <h3>${t("researchPaperTitle")}</h3>
          <p class="hint">${t("researchPaperHint")}</p>
          <div class="field"><span id="researchPaperSetupsLabel">${t("researchPaperSetups")}</span><div class="research-version-list" id="researchPaperSetups" role="group" aria-labelledby="researchPaperSetupsLabel" aria-describedby="researchSelectionCount"></div><span class="hint" role="status" id="researchSelectionCount">${t("researchSelectedZero")}</span></div>
          <button class="ok" id="researchPaperButton" type="button">${t("researchStartPaper")}</button>
          <p id="researchPaperMessage" class="hint research-action-message" role="status" aria-live="polite"></p>
        </section>
        <div id="researchStatusMessage" class="hint" role="status" aria-live="polite"></div>
        <section class="research-card">
          <div class="research-section-heading"><h3>${t("researchRunsTitle")}</h3><span class="research-stream-count" id="researchStreams"></span></div>
          <div id="researchRuns"><p class="hint">${t("researchLoading")}</p></div>
        </section>
        <section class="research-card">
          <h3>${t("researchJournalTitle")}</h3>
          <div id="researchJournal"><p class="hint">${t("researchLoading")}</p></div>
        </section>
        <section class="research-card">
          <div class="research-section-heading"><h3>${t("researchReportsTitle")}</h3><select id="researchPeriod"><option value="day">${t("researchDay")}</option><option value="week">${t("researchWeek")}</option><option value="month">${t("researchMonth")}</option></select></div>
          <div class="research-report-actions"><button class="ghost" id="researchExportButton" type="button">${t("researchExport")}</button></div>
          <div id="researchReport"><p class="hint">${t("researchLoading")}</p></div>
        </section>
      `;
      initializeResearchPanel();
      return;
    }

    if (kind === "api") {
      title.textContent = t("api");
      const sApi = state.snapshot?.settings || {};
      const storedHint = t("secretStored");
      body.innerHTML = `
        <p class="hint">${t("connectHint")}</p>
        <div class="field">
          <label>${t("walletAddress")}</label>
          <div class="api-row">
            <img class="api-mark" src="assets/polymarket.png" width="22" height="22" alt="Polymarket" />
            <input id="walletAddress" type="text" placeholder="${t("walletPlaceholder")}" autocomplete="off" spellcheck="false" />
          </div>
          <p class="hint">${t("walletWhere")}</p>
        </div>
        <div class="field">
          <label>${t("privateKey")}</label>
          <input id="privateKey" type="password" placeholder="${sApi.hasPrivKey ? storedHint : t("privateKeyPlaceholder")}" autocomplete="off" spellcheck="false" />
          <p class="hint">${t("privateKeyWhere")}</p>
        </div>
        <div class="field">
          <label>${t("walletType")}</label>
          <div id="walletTypeHost"></div>
          <p class="hint" id="walletTypeHint"></p>
        </div>
        <details class="adv" id="apiAdvanced">
          <summary>${t("advanced")}</summary>
          <div class="field" id="proxyField">
            <label>${t("proxyUrl")}</label>
            <input id="proxyUrl" type="text" placeholder="${t("proxyPlaceholder")}" autocomplete="off" spellcheck="false" />
          </div>
          <p class="hint" id="serverDirectHint" hidden>${t("executionLocalDirect")}</p>
          <p class="hint">${t("manualKeysHint")}</p>
          <div class="field">
            <label>${t("api")}</label>
            <input id="apiKey" type="password" placeholder="${sApi.hasApiKey ? storedHint : t("apiPlaceholder")}" autocomplete="off" />
          </div>
          <div class="field">
            <label>${t("apiSecret")}</label>
            <input id="apiSecret" type="password" placeholder="${sApi.hasApiSecret ? storedHint : t("apiSecretPlaceholder")}" autocomplete="off" />
          </div>
          <div class="field">
            <label>${t("apiPassphrase")}</label>
            <input id="apiPassphrase" type="password" placeholder="${sApi.hasApiPassphrase ? storedHint : t("apiPassphrasePlaceholder")}" autocomplete="off" />
          </div>
        </details>
        <button class="ok" id="btnConnect">${t("connect")}</button>
        <div class="checks" id="checks"></div>
        <section class="settings-info-card reconciliation-card">
          <div>
            <strong>${t("orderReconciliation")}</strong>
            <p class="hint">${t("orderReconciliationHint")}</p>
            <div class="settings-button-row"><button type="button" class="ghost" id="inspectPendingOrder">${t("inspectOrder")}</button><button type="button" class="ghost" id="restorePendingFill" hidden>${t("restoreFill")}</button></div>
            <p class="hint" id="orderEvidenceOutput" role="status" aria-live="polite"></p>
            <p class="hint">${t("finalSettlementHint")}</p>
            <button type="button" class="ghost" id="retryFinalSettlement">${t("retryFinalSettlement")}</button>
          </div>
        </section>
        <div class="test-bet">
          <div class="test-bet-row">
            <button type="button" class="ghost" id="btnTestUp">${t("testBetUp")}</button>
            <button type="button" class="ghost" id="btnTestDown">${t("testBetDown")}</button>
          </div>
          <p class="hint">${t("testBetHint")}</p>
          <p class="hint" id="testBetOut"></p>
        </div>
      `;
      let inspectedOrder = null;
      const reconciliationOutput = $("orderEvidenceOutput");
      const showReconciliation = (message) => { reconciliationOutput.textContent = message; };
      const reconciliationBusy = (busy) => {
        ["inspectPendingOrder", "restorePendingFill", "retryFinalSettlement"].forEach((id) => { $(id).disabled = busy || executionUnavailable(); });
      };
      $("inspectPendingOrder").onclick = async () => {
        reconciliationBusy(true);
        $("restorePendingFill").hidden = true;
        inspectedOrder = null;
        try {
          const result = await window.vespera.inspectPendingOrder();
          if (result.ok && result.kind === "filled") {
            inspectedOrder = result;
            showReconciliation(`${result.order.orderId} · ${result.order.side} · $${result.order.sizeUsd} · ${result.order.shares} shares @ ${Number(result.order.price).toFixed(5)} · fee $${result.order.feeUsd}`);
            $("restorePendingFill").textContent = t("restoreFill");
            $("restorePendingFill").hidden = false;
          } else if (result.ok && result.kind === "canceled_unfilled") {
            inspectedOrder = result;
            showReconciliation(`${result.evidence.orderId} · ${t("confirmedZeroFill")}`);
            $("restorePendingFill").textContent = t("releaseCanceledOrder");
            $("restorePendingFill").hidden = false;
          } else showReconciliation(result.reason === "no_pending_order" ? t("reconciliationNone") : `${t("reconciliationBlocked")} ${result.reason || "unavailable"}`);
        } catch { showReconciliation(`${t("reconciliationBlocked")} unavailable`); }
        finally { reconciliationBusy(false); }
      };
      $("restorePendingFill").onclick = async () => {
        if (!inspectedOrder) return;
        const unfilled = inspectedOrder.kind === "canceled_unfilled";
        if (!window.confirm(t(unfilled ? "releaseCanceledConfirm" : "restoreFillConfirm"))) return;
        reconciliationBusy(true);
        try {
          const result = await window.vespera.resolvePendingOrder({ clientOrderId: inspectedOrder.clientOrderId, orderId: unfilled ? inspectedOrder.evidence.orderId : inspectedOrder.order.orderId, confirm: true,
            expectedKind: unfilled ? "canceled_unfilled" : "filled" });
          showReconciliation(result.ok ? t(unfilled ? "canceledOrderReleased" : "reconciliationRestored") : `${t("reconciliationBlocked")} ${result.reason || "unavailable"}`);
          if (result.ok) { inspectedOrder = null; $("restorePendingFill").hidden = true; renderSnap(await window.vespera.snapshot()); }
        } catch { showReconciliation(`${t("reconciliationBlocked")} unavailable`); }
        finally { reconciliationBusy(false); }
      };
      $("retryFinalSettlement").onclick = async () => {
        reconciliationBusy(true);
        try {
          const result = await window.vespera.reconcileFinalSettlement();
          showReconciliation(result.ok ? t("finalSettlementReady") : result.reason === "no_final_settlement_pending" ? t("finalSettlementNone") : reasonText(result.reason || "final_settlement_pending"));
          renderSnap(await window.vespera.snapshot());
        } catch { showReconciliation(`${t("reconciliationBlocked")} unavailable`); }
        finally { reconciliationBusy(false); }
      };
      if (sApi.walletAddress) $("walletAddress").value = sApi.walletAddress;
      if (sApi.proxyUrl) {
        $("proxyUrl").value = sApi.proxyUrl;
        $("apiAdvanced").open = true;
      }
      if (executionState()?.mode === "server") {
        $("proxyField").hidden = true;
        $("serverDirectHint").hidden = false;
      }
      // Custom list: the native <select> popup ignores the dark theme on Windows.
      const walletTypeLabel = {
        AUTO: t("walletTypeAuto"),
        DEPOSIT_WALLET: t("walletTypeDeposit"),
        POLY_PROXY: t("walletTypeProxy"),
        POLY_GNOSIS_SAFE: t("walletTypeSafe"),
        EOA: t("walletTypeEoa"),
      };
      const typeName = (v) => walletTypeLabel[v] || v || "";
      let walletType = sApi.walletType || "AUTO";
      let detected = sApi.detectedWalletType || null;
      const paintWalletType = () => {
        const hint = $("walletTypeHint");
        if (!hint) return;
        hint.classList.remove("warn");
        if (!detected) {
          hint.textContent = walletType === "AUTO" ? t("walletTypeNeedKey") : "";
        } else if (walletType === "AUTO") {
          hint.textContent = `${t("walletTypeDetected")}: ${typeName(detected)}`;
        } else if (walletType !== detected) {
          hint.textContent = `${t("walletTypeMismatch")}: ${typeName(detected)}`;
          hint.classList.add("warn");
        } else {
          hint.textContent = "";
        }
      };
      const refreshDetected = async () => {
        const snap = await window.vespera.snapshot();
        if (!snap) return;
        state.snapshot = snap;
        detected = (snap.settings && snap.settings.detectedWalletType) || null;
        paintWalletType();
      };
      $("walletTypeHost").appendChild(
        buildSelect(
          "wallet-type",
          Object.keys(walletTypeLabel).map((value) => ({ value, label: walletTypeLabel[value] })),
          walletType,
          async (value) => {
            walletType = value;
            paintWalletType();
            await saveSettingsSerial({ walletType: value });
            await refreshDetected();
          }
        )
      );
      paintWalletType();
      $("walletAddress").onchange = async () => {
        await saveSettingsSerial({ walletAddress: $("walletAddress").value.trim() });
        await refreshDetected();
      };

      const short = (a) => (a ? `${String(a).slice(0, 6)}\u2026${String(a).slice(-4)}` : "");
      const usd = (n) => `$${Number(n).toFixed(2)}`;
      const reasonOf = (c) => esc(c.reason || "");
      // what Polymarket sees: country and IP, so a proxy that is not applied (or sits in a blocked country) is obvious
      const where = (c) =>
        [esc(c.country || ""), esc(c.ip || ""), c.proxied ? t("chkRegionViaProxy") : t("chkRegionDirect")].filter(Boolean).join(" \u00b7 ");
      const checkText = (c) => {
        const x = {
          network: {
            ok: () => [t("chkNetworkOk"), c.latencyMs ? `${c.latencyMs} ms` : ""],
            fail: () => [
              c.blocked ? t("chkNetworkBlocked") : t("chkNetworkFail"),
              c.blocked ? t("chkNetworkBlockedFix") : c.code && /^proxy_/.test(c.code) ? `${esc(reasonText(c.code))}<br>${reasonOf(c)}` : reasonOf(c),
            ],
          },
          region: {
            ok: () => [t("chkRegionOk"), where(c)],
            fail: () => [`${t("chkRegionBlocked")}${c.country ? ` (${esc(c.country)})` : ""}`, `${where(c)}. ${c.proxied ? t("chkRegionProxyBlocked") : t("chkRegionBlockedFix")}`],
            warn: () => [t("chkRegionUnknown"), reasonOf(c)],
          },
          key: {
            ok: () => [t("chkKeyOk"), esc(short(c.address))],
            fail: () => [c.reason === "missing" ? t("chkKeyMissing") : t("chkKeyInvalid"), ""],
          },
          wallet: {
            ok: () => [t("chkWalletOk"), esc(short(c.address))],
            fail: () => [c.reason === "missing" ? t("chkWalletMissing") : t("chkWalletInvalid"), ""],
          },
          walletType: {
            ok: () => [`${t("walletType")}: ${esc(typeName(c.used))}`, ""],
            warn: () => [`${t("walletType")}: ${esc(typeName(c.used))}`, c.reason === "deposit_wallet_authorization_unverified"
              ? t("walletUnverified") : `${t("walletTypeMismatch")}: ${esc(typeName(c.detected))}`],
            fail: () => [`${t("walletType")}: ${esc(typeName(c.used))}`, c.reason === "wallet_key_type_mismatch"
              ? `${t("walletTypeMismatch")}: ${esc(typeName(c.detected))}` : reasonOf(c)],
          },
          clobKeys: {
            ok: () => [c.source === "manual" ? t("chkKeysManual") : t("chkKeysDerived"), ""],
            fail: () => [t("chkKeysFail"), `${reasonOf(c)}${c.httpStatus ? ` (${c.httpStatus})` : ""}`],
          },
          market: {
            ok: () => [t("chkMarketOk"), `${esc(c.slug)} \u00b7 UP ${Number(c.price).toFixed(3)} \u00b7 min ${c.minOrderSize}`],
            fail: () => [t("chkMarketFail"), reasonOf(c)],
          },
          balance: {
            ok: () => [`${t("chkBalance")}: ${usd(c.balance)}`, t("chkBalanceSeriesOk")],
            warn: () =>
              c.balance == null
                ? [t("chkBalance"), t("chkBalanceUnknown")]
                : [`${t("chkBalance")}: ${usd(c.balance)}`, `${t("chkBalanceSeriesShort")} ${usd(c.seriesNeed)}`],
            fail: () => [`${t("chkBalance")}: ${usd(c.balance)}`, `${t("chkBalanceFirstShort")} ${usd(c.firstNeed)}`],
          },
          allowance: {
            ok: () => [t("chkAllowanceOk"), ""],
            warn: () => [t("chkAllowanceUnknown"), ""],
            fail: () => [t("chkAllowanceFail"), t("chkAllowanceFix")],
          },
        }[c.id];
        const fn = x && x[c.status];
        return fn ? fn() : [t(`chk_${c.id}`), t("chkSkipped")];
      };
      const icon = { ok: "\u2713", warn: "!", fail: "\u2715", skip: "\u2013" };
      const paintChecks = (res) => {
        const host = $("checks");
        if (!host) return;
        if (!res) {
          host.innerHTML = "";
          return;
        }
        const rows = res.checks
          .map((c) => {
            const [head, detail] = checkText(c);
            return `<div class="chk chk-${c.status}"><span class="chk-ico">${icon[c.status] || ""}</span><div><div>${head}</div>${
              detail ? `<div class="hint">${detail}</div>` : ""
            }</div></div>`;
          })
          .join("");
        const extra = [];
        const bal = res.checks.find((c) => c.id === "balance");
        if (bal && bal.baseBelowMin) extra.push(`${t("chkBaseBelowMin")} ${usd(bal.minStake)}`);
        const when = res.at ? new Date(res.at).toLocaleTimeString(state.locale) : "";
        const fund =
          bal && (bal.status === "fail" || bal.status === "warn")
            ? `<button type="button" class="ghost dep-fund" id="btnFund">${t("depFund")}</button>`
            : "";
        const warning = res.checks.some(c => c.status === "warn");
        const heading = !res.ready ? "connectNotReady" : warning ? "connectWarnings" : "connectReady";
        host.innerHTML = `
          <div class="chk-head" data-ready="${!res.ready ? "0" : warning ? "warn" : "1"}">${t(heading)}<span class="hint">${esc(when)}</span></div>
          ${rows}
          ${extra.map((e) => `<p class="hint warn">${e}</p>`).join("")}
          ${fund}`;
        if ($("btnFund")) $("btnFund").onclick = () => openPanel("deposit");
      };
      paintChecks(state.snapshot?.lastConnect);
      const testBet = async (side) => {
        const out = $("testBetOut");
        const btns = [$("btnTestUp"), $("btnTestDown")];
        btns.forEach((b) => (b.disabled = true));
        out.textContent = t("testBetWorking");
        try {
          let res = await window.vespera.testOrder({ side });
          if (res && res.reason === "test_confirm") {
            const ask = t(res.dryRun ? "testBetConfirmDry" : "testBetConfirm")
              .replace("{side}", res.side)
              .replace("{usd}", res.sizeUsd)
              .replace("{price}", Number(res.price).toFixed(2));
            if (!window.confirm(ask)) {
              out.textContent = "";
              return;
            }
            res = await window.vespera.testOrder({ side, confirm: true });
          }
          if (res && res.ok) {
            out.textContent = (res.dryRun ? t("testBetDry") : t("testBetOk"))
              .replace("{side}", res.side)
              .replace("{usd}", res.sizeUsd)
              .replace("{price}", res.price)
              .replace("{shares}", res.shares);
          } else {
            out.textContent = `${t("testBetFail")}: ${reasonText(res && res.reason)}${res && res.message ? ` \u00b7 ${res.message}` : ""}`;
          }
        } catch (err) {
          out.textContent = `${t("testBetFail")}: ${String((err && err.message) || err)}`;
        } finally {
          btns.forEach((b) => (b.disabled = false));
          renderSnap(await window.vespera.snapshot());
        }
      };
      $("btnTestUp").onclick = () => testBet("UP");
      $("btnTestDown").onclick = () => testBet("DOWN");
      $("btnConnect").onclick = async () => {
        const btn = $("btnConnect");
        btn.disabled = true;
        $("checks").innerHTML = `<p class="hint">${t("connectWorking")}</p>`;
        let res;
        try {
          res = await window.vespera.connect({
            walletAddress: $("walletAddress").value.trim(),
            privateKey: $("privateKey").value.trim(),
            walletType,
            proxyUrl: $("proxyUrl").value.trim(),
            apiKey: $("apiKey").value.trim(),
            apiSecret: $("apiSecret").value.trim(),
            apiPassphrase: $("apiPassphrase").value.trim(),
          });
        } catch (err) {
          res = { ready: false, checks: [{ id: "network", status: "fail", reason: String((err && err.message) || err) }] };
        }
        btn.disabled = false;
        // entered secrets are stored encrypted; never keep them in the DOM
        for (const id of ["privateKey", "apiKey", "apiSecret", "apiPassphrase"]) {
          if ($(id).value) {
            $(id).value = "";
            $(id).placeholder = storedHint;
          }
        }
        paintChecks(res);
        await refreshDetected();
        renderSnap(state.snapshot);
      };
    }

    if (kind === "deposit") {
      title.textContent = t("deposit");
      body.innerHTML = `
        <p class="hint">${t("depHint")}</p>
        <div class="dep-picks">
          <div class="field"><label>${t("depToken")}</label><div id="depTokenHost"></div></div>
          <div class="field"><label>${t("depNetwork")}</label><div id="depChainHost"></div></div>
        </div>
        <div id="depBody"><p class="hint">${t("depLoading")}</p></div>
        <div class="dep-history" id="depHistory" hidden>
          <div class="dep-history-h"><span>${t("depHistory")}</span><button type="button" class="dep-link" id="depRefresh">${t("depRefresh")}</button></div>
          <div id="depTx"></div>
        </div>
      `;
      const short = (a) => (a ? `${String(a).slice(0, 6)}\u2026${String(a).slice(-4)}` : "");
      const STABLES = ["USDT", "USDC", "DAI", "USDe", "USDT0", "USDC.e"];
      // Native coins come with placeholder contracts (0xEeee…); only show a real token contract.
      const showContract = (sym, net) =>
        STABLES.includes(sym) &&
        !/^0xe{40}$/i.test(net.tokenAddress) &&
        (/^0x[0-9a-f]{40}$/i.test(net.tokenAddress) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(net.tokenAddress) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(net.tokenAddress));
      const stateLabel = { done: t("depDone"), pending: t("depPending"), failed: t("depFailed") };
      let tokens = [];
      let symbol = "USDT";
      let chainId = "";
      let address = "";
      let seq = 0;
      const alive = () => !$("panel").hidden && $("depBody");

      const paintTx = async () => {
        if (!address || !alive()) return;
        const mine = address;
        const res = await window.vespera.depositStatus(mine);
        if (!alive() || mine !== address) return;
        $("depHistory").hidden = false;
        const host = $("depTx");
        if (!res || !res.ok) {
          host.innerHTML = `<p class="hint warn">${esc((res && res.reason) || "")}</p>`;
          return;
        }
        if (!Array.isArray(res.transactions) || !res.transactions.length) {
          host.innerHTML = `<p class="hint">${t("depNone")}</p>`;
          return;
        }
        host.innerHTML = res.transactions
          .map((tx) => {
            const when = tx.createdTimeMs ? new Date(tx.createdTimeMs).toLocaleString(state.locale) : "";
            const amount = tx.amount != null ? `${esc(tx.amount)} ${esc(tx.symbol)}` : esc(tx.symbol || "");
            return `<div class="dep-tx" data-state="${esc(tx.state)}">
              <div><div>${amount} <span class="hint">· ${esc(tx.chainName)}</span></div><div class="hint">${esc(when)}</div></div>
              <span class="dep-pill" title="${esc(tx.status)}">${esc(stateLabel[tx.state] || tx.status)}</span>
            </div>`;
          })
          .join("");
      };

      const paintAddress = async () => {
        const tok = tokens.find((x) => x.symbol === symbol);
        const net = tok && tok.networks.find((n) => n.chainId === chainId);
        const host = $("depBody");
        if (!tok || !net || !host) return;
        const mySeq = ++seq;
        address = "";
        $("depHistory").hidden = true;
        host.innerHTML = `<p class="hint">${t("depLoading")}</p>`;
        const res = await window.vespera.depositAddress(net.addressType);
        if (mySeq !== seq || !alive()) return;
        if (!res || !res.ok) {
          if (res && (res.reason === "wallet_missing" || res.reason === "wallet_invalid")) {
            host.innerHTML = `<p class="hint warn">${t("depWalletMissing")}</p>
              <button type="button" class="ghost" id="depOpenApi">${t("depOpenApi")}</button>`;
            $("depOpenApi").onclick = () => openPanel("api");
          } else {
            host.innerHTML = `<p class="hint warn">${t("depFail")}: ${esc((res && res.reason) || "")}</p><p class="hint">${t("depProxyHint")}</p>`;
          }
          return;
        }
        address = res.address;
        const only = t("depOnly").replace("{token}", tok.symbol).replace("{network}", net.chainName);
        const contract = showContract(tok.symbol, net)
          ? `<div class="dep-kv"><span>${t("depContract")}</span><span class="mono" title="${esc(net.tokenAddress)}">${esc(short(net.tokenAddress))}</span></div>`
          : "";
        host.innerHTML = `
          <div class="dep-card">
            <img class="dep-qr" src="${esc(res.qr)}" alt="QR" width="132" height="132" />
            <div class="dep-info">
              <label>${t("depAddress")} · ${esc(tok.symbol)} (${esc(net.chainName)})</label>
              <div class="dep-addr mono" id="depAddr">${esc(res.address)}</div>
              <button type="button" class="ghost dep-copy" id="depCopy">${t("depCopy")}</button>
            </div>
          </div>
          <div class="dep-kvs">
            <div class="dep-kv"><span>${t("depMinDeposit")}</span><span>$${esc(net.minUsd)}</span></div>
            ${contract}
            <div class="dep-kv"><span>${t("depArrives")}</span><span class="mono" title="${esc(res.wallet)}">pUSD · ${esc(short(res.wallet))}</span></div>
          </div>
          <p class="hint warn">${esc(only)}</p>`;
        $("depCopy").onclick = async () => {
          await window.vespera.copyText(res.address);
          const b = $("depCopy");
          if (!b) return;
          b.textContent = t("depCopied");
          setTimeout(() => {
            if ($("depCopy")) $("depCopy").textContent = t("depCopy");
          }, 1400);
        };
        paintTx();
      };

      const paintChains = () => {
        const tok = tokens.find((x) => x.symbol === symbol) || tokens[0];
        if (!tok) return;
        symbol = tok.symbol;
        if (!tok.networks.some((n) => n.chainId === chainId)) chainId = tok.networks[0].chainId;
        const host = $("depChainHost");
        host.innerHTML = "";
        host.appendChild(
          buildSelect(
            "dep-chain",
            tok.networks.map((n) => ({ value: n.chainId, label: n.chainName, icon: n.icon, note: `${t("depMin")} $${n.minUsd}` })),
            chainId,
            (v) => {
              chainId = v;
              saveSettingsSerial({ depositChain: v }).catch((err) => logNote(localizedSettingsError(err)));
              paintAddress();
            }
          )
        );
        paintAddress();
      };

      (async () => {
        const [saved, res] = await Promise.all([window.vespera.getSettings(), window.vespera.depositAssets()]);
        if (!alive()) return;
        if (saved && saved.depositToken) symbol = saved.depositToken;
        if (saved && saved.depositChain) chainId = saved.depositChain;
        if (!res || !res.ok || !Array.isArray(res.tokens) || !res.tokens.length) {
          $("depBody").innerHTML = `<p class="hint warn">${t("depFail")}: ${esc((res && res.reason) || "")}</p><p class="hint">${t("depProxyHint")}</p>`;
          return;
        }
        tokens = res.tokens;
        if (!tokens.some((x) => x.symbol === symbol)) symbol = tokens[0].symbol;
        $("depTokenHost").appendChild(
          buildSelect(
            "dep-token",
            tokens.map((x) => ({ value: x.symbol, label: x.symbol, icon: x.icon })),
            symbol,
            (v) => {
              symbol = v;
              saveSettingsSerial({ depositToken: v }).catch((err) => logNote(localizedSettingsError(err)));
              paintChains();
            }
          )
        );
        paintChains();
      })().catch(() => {
        if (alive()) $("depBody").innerHTML = `<p class="hint warn">${t("depFail")}</p><p class="hint">${t("depProxyHint")}</p>`;
      });
      $("depRefresh").onclick = () => paintTx();
      // deposits take minutes; poll while the panel stays open
      state.depositTimer = setInterval(paintTx, 15000);
    }

    if (kind === "theme") {
      title.textContent = t("theme");
      body.innerHTML = `<div class="theme-grid" id="themeSeg">${THEMES.map(
        (id) => `<button type="button" class="theme-card" data-theme="${id}" aria-label="${t(themeKey(id))}">
          <span class="theme-swatch" data-swatch="${id}"><i></i><i></i><i></i></span>
          <span class="theme-name">${t(themeKey(id))}</span>
        </button>`
      ).join("")}</div>`;
      document.querySelectorAll("#themeSeg button").forEach((b) => {
        b.classList.toggle("on", b.dataset.theme === state.theme);
        b.onclick = async () => {
          state.theme = b.dataset.theme;
          applyTheme();
          document.querySelectorAll("#themeSeg button").forEach((x) =>
            x.classList.toggle("on", x.dataset.theme === state.theme)
          );
          if (window.vespera) await saveSettingsSerial({ theme: state.theme });
        };
      });
    }

    if (kind === "language") {
      title.textContent = t("language");
      body.innerHTML = `<div class="field"><label>${t("language")}</label><div class="seg" id="langSeg">
        <button data-lang="en">English</button>
        <button data-lang="ru">Русский</button>
      </div></div>`;
      document.querySelectorAll("#langSeg button").forEach((b) => {
        b.classList.toggle("on", b.dataset.lang === state.locale);
        b.onclick = async () => {
          const draft = captureSettingsDraft(body);
          state.locale = b.dataset.lang;
          applyI18n();
          document.querySelectorAll("#settingsLangSeg button, #langSeg button").forEach((x) =>
            x.classList.toggle("on", x.dataset.lang === state.locale)
          );
          try {
            if (window.vespera) await saveSettingsSerial({ locale: state.locale });
            openPanel("settings");
            restoreSettingsDraft(body, draft);
          } catch (error) {
            settingError(localizedSettingsError(error));
          }
        };
      });
    }

    if (kind === "settings") {
      title.textContent = t("settings");
      const s = state.snapshot?.settings || {};
      const execution = executionState() || { mode: "local", connected: true, configured: false };
      const executionLocked = execution.mode === "server" || Boolean(execution.switching);
      const limits = window.VesperaSettings.LIMITS;
      body.innerHTML = `
        <nav class="settings-tabs" role="tablist" aria-label="${t("settingsGroups")}">
          ${[["strategy", "settingsStrategy"], ["stakes", "settingsStakes"], ["execution", "execution"], ["polymarket", "polymarket"], ["telegram", "telegram"], ["interface", "interface"]].map(([group, key], index) => `<button type="button" role="tab" id="settingsTab-${group}" aria-controls="settingsGroup-${group}" aria-selected="${index === 0}" tabindex="${index === 0 ? 0 : -1}" data-settings-tab="${group}" class="${index === 0 ? "on" : ""}">${t(key)}</button>`).join("")}
        </nav>
        <div id="settingsError" class="hint warn settings-error" role="alert" hidden></div>
        <p class="hint warn settings-error" id="settingsLockNotice" role="status" hidden></p>
        <p class="hint settings-save-hint">${t("settingsSaveHint")}</p>
        <div class="settings-sections">
        <section class="settings-group" id="settingsGroup-execution" data-settings-group="execution" role="tabpanel" aria-labelledby="settingsTab-execution" hidden>
          <section class="execution-section" id="executionSection">
            <div class="execution-section-heading">${t("execution")}</div>
          <div class="field">
            <label for="executionUrl">${t("serverUrl")}</label>
            <input id="executionUrl" type="url" value="${esc(execution.url || "")}" placeholder="https://server.example" autocomplete="url" spellcheck="false" ${executionLocked ? "disabled" : ""} />
          </div>
          <div class="field">
            <label for="executionToken">${t("serverToken")}</label>
            <input id="executionToken" type="password" placeholder="${execution.hasToken ? t("serverTokenSaved") : ""}" autocomplete="new-password" ${execution.switching || execution.pendingTarget ? "disabled" : ""} />
          </div>
          <div class="execution-actions">
            <button type="button" class="ghost" id="executionConnect" ${execution.switching ? "disabled" : ""}>${t("serverConnectSave")}</button>
            <div class="execution-mode-control"><span>${t("zeroMode")}</span><button type="button" class="toggle ${execution.mode === "server" ? "on" : ""}" id="zeroModeToggle" aria-pressed="${execution.mode === "server"}" ${execution.switching || (execution.mode === "server" && !execution.connected) ? "disabled" : ""}><span class="knob"></span></button></div>
          </div>
          <button type="button" class="ghost" id="executionResetOpen">${t("resetDevices")}</button>
          <div id="executionResetBox" hidden>
            <div class="field"><label for="executionResetCode">${t("resetDevicesCode")}</label><input id="executionResetCode" type="password" autocomplete="off" spellcheck="false" /></div>
            <button type="button" class="ghost" id="executionResetRun">${t("resetDevicesRun")}</button>
          </div>
          <button type="button" class="ghost" id="executionShowToken" ${execution.hasResetCredential ? "" : "hidden"}>${t("resetDevicesShowToken")}</button>
          <div id="executionNewTokenBox" hidden>
            <div class="field"><label for="executionNewToken">${t("serverToken")}</label><input id="executionNewToken" type="text" readonly autocomplete="off" spellcheck="false" /></div>
            <button type="button" class="ghost" id="executionCopyToken">${t("resetDevicesCopy")}</button>
          </div>
          <button type="button" class="ghost execution-retry" id="executionRetry" ${execution.pendingTarget ? "" : "hidden"} ${execution.switching ? "disabled" : ""}>${t("executionRetry")}</button>
          <p class="hint" id="executionStatusHint">${execution.error ? esc(executionErrorText(execution.error, "")) : execution.mode === "server" ? (execution.connected ? t("executionServerHint") : t("executionOfflineHint")) : t("executionLocalHint")}</p>
          <p class="hint" id="executionRouteHint" ${execution.mode === "server" ? "" : "hidden"}>${t("executionRouteHint")}</p>
          <p class="hint warn execution-message" id="executionMessage" role="status" hidden></p>
          </section>
        </section>
        <section class="settings-group" id="settingsGroup-stakes" data-settings-group="stakes" role="tabpanel" aria-labelledby="settingsTab-stakes" hidden>
        <div class="field toggle-row">
          <span class="field-label">${t("sizing")}${helpBtn("sizingHint")}</span>
          <div class="seg seg-sm" id="sizingSeg">
            <button type="button" data-sizing="double" class="${(s.sizingMode || "double") === "double" ? "on" : ""}" aria-pressed="${(s.sizingMode || "double") === "double"}">${t("sizingDouble")}</button>
            <button type="button" data-sizing="fixed" class="${s.sizingMode === "fixed" ? "on" : ""}" aria-pressed="${s.sizingMode === "fixed"}">${t("sizingFixed")}</button>
            <button type="button" data-sizing="recover" class="${s.sizingMode === "recover" ? "on" : ""}" aria-pressed="${s.sizingMode === "recover"}">${t("sizingRecover")}</button>
          </div>
        </div>
        <div class="field"><span class="field-label">${t("fixedStakes")}</span><textarea id="fixedStakes" rows="2">${esc(Array.isArray(s.fixedStakes) ? s.fixedStakes.join(", ") : "1, 2, 4, 8, 16, 32")}</textarea><p class="hint">${t("fixedStakesHint")}</p></div>
        <p class="hint" id="fixedModeHint" hidden>${t("fixedModeHint")}</p>
        <p class="hint warn" id="sizingWarning" hidden></p>
        <div class="field"><span class="field-label">${t("base")}</span><input id="base" type="number" min="${limits.baseUsd.min}" max="${limits.baseUsd.max}" step="${limits.baseUsd.step}" value="${esc(s.baseUsd || "1.00")}" /></div>
        <div class="field"><span class="field-label">${t("maxSteps")}</span><input id="steps" type="number" min="${limits.maxSteps.min}" max="${limits.maxSteps.max}" step="${limits.maxSteps.step}" value="${esc(s.maxSteps || 6)}" /></div>
        <div class="field"><span class="field-label">${t("maxStake")}${helpBtn("maxStakeHint")}</span><input id="maxStake" type="number" min="${limits.maxStakeUsd.min}" max="${limits.maxStakeUsd.max}" step="${limits.maxStakeUsd.step}" inputmode="decimal" value="${Number(s.maxStakeUsd) > 0 ? s.maxStakeUsd : ""}" placeholder="${t("maxStakeOff")}" /></div>
        <div class="field">
          <span class="field-label">${t("maxEntryPrice")}${helpBtn("maxEntryPriceHint")}</span>
          <div class="range-row">
            <input id="maxEntry" type="range" min="${limits.maxEntryPrice.min * 100}" max="${limits.maxEntryPrice.max * 100}" step="${limits.maxEntryPrice.step * 100}" />
            <span class="range-val" id="maxEntryVal"></span>
          </div>
        </div>
        <div class="plan-box" id="planBox"></div>
        <div class="field"><span class="field-label">${t("dailyLimit")}${helpBtn("dailyLimitHint")}</span><input id="dailyLimit" type="number" min="${limits.dailyLossLimitUsd.min}" max="${limits.dailyLossLimitUsd.max}" step="${limits.dailyLossLimitUsd.step}" inputmode="decimal" value="${Number(s.dailyLossLimitUsd) > 0 ? s.dailyLossLimitUsd : ""}" placeholder="${t("maxStakeOff")}" /></div>
        <div class="field"><span class="field-label">${t("maxSeriesLoss")}${helpBtn("maxSeriesLossHint")}</span><input id="maxSeriesLoss" type="number" min="${limits.maxSeriesLossUsd.min}" max="${limits.maxSeriesLossUsd.max}" step="${limits.maxSeriesLossUsd.step}" inputmode="decimal" value="${Number(s.maxSeriesLossUsd) > 0 ? s.maxSeriesLossUsd : ""}" placeholder="${t("maxStakeOff")}" /></div>
        </section>
        <section class="settings-group" id="settingsGroup-execution-dryrun" data-settings-group="execution" role="tabpanel" aria-labelledby="settingsTab-execution" hidden>
        <div class="field toggle-row">
          <span class="field-label">${t("dryRun")}${helpBtn("dryRunHint")}</span>
          <button type="button" class="toggle ${s.dryRun !== false ? "on" : ""}" id="dryRunToggle" aria-pressed="${s.dryRun !== false}">
            <span class="knob"></span>
          </button>
        </div>
        <div class="field">
          <span class="field-label">${t("entryStyle")}${helpBtn("entryStyleHint")}</span>
          <div class="segmented" id="entryStyleRow">
            <button type="button" data-entry-style="market" aria-pressed="${s.entryStyle !== "limit"}" class="${s.entryStyle === "limit" ? "" : "on"}">${t("entryStyleMarket")}</button>
            <button type="button" data-entry-style="limit" aria-pressed="${s.entryStyle === "limit"}" class="${s.entryStyle === "limit" ? "on" : ""}">${t("entryStyleLimit")}</button>
          </div>
        </div>
        <div class="field" id="holdSecondsField" ${s.entryStyle === "limit" ? "" : "hidden"}>
          <span class="field-label">${t("holdSeconds")}${helpBtn("holdSecondsHint")}</span>
          <input id="holdSeconds" type="number" min="${limits.holdSeconds.min}" max="${limits.holdSeconds.max}" step="${limits.holdSeconds.step}" value="${esc(s.holdSeconds || 45)}" />
        </div>
        </section>
        <section class="settings-group" id="settingsGroup-strategy" data-settings-group="strategy" role="tabpanel" aria-labelledby="settingsTab-strategy">
        <details class="settings-setup-card" id="settingsSetupCard" aria-labelledby="setupsTitle">
          <summary class="settings-setup-summary"><strong id="setupsTitle">${t("setupsTitle")}</strong><span class="settings-setup-active" id="setupActiveLabel"></span></summary>
          <p class="hint">${t("setupsHint")}</p>
          <div class="field"><label for="setupVersionSelect">${t("setupSelect")}</label><select id="setupVersionSelect" data-setup-control><option value="">${t("setupLoading")}</option></select></div>
          <div class="field"><label for="setupNameInput">${t("setupName")}</label><input id="setupNameInput" type="text" maxlength="80" placeholder="${t("setupNamePlaceholder")}" autocomplete="off" data-setup-control /></div>
          <div class="settings-setup-meta" id="setupTimeframeMeta"></div>
          <p class="hint warn settings-setup-message" id="setupSafetyNotice" role="status" hidden></p>
          <p class="hint settings-setup-message" id="setupStatusMessage" role="status" hidden></p>
          <div class="settings-button-row settings-setup-actions">
            <button type="button" class="ghost" id="setupSaveButton" data-setup-action="save">${t("setupSave")}</button>
            <button type="button" class="ghost" id="setupSaveNewButton" data-setup-action="new">${t("setupSaveNew")}</button>
            <button type="button" class="ghost" id="setupApplyButton" data-setup-action="apply">${t("setupApply")}</button>
            <button type="button" class="ghost" id="setupEditButton" data-setup-action="edit">${t("setupEdit")}</button>
          </div>
          <details class="settings-setup-more">
            <summary>${t("setupMore")}</summary>
            <div class="settings-button-row settings-setup-actions">
              <button type="button" class="ghost" id="setupCopyButton" data-setup-action="copy">${t("setupCopy")}</button>
              <button type="button" class="ghost" id="setupImportButton" data-setup-action="import">${t("setupImport")}</button>
              <button type="button" class="ghost" id="setupExportButton" data-setup-action="export">${t("setupExport")}</button>
              <button type="button" class="ghost" id="setupRenameButton" data-setup-action="rename">${t("setupRename")}</button>
              <button type="button" class="ghost danger" id="setupDeleteButton" data-setup-action="delete">${t("setupDelete")}</button>
            </div>
          </details>
          <div class="settings-setup-editor" id="setupEditor" hidden>
            <div class="settings-setup-heading"><div><strong id="setupEditorTitle">${t("setupEditTitle")}</strong><p class="hint">${t("setupEditHint")}</p></div></div>
            <div class="settings-setup-editor-grid" id="setupEditorFields"></div>
            <p class="hint settings-setup-message" id="setupEditorStatus" role="status" hidden></p>
            <div class="settings-button-row">
              <button type="button" class="ghost" id="setupEditSave">${t("setupEditSave")}</button>
              <button type="button" class="ghost modal-close-action" id="setupEditCancel">${t("setupEditCancel")}</button>
            </div>
          </div>
        </details>
        <div class="field">
          <span class="field-label">${t("minOpening")}${helpBtn("minOpeningHint")}</span>
          <div class="range-row">
            <input id="opening" type="range" min="${limits.minOpeningAtr.min * 20}" max="${limits.minOpeningAtr.max * 20}" step="${limits.minOpeningAtr.step * 20}" />
            <span class="range-val" id="openingVal">0.00 ATR</span>
          </div>
        </div>
        <div class="field">
          <span class="field-label">${t("minCross")}${helpBtn("minCrossHint")}</span>
          <div class="range-row">
            <input id="crossTicks" type="range" min="${limits.minCrossTicks.min}" max="${limits.minCrossTicks.max}" step="${limits.minCrossTicks.step}" />
            <span class="range-val" id="crossVal">0 ${plural(0, t("minCrossUnit"))}</span>
          </div>
        </div>
        <div class="field">
          <span class="field-label">${t("confirmCount")}${helpBtn("confirmCountHint")}</span>
          <div class="range-row">
            <input id="confirms" type="range" min="${limits.confirmCount.min}" max="${limits.confirmCount.max}" step="${limits.confirmCount.step}" />
            <span class="range-val" id="confirmsVal">0</span>
          </div>
        </div>
        <div class="field toggle-row">
          <span class="field-label">${t("maType")}${helpBtn("maTypeHint")}</span>
          <div class="seg seg-sm" id="maTypeSeg">
            <button type="button" data-ma="SMA" aria-pressed="${(s.maType || "SMA") === "SMA"}" class="${(s.maType || "SMA") === "SMA" ? "on" : ""}">SMA</button>
            <button type="button" data-ma="EMA" aria-pressed="${(s.maType || "SMA") === "EMA"}" class="${(s.maType || "SMA") === "EMA" ? "on" : ""}">EMA</button>
          </div>
        </div>
        <div class="field">
          <span class="field-label">${t("fastPeriod")}${helpBtn("fastPeriodHint")}</span>
          <div class="range-row">
            <input id="fastPeriod" type="range" min="${limits.fastPeriod.min}" max="${limits.fastPeriod.max}" step="${limits.fastPeriod.step}" />
            <span class="range-val" id="fastPeriodVal">SMA20</span>
          </div>
        </div>
        <div class="field">
          <span class="field-label">${t("slowPeriod")}${helpBtn("slowPeriodHint")}</span>
          <div class="range-row">
            <input id="slowPeriod" type="range" min="${limits.slowPeriod.min}" max="${limits.slowPeriod.max}" step="${limits.slowPeriod.step}" />
            <span class="range-val" id="slowPeriodVal">SMA200</span>
          </div>
        </div>
        <div class="field toggle-row">
          <span class="field-label">${t("fullBodyOnS")}${helpBtn("fullBodyOnSHint")}</span>
          <button type="button" class="toggle ${s.fullBodyOnS ? "on" : ""}" id="fullBodyToggle" aria-pressed="${Boolean(s.fullBodyOnS)}">
            <span class="knob"></span>
          </button>
        </div>
        </section>
        <section class="settings-group" id="settingsGroup-interface" data-settings-group="interface" role="tabpanel" aria-labelledby="settingsTab-interface" hidden>
          <div class="field toggle-row">
            <label class="field-label" for="showPaperTrades">${t("showPaperTrades")}</label>
            <input type="checkbox" class="settings-checkbox" id="showPaperTrades" ${window.VesperaChart?.paperTradesVisible() ? "checked" : ""} />
          </div>
          <div class="field">
            <span class="field-label">${t("refresh")}${helpBtn("refreshHint")}</span>
            <div class="range-row">
              <input id="refresh" type="range" min="${limits.refreshMs.min}" max="${limits.refreshMs.max}" step="${limits.refreshMs.step}" />
              <span class="range-val" id="refreshVal">100 ${t("refreshUnit")}</span>
            </div>
          </div>
          <div class="settings-interface-row">
            <span class="field-label">${t("theme")}</span>
            <div class="theme-grid" id="settingsThemeSeg">${THEMES.map((id) => `<button type="button" class="theme-card" data-theme="${id}" aria-label="${t(themeKey(id))}"><span class="theme-swatch" data-swatch="${id}"><i></i><i></i><i></i></span><span class="theme-name">${t(themeKey(id))}</span></button>`).join("")}</div>
          </div>
          <div class="field">
            <span class="field-label">${t("language")}</span>
            <div class="seg" id="settingsLangSeg"><button type="button" data-lang="en" class="${state.locale === "en" ? "on" : ""}">English</button><button type="button" data-lang="ru" class="${state.locale === "ru" ? "on" : ""}">Русский</button></div>
          </div>
        </section>
        <section class="settings-group" id="settingsGroup-polymarket" data-settings-group="polymarket" role="tabpanel" aria-labelledby="settingsTab-polymarket" hidden>
          <div class="settings-info-card"><img class="api-mark" src="assets/polymarket.png" width="22" height="22" alt="Polymarket" /><div><strong>Polymarket</strong><p class="hint">${t("settingsPolymarketHint")}</p></div></div>
          <button type="button" class="ghost settings-open-panel" id="settingsOpenPolymarket">${t("settingsPolymarketOpen")}</button>
        </section>
        <section class="settings-group" id="settingsGroup-telegram" data-settings-group="telegram" role="tabpanel" aria-labelledby="settingsTab-telegram" hidden>
          <div class="settings-info-card"><span class="settings-service-icon" aria-hidden="true">✈</span><div><strong>${t("telegram")}</strong><p class="hint" id="telegramRuntimeHint"></p></div></div>
          <p class="hint" id="telegramStatus" role="status" aria-live="polite">${t("telegramChecking")}</p>
          <p class="hint" id="telegramConnection"></p>
          <div class="field toggle-row"><label class="field-label" for="telegramEnabled">${t("telegramEnabled")}</label><input type="checkbox" class="settings-checkbox" id="telegramEnabled" disabled /></div>
          <div class="field"><label for="telegramToken">${t("telegramToken")}</label><input id="telegramToken" type="password" autocomplete="new-password" spellcheck="false" placeholder="${t("telegramTokenPlaceholder")}" /><p class="hint">${t("telegramTokenHint")}</p></div>
          <div class="settings-button-row"><button type="button" class="ghost" id="telegramSave" disabled>${t("telegramSave")}</button><button type="button" class="ghost" id="telegramPair" disabled>${t("telegramPair")}</button></div>
          <div class="settings-pair-code" id="telegramPairCode" hidden></div>
          <div class="settings-button-row"><button type="button" class="ghost" id="telegramTest" disabled>${t("telegramTest")}</button><button type="button" class="ghost" id="telegramDisconnect" disabled>${t("telegramDisconnect")}</button></div>
          <p class="hint" id="telegramActionStatus" role="status" aria-live="polite" hidden></p>
          <p class="hint" id="telegramMembers"></p>
        </section>
        <section class="settings-group" id="settingsGroup-interface-notifications" data-settings-group="interface" role="tabpanel" aria-labelledby="settingsTab-interface" hidden>
        <div class="field toggle-row">
          <span class="field-label">${t("notify")}${helpBtn("notifyHint")}</span>
          <button type="button" class="toggle ${s.notificationsEnabled !== false ? "on" : ""}" id="notifyToggle" aria-pressed="${s.notificationsEnabled !== false}">
            <span class="knob"></span>
          </button>
        </div>
        </section>
        </div>
      `;
      $("showPaperTrades").onchange = (event) => window.VesperaChart?.setPaperTradesVisible(event.target.checked);
      const selectSettingsGroup = (group) => {
        if (state.setupBusy) return;
        body.querySelectorAll("[data-settings-tab]").forEach((tab) => {
          const selected = tab.dataset.settingsTab === group;
          tab.classList.toggle("on", selected);
          tab.setAttribute("aria-selected", String(selected));
          tab.tabIndex = selected ? 0 : -1;
        });
        body.querySelectorAll("[data-settings-group]").forEach((section) => {
          section.hidden = section.dataset.settingsGroup !== group;
        });
        state.paintSettingsSaveButton?.(group);
        if (group === "strategy") refreshSetupLibrary();
      };
      body.querySelectorAll("[data-settings-tab]").forEach((tab) => {
        tab.onclick = () => selectSettingsGroup(tab.dataset.settingsTab);
        tab.onkeydown = (event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const tabs = [...body.querySelectorAll("[data-settings-tab]")];
          const index = tabs.indexOf(tab);
          const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
          next.focus();
          selectSettingsGroup(next.dataset.settingsTab);
        };
      });
      $("setupVersionSelect").onchange = (event) => {
        if (!confirmCloseSetupEditor()) {
          event.target.value = `${state.selectedSetupId}\u0000${state.selectedSetupVersionId}`;
          return;
        }
        const [setupId, versionId] = String(event.target.value).split("\u0000");
        state.selectedSetupId = setupId || "";
        state.selectedSetupVersionId = versionId || "";
        closeSetupEditor();
        renderSetupLibrary();
      };
      $("setupSaveButton").onclick = (event) => runSetupAction("save", event.currentTarget);
      $("setupSaveNewButton").onclick = (event) => runSetupAction("new", event.currentTarget);
      $("setupApplyButton").onclick = (event) => runSetupAction("apply", event.currentTarget);
      $("setupCopyButton").onclick = (event) => runSetupAction("copy", event.currentTarget);
      $("setupImportButton").onclick = (event) => runSetupAction("import", event.currentTarget);
      $("setupExportButton").onclick = (event) => runSetupAction("export", event.currentTarget);
      $("setupRenameButton").onclick = (event) => runSetupAction("rename", event.currentTarget);
      const dismissSetupEditor = () => {
        if (!confirmCloseSetupEditor()) return;
        closeSetupEditor();
        $("setupEditButton").focus({ preventScroll: true });
      };
      $("setupEditButton").onclick = () => ($("setupEditor").hidden ? openSetupEditor() : dismissSetupEditor());
      $("setupEditCancel").onclick = dismissSetupEditor;
      $("setupEditSave").onclick = () => saveSetupDraft();
      $("setupDeleteButton").onclick = (event) => runSetupAction("delete", event.currentTarget);
      refreshSetupLibrary();
      $("settingsOpenPolymarket").onclick = () => openPanel("api");
      const updateSettingsThemes = () => {
        document.querySelectorAll(".settings-group [data-theme]").forEach((button) => {
          button.classList.toggle("on", button.dataset.theme === state.theme);
        });
      };
      updateSettingsThemes();
      body.querySelectorAll(".settings-group [data-theme]").forEach((button) => {
        button.onclick = async () => {
          const previous = state.theme;
          state.theme = button.dataset.theme;
          applyTheme();
          updateSettingsThemes();
          try {
            await saveSettingsSerial({ theme: state.theme });
          } catch (error) {
            state.theme = previous;
            applyTheme();
            updateSettingsThemes();
            settingError(localizedSettingsError(error));
          }
        };
      });
      body.querySelectorAll("#settingsLangSeg [data-lang]").forEach((button) => {
        button.onclick = async () => {
          if (button.dataset.lang === state.locale) return;
          const previous = state.locale;
          const draft = captureSettingsDraft(body);
          state.locale = button.dataset.lang;
          applyI18n();
          body.querySelectorAll("#settingsLangSeg [data-lang]").forEach((item) => {
            item.classList.toggle("on", item.dataset.lang === state.locale);
          });
          try {
            await saveSettingsSerial({ locale: state.locale });
            openPanel("settings");
            restoreSettingsDraft(body, draft);
          } catch (error) {
            state.locale = previous;
            applyI18n();
            body.querySelectorAll("#settingsLangSeg button").forEach((item) => {
              item.classList.toggle("on", item.dataset.lang === state.locale);
            });
            restoreSettingsDraft(body, draft);
            settingError(localizedSettingsError(error));
          }
        };
      });
      const telegram = window.vespera;
      const telegramControlIds = ["telegramEnabled", "telegramToken", "telegramSave", "telegramPair", "telegramTest", "telegramDisconnect"];
      let telegramSnapshot = null;
      let telegramBusy = false;
      let telegramStatusPending = false;
      const hasTelegramApi = ["telegramStatus", "telegramConfigure", "telegramPair", "telegramTest", "telegramDisconnect"].every((method) => typeof telegram?.[method] === "function");
      const telegramConfigured = () => Boolean(telegramSnapshot?.hasToken ?? telegramSnapshot?.enabled);
      const setTelegramBusy = (busy) => {
        telegramBusy = busy;
        const status = $("telegramStatus");
        telegramControlIds.forEach((id) => {
          const control = $(id);
          if (!control) return;
          control.disabled = !hasTelegramApi || busy || executionUnavailable() || (id === "telegramPair" || id === "telegramTest") && !(telegramSnapshot?.enabled && telegramConfigured()) || id === "telegramDisconnect" && !(telegramSnapshot?.hasToken || telegramSnapshot?.hasToken == null && telegramSnapshot?.enabled);
        });
        if (status && !hasTelegramApi) status.textContent = t("telegramUnavailable");
      };
      const refreshTelegram = async (keepBusy = false, quiet = false) => {
        if (!$("telegramStatus")) return;
        if (telegramBusy && !keepBusy || telegramStatusPending) return;
        if (!hasTelegramApi) {
          $("telegramStatus").textContent = t("telegramUnavailable");
          setTelegramBusy(false);
          return;
        }
        telegramStatusPending = true;
        if (!quiet) $("telegramStatus").textContent = t("telegramChecking");
        try {
          const status = await telegram.telegramStatus();
          const statusEl = $("telegramStatus");
          if (!statusEl || $("panel").hidden || !$("telegramStatus")) return;
          if (!status || typeof status !== "object") throw new Error("status");
          telegramSnapshot = status;
          const botName = typeof (status.botName || status.botUsername) === "string" ? (status.botName || status.botUsername) : "";
          const connected = status.connected === true || status.connected == null && Boolean(status.enabled && botName);
          statusEl.textContent = connected
            ? t("telegramStatusConnected").replace("{name}", botName ? `@${botName.replace(/^@/, "")}` : t("telegramBot"))
            : t(status.enabled ? "telegramStatusOffline" : "telegramStatusDisabled");
          const connection = $("telegramConnection");
          if (connection) connection.textContent = status.hasToken || status.hasToken == null && status.enabled ? t("telegramTokenSaved") : t("telegramTokenNotSaved");
          const enabled = $("telegramEnabled");
          if (enabled && !state.telegramDraftDirty) enabled.checked = Boolean(status.enabled);
          const count = (value) => Array.isArray(value) ? value.length : Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
          const members = $("telegramMembers");
          const users = status.users ?? status.approvedUsers;
          const pending = status.pendingRequests ?? status.requests;
          const hasAdmin = status.adminId != null || Number(status.rootAdminCount) > 0;
          if (members) members.textContent = `${t("telegramUsers").replace("{count}", String(count(users)))} · ${t("telegramPending").replace("{count}", String(count(pending)))} · ${t(hasAdmin ? "telegramAdminLinked" : "telegramAdminMissing")}`;
          setTelegramBusy(keepBusy);
        } catch {
          const statusEl = $("telegramStatus");
          if (!statusEl || $("panel").hidden || !$("telegramStatus")) return;
          telegramSnapshot = null;
          statusEl.textContent = t("telegramStatusError");
          setTelegramBusy(keepBusy);
        } finally {
          telegramStatusPending = false;
        }
      };
      const showTelegramAction = (key, error = false) => {
        const message = $("telegramActionStatus");
        if (!message) return;
        message.textContent = t(key);
        message.classList.toggle("warn", error);
        message.hidden = false;
      };
      const runTelegramAction = async (action, successKey) => {
        if (!hasTelegramApi || telegramBusy) return;
        setTelegramBusy(true);
        const message = $("telegramActionStatus");
        if (message) message.hidden = true;
        try {
          const result = await action();
          if (result?.ok === false) throw new Error("action");
          await refreshTelegram(true);
          showTelegramAction(successKey);
          return result;
        } catch {
          showTelegramAction("telegramActionError", true);
          await refreshTelegram(true);
          return null;
        } finally {
          setTelegramBusy(false);
        }
      };
      $("telegramSave").onclick = async () => {
        const token = $("telegramToken");
        const enabled = $("telegramEnabled");
        const result = await runTelegramAction(() => telegram.telegramConfigure({ ...(token.value ? { token: token.value } : {}), enabled: enabled.checked }), "telegramSaved");
        if (result) {
          token.value = "";
          state.telegramDraftDirty = false;
        }
      };
      $("telegramToken").oninput = () => { state.telegramDraftDirty = true; };
      $("telegramEnabled").onchange = () => { state.telegramDraftDirty = true; };
      $("telegramPair").onclick = async () => {
        const pairButton = $("telegramPair");
        const codeContainer = $("telegramPairCode");
        if (codeContainer) {
          codeContainer.replaceChildren();
          codeContainer.hidden = true;
        }
        const result = await runTelegramAction(async () => {
          const reply = await telegram.telegramPair();
          if (!reply || reply.ok === false || typeof reply.code !== "string" || !reply.code) throw new Error("pair");
          return reply;
        }, "telegramPairCreated");
        const currentCodeContainer = $("telegramPairCode");
        if (!result || !currentCodeContainer) return;
        const label = document.createElement("span");
        label.className = "hint";
        label.textContent = t("telegramPairInstructions");
        const code = document.createElement("code");
        code.textContent = result.code;
        const expiry = document.createElement("span");
        expiry.className = "hint";
        const expiresAt = typeof result.expiresAt === "number"
          ? (result.expiresAt < 1e12 ? result.expiresAt * 1000 : result.expiresAt)
          : Date.parse(result.expiresAt);
        expiry.dataset.expiresAt = Number.isFinite(expiresAt) ? String(expiresAt) : "";
        expiry.textContent = Number.isFinite(expiresAt)
          ? t("telegramPairExpires").replace("{time}", new Date(expiresAt).toLocaleTimeString(state.locale))
          : t("telegramPairCreated");
        currentCodeContainer.replaceChildren(label, code, expiry);
        currentCodeContainer.hidden = false;
        pairButton.blur();
      };
      $("telegramTest").onclick = () => runTelegramAction(() => telegram.telegramTest(), "telegramTestSent");
      $("telegramDisconnect").onclick = () => {
        if (!window.confirm(t("telegramDisconnectConfirm"))) return;
        return runTelegramAction(() => telegram.telegramDisconnect(), "telegramDisconnected").then((result) => {
          if (result) state.telegramDraftDirty = false;
          return result;
        });
      };
      refreshTelegram();
      if (hasTelegramApi) state.telegramTimer = setInterval(() => refreshTelegram(false, true), 2000);
      $("executionResetOpen").onclick = () => { $("executionResetBox").hidden = !$("executionResetBox").hidden; if (!$("executionResetBox").hidden) $("executionResetCode").focus(); };
      $("executionResetRun").onclick = resetExecutionAccess;
      $("executionShowToken").onclick = async () => {
        const value = await window.vespera?.getResetCredential?.();
        if (!value) return;
        $("executionNewToken").value = value; $("executionNewTokenBox").hidden = false;
      };
      $("executionCopyToken").onclick = async () => { await window.vespera?.copyText?.($("executionNewToken").value); showExecutionMessage(t("resetDevicesCopied")); };
      $("executionConnect").onclick = configureExecution;
      $("zeroModeToggle").onclick = () => switchExecutionMode(executionState()?.mode === "server" ? "local" : "server");
      $("executionRetry").onclick = retryExecutionTransfer;
      paintExecution(execution);
      if (foot) {
        foot.hidden = false;
        foot.innerHTML = `
          <div class="settings-footer-actions">
            <button type="button" class="ok" id="saveSet">${t("settingsSaveGroup")}</button>
            <button type="button" class="ghost" id="resetPaper">${t("resetPaper")}</button>
            <button type="button" class="ghost modal-close-action" id="settingsDone">${t("close")}</button>
          </div>
          <button type="button" class="ghost" id="newSeries" hidden>${t("newSeries")}</button>
          <span class="hint settings-save-status" id="groupSaveStatus" role="status" aria-live="polite"></span>
          <span class="hint warn" id="resetOut" role="status" hidden></span>
        `;
      }
      const groupFeedback = new Map();
      const paintGroupFeedback = (group) => {
        const feedback = $("groupSaveStatus");
        const current = groupFeedback.get(group);
        if (!feedback) return;
        feedback.textContent = current?.message || "";
        feedback.classList.toggle("warn", Boolean(current?.error));
        feedback.classList.toggle("save-confirmed", Boolean(current?.saved));
      };
      state.paintSettingsSaveButton = (group = body.querySelector("[data-settings-tab].on")?.dataset.settingsTab || "strategy") => {
        const button = $("saveSet");
        if (!button) return;
        button.hidden = group === "polymarket" || group === "telegram";
        button.textContent = t("settingsSaveGroup");
        button.disabled = state.savingPanel;
        paintGroupFeedback(group);
        $("resetPaper").hidden = group !== "stakes";
        $("newSeries").hidden = group !== "stakes" || !canStartNewSeries(state.snapshot);
        if (foot) foot.hidden = false;
      };
      $("settingsDone").onclick = () => closePanel();
      state.paintSettingsSaveButton();
      updateSettingsLockUi(state.snapshot);
      const paintPlan = (snap) => {
        const box = $("planBox");
        const plan = snap && snap.plan;
        if (!box || !plan) return;
        const steps = Array.isArray(plan.steps) ? plan.steps : [];
        const stakes = steps
          .map((x) => `<span class="plan-step${x.winNet < 0 ? " neg" : ""}${x.capped ? " capped" : ""}" title="${esc(
            `${t("planWinNet")}: $${x.winNet.toFixed(2)}`
          )}">$${x.stake.toFixed(2)}</span>`)
          .join("");
        const worst = steps.reduce((m, x) => Math.min(m, x.winNet), Infinity);
        const quotePrice = snap.quote && snap.quote.ok && Number(snap.quote.price) > 0 ? Number(snap.quote.price) : 0;
        const price = quotePrice || Number(plan.price) || 0.5;
        box.innerHTML = `
          <div class="plan-head">${quotePrice ? t("planLiveQuote") : t("planEstimate")} ${price.toFixed(2)}</div>
          <div class="plan-steps">${stakes}</div>
          <div class="hint">${t("planAtRisk")}: <b>$${Number(plan.totalAtRisk || 0).toFixed(2)}</b> \u00b7 ${t("planBreakEven")}: <b>${(
            plan.breakEvenWinRate * 100
          ).toFixed(1)}%</b></div>
          ${plan.limitedByBudget ? `<div class="hint warn">${t("budgetLimited")}: $${Number(plan.budgetUsd || 0).toFixed(2)} · ${t("planStepsInBudget")}: ${steps.length} · ${t("planAtRisk")}: $${Number(plan.totalAtRisk || 0).toFixed(2)}</div>` : ""}
          ${worst < 0 ? `<div class="hint warn">${t("planNegative")}</div>` : ""}`;
      };
      state.paintPlan = paintPlan;
      paintPlan(state.snapshot);
      const planSave = (patch, ms) => {
        queueDebouncedSettings(patch, ms);
      };
      const fixedStakesPatch = () => ({ fixedStakes: $("fixedStakes").value });
      const updateSizingForm = () => {
        const mode = $("sizingSeg").querySelector("button.on")?.dataset.sizing || "double";
        const fixed = mode === "fixed";
        $("base").disabled = fixed;
        $("steps").disabled = fixed;
        $("fixedStakes").disabled = !fixed;
        $("fixedModeHint").hidden = !fixed;
        const warning = $("sizingWarning");
        warning.hidden = mode === "double";
        warning.textContent = mode === "fixed" ? t("fixedWarning") : mode === "recover" ? t("recoverWarning") : "";
      };
      $("sizingSeg").onclick = (e) => {
        const btn = e.target.closest("button[data-sizing]");
        if (!btn) return;
        for (const b of $("sizingSeg").querySelectorAll("button")) {
          b.classList.toggle("on", b === btn);
          b.setAttribute("aria-pressed", String(b === btn));
        }
        updateSizingForm();
        planSave({ sizingMode: btn.dataset.sizing, ...(btn.dataset.sizing === "fixed" ? fixedStakesPatch() : {}) }, 0);
      };
      updateSizingForm();
      const moneyOr = (el, fallback) => {
        if (!String(el.value).trim()) return 0;
        const n = Number(String(el.value).replace(",", "."));
        return Number.isFinite(n) && n >= 0 ? n : NaN;
      };
      $("maxStake").oninput = () => planSave({ maxStakeUsd: moneyOr($("maxStake"), 0) }, 400);
      $("dailyLimit").oninput = () => planSave({ dailyLossLimitUsd: moneyOr($("dailyLimit"), 0) }, 400);
      $("maxSeriesLoss").oninput = () => planSave({ maxSeriesLossUsd: moneyOr($("maxSeriesLoss"), 0) }, 400);
      $("dryRunToggle").onclick = async () => {
        const btn = $("dryRunToggle");
        const on = !btn.classList.contains("on");
        let snap;
        try {
          snap = await saveSettingsSerial({ dryRun: on });
        } catch (err) {
          settingError(localizedSettingsError(err));
          return;
        }
        // the engine refuses while a live bet is open; show what it kept
        const kept = snap && snap.settings ? snap.settings.dryRun !== false : on;
        btn.classList.toggle("on", kept);
        btn.setAttribute("aria-pressed", String(kept));
        if (snap) renderSnap(snap);
      };
      $("base").oninput = () => {
        planSave({ baseUsd: $("base").value }, 400);
      };
      $("steps").oninput = () => {
        planSave({ maxSteps: $("steps").value }, 400);
      };
      $("fixedStakes").oninput = () => planSave(fixedStakesPatch(), 400);
      $("holdSeconds").value = String(Number(s.holdSeconds) > 0 ? Number(s.holdSeconds) : 45);
      $("holdSeconds").oninput = () => planSave({ holdSeconds: Number($("holdSeconds").value) }, 400);
      $("entryStyleRow").querySelectorAll("button").forEach((btn) => {
        btn.onclick = () => {
          $("entryStyleRow").querySelectorAll("button").forEach((b) => {
            b.classList.toggle("on", b === btn);
            b.setAttribute("aria-pressed", String(b === btn));
          });
          $("holdSecondsField").hidden = btn.dataset.entryStyle !== "limit";
          planSave({ entryStyle: btn.dataset.entryStyle }, 0);
        };
      });
      $("maxEntry").value = String(Math.round((Number(s.maxEntryPrice) > 0 && Number(s.maxEntryPrice) < 1 ? Number(s.maxEntryPrice) : 1) * 100));
      const paintMaxEntry = () => {
        const v = Number($("maxEntry").value);
        $("maxEntryVal").textContent = v >= 100 ? t("off") : `\u2264 ${(v / 100).toFixed(2)}`;
      };
      paintMaxEntry();
      $("maxEntry").oninput = () => {
        paintMaxEntry();
        planSave({ maxEntryPrice: Number($("maxEntry").value) / 100 }, 150);
      };
      const opening = Math.round(Number(s.minOpeningAtr || 0) * 20);
      $("opening").value = String(opening);
      const paintOpening = () => {
        $("openingVal").textContent = `${(Number($("opening").value) / 20).toFixed(2)} ATR`;
      };
      paintOpening();
      $("opening").oninput = () => {
        paintOpening();
        debounceSave({ minOpeningAtr: Number($("opening").value) / 20 });
      };
      const tickSize = Number(s.tickSize) > 0 ? Number(s.tickSize) : 0.01;
      const crossMax = limits.minCrossTicks.max;
      $("crossTicks").max = String(crossMax);
      $("crossTicks").value = String(Math.max(0, Number(s.minCrossTicks || 0)));
      const paintCross = () => {
        const n = Number($("crossTicks").value) || 0;
        const usd = n * tickSize;
        const usdLabel =
          usd >= 1 ? usd.toFixed(2) : usd >= 0.01 ? usd.toFixed(4) : usd.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
        $("crossVal").textContent =
          n === 0 ? `0 ${plural(0, t("minCrossUnit"))}` : `${n} ${plural(n, t("minCrossUnit"))} · $${usdLabel}`;
      };
      paintCross();
      $("crossTicks").oninput = () => {
        paintCross();
        debounceSave({ minCrossTicks: Number($("crossTicks").value) });
      };
      $("confirms").value = String(Math.max(limits.confirmCount.min, Math.min(limits.confirmCount.max, Number(s.confirmCount || 0))));
      const paintConfirms = () => {
        const n = Number($("confirms").value) || 0;
        $("confirmsVal").textContent = `${n} ${plural(n, t("confirmCountUnit"))}`;
      };
      paintConfirms();
      $("confirms").oninput = () => {
        paintConfirms();
        debounceSave({ confirmCount: Number($("confirms").value) });
      };
      const currentMaType = () => {
        const on = document.querySelector("#maTypeSeg button.on");
        return on ? on.dataset.ma : (s.maType || "SMA");
      };
      $("fastPeriod").value = String(Number(s.fastPeriod || 20));
      $("slowPeriod").value = String(Number(s.slowPeriod || 200));
      const paintPeriods = () => {
        const fast = Number($("fastPeriod").value) || 20;
        const slow = Number($("slowPeriod").value) || 200;
        $("fastPeriodVal").textContent = `${t("fastGeneric")} ${fast}`;
        $("slowPeriodVal").textContent = `${t("slowGeneric")} ${slow}`;
      };
      paintPeriods();
      $("fastPeriod").oninput = () => {
        paintPeriods();
        debounceSave({
          fastPeriod: Number($("fastPeriod").value),
          slowPeriod: Number($("slowPeriod").value),
        });
      };
      $("slowPeriod").oninput = () => {
        paintPeriods();
        debounceSave({
          fastPeriod: Number($("fastPeriod").value),
          slowPeriod: Number($("slowPeriod").value),
        });
      };
      $("refresh").value = String(s.refreshMs || 100);
      const paintRefresh = () => {
        $("refreshVal").textContent = `${$("refresh").value} ${t("refreshUnit")}`;
      };
      paintRefresh();
      $("refresh").oninput = () => {
        paintRefresh();
        const ms = Number($("refresh").value);
        if (window.VesperaChart && window.VesperaChart.setRefreshMs) window.VesperaChart.setRefreshMs(ms);
        debounceSave({ refreshMs: ms });
      };
      const fullBodyBtn = $("fullBodyToggle");
      fullBodyBtn.onclick = async () => {
        const on = !fullBodyBtn.classList.contains("on");
        fullBodyBtn.classList.toggle("on", on);
        fullBodyBtn.setAttribute("aria-pressed", String(on));
        debounceSave({ fullBodyOnS: on });
      };
      const maSeg = $("maTypeSeg");
      if (maSeg) maSeg.onclick = (e) => {
        const btn = e.target.closest("button[data-ma]");
        if (!btn) return;
        for (const b of maSeg.querySelectorAll("button")) {
          b.classList.toggle("on", b === btn);
          b.setAttribute("aria-pressed", String(b === btn));
        }
        paintPeriods();
        debounceSave({ maType: btn.dataset.ma });
      };
      const notifyBtn = $("notifyToggle");
      notifyBtn.onclick = async () => {
        const on = !notifyBtn.classList.contains("on");
        notifyBtn.classList.toggle("on", on);
        notifyBtn.setAttribute("aria-pressed", String(on));
        try {
          if (window.vespera) await saveSettingsSerial({ notificationsEnabled: on });
        } catch (err) {
          notifyBtn.classList.toggle("on", !on);
          notifyBtn.setAttribute("aria-pressed", String(!on));
          settingError(localizedSettingsError(err));
        }
      };
      const saveNow = async () => {
        if (state.savingPanel || state.setupBusy) return;
        const group = body.querySelector("[data-settings-tab].on")?.dataset.settingsTab || "strategy";
        const sizingMode = $("sizingSeg")?.querySelector("button.on")?.dataset.sizing || s.sizingMode || "double";
        const patchByGroup = {
          strategy: {
            minOpeningAtr: Number($("opening").value) / 20,
            minCrossTicks: Number($("crossTicks").value),
            confirmCount: Number($("confirms").value),
            fastPeriod: Number($("fastPeriod").value),
            slowPeriod: Number($("slowPeriod").value),
            fullBodyOnS: $("fullBodyToggle").classList.contains("on"),
            maType: $("maTypeSeg").querySelector("button.on")?.dataset.ma || s.maType || "SMA",
          },
          stakes: {
            sizingMode,
            ...(sizingMode === "fixed" ? fixedStakesPatch() : {
              maxSteps: Number($("steps").value),
              baseUsd: moneyOr($("base"), NaN).toFixed(2),
            }),
            maxStakeUsd: moneyOr($("maxStake"), 0),
            maxEntryPrice: Number($("maxEntry").value) / 100,
            dailyLossLimitUsd: moneyOr($("dailyLimit"), 0),
            maxSeriesLossUsd: moneyOr($("maxSeriesLoss"), 0),
          },
          execution: {
            dryRun: $("dryRunToggle").classList.contains("on"),
            entryStyle: $("entryStyleRow").querySelector("button.on")?.dataset.entryStyle || s.entryStyle || "market",
            holdSeconds: Number($("holdSeconds").value) || 45,
          },
          interface: {
            refreshMs: Number($("refresh").value),
            notificationsEnabled: $("notifyToggle").classList.contains("on"),
          },
        };
        const groupPatch = patchByGroup[group];
        const submit = $("saveSet");
        const showSaveFeedback = (message, error = false, saved = false) => {
          groupFeedback.set(group, { message, error, saved });
          if (!submit.isConnected) return;
          body.dataset.groupSaveError = String([...groupFeedback.values()].some((item) => item.error));
          const activeGroup = body.querySelector("[data-settings-tab].on")?.dataset.settingsTab;
          if (group === activeGroup) paintGroupFeedback(group);
        };
        clearSettingError();
        if (!groupPatch) {
          settingError(t("settingsSectionOwnSave"));
          return;
        }
        const clearBusy = markActionBusy(submit);
        try {
          state.savingPanel = true;
          submit.disabled = true;
          showSaveFeedback(t("settingsGroupSaving"));
          await state.settingsSaveQueue.catch(() => {});
          // Cancel just the queued keys covered by the explicit save. Other groups
        // still keep their autosave, and an older timer cannot overwrite this save.
        for (const key of Object.keys(groupPatch)) delete state.queuedSettingsPatch[key];
        const normalized = window.VesperaSettings.normalizeSettings(groupPatch, state.snapshot?.settings || s, { strict: true });
          const snap = await saveSettingsSerial(normalized);
          if (!snap || !snap.settings) throw new Error(t("settingsSaveFailed"));
          state.snapshot = snap;
          renderSnap(snap);
          hideTip();
          showSaveFeedback(t("settingsGroupSaved").replace("{group}", $(`settingsTab-${group}`)?.textContent || group), false, true);
        } catch (err) {
          const message = localizedSettingsError(err);
          showSaveFeedback(message, true);
          if (submit.isConnected) settingError(message, err && err.field);
        } finally {
          clearBusy();
          state.savingPanel = false;
          if ($("saveSet")) $("saveSet").disabled = false;
        }
      };
      $("resetPaper").onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!window.vespera || !window.vespera.resetPaper) return;
        if (state.snapshot?.paper?.openBet) {
          $("resetOut").textContent = t("resetPaperBlocked");
          $("resetOut").hidden = false;
          return;
        }
        if (!window.confirm(t("resetPaperConfirm"))) return;
        try {
          const snap = await window.vespera.resetPaper(s.paperBalance || "1000.00");
          if (snap?.paper?.openBet) {
            $("resetOut").textContent = t("resetPaperBlocked");
            $("resetOut").hidden = false;
          }
          renderSnap(snap);
        } catch (err) {
          $("resetOut").textContent = `${t("logError")}: ${String((err && err.message) || err)}`;
          $("resetOut").hidden = false;
        }
      };
      const saveBtn = $("saveSet");
      if (saveBtn) saveBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        saveNow();
      };
      $("newSeries").onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const current = state.snapshot;
        if (!canStartNewSeries(current) || !window.vespera?.confirmLot) return;
        if (!window.confirm(t("newSeriesConfirm"))) return;
        try {
          const snap = await window.vespera.confirmLot(current.settings.baseUsd, { resetSeries: true });
          if (!snap || !snap.settings) throw new Error(t("settingsSaveFailed"));
          renderSnap(snap);
          openPanel("settings");
        } catch (err) {
          settingError(localizedSettingsError(err));
        }
      };
      body.oninput = (e) => {
        if (e.target && e.target.closest(".field")) clearSettingError();
      };
    }

    if (kind === "liveConfirm") {
      title.textContent = t("liveConfirmTitle");
      const snap = state.snapshot || {};
      const s = snap.settings || {};
      const plan = snap.plan || { steps: [], totalAtRisk: 0, price: 0.5 };
      const walletBalance = window.VesperaBalance.view(snap);
      const bal = walletBalance.source === "live" && walletBalance.value != null ? `$${walletBalance.value}` : "\u2014";
      const wallet = s.walletAddress ? `${s.walletAddress.slice(0, 6)}\u2026${s.walletAddress.slice(-4)}` : "\u2014";
      const row = (k, v) => `<div class="stat-row"><span>${k}</span><b>${v}</b></div>`;
      body.innerHTML = `
        <p class="hint warn">${t("liveConfirmLead")}</p>
        ${row(t("walletAddress"), esc(wallet))}
        ${row(t("walletType"), esc(({ DEPOSIT_WALLET: t("walletTypeDeposit"), POLY_PROXY: t("walletTypeProxy"), POLY_GNOSIS_SAFE: t("walletTypeSafe"), EOA: t("walletTypeEoa") })[
          (!s.walletType || s.walletType === "AUTO" ? s.detectedWalletType : s.walletType) || ""
        ] || t("walletTypeAuto")))}
        ${row(t("balance"), bal)}
        ${row(t("liveConfirmMarket"), esc(snap.pairLabel || ""))}
        ${row(t("sizing"), s.sizingMode === "fixed" ? t("sizingFixed") : s.sizingMode === "recover" ? t("sizingRecover") : t("sizingDouble"))}
        ${s.sizingMode === "fixed" ? row(t("fixedStakes"), (s.fixedStakes || []).map((value) => `$${Number(value).toFixed(2)}`).join(" · ")) : ""}
        ${row(t("liveConfirmStakes"), plan.steps.map((x) => `$${x.stake.toFixed(2)}`).join(" \u00b7 "))}
        ${row(t("planAtRisk"), `$${plan.totalAtRisk.toFixed(2)} @ ${plan.price.toFixed(2)}`)}
        ${row(t("maxStake"), Number(s.maxStakeUsd) > 0 ? `$${s.maxStakeUsd}` : t("maxStakeOff"))}
        ${row(t("maxSeriesLoss"), Number(s.maxSeriesLossUsd) > 0 ? `$${s.maxSeriesLossUsd}` : t("maxStakeOff"))}
        ${row(t("dailyLimit"), Number(s.dailyLossLimitUsd) > 0 ? `$${s.dailyLossLimitUsd}` : t("maxStakeOff"))}
        ${Number(s.dailyLossLimitUsd) > 0 ? "" : `<p class="hint warn">${t("liveConfirmNoLimit")}</p>`}
      `;
      if (foot) {
        foot.hidden = false;
        foot.innerHTML = `
          <button type="button" class="ok danger" id="liveGo">${t("liveConfirmGo")}</button>
          <button type="button" class="ghost" id="liveCancel">${t("cancel")}</button>
        `;
        $("liveCancel").onclick = () => closePanel();
        $("liveGo").onclick = async () => {
          closePanel();
          try {
            const res = await window.vespera.start({ confirmLive: true });
            if (res && res.ok === false) logNote(`${reasonText(res.reason)}${res.country ? ` (${res.country})` : ""}`);
          } catch (err) {
            logNote(`${t("logError")}: ${String((err && err.message) || err)}`);
          }
          renderSnap(await window.vespera.snapshot());
        };
      }
    }

    if (kind === "stats") {
      title.textContent = t("stats");
      const snap = state.snapshot || {};
      const r = snap.risk || {};
      const st = snap.stats || {};
      const pct = (x) => (x == null ? "\u2014" : `${(x * 100).toFixed(1)}%`);
      const usd = (x) => (x == null ? "\u2014" : `${x < 0 ? "\u2212" : ""}$${Math.abs(x).toFixed(2)}`);
      const edge = st.winRate != null && st.count >= 1 ? st.winRate - st.breakEvenWinRate : null;
      const row = (k, v, cls = "") => `<div class="stat-row"><span>${k}</span><b class="${cls}">${v}</b></div>`;
      const steps = (st.stepHits || [])
        .map((n, i) => `<span class="plan-step${i + 1 === r.maxSteps && n ? " neg" : ""}">${i + 1}: ${n}</span>`)
        .join("");
      const setupBreakdown = (st.setupVersions || []).map((setup) => {
        const name = setup.name || t("setupModified");
        const version = setup.id && setup.version != null ? ` v${setup.version}` : "";
        return `<div class="setup-stats-row"><strong>${esc(name + version)}</strong><span>${Number(setup.count) || 0} · ${pct(setup.winRate)} · ${usd(Number(setup.pnl) || 0)}</span></div>`;
      }).join("");
      body.innerHTML = `
        <p class="hint">${t(snap.book === "live" ? "statsHintLive" : snap.book === "dry" ? "statsHintDry" : "statsHintPaper")}</p>
        ${row(t("series"), `${r.step}/${r.maxSteps} \u00b7 $${r.size}${Number(r.seriesLossUsd) > 0 ? ` \u00b7 ${t("statsSeriesLoss")} $${r.seriesLossUsd}` : ""}`)}
        ${row(t("today"), usd(Number(snap.todayPnl)), Number(snap.todayPnl) < 0 ? "neg" : Number(snap.todayPnl) > 0 ? "pos" : "")}
        ${snap.mode === "auto" ? "" : row(t("balance"), `$${snap.paper?.balance}`)}
        <div class="stat-sep"></div>
        ${row(t("statsBets"), `${st.count || 0} (${st.wins || 0} / ${st.losses || 0})`)}
        ${row(t("statsWinRate"), pct(st.winRate), edge == null ? "" : edge >= 0 ? "pos" : "neg")}
        ${row(t("statsBreakEven"), `${pct(st.breakEvenWinRate)}${st.avgPrice ? ` @ ${st.avgPrice.toFixed(2)}` : ""}`)}
        ${row(t("statsPnl"), usd(st.pnl), st.pnl < 0 ? "neg" : st.pnl > 0 ? "pos" : "")}
        ${row(t("statsFees"), usd(st.fees))}
        ${row(t("statsRoi"), pct(st.roi), st.roi < 0 ? "neg" : "")}
        ${row(t("statsDrawdown"), usd(st.maxDrawdown))}
        ${row(t("statsLossStreak"), String(st.maxLossStreak || 0))}
        ${row(t("statsHalted"), String(st.seriesHalted || 0), st.seriesHalted ? "neg" : "")}
        <div class="field-label" style="margin-top:12px">${t("statsSteps")}</div>
        <div class="plan-steps">${steps}</div>
        ${setupBreakdown ? `<div class="field-label" style="margin-top:14px">${t("statsSetupVersions")}</div><div class="setup-stats-list">${setupBreakdown}</div>` : ""}
        ${st.count && st.count < 50 ? `<p class="hint">${t("statsFew")}</p>` : ""}
        <div class="field-label" style="margin-top:14px">${t("statsByDay")}</div>
        ${
          (snap.daily || []).length
            ? `<table class="day-table"><thead><tr><th>${t("statsDay")}</th><th>${t("statsBetsShort")}</th><th>${t("statsWinRate")}</th><th>${t("statsFees")}</th><th>${t("statsPnl")}</th></tr></thead><tbody>${snap.daily
                .map(
                  (d) =>
                    `<tr><td>${esc(d.day)}</td><td>${d.bets}</td><td>${pct(d.winRate)}</td><td>${usd(d.fees)}</td><td class="${d.pnl < 0 ? "neg" : d.pnl > 0 ? "pos" : ""}">${usd(d.pnl)}</td></tr>`
                )
                .join("")}</tbody></table>`
            : `<p class="hint">${t("logEmpty")}</p>`
        }
        <button type="button" class="ghost" id="btnExportCsv" style="margin-top:12px">${t("exportCsv")}</button>
        <p class="hint" id="exportOut">${t("exportCsvHint")}</p>
      `;
      $("btnExportCsv").onclick = async () => {
        const showResult = (message) => {
          if (state.panelKind === "stats" && $("exportOut")) $("exportOut").textContent = message;
        };
        try {
          const res = await window.vespera.exportCsv();
          if (res && res.ok) showResult(`${t("exportCsvDone")} ${res.count} \u2192 ${res.path}`);
          else if (res && res.reason === "canceled") showResult(t("exportCsvHint"));
          else showResult(res && res.reason === "empty" ? t("exportCsvEmpty") : `${t("exportCsvFail")}: ${(res && res.reason) || ""}`);
        } catch (err) {
          showResult(`${t("exportCsvFail")}: ${String((err && err.message) || err)}`);
        }
      };
    }

    if (kind === "journal") {
      title.textContent = t("journal");
      const rows = (state.snapshot?.log || []).slice(0, 40);
      body.innerHTML =
        `<p class="hint">${t("journalHint")}</p>` +
        (rows
          .map((row) => {
            const line = logLine(row);
            return `<div class="hint journal-line"><span class="log-time">${esc(line.when)}</span> ${esc(line.title)}${
              line.detail ? " · " + esc(line.detail) : ""
            }</div>`;
          })
          .join("") || `<p class="hint">${t("logEmpty")}</p>`);
    }
  }

  async function boot() {
    if (window.vespera) {
      const settings = await window.vespera.getSettings();
      state.locale = settings.locale || "en";
      state.theme = settings.theme || "glass-dark";
      applyTheme();
      applyI18n();
      if (window.vespera.getExecution) {
        try {
          state.execution = await window.vespera.getExecution();
          paintExecution();
        } catch {
          state.execution = null;
        }
      }
      if (window.vespera.warmChart) {
        try {
          renderSnap(await window.vespera.warmChart());
        } catch {
          renderSnap(await window.vespera.snapshot());
        }
      } else {
        renderSnap(await window.vespera.snapshot());
      }
      window.vespera.onEvent((evt) => {
        if (evt.execution) {
          state.execution = evt.execution;
          if (state.snapshot) renderSnap({ ...state.snapshot, execution: evt.execution });
          else paintExecution(evt.execution);
        }
        if (evt.type === "tick" && evt.payload && window.VesperaChart) {
          window.VesperaChart.updateForming(evt.payload.forming);
          return;
        }
        if (evt.type === "notify" && evt.payload) {
          const log = $("log");
          if (log) {
            const div = document.createElement("div");
            div.className = `log-row log-notify log-${evt.payload.kind || "setup"}`;
            const time = document.createElement("span");
            time.className = "log-time";
            time.textContent = new Date(evt.payload.at || Date.now()).toISOString().slice(11, 19);
            const body = document.createElement("span");
            body.className = "log-body";
            body.textContent = [evt.payload.title, evt.payload.body].filter(Boolean).join(" · ");
            div.appendChild(time);
            div.appendChild(body);
            log.prepend(div);
          }
        }
        if (evt.state) renderSnap(evt.state);
      });
    } else {
      applyI18n();
    }
    if (navigator.userAgent.includes("Windows")) document.body.classList.add("win");
    if (navigator.userAgent.includes("Mac")) document.body.classList.add("mac");

    $("btnMenu").onclick = () => openSheet(true);
    $("sheetClose").onclick = () => { openSheet(false); $("btnMenu").focus(); };
    $("backdrop").onclick = () => {
      if (state.panelKind) closePanel();
      else { openSheet(false); $("btnMenu").focus(); }
    };
    $("panelClose").onclick = () => closePanel();
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented) return;
      if (event.key === "Tab") {
        const modal = state.panelKind ? $("panel") : !$("sheet").hidden ? $("sheet") : null;
        if (!modal) return;
        const controls = [...modal.querySelectorAll("button, input, select, textarea, a[href], summary, [tabindex]")]
          .filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length && getComputedStyle(el).visibility === "visible");
        const first = controls[0];
        const last = controls.at(-1);
        const active = document.activeElement;
        if (!first || !modal.contains(active) || (event.shiftKey ? active === first : active === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
        return;
      }
      if (event.key !== "Escape") return;
      if (state.openMenu) {
        closeMenus();
        event.preventDefault();
        return;
      }
      if (state.panelKind) closePanel();
      else if (!$("sheet").hidden) { openSheet(false); $("btnMenu").focus(); }
      else return;
      event.preventDefault();
    });
    document.querySelectorAll("[data-open]").forEach((btn) => {
      btn.onclick = () => {
        openSheet(false);
        openPanel(btn.dataset.open);
      };
    });
    document.querySelectorAll(".rail-item").forEach((btn) => {
      btn.onclick = () => {
        if (btn.dataset.panel === "chart") {
          closePanel();
        } else {
          openPanel(btn.dataset.panel);
        }
      };
    });
    document.querySelectorAll("#modeSeg button").forEach((btn) => {
      btn.onclick = async () => {
        if (window.vespera) {
          const snap = await window.vespera.setMode(btn.dataset.mode);
          renderSnap(snap);
        } else {
          state.mode = btn.dataset.mode;
          document.querySelectorAll("#modeSeg button").forEach((b) =>
            b.classList.toggle("on", b.dataset.mode === state.mode)
          );
        }
      };
    });
    $("btnRun").onclick = async () => {
      if (!window.vespera) return;
      const btn = $("btnRun");
      if (btn.disabled) return;
      // Start can wait on candle history; show that the click landed.
      btn.disabled = true;
      try {
        if (state.running || state.snapshot?.autoResumePending) {
          await window.vespera.stop();
        } else {
          const res = await window.vespera.start();
          if (res && (res.reason === "live_confirm_required" ||
            (res.reason === "final_settlement_pending" && res.autoResumePending === false && state.snapshot?.book === "live"))) {
            renderSnap(await window.vespera.snapshot());
            openPanel("liveConfirm");
            return;
          }
          if (res && res.ok === false) {
            logNote(res.reason === "daily_limit" ? t("dailyLimitHit") : `${reasonText(res.reason)}${res.country ? ` (${res.country})` : ""}${res.detail ? ` \u00b7 ${res.detail}` : ""}`);
          }
        }
      } catch (err) {
        logNote(`${t("logError")}: ${String((err && err.message) || err)}`);
      } finally {
        btn.disabled = false;
      }
      renderSnap(await window.vespera.snapshot());
    };
    $("btnMin").onclick = () => window.vespera?.minimize();
    $("btnMax").onclick = () => window.vespera?.maximize();
    $("btnClose").onclick = () => { if (confirmPanelDismissal()) window.vespera?.close(); };
    const goLive = (e) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (window.VesperaChart && window.VesperaChart.goToLive) window.VesperaChart.goToLive();
    };
    $("btnLive").onclick = goLive;
    document.addEventListener("click", () => closeMenus());
    document.addEventListener("mouseover", (e) => {
      const btn = e.target.closest && e.target.closest(".help");
      if (btn) showTip(btn);
    });
    document.addEventListener("mouseout", (e) => {
      const btn = e.target.closest && e.target.closest(".help");
      if (!btn) return;
      const next = e.relatedTarget;
      if (next && btn.contains(next)) return;
      hideTip();
    });
    document.addEventListener("scroll", hideTip, true);
  }

  boot();
})();
