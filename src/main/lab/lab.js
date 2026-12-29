"use strict";

// The hypothesis lab: collects every resolved market, invents rules, tests each on history it has not learned from,
// then watches the survivors on live asks. A rule trades the lab's paper portfolio only after its own forward record
// certifies it, and loses that right when the record turns. Nothing here can place a real order.
//
//   history → backtest (train, then test with a rising bar) → forward (watched) → certified (paper money) → retired

const { LabStore } = require("./store");
const { createData } = require("./data");
const { createNet } = require("../agents/net");
const R = require("./rules");
const B = require("./backtest");

const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const DEFAULTS = Object.freeze({
  targetMarkets: 6000,      // resolved markets kept (oldest dropped)
  minMarkets: 1500,         // no rule is judged on less history
  rulesPerRound: 100,
  maxForward: 60,
  capitalUsd: 1000, stakeUsd: 20, maxExposurePct: 50,
  maxSpread: 0.05,
  historyPerScan: 300,      // live histories fetched for rules that look at movement
});
const EVERY = Object.freeze({ collect: 30 * MIN, explore: 5 * MIN, scan: 30 * MIN, settle: 30 * MIN, propose: DAY });
const CERT = Object.freeze({ n: 50, days: 7, t: 2.5, dropN: 30, weakN: 80, weakT: 1, lastN: 40, staleDays: 45 });
const short = (s) => (s ? { n: s.n, mean: +s.mean.toFixed(4), t: +s.t.toFixed(2), win: +s.win.toFixed(3) } : null);
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function pool(items, width, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

const fresh = (now) => ({
  version: 1, createdAt: now, tested: {}, looks: 0, rules: {},
  book: { pnl: 0, settled: 0, wins: 0 },
  collect: { cursor: "", done: false },
  log: [],
});
const valid = (d) => d && d.version === 1 && d.tested && d.rules && d.book && d.collect && Array.isArray(d.log);

class Lab {
  constructor({ root, net, data, now = () => Date.now(), random = Math.random, propose = null, onEvent = () => {}, config = {}, autoRun = true } = {}) {
    this.now = now;
    this.random = random;
    this.propose = propose;
    this.onEvent = onEvent;
    this.autoRun = autoRun;
    this.config = { ...DEFAULTS, ...config };
    this.data = data || createData(net || createNet());
    this.store = new LabStore(root, { now });
    this.state = null;
    this.history = null;      // Map id → market row
    this.dataset = null;      // prepared and split
    this.datasetSize = -1;
    this.running = false;
    this.busy = null;
    this.timer = null;
    this.last = {};
    this.errors = {};
    this.generation = 0;
  }

  // --- life cycle -------------------------------------------------------------------------------------------------
  _open() {
    if (this.state) return;
    const { data, recovered } = this.store.load(valid);
    this.state = data || fresh(this.now());
    if (recovered) this._log("recovered", recovered);
  }

  start() {
    if (this.running) return true;
    try {
      if (!this.store.lock()) { this.errors.lock = { code: "lab_in_use", at: this.now(), count: 1 }; return false; }
      delete this.errors.lock;
      this._open();
    } catch (error) { this._fail("open", error); return false; }
    this.running = true;
    this.generation += 1;
    if (this.autoRun) this._schedule(1000);
    return true;
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.generation += 1;
    clearTimeout(this.timer);
    this.timer = null;
    this._save();
    this.store.unlock();
  }

  reset() {
    const was = this.running;
    this.stop();
    this._open();
    this.state = fresh(this.now());
    this.last = {}; this.errors = {};
    this._save();
    if (was) this.start();
  }

  _schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.cycle().catch((error) => this._fail("cycle", error)).finally(() => {
      if (this.running) this._schedule(15000);
    }), ms);
    this.timer.unref?.();
  }

  // Runs what is due, one task at a time. A failing task backs off (up to an hour) and never stops the others.
  async cycle() {
    if (!this.running || this.busy) return;
    const generation = this.generation;
    for (const name of ["collect", "explore", "scan", "settle", "propose"]) {
      if (generation !== this.generation) return;
      const failed = this.errors[name];
      let every = EVERY[name];
      if (name === "collect" && this._collecting()) every = MIN;
      if (failed) every = Math.min(HOUR, MIN * 2 ** Math.min(failed.count, 6));
      const last = this.last[name];
      if (last != null && this.now() - last < every) continue;
      this.busy = name;
      let done;
      try {
        done = await this[`_${name}`](generation);
        delete this.errors[name];
      } catch (error) { this._fail(name, error); } finally {
        this.busy = null;
        if (done !== false) this.last[name] = this.now();   // false: not ready yet, do not wait a whole period
      }
      if (generation !== this.generation) return;
      this._save();
    }
  }

  _fail(name, error) {
    const code = typeof error?.code === "string" ? error.code : String(error?.message || "error").slice(0, 120);
    const count = (this.errors[name]?.count || 0) + 1;
    this.errors[name] = { code, at: this.now(), count };
    if (count === 1) this._log("error", `${name}: ${code}`);
  }

  _save() {
    if (!this.state) return;
    try { this.store.save(this.state); delete this.errors.save; } catch (error) { this.errors.save = { code: error.code || "write_failed", at: this.now(), count: 1 }; }
  }

  _log(kind, text) {
    this.state.log.push({ at: this.now(), kind, text });
    if (this.state.log.length > 200) this.state.log.splice(0, this.state.log.length - 200);
  }

  // --- history ----------------------------------------------------------------------------------------------------
  _collecting() { return !this.state.collect.done && (this.history?.size || 0) < this.config.targetMarkets; }

  async _loadHistory() {
    if (!this.history) this.history = await this.store.readHistory();
    return this.history;
  }

  // A resolved two-outcome market that lived long enough for hourly prices to say anything.
  _usable(m) {
    const [a, b] = m.prices;
    return m.tokens.length === 2 && a != null && b != null && Math.abs(a + b - 1) < 0.01 &&
      m.closedAt && m.end && m.start && m.closedAt - m.start >= 12 * 3600;
  }

  async _collect(generation) {
    const history = await this._loadHistory();
    const added = [];
    const take = async (markets) => {
      const wanted = markets.filter((m) => this._usable(m) && !history.has(m.id));
      await pool(wanted, 8, async (m) => {
        const points = await this.data.history(m.tokens[0]);
        const row = { id: m.id, event: m.event, cat: m.cat, closed: m.closedAt, end: m.end, res: m.prices[0], rate: m.rate, exp: m.exp,
          points: points.filter((p) => p[0] < m.closedAt) };
        history.set(row.id, row);
        added.push(row);
      });
    };
    try {
      // what resolved since the last visit
      let cursor = "";
      for (let i = 0; i < 20 && history.size && generation === this.generation; i++) {
        const page = await this.data.closedPage(cursor);
        const before = added.length;
        await take(page.markets);
        cursor = page.next;
        if (!cursor || added.length === before) break;
      }
      // further into the past, a few pages at a time
      for (let i = 0; i < 30 && this._collecting() && generation === this.generation; i++) {
        const page = await this.data.closedPage(this.state.collect.cursor);
        await take(page.markets);
        this.state.collect.cursor = page.next;
        if (!page.next) this.state.collect.done = true;
        if (added.length >= 400) break;
      }
    } finally {
      this.store.appendHistory(added);
      if (history.size > this.config.targetMarkets * 1.2) {
        const keep = [...history.values()].sort((a, b) => b.closed - a.closed).slice(0, this.config.targetMarkets);
        this.history = new Map(keep.map((r) => [r.id, r]));
        this.store.rewriteHistory(keep);
      }
    }
  }

  // --- backtest ---------------------------------------------------------------------------------------------------
  async _sets() {
    const history = await this._loadHistory();
    if (this.dataset && history.size < this.datasetSize * 1.05 && history.size >= this.datasetSize) return this.dataset;
    const prepared = [];
    let i = 0;
    for (const row of history.values()) {
      const m = B.prepare(row);
      if (m) prepared.push(m);
      if (++i % 200 === 0) await tick();
    }
    this.dataset = B.split(prepared);
    this.datasetSize = history.size;
    return this.dataset;
  }

  async _explore(generation) {
    const history = await this._loadHistory();
    if (history.size < this.config.minMarkets) return;
    const sets = await this._sets();
    const leads = Object.values(this.state.rules).filter((h) => h.stage === "forward" || h.stage === "certified").map((h) => h.rule);
    const tested = new Set(Object.keys(this.state.tested));
    const batch = R.generate({ tested, leads, count: this.config.rulesPerRound, random: this.random });
    for (const item of batch) {
      await tick();
      if (generation !== this.generation) return;
      this.tryRule(item, sets);
    }
  }

  // Judges one rule and remembers the answer, so it is never tried twice.
  tryRule({ id, rule, source }, sets) {
    if (this.state.tested[id]) return null;
    const verdict = B.judge(rule, sets, this.state.looks + 1);
    if (verdict.looked) this.state.looks += 1;
    this.state.tested[id] = verdict.pass ? 2 : verdict.looked ? 1 : 0;
    if (!verdict.pass) return verdict;
    const watched = Object.values(this.state.rules).filter((h) => h.stage === "forward");
    if (watched.length >= this.config.maxForward) {
      const weakest = watched.filter((h) => !h.fwd.returns.length).sort((a, b) => a.test.t - b.test.t)[0];
      if (!weakest || weakest.test.t >= verdict.test.t) return verdict;
      delete this.state.rules[weakest.id];
    }
    this.state.rules[id] = {
      id, rule, source, stage: "forward", since: this.now(), train: short(verdict.train), test: short(verdict.test), need: +verdict.need.toFixed(2),
      fwd: { primed: false, seen: [], open: [], returns: [], times: [] },
    };
    this._log("found", R.describe(rule));
    return verdict;
  }

  // Ideas from outside (an AI): only rules in the lab's vocabulary, judged like any other.
  async _propose() {
    if (!this.propose) return;
    const history = await this._loadHistory();
    if (history.size < this.config.minMarkets) return false;
    const ideas = await this.propose(this.summary());
    if (ideas === false) return false;
    const sets = await this._sets();
    for (const raw of (Array.isArray(ideas) ? ideas : []).slice(0, 20)) {
      const rule = R.normalize(raw);
      if (rule) this.tryRule({ id: R.ruleId(rule), rule, source: "ai" }, sets);
      await tick();
    }
  }

  // --- forward test -----------------------------------------------------------------------------------------------
  _active() { return Object.values(this.state.rules).filter((h) => h.stage === "forward" || h.stage === "certified"); }

  // rules with something still open: the watched ones and any dropped rule with paper money out
  _holding() { return Object.values(this.state.rules).filter((h) => h.fwd.open.length); }

  _exposure() {
    return this._holding().reduce((sum, h) => sum + h.fwd.open.reduce((s, p) => s + (p.stake || 0), 0), 0);
  }

  async _scan(generation) {
    const active = this._active();
    if (!active.length) return;
    const now = this.now() / 1000, histories = new Map();
    let budget = this.config.historyPerScan, cursor = "";
    const seen = new Map(active.map((h) => [h.id, new Set(h.fwd.seen)]));
    for (let pages = 0; pages < 400; pages++) {
      const page = await this.data.openPage(cursor);
      if (generation !== this.generation) return;
      for (const m of page.markets) {
        if (!m.accepting || m.tokens.length !== 2 || !m.start || !(m.end > now + 3600) || m.bid == null || m.ask == null) continue;
        if (!(m.ask > m.bid && m.ask - m.bid <= this.config.maxSpread)) continue;
        const mid = (m.bid + m.ask) / 2;
        const base = { cat: m.cat, left: (m.end - now) / 3600, age: (now - m.start) / 3600 };
        const sides = [{ ...base, yes: true, price: mid }, { ...base, yes: false, price: 1 - mid }];
        for (const h of active) {
          if (seen.get(h.id).has(m.event)) continue;
          // everything that does not need the price history first
          if (!sides.some((o) => R.matches({ ...h.rule, move: null, vol: null }, o))) continue;
          let observed = sides;
          if (h.rule.move || h.rule.vol) {
            let points = histories.get(m.id);
            if (!points) {
              if (budget <= 0) continue;
              budget -= 1;
              try { points = await this.data.history(m.tokens[0]); } catch { continue; }
              histories.set(m.id, points);
            }
            const before = points.length && now - points[0][0] >= 24 * 3600 ? B.priceAt(points, now - 24 * 3600) : null;
            const move = before == null ? null : mid - before, vol24 = B.volAt(points.concat([[now, mid]]), now);
            observed = sides.map((o) => ({ ...o, vol24, move24: move == null ? null : o.yes ? move : -move }));
          }
          const side = observed.find((o) => R.matches(h.rule, o));
          if (!side) continue;
          seen.get(h.id).add(m.event);
          // the first pass only notes what already matched: the backtest buys on the first match, so must the live test
          if (h.fwd.primed) this._enter(h, m, side.yes);
        }
      }
      cursor = page.next;
      if (!cursor) break;
    }
    for (const h of active) {
      h.fwd.seen = [...seen.get(h.id)].slice(-20000);
      h.fwd.primed = true;
    }
  }

  _enter(h, m, yes) {
    const ask = yes ? m.ask : 1 - m.bid;
    if (!(ask > 0.005 && ask < 0.995)) return;
    const cost = ask + B.feePerShare(ask, m.rate, m.exp);
    const position = { market: m.id, event: m.event, question: m.question, slug: m.slug, yes, ask, cost, rate: m.rate, exp: m.exp, at: this.now(), stake: 0 };
    if (h.stage === "certified") {
      const held = this._holding().some((x) => x.fwd.open.some((p) => p.stake && p.market === m.id));
      const room = (this.config.maxExposurePct / 100) * this.config.capitalUsd - this._exposure();
      if (!held && room >= this.config.stakeUsd && this.state.book.pnl > -0.15 * this.config.capitalUsd) {
        position.stake = this.config.stakeUsd;
        this._trade({ op: "buy", rule: h.id, market: m.id, question: m.question, yes, ask, stake: position.stake });
      }
    }
    h.fwd.open.push(position);
  }

  _trade(row) {
    try { this.store.trade({ at: this.now(), ...row }); } catch (error) { this._fail("journal", error); }
    try { this.onEvent({ kind: "lab_trade", ...row }); } catch { /* events never stop the lab */ }
  }

  async _settle(generation) {
    const active = this._holding();
    const ids = [...new Set(active.flatMap((h) => h.fwd.open.map((p) => p.market)))];
    if (ids.length) {
      const markets = new Map((await this.data.markets(ids)).map((m) => [m.id, m]));
      if (generation !== this.generation) return;
      for (const h of active) {
        h.fwd.open = h.fwd.open.filter((p) => {
          const m = markets.get(p.market);
          if (!m) return true;
          let proceeds = null;
          if (m.closed) {
            const [a, b] = m.prices;
            if (a == null || b == null || Math.abs(a + b - 1) > 0.01) return true;   // not resolved yet
            proceeds = p.yes ? a : b;
          } else if (h.rule.exit === "24h" && this.now() - p.at >= DAY && m.bid != null && m.ask != null) {
            const bid = p.yes ? m.bid : 1 - m.ask;
            proceeds = Math.max(0, bid - B.feePerShare(bid, p.rate, p.exp));
          }
          if (proceeds == null) return true;
          this._book(h, p, (proceeds - p.cost) / p.cost);
          return false;
        });
      }
    }
    this.review();
  }

  _book(h, p, r) {
    h.fwd.returns = h.fwd.returns.concat(+r.toFixed(5)).slice(-500);
    h.fwd.times = h.fwd.times.concat(this.now()).slice(-500);
    if (!p.stake) return;
    const pnl = +(p.stake * r).toFixed(2);
    this.state.book.pnl = +(this.state.book.pnl + pnl).toFixed(2);
    this.state.book.settled += 1;
    if (pnl > 0) this.state.book.wins += 1;
    this._trade({ op: "close", rule: h.id, market: p.market, question: p.question, pnl });
  }

  // Promotes what earned it on live prices and drops what did not.
  review() {
    for (const h of this._active()) {
      const s = B.stats(h.fwd.returns), span = h.fwd.times.length ? this.now() - h.fwd.times[0] : 0;
      let to = null, why = null;
      if (h.stage === "forward") {
        if (s.n >= CERT.n && span >= CERT.days * DAY && s.mean > 0 && s.t >= CERT.t) to = "certified";
        else if (s.n >= CERT.dropN && s.mean <= 0) { to = "rejected"; why = "forward_loses"; }
        else if (s.n >= CERT.weakN && s.t < CERT.weakT) { to = "rejected"; why = "forward_weak"; }
        else if (this.now() - h.since > CERT.staleDays * DAY && s.n < 10) { to = "retired"; why = "too_rare"; }
      } else {
        const recent = B.stats(h.fwd.returns.slice(-CERT.lastN));
        if (recent.n >= CERT.lastN && recent.mean <= 0) { to = "retired"; why = "edge_gone"; }
      }
      if (!to) continue;
      h.stage = to;
      h.why = why;
      h.since = this.now();
      // positions of a dropped rule that hold paper money are still followed to their end
      if (to !== "certified") h.fwd.seen = [];
      this._log(to, R.describe(h.rule));
      try { this.onEvent({ kind: "lab_stage", stage: to, rule: h.id, text: R.describe(h.rule) }); } catch { /* as above */ }
    }
    // a retired rule with paper money still out stays on watch for those positions only
    for (const h of Object.values(this.state.rules)) {
      if (h.stage === "certified" || h.stage === "forward") continue;
      h.fwd.open = h.fwd.open.filter((p) => p.stake);
    }
  }

  // --- views ------------------------------------------------------------------------------------------------------
  summary(locale = "ru") {
    if (!this.state) { try { this._open(); } catch { /* reported below */ } }
    const st = this.state || fresh(this.now());
    const rules = Object.values(st.rules);
    const view = (h) => {
      const f = B.stats(h.fwd.returns);
      return { id: h.id, text: R.describe(h.rule, locale), rule: h.rule, source: h.source, stage: h.stage, why: h.why || null,
        train: h.train, test: h.test, forward: short(f), open: h.fwd.open.length };
    };
    const order = { certified: 0, forward: 1, retired: 2, rejected: 3 };
    return {
      running: this.running, busy: this.busy,
      history: this.history ? this.history.size : null, needed: this.config.minMarkets, target: this.config.targetMarkets,
      tested: Object.keys(st.tested).length, looked: st.looks,
      counts: Object.fromEntries(Object.keys(order).map((k) => [k, rules.filter((h) => h.stage === k).length])),
      book: { ...st.book, capitalUsd: this.config.capitalUsd, exposure: this.state ? this._exposure() : 0 },
      rules: rules.sort((a, b) => order[a.stage] - order[b.stage] || b.fwd.returns.length - a.fwd.returns.length || b.test.t - a.test.t).slice(0, 60).map(view),
      errors: Object.fromEntries(Object.entries(this.errors).map(([k, v]) => [k, v.code])),
      log: st.log.slice(-30).reverse(),
    };
  }
}

module.exports = { Lab, DEFAULTS, CERT };
