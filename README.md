# romo-party-backend

Romo Party ka Node.js backend — **Express + MongoDB (`romo_party`)**. Render.com par deploy karne ke liye ready.

> `romeo-assets` repo sirf images / SVGA / Lottie CDN assets ke liye hai.
> Backend code sirf isi repo me hai.

## Files

```
index.js          Express server (health + DB connect + collections test)
package.json      dependencies / start script
render.yaml       Render Blueprint (optional one-click setup)
.env.example      env vars ka sample
.gitignore
```

## Env vars (Render → Environment)

| Key | Value |
|---|---|
| `MONGODB_URI` | MongoDB Atlas connection string — `mongodb+srv://USER:PASSWORD@cluster....mongodb.net/?retryWrites=true&w=majority` |
| `MONGODB_DB` | `romo_party` (optional — default `romo_party`) |
| `PORT` | Render khud set karta hai — kuch karne ki zaroorat nahi |

**MongoDB Atlas me zaroori:**
1. Database user banao (Atlas → Database Access) — username/password.
2. Network Access → IP: `0.0.0.0/0` allow karo (Render ke IP fixed nahi hote).
3. Connection string copy karke `MONGODB_URI` me daalo. URI me database ka naam ho ya `MONGODB_DB=romo_party` alag set ho.

## Local run

```bash
npm install
# .env me MONGODB_URI=... daalo
npm start
```

## Render par deploy

1. Render → **New → Web Service** → GitHub repo `romo-party-backend` connect karo.
2. Settings:
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
3. **Environment** me `MONGODB_URI` (aur chahe to `MONGODB_DB=romo_party`) add karo.
4. Deploy → URL milega jaise `https://romo-party-backend.onrender.com`

Ya Blueprint se: Render → **New → Blueprint** → repo select karo (`render.yaml` me sab set hai; bas `MONGODB_URI` daalna hai).

## Endpoints

| Method | Path | Kaam |
|---|---|---|
| GET | `/` | `{ ok: true, service: 'romo-party-backend', db }` |
| GET | `/health` | server + MongoDB ping status |
| GET | `/api/collections` | `romo_party` database ke collection names (connection test) |

## Aage ka kaam

Abhi ye starter backend hai. Romo Party ke jo bhi API endpoints chahiye (users, rooms, gifts, etc.) wo `index.js` me add hote jayenge — sab MongoDB `romo_party` database use karenge.
