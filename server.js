/**
 * Romo Party backend — Node.js (Express + Mongoose) + MongoDB romo_party
 *
 * Env vars (Render -> Environment):
 *   MONGO_URI       = mongodb+srv://USER:PASSWORD@romoparty.gaczkoi.mongodb.net/romo_party?retryWrites=true&w=majority
 *   MONGO_DB        = romo_party  (optional, default romo_party)
 *   ADMIN_API_KEY   = admin panel requests ke liye secret (x-admin-key header)
 *   CORS_ORIGINS    = comma separated extra allowed origins (optional)
 *   PORT            = Render sets this automatically (optional, default 3000)
 *
 * Start:  npm start  ->  node server.js
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { initializeApp: initFirebaseApp, getApps: getFirebaseApps } = require('firebase-admin/app');
const { getAuth: getFirebaseAuth } = require('firebase-admin/auth');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const {
  TASK_STORAGE_KEY,
  normalizeTask,
  istDayKey,
  mergeActiveRules,
  calcActiveTaskGain,
  levelFromExp,
} = require('./src/rules');
const LEVEL_THRESHOLDS = require('./src/level_thresholds.json');

const PORT = process.env.PORT || 3000;
const MONGO_URI = (process.env.MONGO_URI || process.env.MONGODB_URI || '').trim();
const MONGO_DB = process.env.MONGO_DB || process.env.MONGODB_DB || 'romo_party';
const ADMIN_API_KEY = (process.env.ADMIN_API_KEY || '').trim();
const FIREBASE_PROJECT_ID = (process.env.FIREBASE_PROJECT_ID || 'apnaclub-97b6f').trim();
// Admin identity: either a Firebase ID token whose uid/email is listed here, or x-admin-key.
const ADMIN_UIDS = new Set(
  (process.env.ADMIN_UIDS || '1fJHw85OpNNNy29WQbGQjeQhjrn1')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
);
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || 'admin@apnaclub.com')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
);

// Cloudflare R2 (optional until credentials are configured).
const R2_ACCOUNT_ID = (process.env.R2_ACCOUNT_ID || '').trim();
const R2_BUCKET = (process.env.R2_BUCKET || '').trim();
const R2_ACCESS_KEY_ID = (process.env.R2_ACCESS_KEY_ID || '').trim();
const R2_SECRET_ACCESS_KEY = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
const R2_PUBLIC_BASE_URL = (process.env.R2_PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');

let fbAuth = null;
try {
  if (!getFirebaseApps().length) initFirebaseApp({ projectId: FIREBASE_PROJECT_ID });
  fbAuth = getFirebaseAuth();
} catch (err) {
  console.error('Firebase Admin init failed:', err.message);
}
let r2Client = null;
if (R2_ACCOUNT_ID && R2_BUCKET && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY) {
  r2Client = new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  });
}
function r2Configured() {
  return !!r2Client;
}

const ALLOWED_ORIGINS = (
  process.env.CORS_ORIGINS ||
  'https://apnaclub-97b6f.web.app,https://www.apnaclub-97b6f.web.app,https://adminpannelromeo.blogspot.com'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const app = express();
app.set('trust proxy', 1);
app.use(
  cors({
    origin(origin, cb) {
      // Mobile apps / curl me Origin header nahi hota -> allow.
      if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
  })
);
app.use(express.json({ limit: '256kb' }));

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'Too many requests, please try again later' },
});
const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'Too many write requests, please try again later' },
});
app.use('/api/', generalLimiter);

// ---------------------------------------------------------------------------
// Models (romo_party database)
// ---------------------------------------------------------------------------
const userSchema = new mongoose.Schema(
  {
    uid: { type: String, required: true, unique: true, index: true },
    name: { type: String, default: '' },
    avatar: { type: String, default: '' },
    coins: { type: Number, default: 0 },
    diamonds: { type: Number, default: 0 },
    vCoins: { type: Number, default: 0 },
    wealthExp: { type: Number, default: 0 },
    charmExp: { type: Number, default: 0 },
    activeExp: { type: Number, default: 0 },
    activeExpDate: { type: String, default: '' },
    levelExp: { type: Number, default: 0 },
    level: { type: Number, default: 0 },
    expToday: { type: Number, default: 0 },
    expDayKey: { type: String, default: '' },
    birthday: { type: String, default: '' },
    isHost: { type: Boolean, default: false },
    isVerified: { type: Boolean, default: false },
    giftReceived: { type: Number, default: 0 },
    giftSent: { type: Number, default: 0 },
    hostScore: { type: Number, default: 0 },
    vipExpiry: { type: Date, default: null },
    vipLevel: { type: Number, default: 0 },
    vipExp: { type: Number, default: 0 },
    vipPoints: { type: Number, default: 0 },
    vipExpiresAt: { type: Date, default: null },
    itemInventory: { type: mongoose.Schema.Types.Mixed },
    streak: { type: Number, default: 0 },
    lastClaimAt: { type: Date, default: null },
    luckySpinDay: { type: String, default: '' },
    luckySpinCount: { type: Number, default: 0 },
    bonusPool: { type: Number, default: 0 },
    bonusPoolDate: { type: String, default: '' },
    bonusPending: { type: Number, default: 0 },
    lastBonusAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
    lastLoginAt: { type: Date, default: Date.now },
  },
  { collection: 'user', strict: false, minimize: false }
);

const transactionSchema = new mongoose.Schema(
  {
    uid: { type: String, index: true },
    type: { type: String, index: true }, // auth_sync | recharge | gift_send | vip_purchase | active_exp
    currency: String, // coins | diamonds | vCoins | activeExp | ...
    amount: Number, // positive = credit, negative = debit
    balanceAfter: Number,
    counterpartyUid: String,
    giftId: String,
    giftName: String,
    planId: String,
    ref: String,
    idempotencyKey: { type: String, unique: true, sparse: true },
    meta: Object,
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'transactions' }
);

const storeItemSchema = new mongoose.Schema(
  {
    itemId: { type: String, required: true, unique: true, index: true },
    type: { type: String, default: 'item', index: true },
    name: { type: String, default: '' },
    description: { type: String, default: '' },
    price: { type: Number, default: 0 },
    currency: { type: String, default: 'diamonds' },
    days: { type: Number, default: 0 },
    assetUrl: { type: String, default: '' },
    active: { type: Boolean, default: true, index: true },
    sort: { type: Number, default: 0 },
    meta: { type: Object, default: {} },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'store_items', strict: false, minimize: false }
);
const agencySchema = new mongoose.Schema(
  {
    agencyId: { type: String, required: true, unique: true, index: true },
    name: { type: String, default: '' },
    ownerUid: { type: String, default: '', index: true },
    logoUrl: { type: String, default: '' },
    description: { type: String, default: '' },
    active: { type: Boolean, default: true },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'agencies', strict: false, minimize: false }
);
const levelConfigSchema = new mongoose.Schema(
  {
    type: { type: String, required: true, unique: true },
    thresholds: { type: [Number], default: [] },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'levels', minimize: false }
);
const settingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    value: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'app_config', minimize: false }
);

const gameRoundSchema = new mongoose.Schema(
  {
    roundId: { type: String, required: true, unique: true, index: true },
    mode: { type: String, required: true, index: true },
    roomId: { type: String, required: true, index: true },
    profile: { type: String, default: 'standard' },
    phase: { type: String, default: 'betting' },
    openAt: Date,
    closeAt: Date,
    resultAt: { type: Date, default: null },
    resultIndex: { type: Number, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'game_rounds', strict: false, minimize: false }
);
const gameRoomStateSchema = new mongoose.Schema(
  {
    stateKey: { type: String, required: true, unique: true, index: true },
    mode: String,
    roomId: String,
    roundId: String,
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'game_room_states', strict: false, minimize: false }
);
const gameBetSchema = new mongoose.Schema(
  {
    betKey: { type: String, required: true, unique: true, index: true },
    mode: { type: String, required: true, index: true },
    roomId: { type: String, required: true, index: true },
    roundId: { type: String, required: true, index: true },
    uid: { type: String, required: true, index: true },
    bets: { type: [Number], default: [] },
    total: { type: Number, default: 0 },
    settled: { type: Boolean, default: false, index: true },
    win: { type: Number, default: 0 },
    resultIndex: { type: Number, default: null },
    settledAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'game_bets', strict: false, minimize: false }
);
gameBetSchema.index({ mode: 1, roomId: 1, settled: 1 });
const gameResultSchema = new mongoose.Schema(
  {
    resultKey: { type: String, required: true, unique: true, index: true },
    roundId: { type: String, required: true, index: true },
    mode: { type: String, required: true, index: true },
    roomId: { type: String, required: true, index: true },
    uid: { type: String, required: true, index: true },
    total: { type: Number, default: 0 },
    win: { type: Number, default: 0 },
    food: { type: String, default: '' },
    emoji: { type: String, default: '' },
    multiplier: { type: Number, default: 0 },
    resultIndex: { type: Number, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'game_results', strict: false, minimize: false }
);
gameResultSchema.index({ mode: 1, roomId: 1, createdAt: -1 });

const User = mongoose.models.User || mongoose.model('User', userSchema);
const Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);
const StoreItem = mongoose.models.StoreItem || mongoose.model('StoreItem', storeItemSchema);
const Agency = mongoose.models.Agency || mongoose.model('Agency', agencySchema);
const LevelConfig = mongoose.models.LevelConfig || mongoose.model('LevelConfig', levelConfigSchema);
const Setting = mongoose.models.Setting || mongoose.model('Setting', settingSchema);
const GameRound = mongoose.models.GameRound || mongoose.model('GameRound', gameRoundSchema);
const GameRoomState = mongoose.models.GameRoomState || mongoose.model('GameRoomState', gameRoomStateSchema);
const GameBet = mongoose.models.GameBet || mongoose.model('GameBet', gameBetSchema);
const GameResult = mongoose.models.GameResult || mongoose.model('GameResult', gameResultSchema);

const CURRENCIES = ['coins', 'diamonds', 'vCoins'];
const ACTIVE_EXP_DAILY_CAP = 200;

// ---------------------------------------------------------------------------
// MongoDB connection (Mongoose)
// ---------------------------------------------------------------------------
let dbState = MONGO_URI ? 'connecting' : 'not_configured';
mongoose.connection.on('connected', () => {
  dbState = 'connected';
  console.log('MongoDB Connected:', MONGO_DB);
});
mongoose.connection.on('error', (err) => {
  dbState = 'error';
  console.error('MongoDB connection error:', err.message);
});
mongoose.connection.on('disconnected', () => {
  dbState = 'disconnected';
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
function respondError(res, err) {
  const status = err && err.status ? err.status : 500;
  if (status >= 500) console.error('[api] error:', err && err.message);
  if (res.headersSent) return;
  // Admin-only diagnostic detail (?debug=1 with an admin Firebase token) — never exposed to normal clients.
  const rq = res.req;
  const dbg = !!(rq && rq.query && rq.query.debug === '1' && rq.user && (isAdminUid(rq.user.uid) || isAdminEmail(rq.user.email)));
  const detail = String((err && err.message) || err || 'error') + (err && err.code ? ` [code ${err.code}]` : '');
  res.status(status).json({ ok: false, error: status >= 500 ? (dbg ? detail : 'Server error') : err.message });
}
function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
function requireDb(res) {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ ok: false, error: 'DB not connected' });
    return false;
  }
  return true;
}
function bearerToken(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return '';
  return h.slice(7).trim();
}
function isAdminUid(uid) {
  return !!uid && ADMIN_UIDS.has(uid);
}
function isAdminEmail(email) {
  return !!email && ADMIN_EMAILS.has(String(email).toLowerCase());
}
function adminKeyValid(req) {
  if (!ADMIN_API_KEY) return false;
  const given = req.header('x-admin-key') || '';
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function verifyFirebaseIdToken(token) {
  if (!fbAuth) throw httpError(503, 'Firebase auth not configured');
  return fbAuth.verifyIdToken(token);
}
/** Verify Firebase ID token; req.user.uid is the ONLY trusted user identity. */
async function requireAuth(req, res, next) {
  try {
    const token = bearerToken(req);
    if (!token) return res.status(401).json({ ok: false, error: 'Firebase ID token required (Authorization: Bearer ...)' });
    const decoded = await verifyFirebaseIdToken(token);
    req.user = { uid: decoded.uid, email: String(decoded.email || '').toLowerCase(), decoded };
    return next();
  } catch (err) {
    const status = err && err.status ? err.status : 401;
    return res.status(status).json({
      ok: false,
      error: status === 401 ? 'Invalid or expired Firebase ID token' : err.message,
    });
  }
}
/** Admin = valid x-admin-key OR Firebase token whose uid/email is allow-listed. */
async function requireAdmin(req, res, next) {
  if (adminKeyValid(req)) {
    req.admin = { via: 'apiKey' };
    return next();
  }
  const token = bearerToken(req);
  if (!token) {
    return res.status(401).json({ ok: false, error: 'Admin authentication required (Firebase ID token or x-admin-key)' });
  }
  try {
    const decoded = await verifyFirebaseIdToken(token);
    const email = String(decoded.email || '').toLowerCase();
    if (isAdminUid(decoded.uid) || isAdminEmail(email)) {
      req.user = { uid: decoded.uid, email, decoded };
      req.admin = { via: 'firebase' };
      return next();
    }
    return res.status(403).json({ ok: false, error: 'Admin access denied' });
  } catch (err) {
    return res.status(401).json({ ok: false, error: 'Invalid or expired Firebase ID token' });
  }
}
function canAccessUid(req, uid) {
  return !!uid && ((req.user && req.user.uid === uid) || (req.user && (isAdminUid(req.user.uid) || isAdminEmail(req.user.email))) || !!req.admin);
}

