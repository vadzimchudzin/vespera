"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ExecutionHost } = require("./executionHost");

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-ai-workflow-"));
  const bars = Array.from({ length: 1000 }, (_, i) => {
    const close = 100 + i * 0.1 + Math.sin(i * 0.3) * 3;
    return { openTs: i * 900000, closeTs: (i + 1) * 900000 - 1, open: close - 0.1, close, high: close + 0.5, low: close - 0.5, closed: true };
  });
  const sent = [];
  const request = async (url, body) => {
    sent.push(body);
    return { status: 200, text: async () => JSON.stringify(url.endsWith("/models")
      ? { data: [{ id: "fixture/mock", context_length: 100000, pricing: { prompt: "0.0000001", completion: "0.0000002" } }] }
      : { choices: [{ message: { content: JSON.stringify({ explanation: "A test-only indicator suggestion.", patch: { fastPeriod: 24 } }) } }], usage: { cost: 0.0001, prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }) };
  };
  let host = new ExecutionHost({ userDataDir: root, engineOptions: { market: { symbol: "BTCUSDT", timeframe: "15m", bars, on() {}, start() {}, stop() {} }, live: { configure() {}, marketBuy() { assert.fail("AI and research must never submit a live order"); } }, aiRequest: request } });
  try {
    const active = (await host.call("saveSetup", [{ name: "Base not modified" }])).setup;
    const baseSettings = { ...active.settings, fastPeriod: 19, sizingMode: "fixed", fixedStakes: [1.75, 2.5, 3.25],
      baseUsd: "1.75", maxSteps: 3, maxStakeUsd: 3.25, maxSeriesLossUsd: 5.5, dailyLossLimitUsd: 12.5, maxEntryPrice: 0.95 };
    const base = (await host.call("saveSetup", [{ id: active.id, name: active.name, settings: baseSettings }])).setup;
    const newer = (await host.call("saveSetup", [{ id: active.id, name: active.name, settings: {
      ...baseSettings, fastPeriod: 22, fixedStakes: [1.75, 4, 7], maxStakeUsd: 7, maxSeriesLossUsd: 20,
    } }])).setup;
    assert.equal(base.version, 2);
    assert.equal(newer.version, 3);
    await host.call("aiConfigure", [{ model: "fixture/mock", key: "isolated-key", enabled: true }]);
    await assert.rejects(host.call("aiRecommend", [{ id: base.id, version: 4 }]), /setup_not_found/);
    assert.equal(sent.length, 0, "unknown versions never reach the provider");
    const baseRef = { id: base.id, version: base.version };
    const advice = await host.call("aiRecommend", [baseRef]);
    assert.equal(advice.ok, true);
    assert.equal(advice.recommendation.provider, "openrouter");
    assert.equal(advice.recommendation.model, "fixture/mock");
    assert.deepEqual(advice.recommendation.setupRef, baseRef);
    const prompt = JSON.parse(sent[1].messages.find((message) => message.role === "user").content);
    assert.equal(prompt.savedVersion.version, 2);
    assert.equal(prompt.savedVersion.indicators.fastPeriod, 19);
    assert.equal(Object.hasOwn(prompt.savedVersion, "fixedStakes"), false);
    assert.ok(!JSON.stringify(sent).includes("isolated-key"));
    assert.ok(!JSON.stringify(sent).includes("priorApproximateBacktests"), "validation data is not disclosed to the model");
    await assert.rejects(host.call("aiCreateSetup", [{ recommendationId: advice.recommendation.id, name: "Candidate" }]), /ai_confirmation_required/);
    const candidate = await host.call("aiCreateSetup", [{ recommendationId: advice.recommendation.id, name: "Candidate", confirm: true }]);
    const candidateRef = candidate.candidateSetup;
    assert.notEqual(candidateRef.id, base.id);
    assert.equal(candidateRef.version, 1);
    const candidateVersion = host.setupStore.getVersion(candidateRef.id, candidateRef.version);
    assert.deepEqual(candidateVersion.settings, { ...base.settings, fastPeriod: 24 });
    assert.equal(candidateVersion.signalTimeframe, base.signalTimeframe);
    assert.equal(candidateVersion.marketTimeframe, base.marketTimeframe);
    assert.deepEqual(host.setupStore.listSetups().find((item) => item.id === base.id).versions, [active, base, newer]);
    assert.equal(host.engine.activeSetupSnapshot().id, active.id);
    assert.equal(host.engine.activeSetupSnapshot().version, active.version);
    assert.equal(host.engine.settings.fastPeriod, 20);
    assert.equal(host.engine.running, false);
    const validation = await host.call("aiBacktest", [{ recommendationId: advice.recommendation.id, startingBalance: 1000 }]);
    assert.equal(validation.ok, true);
    assert.equal(validation.outOfSample.validationBars, 300);
    assert.equal(validation.run.datasetHash, validation.baselineRun.datasetHash, "base and candidate share the exact validation dataset");
    assert.equal(validation.run.period.fromTs, validation.baselineRun.period.fromTs);
    assert.equal(validation.baselineRun.setup.fingerprint, base.fingerprint);
    assert.equal(validation.run.setup.fingerprint, candidateVersion.fingerprint);
    assert.deepEqual(validation.baselineRun.setup.settings, base.settings);
    assert.deepEqual(validation.run.setup.settings, candidateVersion.settings);
    assert.equal(validation.run.approximate, true);
    await host.setResearchContext({ active: true });
    const paper = await host.call("startPaperRuns", [{ setups: [baseRef, candidateRef], startingBalance: "423.15" }]);
    assert.equal(paper.streams, 1);
    assert.equal(paper.runs.length, 2);
    assert.notEqual(paper.runs[0].id, paper.runs[1].id);
    for (const [run, version] of paper.runs.map((run, index) => [run, [base, candidateVersion][index]])) {
      assert.equal(run.setup.fingerprint, version.fingerprint);
      assert.equal(run.setup.version, version.version);
      assert.deepEqual(run.setup.settings, version.settings);
      assert.equal(run.startingBalance, "423.15");
    }
    host.dispose();
    host = new ExecutionHost({ userDataDir: root, engineOptions: { market: { bars: [], on() {}, start() {}, stop() {} }, live: { configure() {} }, aiRequest: request } });
    const state = await host.call("aiStatus");
    assert.equal(state.recommendations[0].model, "fixture/mock");
    assert.equal(state.recommendations[0].status, "candidate_created");
    assert.deepEqual(state.recommendations[0].setupRef, baseRef);
    assert.deepEqual(state.recommendations[0].candidateSetup, candidateRef);
    assert.deepEqual(host.setupStore.getVersion(candidateRef.id, candidateRef.version), candidateVersion);
    assert.deepEqual(host.setupStore.listSetups().find((item) => item.id === base.id).versions, [active, base, newer]);
    assert.ok(!JSON.stringify(state).includes("isolated-key"));
    assert.equal(host.engine.activeSetupSnapshot().id, active.id);
    assert.equal(host.engine.activeSetupSnapshot().version, active.version);
    console.log("AI saved version, candidate approval, holdout, parallel Paper and restart tests ok");
  } finally { host.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
