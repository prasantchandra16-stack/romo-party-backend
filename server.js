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
  normalizeWithdrawFee,
  computeWithdrawFee,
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
app.use(express.json({ limit: '4mb' }));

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

const roomStateSchema = new mongoose.Schema(
  {
    roomId: { type: String, required: true, unique: true, index: true },
    hostUid: { type: String, default: '', index: true },
    giftCoins: { type: Number, default: 0 },
    giftCount: { type: Number, default: 0 },
    grantedLevel: { type: Number, default: 1 },
    room_today: { type: Number, default: 0 },
    room_week: { type: Number, default: 0 },
    room_month: { type: Number, default: 0 },
    room_all: { type: Number, default: 0 },
    roomGiftDayKey: { type: String, default: '' },
    roomGiftWeekKey: { type: String, default: '' },
    roomGiftMonthKey: { type: String, default: '' },
    listeners: { type: Number, default: 0 },
    todayDiamonds: { type: Number, default: 0 },
    weeklyValidTargetDiamonds: { type: Number, default: 0 },
    weeklySeatDiamonds: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'room_economy', strict: false, minimize: false }
);

const profileVisitSchema = new mongoose.Schema(
  {
    visitKey: { type: String, required: true, unique: true, index: true },
    ownerUid: { type: String, required: true, index: true },
    ownerName: { type: String, default: '' },
    visitorUid: { type: String, required: true, index: true },
    visitorName: { type: String, default: '' },
    visits: { type: Number, default: 0 },
    at: { type: Date, default: Date.now },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'profile_visits', strict: false, minimize: false }
);
const chatCounterSchema = new mongoose.Schema(
  {
    chatId: { type: String, required: true, unique: true, index: true },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'chat_counters', strict: false, minimize: false }
);
const cpBondCounterSchema = new mongoose.Schema(
  {
    bondId: { type: String, required: true, unique: true, index: true },
    cpExp: { type: Number, default: 0 },
    blessingsCount: { type: Number, default: 0 },
    loveTreeWateredBy: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'cp_bond_counters', strict: false, minimize: false }
);

const roomMessageSchema = new mongoose.Schema(
  {
    messageId: { type: String, required: true, unique: true, index: true },
    roomId: { type: String, required: true, index: true },
    uid: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'room_messages', strict: false, minimize: false }
);
roomMessageSchema.index({ roomId: 1, createdAt: -1 });

const cpProposalSchema = new mongoose.Schema(
  {
    proposalId: { type: String, required: true, unique: true, index: true },
    fromUid: { type: String, index: true },
    toUid: { type: String, index: true },
    status: { type: String, default: 'pending', index: true },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, default: null },
    bondId: { type: String, default: '' },
  },
  { collection: 'cp_proposals', strict: false, minimize: false }
);
const cpBondSchema = new mongoose.Schema(
  {
    bondId: { type: String, required: true, unique: true, index: true },
    userA: { type: String, index: true },
    userB: { type: String, index: true },
    cpLevel: { type: Number, default: 1 },
    cpExp: { type: Number, default: 0 },
    blessingsCount: { type: Number, default: 0 },
    cpHidden: { type: Boolean, default: false },
    loveTreeWateredBy: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'cp_bonds', strict: false, minimize: false }
);

