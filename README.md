# romo-party-backend

Romo Party ka **Render-ready Node.js/Express API** — MongoDB Atlas (`romo_party`) hi users, wallet, ledger, store, levels, agencies ka source of truth hai. Firebase sirf **login / ID token verify** ke liye use hota hai. Media Cloudflare R2 me jaati hai (Mongo me sirf URL/key).

```
Flutter (Firebase ID token) ──HTTPS──> Render API ──MongoDB Atlas
                                          │
                                          ├── Cloudflare R2 (presigned upload URL)
                                          └── jsDelivr/GitHub (fixed public UI assets)
```

## Files

```
server.js                      Express app + routes
src/rules.js                   pure server-side active-EXP / level rules
src/level_thresholds.json      default 101-level EXP thresholds (synced with Flutter helper)
test/rules.test.cjs            unit tests (node test)
render.yaml                    Render Blueprint + env names
.env.example                   all env vars
```

## Environment (Render → Environment)

| Key | Required | Purpose |
|---|---|---|
| `MONGO_URI` | yes | Atlas connection string (`romo_party`) |
| `MONGO_DB` | no | default `romo_party` |
| `FIREBASE_PROJECT_ID` | yes | default `apnaclub-97b6f` — used to verify Firebase ID token signatures |
| `ADMIN_UIDS` | recommended | comma separated Firebase UIDs allowed to call `/api/admin/*` with Bearer token (default includes the existing admin uid) |
| `ADMIN_EMAILS` | recommended | comma separated admin emails (default `admin@apnaclub.com`) |
| `ADMIN_API_KEY` | no | optional server-to-server admin header `x-admin-key`. If empty, that route can only use an admin Firebase token |
| `CORS_ORIGINS` | no | extra browser origins; defaults include `https://apnaclub-97b6f.web.app` and `https://adminpannelromeo.blogspot.com` |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | only for uploads | Cloudflare R2 credentials (Object Read & Write) |
| `R2_PUBLIC_BASE_URL` | optional | public bucket URL (`https://pub-xxxx.r2.dev`) used in returned `publicUrl` |
| `PORT` | Render sets it | local default 3000 |

> Firebase Admin **service account JSON is not required** on the server: `firebase-admin` only fetches Google public certs and verifies the ID token against `FIREBASE_PROJECT_ID`.

## Authentication — important

Every `/api/*` route requires:

```
Authorization: Bearer <Firebase ID token>
```

The server derives the user from the verified token (`req.user.uid`) — **body me `uid`, `fromUid`, `coins`, `diamonds`, `amount`, `active` jaise values spoof nahi kar sakte**.

Admin routes accept either:
- `Authorization: Bearer <admin Firebase ID token>` where uid ∈ `ADMIN_UIDS` or email ∈ `ADMIN_EMAILS`
- `x-admin-key: <ADMIN_API_KEY>` (server-to-server scripts only)

### Legacy Flutter breaking changes

The previous scaffold accepted UID from the body and no auth. That is now closed:

- `POST /api/auth/sync` / `POST /api/users/sync` → **Bearer token required**; body uid ignored. Wallet/VIP fields from body are ignored.
- `POST /api/wallet/active-exp` now needs `{task: "checkin|listen|listening15m|speak|speaking|chat|follow|game|freeBox"}` — amount is **server-computed** with per-task + 200 daily (IST day) cap.
- `POST /api/gifts/send` derives sender from token and updates **both** sides atomically: sender coins → wealth EXP, receiver charm EXP / giftReceived / hostScore.
- `GET /api/users/:uid` now requires auth and strips email + wallet fields for other users.

Step-2 (Flutter patch) will add the Bearer token to sync and move financial writes to these endpoints.

## Endpoints

### Health
| Method | Path | Auth |
|---|---|---|
| GET | `/` , `/health` | public |
| GET | `/api/collections` | admin |

