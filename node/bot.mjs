// predicted-crypto-week-02 bot, prepared OFFLINE. Dry-run is the default:
// no network, no state write, synthetic prices only.
//
// Live trading requires ALL of:
//   --live flag, PREDICTED_API_KEY env, RACE_COMMIT8 env (8 hex chars,
//   first 8 of the public repo commit that is submitted).
// The API base is https://api.predicted.gg (override: PREDICTED_API_URL).
// Endpoint paths and perp symbol spelling below follow the prior predicted.gg
// prep pattern and MUST be re-verified against the live docs/catalog at the
// live gate before any real order (see REVIEW.md). Never hardcode a key here.
//
// Strategy (7-day race, ranked by MPPM gamma=10, must be > 0 to be paid):
// gamma=10 punishes variance hard, so this bot trades SMALL and STEADY:
//  - Qualification sleeve: tiny rotating spot round-trips (0.3% of equity
//    each, >=30 min apart, trend/vol filtered) until >=14 window fills are
//    recorded (requirement is >=10; 14 is buffer). Real orders with real
//    holding periods, sized so fees/slippage cannot dominate P&L.
//  - Main sleeve: trend-following on BTC/ETH/SOL spot (long-only) and,
//    only if ENABLE_PERPS=1, BTC/ETH/SOL perps (long/short). Inverse-vol
//    sizing, hard per-symbol / gross / net caps, flat-ish net exposure.
//  - Brakes: daily loss -0.8% or peak drawdown -2% => flatten and stop
//    opening. Profit bank: day return >= +1% => halve main-sleeve gross.
//  - Crypto trades 24/7: no session flatten; day boundary is UTC.
//  - Every order is tagged mf1.<commit8>.<n> (requirement: >=80% tagged;
//    this bot tags 100% of orders it places — manual orders dilute that).
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const API_BASE_DEFAULT = 'https://api.predicted.gg';

// Spot symbols are the bind-order convention (BTC-USD). Perp symbols are a
// guess at spelling and stay DISABLED until verified in the live catalog.
export const MARKETS = [
  { symbol: 'BTC-USD', product: 'spot', baseWeight: 0.40 },
  { symbol: 'ETH-USD', product: 'spot', baseWeight: 0.35 },
  { symbol: 'SOL-USD', product: 'spot', baseWeight: 0.25 },
  { symbol: 'BTC-PERP', product: 'perp', baseWeight: 0.40 },
  { symbol: 'ETH-PERP', product: 'perp', baseWeight: 0.35 },
  { symbol: 'SOL-PERP', product: 'perp', baseWeight: 0.25 },
];

export const CONFIG = {
  qualTargetFills: 14,        // buffer over the >=10 window-fill requirement
  qualNotionalFrac: 0.003,    // 0.3% of equity per qualification order
  qualGrossCapFrac: 0.02,     // qualification sleeve gross cap
  qualMinSpacingMin: 30,      // min minutes between qualification orders
  maxGrossFrac: 0.35,         // main sleeve gross cap (fraction of equity)
  netCapFrac: 0.25,           // |net| cap: stay flat-ish for MPPM
  perSymbolCapFrac: 0.12,
  dailyLossBrake: -0.008,     // -0.8% day return => flatten, stop opening
  drawdownBrake: -0.02,       // -2% from peak equity => flatten, stop opening
  profitBank: 0.01,           // +1% day return => halve main gross
  minTradeFrac: 0.002,        // ignore main-sleeve rebalances < 0.2% equity
  trendEntry: 0.15,           // |trend score| needed to open main position
  volMinAnnual: 0.10,         // below: dead market, qualification fills only
  volMaxAnnual: 1.60,         // above: chaos, no new main entries
  volTargetAnnual: 0.50,      // inverse-vol sizing reference
  pollSec: 900,               // 15 min cadence, 24/7
  periodsPerYear: 24 * 365,   // hourly bars, crypto never closes
};

export function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export function sma(xs, n) {
  if (!xs.length) return 0;
  const slice = xs.slice(-Math.min(n, xs.length));
  return mean(slice);
}

// Annualized realized volatility from a close series (hourly bars assumed).
export function realizedVol(closes, periodsPerYear = CONFIG.periodsPerYear) {
  if (!Array.isArray(closes) || closes.length < 8) return 0;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 7) return 0;
  const m = mean(rets);
  const variance = mean(rets.map((r) => (r - m) ** 2));
  return Math.sqrt(variance * periodsPerYear);
}

export function volFilterOk(annualVol) {
  return annualVol >= CONFIG.volMinAnnual && annualVol <= CONFIG.volMaxAnnual;
}

