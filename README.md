# romo-party-backend

Romo Party ka **Render-ready Node.js/Express API** — MongoDB Atlas (`romo_party`) hi users, wallet, ledger, rewards, store, levels, agencies, applications aur admin logs ka source of truth hai. Firebase sirf identity (ID token verification) ke liye use hota hai.

```
Flutter app  ──(Firebase ID token)──▶  Render API  ──▶  MongoDB Atlas
Admin panel  ──(Firebase admin token)──▶  same API
Uploads      ──(presigned URL)──▶  Cloudflare R2 (only URLs in Mongo)
```

> **Game feature removed:** Lucky Spin, Slots, Greedy Cat / Greedy Wheel aur room Lucky Dice app + backend se hata diye gaye hain. `server.js` me koi `/api/games/*` route, game model ya game collection nahi hai; Firestore rules me bhi game collections nahi hain.

## Files

```
server.js                    Express app: auth, wallet, gifts, rewards, store, levels, admin, media
src/rules.js                 Pure business-rule helpers (level thresholds, active-exp rules)
src/level_thresholds.json    101-level active/wealth/charm thresholds
test/rules.test.cjs          Pure rules unit tests
package.json                Node 18+, npm start
render.yaml                 Render web-service blueprint
.env.example                Required env vars
```

## Environment (Render → Environment)

| Variable | Required | Purpose |
|---|---|---|
| `MONGO_URI` | yes | MongoDB Atlas connection string (db `romo_party`) |
| `FIREBASE_PROJECT_ID` | yes | `apnaclub-97b6f` |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | recommended | Firebase Admin service-account JSON (one line) for ID-token verification |
| `ADMIN_UIDS` / `ADMIN_EMAILS` | optional | Extra admin UIDs / emails (defaults include admin account) |
| `ADMIN_API_KEY` | optional | Server-to-server admin header `x-admin-key` |
| `CORS_ORIGINS` | optional | Comma-separated allowed browser origins (admin panel + Flutter web) |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | only uploads | Cloudflare R2 credentials |
| `R2_PUBLIC_BASE_URL` | optional | Public bucket/base URL used in returned `publicUrl` |

**Current Render status:** Mongo + Firebase Auth are connected and live. **Cloudflare R2 is configured and live** (`romo-party-media` bucket in account `a7ce5f511818b9e937a2f5cc1c9e85e4`, Object Read & Write token restricted to that bucket). Presigned upload + signed download were verified end-to-end. Public R2.dev access is **enabled** and Render has `R2_PUBLIC_BASE_URL=https://pub-20128d0516824e5fa4c6bf6d9640cd80.r2.dev`; presigned responses now include a public URL (the r2.dev host requires a browser-like User-Agent; rate-limited; use a custom domain for production CDN). Since the bucket is public, every uploaded kind (avatar/album/audio/svga) is readable by URL; do not put truly private audio there without switching to a separate private bucket.

## Authentication — important

- Every app request sends `Authorization: Bearer <Firebase ID token>`.
- Server verifies the token with Firebase Admin; `req.user.uid` is the only trusted identity. Client-supplied `uid`, coins, diamonds, VIP, EXP, rewards are ignored.
- Admin routes accept a Firebase token whose UID/email is in the env admin allow-list (`ADMIN_UIDS`/`ADMIN_EMAILS`), **or** an active DB admin row in Mongo `admins` (`active:true`, seeded from Firestore `admins` and managed via `/api/admin/staff`), or `x-admin-key: <ADMIN_API_KEY>`.
- CORS allow-list includes `https://apnaclub-97b6f.web.app`; add more origins via `CORS_ORIGINS` if needed.

## Endpoints

### Health
| Method | Path | Auth |
|---|---|---|
| GET | `/`, `/health` | public (DB status) |
| GET | `/api/collections` | admin |