async function loadThresholds(type) {
  try {
    const d = await LevelConfig.findOne({ type }).lean();
    if (d && Array.isArray(d.thresholds) && d.thresholds.length === LEVEL_THRESHOLDS.length) {
      return d.thresholds.map(Number);
    }
  } catch (_) {}
  return LEVEL_THRESHOLDS;
}
async function loadActiveRules() {
  try {
    const d = await Setting.findOne({ key: 'level_rules' }).lean();
    return mergeActiveRules(d && d.value ? d.value : {});
  } catch (_) {
    return mergeActiveRules({});
  }
}
function publicUser(u) {
  if (!u) return null;
  const out = { ...u };
  for (const k of ['email', 'coins', 'diamonds', 'vCoins', 'vipExpiry', 'lastTopupAt']) delete out[k];
  return out;
}
async function runTx(work) {
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => {
      out = await work(session);
    });
    return out;
  } finally {
    await session.endSession();
  }
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------
app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'romo-party-backend', db: dbState, database: MONGO_DB });
});

app.get('/health', async (_req, res) => {
  let dbOk = false;
  let pingMs = null;
  if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
    try {
      const t0 = Date.now();
      await mongoose.connection.db.admin().ping();
      dbOk = true;
      pingMs = Date.now() - t0;
      dbState = 'connected';
    } catch (_) {
      dbState = 'error';
    }
  }
  res.json({
    ok: true,
    service: 'romo-party-backend',
    db: dbOk ? 'connected' : dbState,
    database: MONGO_DB,
    pingMs,
    time: new Date().toISOString(),
  });
});

app.get('/api/collections', requireAdmin, async (_req, res) => {
  try {
    if (!requireDb(res)) return;
    const cols = await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray();
    res.json({ ok: true, database: MONGO_DB, collections: cols.map((c) => c.name) });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// AUTH SYNC — Firebase login ke baad uid/name/avatar/vipExpiry upsert
// ---------------------------------------------------------------------------
async function authSyncHandler(req, res) {
  try {
    if (!requireDb(res)) return;
    const uid = req.user.uid; // from verified Firebase ID token — never trusted from body
    const body = req.body || {};
    const set = { lastLoginAt: new Date() };
    if (body.name !== undefined) set.name = String(body.name || '').slice(0, 120);
    if (body.email !== undefined) set.email = String(body.email || '').slice(0, 200);
    if (body.username !== undefined) set.username = String(body.username || '').slice(0, 60);
    if (body.gender !== undefined) set.gender = String(body.gender || '').slice(0, 20);
    if (body.country !== undefined) set.country = String(body.country || '').slice(0, 60);
    if (body.birthday !== undefined) set.birthday = String(body.birthday || '').slice(0, 20);
    if (body.age !== undefined && Number.isFinite(Number(body.age))) set.age = Number(body.age);
    // Never accept wallet/balance/VIP values from the app. Only profile/media URL fields here.
    const avatar = body.avatarUrl !== undefined ? body.avatarUrl : body.avatar;
    if (avatar !== undefined) {
      const a = String(avatar || '').trim();
      if (a.length > 2048) return res.status(400).json({ ok: false, error: 'avatar URL too long' });
      if (a && !/^https?:\/\//i.test(a)) return res.status(400).json({ ok: false, error: 'avatar must be an https URL (upload media to R2 first)' });
      set.avatarUrl = a;
    }
    if (body.displayId !== undefined) set.displayId = String(body.displayId || '').slice(0, 40);
    const existed = await User.exists({ uid });
    const user = await User.findOneAndUpdate(
      { uid },
      { $set: set, $setOnInsert: { uid, createdAt: new Date(), coins: 1500, diamonds: 500 } },
      { upsert: true, new: true, setDefaultsOnInsert: true, lean: true }
    );
    if (!existed) {
      await Transaction.create({
        uid,
        type: 'auth_sync',
        currency: 'profile',
        amount: 0,
        meta: { name: user.name || '', created: true, signupBonus: { coins: 1500, diamonds: 500 } },
      });
    }
    res.json({ ok: true, created: !existed, user });
  } catch (err) {
    respondError(res, err);
  }
}

app.post('/api/auth/sync', writeLimiter, requireAuth, authSyncHandler);
app.post('/api/users/sync', writeLimiter, requireAuth, authSyncHandler); // old Flutter builds compat

app.get('/api/users/:uid', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const user = await User.findOne({ uid: req.params.uid }).lean();
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({ ok: true, user: canAccessUid(req, req.params.uid) ? user : publicUser(user) });
  } catch (err) {
    respondError(res, err);
  }
});

// Logged-in user's full profile + wallet (self only).
app.get('/api/me', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const user = await User.findOne({ uid: req.user.uid }).lean();
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({ ok: true, user });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// WALLET
// ---------------------------------------------------------------------------
app.get('/api/wallet/:uid', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    if (!canAccessUid(req, req.params.uid)) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const u = await User.findOne({ uid: req.params.uid }).lean();
    if (!u) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({
      ok: true,
      uid: u.uid,
      wallet: {
        coins: u.coins || 0,
        diamonds: u.diamonds || 0,
        vCoins: u.vCoins || 0,
        wealthExp: u.wealthExp || 0,
        charmExp: u.charmExp || 0,
        activeExp: u.activeExp || 0,
        activeExpDate: u.activeExpDate || '',
        activeExpDailyCap: ACTIVE_EXP_DAILY_CAP,
        vipExpiry: u.vipExpiry || null,
      },
    });
  } catch (err) {
    respondError(res, err);
  }
});

/**
 * ADMIN recharge — x-admin-key header required.
 * Body: { uid, coins?, diamonds?, vCoins?, amount?, note?, idempotencyKey? }
 */
app.post('/api/wallet/recharge', writeLimiter, requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = String(b.uid || '').trim();
    if (!uid) return res.status(400).json({ ok: false, error: 'uid required' });
    const amounts = {
      coins: Number(b.coins || 0),
      diamonds: Number(b.diamonds || 0),
      vCoins: Number(b.vCoins || 0),
    };
    for (const [k, v] of Object.entries(amounts)) {
      if (!Number.isFinite(v) || v < 0) return res.status(400).json({ ok: false, error: 'invalid ' + k });
    }
    if (amounts.coins + amounts.diamonds + amounts.vCoins <= 0) {
      return res.status(400).json({ ok: false, error: 'at least one of coins/diamonds/vCoins must be > 0' });
    }
    const idem = String(b.idempotencyKey || '').trim();

    if (idem) {
      const prev = await Transaction.findOne({ idempotencyKey: idem }).lean();
      if (prev) return res.json({ ok: true, duplicate: true, transaction: prev });
    }

    let out;
    try {
      out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        const created = [];
        for (const k of CURRENCIES) {
          const add = amounts[k];
          if (add <= 0) continue;
          u[k] = (u[k] || 0) + add;
          created.push({
            uid,
            type: 'recharge',
            currency: k,
            amount: add,
            balanceAfter: u[k],
            ref: b.note || '',
            idempotencyKey: idem ? `${idem}:${k}` : undefined,
          });
        }
        u.lastTopupAt = new Date();
        await u.save({ session });
        const txs = await Transaction.create(created, { session, ordered: true });
        return { wallet: u.toObject(), transactions: txs };
      });
    } catch (e) {
      if (e && e.code === 11000 && idem) {
        const prev = await Transaction.find({ idempotencyKey: { $regex: '^' + idem + ':' } }).lean();
        return res.json({ ok: true, duplicate: true, transactions: prev });
      }
      throw e;
    }
    res.json({ ok: true, wallet: out.wallet, transactions: out.transactions });
  } catch (err) {
    respondError(res, err);
  }
});

/**
 * Active EXP — daily cap 200, transaction safe.
 * Body: { uid, amount }
 */
app.post('/api/wallet/active-exp', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = req.user.uid; // never trust uid or amount from the client
    const task = normalizeTask(b.task ?? b.source ?? '');
    if (!task) {
      return res.status(400).json({ ok: false, error: 'unknown task (checkin, listen/listening15m, speak/speaking, chat, follow, game/freeBox)' });
    }
    const rules = await loadActiveRules();
    const thresholds = await loadThresholds('active');
    const day = istDayKey();
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      const sameDay = (u.expDayKey || u.activeExpDate) === day;
      const dayTotal = sameDay ? Number(u.expToday) || 0 : 0;
      const taskKey = TASK_STORAGE_KEY[task];
      const taskTotal = sameDay ? Number(u.get('expToday_' + taskKey)) || 0 : 0;
      const calc = calcActiveTaskGain(rules, task, dayTotal, taskTotal);
      const add = calc.gain;
      if (add <= 0) throw httpError(400, 'daily active exp cap reached');

      const curExp = Number(u.levelExp ?? u.activeExp) || 0;
      const newExp = curExp + add;
      const newLevel = levelFromExp(newExp, thresholds);
      const newDaily = dayTotal + add;
      const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
      const nextReset = new Date(
        Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() + 1) - 5.5 * 60 * 60 * 1000
      );
      u.set('expToday_' + taskKey, taskTotal + add);
      u.set({
        levelExp: newExp,
        activeExp: newExp,
        level: newLevel,
        activeLevel: newLevel,
        expToday: newDaily,
        activeDailyExp: newDaily,
        expDayKey: day,
        activeExpDate: day,
        activeResetAt: nextReset,
      });
      await u.save({ session });
      const [tx] = await Transaction.create(
        [
          {
            uid,
            type: 'active_exp',
            currency: 'activeExp',
            amount: add,
            balanceAfter: newExp,
            meta: { task, day, expToday: newDaily, taskTotal: taskTotal + add },
          },
        ],
        { session, ordered: true }
      );
      return {
        added: add,
        task,
        activeExp: newExp,
        level: newLevel,
        expToday: newDaily,
        remaining: Math.max(0, rules.activeDailyCap - newDaily),
        transaction: tx,
      };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// SELF DEMO TOP-UP (coin_store_screen) — server-validated packages + atomic wallet/VIP update
