'use strict';
/*
 * Banana SMP farm bot — clean rewrite, exact flow only:
 *
 *   1. Connect to play.bananasmp.net (offline account).
 *   2. Immediately send /login <password> when prompted (login only).
 *   3. Lobby -> immediately send /server survival.
 *   4. Survival: walk a few blocks forward once, then stand still.
 *   5. Wait for a whitelisted TP, accept it standing completely still.
 *   6. Farm: toss non-bone, buy 36 stacks of bone, deposit into the
 *      56 floor chests in order, AFK when money/chests run out.
 *   7. On disconnect, reconnect after 5 minutes, forever.
 *
 * Nothing else. No register, no compass clicking, no home commands.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const Vec3 = require('vec3');

// ---------------------------------------------------------------- config
const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const SERVER = config.server;
const PASSWORD = process.env.MC_SERVER_PASSWORD || SERVER.password || '';
const WHITELIST = config.whitelist;
const AREA = config.area;
const CHESTS = config.chests; // 56 floor chests, ring order

if (!PASSWORD) {
  console.error('No login password: set server.password in config.json or MC_SERVER_PASSWORD in Render.');
  process.exit(1);
}

// ------------------------------------------------------------- constants
const RECONNECT_MS = 5 * 60 * 1000; // reconnect every 5 minutes
const LOGIN_FALLBACK_MS = 3000;     // send /login within 3s even if prompt missed
const MAX_LOGIN_ATTEMPTS = 2;       // server allows 3; never spam
const SURVIVAL_ATTEMPTS = 3;        // /server survival tries per lobby visit
const MONEY_RECHECK_MS = 5 * 60 * 1000;
const MONEY_RESUME_ABOVE = 60000;   // resume buying only above $60,000
const CHEST_RECHECK_MS = 60 * 1000; // all chests full: recheck every minute
const PATH_TIMEOUT_MS = 30000;

// ----------------------------------------------------------------- state
const state = {
  phase: 'starting', // auth | lobby | waiting-tp | farm | reconnecting
  connected: false,
  chestIndex: 0,
  cycles: 0,
  startedAt: new Date().toISOString(),
};
let session = 0; // increments per connection; stale async work checks it

function log(...args) {
  let line = args.join(' ');
  if (PASSWORD) line = line.split(PASSWORD).join('[hidden]');
  console.log(new Date().toISOString(), line);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------- health server
http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true, botState: state.phase, connected: state.connected,
      chestIndex: state.chestIndex, cyclesDone: state.cycles,
      startedAt: state.startedAt,
    }));
  } else { res.writeHead(404); res.end(); }
}).listen(process.env.PORT || 10000, () => log('Health server listening on /health'));

// --------------------------------------------------------------- helpers
function inFarm(bot) {
  const p = bot.entity && bot.entity.position;
  return !!p && p.x >= AREA.minX && p.x <= AREA.maxX + 1 &&
    p.y >= AREA.minY - 1 && p.y <= AREA.maxY + 1 &&
    p.z >= AREA.minZ && p.z <= AREA.maxZ + 1;
}
function boneStacks(bot) {
  return bot.inventory.items().filter((i) => i.name === 'bone');
}
function standStill(bot) {
  try { bot.pathfinder.setGoal(null); } catch (_) {}
  for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
    try { bot.setControlState(c, false); } catch (_) {}
  }
}
// Wait for an event, or time out. Returns true if the event fired.
function waitEvent(bot, event, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { bot.removeListener(event, on); resolve(false); }, ms);
    const on = () => { clearTimeout(timer); resolve(true); };
    bot.once(event, on);
  });
}
// Plain text of a chat component / item name, colour codes stripped.
function plainText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.replace(/§./g, '');
  let out = value.text || '';
  for (const extra of value.extra || []) out += plainText(extra);
  return out.replace(/§./g, '');
}
function itemText(item) {
  let text = item.displayName || item.name || '';
  try {
    const lore = item.nbt && item.nbt.value && item.nbt.value.display &&
      item.nbt.value.display.value && item.nbt.value.display.value.Lore;
    if (lore) text += ' ' + lore.value.value.map((l) => plainText(JSON.parse(l))).join(' ');
  } catch (_) {}
  return text.toLowerCase();
}

// ============================================================ connection
function connect() {
  const my = ++session;
  const alive = () => my === session;
  state.phase = 'auth';
  state.connected = false;
  log(`Connecting as "${SERVER.username}" auth="offline" host="${SERVER.host}:${SERVER.port}" version="${SERVER.version}"`);
  log(`Password source: ${process.env.MC_SERVER_PASSWORD ? 'MC_SERVER_PASSWORD env var' : 'config.json'} (value hidden)`);

  const bot = mineflayer.createBot({
    host: SERVER.host, port: SERVER.port, username: SERVER.username,
    version: SERVER.version, auth: 'offline',
  });
  bot.loadPlugin(pathfinder);

  // Per-session flags
  let loginAttempts = 0;
  let loginSentAt = 0;
  let loginDone = false;
  let tpPendingFrom = null; // whitelisted player whose TP we accepted
  let balanceWaiter = null;

  const LOGIN_PROMPT = /login using \/login|please log ?in|log ?in (with|using)/i;
  const LOGIN_OK = /logged in|login successful|successfully logged|welcome back|already logged in/i;
  const LOGIN_FAIL = /wrong password|incorrect password|invalid password|password (is )?(incorrect|wrong|invalid)|login failed/i;
  const TP_REQUEST = /The player ([A-Za-z0-9_]{3,16}) wants you to teleport to them/i;

  // ------------------------------------------------------ step 2: login
  function sendLogin(why) {
    if (!alive() || loginDone || loginAttempts >= MAX_LOGIN_ATTEMPTS) return;
    loginAttempts += 1;
    loginSentAt = Date.now();
    log(`Sending /login (${why}), attempt ${loginAttempts}/${MAX_LOGIN_ATTEMPTS}.`);
    bot.chat(`/login ${PASSWORD}`);
  }
  // Fallback: if the prompt is missed, still log in within 3 seconds.
  setTimeout(() => { if (!loginDone && loginAttempts === 0) sendLogin('fallback timer'); }, LOGIN_FALLBACK_MS);

  async function onLoginSuccess(how) {
    if (loginDone || !alive()) return;
    loginDone = true;
    log(`Login complete (${how}). In lobby.`);
    await goSurvival();
  }

  // --------------------------------------------- step 3: /server survival
  async function goSurvival() {
    while (alive() && !inFarm(bot)) {
      state.phase = 'lobby';
      for (let attempt = 1; attempt <= SURVIVAL_ATTEMPTS && alive(); attempt++) {
        log(`Sending /server survival (attempt ${attempt}/${SURVIVAL_ATTEMPTS}).`);
        const teleported = waitEvent(bot, 'forcedMove', 4000);
        bot.chat('/server survival');
        if (await teleported) { await onSurvivalArrival(); return; }
        log('No teleport yet, retrying.');
        await sleep(1000);
      }
      log('Still in lobby after retries; waiting 10s and trying again.');
      await sleep(10000);
    }
    if (alive() && inFarm(bot)) startFarm();
  }

  // --------------------------- step 4: walk a few blocks, then stand still
  async function onSurvivalArrival() {
    if (!alive()) return;
    if (inFarm(bot)) { log('Spawned inside farm area.'); startFarm(); return; }
    state.phase = 'waiting-tp';
    log('In Survival. Walking a few blocks forward once.');
    bot.setControlState('forward', true);
    await sleep(800);
    standStill(bot);
    log('Standing still, waiting for a whitelisted TP.');
  }

  // ------------------------------------------------- step 5: TP handling
  async function onTpRequest(player) {
    if (!WHITELIST.includes(player)) { log(`Ignoring TP request from ${player} (not whitelisted).`); return; }
    log(`TP request from ${player}. Accepting, standing completely still.`);
    tpPendingFrom = player;
    standStill(bot);
    bot.chat(`/tpaccept ${player}`);
    // Confirm GUI may open; windowOpen handler clicks it. Then wait for
    // the teleport itself. No movement at all during this.
    const moved = await waitEvent(bot, 'forcedMove', 15000);
    tpPendingFrom = null;
    if (!alive()) return;
    if (moved && inFarm(bot)) { log('TP landed inside farm area.'); startFarm(); }
    else if (moved) { log('TP landed outside farm; standing still, waiting again.'); state.phase = 'waiting-tp'; standStill(bot); }
    else log('TP transfer did not happen; still waiting.');
  }

  bot.on('windowOpen', async (window) => {
    if (!alive()) return;
    const title = plainText(window.title).toLowerCase();
    log(`GUI open: "${title}"`);
    if (!title.includes('confirm')) return;
    if (!tpPendingFrom) { log('Confirm GUI without whitelisted TP: closing, not clicking.'); bot.closeWindow(window); return; }
    standStill(bot);
    await sleep(500);
    let slot = window.slots.findIndex((i) => i && itemText(i).includes('accept request'));
    if (slot < 0) slot = 14; // known fallback slot
    log(`Clicking ACCEPT REQUEST at slot ${slot}.`);
    try { await bot.clickWindow(slot, 0, 0); } catch (e) { log('Confirm click failed:', e.message); }
  });

  // ------------------------------------------------------- chat messages
  bot.on('message', (jsonMsg) => {
    if (!alive()) return;
    const text = plainText(jsonMsg).trim();
    if (!text) return;
    if (state.phase === 'auth') log('Server chat:', text);

    if (!loginDone && LOGIN_FAIL.test(text)) {
      log('Server rejected the login. Disconnecting; reconnect will retry in 5 minutes.');
      bot.quit('login rejected');
      return;
    }
    if (!loginDone && LOGIN_PROMPT.test(text)) {
      // First prompt: log in now. A re-ask 5s+ later: one retry only.
      if (loginAttempts === 0) sendLogin('login prompt');
      else if (Date.now() - loginSentAt > 5000) sendLogin('prompt re-asked');
      return;
    }
    if (!loginDone && LOGIN_OK.test(text)) { onLoginSuccess('success message'); return; }

    const tp = text.match(TP_REQUEST);
    if (tp) { onTpRequest(tp[1]); return; }

    const bal = text.match(/Your Balance:\s*\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i);
    if (bal && balanceWaiter) { balanceWaiter(parseFloat(bal[1].replace(/,/g, ''))); balanceWaiter = null; }
  });

  // Login success can also show as the lobby compass appearing.
  const compassPoll = setInterval(() => {
    if (!alive() || loginDone) { clearInterval(compassPoll); return; }
    if (loginAttempts > 0 && bot.inventory.items().some((i) => i.name === 'compass')) {
      clearInterval(compassPoll);
      onLoginSuccess('lobby compass in inventory');
    }
  }, 250);

  bot.on('spawn', () => {
    if (!alive()) return;
    state.connected = true;
    log(`Spawned at ${bot.entity.position}.`);
    const move = new Movements(bot);
    move.allowSprinting = false; // walk only, never sprint
    move.canDig = false;
    bot.pathfinder.setMovements(move);
    if (loginDone && inFarm(bot) && state.phase !== 'farm') startFarm();
  });

  // ---------------------------------------------------- step 6: the farm
  let farmRunning = false;
  async function startFarm() {
    if (farmRunning || !alive()) return;
    farmRunning = true;
    state.phase = 'farm';
    log('Starting farm work.');
    while (alive() && state.phase === 'farm') {
      try {
        if (!inFarm(bot)) { log('Outside farm area; standing still, waiting for TP.'); state.phase = 'waiting-tp'; standStill(bot); break; }
        await cleanInventory();
        if (boneStacks(bot).length > 0) await depositAll();
        else await buyBone();
        state.cycles += 1;
      } catch (e) {
        log('Farm cycle error:', e.message, '- retrying in 5s.');
        standStill(bot);
        await sleep(5000);
      }
    }
    farmRunning = false;
  }

  async function gotoNear(x, y, z) {
    const goal = new goals.GoalNear(x, y, z, 2);
    await Promise.race([
      bot.pathfinder.goto(goal),
      sleep(PATH_TIMEOUT_MS).then(() => { throw new Error('pathfinding timeout'); }),
    ]).finally(() => { try { bot.pathfinder.setGoal(null); } catch (_) {} });
    if (!inFarm(bot)) throw new Error('left farm area while walking');
  }

  // Inventory may contain ONLY bone; toss everything else.
  async function cleanInventory() {
    for (const item of bot.inventory.items()) {
      if (item.name === 'bone') continue;
      log(`Tossing non-bone item: ${item.name}`);
      try { await bot.tossStack(item); } catch (_) {}
      await sleep(300);
    }
  }

  // Deposit into chests in ring order. Leftover after a full chest goes
  // straight to the next chest. Buy again only when inventory is empty.
  async function depositAll() {
    let triedInARow = 0;
    while (alive() && boneStacks(bot).length > 0) {
      if (triedInARow >= CHESTS.length) {
        log('All 56 chests full. AFK, rechecking in 1 minute.');
        await gotoNear(AREA.afk.x, AREA.afk.y, AREA.afk.z).catch(() => {});
        standStill(bot);
        await sleep(CHEST_RECHECK_MS);
        triedInARow = 0;
        continue;
      }
      const [cx, cy, cz] = CHESTS[state.chestIndex]; // [x, y, z]
      log(`Depositing into chest ${state.chestIndex + 1}/56 at ${cx},${cy},${cz}.`);
      await gotoNear(cx, cy + 1, cz);
      await bot.lookAt(new Vec3(cx + 0.5, cy + 0.5, cz + 0.5), true);
      const chest = await bot.openContainer(bot.blockAt(new Vec3(cx, cy, cz)));
      // Inventory slots map into the chest window after its own slots:
      // main inventory (9-35) first, then hotbar (36-44).
      const start = chest.inventoryStart || 54;
      for (const item of boneStacks(bot)) {
        const slot = item.slot >= 36 ? start + 27 + (item.slot - 36) : start + (item.slot - 9);
        try { await bot.clickWindow(slot, 0, 1); } catch (_) {} // shift-click
        await sleep(150);
      }
      bot.closeWindow(chest);
      await sleep(500);
      if (boneStacks(bot).length > 0) {
        log('Chest full, leftover bone goes to next chest.');
        state.chestIndex = (state.chestIndex + 1) % CHESTS.length;
        triedInARow += 1;
      } else {
        log('Inventory empty. Chest still has room; will refill it next cycle.');
        triedInARow = 0;
      }
    }
  }

  // Buy 36 stacks of bone: /shop -> MOB DROPS -> Bone -> Buy More -> 36.
  async function buyBone() {
    log('Buying 36 stacks of bone via /shop.');
    bot.chat('/shop');
    if (!await clickInGui(/mob drops/)) return buyFailed();
    if (!await clickInGui(/^bone\b/)) return buyFailed();
    if (!await clickInGui(/buy more/)) return buyFailed();
    if (!await clickInGui(/36/, 36)) return buyFailed();
    await sleep(1500);
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
    log(`Bought. Bone stacks in inventory: ${boneStacks(bot).length}.`);
    if (boneStacks(bot).length === 0) return buyFailed();
  }

  // Wait for a GUI, find an item by text (or stack count), click it.
  async function clickInGui(textRegex, count) {
    const opened = bot.currentWindow ? true : await waitEvent(bot, 'windowOpen', 8000);
    if (!opened || !bot.currentWindow) { log('Shop GUI did not open.'); return false; }
    await sleep(600);
    const window = bot.currentWindow;
    let slot = window.slots.findIndex((i) => i && textRegex.test(itemText(i)));
    if (slot < 0 && count) slot = window.slots.findIndex((i) => i && i.count === count);
    if (slot < 0) {
      log('Shop item not found. GUI contains:',
        window.slots.filter(Boolean).map((i) => itemText(i)).join(' | '));
      bot.closeWindow(window);
      return false;
    }
    log(`Shop click slot ${slot}: ${itemText(window.slots[slot])}`);
    try { await bot.clickWindow(slot, 0, 0); } catch (e) { log('Shop click failed:', e.message); return false; }
    await sleep(600);
    return true;
  }

  async function buyFailed() {
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
    const balance = await checkBalance();
    if (balance !== null && balance <= MONEY_RESUME_ABOVE) {
      log(`Money low ($${balance}). AFK at ${AREA.afk.x},${AREA.afk.y},${AREA.afk.z}, checking balance every 5 minutes.`);
      await gotoNear(AREA.afk.x, AREA.afk.y, AREA.afk.z).catch(() => {});
      standStill(bot);
      let bal = balance;
      while (alive() && (bal === null || bal <= MONEY_RESUME_ABOVE)) {
        await sleep(MONEY_RECHECK_MS);
        bal = await checkBalance();
        log(`Balance check: ${bal === null ? 'unreadable' : '$' + bal}`);
      }
      log(`Balance above $${MONEY_RESUME_ABOVE}. Resuming work.`);
    } else {
      log('Buy failed but balance is fine (shop error). Retrying in 10s.');
      await sleep(10000);
    }
  }

  function checkBalance() {
    return new Promise((resolve) => {
      balanceWaiter = resolve;
      bot.chat('/balance');
      setTimeout(() => { if (balanceWaiter === resolve) { balanceWaiter = null; resolve(null); } }, 8000);
    });
  }

  // ------------------------------------------- step 7: disconnect/reconnect
  let reconnectScheduled = false;
  function scheduleReconnect(why) {
    if (reconnectScheduled) return;
    reconnectScheduled = true;
    state.connected = false;
    state.phase = 'reconnecting';
    log(`${why}. Reconnecting in 5 minutes.`);
    setTimeout(connect, RECONNECT_MS);
  }
  bot.on('kicked', (reason) => log('Kicked:', plainText(reason)));
  bot.on('error', (err) => log('Bot error:', err.message));
  bot.on('end', () => { if (alive()) scheduleReconnect('Disconnected'); });
}

log('Minecraft farm bot starting. Flow: connect -> /login -> lobby -> /server survival -> walk -> stand -> TP -> farm.');
connect();
