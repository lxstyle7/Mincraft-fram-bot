# Minecraft Farm Bot

> **Account: OFFLINE / cracked Java Edition.** `config.json` sets
> `auth: "offline"`, username `gdghghuebggbg`, version `1.21.4` — no
> Microsoft/premium login. **Workflow: account already registered,
> LOGIN ONLY (`/login` on login prompt → lobby; `/register` is never
> sent); then `/server survival` → Survival promptly.** Password source:
> Render's `MC_SERVER_PASSWORD` env var wins if set; otherwise
> `serverAuth.password` in `config.json` is used (owner's private repo;
> `config.example.json` keeps an empty placeholder). Keep the repo private.
>
> **Unzip and use:** unzip the zip, open the `minecraft-farm-bot`
> folder, and upload its **contents** to the GitHub repo root — the
> `src` folder as a folder (with `bot.js` inside it), and
> `config.json`, `config.example.json`, `package.json`,
> `render.yaml`, `README.md`, `.gitignore` at the repo root. Do NOT
> upload the zip itself, and do NOT upload the outer folder as a
> folder (Render must see `render.yaml`/`package.json` at the root).


## Exact workflow (nothing else)

1. Connect to **play.bananasmp.net** (offline, `gdghghuebggbg`, 1.21.4).
2. Immediately on the login prompt (fallback within **3 seconds**), send
   `/login <password>` — **login only, never `/register`**.
3. On login success, the bot is in the **lobby**.
4. Immediately (**≤1 second**) send **`/server survival`** — no compass.
   On Survival arrival outside the farm, **walk a few blocks forward once, then stand still** (walk only, no sprint), then stop near spawn.
5. Wait only for a **whitelisted TP** (`LX_Style`/`emranigs`); accept it
   and click the confirm GUI.
6. On farm arrival, start coordinate-based work (bone shop, chest ring,
   AFK loop). If it spawns inside the farm, skip the walk/TP wait and
   go straight to work.

## হুবহু workflow (এর বাইরে কিছু না)

1. **play.bananasmp.net**-এ connect করবে (offline, `gdghghuebggbg`, 1.21.4)।
2. Login prompt এলেই সঙ্গে সঙ্গে (না এলে **৩ second**-এর মধ্যে) `/login <password>`
   পাঠাবে — **শুধু login, `/register` কখনো না**।
3. Login সফল হলে bot **lobby**-তে আসবে।
4. সঙ্গে সঙ্গে (**১ second**-এর মধ্যে) **`/server survival`** পাঠাবে — compass না।
   Survival-এ পৌঁছে farm-এর বাইরে থাকলে **কয়েক block সামনে হাঁটবে একবার** (শুধু হাঁটবে, দৌড়াবে না), তারপর **একদম স্থির দাঁড়িয়ে** TP-এর জন্য অপেক্ষা করবে। TP accept/confirm/transfer-এর সময় bot একদম নড়বে না (নড়লে TP cancel হয়); farm-এ পৌঁছানোর পরই কাজ শুরু হবে।
5. শুধু **whitelist-এর TP**-এর জন্য অপেক্ষা করবে (`LX_Style`/`emranigs`);
   TP accept করে confirm GUI-তে click করবে।
6. Farm-এ পৌঁছালে coordinate অনুযায়ী কাজ শুরু করবে (bone shop, chest
   ring, AFK loop)। Farm-এর ভেতরে spawn হলে walk/TP wait বাদ, সরাসরি কাজ।

