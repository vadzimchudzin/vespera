"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AIAdvisor, MAX_PROMPT_BYTES } = require("./aiAdvisor");
const { TelegramConfigStore } = require("./settingsStore");
const { TelegramBot } = require("./telegramBot");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-v2-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const query = { system: "Only JSON", prompt: "{}", maxTokens: 64 };
const response = (body, status = 200) => ({ status, text: async () => JSON.stringify(body) });
function advisorFixture(t, handler) {
  const calls = [];
  const advisor = new AIAdvisor({ root: temp(t), now: () => Date.UTC(2026, 0, 1),
    request: async (url, payload) => {
      calls.push({ url, payload });
      assert.equal(new URL(url).origin, "https://openrouter.ai");
      return handler(url, payload);
    } });
  advisor.configure({ enabled: true, model: "fixture/model", key: "fake-test-key", dailyBudgetUsd: 1, maxRequestUsd: 0.1 });
  return { advisor, calls };
}
const catalog = (context_length = 32768) => response({ data: [{ id: "fixture/model", context_length, pricing: { prompt: 0.000001, completion: 0.000001 } }] });

test("paper AI rejects a combined prompt beyond its reserved input bound before provider I/O", async (t) => {
  const { advisor, calls } = advisorFixture(t, () => assert.fail("unexpected provider call"));
  await assert.rejects(advisor.agentQuery({ ...query, prompt: "x".repeat(MAX_PROMPT_BYTES) }), { code: "ai_prompt_too_large" });
  assert.equal(calls.length, 0);
  assert.equal(advisor.status().spentTodayUsd, 0);
});

test("agent model cache enforces the actual output cap, including later wider calls", async (t) => {
  const { advisor, calls } = advisorFixture(t, (url) => url.endsWith("/models") ? catalog(MAX_PROMPT_BYTES + 1024 + 128) : response({ choices: [{ message: { content: "{}" } }], usage: { cost: 0.001, prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  assert.equal((await advisor.agentQuery(query)).costUsd, 0.001);
  await assert.rejects(advisor.agentQuery({ ...query, maxTokens: 1024 }), { code: "ai_context_too_small" });
  assert.equal(calls.length, 2, "only one catalog GET and one chat POST");
  assert.equal(advisor.state.lastRequestAt, 0);
});

test("ambiguous paper provider rejection keeps reservation and never blindly replays a POST", async (t) => {
  const { advisor, calls } = advisorFixture(t, (url) => url.endsWith("/models") ? catalog() : response({ detail: "untrusted upstream payload" }, 500));
  await assert.rejects(advisor.agentQuery(query), { code: "ai_provider_rejected" });
  assert.equal(calls.filter(({ url }) => url.endsWith("/chat/completions")).length, 1);
  assert.ok(advisor.status().spentTodayUsd > 0);
  assert.equal(advisor.state.lastRequestAt, 0);
});

test("disabling AI during agent pricing prevents a chat POST", async (t) => {
  let release;
  const pricing = new Promise((resolve) => { release = resolve; });
  const { advisor, calls } = advisorFixture(t, () => pricing);
  const pending = advisor.agentQuery(query);
  advisor.configure({ enabled: false });
  release(catalog());
  await assert.rejects(pending, { code: "ai_disabled" });
  assert.equal(calls.length, 1);
  assert.equal(advisor.status().spentTodayUsd, 0);
});

test("Russian Telegram menu keeps Check Order and routes Agents to a distinct V2 paper summary", async (t) => {
  const store = new TelegramConfigStore(temp(t));
  store.write({ ...store.read(), enabled: true, token: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk", admins: ["51"] });
  const calls = [];
  const host = { engine: { settings: { locale: "ru" } }, call: async (method) => {
    calls.push(method);
    assert.equal(method, "agentsStatus");
    return { ok: true, equity: 1000, agents: [], v2: { pnl: 3, dayPnl: 3, latency: { agentId: "a9", pnl: 3 } } };
  } };
  const bot = new TelegramBot({ store, host, getOwner: () => ({ owner: "server" }), transport: async () => {
    assert.fail("unexpected Telegram transport call");
  } });
  const actions = bot._menuKeyboard("51", {}, "order_outcome_unknown").flat();
  assert.ok(actions.some(({ callback_data }) => callback_data === "action:check"));
  assert.ok(actions.some(({ callback_data }) => callback_data === "action:agents"));
  // Stub only the reply transport so production command routing and report rendering still execute.
  const messages = [];
  bot._reply = async (_chatId, text) => { messages.push(text); };
  await bot.processUpdate({ update_id: 1, callback_query: { from: { id: 51 }, message: { chat: { type: "private", id: 51 } }, data: "action:agents" } });
  assert.deepEqual(calls, ["agentsStatus"]);
  assert.match(messages[0], /V2 · отдельный бумажный счёт/);
});

for (const registered of [false, true]) {
  test(`heartbeat from a non-owner responds without changing state (${registered ? "different device registered" : "no device registered"})`, async (t) => {
    const { createService } = require("../server/service");
    const token = "fixture-service-token-" + "x".repeat(40);
    const ownerId = "registered-desktop";
    let now = Date.UTC(2026, 0, 1);
    const service = createService({
      userDataDir: temp(t), token, now: () => now,
      hostFactory: () => ({ async call() { assert.fail("heartbeat must not call the executor"); }, async dispose() {} }),
    });
    t.after(() => service.close());
    await new Promise((resolve) => service.server.listen(0, "127.0.0.1", resolve));
    const api = async (route, body) => {
      const result = await fetch(`http://127.0.0.1:${service.server.address().port}/v1/${route}`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(750),
      });
      assert.equal(result.status, 200);
      return result.json();
    };
    if (registered) {
      await api("register", { deviceId: ownerId, requestId: "register-test-desktop" });
      await api("heartbeat", { deviceId: ownerId });
      assert.equal(service.owner.deviceId, ownerId);
      assert.equal(service.owner.lastSeenAt, now);
    }
    const before = { ...service.owner };
    now += 45_000;
    assert.deepEqual(await api("heartbeat", { deviceId: "unknown-desktop" }), { ok: true, connected: false });
    assert.deepEqual(service.owner, before);
  });
}