// Trend score in [-1, 1]: fast/slow SMA gap on hourly closes, scaled so a
// ~2% gap saturates. Needs >= 24 closes for a full slow window; shorter
// series still score but are damped.
export function trendScore(closes) {
  if (!Array.isArray(closes) || closes.length < 6) return 0;
  const fast = sma(closes, 6);
  const slow = sma(closes, 24);
  if (!(slow > 0)) return 0;
  const gap = (fast - slow) / slow;
  const damping = Math.min(1, closes.length / 24);
  return Math.max(-1, Math.min(1, (gap / 0.02) * damping));
}

// Annualized MPPM(gamma=10) over daily returns, risk-free assumed 0,
// 365 periods/year (crypto). Positive only if returns beat the variance drag.
export function mppmGamma10(dailyReturns, periodsPerYear = 365) {
  if (!dailyReturns.length) return 0;
  const gamma = 10;
  const avg = mean(dailyReturns.map((r) => Math.pow(Math.max(0, 1 + r), 1 - gamma)));
  if (!(avg > 0)) return -Infinity;
  const value = (periodsPerYear / (1 - gamma)) * Math.log(avg);
  return value === 0 ? 0 : value; // normalize -0
}

export function orderTag(commit8, n) {
  if (!/^[0-9a-f]{8}$/i.test(String(commit8))) {
    throw new Error('commit8 must be 8 hex chars');
  }
  if (!Number.isInteger(n) || n < 1) throw new Error('tag counter must be a positive integer');
  return `mf1.${String(commit8).toLowerCase()}.${n}`;
}

export function isBraked({ dayReturn = 0, drawdown = 0 } = {}) {
  return dayReturn <= CONFIG.dailyLossBrake || drawdown <= CONFIG.drawdownBrake;
}

// Signed main-sleeve target notionals (USD) per symbol.
// Spot is long-only; perps may short. Inverse-vol sizing, then caps:
// per-symbol, gross, net (scale all down proportionally when a cap binds).
export function targetNotionals({ equity, histories, dayReturn = 0, drawdown = 0, enablePerps = false }) {
  const markets = MARKETS.filter((m) => enablePerps || m.product === 'spot');
  const targets = Object.fromEntries(MARKETS.map((m) => [m.symbol, 0]));
  if (!(equity > 0) || isBraked({ dayReturn, drawdown })) return targets;

  const grossBudget = CONFIG.maxGrossFrac;
  // Profit bank scales final targets (after caps) so it always bites,
  // even when the net/per-symbol caps bind before the gross cap.
  const profitBankFactor = dayReturn >= CONFIG.profitBank ? 0.5 : 1;

  const raw = {};
  for (const m of markets) {
    const closes = histories[m.symbol] ?? [];
    const score = trendScore(closes);
    const vol = realizedVol(closes);
    if (Math.abs(score) < CONFIG.trendEntry || !volFilterOk(vol)) { raw[m.symbol] = 0; continue; }
    if (score < 0 && m.product === 'spot') { raw[m.symbol] = 0; continue; } // spot long-only
    const volScalar = Math.min(1.5, CONFIG.volTargetAnnual / Math.max(vol, 0.05));
    raw[m.symbol] = Math.sign(score) * Math.abs(score) * m.baseWeight * volScalar;
  }

  const rawGross = Object.values(raw).reduce((a, v) => a + Math.abs(v), 0);
  if (rawGross === 0) return targets;
  let scale = Math.min(1, grossBudget / rawGross);
  // Net cap: check after gross scaling, shrink further if needed.
  const rawNet = Object.values(raw).reduce((a, v) => a + v, 0);
  if (Math.abs(rawNet * scale) > CONFIG.netCapFrac) {
    scale *= CONFIG.netCapFrac / Math.abs(rawNet * scale);
  }
  for (const m of markets) {
    const frac = Math.max(-CONFIG.perSymbolCapFrac,
      Math.min(CONFIG.perSymbolCapFrac, raw[m.symbol] * scale));
    targets[m.symbol] = equity * frac * profitBankFactor;
  }
  return targets;
}

// One qualification-sleeve order, or null. Rotates BTC/ETH/SOL spot;
// each symbol alternates buy (open tiny long) then sell (close it), so
// fills come in round-trips with a real holding period between legs.
// Skipped when braked, too soon after the last one, target reached,
// vol is chaotic, or trend is in free-fall (don't catch knives for fills).
export function qualificationOrder({
  equity, prices, histories, fillsInWindow = 0, qualOrdersPlaced = 0,
  minutesSinceLastQual = Infinity, dayReturn = 0, drawdown = 0,
}) {
  if (!(equity > 0) || isBraked({ dayReturn, drawdown })) return null;
  if (fillsInWindow >= CONFIG.qualTargetFills) return null;
  if (minutesSinceLastQual < CONFIG.qualMinSpacingMin) return null;
  const spots = MARKETS.filter((m) => m.product === 'spot');
  const market = spots[qualOrdersPlaced % spots.length];
  const visit = Math.floor(qualOrdersPlaced / spots.length);
  const side = visit % 2 === 0 ? 'buy' : 'sell';
  const price = prices[market.symbol];
  if (!(price > 0)) return null;
  const closes = histories[market.symbol] ?? [];
  if (closes.length >= 8 && realizedVol(closes) > CONFIG.volMaxAnnual) return null;
  if (side === 'buy' && trendScore(closes) < -0.6) return null;
  return {
    symbol: market.symbol,
    asset_class: 'crypto',
    product: 'spot',
    side,
    type: 'market',
    notional: (equity * CONFIG.qualNotionalFrac).toFixed(2),
    time_in_force: 'ioc',
    sleeve: 'qualification',
  };
}