A small Node.js + [Mineflayer](https://github.com/PrismarineJS/mineflayer) bot for
**Minecraft Java Edition**. Its only job:

1. On joining **play.bananasmp.net**, it **logs in only** in-game
   (the account is already registered; **`/register` is never sent** —
   a register prompt, if one somehow appears, is logged and answered
   with `/login` only): `/login` → lobby.
2. After login it goes **lobby → `/server survival` → Survival**
   (command only — no compass is equipped or right-clicked and no
   Server Selector GUI is clicked; compass presence is only a
   login-success / still-in-lobby signal). The bot sends the command,
   waits up to ~4 seconds for the teleport, and retries a few times with
   spacing if it is still in the lobby. **First time only**, it then
   waits in the Survival lobby (health status `waiting-tp`) until a
   **whitelisted person at the farm sends it a TP request**
   (`/tpahere <bot>`; the bot replies `/tpaccept <player>`, then
   clicks the green **ACCEPT REQUEST** lime shulker box in the
   **"Confirm Request" GUI** that opens — about slot 14 — and waits
   5–6 seconds for the transfer). The **first spot it is TP'd to
   inside the farm becomes its home site** — recorded, used as its
   AFK spot, and **`/sethome 1` is sent exactly once** there.
   **After that, on every reconnect/restart** the same
   login → lobby → `/server survival` route **automatically spawns it
   at the farm, because its last location persists** — **no home
   command is ever sent** (`home.returnCommand` stays empty/disabled).
   If it ever spawns outside the farm area (first run, or something
   moved it), it waits for a whitelisted TP as above.
   ⚠️ So the **whitelist usernames are required before the first run** —
   with nobody whitelisted at the farm, the first setup cannot happen.
   After that first setup, set **`home.setupComplete: true`** in
   `config.json` so Render restarts never redo setup.
3. Buy **bone** from the server shop (confirmed flow): **`/shop`** →
   **"Shop | Menu"** → click the **"MOB DROPS"** category → **"Shop |
   Mob Drops"** → click **Bone** (first item, **$25 per bone**) →
   **"Buying Bone"** GUI → click the chest icon **"Buy More"** →
   **"Buy stacks of Bone"** GUI → click the **36-stacks option**
   (options are 1–9 stacks and 36). The bot does **not check the
   balance normally**: it just tries to buy 36 stacks, and **only if
   buying fails** does it run **`/balance`** (confirmed reply:
   `$ Your Balance: $490,464.31`) and then buy **as many stacks as it
   can afford** by combining the smaller stack options (e.g.
   31 = 9+9+9+4, reopening the shop per click; one stack = $1600).
   If it cannot buy any more, it goes AFK (below). A purchase that
   fails **despite a balance above $60,000** is treated as a
   shop/other error instead: back off and retry, not AFK forever.
   The **inventory must contain only bone** — strictly: **nothing is
   kept** (`keepItems: []`). Anything else found at the farm — a lobby
   compass
   included, if it ever appears — is **thrown away** (the bot steps
   away so it does not pick it back up). The check runs **every
   cycle, before buying and before depositing**, so every trip
   carries a **full 36 stacks**.
4. Deposit into chests in a **ring**: serially in the configured
   coordinate order, **shift-clicking each bone stack** in the open
   Large Chest window so everything moves together; a full chest
   moves to the next, **wrapping from the last back to the first**.
   **Partial-chest loop (the common case):** if a chest already
   holds some bone and cannot take all 36 stacks, the stacks that
   do not fit stay in the inventory as **leftover**. The bot does
   **not** buy again while any leftover remains — it carries the
   leftover to the **next chest** in the ring and deposits there,
   continuing chest-to-chest until the inventory is **completely
   empty**. Only then does it buy the next 36 stacks. If **all 56
   chests are full** and leftover still remains, it stands AFK at
   the AFK spot (1183, 277, -8422) **holding the leftover**,
   periodically re-checks the ring, deposits the leftover first
   when space frees up, and buys only after the inventory is empty.
5. Keep going while it has in-game money. Other players top the bot
   up with the normal **`/pay <player> <amount>`** command (the bot
   itself never pays, and **no "money received" message is needed**).
   When it **cannot buy any more**, it **immediately goes to the AFK
   coordinate (1183, 277, -8422)** and stands there, **checking
   `/balance` every 5 minutes** (`money.recheckIntervalMs: 300000`).
   It **resumes only when the balance is above $60,000**
   (`money.afkResumeBalance: 60000`; a full 36-stack buy costs
   $57,600); at or below $60,000 — or if the balance cannot be read —
   it stays AFK and retries on the next 5-minute cycle. That loop
   never breaks. Likewise, when **every chest in the ring is full**,
   it stands AFK and periodically re-checks for freed space.
6. Stay inside a configured coordinate area (**limitation area** — it never
   pathfinds or acts outside the box, and a monitor stops movement if it
   is ever far outside), and accept teleport requests **only from
   whitelisted usernames**. If it ever ends up far outside the farm
   (death/respawn, lobby, Survival lobby), it pauses work, redoes the `/server survival` navigation into Survival
   (spawning at the farm if its last location persisted there), and waits for a
   whitelisted TP instead of walking back.
7. **Walk only — never sprint.** Sprinting drains hunger and the bot
   cannot be fed inside its loop, so pathfinder sprinting is disabled,
   `movement.allowSprinting` must stay `false` (the bot refuses to
   start if it is `true`), and a guard clears any sprint control
   state that ever appears. All movement is at walking speed.
8. **Loops never break.** Every cycle error is caught, logged, backed off,
   and the loop resumes from a safe re-check of inventory/balance/chest
   state; a watchdog restarts the main loop if it ever exits while still
   connected; stuck pathfinding times out and retries; all 56 chests full
   means AFK at the AFK spot (holding any leftover) plus periodic ring recheck for freed space, not stopping.
9. If it gets disconnected (kick, server restart, …), **reconnect every
   5 minutes** forever, log in again, re-enter Survival via
   `/server survival`, and spawn back at the farm (last location persists).

> ⚠️ Before running it anywhere, verify the server's rules yourself.
> The owner believes bots/AFK are allowed on Banana SMP, but rules change,
> and using a bot where it is banned can get the account punished.

## সারসংক্ষেপ (Bengali summary)

এই bot-এর কাজ একটাই: /shop দিয়ে "Mob Drops" category-তে click করে
Bone-এ click করবে (একটা bone $25), তারপর "Buy More"-এ click করে
"Buy stacks of Bone" GUI থেকে 36 stack-এর option-এ click করে
inventory ভরে ফেলবে। Balance সে normally check করবে না; কিনতে
ব্যর্থ হলেই শুধু /balance check করে যত stack কেনা যায় ততটাই
কিনবে (ছোট stack option গুলো মিলিয়ে, যেমন 31 = 9+9+9+4), আর
কিনতে না পারলে সঙ্গে সঙ্গে AFK coordinate-এ (1183, 277, -8422)
গিয়ে দাঁড়িয়ে থাকবে, আর প্রতি ৫ মিনিট পর পর নিজের /balance
check করবে; balance 60,000-এর উপরে গেলেই (36 stack-এর দাম
57,600) আবার কাজ শুরু করবে, তার নিচে থাকলে AFK-তেই থাকবে।
অন্যরা normal /pay command দিয়ে bot-কে টাকা পাঠাবে; টাকা পাওয়ার
message-এর কোনো দরকার নেই। Inventory-তে শুধু bone-ই
থাকবে — কিছুই রাখা হবে না; lobby-র compass সহ অন্য কিছু থাকলে
ফেলে দেবে। প্রতিটা
cycle-এ, কেনার আগে আর chest-এ রাখার আগে, inventory check হবে,
তাই প্রতিবার পুরো 36 stack-ই আসবে। Bot কখনো দৌড়াবে না, শুধু
হেঁটে হেঁটে কাজ করবে, কারণ দৌড়ালে খাবার লাগবে আর loop-এর
ভেতরে খাবার দেওয়া সম্ভব না। তারপর
chest-গুলোতে ring আকারে ঘুরে ঘুরে shift-click করে সব bone একসাথে
রাখবে: একটা chest ভরে গেলে পরেরটায়, শেষের পর আবার প্রথমটায়।
কোনো chest-এ আগে থেকে কিছু bone থাকলে পুরো 36 stack নাও ধরতে
পারে — তখন যেগুলো ধরবে না সেগুলো inventory-তে leftover থেকে
যাবে। Leftover থাকা অবস্থায় bot আবার কিনবে না; বাকিগুলো নিয়ে
পরের chest-এ যাবে, এভাবে chest থেকে chest-এ ঘুরতে ঘুরতে
inventory পুরোপুরি খালি করবে, তারপরই আবার 36 stack কিনবে।
সব 56টা chest ভরে গেলেও leftover থেকে গেলে AFK spot-এ
(1183, 277, -8422) leftover হাতে নিয়েই দাঁড়িয়ে থাকবে, মাঝে
মাঝে ring check করবে, জায়গা খালি হলে আগে leftover ঢুকিয়ে
inventory খালি করে তারপর কিনবে। নির্দিষ্ট coordinate এলাকার
বাইরে সে যাবে না, আর শুধু whitelist-এর মানুষদের TP accept করবে।
Bot-টা Render-এ host হবে, UptimeRobot প্রতি ৫ মিনিটে ping করে জাগিয়ে রাখবে।
Server-এ (play.bananasmp.net) ঢুকলে bot শুধু login করবে — account
আগেই registered, `/register` কখনো পাঠানো হবে না। Login করে
lobby-তে যাবে। তারপর `/server survival` command দিয়ে
Survival-এ যাবে (compass click করা হবে না), farm-এ থাকা whitelist-এর কেউ TP দিয়ে farm-এ আনবে,
আর bot সেখানে একবারই /sethome 1 দিয়ে home সেট করে নেবে। এরপর থেকে প্রতিবার reconnect/restart-এ login করে lobby থেকে
`/server survival` দিয়ে Survival-এ ঢুকলেই bot নিজে নিজে
farm-এ spawn হবে, কারণ ওর শেষ location-টাই থেকে যায় — কোনো
home command কখনো দেওয়া হবে না। বাইরে spawn হলে whitelist-এর
TP-এর জন্য অপেক্ষা করবে। /sethome আর কখনো repeat হবে না। প্রথম setup
হয়ে গেলে config.json-এ home.setupComplete: true বসিয়ে দিতে হবে,
যাতে Render restart-এ setup আবার না হয়। Loop কোনোভাবেই break হবে
না: error হলে backoff দিয়ে আবার শুরু থেকে check করে চলতে থাকবে, সব
chest ভরে গেলে AFK থেকে মাঝে মাঝে ring-এ জায়গা খালি হলো কিনা
check করবে।
Limitation area-র বাইরে bot কখনো যাবে না বা কাজ করবে না। Server
restart হলে প্রতি ৫ মিনিট পর পর reconnect করে login করে
`/server survival` দিয়ে Survival-এ ঢুকে farm-এই spawn হবে।
Login password শুধু Render-এর environment variable-এ থাকবে —
GitHub-এও না, chat-এও কাউকে পাঠিও না।

## Run it locally (for testing)

1. Install [Node.js](https://nodejs.org) 18 or newer.
2. In this folder: `npm install`
3. `config.json` already ships **filled in** (all owner inputs collected;
   no secrets in it). `config.example.json` is an identical reference copy.
4. Set the in-game login password in your shell (never in a file):
   `MC_SERVER_PASSWORD='<the password you chose>' npm start`
   (PowerShell: `$env:MC_SERVER_PASSWORD='<...>'; npm start`)

> **⚠️ Delete stale env vars:** In the Render dashboard, Environment tab,
> the ONLY variable should be `MC_SERVER_PASSWORD`. If you see
> `MC_USERNAME`, `MC_HOST`, `MC_AUTH`, `MC_VERSION`, `MC_PORT` or
> `BOT_CONFIG_JSON` from an earlier setup, DELETE them. The bot now
> ignores them (config.json is the only config source) and logs a
> WARNING if they are present — a stale `MC_USERNAME=marzia` once
> silently overrode the correct username and caused a premium-account
> kick. Every connect log line now prints the exact username/auth/host
> being used, so check that line first when debugging kicks.


The bot refuses to connect while `serverAuth` is enabled but no password
is available from either source. Password resolution: the
`MC_SERVER_PASSWORD` environment variable wins when set; otherwise
`serverAuth.password` in `config.json` is the fallback (owner's choice,
private GitHub repo — keep it private; the log warns when the config
fallback is used, without printing the value). `config.example.json`
contains only an empty placeholder.

## Deploy: GitHub → Render (free) + UptimeRobot

1. Upload **all files in this folder** to your **private** GitHub repo
   (including `config.json` — it contains the in-game password at the
   owner's request, so the repo must stay private). `.gitignore`
   excludes only `node_modules/`, `.auth-cache/`, `state.json`, `*.log`,
   and `.env`.
2. On [Render](https://render.com): **New → Blueprint**, pick the repo.
   `render.yaml` creates a free Node web service (`npm install` build,
   `npm start`, health check `/health`).
3. Optionally, in the Render dashboard set `MC_SERVER_PASSWORD` — if
   set it overrides `serverAuth.password` in `config.json`; if unset,
   the config value is used. Delete any stale `MC_USERNAME`/`MC_HOST`/
   `BOT_CONFIG_JSON` variables. The bot refuses to connect only if
   neither source provides a password while `serverAuth`
     is enabled. (No other env vars are needed; everything else is in
     the committed `config.json`.)
4. Deploy. Open `https://<your-service>.onrender.com/health` — you should
   see JSON like `{"ok":true,"botState":"working",...}`.
5. On [UptimeRobot](https://uptimerobot.com): **Add New Monitor** →
   type **HTTP(s)**, URL `https://<your-service>.onrender.com/health`,
   monitoring interval **5 minutes**. That ping keeps the free service awake.
6. **First run:** the bot **logs in only** (`/login <password>`; the
   account is already registered, `/register` is never sent), goes
   to the lobby, sends
   **`/server survival`**, and waits in Survival. Someone whitelisted
   (**LX_Style** or **emranigs**) must be at the farm and send
   `/tpahere gdghghuebggbg`; the bot accepts (including the Confirm Request
   GUI click), lands at the farm, sends **`/sethome 1` once**, and starts
   work. Later logins re-enter Survival via `/server survival` and spawn
   back at the farm automatically (last location persists; no home
   command is ever sent).
7. After that first setup succeeds, set **`home.setupComplete: true`** in
   `config.json`, push to GitHub, and let Render redeploy — then restarts
   can never redo setup or send `/sethome 1` again.

### Reading the logs

Render dashboard → your service → **Logs**. Each line is timestamped.
Healthy run looks like: `In-game password source: ...` →
`Server chat: AUTH » Login using /login [hidden] You have 3 attempts` →
`Sending login command (password hidden), attempt 1/2` →
`Server login complete (...)` → `Lobby navigation (...): sending "/server survival" ...` →
`Survival arrival: walking a few blocks...` → `waiting for a whitelisted TP` → `Accepting TP request from whitelisted player ...` → `Bot is
inside the farm area; starting work.` The `/health` JSON shows the
current state (`connecting`, `waiting-tp`, `working`, `afk`,
`reconnecting`, `config-error`) without exposing host, username, or
balance.

### Troubleshooting

- **`botState: "config-error"` / no password available** — set
  `MC_SERVER_PASSWORD` in Render or `serverAuth.password` in config.json.
- **Login rejected / wrong password** — there are only **3 attempts**;
  the bot never retries within a session, it disconnects and reconnects
  after 5 minutes. If it repeats, the configured password is wrong (or
  the account was registered with a different one): fix
  `MC_SERVER_PASSWORD` in Render (it wins) or `serverAuth.password`.
- **Version rejected / disconnects right at join** — the bot connects
  as Minecraft **1.21.4** (`server.version`; the server accepts
  1.21–26.3).
- **Stuck in `waiting-tp`** — nobody whitelisted has TP'd it in yet:
  from the farm, LX_Style/emranigs should send `/tpahere gdghghuebggbg`. Check
  the logs for the exact TP message seen if it is ignored (the confirmed
  text is `TELEPORT: The player <name> wants you to teleport to them!`).
- **Stuck in the lobby** — check the logs for `Lobby navigation` lines:
  the bot sends `/server survival` up to `lobby.commandAttempts` times,
  waiting `lobby.commandWaitMs` after each. The command is fixed to `/server survival` in code.
- **GUI text changed** (shop/TP items renamed by a server update) —
  the bot logs the menu item names it saw; update the matching
  `textRegex` in `config.json` (`shop.guiSteps`,
  `teleport.acceptGui.itemTextRegex`) or the fallback slot, push, and
  redeploy.
- **AFK with money in the bank** — by design it resumes only when the
  balance is **above $60,000**, checking every 5 minutes. Top it up
  with `/pay gdghghuebggbg <amount>`.

### Login only and the 5-minute reconnect loop

- On **every** join (first connect and every reconnect) the bot waits for
  the server's login prompt. The account is already registered, so
  **`/register` is never sent**; a register prompt, if one somehow
  appears, is logged and answered with `/login` only. The confirmed Banana SMP prompt
  (owner screenshot) is `AUTH » Login using /login <password>. You have
  3 attempts`, with a bossbar countdown (`You have 24 seconds left to
  log in`) — so the deadline is only **~30 seconds** and there are just
  **3 attempts**. Prompted to log in → it sends `/login <password>`
  **immediately**, with no artificial delay. If no prompt appears
  within `promptWaitMs` (default 3s), it sends login once as a fallback,
  still well inside the deadline. Login is sent **at most twice per
  session** (one retry only if the server re-asks 5s+ later with no
  failure message), so a repeating prompt cannot cause spam or
  burn attempts. If a failure message matches `serverAuth.failureRegex`
  (wrong/incorrect/invalid password, login failed),
  the bot **stops at once — it never retries attempts** — disconnects,
  and lets the 5-minute reconnect loop retry a fresh session (check
  `MC_SERVER_PASSWORD` if that repeats). Attempt-count wording alone
  ("You have 3 attempts", "attempts left/remaining") never counts as
  a failure, and a repeated login prompt is not a rejection
  unless it explicitly says the password was wrong. **Diagnostics:**
  every server chat/system message is logged during the auth phase as
  `Server chat: ...` (rate-limited to 20/minute after login), the
  password value and any `/login ...` echo are redacted, a failure
  match logs the exact matched message, and startup logs which
  password source was used (env var vs `config.json`, never the value). Auth success is detected by
  lobby side signals after **login** was sent — the
  **lobby compass present in inventory** (presence only; it is never
  equipped or clicked), a **success message**, or **spawning inside
  the farm** (a failure message always wins). A bare teleport right
  after sending login is NOT counted on its own.
  If auth does not succeed within `loginTimeoutMs` (default 30s),
  it disconnects and the reconnect loop tries again.
- After **any** disconnect — kick, crash, or a **server restart** — the
  bot waits a fixed **5 minutes** (`reconnect.fixedDelayMs`, default
  `300000`) and reconnects, forever (`maxAttempts: 0`). After a restart
  it logs in again, re-enters Survival via `/server survival`, and spawns
  back at the farm (last location persists; join flow below).
- **Join flow (confirmed): login only → lobby → `/server survival`
  → Survival → work** (`/register` never sent). First time only, it
  then waits in the Survival lobby for a whitelisted TP to the farm
  and sends **`/sethome 1` once** there. After that first setup, set
  **`home.setupComplete: true`** in `config.json` and redeploy
  (Render's filesystem is ephemeral; this flag guarantees restarts
  never redo setup or send `/sethome 1` again). On every later
  reconnect, entering Survival **automatically spawns it at the
  farm because its last location persists** — **no home command is
  ever sent** (`home.returnCommand` stays empty/disabled, and
  validation refuses a non-empty value). If it spawns outside the
  farm area (first run, or something moved it), it waits for a
  whitelisted TP.
  After login the bot is in the lobby. It enters Survival with the
  **`/server survival` command ONLY** (`lobby.enterCommand`): send the
  command once, wait `lobby.commandWaitMs` (default 4000ms) for the
  teleport/world change, and if it is still in the lobby (lobby
  compass still present / no teleport seen) retry up to
  `lobby.commandAttempts` times (default 3) with `lobby.retryDelayMs`
  spacing, logging every step. **No compass is equipped or
  right-clicked and no Server Selector GUI is clicked** — compass
  presence is only a login-success / still-in-lobby signal. If a
  navigation round fails, it stays in the waiting state and retries
  after `lobby.retryCooldownMs`. In Survival it waits — health
  endpoint shows `"botState":"waiting-tp"` — until a **whitelisted
  person at the farm sends it a TP request**; it accepts and
  teleports to the farm. The
  **first spot it arrives at inside the farm area becomes its home
  site**: recorded in `state.json`, logged, used as the AFK spot from
  then on (overriding `area.afkPosition` while
  `home.autoSetFromFirstTp` is on), and **`home.setHomeCommand`
  (default `"/sethome 1"`) is sent exactly once** while standing there.
  From then on, every login/reconnect re-enters Survival via
  `/server survival` and **spawns at the farm automatically
  (last location persists)** before working; **no home command is
  ever sent**. Note Render's filesystem is ephemeral, so the
  recorded home/setup flag in `state.json` may reset on
  redeploy/spin-down — pin **`home.setupComplete: true`** in
  `config.json` after the first setup so setup is never redone. The `area` bounds are
  still required in config. No buying, depositing, balance checks, or
  pathfinding happen until the bot is inside the farm `area` box
  (**limitation area**: movement targets outside it are rejected and
  a 1-second position monitor stops movement if the bot is ever far
  outside). If a TP or Survival spawn lands it just outside the box
  but within `area.entryToleranceBlocks` (default 64) of the AFK/home
  spot, it walks in instead of waiting. If it later finds itself far
  outside (death/respawn to lobby, restart teleport), it pauses work,
  redoes the `/server survival` navigation into Survival
  (cooldown-guarded), and waits for a whitelisted TP if it did not
  spawn at the farm.
  ⚠️ **Whitelist usernames are therefore required before the first
  run**, and someone whitelisted must be at the farm to TP it in for
  that first setup.
- **Loops never break.** The work loop has no cycle limit (a legacy
  `timing.maxCycles` is ignored). Every cycle error — failed purchase,
  unreadable balance, chest that won't open, stuck pathfinding
  (times out after `timing.pathTimeoutMs`) — is caught, logged,
  cleaned up (window closed, movement stopped), backed off
  (`timing.errorBackoffMs` doubling up to `timing.maxErrorBackoffMs`),
  and the loop resumes from the top with fresh inventory/balance/chest
  checks. A watchdog restarts the main loop if it ever exits while
  still connected. All 56 chests full → AFK at the AFK spot holding any leftover, wait, recheck
  the ring for freed space, resume. Disconnects reconnect
  every 5 minutes forever.

### Honest caveats about Render free tier

- Free web services **spin down after 15 minutes** without inbound traffic;
  the next request then takes ~1 minute to wake. UptimeRobot pinging every
  5 minutes prevents spin-down while it is running.
- The free tier includes **750 instance hours/month per workspace**. One
  always-awake service uses about **720–744 hours/month**, so it fits — but
  only just, and any second free service would share the same pool.
- The filesystem is **ephemeral**: `.auth-cache/` tokens and `state.json`
  (which chest it was filling, and the recorded home site) are lost on
  spin-down/redeploy; the home is re-recorded on the next TP. With
  Microsoft auth that can mean **logging in again** via device code after a
  restart. Offline/cracked auth has no tokens, so it avoids this problem.
  (The bot also skips full chests by itself, so lost chest state is not fatal.)
- Render runs in a datacenter; **some Minecraft servers flag or block
  datacenter IPs** or treat them as suspicious logins. If the bot cannot
  join from Render but works from home, this is the likely reason.

## Configuration reference

See `config.example.json` — every section has a `_comment` explaining it.
Highlights:

- `server` — host, port, version (`false` = auto-detect), auth type.
- `area` — the farm box (bounds still required), plus the fallback AFK
  spot inside it (used until a home site is recorded). Work only happens
  inside the box; movement targets outside it are rejected. Just outside
  but within `entryToleranceBlocks` (default 64) of the AFK/home spot,
  the bot walks in; far outside (lobby/Survival lobby), it waits for a
  whitelisted TP (`waiting-tp` status, position polled every
  `waitingPollMs`).
- `item` — `name: "bone"`, `estimatedPricePerItem: 25` ($25 per bone;
  one stack = $1600), `minimumBalanceReserve`, and
  `buyQuantityPerCycle` (`null`/`0` = full `shop.targetStacks`
  target; a positive number caps bones per cycle).
- `inventory` — **strictly bone only**: `dropNonItemItems: true`
  throws away anything that is not bone while at the farm (then
  steps away so it is not picked back up), checked **every cycle,
  before buying and before depositing**. `keepItems: []` — nothing
  is kept (a lobby compass found at the farm is thrown away too),
  and every trip carries a full 36 stacks.
- `movement` — `allowSprinting: false`, enforced: the bot **walks
  only and never sprints** (sprinting drains hunger; it cannot be
  fed inside its loop). Setting it `true` makes the bot refuse to
  start; pathfinder sprinting is disabled and a guard clears any
  sprint control state.
- `shop` — confirmed flow (`flow: "stacks"`): `method: "gui"`,
  `openCommand: "/shop"`, then name-based `guiSteps`
  `[{textRegex:"mob drops"}, {textRegex:"^bone\\b"}, {textRegex:"buy more"}]`
  — Shop | Menu → MOB DROPS category → Bone → "Buying Bone" GUI →
  "Buy More" chest icon → "Buy stacks of Bone" GUI — found by
  display-name/lore text, colour codes stripped; a step's `slot`
  overrides the scan. Then the stack option for the wanted number of
  stacks is clicked: `stackOptions` (default `[36,9,8,7,6,5,4,3,2,1]`)
  are matched by item count and/or name/lore containing the number,
  with `stackOptionSlots` as configurable fallback slots. The bot
  tries **36 stacks first without checking the balance**; only if
  buying fails does it check `/balance` and combine smaller options
  (reopening the shop per click, capped by `maxShopOpensPerCycle`)
  to buy as many stacks as affordable. Every purchase is verified
  against the inventory count; a partial gain is deposited and
  buying repeats; the main loop never breaks. `flow: "legacy-clicks"`
  restores the old repeated-click behaviour (`clickMode`,
  `clickStrategy`, legacy `guiSlots`); `method: "command"` sends
  `buyCommand` instead.
- `money` — `balanceCommand: "/balance"`, checked **only when buying
  fails** (never normally), and then every 5 minutes while AFK for
  money. Confirmed reply `$ Your Balance: $490,464.31`;
  `balanceRegex` captures the amount (commas/decimals). Others pay
  the bot with the normal **`/pay <player> <amount>`** (the bot never
  pays); **no "money received" message is needed**, so
  `paymentReceivedRegex` stays `""` and is ignored. When the bot
  cannot buy any more it **immediately goes to the AFK coordinate
  (1183, 277, -8422)**, checks `/balance` every
  `recheckIntervalMs: 300000` (5 minutes), and **resumes only when
  the balance is above `afkResumeBalance: 60000`** (36 stacks cost
  $57,600); at/below $60,000 or an unreadable balance means stay AFK
  and retry next cycle — the loop never breaks. A failed purchase
  with a balance above $60,000 backs off and retries instead.
- `chests.positions` — the owner's 56 double-chest coordinates in
  **ring** order (already filled in): fill serially, full
  chest → next, last → wraps to first; a partly-full chest leaves
  leftover in the inventory, which is carried to the next chest
  until empty (never buy while leftover remains); all full → AFK
  at the AFK spot holding the leftover +
  periodic recheck. `depositMethod: "shift-click"` (default)
  shift-clicks each bone stack in the open chest window so
  everything moves together, falling back to `container.deposit` if
  shift-click moves nothing.
- `teleport` — whitelist (**required, non-empty**: a whitelisted person at
  the farm must TP the bot in; currently `LX_Style` and `emranigs`),
  request-message regex (confirmed text `TELEPORT: The player <name>
  wants you to teleport to them! [Accept] [Deny]`; group 1 = player
  name, older Essentials wordings kept as alternates), the accept command
  (`/tpaccept {player}`), and `acceptGui` for the confirmed
  **"Confirm Request" GUI** that opens after `/tpaccept`: the bot
  clicks the green **ACCEPT REQUEST** lime shulker box (found by
  name/lore via `itemTextRegex`, corroborated by
  `itemName: "lime_shulker_box"`, `slot: 14` fallback) and waits
  `transferWaitMs` (default 6000) for the teleport. **Security:** the
  GUI is clicked only if it opens within `acceptGui.openTimeoutMs`
  (default 10s) of a **whitelisted** request triggering `/tpaccept`;
  a Confirm Request GUI with no such pending request is closed and
  logged, never clicked, so non-whitelisted TPs are never accepted.
  If no GUI opens in time, the command-only accept is assumed to
  have worked and the waiting-for-farm-area logic continues; failures
  leave the bot in `waiting-tp`, loop intact.
- `serverAuth` — in-game **login only** (account already registered;
  no register command exists): login command (`{password}` filled from
  `MC_SERVER_PASSWORD` env var if set, else `serverAuth.password`),
  prompt/success/**failure**
  regexes (a failure match stops all further attempts that session),
  prompt wait (default 3s) + login timeout (default 30s), tuned to the
  server's ~30s / 3-attempt login deadline.
- `lobby` — lobby → Survival navigation, **command only**:
  `enterCommand` (fixed `"/server survival"`),
  `commandAttempts` (default 3 sends per round), `commandWaitMs`
  (default 4000, wait for teleport after each send), `retryDelayMs`
  spacing between retries, `retryCooldownMs` between failed rounds,
  and `delayMs` pause after login/respawn. There is no compass/GUI
  navigation method.
- `home` — `autoSetFromFirstTp` (record the first TP landing spot inside
  the farm as the home/AFK site), `setHomeCommand` (default
  `"/sethome 1"`, sent **once** at first setup; `""` = don't send),
  `returnCommand` (**empty/disabled on purpose**: no home command is
  ever sent, because after entering Survival the bot spawns at its
  last location — the farm; validation refuses a non-empty value),
  and `setupComplete` (set `true` in `config.json` after the first
  setup so Render restarts never redo it).
- `timing` — `cycleDelayMs`, `pathTimeoutMs` (stuck pathfinding),
  `errorBackoffMs` / `maxErrorBackoffMs`. No cycle limit: the loop
  runs continuously.
- `reconnect` — fixed delay between reconnects (`fixedDelayMs`, default
  300000 = 5 minutes); `maxAttempts: 0` = retry forever.

## Owner inputs checklist (all collected)

**All inputs collected — this is the one final package** for one full
test run. `config.json` ships filled in (committed to GitHub, no
secrets); the only secret is `MC_SERVER_PASSWORD` in the Render
dashboard:

- [x] Server IP confirmed: **play.bananasmp.net**, port 25565 (already
      set in `config.example.json`)
- [x] Account confirmed: bot username **gdghghuebggbg**, offline/cracked
      Java Edition (`auth: "offline"`)
- [x] Login prompt confirmed by screenshot: `AUTH » Login using /login
      <password>. You have 3 attempts` + ~30s bossbar countdown (bot
      logs in immediately, never retries a failed attempt). Login only:
      the account is already registered and `/register` is never sent;
      after login there may be no success
      message, so success is also detected via
      the lobby compass being present in inventory (presence only,
      never clicked), a success message, or spawning inside the farm
- [x] Join flow confirmed: login only (already registered,
      `/register` never sent) → lobby → `/server survival` →
      Survival → whitelisted person TPs the bot to the farm → that
      spot becomes its home site → work starts
- [x] Home confirmed: bot sends `/sethome 1` **once** at first setup;
      every later login re-enters Survival via `/server survival` and spawns
      at the farm automatically (last location persists; **no home
      command ever**). After first setup, pin `home.setupComplete: true` in
      `config.json`
- [x] Lobby exit confirmed by owner: **`/server survival` command
      only** — no compass equip/right-click, no Server Selector GUI
      clicking. Compass presence is only a login-success /
      still-in-lobby signal
- [x] Shop confirmed by screenshots: `/shop` → "Shop | Menu" →
      **MOB DROPS** category → Bone (first item, **$25 per bone**) →
      "Buying Bone" GUI → **"Buy More"** chest icon → "Buy stacks of
      Bone" GUI → **36-stacks option** (options 1–9 and 36 stacks);
      inventory fills with 36 stacks. Bot tries 36 **without**
      checking balance first
- [x] Balance confirmed: `/balance` replies
      `$ Your Balance: $490,464.31`; checked **only when buying
      fails**, then as many stacks as affordable are bought by
      combining stack options, else AFK. Inventory is **bone only**
      (strictly bone only — a lobby compass is never kept;
      checked every cycle, before buying and depositing; bot walks
      only, never sprints). Deposit is **shift-click** into Large Chests in a
      **ring** (serial, wraps last → first; all full → AFK + recheck)
- [x] Pay command confirmed: normal `/pay <player> <amount>` (others pay
      the bot; the bot never pays). No "money received" message needed:
      when it cannot buy, the bot AFKs at 1183, 277, -8422 and checks
      `/balance` every 5 minutes, resuming only above $60,000
- [x] All 56 double-chest coordinates in ring order, filled into
      `config.json`
- [x] Limitation area bounds: X 1169–1198, Y 276–277 (flat floor,
      chests in the floor), Z -8433 to -8400; AFK spot 1183, 277, -8422
- [x] Whitelist usernames: **LX_Style**, **emranigs** (one of them must
      be at the farm to TP the bot in for the first setup). TP flow
      confirmed: `/tpahere <bot>` → bot `/tpaccept <player>` → click
      the green **ACCEPT REQUEST** lime shulker box (~slot 14) in the
      "Confirm Request" GUI → wait 5–6s for transfer. Exact TP request
      chat text confirmed: `TELEPORT: The player <name> wants you to
      teleport to them! [Accept] [Deny]`
- [ ] Confirmation from server rules/staff that an AFK shop bot is allowed

## Files

- `src/bot.js` — the bot + built-in `/health` HTTP server (no extra deps)
- `config.json` — the filled-in final config (committed; **no secrets**)
- `config.example.json` — identical annotated reference copy
- `render.yaml` — Render Blueprint (free web service; only env var is
  `MC_SERVER_PASSWORD`, entered in the dashboard)
- `package.json` — `npm start`, `npm run check` (syntax + both configs parse)
- `.gitignore` — ignores `node_modules/`, `state.json`, `.auth-cache/`,
  `*.log`, `.env` (not `config.json`)