### Auth / profile
| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/sync` (alias `/api/users/sync`) | sync profile after Firebase login; body name/email/avatarUrl/photoUrl/loginType/gender/age/country/username/displayId. New users get server-side signup coins 1500 + diamonds 500 + `auth_sync` ledger and defaults (vipLevel 0, gender/country empty, banned false); sets `updatedAt`. Never accepts wallet/VIP fields. |
| GET | `/api/me` | full own profile + wallet (source for client read-cache refresh) |
| GET | `/api/users/:uid` | public profile; full wallet only for self/admin |
| PATCH | `/api/users/me/profile` | self. `{set:{...}, addToSet:{frameInventory:[...]}, delete:[...]}`. Profile fields (name/gender/country/username/bio/avatar/photoUrl/birthday/onboarded/dob/age/welcomeShown), cosmetic equip fields (`avatarFrame`, `vipFrameThumb`, `chatBubble`, `chatColor`, `entryEffect`, `rideEffect`, `entryMessage`, `activeTitle`, `vip*`, `entryBanner`, `frameId`), and VIP flag `itemInventory` object. `addToSet` only allows `vip1_title*` frames; wallet/VIP counters/store inventory lists are rejected. `entryBanner` base64 accepted up to 4,000,000 chars; `age:null` clears. Returns `{fields, deleted}`. |
| POST | `/api/users/me/active` | self. Sets `lastActive` server-side; returns `{fields:{lastActive}}`. |
| POST | `/api/users/me/cleanup-expired` | self. Server removes expired VIP items / expired `@`-tagged inventory, clears expired VIP fields (`vipLevel/vipExp/vipPoints`, deletes `vipExpiresAt`) and VIP equipped cosmetics; returns `{fields, deleted}`. |
| POST | `/api/store/equip` | self. `{itemId, type, ref?, remove?}`. Validates ownership in `frameInventory`/`itemInventory`, maps store type to equip field (avatar_frame → `avatarFrame`+`frameId`, entry_effect, chat_bubble, ride/car, entry_message); returns `{fields}`. |

### Wallet / ledger / gifts / rewards
| Method | Path | Notes |
|---|---|---|
| GET | `/api/wallet/:uid` | self or admin wallet snapshot |
| GET | `/api/transactions/:uid?limit=20` | self or admin ledger |
| POST | `/api/wallet/recharge` | admin. `{uid, coins?, diamonds?, vCoins?, note?, idempotencyKey?}` atomic + ledger |
| POST | `/api/wallet/topup` | self demo Coin Store top-up. `{currency:"coins"\|"diamonds", amount, idempotencyKey}`; validates package sizes, adds VIP exp/level/expiry/inventory, ledger `topup`, idempotent |
| POST | `/api/wallet/active-exp` | self. `{task}`; server computes task EXP/limits (checkin, listening, speaking, chat, follow, freeBox/game, daily cap 200 IST). Rules in Mongo `app_config.level_rules`, overridable via `/api/admin/active-rules`. |
| POST | `/api/gifts/send` | self. `{toUid, giftId?, giftName?, quantity?, currency?, hostUid?, roomId?, seatKey?, creditReceiver?, idempotencyKey?}`. **Server-side gift catalogue**: `giftId`/`giftName` must match an active Mongo `gifts` row (by giftId or name); client `price` and display name are ignored — charged `price` is `gifts.price × quantity`; `minVipLevel` enforced (403); unknown/inactive gift 400. In one Mongo transaction: sender coins debit, sender `wealthExp`/`wealthLevel`/`giftSent`; receiver `charmExp`/`charmLevel`/`giftReceived`/`hostScore`; receiver **coins** credit when `creditReceiver !== false` (**default true**; `gift_receive_coins` ledger row); optional host daily-bonus pool update (`hostUid`); sender/receiver/host **rank counters** (`wealth_*`, `charm_*`, `host_*`, `rising_*` today/week/month/all) + sender `giftSentToday/Week/Month`; room economy (`room_economy`): `giftCoins`, `giftCount`, room rank counters, `todayDiamonds` + weekly valid/seat diamonds (`seatKey`), and on level-up host **diamonds + roomRewards** (`room_level_reward` ledger row). Response has `wallet`, `receiver`, `hostBonus`, `rank:{users:[{uid,fields}],room:{...giftCoins,giftCount,grantedLevel,room_today/week/month/all,listeners,today_diamonds,weekly_stats:{valid_target_diamonds,seat_diamonds}}}`, `roomBonus:{...}`, and transactions on fresh/replay. Clients mirror these read-only. |
| POST | `/api/rank/sync` | self. Lazily resets stale UTC day/week/month rank+`giftSent` period counters in Mongo and returns `{ok, uid, fields}` for the client's Firestore read-cache. |

### Social / room presence / CP counters
| Method | Path | Notes |
|---|---|---|
| POST | `/api/social/follow` | self. `{targetUid, follow:true\|false}`; server arrays + counts for follower/following; idempotent; returns both user snapshots. |
| POST | `/api/social/visit` | self. `{ownerUid, ownerName?}`; upserts `profile_visits` counter/record; returns `{id, visit}`. |
| POST | `/api/social/block` | self. `{targetUid, name?, avatar?}`; atomically adds `users.blocked`, upserts `blocked_users` record and sets chat `blocked_<me>=true`; returns `{record, userFields, chatId, chat, chatFields}`. |
| POST | `/api/social/unblock` | self. `{targetUid}`; removes `users.blocked`, deletes `blocked_users` record and unsets chat `blocked_<me>`; returns `{removed, userFields, chatFields, deleted}`. |
| POST | `/api/chats/:chatId/messages` | self. `{toUid, text, vip_level?}`; **atomic** DM send: creates `chat_messages` row, updates `chats` (`lastMessage/lastAt/last_from/members`, stranger flags, `accepted_at`, unread counters) and syncs `chat_counters`; rejects blocked/blocked-by/recipient-blocked self (403). Returns `{id, message, chat, fields}` for the Firestore mirror. |
| POST | `/api/chats/:chatId/state` | self. `{set:{...}, delete:[...]}`; member-only chat state writes. Own-suffix keys only: `is_stranger_<me>`, `read_<me>`, `cleared_at_<me>`, `muted_<me>`, `blocked_<me>`; also accepts `accepted_at`, `lastAt`, `lastMessage`, `last_from` and `members` (create/equal only). Returns `{fields, deleted}`. |
| POST | `/api/chats/:chatId/unread` | self. `{action:'send', targetUid, muted?}` (legacy counter only) or `{action:'clear'}`; server counters in `chat_counters`; returns affected `unread_*` fields. New clients use the messages endpoint for sends. |
| POST | `/api/inbox/:uid/messages` | self / sender. Creates an inbox card in the target inbox; server forces `fromUid=auth uid` and `createdAt=now` for other users' inboxes; target-blocked senders get 403. Returns `{id, message, fields}`. |
| PUT | `/api/inbox/:uid/messages/:messageId` | own inbox only. Upserts/merges a card (deterministic ids such as `dm_<peer>`); server forces `fromUid=auth uid`; returns `{id, message, fields}`. |
| PATCH | `/api/inbox/:uid/messages/:messageId` | own inbox only. Updates fields such as `{read:true}`; for legacy Firestore-only cards creates the server row using supplied `fromUid`/`createdAt`. Returns `{id, message, fields}`. |
| DELETE | `/api/inbox/:uid/messages/:messageId` | own inbox only; deletes the server card. Returns `{id, deleted}`. |
| POST | `/api/cp/water` | self. `{targetUid, bondId?}`; target `cpExp +50`, `cpLastWater`; optional `cp_bond_counters` cpExp/loveTreeWateredBy snapshot. |
| POST | `/api/cp/bless` | self. `{targetUid, bondId?}`; target `cpBlessings +1`; optional bond blessingsCount snapshot. |
| POST | `/api/cp/proposals` | self. `{toUid, toName?, ringId, ringName, ringIconUrl?, message?}`; validates unbound/cooldown/duplicate, creates 24h pending proposal in `cp_proposals`, returns `{id, proposal}`. |
| POST | `/api/cp/proposals/:id/accept` | recipient only. Atomically marks accepted, creates `cp_bonds` + bond counters, binds both users' CP fields; returns `{proposal, bond, users}`. |
| POST | `/api/cp/proposals/:id/reject` | recipient only. Marks proposal rejected; returns proposal snapshot. |
| POST | `/api/cp/expire` | self. Marks caller's stale pending proposals expired; returns updated proposals. |
| POST | `/api/cp/break` | self. Clears both partners' CP fields, sets 24h cooldown, deletes bond/counters; returns users + deletedBond. |
| POST | `/api/cp/hide` | self. `{hidden:true}` updates own `cpHidden`; returns fields. |
| POST | `/api/cp/requests` | self (legacy CP screening). `{to, toName?, toGender?, fromName?}`; creates pending `cp_requests`, returns `{id, request}`. |
| POST | `/api/cp/requests/:id/accept` | recipient only. Marks request accepted + creates `cp_pairs` pair; returns `{request, pair}`. |
| POST | `/api/cp/requests/:id/reject` | recipient only; marks rejected. |
| DELETE | `/api/cp/pairs/:id` | pair member only; deletes `cp_pairs` pair. |
| POST | `/api/rooms/:roomId/presence` | self. `{action:'join'\|'leave'\|'reset'}`; increments/decrements `room_economy.listeners` (clamped at 0) or resets to 0 when the host ends the room; returns listeners. |
| POST | `/api/rooms/:roomId/weekly-seat` | self. `{seatKey}`; resets that seat's weekly diamonds in Mongo, returns `weekly_stats`. |
| POST | `/api/rooms` | self. Creates a room: `{title, tag?, capacity?, announcement?, coverUrl?, theme?, country?, locked?, lockPassword?, hostName?}`. Enforces one room per host (409), server sets `hostId`, initial seats/maps and creates `room_economy` state; returns `{id, room, fields}` for the Firestore mirror. |
| POST | `/api/rooms/:roomId/state` | host/room-admin. `{set:{...}, delete:['nowPlaying']}`. Allowed set: `title`, `tag`, `capacity` (auto-removes seats above new cap), `announcement`, `coverUrl`/`backgroundUrl` (https or data:image), `theme`, `country`, `enterPermission`, `locked`, `lockPassword`, `hostName`, `nowPlaying` (`{videoId?,audio?,title?,startedAt?}`; server sets `addedBy/addedName/startedAt`). Returns `{fields, deleted, room}`. |
| POST | `/api/rooms/:roomId/seats` | self/host/admin. `{action:'take'\|'leave'\|'lock'\|'lock_all'\|'vip'\|'sticker'\|'fx_clear', ...}`. `take` enforces empty seat, invite/lock rules and active kick/ban; `leave` removes own seats; `lock`/`lock_all`/`vip` are host/admin; `vip` updates occupied `seats.N.vipSeat` or empty `invites.vipSeat_N`; `sticker` sets `seatFx.<me>`; `fx_clear` clears own/host/stale sticker. Returns `{fields, seatKey?, removed?}`. |
| POST | `/api/rooms/:roomId/moderation` | host/room-admin hierarchy. `{action:'mute'\|'unmute'\|'mute_all'\|'remove'\|'kick'\|'ban'\|'unkick'\|'invite'\|'admin_add'\|'admin_remove', targetUid?, name?}`. `kick` writes a 15m `room_kicks` record, `ban` is host-only; `unkick` (host/room-admin) deletes the `room_kicks` record for Block-list unblock and returns `deleted/targetUid`; `invite` picks a free seat and sets `enterPermission='invite'` + `invites[targetUid]`; `admin_add/admin_remove` are host-only. Returns `{fields, kicked?, removed?, seatKey?, deleted?, targetUid?}`. |
| POST | `/api/rooms/:roomId/follow` | self. `{follow:true\|false}`; owner cannot follow own room. Upserts/deletes `room_followers`; returns `{following, follower}` or `{following:false, deleted:true}`. |
| POST | `/api/rooms/:roomId/end` | host only. Atomically clears seats/muted/admins/invites/seatFx/announcement, sets listeners 0 in both `rooms` and `room_economy`; returns `{fields, room}`. |
| DELETE | `/api/rooms/:roomId/messages` | host/room-admin. Deletes all `room_messages` for the room; returns `{deleted}`. Flutter clears Firestore message docs only as mirror cleanup after ok. |
| POST | `/api/rooms/:roomId/messages` | self. Room chat message creation: `{text, type?, name?, gender?, vip?, vip_level?, giftName?, emoji?, qty?, amount?, toUid?, noName?, ...}`. Server sets `createdAt` and overrides `uid` with the authenticated UID; returns `{id, message}`. System `roomLevelReward` messages require `uid:'system', type:'system', roomLevelReward:true, hostUid` matching the room host. Firestore `rooms/{roomId}/messages` is a realtime mirror written by the sender client. |
| PATCH | `/api/rooms/:roomId/messages/:messageId` | self. `{addToSet:{welcomed_by:[uid]}}` (non-host may only add self) or `{patch:{...}}` (host/admin). Returns `{fields, message}` for the mirror. |
| POST | `/api/moments` | self. `{photo, caption?, tags?, privacy?}`. Server sets `uid`, author fields from the user, `likeCount:0`, `likedBy:[]`, `views:1`, tags from caption/body and `createdAt`; returns `{id, moment, fields}` for the Firestore mirror. |
| PATCH | `/api/moments/:momentId` | owner/admin. `{privacy:'public'\|'friends'\|'private'}`; returns `{fields:{privacy,updatedAt}}`. |
| POST | `/api/moments/:momentId/like` | self. `{like:true\|false}` (or omit to toggle). Atomically updates `likedBy` + `likeCount`; private moment visibility enforced (403); returns `{liked, fields}`. |
| DELETE | `/api/moments/:momentId` | owner/admin. Deletes the moment and its `moment_comments`; returns `{deleted:{moment,comments}}`. Flutter removes the Firestore moment mirror after ok. |
| POST | `/api/moments/:momentId/comments` | self. `{text}` (1..1000). Server sets `uid`, author name/avatar, `createdAt`; returns `{id, comment, fields}` for `moments/{id}/comments/{commentId}` mirror. |
| DELETE | `/api/moments/:momentId/comments/:commentId` | comment author, moment owner or admin. Returns `{deleted:true}`; Flutter removes the comment mirror after ok. |
| POST | `/api/reports` | self. `{type?, targetUid?, chatId?, reason?, details?}`. Server sets reporterUid/by=me, targetUid/reportedUid, type (chat if chatId else user), status open, createdAt; returns `{id, report, fields}` for `reports/{id}` mirror. |
| POST | `/api/issue-reports` | self. `{subject, category?, details?, attachmentBase64?, attachmentUrl?, attachmentType?, chatId?, reportedUid?, reason?, type?}`. Server sets uid/reporterUid/by=me, status open, createdAt; returns `{id, issueReport, fields}` for `issue_reports/{id}` mirror. Used by room report, settings support and chat-report fallback parity. |
| POST | `/api/room-invites` | self. `{toUserId, roomId}`; room must exist; server sets fromUserId=me, status pending, createdAt; returns `{id, invite, fields}` for `room_invites/{id}` mirror. |
| POST | `/api/rooms/:roomId/gift-events` | self. `{toUid?, giftName, emoji?, svgaUrl?, qty?, amount?, category?, isGlobalBroadcast?, fromName?}`. Server sets from=me, fromName, createdAt in `gift_events`; returns `{id, event, fields}` for `rooms/{roomId}/gift_events/{id}` mirror. |
| POST | `/api/gift-broadcasts` | self. `{giftName, emoji?, svgaUrl?, qty?, fromName?}`. Server sets from=me, fromName, createdAt in `gift_broadcasts`; returns `{id, broadcast, fields}` for the global mirror. |
| POST | `/api/applications` | self. `{type:'host'\|'bd'\|'agency'\|'ban_appeal', ...}`. Server forces uid=me, status pending, createdAt; validates host/BD name + 10-digit phone (+ host category), agency name/bdCode/contact, ban appeal message 1..2000; returns `{id, application, fields}`. `ban_appeal` upserts `ban_appeals/{uid}`. |
| POST | `/api/bd/agency-requests/:id/decide` | assigned BD (`agency_requests.bdUid == me`) or admin. `{status:'bd_accepted'\|'bd_rejected'}`; 403 if not assigned, 409 if admin already approved/rejected; sets `bdAcceptedAt/bdUid/updatedAt`; returns `{id, fields, application}`. |
| GET | `/api/gifts` | public active gift catalogue from Mongo `gifts` (order/name sorted); each row has `id` (= giftId), name, price, active, etc. |
| POST | `/api/rewards/claim` | self. `{rewardType, idempotencyKey}`. Types: `daily_streak` (IST day safe, 100×day coins), `welcome_gift` (one-time 1500 coins + 3 starter items), `level_milestones` (all unclaimed milestones ≤ user level: backpack coins/diamonds, frame/entry/chatColor/title), `daily_bonus` (pending × `bonusRate`, default 0.02, min 100 pending). Replay-safe with idempotency keys. |
| POST | `/api/vip/purchase` | legacy priced VIP payload retained for compatibility; current app uses `/api/wallet/topup` packages |

### Levels / store / agencies
| Method | Path | Notes |
|---|---|---|
| GET | `/api/levels` | `{active, wealth, charm}` 101 thresholds each (Mongo overrides) |
| PUT | `/api/admin/levels/:type` | admin; non-decreasing 101-value array starting at 0 |
| GET | `/api/store/items?type=&all=1` | catalogue; `all=1` admin only |
| POST | `/api/store/purchase` | self. `{itemId, days, idempotencyKey}`; server price/duration/currency, atomic wallet debit + inventory/equip fields + ledger |
| GET | `/api/admin/active-rules` / PUT | admin merged active-exp rules |
| POST | `/api/admin/store-items`; PATCH/DELETE `/api/admin/store-items/:itemId` | admin upsert/update/soft-deactivate |
| GET | `/api/agencies`; POST `/api/admin/agencies`; PATCH `/api/admin/agencies/:agencyId` | agency catalogue |
| POST | `/api/admin/users/import` | admin bulk upsert (used once for Firestore→Mongo migration) |
| POST | `/api/admin/rooms/import` | admin bulk upsert of existing room gift/level/rank state into `room_economy` (used once for Firestore→Mongo migration) |
| POST | `/api/admin/profile-visits/import`, `/api/admin/chat-counters/import`, `/api/admin/cp-bonds/import` | admin bulk imports of landed Firestore social state |
| GET | `/api/admin/stats`, `/api/admin/users?q=`, `/api/admin/transactions?uid=` | admin overview |
| GET/PUT | `/api/admin/settings/:key` | admin generic Mongo `app_config` settings (e.g. `main`, `level_tiers`, `level_rules`, `greedy` removed) |

### Admin — applications, logs, wallet adjustments
| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/applications/:type?status=&limit=` | admin list (`type` = host\|bd\|agency\|ban_appeal); returns `{count, applications}` with `id`. |
| PATCH | `/api/admin/applications/:type/:id` | admin `{status, rejectReason?, agencyId?, bdId?}`. host approved → user `isHost:true, hostApprovedAt`; agency approved → upserts `Agency` + user `agency/agencyStatus`; ban appeal resolved → user `banned:false`, unsets `bannedUntil/banReason`; returns `{fields, application, userFields?, deletedUserFields?, agency?}`. |
| POST | `/api/admin/applications/import`; DELETE `/api/admin/applications/:type/:id` | admin bulk upsert / delete (cleanup) |
| POST | `/api/admin/logs` | admin `{action, targetId, targetUid, details?}`; server sets adminUid/adminEmail/createdAt; returns `{id, log, fields}` for `admin_logs/{id}` mirror. |
| GET | `/api/admin/logs?limit=`; POST `/api/admin/logs/import`; DELETE `/api/admin/logs/:id` | admin list newest-first / bulk import / delete |
| POST | `/api/admin/users/:uid/balance` | admin. Absolute `{coins?, diamonds?}` or atomic deltas `{addCoins?, addDiamonds?}` (non-negative, `note?`); transaction updates user + writes `admin_adjust` ledger rows; returns `{wallet, deltas, transactions, fields}`. |
| GET | `/api/admin/users/:uid` | admin single user (full profile + wallet) for edit UI; 404 if missing. |
| PATCH | `/api/admin/users/:uid` | admin allowlisted profile/flags: strings name/username/gender/country/bio/avatar/photoUrl/phone/language/hostStatus/loginType/banReason/vipReason; booleans canGoLive/isHost/onboarded/welcomeShown/banned/deleted; numbers vipLevel/age; dates vipExpiresAt/vipExpiry/vipUntil/bannedAt/bannedUntil/deletedAt/hostApprovedAt/dob. `banned:false` unsets ban details, `deleted:false` unsets deletedAt, VIP expiry syncs `vipExpiresAt`/`vipExpiry`, `isHost:true` sets hostApprovedAt. Coins/diamonds rejected (use `/balance`); banning/deleting admin accounts or own account is rejected. Returns `{fields, deletedFields, user}`. |
| DELETE | `/api/admin/users/:uid` | admin purge Mongo user; rejects admin accounts and own account; returns `{uid, deleted}`. |
| GET | `/api/admin/rank-payouts?limit=` | admin list newest-first; rows include `id` (= payout key), tab, period, winners, total, paidAt, paidBy. |
| POST | `/api/admin/rank-payouts/pay` | admin `{key, tab 0..3, period 0..2, winners:[{uid,name,coins}]}`. Transaction credits each user's coins + `rank_payout` ledger rows (`idempotencyKey rank_payout:<key>:<uid>`) and writes `rank_payouts/{key}`; duplicate key 409, unknown user 404 (whole txn rollback). Returns `{key, total, payouts:[{uid,name,awarded,coins,balanceAfter}], paidAt, fields}`. |
| POST | `/api/admin/rank-payouts/import`; DELETE `/api/admin/rank-payouts/:key` | bulk import / delete payout record (cleanup; ledger untouched) |
| GET | `/api/admin/withdrawals?status=&limit=` | admin list newest-first; rows include `id`, uid, amount, method, status, handledAt/handledBy. |
| POST | `/api/admin/withdrawals/:id/decide` | admin `{status:'paid'\|'rejected'}`; pending → target only (409 otherwise); sets `handledAt/handledBy/updatedAt`; returns `{fields, withdrawal}`. No wallet mutation (matches legacy admin behaviour). |
| POST | `/api/admin/withdrawals/import`; DELETE `/api/admin/withdrawals/:id` | bulk import / cleanup delete |
| GET | `/api/admin/gifts?limit=` | admin gift catalogue (`gifts` Mongo); `{count, gifts}` each with `id` (giftId), name, price, active, etc. |
| POST | `/api/admin/gifts` | admin create; allowed fields emoji/name/price/category/order/minVipLevel/isGlobalBroadcast/isWeeklyStar/active/luckyWinChance/luckyMaxMultiplier/svgaUrl/lottieUrl/audioUrl/animationUrl; name required, price>0; returns `{id, fields, gift}`. |
| PATCH | `/api/admin/gifts/:giftId` | admin partial update (same allowlist; price>0); returns `{fields, gift}`. |
| DELETE | `/api/admin/gifts/:giftId`; POST `/api/admin/gifts/import` | delete / bulk import from Firestore |
| GET | `/api/admin/staff`; POST `/api/admin/staff`; PATCH/DELETE `/api/admin/staff/:uid`; POST `/api/admin/staff/import` | DB admins (`admins` collection) used by `requireAdmin`; roles super_admin/moderator/finance/support/admin; `active` flag; self-deactivation/removal rejected for non-env admins; returns `{fields, admin}` / `{deleted}`. |
| GET/PUT | `/api/admin/entry-mockup` | Flutter admin config (`config/entry_mockup`): enabled/scale/yOffset/textBelow/showBadge/nameInSvg/clip validated; returns `{fields (incl updatedAt ISO), doc}`. |
| GET/PUT | `/api/admin/vip-decor/:tier` (1..8) | Flutter admin config (`vip_decorations/vip_N`): s1_art/s1_label/s1_type/s2_art/s2_label/s2_type (type allowlist); returns `{fields (incl updatedAt ISO), doc}`. |
| DELETE | `/api/admin/agencies/:agencyId` | admin delete (cleanup) |