### Auth / profile
| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/sync` (alias `/api/users/sync`) | sync profile after Firebase login; body: name, email, avatarUrl/avatar (https only), gender, age, country, username, displayId. Coins/VIP never accepted from client |
| GET | `/api/me` | full own profile + wallet |
| GET | `/api/users/:uid` | public profile (email/wallet stripped for others) |

### Wallet / ledger / economy
| Method | Path | Notes |
|---|---|---|
| GET | `/api/wallet/:uid` | self or admin |
| POST | `/api/wallet/recharge` | admin only. `{uid, coins?, diamonds?, vCoins?, idempotencyKey?}` atomic + ledger |
| POST | `/api/gifts/send` | self only. `{toUid, giftId?, giftName?, price, quantity?, currency?, idempotencyKey?}`. Sender coins debit → **sender wealthExp**; receiver **charmExp, giftReceived, hostScore**. Two ledger entries, one MongoDB transaction. |
| POST | `/api/vip/purchase` | self only. Existing body `{planId?, price, currency?, days, idempotencyKey?}` (legacy priced payload still supported until store catalog migration) |
| POST | `/api/wallet/active-exp` | self only. Body `{task}`. Server rule: rates/limits from `app_config/level_rules` (Mongo `app_config` collection, key `level_rules`), fallback defaults checkin 20, listening15m 10/60, speaking 15/60, chat 2/20, follow 10/20, freeBox 20/20, daily 200. IST day reset. Returns `{added, activeExp, level, expToday, remaining}` |
| POST | `/api/wallet/topup` | self demo top-up from Coin Store. `{currency:"coins"|"diamonds", amount, idempotencyKey}`; server validates amount against package sizes (coins 1000/5000/12000/30000/70000/150000, diamonds 100/500/1200/3000/7000/15000), atomically adds balance + VIP exp/level/expiry/inventory, ledger `topup`, idempotent |
| GET | `/api/transactions/:uid?limit=20` | self or admin |

### Levels / store / agencies (admin manages in Mongo)
| Method | Path | Notes |
|---|---|---|
| GET | `/api/levels` | `{active,wealth,charm}` 101 thresholds each (Mongo `levels` collection overrides default) |
| PUT | `/api/admin/levels/:type` | admin. `{thresholds:[101 numbers]}` validated non-decreasing start 0 |
| GET | `/api/admin/active-rules` | admin — merged rules |
| PUT | `/api/admin/active-rules` | admin — body same as `level_rules` (activeDailyCap, tasks, taskExp, activeMultiplier) |
| GET | `/api/store/items?type=&all=1` | catalogue; `all=1` only for admin |
| POST | `/api/admin/store-items` | admin upsert by `itemId` |
| PATCH/DELETE | `/api/admin/store-items/:itemId` | admin update/soft deactivate |
| GET | `/api/agencies` | active agencies |
| POST | `/api/admin/agencies` | admin upsert by `agencyId` |
| PATCH | `/api/admin/agencies/:agencyId` | admin update |
| GET | `/api/admin/users?q=&limit=` | admin list/search |
| GET | `/api/admin/transactions?uid=&limit=` | admin list ledger |
| GET | `/api/admin/stats` | admin counts + recent logins |

### Media — Cloudflare R2 (presigned URLs, files never in Mongo/repo)
| Method | Path | Notes |
|---|---|---|
| POST | `/api/media/presign-upload` | auth. `{kind: "avatar|album|audio|custom_svga", contentType, size?}` → `{uploadUrl, method:"PUT", key, headers?, publicUrl?, expiresIn:300}`. PUT the bytes directly to `uploadUrl` with `Content-Type` header. Limits: avatar/album 4MB, custom_svga 8MB, audio 20MB. Key format `avatars/<uid>/...` |
| POST | `/api/media/signed-url` | auth (own key or admin). `{key}` → short-lived `url` for private object |

After upload send the returned `publicUrl` (or your own CDN URL) as `avatarUrl` in `/api/auth/sync`. Private album/audio keys stay in R2; use signed-url when rendering.

## MongoDB collections
`users` (profile + embedded wallet/exp fields), `transactions` (append-only ledger), `store_items`, `agencies`, `levels` (101-threshold docs per active/wealth/charm), `app_config` (e.g. key `level_rules`).

## Test & run locally

```bash
npm install
npm test          # pure rules unit tests
npm start         # requires MONGO_URI for DB routes
```

Quick health check: `curl http://localhost:3000/health` → `ok:true`.
Without `MONGO_URI` the server still starts and `/health` shows `db:"not_configured"`; `/api/*` returns 503 `DB not connected` after auth passes.

## Deploy on Render

1. Render Web Service from `prasantchandra16-stack/romo-party-backend` → Node → Build `npm install` → Start `npm start` → health check `/health`.
2. Add env vars from `.env.example`. Mongo Atlas Network Access must allow Render (`0.0.0.0/0` or Render static outbound IPs).
3. After deploy: `/health` must show `db:"connected"`.
4. R2 optional: add account id / bucket / S3 API token; add R2_PUBLIC_BASE_URL (public bucket URL) to `R2_PUBLIC_BASE_URL` for public avatar links.

## Next steps (migration order)
1. ✅ Step 1: this Render API — Firebase-verified identity + Mongo ledger/economy.
2. ⏳ Step 2: Flutter app — attach Bearer token to sync; move gift / VIP / active-EXP / wallet writes to API; read wallet/profile from `/api/me`.
3. ⏳ Step 3: web admin panel → login Firebase (or admin key), call `/api/admin/stats`, users, transactions, store-items, levels, active-rules.
