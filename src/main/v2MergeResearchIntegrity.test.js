"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DEFAULTS } = require("./settingsStore");
const { SetupStore, SETUP_FIELDS, fingerprint } = require("./setupStore");
const { ResearchStore } = require("./researchStore");
const { ResearchRunner } = require("./researchRunner");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "v2-merge-research-"));
try {
  const timeframe = "1h";
  const settings = Object.fromEntries(SETUP_FIELDS.filter((key) => !["entryStyle", "holdSeconds"].includes(key))
    .map((key) => [key, DEFAULTS[key]]));
  settings.timeframe = timeframe;
  const timeframes = { signalTimeframe: timeframe, marketTimeframe: timeframe };
  const name = "V2 legacy";
  const exportV1 = { schemaVersion: 1, name, settings, ...timeframes };
  const store = new SetupStore(root);
  const saved = store.importSetup({ json: JSON.stringify(exportV1) });
  const reopened = new SetupStore(root).getVersion(saved.id, saved.version);
  assert.deepEqual(reopened.settings, { ...settings, entryStyle: "market", holdSeconds: 45 });
  assert.equal(reopened.fingerprint, fingerprint(reopened.settings, timeframe, timeframe));
  assert.throws(() => store.importSetup({ json: JSON.stringify({ ...exportV1, settings: { ...settings, holdSeconds: null } }) }), /invalid_setup_holdSeconds/);

  const oldHash = fingerprint(settings, timeframe, timeframe);
  const legacySetup = { ...reopened, settings: { ...settings }, fingerprint: oldHash };
  const run = { id: crypto.randomUUID(), mode: "paper", status: "stopped", startingBalance: 30,
    setup: legacySetup, bars: [], trades: [], createdAt: new Date().toISOString(), approximate: true,
    paperState: { balance: 0, startingBalance: 30, openBet: null,
      risk: { step: 1, consecutiveLosses: 0, seriesLossUsd: 0, halted: false, lotConfirmed: true } } };
  const researchPath = path.join(root, "research.json");
  function writeRun() { fs.writeFileSync(researchPath, JSON.stringify({ version: 1, runs: [run] }), { mode: 0o600 }); }
  writeRun();
  assert.equal(new ResearchStore(root).value.runs[0].setup.fingerprint, reopened.fingerprint);
  const runner = new ResearchRunner({ root, setupStore: store });
  try { assert.equal(runner.researchStatus().runs[0].balance, 0); } finally { runner.dispose(); }
  legacySetup.settings.fastPeriod += 1;
  writeRun();
  assert.throws(() => new ResearchStore(root), /research_store_corrupt/);
  fs.writeFileSync(path.join(root, "setups.json"), JSON.stringify({ version: 1, activeSetup: null,
    setups: [{ id: saved.id, name, versions: [legacySetup] }] }));
  assert.throws(() => new SetupStore(root), /invalid_setup_field|setup_store_corrupt/);
  console.log("V2 exports import with explicit defaults, while legacy setup and research hashes are verified before migration");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
