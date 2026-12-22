# Minecraft Farm Bot — Banana SMP

## Exact flow / হুবহু workflow
1. Connect `play.bananasmp.net` (offline account `gdghghuebggbg`, version 1.21.4).
2. Login prompt এলেই সঙ্গে সঙ্গে `/login <password>` (শুধু login, register কখনো না)।
3. Lobby-তে এসেই `/server survival`।
4. Survival-এ কয়েক block এগিয়ে স্থির দাঁড়িয়ে থাকা।
5. Whitelisted (`LX_Style`, `emranigs`) TP এলে accept, TP-র সময় একদম নড়া যাবে না।
6. Farm-এ পৌঁছালে কাজ: non-bone ফেলে দেওয়া, `/shop` থেকে 36 stacks bone কেনা,
   56টা chest-এ পরপর deposit, টাকা শেষ হলে AFK, 5 মিনিট পরপর balance check,
   balance $60,000-এর বেশি হলে আবার কাজ।
7. Disconnect হলে 5 মিনিট পর reconnect, বারবার।

## Deploy
1. Zip unzip করে ভেতরের সব file + `src` folder GitHub repo-র root-এ upload, Commit।
   **Repo private রাখতে হবে** — `config.json`-এ login password আছে।
2. Render: Web Service, Node, build `npm install`, start `npm start`, Free plan।
   `MC_SERVER_PASSWORD` env var থাকলে সেটাই চলবে; না থাকলে config-এর password।
3. UptimeRobot: `https://mincraft-fram-bot.onrender.com/health` প্রতি 5 মিনিটে ping।

## Files
- `src/bot.js` — পুরো bot, এক file, step by step comment সহ।
- `config.json` — server, username, password, whitelist, farm area, 56 chest coordinate।
- `config.example.json` — একই, password ছাড়া (bot এটা পড়ে না)।