// Body: { currency: 'coins'|'diamonds', amount: <total credited>, idempotencyKey }
// ---------------------------------------------------------------------------
const TOPUP_ALLOWED = Object.freeze({
  coins: new Set([1000, 5000, 12000, 30000, 70000, 150000]),
  diamonds: new Set([100, 500, 1200, 3000, 7000, 15000]),
});
function topupWalletSnapshot(u) {
  if (!u) return null;
  const inv = Array.isArray(u.itemInventory) ? u.itemInventory : [];
  const vipExp = Number(u.vipExp ?? u.vipPoints ?? 0) || 0;
  return {
    coins: Number(u.coins) || 0,
    diamonds: Number(u.diamonds) || 0,
    vipExp,
    vipPoints: vipExp,
    vipLevel: Number(u.vipLevel) || 0,
    vipExpiresAt: u.vipExpiresAt || null,
    itemInventory: inv,
  };
}
app.post('/api/wallet/topup', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = req.user.uid;
    const currency = String(b.currency || '');
    const amount = Number(b.amount);
    const idem = String(b.idempotencyKey || '').trim();
    if (!Object.prototype.hasOwnProperty.call(TOPUP_ALLOWED, currency)) {
      return res.status(400).json({ ok: false, error: 'currency must be coins or diamonds' });
    }
    // base pack amount + admin-configured bonus accepted: base <= total <= 1.5*base
    const topupOk = Number.isSafeInteger(amount) && Array.from(TOPUP_ALLOWED[currency]).some((base) => amount >= base && amount <= Math.floor(base * 1.5));
    if (!topupOk) {
      return res.status(400).json({ ok: false, error: 'invalid top-up package amount' });
    }
    if (!idem) return res.status(400).json({ ok: false, error: 'idempotencyKey is required' });
    const idemKey = `${idem}:topup`;
    const prev = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
    if (prev) {
      const cur = await User.findOne({ uid }).lean();
      return res.json({ ok: true, duplicate: true, transaction: prev, wallet: topupWalletSnapshot(cur) });
    }

    let out;
    try {
      out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        u[currency] = (Number(u[currency]) || 0) + amount;

        const expBefore = Number(u.get('vipExp') ?? u.get('vipPoints') ?? 0) || 0;
        const expAfter = expBefore + amount;
        const level = Math.max(1, Math.min(8, Math.floor(expAfter / 5000) + 1));
        const expiry = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
        const expIso = expiry.toISOString().slice(0, 10);
        const vipItems = ['vip1_frame', 'vip1_bubble', 'vip1_card', 'vip1_entry', 'vip1_roomframe', 'vip1_title'];
        const oldInv = Array.isArray(u.toObject().itemInventory) ? u.toObject().itemInventory : [];
        const owned = new Set(oldInv.map((x) => String(x)));
        if (level >= 1) for (const it of vipItems) owned.add(`${it}@${expIso}`);
        const inventory = Array.from(owned);

        u.set({
          vipExp: expAfter,
          vipPoints: expAfter,
          vipLevel: level,
          vipExpiresAt: expiry,
          itemInventory: inventory,
        });
        await u.save({ session });
        const [tx] = await Transaction.create(
          [
            {
              uid,
              type: 'topup',
              currency,
              amount,
              balanceAfter: u[currency],
              idempotencyKey: idemKey,
              meta: { demo: true, vipExp: expAfter, vipLevel: level, vipExpiresAt: expiry },
            },
          ],
          { session, ordered: true }
        );
        return {
          wallet: {
            coins: u.coins || 0,
            diamonds: u.diamonds || 0,
            vipExp: expAfter,
            vipPoints: expAfter,
            vipLevel: level,
            vipExpiresAt: expiry,
            itemInventory: inventory,
          },
          transaction: tx,
        };
      });
    } catch (e) {
      if (e && e.code === 11000) {
        const previous = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
        const cur = await User.findOne({ uid }).lean();
        return res.json({ ok: true, duplicate: true, transaction: previous, wallet: topupWalletSnapshot(cur) });
      }
      throw e;
    }
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// GIFT SEND — atomic wallet debit + transaction log
// Body: { fromUid, toUid, giftId?, giftName?, price, currency?: coins|diamonds|vCoins, idempotencyKey? }
// ---------------------------------------------------------------------------
function hostBonusSnapshot(uid, doc) {
  if (!uid || !doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return { uid, bonusPool: Number(o.bonusPool) || 0, bonusPending: Number(o.bonusPending) || 0, bonusPoolDate: String(o.bonusPoolDate || '') };
}
function applyHostBonus(host, total, today) {
  if (!host) return null;
  const o = host.toObject();
  const pool = Number(o.bonusPool) || 0;
  const pending = Number(o.bonusPending) || 0;
  const nextPool = String(o.bonusPoolDate || '') === today ? pool + total : total;
  const nextPending = String(o.bonusPoolDate || '') === today ? pending : (pool > 0 ? pool : pending);
  host.set({ bonusPool: nextPool, bonusPoolDate: today, bonusPending: nextPending });
  return { uid: host.uid, bonusPool: nextPool, bonusPending: nextPending, bonusPoolDate: today };
}

app.post('/api/gifts/send', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const fromUid = req.user.uid; // always the verified Firebase user
    const toUid = String(b.toUid || '').trim();
    const currency = String(b.currency || 'coins');
    const price = Number(b.price);
    const quantity = b.quantity === undefined ? 1 : Number(b.quantity);
    const idem = String(b.idempotencyKey || '').trim();

    if (!toUid) return res.status(400).json({ ok: false, error: 'toUid is required' });
    if (fromUid === toUid) return res.status(400).json({ ok: false, error: 'cannot gift yourself' });
    if (!CURRENCIES.includes(currency)) return res.status(400).json({ ok: false, error: 'invalid currency' });
    if (!Number.isSafeInteger(price) || price <= 0) return res.status(400).json({ ok: false, error: 'price must be a positive integer' });
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999) return res.status(400).json({ ok: false, error: 'quantity must be 1..999' });
    const total = price * quantity;
    if (!Number.isSafeInteger(total) || total <= 0) return res.status(400).json({ ok: false, error: 'invalid total' });
    const hostUid = String(b.hostUid || '').trim();
    // Room gifts credit the receiver's coins (legacy room watcher did this
    // client-side). New clients can opt out with creditReceiver:false.
    const creditReceiver = b.creditReceiver !== false;

    if (idem) {
      const prev = await Transaction.findOne({ idempotencyKey: `${idem}:send` }).lean();
      if (prev) {
        const sender = await User.findOne({ uid: fromUid }).lean();
        const receiver = await User.findOne({ uid: toUid }).lean();
        let hostBonus = null;
        if (hostUid) {
          const h = hostUid === toUid ? receiver : hostUid === fromUid ? sender : await User.findOne({ uid: hostUid }).lean();
          hostBonus = hostBonusSnapshot(hostUid, h);
        }
        return res.json({
          ok: true,
          duplicate: true,
          transaction: prev,
          wallet: sender ? { [currency]: sender[currency] || 0, wealthExp: sender.wealthExp || 0, wealthLevel: sender.wealthLevel || 0, giftSent: sender.giftSent || 0 } : null,
          receiver: receiver ? { coins: receiver.coins || 0, charmExp: receiver.charmExp || 0, charmLevel: receiver.charmLevel || 0, giftReceived: receiver.giftReceived || 0, hostScore: receiver.hostScore || 0 } : null,
          hostBonus,
        });
      }
    }

    const wealthThresholds = await loadThresholds('wealth');
    const charmThresholds = await loadThresholds('charm');
    let out;
    try {
      out = await runTx(async (session) => {
        const sender = await User.findOne({ uid: fromUid }).session(session);
        const receiver = await User.findOne({ uid: toUid }).session(session);
        if (!sender || !receiver) throw httpError(404, 'sender or receiver not found');
        if ((sender[currency] || 0) < total) throw httpError(400, 'insufficient ' + currency);

        sender[currency] = (sender[currency] || 0) - total;
        const newWealthExp = (Number(sender.wealthExp) || 0) + total;
        sender.wealthExp = newWealthExp;
        sender.wealthLevel = levelFromExp(newWealthExp, wealthThresholds);
        sender.giftSent = (Number(sender.giftSent) || 0) + total;
        await sender.save({ session });

        const newCharmExp = (Number(receiver.charmExp) || 0) + total;
        receiver.charmExp = newCharmExp;
        receiver.charmLevel = levelFromExp(newCharmExp, charmThresholds);
        receiver.giftReceived = (Number(receiver.giftReceived) || 0) + total;
        receiver.hostScore = (Number(receiver.hostScore) || 0) + total;
        const newReceiverCoins = (Number(receiver.coins) || 0) + (creditReceiver ? total : 0);
        if (creditReceiver) {
          receiver.coins = newReceiverCoins;
          receiver.updatedAt = new Date();
        }
        await receiver.save({ session });

        let hostBonus = null;
        if (hostUid) {
          let host = null;
          if (hostUid === toUid) host = receiver;
          else if (hostUid === fromUid) host = sender;
          else host = await User.findOne({ uid: hostUid }).session(session);
          if (host) {
            hostBonus = applyHostBonus(host, total, istDayKey(new Date()));
            await host.save({ session });
          }
        }

        const txRows = [
            {
              uid: fromUid,
              type: 'gift_send',
              currency,
              amount: -total,
              balanceAfter: sender[currency],
              counterpartyUid: toUid,
              giftId: String(b.giftId || ''),
              giftName: String(b.giftName || ''),
              idempotencyKey: idem ? `${idem}:send` : undefined,
              meta: { quantity, price, wealthExp: newWealthExp, wealthLevel: sender.wealthLevel },
            },
            {
              uid: toUid,
              type: 'gift_receive',
              currency: 'charmExp',
              amount: total,
              balanceAfter: newCharmExp,
              counterpartyUid: fromUid,
              giftId: String(b.giftId || ''),
              giftName: String(b.giftName || ''),
              idempotencyKey: idem ? `${idem}:receive` : undefined,
              meta: { quantity, price, charmExp: newCharmExp, charmLevel: receiver.charmLevel, receiverCurrency: currency },
            },
        ];
        if (creditReceiver) {
          txRows.push({
            uid: toUid,
            type: 'gift_receive_coins',
            currency: 'coins',
            amount: total,
            balanceAfter: newReceiverCoins,
            counterpartyUid: fromUid,
            giftId: String(b.giftId || ''),
            giftName: String(b.giftName || ''),
            idempotencyKey: idem ? `${idem}:receive_coins` : undefined,
            meta: { quantity, price, giftCurrency: currency, source: 'gift' },
          });
        }
        const [txSend, txRecv, txRecvCoins] = await Transaction.create(txRows, { session, ordered: true });
        return {
          fromUid,
          toUid,
          price,
          quantity,
          total,
          currency,
          transaction: txSend,
          receiverTransaction: txRecv,
          receiverCoinsTransaction: txRecvCoins || null,
          creditReceiver,
          wallet: { [currency]: sender[currency], wealthExp: newWealthExp, wealthLevel: sender.wealthLevel, giftSent: sender.giftSent },
          receiver: { coins: newReceiverCoins, charmExp: newCharmExp, charmLevel: receiver.charmLevel, giftReceived: receiver.giftReceived, hostScore: receiver.hostScore },
          hostBonus,
        };
      });
    } catch (e) {
      if (e && e.code === 11000 && idem) {
        const prev = await Transaction.findOne({ idempotencyKey: `${idem}:send` }).lean();
        const sender = await User.findOne({ uid: fromUid }).lean();
        const receiver = await User.findOne({ uid: toUid }).lean();
        let hostBonus = null;
        if (hostUid) {
          const h = hostUid === toUid ? receiver : hostUid === fromUid ? sender : await User.findOne({ uid: hostUid }).lean();
          hostBonus = hostBonusSnapshot(hostUid, h);
        }
        return res.json({
          ok: true,
          duplicate: true,
          transaction: prev,
          wallet: sender ? { [currency]: sender[currency] || 0, wealthExp: sender.wealthExp || 0, wealthLevel: sender.wealthLevel || 0, giftSent: sender.giftSent || 0 } : null,
          receiver: receiver ? { coins: receiver.coins || 0, charmExp: receiver.charmExp || 0, charmLevel: receiver.charmLevel || 0, giftReceived: receiver.giftReceived || 0, hostScore: receiver.hostScore || 0 } : null,
          hostBonus,
        });
      }
      throw e;
    }
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// VIP PURCHASE — atomic wallet debit + vipExpiry extend + ledger
// Body: { uid, planId?, price, currency?, days, idempotencyKey? }
// ---------------------------------------------------------------------------
app.post('/api/vip/purchase', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = req.user.uid;
    const currency = String(b.currency || 'coins');
    const price = Number(b.price);
    const days = Number(b.days);
    const idem = String(b.idempotencyKey || '').trim();

    if (!uid) return res.status(400).json({ ok: false, error: 'uid required' });
    if (!CURRENCIES.includes(currency)) return res.status(400).json({ ok: false, error: 'invalid currency' });
    if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ ok: false, error: 'price must be > 0' });
    if (!Number.isFinite(days) || days <= 0) return res.status(400).json({ ok: false, error: 'days must be > 0' });

    if (idem) {
      const prev = await Transaction.findOne({ idempotencyKey: idem }).lean();
      if (prev) return res.json({ ok: true, duplicate: true, transaction: prev });
    }

    let out;
    try {
      out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        if ((u[currency] || 0) < price) throw httpError(400, 'insufficient ' + currency);

        u[currency] = (u[currency] || 0) - price;
        const now = new Date();
        const base = u.vipExpiry && u.vipExpiry > now ? u.vipExpiry : now;
        u.vipExpiry = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
        await u.save({ session });

        const [tx] = await Transaction.create(
          [
            {
              uid,
              type: 'vip_purchase',
              currency,
              amount: -price,
              balanceAfter: u[currency],
              planId: String(b.planId || ''),
              idempotencyKey: idem || undefined,
              meta: { days, vipExpiry: u.vipExpiry },
            },
          ],
          { session, ordered: true }
        );
        return { wallet: { [currency]: u[currency] }, vipExpiry: u.vipExpiry, transaction: tx };
      });
    } catch (e) {
      if (e && e.code === 11000 && idem) {
        const prev = await Transaction.findOne({ idempotencyKey: idem }).lean();
        return res.json({ ok: true, duplicate: true, transaction: prev });
      }
      throw e;
    }
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ADMIN stats (x-admin-key) — users/transactions count + recent logins
// ---------------------------------------------------------------------------
app.get('/api/admin/stats', requireAdmin, async (_req, res) => {
  try {
    if (!requireDb(res)) return;
    const [users, transactions, recent] = await Promise.all([
      User.countDocuments(),
      Transaction.countDocuments(),
      User.find({}, { uid: 1, name: 1, coins: 1, diamonds: 1, createdAt: 1, lastLoginAt: 1 })
        .sort({ lastLoginAt: -1 })
        .limit(5)
        .lean(),
    ]);
    res.json({ ok: true, users, transactions, recent });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// LEDGER
// ---------------------------------------------------------------------------
app.get('/api/transactions/:uid', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    if (!canAccessUid(req, req.params.uid)) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const list = await Transaction.find({ uid: req.params.uid })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json({ ok: true, count: list.length, transactions: list });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// REWARDS — server-authoritative once-per-day / once-ever claims
// ---------------------------------------------------------------------------
function dateMaybe(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'string' || typeof v === 'number') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}
function rewardWallet(u) {
  return {
    coins: Number(u.coins) || 0,
    diamonds: Number(u.diamonds) || 0,
    vipExp: Number(u.vipExp ?? u.vipPoints ?? 0) || 0,
    activeExp: Number(u.levelExp ?? u.activeExp ?? 0) || 0,
    level: Number(u.level) || 0,
  };
}

const WELCOME_GIFT_ITEMS = Object.freeze([
  { itemId: 'sf_blue_white_ring_35', type: 'frame', name: 'Welcome Avatar Frame', days: 5 },
  { itemId: 'se_orange_road_car_03', type: 'effect', name: 'Welcome Entry Effect', days: 5 },
  { itemId: 'em_gold_banner', type: 'entry_message', name: 'Welcome Name Entry', days: 5 },
]);
const WELCOME_GIFT_COINS = 1500;
const WELCOME_GIFT_MAX_DAYS = 5;

function asStringList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  return [];
}
function welcomeInventory(u) {
  let exp = u && u.itemExpiry;
  if (!exp || typeof exp !== 'object' || Array.isArray(exp)) exp = {};
  return {
    frameInventory: asStringList(u && u.frameInventory),
    itemInventory: asStringList(u && u.itemInventory),
    itemExpiry: exp,
  };
}

function numList(v) {
  if (Array.isArray(v)) return v.map((x) => Number(x)).filter((x) => Number.isFinite(x));
  return [];
}
function levelRewardState(udoc) {
  const o = udoc && typeof udoc.toObject === 'function' ? udoc.toObject() : (udoc || {});
  return {
    wallet: { ...rewardWallet(o), backpackCoins: Number(o.backpackCoins) || 0, backpackDiamonds: Number(o.backpackDiamonds) || 0 },
    fields: {
      avatarFrame: o.avatarFrame || '',
      frameExpiresAt: o.frameExpiresAt || null,
      entryEffect: o.entryEffect || '',
      entryExpiresAt: o.entryExpiresAt || null,
      chatColor: o.chatColor || '',
      activeTitle: o.activeTitle || '',
    },
    levelClaimed: numList(o.levelClaimed),
    claimedRewards: asStringList(o.claimedRewards),
    backpackCoins: Number(o.backpackCoins) || 0,
    backpackDiamonds: Number(o.backpackDiamonds) || 0,
  };
}

// Body: {rewardType:'daily_streak'|'welcome_gift'|'level_milestones', idempotencyKey}
// Server keeps streak + lastClaimAt + coins in Mongo. Same IST day -> alreadyClaimed (no credit).
app.post('/api/rewards/claim', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const type = String(b.rewardType || '');
    const uid = req.user.uid;
    const idem = String(b.idempotencyKey || '').trim();
    if (type !== 'daily_streak' && type !== 'welcome_gift' && type !== 'level_milestones' && type !== 'daily_bonus') return res.status(400).json({ ok: false, error: 'unsupported rewardType' });
    if (!idem) return res.status(400).json({ ok: false, error: 'idempotencyKey is required' });
    const idemKey = `${idem}:reward:${type}`;
    const prev = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
    if (prev) {
      const u = await User.findOne({ uid }).lean();
      if (type === 'welcome_gift') {
        return res.json({
          ok: true,
          replayed: true,
          rewardType: 'welcome_gift',
          reward: { coins: prev.amount || 0, maxDays: WELCOME_GIFT_MAX_DAYS, items: WELCOME_GIFT_ITEMS },
          wallet: u ? rewardWallet(u) : null,
          inventory: welcomeInventory(u),
          transaction: prev,
        });
      }
      if (type === 'daily_bonus') {
        return res.json({
          ok: true,
          replayed: true,
          rewardType: 'daily_bonus',
          reward: { diamonds: prev.amount || 0 },
          wallet: u ? rewardWallet(u) : null,
          bonusPending: u ? Number(u.bonusPending) || 0 : 0,
          lastBonusAt: u ? u.lastBonusAt || null : null,
          transaction: prev,
        });
      }
      if (type === 'level_milestones') {
        return res.json({
          ok: true,
          replayed: true,
          rewardType: 'level_milestones',
          reward: {
            levels: numList(prev.meta && prev.meta.levels),
            coins: (prev.meta && prev.meta.coins) || 0,
            diamonds: (prev.meta && prev.meta.diamonds) || 0,
          },
          ...(u ? levelRewardState(u) : {}),
          transaction: prev,
        });
      }
      return res.json({
        ok: true,
        replayed: true,
        rewardType: 'daily_streak',
        reward: { coins: prev.amount || 0, day: (prev.meta && prev.meta.day) || 0 },
        streak: u ? Number(u.streak) || 0 : 0,
        lastClaimAt: u ? u.lastClaimAt || null : null,
        wallet: u ? rewardWallet(u) : null,
        transaction: prev,
      });
    }

    if (type === 'welcome_gift') {
      const out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        if (u.welcomeShown === true || u.welcomeClaimedAt) {
          return { alreadyClaimed: true, rewardType: 'welcome_gift', wallet: rewardWallet(u), inventory: welcomeInventory(u.toObject()) };
        }
        const inv = welcomeInventory(u.toObject());
        const now = new Date();
        const expAt = new Date(now.getTime() + WELCOME_GIFT_MAX_DAYS * 24 * 60 * 60 * 1000);
        const frames = new Set(inv.frameInventory);
        const items = new Set(inv.itemInventory);
        const expiry = { ...inv.itemExpiry };
        for (const it of WELCOME_GIFT_ITEMS) {
          if (it.type === 'frame') frames.add(it.itemId);
          else items.add(it.itemId);
          expiry[it.itemId] = expAt.toISOString();
        }
        u.coins = (Number(u.coins) || 0) + WELCOME_GIFT_COINS;
        u.welcomeShown = true;
        u.welcomeClaimedAt = now;
        u.set({
          frameInventory: Array.from(frames),
          itemInventory: Array.from(items),
          itemExpiry: expiry,
          welcomeShown: true,
          welcomeClaimedAt: now,
          updatedAt: now,
        });
        await u.save({ session });
        const [tx] = await Transaction.create(
          [
            {
              uid,
              type: 'reward_welcome_gift',
              currency: 'coins',
              amount: WELCOME_GIFT_COINS,
              balanceAfter: u.coins,
              idempotencyKey: idemKey,
              meta: { rewardKey: 'welcome_gift', items: WELCOME_GIFT_ITEMS.map((x) => x.itemId), maxDays: WELCOME_GIFT_MAX_DAYS },
            },
          ],
          { session, ordered: true }
        );
        return {
          rewardType: 'welcome_gift',
          reward: {
            coins: WELCOME_GIFT_COINS,
            maxDays: WELCOME_GIFT_MAX_DAYS,
            items: WELCOME_GIFT_ITEMS.map((x) => ({ ...x, expiresAt: expAt.toISOString() })),
          },
          wallet: rewardWallet(u),
          inventory: welcomeInventory(u.toObject()),
          transaction: tx,
        };
      });
      return res.json({ ok: true, ...out });
    }

    if (type === 'daily_bonus') {
      const cfg = await Setting.findOne({ key: 'main' }).lean();
      const rate = Number(cfg && cfg.value && cfg.value.bonusRate) > 0 ? Number(cfg.value.bonusRate) : 0.02;
      const minBase = 100;
      const out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        const pending = Number(u.get('bonusPending')) || 0;
        if (pending < minBase) return { alreadyClaimed: true, rewardType: 'daily_bonus', reward: { diamonds: 0 }, wallet: rewardWallet(u), bonusPending: pending, lastBonusAt: u.get('lastBonusAt') || null };
        const gems = Math.floor(pending * rate);
        if (gems <= 0) return { alreadyClaimed: true, rewardType: 'daily_bonus', reward: { diamonds: 0 }, wallet: rewardWallet(u), bonusPending: pending, lastBonusAt: u.get('lastBonusAt') || null };
        u.diamonds = (Number(u.diamonds) || 0) + gems;
        const now = new Date();
        u.set({ bonusPending: 0, lastBonusAt: now, updatedAt: now });
        await u.save({ session });
        const [tx] = await Transaction.create(
          [{ uid, type: 'reward_daily_bonus', currency: 'diamonds', amount: gems, balanceAfter: u.diamonds, idempotencyKey: idemKey, meta: { pending, rate } }],
          { session, ordered: true }
        );
        return { rewardType: 'daily_bonus', reward: { diamonds: gems }, wallet: rewardWallet(u), bonusPending: 0, lastBonusAt: now, transaction: tx };
      });
      return res.json({ ok: true, ...out });
    }

    if (type === 'level_milestones') {
      const setting = await Setting.findOne({ key: 'level_tiers' }).lean();
      const milestones = Array.isArray(setting && setting.value && setting.value.milestones) ? setting.value.milestones : [];
      const out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        const level = Number(u.level) || 0;
        const oldClaimed = new Set(numList(u.get('levelClaimed')));
        for (const s of asStringList(u.get('claimedRewards'))) {
          if (s.startsWith('active_')) { const n = Number(s.slice(7)); if (Number.isFinite(n)) oldClaimed.add(n); }
        }
        const granted = [];
        let totalCoins = 0, totalGems = 0;
        const now = new Date();
        for (const m of milestones) {
          const ml = Number(m.level) || 0;
          if (ml <= 0 || ml > level || oldClaimed.has(ml)) continue;
          const coins = Number(m.coins) || 0;
          const gems = Number(m.diamonds) || 0;
          if (coins > 0) { totalCoins += coins; u.set('backpackCoins', (Number(u.get('backpackCoins')) || 0) + coins); }
          if (gems > 0) { totalGems += gems; u.set('backpackDiamonds', (Number(u.get('backpackDiamonds')) || 0) + gems); }
          const frameRef = String(m.frameRef || '');
          const frameDays = Number(m.frameDays) || 0;
          if (frameRef) { u.set('avatarFrame', frameRef); u.set('frameExpiresAt', frameDays > 0 ? new Date(now.getTime() + frameDays * 86400000) : null); }
          const entryRef = String(m.entryRef || '');
          const entryDays = Number(m.entryDays) || 0;
          if (entryRef) { u.set('entryEffect', entryRef); u.set('entryExpiresAt', entryDays > 0 ? new Date(now.getTime() + entryDays * 86400000) : null); }
          if (m.chatColor) u.set('chatColor', String(m.chatColor));
          if (m.title) u.set('activeTitle', String(m.title));
          granted.push(ml);
        }
        if (!granted.length) {
          return { alreadyClaimed: true, rewardType: 'level_milestones', reward: { levels: [], coins: 0, diamonds: 0 }, ...levelRewardState(u) };
        }
        const allClaimed = Array.from(new Set([...oldClaimed, ...granted])).sort((a, b) => a - b);
        const oldRewardNames = asStringList(u.get('claimedRewards'));
        u.set('levelClaimed', allClaimed);
        u.set('claimedRewards', Array.from(new Set([...oldRewardNames, ...granted.map((n) => 'active_' + n)])));
        u.set('updatedAt', now);
        await u.save({ session });
        const [tx] = await Transaction.create(
          [{ uid, type: 'reward_level_milestones', currency: 'backpack', amount: totalCoins + totalGems, balanceAfter: Number(u.get('backpackCoins')) || 0, idempotencyKey: idemKey, meta: { levels: granted, coins: totalCoins, diamonds: totalGems } }],
          { session, ordered: true }
        );
        return { rewardType: 'level_milestones', reward: { levels: granted, coins: totalCoins, diamonds: totalGems }, ...levelRewardState(u), transaction: tx };
      });
      return res.json({ ok: true, ...out });
    }

    const today = istDayKey(new Date());
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      const last = dateMaybe(u.lastClaimAt);
      const lastKey = last ? istDayKey(last) : '';
      const oldStreak = Number(u.streak) || 0;
      if (lastKey === today) {
        return {
          alreadyClaimed: true,
          rewardType: 'daily_streak',
          reward: { coins: 0, day: oldStreak || 0 },
          streak: oldStreak,
          lastClaimAt: last,
          wallet: rewardWallet(u),
        };
      }
      const day = (oldStreak % 7) + 1;
      const rewardCoins = 100 * day;
      u.coins = (Number(u.coins) || 0) + rewardCoins;
      u.streak = day;
      u.lastClaimAt = new Date();
      u.set('updatedAt', new Date());
      await u.save({ session });
      const [tx] = await Transaction.create(
        [
          {
            uid,
            type: 'reward_daily_streak',
            currency: 'coins',
            amount: rewardCoins,
            balanceAfter: u.coins,
            idempotencyKey: idemKey,
            meta: { day, streak: day, dayKey: today },
          },
        ],
        { session, ordered: true }
      );
      return {
        rewardType: 'daily_streak',
        reward: { coins: rewardCoins, day },
        streak: day,
        lastClaimAt: u.lastClaimAt,
        wallet: rewardWallet(u),
        transaction: tx,
      };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// LUCKY SPIN — CSPRNG server outcome; 3 spins per IST day
