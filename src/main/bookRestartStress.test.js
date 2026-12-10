"use strict";
process.env.TZ = "UTC";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, mock } = require("node:test");
const { ExecutionHost } = require("./executionHost");
const options = { market: { on() {}, stop() {}, bars: [] }, live: {} };

test("server default Paper reset retains the last configured balance, even after a partial save", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-book-reset-"));
  const make = () => new ExecutionHost({ userDataDir: dir, direct: true, engineOptions: options });
  let host = make();
  t.after(() => { host.dispose(); fs.rmSync(dir, { force: true, recursive: true }); });
  await host.call("resetPaper", ["242.42"]);
  await host.call("resetPaper", []);
  assert.equal(host.engine.paper.balance.toFixed(2), "242.42");
  host.store.save = () => { throw Error("synthetic settings write failure"); };
  await assert.rejects(host.call("resetPaper", ["333.33"]), /settings write failure/);
  host.engine.journal.write({ type: "settled", status: "loss", pnl: "-1.00", balanceAfter: "332.33" });
  host.dispose(); host = make();
  assert.equal(host.engine.paper.balance.toFixed(2), "332.33");
  await host.call("resetPaper", []);
  assert.equal(host.engine.paper.balance.toFixed(2), "333.33");
});

test("server Paper reset, failed checkpoints and restart do not alter Auto daily P&L", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vespera-book-cycles-"));
  const make = () => new ExecutionHost({ userDataDir: dir, direct: true, engineOptions: options });
  let host = make();
  t.after(() => { host.dispose(); fs.rmSync(dir, { force: true, recursive: true }); mock.timers.reset(); });
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T18:00:00Z") });
  let live = 0, dry = 0;
  await host.call("saveSettings", [{ dailyLossLimitUsd: 1000 }]);
  for (let i = 0; i < 40; i++) {
    if (i > 0 && i % 6 === 0) { mock.timers.tick(24 * 60 * 60 * 1000); live = dry = 0; }
    await host.call("setMode", ["auto"]);
    await host.call("saveSettings", [{ dryRun: false }]);
    const cents = (i * 41) % 251 + 1;
    const pnl = (cents / 100).toFixed(2);
    host.engine.journal.write({ type: "settled", mode: "auto", dryRun: false, status: "loss", pnl: `-${pnl}`, settlementStatus: "final" });
    live -= cents;
    assert.equal(host.engine.todayPnl().toFixed(2), (live / 100).toFixed(2));
    await host.call("saveSettings", [{ dryRun: true }]);
    host.engine.journal.write({ type: "settled", mode: "auto", dryRun: true, status: "win", pnl });
    dry += cents;
    assert.equal(host.engine.todayPnl().toFixed(2), (dry / 100).toFixed(2));
    await host.call("setMode", ["paper"]);
    host.engine.journal.write({ type: "settled", status: "loss", pnl: `-${pnl}` });
    assert.equal(host.engine.todayPnl().toFixed(2), `-${pnl}`);
    const atomic = host.engine.journal._atomicJson;
    host.engine.journal._atomicJson = () => { throw Error("synthetic checkpoint failure"); };
    await assert.rejects(host.call("resetPaper", ["300"]), /checkpoint failure/);
    assert.equal(host.engine.todayPnl().toFixed(2), `-${pnl}`);
    host.engine.journal._atomicJson = atomic;
    await host.call("resetPaper", ["300"]);
    host.dispose(); host = make();
    assert.equal(host.engine.todayPnl(), 0);
    assert.equal(host.engine.paper.balance.toFixed(2), "300.00");
    await host.call("setMode", ["auto"]);
    assert.equal(host.engine.todayPnl().toFixed(2), (dry / 100).toFixed(2));
    await host.call("saveSettings", [{ dryRun: false }]);
    assert.equal(host.engine.todayPnl().toFixed(2), (live / 100).toFixed(2));
    await host.call("setMode", ["paper"]);
  }
});
