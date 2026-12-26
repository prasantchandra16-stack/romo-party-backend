# romo-party-backend

Romo Party ka Node.js backend — **Express + Mongoose + MongoDB (`romo_party`)**. Render.com par live.

> `romeo-assets` repo sirf images / SVGA / Lottie CDN assets ke liye hai (`jsDelivr`).
> Backend code sirf isi repo me hai.

## Files

```
server.js         Express + Mongoose server (auth sync, wallet, ledger, gifts, VIP, rate-limit, CORS)
package.json      dependencies / start script  (npm start -> node server.js)
render.yaml       Render Blueprint
.env.example      env vars ka sample
```

## Env vars (Render → Environment)

| Key | Value |
|---|---|
| `MONGO_URI` | `mongodb+srv://USER:PASSWORD@romoparty.gaczkoi.mongodb.net/romo_party?retryWrites=true&w=majority` |
| `MONGO_DB` | `romo_party` (optional — default `romo_party`) |
| `ADMIN_API_KEY` | Admin-only routes ke liye secret (header `x-admin-key`) |
| `CORS_ORIGINS` | optional comma-separated extra allowed origins |

Default allowed CORS origins: `https://apnaclub-97b6f.web.app`, `https://www.apnaclub-97b6f.web.app`, `https://adminpannelromeo.blogspot.com`
(Mobile app / curl have no Origin header → allowed.)

## Endpoints

| Method | Path | Kaam |
|---|---|---|
| GET | `/health` | DB ping status (`db: "connected"`) |
| GET | `/api/collections` | collection names |
| POST | `/api/auth/sync` | `{uid, name?, avatar?, vipExpiry?}` → `user` upsert (Firebase login ke baad). `/api/users/sync` same (purana Flutter build compat). |
| GET | `/api/users/:uid` | user doc |
| GET | `/api/wallet/:uid` | `coins, diamonds, vCoins, wealthExp, charmExp, activeExp, activeExpDate, vipExpiry` |
| POST | `/api/wallet/recharge` | **admin** (`x-admin-key`) — `{uid, coins?, diamonds?, vCoins?, idempotencyKey?}` · atomic + ledger |
| POST | `/api/gifts/send` | `{fromUid, toUid, giftName?, price, currency?, idempotencyKey?}` · atomic debit + ledger |
| POST | `/api/vip/purchase` | `{uid, planId?, price, currency?, days, idempotencyKey?}` · atomic debit + vipExpiry extend + ledger |
| POST | `/api/wallet/active-exp` | `{uid, amount}` · **daily cap 200** (UTC date), atomic + ledger |
| GET | `/api/transactions/:uid?limit=20` | latest transactions (ledger) |

### Security

- **CORS**: sirf allowed origins seekte hain (mobile app/no-origin allowed)
- **Rate limit**: `/api/*` 120 req/min per IP · write routes 30/min
- **Idempotency**: `idempotencyKey` (unique sparse index) → retry par double debit nahi
- **Atomic**: gift/VIP/recharge/active-exp MongoDB sessions (transactions) me chalte hain
- **Admin**: recharge route `x-admin-key` header maangta hai (ADMIN_API_KEY env)

### Active EXP cap

`/api/wallet/active-exp` per user per UTC day max **200** deta hai. Din badalne par counter 0 se start hota hai.
Response me `added`, `activeExp`, `remaining` aata hai; cap cross ho to HTTP 400.

## Deploy

Render → Web Service → repo `romo-party-backend` → Runtime Node
Build: `npm install` · Start: `npm start` · Free plan OK.

Logs me `MongoDB Connected: romo_party` + `Server running on port ...` aayega.