// ---------------------------------------------------------------------------
const LUCKY_SPIN_PRIZES = Object.freeze([10, 20, 30, 50, 75, 100]);
const LUCKY_SPIN_MAX = 3;
function luckySpinLeft(u) {
  const today = istDayKey(new Date());
  const used = u && u.luckySpinDay === today ? Number(u.luckySpinCount) || 0 : 0;
  return Math.max(0, LUCKY_SPIN_MAX - used);
}
app.get('/api/games/lucky-spin/status', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const u = await User.findOne({ uid: req.user.uid }).lean();
    if (!u) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({ ok: true, spinsLeft: luckySpinLeft(u), maxSpins: LUCKY_SPIN_MAX });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/games/lucky-spin', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = req.user.uid;
    const idem = String(b.idempotencyKey || '').trim();
    if (!idem) return res.status(400).json({ ok: false, error: 'idempotencyKey is required' });
    const idemKey = `${idem}:lucky_spin`;
    const prev = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
    if (prev) {
      const u = await User.findOne({ uid }).lean();
      return res.json({
        ok: true,
        replayed: true,
        index: prev.meta && prev.meta.index,
        prize: prev.amount || 0,
        spinsLeft: luckySpinLeft(u),
        wallet: rewardWallet(u),
        transaction: prev,
      });
    }
    const today = istDayKey(new Date());
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      const sameDay = u.luckySpinDay === today;
      const used = sameDay ? Number(u.luckySpinCount) || 0 : 0;
      if (used >= LUCKY_SPIN_MAX) return { limitReached: true, spinsLeft: 0 };
      const index = crypto.randomInt(0, LUCKY_SPIN_PRIZES.length);
      const prize = LUCKY_SPIN_PRIZES[index];
      const nextUsed = used + 1;
      u.coins = (Number(u.coins) || 0) + prize;
      u.luckySpinDay = today;
      u.luckySpinCount = nextUsed;
      u.set({ updatedAt: new Date() });
      await u.save({ session });
      const [tx] = await Transaction.create(
        [
          {
            uid,
            type: 'lucky_spin_win',
            currency: 'coins',
            amount: prize,
            balanceAfter: u.coins,
            idempotencyKey: idemKey,
            meta: { index, prize, day: today, spinNumber: nextUsed },
          },
        ],
        { session, ordered: true }
      );
      return { index, prize, spinsLeft: LUCKY_SPIN_MAX - nextUsed, wallet: rewardWallet(u), transaction: tx };
    });
    if (out.limitReached) {
      return res.status(429).json({ ok: false, error: 'daily lucky spin limit reached (3)', spinsLeft: 0 });
    }
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// SLOTS — CSPRNG reels + server evaluator (Olympus / 777 / Greedy Cat)
// ---------------------------------------------------------------------------
const SLOT_GAME_CONFIG = Object.freeze({
  olympus: { weights: [2, 5, 7, 8, 8, 3], payouts: [80, 10, 7, 5, 4, 25], scatter: 5 },
  '777': { weights: [2, 7, 9, 6, 5, 3], payouts: [100, 5, 4, 8, 12, 20], scatter: 5 },
  greedy_cat: { weights: [3, 6, 8, 8, 7, 4], payouts: [50, 8, 5, 5, 6, 15], scatter: 5 },
});
const SLOT_BETS = Object.freeze([10, 50, 100, 500]);
function slotWeightedIndex(weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  let roll = crypto.randomInt(0, total);
  for (let i = 0; i < weights.length; i++) { roll -= weights[i]; if (roll < 0) return i; }
  return weights.length - 1;
}
function slotEvaluate(game, grid, bet) {
  const cfg = SLOT_GAME_CONFIG[game];
  let total = 0;
  for (let row = 0; row < 3; row++) {
    if (grid[0][row] === grid[1][row] && grid[1][row] === grid[2][row]) total += bet * cfg.payouts[grid[0][row]];
  }
  if (grid[0][0] === grid[1][1] && grid[1][1] === grid[2][2]) total += bet * cfg.payouts[grid[0][0]];
  if (grid[0][2] === grid[1][1] && grid[1][1] === grid[2][0]) total += bet * cfg.payouts[grid[0][2]];
  let scatters = 0;
  for (const col of grid) for (const sym of col) if (sym === cfg.scatter) scatters++;
  if (scatters >= 3) total += bet * 3;
  return total;
}
app.post('/api/games/slots', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = req.user.uid;
    const game = String(b.game || '');
    const bet = Number(b.bet);
    const idem = String(b.idempotencyKey || '').trim();
    if (!Object.prototype.hasOwnProperty.call(SLOT_GAME_CONFIG, game)) return res.status(400).json({ ok: false, error: 'game must be olympus|777|greedy_cat' });
    if (!SLOT_BETS.includes(bet)) return res.status(400).json({ ok: false, error: 'bet must be 10, 50, 100 or 500' });
    if (!idem) return res.status(400).json({ ok: false, error: 'idempotencyKey is required' });
    const idemKey = `${idem}:slots`;
    const prev = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
    if (prev) {
      const u = await User.findOne({ uid }).lean();
      return res.json({ ok: true, replayed: true, game: prev.meta && prev.meta.game, bet: prev.meta && prev.meta.bet, payout: prev.meta && prev.meta.payout, grid: prev.meta && prev.meta.grid, wallet: rewardWallet(u), transaction: prev });
    }
    const cfg = SLOT_GAME_CONFIG[game];
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      const oldCoins = Number(u.coins) || 0;
      if (oldCoins < bet) throw httpError(400, 'insufficient coins');
      const grid = Array.from({ length: 3 }, () => Array.from({ length: 3 }, () => slotWeightedIndex(cfg.weights)));
      const payout = slotEvaluate(game, grid, bet);
      u.coins = oldCoins - bet + payout;
      u.set({ updatedAt: new Date() });
      await u.save({ session });
      const [tx] = await Transaction.create(
        [{ uid, type: 'slots_spin', currency: 'coins', amount: payout - bet, balanceAfter: u.coins, idempotencyKey: idemKey, meta: { game, bet, payout, grid } }],
        { session, ordered: true }
      );
      return { game, bet, payout, grid, wallet: rewardWallet(u), transaction: tx };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ROOM GAMES — Greedy Cat + Greedy Wheel shared round engine
// Server owns the round clock, CSPRNG result and wallet settlement. Clients
// poll state and only place bets; they never settle or decide outcomes.
// ---------------------------------------------------------------------------
const ROOM_GAME_MODES = ['wheel', 'greedy_cat'];
const ROOM_GAME_BETTING_MS = 20000;
const ROOM_GAME_RESULT_MS = 10000;
const ROOM_GAME_DEFAULT_CHIPS = [100, 500, 1000, 5000, 10000];
const GREEDY_FOOD_NAMES = ['Veggies', 'Fish', 'Shrimp', 'Goat', 'Chicken', 'Fruit', 'Soup', 'Meat'];
const GREEDY_FOOD_EMOJIS = ['🥬', '🐟', '🦐', '🐐', '🍗', '🍓', '🍲', '🥩'];
const GREEDY_MULTIPLIERS = [5, 10, 15, 25, 45, 5, 10, 15];
const GREEDY_HUB_INDEX = 8;
const GREEDY_PROFILE_WEIGHTS = Object.freeze({
  tight: [4, 120, 120, 60, 40, 120, 120, 20, 50],
  standard: [9, 120, 120, 60, 40, 120, 120, 24, 40],
  generous: [18, 120, 120, 60, 40, 120, 120, 30, 30],
});
const WHEEL_FOODS = Object.freeze([
  { food: 'FISH', emoji: '🐟', multiplier: 10 },
  { food: 'CHICKEN', emoji: '🍗', multiplier: 45 },
  { food: 'CARROT', emoji: '🥕', multiplier: 5 },
  { food: 'PUMPKIN', emoji: '🎃', multiplier: 5 },
  { food: 'CORN', emoji: '🌽', multiplier: 5 },
  { food: 'MOUSE', emoji: '🐭', multiplier: 25 },
  { food: 'SHRIMP', emoji: '🍤', multiplier: 15 },
  { food: 'TOMATO', emoji: '🍅', multiplier: 5 },
]);
let roomGameConfigCache = { at: 0, value: null };

function parseRoomGameMode(value) {
  const mode = String(value || '');
  if (!ROOM_GAME_MODES.includes(mode)) throw httpError(400, 'mode must be wheel or greedy_cat');
  return mode;
}
function parseRoomId(value) {
  const roomId = String(value || '').trim();
  if (!roomId) throw httpError(400, 'roomId is required');
  if (roomId.length > 128) throw httpError(400, 'roomId is too long');
  if (/[\x00-\x1f\x7f]/.test(roomId)) throw httpError(400, 'invalid roomId');
  return roomId;
}
async function getGreedyRoomConfig() {
  if (roomGameConfigCache.value && Date.now() - roomGameConfigCache.at < 30000) return roomGameConfigCache.value;
  let greedy = {};
  try {
    const [specific, main] = await Promise.all([
      Setting.findOne({ key: 'greedy' }).lean(),
      Setting.findOne({ key: 'main' }).lean(),
    ]);
    if (specific && specific.value && typeof specific.value === 'object' && !Array.isArray(specific.value)) greedy = { ...greedy, ...specific.value };
    if (main && main.value && main.value.greedy && typeof main.value.greedy === 'object' && !Array.isArray(main.value.greedy)) greedy = { ...main.value.greedy, ...greedy };
  } catch (_) {}
  const profile = ['tight', 'standard', 'generous'].includes(greedy.profile) ? greedy.profile : 'standard';
  let chips = Array.isArray(greedy.chips) ? greedy.chips.map((x) => Number(x)).filter((x) => Number.isSafeInteger(x) && x > 0) : [];
  if (!chips.length) chips = ROOM_GAME_DEFAULT_CHIPS.slice();
  const maxStake = Number.isSafeInteger(Number(greedy.maxStake)) && Number(greedy.maxStake) > 0 ? Number(greedy.maxStake) : 100000;
  roomGameConfigCache = { at: Date.now(), value: { profile, chips, maxStake } };
  return roomGameConfigCache.value;
}
function roomGameNewRound(mode, roomId, profile) {
  const now = new Date();
  return {
    roundId: `${now.getTime().toString(36)}-${crypto.randomBytes(6).toString('hex')}`,
    mode,
    roomId,
    profile: mode === 'greedy_cat' ? profile : 'standard',
    phase: 'betting',
    openAt: now,
    closeAt: new Date(now.getTime() + ROOM_GAME_BETTING_MS),
    resultAt: null,
    resultIndex: null,
    createdAt: now,
  };
}
function roomGamePickResult(mode, profile) {
  if (mode === 'wheel') return crypto.randomInt(0, WHEEL_FOODS.length);
  const weights = GREEDY_PROFILE_WEIGHTS[profile] || GREEDY_PROFILE_WEIGHTS.standard;
  const total = weights.reduce((a, b) => a + b, 0);
  let roll = crypto.randomInt(0, total);
  for (let i = 0; i < weights.length; i++) {
    roll -= weights[i];
    if (roll < 0) return i;
  }
  return weights.length - 1;
}
function roomGameResultMeta(mode, resultIndex) {
  const idx = Number(resultIndex);
  if (mode === 'wheel') {
    const f = WHEEL_FOODS[idx];
    return f ? { food: f.food, emoji: f.emoji, multiplier: f.multiplier } : { food: '', emoji: '', multiplier: 0 };
  }
  if (idx === GREEDY_HUB_INDEX) return { food: 'Greedy Cat', emoji: '🐾', multiplier: 0 };
  return {
    food: GREEDY_FOOD_NAMES[idx] || '',
    emoji: GREEDY_FOOD_EMOJIS[idx] || '',
    multiplier: GREEDY_MULTIPLIERS[idx] || 0,
  };
}
function roomGamePayout(mode, bet, resultIndex) {
  const idx = Number(resultIndex);
  if (mode === 'wheel') {
    const meta = roomGameResultMeta('wheel', idx);
    return (Number(bet.total) || 0) * (Number(meta.multiplier) || 0);
  }
  if (idx === GREEDY_HUB_INDEX) return 0;
  const stake = Array.isArray(bet.bets) ? Number(bet.bets[idx]) || 0 : 0;
  return stake * (GREEDY_MULTIPLIERS[idx] || 0);
}
function roomGamePublicRound(round, now) {
  if (!round) return null;
  const closeMs = round.closeAt ? new Date(round.closeAt).getTime() : 0;
  const resultMs = round.resultAt ? new Date(round.resultAt).getTime() : 0;
  const phase = round.phase || 'betting';
  return {
    roundId: round.roundId || '',
    phase,
    profile: round.profile || 'standard',
    openAt: round.openAt || null,
    closeAt: round.closeAt || null,
    resultAt: round.resultAt || null,
    resultIndex: round.resultIndex === undefined ? null : round.resultIndex,
    secondsLeft: phase === 'betting' ? Math.max(0, Math.ceil((closeMs - now.getTime()) / 1000)) : 0,
    resultSecondsLeft: phase === 'result' ? Math.max(0, Math.ceil((resultMs + ROOM_GAME_RESULT_MS - now.getTime()) / 1000)) : 0,
  };
}
function normalizeRoomBets(v) {
  const out = [];
  for (let i = 0; i < 8; i++) out.push(Array.isArray(v) ? Number(v[i]) || 0 : 0);
  return out;
}

// Settles any unsettled bets whose round already has a result. Idempotent:
// two clients polling at once race safely on the per-bet transaction + unique
// ledger key, so a bet can never be paid twice.
async function settleRoomBets(mode, roomId) {
  const pending = await GameBet.find({ mode, roomId, settled: false }).sort({ createdAt: 1 }).limit(50).lean();
  for (const pb of pending) {
    const round = await GameRound.findOne({ roundId: pb.roundId }).lean();
    if (!round || round.phase !== 'result' || round.resultIndex === null || round.resultIndex === undefined) continue;
    const resultIndex = Number(round.resultIndex);
    const payout = roomGamePayout(mode, pb, resultIndex);
    try {
      await runTx(async (session) => {
        const bet = await GameBet.findOne({ _id: pb._id, settled: false }).session(session);
        if (!bet) return;
        const user = await User.findOne({ uid: bet.uid }).session(session);
        const meta = roomGameResultMeta(mode, resultIndex);
        const now = new Date();
        bet.settled = true;
        bet.win = payout;
        bet.resultIndex = resultIndex;
        bet.settledAt = now;
        bet.updatedAt = now;
        await bet.save({ session });
        let balanceAfter = null;
        if (user) {
          balanceAfter = (Number(user.coins) || 0) + payout;
          user.coins = balanceAfter;
          user.updatedAt = now;
          await user.save({ session });
        }
        await GameResult.create(
          [{
            resultKey: `${mode}:${bet.roundId}:${bet.uid}`,
            roundId: bet.roundId,
            mode,
            roomId: bet.roomId,
            uid: bet.uid,
            total: Number(bet.total) || 0,
            win: payout,
            food: meta.food,
            emoji: meta.emoji,
            multiplier: meta.multiplier,
            resultIndex,
            createdAt: now,
          }],
          { session, ordered: true }
        );
        if (payout > 0 && user) {
          await Transaction.create(
            [{
              uid: bet.uid,
              type: mode === 'wheel' ? 'greedy_wheel_win' : 'greedy_cat_win',
              currency: 'coins',
              amount: payout,
              balanceAfter,
              idempotencyKey: `${bet.betKey}:win`,
              meta: { mode, roomId: bet.roomId, roundId: bet.roundId, resultIndex, total: Number(bet.total) || 0, payout },
            }],
            { session, ordered: true }
          );
        }
      });
    } catch (err) {
      // A concurrent settlement may have won the race; that is safe. Keep the
      // rest of the queue moving and let the next poll retry any real failure.
      if (!(err && err.code === 11000)) console.error('[game settle]', err && err.message);
    }
  }
}

// Advances the shared round when its clock crosses close/result boundaries.
// Fast path is read-only; only transitions/creation run in a transaction.
async function ensureRoomState(mode, roomId) {
  const cfg = await getGreedyRoomConfig();
  const stateKey = `${mode}:${roomId}`;
  const preState = await GameRoomState.findOne({ stateKey }).lean();
  const preRound = preState && preState.roundId ? await GameRound.findOne({ roundId: preState.roundId }).lean() : null;
  const now = new Date();
  if (preRound) {
    const closeMs = preRound.closeAt ? new Date(preRound.closeAt).getTime() : 0;
    const resultMs = preRound.resultAt ? new Date(preRound.resultAt).getTime() : 0;
    if (preRound.phase === 'betting' && now.getTime() < closeMs) {
      await settleRoomBets(mode, roomId);
      return preRound;
    }
    if (preRound.phase === 'result' && preRound.resultAt && now.getTime() < resultMs + ROOM_GAME_RESULT_MS) {
      await settleRoomBets(mode, roomId);
      return preRound;
    }
  }
  const round = await runTx(async (session) => {
    let state = await GameRoomState.findOne({ stateKey }).session(session);
    let cur = null;
    if (state && state.roundId) cur = await GameRound.findOne({ roundId: state.roundId }).session(session);
    const txNow = new Date();
    if (!cur) {
      const created = (await GameRound.create([roomGameNewRound(mode, roomId, cfg.profile)], { session, ordered: true }))[0];
      if (!state) state = new GameRoomState({ stateKey, mode, roomId });
      state.roundId = created.roundId;
      state.updatedAt = txNow;
      await state.save({ session });
      return created;
    }
    if (cur.phase === 'betting' && cur.closeAt && txNow.getTime() >= new Date(cur.closeAt).getTime()) {
      cur.phase = 'result';
      cur.resultAt = txNow;
      cur.resultIndex = roomGamePickResult(mode, cur.profile);
      await cur.save({ session });
      return cur;
    }
    if (cur.phase === 'result' && cur.resultAt && txNow.getTime() >= new Date(cur.resultAt).getTime() + ROOM_GAME_RESULT_MS) {
      const created = (await GameRound.create([roomGameNewRound(mode, roomId, cfg.profile)], { session, ordered: true }))[0];
      state.roundId = created.roundId;
      state.updatedAt = txNow;
      await state.save({ session });
      return created;
    }
    return cur;
  });
  await settleRoomBets(mode, roomId);
  return round;
}

async function roomStateSnapshot(mode, roomId, uid) {
  const round = await ensureRoomState(mode, roomId);
  const now = new Date();
  const bet = await GameBet.findOne({ mode, roomId, roundId: round.roundId, uid }).lean();
  const user = await User.findOne({ uid }).lean();
  return {
    ok: true,
    mode,
    roomId,
    serverNow: now.toISOString(),
    round: roomGamePublicRound(round, now),
    myBets: normalizeRoomBets(bet && bet.bets),
    myTotal: Number(bet && bet.total) || 0,
    myWin: Number(bet && bet.win) || 0,
    settled: !!(bet && bet.settled),
    hasBet: !!bet,
    wallet: rewardWallet(user || {}),
    replayed: false,
  };
}

app.get('/api/games/room/state', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const mode = parseRoomGameMode(req.query.mode);
    const roomId = parseRoomId(req.query.roomId);
    res.set('Cache-Control', 'no-store');
    const snap = await roomStateSnapshot(mode, roomId, req.user.uid);
    res.json(snap);
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/games/room/history', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const mode = parseRoomGameMode(req.query.mode);
    const roomId = parseRoomId(req.query.roomId);
    await settleRoomBets(mode, roomId);
    const [recent, top] = await Promise.all([
      GameResult.find({ mode, roomId }).sort({ createdAt: -1 }).limit(10).lean(),
      GameResult.aggregate([
        { $match: { mode, win: { $gt: 0 } } },
        { $group: { _id: '$uid', win: { $sum: '$win' } } },
        { $sort: { win: -1 } },
        { $limit: 5 },
      ]),
    ]);
    res.json({
      ok: true,
      mode,
      roomId,
      recentResults: recent.map((r) => ({
        roundId: r.roundId,
        uid: r.uid,
        food: r.food,
        emoji: r.emoji,
        multiplier: r.multiplier,
        win: r.win,
        total: r.total,
        resultIndex: r.resultIndex,
        createdAt: r.createdAt,
      })),
      topWinners: top.map((t) => ({ uid: t._id, win: Number(t.win) || 0 })),
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/games/room/bet', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = req.user.uid;
    const mode = parseRoomGameMode(b.mode);
    const roomId = parseRoomId(b.roomId);
    const roundId = String(b.roundId || '').trim();
    const amount = Number(b.amount);
    const idem = String(b.idempotencyKey || '').trim();
    if (!roundId) return res.status(400).json({ ok: false, error: 'roundId is required' });
    if (!Number.isSafeInteger(amount) || amount <= 0) return res.status(400).json({ ok: false, error: 'amount must be a positive integer' });
    if (!idem) return res.status(400).json({ ok: false, error: 'idempotencyKey is required' });
    if (idem.length > 160) return res.status(400).json({ ok: false, error: 'idempotencyKey is too long' });
    let slot = null;
    if (mode === 'greedy_cat') {
      slot = Number(b.slot);
      if (!Number.isSafeInteger(slot) || slot < 0 || slot > 7) return res.status(400).json({ ok: false, error: 'slot must be 0..7' });
    }
    const cfg = await getGreedyRoomConfig();
    if (amount > cfg.maxStake) return res.status(400).json({ ok: false, error: `max stake per round is ${cfg.maxStake}` });
    const idemKey = `${idem}:room_bet`;
    const prev = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
    if (prev) {
      const snap = await roomStateSnapshot(mode, roomId, uid);
      return res.json({ ...snap, replayed: true, transaction: prev });
    }
    await ensureRoomState(mode, roomId);
    let tx = null;
    try {
      tx = await runTx(async (session) => {
        const state = await GameRoomState.findOne({ stateKey: `${mode}:${roomId}` }).session(session);
        if (!state || state.roundId !== roundId) throw httpError(409, 'round changed, refresh and try again');
        const round = await GameRound.findOne({ roundId }).session(session);
        if (!round || round.phase !== 'betting') throw httpError(409, 'betting is closed for this round');
        const now = new Date();
        if (round.closeAt && now.getTime() >= new Date(round.closeAt).getTime()) throw httpError(409, 'betting is closed for this round');
        const user = await User.findOne({ uid }).session(session);
        if (!user) throw httpError(404, 'user not found');
        const oldCoins = Number(user.coins) || 0;
        if (oldCoins < amount) throw httpError(400, 'insufficient coins');
        const betKey = `${mode}:${roundId}:${uid}`;
        let bet = await GameBet.findOne({ betKey }).session(session);
        if (!bet) {
          bet = new GameBet({ betKey, mode, roomId, roundId, uid, bets: Array(8).fill(0), total: 0, settled: false, win: 0 });
        }
        const existingTotal = Number(bet.total) || 0;
        if (mode === 'wheel' && existingTotal > 0) throw httpError(409, 'bet already placed for this round');
        if (mode === 'greedy_cat') {
          const bets = normalizeRoomBets(bet.bets);
          bets[slot] += amount;
          bet.bets = bets;
        }
        bet.total = existingTotal + amount;
        bet.updatedAt = now;
        user.coins = oldCoins - amount;
        user.updatedAt = now;
        await user.save({ session });
        await bet.save({ session });
        const [createdTx] = await Transaction.create(
          [{
            uid,
            type: mode === 'wheel' ? 'greedy_wheel_bet' : 'greedy_cat_bet',
            currency: 'coins',
            amount: -amount,
            balanceAfter: user.coins,
            idempotencyKey: idemKey,
            meta: { mode, roomId, roundId, slot, amount, total: bet.total },
          }],
          { session, ordered: true }
        );
        return createdTx;
      });
    } catch (e) {
      if (e && e.code === 11000) {
        const p = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
        if (p) {
          const snap = await roomStateSnapshot(mode, roomId, uid);
          return res.json({ ...snap, replayed: true, transaction: p });
        }
        throw httpError(409, 'bet already in progress, retry');
      }
      throw e;
    }
    const snap = await roomStateSnapshot(mode, roomId, uid);
    res.json({ ...snap, transaction: tx });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// STORE ITEMS (server-side catalogue — price/currency server hi decide karta hai)
// ---------------------------------------------------------------------------
const STORE_ITEM_FIELDS = ['type', 'name', 'description', 'price', 'currency', 'days', 'assetUrl', 'active', 'sort', 'meta'];
function storeItemBody(b) {
  const out = {};
  for (const k of STORE_ITEM_FIELDS) if (b[k] !== undefined) out[k] = b[k];
  if (out.price !== undefined) {
    const n = Number(out.price);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, 'invalid price');
    out.price = n;
  }
  if (out.days !== undefined) {
    const n = Number(out.days);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, 'invalid days');
    out.days = n;
  }
  if (out.sort !== undefined) out.sort = Number(out.sort) || 0;
  out.updatedAt = new Date();
  return out;
}
app.get('/api/store/items', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const q = {};
    if (req.query.type) q.type = String(req.query.type);
    const admin = !!req.admin || isAdminUid(req.user.uid) || isAdminEmail(req.user.email);
    if (!(admin && req.query.all === '1')) q.active = true;
    const items = await StoreItem.find(q).sort({ sort: 1, name: 1 }).limit(300).lean();
    res.json({ ok: true, count: items.length, items });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/admin/store-items', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId) return res.status(400).json({ ok: false, error: 'itemId is required' });
    const set = storeItemBody(b);
    const item = await StoreItem.findOneAndUpdate(
      { itemId },
      { $set: set, $setOnInsert: { itemId, createdAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true, lean: true }
    );
    res.json({ ok: true, item });
  } catch (err) {
    respondError(res, err);
  }
});
app.patch('/api/admin/store-items/:itemId', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const set = storeItemBody(req.body || {});
    const item = await StoreItem.findOneAndUpdate({ itemId: req.params.itemId }, { $set: set }, { new: true, lean: true });
    if (!item) return res.status(404).json({ ok: false, error: 'store item not found' });
    res.json({ ok: true, item });
  } catch (err) {
    respondError(res, err);
  }
});
app.delete('/api/admin/store-items/:itemId', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const r = await StoreItem.updateOne({ itemId: req.params.itemId }, { $set: { active: false, updatedAt: new Date() } });
    res.json({ ok: true, matched: r.matchedCount, modified: r.modifiedCount });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// STORE PURCHASE — server validates item price/duration from Mongo store_items
// Body: { itemId, days: 7|30|90, idempotencyKey }
// ---------------------------------------------------------------------------
const STORE_DURATIONS = Object.freeze([7, 30, 90]);
const STORE_MULT = Object.freeze({ 7: 1, 30: 3, 90: 8 });
function storeEquipField(type) {
  switch (type) {
    case 'avatar_frame': return 'avatarFrame';
    case 'chat_bubble': return 'chatBubble';
    case 'entry_message': return 'entryMessage';
    case 'ride': return 'rideEffect';
    case 'entry_effect': return 'entryEffect';
    default: return '';
  }
}
app.post('/api/store/purchase', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = req.user.uid;
    const itemId = String(b.itemId || '').trim();
    const days = Number(b.days);
    const idem = String(b.idempotencyKey || '').trim();
    if (!itemId) return res.status(400).json({ ok: false, error: 'itemId is required' });
    if (!STORE_DURATIONS.includes(days)) return res.status(400).json({ ok: false, error: 'days must be 7, 30 or 90' });
    if (!idem) return res.status(400).json({ ok: false, error: 'idempotencyKey is required' });

    const item = await StoreItem.findOne({ itemId, active: true }).lean();
    if (!item) return res.status(404).json({ ok: false, error: 'store item not found or inactive' });
    const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
    let price = 0;
    if (meta.durationPrices && typeof meta.durationPrices === 'object') {
      const v = Number(meta.durationPrices[String(days)]);
      if (Number.isFinite(v) && v > 0) price = v;
    }
    if (!price) price = Math.round((Number(item.price) || 0) * (STORE_MULT[days] || 1));
    if (!Number.isSafeInteger(price) || price <= 0) return res.status(400).json({ ok: false, error: 'invalid store price config' });

    const idemKey = `${idem}:store`;
    const prev = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
    if (prev) {
      const u = await User.findOne({ uid }).lean();
      return res.json({
        ok: true,
        duplicate: true,
        transaction: prev,
        itemId,
        price: Math.abs(Number(prev.amount) || price),
        days: (prev.meta && prev.meta.days) || days,
        type: item.type,
        fields: (prev.meta && prev.meta.fields) || {},
        wallet: rewardWallet(u),
        inventory: welcomeInventory(u),
      });
    }

    const type = String(item.type || '');
    const field = storeEquipField(type);
    const ref = String(meta.builtin || meta.svgaUrl || item.assetUrl || '').trim() || `fb:${itemId}`;
    let out;
    try {
      out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        const oldCoins = Number(u.coins) || 0;
        if (oldCoins < price) throw httpError(400, 'insufficient coins');
        const inv = welcomeInventory(u.toObject());
        const expiry = { ...inv.itemExpiry, [itemId]: new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString() };
        const fields = {};
        if (field) {
          fields[field] = ref;
          u.set(field, ref);
        }
        if (type === 'avatar_frame') {
          const frames = inv.frameInventory.includes(itemId) ? inv.frameInventory : [...inv.frameInventory, itemId];
          u.set('frameInventory', frames);
          u.set('frameId', itemId);
          fields.frameId = itemId;
        } else {
          const items = inv.itemInventory.includes(itemId) ? inv.itemInventory : [...inv.itemInventory, itemId];
          u.set('itemInventory', items);
        }
        u.set('itemExpiry', expiry);
        u.coins = oldCoins - price;
        u.set('updatedAt', new Date());
        await u.save({ session });
        const [tx] = await Transaction.create(
          [
            {
              uid,
              type: 'store_purchase',
              currency: 'coins',
              amount: -price,
              balanceAfter: u.coins,
              idempotencyKey: idemKey,
              meta: { itemId, days, itemType: type, fields },
            },
          ],
          { session, ordered: true }
        );
        return {
          itemId,
          price,
          days,
          type,
          fields,
          wallet: rewardWallet(u),
          inventory: welcomeInventory(u.toObject()),
          transaction: tx,
        };
      });
    } catch (e) {
      if (e && e.code === 11000) {
        const previous = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
        const u = await User.findOne({ uid }).lean();
        return res.json({ ok: true, duplicate: true, transaction: previous, itemId, price, days, type, fields: (previous && previous.meta && previous.meta.fields) || {}, wallet: rewardWallet(u), inventory: welcomeInventory(u) });
      }
      throw e;
    }
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// AGENCIES
// ---------------------------------------------------------------------------
app.get('/api/agencies', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const items = await Agency.find({ active: true }).sort({ name: 1 }).limit(200).lean();
    res.json({ ok: true, count: items.length, agencies: items });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/admin/agencies', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const agencyId = String(b.agencyId || '').trim();
    if (!agencyId) return res.status(400).json({ ok: false, error: 'agencyId is required' });
    const set = { updatedAt: new Date() };
    for (const k of ['name', 'ownerUid', 'logoUrl', 'description']) if (b[k] !== undefined) set[k] = String(b[k] || '');
    if (b.active !== undefined) set.active = b.active === true;
    const agency = await Agency.findOneAndUpdate(
      { agencyId },
      { $set: set, $setOnInsert: { agencyId, createdAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true, lean: true }
    );
    res.json({ ok: true, agency });
  } catch (err) {
    respondError(res, err);
  }
});
app.patch('/api/admin/agencies/:agencyId', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const set = { updatedAt: new Date() };
    for (const k of ['name', 'ownerUid', 'logoUrl', 'description']) if (b[k] !== undefined) set[k] = String(b[k] || '');
    if (b.active !== undefined) set.active = b.active === true;
    const agency = await Agency.findOneAndUpdate({ agencyId: req.params.agencyId }, { $set: set }, { new: true, lean: true });
    if (!agency) return res.status(404).json({ ok: false, error: 'agency not found' });
    res.json({ ok: true, agency });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// LEVEL THRESHOLDS + ACTIVE EXP RULES (admin-managed Mongo config)
// ---------------------------------------------------------------------------
const LEVEL_TYPES = ['active', 'wealth', 'charm'];
app.get('/api/levels', requireAuth, async (_req, res) => {
  try {
    if (!requireDb(res)) return;
    const docs = await LevelConfig.find({ type: { $in: LEVEL_TYPES } }).lean();
    const levels = {};
    for (const t of LEVEL_TYPES) {
      const d = docs.find((x) => x.type === t);
      levels[t] = d && d.thresholds && d.thresholds.length === LEVEL_THRESHOLDS.length ? d.thresholds : LEVEL_THRESHOLDS;
    }
    res.json({ ok: true, levels });
  } catch (err) {
    respondError(res, err);
  }
});
app.put('/api/admin/levels/:type', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const type = String(req.params.type || '');
    if (!LEVEL_TYPES.includes(type)) return res.status(400).json({ ok: false, error: 'type must be active|wealth|charm' });
    const t = req.body && req.body.thresholds;
    if (!Array.isArray(t) || t.length !== LEVEL_THRESHOLDS.length) {
      return res.status(400).json({ ok: false, error: `thresholds must be an array of ${LEVEL_THRESHOLDS.length} numbers` });
    }
    const nums = t.map(Number);
    if (nums.some((n) => !Number.isFinite(n)) || nums[0] !== 0 || nums.some((n, i) => i > 0 && n < nums[i - 1])) {
      return res.status(400).json({ ok: false, error: 'thresholds must be non-decreasing and start at 0' });
    }
    const doc = await LevelConfig.findOneAndUpdate(
      { type },
      { $set: { thresholds: nums, updatedAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true, lean: true }
    );
    res.json({ ok: true, level: doc });
  } catch (err) {
    respondError(res, err);
  }
});
app.get('/api/admin/settings/:key', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const key = String(req.params.key || '').trim();
    const d = await Setting.findOne({ key }).lean();
    if (!d) return res.status(404).json({ ok: false, error: 'setting not found' });
    res.json({ ok: true, key, value: d.value, updatedAt: d.updatedAt });
  } catch (err) { respondError(res, err); }
});
app.put('/api/admin/settings/:key', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const key = String(req.params.key || '').trim();
    if (!key) return res.status(400).json({ ok: false, error: 'key required' });
    const value = (req.body && req.body.value !== undefined) ? req.body.value : req.body;
    const d = await Setting.findOneAndUpdate({ key }, { $set: { value, updatedAt: new Date() } }, { upsert: true, new: true, setDefaultsOnInsert: true, lean: true });
    res.json({ ok: true, key, value: d.value, updatedAt: d.updatedAt });
  } catch (err) { respondError(res, err); }
});

