/**
 * Romo Party backend — Node.js (Express + Mongoose) + MongoDB
 *
 * Env vars (Render -> Environment):
 *   MONGO_URI  = mongodb+srv://USER:PASSWORD@romoparty.gaczkoi.mongodb.net/romo_party?retryWrites=true&w=majority
 *   MONGO_DB   = romo_party    (optional, default romo_party)
 *   PORT       = Render sets this automatically (optional, default 3000)
 *
 * Start:  npm start   ->  node server.js
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');

const PORT = process.env.PORT || 3000;
const MONGO_URI = (process.env.MONGO_URI || process.env.MONGODB_URI || '').trim();
const MONGO_DB = process.env.MONGO_DB || process.env.MONGODB_DB || 'romo_party';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// ---------------------------------------------------------------------------
// Mongoose model — MongoDB `romo_party` database, `user` collection
// (strict:false so extra profile / wallet fields are allowed)
// ---------------------------------------------------------------------------
const userSchema = new mongoose.Schema(
  {
    uid: { type: String, required: true, unique: true, index: true },
    name: { type: String, default: '' },
    avatar: { type: String, default: '' },
    coins: { type: Number, default: 0 },
    diamonds: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
    lastLoginAt: { type: Date, default: Date.now },
  },
  { collection: 'user', strict: false, minimize: false }
);

const User = mongoose.models.User || mongoose.model('User', userSchema);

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
// Routes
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

// Sanity check: database collection names (names only, no data)
app.get('/api/collections', async (_req, res) => {
  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      return res.status(503).json({ ok: false, error: 'DB not connected' });
    }
    const cols = await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray();
    res.json({ ok: true, database: MONGO_DB, collections: cols.map((c) => c.name) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/users/sync
 * Flutter / Admin Firebase login ke baad user ka uid bhejta hai.
 * user collection me profile + wallet doc create / update karta hai.
 * Body: { uid, name?, avatar?, email? }
 */
app.post('/api/users/sync', async (req, res) => {
  try {
    const body = req.body || {};
    const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
    if (!uid) return res.status(400).json({ ok: false, error: 'uid is required' });
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ ok: false, error: 'DB not connected' });
    }

    const set = { lastLoginAt: new Date() };
    if (body.name !== undefined) set.name = String(body.name || '').slice(0, 120);
    if (body.avatar !== undefined) set.avatar = String(body.avatar || '');
    if (body.email !== undefined) set.email = String(body.email || '');
    if (body.coins !== undefined && Number.isFinite(Number(body.coins))) set.coins = Number(body.coins);
    if (body.diamonds !== undefined && Number.isFinite(Number(body.diamonds))) set.diamonds = Number(body.diamonds);

    const existed = await User.exists({ uid });
    const user = await User.findOneAndUpdate(
      { uid },
      { $set: set, $setOnInsert: { uid, createdAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true, lean: true }
    );
    res.json({ ok: true, created: !existed, user });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/users/:uid — profile + wallet
app.get('/api/users/:uid', async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ ok: false, error: 'DB not connected' });
    }
    const user = await User.findOne({ uid: req.params.uid }).lean();
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Start server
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
  try { await mongoose.disconnect(); } catch (_) {}
  process.exit(0);
});
