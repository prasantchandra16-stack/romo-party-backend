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

const PORT = process.env.PORT || 3000;
const MONGO_URI = (process.env.MONGO_URI || process.env.MONGODB_URI || '').trim();
const MONGO_DB = process.env.MONGO_DB || process.env.MONGODB_DB || 'romo_party';
const ADMIN_API_KEY = (process.env.ADMIN_API_KEY || '').trim();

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
    vipExpiry: { type: Date, default: null },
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

const User = mongoose.models.User || mongoose.model('User', userSchema);
const Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);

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
  res.status(status).json({ ok: false, error: status >= 500 ? 'Server error' : err.message });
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
function requireAdmin(req, res, next) {
  if (!ADMIN_API_KEY) {
    return res.status(503).json({ ok: false, error: 'ADMIN_API_KEY not configured on server' });
  }
  const given = req.header('x-admin-key') || '';
  if (given !== ADMIN_API_KEY) {
    return res.status(401).json({ ok: false, error: 'Admin unauthorized' });
  }
  next();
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

app.get('/api/collections', async (_req, res) => {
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
    const body = req.body || {};
    const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
    if (!uid) return res.status(400).json({ ok: false, error: 'uid is required' });

    const set = { lastLoginAt: new Date() };
    if (body.name !== undefined) set.name = String(body.name || '').slice(0, 120);
    if (body.avatar !== undefined) set.avatar = String(body.avatar || '');
    if (body.email !== undefined) set.email = String(body.email || '');
    if (body.vipExpiry !== undefined) {
      if (body.vipExpiry === null || body.vipExpiry === '') set.vipExpiry = null;
      else {
        const d = new Date(body.vipExpiry);
        if (Number.isNaN(d.getTime())) return res.status(400).json({ ok: false, error: 'invalid vipExpiry' });
        set.vipExpiry = d;
      }
    }
    // Older app build se aane wale optional fields (only used on first insert)
    const insert = { uid, createdAt: new Date() };
    for (const k of CURRENCIES) {
      if (body[k] !== undefined && Number.isFinite(Number(body[k]))) set[k] = Number(body[k]);
    }

    const existed = await User.exists({ uid });
    const user = await User.findOneAndUpdate(
      { uid },
      { $set: set, $setOnInsert: insert },
      { upsert: true, new: true, setDefaultsOnInsert: true, lean: true }
    );

    if (!existed) {
      await Transaction.create({
        uid,
        type: 'auth_sync',
        currency: 'profile',
        amount: 0,
        meta: { name: user.name || '', created: true },
      });
    }
    res.json({ ok: true, created: !existed, user });
  } catch (err) {
    respondError(res, err);
  }
}

app.post('/api/auth/sync', writeLimiter, authSyncHandler);
app.post('/api/users/sync', writeLimiter, authSyncHandler); // old Flutter builds compat

app.get('/api/users/:uid', async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const user = await User.findOne({ uid: req.params.uid }).lean();
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({ ok: true, user });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// WALLET
// ---------------------------------------------------------------------------
app.get('/api/wallet/:uid', async (req, res) => {
  try {
    if (!requireDb(res)) return;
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
        const txs = await Transaction.create(created, { session });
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
app.post('/api/wallet/active-exp', writeLimiter, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = String(b.uid || '').trim();
    const amount = Number(b.amount);
    if (!uid) return res.status(400).json({ ok: false, error: 'uid required' });
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ ok: false, error: 'amount must be > 0' });
    }

    const day = todayKey();
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      if (u.activeExpDate !== day) {
        u.activeExp = 0;
        u.activeExpDate = day;
      }
      const room = Math.max(0, ACTIVE_EXP_DAILY_CAP - (u.activeExp || 0));
      const add = Math.min(amount, room);
      if (add <= 0) throw httpError(400, 'daily active exp cap (200) reached');
      u.activeExp = (u.activeExp || 0) + add;
      await u.save({ session });
      const [tx] = await Transaction.create(
        [{ uid, type: 'active_exp', currency: 'activeExp', amount: add, balanceAfter: u.activeExp }],
        { session }
      );
      return {
        added: add,
        activeExp: u.activeExp,
        remaining: ACTIVE_EXP_DAILY_CAP - u.activeExp,
        transaction: tx,
      };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// GIFT SEND — atomic wallet debit + transaction log
// Body: { fromUid, toUid, giftId?, giftName?, price, currency?: coins|diamonds|vCoins, idempotencyKey? }
// ---------------------------------------------------------------------------
app.post('/api/gifts/send', writeLimiter, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const fromUid = String(b.fromUid || '').trim();
    const toUid = String(b.toUid || '').trim();
    const currency = String(b.currency || 'coins');
    const price = Number(b.price);
    const idem = String(b.idempotencyKey || '').trim();

    if (!fromUid || !toUid) return res.status(400).json({ ok: false, error: 'fromUid and toUid required' });
    if (fromUid === toUid) return res.status(400).json({ ok: false, error: 'cannot gift yourself' });
    if (!CURRENCIES.includes(currency)) return res.status(400).json({ ok: false, error: 'invalid currency' });
    if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ ok: false, error: 'price must be > 0' });

    if (idem) {
      const prev = await Transaction.findOne({ idempotencyKey: idem }).lean();
      if (prev) return res.json({ ok: true, duplicate: true, transaction: prev });
    }

    let out;
    try {
      out = await runTx(async (session) => {
        const sender = await User.findOne({ uid: fromUid }).session(session);
        const receiver = await User.findOne({ uid: toUid }).session(session);
        if (!sender || !receiver) throw httpError(404, 'sender or receiver not found');
        if ((sender[currency] || 0) < price) throw httpError(400, 'insufficient ' + currency);

        sender[currency] = (sender[currency] || 0) - price;
        await sender.save({ session });

        const [tx] = await Transaction.create(
          [
            {
              uid: fromUid,
              type: 'gift_send',
              currency,
              amount: -price,
              balanceAfter: sender[currency],
              counterpartyUid: toUid,
              giftId: String(b.giftId || ''),
              giftName: String(b.giftName || ''),
              idempotencyKey: idem || undefined,
              meta: { receiverWalletUnchanged: true },
            },
          ],
          { session }
        );
        return { wallet: { [currency]: sender[currency] }, transaction: tx };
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
// VIP PURCHASE — atomic wallet debit + vipExpiry extend + ledger
// Body: { uid, planId?, price, currency?, days, idempotencyKey? }
// ---------------------------------------------------------------------------
app.post('/api/vip/purchase', writeLimiter, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = String(b.uid || '').trim();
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
          { session }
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
app.get('/api/transactions/:uid', async (req, res) => {
  try {
    if (!requireDb(res)) return;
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
