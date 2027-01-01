const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/rules.js');
const thresholds = require('../src/level_thresholds.json');
const THRESHOLDS = Object.freeze({
  active: [0, 100, 300, 900],
  wealth: [0, 100, 300, 900],
  charm: [0, 100, 300, 900],
});

test('task aliases map Flutter names to canonical task', () => {
  assert.equal(rules.normalizeTask('listening15m'), 'listen');
  assert.equal(rules.normalizeTask('listen'), 'listen');
  assert.equal(rules.normalizeTask('freeBox'), 'game');
  assert.equal(rules.normalizeTask('speak'), 'speak');
  assert.equal(rules.normalizeTask('unknown'), '');
});

test('active EXP is server-calculated and capped per task/day', () => {
  const r = rules.DEFAULT_ACTIVE_RULES;
  assert.deepEqual(rules.calcActiveTaskGain(r, 'checkin', 0, 0), { canonical: 'checkin', gain: 20, cap: 20 });
  assert.equal(rules.calcActiveTaskGain(r, 'listening15m', 0, 0).gain, 10);
  assert.equal(rules.calcActiveTaskGain(r, 'listening15m', 0, 55).gain, 5);
  assert.equal(rules.calcActiveTaskGain(r, 'listening15m', 0, 60).gain, 0);
  assert.equal(rules.calcActiveTaskGain(r, 'chat', 195, 0).gain, 2); // daily cap gives only 2 room
  assert.equal(rules.calcActiveTaskGain(r, 'chat', 198, 0).gain, 2);
  assert.equal(rules.calcActiveTaskGain(r, 'chat', 199, 0).gain, 1); // daily cap leaves only 1
  assert.equal(rules.calcActiveTaskGain(r, 'chat', 200, 0).gain, 0);
  assert.equal(rules.calcActiveTaskGain(r, 'bogus', 0, 0).gain, 0);
});

test('admin rule merge accepts overrides and rejects garbage', () => {
  const r = rules.mergeActiveRules({ activeDailyCap: 300, taskExp: { checkin: 25, chat: 'x' }, activeMultiplier: 2 });
  assert.equal(r.activeDailyCap, 300);
  assert.equal(r.taskExp.checkin, 25);
  assert.equal(r.taskExp.chat, 2); // invalid override ignored -> default
  assert.equal(r.tasks.chat, 20);
  assert.equal(r.activeMultiplier, 2);
  assert.equal(rules.calcActiveTaskGain(r, 'checkin', 0, 0).gain, 20); // multiplier makes 50 but task cap is 20
});

test('levelFromExp finds highest threshold <= exp', () => {
  assert.equal(rules.levelFromExp(-5, thresholds), 0);
  assert.equal(rules.levelFromExp(0, thresholds), 0);
  assert.equal(rules.levelFromExp(499, thresholds), 0);
  assert.equal(rules.levelFromExp(500, thresholds), 1);
  assert.equal(rules.levelFromExp(1300, thresholds), 2);
  assert.equal(rules.levelFromExp(1e18, thresholds), thresholds.length - 1);
});

test('IST day boundary is used for active EXP reset', () => {
  // 2026-12-26 18:29 UTC = 23:59 IST (same IST day)
  assert.equal(rules.istDayKey(new Date('2026-12-26T18:29:00Z')), '2026-12-26');
  // 2026-12-26 18:30 UTC = next day 00:00 IST
  assert.equal(rules.istDayKey(new Date('2026-12-26T18:30:00Z')), '2026-12-27');
});

// ---------------------------------------------------------------------------
// Withdrawal payout fees — fee is deducted from the gross payout (in INR).
// ---------------------------------------------------------------------------
const FREE = { type: 'none', value: 0, minFee: 0, maxFee: 0 };

