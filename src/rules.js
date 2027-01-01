/**
 * Pure server-side economy rules shared by the API and tests.
 * Active-EXP defaults mirror the Flutter ActiveExpService (app_config/level_rules).
 */

const DEFAULT_ACTIVE_RULES = Object.freeze({
  activeDailyCap: 200,
  tasks: Object.freeze({
    checkin: 20,
    listening15m: 60,
    speaking: 60,
    chat: 20,
    follow: 20,
    freeBox: 20,
  }),
  taskExp: Object.freeze({
    checkin: 20,
    listening15m: 10,
    speaking: 15,
    chat: 2,
    follow: 10,
    freeBox: 20,
  }),
  activeMultiplier: 1.0,
});

// Flutter calls the legacy short names ('listen', 'speak', 'game') in places.
const TASK_ALIASES = Object.freeze({
  checkin: 'checkin',
  listen: 'listen',
  listening15m: 'listen',
  speak: 'speak',
  speaking: 'speak',
  chat: 'chat',
  follow: 'follow',
  game: 'game',
  freeBox: 'game',
});

const TASK_STORAGE_KEY = Object.freeze({
  checkin: 'checkin',
  listen: 'listen',
  speak: 'speak',
  chat: 'chat',
  follow: 'follow',
  game: 'game',
});

const TASK_CONFIG_KEY = Object.freeze({
  checkin: 'checkin',
  listen: 'listening15m',
  speak: 'speaking',
  chat: 'chat',
  follow: 'follow',
  game: 'freeBox',
});

/** Return the canonical task key or '' when unknown. */
function normalizeTask(value) {
  const key = String(value || '').trim();
  return TASK_ALIASES[key] || '';
}

/** IST day key (UTC+05:30) — same day boundary the Flutter ActiveExpService uses. */
function istDayKey(date = new Date()) {
  const shifted = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const numOr = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fallback);

/** Merge an admin-level_rules document over the defaults, with type validation. */
function mergeActiveRules(raw) {
  const out = {
    activeDailyCap: DEFAULT_ACTIVE_RULES.activeDailyCap,
    tasks: { ...DEFAULT_ACTIVE_RULES.tasks },
    taskExp: { ...DEFAULT_ACTIVE_RULES.taskExp },
    activeMultiplier: DEFAULT_ACTIVE_RULES.activeMultiplier,
  };
  const d = raw && typeof raw === 'object' ? raw : {};
  const cap = Number(d.activeDailyCap);
  if (Number.isFinite(cap) && cap > 0) out.activeDailyCap = Math.floor(cap);
  if (d.tasks && typeof d.tasks === 'object') {
    for (const k of Object.keys(out.tasks)) out.tasks[k] = numOr(d.tasks[k], out.tasks[k]);
  }
  if (d.taskExp && typeof d.taskExp === 'object') {
    for (const k of Object.keys(out.taskExp)) out.taskExp[k] = numOr(d.taskExp[k], out.taskExp[k]);
  }
  const mult = Number(d.activeMultiplier);
  if (Number.isFinite(mult) && mult > 0) out.activeMultiplier = mult;
  return out;
}

/**
 * How many EXP may be granted for a task right now.
 * The client never decides the amount — it only sends the task name.
 */
function calcActiveTaskGain(rules, task, dayTotal, taskTotal) {
  const canonical = normalizeTask(task);
  if (!canonical) return { canonical: '', gain: 0, cap: 0 };
  const configKey = TASK_CONFIG_KEY[canonical];
  const base = numOr(rules.taskExp[configKey], 0);
  const cap = numOr(rules.tasks[configKey], 0);
  const multiplied = rules.activeMultiplier === 1 ? base : Math.round(base * rules.activeMultiplier);
  const remainingTask = Math.max(0, cap - numOr(taskTotal, 0));
  const remainingDay = Math.max(0, rules.activeDailyCap - numOr(dayTotal, 0));
  return { canonical, gain: Math.max(0, Math.min(multiplied, remainingTask, remainingDay)), cap };
}