// Full planning step. Pure and unit-testable: no I/O, no network.
// positions: { symbol: { qty } } (qty signed; negative = perp short).
export function planOrders({
  equity, positions = {}, prices = {}, histories = {},
  fillsInWindow = 0, qualOrdersPlaced = 0, minutesSinceLastQual = Infinity,
  dayReturn = 0, drawdown = 0, enablePerps = false,
  commit8 = '00000000', seqStart = 0,
}) {
  const targets = targetNotionals({ equity, histories, dayReturn, drawdown, enablePerps });
  const braked = isBraked({ dayReturn, drawdown });
  const orders = [];
  let seq = seqStart;
  const tag = () => { seq += 1; return orderTag(commit8, seq); };

  // Qualification sleeve first (small, capped, one per cycle).
  const qual = qualificationOrder({
    equity, prices, histories, fillsInWindow, qualOrdersPlaced,
    minutesSinceLastQual, dayReturn, drawdown,
  });
  if (qual) orders.push({ client_order_id: tag(), ...qual });

  // Main sleeve rebalance toward targets (flatten everything when braked).
  for (const m of MARKETS) {
    if (m.product === 'perp' && !enablePerps && !(positions[m.symbol]?.qty)) continue;
    const price = prices[m.symbol];
    if (!(price > 0)) continue;
    const heldQty = positions[m.symbol]?.qty ?? 0;
    const heldValue = heldQty * price;
    const target = targets[m.symbol] ?? 0;
    const delta = target - heldValue;
    const flattening = target === 0 && heldQty !== 0;
    if (!flattening && Math.abs(delta) < equity * CONFIG.minTradeFrac) continue;
    if (delta === 0) continue;
    // Spot sell can never exceed holdings; perp orders may cross zero.
    let qty = Math.abs(delta) / price;
    if (m.product === 'spot' && delta < 0) qty = Math.min(qty, Math.max(0, heldQty));
    if (!(qty > 0)) continue;
    orders.push({
      client_order_id: tag(),
      symbol: m.symbol,
      asset_class: 'crypto',
      product: m.product,
      side: delta > 0 ? 'buy' : 'sell',
      type: 'market',
      qty: qty.toFixed(8),
      notional: Math.abs(delta).toFixed(2),
      time_in_force: 'ioc',
      sleeve: braked ? 'brake-flatten' : 'main',
    });
  }

  const scores = Object.fromEntries(MARKETS.map((m) => [m.symbol, trendScore(histories[m.symbol] ?? [])]));
  const vols = Object.fromEntries(MARKETS.map((m) => [m.symbol, realizedVol(histories[m.symbol] ?? [])]));
  return { orders, targets, scores, vols, braked, nextSeq: seq };
}

// ---- Persistent state (live mode only; dry-run never writes) ----
export function defaultState() {
  return {
    seq: 0,                    // mf1 tag counter, monotonic across restarts
    fillsInWindow: 0,          // reconcile from account at live gate, daily
    qualOrdersPlaced: 0,
    lastQualAt: null,          // ISO timestamp
    histories: {},             // symbol -> recent hourly closes (<= 72)
    dayKeyUtc: null,
    dayStartEquity: null,
    peakEquity: null,
  };
}

export function loadState(stateFile) {
  if (!existsSync(stateFile)) return defaultState();
  return { ...defaultState(), ...JSON.parse(readFileSync(stateFile, 'utf8')) };
}

export function saveState(stateFile, state) {
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, stateFile); // atomic replace
}

// Roll day/peak bookkeeping for a fresh equity reading (UTC day boundary).
export function rollState(state, equity, now = new Date()) {
  const dayKeyUtc = now.toISOString().slice(0, 10);
  if (state.dayKeyUtc !== dayKeyUtc) {
    state.dayKeyUtc = dayKeyUtc;
    state.dayStartEquity = equity;
  }
  if (!(state.peakEquity > 0) || equity > state.peakEquity) state.peakEquity = equity;
  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;
  const drawdown = state.peakEquity > 0 ? equity / state.peakEquity - 1 : 0;
  return { dayReturn, drawdown };
}