test('withdraw fee: none/missing/invalid normalizes to free', () => {
  assert.deepEqual(rules.normalizeWithdrawFee(undefined), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee(null), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee({}), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'none', value: 5, minFee: 10, maxFee: 20 }), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'bogus', value: 5 }), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'percent', value: -1 }), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'flat', value: 'abc' }), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'percent', value: 100 }), FREE); // > 99.99
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'flat', value: 1000001 }), FREE);
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'percent', value: 2, minFee: 50, maxFee: 20 }), FREE); // max < min
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'flat', value: 10, minFee: -1 }), FREE);
});

test('withdraw fee: normalization is lenient on reads and returns fresh objects', () => {
  const raw = { type: 'PERCENT', value: '2', minFee: '10', maxFee: '50' };
  assert.deepEqual(rules.normalizeWithdrawFee(raw), { type: 'percent', value: 2, minFee: 10, maxFee: 50 });
  const a = rules.normalizeWithdrawFee(raw);
  const b = rules.normalizeWithdrawFee(raw);
  assert.notEqual(a, b);
  a.value = 99;
  assert.equal(raw.value, '2'); // input not mutated
  // 0 / missing bounds mean "no bound"
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'flat', value: 20 }), { type: 'flat', value: 20, minFee: 0, maxFee: 0 });
  assert.deepEqual(rules.normalizeWithdrawFee({ type: 'percent', value: 0 }), { type: 'percent', value: 0, minFee: 0, maxFee: 0 });
});

test('withdraw fee: none -> 0, 2% of 500 = 10 (net 490), flat 20 of 500', () => {
  assert.deepEqual(rules.computeWithdrawFee(500, undefined), { ...FREE, feeInr: 0, netInr: 500 });
  assert.deepEqual(rules.computeWithdrawFee(500, { type: 'none', value: 0, minFee: 0, maxFee: 0 }), {
    ...FREE,
    feeInr: 0,
    netInr: 500,
  });
  const pct = rules.computeWithdrawFee(500, { type: 'percent', value: 2 });
  assert.equal(pct.feeInr, 10);
  assert.equal(pct.netInr, 490);
  assert.deepEqual(
    { type: pct.type, value: pct.value, minFee: pct.minFee, maxFee: pct.maxFee },
    { type: 'percent', value: 2, minFee: 0, maxFee: 0 }
  );
  const flat = rules.computeWithdrawFee(500, { type: 'flat', value: 20 });
  assert.equal(flat.feeInr, 20);
  assert.equal(flat.netInr, 480);
});

test('withdraw fee: minFee floor and maxFee cap', () => {
  // 1% of 500 = 5, floored by minFee 10 -> fee 10.
  const minClamp = rules.computeWithdrawFee(500, { type: 'percent', value: 1, minFee: 10 });
  assert.equal(minClamp.feeInr, 10);
  assert.equal(minClamp.netInr, 490);
  // Flat 5 floored by minFee 10.
  const flatMin = rules.computeWithdrawFee(500, { type: 'flat', value: 5, minFee: 10 });
  assert.equal(flatMin.feeInr, 10);
  assert.equal(flatMin.netInr, 490);
  // 10% of 500 = 50, capped by maxFee 20 -> fee 20.
  const maxClamp = rules.computeWithdrawFee(500, { type: 'percent', value: 10, maxFee: 20 });
  assert.equal(maxClamp.feeInr, 20);
  assert.equal(maxClamp.netInr, 480);
  // Flat 100 capped by maxFee 30.
  const flatMax = rules.computeWithdrawFee(500, { type: 'flat', value: 100, maxFee: 30 });
  assert.equal(flatMax.feeInr, 30);
  assert.equal(flatMax.netInr, 470);
  // Fee inside [min, max] is kept as-is: 20% of 500 = 100, min 5 / max 20 -> 20.
  const both = rules.computeWithdrawFee(500, { type: 'percent', value: 20, minFee: 5, maxFee: 20 });
  assert.equal(both.feeInr, 20);
  assert.equal(both.netInr, 480);
});