const cpRequestSchema = new mongoose.Schema(
  {
    requestId: { type: String, required: true, unique: true, index: true },
    from: { type: String, index: true },
    to: { type: String, index: true },
    status: { type: String, default: 'pending', index: true },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'cp_requests', strict: false, minimize: false }
);
const chatSchema = new mongoose.Schema(
  {
    chatId: { type: String, required: true, unique: true, index: true },
    members: { type: [String], default: [], index: true },
  },
  { collection: 'chats', strict: false, minimize: false }
);
const chatMessageSchema = new mongoose.Schema(
  {
    messageKey: { type: String, required: true, unique: true, index: true },
    messageId: { type: String, required: true, index: true },
    chatId: { type: String, required: true, index: true },
    from: { type: String, index: true },
    text: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'chat_messages', strict: false, minimize: false }
);
chatMessageSchema.index({ chatId: 1, createdAt: -1 });
const inboxMessageSchema = new mongoose.Schema(
  {
    inboxKey: { type: String, required: true, unique: true, index: true },
    ownerUid: { type: String, required: true, index: true },
    messageId: { type: String, required: true, index: true },
    fromUid: { type: String, index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'inbox_messages', strict: false, minimize: false }
);
inboxMessageSchema.index({ ownerUid: 1, messageId: 1 }, { unique: true });
const blockedUserSchema = new mongoose.Schema(
  {
    blockKey: { type: String, required: true, unique: true, index: true },
    ownerUid: { type: String, required: true, index: true },
    targetUid: { type: String, required: true, index: true },
    uid: { type: String, default: '' },
    name: { type: String, default: '' },
    avatar: { type: String, default: '' },
    blockedAt: { type: Date, default: Date.now },
  },
  { collection: 'blocked_users', strict: false, minimize: false }
);

const cpPairSchema = new mongoose.Schema(
  {
    pairId: { type: String, required: true, unique: true, index: true },
    members: { type: [String], default: [], index: true },
    names: { type: [String], default: [] },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'cp_pairs', strict: false, minimize: false }
);

const momentSchema = new mongoose.Schema(
  {
    momentId: { type: String, required: true, unique: true, index: true },
    uid: { type: String, default: '', index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'moments', strict: false, minimize: false }
);
const momentCommentSchema = new mongoose.Schema(
  {
    commentId: { type: String, required: true, unique: true, index: true },
    momentId: { type: String, required: true, index: true },
    uid: { type: String, default: '', index: true },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'moment_comments', strict: false, minimize: false }
);

const reportSchema = new mongoose.Schema(
  {
    reportId: { type: String, required: true, unique: true, index: true },
    reporterUid: { type: String, index: true },
    type: { type: String, default: 'user' },
    targetUid: { type: String, index: true },
    chatId: { type: String, default: '' },
    status: { type: String, default: 'open', index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'reports', strict: false, minimize: false }
);
const issueReportSchema = new mongoose.Schema(
  {
    issueReportId: { type: String, required: true, unique: true, index: true },
    uid: { type: String, index: true },
    subject: { type: String, default: '' },
    details: { type: String, default: '' },
    status: { type: String, default: 'open', index: true },
    createdAt: { type: Date, default: Date.now, index: true },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: String, default: '' },
  },
  { collection: 'issue_reports', strict: false, minimize: false }
);
const roomInviteSchema = new mongoose.Schema(
  {
    inviteId: { type: String, required: true, unique: true, index: true },
    fromUserId: { type: String, index: true },
    toUserId: { type: String, index: true },
    roomId: { type: String, index: true },
    status: { type: String, default: 'pending' },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'room_invites', strict: false, minimize: false }
);
const giftEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    roomId: { type: String, required: true, index: true },
    from: { type: String, index: true },
    toUid: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'gift_events', strict: false, minimize: false }
);
giftEventSchema.index({ roomId: 1, createdAt: -1 });
const giftBroadcastSchema = new mongoose.Schema(
  {
    broadcastId: { type: String, required: true, unique: true, index: true },
    from: { type: String, index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'gift_broadcasts', strict: false, minimize: false }
);

const hostApplicationSchema = new mongoose.Schema(
  {
    applicationId: { type: String, required: true, unique: true, index: true },
    uid: { type: String, index: true },
    status: { type: String, default: 'pending', index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'host_applications', strict: false, minimize: false }
);
const bdApplicationSchema = new mongoose.Schema(
  {
    applicationId: { type: String, required: true, unique: true, index: true },
    uid: { type: String, index: true },
    status: { type: String, default: 'pending', index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'bd_applications', strict: false, minimize: false }
);
const agencyRequestSchema = new mongoose.Schema(
  {
    applicationId: { type: String, required: true, unique: true, index: true },
    uid: { type: String, index: true },
    status: { type: String, default: 'pending', index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'agency_requests', strict: false, minimize: false }
);
const banAppealSchema = new mongoose.Schema(
  {
    appealId: { type: String, required: true, unique: true, index: true },
    uid: { type: String, index: true },
    status: { type: String, default: 'pending', index: true },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'ban_appeals', strict: false, minimize: false }
);
const adminLogSchema = new mongoose.Schema(
  {
    logId: { type: String, required: true, unique: true, index: true },
    adminUid: { type: String, index: true },
    action: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'admin_logs', strict: false, minimize: false }
);

const roomSchema = new mongoose.Schema(
  {
    roomId: { type: String, required: true, unique: true, index: true },
    hostId: { type: String, default: '', index: true },
    title: { type: String, default: '' },
  },
  { collection: 'rooms', strict: false, minimize: false }
);
const roomKickSchema = new mongoose.Schema(
  {
    kickKey: { type: String, required: true, unique: true, index: true },
    roomId: { type: String, required: true, index: true },
    uid: { type: String, required: true, index: true },
  },
  { collection: 'room_kicks', strict: false, minimize: false }
);
const roomFollowerSchema = new mongoose.Schema(
  {
    followKey: { type: String, required: true, unique: true, index: true },
    roomId: { type: String, required: true, index: true },
    uid: { type: String, required: true, index: true },
  },
  { collection: 'room_followers', strict: false, minimize: false }
);

const User = mongoose.models.User || mongoose.model('User', userSchema);
const Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);
const StoreItem = mongoose.models.StoreItem || mongoose.model('StoreItem', storeItemSchema);
const Agency = mongoose.models.Agency || mongoose.model('Agency', agencySchema);
const LevelConfig = mongoose.models.LevelConfig || mongoose.model('LevelConfig', levelConfigSchema);
const Setting = mongoose.models.Setting || mongoose.model('Setting', settingSchema);
const RoomState = mongoose.models.RoomState || mongoose.model('RoomState', roomStateSchema);
const ProfileVisit = mongoose.models.ProfileVisit || mongoose.model('ProfileVisit', profileVisitSchema);
const ChatCounter = mongoose.models.ChatCounter || mongoose.model('ChatCounter', chatCounterSchema);
const CpBondCounter = mongoose.models.CpBondCounter || mongoose.model('CpBondCounter', cpBondCounterSchema);
const RoomMessage = mongoose.models.RoomMessage || mongoose.model('RoomMessage', roomMessageSchema);
const CpProposal = mongoose.models.CpProposal || mongoose.model('CpProposal', cpProposalSchema);
const CpBond = mongoose.models.CpBond || mongoose.model('CpBond', cpBondSchema);
const CpRequest = mongoose.models.CpRequest || mongoose.model('CpRequest', cpRequestSchema);
const CpPair = mongoose.models.CpPair || mongoose.model('CpPair', cpPairSchema);
const Chat = mongoose.models.Chat || mongoose.model('Chat', chatSchema);
const ChatMessage = mongoose.models.ChatMessage || mongoose.model('ChatMessage', chatMessageSchema);
const InboxMessage = mongoose.models.InboxMessage || mongoose.model('InboxMessage', inboxMessageSchema);
const BlockedUser = mongoose.models.BlockedUser || mongoose.model('BlockedUser', blockedUserSchema);
const Room = mongoose.models.Room || mongoose.model('Room', roomSchema);
const RoomKick = mongoose.models.RoomKick || mongoose.model('RoomKick', roomKickSchema);
const RoomFollower = mongoose.models.RoomFollower || mongoose.model('RoomFollower', roomFollowerSchema);
const Moment = mongoose.models.Moment || mongoose.model('Moment', momentSchema);
const MomentComment = mongoose.models.MomentComment || mongoose.model('MomentComment', momentCommentSchema);
const Report = mongoose.models.Report || mongoose.model('Report', reportSchema);
const IssueReport = mongoose.models.IssueReport || mongoose.model('IssueReport', issueReportSchema);
const RoomInvite = mongoose.models.RoomInvite || mongoose.model('RoomInvite', roomInviteSchema);
const GiftEvent = mongoose.models.GiftEvent || mongoose.model('GiftEvent', giftEventSchema);
const GiftBroadcast = mongoose.models.GiftBroadcast || mongoose.model('GiftBroadcast', giftBroadcastSchema);
const HostApplication = mongoose.models.HostApplication || mongoose.model('HostApplication', hostApplicationSchema);
const BdApplication = mongoose.models.BdApplication || mongoose.model('BdApplication', bdApplicationSchema);
const AgencyRequest = mongoose.models.AgencyRequest || mongoose.model('AgencyRequest', agencyRequestSchema);
const BanAppeal = mongoose.models.BanAppeal || mongoose.model('BanAppeal', banAppealSchema);
const AdminLog = mongoose.models.AdminLog || mongoose.model('AdminLog', adminLogSchema);
const rankPayoutSchema = new mongoose.Schema(
  {
    payoutKey: { type: String, required: true, unique: true, index: true },
    tab: { type: Number, default: 0 },
    period: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    paidAt: { type: Date, default: Date.now, index: true },
    paidBy: { type: String, default: '' },
  },
  { collection: 'rank_payouts', strict: false, minimize: false }
);
const RankPayout = mongoose.models.RankPayout || mongoose.model('RankPayout', rankPayoutSchema);
const withdrawalSchema = new mongoose.Schema(
  {
    withdrawalId: { type: String, required: true, unique: true, index: true },
    uid: { type: String, index: true },
    status: { type: String, default: 'pending', index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { collection: 'withdrawals', strict: false, minimize: false }
);
const Withdrawal = mongoose.models.Withdrawal || mongoose.model('Withdrawal', withdrawalSchema);

// Admin-editable payout config (countries, local rates, methods, limits).
const withdrawConfigSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    diamondsPerRupee: Number,
    minDiamonds: Number,
    maxDiamonds: Number,
    countries: [mongoose.Schema.Types.Mixed],
    updatedAt: Date,
    updatedBy: String,
  },
  { collection: 'withdraw_config', strict: false, minimize: false }
);
const WithdrawConfig =
  mongoose.models.WithdrawConfig || mongoose.model('WithdrawConfig', withdrawConfigSchema);

const giftSchema = new mongoose.Schema(
  {
    giftId: { type: String, required: true, unique: true, index: true },
    name: { type: String, default: '', index: true },
    price: { type: Number, default: 0 },
    active: { type: Boolean, default: true, index: true },
    order: { type: Number, default: 0 },
  },
  { collection: 'gifts', strict: false, minimize: false }
);
const Gift = mongoose.models.Gift || mongoose.model('Gift', giftSchema);
const adminUserSchema = new mongoose.Schema(
  {
    uid: { type: String, required: true, unique: true, index: true },
    role: { type: String, default: 'admin' },
    active: { type: Boolean, default: true, index: true },
    addedBy: { type: String, default: '' },
  },
  { collection: 'admins', strict: false, minimize: false }
);
const AdminUser = mongoose.models.AdminUser || mongoose.model('AdminUser', adminUserSchema);

const entryMockupSchema = new mongoose.Schema(
  { docId: { type: String, required: true, unique: true, index: true } },
  { collection: 'config', strict: false, minimize: false }
);
const EntryMockup = mongoose.models.EntryMockup || mongoose.model('EntryMockup', entryMockupSchema);
const vipDecorSchema = new mongoose.Schema(
  { decorId: { type: String, required: true, unique: true, index: true } },
  { collection: 'vip_decorations', strict: false, minimize: false }
);
const VipDecor = mongoose.models.VipDecor || mongoose.model('VipDecor', vipDecorSchema);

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
    let dbAdmin = false;
    try {
      if (mongoose.connection.readyState === 1) {
        const row = await AdminUser.findOne({ uid: decoded.uid, active: true }).lean();
        dbAdmin = !!row;
      }
    } catch (_) {}
    if (isAdminUid(decoded.uid) || isAdminEmail(email) || dbAdmin) {
      req.user = { uid: decoded.uid, email, decoded };
      req.admin = { via: 'firebase', db: dbAdmin };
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
    if (body.photoUrl !== undefined) set.photoUrl = String(body.photoUrl || '').slice(0, 2048);
    if (body.loginType !== undefined) set.loginType = String(body.loginType || '').slice(0, 20);
    set.updatedAt = new Date();
    const existed = await User.exists({ uid });
    const onInsert = { uid, createdAt: new Date(), coins: 1500, diamonds: 500 };
    for (const [k, v] of Object.entries({ vipLevel: 0, gender: '', country: '', banned: false })) {
      if (!(k in set)) onInsert[k] = v;
    }
    const user = await User.findOneAndUpdate(
      { uid },
      { $set: set, $setOnInsert: onInsert },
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

// ---------------------------------------------------------------------------
// PROFILE / COSMETICS — profile fields, activity, expiry cleanup
// ---------------------------------------------------------------------------
const PROFILE_STRING_LIMITS = {
  name: 120,
  gender: 20,
  country: 60,
  username: 60,
  bio: 1000,
  avatar: 4000000,
  photoUrl: 4000000,
  birthday: 20,
  activeTitle: 80,
  avatarFrame: 4000000,
  vipFrameThumb: 4000000,
  chatBubble: 80,
  chatColor: 80,
  entryEffect: 120,
  rideEffect: 120,
  entryMessage: 300,
  vipCard: 80,
  vipBubble: 80,
  vipTag: 80,
  vipEntry: 80,
  vipRoomFrame: 80,
  entryBanner: 4000000,
  frameId: 120,
};
const PROFILE_DELETE_FIELDS = ['avatarFrame', 'chatBubble', 'entryEffect', 'rideEffect', 'entryMessage', 'vipFrameThumb', 'frameId', 'itemExpiry', 'frameExpiresAt', 'entryExpiresAt'];

app.patch('/api/users/me/profile', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = req.user.uid;
    const b = req.body || {};
    const set = b.set && typeof b.set === 'object' && !Array.isArray(b.set) ? b.set : {};
    const addToSet = b.addToSet && typeof b.addToSet === 'object' && !Array.isArray(b.addToSet) ? b.addToSet : {};
    const deletes = Array.isArray(b.delete) ? b.delete.map((x) => String(x || '').trim()).filter(Boolean) : [];
    for (const k of Object.keys(set)) {
      if (!(k in PROFILE_STRING_LIMITS) && !['onboarded', 'welcomeShown', 'dob', 'age', 'itemInventory'].includes(k)) {
        return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
      }
    }
    for (const k of Object.keys(addToSet)) {
      if (k !== 'frameInventory') return res.status(400).json({ ok: false, error: `addToSet not allowed: ${k}` });
    }
    for (const k of deletes) {
      if (!PROFILE_DELETE_FIELDS.includes(k)) return res.status(400).json({ ok: false, error: `delete not allowed: ${k}` });
    }
    if (!Object.keys(set).length && !Object.keys(addToSet).length && !deletes.length) {
      return res.status(400).json({ ok: false, error: 'nothing to update' });
    }
    const out = await runTx(async (session) => {
      const user = await User.findOne({ uid }).session(session);
      if (!user) throw httpError(404, 'user not found');
      const now = new Date();
      const updates = {};
      for (const [k, raw] of Object.entries(set)) {
        if (k in PROFILE_STRING_LIMITS) {
          const lim = PROFILE_STRING_LIMITS[k];
          const v = String(raw === undefined || raw === null ? '' : raw);
          if (v.length > lim) throw httpError(400, `${k} too long`);
          if (k === 'name') {
            const nm = v.trim();
            if (!nm) throw httpError(400, 'name cannot be empty');
            updates.name = nm;
          } else {
            updates[k] = v;
          }
        } else if (k === 'onboarded' || k === 'welcomeShown') {
          if (typeof raw !== 'boolean') throw httpError(400, `${k} must be boolean`);
          updates[k] = raw;
        } else if (k === 'dob') {
          if (raw === null || raw === '') updates.dob = null;
          else {
            const d = chatDate(raw);
            if (!d) throw httpError(400, 'invalid dob');
            updates.dob = d;
          }
        } else if (k === 'age') {
          if (raw === null || raw === '') {
            updates.age = null;
          } else {
            const n = Number(raw);
            if (!Number.isFinite(n) || n < 1 || n > 150) throw httpError(400, 'invalid age');
            updates.age = n;
          }
        } else if (k === 'itemInventory') {
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) updates.itemInventory = raw;
          else throw httpError(400, 'itemInventory must be a VIP flag object');
        }
      }
      for (const [k, raw] of Object.entries(addToSet)) {
        const vals = Array.isArray(raw) ? raw.map((x) => String(x || '')).filter(Boolean) : [String(raw || '')].filter(Boolean);
        if (!vals.length) throw httpError(400, 'empty addToSet');
        if (vals.some((v) => !v.startsWith('vip1_title'))) throw httpError(400, 'addToSet only allows VIP title frames');
        const current = Array.isArray(user.frameInventory) ? user.frameInventory.map(String) : [];
        updates.frameInventory = Array.from(new Set([...current, ...vals])).slice(0, 500);
      }
      for (const k of deletes) updates[k] = undefined;
      const setFields = { updatedAt: now };
      for (const [k, v] of Object.entries(updates)) {
        if (v !== undefined) setFields[k] = v;
      }
      const update = { $set: setFields };
      const unset = deletes.filter((k) => updates[k] === undefined);
      if (unset.length) update.$unset = Object.fromEntries(unset.map((k) => [k, 1]));
      await User.updateOne({ uid }, update, { session });
      const saved = await User.findOne({ uid }).session(session).lean();
      const keys = [...Object.keys(set).filter((k) => !deletes.includes(k)), ...Object.keys(addToSet), 'updatedAt'];
      const fields = {};
      for (const k of keys) {
        if (saved && saved[k] !== undefined) fields[k] = roomDateRecursive(saved[k]);
      }
      return { fields, deleted: deletes };
    });
    res.json({ ok: true, uid, fields: out.fields, deleted: out.deleted });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/users/me/active', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = req.user.uid;
    const now = new Date();
    const saved = await User.findOneAndUpdate(
      { uid },
      { $set: { lastActive: now, updatedAt: now } },
      { new: true, lean: true }
    );
    if (!saved) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({ ok: true, uid, fields: { lastActive: now.toISOString() } });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/users/me/cleanup-expired', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = req.user.uid;
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      const now = new Date();
      const rawExp = u.vipExpiresAt || u.vipExpiry;
      const vipExp = rawExp ? new Date(rawExp) : null;
      let level = Number(u.vipLevel) || 0;
      let vipExpired = false;
      if (vipExp && !Number.isNaN(vipExp.getTime()) && vipExp.getTime() < now.getTime()) {
        vipExpired = true;
        level = 0;
      }
      const updates = {};
      const deleted = [];
      if (Array.isArray(u.itemInventory)) {
        const keep = [];
        const inv = u.itemInventory.map(String);
        for (const raw of inv) {
          const parts = raw.split('@');
          const key = parts[0] || '';
          const isVip = key.startsWith('vip1_');
          if (isVip && level <= 0) continue;
          if (parts.length > 1) {
            const dt = new Date(parts[1]);
            if (!Number.isNaN(dt.getTime()) && dt.getTime() < now.getTime()) continue;
          }
          keep.push(raw);
        }
        if (keep.length !== inv.length) updates.itemInventory = keep;
      }
      if (vipExpired) {
        updates.vipLevel = 0;
        updates.vipExp = 0;
        updates.vipPoints = 0;
        deleted.push('vipExpiresAt');
      }
      if (level <= 0) {
        const frame = String(u.avatarFrame || '');
        if (frame.includes('assets/vip/')) updates.avatarFrame = '';
        if (String(u.chatBubble || '') === 'vip_1') updates.chatBubble = '';
        if (String(u.entryEffect || '') === 'vip_1') updates.entryEffect = '';
        if (String(u.rideEffect || '') === 'vip_1') updates.rideEffect = '';
      }
      if (!Object.keys(updates).length && !deleted.length) return { fields: {}, deleted: [] };
      const setFields = { ...updates, updatedAt: now };
      const update = { $set: setFields };
      if (deleted.includes('vipExpiresAt')) update.$unset = { vipExpiresAt: 1, vipExpiry: 1 };
      await User.updateOne({ uid }, update, { session });
      const saved = await User.findOne({ uid }).session(session).lean();
      const fields = {};
      for (const k of Object.keys(updates)) {
        if (saved && saved[k] !== undefined) fields[k] = roomDateRecursive(saved[k]);
      }
      fields.updatedAt = now.toISOString();
      return { fields, deleted };
    });
    res.json({ ok: true, uid, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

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

// Logged-in user's own wallet activity (self only, latest first).
// Internal bookkeeping (idempotencyKey, ref, counterpartyUid, adminUid) is
// never exposed to the client.
app.get('/api/me/transactions', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 100);
    const rows = await Transaction.find({ uid: req.user.uid })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    const transactions = rows.map((t) => {
      const meta = t.meta && typeof t.meta === 'object' ? { ...t.meta } : undefined;
      if (meta) delete meta.adminUid;
      return {
        id: String(t._id),
        type: t.type || '',
        currency: t.currency || '',
        amount: Number(t.amount) || 0,
        balanceAfter: t.balanceAfter === undefined ? null : Number(t.balanceAfter),
        giftName: t.giftName || '',
        planId: t.planId || '',
        meta,
        createdAt: t.createdAt instanceof Date ? t.createdAt.toISOString() : (t.createdAt || null),
      };
    });
    res.json({ ok: true, count: transactions.length, transactions });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// WITHDRAWALS — host-earnings Diamonds → INR payout requests (self service)
//
// A request atomically HOLDS (deducts) Diamonds and writes a ledger row.
// Admin payout (web panel) marks it paid, or rejects it — a rejected app
// request refunds the held Diamonds in the same transaction.
// ---------------------------------------------------------------------------
// Defaults only — DB `withdraw_config` (admin panel → Withdrawal Config) overrides.
const WITHDRAW_DEFAULTS = { diamondsPerRupee: 100, minDiamonds: 10000, maxDiamonds: 200000 };

// Payout countries (Asia) + local methods. `rate` = local currency units per
// 1 INR (approx FX snapshot; copied onto each request). Wallets/banks are all
// paid out manually after admin verification.
const W_BANK_IN = { type: 'bank_in', label: 'Bank transfer', kind: 'bank_in' };
const W_BANK_INTL = { type: 'bank_intl', label: 'Bank transfer', kind: 'bank_intl' };
const W_UPI = { type: 'upi', label: 'UPI', kind: 'upi' };
function walletMethod(type, label, field, hint, mode = 'phone') {
  return { type, label, kind: 'wallet', field, hint, mode };
}
function payoutCountry(code, name, flag, currency, rate, decimals, methods) {
  return { code, name, flag, currency, rate, decimals, methods };
}
const DEFAULT_WITHDRAW_COUNTRIES = [
  // South Asia
  payoutCountry('IN', 'India', '🇮🇳', 'INR', 1, 2, [W_UPI, W_BANK_IN]),
  payoutCountry('PK', 'Pakistan', '🇵🇰', 'PKR', 2.948672, 2, [
    walletMethod('jazzcash', 'JazzCash', 'JazzCash mobile number', '03XX XXXXXXX'),
    walletMethod('easypaisa', 'EasyPaisa', 'EasyPaisa mobile number', '03XX XXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('BD', 'Bangladesh', '🇧🇩', 'BDT', 1.338033, 2, [
    walletMethod('bkash', 'bKash', 'bKash mobile number', '01XXXXXXXXX'),
    walletMethod('nagad', 'Nagad', 'Nagad mobile number', '01XXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('NP', 'Nepal', '🇳🇵', 'NPR', 1.6, 2, [
    walletMethod('esewa', 'eSewa', 'eSewa mobile number', '98XXXXXXXX'),
    walletMethod('khalti', 'Khalti', 'Khalti mobile number', '98XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('LK', 'Sri Lanka', '🇱🇰', 'LKR', 3.573671, 2, [
    walletMethod('ezcash', 'eZ Cash', 'eZ Cash mobile number', '07XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('MV', 'Maldives', '🇲🇻', 'MVR', 0.165065, 2, [W_BANK_INTL]),
  payoutCountry('BT', 'Bhutan', '🇧🇹', 'BTN', 1, 2, [W_BANK_INTL]),
  // Southeast Asia
  payoutCountry('ID', 'Indonesia', '🇮🇩', 'IDR', 197.744584, 0, [
    walletMethod('gopay', 'GoPay', 'GoPay mobile number', '08XXXXXXXXXX'),
    walletMethod('ovo', 'OVO', 'OVO mobile number', '08XXXXXXXXXX'),
    walletMethod('dana', 'DANA', 'DANA mobile number', '08XXXXXXXXXX'),
    walletMethod('shopeepay', 'ShopeePay', 'ShopeePay mobile number', '08XXXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('MY', 'Malaysia', '🇲🇾', 'MYR', 0.044661, 2, [
    walletMethod('tng', "Touch 'n Go eWallet", "Touch 'n Go mobile number", '01X-XXXXXXX'),
    walletMethod('grabpay', 'GrabPay', 'GrabPay mobile number', '01X-XXXXXXX'),
    walletMethod('boost', 'Boost', 'Boost mobile number', '01X-XXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('PH', 'Philippines', '🇵🇭', 'PHP', 0.686873, 2, [
    walletMethod('gcash', 'GCash', 'GCash mobile number', '09XXXXXXXXX'),
    walletMethod('maya', 'Maya', 'Maya mobile number', '09XXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('VN', 'Vietnam', '🇻🇳', 'VND', 277.730468, 0, [
    walletMethod('momo', 'MoMo', 'MoMo mobile number', '0XXXXXXXXX'),
    walletMethod('zalopay', 'ZaloPay', 'ZaloPay mobile number', '0XXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('TH', 'Thailand', '🇹🇭', 'THB', 0.364011, 2, [
    walletMethod('promptpay', 'PromptPay', 'PromptPay ID (mobile / national ID)', '08XXXXXXXX or 13-digit ID', 'digits'),
    walletMethod('truemoney', 'TrueMoney', 'TrueMoney mobile number', '0XXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('SG', 'Singapore', '🇸🇬', 'SGD', 0.013931, 2, [
    walletMethod('paynow', 'PayNow', 'PayNow mobile / UEN', 'Mobile number or UEN', 'text'),
    walletMethod('grabpay', 'GrabPay', 'GrabPay mobile number', '+65XXXXXXXX', 'phone'),
    W_BANK_INTL,
  ]),
  payoutCountry('KH', 'Cambodia', '🇰🇭', 'KHR', 43.513158, 0, [
    walletMethod('abapay', 'ABA Pay', 'ABA Pay mobile number', '0XXXXXXXX'),
    walletMethod('wing', 'Wing', 'Wing mobile number', '0XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('LA', 'Laos', '🇱🇦', 'LAK', 239.890169, 0, [W_BANK_INTL]),
  payoutCountry('BN', 'Brunei', '🇧🇳', 'BND', 0.013931, 2, [W_BANK_INTL]),
  payoutCountry('MM', 'Myanmar', '🇲🇲', 'MMK', 22.426915, 0, [
    walletMethod('kbzpay', 'KBZPay', 'KBZPay mobile number', '09XXXXXXXXX'),
    walletMethod('wavepay', 'WavePay', 'WavePay mobile number', '09XXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('TL', 'Timor-Leste', '🇹🇱', 'USD', 0.010681, 2, [W_BANK_INTL]),
  // East Asia
  payoutCountry('CN', 'China', '🇨🇳', 'CNY', 0.071129, 2, [
    walletMethod('alipay', 'Alipay', 'Alipay account ID', 'Mobile number or email', 'text'),
    walletMethod('wechatpay', 'WeChat Pay', 'WeChat ID / mobile number', 'WeChat ID or phone', 'text'),
    W_BANK_INTL,
  ]),
  payoutCountry('JP', 'Japan', '🇯🇵', 'JPY', 1.739264, 0, [
    walletMethod('paypay', 'PayPay', 'PayPay ID (mobile / email)', 'Phone or email', 'text'),
    W_BANK_INTL,
  ]),
  payoutCountry('KR', 'South Korea', '🇰🇷', 'KRW', 14.203389, 0, [
    walletMethod('kakaopay', 'KakaoPay', 'KakaoPay mobile number', '010-XXXX-XXXX'),
    walletMethod('naverpay', 'Naver Pay', 'Naver Pay ID / mobile number', 'Naver ID or phone', 'text'),
    walletMethod('toss', 'Toss', 'Toss mobile number', '010-XXXX-XXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('HK', 'Hong Kong', '🇭🇰', 'HKD', 0.083836, 2, [
    walletMethod('payme', 'PayMe', 'PayMe mobile number', '+852 XXXX XXXX'),
    walletMethod('alipayhk', 'AlipayHK', 'AlipayHK account ID', 'Mobile number or email', 'text'),
    walletMethod('fps', 'FPS', 'FPS ID (mobile / email / FPS ID)', 'Phone, email or FPS ID', 'text'),
    W_BANK_INTL,
  ]),
  payoutCountry('TW', 'Taiwan', '🇹🇼', 'TWD', 0.354041, 2, [
    walletMethod('linepay', 'LINE Pay', 'LINE Pay ID (mobile / email)', 'Phone or email', 'text'),
    walletMethod('jkopay', 'JKOPAY', 'JKOPAY mobile number', '09XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('MO', 'Macau', '🇲🇴', 'MOP', 0.086351, 2, [
    walletMethod('mpay', 'MPay', 'MPay mobile number', '+853 XXXX XXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('MN', 'Mongolia', '🇲🇳', 'MNT', 38.412871, 0, [
    walletMethod('qpay', 'QPay', 'QPay mobile number', '+976 XXXXXXXX'),
    W_BANK_INTL,
  ]),
  // Central Asia
  payoutCountry('KZ', 'Kazakhstan', '🇰🇿', 'KZT', 4.841714, 0, [
    walletMethod('kaspi', 'Kaspi.kz', 'Kaspi.kz mobile number', '+7XXXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('UZ', 'Uzbekistan', '🇺🇿', 'UZS', 131.804448, 0, [
    walletMethod('click', 'Click', 'Click mobile number', '+998XXXXXXXXX'),
    walletMethod('payme', 'Payme', 'Payme mobile number', '+998XXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('KG', 'Kyrgyzstan', '🇰🇬', 'KGS', 0.934038, 0, [W_BANK_INTL]),
  payoutCountry('TJ', 'Tajikistan', '🇹🇯', 'TJS', 0.099065, 2, [W_BANK_INTL]),
  payoutCountry('TM', 'Turkmenistan', '🇹🇲', 'TMT', 0.037446, 2, [W_BANK_INTL]),
  // West Asia / Middle East
  payoutCountry('SA', 'Saudi Arabia', '🇸🇦', 'SAR', 0.040053, 2, [
    walletMethod('stcpay', 'STC Pay', 'STC Pay mobile number', '+9665XXXXXXXX'),
    walletMethod('urpay', 'urpay', 'urpay mobile number', '+9665XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('AE', 'United Arab Emirates', '🇦🇪', 'AED', 0.039225, 2, [
    walletMethod('careempay', 'Careem Pay', 'Careem Pay mobile number', '+9715XXXXXXXX'),
    walletMethod('eandmoney', 'e& money', 'e& money mobile number', '+9715XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('QA', 'Qatar', '🇶🇦', 'QAR', 0.038878, 2, [
    walletMethod('ooredoomoney', 'Ooredoo Money', 'Ooredoo Money mobile number', '+974XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('KW', 'Kuwait', '🇰🇼', 'KWD', 0.003342, 3, [W_BANK_INTL]),
  payoutCountry('BH', 'Bahrain', '🇧🇭', 'BHD', 0.004016, 3, [
    walletMethod('benefitpay', 'BenefitPay', 'BenefitPay mobile number', '+973XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('OM', 'Oman', '🇴🇲', 'OMR', 0.004107, 3, [W_BANK_INTL]),
  payoutCountry('JO', 'Jordan', '🇯🇴', 'JOD', 0.007573, 2, [
    walletMethod('zaincash', 'Zain Cash', 'Zain Cash mobile number', '+9627XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('LB', 'Lebanon', '🇱🇧', 'LBP', 955.92, 0, [
    walletMethod('whish', 'Whish Money', 'Whish Money mobile number', '+961XXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('IQ', 'Iraq', '🇮🇶', 'IQD', 16.131707, 0, [
    walletMethod('zaincash', 'Zain Cash', 'Zain Cash mobile number', '+9647XXXXXXXXX'),
    W_BANK_INTL,
  ]),
  payoutCountry('TR', 'Turkey', '🇹🇷', 'TRY', 0.554739, 2, [
    walletMethod('papara', 'Papara', 'Papara account number / mobile', 'Papara number or phone', 'text'),
    W_BANK_INTL,
  ]),
  payoutCountry('GE', 'Georgia', '🇬🇪', 'GEL', 0.027615, 2, [W_BANK_INTL]),
  payoutCountry('AM', 'Armenia', '🇦🇲', 'AMD', 3.813153, 2, [
    walletMethod('idram', 'Idram', 'Idram account / mobile', 'Idram ID or phone', 'text'),
    W_BANK_INTL,
  ]),
  payoutCountry('AZ', 'Azerbaijan', '🇦🇿', 'AZN', 0.01817, 2, [W_BANK_INTL]),
  payoutCountry('IL', 'Israel', '🇮🇱', 'ILS', 0.036054, 2, [
    walletMethod('bit', 'Bit', 'Bit mobile number', '05X-XXXXXXX'),
    W_BANK_INTL,
  ]),
];
const WITHDRAW_CONFIG_DEFAULT = {
  baseCurrency: 'INR',
  symbol: '₹',
  ...WITHDRAW_DEFAULTS,
  countries: DEFAULT_WITHDRAW_COUNTRIES,
};
// Attach a normalized fee to every method and always return fresh country /
// method objects so the shared W_* constants and defaults are never mutated.
function normalizeWithdrawCountries(list) {
  const rows = Array.isArray(list) ? list : [];
  return rows.map((country) => {
    if (!country || typeof country !== 'object' || Array.isArray(country)) return country;
    const methods = Array.isArray(country.methods) ? country.methods : [];
    return {
      ...country,
      methods: methods.map((m) => {
        if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
        return { ...m, fee: normalizeWithdrawFee(m.fee) };
      }),
    };
  });
}
function normalizeWithdrawConfig(doc) {
  const c = doc && typeof doc === 'object' ? doc : {};
  const base = WITHDRAW_CONFIG_DEFAULT;
  const diamondsPerRupee = Number(c.diamondsPerRupee) > 0 ? Number(c.diamondsPerRupee) : base.diamondsPerRupee;
  let minDiamonds = Number(c.minDiamonds) > 0 ? Math.trunc(Number(c.minDiamonds)) : base.minDiamonds;
  let maxDiamonds = Number(c.maxDiamonds) > 0 ? Math.trunc(Number(c.maxDiamonds)) : base.maxDiamonds;
  if (maxDiamonds < minDiamonds) maxDiamonds = minDiamonds;
  const rawCountries = Array.isArray(c.countries) && c.countries.length ? c.countries : base.countries;
  const countries = normalizeWithdrawCountries(rawCountries);
  return { baseCurrency: 'INR', symbol: '₹', diamondsPerRupee, minDiamonds, maxDiamonds, countries };
}
async function loadWithdrawConfig() {
  try {
    const doc = await WithdrawConfig.findOne({ key: 'withdrawals' }).lean();
    if (doc && Array.isArray(doc.countries) && doc.countries.length) {
      return {
        config: normalizeWithdrawConfig(doc),
        source: 'db',
        updatedAt: doc.updatedAt || null,
        updatedBy: doc.updatedBy || '',
      };
    }
  } catch (_) {}
  return { config: normalizeWithdrawConfig(null), source: 'default', updatedAt: null, updatedBy: '' };
}
async function getWithdrawConfig() {
  return (await loadWithdrawConfig()).config;
}
function withdrawRules(cfg) {
  const c = cfg || WITHDRAW_CONFIG_DEFAULT;
  return {
    baseCurrency: c.baseCurrency || 'INR',
    currency: c.baseCurrency || 'INR',
    symbol: c.symbol || '₹',
    diamondsPerRupee: c.diamondsPerRupee,
    minDiamonds: c.minDiamonds,
    maxDiamonds: c.maxDiamonds,
    minInr: c.minDiamonds / c.diamondsPerRupee,
    maxInr: c.maxDiamonds / c.diamondsPerRupee,
    countries: normalizeWithdrawCountries(c.countries),
  };
}
function diamondsToInr(d, cfg) {
  const rate = (cfg && Number(cfg.diamondsPerRupee)) || WITHDRAW_DEFAULTS.diamondsPerRupee;
  return Math.round((Number(d) / rate) * 100) / 100;
}
function roundLocal(value, decimals) {
  const d = Math.max(0, Math.min(6, Number(decimals) || 0));
  const f = Math.pow(10, d);
  return Math.round((Number(value) || 0) * f) / f;
}
function withdrawalPublic(w) {
  return {
    id: w.withdrawalId,
    status: w.status || 'pending',
    diamonds: Number(w.diamonds) || 0,
    amountInr: Number(w.amountInr ?? w.amount ?? 0) || 0,
    amountLocal: Number(w.amountLocal ?? w.amountInr ?? w.amount ?? 0) || 0,
    feeInr: Number(w.feeInr) || 0,
    netInr: Number(w.netInr ?? w.amountInr ?? w.amount ?? 0) || 0,
    feeType: ['none', 'percent', 'flat'].includes(w.feeType) ? w.feeType : 'none',
    feeValue: Number(w.feeValue) || 0,
    currency: w.currency || 'INR',
    country: w.country || 'IN',
    countryName: w.countryName || 'India',
    flag: w.flag || '🇮🇳',
    rate: Number(w.rate) || 1,
    decimals: Number.isFinite(Number(w.decimals)) ? Number(w.decimals) : 2,
    method: w.method || '',
    methodType: w.methodType || '',
    methodKind: w.methodKind || '',
    accountMasked: w.accountMasked || '',
    createdAt: w.createdAt || null,
    handledAt: w.handledAt || null,
    refunded: w.refunded === true,
  };
}
function maskTail(value) {
  const s = String(value || '').replace(/[^a-zA-Z0-9]/g, '');
  if (!s) return '••••';
  return '••••' + s.slice(-4);
}
function validateWithdrawAccount(cfg, countryCode, methodType, account) {
  const code = String(countryCode || '').trim().toUpperCase();
  const list = cfg && Array.isArray(cfg.countries) && cfg.countries.length
    ? cfg.countries
    : WITHDRAW_CONFIG_DEFAULT.countries;
  const c = list.find((x) => x.code === code);
  if (!c) throw httpError(400, 'unsupported payout country');
  const m = c.methods.find((x) => x.type === String(methodType || '').trim().toLowerCase());
  if (!m) throw httpError(400, 'unsupported payout method for this country');
  const a = account && typeof account === 'object' && !Array.isArray(account) ? account : {};
  const base = {
    country: c.code,
    countryName: c.name,
    flag: c.flag,
    currency: c.currency,
    rate: c.rate,
    decimals: c.decimals,
    methodType: m.type,
    method: m.label,
    methodKind: m.kind,
    fee: normalizeWithdrawFee(m.fee),
  };
  if (m.kind === 'upi') {
    const upiId = String(a.upiId || '').trim();
    if (!/^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/.test(upiId)) throw httpError(400, 'valid UPI ID required');
    return { ...base, account: { upiId }, accountMasked: upiId.replace(/^(.).*(@.*)$/, '$1***$2') };
  }
  if (m.kind === 'wallet') {
    const walletId = String(a.walletId || '').trim();
    if (m.mode === 'phone') {
      const digits = walletId.replace(/[^\d]/g, '');
      if (!/^\d{7,15}$/.test(digits)) throw httpError(400, 'valid mobile number required');
      return { ...base, account: { walletId }, accountMasked: maskTail(digits) };
    }
    if (m.mode === 'digits') {
      const digits = walletId.replace(/[^\d]/g, '');
      if (!/^\d{10,20}$/.test(digits)) throw httpError(400, 'valid wallet ID required');
      return { ...base, account: { walletId }, accountMasked: maskTail(digits) };
    }
    if (!/^[a-zA-Z0-9._@+\- ]{4,64}$/.test(walletId)) throw httpError(400, 'valid wallet ID required');
    return { ...base, account: { walletId }, accountMasked: maskTail(walletId) };
  }
  if (m.kind === 'bank_in') {
    const holderName = String(a.holderName || '').trim().replace(/\s+/g, ' ');
    const accountNumber = String(a.accountNumber || '').replace(/\s+/g, '');
    const ifsc = String(a.ifsc || '').trim().toUpperCase();
    if (holderName.length < 2 || holderName.length > 60) throw httpError(400, 'account holder name required');
    if (!/^\d{9,18}$/.test(accountNumber)) throw httpError(400, 'valid account number required');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw httpError(400, 'valid IFSC required');
    return {
      ...base,
      account: { holderName, accountNumber, ifsc },
      accountMasked: `••••${accountNumber.slice(-4)} · ${ifsc}`,
    };
  }
  // Generic international bank transfer (IBAN / local account + optional SWIFT).
  const holderName = String(a.holderName || '').trim().replace(/\s+/g, ' ');
  const bankName = String(a.bankName || '').trim().replace(/\s+/g, ' ');
  const accountNumber = String(a.accountNumber || '').replace(/[\s-]/g, '').toUpperCase();
  const swift = String(a.swift || '').trim().toUpperCase().replace(/\s+/g, '');
  if (holderName.length < 2 || holderName.length > 60) throw httpError(400, 'account holder name required');
  if (bankName.length > 60) throw httpError(400, 'bank name too long');
  if (!/^[A-Z0-9]{6,34}$/.test(accountNumber)) throw httpError(400, 'valid account number / IBAN required');
  if (swift && !/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(swift)) throw httpError(400, 'valid SWIFT / BIC required');
  return {
    ...base,
    account: { holderName, bankName, accountNumber, swift },
    accountMasked: `••••${accountNumber.slice(-4)}${swift ? ` · ${swift}` : ''}`,
  };
}
function newWithdrawalId() {
  return `WD${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}
app.get('/api/me/withdrawals', requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = req.user.uid;
    const cfg = await getWithdrawConfig();
    const [user, rows] = await Promise.all([
      User.findOne({ uid }).lean(),
      Withdrawal.find({ uid }).sort({ createdAt: -1 }).limit(50).lean(),
    ]);
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    let pendingDiamonds = 0;
    let paidDiamonds = 0;
    for (const w of rows) {
      const d = Number(w.diamonds) || 0;
      if ((w.status || 'pending') === 'pending') pendingDiamonds += d;
      else if (w.status === 'paid') paidDiamonds += d;
    }
    const withdrawableDiamonds = Number(user.diamonds) || 0;
    res.json({
      ok: true,
      rules: withdrawRules(cfg),
      summary: {
        withdrawableDiamonds,
        withdrawableInr: diamondsToInr(withdrawableDiamonds, cfg),
        pendingDiamonds,
        pendingInr: diamondsToInr(pendingDiamonds, cfg),
        paidDiamonds,
        paidOutInr: diamondsToInr(paidDiamonds, cfg),
      },
      withdrawals: rows.map(withdrawalPublic),
    });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/me/withdrawals', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = req.user.uid;
    const cfg = await getWithdrawConfig();
    const b = req.body || {};
    const diamonds = Number(b.diamonds);
    if (!Number.isSafeInteger(diamonds) || diamonds <= 0) {
      return res.status(400).json({ ok: false, error: 'diamonds must be a positive integer' });
    }
    if (diamonds < cfg.minDiamonds) {
      return res.status(400).json({ ok: false, error: `minimum withdrawal is ${cfg.minDiamonds} diamonds` });
    }
    if (diamonds > cfg.maxDiamonds) {
      return res.status(400).json({ ok: false, error: `maximum per request is ${cfg.maxDiamonds} diamonds` });
    }
    const idem = String(b.idempotencyKey || '').trim();
    if (!idem) return res.status(400).json({ ok: false, error: 'idempotencyKey is required' });
    const idemKey = `${idem}:withdraw`;
    // Backward compatible with the first release (no country, method "bank" =
    // India bank). New clients send country + country-specific method type.
    const countryCode = String(b.country || 'IN').trim().toUpperCase();
    let methodType = String(b.method || '').trim().toLowerCase();
    if (countryCode === 'IN' && methodType === 'bank') methodType = 'bank_in';
    const payout = validateWithdrawAccount(cfg, countryCode, methodType, b.account);
    const amountInr = diamondsToInr(diamonds, cfg);
    // Fee is deducted from the gross INR payout (never extra Diamonds).
    const feeCalc = computeWithdrawFee(amountInr, payout.fee);
    const feeInr = feeCalc.feeInr;
    const netInr = feeCalc.netInr;
    const amountLocal = roundLocal(netInr * payout.rate, payout.decimals);

    const prev = await Transaction.findOne({ idempotencyKey: idemKey }).lean();
    if (prev) {
      const [cur, wd] = await Promise.all([
        User.findOne({ uid }).lean(),
        Withdrawal.findOne({ idempotencyKey: idemKey }).lean(),
      ]);
      return res.json({
        ok: true,
        duplicate: true,
        withdrawal: wd ? withdrawalPublic(wd) : null,
        wallet: topupWalletSnapshot(cur),
        rules: withdrawRules(cfg),
      });
    }
    if (netInr <= 0) {
      return res.status(400).json({ ok: false, error: 'payout amount is zero after fee' });
    }

    let out;
    try {
      out = await runTx(async (session) => {
        const u = await User.findOne({ uid }).session(session);
        if (!u) throw httpError(404, 'user not found');
        const balance = Number(u.diamonds) || 0;
        if (balance < diamonds) throw httpError(400, 'insufficient diamonds');
        const now = new Date();
        const withdrawalId = newWithdrawalId();
        u.diamonds = balance - diamonds;
        await u.save({ session });
        const [wd] = await Withdrawal.create(
          [
            {
              withdrawalId,
              uid,
              status: 'pending',
              diamonds,
              amount: amountLocal,
              amountLocal,
              amountInr,
              feeInr,
              netInr,
              feeType: feeCalc.type,
              feeValue: feeCalc.value,
              feeMin: feeCalc.minFee,
              feeMax: feeCalc.maxFee,
              currency: payout.currency,
              country: payout.country,
              countryName: payout.countryName,
              flag: payout.flag,
              rate: payout.rate,
              decimals: payout.decimals,
              method: payout.method,
              methodType: payout.methodType,
              methodKind: payout.methodKind,
              account: payout.account,
              accountMasked: payout.accountMasked,
              name: u.name || '',
              phone: u.phone || '',
              holdApplied: true,
              refunded: false,
              idempotencyKey: idemKey,
              createdAt: now,
              updatedAt: now,
            },
          ],
          { session, ordered: true }
        );
        const [tx] = await Transaction.create(
          [
            {
              uid,
              type: 'withdraw_request',
              currency: 'diamonds',
              amount: -diamonds,
              balanceAfter: u.diamonds,
              idempotencyKey: idemKey,
              meta: {
                withdrawalId,
                diamonds,
                amountInr,
                feeInr,
                netInr,
                amountLocal,
                currency: payout.currency,
                country: payout.country,
                method: payout.methodType,
              },
            },
          ],
          { session, ordered: true }
        );
        return { withdrawal: wd, transaction: tx, wallet: topupWalletSnapshot(u) };
      });
    } catch (e) {
      if (e && e.code === 11000) {
        const [previous, cur, wd] = await Promise.all([
          Transaction.findOne({ idempotencyKey: idemKey }).lean(),
          User.findOne({ uid }).lean(),
          Withdrawal.findOne({ idempotencyKey: idemKey }).lean(),
        ]);
        return res.json({
          ok: true,
          duplicate: true,
          withdrawal: wd ? withdrawalPublic(wd) : null,
          transaction: previous,
          wallet: topupWalletSnapshot(cur),
          rules: withdrawRules(cfg),
        });
      }
      throw e;
    }
    res.json({
      ok: true,
      withdrawal: withdrawalPublic(out.withdrawal),
      transaction: out.transaction,
      wallet: out.wallet,
      rules: withdrawRules(cfg),
    });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ADMIN — withdrawal config (countries, local rates, methods, limits)
// ---------------------------------------------------------------------------
// Admin input is strict: an invalid fee rejects the whole config with 400
// (whereas normalizeWithdrawFee() is lenient and falls back to free on read).
function sanitizeWithdrawFeeInput(raw, where) {
  const free = { type: 'none', value: 0, minFee: 0, maxFee: 0 };
  if (raw === undefined || raw === null) return free;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, `${where}: fee must be an object`);
  const rawType = raw.type === undefined || raw.type === null ? '' : String(raw.type).trim().toLowerCase();
  if (!rawType || rawType === 'none') return free;
  if (rawType !== 'percent' && rawType !== 'flat') {
    throw httpError(400, `${where}: fee.type must be none, percent or flat`);
  }
  const read = (v, label, max) => {
    if (v === undefined || v === null || v === '') return 0;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > max) {
      throw httpError(400, `${where}: fee.${label} must be a number between 0 and ${max}`);
    }
    return n;
  };
  const value = read(raw.value, 'value', rawType === 'percent' ? 99.99 : 1000000);
  const minFee = read(raw.minFee, 'minFee', 1000000);
  const maxFee = read(raw.maxFee, 'maxFee', 1000000);
  if (minFee > 0 && maxFee > 0 && maxFee < minFee) {
    throw httpError(400, `${where}: fee.maxFee must be greater than or equal to fee.minFee`);
  }
  return { type: rawType, value, minFee, maxFee };
}
function sanitizeWithdrawConfigInput(body) {
  const b = body && typeof body === 'object' ? body : {};
  const diamondsPerRupee = Number(b.diamondsPerRupee);
  const minDiamonds = Number(b.minDiamonds);
  const maxDiamonds = Number(b.maxDiamonds);
  if (!Number.isSafeInteger(diamondsPerRupee) || diamondsPerRupee <= 0 || diamondsPerRupee > 1000000) {
    throw httpError(400, 'diamondsPerRupee must be a positive integer');
  }
  if (!Number.isSafeInteger(minDiamonds) || minDiamonds <= 0) throw httpError(400, 'minDiamonds must be a positive integer');
  if (!Number.isSafeInteger(maxDiamonds) || maxDiamonds < minDiamonds) throw httpError(400, 'maxDiamonds must be an integer >= minDiamonds');
  if (maxDiamonds > 1000000000) throw httpError(400, 'maxDiamonds is too large');
  const rows = Array.isArray(b.countries) ? b.countries : [];
  if (!rows.length) throw httpError(400, 'at least one country is required');
  if (rows.length > 200) throw httpError(400, 'too many countries (max 200)');
  const seenCodes = new Set();
  const out = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, 'invalid country row');
    const code = String(raw.code || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) throw httpError(400, `country code must be 2 letters: ${code || '(empty)'}`);
    if (seenCodes.has(code)) throw httpError(400, `duplicate country code: ${code}`);
    seenCodes.add(code);
    const name = String(raw.name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (name.length < 2) throw httpError(400, `country ${code}: name required`);
    const flag = String(raw.flag || '').trim().slice(0, 8) || '🏳️';
    const currency = String(raw.currency || '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw httpError(400, `country ${code}: currency must be 3 letters`);
    const rate = Number(raw.rate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1000000) throw httpError(400, `country ${code}: rate must be > 0`);
    const decRaw = Number(raw.decimals);
    const decimals = Number.isInteger(decRaw) ? Math.max(0, Math.min(4, decRaw)) : 2;
    const rawMethods = Array.isArray(raw.methods) ? raw.methods : [];
    if (!rawMethods.length) throw httpError(400, `country ${code}: at least one payout method required`);
    if (rawMethods.length > 12) throw httpError(400, `country ${code}: too many methods (max 12)`);
    const seenTypes = new Set();
    const methods = [];
    for (const rm of rawMethods) {
      if (!rm || typeof rm !== 'object' || Array.isArray(rm)) throw httpError(400, `country ${code}: invalid method row`);
      const type = String(rm.type || '').trim().toLowerCase();
      if (!/^[a-z0-9_]{2,30}$/.test(type)) throw httpError(400, `country ${code}: method type must be 2-30 lowercase letters, digits or _`);
      if (seenTypes.has(type)) throw httpError(400, `country ${code}: duplicate method type ${type}`);
      seenTypes.add(type);
      const label = String(rm.label || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      if (label.length < 2) throw httpError(400, `country ${code}/${type}: label required`);
      const kind = String(rm.kind || '').trim().toLowerCase();
      if (!['upi', 'wallet', 'bank_in', 'bank_intl'].includes(kind)) {
        throw httpError(400, `country ${code}/${type}: kind must be upi, wallet, bank_in or bank_intl`);
      }
      const method = { type, label, kind };
      if (kind === 'wallet') {
        const field = String(rm.field || '').trim().slice(0, 60);
        if (field.length < 2) throw httpError(400, `country ${code}/${type}: wallet field label required`);
        method.field = field;
        method.hint = String(rm.hint || '').trim().slice(0, 40);
        method.mode = ['phone', 'digits', 'text'].includes(String(rm.mode || '')) ? String(rm.mode) : 'phone';
      }
      method.fee = sanitizeWithdrawFeeInput(rm.fee, `country ${code}/${type}`);
      methods.push(method);
    }
    out.push({ code, name, flag, currency, rate, decimals, methods });
  }
  return { baseCurrency: 'INR', symbol: '₹', diamondsPerRupee, minDiamonds, maxDiamonds, countries: out };
}
app.get('/api/admin/withdraw-config', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const out = await loadWithdrawConfig();
    res.json({ ok: true, config: out.config, source: out.source, updatedAt: out.updatedAt, updatedBy: out.updatedBy });
  } catch (err) {
    respondError(res, err);
  }
});
app.put('/api/admin/withdraw-config', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const cfg = sanitizeWithdrawConfigInput(req.body);
    const updatedBy = (req.user && req.user.uid) || 'admin_key';
    const now = new Date();
    await WithdrawConfig.findOneAndUpdate(
      { key: 'withdrawals' },
      { $set: { key: 'withdrawals', ...cfg, updatedAt: now, updatedBy } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ ok: true, config: cfg, source: 'db', updatedAt: now.toISOString(), updatedBy });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/admin/withdraw-config/reset', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const updatedBy = (req.user && req.user.uid) || 'admin_key';
    const now = new Date();
    const cfg = normalizeWithdrawConfig(WITHDRAW_CONFIG_DEFAULT);
    await WithdrawConfig.findOneAndUpdate(
      { key: 'withdrawals' },
      { $set: { key: 'withdrawals', ...cfg, updatedAt: now, updatedBy } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ ok: true, config: cfg, source: 'default', updatedAt: now.toISOString(), updatedBy });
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

// ---------------------------------------------------------------------------
// Gift rank counters + room economy/rewards (server-authoritative)
// ---------------------------------------------------------------------------
const RANK_CATS = ['wealth', 'charm', 'host', 'rising'];
const RANK_PERIODS = ['today', 'week', 'month', 'all'];
const ROOM_DEFAULT_LEVELS = [1, 5, 6, 11, 21, 31, 41, 50];
const ROOM_DEFAULT_EXP = { 1: 0, 5: 1000, 6: 2000, 11: 6000, 21: 15000, 31: 30000, 41: 60000, 50: 120000 };
const ROOM_REWARD_LABELS = { avatar: 'avatar frame', chat: 'chat frame', theme: 'room theme', entry: 'enter effect', profile: 'profile card', diamond: 'diamonds' };
let roomLevelConfigCache = { at: 0, value: null };

function utcDayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}
function utcMonthKey(d = new Date()) {
  return d.toISOString().slice(0, 7);
}
function utcWeekKey(d = new Date()) {
  // Matches Flutter RankService.weekKey(): UTC ISO-week-like year-Www (week 1 starts Jan 1).
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const first = new Date(Date.UTC(x.getUTCFullYear(), 0, 1));
  const days = Math.floor((x.getTime() - first.getTime()) / 86400000);
  const wd = first.getUTCDay() === 0 ? 7 : first.getUTCDay();
  const week = Math.floor((days + wd - 1) / 7) + 1;
  return `${x.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
function roomRewardLabel(icon) {
  return ROOM_REWARD_LABELS[icon] || icon;
}
function parseRoomLevelConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const expIn = src.exp || src.roomLevelExp || {};
  const diaIn = src.diamonds || src.roomLevelDiamonds || {};
  const privIn = src.privs || src.roomLevelPrivs || {};
  const exp = { ...ROOM_DEFAULT_EXP };
  const levels = new Set(ROOM_DEFAULT_LEVELS);
  for (const [k, v] of Object.entries(expIn)) {
    const lv = parseInt(k, 10);
    if (Number.isFinite(lv) && lv > 0) {
      exp[lv] = Number(v) || 0;
      levels.add(lv);
    }
  }
  const diamonds = {};
  for (const [k, v] of Object.entries(diaIn)) {
    const lv = parseInt(k, 10);
    if (Number.isFinite(lv) && lv > 0) diamonds[lv] = Number(v) || 0;
  }
  const privs = {};
  for (const [k, v] of Object.entries(privIn)) {
    const lv = parseInt(k, 10);
    if (!Number.isFinite(lv) || !Array.isArray(v)) continue;
    const icons = [];
    for (const e of v) {
      if (typeof e === 'string' && e) icons.push(e);
      else if (e && typeof e === 'object' && e.icon) icons.push(String(e.icon));
    }
    if (icons.length) privs[lv] = icons;
  }
  return { exp, diamonds, privs, levels: Array.from(levels).sort((a, b) => a - b) };
}
async function getRoomLevelConfig() {
  if (roomLevelConfigCache.value && Date.now() - roomLevelConfigCache.at < 30000) return roomLevelConfigCache.value;
  let raw = {};
  try {
    const doc = await Setting.findOne({ key: 'room_levels' }).lean();
    if (doc && doc.value && typeof doc.value === 'object') raw = doc.value;
  } catch (_) {}
  const cfg = parseRoomLevelConfig(raw);
  roomLevelConfigCache = { at: Date.now(), value: cfg };
  return cfg;
}
function roomLevelFor(coins, cfg) {
  let lv = 1;
  for (const l of cfg.levels) {
    if (coins >= (Number(cfg.exp[l]) || 0)) lv = l;
  }
  return lv;
}
function previewUserFields(u, includeGiftSent = false) {
  const o = u && typeof u.toObject === 'function' ? u.toObject() : (u || {});
  const fields = {};
  for (const c of RANK_CATS) for (const p of RANK_PERIODS) fields[`${c}_${p}`] = Number(o[`${c}_${p}`]) || 0;
  fields.rankDayKey = String(o.rankDayKey || '');
  fields.rankWeekKey = String(o.rankWeekKey || '');
  fields.rankMonthKey = String(o.rankMonthKey || '');
  if (includeGiftSent) {
    fields.giftSent = Number(o.giftSent) || 0;
    for (const p of ['Today', 'Week', 'Month']) {
      fields[`giftSent${p}`] = Number(o[`giftSent${p}`]) || 0;
      fields[`giftSent${p}Key`] = String(o[`giftSent${p}Key`] || '');
    }
  }
  return fields;
}
// Applies lazy period resets + increments and returns the complete server snapshot.
function applyUserCounters(u, opts = {}) {
  const { rankCats = [], amount = 0, giftSentAdd = 0, includeGiftSent = false, now = new Date() } = opts;
  const o = typeof u.toObject === 'function' ? u.toObject() : (u || {});
  const day = utcDayKey(now);
  const week = utcWeekKey(now);
  const month = utcMonthKey(now);
  const dayFresh = String(o.rankDayKey || '') !== day;
  const weekFresh = String(o.rankWeekKey || '') !== week;
  const monthFresh = String(o.rankMonthKey || '') !== month;
  const fields = {};
  for (const c of RANK_CATS) {
    for (const p of RANK_PERIODS) {
      let val = Number(o[`${c}_${p}`]) || 0;
      if (p === 'today' && dayFresh) val = 0;
      if (p === 'week' && weekFresh) val = 0;
      if (p === 'month' && monthFresh) val = 0;
      if (rankCats.includes(c)) val += amount;
      fields[`${c}_${p}`] = val;
    }
  }
  fields.rankDayKey = day;
  fields.rankWeekKey = week;
  fields.rankMonthKey = month;
  if (includeGiftSent || giftSentAdd > 0) {
    let gToday = String(o.giftSentTodayKey || '') === day ? Number(o.giftSentToday) || 0 : 0;
    let gWeek = String(o.giftSentWeekKey || '') === week ? Number(o.giftSentWeek) || 0 : 0;
    let gMonth = String(o.giftSentMonthKey || '') === month ? Number(o.giftSentMonth) || 0 : 0;
    gToday += giftSentAdd;
    gWeek += giftSentAdd;
    gMonth += giftSentAdd;
    fields.giftSent = (Number(o.giftSent) || 0) + giftSentAdd;
    fields.giftSentToday = gToday;
    fields.giftSentTodayKey = day;
    fields.giftSentWeek = gWeek;
    fields.giftSentWeekKey = week;
    fields.giftSentMonth = gMonth;
    fields.giftSentMonthKey = month;
  }
  u.set(fields);
  return fields;
}
function roomStateMirror(room) {
  const o = room && typeof room.toObject === 'function' ? room.toObject() : (room || {});
  return {
    roomId: String(o.roomId || ''),
    hostUid: String(o.hostUid || ''),
    giftCoins: Number(o.giftCoins) || 0,
    giftCount: Number(o.giftCount) || 0,
    grantedLevel: Number(o.grantedLevel) || 1,
    room_today: Number(o.room_today) || 0,
    room_week: Number(o.room_week) || 0,
    room_month: Number(o.room_month) || 0,
    room_all: Number(o.room_all) || 0,
    roomGiftDayKey: String(o.roomGiftDayKey || ''),
    roomGiftWeekKey: String(o.roomGiftWeekKey || ''),
    roomGiftMonthKey: String(o.roomGiftMonthKey || ''),
    listeners: Number(o.listeners) || 0,
    today_diamonds: Number(o.todayDiamonds) || 0,
    weekly_stats: {
      valid_target_diamonds: Number(o.weeklyValidTargetDiamonds) || 0,
      seat_diamonds: (o.weeklySeatDiamonds && typeof o.weeklySeatDiamonds === 'object') ? { ...o.weeklySeatDiamonds } : {},
    },
  };
}
function buildGiftRank({ sender, receiver, hostUser, fromUid, toUid, hostUid, room }) {
  const users = [];
  if (sender) users.push({ uid: fromUid, fields: previewUserFields(sender, true) });
  if (receiver) users.push({ uid: toUid, fields: previewUserFields(receiver, false) });
  if (hostUid && hostUid !== fromUid && hostUid !== toUid && hostUser) {
    users.push({ uid: hostUid, fields: previewUserFields(hostUser, false) });
  }
  return { users, room: room ? roomStateMirror(room) : null };
}
// Updates RoomState and (on a level-up) awards the room owner. Returns roomBonus metadata.
function applyRoomGift(room, { hostUser, hostUid, total, quantity, now, cfg, seatKey = '' }) {
  const o = typeof room.toObject === 'function' ? room.toObject() : (room || {});
  const day = utcDayKey(now);
  const week = utcWeekKey(now);
  const month = utcMonthKey(now);
  const dayFresh = String(o.roomGiftDayKey || '') !== day;
  const weekFresh = String(o.roomGiftWeekKey || '') !== week;
  const monthFresh = String(o.roomGiftMonthKey || '') !== month;
  const fields = {
    hostUid: hostUid || String(o.hostUid || ''),
    giftCoins: (Number(o.giftCoins) || 0) + total,
    giftCount: (Number(o.giftCount) || 0) + quantity,
    room_today: (dayFresh ? 0 : Number(o.room_today) || 0) + total,
    room_week: (weekFresh ? 0 : Number(o.room_week) || 0) + total,
    room_month: (monthFresh ? 0 : Number(o.room_month) || 0) + total,
    room_all: (Number(o.room_all) || 0) + total,
    roomGiftDayKey: day,
    roomGiftWeekKey: week,
    roomGiftMonthKey: month,
    todayDiamonds: (Number(o.todayDiamonds) || 0) + total,
    weeklyValidTargetDiamonds: (Number(o.weeklyValidTargetDiamonds) || 0) + total,
    updatedAt: now,
  };
  const seatMap = (o.weeklySeatDiamonds && typeof o.weeklySeatDiamonds === 'object') ? { ...o.weeklySeatDiamonds } : {};
  if (seatKey) seatMap[seatKey] = (Number(seatMap[seatKey]) || 0) + total;
  fields.weeklySeatDiamonds = seatMap;
  const oldGranted = Number(o.grantedLevel) || 1;
  let grantedLevel = oldGranted;
  let bonus = null;
  if (hostUser) {
    const newLevel = roomLevelFor(fields.giftCoins, cfg);
    if (newLevel > oldGranted) {
      const crossed = cfg.levels.filter((l) => l > oldGranted && l <= newLevel);
      let diamonds = 0;
      const unlockKeys = [];
      const labels = [];
      for (const l of crossed) {
        const d = Number(cfg.diamonds[l]) || 0;
        if (d > 0) {
          diamonds += d;
          labels.push(`${d}💎`);
        }
        for (const icon of (cfg.privs[l] || [])) {
          if (icon === 'admin' || icon === 'users' || icon === 'diamond') continue;
          const key = `lv${l}_${icon}`;
          if (!unlockKeys.includes(key)) {
            unlockKeys.push(key);
            labels.push(roomRewardLabel(icon));
          }
        }
      }
      grantedLevel = newLevel;
      if (diamonds > 0) hostUser.diamonds = (Number(hostUser.diamonds) || 0) + diamonds;
      if (unlockKeys.length) {
        const prev = Array.isArray(hostUser.roomRewards) ? hostUser.roomRewards.map(String) : [];
        hostUser.set({ roomRewards: Array.from(new Set([...prev, ...unlockKeys])) });
      }
      if (diamonds > 0 || unlockKeys.length) hostUser.updatedAt = now;
      bonus = {
        roomId: String(o.roomId || room.roomId || ''),
        hostUid: hostUid || '',
        previousLevel: oldGranted,
        newLevel,
        grantedLevel,
        giftCoins: fields.giftCoins,
        diamondsAwarded: diamonds,
        unlockedRewards: unlockKeys,
        labels,
      };
    }
  }
  fields.grantedLevel = grantedLevel;
  room.set(fields);
  return bonus;
}

app.post('/api/gifts/send', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const fromUid = req.user.uid; // always the verified Firebase user
    const toUid = String(b.toUid || '').trim();
    const currency = String(b.currency || 'coins');
    const quantity = b.quantity === undefined ? 1 : Number(b.quantity);
    const idem = String(b.idempotencyKey || '').trim();
    const hostUid = String(b.hostUid || '').trim();
    const roomId = String(b.roomId || '').trim();
    const seatKey = String(b.seatKey || '').trim();

    if (!toUid) return res.status(400).json({ ok: false, error: 'toUid is required' });
    if (fromUid === toUid) return res.status(400).json({ ok: false, error: 'cannot gift yourself' });
    if (!CURRENCIES.includes(currency)) return res.status(400).json({ ok: false, error: 'invalid currency' });
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999) return res.status(400).json({ ok: false, error: 'quantity must be 1..999' });
    if (roomId && (roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId))) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    if (seatKey && !/^[A-Za-z0-9_-]{1,20}$/.test(seatKey)) return res.status(400).json({ ok: false, error: 'invalid seatKey' });
    // Room gifts credit the receiver's coins (legacy room watcher did this
    // client-side). New clients can opt out with creditReceiver:false.
    const creditReceiver = b.creditReceiver !== false;

    const duplicateResponse = async (prev) => {
      const sender = await User.findOne({ uid: fromUid }).lean();
      const receiver = await User.findOne({ uid: toUid }).lean();
      let hostUser = null;
      if (hostUid) hostUser = hostUid === toUid ? receiver : hostUid === fromUid ? sender : await User.findOne({ uid: hostUid }).lean();
      const hostBonus = hostUid ? hostBonusSnapshot(hostUid, hostUser) : null;
      const room = roomId ? await RoomState.findOne({ roomId }).lean() : null;
      const rank = buildGiftRank({ sender, receiver, hostUser, fromUid, toUid, hostUid, room });
      return res.json({
        ok: true,
        duplicate: true,
        transaction: prev,
        wallet: sender ? { [currency]: sender[currency] || 0, wealthExp: sender.wealthExp || 0, wealthLevel: sender.wealthLevel || 0, giftSent: sender.giftSent || 0 } : null,
        receiver: receiver ? { coins: receiver.coins || 0, charmExp: receiver.charmExp || 0, charmLevel: receiver.charmLevel || 0, giftReceived: receiver.giftReceived || 0, hostScore: receiver.hostScore || 0 } : null,
        hostBonus,
        rank,
        roomBonus: null,
      });
    };

    if (idem) {
      const prev = await Transaction.findOne({ idempotencyKey: `${idem}:send` }).lean();
      if (prev) return duplicateResponse(prev);
    }

    // Gifts are priced by the server-side catalogue — never trust client price/name.
    const reqGiftId = String(b.giftId || '').trim();
    const reqGiftName = String(b.giftName || '').trim();
    let giftDoc = null;
    if (reqGiftId) giftDoc = await Gift.findOne({ giftId: reqGiftId }).lean();
    if (!giftDoc && reqGiftName) giftDoc = await Gift.findOne({ name: reqGiftName }).lean();
    if (!giftDoc && reqGiftId) giftDoc = await Gift.findOne({ name: reqGiftId }).lean();
    if (!giftDoc) return res.status(400).json({ ok: false, error: 'unknown gift' });
    if (giftDoc.active === false) return res.status(400).json({ ok: false, error: 'gift is not active' });
    const price = Math.trunc(Number(giftDoc.price) || 0);
    if (!Number.isSafeInteger(price) || price <= 0) return res.status(400).json({ ok: false, error: 'gift price not configured' });
    const total = price * quantity;
    if (!Number.isSafeInteger(total) || total <= 0) return res.status(400).json({ ok: false, error: 'invalid total' });
    const giftDocId = String(giftDoc.giftId || reqGiftId || reqGiftName || '');
    const giftDisplayName = String(giftDoc.name || reqGiftName || 'Gift');
    const giftMinVip = Math.trunc(Number(giftDoc.minVipLevel) || 0);

    const wealthThresholds = await loadThresholds('wealth');
    const charmThresholds = await loadThresholds('charm');
    const roomCfg = await getRoomLevelConfig();
    let out;
    try {
      out = await runTx(async (session) => {
        const sender = await User.findOne({ uid: fromUid }).session(session);
        const receiver = await User.findOne({ uid: toUid }).session(session);
        if (!sender || !receiver) throw httpError(404, 'sender or receiver not found');
        if (giftMinVip > 0 && Number(sender.vipLevel || 0) < giftMinVip) throw httpError(403, `VIP ${giftMinVip}+ required for this gift`);
        if ((sender[currency] || 0) < total) throw httpError(400, 'insufficient ' + currency);

        const now = new Date();
        sender[currency] = (sender[currency] || 0) - total;
        const newWealthExp = (Number(sender.wealthExp) || 0) + total;
        sender.wealthExp = newWealthExp;
        sender.wealthLevel = levelFromExp(newWealthExp, wealthThresholds);

        const newCharmExp = (Number(receiver.charmExp) || 0) + total;
        receiver.charmExp = newCharmExp;
        receiver.charmLevel = levelFromExp(newCharmExp, charmThresholds);
        receiver.giftReceived = (Number(receiver.giftReceived) || 0) + total;
        receiver.hostScore = (Number(receiver.hostScore) || 0) + total;
        const newReceiverCoins = (Number(receiver.coins) || 0) + (creditReceiver ? total : 0);
        if (creditReceiver) {
          receiver.coins = newReceiverCoins;
          receiver.updatedAt = now;
        }

        // Room owner (may be sender, receiver, or a third user).
        let hostUser = null;
        if (hostUid) {
          if (hostUid === toUid) hostUser = receiver;
          else if (hostUid === fromUid) hostUser = sender;
          else hostUser = await User.findOne({ uid: hostUid }).session(session);
        }

        // Server-authoritative gift rank counters + giftSent period counters.
        const rankUsers = [];
        rankUsers.push({
          uid: fromUid,
          fields: applyUserCounters(sender, { rankCats: ['wealth'], amount: total, giftSentAdd: total, includeGiftSent: true, now }),
        });
        const receiverCats = receiver.isHost ? ['charm', 'host', 'rising'] : ['charm'];
        rankUsers.push({
          uid: toUid,
          fields: applyUserCounters(receiver, { rankCats: receiverCats, amount: total, now }),
        });
        if (hostUid && hostUid !== fromUid && hostUid !== toUid && hostUser) {
          rankUsers.push({
            uid: hostUid,
            fields: applyUserCounters(hostUser, { rankCats: ['host', 'rising'], amount: total, now }),
          });
        }

        let hostBonus = null;
        if (hostUser) hostBonus = applyHostBonus(hostUser, total, istDayKey(now));

        // Room economy + owner level rewards.
        let rankRoom = null;
        let roomBonus = null;
        if (roomId) {
          let room = await RoomState.findOne({ roomId }).session(session);
          if (!room) {
            room = new RoomState({
              roomId, hostUid: hostUid || '', giftCoins: 0, giftCount: 0, grantedLevel: 1,
              room_today: 0, room_week: 0, room_month: 0, room_all: 0,
              roomGiftDayKey: '', roomGiftWeekKey: '', roomGiftMonthKey: '',
            });
          }
          roomBonus = applyRoomGift(room, { hostUser, hostUid, total, quantity, now, cfg: roomCfg, seatKey });
          rankRoom = roomStateMirror(room);
          await room.save({ session });
        }

        await sender.save({ session });
        if (receiver !== sender) await receiver.save({ session });
        if (hostUser && hostUser !== sender && hostUser !== receiver) await hostUser.save({ session });

        const txRows = [
          {
            uid: fromUid,
            type: 'gift_send',
            currency,
            amount: -total,
            balanceAfter: sender[currency],
            counterpartyUid: toUid,
            giftId: giftDocId,
            giftName: giftDisplayName,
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
            giftId: giftDocId,
            giftName: giftDisplayName,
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
            giftId: giftDocId,
            giftName: giftDisplayName,
            idempotencyKey: idem ? `${idem}:receive_coins` : undefined,
            meta: { quantity, price, giftCurrency: currency, source: 'gift' },
          });
        }
        if (roomBonus && roomBonus.diamondsAwarded > 0 && hostUser) {
          txRows.push({
            uid: hostUid,
            type: 'room_level_reward',
            currency: 'diamonds',
            amount: roomBonus.diamondsAwarded,
            balanceAfter: hostUser.diamonds || 0,
            counterpartyUid: fromUid,
            idempotencyKey: `room_level:${roomId}:${roomBonus.newLevel}:${hostUid}`,
            meta: {
              roomId, fromLevel: roomBonus.previousLevel, toLevel: roomBonus.newLevel,
              giftCoins: roomBonus.giftCoins, rewards: roomBonus.unlockedRewards,
            },
          });
        }
        const createdTx = await Transaction.create(txRows, { session, ordered: true });
        const txSend = createdTx.find((t) => t.type === 'gift_send') || null;
        const txRecv = createdTx.find((t) => t.type === 'gift_receive') || null;
        const txRecvCoins = createdTx.find((t) => t.type === 'gift_receive_coins') || null;
        const txRoomReward = createdTx.find((t) => t.type === 'room_level_reward') || null;
        return {
          fromUid,
          toUid,
          price,
          quantity,
          total,
          currency,
          transaction: txSend,
          receiverTransaction: txRecv,
          receiverCoinsTransaction: txRecvCoins,
          roomRewardTransaction: txRoomReward,
          creditReceiver,
          wallet: { [currency]: sender[currency], wealthExp: newWealthExp, wealthLevel: sender.wealthLevel, giftSent: sender.giftSent },
          receiver: { coins: newReceiverCoins, charmExp: newCharmExp, charmLevel: receiver.charmLevel, giftReceived: receiver.giftReceived, hostScore: receiver.hostScore },
          hostBonus,
          rank: { users: rankUsers, room: rankRoom },
          roomBonus,
        };
      });
    } catch (e) {
      if (e && e.code === 11000 && idem) {
        const prev = await Transaction.findOne({ idempotencyKey: `${idem}:send` }).lean();
        if (prev) return duplicateResponse(prev);
      }
      throw e;
    }
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// Lazy-reset/refresh the signed-in user's rank + gift-lock counters from Mongo.
// Client mirrors the returned fields into Firestore (read-cache only).
app.post('/api/rank/sync', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const u = await User.findOne({ uid: req.user.uid });
    if (!u) return res.status(404).json({ ok: false, error: 'user not found' });
    const fields = applyUserCounters(u, { rankCats: [], amount: 0, includeGiftSent: true, now: new Date() });
    await u.save();
    res.json({ ok: true, uid: req.user.uid, fields });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// MOMENTS — create, privacy, likes, comments, delete
// ---------------------------------------------------------------------------
app.post('/api/moments', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const photo = String(b.photo || '');
    if (!photo) return res.status(400).json({ ok: false, error: 'photo is required' });
    if (photo.length > 4000000) return res.status(400).json({ ok: false, error: 'photo too large' });
    const caption = String(b.caption || '').trim();
    if (caption.length > 2000) return res.status(400).json({ ok: false, error: 'caption too long' });
    const privacy = momentPrivacy(b.privacy);
    if (!privacy) return res.status(400).json({ ok: false, error: 'invalid privacy' });
    const user = await User.findOne({ uid: me }).lean();
    const now = new Date();
    const momentId = momentRandomId();
    const doc = new Moment({
      momentId,
      uid: me,
      displayId: String((user && user.displayId) || b.displayId || ''),
      name: String((user && user.name) || b.name || 'Guest'),
      avatar: String((user && (user.avatar || user.avatarUrl || user.photoUrl)) || b.avatar || ''),
      photo,
      caption,
      tags: momentNormalizeTags(caption, b.tags),
      privacy,
      likeCount: 0,
      likedBy: [],
      views: 1,
      createdAt: now,
      updatedAt: now,
    });
    await doc.save();
    const moment = momentPublic(doc);
    res.json({ ok: true, id: momentId, moment, fields: momentMirrorFields(moment) });
  } catch (err) {
    respondError(res, err);
  }
});

app.patch('/api/moments/:momentId', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const momentId = String(req.params.momentId || '').trim();
    if (!momentId || momentId.length > 200 || /[\x00-\x1f\x7f]/.test(momentId)) return res.status(400).json({ ok: false, error: 'invalid momentId' });
    const me = req.user.uid;
    const b = req.body || {};
    const privacy = momentPrivacy(b.privacy);
    if (!privacy) return res.status(400).json({ ok: false, error: 'invalid privacy' });
    const out = await runTx(async (session) => {
      const moment = await Moment.findOne({ momentId }).session(session);
      if (!moment) throw httpError(404, 'moment not found');
      if (String(moment.uid || '') !== me && !isAdminUid(me)) throw httpError(403, 'only the moment owner can change privacy');
      const now = new Date();
      moment.set({ privacy, updatedAt: now });
      await moment.save({ session });
      return { fields: { privacy, updatedAt: now.toISOString() } };
    });
    res.json({ ok: true, id: momentId, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/moments/:momentId/like', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const momentId = String(req.params.momentId || '').trim();
    if (!momentId || momentId.length > 200 || /[\x00-\x1f\x7f]/.test(momentId)) return res.status(400).json({ ok: false, error: 'invalid momentId' });
    const me = req.user.uid;
    const b = req.body || {};
    const out = await runTx(async (session) => {
      const moment = await Moment.findOne({ momentId }).session(session);
      if (!moment) throw httpError(404, 'moment not found');
      if (!momentCanView(moment, me)) throw httpError(403, 'moment is private');
      const likedBy = Array.isArray(moment.likedBy) ? moment.likedBy.map(String) : [];
      const has = likedBy.includes(me);
      const shouldLike = b.like === undefined ? !has : b.like === true || b.like === 'true';
      let next;
      if (shouldLike) next = has ? likedBy : [...likedBy, me];
      else next = likedBy.filter((x) => x !== me);
      const now = new Date();
      moment.set({ likedBy: next, likeCount: next.length, updatedAt: now });
      await moment.save({ session });
      return { liked: next.includes(me), fields: { likedBy: next, likeCount: next.length, updatedAt: now.toISOString() } };
    });
    res.json({ ok: true, id: momentId, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/moments/:momentId', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const momentId = String(req.params.momentId || '').trim();
    if (!momentId || momentId.length > 200 || /[\x00-\x1f\x7f]/.test(momentId)) return res.status(400).json({ ok: false, error: 'invalid momentId' });
    const me = req.user.uid;
    const out = await runTx(async (session) => {
      const moment = await Moment.findOne({ momentId }).session(session);
      if (!moment) throw httpError(404, 'moment not found');
      if (String(moment.uid || '') !== me && !isAdminUid(me)) throw httpError(403, 'only the moment owner can delete');
      const cdel = await MomentComment.deleteMany({ momentId }).session(session);
      await Moment.deleteOne({ momentId }).session(session);
      return { deleted: { moment: 1, comments: (cdel && cdel.deletedCount) || 0 } };
    });
    res.json({ ok: true, id: momentId, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/moments/:momentId/comments', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const momentId = String(req.params.momentId || '').trim();
    if (!momentId || momentId.length > 200 || /[\x00-\x1f\x7f]/.test(momentId)) return res.status(400).json({ ok: false, error: 'invalid momentId' });
    const me = req.user.uid;
    const b = req.body || {};
    const text = String(b.text || '').trim();
    if (!text || text.length > 1000) return res.status(400).json({ ok: false, error: 'text must be 1..1000 chars' });
    const out = await runTx(async (session) => {
      const moment = await Moment.findOne({ momentId }).session(session);
      if (!moment) throw httpError(404, 'moment not found');
      if (!momentCanView(moment, me)) throw httpError(403, 'moment is private');
      const user = await User.findOne({ uid: me }).session(session).lean();
      const now = new Date();
      const commentId = momentRandomId();
      const doc = new MomentComment({
        commentId,
        momentId,
        uid: me,
        name: String((user && user.name) || b.name || 'Guest'),
        avatar: String((user && (user.avatar || user.avatarUrl || user.photoUrl)) || b.avatar || ''),
        text,
        createdAt: now,
      });
      await doc.save({ session });
      return { commentId, comment: momentCommentPublic(doc) };
    });
    const fields = momentCommentMirrorFields(out.comment);
    res.json({ ok: true, id: out.commentId, comment: out.comment, fields });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/moments/:momentId/comments/:commentId', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const momentId = String(req.params.momentId || '').trim();
    const commentId = String(req.params.commentId || '').trim();
    if (!momentId || momentId.length > 200 || /[\x00-\x1f\x7f]/.test(momentId)) return res.status(400).json({ ok: false, error: 'invalid momentId' });
    if (!commentId || commentId.length > 200 || /[\x00-\x1f\x7f]/.test(commentId)) return res.status(400).json({ ok: false, error: 'invalid commentId' });
    const me = req.user.uid;
    const out = await runTx(async (session) => {
      const moment = await Moment.findOne({ momentId }).session(session);
      if (!moment) throw httpError(404, 'moment not found');
      const comment = await MomentComment.findOne({ commentId, momentId }).session(session);
      if (!comment) throw httpError(404, 'comment not found');
      const allowed = String(comment.uid || '') === me || String(moment.uid || '') === me || isAdminUid(me);
      if (!allowed) throw httpError(403, 'forbidden');
      await MomentComment.deleteOne({ commentId, momentId }).session(session);
      return { deleted: true };
    });
    res.json({ ok: true, id: commentId, momentId, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// REPORTS / ROOM INVITES / GIFT EVENTS
// ---------------------------------------------------------------------------
app.post('/api/reports', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const targetUid = String(b.targetUid || b.reportedUid || '').trim();
    const chatId = String(b.chatId || '').trim();
    const reason = String(b.reason || '').trim().slice(0, 200);
    const details = String(b.details || '').trim().slice(0, 2000);
    if (targetUid && targetUid === me) return res.status(400).json({ ok: false, error: 'cannot report yourself' });
    if (!targetUid && !chatId && !reason) return res.status(400).json({ ok: false, error: 'targetUid, chatId or reason required' });
    if (targetUid.length > 200 || chatId.length > 200) return res.status(400).json({ ok: false, error: 'invalid target' });
    const type = String(b.type || (chatId ? 'chat' : 'user')).trim().slice(0, 30) || 'user';
    const now = new Date();
    const reportId = momentRandomId();
    const doc = new Report({
      reportId,
      reporterUid: me,
      by: me,
      type,
      targetUid,
      reportedUid: targetUid,
      chatId,
      reason,
      details,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    });
    await doc.save();
    const report = simplePublic(doc);
    const fields = {};
    for (const k of ['reporterUid', 'by', 'type', 'targetUid', 'reportedUid', 'chatId', 'reason', 'details', 'status', 'createdAt', 'updatedAt']) {
      if (report[k] !== undefined) fields[k] = report[k];
    }
    res.json({ ok: true, id: reportId, report, fields });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/issue-reports', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const subject = String(b.subject || '').trim();
    if (!subject || subject.length > 200) return res.status(400).json({ ok: false, error: 'subject must be 1..200 chars' });
    const details = String(b.details || '').trim();
    if (details.length > 4000) return res.status(400).json({ ok: false, error: 'details too long' });
    const attachmentBase64 = b.attachmentBase64 === undefined || b.attachmentBase64 === null ? null : String(b.attachmentBase64);
    if (attachmentBase64 && attachmentBase64.length > 4000000) return res.status(400).json({ ok: false, error: 'attachment too large' });
    const now = new Date();
    const issueReportId = momentRandomId();
    const doc = new IssueReport({
      issueReportId,
      uid: me,
      reporterUid: me,
      by: me,
      subject,
      category: String(b.category || '').trim().slice(0, 80),
      details,
      attachmentBase64,
      attachmentUrl: b.attachmentUrl === undefined ? null : (b.attachmentUrl === null ? null : String(b.attachmentUrl)),
      attachmentType: b.attachmentType === undefined ? null : (b.attachmentType === null ? null : String(b.attachmentType)),
      chatId: String(b.chatId || '').trim(),
      reportedUid: String(b.reportedUid || b.targetUid || '').trim(),
      reason: String(b.reason || '').trim().slice(0, 200),
      type: String(b.type || 'issue').slice(0, 30),
      status: 'open',
      createdAt: now,
      updatedAt: now,
    });
    await doc.save();
    const issueReport = simplePublic(doc);
    const fields = {};
    for (const k of ['uid', 'reporterUid', 'by', 'subject', 'category', 'details', 'attachmentBase64', 'attachmentUrl', 'attachmentType', 'chatId', 'reportedUid', 'reason', 'type', 'status', 'createdAt', 'updatedAt']) {
      if (issueReport[k] !== undefined) fields[k] = issueReport[k];
    }
    res.json({ ok: true, id: issueReportId, issueReport, fields });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/room-invites', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const toUserId = String(b.toUserId || '').trim();
    const roomId = String(b.roomId || '').trim();
    if (!toUserId || toUserId === me) return res.status(400).json({ ok: false, error: 'invalid toUserId' });
    if (!roomId || roomId.length > 128) return res.status(400).json({ ok: false, error: 'roomId is required' });
    const room = await Room.findOne({ roomId }).lean();
    if (!room) return res.status(404).json({ ok: false, error: 'room not found' });
    const now = new Date();
    const inviteId = momentRandomId();
    const doc = new RoomInvite({
      inviteId,
      fromUserId: me,
      toUserId,
      roomId,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    });
    await doc.save();
    const invite = simplePublic(doc);
    const fields = {};
    for (const k of ['fromUserId', 'toUserId', 'roomId', 'status', 'createdAt', 'updatedAt']) {
      if (invite[k] !== undefined) fields[k] = invite[k];
    }
    res.json({ ok: true, id: inviteId, invite, fields });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/rooms/:roomId/gift-events', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const room = await Room.findOne({ roomId }).lean();
    if (!room) return res.status(404).json({ ok: false, error: 'room not found' });
    const me = req.user.uid;
    const b = req.body || {};
    const user = await User.findOne({ uid: me }).lean();
    const now = new Date();
    const eventId = momentRandomId();
    const doc = new GiftEvent({
      eventId,
      roomId,
      from: me,
      fromName: String(b.fromName || (user && user.name) || 'Guest').slice(0, 120),
      toUid: String(b.toUid || '').trim(),
      giftName: String(b.giftName || '').trim().slice(0, 120),
      emoji: String(b.emoji || '').slice(0, 20),
      svgaUrl: String(b.svgaUrl || '').slice(0, 4000),
      qty: Number(b.qty) || 1,
      amount: Number(b.amount) || 0,
      category: String(b.category || '').slice(0, 60),
      isGlobalBroadcast: b.isGlobalBroadcast === true,
      createdAt: now,
    });
    await doc.save();
    const event = simplePublic(doc);
    const fields = {};
    for (const k of ['from', 'fromName', 'toUid', 'giftName', 'emoji', 'svgaUrl', 'qty', 'amount', 'category', 'isGlobalBroadcast', 'createdAt']) {
      if (event[k] !== undefined) fields[k] = event[k];
    }
    res.json({ ok: true, id: eventId, event, fields });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/gift-broadcasts', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const user = await User.findOne({ uid: me }).lean();
    const now = new Date();
    const broadcastId = momentRandomId();
    const doc = new GiftBroadcast({
      broadcastId,
      from: me,
      fromName: String(b.fromName || (user && user.name) || 'Guest').slice(0, 120),
      giftName: String(b.giftName || '').trim().slice(0, 120),
      emoji: String(b.emoji || '').slice(0, 20),
      svgaUrl: String(b.svgaUrl || '').slice(0, 4000),
      qty: Number(b.qty) || 1,
      createdAt: now,
    });
    await doc.save();
    const broadcast = simplePublic(doc);
    const fields = {};
    for (const k of ['from', 'fromName', 'giftName', 'emoji', 'svgaUrl', 'qty', 'createdAt']) {
      if (broadcast[k] !== undefined) fields[k] = broadcast[k];
    }
    res.json({ ok: true, id: broadcastId, broadcast, fields });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// APPLICATIONS — host / BD / agency / ban appeal (user submissions)
// ---------------------------------------------------------------------------
app.post('/api/applications', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const t = appType(b.type);
    if (!t) return res.status(400).json({ ok: false, error: 'type must be host, bd, agency or ban_appeal' });
    const cfg = APP_CONFIG[t];
    const user = await User.findOne({ uid: me }).lean();
    const now = new Date();
    const fields = {};
    for (const k of cfg.fields) {
      if (b[k] === undefined || b[k] === null) continue;
      fields[k] = String(b[k]).trim();
    }
    if (t === 'host' || t === 'bd') {
      if (!fields.name || fields.name.length < 2) return res.status(400).json({ ok: false, error: 'name required' });
      if (!/^\d{10}$/.test(fields.phone || '')) return res.status(400).json({ ok: false, error: 'phone must be 10 digits' });
    }
    if (t === 'host' && !fields.category) return res.status(400).json({ ok: false, error: 'category required' });
    if (t === 'agency') {
      if (!fields.agencyName || fields.agencyName.length < 3) return res.status(400).json({ ok: false, error: 'agencyName must be 3+ chars' });
      if (!fields.bdCode || fields.bdCode.length < 4) return res.status(400).json({ ok: false, error: 'bdCode must be 4+ chars' });
      if (!fields.contact || fields.contact.length < 6) return res.status(400).json({ ok: false, error: 'contact required' });
    }
    if (t === 'ban_appeal') {
      if (!fields.message || fields.message.length > 2000) return res.status(400).json({ ok: false, error: 'message must be 1..2000 chars' });
      const appealId = me;
      let doc = await BanAppeal.findOne({ appealId });
      const isNew = !doc;
      if (!doc) doc = new BanAppeal({ appealId, createdAt: now });
      doc.set({
        uid: me,
        name: fields.name || (user && user.name) || 'Guest',
        message: fields.message,
        status: 'pending',
        updatedAt: now,
      });
      await doc.save();
      const out = appPublic(doc, t);
      return res.json({ ok: true, id: appealId, application: out, fields: { uid: me, name: out.name, message: out.message, status: 'pending', createdAt: out.createdAt } });
    }
    const id = momentRandomId();
    const Model = cfg.model();
    const doc = new Model({
      [cfg.idField]: id,
      uid: me,
      ...fields,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    });
    await doc.save();
    const out = appPublic(doc, t);
    const mirrorFields = { uid: me, status: 'pending', createdAt: out.createdAt };
    for (const k of cfg.fields) if (out[k] !== undefined) mirrorFields[k] = out[k];
    res.json({ ok: true, id, application: out, fields: mirrorFields });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// BD — assigned BD accepts/rejects an agency request before admin review
// ---------------------------------------------------------------------------
app.post('/api/bd/agency-requests/:id/decide', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const me = req.user.uid;
    const status = String((req.body || {}).status || '').trim();
    if (!['bd_accepted', 'bd_rejected'].includes(status)) {
      return res.status(400).json({ ok: false, error: 'status must be bd_accepted or bd_rejected' });
    }
    const out = await runTx(async (session) => {
      const doc = await AgencyRequest.findOne({ applicationId: id }).session(session);
      if (!doc) throw httpError(404, 'agency request not found');
      const admin = isAdminUid(me) || isAdminEmail(req.user.email);
      if (String(doc.bdUid || '') !== me && !admin) throw httpError(403, 'not assigned to this BD');
      if (['approved', 'rejected'].includes(String(doc.status || ''))) throw httpError(409, 'already reviewed by admin');
      const now = new Date();
      doc.set({ status, bdAcceptedAt: now, bdUid: String(doc.bdUid || me), updatedAt: now });
      await doc.save({ session });
      return { doc, now };
    });
    const fields = {
      status,
      bdAcceptedAt: out.now.toISOString(),
      bdUid: String(out.doc.bdUid || me),
      updatedAt: out.now.toISOString(),
    };
    res.json({ ok: true, id, fields, application: appPublic(out.doc, 'agency') });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ROOM STRUCTURE — create, settings, seats, moderation, follow, end
// ---------------------------------------------------------------------------
app.post('/api/rooms', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const title = String(b.title || '').trim();
    if (!title || title.length >= 60) return res.status(400).json({ ok: false, error: 'title must be 1..59 chars' });
    const tag = roomText(b.tag || 'Chill', 40, 'tag');
    const theme = roomText(b.theme || 'Sky', 40, 'theme');
    const country = roomText(b.country || 'India', 40, 'country');
    const announcement = roomText(b.announcement || '', 2000, 'announcement');
    const coverUrl = roomImage(b.coverUrl || '', 'coverUrl');
    const capacity = Math.min(Math.max(Math.trunc(Number(b.capacity) || 10), 1), 30);
    const locked = b.locked === true;
    const lockPassword = roomText(b.lockPassword || '', 40, 'lockPassword');
    const out = await runTx(async (session) => {
      const existing = await Room.findOne({ hostId: me }).session(session);
      if (existing) throw httpError(409, 'Aapka room already hai — "My Room" se kholo');
      const user = await User.findOne({ uid: me }).session(session);
      const now = new Date();
      const roomId = roomRandomId();
      const doc = new Room({
        roomId,
        title,
        tag,
        hostId: me,
        hostName: roomText(b.hostName || (user && user.name) || 'Host', 80, 'hostName'),
        listeners: 1,
        capacity,
        seats: {},
        muted: {},
        admins: {},
        invites: {},
        seatFx: {},
        announcement,
        coverUrl,
        theme,
        country,
        locked,
        lockPassword,
        enterPermission: 'everyone',
        official: false,
        createdAt: now,
        updatedAt: now,
      });
      await doc.save({ session });
      let rs = await RoomState.findOne({ roomId }).session(session);
      if (!rs) {
        rs = new RoomState({ roomId, hostUid: me, listeners: 1, giftCoins: 0, giftCount: 0, grantedLevel: 1 });
      } else {
        rs.set({ hostUid: me, listeners: 1 });
      }
      await rs.save({ session });
      return { doc, now };
    });
    const room = roomPublic(out.doc);
    const fields = {};
    for (const [k, v] of Object.entries(room)) {
      if (k === 'roomId') continue;
      fields[k] = v;
    }
    res.json({ ok: true, id: out.doc.roomId, roomId: out.doc.roomId, room, fields });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/rooms/:roomId/state', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const me = req.user.uid;
    const b = req.body || {};
    const set = b.set && typeof b.set === 'object' && !Array.isArray(b.set) ? b.set : {};
    const del = Array.isArray(b.delete) ? b.delete.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const allowedSet = ['title', 'tag', 'capacity', 'announcement', 'coverUrl', 'backgroundUrl', 'theme', 'country', 'enterPermission', 'locked', 'lockPassword', 'nowPlaying', 'hostName'];
    for (const k of Object.keys(set)) {
      if (!allowedSet.includes(k)) return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
    }
    for (const k of del) {
      if (k !== 'nowPlaying') return res.status(400).json({ ok: false, error: `delete not allowed: ${k}` });
    }
    if (!Object.keys(set).length && !del.length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    const out = await runTx(async (session) => {
      const now = new Date();
      const room = await loadRoomDoc(roomId, session);
      const role = roomRoleInfo(room, me);
      if (!role.host && !role.admin) throw httpError(403, 'room host/admin only');
      const updates = {};
      for (const [k, raw] of Object.entries(set)) {
        if (k === 'title') {
          const v = String(raw || '').trim();
          if (!v || v.length >= 60) throw httpError(400, 'title must be 1..59 chars');
          updates.title = v;
        } else if (k === 'tag' || k === 'theme' || k === 'country' || k === 'enterPermission' || k === 'hostName') {
          updates[k] = roomText(raw, k === 'hostName' ? 80 : 40, k);
        } else if (k === 'announcement') {
          updates.announcement = roomText(raw, 2000, 'announcement');
        } else if (k === 'coverUrl' || k === 'backgroundUrl') {
          updates[k] = roomImage(raw, k);
        } else if (k === 'capacity') {
          const cap = Math.trunc(Number(raw));
          if (!Number.isFinite(cap) || cap < 1 || cap > 30) throw httpError(400, 'capacity must be 1..30');
          updates.capacity = cap;
        } else if (k === 'locked') {
          if (typeof raw !== 'boolean') throw httpError(400, 'locked must be boolean');
          updates.locked = raw;
        } else if (k === 'lockPassword') {
          updates.lockPassword = roomText(raw, 40, 'lockPassword');
        } else if (k === 'nowPlaying') {
          const np = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
          if (!np) throw httpError(400, 'nowPlaying must be an object');
          const clean = {};
          if (np.videoId !== undefined) clean.videoId = String(np.videoId || '').slice(0, 80);
          if (np.audio !== undefined) clean.audio = np.audio === true;
          if (np.title !== undefined) clean.title = String(np.title || '').slice(0, 200);
          if (!clean.videoId && !clean.audio) throw httpError(400, 'nowPlaying requires videoId or audio');
          const u = await User.findOne({ uid: me }).session(session);
          clean.addedBy = me;
          clean.addedName = String(np.addedName || (u && u.name) || '');
          clean.startedAt = chatDate(np.startedAt) || now;
          updates.nowPlaying = clean;
        }
      }
      if (updates.capacity !== undefined) {
        const seats = roomMap(room.seats);
        let changed = false;
        const cap = updates.capacity;
        for (const key of Object.keys(seats)) {
          const n = Number(key);
          if (!Number.isFinite(n) || n > cap) {
            delete seats[key];
            changed = true;
          }
        }
        if (changed) updates.seats = seats;
      }
      if (!Object.keys(updates).length && !del.length) throw httpError(400, 'nothing to update');
      const setFields = { ...updates, updatedAt: now };
      const update = { $set: setFields };
      if (del.length) update.$unset = Object.fromEntries(del.map((k) => [k, 1]));
      await Room.updateOne({ roomId }, update, { session });
      const saved = await Room.findOne({ roomId }).session(session).lean();
      return { saved, keys: [...Object.keys(updates), 'updatedAt'], deleted: del };
    });
    res.json({ ok: true, roomId, fields: roomFields(out.saved, out.keys), deleted: out.deleted, room: roomPublic(out.saved) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/rooms/:roomId/seats', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const me = req.user.uid;
    const b = req.body || {};
    const action = String(b.action || '');
    if (!['take', 'leave', 'lock', 'lock_all', 'vip', 'sticker', 'fx_clear'].includes(action)) return res.status(400).json({ ok: false, error: 'action must be take, leave, lock, lock_all, vip, sticker or fx_clear' });
    const out = await runTx(async (session) => {
      const now = new Date();
      const room = await loadRoomDoc(roomId, session);
      const role = roomRoleInfo(room, me);
      const hostOrAdmin = role.host || role.admin;
      const capacity = Math.min(Math.max(Math.trunc(Number(room.capacity) || 10), 1), 30);
      const seats = roomMap(room.seats);
      let invites = roomMap(room.invites);
      const updates = {};
      const extra = {};
      if (action === 'take') {
        const sk = roomSeatKey(b.seatKey);
        if (!sk || sk.n < 1 || sk.n > capacity) throw httpError(400, 'invalid seatKey');
        const kd = await RoomKick.findOne({ kickKey: `${roomId}::${me}` }).session(session);
        if (kd) {
          const until = kd.until instanceof Date ? kd.until : new Date(kd.until || 0);
          if (kd.ban === true) throw httpError(403, 'Aap is room se ban hain');
          if (until.getTime() > now.getTime()) throw httpError(403, 'Aapko room se kick kiya gaya hai (15 min)');
        }
        const target = seats[sk.key];
        const targetUid = target && typeof target === 'object' ? String(target.uid || '') : '';
        if (targetUid && targetUid !== me) throw httpError(409, 'Seat already taken');
        const perm = String(room.enterPermission || 'everyone');
        const invitedSeat = Math.trunc(Number(invites[me]) || 0);
        if (!hostOrAdmin && perm === 'invite' && invitedSeat !== sk.n) {
          throw httpError(403, 'Sirf invited users mic le sakte hain — owner/admin invite karega');
        }
        if (!hostOrAdmin && invites[`lockSeat_${sk.key}`] === true) throw httpError(403, 'Seat is locked');
        for (const [key, val] of Object.entries(seats)) {
          if (val && typeof val === 'object' && String(val.uid || '') === me) delete seats[key];
        }
        const user = await User.findOne({ uid: me }).session(session);
        const u = user || {};
        seats[sk.key] = {
          uid: me,
          name: String(u.name || b.name || 'Guest'),
          gender: String(u.gender || b.gender || ''),
          avatar: String(u.avatar || u.avatarUrl || u.photoUrl || b.avatar || ''),
          seat_diamonds: 0,
          vipLevel: Number(u.vipLevel) || 0,
        };
        let inviteConsumed = false;
        if (invitedSeat === sk.n) {
          delete invites[me];
          inviteConsumed = true;
        }
        updates.seats = seats;
        if (inviteConsumed) updates.invites = invites;
        extra.seatKey = sk.key;
      } else if (action === 'leave') {
        let removed = 0;
        for (const [key, val] of Object.entries(seats)) {
          if (val && typeof val === 'object' && String(val.uid || '') === me) {
            delete seats[key];
            removed++;
          }
        }
        if (removed) updates.seats = seats;
        extra.removed = removed;
      } else if (action === 'lock' || action === 'lock_all') {
        if (!hostOrAdmin) throw httpError(403, 'room host/admin only');
        if (action === 'lock') {
          const sk = roomSeatKey(b.seatKey);
          if (!sk || sk.n < 1 || sk.n > capacity) throw httpError(400, 'invalid seatKey');
          if (b.locked === true) invites[`lockSeat_${sk.key}`] = true;
          else delete invites[`lockSeat_${sk.key}`];
        } else {
          for (let n = 1; n <= capacity; n++) {
            if (b.locked === true) invites[`lockSeat_${n}`] = true;
            else delete invites[`lockSeat_${n}`];
          }
        }
        updates.invites = invites;
      } else if (action === 'vip') {
        if (!hostOrAdmin) throw httpError(403, 'room host/admin only');
        const sk = roomSeatKey(b.seatKey);
        if (!sk || sk.n < 1 || sk.n > capacity) throw httpError(400, 'invalid seatKey');
        const vip = b.vip === true;
        if (seats[sk.key] && typeof seats[sk.key] === 'object') {
          const seat = { ...seats[sk.key] };
          if (vip) seat.vipSeat = true;
          else delete seat.vipSeat;
          seats[sk.key] = seat;
          updates.seats = seats;
        } else {
          if (vip) invites[`vipSeat_${sk.key}`] = true;
          else delete invites[`vipSeat_${sk.key}`];
          updates.invites = invites;
        }
      } else if (action === 'sticker') {
        const name = roomText(b.name || '', 40, 'name');
        if (!name) throw httpError(400, 'name is required');
        const fx = roomMap(room.seatFx);
        fx[me] = { name, dur: 3000, at: now };
        updates.seatFx = fx;
      } else if (action === 'fx_clear') {
        const targetUid = String(b.uid || me).trim();
        if (!targetUid) throw httpError(400, 'uid is required');
        const fx = roomMap(room.seatFx);
        const entry = fx[targetUid];
        if (entry) {
          const atMs = entry && entry.at ? new Date(entry.at).getTime() : 0;
          const dur = Number(entry && entry.dur) || 3000;
          const stale = !atMs || atMs + dur <= now.getTime();
          if (targetUid !== me && !hostOrAdmin && !stale) throw httpError(403, 'permission nahi hai');
          delete fx[targetUid];
          updates.seatFx = fx;
        }
      }
      const setFields = { ...updates, updatedAt: now };
      await Room.updateOne({ roomId }, { $set: setFields }, { session });
      const saved = await Room.findOne({ roomId }).session(session).lean();
      return { saved, keys: [...Object.keys(updates), 'updatedAt'], extra };
    });
    res.json({ ok: true, roomId, ...out.extra, fields: roomFields(out.saved, out.keys), room: roomPublic(out.saved) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/rooms/:roomId/moderation', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const me = req.user.uid;
    const b = req.body || {};
    const action = String(b.action || '');
    if (!['mute', 'unmute', 'mute_all', 'remove', 'kick', 'ban', 'unkick', 'invite', 'admin_add', 'admin_remove'].includes(action)) {
      return res.status(400).json({ ok: false, error: 'unsupported action' });
    }
    const targetUid = String(b.targetUid || '').trim();
    if (['mute', 'unmute', 'remove', 'kick', 'ban', 'unkick', 'invite', 'admin_add', 'admin_remove'].includes(action) && !targetUid) {
      return res.status(400).json({ ok: false, error: 'targetUid is required' });
    }
    if (targetUid && targetUid === me) return res.status(400).json({ ok: false, error: 'cannot target yourself' });
    const out = await runTx(async (session) => {
      const now = new Date();
      const room = await loadRoomDoc(roomId, session);
      const role = roomRoleInfo(room, me);
      const seats = roomMap(room.seats);
      const muted = roomMap(room.muted);
      let invites = roomMap(room.invites);
      const admins = roomMap(room.admins);
      const updates = {};
      const extra = {};
      let kicked = null;
      if (action === 'mute' || action === 'unmute') {
        if (!canRoomModerate(room, me, targetUid)) throw httpError(403, 'permission nahi hai');
        muted[targetUid] = action === 'mute';
        updates.muted = muted;
      } else if (action === 'mute_all') {
        if (!role.host && !role.admin) throw httpError(403, 'room host/admin only');
        let count = 0;
        for (const val of Object.values(seats)) {
          const uid = val && typeof val === 'object' ? String(val.uid || '') : '';
          if (uid && uid !== me) {
            muted[uid] = true;
            count++;
          }
        }
        if (!count) throw httpError(400, 'Koi seated user nahi');
        updates.muted = muted;
      } else if (action === 'remove' || action === 'kick' || action === 'ban') {
        if (action === 'ban') {
          if (!role.host) throw httpError(403, 'sirf owner ban kar sakta hai');
        } else if (!canRoomModerate(room, me, targetUid)) {
          throw httpError(403, 'permission nahi hai');
        }
        let removed = 0;
        let targetName = String(b.name || '');
        for (const [key, val] of Object.entries(seats)) {
          if (val && typeof val === 'object' && String(val.uid || '') === targetUid) {
            if (!targetName) targetName = String(val.name || '');
            delete seats[key];
            removed++;
          }
        }
        if (!targetName) {
          const tu = await User.findOne({ uid: targetUid }).session(session).lean();
          targetName = String((tu && tu.name) || '');
        }
        muted[targetUid] = false;
        updates.seats = seats;
        updates.muted = muted;
        extra.removed = removed > 0;
        if (action === 'kick' || action === 'ban') {
          const kickKey = `${roomId}::${targetUid}`;
          let kd = await RoomKick.findOne({ kickKey }).session(session);
          if (!kd) kd = new RoomKick({ kickKey, roomId, uid: targetUid, createdAt: now });
          kd.set({
            name: targetName,
            by: me,
            ban: action === 'ban',
            minutes: 15,
            until: new Date(now.getTime() + 15 * 60 * 1000),
            updatedAt: now,
          });
          await kd.save({ session });
          kicked = roomKickPublic(kd);
        }
      } else if (action === 'invite') {
        if (!canRoomModerate(room, me, targetUid)) throw httpError(403, 'permission nahi hai');
        const capacity = Math.min(Math.max(Math.trunc(Number(room.capacity) || 10), 1), 30);
        let free = 0;
        for (let i = 1; i <= capacity; i++) {
          if (!seats[String(i)]) {
            free = i;
            break;
          }
        }
        if (!free) throw httpError(409, 'Sab seats bhare hain');
        invites[targetUid] = free;
        let moved = false;
        if (targetUid.startsWith('fake_')) {
          let oldKey = null;
          for (const [key, val] of Object.entries(seats)) {
            if (val && typeof val === 'object' && String(val.uid || '') === targetUid) {
              oldKey = key;
              break;
            }
          }
          if (oldKey && oldKey !== String(free)) {
            const oldSeat = seats[oldKey];
            delete seats[oldKey];
            seats[String(free)] = oldSeat;
            moved = true;
          }
        }
        updates.invites = invites;
        updates.enterPermission = 'invite';
        if (moved) updates.seats = seats;
        extra.seatKey = String(free);
      } else if (action === 'unkick') {
        if (!role.host && !role.admin) throw httpError(403, 'room host/admin only');
        const kickKey = `${roomId}::${targetUid}`;
        const del = await RoomKick.deleteOne({ kickKey }).session(session);
        extra.deleted = (del && del.deletedCount) > 0;
        extra.targetUid = targetUid;
      } else if (action === 'admin_add' || action === 'admin_remove') {
        if (!role.host) throw httpError(403, 'sirf owner admin bana/hatа sakta hai');
        if (targetUid === String(room.hostId || '')) throw httpError(400, 'owner already host hai');
        if (action === 'admin_add') {
          if (!admins[targetUid]) {
            let nm = String(b.name || '');
            if (!nm) {
              const tu = await User.findOne({ uid: targetUid }).session(session).lean();
              nm = String((tu && tu.name) || 'Admin');
            }
            admins[targetUid] = { name: nm, at: now };
          }
        } else {
          delete admins[targetUid];
        }
        updates.admins = admins;
      }
      const setFields = { ...updates, updatedAt: now };
      await Room.updateOne({ roomId }, { $set: setFields }, { session });
      const saved = await Room.findOne({ roomId }).session(session).lean();
      return { saved, keys: [...Object.keys(updates), 'updatedAt'], extra, kicked };
    });
    res.json({ ok: true, roomId, ...out.extra, ...(out.kicked ? { kicked: out.kicked } : {}), fields: roomFields(out.saved, out.keys), room: roomPublic(out.saved) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/rooms/:roomId/follow', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const me = req.user.uid;
    const follow = (req.body || {}).follow === true || (req.body || {}).follow === 'true';
    const out = await runTx(async (session) => {
      const room = await loadRoomDoc(roomId, session);
      const key = `${roomId}::${me}`;
      if (!follow) {
        const del = await RoomFollower.deleteOne({ followKey: key }).session(session);
        return { following: false, deleted: true, removed: (del && del.deletedCount) > 0 };
      }
      if (String(room.hostId || '') === me) throw httpError(400, 'owner apne room ko follow nahi kar sakta');
      const user = await User.findOne({ uid: me }).session(session).lean();
      const now = new Date();
      let f = await RoomFollower.findOne({ followKey: key }).session(session);
      if (!f) f = new RoomFollower({ followKey: key, roomId, uid: me, createdAt: now });
      f.set({ name: roomText((req.body || {}).name || (user && user.name) || 'Guest', 80, 'name'), updatedAt: now });
      await f.save({ session });
      return { following: true, follower: roomFollowerPublic(f) };
    });
    res.json({ ok: true, roomId, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/rooms/:roomId/end', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const me = req.user.uid;
    const out = await runTx(async (session) => {
      const now = new Date();
      const room = await loadRoomDoc(roomId, session);
      const role = roomRoleInfo(room, me);
      if (!role.host) throw httpError(403, 'sirf room owner end kar sakta hai');
      const updates = { seats: {}, muted: {}, admins: {}, invites: {}, seatFx: {}, announcement: '', listeners: 0, updatedAt: now };
      await Room.updateOne({ roomId }, { $set: updates }, { session });
      let rs = await RoomState.findOne({ roomId }).session(session);
      if (!rs) rs = new RoomState({ roomId, hostUid: String(room.hostId || ''), giftCoins: 0, giftCount: 0, grantedLevel: 1 });
      rs.set({ listeners: 0, updatedAt: now });
      await rs.save({ session });
      const saved = await Room.findOne({ roomId }).session(session).lean();
      return { saved };
    });
    res.json({ ok: true, roomId, listeners: 0, fields: roomFields(out.saved, ['seats', 'muted', 'admins', 'invites', 'seatFx', 'announcement', 'listeners', 'updatedAt']), room: roomPublic(out.saved) });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/rooms/:roomId/messages', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const me = req.user.uid;
    const room = await Room.findOne({ roomId }).lean();
    if (!room) return res.status(404).json({ ok: false, error: 'room not found' });
    const role = roomRoleInfo(room, me);
    if (!role.host && !role.admin) return res.status(403).json({ ok: false, error: 'room host/admin only' });
    const del = await RoomMessage.deleteMany({ roomId });
    res.json({ ok: true, roomId, deleted: (del && del.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ROOM PRESENCE + WEEKLY SEAT DIAMONDS
// ---------------------------------------------------------------------------
app.post('/api/rooms/:roomId/presence', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const action = String((req.body || {}).action || '');
    if (action !== 'join' && action !== 'leave' && action !== 'reset') return res.status(400).json({ ok: false, error: 'action must be join, leave or reset' });
    const out = await runTx(async (session) => {
      let room = await RoomState.findOne({ roomId }).session(session);
      if (!room) room = new RoomState({ roomId, hostUid: '', giftCoins: 0, giftCount: 0, grantedLevel: 1 });
      const cur = Math.max(0, Number(room.listeners) || 0);
      room.listeners = action === 'join' ? cur + 1 : action === 'leave' ? Math.max(0, cur - 1) : 0;
      room.updatedAt = new Date();
      await room.save({ session });
      return { roomId, action, listeners: room.listeners };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/rooms/:roomId/weekly-seat', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const seatKey = String((req.body || {}).seatKey || '').trim();
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(seatKey)) return res.status(400).json({ ok: false, error: 'invalid seatKey' });
    const room = await RoomState.findOne({ roomId });
    if (!room) return res.status(404).json({ ok: false, error: 'room state not found' });
    const seatMap = (room.weeklySeatDiamonds && typeof room.weeklySeatDiamonds === 'object') ? { ...room.weeklySeatDiamonds } : {};
    seatMap[seatKey] = 0;
    room.weeklySeatDiamonds = seatMap;
    room.updatedAt = new Date();
    await room.save();
    res.json({ ok: true, roomId, weekly_stats: { valid_target_diamonds: Number(room.weeklyValidTargetDiamonds) || 0, seat_diamonds: seatMap } });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// SOCIAL — follow/unfollow, profile visits, chat unread, CP counters
// ---------------------------------------------------------------------------
app.post('/api/social/follow', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const meUid = req.user.uid;
    const b = req.body || {};
    const targetUid = String(b.targetUid || '').trim();
    const follow = b.follow === true || b.follow === 'true';
    if (!targetUid || targetUid === meUid) return res.status(400).json({ ok: false, error: 'invalid targetUid' });
    const out = await runTx(async (session) => {
      const me = await User.findOne({ uid: meUid }).session(session);
      const target = await User.findOne({ uid: targetUid }).session(session);
      if (!me || !target) throw httpError(404, 'user not found');
      const following = Array.isArray(me.following) ? me.following.map(String) : [];
      const followers = Array.isArray(target.followers) ? target.followers.map(String) : [];
      let nextFollowing = following;
      let nextFollowers = followers;
      if (follow) {
        if (!nextFollowing.includes(targetUid)) nextFollowing = [...nextFollowing, targetUid];
        if (!nextFollowers.includes(meUid)) nextFollowers = [...nextFollowers, meUid];
      } else {
        nextFollowing = nextFollowing.filter((x) => x !== targetUid);
        nextFollowers = nextFollowers.filter((x) => x !== meUid);
      }
      me.set({ following: nextFollowing, followingCount: nextFollowing.length });
      target.set({ followers: nextFollowers, followersCount: nextFollowers.length });
      await me.save({ session });
      await target.save({ session });
      return {
        following: nextFollowing.includes(targetUid),
        me: { uid: meUid, following: nextFollowing, followingCount: nextFollowing.length },
        target: { uid: targetUid, followers: nextFollowers, followersCount: nextFollowers.length },
      };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/social/visit', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const meUid = req.user.uid;
    const b = req.body || {};
    const ownerUid = String(b.ownerUid || '').trim();
    if (!ownerUid) return res.status(400).json({ ok: false, error: 'ownerUid is required' });
    if (ownerUid === meUid) return res.json({ ok: true, skipped: true });
    const owner = await User.findOne({ uid: ownerUid }).lean();
    if (!owner) return res.status(404).json({ ok: false, error: 'owner not found' });
    const visitor = await User.findOne({ uid: meUid }).lean();
    const visitKey = `${ownerUid}_${meUid}`;
    const visit = await runTx(async (session) => {
      let doc = await ProfileVisit.findOne({ visitKey }).session(session);
      const now = new Date();
      if (!doc) doc = new ProfileVisit({ visitKey, visits: 0, createdAt: now });
      doc.set({
        ownerUid,
        ownerName: String(b.ownerName || owner.name || ''),
        visitorUid: meUid,
        visitorName: String((visitor && visitor.name) || ''),
        visits: (Number(doc.visits) || 0) + 1,
        at: now,
      });
      await doc.save({ session });
      return doc;
    });
    res.json({
      ok: true,
      id: visitKey,
      visit: {
        ownerUid: visit.ownerUid, ownerName: visit.ownerName || '', visitorUid: visit.visitorUid,
        visitorName: visit.visitorName || '', visits: Number(visit.visits) || 0,
        at: (visit.at || new Date()).toISOString(),
      },
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/social/block', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const targetUid = String(b.targetUid || '').trim();
    if (!targetUid || targetUid === me) return res.status(400).json({ ok: false, error: 'invalid targetUid' });
    const pair = [me, targetUid].sort();
    const chatId = pair.join('_');
    const out = await runTx(async (session) => {
      const now = new Date();
      const meUser = await User.findOne({ uid: me }).session(session);
      if (!meUser) throw httpError(404, 'user not found');
      const target = await User.findOne({ uid: targetUid }).session(session);
      const blocked = Array.isArray(meUser.blocked) ? meUser.blocked.map(String) : [];
      if (!blocked.includes(targetUid)) {
        blocked.push(targetUid);
        meUser.set({ blocked, updatedAt: now });
        await meUser.save({ session });
      }
      const blockKey = `${me}::${targetUid}`;
      let bu = await BlockedUser.findOne({ blockKey }).session(session);
      if (!bu) bu = new BlockedUser({ blockKey, ownerUid: me, targetUid, blockedAt: now });
      bu.set({
        uid: targetUid,
        name: String(b.name || (target && target.name) || ''),
        avatar: String(b.avatar || (target && (target.avatar || target.photoUrl)) || ''),
        updatedAt: now,
      });
      await bu.save({ session });
      let chat = await Chat.findOne({ chatId }).session(session);
      if (!chat) chat = new Chat({ chatId, members: pair, createdAt: now });
      chat.set({ members: pair, [`blocked_${me}`]: true, updatedAt: now });
      await chat.save({ session });
      return { record: blockedRecordPublic(bu), userFields: { blocked }, chat: chatPublic(chat) };
    });
    res.json({
      ok: true,
      blocked: true,
      id: `${me}::${targetUid}`,
      record: out.record,
      fields: out.record,
      userFields: out.userFields,
      chatId,
      chat: out.chat,
      chatFields: chatMirrorFields(out.chat),
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/social/unblock', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const targetUid = String(b.targetUid || '').trim();
    if (!targetUid || targetUid === me) return res.status(400).json({ ok: false, error: 'invalid targetUid' });
    const pair = [me, targetUid].sort();
    const chatId = pair.join('_');
    const out = await runTx(async (session) => {
      const now = new Date();
      const meUser = await User.findOne({ uid: me }).session(session);
      if (!meUser) throw httpError(404, 'user not found');
      const before = Array.isArray(meUser.blocked) ? meUser.blocked.map(String) : [];
      const blocked = before.filter((x) => x !== targetUid);
      if (blocked.length !== before.length) {
        meUser.set({ blocked, updatedAt: now });
        await meUser.save({ session });
      }
      const del = await BlockedUser.deleteOne({ blockKey: `${me}::${targetUid}` }).session(session);
      let chat = await Chat.findOne({ chatId }).session(session);
      if (chat) {
        await Chat.updateOne(
          { chatId },
          { $unset: { [`blocked_${me}`]: 1 }, $set: { updatedAt: now } },
          { session }
        );
        chat = await Chat.findOne({ chatId }).session(session);
      }
      return { blocked, removed: (del && del.deletedCount) || 0, chat: chat ? chatPublic(chat) : null };
    });
    res.json({
      ok: true,
      blocked: false,
      removed: out.removed > 0,
      userFields: { blocked: out.blocked },
      chatId,
      chat: out.chat,
      chatFields: out.chat ? chatMirrorFields(out.chat) : null,
      deleted: [`blocked_${me}`],
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/chats/:chatId/state', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const chatId = String(req.params.chatId || '').trim();
    if (!chatId || chatId.length > 200 || /[\x00-\x1f\x7f]/.test(chatId)) return res.status(400).json({ ok: false, error: 'invalid chatId' });
    const me = req.user.uid;
    const b = req.body || {};
    const set = (b.set && typeof b.set === 'object' && !Array.isArray(b.set)) ? b.set : {};
    const deletes = Array.isArray(b.delete) ? b.delete.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const updates = {};
    const ownPrefixes = ['is_stranger_', 'read_', 'muted_', 'cleared_at_', 'blocked_'];
    let membersFromSet = null;
    for (const [k, raw] of Object.entries(set)) {
      if (k === 'members') {
        if (!Array.isArray(raw) || raw.length !== 2) return res.status(400).json({ ok: false, error: 'members must be [me, other]' });
        const mem = raw.map((x) => String(x || '').trim());
        if (mem.some((x) => !x) || mem[0] === mem[1]) return res.status(400).json({ ok: false, error: 'invalid members' });
        if (!mem.includes(me)) return res.status(403).json({ ok: false, error: 'not a chat member' });
        if ([...mem].sort().join('_') !== chatId) return res.status(400).json({ ok: false, error: 'members do not match chatId' });
        membersFromSet = mem;
        updates.members = mem;
      } else if (k === 'lastMessage') {
        if (typeof raw !== 'string' || raw.length > 2000) return res.status(400).json({ ok: false, error: 'lastMessage must be <= 2000 chars' });
        updates.lastMessage = raw;
      } else if (k === 'last_from') {
        if (String(raw || '') !== me) return res.status(403).json({ ok: false, error: 'last_from must be self' });
        updates.last_from = me;
      } else if (k === 'lastAt' || k === 'accepted_at') {
        const d = chatDate(raw);
        if (!d) return res.status(400).json({ ok: false, error: `invalid ${k}` });
        updates[k] = d;
      } else if (k.startsWith('is_stranger_')) {
        if (k.slice('is_stranger_'.length) !== me) return res.status(403).json({ ok: false, error: 'can only update own stranger flag' });
        if (typeof raw !== 'boolean') return res.status(400).json({ ok: false, error: `${k} must be boolean` });
        updates[k] = raw;
      } else if (k.startsWith('read_') || k.startsWith('cleared_at_')) {
        const prefix = k.startsWith('read_') ? 'read_' : 'cleared_at_';
        if (k.slice(prefix.length) !== me) return res.status(403).json({ ok: false, error: 'can only update own read state' });
        const d = chatDate(raw);
        if (!d) return res.status(400).json({ ok: false, error: `invalid ${k}` });
        updates[k] = d;
      } else if (k.startsWith('muted_') || k.startsWith('blocked_')) {
        const prefix = k.startsWith('muted_') ? 'muted_' : 'blocked_';
        if (k.slice(prefix.length) !== me) return res.status(403).json({ ok: false, error: 'can only update own flags' });
        if (typeof raw !== 'boolean') return res.status(400).json({ ok: false, error: `${k} must be boolean` });
        updates[k] = raw;
      } else {
        return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
      }
    }
    if (deletes.length) {
      for (const k of deletes) {
        const prefix = ownPrefixes.find((p) => k.startsWith(p));
        if (!prefix) return res.status(400).json({ ok: false, error: `delete not allowed: ${k}` });
        if (k.slice(prefix.length) !== me) return res.status(403).json({ ok: false, error: 'can only delete own fields' });
      }
      if (deletes.includes('members')) return res.status(400).json({ ok: false, error: 'members cannot be deleted' });
    }
    if (!Object.keys(updates).length && !deletes.length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    const out = await runTx(async (session) => {
      const now = new Date();
      const chat = await Chat.findOne({ chatId }).session(session);
      let derivedMembers = null;
      if (chat) {
        const existingMembers = Array.isArray(chat.members) ? chat.members.map(String) : [];
        if (!existingMembers.includes(me)) throw httpError(403, 'not a chat member');
        if (membersFromSet) {
          const same = existingMembers.length === membersFromSet.length && existingMembers.every((x) => membersFromSet.includes(x));
          if (!same) throw httpError(400, 'members cannot be changed');
        }
      } else {
        if (membersFromSet) derivedMembers = membersFromSet;
        else {
          const parts = chatId.split('_').filter(Boolean);
          if (parts.length === 2 && parts.includes(me) && parts[0] !== parts[1] && [...parts].sort().join('_') === chatId) derivedMembers = parts;
          else throw httpError(404, 'chat not found; members required');
        }
      }
      const setFields = { ...updates, updatedAt: now };
      const onInsert = { chatId, createdAt: now };
      if (!setFields.members) onInsert.members = derivedMembers || (chat.members || []).map(String);
      const update = { $set: setFields, $setOnInsert: onInsert };
      if (deletes.length) update.$unset = Object.fromEntries(deletes.map((k) => [k, 1]));
      await Chat.updateOne({ chatId }, update, { session, upsert: true, setDefaultsOnInsert: true, runValidators: false });
      const saved = await Chat.findOne({ chatId }).session(session).lean();
      return { saved, now };
    });
    const fields = {};
    for (const k of Object.keys(updates)) {
      const v = out.saved[k];
      fields[k] = v instanceof Date ? v.toISOString() : v;
    }
    fields.updatedAt = out.now.toISOString();
    res.json({ ok: true, chatId, chat: chatPublic(out.saved), fields, deleted: deletes });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/chats/:chatId/messages', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const chatId = String(req.params.chatId || '').trim();
    const me = req.user.uid;
    const b = req.body || {};
    const toUid = String(b.toUid || '').trim();
    const text = String(b.text || '');
    if (!chatId || chatId.length > 200 || /[\x00-\x1f\x7f]/.test(chatId)) return res.status(400).json({ ok: false, error: 'invalid chatId' });
    if (!toUid || toUid === me) return res.status(400).json({ ok: false, error: 'valid toUid is required' });
    const pair = [me, toUid].sort();
    if (pair.join('_') !== chatId) return res.status(400).json({ ok: false, error: 'chatId does not match members' });
    if (!text || text.length > 2000) return res.status(400).json({ ok: false, error: 'text must be 1..2000 chars' });
    const vipLevelRaw = b.vip_level;
    const vipLevel = Number.isFinite(Number(vipLevelRaw)) ? Math.max(0, Math.trunc(Number(vipLevelRaw))) : 0;
    const messageId = chatMessageId();
    const out = await runTx(async (session) => {
      const now = new Date();
      const target = await User.findOne({ uid: toUid }).session(session);
      if (target && Array.isArray(target.blocked) && target.blocked.map(String).includes(me)) {
        throw httpError(403, 'User ne messages restrict kiye hain');
      }
      let chat = await Chat.findOne({ chatId }).session(session);
      let counter = await ChatCounter.findOne({ chatId }).session(session);
      if (chat) {
        const members = Array.isArray(chat.members) ? chat.members.map(String) : [];
        if (!members.includes(me) || !members.includes(toUid)) throw httpError(403, 'not a chat member');
        if (chat[`blocked_${toUid}`] === true) throw httpError(403, 'Aap ko block kar diya gaya hai');
        if (chat[`blocked_${me}`] === true) throw httpError(403, 'Aapne is user ko block kiya hua hai');
      }
      if (!chat) chat = new Chat({ chatId, members: pair, createdAt: now });
      const following = target && Array.isArray(target.following) ? target.following.map(String) : [];
      const isStrangerTo = !(following.includes(me) || chat[`is_stranger_${toUid}`] === false);
      const mutedTo = chat[`muted_${toUid}`] === true;
      const curUnreadTo = Math.max(
        Number(chat[`unread_${toUid}`]) || 0,
        counter ? (Number(counter[`unread_${toUid}`]) || 0) : 0
      );
      const nextUnreadTo = mutedTo ? curUnreadTo : curUnreadTo + 1;
      const msg = new ChatMessage({
        messageKey: `${chatId}::${messageId}`,
        messageId,
        chatId,
        from: me,
        text,
        vip_level: vipLevel,
        createdAt: now,
      });
      await msg.save({ session });
      chat.set({
        members: pair,
        lastMessage: text,
        lastAt: now,
        last_from: me,
        [`is_stranger_${me}`]: false,
        [`is_stranger_${toUid}`]: isStrangerTo,
        accepted_at: now,
        [`unread_${me}`]: 0,
        [`unread_${toUid}`]: nextUnreadTo,
        updatedAt: now,
      });
      await chat.save({ session });
      if (!counter) counter = new ChatCounter({ chatId, createdAt: now });
      counter.set({ [`unread_${me}`]: 0, [`unread_${toUid}`]: nextUnreadTo, updatedAt: now });
      await counter.save({ session });
      return { message: chatMessagePublic(msg), chat: chatPublic(chat) };
    });
    res.json({
      ok: true,
      id: messageId,
      message: out.message,
      chat: out.chat,
      fields: chatMirrorFields(out.chat),
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/inbox/:uid/messages', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const ownerUid = String(req.params.uid || '').trim();
    if (!ownerUid || ownerUid.length > 200 || /[\x00-\x1f\x7f]/.test(ownerUid)) return res.status(400).json({ ok: false, error: 'invalid uid' });
    const me = req.user.uid;
    const b = req.body || {};
    const self = ownerUid === me;
    if (!self) {
      try {
        const target = await User.findOne({ uid: ownerUid }).lean();
        if (target && Array.isArray(target.blocked) && target.blocked.map(String).includes(me)) {
          return res.status(403).json({ ok: false, error: 'User ne messages restrict kiye hain' });
        }
      } catch (_) {}
    }
    const rawId = String(b.messageId || b.id || '').trim();
    let messageId = rawId;
    if (!messageId || messageId.length > 200 || /[\x00-\x1f\x7f]/.test(messageId)) messageId = chatMessageId();
    if (!self) {
      const exists = await InboxMessage.findOne({ ownerUid, messageId }).lean();
      if (exists) return res.status(409).json({ ok: false, error: 'messageId already exists' });
    }
    const fields = {};
    for (const [k, v] of Object.entries(b)) {
      if (['messageId', 'id', 'ownerUid', 'inboxKey', '_id', '__v', 'createdAt', 'fromUid', 'updatedAt'].includes(k)) continue;
      if (v === undefined) continue;
      fields[k] = v;
    }
    if (typeof fields.text === 'string' && fields.text.length > 4000) return res.status(400).json({ ok: false, error: 'text too long' });
    fields.fromUid = me;
    if (!self && fields.read === undefined) fields.read = false;
    if (!self) fields.createdAt = new Date();
    else {
      const d = chatDate(b.createdAt);
      fields.createdAt = d || new Date();
    }
    const doc = new InboxMessage({
      inboxKey: `${ownerUid}::${messageId}`,
      ownerUid,
      messageId,
      ...fields,
    });
    await doc.save();
    const message = inboxMessagePublic(doc);
    res.json({ ok: true, id: messageId, message, fields: inboxMirrorFields(message) });
  } catch (err) {
    respondError(res, err);
  }
});

app.patch('/api/inbox/:uid/messages/:messageId', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const ownerUid = String(req.params.uid || '').trim();
    const messageId = String(req.params.messageId || '').trim();
    if (!ownerUid || ownerUid.length > 200 || /[\x00-\x1f\x7f]/.test(ownerUid)) return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (!messageId || messageId.length > 200 || /[\x00-\x1f\x7f]/.test(messageId)) return res.status(400).json({ ok: false, error: 'invalid messageId' });
    if (ownerUid !== req.user.uid) return res.status(403).json({ ok: false, error: 'can only update own inbox' });
    const me = req.user.uid;
    const b = req.body || {};
    const fields = {};
    for (const [k, v] of Object.entries(b)) {
      if (['messageId', 'id', 'ownerUid', 'inboxKey', '_id', '__v', 'createdAt', 'fromUid', 'updatedAt'].includes(k)) continue;
      if (v === undefined) continue;
      fields[k] = v;
    }
    if (!Object.keys(fields).length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    if (typeof fields.text === 'string' && fields.text.length > 4000) return res.status(400).json({ ok: false, error: 'text too long' });
    const out = await runTx(async (session) => {
      const now = new Date();
      let doc = await InboxMessage.findOne({ ownerUid, messageId }).session(session);
      if (!doc) {
        // Legacy Firestore-only card: create the server record on first write.
        const rawFrom = String(b.fromUid || '').trim();
        const createdAt = chatDate(b.createdAt) || now;
        doc = new InboxMessage({
          inboxKey: `${ownerUid}::${messageId}`,
          ownerUid,
          messageId,
          fromUid: rawFrom || me,
          createdAt,
        });
      }
      doc.set({ ...fields, updatedAt: now });
      await doc.save({ session });
      return doc;
    });
    const message = inboxMessagePublic(out);
    res.json({ ok: true, id: messageId, message, fields: inboxMirrorFields(message) });
  } catch (err) {
    respondError(res, err);
  }
});

app.put('/api/inbox/:uid/messages/:messageId', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const ownerUid = String(req.params.uid || '').trim();
    const messageId = String(req.params.messageId || '').trim();
    if (!ownerUid || ownerUid.length > 200 || /[\x00-\x1f\x7f]/.test(ownerUid)) return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (!messageId || messageId.length > 200 || /[\x00-\x1f\x7f]/.test(messageId)) return res.status(400).json({ ok: false, error: 'invalid messageId' });
    if (ownerUid !== req.user.uid) return res.status(403).json({ ok: false, error: 'can only upsert own inbox' });
    const me = req.user.uid;
    const b = req.body || {};
    const fields = {};
    for (const [k, v] of Object.entries(b)) {
      if (['messageId', 'id', 'ownerUid', 'inboxKey', '_id', '__v', 'createdAt', 'fromUid', 'updatedAt'].includes(k)) continue;
      if (v === undefined) continue;
      fields[k] = v;
    }
    if (typeof fields.text === 'string' && fields.text.length > 4000) return res.status(400).json({ ok: false, error: 'text too long' });
    fields.fromUid = me;
    const out = await runTx(async (session) => {
      const now = new Date();
      let doc = await InboxMessage.findOne({ ownerUid, messageId }).session(session);
      const wantedCreatedAt = chatDate(b.createdAt);
      if (!doc) {
        doc = new InboxMessage({
          inboxKey: `${ownerUid}::${messageId}`,
          ownerUid,
          messageId,
          createdAt: wantedCreatedAt || now,
        });
      }
      if (wantedCreatedAt) fields.createdAt = wantedCreatedAt;
      doc.set({ ...fields, updatedAt: now });
      await doc.save({ session });
      return doc;
    });
    const message = inboxMessagePublic(out);
    res.json({ ok: true, id: messageId, message, fields: inboxMirrorFields(message) });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/inbox/:uid/messages/:messageId', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const ownerUid = String(req.params.uid || '').trim();
    const messageId = String(req.params.messageId || '').trim();
    if (!ownerUid || ownerUid.length > 200 || /[\x00-\x1f\x7f]/.test(ownerUid)) return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (!messageId || messageId.length > 200 || /[\x00-\x1f\x7f]/.test(messageId)) return res.status(400).json({ ok: false, error: 'invalid messageId' });
    if (ownerUid !== req.user.uid) return res.status(403).json({ ok: false, error: 'can only delete own inbox' });
    const del = await InboxMessage.deleteOne({ ownerUid, messageId });
    res.json({ ok: true, id: messageId, deleted: (del && del.deletedCount) > 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/chats/:chatId/unread', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const chatId = String(req.params.chatId || '').trim();
    if (!chatId || chatId.length > 200 || /[\x00-\x1f\x7f]/.test(chatId)) return res.status(400).json({ ok: false, error: 'invalid chatId' });
    const me = req.user.uid;
    const b = req.body || {};
    const action = String(b.action || '');
    const targetUid = String(b.targetUid || '').trim();
    if (action !== 'send' && action !== 'clear') return res.status(400).json({ ok: false, error: 'action must be send or clear' });
    if (action === 'send' && !targetUid) return res.status(400).json({ ok: false, error: 'targetUid is required' });
    let doc = await ChatCounter.findOne({ chatId });
    if (!doc) doc = new ChatCounter({ chatId });
    const o = doc.toObject();
    const fields = {};
    if (action === 'send') {
      if (targetUid !== me && b.muted !== true) {
        fields[`unread_${targetUid}`] = (Number(o[`unread_${targetUid}`]) || 0) + 1;
      }
    }
    fields[`unread_${me}`] = 0;
    doc.set({ ...fields, updatedAt: new Date() });
    await doc.save();
    const affected = { [`unread_${me}`]: 0 };
    if (action === 'send' && targetUid !== me) {
      affected[`unread_${targetUid}`] = fields[`unread_${targetUid}`] !== undefined ? fields[`unread_${targetUid}`] : (Number(o[`unread_${targetUid}`]) || 0);
    }
    res.json({ ok: true, chatId, fields: affected });
  } catch (err) {
    respondError(res, err);
  }
});

function chatMessageId() {
  return crypto.randomBytes(12).toString('hex');
}
function chatDate(v) {
  if (v === '__now__' || v === '@now' || v === 'now') return new Date();
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}
function chatIsTimestampKey(k) {
  return (
    k === 'lastAt' ||
    k === 'accepted_at' ||
    k === 'createdAt' ||
    k === 'updatedAt' ||
    k === 'blockedAt' ||
    k.startsWith('read_') ||
    k.startsWith('cleared_at_')
  );
}
function chatPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === '_id' || k === '__v') continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}
function chatMirrorFields(chat) {
  const out = {};
  for (const [k, v] of Object.entries(chat || {})) {
    if (['_id', '__v', 'chatId', 'createdAt', 'updatedAt'].includes(k)) continue;
    out[k] = v;
  }
  return out;
}
function chatMessagePublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (['_id', '__v', 'messageKey'].includes(k)) continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}
function inboxMessagePublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (['_id', '__v', 'inboxKey'].includes(k)) continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}
function inboxMirrorFields(message) {
  const out = {};
  for (const [k, v] of Object.entries(message || {})) {
    if (['_id', '__v', 'inboxKey', 'messageId', 'ownerUid', 'updatedAt'].includes(k)) continue;
    out[k] = v;
  }
  return out;
}
function blockedRecordPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  return {
    uid: String(o.uid || o.targetUid || ''),
    targetUid: String(o.targetUid || o.uid || ''),
    name: String(o.name || ''),
    avatar: String(o.avatar || ''),
    blockedAt: o.blockedAt instanceof Date ? o.blockedAt.toISOString() : new Date().toISOString(),
  };
}
function chatImportFields(raw) {
  const set = { ...raw };
  for (const k of ['_id', 'id', '__v', 'chatId', 'messageId', 'messageKey', 'inboxKey', 'ownerUid', 'blockKey', 'targetUid']) {
    delete set[k];
  }
  for (const k of Object.keys(set)) {
    if (chatIsTimestampKey(k)) {
      const d = cpDate(set[k]);
      if (d) set[k] = d;
      else delete set[k];
    } else if (k.startsWith('unread_')) {
      set[k] = Number(set[k]) || 0;
    }
  }
  return set;
}

const ROOM_SEAT_MAX = 30;
const ROOM_TS_KEYS = ['createdAt', 'updatedAt', 'endedAt', 'startedAt', 'at', 'until', 'expiresAt'];

function roomRandomId() {
  return crypto.randomBytes(12).toString('hex');
}
function roomMap(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}
function roomSeatKey(value) {
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (!/^\d{1,2}$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > ROOM_SEAT_MAX) return null;
  return { key: String(n), n };
}
function roomDateRecursive(value) {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(roomDateRecursive);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = roomDateRecursive(v);
    return out;
  }
  return value;
}
function roomImportDates(value, key) {
  if (Array.isArray(value)) return value.map((v) => roomImportDates(v, ''));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = roomImportDates(v, k);
    return out;
  }
  if (key && ROOM_TS_KEYS.includes(key) && typeof value === 'string' && value) {
    const d = cpDate(value);
    if (d) return d;
  }
  return value;
}
function roomPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === '_id' || k === '__v') continue;
    out[k] = roomDateRecursive(v);
  }
  return out;
}
function roomFields(room, keys) {
  const out = {};
  for (const k of keys) {
    if (room && room[k] !== undefined) out[k] = roomDateRecursive(room[k]);
  }
  return out;
}
function roomKickPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (['_id', '__v', 'kickKey'].includes(k)) continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}
function roomFollowerPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (['_id', '__v', 'followKey'].includes(k)) continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}
async function loadRoomDoc(roomId, session) {
  const room = await Room.findOne({ roomId }).session(session);
  if (!room) throw httpError(404, 'room not found');
  return room;
}
function roomRoleInfo(room, me) {
  const owner = String((room && room.hostId) || '');
  const globalAdmin = isAdminUid(me);
  const isHost = globalAdmin || owner === me;
  const admins = roomMap(room && room.admins);
  const isAdmin = !isHost && !!(admins[me] && (admins[me] === true || typeof admins[me] === 'object'));
  return { owner, globalAdmin, host: isHost, admin: isAdmin };
}
function canRoomModerate(room, me, targetUid) {
  if (!targetUid || targetUid === me) return false;
  const role = roomRoleInfo(room, me);
  if (role.globalAdmin) return true;
  if (role.host) return !isAdminUid(targetUid) || targetUid === role.owner;
  if (!role.admin) return false;
  if (targetUid === role.owner) return false;
  if (isAdminUid(targetUid)) return false;
  const admins = roomMap(room.admins);
  return !admins[targetUid];
}
function roomText(value, max, field) {
  const v = String(value === undefined || value === null ? '' : value).trim();
  if (v.length > max) throw httpError(400, `${field} too long`);
  return v;
}
function roomImage(value, field) {
  const v = String(value === undefined || value === null ? '' : value);
  if (v.length > 4000000) throw httpError(400, `${field} too large`);
  if (v && !/^https?:\/\//i.test(v) && !/^data:image\//i.test(v)) throw httpError(400, `${field} must be an image URL/data URI`);
  return v;
}

function momentRandomId() {
  return crypto.randomBytes(12).toString('hex');
}
function momentPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === '_id' || k === '__v') continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}
function momentMirrorFields(moment) {
  const out = {};
  for (const [k, v] of Object.entries(moment || {})) {
    if (['_id', '__v', 'momentId'].includes(k)) continue;
    out[k] = v;
  }
  return out;
}
function momentCommentPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (['_id', '__v', 'commentId'].includes(k)) continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}
function momentCommentMirrorFields(comment) {
  const out = {};
  for (const [k, v] of Object.entries(comment || {})) {
    if (['_id', '__v', 'commentId', 'momentId'].includes(k)) continue;
    out[k] = v;
  }
  return out;
}
function momentCanView(moment, uid) {
  if (!moment) return false;
  if (String(moment.privacy || 'public') === 'public') return true;
  if (String(moment.uid || '') === uid) return true;
  return isAdminUid(uid);
}
function momentNormalizeTags(caption, rawTags) {
  let tags = [];
  if (Array.isArray(rawTags)) {
    tags = rawTags.map((x) => String(x || '').replace(/^#/, '').trim().toLowerCase()).filter(Boolean);
  } else {
    const re = /#([A-Za-z0-9_]+)/g;
    let m;
    while ((m = re.exec(String(caption || '')))) {
      const t = String(m[1] || '').toLowerCase();
      if (t) tags.push(t);
    }
  }
  return Array.from(new Set(tags)).slice(0, 30).map((t) => t.slice(0, 50));
}
function momentPrivacy(value) {
  const p = String(value || 'public');
  return ['public', 'friends', 'private'].includes(p) ? p : null;
}

function simplePublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === '_id' || k === '__v') continue;
    if (v instanceof Date) out[k] = v.toISOString();
    else out[k] = roomDateRecursive(v);
  }
  return out;
}

const APP_CONFIG = {
  host: {
    model: () => HostApplication,
    idField: 'applicationId',
    fields: ['name', 'phone', 'city', 'category', 'experience', 'agencyRef', 'social'],
  },
  bd: {
    model: () => BdApplication,
    idField: 'applicationId',
    fields: ['name', 'phone', 'city', 'experience', 'social'],
  },
  agency: {
    model: () => AgencyRequest,
    idField: 'applicationId',
    fields: ['name', 'agencyName', 'description', 'contact', 'reason', 'bdCode', 'bdUid', 'bdName'],
  },
  ban_appeal: {
    model: () => BanAppeal,
    idField: 'appealId',
    fields: ['name', 'message'],
  },
};
function appType(value) {
  const t = String(value || '').trim();
  return APP_CONFIG[t] ? t : null;
}
function appModel(t) {
  return APP_CONFIG[t].model();
}
function appPublic(doc, t) {
  const out = simplePublic(doc);
  out.id = out[APP_CONFIG[t].idField] || out.id || '';
  return out;
}

function cpWaterFields(target, now) {
  return { cpExp: (Number(target.cpExp) || 0) + 50, cpLastWater: now };
}

app.post('/api/cp/water', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const targetUid = String(b.targetUid || '').trim();
    const bondId = String(b.bondId || '').trim();
    if (!targetUid) return res.status(400).json({ ok: false, error: 'targetUid is required' });
    const out = await runTx(async (session) => {
      const target = await User.findOne({ uid: targetUid }).session(session);
      if (!target) throw httpError(404, 'user not found');
      const now = new Date();
      const fields = cpWaterFields(target, now);
      target.set(fields);
      await target.save({ session });
      let bond = null;
      if (bondId) {
        let bc = await CpBondCounter.findOne({ bondId }).session(session);
        if (!bc) bc = new CpBondCounter({ bondId, cpExp: 0, blessingsCount: 0, loveTreeWateredBy: {} });
        const watered = (bc.loveTreeWateredBy && typeof bc.loveTreeWateredBy === 'object') ? { ...bc.loveTreeWateredBy } : {};
        watered[me] = now;
        bc.set({ cpExp: (Number(bc.cpExp) || 0) + 50, loveTreeWateredBy: watered, updatedAt: now });
        await bc.save({ session });
        const fullBond = await CpBond.findOne({ bondId }).session(session);
        if (fullBond) {
          fullBond.set({ cpExp: bc.cpExp, loveTreeWateredBy: bc.loveTreeWateredBy || {}, updatedAt: now });
          await fullBond.save({ session });
        }
        bond = { bondId, cpExp: bc.cpExp, blessingsCount: Number(bc.blessingsCount) || 0, loveTreeWateredBy: bc.loveTreeWateredBy || {} };
      }
      return { targetUid, fields: { cpExp: fields.cpExp, cpLastWater: now.toISOString() }, bond };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/bless', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const targetUid = String(b.targetUid || '').trim();
    const bondId = String(b.bondId || '').trim();
    if (!targetUid) return res.status(400).json({ ok: false, error: 'targetUid is required' });
    const out = await runTx(async (session) => {
      const target = await User.findOne({ uid: targetUid }).session(session);
      if (!target) throw httpError(404, 'user not found');
      const now = new Date();
      const nextBless = (Number(target.cpBlessings) || 0) + 1;
      target.set({ cpBlessings: nextBless });
      await target.save({ session });
      let bond = null;
      if (bondId) {
        let bc = await CpBondCounter.findOne({ bondId }).session(session);
        if (!bc) bc = new CpBondCounter({ bondId, cpExp: 0, blessingsCount: 0, loveTreeWateredBy: {} });
        bc.set({ blessingsCount: (Number(bc.blessingsCount) || 0) + 1, updatedAt: now });
        await bc.save({ session });
        const fullBond = await CpBond.findOne({ bondId }).session(session);
        if (fullBond) {
          fullBond.set({ blessingsCount: bc.blessingsCount, updatedAt: now });
          await fullBond.save({ session });
        }
        bond = { bondId, cpExp: Number(bc.cpExp) || 0, blessingsCount: bc.blessingsCount, loveTreeWateredBy: bc.loveTreeWateredBy || {} };
      }
      return { targetUid, cpBlessings: nextBless, bond };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// LEGACY CP REQUESTS / PAIRS — server canonical state (cp_screen)
// ---------------------------------------------------------------------------
app.post('/api/cp/requests', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const to = String(b.to || '').trim();
    if (!to) return res.status(400).json({ ok: false, error: 'to is required' });
    if (to === me) return res.status(400).json({ ok: false, error: 'Apne aap ko request nahi bhej sakte' });
    const myDoc = await User.findOne({ uid: me }).lean();
    const toDoc = await User.findOne({ uid: to }).lean();
    if (!toDoc) return res.status(404).json({ ok: false, error: 'user not found' });
    const requestId = crypto.randomBytes(12).toString('hex');
    const now = new Date();
    const doc = new CpRequest({
      requestId, from: me, to,
      fromName: String(b.fromName || (myDoc && myDoc.name) || 'User'),
      toName: String(b.toName || toDoc.name || 'User'),
      fromGender: b.fromGender === undefined ? null : b.fromGender,
      toGender: b.toGender === undefined ? null : b.toGender,
      status: 'pending', createdAt: now,
    });
    await doc.save();
    res.json({ ok: true, id: requestId, request: cpPublic(doc) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/requests/:id/accept', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const requestId = String(req.params.id || '').trim();
    const out = await runTx(async (session) => {
      const rq = await CpRequest.findOne({ requestId }).session(session);
      if (!rq) throw httpError(404, 'request not found');
      if (rq.to !== me) throw httpError(403, 'forbidden');
      if (rq.status !== 'pending') return { error: { status: 409, message: 'Request already processed.' } };
      const meUser = await User.findOne({ uid: me }).session(session);
      const fromUser = await User.findOne({ uid: rq.from }).session(session);
      rq.status = 'accepted';
      await rq.save({ session });
      const pairId = crypto.randomBytes(12).toString('hex');
      const pair = new CpPair({
        pairId, members: [me, rq.from],
        names: [String((meUser && meUser.name) || 'User'), String(rq.fromName || (fromUser && fromUser.name) || 'User')],
        createdAt: new Date(),
      });
      await pair.save({ session });
      return { request: cpPublic(rq), pair: cpPublic(pair) };
    });
    if (out.error) return res.status(out.error.status).json({ ok: false, error: out.error.message });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/requests/:id/reject', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const requestId = String(req.params.id || '').trim();
    const out = await runTx(async (session) => {
      const rq = await CpRequest.findOne({ requestId }).session(session);
      if (!rq) throw httpError(404, 'request not found');
      if (rq.to !== me) throw httpError(403, 'forbidden');
      if (rq.status === 'pending') {
        rq.status = 'rejected';
        await rq.save({ session });
      }
      return { request: cpPublic(rq) };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/cp/pairs/:id', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const pairId = String(req.params.id || '').trim();
    const pair = await CpPair.findOne({ pairId });
    if (!pair) return res.json({ ok: true, id: pairId, deleted: false });
    if (!Array.isArray(pair.members) || !pair.members.map(String).includes(me)) return res.status(403).json({ ok: false, error: 'forbidden' });
    await CpPair.deleteOne({ pairId });
    res.json({ ok: true, id: pairId, deleted: true });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// CP PROPOSALS / BONDS — server canonical relationship state
// ---------------------------------------------------------------------------
function cpDate(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
function cpPublic(doc) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  const out = { ...o };
  for (const k of ['createdAt', 'expiresAt', 'cpSince', 'cpCooldownUntil', 'updatedAt']) {
    if (out[k] instanceof Date) out[k] = out[k].toISOString();
  }
  return out;
}
function cpUserLinkFields(user, partner, bondId, now, cooldown = null) {
  return {
    cpBondId: bondId,
    cpPartnerId: String((partner && partner.uid) || ''),
    cpUid: String((partner && partner.uid) || ''),
    cpName: String((partner && partner.name) || 'Partner'),
    cpLevel: 1,
    cpExp: 0,
    cpSince: now,
    cpCooldownUntil: cooldown,
  };
}

app.post('/api/cp/proposals', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const toUid = String(b.toUid || '').trim();
    if (!toUid) return res.status(400).json({ ok: false, error: 'toUid is required' });
    if (toUid === me) return res.status(400).json({ ok: false, error: 'Apne aap ko proposal nahi bhej sakte' });
    const out = await runTx(async (session) => {
      const myDoc = await User.findOne({ uid: me }).session(session);
      const toDoc = await User.findOne({ uid: toUid }).session(session);
      if (!myDoc || !toDoc) throw httpError(404, 'user not found');
      if (String(myDoc.cpBondId || '') || String(myDoc.cpUid || '')) return { error: { status: 409, message: 'Aapka CP pehle se bana hua hai.' } };
      if (String(toDoc.cpBondId || '') || String(toDoc.cpUid || '')) return { error: { status: 409, message: 'Yeh user pehle se CP mein hai.' } };
      const now = new Date();
      const cd = cpDate(myDoc.cpCooldownUntil);
      if (cd && cd.getTime() > now.getTime()) {
        const ms = cd.getTime() - now.getTime();
        const h = Math.floor(ms / 3600000);
        const m = Math.floor(ms / 60000) % 60;
        return { error: { status: 409, message: `Cooldown: ${h}h ${m}m baad try karein` } };
      }
      const dup = await CpProposal.findOne({ fromUid: me, toUid, status: 'pending', expiresAt: { $gt: now } }).session(session);
      if (dup) return { error: { status: 409, message: 'Aap pehle se ek proposal bhej chuke hain.' } };
      const proposalId = crypto.randomBytes(12).toString('hex');
      const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      const proposal = new CpProposal({
        proposalId, fromUid: me, toUid,
        fromName: String(myDoc.name || req.user.name || 'User'),
        toName: String(b.toName || toDoc.name || 'User'),
        ringId: String(b.ringId || ''), ringName: String(b.ringName || ''),
        ringIconUrl: String(b.ringIconUrl || ''), message: String(b.message || ''),
        status: 'pending', createdAt: now, expiresAt,
      });
      await proposal.save({ session });
      return { proposal: cpPublic(proposal) };
    });
    if (out.error) return res.status(out.error.status).json({ ok: false, error: out.error.message });
    res.json({ ok: true, id: out.proposal.proposalId, proposal: out.proposal });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/proposals/:id/accept', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const proposalId = String(req.params.id || '').trim();
    const out = await runTx(async (session) => {
      const p = await CpProposal.findOne({ proposalId }).session(session);
      if (!p) throw httpError(404, 'proposal missing');
      if (p.toUid !== me) return { error: { status: 403, message: 'not_target' } };
      if (p.status !== 'pending') return { error: { status: 409, message: 'Proposal already processed.' } };
      const now = new Date();
      const exp = cpDate(p.expiresAt);
      if (exp && exp.getTime() < now.getTime()) {
        p.status = 'expired';
        await p.save({ session });
        return { error: { status: 409, message: 'Proposal expire ho gaya (24h).' } };
      }
      const a = await User.findOne({ uid: p.fromUid }).session(session);
      const b = await User.findOne({ uid: me }).session(session);
      if (!a || !b) throw httpError(404, 'user not found');
      if (String(a.cpBondId || '') || String(a.cpUid || '')) return { error: { status: 409, message: 'Yeh user ab pehle se CP mein hai.' } };
      if (String(b.cpBondId || '') || String(b.cpUid || '')) return { error: { status: 409, message: 'Aapka CP pehle se bana hua hai.' } };
      const bondId = crypto.randomBytes(12).toString('hex');
      const bond = new CpBond({
        bondId, userA: a.uid, userB: b.uid,
        ringId: String(p.ringId || ''), ringName: String(p.ringName || ''),
        cpLevel: 1, cpExp: 0, blessingsCount: 0, cpHidden: false, loveTreeWateredBy: {}, createdAt: now,
      });
      await bond.save({ session });
      const counter = new CpBondCounter({ bondId, cpExp: 0, blessingsCount: 0, loveTreeWateredBy: {}, createdAt: now, updatedAt: now });
      await counter.save({ session });
      const fieldsA = cpUserLinkFields(a, b, bondId, now, null);
      const fieldsB = cpUserLinkFields(b, a, bondId, now, null);
      a.set(fieldsA);
      b.set(fieldsB);
      await a.save({ session });
      await b.save({ session });
      p.status = 'accepted';
      p.bondId = bondId;
      await p.save({ session });
      return {
        proposal: cpPublic(p), bond: cpPublic(bond),
        users: [{ uid: a.uid, fields: fieldsA }, { uid: b.uid, fields: fieldsB }],
      };
    });
    if (out.error) return res.status(out.error.status).json({ ok: false, error: out.error.message });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/proposals/:id/reject', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const proposalId = String(req.params.id || '').trim();
    const out = await runTx(async (session) => {
      const p = await CpProposal.findOne({ proposalId }).session(session);
      if (!p) throw httpError(404, 'proposal missing');
      if (p.toUid !== me) throw httpError(403, 'forbidden');
      if (p.status === 'pending') {
        p.status = 'rejected';
        await p.save({ session });
      }
      return { proposal: cpPublic(p) };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/expire', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const now = new Date();
    const stale = await CpProposal.find({ toUid: me, status: 'pending', expiresAt: { $lt: now } }).limit(100);
    const proposals = [];
    for (const p of stale) {
      p.status = 'expired';
      await p.save();
      proposals.push(cpPublic(p));
    }
    res.json({ ok: true, count: proposals.length, proposals });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/break', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const me = req.user.uid;
    const b = req.body || {};
    const out = await runTx(async (session) => {
      const mine = await User.findOne({ uid: me }).session(session);
      if (!mine) throw httpError(404, 'user not found');
      const partnerUid = String(mine.cpPartnerId || mine.cpUid || b.partnerUid || '').trim();
      const bondId = String(mine.cpBondId || '').trim();
      const partner = partnerUid ? await User.findOne({ uid: partnerUid }).session(session) : null;
      if (!partner && !bondId) return { error: { status: 400, message: 'Koi CP bond nahi mila' } };
      const now = new Date();
      const cooldown = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      const clearFields = { cpBondId: '', cpPartnerId: '', cpUid: '', cpName: '', cpLevel: 0, cpExp: 0, cpSince: null, cpCooldownUntil: cooldown };
      mine.set(clearFields);
      await mine.save({ session });
      const users = [{ uid: mine.uid, fields: clearFields }];
      if (partner) {
        partner.set({ cpBondId: '', cpPartnerId: '', cpUid: '', cpName: '', cpLevel: 0, cpExp: 0, cpSince: null, cpCooldownUntil: cooldown });
        await partner.save({ session });
        users.push({ uid: partner.uid, fields: { cpBondId: '', cpPartnerId: '', cpUid: '', cpName: '', cpLevel: 0, cpExp: 0, cpSince: null, cpCooldownUntil: cooldown } });
      }
      let deletedBond = false;
      if (bondId) {
        const resBond = await CpBond.deleteOne({ bondId }).session(session);
        deletedBond = !!(resBond && resBond.deletedCount);
        await CpBondCounter.deleteOne({ bondId }).session(session);
      }
      return { bondId, deletedBond, users };
    });
    if (out.error) return res.status(out.error.status).json({ ok: false, error: out.error.message });
    res.json({ ok: true, ...out });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/cp/hide', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const u = await User.findOne({ uid: req.user.uid });
    if (!u) return res.status(404).json({ ok: false, error: 'user not found' });
    const hidden = (req.body || {}).hidden !== false;
    u.set({ cpHidden: hidden });
    await u.save();
    res.json({ ok: true, fields: { cpHidden: hidden } });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ROOM CHAT MESSAGES — server canonical write, Firestore is realtime mirror
// ---------------------------------------------------------------------------
function roomMessageId() {
  return crypto.randomBytes(12).toString('hex');
}
function roomMessagePublic(doc, extra = {}) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc || {});
  return { ...o, ...extra, createdAt: o.createdAt instanceof Date ? o.createdAt.toISOString() : (o.createdAt || new Date().toISOString()) };
}
app.post('/api/rooms/:roomId/messages', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    const b = req.body || {};
    const text = String(b.text || '');
    if (!text || text.length > 2000) return res.status(400).json({ ok: false, error: 'text must be 1..2000 chars' });
    const fields = {};
    for (const [k, v] of Object.entries(b)) {
      if (['messageId', 'roomId', 'createdAt', '_id', 'updatedAt'].includes(k)) continue;
      fields[k] = v;
    }
    const isSystemReward = b.uid === 'system';
    if (isSystemReward) {
      if (b.type !== 'system' || b.roomLevelReward !== true) return res.status(403).json({ ok: false, error: 'only roomLevelReward system messages allowed' });
      const hostUid = String(b.hostUid || '').trim();
      const room = await RoomState.findOne({ roomId }).lean();
      if (!hostUid || !room || room.hostUid !== hostUid) return res.status(403).json({ ok: false, error: 'hostUid does not match room host' });
      fields.uid = 'system';
    } else {
      fields.uid = req.user.uid;
    }
    fields.type = String(fields.type || 'text');
    fields.name = String(fields.name || '');
    const messageId = roomMessageId();
    const now = new Date();
    const doc = new RoomMessage({ ...fields, messageId, roomId, createdAt: now });
    await doc.save();
    const out = roomMessagePublic(doc, { messageId, roomId });
    res.json({ ok: true, id: messageId, message: out });
  } catch (err) {
    respondError(res, err);
  }
});

app.patch('/api/rooms/:roomId/messages/:messageId', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String(req.params.roomId || '').trim();
    const messageId = String(req.params.messageId || '').trim();
    if (!roomId || roomId.length > 128 || /[\x00-\x1f\x7f]/.test(roomId)) return res.status(400).json({ ok: false, error: 'invalid roomId' });
    if (!messageId || messageId.length > 200 || /[\x00-\x1f\x7f]/.test(messageId)) return res.status(400).json({ ok: false, error: 'invalid messageId' });
    const b = req.body || {};
    const room = await RoomState.findOne({ roomId }).lean();
    const me = req.user.uid;
    const isHost = !!(room && room.hostUid && room.hostUid === me) || isAdminUid(me);
    const patch = (b.patch && typeof b.patch === 'object') ? b.patch : {};
    const addToSet = (b.addToSet && typeof b.addToSet === 'object') ? b.addToSet : {};
    for (const k of Object.keys(patch)) if (['messageId', 'roomId', 'createdAt', '_id', 'uid'].includes(k)) delete patch[k];
    for (const k of Object.keys(addToSet)) if (!['welcomed_by'].includes(k)) delete addToSet[k];
    const nonWelcomeKeys = Object.keys(patch).filter((k) => k !== 'welcomed_by');
    if (!isHost && (nonWelcomeKeys.length || Object.keys(addToSet).length)) {
      // Non-host users may only add themselves to welcomed_by (legacy welcome acknowledgement).
      const onlyWelcome = nonWelcomeKeys.length === 0 && Object.keys(addToSet).every((k) => k === 'welcomed_by');
      if (!onlyWelcome) return res.status(403).json({ ok: false, error: 'forbidden' });
      if (Array.isArray(addToSet.welcomed_by) && addToSet.welcomed_by.some((x) => String(x) !== me)) return res.status(403).json({ ok: false, error: 'can only add yourself to welcomed_by' });
      if (Array.isArray(patch.welcomed_by) && patch.welcomed_by.some((x) => String(x) !== me)) return res.status(403).json({ ok: false, error: 'can only add yourself to welcomed_by' });
    }
    if (isHost && !Object.keys(patch).length && !Object.keys(addToSet).length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    let doc = await RoomMessage.findOne({ messageId });
    if (!doc) {
      doc = new RoomMessage({ messageId, roomId, uid: '', createdAt: new Date() });
    }
    const current = doc.toObject();
    const setFields = { ...patch };
    for (const [k, vals] of Object.entries(addToSet)) {
      const arr = Array.isArray(vals) ? vals.map(String) : [String(vals)];
      const old = Array.isArray(current[k]) ? current[k].map(String) : [];
      setFields[k] = Array.from(new Set([...old, ...arr]));
    }
    doc.set({ ...setFields, updatedAt: new Date() });
    await doc.save();
    const out = roomMessagePublic(doc);
    // Return only changed fields + arrays for the Firestore mirror.
    const changed = {};
    for (const k of Object.keys(setFields)) changed[k] = out[k];
    res.json({ ok: true, id: messageId, roomId, fields: changed, message: out });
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
          return { alreadyClaimed: true, welcomeShown: true, rewardType: 'welcome_gift', wallet: rewardWallet(u), inventory: welcomeInventory(u.toObject()) };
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
          welcomeShown: true,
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
    case 'car': return 'rideEffect';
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

app.post('/api/store/equip', writeLimiter, requireAuth, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = req.user.uid;
    const b = req.body || {};
    const itemId = String(b.itemId || '').trim();
    if (!itemId || itemId.length > 200 || /[\x00-\x1f\x7f]/.test(itemId)) return res.status(400).json({ ok: false, error: 'invalid itemId' });
    const remove = b.remove === true;
    const item = await StoreItem.findOne({ itemId }).lean();
    const type = String((item && item.type) || b.type || '');
    const field = storeEquipField(type);
    if (!field) return res.status(400).json({ ok: false, error: 'unsupported equip type' });
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      const inv = welcomeInventory(u.toObject());
      const owned = inv.frameInventory.includes(itemId) || inv.itemInventory.includes(itemId);
      const meta = item && item.meta && typeof item.meta === 'object' ? item.meta : {};
      const ref = String(b.ref || meta.builtin || meta.svgaUrl || (item && item.assetUrl) || '').trim() || `fb:${itemId}`;
      if (ref.length > 4000) throw httpError(400, 'ref too long');
      const currentlyEquipped = String(u[field] || '') === ref;
      if (!owned && !(remove && currentlyEquipped)) throw httpError(403, 'item not owned');
      const now = new Date();
      const fields = { [field]: remove ? '' : ref };
      u.set(field, remove ? '' : ref);
      if (type === 'avatar_frame') {
        fields.frameId = remove ? '' : itemId;
        u.set('frameId', remove ? '' : itemId);
      }
      u.set('updatedAt', now);
      await u.save({ session });
      return { fields };
    });
    res.json({ ok: true, uid, itemId, fields: out.fields });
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

app.post('/api/admin/rooms/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const body = req.body || {};
    const rows = Array.isArray(body.rooms) ? body.rooms : body.room ? [body.room] : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'rooms[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 rooms per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const roomId = String(raw.roomId || raw.id || '').trim();
      if (!roomId) continue;
      const set = { ...raw };
      delete set._id; delete set.id; delete set.roomId; delete set.__v; delete set.createdAt;
      if (raw.hostId !== undefined && set.hostUid === undefined) set.hostUid = String(raw.hostId || '');
      delete set.hostId;
      for (const k of ['giftCoins', 'giftCount', 'grantedLevel', 'room_today', 'room_week', 'room_month', 'room_all', 'listeners', 'todayDiamonds', 'weeklyValidTargetDiamonds']) {
        if (set[k] !== undefined) set[k] = Number(set[k]) || 0;
      }
      set.updatedAt = new Date();
      await RoomState.findOneAndUpdate(
        { roomId },
        { $set: set, $setOnInsert: { roomId, createdAt: new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/profile-visits/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).visits) ? req.body.visits : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'visits[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 visits per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const ownerUid = String(raw.ownerUid || '').trim();
      const visitorUid = String(raw.visitorUid || '').trim();
      if (!ownerUid || !visitorUid) continue;
      const visitKey = String(raw.visitKey || `${ownerUid}_${visitorUid}`);
      const set = { ...raw };
      delete set._id; delete set.visitKey; delete set.id;
      set.ownerUid = ownerUid; set.visitorUid = visitorUid; set.visits = Number(set.visits) || 0;
      if (set.at) { const d = new Date(set.at); set.at = Number.isNaN(d.getTime()) ? new Date() : d; }
      await ProfileVisit.findOneAndUpdate(
        { visitKey },
        { $set: set, $setOnInsert: { visitKey, createdAt: new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/chat-counters/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).chats) ? req.body.chats : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'chats[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 chats per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const chatId = String(raw.chatId || raw.id || '').trim();
      if (!chatId) continue;
      const fields = (raw.fields && typeof raw.fields === 'object') ? raw.fields : raw;
      const set = {};
      for (const [k, v] of Object.entries(fields)) {
        if (k.startsWith('unread_')) set[k] = Number(v) || 0;
      }
      if (!Object.keys(set).length) continue;
      set.updatedAt = new Date();
      await ChatCounter.findOneAndUpdate(
        { chatId },
        { $set: set, $setOnInsert: { chatId, createdAt: new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/cp-bonds/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).bonds) ? req.body.bonds : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'bonds[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 bonds per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const bondId = String(raw.bondId || raw.id || '').trim();
      if (!bondId) continue;
      const set = {
        cpExp: Number(raw.cpExp) || 0,
        blessingsCount: Number(raw.blessingsCount) || 0,
        loveTreeWateredBy: (raw.loveTreeWateredBy && typeof raw.loveTreeWateredBy === 'object') ? raw.loveTreeWateredBy : {},
        updatedAt: new Date(),
      };
      await CpBondCounter.findOneAndUpdate(
        { bondId },
        { $set: set, $setOnInsert: { bondId, createdAt: new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      if (raw.userA || raw.userB) {
        const bondSet = { ...raw };
        delete bondSet._id; delete bondSet.id; delete bondSet.bondId; delete bondSet.__v; delete bondSet.createdAt;
        for (const dk of ['updatedAt']) {
          if (bondSet[dk] !== undefined) { const d = cpDate(bondSet[dk]); if (d) bondSet[dk] = d; }
        }
        bondSet.updatedAt = new Date();
        await CpBond.findOneAndUpdate(
          { bondId },
          { $set: bondSet, $setOnInsert: { bondId, createdAt: new Date() } },
          { upsert: true, setDefaultsOnInsert: true, runValidators: false }
        );
      }
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/cp-proposals/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).proposals) ? req.body.proposals : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'proposals[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 proposals per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const proposalId = String(raw.proposalId || raw.id || '').trim();
      if (!proposalId) continue;
      const set = { ...raw };
      delete set._id; delete set.id; delete set.proposalId; delete set.__v; delete set.createdAt;
      for (const dk of ['expiresAt']) {
        if (set[dk] !== undefined) { const d = cpDate(set[dk]); if (d) set[dk] = d; }
      }
      await CpProposal.findOneAndUpdate(
        { proposalId },
        { $set: set, $setOnInsert: { proposalId, createdAt: new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/cp-requests/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).requests) ? req.body.requests : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'requests[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 requests per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const requestId = String(raw.requestId || raw.id || '').trim();
      if (!requestId) continue;
      const set = { ...raw };
      delete set._id; delete set.id; delete set.requestId; delete set.__v; delete set.createdAt;
      if (set.createdAt === undefined) { /* setOnInsert */ }
      await CpRequest.findOneAndUpdate(
        { requestId },
        { $set: set, $setOnInsert: { requestId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/cp-pairs/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).pairs) ? req.body.pairs : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'pairs[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 pairs per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const pairId = String(raw.pairId || raw.id || '').trim();
      if (!pairId) continue;
      const set = { ...raw };
      delete set._id; delete set.id; delete set.pairId; delete set.__v; delete set.createdAt;
      await CpPair.findOneAndUpdate(
        { pairId },
        { $set: set, $setOnInsert: { pairId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/chats/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).chats) ? req.body.chats : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'chats[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 chats per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const chatId = String(raw.chatId || raw.id || '').trim();
      if (!chatId) continue;
      const set = chatImportFields(raw);
      delete set.createdAt;
      const onInsert = { chatId, createdAt: cpDate(raw.createdAt) || new Date() };
      if (Array.isArray(raw.members)) set.members = raw.members.map(String);
      else {
        const parts = chatId.split('_').filter(Boolean);
        if (parts.length === 2) onInsert.members = parts;
      }
      if (!set.members) continue;
      await Chat.findOneAndUpdate(
        { chatId },
        { $set: set, $setOnInsert: onInsert },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/chat-messages/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).messages) ? req.body.messages : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'messages[] required' });
    if (rows.length > 5000) return res.status(400).json({ ok: false, error: 'max 5000 messages per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const chatId = String(raw.chatId || '').trim();
      const messageId = String(raw.messageId || raw.id || '').trim();
      if (!chatId || !messageId) continue;
      const messageKey = `${chatId}::${messageId}`;
      const set = chatImportFields(raw);
      delete set.createdAt;
      await ChatMessage.findOneAndUpdate(
        { messageKey },
        { $set: set, $setOnInsert: { messageKey, chatId, messageId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/inbox-messages/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).messages) ? req.body.messages : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'messages[] required' });
    if (rows.length > 5000) return res.status(400).json({ ok: false, error: 'max 5000 messages per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const ownerUid = String(raw.ownerUid || raw.toUid || '').trim();
      const messageId = String(raw.messageId || raw.id || '').trim();
      if (!ownerUid || !messageId) continue;
      const inboxKey = `${ownerUid}::${messageId}`;
      const set = chatImportFields(raw);
      delete set.createdAt;
      await InboxMessage.findOneAndUpdate(
        { inboxKey },
        { $set: set, $setOnInsert: { inboxKey, ownerUid, messageId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/blocked-users/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).blocked) ? req.body.blocked : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'blocked[] required' });
    if (rows.length > 5000) return res.status(400).json({ ok: false, error: 'max 5000 records per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const ownerUid = String(raw.ownerUid || '').trim();
      const targetUid = String(raw.targetUid || raw.uid || '').trim();
      if (!ownerUid || !targetUid) continue;
      const blockKey = `${ownerUid}::${targetUid}`;
      await BlockedUser.findOneAndUpdate(
        { blockKey },
        {
          $set: {
            uid: targetUid,
            name: String(raw.name || ''),
            avatar: String(raw.avatar || ''),
            blockedAt: cpDate(raw.blockedAt) || new Date(),
          },
          $setOnInsert: { blockKey, ownerUid, targetUid },
        },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/rooms-full/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).rooms) ? req.body.rooms : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'rooms[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 rooms per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const roomId = String(raw.roomId || raw.id || '').trim();
      if (!roomId) continue;
      const set = roomImportDates({ ...raw }, '');
      for (const k of ['_id', 'id', '__v', 'roomId']) delete set[k];
      await Room.findOneAndUpdate(
        { roomId },
        { $set: set, $setOnInsert: { roomId } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      const hostId = String(raw.hostId || raw.hostUid || '');
      if (hostId) {
        await RoomState.findOneAndUpdate(
          { roomId },
          {
            $set: { hostUid: hostId },
            $setOnInsert: { roomId, giftCoins: 0, giftCount: 0, grantedLevel: 1, room_today: 0, room_week: 0, room_month: 0, room_all: 0 },
          },
          { upsert: true, setDefaultsOnInsert: true, runValidators: false }
        );
      }
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/room-followers/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).followers) ? req.body.followers : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'followers[] required' });
    if (rows.length > 5000) return res.status(400).json({ ok: false, error: 'max 5000 rows per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const roomId = String(raw.roomId || '').trim();
      const uid = String(raw.uid || '').trim();
      if (!roomId || !uid) continue;
      const followKey = `${roomId}::${uid}`;
      await RoomFollower.findOneAndUpdate(
        { followKey },
        {
          $set: { name: String(raw.name || 'Guest') },
          $setOnInsert: { followKey, roomId, uid, createdAt: cpDate(raw.createdAt) || new Date() },
        },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/room-kicks/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).kicks) ? req.body.kicks : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'kicks[] required' });
    if (rows.length > 5000) return res.status(400).json({ ok: false, error: 'max 5000 rows per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const roomId = String(raw.roomId || '').trim();
      const uid = String(raw.uid || '').trim();
      if (!roomId || !uid) continue;
      const kickKey = `${roomId}::${uid}`;
      await RoomKick.findOneAndUpdate(
        { kickKey },
        {
          $set: {
            name: String(raw.name || ''),
            by: String(raw.by || ''),
            ban: raw.ban === true,
            minutes: Number(raw.minutes) || 15,
            until: cpDate(raw.until) || new Date(Date.now() + 15 * 60 * 1000),
          },
          $setOnInsert: { kickKey, roomId, uid, createdAt: cpDate(raw.createdAt) || new Date() },
        },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/rooms/delete', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const roomId = String((req.body || {}).roomId || '').trim();
    if (!roomId) return res.status(400).json({ ok: false, error: 'roomId is required' });
    const [room, state, kicks, followers, messages] = await Promise.all([
      Room.deleteOne({ roomId }),
      RoomState.deleteOne({ roomId }),
      RoomKick.deleteMany({ roomId }),
      RoomFollower.deleteMany({ roomId }),
      RoomMessage.deleteMany({ roomId }),
    ]);
    res.json({
      ok: true,
      roomId,
      deleted: {
        room: (room && room.deletedCount) || 0,
        state: (state && state.deletedCount) || 0,
        kicks: (kicks && kicks.deletedCount) || 0,
        followers: (followers && followers.deletedCount) || 0,
        messages: (messages && messages.deletedCount) || 0,
      },
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/moments/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).moments) ? req.body.moments : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'moments[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 moments per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const momentId = String(raw.momentId || raw.id || '').trim();
      if (!momentId) continue;
      const set = { ...raw };
      for (const k of ['_id', 'id', 'momentId', '__v']) delete set[k];
      for (const k of ['createdAt', 'updatedAt']) if (set[k] !== undefined) set[k] = cpDate(set[k]) || new Date();
      delete set.createdAt;
      if (set.likedBy !== undefined && !Array.isArray(set.likedBy)) set.likedBy = [];
      if (set.likeCount === undefined) set.likeCount = Array.isArray(set.likedBy) ? set.likedBy.length : 0;
      await Moment.findOneAndUpdate(
        { momentId },
        { $set: set, $setOnInsert: { momentId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/moment-comments/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).comments) ? req.body.comments : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'comments[] required' });
    if (rows.length > 5000) return res.status(400).json({ ok: false, error: 'max 5000 comments per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const momentId = String(raw.momentId || '').trim();
      const commentId = String(raw.commentId || raw.id || '').trim();
      if (!momentId || !commentId) continue;
      const set = { ...raw };
      for (const k of ['_id', 'id', 'commentId', 'momentId', '__v']) delete set[k];
      if (set.createdAt !== undefined) set.createdAt = cpDate(set.createdAt) || new Date();
      delete set.createdAt;
      await MomentComment.findOneAndUpdate(
        { commentId },
        { $set: set, $setOnInsert: { commentId, momentId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/moments/delete', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const momentId = String((req.body || {}).momentId || '').trim();
    if (!momentId) return res.status(400).json({ ok: false, error: 'momentId is required' });
    const [moment, comments] = await Promise.all([
      Moment.deleteOne({ momentId }),
      MomentComment.deleteMany({ momentId }),
    ]);
    res.json({
      ok: true,
      momentId,
      deleted: { moment: (moment && moment.deletedCount) || 0, comments: (comments && comments.deletedCount) || 0 },
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/admin/issue-reports', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
    const status = String(req.query.status || '').trim();
    const uid = String(req.query.uid || '').trim();
    const filter = {};
    if (status) filter.status = status;
    if (uid) filter.uid = uid;
    const rows = await IssueReport.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    const reports = rows.map((r) => ({ ...simplePublic(r), id: r.issueReportId }));
    res.json({ ok: true, count: reports.length, reports });
  } catch (err) {
    respondError(res, err);
  }
});

app.patch('/api/admin/issue-reports/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id || id.length > 200) return res.status(400).json({ ok: false, error: 'invalid id' });
    const b = req.body || {};
    const status = String(b.status || '').trim();
    if (!['open', 'resolved', 'rejected', 'review'].includes(status)) return res.status(400).json({ ok: false, error: 'invalid status' });
    const now = new Date();
    const updates = { status, updatedAt: now };
    if (status === 'resolved' || status === 'rejected') {
      updates.resolvedAt = now;
      updates.resolvedBy = req.user.uid;
    } else {
      updates.resolvedAt = null;
      updates.resolvedBy = '';
    }
    const doc = await IssueReport.findOneAndUpdate({ issueReportId: id }, { $set: updates }, { new: true, lean: true });
    if (!doc) return res.status(404).json({ ok: false, error: 'report not found' });
    const fields = { status: doc.status, updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : doc.updatedAt };
    if (doc.resolvedAt) fields.resolvedAt = doc.resolvedAt instanceof Date ? doc.resolvedAt.toISOString() : doc.resolvedAt;
    fields.resolvedBy = doc.resolvedBy || '';
    res.json({ ok: true, id, fields, report: { ...simplePublic(doc), id } });
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/admin/reports', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
    const rows = await Report.find({}).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ ok: true, count: rows.length, reports: rows.map((r) => ({ ...simplePublic(r), id: r.reportId })) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/issue-reports/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).reports) ? req.body.reports : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'reports[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 reports per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const issueReportId = String(raw.issueReportId || raw.id || '').trim();
      if (!issueReportId) continue;
      const set = { ...raw };
      for (const k of ['_id', 'id', 'issueReportId', '__v']) delete set[k];
      for (const k of ['createdAt', 'updatedAt', 'resolvedAt']) if (set[k] !== undefined) set[k] = set[k] ? (cpDate(set[k]) || null) : null;
      delete set.createdAt;
      await IssueReport.findOneAndUpdate(
        { issueReportId },
        { $set: set, $setOnInsert: { issueReportId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/reports/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = Array.isArray((req.body || {}).reports) ? req.body.reports : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'reports[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 reports per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const reportId = String(raw.reportId || raw.id || '').trim();
      if (!reportId) continue;
      const set = { ...raw };
      for (const k of ['_id', 'id', 'reportId', '__v']) delete set[k];
      for (const k of ['createdAt', 'updatedAt']) if (set[k] !== undefined) set[k] = cpDate(set[k]) || new Date();
      delete set.createdAt;
      await Report.findOneAndUpdate(
        { reportId },
        { $set: set, $setOnInsert: { reportId, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/issue-reports/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const d = await IssueReport.deleteOne({ issueReportId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/reports/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const d = await Report.deleteOne({ reportId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/room-invites/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const d = await RoomInvite.deleteOne({ inviteId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/gift-events/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const d = await GiftEvent.deleteOne({ eventId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/gift-broadcasts/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const d = await GiftBroadcast.deleteOne({ broadcastId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/admin/applications/:type', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const t = appType(req.params.type);
    if (!t) return res.status(400).json({ ok: false, error: 'invalid type' });
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
    const status = String(req.query.status || '').trim();
    const filter = status ? { status } : {};
    const rows = await appModel(t).find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ ok: true, count: rows.length, applications: rows.map((r) => appPublic(r, t)) });
  } catch (err) {
    respondError(res, err);
  }
});

app.patch('/api/admin/applications/:type/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const t = appType(req.params.type);
    if (!t) return res.status(400).json({ ok: false, error: 'invalid type' });
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const b = req.body || {};
    const status = String(b.status || '').trim();
    const allowed = t === 'ban_appeal' ? ['pending', 'resolved', 'rejected'] : ['pending', 'approved', 'rejected'];
    if (!allowed.includes(status)) return res.status(400).json({ ok: false, error: 'invalid status' });
    const cfg = APP_CONFIG[t];
    const out = await runTx(async (session) => {
      const now = new Date();
      const doc = await appModel(t).findOne({ [cfg.idField]: id }).session(session);
      if (!doc) throw httpError(404, 'application not found');
      const updates = { status, updatedAt: now };
      let userFields = null;
      let deletedUserFields = [];
      let agency = null;
      if (t === 'ban_appeal') {
        updates.resolvedAt = status === 'resolved' || status === 'rejected' ? now : null;
        updates.resolvedBy = status === 'resolved' || status === 'rejected' ? req.user.uid : '';
        if (status === 'resolved') {
          const u = await User.findOne({ uid: id }).session(session);
          if (u) {
            await User.updateOne({ uid: id }, { $set: { banned: false, updatedAt: now }, $unset: { bannedUntil: 1, banReason: 1 } }, { session });
            userFields = { banned: false };
            deletedUserFields = ['bannedUntil', 'banReason'];
          }
        }
      } else {
        updates.reviewedAt = now;
        updates.reviewedBy = req.user.uid;
        if (status === 'rejected' && b.rejectReason !== undefined) updates.rejectReason = String(b.rejectReason || '').slice(0, 500);
        if (t === 'host' && status === 'approved') {
          const u = await User.findOne({ uid: doc.uid }).session(session);
          if (u) {
            u.set({ isHost: true, hostApprovedAt: now, updatedAt: now });
            await u.save({ session });
            userFields = { isHost: true, hostApprovedAt: now.toISOString() };
          }
        }
        if (t === 'agency') {
          if (status === 'approved') {
            const agencyId = String(b.agencyId || doc.agencyId || '').trim() || `AG${Date.now().toString(36).toUpperCase()}`;
            const bdId = String(b.bdId || doc.bdId || '').trim() || `BD${Date.now().toString(36).toUpperCase()}`;
            updates.agencyId = agencyId;
            updates.bdId = bdId;
            const agencyName = String(doc.agencyName || doc.name || 'Agency');
            await Agency.findOneAndUpdate(
              { agencyId },
              {
                $set: {
                  name: agencyName,
                  bdId,
                  bdCode: String(doc.bdCode || ''),
                  ownerUid: String(doc.uid || ''),
                  contact: String(doc.contact || ''),
                  description: String(doc.description || ''),
                  status: 'approved',
                  commission: 5,
                  members: 1,
                  rating: 0,
                  approvedBy: req.user.uid,
                  updatedAt: now,
                },
                $setOnInsert: { agencyId, createdAt: now },
              },
              { session, upsert: true, setDefaultsOnInsert: true, runValidators: false }
            );
            agency = {
              id,
              agencyId,
              bdId,
              bdCode: String(doc.bdCode || ''),
              name: agencyName,
              ownerUid: String(doc.uid || ''),
              contact: String(doc.contact || ''),
              description: String(doc.description || ''),
              status: 'approved',
              commission: 5,
              members: 1,
              rating: 0,
            };
            const u = await User.findOne({ uid: doc.uid }).session(session);
            if (u) {
              u.set({ agency: agencyName, agencyStatus: 'approved', updatedAt: now });
              await u.save({ session });
              userFields = { agency: agencyName, agencyStatus: 'approved' };
            }
          } else if (status === 'rejected') {
            const u = await User.findOne({ uid: doc.uid }).session(session);
            if (u) {
              u.set({ agencyStatus: 'rejected', updatedAt: now });
              await u.save({ session });
              userFields = { agencyStatus: 'rejected' };
            }
          }
        }
      }
      doc.set(updates);
      await doc.save({ session });
      return { doc, userFields, deletedUserFields, agency };
    });
    const application = appPublic(out.doc, t);
    const fields = {};
    for (const k of ['status', 'reviewedAt', 'reviewedBy', 'rejectReason', 'resolvedAt', 'resolvedBy', 'agencyId', 'bdId', 'updatedAt']) {
      if (application[k] !== undefined) fields[k] = application[k];
    }
    res.json({
      ok: true,
      id,
      type: t,
      fields,
      application,
      ...(out.userFields ? { userFields: out.userFields } : {}),
      ...(out.deletedUserFields.length ? { deletedUserFields: out.deletedUserFields } : {}),
      ...(out.agency ? { agency: out.agency } : {}),
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/applications/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const t = appType(b.type);
    if (!t) return res.status(400).json({ ok: false, error: 'invalid type' });
    const rows = Array.isArray(b.applications) ? b.applications : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'applications[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 rows per import' });
    const cfg = APP_CONFIG[t];
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw[cfg.idField] || raw.id || '').trim();
      if (!id) continue;
      const set = { ...raw };
      for (const k of ['_id', 'id', cfg.idField, '__v']) delete set[k];
      for (const k of ['createdAt', 'updatedAt', 'reviewedAt', 'resolvedAt']) {
        if (set[k] !== undefined) set[k] = set[k] ? (cpDate(set[k]) || null) : null;
      }
      delete set.createdAt;
      await appModel(t).findOneAndUpdate(
        { [cfg.idField]: id },
        { $set: set, $setOnInsert: { [cfg.idField]: id, createdAt: cpDate(raw.createdAt) || new Date() } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, type: t, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/logs', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const action = String(b.action || '').trim();
    if (!action || action.length > 120) return res.status(400).json({ ok: false, error: 'action required' });
    const now = new Date();
    const logId = momentRandomId();
    const doc = new AdminLog({
      logId,
      adminUid: req.user.uid,
      adminEmail: String(req.user.email || ''),
      action,
      targetId: String(b.targetId || '').slice(0, 200),
      targetUid: String(b.targetUid || '').slice(0, 200),
      details: b.details === undefined || b.details === null ? b.details || null : String(b.details).slice(0, 2000),
      createdAt: now,
    });
    await doc.save();
    const log = simplePublic(doc);
    res.json({ ok: true, id: logId, log, fields: { adminUid: log.adminUid, adminEmail: log.adminEmail, action: log.action, targetId: log.targetId, targetUid: log.targetUid, details: log.details, createdAt: log.createdAt } });
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/admin/logs', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
    const rows = await AdminLog.find({}).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ ok: true, count: rows.length, logs: rows.map((r) => ({ ...simplePublic(r), id: r.logId })) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/users/:uid/balance', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = String(req.params.uid || '').trim();
    if (!uid) return res.status(400).json({ ok: false, error: 'invalid uid' });
    const b = req.body || {};
    if (b.coins === undefined && b.diamonds === undefined && b.addCoins === undefined && b.addDiamonds === undefined) {
      return res.status(400).json({ ok: false, error: 'coins, diamonds, addCoins or addDiamonds required' });
    }
    for (const k of ['coins', 'diamonds', 'addCoins', 'addDiamonds']) {
      if (b[k] !== undefined && !Number.isFinite(Number(b[k]))) return res.status(400).json({ ok: false, error: `${k} must be a number` });
    }
    const out = await runTx(async (session) => {
      const u = await User.findOne({ uid }).session(session);
      if (!u) throw httpError(404, 'user not found');
      const oldCoins = Math.trunc(Number(u.coins) || 0);
      const oldDiamonds = Math.trunc(Number(u.diamonds) || 0);
      const newCoins = b.addCoins !== undefined ? Math.max(0, oldCoins + Math.trunc(Number(b.addCoins))) : (b.coins === undefined ? oldCoins : Math.trunc(Number(b.coins)));
      const newDiamonds = b.addDiamonds !== undefined ? Math.max(0, oldDiamonds + Math.trunc(Number(b.addDiamonds))) : (b.diamonds === undefined ? oldDiamonds : Math.trunc(Number(b.diamonds)));
      if (!Number.isFinite(newCoins) || newCoins < 0 || !Number.isFinite(newDiamonds) || newDiamonds < 0) throw httpError(400, 'invalid balance');
      const dCoins = newCoins - oldCoins;
      const dDiamonds = newDiamonds - oldDiamonds;
      if (!dCoins && !dDiamonds) return { u, oldCoins, oldDiamonds, dCoins, dDiamonds, txs: [] };
      const now = new Date();
      u.set({ coins: newCoins, diamonds: newDiamonds, updatedAt: now });
      await u.save({ session });
      const rows = [];
      if (dCoins) rows.push({ uid, type: 'admin_adjust', currency: 'coins', amount: dCoins, balanceAfter: newCoins, idempotencyKey: `admin_adjust:${crypto.randomUUID()}:coins`, meta: { note: String(b.note || '').slice(0, 500), adminUid: req.user.uid } });
      if (dDiamonds) rows.push({ uid, type: 'admin_adjust', currency: 'diamonds', amount: dDiamonds, balanceAfter: newDiamonds, idempotencyKey: `admin_adjust:${crypto.randomUUID()}:diamonds`, meta: { note: String(b.note || '').slice(0, 500), adminUid: req.user.uid } });
      const txs = await Transaction.create(rows, { session, ordered: true });
      return { u, oldCoins, oldDiamonds, dCoins, dDiamonds, txs };
    });
    res.json({
      ok: true,
      uid,
      wallet: { coins: Number(out.u.coins) || 0, diamonds: Number(out.u.diamonds) || 0 },
      deltas: { coins: out.dCoins, diamonds: out.dDiamonds },
      transactions: out.txs,
      fields: { coins: Number(out.u.coins) || 0, diamonds: Number(out.u.diamonds) || 0, updatedAt: new Date().toISOString() },
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/applications/:type/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const t = appType(req.params.type);
    if (!t) return res.status(400).json({ ok: false, error: 'invalid type' });
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const cfg = APP_CONFIG[t];
    const d = await appModel(t).deleteOne({ [cfg.idField]: id });
    res.json({ ok: true, id, type: t, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/agencies/:agencyId', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const agencyId = String(req.params.agencyId || '').trim();
    if (!agencyId) return res.status(400).json({ ok: false, error: 'invalid agencyId' });
    const d = await Agency.deleteOne({ agencyId });
    res.json({ ok: true, agencyId, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/logs/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const d = await AdminLog.deleteOne({ logId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/logs/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const rows = Array.isArray(b.logs) ? b.logs : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'logs[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 rows per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const logId = String(raw.logId || raw.id || '').trim() || momentRandomId();
      const createdAt = cpDate(raw.createdAt) || new Date();
      const details = raw.details === undefined || raw.details === null ? null : String(raw.details).slice(0, 2000);
      await AdminLog.findOneAndUpdate(
        { logId },
        {
          $set: {
            adminUid: String(raw.adminUid || ''),
            adminEmail: String(raw.adminEmail || ''),
            action: String(raw.action || '').slice(0, 120),
            targetId: String(raw.targetId || '').slice(0, 200),
            targetUid: String(raw.targetUid || '').slice(0, 200),
            details,
            createdAt,
          },
          $setOnInsert: { logId },
        },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

const ADMIN_USER_STRING_LIMITS = {
  name: 120, username: 60, gender: 20, country: 60, bio: 1000, phone: 30, language: 20,
  hostStatus: 20, loginType: 20, banReason: 500, vipReason: 200, avatar: 4000000, photoUrl: 4000000,
};
const ADMIN_USER_BOOL_FIELDS = ['canGoLive', 'isHost', 'onboarded', 'welcomeShown', 'banned', 'deleted'];
const ADMIN_USER_NUM_FIELDS = ['vipLevel', 'age'];
const ADMIN_USER_DATE_FIELDS = ['vipExpiresAt', 'vipExpiry', 'vipUntil', 'bannedAt', 'bannedUntil', 'deletedAt', 'hostApprovedAt', 'dob'];

app.get('/api/admin/users/:uid', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = String(req.params.uid || '').trim();
    if (!uid) return res.status(400).json({ ok: false, error: 'invalid uid' });
    const user = await User.findOne({ uid }).lean();
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    res.json({ ok: true, user });
  } catch (err) {
    respondError(res, err);
  }
});

app.patch('/api/admin/users/:uid', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = String(req.params.uid || '').trim();
    if (!uid) return res.status(400).json({ ok: false, error: 'invalid uid' });
    const b = req.body || {};
    const keys = Object.keys(b);
    if (!keys.length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    for (const k of keys) {
      if (!(k in ADMIN_USER_STRING_LIMITS) && !ADMIN_USER_BOOL_FIELDS.includes(k) && !ADMIN_USER_NUM_FIELDS.includes(k) && !ADMIN_USER_DATE_FIELDS.includes(k)) {
        return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
      }
    }
    const target = await User.findOne({ uid }).lean();
    if (!target) return res.status(404).json({ ok: false, error: 'user not found' });
    if ((b.banned === true || b.deleted === true) && (isAdminUid(uid) || isAdminEmail(target.email))) {
      return res.status(400).json({ ok: false, error: 'cannot ban or delete an admin account' });
    }
    if (req.user && req.user.uid === uid && (b.banned === true || b.deleted === true)) {
      return res.status(400).json({ ok: false, error: 'cannot ban or delete your own account' });
    }
    const now = new Date();
    const set = { updatedAt: now };
    const unset = {};
    for (const k of keys) {
      const raw = b[k];
      if (k in ADMIN_USER_STRING_LIMITS) {
        const v = String(raw === undefined || raw === null ? '' : raw);
        if (v.length > ADMIN_USER_STRING_LIMITS[k]) return res.status(400).json({ ok: false, error: `${k} too long` });
        if (k === 'name') {
          const nm = v.trim();
          if (!nm) return res.status(400).json({ ok: false, error: 'name cannot be empty' });
          set.name = nm;
        } else if (k === 'banReason') {
          set[k] = v.slice(0, 500);
        } else if (k === 'vipReason') {
          set[k] = v.slice(0, 200);
        } else {
          set[k] = v;
        }
      } else if (ADMIN_USER_BOOL_FIELDS.includes(k)) {
        if (typeof raw !== 'boolean') return res.status(400).json({ ok: false, error: `${k} must be boolean` });
        set[k] = raw;
      } else if (ADMIN_USER_NUM_FIELDS.includes(k)) {
        const n = Number(raw);
        if (!Number.isFinite(n)) return res.status(400).json({ ok: false, error: `invalid ${k}` });
        if (k === 'vipLevel' && (n < 0 || n > 100)) return res.status(400).json({ ok: false, error: 'vipLevel out of range' });
        if (k === 'age' && (n < 1 || n > 150)) return res.status(400).json({ ok: false, error: 'age out of range' });
        set[k] = Math.trunc(n);
      } else if (ADMIN_USER_DATE_FIELDS.includes(k)) {
        if (raw === null || raw === '') {
          unset[k] = 1;
        } else {
          const d = cpDate(raw);
          if (!d) return res.status(400).json({ ok: false, error: `invalid ${k}` });
          set[k] = d;
        }
      }
    }
    // Cascades: unban clears ban details; restore clears deletedAt; VIP expiry keeps both fields in sync.
    if (b.banned === false) {
      for (const k of ['bannedAt', 'bannedUntil', 'banReason']) { delete set[k]; unset[k] = 1; }
    }
    if (b.deleted === false) { delete set.deletedAt; unset.deletedAt = 1; }
    if (b.isHost === true && !('hostApprovedAt' in set) && !('hostApprovedAt' in unset)) set.hostApprovedAt = now;
    if ('vipExpiresAt' in b || 'vipExpiry' in b) {
      const exp = set.vipExpiresAt || set.vipExpiry || null;
      if (exp) { set.vipExpiresAt = exp; set.vipExpiry = exp; }
      else {
        delete set.vipExpiresAt; delete set.vipExpiry;
        unset.vipExpiresAt = 1; unset.vipExpiry = 1;
      }
    }
    for (const k of Object.keys(unset)) delete set[k];
    const update = { $set: set };
    if (Object.keys(unset).length) update.$unset = unset;
    const u = await User.findOneAndUpdate({ uid }, update, { new: true, lean: true });
    if (!u) return res.status(404).json({ ok: false, error: 'user not found' });
    const fields = {};
    for (const [k, v] of Object.entries(set)) {
      if (k === 'updatedAt') continue;
      fields[k] = v instanceof Date ? v.toISOString() : v;
    }
    const updatedOut = u.updatedAt ? new Date(u.updatedAt) : now;
    fields.updatedAt = updatedOut.toISOString();
    res.json({ ok: true, uid, fields, deletedFields: Object.keys(unset), user: u });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/users/:uid', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = String(req.params.uid || '').trim();
    if (!uid) return res.status(400).json({ ok: false, error: 'invalid uid' });
    const target = await User.findOne({ uid }).lean();
    if (!target) return res.status(404).json({ ok: false, error: 'user not found' });
    if (isAdminUid(uid) || isAdminEmail(target.email)) return res.status(400).json({ ok: false, error: 'cannot delete an admin account' });
    if (req.user && req.user.uid === uid) return res.status(400).json({ ok: false, error: 'cannot delete your own account' });
    const d = await User.deleteOne({ uid });
    res.json({ ok: true, uid, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ADMIN — rank payouts (atomic, idempotent key) + withdrawals state machine
// ---------------------------------------------------------------------------
app.get('/api/admin/rank-payouts', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 40, 1), 200);
    const rows = await RankPayout.find({}).sort({ paidAt: -1 }).limit(limit).lean();
    res.json({ ok: true, count: rows.length, payouts: rows.map((r) => ({ ...simplePublic(r), id: r.payoutKey })) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/rank-payouts/pay', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const key = String(b.key || '').trim();
    if (!key || key.length > 120 || /[\x00-\x1f\x7f]/.test(key)) return res.status(400).json({ ok: false, error: 'invalid key' });
    const tab = Math.trunc(Number(b.tab) || 0);
    const period = Math.trunc(Number(b.period) || 0);
    if (tab < 0 || tab > 3 || period < 0 || period > 2) return res.status(400).json({ ok: false, error: 'invalid tab/period' });
    const winnersRaw = Array.isArray(b.winners) ? b.winners : [];
    if (!winnersRaw.length) return res.status(400).json({ ok: false, error: 'winners[] required' });
    if (winnersRaw.length > 20) return res.status(400).json({ ok: false, error: 'too many winners' });
    const winners = [];
    for (const raw of winnersRaw) {
      const uid = String((raw && raw.uid) || '').trim();
      if (!uid) return res.status(400).json({ ok: false, error: 'winners uid required' });
      const amt = Math.trunc(Number(raw.coins));
      if (!Number.isFinite(amt) || amt <= 0 || amt > 100000000) {
        return res.status(400).json({ ok: false, error: `invalid coins for ${uid}` });
      }
      if (winners.some((w) => w.uid === uid)) return res.status(400).json({ ok: false, error: 'duplicate winner uid' });
      winners.push({ uid, name: String(raw.name || uid).slice(0, 80), coins: amt });
    }
    const out = await runTx(async (session) => {
      const now = new Date();
      const existing = await RankPayout.findOne({ payoutKey: key }).session(session);
      if (existing) throw httpError(409, 'rank payout already paid for this key');
      const paidBy = (req.user && req.user.uid) || 'admin_key';
      const payouts = [];
      const txRows = [];
      let total = 0;
      for (const w of winners) {
        const u = await User.findOne({ uid: w.uid }).session(session);
        if (!u) throw httpError(404, `user not found: ${w.uid}`);
        const oldCoins = Math.trunc(Number(u.coins) || 0);
        const newCoins = oldCoins + w.coins;
        u.set({ coins: newCoins, updatedAt: now });
        await u.save({ session });
        total += w.coins;
        payouts.push({ uid: w.uid, name: w.name, awarded: w.coins, coins: newCoins, balanceAfter: newCoins });
        txRows.push({
          uid: w.uid, type: 'rank_payout', currency: 'coins', amount: w.coins, balanceAfter: newCoins,
          idempotencyKey: `rank_payout:${key}:${w.uid}`, meta: { key, tab, period, rank: payouts.length },
        });
      }
      const doc = new RankPayout({ payoutKey: key, tab, period, winners, total, paidAt: now, paidBy });
      await doc.save({ session });
      if (txRows.length) await Transaction.create(txRows, { session, ordered: true });
      return { now, payouts, total, winners, paidBy };
    });
    const paidAt = out.now.toISOString();
    const fields = { tab, period, winners: out.winners, total: out.total, paidAt, paidBy: out.paidBy };
    res.json({ ok: true, key, total: out.total, payouts: out.payouts, paidAt, fields });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/rank-payouts/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const rows = Array.isArray(b.payouts) ? b.payouts : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'payouts[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 rows per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const payoutKey = String(raw.payoutKey || raw.id || '').trim();
      if (!payoutKey) continue;
      const set = { ...raw };
      delete set._id; delete set.id; delete set.payoutKey; delete set.__v;
      if (set.tab !== undefined) set.tab = Math.trunc(Number(set.tab) || 0);
      if (set.period !== undefined) set.period = Math.trunc(Number(set.period) || 0);
      if (set.total !== undefined) set.total = Number(set.total) || 0;
      if (Array.isArray(set.winners)) {
        set.winners = set.winners.map((w) => ({ uid: String((w && w.uid) || ''), name: String((w && w.name) || ''), coins: Number((w && w.coins) || 0) }));
      }
      set.paidAt = cpDate(raw.paidAt) || new Date();
      await RankPayout.findOneAndUpdate(
        { payoutKey },
        { $set: set, $setOnInsert: { payoutKey } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/rank-payouts/:key', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const key = String(req.params.key || '').trim();
    if (!key) return res.status(400).json({ ok: false, error: 'invalid key' });
    const d = await RankPayout.deleteOne({ payoutKey: key });
    res.json({ ok: true, key, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/admin/withdrawals', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 150, 1), 500);
    const status = String(req.query.status || '').trim();
    const filter = status ? { status } : {};
    const rows = await Withdrawal.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ ok: true, count: rows.length, withdrawals: rows.map((r) => ({ ...simplePublic(r), id: r.withdrawalId })) });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/withdrawals/:id/decide', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const target = String((req.body || {}).status || '').trim();
    if (!['paid', 'rejected'].includes(target)) return res.status(400).json({ ok: false, error: 'status must be paid or rejected' });
    const out = await runTx(async (session) => {
      const doc = await Withdrawal.findOne({ withdrawalId: id }).session(session);
      if (!doc) throw httpError(404, 'withdrawal not found');
      const cur = String(doc.status || 'pending');
      if (cur !== 'pending') throw httpError(409, `withdrawal already ${cur}`);
      const now = new Date();
      const handledBy = (req.user && req.user.uid) || 'admin_key';
      let refund = null;
      // App withdrawal requests hold Diamonds at request time; reject must
      // return them atomically with the status change. Legacy/imported rows
      // (no holdApplied flag) keep the old behaviour — no wallet mutation.
      if (target === 'rejected' && doc.holdApplied === true && doc.refunded !== true) {
        const amount = Number(doc.diamonds) || 0;
        if (amount > 0) {
          const u = await User.findOne({ uid: doc.uid }).session(session);
          if (!u) throw httpError(404, 'user not found for refund');
          u.diamonds = (Number(u.diamonds) || 0) + amount;
          await u.save({ session });
          await Transaction.create(
            [
              {
                uid: doc.uid,
                type: 'withdraw_refund',
                currency: 'diamonds',
                amount,
                balanceAfter: u.diamonds,
                idempotencyKey: `wdrefund:${doc.withdrawalId}`,
                meta: { withdrawalId: doc.withdrawalId },
              },
            ],
            { session, ordered: true }
          );
          doc.set({ refunded: true, refundedAt: now, refundDiamonds: amount });
          refund = { diamonds: amount, balanceAfter: u.diamonds };
        }
      }
      doc.set({ status: target, handledAt: now, handledBy, updatedAt: now });
      await doc.save({ session });
      return { doc, now, handledBy, refund };
    });
    const fields = {
      status: target,
      handledAt: out.now.toISOString(),
      handledBy: out.handledBy,
      updatedAt: out.now.toISOString(),
    };
    if (out.refund) {
      fields.refunded = true;
      fields.refundedAt = out.now.toISOString();
      fields.refundDiamonds = out.refund.diamonds;
    }
    res.json({
      ok: true,
      id,
      uid: out.doc.uid || '',
      fields,
      refund: out.refund,
      // Admin panel mirrors these into the user's Firestore read-cache so the
      // refunded Diamonds show up live in the app Wallet.
      userFields: out.refund ? { diamonds: out.refund.balanceAfter } : undefined,
      withdrawal: { ...simplePublic(out.doc), id },
    });
  } catch (err) {
    respondError(res, err);
  }
});

app.post('/api/admin/withdrawals/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const rows = Array.isArray(b.withdrawals) ? b.withdrawals : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'withdrawals[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 rows per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const withdrawalId = String(raw.withdrawalId || raw.id || '').trim();
      if (!withdrawalId) continue;
      const set = { ...raw };
      delete set._id; delete set.id; delete set.withdrawalId; delete set.__v;
      for (const k of ['createdAt', 'updatedAt', 'handledAt']) {
        if (set[k] !== undefined) set[k] = set[k] ? (cpDate(set[k]) || null) : null;
      }
      if (!set.status) set.status = 'pending';
      await Withdrawal.findOneAndUpdate(
        { withdrawalId },
        { $set: set, $setOnInsert: { withdrawalId } },
        { upsert: true, setDefaultsOnInsert: true, runValidators: false }
      );
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

app.delete('/api/admin/withdrawals/:id', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid id' });
    const row = await Withdrawal.findOne({ withdrawalId: id }).lean();
    if (row && row.holdApplied === true && (row.status || 'pending') === 'pending') {
      return res.status(409).json({
        ok: false,
        error: 'reject this request first to refund the held Diamonds, then delete',
      });
    }
    const d = await Withdrawal.deleteOne({ withdrawalId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// GIFTS — server-side catalogue (price/active authoritative) + admin CRUD
// ---------------------------------------------------------------------------
const GIFT_ADMIN_FIELDS = ['emoji', 'name', 'price', 'category', 'order', 'minVipLevel', 'isGlobalBroadcast', 'isWeeklyStar', 'active', 'luckyWinChance', 'luckyMaxMultiplier', 'svgaUrl', 'lottieUrl', 'audioUrl', 'animationUrl'];
function giftFieldValue(k, raw) {
  if (['active', 'isGlobalBroadcast', 'isWeeklyStar'].includes(k)) return raw === true || raw === 'true';
  if (['price', 'order', 'minVipLevel', 'luckyWinChance', 'luckyMaxMultiplier'].includes(k)) {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw httpError(400, `invalid ${k}`);
    return Math.trunc(n);
  }
  const v = String(raw === undefined || raw === null ? '' : raw);
  const lim = k === 'name' ? 100 : k === 'category' ? 40 : k === 'emoji' ? 20 : 4000;
  if (v.length > lim) throw httpError(400, `${k} too long`);
  return v;
}
function giftPublic(doc) {
  const out = simplePublic(doc);
  out.id = out.giftId || out.id || '';
  return out;
}
app.get('/api/gifts', async (_req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = await Gift.find({ active: { $ne: false } }).sort({ order: 1, name: 1 }).limit(500).lean();
    res.json({ ok: true, count: rows.length, gifts: rows.map(giftPublic) });
  } catch (err) {
    respondError(res, err);
  }
});
app.get('/api/admin/gifts', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 1000);
    const rows = await Gift.find({}).sort({ order: 1, name: 1 }).limit(limit).lean();
    res.json({ ok: true, count: rows.length, gifts: rows.map(giftPublic) });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/admin/gifts', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const now = new Date();
    const set = { giftId: momentRandomId(), createdAt: now, updatedAt: now, createdBy: (req.user && req.user.uid) || 'admin_key' };
    for (const k of Object.keys(b)) {
      if (!GIFT_ADMIN_FIELDS.includes(k)) return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
      set[k] = giftFieldValue(k, b[k]);
    }
    if (!String(set.name || '').trim()) return res.status(400).json({ ok: false, error: 'name required' });
    if (!(Number(set.price) > 0)) return res.status(400).json({ ok: false, error: 'price must be > 0' });
    if (set.active === undefined) set.active = true;
    if (set.order === undefined) set.order = 0;
    const doc = new Gift(set);
    await doc.save();
    const fields = {};
    for (const [k, v] of Object.entries(set)) {
      if (k === 'giftId') continue;
      fields[k] = v instanceof Date ? v.toISOString() : v;
    }
    res.json({ ok: true, id: set.giftId, fields, gift: giftPublic(doc) });
  } catch (err) {
    respondError(res, err);
  }
});
app.patch('/api/admin/gifts/:giftId', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.giftId || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid giftId' });
    const b = req.body || {};
    const keys = Object.keys(b);
    if (!keys.length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    const set = { updatedAt: new Date() };
    for (const k of keys) {
      if (!GIFT_ADMIN_FIELDS.includes(k)) return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
      set[k] = giftFieldValue(k, b[k]);
    }
    if ('price' in set && !(Number(set.price) > 0)) return res.status(400).json({ ok: false, error: 'price must be > 0' });
    if ('name' in set && !String(set.name || '').trim()) return res.status(400).json({ ok: false, error: 'name required' });
    const doc = await Gift.findOneAndUpdate({ giftId: id }, { $set: set }, { new: true, lean: true });
    if (!doc) return res.status(404).json({ ok: false, error: 'gift not found' });
    const fields = {};
    for (const [k, v] of Object.entries(set)) fields[k] = v instanceof Date ? v.toISOString() : v;
    res.json({ ok: true, id, fields, gift: giftPublic(doc) });
  } catch (err) {
    respondError(res, err);
  }
});
app.delete('/api/admin/gifts/:giftId', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const id = String(req.params.giftId || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'invalid giftId' });
    const d = await Gift.deleteOne({ giftId: id });
    res.json({ ok: true, id, deleted: (d && d.deletedCount) || 0 });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/admin/gifts/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const rows = Array.isArray(b.gifts) ? b.gifts : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'gifts[] required' });
    if (rows.length > 1000) return res.status(400).json({ ok: false, error: 'max 1000 rows per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const giftId = String(raw.giftId || raw.id || '').trim();
      if (!giftId) continue;
      const set = { ...raw };
      delete set._id; delete set.id; delete set.giftId; delete set.__v;
      for (const dk of ['createdAt', 'updatedAt']) if (set[dk] !== undefined) set[dk] = set[dk] ? (cpDate(set[dk]) || null) : null;
      if (set.price !== undefined) set.price = Math.trunc(Number(set.price) || 0);
      if (set.active === undefined) set.active = true;
      await Gift.findOneAndUpdate({ giftId }, { $set: set, $setOnInsert: { giftId } }, { upsert: true, setDefaultsOnInsert: true, runValidators: false });
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// ADMIN STAFF — DB-backed admin accounts (admins/{uid}, active=true) + import
// ---------------------------------------------------------------------------
const STAFF_ROLES = ['super_admin', 'moderator', 'finance', 'support', 'admin'];
app.get('/api/admin/staff', requireAdmin, async (_req, res) => {
  try {
    if (!requireDb(res)) return;
    const rows = await AdminUser.find({}).sort({ createdAt: 1 }).limit(200).lean();
    res.json({ ok: true, count: rows.length, staff: rows.map((r) => ({ ...simplePublic(r), id: r.uid })) });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/admin/staff', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const uid = String(b.uid || '').trim();
    if (!uid || uid.length > 128) return res.status(400).json({ ok: false, error: 'invalid uid' });
    const role = String(b.role || 'admin').trim();
    if (!STAFF_ROLES.includes(role)) return res.status(400).json({ ok: false, error: 'invalid role' });
    const now = new Date();
    const by = (req.user && req.user.uid) || 'admin_key';
    const d = await AdminUser.findOneAndUpdate(
      { uid },
      { $set: { role, active: true, addedBy: by, updatedAt: now }, $setOnInsert: { uid, createdAt: now } },
      { upsert: true, new: true, lean: true, setDefaultsOnInsert: true }
    );
    const fields = { role: d.role, active: true, addedBy: d.addedBy, createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : now.toISOString(), updatedAt: now.toISOString() };
    res.json({ ok: true, uid, fields, admin: { ...simplePublic(d), id: uid } });
  } catch (err) {
    respondError(res, err);
  }
});
app.patch('/api/admin/staff/:uid', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = String(req.params.uid || '').trim();
    if (!uid) return res.status(400).json({ ok: false, error: 'invalid uid' });
    const b = req.body || {};
    const set = { updatedAt: new Date() };
    if (b.role !== undefined) {
      const role = String(b.role || '').trim();
      if (!STAFF_ROLES.includes(role)) return res.status(400).json({ ok: false, error: 'invalid role' });
      set.role = role;
    }
    if (b.active !== undefined) {
      if (typeof b.active !== 'boolean') return res.status(400).json({ ok: false, error: 'active must be boolean' });
      if (b.active === false && req.user && req.user.uid === uid && !isAdminUid(uid) && !isAdminEmail(req.user.email)) {
        return res.status(400).json({ ok: false, error: 'cannot deactivate your own admin access' });
      }
      set.active = b.active;
    }
    if (Object.keys(set).length === 1) return res.status(400).json({ ok: false, error: 'nothing to update' });
    const d = await AdminUser.findOneAndUpdate({ uid }, { $set: set }, { new: true, lean: true });
    if (!d) return res.status(404).json({ ok: false, error: 'admin not found' });
    const fields = {};
    for (const [k, v] of Object.entries(set)) fields[k] = v instanceof Date ? v.toISOString() : v;
    res.json({ ok: true, uid, fields, admin: { ...simplePublic(d), id: uid } });
  } catch (err) {
    respondError(res, err);
  }
});
app.delete('/api/admin/staff/:uid', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const uid = String(req.params.uid || '').trim();
    if (!uid) return res.status(400).json({ ok: false, error: 'invalid uid' });
    if (req.user && req.user.uid === uid && !isAdminUid(uid) && !isAdminEmail(req.user.email)) {
      return res.status(400).json({ ok: false, error: 'cannot remove your own admin access' });
    }
    const d = await AdminUser.deleteOne({ uid });
    if (!d || !d.deletedCount) return res.status(404).json({ ok: false, error: 'admin not found' });
    res.json({ ok: true, uid, deleted: 1 });
  } catch (err) {
    respondError(res, err);
  }
});
app.post('/api/admin/staff/import', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const rows = Array.isArray(b.staff) ? b.staff : [];
    if (!rows.length) return res.status(400).json({ ok: false, error: 'staff[] required' });
    if (rows.length > 500) return res.status(400).json({ ok: false, error: 'max 500 rows per import' });
    let updated = 0;
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue;
      const uid = String(raw.uid || raw.id || '').trim();
      if (!uid) continue;
      const set = {
        role: STAFF_ROLES.includes(String(raw.role || '')) ? String(raw.role) : 'admin',
        active: raw.active !== false,
        addedBy: String(raw.addedBy || ''),
      };
      for (const dk of ['createdAt', 'updatedAt']) if (raw[dk] !== undefined) set[dk] = cpDate(raw[dk]) || new Date();
      if (!set.createdAt) set.createdAt = new Date();
      await AdminUser.findOneAndUpdate({ uid }, { $set: set, $setOnInsert: { uid } }, { upsert: true, setDefaultsOnInsert: true, runValidators: false });
      updated++;
    }
    res.json({ ok: true, updated });
  } catch (err) {
    respondError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Flutter admin config — entry mockup (config/entry_mockup) + VIP decorations
// ---------------------------------------------------------------------------
const ENTRY_MOCKUP_BOOL_FIELDS = ['enabled', 'textBelow', 'showBadge', 'nameInSvg'];
const ENTRY_MOCKUP_NUM_FIELDS = ['scale', 'yOffset'];
const ENTRY_MOCKUP_STRING_FIELDS = ['clip'];
const VIP_DECOR_TYPES = ['frame', 'bubble', 'card', 'entry', 'roomframe', 'tag'];

app.get('/api/admin/entry-mockup', requireAdmin, async (_req, res) => {
  try {
    if (!requireDb(res)) return;
    const doc = await EntryMockup.findOne({ docId: 'entry_mockup' }).lean();
    const fields = {};
    if (doc) for (const k of [...ENTRY_MOCKUP_BOOL_FIELDS, ...ENTRY_MOCKUP_NUM_FIELDS, ...ENTRY_MOCKUP_STRING_FIELDS, 'updatedAt']) if (doc[k] !== undefined) fields[k] = doc[k] instanceof Date ? doc[k].toISOString() : doc[k];
    res.json({ ok: true, docId: 'entry_mockup', fields });
  } catch (err) {
    respondError(res, err);
  }
});
app.put('/api/admin/entry-mockup', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const b = req.body || {};
    const keys = Object.keys(b);
    if (!keys.length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    const set = { updatedAt: new Date() };
    for (const k of keys) {
      if (ENTRY_MOCKUP_BOOL_FIELDS.includes(k)) {
        if (typeof b[k] !== 'boolean') return res.status(400).json({ ok: false, error: `${k} must be boolean` });
        set[k] = b[k];
      } else if (ENTRY_MOCKUP_NUM_FIELDS.includes(k)) {
        const n = Number(b[k]);
        if (!Number.isFinite(n)) return res.status(400).json({ ok: false, error: `invalid ${k}` });
        if (k === 'scale' && (n < 0.2 || n > 5)) return res.status(400).json({ ok: false, error: 'scale out of range' });
        if (k === 'yOffset' && (n < -500 || n > 500)) return res.status(400).json({ ok: false, error: 'yOffset out of range' });
        set[k] = n;
      } else if (ENTRY_MOCKUP_STRING_FIELDS.includes(k)) {
        const v = String(b[k] === undefined || b[k] === null ? '' : b[k]);
        if (v.length > 20) return res.status(400).json({ ok: false, error: `${k} too long` });
        set[k] = v;
      } else {
        return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
      }
    }
    const doc = await EntryMockup.findOneAndUpdate({ docId: 'entry_mockup' }, { $set: set, $setOnInsert: { docId: 'entry_mockup' } }, { upsert: true, new: true, lean: true, setDefaultsOnInsert: true });
    const fields = {};
    for (const [k, v] of Object.entries(set)) fields[k] = v instanceof Date ? v.toISOString() : v;
    res.json({ ok: true, docId: 'entry_mockup', fields, doc: { ...simplePublic(doc), id: 'entry_mockup' } });
  } catch (err) {
    respondError(res, err);
  }
});

app.get('/api/admin/vip-decor/:tier', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const tier = Math.trunc(Number(req.params.tier));
    if (!Number.isFinite(tier) || tier < 1 || tier > 8) return res.status(400).json({ ok: false, error: 'tier must be 1..8' });
    const decorId = `vip_${tier}`;
    const doc = await VipDecor.findOne({ decorId }).lean();
    const fields = {};
    if (doc) for (const k of ['s1_art', 's1_label', 's1_type', 's2_art', 's2_label', 's2_type', 'updatedAt']) if (doc[k] !== undefined) fields[k] = doc[k] instanceof Date ? doc[k].toISOString() : doc[k];
    res.json({ ok: true, tier, decorId, fields });
  } catch (err) {
    respondError(res, err);
  }
});
app.put('/api/admin/vip-decor/:tier', requireAdmin, async (req, res) => {
  try {
    if (!requireDb(res)) return;
    const tier = Math.trunc(Number(req.params.tier));
    if (!Number.isFinite(tier) || tier < 1 || tier > 8) return res.status(400).json({ ok: false, error: 'tier must be 1..8' });
    const b = req.body || {};
    const keys = Object.keys(b);
    if (!keys.length) return res.status(400).json({ ok: false, error: 'nothing to update' });
    const allowed = ['s1_art', 's1_label', 's1_type', 's2_art', 's2_label', 's2_type'];
    const set = { updatedAt: new Date() };
    for (const k of keys) {
      if (!allowed.includes(k)) return res.status(400).json({ ok: false, error: `field not allowed: ${k}` });
      const v = String(b[k] === undefined || b[k] === null ? '' : b[k]);
      if (k.endsWith('_type') && v && !VIP_DECOR_TYPES.includes(v)) return res.status(400).json({ ok: false, error: 'invalid decoration type' });
      if (k.endsWith('_art') && v.length > 4000) return res.status(400).json({ ok: false, error: 'art url too long' });
      if (k.endsWith('_label') && v.length > 120) return res.status(400).json({ ok: false, error: 'label too long' });
      set[k] = v;
    }
    const decorId = `vip_${tier}`;
    const doc = await VipDecor.findOneAndUpdate({ decorId }, { $set: set, $setOnInsert: { decorId } }, { upsert: true, new: true, lean: true, setDefaultsOnInsert: true });
    const fields = {};
    for (const [k, v] of Object.entries(set)) fields[k] = v instanceof Date ? v.toISOString() : v;
    res.json({ ok: true, tier, decorId, fields, doc: { ...simplePublic(doc), id: decorId } });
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