app.get('/api/admin/active-rules', requireAdmin, async (_req, res) => {
  try {
    if (!requireDb(res)) return;
    res.json({ ok: true, rules: await loadActiveRules() });
  } catch (err) {
    respondError(res, err);
  }
});
app.put('/api/admin/active-rules', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rules = mergeActiveRules(req.body || {});
    const d = await Setting.findOneAndUpdate(
      { key: 'level_rules' },
      { $set: { value: rules, updatedAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true, lean: true }
    );
    res.json({ ok: true, rules: d.value });
  } catch (err) {
    respondError(res, err);
  }
});

// Admin listing helpers (for the web admin panel).
// Admin import/upsert for legacy Firestore migration (wallet/EXP snapshot, profile fields).
app.post('/api/admin/users/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const body = req.body || {};
    const rows = Array.isArray(body.users) ? body.users : body.user ? [body.user] : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'users[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 users per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const uid = String(raw.uid || '').trim();
      if (!uid) continue;
      const set = { ...raw };
      delete set._id; delete set.uid; delete set.__v; delete set.createdAt;
      set.updatedAt = new Date();
      for (const dk of ['vipExpiry', 'activeResetAt']) {
        if (set[dk] !== undefined && set[dk] !== null && set[dk] !== '') {
          const d = new Date(set[dk]);
          set[dk] = Number.isNaN(d.getTime()) ? null : d;
        }
      }
      await User.findOneAndUpdate(
        { uid },
        { $set: set, $setOnInsert: { uid, createdAt: new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const q = String(req.query.q || '').trim();
    const filter = q ? { $or: [{ uid: q }, { name: q }, { displayId: q }] } : {};
    const users = await User.find(filter).sort({ lastLoginAt: -1 }).limit(limit).lean();
    res.json({ ok: true, count: users.length, users });
  } catch (err) {
    respondError(res, err);
  }
});
app.get('/api/admin/transactions', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const filter = req.query.uid ? { uid: String(req.query.uid) } : {};
    const list = await Transaction.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ ok: true, count: list.length, transactions: list });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// CLOUDFLARE R2 — short-lived presigned upload/download URLs (files never stored in Mongo/repo)
