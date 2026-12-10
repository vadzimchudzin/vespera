"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { normalizeSettings } = require("../shared/settings");
const { DEFAULTS } = require("./settingsStore");
const { SETUP_FIELDS, fingerprint } = require("./setupStore");
const { ResearchStore } = require("./researchStore");

const roots = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-research-upgrade-"));
  roots.push(dir);
  return dir;
}

/** A run saved before entryStyle/holdSeconds existed: its setup copy predates both fields. */
function legacyRun() {
  const settings = normalizeSettings({ ...DEFAULTS, symbol: "BTCUSDT", timeframe: "1h" }, {}, { strict: false });
  const setup = Object.fromEntries(SETUP_FIELDS.map((key) => [key, settings[key]]));
  delete setup.entryStyle;
  delete setup.holdSeconds;
  return {
    id: crypto.randomUUID(),
    mode: "paper",
    status: "complete",
    setup: {
      settings: setup,
      fingerprint: fingerprint(setup, "1h", "1h"),
      signalTimeframe: "1h",
      marketTimeframe: "1h",
      version: 1,
    },
    startingBalance: 10,
    trades: [],
    bars: [],
    approximate: false,
    createdAt: new Date().toISOString(),
  };
}

function checkLegacyRunsAreUpgraded() {
  const root = tempDir();
  fs.writeFileSync(path.join(root, "research.json"), JSON.stringify({ version: 1, runs: [legacyRun()] }), { mode: 0o600 });

  const store = new ResearchStore(root);
  const [saved] = store.value.runs;
  assert.equal(Object.keys(saved.setup.settings).length, SETUP_FIELDS.length, "the read fills every current setup field");
  assert.equal(saved.setup.settings.entryStyle, "market", "a missing entryStyle falls back to the market entry");
  assert.equal(saved.setup.settings.holdSeconds, 45, "a missing holdSeconds falls back to the default hold");
  assert.equal(fingerprint(saved.setup.settings, "1h", "1h"), saved.setup.fingerprint, "the upgrade recomputes the fingerprint it invalidated");
  console.log("Research runs saved before a setup field existed are upgraded on read");
}

try {
  checkLegacyRunsAreUpgraded();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
}