/** Largest level whose threshold <= exp. thresholds[0] is always 0. */
function levelFromExp(exp, thresholds) {
  const value = Number(exp) || 0;
  const arr = Array.isArray(thresholds) ? thresholds : [0];
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (arr[mid] <= value) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Withdrawal payout fees (admin-configurable per payout method).
//
// fee: { type: 'none' | 'percent' | 'flat', value, minFee, maxFee }
//   percent -> value is a percentage of the gross INR payout
//   flat    -> value is a fixed INR amount
//   minFee / maxFee are INR bounds; 0 or missing means "no bound".
// The fee is DEDUCTED from the payout (never charged as extra Diamonds).
// ---------------------------------------------------------------------------
const WITHDRAW_FEE_TYPES = Object.freeze(['none', 'percent', 'flat']);
const WITHDRAW_FEE_DEFAULT = Object.freeze({ type: 'none', value: 0, minFee: 0, maxFee: 0 });
const WITHDRAW_FEE_LIMITS = Object.freeze({
  percentMax: 99.99,
  flatMax: 1000000,
  boundMax: 1000000,
});

/** Round a monetary value to 2 decimals (INR paise). Matches admin/app Math.round(x*100)/100. */
function roundInr(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * Normalize any fee value (DB config, admin input default, method object) to
 * { type, value, minFee, maxFee }. Missing or invalid -> all-free { none }. Always
 * returns a fresh object, so callers can store/attach it without mutating inputs.
 */
function normalizeWithdrawFee(raw) {
  const free = () => ({ ...WITHDRAW_FEE_DEFAULT });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return free();
  const type = String(raw.type == null ? '' : raw.type).trim().toLowerCase();
  if (!WITHDRAW_FEE_TYPES.includes(type) || type === 'none') return free();
  const read = (v) => {
    if (v === undefined || v === null || v === '') return 0;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  };
  const value = read(raw.value);
  const minFee = read(raw.minFee);
  const maxFee = read(raw.maxFee);
  if (!Number.isFinite(value) || !Number.isFinite(minFee) || !Number.isFinite(maxFee)) return free();
  if (type === 'percent' && value > WITHDRAW_FEE_LIMITS.percentMax) return free();
  if (type === 'flat' && value > WITHDRAW_FEE_LIMITS.flatMax) return free();
  if (minFee > WITHDRAW_FEE_LIMITS.boundMax || maxFee > WITHDRAW_FEE_LIMITS.boundMax) return free();
  if (minFee > 0 && maxFee > 0 && maxFee < minFee) return free();
  return { type, value, minFee, maxFee };
}

/**
 * Compute the payout fee for a GROSS INR amount.
 * Order: fee = round2(percent of gross | flat value) -> apply minFee floor ->
 * apply maxFee cap -> cap at gross -> netInr = round2(gross - fee).
 * `feeInr` is never negative and never exceeds `gross`; gross is floored at 0.
 */
function computeWithdrawFee(grossInr, rawFee) {
  const fee = normalizeWithdrawFee(rawFee);
  const gross = Math.max(0, roundInr(grossInr));
  let feeInr = 0;
  if (fee.type === 'percent') feeInr = roundInr((gross * fee.value) / 100);
  else if (fee.type === 'flat') feeInr = roundInr(fee.value);
  if (fee.minFee > 0) feeInr = Math.max(feeInr, fee.minFee);
  if (fee.maxFee > 0) feeInr = Math.min(feeInr, fee.maxFee);
  feeInr = Math.min(feeInr, gross);
  if (!(feeInr > 0)) feeInr = 0;
  const netInr = roundInr(Math.max(0, gross - feeInr));
  return {
    type: fee.type,
    value: fee.value,
    minFee: fee.minFee,
    maxFee: fee.maxFee,
    feeInr,
    netInr,
  };
}

module.exports = {
  DEFAULT_ACTIVE_RULES,
  TASK_CONFIG_KEY,
  TASK_STORAGE_KEY,
  normalizeTask,
  istDayKey,
  mergeActiveRules,
  calcActiveTaskGain,
  levelFromExp,
  WITHDRAW_FEE_TYPES,
  WITHDRAW_FEE_DEFAULT,
  WITHDRAW_FEE_LIMITS,
  roundInr,
  normalizeWithdrawFee,
  computeWithdrawFee,
};
