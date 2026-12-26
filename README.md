# romo-party-backend

Romo Party ka Node.js backend — **Express + Mongoose + MongoDB (`romo_party`)**. Render.com par deploy ke liye ready.

> `romeo-assets` repo sirf images / SVGA / Lottie CDN assets ke liye hai.
> Backend code sirf isi repo me hai.

## Files

```
server.js         Express + Mongoose server (MongoDB connect, /health, user sync API)
package.json      dependencies / start script  (npm start -> node server.js)
render.yaml       Render Blueprint (optional one-click setup)
.env.example      env vars ka sample
```

## Env vars (Render → Environment)

| Key | Value |
|---|---|
| `MONGO_URI` | `mongodb+srv://USER:PASSWORD@romoparty.gaczkoi.mongodb.net/romo_party?retryWrites=true&w=majority` |
| `MONGO_DB` | `romo_party` (optional — default `romo_party`) |
| `PORT` | Render khud set karta hai — kuch karne ki zaroorat nahi |

**MongoDB Atlas me zaroori:**
1. Database user (Atlas → Database Access) — username/password.
2. Network Access → IP `0.0.0.0/0` allow (Render ke IP fixed nahi hote).
3. Connection string `MONGO_URI` me daalo.

## Local run

```bash
npm install
# .env me MONGO_URI=... daalo
npm start
```

## Render par deploy

1. Render → **New → Web Service** → GitHub repo `romo-party-backend` connect karo.
2. **Runtime**: Node · **Build Command**: `npm install` · **Start Command**: `npm start`
3. **Environment** me `MONGO_URI` add karo (aur `MONGO_DB=romo_party`).
4. Deploy / Manual Deploy → Logs me `MongoDB Connected` + `Server running on port ...` aana chahiye.

## Endpoints

| Method | Path | Kaam |
|---|---|---|
| GET | `/` | `{ ok: true, service: 'romo-party-backend', db, database }` |
| GET | `/health` | server + MongoDB ping status (`db: "connected"`) |
| GET | `/api/collections` | `romo_party` database ke collection names |
| POST | `/api/users/sync` | body `{ uid, name?, avatar?, email? }` → `user` collection me profile + wallet doc create/update (upsert) |
| GET | `/api/users/:uid` | user ka profile + wallet doc |

### User sync example

```bash
curl -X POST https://romo-party-backend.onrender.com/api/users/sync \
  -H "Content-Type: application/json" \
  -d '{"uid":"firebase_uid_here","name":"Romeo"}'
```

Pehli baar call karne par `user` collection me naya document banega (`coins: 0`, `diamonds: 0`, `createdAt`, `lastLoginAt`).
Flutter app me Firebase login ke baad `uid` / `name` bhej kar isi endpoint ko call karna hai.
