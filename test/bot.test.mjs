// Offline unit tests: no network, no keys, no live orders.
// Run: node --test test/bot.test.mjs   (from repo root)
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CONFIG, isBraked, loadState, mppmGamma10, orderTag, planOrders,
  qualificationOrder, realizedVol, rollState, saveState, syntheticHistories,
  targetNotionals, trendScore, volFilterOk,
} from '../node/bot.mjs';
import { bindOrder, computeBindNonce, toLowerBase32 } from '../node/bind.mjs';

// Hourly closes with a steady drift and small wiggle (realistic vol).
function series(base, driftPerBar, n = 48, wiggle = 0.008) {
  return Array.from({ length: n }, (_, i) =>
    base * Math.exp(driftPerBar * i + wiggle * Math.sin(i / 2.3)));
}
const upHistories = () => ({
  'BTC-USD': series(97000, 0.0012),
  'ETH-USD': series(3400, 0.0009),
  'SOL-USD': series(210, 0.0007),
});
const downHistories = () => ({
  'BTC-USD': series(97000, -0.0012),
  'ETH-USD': series(3400, -0.0009),
  'SOL-USD': series(210, -0.0007),
});
const lastPrices = (h) => Object.fromEntries(
  Object.entries(h).map(([s, c]) => [s, c[c.length - 1]]));

test('trendScore: uptrend positive, downtrend negative, short series zero', () => {
  assert.ok(trendScore(series(100, 0.002)) > 0.15);
  assert.ok(trendScore(series(100, -0.002)) < -0.15);
  assert.equal(trendScore([1, 2, 3]), 0);
  assert.equal(trendScore([]), 0);
});

test('realizedVol + vol filter: calm crypto passes, chaos and dead fail', () => {
  const calm = realizedVol(series(100, 0.0005, 48, 0.008));
  assert.ok(calm > 0.1 && calm < 1.6, `calm vol ${calm}`);
  assert.ok(volFilterOk(calm));
  const chaos = realizedVol(series(100, 0, 48, 0.08));
  assert.ok(chaos > CONFIG.volMaxAnnual, `chaos vol ${chaos}`);
  assert.ok(!volFilterOk(chaos));
  assert.ok(!volFilterOk(0.01));
  assert.equal(realizedVol([100, 101]), 0);
});

test('mppmGamma10: steady gains positive, variance drag can go negative', () => {
  assert.ok(mppmGamma10(Array(7).fill(0.001)) > 0);
  assert.equal(mppmGamma10([]), 0);
  // Same arithmetic mean (~0) but big swings: gamma=10 punishes hard.
  assert.ok(mppmGamma10([0.05, -0.05, 0.05, -0.05, 0.05, -0.05, 0]) < 0);
  assert.ok(mppmGamma10(Array(7).fill(-0.001)) < 0);
});

test('orderTag format and validation', () => {
  assert.equal(orderTag('a1b2c3d4', 7), 'mf1.a1b2c3d4.7');
  assert.equal(orderTag('A1B2C3D4', 1), 'mf1.a1b2c3d4.1');
  assert.throws(() => orderTag('xyz', 1));
  assert.throws(() => orderTag('a1b2c3d4', 0));
});

test('brakes: daily loss and drawdown flatten all targets', () => {
  assert.ok(isBraked({ dayReturn: CONFIG.dailyLossBrake }));
  assert.ok(isBraked({ drawdown: CONFIG.drawdownBrake }));
  assert.ok(!isBraked({ dayReturn: -0.001, drawdown: -0.005 }));
  const t = targetNotionals({ equity: 100000, histories: upHistories(), dayReturn: -0.02 });
  assert.ok(Object.values(t).every((v) => v === 0));
});

test('main sleeve: uptrend longs spot within gross/net/per-symbol caps', () => {
  const equity = 100000;
  const t = targetNotionals({ equity, histories: upHistories() });
  const gross = Object.values(t).reduce((a, v) => a + Math.abs(v), 0);
  const net = Object.values(t).reduce((a, v) => a + v, 0);
  assert.ok(gross > 0, 'some exposure in uptrend');
  assert.ok(gross <= equity * CONFIG.maxGrossFrac + 1e-6, `gross ${gross}`);
  assert.ok(Math.abs(net) <= equity * CONFIG.netCapFrac + 1e-6, `net ${net}`);
  for (const v of Object.values(t)) {
    assert.ok(Math.abs(v) <= equity * CONFIG.perSymbolCapFrac + 1e-6);
    assert.ok(v >= 0, 'spot never short');
  }
});

test('main sleeve: downtrend keeps spot flat; perps may short only if enabled', () => {
  const h = downHistories();
  const spotOnly = targetNotionals({ equity: 100000, histories: h });
  assert.ok(Object.values(spotOnly).every((v) => v === 0));
  const withPerps = {
    ...h,
    'BTC-PERP': h['BTC-USD'], 'ETH-PERP': h['ETH-USD'], 'SOL-PERP': h['SOL-USD'],
  };
  const t = targetNotionals({ equity: 100000, histories: withPerps, enablePerps: true });
  assert.ok(t['BTC-PERP'] < 0, 'perp short in downtrend');
  assert.equal(t['BTC-USD'], 0);
});

test('profit bank halves main-sleeve gross', () => {
  const h = upHistories();
  const gross = (t) => Object.values(t).reduce((a, v) => a + Math.abs(v), 0);
  const normal = gross(targetNotionals({ equity: 100000, histories: h, dayReturn: 0 }));
  const banked = gross(targetNotionals({ equity: 100000, histories: h, dayReturn: 0.02 }));
  assert.ok(banked <= normal * 0.51, `banked ${banked} vs normal ${normal}`);
});