### Media — Cloudflare R2
| Method | Path | Notes |
|---|---|---|
| POST | `/api/media/presign-upload` | auth. `{kind:"avatar\|album\|audio\|custom_svga", contentType, size?}` → presigned PUT (5 min) + `key`; limits avatar/album 4MB, custom_svga 8MB, audio 20MB. Live against R2. |
| POST | `/api/media/signed-url` | auth (own key or admin). `{key}` → short-lived (5 min) signed GET URL for private objects. Live against R2. |

After upload, send the returned `publicUrl` as `avatarUrl` in `/api/auth/sync`; store only URLs in Mongo.

## MongoDB collections

`user` (singular: profile + wallet/EXP/VIP/bonus/rank/social/CP counter fields), `transactions` (append-only ledger), `store_items`, `agencies`, `host_applications`, `bd_applications`, `agency_requests`, `ban_appeals`, `admin_logs`, `rank_payouts`, `withdrawals`, `gifts`, `admins`, `config` (entry_mockup), `vip_decorations`, `levels`, `app_config` (settings `main`, `level_tiers`, `level_rules`, `room_levels`, …), `rooms` (full room structural state: title/settings/seats/muted/admins/invites/seatFx/nowPlaying), `room_economy` (room gift/level/rank/listener/weekly-seat counters), `room_kicks`, `room_followers`, `room_messages` (room chat canonical docs), `moments` (moment content + likes/privacy), `moment_comments`, `reports`, `issue_reports`, `room_invites`, `gift_events`, `gift_broadcasts`, `profile_visits`, `chat_counters`, `chats` (DM membership/stranger/read/mute/block state), `chat_messages` (DM content), `inbox_messages` (inbox cards owned by a UID), `blocked_users`, `cp_proposals`, `cp_bonds`, `cp_bond_counters`, `cp_requests`, `cp_pairs`.