// ---------------------------------------------------------------------------
const MEDIA_KINDS = {
  avatar: ['image/jpeg', 'image/png', 'image/webp'],
  album: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  audio: ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/webm'],
  custom_svga: ['application/octet-stream', 'binary/octet-stream'],
};
const MEDIA_EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/ogg': '.ogg', 'audio/webm': '.webm',
  'application/octet-stream': '.svga', 'binary/octet-stream': '.svga',
};
app.post('/api/media/presign-upload', requireAuth, async (req, res) => {
  try {
    if (!r2Configured()) return res.status(503).json({ ok: false, error: 'R2 not configured on server' });
    const b = req.body || {};
    const kind = String(b.kind || 'avatar');
    const contentType = String(b.contentType || '').toLowerCase();
    const allowed = MEDIA_KINDS[kind];
    if (!allowed || !allowed.includes(contentType)) return res.status(400).json({ ok: false, error: 'unsupported kind/contentType' });
    const max = kind === 'audio' ? 20 * 1024 * 1024 : kind === 'custom_svga' ? 8 * 1024 * 1024 : 4 * 1024 * 1024;
    if (b.size !== undefined && (!Number.isFinite(Number(b.size)) || Number(b.size) <= 0 || Number(b.size) > max)) {
      return res.status(400).json({ ok: false, error: 'file too large or invalid size' });
    }
    const key = `${kind}s/${req.user.uid}/${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}${MEDIA_EXT[contentType] || ''}`;
    const uploadUrl = await getSignedUrl(
      r2Client,
      new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: contentType }),
      { expiresIn: 300 }
    );
    res.json({
      ok: true, method: 'PUT', key, contentType, uploadUrl, expiresIn: 300,
      publicUrl: R2_PUBLIC_BASE_URL ? `${R2_PUBLIC_BASE_URL}/${key}` : null,
    });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/media/signed-url', requireAuth, async (req, res) => {
  try {
    if (!r2Configured()) return res.status(503).json({ ok: false, error: 'R2 not configured on server' });
    const key = String((req.body || {}).key || '').trim();
    if (!key || key.includes('..') || key.startsWith('/')) return res.status(400).json({ ok: false, error: 'invalid key' });
    const admin = isAdminUid(req.user.uid) || isAdminEmail(req.user.email);
    if (!admin && !key.includes(`/${req.user.uid}/`)) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const url = await getSignedUrl(r2Client, new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }), { expiresIn: 300 });
    res.json({ ok: true, url, expiresIn: 300 });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function start() {
  if (!MONGO_URI) {
    console.warn('MONGO_URI is not set — server will run without DB');
  } else {
    try {
      await mongoose.connect(MONGO_URI, {
        dbName: MONGO_DB,
        serverSelectionTimeoutMS: 10000,
      });
    } catch (err) {
      dbState = 'error';
      console.error('MongoDB connect failed:', err.message);
    }
  }
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

start();

process.on('SIGTERM', async () => {
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(0);
});