test('withdraw fee: never above gross, never negative, net floors at 0', () => {
  const over = rules.computeWithdrawFee(500, { type: 'flat', value: 600 });
  assert.equal(over.feeInr, 500);
  assert.equal(over.netInr, 0);
  const equal = rules.computeWithdrawFee(500, { type: 'flat', value: 500 });
  assert.equal(equal.feeInr, 500);
  assert.equal(equal.netInr, 0);
  // minFee above gross is capped at gross too.
  const bigMin = rules.computeWithdrawFee(30, { type: 'percent', value: 10, minFee: 40, maxFee: 50 });
  assert.equal(bigMin.feeInr, 30);
  assert.equal(bigMin.netInr, 0);
  const zeroGross = rules.computeWithdrawFee(0, { type: 'flat', value: 10 });
  assert.equal(zeroGross.feeInr, 0);
  assert.equal(zeroGross.netInr, 0);
  const negativeGross = rules.computeWithdrawFee(-50, { type: 'flat', value: 10 });
  assert.equal(negativeGross.feeInr, 0);
  assert.equal(negativeGross.netInr, 0);
  // Invalid fee on compute behaves like free.
  const invalid = rules.computeWithdrawFee(500, { type: 'percent', value: 2, minFee: 50, maxFee: 20 });
  assert.equal(invalid.feeInr, 0);
  assert.equal(invalid.netInr, 500);
  assert.equal(invalid.type, 'none');
});

test('withdraw fee: rounding to 2 decimals (2.5% of 333.33 = 8.33)', () => {
  const r = rules.computeWithdrawFee(333.33, { type: 'percent', value: 2.5 });
  assert.equal(r.feeInr, 8.33); // 8.33325 rounds to 8.33
  assert.equal(r.netInr, 325); // 333.33 - 8.33 = 325.00
  // Percent edge: 0.999% of 100 = 0.999 -> 1.00; flat 0.999 -> 1.00.
  const edgePct = rules.computeWithdrawFee(100, { type: 'percent', value: 0.999 });
  assert.equal(edgePct.feeInr, 1);
  assert.equal(edgePct.netInr, 99);
  const edgeFlat = rules.computeWithdrawFee(100, { type: 'flat', value: 0.999 });
  assert.equal(edgeFlat.feeInr, 1);
  assert.equal(edgeFlat.netInr, 99);
  // Half paise round up: 0.5% of 1 = 0.005 -> 0.01.
  const half = rules.computeWithdrawFee(1, { type: 'percent', value: 0.5 });
  assert.equal(half.feeInr, 0.01);
  assert.equal(half.netInr, 0.99);
  // Fee is rounded BEFORE the maxFee clamp: raw 8.33325 -> 8.33, maxFee 8.33 keeps 8.33.
  const beforeClamp = rules.computeWithdrawFee(333.33, { type: 'percent', value: 2.5, maxFee: 8.33 });
  assert.equal(beforeClamp.feeInr, 8.33);
  assert.equal(beforeClamp.netInr, 325);
});

test('withdraw fee: realistic gross (10000 diamonds -> 100 INR) examples', () => {
  // 2% of 100 = 2 -> net 98.
  const pct = rules.computeWithdrawFee(100, { type: 'percent', value: 2 });
  assert.equal(pct.feeInr, 2);
  assert.equal(pct.netInr, 98);
  // Flat 5 with min 10 -> fee 10, net 90.
  const min = rules.computeWithdrawFee(100, { type: 'flat', value: 5, minFee: 10 });
  assert.equal(min.feeInr, 10);
  assert.equal(min.netInr, 90);
  // 50% fee on 100 -> 50 fee, 50 net.
  const half = rules.computeWithdrawFee(100, { type: 'percent', value: 50 });
  assert.equal(half.feeInr, 50);
  assert.equal(half.netInr, 50);
});