Admin imports exist for `chats`, `chat-messages`, `inbox-messages`, `blocked-users`, `rooms-full`, `room-followers`, `room-kicks`, `moments`, `moment-comments`, `issue-reports`, `reports`, `applications` (`/api/admin/applications/import`), `admin-logs` (`/api/admin/logs/import`), `rank-payouts` (`/api/admin/rank-payouts/import`), `withdrawals` (`/api/admin/withdrawals/import`), `gifts` (`/api/admin/gifts/import`) and `staff` (`/api/admin/staff/import`); `/api/admin/rooms/delete` and `/api/admin/moments/delete` remove server rows. Existing 12 chats + 29 DM messages, 22 full room docs, 4 room followers, 4 kick records, 4 moments, 1 issue report, 2 reports, 1 host application, 1 agency request, 1 ban appeal, 144 admin logs and 1 legacy agency were imported/upserted (Firestore had 0 rank_payouts and 0 withdrawals to import); later 52 gifts, 4 Firestore admins → Mongo `admins`, `config/entry_mockup` and `vip_decorations/vip_1` were imported; inbox data owned by other users is not readable by the admin token and stays in Firestore until rewritten. JSON body limit is 4 MB so base64 room cover/wallpaper images fit. Moment photo upload still uses Firebase Storage (not Firestore).

