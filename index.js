/**
 * Romo Party backend — Node.js (Express) + MongoDB
 *
 * Env vars (Render → Environment):
 *   MONGODB_URI  = mongodb+srv://<user>:<password>@<cluster>/...   (required)
 *   MONGODB_DB   = romo_party                                     (optional, default romo_party)
 *   PORT         = Render sets this automatically                  (optional, default 3000)
 *
 * Start:  npm start
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { MongoClient } = require('mongodb');

const PORT = process.env.PORT || 3000;
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const MONGODB_DB = process.env.MONGODB_DB || 'romo_party';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

let client = null;
let db = null;
let dbState = 'not_configured';

async function connectDb() {
  if (!MONGODB_URI) {
    console.warn('[db] MONGODB_URI is not set — server will run without DB');
    return;
  }
  try {
    client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    await client.connect();
    db = client.db(MONGODB_DB);
    await db.command({ ping: 1 });
    dbState = 'connected';
    console.log('[db] connected:', MONGODB_DB);
  } catch (err) {
    dbState = 'error';
    console.error('[db] connection failed:', err.message);
  }
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'romo-party-backend', db: dbState });
});

app.get('/health', async (_req, res) => {
  let dbOk = false;
  let pingMs = null;
  if (db) {
    try {
      const t0 = Date.now();
      await db.command({ ping: 1 });
      dbOk = true;
      pingMs = Date.now() - t0;
      dbState = 'connected';
    } catch (err) {
      dbState = 'error';
    }
  }
  res.json({
    ok: true,
    service: 'romo-party-backend',
    db: dbOk ? 'connected' : dbState,
    database: MONGODB_DB,
    pingMs,
    time: new Date().toISOString(),
  });
});

// Sanity check: romo_party database ke collections ke naam (sirf names, data nahi)
app.get('/api/collections', async (_req, res) => {
  if (!db) return res.status(503).json({ ok: false, error: 'DB not connected' });
  try {
    const cols = await db.listCollections({}, { nameOnly: true }).toArray();
    res.json({ ok: true, database: MONGODB_DB, collections: cols.map((c) => c.name) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const server = app.listen(PORT, () => {
  console.log(`[server] romo-party-backend listening on port ${PORT}`);
});

connectDb();

process.on('SIGTERM', async () => {
  try { await client?.close(); } catch (_) {}
  server.close(() => process.exit(0));
});
