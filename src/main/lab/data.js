"use strict";

// Public Polymarket data for the lab: every resolved market with its hourly history, every open market, and the
// resolutions of what the lab holds. No keys.

const { sectorOf } = require("../agents/market");

const GAMMA = "https://gamma-api.polymarket.com";
const DATA = "https://data-api.polymarket.com";
const MIN_VOLUME = 1000;
const PAGE = { maxBytes: 24 * 1024 * 1024, timeout: 30000 };

const num = (v) => { const n = v == null || v === "" ? NaN : Number(v); return Number.isFinite(n) ? n : null; };
const sec = (v) => { const t = Date.parse(String(v || "").replace(" ", "T").replace(/\+00$/, "Z")); return Number.isFinite(t) ? Math.floor(t / 1000) : null; };
function list(v) { try { const out = typeof v === "string" ? JSON.parse(v) : v; return Array.isArray(out) ? out : []; } catch { return []; } }

function compact(m) {
  const tokens = list(m.clobTokenIds).map(String), prices = list(m.outcomePrices).map(num);
  const schedule = m.feeSchedule && typeof m.feeSchedule === "object" ? m.feeSchedule : {};
  const tags = (Array.isArray(m.tags) ? m.tags : []).map((t) => String(t?.slug || "")).filter(Boolean);
  let cat = sectorOf(tags);
  if (cat === "other" && m.feeType) cat = sectorOf([String(m.feeType).split("_")[0]]);
  return {
    id: String(m.id || ""), event: String(m.events?.[0]?.id || m.id || ""), slug: String(m.events?.[0]?.slug || m.slug || "").slice(0, 200),
    question: String(m.question || "").slice(0, 200), cat, tokens, prices,
    start: sec(m.startDate || m.createdAt), end: sec(m.endDate), closedAt: sec(m.closedTime), closed: m.closed === true,
    bid: num(m.bestBid), ask: num(m.bestAsk), volume: num(m.volumeNum) || 0,
    rate: m.feesEnabled === true ? (num(schedule.rate) ?? 0.05) : 0, exp: num(schedule.exponent) || 1,
    accepting: m.acceptingOrders === true,
  };
}

function createData(net) {
  async function page(closed, cursor, extra = "") {
    const after = cursor ? `&after_cursor=${encodeURIComponent(cursor)}` : "";
    const body = await net.json(`${GAMMA}/markets/keyset?closed=${closed}&limit=100&include_tag=true&volume_num_min=${MIN_VOLUME}${extra}${after}`, PAGE);
    return { markets: (Array.isArray(body?.markets) ? body.markets : []).map(compact), next: typeof body?.next_cursor === "string" ? body.next_cursor : "" };
  }
  return {
    // newest resolutions first
    closedPage: (cursor) => page(true, cursor, "&order=closedTime&ascending=false"),
    openPage: (cursor) => page(false, cursor),
    async history(token) {
      const body = await net.json(`${DATA}/v2/prices-history?token_id=${encodeURIComponent(token)}&interval=max&bucketSeconds=3600`, { maxBytes: 4 * 1024 * 1024 });
      const out = [];
      for (const p of Array.isArray(body?.data) ? body.data : []) {
        const t = num(p.timestamp), v = num(p.price);
        if (t != null && v != null && v >= 0 && v <= 1) out.push([t, v]);
      }
      return out.sort((a, b) => a[0] - b[0]);
    },
    // [{ id, closed, prices }] for the ids asked about
    async markets(ids) {
      const out = [];
      for (let i = 0; i < ids.length; i += 20) {
        const q = ids.slice(i, i + 20).map((id) => `id=${encodeURIComponent(id)}`).join("&");
        for (const closed of ["true", "false"]) {
          const body = await net.json(`${GAMMA}/markets?${q}&closed=${closed}&include_tag=true`, PAGE);
          for (const m of Array.isArray(body) ? body : []) out.push(compact(m));
        }
      }
      return out;
    },
  };
}

module.exports = { createData, compact };