Admin APIs: `GET /api/admin/issue-reports?status=&uid=&limit=`, `PATCH /api/admin/issue-reports/:id {status}`, `GET /api/admin/reports`, applications/logs/balance/user-lifecycle endpoints above, plus delete endpoints for issue-reports/reports/room-invites/gift-events/gift-broadcasts/applications/logs/agencies. The web admin **Reports** page (and dashboard counts/user-detail reports) call the Render admin API; status updates go through `PATCH /api/admin/issue-reports/:id` and mirror `status/resolvedAt/resolvedBy` into Firestore for Flutter admin read-cache. Host/BD/agency request approvals-rejections, ban appeal resolve/reject, wallet adjust and admin logs call the Render API and mirror returned fields/userFields/deletedUserFields; the Logs page reads `GET /api/admin/logs`. Web admin user edit (`editUser` reads `GET /api/admin/users/:uid`; `saveUserEdit` PATCH + `/balance`), VIP grant, livestream lock, ban/unban, soft delete/restore, purge and host removal call `GET/PATCH/DELETE /api/admin/users/:uid` and mirror server `fields`/`deletedFields`; `purgeUser` deletes the Firestore cache doc only after API success. Rankings Rewards `rrPay` now calls `POST /api/admin/rank-payouts/pay` (atomic + ledger, duplicate-key 409) and the page reads `GET /api/admin/rank-payouts`; Withdrawals page reads `GET /api/admin/withdrawals` and `setWithdraw` calls `POST /api/admin/withdrawals/:id/decide` (pending→paid/rejected only) with mirror; `setReport` mirrors server fields; `purgeRoom` calls `/api/admin/rooms/delete` + cache delete. Gifts page now reads/writes `GET/POST/PATCH /api/admin/gifts` (create/update/toggle/bulk) and mirrors; `giftSave`/`giftToggleActive`/`giftBulk` are API-backed. Staff page + `addAdmin`/`delAdmin` use `/api/admin/staff` (mirrored to Firestore `admins`), and `requireAdmin` accepts active Mongo `admins` rows in addition to env admins. Flutter admin tabs `entry_mockup_admin_tab` + `vip_decor_admin_tab` save via `/api/admin/entry-mockup` and `/api/admin/vip-decor/:tier` with Firestore read-cache mirrors. `/api/gifts/send` now charges the server catalogue price and enforces `minVipLevel`/active. Hosting redeployed at `https://apnaclub-97b6f.web.app` (with explicit `hosting.site` in `firebase.json`).

