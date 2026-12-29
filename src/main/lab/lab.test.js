"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const R = require("./rules");
const B = require("./backtest");
const { LabStore } = require("./store");
const { Lab, CERT } = require("./lab");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "vsp-lab-"));
const DAY = 86400000;

// a deterministic random source
function rng(seed) { let x = seed; return () => { x = (x * 48271) % 2147483647; return x / 2147483647; }; }

// n resolved markets: YES quoted at `price` for two days, winning with probability `p`
function markets(n, price, p, { cat = "sports", random = rng(7), from = 1700000000, prefix = "m" } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const start = from + i * 3600;
    return { id: `${prefix}${i}`, event: `${prefix}e${i}`, cat, closed: start + 48 * 3600, end: start + 48 * 3600, rate: 0, exp: 1,
      res: random() < p ? 1 : 0, points: Array.from({ length: 48 }, (_, h) => [start + h * 3600, price]) };
  });
}

async function main() {
  // --- rules ------------------------------------------------------------------------------------------------------
  {
    const rule = R.normalize({ cat: "sports", side: "yes", price: [0.55, 0.65] });
    assert.ok(rule);
    assert.strictEqual(R.ruleId(rule), R.ruleId(R.normalize({ price: [0.55, 0.65], side: "yes", cat: "sports" })), "one identity per rule");
    assert.strictEqual(R.normalize({ cat: "sports", price: [0.5, 0.9] }), null, "only the lab's vocabulary");
    assert.strictEqual(R.normalize({ side: "maybe" }), null);
    const o = { cat: "sports", yes: true, price: 0.6, left: 10, age: 5, move24: null, vol24: null };
    assert.ok(R.matches(rule, o));
    assert.ok(!R.matches({ ...rule, move: "up" }, o), "an unknown move never matches");
    const tested = new Set();
    const random = rng(3);
    for (let round = 0; round < 30; round++) {
      const batch = R.generate({ tested, leads: [rule], count: 100, random });
      assert.ok(batch.length > 0, "the generator keeps finding new rules");
      for (const b of batch) { assert.ok(!tested.has(b.id), "never twice"); tested.add(b.id); }
    }
  }

  // --- backtest: a real edge passes, a fair price and a few lucky wins do not ------------------------------------
  {
    const rule = R.normalize({ side: "yes", price: [0.55, 0.65] });
    const edge = B.split(markets(600, 0.6, 0.75).map(B.prepare));
    assert.ok(B.judge(rule, edge, 1).pass, "75% wins at 61 cents");
    const fair = B.split(markets(600, 0.6, 0.6).map(B.prepare));
    assert.ok(!B.judge(rule, fair, 1).pass, "no edge at a fair price");
    assert.ok(B.zFor(0.05 / 5000) > B.zFor(0.05), "the bar rises with every look");
    assert.ok(B.stats(Array(30).fill(0.05)).t < 2, "favourites that have not lost yet are not certain");
    assert.strictEqual(B.tradeReturn({ price: 0.99, yes: true, rule, res: 1, rate: 0, exp: 1 }), null);
    // one trade per event
    const same = markets(100, 0.6, 1).map((m) => B.prepare({ ...m, event: "one" }));
    assert.strictEqual(B.run(rule, same).length, 1);
  }

  // --- storage survives damage -------------------------------------------------------------------------------------
  {
    const root = tmp(), store = new LabStore(root);
    store.save({ n: 1 });
    store.save({ n: 2 });
    fs.writeFileSync(store.registryFile, "{broken");
    const got = store.load((d) => typeof d.n === "number");
    assert.deepStrictEqual([got.data.n, got.recovered], [1, "registry_damaged"], "the backup takes over");
    assert.ok(fs.readdirSync(root).some((f) => f.includes("corrupt")), "the damaged file is kept");
    store.appendHistory([{ id: "a", points: [] }]);
    fs.appendFileSync(store.historyFile, '{"id":"b","poi');
    store.appendHistory([{ id: "c", points: [] }]);
    assert.deepStrictEqual([...(await store.readHistory()).keys()], ["a", "c"], "a cut line costs only itself");
    assert.ok(store.lock() && store.lock());
    fs.writeFileSync(store.lockFile, "1");
    assert.ok(!store.lock(), "a second process is refused");
    fs.writeFileSync(store.lockFile, "999999999");
    assert.ok(store.lock(), "a dead process does not keep the lock");
    store.unlock();
  }

  // --- the whole loop: collect, find, watch, certify, trade on paper, retire ---------------------------------------
  {
    const root = tmp(), clock = { t: 1800000000000 };
    const rows = markets(600, 0.6, 0.78);
    const live = { open: [], resolved: new Map() };
    let fail = true;
    const data = {
      async closedPage() {
        if (fail) { fail = false; const e = new Error("x"); e.code = "agents_timeout"; throw e; }
        return { next: "", markets: rows.map((r) => ({ id: r.id, event: r.event, cat: r.cat, tokens: [r.id, `${r.id}n`], prices: [r.res, 1 - r.res],
          start: r.points[0][0], end: r.end, closedAt: r.closed, rate: 0, exp: 1 })) };
      },
      async history(token) { return rows.find((r) => r.id === token)?.points || []; },
      async openPage() { return { next: "", markets: live.open }; },
      async markets(ids) { return ids.filter((id) => live.resolved.has(id)).map((id) => live.resolved.get(id)); },
    };
    const lab = new Lab({ root, data, now: () => clock.t, random: rng(11), autoRun: false, config: { minMarkets: 500 } });
    assert.ok(lab.start());
    await lab.cycle();
    assert.strictEqual(lab.summary().errors.collect, "agents_timeout", "a failing source is reported, not fatal");
    clock.t += 3 * 60000;
    await lab.cycle();
    assert.strictEqual(lab.history.size, 600);
    clock.t += 6 * 60000;
    await lab.cycle();
    const rule = R.normalize({ side: "yes", price: [0.55, 0.65] });
    lab.tryRule({ id: R.ruleId(rule), rule, source: "test" }, await lab._sets());
    const found = Object.values(lab.state.rules).filter((h) => h.stage === "forward");
    assert.ok(found.length > 0, "the lab finds the planted edge");
    assert.strictEqual(lab.tryRule({ id: R.ruleId(rule), rule }, await lab._sets()), null, "the answer is remembered");

    // forward: the first scan only notes what is already there
    const h = lab.state.rules[R.ruleId(rule)] || found[0];
    lab.state.rules = { [h.id]: h };
    h.rule = rule;
    const open = (id) => ({ id, event: `ev-${id}`, cat: "sports", tokens: [id, `${id}n`], start: clock.t / 1000 - 7200, end: clock.t / 1000 + 86400,
      bid: 0.59, ask: 0.61, rate: 0, exp: 1, accepting: true, question: id, slug: id, prices: [0.6, 0.4] });
    live.open = [open("old")];
    await lab._scan(lab.generation);
    assert.strictEqual(h.fwd.open.length, 0);
    live.open = [open("old"), open("new")];
    await lab._scan(lab.generation);
    assert.deepStrictEqual(h.fwd.open.map((p) => [p.market, p.stake]), [["new", 0]], "watched, not paid for");
    live.resolved.set("new", { id: "new", closed: true, prices: [1, 0] });
    await lab._settle(lab.generation);
    assert.strictEqual(h.fwd.returns.length, 1);
    assert.strictEqual(lab.state.book.settled, 0);

    // certification needs trades, days and significance
    h.fwd.returns = Array.from({ length: CERT.n }, (_, i) => (i % 5 ? 0.6 : -1));
    h.fwd.times = h.fwd.returns.map(() => clock.t);
    lab.review();
    assert.strictEqual(h.stage, "forward", "one day is not a record");
    h.fwd.times[0] = clock.t - (CERT.days + 1) * DAY;
    lab.review();
    assert.strictEqual(h.stage, "certified");
    live.open = [open("old"), open("new"), open("paid")];
    await lab._scan(lab.generation);
    assert.strictEqual(h.fwd.open.find((p) => p.market === "paid").stake, 20, "a certified rule trades");

    // the record turns: retired, and the money already out is still followed home
    h.fwd.returns = h.fwd.returns.concat(Array(CERT.lastN).fill(-1));
    lab.review();
    assert.strictEqual(h.stage, "retired");
    live.resolved.set("paid", { id: "paid", closed: true, prices: [0, 1] });
    await lab._settle(lab.generation);
    assert.deepStrictEqual([lab.state.book.settled, lab.state.book.pnl], [1, -20]);
    lab.stop();

    // a restart picks up where it left off
    const again = new Lab({ root, data, now: () => clock.t, autoRun: false });
    again.start();
    assert.strictEqual(again.state.book.pnl, -20);
    assert.ok(again.summary().tested > 0);
    again.stop();
  }

  // --- wired into the desk: runs with it, stops with it, shows in status and in Telegram ---------------------------
  {
    const { AgentDesk } = require("../agents/desk");
    const { labText } = require("../agents/report");
    const calls = [];
    const fake = { running: false, start() { this.running = true; calls.push("start"); }, stop() { this.running = false; calls.push("stop"); },
      summary: () => ({ running: fake.running, history: 10, target: 6000, needed: 1500, tested: 3, counts: { forward: 1 }, book: { pnl: 0, exposure: 0 },
        rules: [{ stage: "forward", text: "rule text", forward: null, open: 0 }], errors: {} }) };
    const offline = { async json() { throw new Error("offline"); }, async text() { throw new Error("offline"); } };
    const desk = new AgentDesk({ root: tmp(), net: offline, lanes: {}, lab: fake, locale: () => "ru" });
    desk.setContext({ active: true });
    assert.ok(!fake.running, "the lab waits for the desk");
    desk.start();
    assert.ok(fake.running);
    assert.match(labText(desk.status().lab, "ru"), /rule text/);
    desk.kill();
    assert.ok(!fake.running, "the emergency stop reaches the lab");
    desk.resume();
    desk.dispose();
    assert.ok(!fake.running);
  }

  console.log("lab.test.js ok");
}

main().catch((error) => { console.error(error); process.exit(1); });
