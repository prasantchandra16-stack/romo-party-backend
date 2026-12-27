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