Game collections from the removed feature (`game_tables`, `game_bets`, `game_results`, `game_stats`) are no longer created or exposed by the API; old documents are not used.

## Test & run locally

```bash
npm install
node test/rules.test.cjs   # pure rules tests
npm start                  # requires MONGO_URI for DB routes
```

`GET /health` → `ok:true` and `db:"connected"` on the live service.

## Deploy

- Render Web Service from `prasantchandra16-stack/romo-party-backend`: Build `npm install`, Start `npm start`, health check `/health`.
- MongoDB Atlas Network Access must allow Render.
- Set env vars from `.env.example`; redeploy after env changes.
- Live API: `https://romo-party-backend.onrender.com`
- Web admin panel: `https://apnaclub-97b6f.web.app/render-admin.html` (same Firebase admin login; calls this API with Bearer token; views Overview, Users, Transactions, Store Items, Levels, Active Rules).

## Migration status

1. ✅ **Backend** — Render/Mongo API live: Firebase ID token identity, atomic wallet/ledger, gifts, rewards, active-exp, store, levels, agencies, admin settings, R2 code.
2. ✅ **Flutter** — primary wallet writes moved to API: auth sync, active-exp, gifts (+ host bonus + receiver coins), topup/VIP, daily streak, welcome gift, level milestones, daily bonus, store purchases, gifts; Firestore is read-cache/social state only. Game Center + room dice removed.
3. ✅ **Admin panel** — Render/Mongo admin page connected and deployed.
4. ✅ **R2 media** — `romo-party-media` bucket + Render env configured; presign → upload → signed download verified live; public R2.dev enabled + `R2_PUBLIC_BASE_URL` set, public GET verified with a browser User-Agent.
5. ✅ **Gift rank + room economy** — gift API atomically updates wealth/charm/host/rising + giftSent period counters, room gift/rank counters, room levels, host diamonds and `roomRewards`; Flutter mirrors server snapshots only (`room_screen`, `visitors_screen`, `rank_service`). Existing 22 rooms + 34 user counter snapshots imported; `/api/rank/sync` handles lazy reset. Firestore rules allow the read-cache fields.
6. ✅ **Social counters + room presence/weekly seat stats** — follow/follower arrays+counts, profile visits, chat unread, CP exp/blessings (+bond counters), room listener presence and weekly seat diamonds are server-authoritative in Mongo; clients mirror snapshots. Existing 23 user social rows, 44 visits, 12 chat counters, 2 CP bonds and room listener/weekly stats imported.
7. ✅ **Room chat messages** — text/gift/join/welcome/VIP/room-level announcements + `welcomed_by` acknowledgements are written through the Render message API (Mongo `room_messages`) and mirrored into Firestore for realtime UI.
8. ✅ **CP relationship (complete)** — proposals send/reject/accept/expire, atomic bonds + both users' CP fields, break/unbind + bond deletion/cooldown, hide, and the legacy `cp_requests`/`cp_pairs` screening flow are server-authoritative (`cp_proposals`, `cp_bonds`, `cp_bond_counters`, `cp_requests`, `cp_pairs`); clients mirror snapshots. Existing proposals/bonds/requests imported. Dead ring-inventory reservation and write-only CP notification Firestore writes were removed from the client (no readers).
9. ✅ **DM / chat membership + inbox** — `chats`, `chat_messages`, `inbox_messages`, `blocked_users` are server-authoritative. DM send atomically creates the message, updates `lastMessage/lastAt/last_from`, stranger/accepted flags, unread counters and `chat_counters`. Read/clear/mute/clear-history state, block/unblock, own inbox card upserts/read-marks/deletes, and room mini-DM/follow chat flags run through the API; Firestore is the realtime read-cache mirror only. Firestore rules allow `blocked` self-update, other-user follow `updatedAt`, DM mirror text up to 2000 chars, admin DM message delete and admin inbox read. Verified with a two-user API E2E and an emulator UI DM send (message + chat fields + own inbox card mirrored).
10. ⏳ **Remaining direct Firestore writes** — **Flutter: 0 authoritative live direct writes.** R25 removed the last dead inbox writes (`_openInboxMessage`, `MiniInboxSheet`, `dm_chat_screen` import; room_screen −274 lines, delete-only). Remaining Flutter writes are 138 read-cache/cleanup mirrors by design (125 read-cache + 13 cleanup) plus realtime Firestore reads and Firebase Storage moment photos. **Web admin: partial** — critical money/user/live flows are API-backed, but **63 authoritative direct-write functions remain** on 25/37 pages: **P1 31 fn** (store catalogue/config 16, inventory/backpack 7, VIP/level 3, coin sellers 5); **P2 27 fn** (rooms admin 11, BD 3, content/app_config 13); **P3 5 fn** (media/SVGA uploads). Drift risk: Firestore-only inventory/VIP/level/store/room admin edits do not affect Mongo authority (e.g., store equip checks Mongo ownership; VIP/level Firestore edits don't touch Mongo). Security residual: Firestore catch-all admin rule (active admin can write any doc), users self-update allowlist includes wallet cache fields (Mongo/ledger remain wallet authority), no role-based admin authz; gift price trust fixed; admin API identity unified (env + Mongo admins; Firestore rules/UI dual-store remains). Full tables/line refs: `work/audit-r25/final_status.md`.
11. ✅ **Room structural state (complete)** — room creation, room settings (title/tag/capacity/announcement/cover/wallpaper/lock/enter permission/nowPlaying), seat take/leave/lock/VIP/sticker/fx_clear, moderation (mute/mute_all/remove/kick/ban/invite/admin add-remove), room follow/unfollow, end-room cleanup and clear room messages are server-authoritative (`rooms`, `room_kicks`, `room_followers`, `room_messages`); clients mirror server `fields` into Firestore and keep realtime listeners. Firestore rules allow followers self update, room-admin kick mirror and the full rooms update allowlist. Verified with a two-user API E2E (create/invite/lock/seats/VIP/sticker/admin/mute/kick/ban/state/nowPlaying/follow/clear/end) and rollback cleanup.
12. ✅ **Moments content (complete)** — moment create/delete/privacy, atomic likes and comments are server-authoritative (`moments`, `moment_comments`); clients mirror returned server fields into Firestore and keep the existing realtime streams. Private/friends visibility is enforced server-side for likes/comments; owner-only privacy/delete and comment author/owner delete rules. Firestore rules allow non-owner like mirror `updatedAt`. Verified with an owner + non-admin actor API E2E (create/like idempotency/comments/privacy 403/delete/cleanup).
13. ✅ **Profile / cosmetics / app-shell user state (complete)** — onboarding profile fields, VIP cosmetics (title frame, entry effect, room frame, data card, chat bubble), store equip/unequip with ownership validation, activity `lastActive`, welcome-seen flag, expired VIP/inventory cleanup, and visitor-profile block run through server APIs (`PATCH /api/users/me/profile`, `/active`, `/cleanup-expired`, `/store/equip`, `/social/block`); clients mirror returned user fields and keep Firestore reads. Verified with an API E2E (profile set/addToSet/delete, restricted fields 400, VIP/inventory cleanup, store equip ownership 403, welcome claim response) and Flutter analyzer.
14. ✅ **Reports / support / room invites / gift events (complete)** — `reports`, `issue_reports`, `room_invites`, `gift_events` and `gift_broadcasts` are server-authoritative. Chat/user reports, room report, settings support issue (with attachment), room invite, room gift animation event and global gift broadcast write through Render APIs and mirror server fields into Firestore; listeners/reads unchanged. Room_invites read/create rule added; reports/issue-reports/gift-events rules already matched server fields. Web admin Reports page + dashboard/user reports switched to Render admin API (status updates via API + Firestore read-cache mirror). Verified with a full E2E (reports list, issue resolve/reject, room invite, gift event/broadcast, admin API, hosting page contains API integration, cleanup) and Flutter analyzer.
15. ✅ **Applications / ban appeals / admin logs / wallet adjustments (complete)** — `host_applications`, `bd_applications`, `agency_requests`, `ban_appeals` and `admin_logs` are server-authoritative. Flutter agency/host/BD applications and ban appeal submit through `POST /api/applications`; Flutter admin screen resolves reports, decides host/BD applications, sets balances and writes logs through `/api/admin/issue-reports/:id`, `/api/admin/applications/:type/:id`, `/api/admin/users/:uid/balance` and `/api/admin/logs`, mirroring server `fields`/`userFields`/`deletedUserFields` into Firestore read-cache. Web admin host/BD/agency request approvals-rejections, ban appeals, wallet adjust and logs now call the Render API (with mirrors); the Logs page reads the API. Balance adjustment is transactional (absolute `coins/diamonds` or atomic `addCoins/addDiamonds`) and writes `admin_adjust` ledger rows. `ban_appeals` Firestore rule added (self create/update pending, admin read/update). Imported existing 1 host application, 1 agency request, 1 ban appeal, 1 legacy agency and 144 admin logs. Verified with a full E2E (validation 400s, host approve/reject + isHost side effect, BD approve, agency approve/reject + Agency upsert + agencyStatus, ban appeal resolve/reject + unban/deleted fields, admin log create/list/delete, balance add/revert + admin_adjust ledger + no-op, cleanup + temp-user restore), hosting markers, analyzer 0 errors and APK build 29000.
16. ✅ **Web admin user lifecycle + auth-sync bootstrap + room unkick (complete)** — `GET/PATCH/DELETE /api/admin/users/:uid` provide admin user edit (name/username/gender/country/bio), VIP grant (`vipLevel/vipExpiresAt/vipExpiry`), livestream permission (`canGoLive`), ban (`banned/bannedAt/bannedUntil/banReason`; unban unsets details), soft delete/restore (`deleted/deletedAt`), host flag/host removal, and purge; coins/diamonds still go through transactional `/balance`; banning/deleting admin accounts and own-account delete are rejected. `POST /api/auth/sync` accepts `photoUrl`/`loginType` and stores `updatedAt` (+ new-user defaults). Flutter `_ensureUserProfile` no longer writes Firestore bootstrap — it reads Firestore only, syncs to Mongo, and mirrors whitelisted server user fields (`displayId` only on create); room Block-list Unblock uses moderation `unkick` (host/room-admin; deletes `room_kicks`) and removes the Firestore `kicked` read-cache doc only on success. Web admin `editUser`/`saveUserEdit`/`giveVip`/`toggleLive`/`deleteUser`/`restoreUser`/`purgeUser`/`toggleBan`/`applyBan`/`unbanUser`/`delHost` now call the API and mirror server `fields`/`deletedFields`. Verified with a full E2E (disposable signup + auth-sync bootstrap, admin GET/PATCH + validation 400s, VIP set/clear, ban/unban unsets, soft delete/restore, admin-account protection, purge + list, room kick → non-host unkick 403 → host unkick 200 → duplicate `deleted:false`, cleanup), hosting markers, analyzer 0 errors and APK build 30000.
17. ✅ **Money integrity + remaining Flutter writes + quick wins (complete)** — `POST /api/admin/rank-payouts/pay` pays all winners in one Mongo transaction with `rank_payout` ledger rows and a unique payout key (duplicate → 409; unknown user rolls back); `GET/import/delete` rank payouts. `GET /api/admin/withdrawals` + `POST /api/admin/withdrawals/:id/decide` enforce pending→paid|rejected only (409 otherwise), set handledBy/handledAt, import/delete; no wallet mutation (legacy parity). Flutter `edit_profile_screen` saves through `PATCH /api/users/me/profile` (`entryBanner` limit 4M, `age:null` clears, `age` added to Firestore self-update rule) and mirrors; `bd_requests_screen` decides via `POST /api/bd/agency-requests/:id/decide` (assigned BD or admin; 403 non-assigned, 409 after admin review); `mini_room_bubble` exit uses seats-leave + presence-leave APIs + mirrors (no client listener math). Web admin `rrPay`, `setWithdraw` (buttons only for pending), `setReport` (mirror server fields) and `purgeRoom` (existing `/api/admin/rooms/delete` + cache delete) migrated. Verified with full E2E (multi-winner payout + balances/ledger + duplicate 409 + validation + unknown-user rollback + coin revert, withdrawal paid/rejected state machine + 409/400/404, BD accept/reject + non-assigned 403 + unauth 401 + admin approve + post-review 409, profile 120KB entryBanner + age set/clear + invalid ages, cleanup), rules+hosting deploy, analyzer 0 errors, APK build 31000.
18. ✅ **Gift price authority + DB-backed admin staff + Flutter config tabs (complete)** — `/api/gifts/send` now resolves the gift from the Mongo `gifts` catalogue (by giftId or name), ignores client `price`/display name, charges `gifts.price × quantity`, enforces `minVipLevel` and rejects unknown/inactive gifts; admin gift CRUD (`GET/POST/PATCH/DELETE /api/admin/gifts`, import) and public `GET /api/gifts`; 52 gifts imported. `requireAdmin` accepts active Mongo `admins` rows in addition to env `ADMIN_UIDS/EMAILS`; staff API (`GET/POST/PATCH/DELETE /api/admin/staff`, import) with role/active management, self-lockout protection and 4 imported Firestore admins; web admin Staff page + add/remove migrated (mirror to Firestore `admins`). Flutter `entry_mockup_admin_tab` and `vip_decor_admin_tab` save through config APIs with mirrors; existing entry_mockup + vip_1 imported. Web admin Gifts page/create/update/toggle/bulk migrated. Verified with full E2E (tampered price ignored, ledger name/id/total server-set, idempotent replay, unknown/inactive 400, minVip 403, price update 13→21 reflected, gift admin validation 400/404; DB admin access 200 → deactivate 403 → re-add 200 → remove 403, self-lockout 400s, role update, staff baseline restored; entry-mockup/vip-decor PUT/GET/validation/restore + unauth 401), hosting markers, analyzer and APK build 32000.
19. ✅ **Final audit + dead-code cleanup + verification (Round 25)** — Independent audit: Flutter **0 authoritative live writes** (125 read-cache + 13 cleanup mirrors; 2 dead inbox writes removed in R25; room_screen analyzer issues 40→37, project 162→159, 0 errors). Backend: 151 routes; README table parity; 3 undocumented legacy CP imports noted (`/api/admin/cp-proposals/import`, `cp-requests/import`, `cp-pairs/import`). Final live checks: health 200 db connected; gifts 52; staff 4; applications host 1 / bd 0 / agency 1 / ban_appeal 1; admin logs 144; rank_payouts 0; withdrawals 0; temp user restored (1500 coins / 500 diamonds, vipLevel 0, not host/banned); rules sync `5768BA23`; tests 5/5; hosting content equals local and R23/R24 markers present. APK build 33000 installed/launched. Verdict: backend ✅; Flutter off live direct writes ✅; web admin 🟡 partial (63 direct-write functions remain) — full objective not 100%.

## Final status vs objective (Round 25)

| Objective part | Status | Evidence / remaining |
|---|---|---|
| (1) Render Node/Express + MongoDB API: Firebase ID-token auth, atomic wallet/ledger/reward/store/media | ✅ Achieved | 151 routes live; health 200; tests 5/5; E2E across wallet, gifts (+ server catalogue pricing), rewards, store/equip, CP, rooms, moments, reports, applications, admin logs/balance, user lifecycle, rank payouts, withdrawals, gifts, admin staff; R2 verified earlier; rules sync. |
| (2) Flutter off direct Firestore writes (Firebase Auth retained) | ✅ Achieved for authoritative live writes | Audit R25: **0 authoritative live direct writes**; 125 read-cache + 13 cleanup mirrors remain by design; last 2 dead inbox writes removed (R25); realtime Firestore reads + Firebase Storage moment photos remain. |
| (3) Web admin panel connected to API | 🟡 Partial | API-backed: dashboard, users (edit/ban/VIP/live/delete/restore/purge/host removal), applications, ban appeals, reports, logs, wallet, rank payouts, withdrawals, gifts, staff. Remaining **63 direct-write functions** (31 P1): store catalogue/config 16, inventory/backpack 7, VIP/level 3, coin sellers 5, rooms admin 11, BD 3, content/app_config 13, media 5. |

**Post-audit hotfix (Round 25, Flutter build 34000):** ME/Profile screen aur Edit Profile `avatar`/`entryBanner` URL (`https://lh3...` / `data:` / base64) ko `base64Decode` kar rahe the, jisse release build me ME tab grey ErrorWidget dikha raha tha. Dono ab shared `coverProvider()` (http / data-uri / bare base64) use karte hain; emulator par ME tab verified (ROMEO / VIP8 / HOST profile render), analyzer 0 errors, APK build 34000 (01-01 12:35).

**Wealth pill badges (Round 25 config update):** 11 new assets in `romeo-assets/pill_badges/wealth_level_pill_badges/` (`wealth_lv_0`, `wealth_lv_1_to_10` … `wealth_lv_91_to_100`, webp/png/jpg) verified on jsDelivr (200, image/webp). Firestore `app_config/level_pill_badges.wealth` updated to the new 11 ranges with jsDelivr URLs and matched gradient colors (active/charm untouched); web admin `ppbDefaults()` updated to the same wealth array; hosting redeployed. Verified on emulator: ME profile wealth level 20 renders the new blue shield badge + blue gradient. Wealth pill ka `boostBadge` (46×48, out 12) hata kar `compactBadge` (32×34, out 6, padding 27) kiya gaya — active/charm (38×40) se thoda chhota (ME + visitors pill); APK build 36000.

**Honest completion:** Phase 1 core server-authoritative migration is complete and live. The full objective as stated is **not 100% complete** because web-admin content/inventory/room/BD config writes still go directly to Firestore, and Firestore-rules hardening (catch-all admin rule, users wallet self-update allowlist, role-based admin authz) remains. Goal kept open with the residual register in `work/audit-r25/final_status.md`. No blockers — remaining work is known, scoped and deployable in follow-up rounds.
