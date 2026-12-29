"use strict";

// The hypothesis language. A hypothesis says: when a market first matches these conditions, buy one side at the ask
// and hold it to resolution (or sell at the bid after a fixed time). Every condition uses only what is known at that
// moment, so the backtest and the live forward test read the same rule the same way.

const crypto = require("crypto");

const CATS = ["any", "crypto", "sports", "politics", "finance", "culture", "tech", "weather", "other"];
const SIDES = ["any", "yes", "no"];
const PRICE = [[0.05, 0.15], [0.15, 0.25], [0.25, 0.35], [0.35, 0.45], [0.45, 0.55], [0.55, 0.65], [0.65, 0.75],
  [0.75, 0.85], [0.85, 0.92], [0.92, 0.97]];
const HOURS_LEFT = [null, [0, 24], [24, 72], [72, 168], [168, 720], [720, 100000]];   // to the scheduled end
const MOVE = [null, "up", "up_big", "down", "down_big", "flat"];                      // the side's price over 24 h
const AGE = [null, "new", "old"];                                                    // under 48 h listed, or over 14 days
const VOL = [null, "calm", "wild"];                                                  // standard deviation over 24 h
const EXIT = ["resolve", "24h"];

// The order of the fields is the order of a hypothesis's identity.
const FIELDS = { cat: CATS, side: SIDES, price: PRICE, left: HOURS_LEFT, move: MOVE, age: AGE, vol: VOL, exit: EXIT };
const DEFAULTS = { cat: "any", side: "any", price: PRICE[0], left: null, move: null, age: null, vol: null, exit: "resolve" };

// A rule from any source (the generator, a mutation, an AI proposal) is accepted only in this exact vocabulary.
function normalize(input) {
  if (!input || typeof input !== "object") return null;
  const out = {};
  for (const [field, values] of Object.entries(FIELDS)) {
    const value = input[field] === undefined ? DEFAULTS[field] : input[field];
    const found = values.find((v) => JSON.stringify(v) === JSON.stringify(value));
    if (found === undefined) return null;
    out[field] = found;
  }
  return out;
}

function ruleId(rule) {
  return crypto.createHash("sha256").update(JSON.stringify(Object.keys(FIELDS).map((f) => rule[f]))).digest("hex").slice(0, 16);
}

// o: { cat, yes (bool), price, left, move24 (null when younger than a day), age (h), vol24 (null likewise) }
function matches(rule, o) {
  if (rule.cat !== "any" && o.cat !== rule.cat) return false;
  if (rule.side !== "any" && (rule.side === "yes") !== o.yes) return false;
  if (!(o.price >= rule.price[0] && o.price < rule.price[1])) return false;
  if (rule.left && !(o.left >= rule.left[0] && o.left < rule.left[1])) return false;
  if (rule.age === "new" && !(o.age < 48)) return false;
  if (rule.age === "old" && !(o.age >= 336)) return false;
  if (rule.move) {
    const m = o.move24;
    if (m == null || !Number.isFinite(m)) return false;
    if (rule.move === "up" && !(m >= 0.03)) return false;
    if (rule.move === "up_big" && !(m >= 0.12)) return false;
    if (rule.move === "down" && !(m <= -0.03)) return false;
    if (rule.move === "down_big" && !(m <= -0.12)) return false;
    if (rule.move === "flat" && !(Math.abs(m) < 0.01)) return false;
  }
  if (rule.vol) {
    const v = o.vol24;
    if (v == null || !Number.isFinite(v)) return false;
    if (rule.vol === "calm" && !(v < 0.01)) return false;
    if (rule.vol === "wild" && !(v >= 0.05)) return false;
  }
  return true;
}

function pick(list, random) { return list[Math.floor(random() * list.length) % list.length]; }

// Changes one condition of a promising rule: the lab's way of following a lead.
function mutate(rule, random = Math.random) {
  const field = pick(Object.keys(FIELDS), random);
  const values = FIELDS[field];
  let value;
  if (field === "price") {
    const i = values.findIndex((v) => v[0] === rule.price[0]);
    value = values[Math.max(0, Math.min(values.length - 1, i + (random() < 0.5 ? -1 : 1)))];
  } else value = pick(values, random);
  return normalize({ ...rule, [field]: value });
}

// The next untested rules: first the simple ones (category, side, price, time left), then mutations of the best ones,
// then random rules with more conditions. `tested` is the set of ids already evaluated.
function generate({ tested, leads = [], count = 200, random = Math.random }) {
  const out = [], seen = new Set();
  const add = (rule, source) => {
    if (!rule || out.length >= count) return;
    const id = ruleId(rule);
    if (tested.has(id) || seen.has(id)) return;
    seen.add(id);
    out.push({ id, rule, source });
  };
  if (leads.length) {
    for (let i = 0; i < count * 4 && out.length < count / 2; i++) add(mutate(pick(leads, random), random), "mutation");
  }
  for (const left of HOURS_LEFT) for (const cat of CATS) for (const price of PRICE) for (const side of SIDES) {
    if (out.length >= count) return out;
    add(normalize({ cat, side, price, left }), "grid");
  }
  for (let i = 0; i < count * 20 && out.length < count; i++) {
    const raw = {};
    for (const [field, values] of Object.entries(FIELDS)) raw[field] = field in DEFAULTS && field !== "price" && random() < 0.5 ? DEFAULTS[field] : pick(values, random);
    add(normalize(raw), "explore");
  }
  return out;
}

const RU = {
  cat: { any: "все рынки", crypto: "крипто", sports: "спорт", politics: "политика", finance: "финансы", culture: "культура", tech: "технологии", weather: "погода", other: "прочее" },
  side: { any: "любая сторона", yes: "«да»", no: "«нет»" },
  move: { up: "рост за сутки", up_big: "сильный рост за сутки", down: "падение за сутки", down_big: "сильное падение за сутки", flat: "без движения за сутки" },
  age: { new: "новый рынок", old: "старше 14 дней" },
  vol: { calm: "спокойный", wild: "резкие колебания" },
  exit: { resolve: "держать до итога", "24h": "продать через 24 ч" },
};
const EN = {
  cat: { any: "all markets" },
  side: { any: "either side", yes: "YES", no: "NO" },
  move: { up: "up over 24h", up_big: "sharply up over 24h", down: "down over 24h", down_big: "sharply down over 24h", flat: "flat over 24h" },
  age: { new: "new market", old: "older than 14d" },
  vol: { calm: "calm", wild: "volatile" },
  exit: { resolve: "hold to resolution", "24h": "sell after 24h" },
};

function describe(rule, locale = "ru") {
  const L = locale === "ru" ? RU : EN, ru = locale === "ru";
  const cents = (p) => Math.round(p * 100);
  const parts = [L.cat[rule.cat] || rule.cat, `${L.side[rule.side]} ${cents(rule.price[0])}–${cents(rule.price[1])}¢`];
  if (rule.left) parts.push(rule.left[1] >= 100000 ? (ru ? "до конца больше 30 дней" : "over 30d left")
    : (ru ? `до конца ${rule.left[0]}–${rule.left[1]} ч` : `${rule.left[0]}–${rule.left[1]}h left`));
  for (const f of ["move", "age", "vol"]) if (rule[f]) parts.push(L[f][rule[f]]);
  parts.push(L.exit[rule.exit]);
  return parts.join(", ");
}

module.exports = { FIELDS, CATS, PRICE, normalize, ruleId, matches, mutate, generate, describe };