test('qualification sleeve: rotates, alternates, respects spacing/target/brake', () => {
  const h = upHistories();
  const prices = lastPrices(h);
  const base = { equity: 100000, prices, histories: h };
  const first = qualificationOrder({ ...base, qualOrdersPlaced: 0 });
  assert.equal(first.symbol, 'BTC-USD');
  assert.equal(first.side, 'buy');
  assert.equal(first.notional, (100000 * CONFIG.qualNotionalFrac).toFixed(2));
  assert.equal(qualificationOrder({ ...base, qualOrdersPlaced: 1 }).symbol, 'ETH-USD');
  assert.equal(qualificationOrder({ ...base, qualOrdersPlaced: 3 }).side, 'sell');
  assert.equal(qualificationOrder({ ...base, minutesSinceLastQual: 5 }), null);
  assert.equal(qualificationOrder({ ...base, fillsInWindow: CONFIG.qualTargetFills }), null);
  assert.equal(qualificationOrder({ ...base, dayReturn: -0.02 }), null);
});

test('planOrders: every order tagged mf1.<commit8>.<n>, seq monotonic', () => {
  const h = upHistories();
  const plan = planOrders({
    equity: 100000, prices: lastPrices(h), histories: h,
    commit8: 'deadbeef', seqStart: 41,
  });
  assert.ok(plan.orders.length >= 2, 'qual + main orders');
  plan.orders.forEach((o, i) => {
    assert.equal(o.client_order_id, `mf1.deadbeef.${42 + i}`);
    assert.equal(o.asset_class, 'crypto');
  });
  assert.equal(plan.nextSeq, 41 + plan.orders.length);
  assert.equal(plan.orders[0].sleeve, 'qualification');
});

test('planOrders: brake flattens held spot, opens nothing new', () => {
  const h = upHistories();
  const prices = lastPrices(h);
  const plan = planOrders({
    equity: 100000, prices, histories: h, dayReturn: -0.02,
    positions: { 'BTC-USD': { qty: 0.05 } }, commit8: 'deadbeef',
  });
  assert.ok(plan.braked);
  assert.equal(plan.orders.length, 1);
  assert.equal(plan.orders[0].side, 'sell');
  assert.equal(plan.orders[0].sleeve, 'brake-flatten');
  assert.ok(Math.abs(Number(plan.orders[0].qty) - 0.05) < 1e-9);
});

test('planOrders: spot sell never exceeds holdings', () => {
  const h = downHistories();
  const prices = lastPrices(h);
  const plan = planOrders({
    equity: 100000, prices, histories: h,
    positions: { 'SOL-USD': { qty: 0.5 } }, commit8: 'deadbeef',
    fillsInWindow: CONFIG.qualTargetFills, // no qual order in the way
  });
  const sells = plan.orders.filter((o) => o.symbol === 'SOL-USD');
  assert.equal(sells.length, 1);
  assert.ok(Number(sells[0].qty) <= 0.5 + 1e-12);
});

test('state: save/load roundtrip and UTC day roll', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pcw02-'));
  const file = join(dir, 'state.json');
  const state = loadState(file);
  state.seq = 9;
  saveState(file, state);
  assert.equal(loadState(file).seq, 9);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).seq, 9);

  const s2 = loadState(join(dir, 'missing.json'));
  const r1 = rollState(s2, 100000, new Date('2026-12-30T10:00:00Z'));
  assert.equal(r1.dayReturn, 0);
  const r2 = rollState(s2, 99000, new Date('2026-12-30T18:00:00Z'));
  assert.ok(Math.abs(r2.dayReturn + 0.01) < 1e-12);
  assert.ok(Math.abs(r2.drawdown + 0.01) < 1e-12);
  const r3 = rollState(s2, 99000, new Date('2026-12-31T01:00:00Z'));
  assert.equal(r3.dayReturn, 0, 'new UTC day resets day return');
});

test('synthetic dry-run histories are deterministic and tradeable', () => {
  const a = syntheticHistories();
  const b = syntheticHistories();
  assert.deepEqual(a, b);
  const plan = planOrders({ equity: 100000, ...a, commit8: '00000000' });
  assert.ok(plan.orders.length >= 1);
  assert.ok(plan.orders.every((o) => /^mf1\.00000000\.\d+$/.test(o.client_order_id)));
});

test('bind nonce: deterministic, mf1: + 40 lowercase base32 chars', () => {
  const n1 = computeBindNonce('predicted-crypto-week-02', 'acct_1', 'agt_1');
  const n2 = computeBindNonce('predicted-crypto-week-02', 'acct_1', 'agt_1');
  const n3 = computeBindNonce('predicted-crypto-week-02', 'acct_2', 'agt_1');
  assert.equal(n1, n2);
  assert.notEqual(n1, n3);
  assert.match(n1, /^mf1:[a-z2-7]{40}$/);
  assert.match(toLowerBase32(Buffer.from('hello world')), /^[a-z2-7]+$/);
});

test('bind order is far-below-touch resting, in-class, non-filling shape', () => {
  const o = bindOrder('mf1:abc');
  assert.equal(o.symbol, 'BTC-USD');
  assert.equal(o.asset_class, 'crypto');
  assert.equal(o.type, 'limit');
  assert.equal(o.limit_price, '1');
  assert.equal(o.time_in_force, 'gtc');
  assert.equal(o.client_order_id, 'mf1:abc');
});