// ---- Live plumbing (only reached behind --live + env key) ----
async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

function parseReferencePrices() {
  const out = {};
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      if (Number(v) > 0) out[k.trim()] = Number(v);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    if (sym?.trim() && Number(val) > 0) out[sym.trim()] = Number(val);
  }
  return out;
}

// Deterministic synthetic histories for dry-run (no network, no randomness).
export function syntheticHistories() {
  const bases = { 'BTC-USD': 97000, 'ETH-USD': 3400, 'SOL-USD': 210 };
  const drift = { 'BTC-USD': 0.0012, 'ETH-USD': 0.0006, 'SOL-USD': -0.0004 };
  const histories = {};
  const prices = {};
  for (const [sym, base] of Object.entries(bases)) {
    const closes = [];
    for (let i = 0; i < 48; i++) {
      closes.push(base * Math.exp(drift[sym] * i + 0.008 * Math.sin(i / 2.3)));
    }
    histories[sym] = closes;
    prices[sym] = closes[closes.length - 1];
  }
  return { histories, prices };
}

async function main() {
  const live = process.argv.includes('--live');
  const once = process.argv.includes('--once') || !live;
  const apiKey = process.env.PREDICTED_API_KEY?.trim() ?? '';
  const commit8 = (process.env.RACE_COMMIT8?.trim() || '00000000').toLowerCase();
  const enablePerps = process.env.ENABLE_PERPS === '1';
  if (live && !apiKey) throw new Error('--live requires PREDICTED_API_KEY in env');
  if (live && commit8 === '00000000') throw new Error('--live requires a real RACE_COMMIT8');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || API_BASE_DEFAULT;
  const stateFile = resolve(process.env.BOT_STATE_FILE?.trim() || '.bot-state.json');

  if (!live) {
    const { histories, prices } = syntheticHistories();
    const plan = planOrders({
      equity: 100000, prices, histories, commit8, enablePerps,
      fillsInWindow: 0, qualOrdersPlaced: 0, minutesSinceLastQual: Infinity,
    });
    console.log(JSON.stringify({
      mode: 'dry-run', note: 'synthetic prices, no network, no state written',
      equity: 100000, braked: plan.braked, scores: plan.scores,
      vols: plan.vols, targets: plan.targets, orders: plan.orders,
    }, null, 2));
    return;
  }

  const state = loadState(stateFile);
  do {
    const account = await apiJson(baseUrl, apiKey, '/v1/account');
    const equity = Number(account.equity ?? account.balance ?? 0);
    if (!(equity > 0)) throw new Error('account equity unreadable; refusing to trade');
    const posList = await apiJson(baseUrl, apiKey, '/v1/positions');
    const positions = {};
    for (const p of posList.items ?? posList.positions ?? []) {
      positions[String(p.symbol)] = { qty: Number(p.qty ?? 0) };
    }
    const { dayReturn, drawdown } = rollState(state, equity);
    const prices = parseReferencePrices();
    for (const m of MARKETS) {
      if (prices[m.symbol] > 0) {
        state.histories[m.symbol] = [...(state.histories[m.symbol] ?? []), prices[m.symbol]].slice(-72);
      }
    }
    if (!Object.keys(prices).length) {
      throw new Error('no REFERENCE_PRICES supplied; refusing to trade blind (wire a price feed at the live gate)');
    }
    const minutesSinceLastQual = state.lastQualAt
      ? (Date.now() - Date.parse(state.lastQualAt)) / 60000
      : Infinity;
    const plan = planOrders({
      equity, positions, prices, histories: state.histories,
      fillsInWindow: state.fillsInWindow, qualOrdersPlaced: state.qualOrdersPlaced,
      minutesSinceLastQual, dayReturn, drawdown, enablePerps,
      commit8, seqStart: state.seq,
    });
    console.log(JSON.stringify({
      mode: 'live', equity, dayReturn, drawdown, braked: plan.braked,
      fillsInWindow: state.fillsInWindow, orders: plan.orders,
    }, null, 2));
    for (const order of plan.orders) {
      const { sleeve, ...wire } = order; // sleeve is local bookkeeping only
      const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST', body: JSON.stringify(wire),
      });
      console.log(`placed ${order.client_order_id} ${order.side} ${order.symbol} status=${accepted.order?.status ?? 'accepted'}`);
      if (sleeve === 'qualification') {
        state.qualOrdersPlaced += 1;
        state.lastQualAt = new Date().toISOString();
        // Accepted != filled: fillsInWindow is reconciled from the account
        // daily at the live gate; do not increment it here.
      }
    }
    state.seq = plan.nextSeq;
    saveState(stateFile, state);
    if (once) break;
    await new Promise((r) => setTimeout(r, CONFIG.pollSec * 1000));
  } while (true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
