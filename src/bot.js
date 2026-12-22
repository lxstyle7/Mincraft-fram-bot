'use strict';
/*
 * Minecraft farm bot (Java Edition, Mineflayer).
 *
 * One job: buy `item.name` (default: bone, $25 each) from the server
 * shop (/shop -> "Mob Drops" category -> Bone -> "Buy More" -> the
 * 36-stacks option), deposit it into chests in a configured ring
 * order, and repeat while the bot has money. The balance is NOT
 * checked normally: the bot just tries to buy 36 stacks, and only
 * runs /balance when buying fails, then buys as many stacks as it
 * can afford (combining the 9/8/.../1 stack options). The inventory
 * must contain ONLY bone (plus, by default, the lobby compass):
 * anything else found at the farm is thrown away. When it cannot buy
 * any more, it immediately stands AFK at the configured AFK spot,
 * checks /balance every 5 minutes, and resumes only once the balance
 * is above $60,000 (money.afkResumeBalance; 36 stacks cost $57,600).
 * Other players can top it up with the normal /pay <player> <amount>;
 * no "money received" chat message is needed or watched. When every
 * chest is full, it likewise AFKs and re-checks for freed space.
 *
 * Safety:
 *  - Refuses to connect while host/username are still placeholders.
 *  - The in-game register/login password comes ONLY from the
 *    MC_SERVER_PASSWORD env var. It is never read from config files,
 *    never logged, and never exposed on the health endpoint.
 *  - On every (re)connect it registers/logs in (AuthMe-style), then
 *    goes lobby -> compass/Server Selector -> Survival. First time
 *    only, it then waits in the Survival lobby for a whitelisted TP
 *    to the farm and sends "/sethome 1" (home.setHomeCommand) exactly
 *    once there. After that, entering Survival automatically spawns
 *    it at the farm because its last location persists - NO home
 *    command is ever sent. If it spawns outside the farm area (first
 *    run, or something moved it), it waits for a whitelisted TP.
 *    Work only starts once the bot is actually inside the configured
 *    farm area box. After any disconnect it reconnects every
 *    5 minutes (configurable fixed delay), e.g. across server
 *    restarts, and repeats this flow.
 *  - Loops never break: cycle errors are caught, logged, backed off,
 *    and the loop resumes from a safe re-check (inventory / balance /
 *    chest state); a watchdog restarts the main loop if it ever exits
 *    while still connected. All-chests-full means AFK + periodic
 *    ring recheck for freed space, not stopping.
 *  - All movement targets must be inside the configured area box, and
 *    a position monitor stops movement if the bot is ever far outside
 *    it. If it ends up far outside (death/respawn, lobby, Survival
 *    lobby), it pauses work, redoes the compass-menu navigation into
 *    Survival, and waits for a whitelisted TP instead of walking back.
 *  - Balance is checked only after a failed purchase (and then every
 *    5 minutes while AFK for money); if it cannot be read, the bot
 *    stays AFK and retries next cycle instead of spending blindly.
 *    A purchase that fails despite a balance above $60,000 is treated
 *    as a shop/other error: back off and retry, not AFK forever.
 *  - TP requests are accepted only from whitelisted usernames. After
 *    /tpaccept the server opens a "Confirm Request" GUI; the green
 *    ACCEPT REQUEST item is clicked ONLY if that GUI opens shortly
 *    after a whitelisted request triggered the /tpaccept. A Confirm
 *    Request GUI appearing without one is closed, never clicked.
 *
 * Config sources (later wins):
 *  1. config.json next to package.json (shipped filled-in and committed;
 *     it contains no secrets)
 *  2. BOT_CONFIG_JSON env var (optional whole-config override)
 *  3. Individual env vars: MC_HOST, MC_PORT, MC_VERSION, MC_AUTH, MC_USERNAME
 * The only secret is MC_SERVER_PASSWORD, set in the Render dashboard.
 *
 * A tiny HTTP server on process.env.PORT serves /health and / with bot
 * status JSON, so UptimeRobot can keep a Render free web service awake.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(ROOT, 'state.json');

// ---------------------------------------------------------------- status ---
const status = {
  state: 'starting', // starting | config-error | connecting | waiting-tp | working | afk | reconnecting | stopped
  connected: false,
  detail: '',
  chestIndex: 0,
  cyclesDone: 0,
  startedAt: new Date().toISOString(),
  lastEventAt: new Date().toISOString(),
};

function setStatus(state, detail = '') {
  status.state = state;
  status.detail = detail;
  status.lastEventAt = new Date().toISOString();
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// ---------------------------------------------------------- health server --
function startHealthServer() {
  const port = Number(process.env.PORT) || 3000;
  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      // Always 200 so Render's health check and UptimeRobot keep the
      // service awake even while the bot itself is AFK/reconnecting.
      // No host, username, balance or credentials are exposed here.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        botState: status.state,
        connected: status.connected,
        detail: status.detail,
        chestIndex: status.chestIndex,
        cyclesDone: status.cyclesDone,
        uptimeSeconds: Math.floor(process.uptime()),
        startedAt: status.startedAt,
        lastEventAt: status.lastEventAt,
      }));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  server.listen(port, () => log(`Health server listening on port ${port} (/health)`));
  return server;
}

// ----------------------------------------------------------------- config --
function deepMerge(base, override) {
  if (!override || typeof override !== 'object') return base;
  const out = { ...(base || {}) };
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = deepMerge(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

// Defaults for the two behaviours the owner asked for explicitly:
// AuthMe-style register/login on every join, and a fixed 5-minute
// reconnect loop (server restarts). Config files may override these.
const DEFAULTS = {
  area: {
    // If a TP lands the bot just outside the farm box but within this
    // many blocks of the AFK spot, it walks in instead of waiting.
    entryToleranceBlocks: 64,
    waitingPollMs: 2000, // how often to re-check position while waiting for TP
  },
  serverAuth: {
    enabled: true,
    registerCommand: '/register {password} {password}',
    loginCommand: '/login {password}',
    registerPromptRegex: '/register|please register|register (with|using|by)|not registered|create (an )?account',
    // Exact Banana SMP prompt (from owner screenshot):
    //   "AUTH » Login using /login <password>. You have 3 attempts"
    // with a bossbar countdown ("You have 24 seconds left to log in"),
    // so the login deadline is only ~30s and there are just 3 attempts:
    // send login IMMEDIATELY when the prompt is seen, keep the fallback
    // wait short, and never burn attempts retrying (see failureRegex).
    loginPromptRegex: 'login using /login|/login|please log ?in|log ?in (with|using|by)|you (must|need to) log ?in',
    successRegex: 'logged in|login successful|successfully logged|welcome back|already logged in',
    // A failed login/register message means the password may be wrong.
    // With only 3 attempts, STOP: send nothing more this session and
    // disconnect so the 5-minute reconnect cycle retries cleanly,
    // instead of spamming attempts and risking a lock/ban. (Must not
    // match the initial "You have 3 attempts" prompt.)
    failureRegex: 'wrong password|incorrect password|invalid password|password (is )?incorrect|login failed|failed to log ?in|registration failed|failed to register|attempts? (left|remaining)',
    promptWaitMs: 5000, // fallback login if no prompt seen; beats the ~30s deadline
    // Real Render log (2026-12-22): after /register a forcedMove was
    // mistaken for login-complete, /login was never sent, and ~59s
    // later the server kicked the bot ("Authorization time is up").
    // So after registering, ALWAYS send /login after this short
    // delay unless a clear combined register+login success message
    // arrived first. A login prompt arriving sooner sends it at once.
    registerLoginDelayMs: 2000,
    loginTimeoutMs: 25000, // give up before the server deadline kicks us
  },
  // Lobby -> Survival lobby. Confirmed Banana SMP flow (owner
  // screenshots): after login the bot has a compass in hotbar slot 0;
  // right-clicking it opens the "Server Selector" GUI, and clicking
  // the SURVIVAL item (a grass block, display name "SURVIVAL", lore
  // "Selector" / "Season: #3" / "CLICK to Join", slot 12 = row 2,
  // column 4 of the 9-wide menu) takes it to the Survival lobby,
  // where it waits for a whitelisted TP to the farm. There is no
  // confirmed "/survival" command, so that is NOT used. Alternatives:
  // method "command" sends lobby.command instead; "none" does nothing.
  lobby: {
    method: 'compass', // 'compass' | 'command' | 'none'
    itemName: 'compass', // internal item name to equip + right-click
    menuItemTextRegex: 'survival', // PRIMARY match (case-insensitive,
    // colour codes stripped) against menu items' display name / lore
    menuSlot: 12, // FALLBACK only: clicked if no item matches the regex
    command: '', // only for method 'command', e.g. '/survival' if it exists
    openTimeoutMs: 10000, // wait for the menu GUI to open
    clickDelayMs: 800, // pause after clicking the Survival item
    retryCooldownMs: 60000, // min gap between failed navigation retries
    delayMs: 3000, // pause after login/respawn before navigating
  },
  // Home setup happens exactly once: the first time a whitelisted TP
  // brings the bot to the farm, that spot is recorded (state.json),
  // used as the AFK spot, and setHomeCommand ('/sethome 1') is sent
  // once there. There is NO home return command: after the first
  // setup, every reconnect goes login -> lobby -> compass/Server
  // Selector -> Survival and the bot automatically spawns at the
  // farm because its last location persists. returnCommand stays
  // empty/disabled and validation refuses a non-empty value, so a
  // /home command can never be sent. setupComplete can be set true
  // in config after the first successful setup so ephemeral-
  // filesystem restarts never redo setup or /sethome 1.
  home: {
    autoSetFromFirstTp: true,
    setHomeCommand: '/sethome 1',
    returnCommand: '', // disabled on purpose: last location persists
    setupComplete: false,
  },
  // Confirmed Banana SMP shop (owner screenshots): /shop opens
  // "Shop | Menu"; click the "MOB DROPS" category (rotten flesh,
  // lore "Category / CLICK to Browse"), then Bone (first item in
  // "Shop | Mob Drops", lore "Buy Price: 25 / CLICK to Buy"), which
  // opens "Buying Bone"; click the chest icon "Buy More", which
  // opens "Buy stacks of Bone" with stack-quantity options
  // (1,2,3 / 4,5,6 / 7,8,9 stacks and a 36-stacks option); clicking
  // 36 fills the inventory with 36 stacks of bone. The bot does NOT
  // check the balance first: it tries the 36 option, and only if
  // that fails does it run /balance and buy as many stacks as it can
  // afford by combining the smaller stack options.
  item: {
    name: 'bone',
    estimatedPricePerItem: 25, // in-game dollars per bone
    minimumBalanceReserve: 0,
    buyQuantityPerCycle: null, // null/0 = fill to shop.targetStacks;
    // a positive number caps how many are bought per cycle (legacy)
  },
  shop: {
    method: 'gui', // 'gui' | 'command'
    openCommand: '/shop',
    buyCommand: '', // only for method 'command'; {quantity}/{item} filled
    // Name-based GUI steps, clicked in order. Each step finds its slot
    // by display-name/lore text (colour codes stripped, like the lobby
    // compass menu); set a step's `slot` to override the scan. The
    // last step is the purchase item and is clicked repeatedly until
    // the target is reached. Legacy shop.guiSlots (slot numbers) still
    // work: if non-empty they are used instead of guiSteps.
    flow: 'stacks', // 'stacks' = confirmed Buy More -> stack options;
    // 'legacy-clicks' = old repeated-click behaviour (guiSlots/clickMode)
    guiSteps: [
      { textRegex: 'mob drops' },
      { textRegex: '^bone\\b' },
      { textRegex: 'buy more' },
    ],
    // Stack-quantity options in the "Buy stacks of Bone" GUI, largest
    // first. An option is found by item count and/or name/lore text
    // containing the number (e.g. a bone stack of 36, or "36 stacks");
    // stackOptionSlots maps a stack count to a fallback slot number.
    stackOptions: [36, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    stackOptionSlots: {},
    guiSlots: [],
    targetStacks: 36, // fill inventory up to this many stacks
    stackSize: 64,
    clickMode: 'left', // left|right|shift-left|shift-right|middle
    mouseButton: null, // null = from clickMode; 0=left, 1=right override
    clickModeNumber: null, // null = from clickMode; Mineflayer mode override
    clickStrategy: 'until-target', // until-target|fixed-count|single
    clicksPerCycle: 1, // final-item clicks for clickStrategy fixed-count
    maxClicksPerCycle: 2500, // safety cap on final-item clicks per cycle
    maxShopOpensPerCycle: 25, // reopen cap if buying closes the GUI
    maxConsecutiveClickFailures: 3, // clicks with no item arriving
    guiClickDelayMs: 250, // pause between GUI clicks
    guiStepDelayMs: 600, // pause after a category/navigation click
    purchaseVerifyMs: 1500, // wait for a click's items to arrive
    purchaseTimeoutMs: 10000, // wait for the shop GUI to open
    maxConsecutiveFailures: 3, // failed buy cycles before AFK pause
    logEveryClicks: 100, // purchase progress log interval (0 = off)
  },
  // TP accept (confirmed Banana SMP flow, owner screenshot): a
  // whitelisted person runs /tpahere <bot> from the farm, the bot
  // replies /tpaccept <player>, and the server then opens a
  // "Confirm Request" GUI. The bot must click the green lime shulker
  // box named "ACCEPT REQUEST" (lore "Teleport" / "CLICK to Accept",
  // about slot 14 = second row of the 9-wide GUI) and wait 5-6s for
  // the transfer. SECURITY: that GUI is only ever clicked when it
  // opens within openTimeoutMs of a WHITELISTED request triggering
  // /tpaccept; a Confirm Request GUI with no such pending request is
  // closed and logged, never accepted. If no GUI opens in time, the
  // command-only accept is assumed to have worked and the normal
  // waiting-for-farm-area logic carries on.
  teleport: {
    // Confirmed request chat text (owner screenshot):
    //   "TELEPORT: The player LX_Style wants you to teleport to them!
    //    [Accept] [Deny]"
    // Group 1 captures the requester; older Essentials-style wordings
    // are kept as alternates. Only whitelisted names are accepted.
    requestRegex: 'The player ([A-Za-z0-9_]{3,16}) wants you to teleport to them|^([A-Za-z0-9_]{3,16}) (?:has requested (?:to teleport|that you teleport)|wants to teleport|sent you a teleport request)',
    acceptGui: {
      enabled: true,
      itemTextRegex: 'accept request', // primary match on name/lore
      itemName: 'lime_shulker_box', // corroborating internal item name
      slot: 14, // fallback only, if no readable name matches
      openTimeoutMs: 10000, // GUI must open within this of /tpaccept
      transferWaitMs: 6000, // wait after clicking for the teleport
    },
  },
  // Balance is checked ONLY when buying fails (owner instruction):
  // confirmed reply is "$ Your Balance: $490,464.31" (commas and
  // decimals). Others top the bot up with the normal
  // /pay <player> <amount>; the bot itself never pays, and no
  // "money received" message is needed. When it cannot buy, it goes
  // straight to the AFK spot and re-checks /balance every
  // recheckIntervalMs (5 minutes), resuming only when the balance is
  // ABOVE afkResumeBalance ($60,000; 36 stacks cost $57,600).
  // paymentReceivedRegex is kept only for old configs and is ignored.
  money: {
    balanceCommand: '/balance',
    balanceRegex: 'Your Balance:\\s*\\$?([0-9][0-9,]*(?:\\.[0-9]+)?)',
    balanceTimeoutMs: 8000,
    paymentReceivedRegex: '', // disabled/ignored: not needed
    recheckIntervalMs: 300000, // 5-minute AFK balance re-check loop
    afkResumeBalance: 60000, // resume only when balance is ABOVE this
  },
  // STRICT bone-only inventory (owner-confirmed): the compass exists
  // ONLY in the lobby and never travels into the Survival world, so
  // nothing is kept. keepCompass is false and keepItems is empty:
  // anything that is not bone - compass included, if it ever appears
  // at the farm - is thrown away. The check runs every cycle, before
  // buying and before depositing, so all 36 slots hold bone stacks
  // (a full 36 stacks per trip).
  inventory: {
    dropNonItemItems: true,
    keepCompass: false,
    keepItems: [],
    dropDelayMs: 400,
    moveAwayAfterDrop: true,
  },
  chests: {
    reachRange: 3,
    // Deposit by shift-clicking each bone stack in the open chest
    // window so everything moves together (owner-confirmed method);
    // falls back to container.deposit if shift-click moves nothing.
    depositMethod: 'shift-click', // 'shift-click' | 'deposit'
    shiftClickDelayMs: 150,
  },
  // Walk only, NEVER sprint: sprinting drains hunger and the bot
  // cannot be fed inside its loop. allowSprinting must stay false:
  // validation refuses to start if it is true, pathfinder sprinting
  // is disabled, and a guard clears any sprint control state.
  movement: {
    allowSprinting: false,
  },
  timing: {
    cycleDelayMs: 1000,
    pathTimeoutMs: 60000, // stuck pathfinding times out and retries
    errorBackoffMs: 5000, // first pause after a cycle error (doubles)
    maxErrorBackoffMs: 60000,
    // NOTE: there is deliberately no maxCycles stop; the loop runs
    // until disconnected/shutdown. A legacy timing.maxCycles is ignored.
  },
  reconnect: {
    enabled: true,
    fixedDelayMs: 300000, // 5 minutes between reconnect attempts
    maxAttempts: 0, // 0 = keep trying forever
  },
};

function loadConfig() {
  let config = {};

  const file = path.join(ROOT, 'config.json');
  if (fs.existsSync(file)) {
    config = deepMerge(config, JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  if (process.env.BOT_CONFIG_JSON) {
    config = deepMerge(config, JSON.parse(process.env.BOT_CONFIG_JSON));
  }

  // Migration: older configs used serverAuth.postLoginCommand (default
  // was "/survival", which is not a confirmed command on this server -
  // the real flow is the compass menu). A custom post-login command is
  // honoured as lobby method "command" unless lobby.method is set
  // explicitly; "/survival" itself falls back to the compass flow.
  const legacyAuth = config.serverAuth || {};
  if (legacyAuth.postLoginCommand !== undefined ||
      legacyAuth.postLoginCooldownMs !== undefined ||
      legacyAuth.postLoginDelayMs !== undefined) {
    config.lobby = config.lobby || {};
    if (config.lobby.method === undefined &&
        typeof legacyAuth.postLoginCommand === 'string' &&
        legacyAuth.postLoginCommand && legacyAuth.postLoginCommand !== '/survival') {
      config.lobby.method = 'command';
      if (config.lobby.command === undefined) config.lobby.command = legacyAuth.postLoginCommand;
    }
    if (config.lobby.retryCooldownMs === undefined &&
        typeof legacyAuth.postLoginCooldownMs === 'number') {
      config.lobby.retryCooldownMs = legacyAuth.postLoginCooldownMs;
    }
    if (config.lobby.delayMs === undefined &&
        typeof legacyAuth.postLoginDelayMs === 'number') {
      config.lobby.delayMs = legacyAuth.postLoginDelayMs;
    }
    delete legacyAuth.postLoginCommand;
    delete legacyAuth.postLoginCooldownMs;
    delete legacyAuth.postLoginDelayMs;
  }

  config = deepMerge(DEFAULTS, config);

  // Individual env overrides (handy on Render; keep secrets out of Git).
  config.server = config.server || {};
  config.bot = config.bot || {};
  if (process.env.MC_HOST) config.server.host = process.env.MC_HOST;
  if (process.env.MC_PORT) config.server.port = Number(process.env.MC_PORT);
  if (process.env.MC_VERSION) config.server.version = process.env.MC_VERSION;
  if (process.env.MC_AUTH) config.server.auth = process.env.MC_AUTH;
  if (process.env.MC_USERNAME) config.bot.username = process.env.MC_USERNAME;

  return config;
}

function isPlaceholder(value) {
  return !value || typeof value !== 'string' ||
    value.includes('CHANGE_ME') || value.endsWith('.example');
}

function validateConfig(config) {
  const errors = [];
  const { server = {}, bot = {}, area = {}, item = {}, shop = {}, money = {}, chests = {}, teleport = {}, serverAuth = {}, lobby = {}, home = {}, reconnect = {}, inventory = {} } = config;

  if (isPlaceholder(server.host)) errors.push('server.host is still a placeholder - set the real server IP/domain.');
  if (isPlaceholder(bot.username)) errors.push('bot.username is still a placeholder.');
  if (!['microsoft', 'offline'].includes(server.auth)) errors.push('server.auth must be "microsoft" or "offline".');
  if (!item.name) errors.push('item.name is missing (e.g. "bone").');

  for (const k of ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ']) {
    if (typeof area[k] !== 'number') errors.push(`area.${k} must be a number.`);
  }
  if (area.minX > area.maxX || area.minY > area.maxY || area.minZ > area.maxZ) {
    errors.push('area bounds are inverted (min must be <= max).');
  }
  if (!area.afkPosition) errors.push('area.afkPosition is missing.');
  else if (!insideArea(config, area.afkPosition)) errors.push('area.afkPosition is outside the allowed area.');

  if (!Array.isArray(chests.positions) || chests.positions.length === 0) {
    errors.push('chests.positions must list at least one chest coordinate.');
  } else {
    chests.positions.forEach((pos, i) => {
      if (!insideArea(config, pos)) errors.push(`chests.positions[${i}] is outside the allowed area.`);
    });
  }

  if (!['command', 'gui'].includes(shop.method)) errors.push('shop.method must be "command" or "gui".');
  if (shop.method === 'command' && !shop.buyCommand) errors.push('shop.buyCommand is missing.');
  if (shop.method === 'gui') {
    if (!shop.openCommand) errors.push('shop.openCommand is missing (e.g. "/shop").');
    const hasLegacySlots = Array.isArray(shop.guiSlots) && shop.guiSlots.length > 0;
    const hasSteps = Array.isArray(shop.guiSteps) && shop.guiSteps.length > 0;
    if (!hasLegacySlots && !hasSteps) {
      errors.push('shop.method "gui" needs shop.guiSteps (e.g. [{textRegex:"mob drops"},{textRegex:"bone"}]) or legacy shop.guiSlots.');
    }
    if (hasLegacySlots && shop.guiSlots.some((n) => !(Number.isInteger(n) && n >= 0))) {
      errors.push('shop.guiSlots must be non-negative integer slot numbers.');
    }
    if (hasSteps) {
      shop.guiSteps.forEach((step, i) => {
        if (!step || typeof step !== 'object') {
          errors.push(`shop.guiSteps[${i}] must be an object like {textRegex:"bone"} or {slot:0}.`);
          return;
        }
        if (!step.textRegex && !Number.isInteger(step.slot)) {
          errors.push(`shop.guiSteps[${i}] needs textRegex or an integer slot override.`);
        }
        if (step.textRegex) {
          try { new RegExp(step.textRegex, 'i'); }
          catch { errors.push(`shop.guiSteps[${i}].textRegex is not a valid regex.`); }
        }
        if (step.slot !== undefined && step.slot !== null &&
            !(Number.isInteger(step.slot) && step.slot >= 0)) {
          errors.push(`shop.guiSteps[${i}].slot must be null or a non-negative integer.`);
        }
      });
    }
  }
  if (item.estimatedPricePerItem !== undefined &&
      !(typeof item.estimatedPricePerItem === 'number' && item.estimatedPricePerItem >= 0)) {
    errors.push('item.estimatedPricePerItem must be a non-negative number (25 for bone).');
  }
  if (item.minimumBalanceReserve !== undefined &&
      !(typeof item.minimumBalanceReserve === 'number' && item.minimumBalanceReserve >= 0)) {
    errors.push('item.minimumBalanceReserve must be a non-negative number.');
  }
  if (item.buyQuantityPerCycle !== undefined && item.buyQuantityPerCycle !== null &&
      !(Number.isInteger(item.buyQuantityPerCycle) && item.buyQuantityPerCycle >= 0)) {
    errors.push('item.buyQuantityPerCycle must be null/0 (fill to shop.targetStacks) or a positive integer cap.');
  }
  if (shop.targetStacks !== undefined &&
      !(Number.isInteger(shop.targetStacks) && shop.targetStacks >= 1 && shop.targetStacks <= 36)) {
    errors.push('shop.targetStacks must be an integer from 1 to 36 (a full inventory).');
  }
  if (shop.stackSize !== undefined &&
      !(Number.isInteger(shop.stackSize) && shop.stackSize >= 1)) {
    errors.push('shop.stackSize must be a positive integer (64 for bone).');
  }
  if (shop.clickMode !== undefined &&
      !['left', 'right', 'shift-left', 'shift-right', 'middle'].includes(shop.clickMode)) {
    errors.push('shop.clickMode must be "left", "right", "shift-left", "shift-right", or "middle".');
  }
  if (shop.clickStrategy !== undefined &&
      !['until-target', 'fixed-count', 'single'].includes(shop.clickStrategy)) {
    errors.push('shop.clickStrategy must be "until-target", "fixed-count", or "single".');
  }
  if (shop.flow !== undefined && !['stacks', 'legacy-clicks'].includes(shop.flow)) {
    errors.push('shop.flow must be "stacks" (Buy More -> stack options) or "legacy-clicks".');
  }
  if (shop.stackOptions !== undefined &&
      (!Array.isArray(shop.stackOptions) || shop.stackOptions.length === 0 ||
       shop.stackOptions.some((n) => !(Number.isInteger(n) && n >= 1 && n <= 36)))) {
    errors.push('shop.stackOptions must be a non-empty list of stack counts from 1 to 36 (e.g. [36,9,8,7,6,5,4,3,2,1]).');
  }
  if (shop.stackOptionSlots !== undefined &&
      (typeof shop.stackOptionSlots !== 'object' || shop.stackOptionSlots === null ||
       Array.isArray(shop.stackOptionSlots) ||
       Object.values(shop.stackOptionSlots).some((n) => !(Number.isInteger(n) && n >= 0)))) {
    errors.push('shop.stackOptionSlots must map stack counts to non-negative integer fallback slots.');
  }
  if (inventory.keepItems !== undefined &&
      (!Array.isArray(inventory.keepItems) ||
       inventory.keepItems.some((n) => typeof n !== 'string' || !n))) {
    errors.push('inventory.keepItems must be a list of item names never to drop.');
  }
  if (chests.depositMethod !== undefined &&
      !['shift-click', 'deposit'].includes(chests.depositMethod)) {
    errors.push('chests.depositMethod must be "shift-click" or "deposit".');
  }
  for (const [label, value] of [
    ['shop.mouseButton', shop.mouseButton],
    ['shop.clickModeNumber', shop.clickModeNumber],
    ['shop.clicksPerCycle', shop.clicksPerCycle],
    ['shop.maxClicksPerCycle', shop.maxClicksPerCycle],
    ['shop.maxShopOpensPerCycle', shop.maxShopOpensPerCycle],
    ['shop.maxConsecutiveClickFailures', shop.maxConsecutiveClickFailures],
    ['shop.guiClickDelayMs', shop.guiClickDelayMs],
    ['shop.guiStepDelayMs', shop.guiStepDelayMs],
    ['shop.purchaseVerifyMs', shop.purchaseVerifyMs],
    ['shop.purchaseTimeoutMs', shop.purchaseTimeoutMs],
    ['shop.logEveryClicks', shop.logEveryClicks],
  ]) {
    if (value !== undefined && value !== null &&
        !(typeof value === 'number' && value >= 0)) {
      errors.push(`${label} must be a non-negative number.`);
    }
  }

  if (!money.balanceCommand) errors.push('money.balanceCommand is missing.');
  for (const [label, value] of [
    ['money.balanceTimeoutMs', money.balanceTimeoutMs],
    ['money.recheckIntervalMs', money.recheckIntervalMs],
    ['money.afkResumeBalance', money.afkResumeBalance],
  ]) {
    if (value !== undefined && !(typeof value === 'number' && value >= 0)) {
      errors.push(`${label} must be a non-negative number.`);
    }
  }
  // money.paymentReceivedRegex is intentionally not validated or used:
  // the owner confirmed no "money received" message is needed.
  for (const [label, pattern] of [
    ['money.balanceRegex', money.balanceRegex],
    ['teleport.requestRegex', teleport.requestRegex],
  ]) {
    if (pattern) {
      try { new RegExp(pattern); } catch { errors.push(`${label} is not a valid regex.`); }
    }
  }
  const acceptGui = teleport.acceptGui || {};
  if (acceptGui.itemTextRegex) {
    try { new RegExp(acceptGui.itemTextRegex, 'i'); }
    catch { errors.push('teleport.acceptGui.itemTextRegex is not a valid regex.'); }
  }
  if (acceptGui.slot !== undefined && acceptGui.slot !== null &&
      !(Number.isInteger(acceptGui.slot) && acceptGui.slot >= 0)) {
    errors.push('teleport.acceptGui.slot must be null or a non-negative integer fallback slot number.');
  }
  for (const [label, value] of [
    ['teleport.acceptGui.openTimeoutMs', acceptGui.openTimeoutMs],
    ['teleport.acceptGui.transferWaitMs', acceptGui.transferWaitMs],
  ]) {
    if (value !== undefined && !(typeof value === 'number' && value >= 0)) {
      errors.push(`${label} must be a non-negative number.`);
    }
  }
  if (!Array.isArray(teleport.whitelist) || teleport.whitelist.length === 0) {
    errors.push('teleport.whitelist must list at least one username - a whitelisted person at the farm must TP the bot in before it can work.');
  } else if (teleport.whitelist.some((n) => isPlaceholder(n))) errors.push('teleport.whitelist still contains a placeholder username.');
  for (const [label, value] of [
    ['area.entryToleranceBlocks', area.entryToleranceBlocks],
    ['area.waitingPollMs', area.waitingPollMs],
    ['lobby.openTimeoutMs', lobby.openTimeoutMs],
    ['lobby.clickDelayMs', lobby.clickDelayMs],
    ['lobby.retryCooldownMs', lobby.retryCooldownMs],
    ['lobby.delayMs', lobby.delayMs],
  ]) {
    if (value !== undefined && !(typeof value === 'number' && value >= 0)) {
      errors.push(`${label} must be a non-negative number.`);
    }
  }
  if (!['compass', 'command', 'none'].includes(lobby.method)) {
    errors.push('lobby.method must be "compass", "command", or "none".');
  }
  if (lobby.method === 'compass') {
    if (!lobby.itemName) errors.push('lobby.itemName is missing (e.g. "compass").');
    if (!lobby.menuItemTextRegex && typeof lobby.menuSlot !== 'number') {
      errors.push('lobby.method "compass" needs lobby.menuItemTextRegex or a numeric lobby.menuSlot.');
    }
    if (lobby.menuItemTextRegex) {
      try { new RegExp(lobby.menuItemTextRegex, 'i'); }
      catch { errors.push('lobby.menuItemTextRegex is not a valid regex.'); }
    }
  }
  if (lobby.menuSlot !== undefined && lobby.menuSlot !== null &&
      !(Number.isInteger(lobby.menuSlot) && lobby.menuSlot >= 0)) {
    errors.push('lobby.menuSlot must be null or a non-negative integer fallback slot number.');
  }
  if (lobby.method === 'command' && !lobby.command) {
    errors.push('lobby.method "command" needs lobby.command (the chat command to send).');
  }
  if (home.setHomeCommand !== undefined && typeof home.setHomeCommand !== 'string') {
    errors.push('home.setHomeCommand must be a string ("" = do not send one).');
  }
  if (home.returnCommand) {
    errors.push('home.returnCommand must stay empty/disabled - no home command is ever sent; after entering Survival the bot spawns at its last location (the farm).');
  }
  if (home.setupComplete !== undefined && typeof home.setupComplete !== 'boolean') {
    errors.push('home.setupComplete must be true or false.');
  }
  const movement = config.movement || {};
  if (movement.allowSprinting === true) {
    errors.push('movement.allowSprinting must stay false - the bot walks only and must never sprint (sprinting drains hunger and it cannot be fed inside its loop).');
  }

  // In-game register/login (AuthMe-style). The password must come only
  // from the MC_SERVER_PASSWORD env var, never from a config file.
  if (serverAuth.password) {
    errors.push('serverAuth.password must not be in config - set the MC_SERVER_PASSWORD env var instead (Render dashboard, never GitHub/chat).');
  }
  if (serverAuth.enabled) {
    if (!process.env.MC_SERVER_PASSWORD) {
      errors.push('serverAuth is enabled but MC_SERVER_PASSWORD env var is not set - refusing to connect. Set it in the Render dashboard (or your shell locally); never put it in GitHub or chat.');
    }
    if (!serverAuth.registerCommand) errors.push('serverAuth.registerCommand is missing.');
    if (!serverAuth.loginCommand) errors.push('serverAuth.loginCommand is missing.');
    for (const [label, value] of [
      ['serverAuth.promptWaitMs', serverAuth.promptWaitMs],
      ['serverAuth.registerLoginDelayMs', serverAuth.registerLoginDelayMs],
      ['serverAuth.loginTimeoutMs', serverAuth.loginTimeoutMs],
    ]) {
      if (value !== undefined && !(typeof value === 'number' && value >= 0)) {
        errors.push(`${label} must be a non-negative number.`);
      }
    }
    for (const [label, pattern] of [
      ['serverAuth.registerPromptRegex', serverAuth.registerPromptRegex],
      ['serverAuth.loginPromptRegex', serverAuth.loginPromptRegex],
      ['serverAuth.successRegex', serverAuth.successRegex],
      ['serverAuth.failureRegex', serverAuth.failureRegex],
    ]) {
      if (pattern) {
        try { new RegExp(pattern, 'i'); } catch { errors.push(`${label} is not a valid regex.`); }
      }
    }
  }
  if (reconnect.fixedDelayMs !== undefined &&
      !(typeof reconnect.fixedDelayMs === 'number' && reconnect.fixedDelayMs >= 0)) {
    errors.push('reconnect.fixedDelayMs must be a non-negative number of milliseconds.');
  }

  return errors;
}

function insideArea(config, pos) {
  const a = config.area;
  return pos.x >= a.minX && pos.x <= a.maxX &&
         pos.y >= a.minY && pos.y <= a.maxY &&
         pos.z >= a.minZ && pos.z <= a.maxZ;
}

// ------------------------------------------------------------------ state --
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { chestIndex: 0 }; }
}

function saveState(patch) {
  // Merge into the existing state so saving the chest index never wipes
  // the recorded home site (or vice versa). Best effort only: on
  // Render's free tier the filesystem is ephemeral, so this may reset
  // on spin-down/redeploy; the bot skips full chests by itself and
  // re-records its home on the next whitelisted TP, so a lost state
  // file is not fatal.
  try {
    const merged = { ...loadState(), ...patch };
    fs.writeFileSync(STATE_FILE, JSON.stringify(merged));
  } catch { /* ignore */ }
}

// ------------------------------------------------------------------- bot ---
let shuttingDown = false;
let sessionId = 0; // increments per (re)connect; stale loops stop themselves

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fillTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_, key) => (key in vars ? String(vars[key]) : `{${key}}`));
}

async function runBot(config) {
  const mineflayer = require('mineflayer');
  const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
  const { Vec3 } = require('vec3');

  const mySession = ++sessionId;
  const alive = () => !shuttingDown && mySession === sessionId;

  const bot = mineflayer.createBot({
    host: config.server.host,
    port: config.server.port || 25565,
    username: config.bot.username,
    auth: config.server.auth,
    version: config.server.version || false, // false = auto-detect
    profilesFolder: path.join(ROOT, config.bot.profilesFolder || '.auth-cache'),
  });
  bot.loadPlugin(pathfinder);
  setStatus('connecting');

  const state = loadState();
  status.chestIndex = state.chestIndex || 0;

  // Home site: the first place a whitelisted TP brings the bot to
  // inside the farm area. Persisted in state.json (ephemeral on
  // Render, so it may be re-recorded after a redeploy) and used as
  // the AFK spot, overriding area.afkPosition, while auto-set is on.
  const homeCfg = config.home || {};
  let homePosition = null;
  if (homeCfg.autoSetFromFirstTp !== false && state.homePosition &&
      insideArea(config, state.homePosition)) {
    homePosition = state.homePosition;
    log(`Recorded home site from state: ${JSON.stringify(homePosition)}`);
  }
  let homeCommandSent = !!state.homeCommandSent;
  // Home setup is done once /sethome 1 was sent at the first farm
  // arrival, or when the owner pins home.setupComplete: true in
  // config (the Render-safe way, since state.json is ephemeral).
  let homeSetupComplete = homeCfg.setupComplete === true ||
    !!state.homeSetupComplete || homeCommandSent;
  if (homeSetupComplete) {
    log('Home setup already complete; after login it enters Survival and spawns at the farm (last location persists; no home command, no /sethome again).');
  }

  function effectiveAfkPosition() {
    return homePosition || config.area.afkPosition;
  }

  let balanceWaiter = null;   // { resolve, regex, timer }
  let wakeUp = null;          // resolves an AFK wait early (e.g. relocation)
  const tpCooldown = new Map();

  const balanceRegex = config.money.balanceRegex ? new RegExp(config.money.balanceRegex) : null;
  // NOTE: money.paymentReceivedRegex is deliberately ignored. Others
  // pay the bot with the normal /pay command, and the AFK balance
  // re-check loop (every 5 minutes) is how new money is noticed.
  const tpRegex = config.teleport.requestRegex ? new RegExp(config.teleport.requestRegex) : null;
  const whitelist = new Set((config.teleport.whitelist || []).map((n) => n.toLowerCase()));

  // ---- TP accept + "Confirm Request" GUI ----
  // Confirmed flow: whitelisted /tpahere -> bot sends /tpaccept ->
  // server opens a "Confirm Request" GUI -> bot clicks the green
  // ACCEPT REQUEST lime shulker box (~slot 14) -> 5-6s transfer.
  // SECURITY: the GUI is clicked ONLY while a pending accept from a
  // whitelisted request is fresh (within acceptGui.openTimeoutMs of
  // the /tpaccept). A Confirm Request GUI opening without one (e.g.
  // a non-whitelisted player's request, or a stale/late GUI) is
  // closed and logged, never clicked.
  const acceptGuiCfg = (config.teleport && config.teleport.acceptGui) || {};
  const acceptGuiEnabled = acceptGuiCfg.enabled !== false;
  const acceptItemRegex = acceptGuiCfg.itemTextRegex
    ? new RegExp(acceptGuiCfg.itemTextRegex, 'i') : null;
  let pendingTpAccept = null; // { id, player, expiresAt, timer }
  let tpAcceptSeq = 0;
  let tpAcceptGuiBusy = false;

  function isConfirmRequestWindow(window) {
    if (!window || !Array.isArray(window.slots)) return false;
    const title = extractText(window.title);
    if (/confirm request/i.test(title)) return true;
    // Title unreadable: only treat it as the confirm GUI if the
    // accept item itself is recognisable (text + item name), so shop
    // or lobby menus are never mistaken for it.
    const menuSlots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
    return menuSlots.some((item) => item &&
      (!acceptGuiCfg.itemName || item.name === acceptGuiCfg.itemName) &&
      acceptItemRegex && acceptItemRegex.test(menuItemText(item)));
  }

  // The lobby "Server Selector" GUI may auto-open on arrival in the
  // lobby (owner-confirmed), or open when the compass is right-clicked.
  function isServerSelectorWindow(window) {
    if (!window || !Array.isArray(window.slots)) return false;
    const title = extractText(window.title);
    if (/server selector/i.test(title)) return true;
    const menuSlots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
    return menuSlots.some((item) => item && /survival/i.test(menuItemText(item)) &&
      /selector|click to join/i.test(menuItemText(item)));
  }

  function findAcceptSlot(window) {
    const menuSlots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
    let textMatch = null;
    for (let i = 0; i < menuSlots.length; i++) {
      const item = menuSlots[i];
      if (!item) continue;
      const text = menuItemText(item);
      if (acceptItemRegex && text && acceptItemRegex.test(text)) {
        // Prefer the confirmed green lime shulker box if several match.
        if (!acceptGuiCfg.itemName || item.name === acceptGuiCfg.itemName) return i;
        if (textMatch === null) textMatch = i;
      }
    }
    if (textMatch !== null) return textMatch;
    if (acceptGuiCfg.itemName) {
      const byName = menuSlots.findIndex((item) => item && item.name === acceptGuiCfg.itemName);
      if (byName >= 0) return byName;
    }
    if (Number.isInteger(acceptGuiCfg.slot) && menuSlots[acceptGuiCfg.slot]) {
      return acceptGuiCfg.slot; // fallback only (confirmed ~slot 14)
    }
    return null;
  }

  async function handleConfirmRequestWindow(window) {
    const pending = pendingTpAccept;
    if (!pending || Date.now() > pending.expiresAt) {
      log('A "Confirm Request" GUI opened without a recent whitelisted TP request; NOT accepting - closing it.');
      try { if (bot.currentWindow === window) bot.closeWindow(window); } catch { /* ignore */ }
      return;
    }
    if (tpAcceptGuiBusy) return;
    tpAcceptGuiBusy = true;
    // Consume the pending accept exactly once, whatever happens next.
    pendingTpAccept = null;
    clearTimeout(pending.timer);
    try {
      // GUI items can populate a beat after the window opens; rescan.
      let slot = null;
      for (let attempt = 0; attempt < 10 && alive(); attempt++) {
        slot = findAcceptSlot(window);
        if (slot !== null) break;
        if (bot.currentWindow !== window) break;
        await sleep(300);
      }
      if (slot === null) {
        const menuSlots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
        const seen = menuSlots.map((i) => menuItemText(i)).filter(Boolean);
        log(`Confirm Request GUI for ${pending.player}: no ACCEPT REQUEST item found. Items seen: ${seen.join(' | ') || '(none readable)'} - closing it and staying in waiting-tp; ask them to resend the TP request.`);
        try { if (bot.currentWindow === window) bot.closeWindow(window); } catch { /* ignore */ }
        return;
      }
      const item = window.slots[slot];
      log(`Confirm Request GUI for whitelisted ${pending.player}: clicking ACCEPT REQUEST at slot ${slot} ("${menuItemText(item).split('\n')[0].slice(0, 80)}").`);
      await bot.clickWindow(slot, 0, 0);
      const waitMs = acceptGuiCfg.transferWaitMs ?? 6000;
      log(`Waiting ${Math.round(waitMs / 1000)}s for the teleport transfer...`);
      await sleep(waitMs);
      if (wakeUp) wakeUp(); // let the farm-area gate re-check promptly
      log('TP transfer wait finished; farm-area gate will confirm arrival (still waiting-tp if it did not land inside).');
    } catch (err) {
      log(`Confirm Request GUI handling failed (${err.message}); staying in waiting-tp, loop continues.`);
      try { if (bot.currentWindow === window) bot.closeWindow(window); } catch { /* ignore */ }
    } finally {
      tpAcceptGuiBusy = false;
    }
  }

  // Registered once for the whole session so unsolicited Confirm
  // Request GUIs are caught and refused, not just expected ones.
  bot.on('windowOpen', (window) => {
    try {
      // No success chat message may follow /login (the bot is taken
      // straight to the lobby), so the Server Selector opening after
      // the login command was ACTUALLY sent also proves success.
      // (After /register alone it proves nothing: see
      // noteAuthSideSignal.)
      if (isServerSelectorWindow(window)) {
        noteAuthSideSignal('Server Selector GUI opened');
      }
      if (!acceptGuiEnabled) return;
      if (isConfirmRequestWindow(window)) {
        handleConfirmRequestWindow(window)
          .catch((err) => log('Confirm Request GUI error:', err.message));
      }
    } catch (err) {
      log('Confirm Request GUI detection error:', err.message);
    }
  });

  function acceptTpRequest(player) {
    const openTimeoutMs = acceptGuiCfg.openTimeoutMs ?? 10000;
    if (acceptGuiEnabled) {
      if (pendingTpAccept) clearTimeout(pendingTpAccept.timer);
      const id = ++tpAcceptSeq;
      const timer = setTimeout(() => {
        if (pendingTpAccept && pendingTpAccept.id === id) {
          pendingTpAccept = null;
          log(`No Confirm Request GUI opened within ${Math.round(openTimeoutMs / 1000)}s after /tpaccept ${player}; assuming the command-only accept worked and continuing to wait for the farm area.`);
        }
      }, openTimeoutMs);
      pendingTpAccept = { id, player, expiresAt: Date.now() + openTimeoutMs, timer };
    }
    log(`Accepting TP request from whitelisted player ${player}.`);
    bot.chat(fillTemplate(config.teleport.acceptCommand, { player }));
    if (acceptGuiEnabled) {
      // In case the GUI was already open before /tpaccept was sent.
      setTimeout(() => {
        if (alive() && pendingTpAccept && bot.currentWindow &&
            isConfirmRequestWindow(bot.currentWindow)) {
          handleConfirmRequestWindow(bot.currentWindow)
            .catch((err) => log('Confirm Request GUI error:', err.message));
        }
      }, 500);
    }
  }

  // ---- in-game register/login (AuthMe-style), on EVERY (re)connect ----
  // Password only from the env var; never logged, never in config/health.
  const authCfg = config.serverAuth || {};
  const serverPassword = process.env.MC_SERVER_PASSWORD || '';
  const authEnabled = authCfg.enabled !== false;
  const registerPromptRegex = authCfg.registerPromptRegex ? new RegExp(authCfg.registerPromptRegex, 'i') : null;
  const loginPromptRegex = authCfg.loginPromptRegex ? new RegExp(authCfg.loginPromptRegex, 'i') : null;
  const authSuccessRegex = authCfg.successRegex ? new RegExp(authCfg.successRegex, 'i') : null;
  const authFailureRegex = authCfg.failureRegex ? new RegExp(authCfg.failureRegex, 'i') : null;
  // "Registered" alone is not "logged in": after registering, some servers
  // still ask for /login, others log you in automatically.
  const registerSuccessRegex = /successfully registered|registered successfully|registration successful|account (was )?created/i;

  const auth = {
    done: !authEnabled,
    failed: false, // server rejected register/login: stop, never retry attempts
    sentRegister: false,
    sentLogin: false,
    registerSentAt: 0,
    loginSentAt: 0,
    loginAfterRegisterTimer: null,
    resolve: null,
    promise: null,
  };
  auth.promise = new Promise((resolve) => { auth.resolve = resolve; });
  if (auth.done) auth.resolve(true);

  function clearLoginAfterRegisterTimer() {
    if (auth.loginAfterRegisterTimer) {
      clearTimeout(auth.loginAfterRegisterTimer);
      auth.loginAfterRegisterTimer = null;
    }
  }

  function markAuthDone(how) {
    if (auth.done || auth.failed) return;
    auth.done = true;
    clearLoginAfterRegisterTimer();
    log(`Server login complete (${how}).`);
    auth.resolve(true);
  }

  // After /register the bot must STILL send /login: on this server
  // registering does not log you in, and the authorization window
  // (~60s) expires with an "Authorization time is up" kick if login
  // never arrives (real Render log, 2026-12-22). Schedule it once,
  // a short delay after registering, unless a clear combined
  // register+login success message marks auth done first (which
  // clears this timer) or a login prompt sends it sooner.
  function scheduleLoginAfterRegister() {
    if (!authEnabled || auth.done || auth.failed) return;
    if (!auth.sentRegister || auth.sentLogin) return;
    if (auth.loginAfterRegisterTimer) return;
    const delayMs = authCfg.registerLoginDelayMs ?? 2000;
    log(`Registration sent; sending login in ${Math.round(delayMs / 100) / 10}s unless a login prompt or a clear register+login success arrives first.`);
    auth.loginAfterRegisterTimer = setTimeout(() => {
      auth.loginAfterRegisterTimer = null;
      if (alive() && !auth.done && !auth.failed && !auth.sentLogin) {
        sendAuthCommand('login');
      }
    }, delayMs);
  }

  function sendAuthCommand(kind) {
    // Once per prompt type per session, sent IMMEDIATELY (the server
    // gives only ~30s and 3 attempts, so no artificial delay): the
    // once-per-type flags are what stop a repeating prompt from ever
    // making the bot spam register/login or burn attempts.
    if (auth.done || auth.failed) return;
    if (kind === 'register' && (auth.sentRegister || auth.sentLogin)) return;
    if (kind === 'login' && auth.sentLogin) return;
    const template = kind === 'register' ? authCfg.registerCommand : authCfg.loginCommand;
    if (!template || !serverPassword) return;
    if (kind === 'register') { auth.sentRegister = true; auth.registerSentAt = Date.now(); }
    else { auth.sentLogin = true; auth.loginSentAt = Date.now(); }
    log(`Sending ${kind} command (password hidden).`);
    try { bot.chat(fillTemplate(template, { password: serverPassword })); }
    catch { /* not fully connected yet; fallback/timeout will handle it */ }
    if (kind === 'register') scheduleLoginAfterRegister();
    else clearLoginAfterRegisterTimer();
  }

  // Login-success side signals: after /login <password> this server
  // takes the bot straight to the lobby and may send NO success chat
  // message. So once the LOGIN command has actually been sent, any
  // of these also proves success: the lobby compass appearing in
  // inventory, a teleport/respawn (forcedMove/respawn) into the
  // lobby, or the Server Selector GUI opening.
  //
  // CRITICAL: these signals must NOT count after /register alone.
  // A forcedMove right after registering is just the server moving
  // the bot into its authorization area; treating it as logged in
  // meant /login was never sent and the server kicked the bot
  // ~59s later with "Authorization time is up" (real Render log).
  // Failure messages still win: once auth.failed is set, nothing
  // marks auth done.
  function noteAuthSideSignal(how) {
    if (!authEnabled || auth.done || auth.failed) return;
    if (!auth.sentLogin) return;
    markAuthDone(how);
  }

  function handleAuthMessage(message) {
    if (!authEnabled || auth.done || auth.failed) return;
    // Never log the raw message here: prompts/replies are generic, but
    // chat around login could echo sensitive text.
    if (authFailureRegex && (auth.sentLogin || auth.sentRegister) &&
        authFailureRegex.test(message)) {
      // Wrong-password style failure. Only 3 attempts exist, so do NOT
      // retry: disconnect and let the 5-minute reconnect cycle try a
      // fresh session. Check MC_SERVER_PASSWORD if this repeats.
      auth.failed = true;
      clearLoginAfterRegisterTimer();
      log('Server rejected the register/login attempt. Not retrying (only 3 attempts allowed); disconnecting so the reconnect loop retries. If this repeats, check the MC_SERVER_PASSWORD env var.');
      auth.resolve(false);
      return;
    }
    // Only a message that clearly says BOTH registered and logged
    // in cancels the scheduled post-register login. A plain
    // "registered" (or a plain success phrase) after /register is
    // not proof of login on this server.
    if (auth.sentRegister && !auth.sentLogin &&
        registerSuccessRegex.test(message) &&
        authSuccessRegex && authSuccessRegex.test(message)) {
      markAuthDone('register+login success message');
      return;
    }
    if (registerSuccessRegex.test(message) && auth.sentRegister && !auth.sentLogin) {
      log('Registration accepted; login still required - sending it shortly (immediately if a login prompt arrives).');
      scheduleLoginAfterRegister();
      return;
    }
    if (authSuccessRegex && authSuccessRegex.test(message) &&
        (auth.sentLogin || /already logged in/i.test(message))) {
      markAuthDone('success message');
      return;
    }
    if (!auth.sentLogin && registerPromptRegex && registerPromptRegex.test(message)) {
      sendAuthCommand('register');
      return;
    }
    if (loginPromptRegex && loginPromptRegex.test(message)) {
      sendAuthCommand('login');
    }
  }

  // Runs after spawn: fallback login if no prompt arrived, overall
  // timeout -> quit so the 5-minute reconnect loop retries cleanly.
  async function waitForServerAuth() {
    if (auth.done) return true;
    setStatus('connecting', 'waiting for register/login');
    const promptTimer = setTimeout(() => {
      if (alive() && !auth.done && !auth.failed && !auth.sentRegister && !auth.sentLogin) {
        log('No register/login prompt seen; sending login once as fallback.');
        sendAuthCommand('login');
      }
    }, authCfg.promptWaitMs ?? 5000);
    // Poll for the lobby compass appearing after the LOGIN command
    // was sent (side signal; see noteAuthSideSignal). Never count
    // it after /register alone. The 1s grace after sending login
    // avoids mistaking a pre-login compass for success.
    const compassName = (config.lobby || {}).itemName || 'compass';
    const compassTimer = setInterval(() => {
      try {
        if (!alive() || auth.done || auth.failed) return;
        const sentAt = auth.loginSentAt;
        if (!sentAt || Date.now() - sentAt < 1000) return;
        if (bot.inventory && bot.inventory.items().some((i) => i.name === compassName)) {
          noteAuthSideSignal('lobby compass appeared in inventory');
        }
      } catch { /* inventory not ready yet; keep polling */ }
    }, 500);
    const timeoutMs = authCfg.loginTimeoutMs ?? 25000;
    const result = await Promise.race([
      auth.promise,
      sleep(timeoutMs).then(() => false),
      ended.then(() => false),
    ]);
    clearTimeout(promptTimer);
    clearInterval(compassTimer);
    if (!result && alive()) {
      if (!auth.failed) {
        log(`Server login did not succeed within ${Math.round(timeoutMs / 1000)}s; disconnecting so the reconnect loop retries.`);
      }
      try { bot.quit(auth.failed ? 'login rejected' : 'login timeout'); } catch { /* ignore */ }
    }
    return result;
  }

  // ---- chat listeners: auth prompts, balance replies, TP ----
  bot.on('messagestr', (message) => {
    handleAuthMessage(message);
    if (authEnabled && !auth.done) return; // nothing else until logged in
    if (balanceWaiter && balanceRegex) {
      const match = message.match(balanceRegex);
      if (match) {
        const amount = Number(String(match[1]).replace(/,/g, ''));
        if (!Number.isNaN(amount)) {
          clearTimeout(balanceWaiter.timer);
          balanceWaiter.resolve(amount);
          balanceWaiter = null;
          return;
        }
      }
    }
    if (tpRegex && config.teleport.acceptCommand) {
      const match = message.match(tpRegex);
      if (match) {
        const player = (match[1] || match[2] || '').trim();
        if (whitelist.has(player.toLowerCase())) {
          const last = tpCooldown.get(player.toLowerCase()) || 0;
          if (Date.now() - last > 5000) {
            tpCooldown.set(player.toLowerCase(), Date.now());
            acceptTpRequest(player);
          }
        } else {
          log(`Ignoring TP request from non-whitelisted player ${player}.`);
        }
      }
    }
  });

  bot.on('kicked', (reason) => log('Kicked:', JSON.stringify(reason)));
  bot.on('error', (err) => log('Bot error:', err.message));

  // Death/respawn or a server teleport can dump the bot back in the
  // lobby or the Survival lobby mid-work. Stop moving, wake any AFK
  // wait, and let the main loop's farm-area gate pause work, redo the
  // compass-menu lobby navigation, and wait for a whitelisted TP again.
  function onRelocated(how) {
    // A respawn/teleport into the lobby after the login command was
    // actually sent is a login-success side signal (no success chat
    // message needed). After /register alone it is NOT (see
    // noteAuthSideSignal).
    if (how === 'respawn') noteAuthSideSignal('respawn/teleport after login');
    log(`Bot relocated (${how}); work pauses until it is back inside the farm area.`);
    try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
    try { bot.clearControlStates(); } catch { /* ignore */ }
    if (wakeUp) wakeUp();
    if (how === 'respawn') {
      lobbyNavSucceededAt = 0; // back in a lobby: navigate again
      if (auth.done && alive()) {
        setTimeout(() => { if (alive()) enterSurvival(how); },
          (config.lobby || {}).delayMs ?? 3000);
      }
    }
  }
  bot.on('respawn', () => onRelocated('respawn'));
  bot.on('death', () => onRelocated('death'));
  bot.on('forcedMove', () => {
    noteAuthSideSignal('teleport (forcedMove) after login');
    if (wakeUp) wakeUp();
  });

  const ended = new Promise((resolve) => bot.once('end', resolve));

  bot.once('spawn', async () => {
    status.connected = true;
    log('Spawned in world.');
    const movements = new Movements(bot);
    movements.canDig = false;
    movements.allow1by1towers = false;
    movements.allowSprinting = false; // walk only, never sprint
    bot.pathfinder.setMovements(movements);
    // Guard: sprinting drains hunger and the bot cannot be fed
    // inside its loop, so clear any sprint control state that ever
    // appears (nothing in this code sets it).
    try { bot.setControlState('sprint', false); } catch { /* ignore */ }
    const sprintGuard = setInterval(() => {
      try {
        if (bot.controlState && bot.controlState.sprint) {
          bot.setControlState('sprint', false);
          log('Walk-only guard: cleared a sprint control state (bot must never sprint).');
        }
      } catch { /* ignore */ }
    }, 1000);
    bot.once('end', () => clearInterval(sprintGuard));

    // Register/login first (every reconnect, e.g. after a server
    // restart); only then start working.
    const loggedIn = await waitForServerAuth();
    if (!loggedIn || !alive()) return;

    // Enter Survival via lobby compass/Server Selector (unless a
    // reconnect left the bot already inside the farm). After the
    // first setup it spawns at the farm automatically (last location
    // persists); the main loop's area gate waits for a whitelisted
    // TP before any work if it spawned outside.
    try {
      if (!insideFarmArea()) {
        await sleep((config.lobby || {}).delayMs ?? 3000);
        if (!alive()) return;
        await enterSurvival('after login');
        if (!alive()) return;
        await sleep((config.lobby || {}).delayMs ?? 3000);
        if (!alive()) return;
      } else if (!homeSetupComplete) {
        // Reconnected already at the farm before setup was recorded:
        // this spot is home; /sethome once here.
        recordHomeIfNeeded();
      }
    } catch (err) {
      log('Post-login navigation error (main loop gate will retry):', err.message);
    }
    superviseMainLoop().catch((err) => log('Main loop supervisor error:', err.message));
  });

  // ---- farm-area gate: compass menu -> Survival lobby -> TP -> work ----
  let lastLobbyNavAttemptAt = 0;
  let lobbyNavSucceededAt = 0;
  let lobbyNavInProgress = false;
  let lastWalkInAttemptAt = 0;

  function botPosition() {
    return bot.entity && bot.entity.position ? bot.entity.position : null;
  }

  function insideFarmArea() {
    const pos = botPosition();
    return !!pos && insideArea(config, pos);
  }

  function distanceToAfk() {
    const pos = botPosition();
    const a = effectiveAfkPosition();
    if (!pos || !a) return Infinity;
    return Math.hypot(pos.x - a.x, pos.y - a.y, pos.z - a.z);
  }

  function nearFarmArea() {
    return distanceToAfk() <= (config.area.entryToleranceBlocks ?? 64);
  }

  // ---- lobby navigation: compass right-click -> Survival menu item ----
  // Confirmed flow: after login the bot holds a compass in the lobby;
  // right-clicking it opens a menu GUI, and clicking the Survival
  // option takes it to the Survival lobby to wait for a whitelisted TP.
  const lobbyCfg = config.lobby || {};
  const menuItemRegex = lobbyCfg.menuItemTextRegex
    ? new RegExp(lobbyCfg.menuItemTextRegex, 'i') : null;

  function stripColourCodes(text) {
    return String(text).replace(/§[0-9a-fk-or]/gi, '');
  }

  // Pull readable text out of a display name / lore value, which may be
  // a plain string, a JSON text component ({"text":...,"extra":[...]}),
  // or an NBT-shaped object. Colour codes are stripped.
  function extractText(value, depth = 0) {
    if (value === null || value === undefined || depth > 6) return '';
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { return extractText(JSON.parse(trimmed), depth + 1); }
        catch { /* not JSON; fall through */ }
      }
      return stripColourCodes(value);
    }
    if (Array.isArray(value)) {
      return value.map((v) => extractText(v, depth + 1)).filter(Boolean).join(' ');
    }
    if (typeof value === 'object') {
      const parts = [];
      for (const key of ['text', 'value', 'translate', 'extra', 'Name', 'Lore', 'display']) {
        if (value[key] !== undefined) parts.push(extractText(value[key], depth + 1));
      }
      return parts.filter(Boolean).join(' ');
    }
    return '';
  }

  function menuItemText(item) {
    if (!item) return '';
    const parts = [
      extractText(item.customName),
      extractText(item.displayName),
      item.name ? item.name.replace(/_/g, ' ') : '',
    ];
    // Lore / custom name often live only in NBT on GUI items.
    try {
      const display = item.nbt && item.nbt.value && item.nbt.value.display &&
        item.nbt.value.display.value;
      if (display) {
        if (display.Name) parts.push(extractText(display.Name.value));
        if (display.Lore) parts.push(extractText(display.Lore.value));
      }
    } catch { /* NBT shape varies; name/displayName already covered */ }
    return parts.filter(Boolean).join(' ').trim();
  }

  // Navigate lobby -> Survival lobby. Skipped inside the farm, while a
  // navigation is already running, during the failure-retry cooldown,
  // and for a while after a successful click (the bot is then in the
  // Survival lobby waiting for TP, so re-clicking would be spam; if it
  // is still outside after that window, navigation is retried in case
  // it ended up back in the main lobby). Returns true on success.
  async function navigateLobby(reason) {
    const method = lobbyCfg.method || 'compass';
    if (method === 'none' || insideFarmArea() || lobbyNavInProgress || !alive()) return false;
    const cooldown = lobbyCfg.retryCooldownMs ?? 60000;
    const now = Date.now();
    if (lobbyNavSucceededAt && now - lobbyNavSucceededAt < Math.max(cooldown, 300000)) return false;
    if (now - lastLobbyNavAttemptAt < cooldown) return false;
    lastLobbyNavAttemptAt = now;
    lobbyNavInProgress = true;
    try {
      if (method === 'command') {
        if (!lobbyCfg.command) return false;
        log(`Lobby navigation (${reason}): sending configured command.`);
        bot.chat(lobbyCfg.command);
        lobbyNavSucceededAt = Date.now();
        return true;
      }
      return await navigateLobbyCompass(reason);
    } catch (err) {
      log(`Lobby navigation (${reason}) failed: ${err.message}; will retry after cooldown.`);
      return false;
    } finally {
      lobbyNavInProgress = false;
    }
  }

  async function navigateLobbyCompass(reason) {
    const itemName = lobbyCfg.itemName || 'compass';
    // The Server Selector may already be open (it can auto-open on
    // lobby arrival): click the Survival item in THAT window instead
    // of right-clicking the compass again (no double-clicking; the
    // lobbyNavInProgress guard in navigateLobby also prevents two
    // navigations running at once).
    let window = null;
    if (bot.currentWindow && isServerSelectorWindow(bot.currentWindow)) {
      window = bot.currentWindow;
      log(`Lobby navigation (${reason}): Server Selector already open; using it directly.`);
    }
    if (!window) {
    // The compass sits in hotbar slot 0 (inventory slot 36); prefer
    // that one if several compasses are carried.
    const compasses = bot.inventory.items().filter((i) => i.name === itemName);
    const compass = compasses.find((i) => i.slot === 36) || compasses[0];
    if (!compass) {
      log(`Lobby navigation (${reason}): no "${itemName}" in inventory; staying in waiting state and retrying after cooldown.`);
      return false;
    }
    await bot.equip(compass, 'hand');
    await sleep(300);
    if (insideFarmArea() || !alive()) return false;

    // Right-click the compass and wait for the menu GUI to open.
    const openTimeoutMs = lobbyCfg.openTimeoutMs ?? 10000;
    window = await new Promise((resolve) => {
      const timer = setTimeout(() => { bot.removeListener('windowOpen', onOpen); resolve(null); }, openTimeoutMs);
      function onOpen(w) { clearTimeout(timer); resolve(w); }
      bot.once('windowOpen', onOpen);
      try { bot.activateItem(); } catch { /* timeout path logs it */ }
    });
    }
    // Selector may have auto-opened while we waited/right-clicked.
    if (!window && bot.currentWindow && isServerSelectorWindow(bot.currentWindow)) {
      window = bot.currentWindow;
    }
    if (!window) {
      log(`Lobby navigation (${reason}): menu GUI did not open within ${Math.round(openTimeoutMs / 1000)}s after right-clicking the ${itemName}; retrying after cooldown.`);
      return false;
    }

    // Click the Survival item. A submenu may open instead of a
    // teleport, so re-scan a new window a couple of times.
    for (let depth = 0; depth < 3 && window; depth++) {
      if (insideFarmArea() || !alive()) {
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
        return false;
      }
      const menuSlots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
      let slot = null;
      let clickedName = '';
      // Name/lore match is PRIMARY (SURVIVAL grass block); the
      // configured menuSlot (default 12) is only a fallback for the
      // first menu window if no readable name matches.
      if (menuItemRegex) {
        for (let i = 0; i < menuSlots.length; i++) {
          const text = menuItemText(menuSlots[i]);
          if (text && menuItemRegex.test(text)) { slot = i; clickedName = text; break; }
        }
      }
      if (slot === null && depth === 0 && Number.isInteger(lobbyCfg.menuSlot) &&
          menuSlots[lobbyCfg.menuSlot]) {
        slot = lobbyCfg.menuSlot;
        clickedName = menuItemText(menuSlots[slot]) || menuSlots[slot].name || 'fallback slot';
        log(`Lobby navigation (${reason}): no name match; using fallback slot ${slot}.`);
      }
      if (slot === null) {
        const seen = menuSlots.map((i) => menuItemText(i)).filter(Boolean);
        log(`Lobby navigation (${reason}): no menu item matched /${lobbyCfg.menuItemTextRegex}/i. Menu items seen: ${seen.join(' | ') || '(none readable)'} - send a screenshot of the compass menu to tune lobby.menuItemTextRegex/menuSlot. Retrying after cooldown.`);
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
        return false;
      }
      log(`Lobby navigation (${reason}): clicking menu slot ${slot} ("${clickedName.split('\n')[0].slice(0, 80)}").`);
      await bot.clickWindow(slot, 0, 0);
      await sleep(lobbyCfg.clickDelayMs ?? 800);
      if (!bot.currentWindow) {
        lobbyNavSucceededAt = Date.now();
        log('Lobby navigation: menu closed after click; assuming Survival lobby, waiting for whitelisted TP.');
        return true;
      }
      if (bot.currentWindow === window) {
        // Same menu still open: click may not have registered, or the
        // server kept it open. Close it and treat navigation as done;
        // the waiting loop retries if the bot is still outside later.
        bot.closeWindow(bot.currentWindow);
        lobbyNavSucceededAt = Date.now();
        log('Lobby navigation: menu stayed open after click; closed it and waiting for whitelisted TP.');
        return true;
      }
      window = bot.currentWindow; // submenu opened; scan it next
    }
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
    lobbyNavSucceededAt = Date.now();
    return true;
  }

  // Record the current spot as the home site / AFK spot. Only called
  // when the bot is verified inside the farm area.
  function recordHomePosition(how) {
    const pos = botPosition();
    if (!pos || !insideFarmArea()) return false;
    if (!homePosition) {
      homePosition = {
        x: Math.floor(pos.x) + 0.5,
        y: Math.floor(pos.y),
        z: Math.floor(pos.z) + 0.5,
      };
      saveState({ homePosition, homeRecordedAt: new Date().toISOString() });
      log(`Home site recorded (${how}): x=${homePosition.x} y=${homePosition.y} z=${homePosition.z} (now the AFK spot).`);
    }
    return true;
  }

  function markHomeSetupComplete(how) {
    if (homeSetupComplete) return;
    homeSetupComplete = true;
    saveState({ homeSetupComplete: true, homeSetupCompletedAt: new Date().toISOString() });
    log(`Home setup complete (${how}). Later logins go directly home; /sethome will not be sent again. ` +
      'Tip: set home.setupComplete: true in config.json and redeploy so Render restarts never redo setup.');
  }

  // First arrival inside the farm area after waiting for a TP: that
  // spot becomes the home site, and /sethome is sent exactly once
  // there. Never runs again once setup is complete.
  function recordHomeIfNeeded() {
    if (homeCfg.autoSetFromFirstTp === false || homeSetupComplete) {
      if (homeSetupComplete) recordHomePosition('already set up');
      return;
    }
    if (!recordHomePosition('first TP arrival')) return;
    const pos = botPosition();
    if (homeCfg.setHomeCommand && !homeCommandSent) {
      const nearHome = Math.hypot(pos.x - homePosition.x, pos.y - homePosition.y, pos.z - homePosition.z) <= 2;
      if (!nearHome) return; // retry on a later arrival at the spot
      homeCommandSent = true;
      saveState({ homeCommandSent: true });
      log('Sending set-home command once at the home site.');
      try { bot.chat(homeCfg.setHomeCommand); } catch { /* ignore */ }
    }
    markHomeSetupComplete('/sethome sent at first TP arrival');
  }

  // ---- enter Survival: NO home command is ever sent ----
  // Owner-confirmed flow: first time only, lobby -> compass ->
  // Survival -> whitelisted TP to the farm. After that, on EVERY
  // reconnect/restart: login -> lobby -> compass/Server Selector ->
  // Survival, and the bot automatically spawns at the farm because
  // its last location persists. So there is deliberately no /home
  // (or /home 1) return attempt and no confirmation-box handling.
  // After entering Survival the position is checked: inside the
  // farm area means start work; outside (first run, or something
  // moved it) means wait for a whitelisted TP, as before.
  async function enterSurvival(reason) {
    if (insideFarmArea() || !alive()) return true;
    await navigateLobby(reason);
    // Give the Survival spawn a few seconds to land, then check.
    const deadline = Date.now() + 15000;
    while (alive() && Date.now() < deadline && !insideFarmArea()) {
      await sleep(500);
    }
    if (insideFarmArea()) {
      log('Entered Survival and spawned inside the farm area (last location persisted); starting work.');
      return true;
    }
    log('Entered Survival but spawned outside the farm area; waiting for a whitelisted TP (first run, or something moved the bot).');
    return false;
  }

  // Work (buying, depositing, balance checks, pathfinding to chests/AFK)
  // is only allowed inside the farm box. Throws a tagged error when far
  // outside so the main loop falls back to waiting for a whitelisted TP.
  function assertInsideForWork() {
    if (insideFarmArea()) return;
    const err = new Error('Bot is outside the farm area; pausing work until a whitelisted TP brings it in.');
    err.code = 'OUTSIDE_FARM_AREA';
    throw err;
  }

  // Block until the bot is inside the farm box. Far away (lobby /
  // Survival spawn): stay put, keep TP acceptance active (chat handler
  // runs throughout), re-send post-login command on cooldown, and poll
  // position. Just outside but near the AFK spot: walk in.
  async function ensureInsideFarmArea() {
    const wasOutside = !insideFarmArea();
    let waitingSince = null;
    let lastWaitingLogAt = 0;
    while (alive() && !insideFarmArea()) {
      if (nearFarmArea()) {
        if (Date.now() - lastWalkInAttemptAt >= 30000) {
          lastWalkInAttemptAt = Date.now();
          setStatus('waiting-tp', 'near farm, walking to AFK spot');
          log('Bot is just outside the farm area; walking to the AFK spot.');
          try {
            await Promise.race([
              bot.pathfinder.goto(new goals.GoalNear(
                effectiveAfkPosition().x, effectiveAfkPosition().y, effectiveAfkPosition().z, 1)),
              sleep(60000),
            ]);
          } catch { /* unreachable for now; poll and retry later */ }
          bot.pathfinder.setGoal(null);
          bot.clearControlStates();
          if (insideFarmArea()) break;
        }
      } else {
        // Far outside: never pathfind toward the farm from here.
        bot.pathfinder.setGoal(null);
        bot.clearControlStates();
        setStatus('waiting-tp', 'waiting for whitelisted TP to farm');
        if (waitingSince === null) waitingSince = Date.now();
        if (Date.now() - lastWaitingLogAt >= 60000) {
          lastWaitingLogAt = Date.now();
          log('Outside the farm area; waiting for a whitelisted TP request to accept.');
        }
        // No home command: (re)enter Survival via compass/Server
        // Selector (cooldown-guarded); spawning at the farm means
        // work resumes, otherwise keep waiting for a whitelisted TP.
        await navigateLobby('outside farm area');
      }
      await sleep(config.area.waitingPollMs ?? 2000);
    }
    if (alive() && insideFarmArea()) {
      if (wasOutside) {
        recordHomeIfNeeded();
        log('Bot is inside the farm area; starting work.');
        setStatus('working', 'inside farm area');
      }
      return true;
    }
    return false;
  }

  // ---- helpers ----
  function itemCount() {
    return bot.inventory.items()
      .filter((i) => i.name === config.item.name)
      .reduce((sum, i) => sum + i.count, 0);
  }

  // STRICT: inventory must contain ONLY the farm item (bone), so all
  // 36 slots can hold stacks. The compass exists only in the lobby
  // and never enters the Survival world, so nothing is kept by
  // default (keepCompass: false, keepItems: []): anything else found
  // at the farm - compass included - is thrown away, then the bot
  // steps away so it does not pick it back up. Runs every cycle,
  // before buying and before depositing.
  async function cleanInventory() {
    const invCfg = config.inventory || {};
    if (invCfg.dropNonItemItems === false) return 0;
    assertInsideForWork();
    const keep = new Set(invCfg.keepItems || []);
    if (invCfg.keepCompass === true) keep.add((config.lobby || {}).itemName || 'compass');
    const junk = bot.inventory.items()
      .filter((i) => i.name !== config.item.name && !keep.has(i.name));
    if (junk.length === 0) return 0;
    log(`Inventory cleanup: throwing away ${junk.map((i) => `${i.count}x ${i.name}`).join(', ')} ` +
      `(only ${config.item.name} may stay${invCfg.keepCompass === true ? ', plus the compass' : ''}).`);
    let dropped = 0;
    for (const item of junk) {
      if (!alive()) break;
      try {
        await bot.tossStack(item);
        dropped += 1;
      } catch (err) {
        log(`Inventory cleanup: could not drop ${item.name} (${err.message}); will retry next cycle.`);
      }
      await sleep(invCfg.dropDelayMs ?? 400);
    }
    if (dropped > 0 && invCfg.moveAwayAfterDrop !== false && alive()) {
      // Step away from the dropped items (staying inside the area) so
      // they are not picked straight back up; they despawn on their own.
      try {
        const pos = botPosition();
        const afk = effectiveAfkPosition();
        const dx = pos.x - afk.x;
        const dz = pos.z - afk.z;
        const dist = Math.hypot(dx, dz);
        const target = dist > 2
          ? { x: afk.x, y: afk.y, z: afk.z }
          : {
              x: Math.min(Math.max(pos.x + 4, config.area.minX), config.area.maxX),
              y: pos.y,
              z: Math.min(Math.max(pos.z + 4, config.area.minZ), config.area.maxZ),
            };
        if (insideArea(config, target)) await gotoInside(target, 1);
      } catch { /* movement is best-effort; cleanup retries next cycle */ }
      await sleep(1000);
    }
    return dropped;
  }

  async function gotoInside(pos, range = 1) {
    if (!insideArea(config, pos)) {
      throw new Error(`Refusing to move outside allowed area: ${JSON.stringify(pos)}`);
    }
    // Never pathfind a long way toward the farm from the lobby/spawn:
    // far outside means wait for a whitelisted TP (main-loop gate).
    if (!insideFarmArea() && !nearFarmArea()) assertInsideForWork();
    // Timeout so stuck pathfinding can never hang the loop forever;
    // the caller catches, backs off, and retries from a safe re-check.
    const pathTimeoutMs = config.timing?.pathTimeoutMs ?? 60000;
    const gotoPromise = bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, range));
    gotoPromise.catch(() => { /* late rejection after timeout */ });
    const arrived = await Promise.race([
      gotoPromise.then(() => true),
      sleep(pathTimeoutMs).then(() => false),
    ]);
    if (!arrived) {
      try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
      try { bot.clearControlStates(); } catch { /* ignore */ }
      throw new Error(`Pathfinding timed out after ${Math.round(pathTimeoutMs / 1000)}s heading to ${JSON.stringify(pos)}; will retry.`);
    }
    if (!insideFarmArea()) {
      bot.pathfinder.setGoal(null);
      bot.clearControlStates();
      if (nearFarmArea()) {
        log('Warning: bot ended up just outside the farm area; returning to AFK spot.');
        await gotoInside(effectiveAfkPosition(), 1);
      } else {
        assertInsideForWork(); // far outside: gate will wait for TP
      }
    }
  }

  async function goAfk(detail, targetPosition) {
    if (!insideFarmArea() && !nearFarmArea()) {
      // Lobby/spawn: do not try to walk to the farm; wait for TP.
      setStatus('waiting-tp', 'waiting for whitelisted TP to farm');
      bot.pathfinder.setGoal(null);
      bot.clearControlStates();
      return;
    }
    setStatus('afk', detail);
    try { await gotoInside(targetPosition || effectiveAfkPosition(), 1); } catch { /* already there / blocked */ }
    bot.pathfinder.setGoal(null);
    bot.clearControlStates();
    try {
      await bot.look(config.area.afkLookYaw || 0, config.area.afkLookPitch || 0, true);
    } catch { /* ignore */ }
  }

  function waitAfk(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { wakeUp = null; resolve(); }, ms);
      wakeUp = () => { clearTimeout(timer); wakeUp = null; resolve(); };
    });
  }

  async function checkBalance() {
    assertInsideForWork();
    if (!balanceRegex) return null;
    let timer = null;
    const result = new Promise((resolve) => {
      timer = setTimeout(() => { balanceWaiter = null; resolve(null); },
        config.money.balanceTimeoutMs || 8000);
      balanceWaiter = { resolve, timer };
    });
    try { bot.chat(config.money.balanceCommand); }
    catch { clearTimeout(timer); balanceWaiter = null; return null; }
    return result;
  }

  // Money AFK loop (owner instruction): when the bot cannot buy, it
  // immediately goes to the configured AFK coordinate
  // (area.afkPosition, 1183,277,-8422) and stands there, checking its
  // own /balance every recheckIntervalMs (5 minutes). It resumes work
  // only when the balance is ABOVE money.afkResumeBalance ($60,000;
  // a full 36-stack buy costs $57,600). At or below that it stays AFK
  // and keeps checking. This loop never breaks: an unreadable balance
  // or any error is logged and retried on the next 5-minute cycle.
  // Returns true when work may resume, false if the session ended or
  // the bot was relocated outside the farm (main gate then handles it).
  async function afkForMoney(reason) {
    const intervalMs = config.money.recheckIntervalMs ?? 300000;
    const resumeAbove = config.money.afkResumeBalance ?? 60000;
    log(`Out of money (${reason}); going AFK at the AFK spot and ` +
      `checking balance every ${Math.round(intervalMs / 1000)}s ` +
      `until it is above $${resumeAbove}.`);
    await goAfk('out of money', config.area.afkPosition);
    while (alive()) {
      await waitAfk(intervalMs);
      if (!alive()) return false;
      if (!insideFarmArea()) {
        log('Money AFK interrupted: bot is outside the farm area; work stays paused.');
        return false;
      }
      try {
        const balance = await checkBalance();
        if (!alive()) return false;
        if (balance === null) {
          log('AFK balance check: could not read balance; staying AFK, retrying next cycle.');
          continue;
        }
        if (balance > resumeAbove) {
          log(`AFK balance check: $${balance} is above $${resumeAbove}; resuming work.`);
          return true;
        }
        log(`AFK balance check: $${balance} is not above $${resumeAbove}; staying AFK.`);
        // Make sure it is still standing at the AFK spot.
        await goAfk('out of money', config.area.afkPosition);
      } catch (err) {
        if (!alive()) return false;
        if (err.code === 'OUTSIDE_FARM_AREA') return false;
        log(`AFK balance check error: ${err.message} Staying AFK, retrying next cycle.`);
      }
    }
    return false;
  }

  // ---- shop: /shop -> "Mob Drops" -> Bone -> "Buy More" -> stacks ----
  // Confirmed flow (owner screenshots). The balance is NOT checked
  // normally: buyCycle() first tries the 36-stacks option, and only
  // when buying fails does it run /balance, then buy as many stacks
  // as affordable by combining the 9/8/.../1 stack options, or AFK.
  // Every purchase is verified by watching the inventory count.
  const shopCfg = config.shop || {};

  function stackSize() {
    return bot.registry.itemsByName[config.item.name]?.stackSize ||
      shopCfg.stackSize || 64;
  }

  // How many more of the item physically fit in the 36 inventory slots.
  function freeItemSpace() {
    const size = stackSize();
    let empty = 0;
    try { empty = bot.inventory.emptySlotCount(); } catch { /* below */ }
    const partialSpace = bot.inventory.items()
      .filter((i) => i.name === config.item.name)
      .reduce((sum, i) => sum + Math.max(0, size - i.count), 0);
    return empty * size + partialSpace;
  }

  // Additional items to buy this cycle: fill toward targetStacks,
  // capped by affordability, free space, and the legacy per-cycle cap.
  function buyTargetAdditional(balance) {
    const price = config.item.estimatedPricePerItem || 0;
    const reserve = config.item.minimumBalanceReserve || 0;
    const targetTotal = (shopCfg.targetStacks || 36) * stackSize();
    let additional = Math.max(0, targetTotal - itemCount());
    additional = Math.min(additional, freeItemSpace());
    if (price > 0) {
      const affordable = Math.max(0, Math.floor((balance - reserve) / price));
      additional = Math.min(additional, affordable);
    }
    const cap = config.item.buyQuantityPerCycle;
    if (Number.isInteger(cap) && cap > 0) additional = Math.min(additional, cap);
    return additional;
  }

  function clickParams(step = {}) {
    const modeName = step.clickMode || shopCfg.clickMode || 'left';
    const presets = {
      left: { mouseButton: 0, mode: 0 },
      right: { mouseButton: 1, mode: 0 },
      'shift-left': { mouseButton: 0, mode: 1 },
      'shift-right': { mouseButton: 1, mode: 1 },
      middle: { mouseButton: 2, mode: 3 },
    };
    const preset = presets[modeName] || presets.left;
    return {
      mouseButton: step.mouseButton ?? shopCfg.mouseButton ?? preset.mouseButton,
      mode: step.clickModeNumber ?? shopCfg.clickModeNumber ?? preset.mode,
    };
  }

  function shopSteps() {
    // Legacy slot list still works and takes precedence when set.
    if (Array.isArray(shopCfg.guiSlots) && shopCfg.guiSlots.length > 0) {
      return shopCfg.guiSlots.map((slot) => ({ slot }));
    }
    if (Array.isArray(shopCfg.guiSteps) && shopCfg.guiSteps.length > 0) {
      return shopCfg.guiSteps;
    }
    return [{ textRegex: 'mob drops' }, { textRegex: 'bone' }];
  }

  function findShopSlot(window, step) {
    const slots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
    if (Number.isInteger(step.slot)) {
      return { slot: step.slot, text: menuItemText(slots[step.slot]) || 'configured slot' };
    }
    if (step.textRegex) {
      const regex = new RegExp(step.textRegex, 'i');
      for (let i = 0; i < slots.length; i++) {
        const text = menuItemText(slots[i]);
        if (text && regex.test(text)) return { slot: i, text };
      }
    }
    return null;
  }

  function seenMenuItems(window) {
    if (!window) return '(no window)';
    const slots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
    return slots.map((i) => menuItemText(i)).filter(Boolean).join(' | ') || '(none readable)';
  }

  // Wait until the item count rises above `before` (a click landed).
  async function waitForItemIncrease(before, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && alive()) {
      if (itemCount() > before) return true;
      await sleep(100);
    }
    return itemCount() > before;
  }

  async function openShopGui(quantity) {
    const timeoutMs = shopCfg.purchaseTimeoutMs || 10000;
    const opened = new Promise((resolve) => {
      const timer = setTimeout(() => {
        bot.removeListener('windowOpen', onOpen);
        resolve(null);
      }, timeoutMs);
      function onOpen(window) { clearTimeout(timer); resolve(window); }
      bot.once('windowOpen', onOpen);
    });
    bot.chat(fillTemplate(shopCfg.openCommand || '/shop',
      { quantity, item: config.item.name }));
    return opened;
  }

  // Buy toward the target. Returns { gained, target, reason } and never
  // throws for ordinary shop failures (the main loop backs off/AFKs and
  // resumes; a partial gain is deposited, then buying repeats).
  async function buyLegacyToTarget(balance) { // shop.flow 'legacy-clicks' only
    assertInsideForWork();
    const startCount = itemCount();
    const target = buyTargetAdditional(balance);
    const price = config.item.estimatedPricePerItem || 0;
    if (target <= 0) return { gained: 0, target: 0, reason: 'nothing to buy' };
    log(`Buying ${config.item.name}: target +${target} ` +
      `(have ${startCount}, price $${price}, balance $${balance}, ` +
      `fill to ${shopCfg.targetStacks || 36} stacks).`);

    const gained = () => itemCount() - startCount;
    const strategy = shopCfg.clickStrategy || 'until-target';
    const maxClicks = strategy === 'single' ? 1
      : strategy === 'fixed-count'
        ? Math.min(shopCfg.clicksPerCycle || 1, shopCfg.maxClicksPerCycle || 2500)
        : (shopCfg.maxClicksPerCycle || 2500);
    const verifyMs = shopCfg.purchaseVerifyMs ?? 1500;
    const clickDelayMs = shopCfg.guiClickDelayMs ?? 250;
    const stepDelayMs = shopCfg.guiStepDelayMs ?? 600;
    const maxClickFailures = shopCfg.maxConsecutiveClickFailures || 3;
    const logEvery = shopCfg.logEveryClicks ?? 100;

    try {
      if (shopCfg.method === 'command') {
        bot.chat(fillTemplate(shopCfg.buyCommand,
          { quantity: target, item: config.item.name }));
        await waitForItemIncrease(startCount, shopCfg.purchaseTimeoutMs || 10000);
        await sleep(clickDelayMs);
        return { gained: gained(), target, reason: 'command' };
      }

      const steps = shopSteps();
      const navSteps = steps.slice(0, -1);
      const buyStep = steps[steps.length - 1];
      let clicks = 0;
      let opens = 0;
      let clickFailures = 0;
      let lastGainPerClick = 0;
      let reason = 'target reached';

      while (alive() && gained() < target && clicks < maxClicks) {
        assertInsideForWork();
        if (opens >= (shopCfg.maxShopOpensPerCycle || 25)) {
          reason = 'shop reopen cap reached';
          break;
        }
        opens += 1;
        let window = await openShopGui(target - gained());
        if (!window) { reason = 'shop GUI did not open'; break; }

        // Navigation steps (e.g. the "Mob Drops" category). A click may
        // replace the window or update it in place; either is fine as
        // long as a window is open for the next step.
        let navOk = true;
        for (const step of navSteps) {
          await sleep(stepDelayMs);
          window = bot.currentWindow;
          if (!window) { navOk = false; reason = 'shop GUI closed during navigation'; break; }
          const found = findShopSlot(window, step);
          if (!found) {
            log(`Shop: no GUI item matched ${JSON.stringify(step)}. Items seen: ${seenMenuItems(window)}`);
            navOk = false; reason = 'shop category not found'; break;
          }
          const { mouseButton, mode } = clickParams(step);
          log(`Shop: clicking "${found.text.split('\n')[0].slice(0, 60)}" (slot ${found.slot}).`);
          const windowBeforeNav = window;
          const itemsBeforeNav = seenMenuItems(window);
          await bot.clickWindow(found.slot, mouseButton, mode);
          // Wait for the category GUI to replace/update the window
          // (bounded), so the next step scans the new menu, not the old.
          const navDeadline = Date.now() + Math.max(stepDelayMs, 3000);
          while (Date.now() < navDeadline && alive() && bot.currentWindow &&
                 bot.currentWindow === windowBeforeNav &&
                 seenMenuItems(bot.currentWindow) === itemsBeforeNav) {
            await sleep(100);
          }
          await sleep(Math.min(stepDelayMs, 300));
        }
        if (!navOk) break;

        // Purchase clicks on the final step, until target/caps/failures.
        let reopen = false;
        while (alive() && gained() < target && clicks < maxClicks) {
          assertInsideForWork();
          window = bot.currentWindow;
          if (!window) { reopen = true; break; } // buying closed the GUI
          // If one click buys a stack and less than a stack remains in
          // the target, stop here: deposit what we have and let the
          // next cycle re-check the balance instead of overshooting.
          if (lastGainPerClick > 1 && target - gained() < lastGainPerClick) {
            reason = 'less than one click-batch left in target';
            reopen = false;
            clicks = maxClicks; // end this buy session cleanly
            break;
          }
          const found = findShopSlot(window, buyStep);
          if (!found) {
            log(`Shop: purchase item not found for ${JSON.stringify(buyStep)}. Items seen: ${seenMenuItems(window)}`);
            reason = 'purchase item not found';
            reopen = false;
            clicks = maxClicks;
            break;
          }
          const beforeClick = itemCount();
          const windowBefore = window;
          const { mouseButton, mode } = clickParams(buyStep);
          await bot.clickWindow(found.slot, mouseButton, mode);
          clicks += 1;
          await sleep(clickDelayMs);
          const arrived = await waitForItemIncrease(beforeClick, verifyMs);
          if (arrived) {
            lastGainPerClick = itemCount() - beforeClick;
            clickFailures = 0;
            if (logEvery > 0 && clicks % logEvery === 0) {
              log(`Shop: bought +${gained()}/${target} ${config.item.name} so far (${clicks} clicks).`);
            }
          } else if (bot.currentWindow && bot.currentWindow !== windowBefore) {
            // Click opened a different GUI (e.g. a quantity menu) and
            // nothing arrived: stop and log what it shows, so the
            // click mechanics/steps can be configured from real data
            // instead of spamming clicks into an unknown menu.
            log('Shop: purchase click opened another GUI and no item arrived ' +
              '(quantity menu?). Items seen: ' + seenMenuItems(bot.currentWindow));
            reason = 'purchase click opened another GUI (click mechanics unconfirmed)';
            reopen = false;
            clicks = maxClicks;
            break;
          } else {
            clickFailures += 1;
            log(`Shop: click ${clicks} produced no ${config.item.name} ` +
              `(failure ${clickFailures}/${maxClickFailures}).`);
            if (clickFailures >= maxClickFailures) {
              reason = 'purchase clicks stopped producing items';
              reopen = false;
              clicks = maxClicks;
              break;
            }
            await sleep(Math.min(clickDelayMs * 2 ** clickFailures, 5000));
          }
        }
        if (!reopen) break;
        // GUI closed after buying (common in shop plugins): reopen and
        // navigate again, bounded by maxShopOpensPerCycle.
        if (gained() < target && clicks < maxClicks) {
          log(`Shop: GUI closed at +${gained()}/${target}; reopening.`);
          await sleep(stepDelayMs);
        }
      }
      if (gained() >= target) reason = 'target reached';
      else if (clicks >= maxClicks && reason === 'target reached') reason = 'click cap reached';
      log(`Shop: bought +${gained()}/${target} ${config.item.name} ` +
        `(~$${gained() * price} spent, ${reason}).`);
      return { gained: gained(), target, reason };
    } finally {
      if (bot.currentWindow) {
        try { bot.closeWindow(bot.currentWindow); } catch { /* ignore */ }
      }
    }
  }


  // Find a stack-quantity option (e.g. 36 stacks) in the
  // "Buy stacks of Bone" GUI. Options are bone icons whose item
  // count and/or name/lore shows the stack number. Prefer an item
  // matching both, then text, then count, then the configured
  // fallback slot (shop.stackOptionSlots).
  function findStackOption(window, stacks) {
    const slots = window.slots.slice(0, window.inventoryStart ?? window.slots.length);
    const numberRegex = new RegExp(`(^|[^0-9])${stacks}([^0-9]|$)`);
    let textMatch = null;
    let countMatch = null;
    for (let i = 0; i < slots.length; i++) {
      const item = slots[i];
      if (!item) continue;
      const text = menuItemText(item);
      const textHit = !!text && numberRegex.test(text);
      const countHit = item.name === config.item.name && item.count === stacks;
      if (textHit && countHit) return { slot: i, text };
      if (textHit && textMatch === null) textMatch = { slot: i, text };
      if (countHit && countMatch === null) countMatch = { slot: i, text: text || item.name };
    }
    if (textMatch) return textMatch;
    if (countMatch) return countMatch;
    const fallback = (shopCfg.stackOptionSlots || {})[String(stacks)];
    if (Number.isInteger(fallback) && slots[fallback]) {
      return { slot: fallback, text: menuItemText(slots[fallback]) || 'configured slot' };
    }
    return null;
  }

  // Click one GUI step and wait (bounded) for the window to change or
  // update in place. Returns the now-open window, or null.
  async function clickShopStep(window, found, step = {}) {
    const { mouseButton, mode } = clickParams(step);
    log(`Shop: clicking "${String(found.text).split('\n')[0].slice(0, 60)}" (slot ${found.slot}).`);
    const itemsBefore = seenMenuItems(window);
    await bot.clickWindow(found.slot, mouseButton, mode);
    const deadline = Date.now() + Math.max(shopCfg.guiStepDelayMs ?? 600, 3000);
    while (Date.now() < deadline && alive() && bot.currentWindow &&
           bot.currentWindow === window &&
           seenMenuItems(bot.currentWindow) === itemsBefore) {
      await sleep(100);
    }
    await sleep(Math.min(shopCfg.guiStepDelayMs ?? 600, 300));
    return bot.currentWindow || null;
  }

  // One shop session buying exactly `stacks` stacks via the stack
  // options: /shop -> Mob Drops -> Bone -> Buy More -> N-stacks
  // option. Returns how many items actually arrived (verified).
  async function buyStacksOnce(stacks) {
    assertInsideForWork();
    const before = itemCount();
    try {
      let window = await openShopGui(stacks * stackSize());
      if (!window) { log('Shop: GUI did not open.'); return 0; }
      for (const step of shopSteps()) {
        await sleep(Math.min(shopCfg.guiStepDelayMs ?? 600, 300));
        window = bot.currentWindow;
        if (!window) { log('Shop: GUI closed during navigation.'); return itemCount() - before; }
        const found = findShopSlot(window, step);
        if (!found) {
          log(`Shop: no GUI item matched ${JSON.stringify(step)}. Items seen: ${seenMenuItems(window)}`);
          return itemCount() - before;
        }
        window = await clickShopStep(window, found, step);
        if (!window) {
          // GUI closed after a navigation click: maybe the purchase
          // already landed; verify by inventory count.
          await waitForItemIncrease(before, shopCfg.purchaseVerifyMs ?? 1500);
          return itemCount() - before;
        }
      }
      const option = findStackOption(window, stacks);
      if (!option) {
        log(`Shop: no ${stacks}-stacks option found. Items seen: ${seenMenuItems(window)}`);
        return itemCount() - before;
      }
      window = await clickShopStep(window, option, {});
      await waitForItemIncrease(before, shopCfg.purchaseTimeoutMs || 10000);
      await sleep(shopCfg.guiClickDelayMs ?? 250);
      const gained = itemCount() - before;
      log(`Shop: ${stacks}-stacks option -> +${gained} ${config.item.name}.`);
      return gained;
    } finally {
      if (bot.currentWindow) {
        try { bot.closeWindow(bot.currentWindow); } catch { /* ignore */ }
      }
    }
  }

  // Buy `totalStacks` stacks combining the configured stack options
  // (largest first, e.g. 31 = 9+9+9+4), reopening the shop per click.
  async function buyStacksCombined(totalStacks) {
    const options = [...(shopCfg.stackOptions || [36, 9, 8, 7, 6, 5, 4, 3, 2, 1])]
      .sort((a, b) => b - a);
    let remaining = totalStacks;
    let gainedTotal = 0;
    let opens = 0;
    while (alive() && remaining > 0 && opens < (shopCfg.maxShopOpensPerCycle || 25)) {
      const denomination = options.find((n) => n <= remaining) || remaining;
      opens += 1;
      const gained = await buyStacksOnce(denomination);
      gainedTotal += Math.max(0, gained);
      if (gained <= 0) break; // cannot buy: caller checks balance / AFKs
      const gainedStacks = Math.floor(gained / stackSize());
      if (gainedStacks <= 0) break;
      remaining -= Math.min(denomination, gainedStacks);
      if (gainedStacks < denomination) break; // partial: re-check outside
      await sleep(shopCfg.guiStepDelayMs ?? 600);
    }
    return gainedTotal;
  }

  // One buying cycle. Does NOT check the balance first (owner
  // instruction): try to buy the full target (36 stacks, or as many
  // as fit); only if that fails, run /balance and buy as many stacks
  // as affordable, or report out-of-money so the loop enters the
  // 5-minute AFK balance-check loop (resume only above $60,000).
  // A purchase failing despite a balance above $60,000 is reported
  // as an ordinary failure so the loop backs off and retries instead
  // of AFKing forever.
  // Returns { gained, outOfMoney, balanceUnknown, balance, reason }.
  async function buyCycle() {
    assertInsideForWork();
    // Leftover rule (owner correction): if bone is still in the
    // inventory (e.g. a partly-full chest could not take all 36
    // stacks), NEVER buy more. The main loop must carry the
    // leftover chest-to-chest around the ring until the inventory
    // is completely empty; only then is buying allowed again.
    if (itemCount() > 0) {
      return {
        gained: 0,
        carryingLeftover: true,
        reason: `still carrying ${itemCount()} ${config.item.name}; deposit leftover before buying`,
      };
    }
    const price = config.item.estimatedPricePerItem || 0;
    const reserve = config.item.minimumBalanceReserve || 0;
    const size = stackSize();
    const startCount = itemCount();

    if (shopCfg.method === 'command' || shopCfg.flow === 'legacy-clicks') {
      // Legacy paths still need a balance to size the purchase.
      const balance = await checkBalance();
      if (balance === null) return { gained: 0, balanceUnknown: true, reason: 'balance unknown' };
      if (price > 0 && balance < price + reserve) {
        return { gained: 0, outOfMoney: true, reason: `balance $${balance} < $${price}` };
      }
      const purchase = await buyLegacyToTarget(balance);
      return { gained: purchase.gained, balance, reason: purchase.reason };
    }

    const fitStacks = Math.floor(freeItemSpace() / size);
    let desiredStacks = Math.min(shopCfg.targetStacks || 36, fitStacks);
    const cap = config.item.buyQuantityPerCycle;
    if (Number.isInteger(cap) && cap > 0) {
      desiredStacks = Math.min(desiredStacks, Math.floor(cap / size));
    }
    if (desiredStacks <= 0) {
      return { gained: 0, reason: 'inventory has no room for a full stack' };
    }

    log(`Buying ${config.item.name}: trying ${desiredStacks} stacks first (no balance check).`);
    let gained = await buyStacksCombined(desiredStacks);
    const desiredItems = desiredStacks * size;
    if (gained >= desiredItems) {
      log(`Shop: bought +${gained} ${config.item.name} (full target).`);
      return { gained, reason: 'target reached' };
    }

    // Buying failed or only partly worked: NOW check the balance.
    log(`Shop: got +${gained}/${desiredItems}; checking balance to see what is affordable.`);
    const balance = await checkBalance();
    if (balance === null) {
      return { gained, balanceUnknown: true, reason: 'balance could not be read after failed purchase' };
    }
    log(`Balance: $${balance}.`);
    if (price > 0 && balance < price + reserve) {
      return { gained, outOfMoney: true, reason: `balance $${balance} cannot afford one ${config.item.name} ($${price})` };
    }
    const affordableStacks = price > 0
      ? Math.floor(Math.max(0, balance - reserve) / (price * size))
      : desiredStacks;
    const remainingStacks = desiredStacks - Math.floor(gained / size);
    const toBuy = Math.min(affordableStacks, remainingStacks,
      Math.floor(freeItemSpace() / size));
    if (toBuy <= 0) {
      return {
        gained,
        outOfMoney: true,
        reason: `balance $${balance} cannot afford another stack ($${price * size})`,
      };
    }
    log(`Shop: buying ${toBuy} affordable stack(s) (balance $${balance}).`);
    const more = await buyStacksCombined(toBuy);
    gained += Math.max(0, more);
    if (more <= 0) {
      // Funds were there but the shop produced nothing: ordinary
      // failure (back off / retry), never the money-AFK loop.
      return {
        gained,
        balance,
        reason: `affordable-stack purchase also produced nothing (balance $${balance})`,
      };
    }
    log(`Shop: bought +${gained} ${config.item.name} total this cycle.`);
    return { gained, reason: 'bought affordable stacks' };
  }

  function chestHasSpace(container) {
    const itemId = bot.registry.itemsByName[config.item.name]?.id;
    const chestSlots = container.slots.slice(0, container.inventoryStart);
    return chestSlots.some((slot) => !slot || (slot.type === itemId && slot.count < 64));
  }

  // Deposit via shift-click (owner-confirmed method): in the open
  // chest window, shift-click each bone stack in the bot's inventory
  // so everything moves into the chest together. Falls back to
  // container.deposit if shift-clicking moves nothing.
  async function depositIntoChest(container) {
    const before = itemCount();
    if (before <= 0) return 0;
    const method = (config.chests || {}).depositMethod || 'shift-click';
    if (method === 'shift-click') {
      let guard = 0;
      while (itemCount() > 0 && alive() && guard < 40) {
        guard += 1;
        const invStart = container.inventoryStart ?? container.slots.length;
        const slot = container.slots.findIndex(
          (item, i) => i >= invStart && item && item.name === config.item.name);
        if (slot < 0) break;
        const countBeforeClick = itemCount();
        await bot.clickWindow(slot, 0, 1); // shift-left click
        await sleep((config.chests || {}).shiftClickDelayMs ?? 150);
        if (itemCount() >= countBeforeClick) {
          // Shift-click moved nothing (chest full or GUI refused):
          // stop; the caller checks chest space / moves to next chest.
          break;
        }
      }
      if (itemCount() < before) return before - itemCount();
      log('Deposit: shift-click moved nothing; falling back to container.deposit.');
    }
    const itemId = bot.registry.itemsByName[config.item.name]?.id;
    if (itemId === undefined) throw new Error(`Unknown item name: ${config.item.name}`);
    await container.deposit(itemId, null, itemCount());
    return before - itemCount();
  }

  // Open the chest at `pos` (looking straight at it; chests sit in
  // the floor of the walking area) and run fn(container).
  async function withChest(pos, fn) {
    await gotoInside(pos, config.chests.reachRange || 3);
    const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
    if (!block) throw new Error(`No block found at chest position ${JSON.stringify(pos)}`);
    bot.pathfinder.setGoal(null);
    bot.clearControlStates();
    await bot.lookAt(new Vec3(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5), true);
    await sleep(250);
    const container = await bot.openContainer(block);
    try {
      return await fn(container);
    } finally {
      try { container.close(); } catch { /* ignore */ }
    }
  }

  // Deposit in a RING: chests are filled serially in coordinate
  // order; a full chest moves to the next, wrapping from the last
  // back to the first. A PARTLY-full chest that cannot take all
  // 36 stacks leaves a leftover in the inventory: the bot carries
  // that leftover to the next chest, and so on chest-to-chest,
  // until the inventory is completely empty. It never buys while
  // leftover remains. Returns true when the inventory is empty,
  // false only when every chest in the ring is full (leftover is
  // then held while AFK; see handleAllChestsFull).
  async function depositAll() {
    const positions = config.chests.positions;
    if (!Array.isArray(positions) || positions.length === 0) return false;
    if (!(status.chestIndex >= 0 && status.chestIndex < positions.length)) {
      status.chestIndex = 0;
    }
    let fullInARow = 0;
    while (itemCount() > 0 && alive()) {
      assertInsideForWork();
      if (fullInARow >= positions.length) {
        log('All chests in the ring are full.');
        return false;
      }
      const index = status.chestIndex;
      const pos = positions[index];
      const moved = await withChest(pos, async (container) => {
        if (!chestHasSpace(container)) return -1; // full
        return depositIntoChest(container);
      });
      if (moved < 0) {
        log(`Chest #${index + 1} is full; moving to the next in the ring.`);
        fullInARow += 1;
        status.chestIndex = (index + 1) % positions.length;
        saveState({ chestIndex: status.chestIndex });
        continue;
      }
      if (moved > 0) {
        fullInARow = 0;
        const leftover = itemCount();
        log(`Deposited ${moved} ${config.item.name} into chest #${index + 1}; ${leftover} left in inventory.`);
        if (leftover > 0) {
          // Partial chest (owner correction, the common case): this
          // chest could not take everything, so carry the leftover
          // straight to the NEXT chest in the ring and keep going
          // chest-to-chest until the inventory is completely empty.
          // Buying is forbidden while any leftover remains (the
          // main loop deposits first, and buyCycle refuses too).
          status.chestIndex = (index + 1) % positions.length;
          saveState({ chestIndex: status.chestIndex });
          log(`Carrying ${leftover} leftover ${config.item.name} to chest #${status.chestIndex + 1}.`);
        }
        continue;
      }
      // No progress and chest reported space: brief pause, then treat
      // as full for this pass so the ring keeps moving, never spins.
      log(`Deposit into chest #${index + 1} made no progress; trying the next chest.`);
      await sleep(1000);
      fullInARow += 1;
      status.chestIndex = (index + 1) % positions.length;
      saveState({ chestIndex: status.chestIndex });
    }
    return itemCount() <= 0;
  }

  // Check (walking the ring) whether any chest has space. Used after
  // an all-full AFK wait, before buying more.
  async function anyChestHasSpace() {
    const positions = config.chests.positions;
    for (let i = 0; i < positions.length && alive(); i++) {
      assertInsideForWork();
      const index = (status.chestIndex + i) % positions.length;
      const hasSpace = await withChest(positions[index], async (container) =>
        chestHasSpace(container));
      if (hasSpace) {
        status.chestIndex = index;
        saveState({ chestIndex: index });
        log(`Chest #${index + 1} has space again; resuming the ring there.`);
        return true;
      }
    }
    return false;
  }

  // All chests full is not a stop condition: AFK at the home spot,
  // wait, then re-check the ring for freed space and resume.
  let allChestsFull = false;
  async function handleAllChestsFull() {
    allChestsFull = true;
    // AFK at the configured AFK spot, still HOLDING any leftover
    // bone. The main loop re-runs depositAll() before anything
    // else, so freed ring space gets the leftover first and buying
    // only resumes once the inventory is empty.
    await goAfk('all chests full', config.area.afkPosition);
    await waitAfk(config.money.recheckIntervalMs ?? 300000);
    if (alive()) log('Re-checking the chest ring for freed space.');
  }

  // ---- main loop (never breaks: errors back off and resume) ----
  async function mainLoop() {
    let consecutiveFailures = 0;
    let consecutiveErrors = 0;
    if (config.timing?.maxCycles > 0) {
      log('Note: timing.maxCycles is ignored - the work loop runs continuously by design.');
    }
    while (alive()) {
      try {
        // Gate: no buying, depositing, balance checks, or pathfinding
        // until a whitelisted TP (or a short walk-in) puts the bot
        // inside the farm area. TP acceptance stays active meanwhile.
        if (!(await ensureInsideFarmArea())) return;

        // Inventory must hold ONLY bone (strict; the compass is
        // lobby-only and is thrown away too if ever found here).
        await cleanInventory();

        // Deposit first if we are already carrying bone (ring order).
        if (itemCount() > 0) {
          await cleanInventory(); // strict bone-only check before depositing
          setStatus('working', 'depositing');
          if (!(await depositAll())) {
            await handleAllChestsFull();
            continue;
          }
          allChestsFull = false;
        } else if (allChestsFull) {
          // Was all-full: only buy again once a chest has space.
          setStatus('working', 'checking chests for space');
          if (!(await anyChestHasSpace())) {
            await handleAllChestsFull();
            continue;
          }
          allChestsFull = false;
        }

        // Buy WITHOUT checking the balance first: try the full
        // 36-stacks option; buyCycle() runs /balance only if buying
        // fails, then buys as many stacks as affordable or reports
        // out-of-money.
        await cleanInventory(); // strict bone-only check before buying
        setStatus('working', 'buying');
        const purchase = await buyCycle();

        if (purchase.gained > 0) {
          consecutiveFailures = 0;
          status.cyclesDone += 1;
          await cleanInventory(); // strict bone-only check before depositing
          setStatus('working', 'depositing');
          if (!(await depositAll())) {
            await handleAllChestsFull();
            continue;
          }
          allChestsFull = false;
        }

        if (purchase.carryingLeftover) {
          // Should not happen (deposit runs first), but if it does,
          // loop back to depositing the leftover ring-ward; never buy.
          log(`Not buying: ${purchase.reason}.`);
          continue;
        }
        if (purchase.outOfMoney || purchase.balanceUnknown) {
          // Immediately to the AFK coordinate; check /balance every
          // 5 minutes; resume only above $60,000. Never breaks.
          consecutiveFailures = 0;
          await afkForMoney(purchase.reason);
          continue;
        }
        if (purchase.gained <= 0) {
          consecutiveFailures += 1;
          log(`Purchase produced nothing (${purchase.reason}; failure ${consecutiveFailures}).`);
          if (consecutiveFailures >= (config.shop.maxConsecutiveFailures || 3)) {
            log('Too many failed purchases; pausing in AFK before retrying.');
            consecutiveFailures = 0;
            await goAfk('purchase failures');
            await waitAfk(60000); // shop-error pause, then retry buying
          } else {
            await sleep(Math.min(5000 * 2 ** (consecutiveFailures - 1), 60000));
          }
          continue;
        }

        consecutiveErrors = 0;
        await sleep(config.timing?.cycleDelayMs ?? 1000);
      } catch (err) {
        if (!alive()) return;
        // Never let an error break the loop: clean up, back off
        // (doubling, capped), then resume from the top, where
        // inventory, balance, and chest state are re-checked fresh
        // rather than assumed.
        try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); } catch { /* ignore */ }
        try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
        try { bot.clearControlStates(); } catch { /* ignore */ }
        if (err.code === 'OUTSIDE_FARM_AREA') {
          log('Work paused: bot is outside the farm area.');
          await sleep(2000);
        } else {
          consecutiveErrors += 1;
          const base = config.timing?.errorBackoffMs ?? 5000;
          const cap = config.timing?.maxErrorBackoffMs ?? 60000;
          const backoff = Math.min(base * 2 ** (consecutiveErrors - 1), cap);
          log(`Cycle error (${consecutiveErrors} in a row): ${err.message} Retrying in ${Math.round(backoff / 1000)}s.`);
          await sleep(backoff);
        }
      }
    }
  }

  // Watchdog: if the main loop ever exits while still connected and
  // not shutting down, restart it. The loop must never just stop.
  async function superviseMainLoop() {
    while (alive()) {
      try {
        await mainLoop();
      } catch (err) {
        log('Main loop crashed (watchdog will restart it):', err.message);
      }
      if (!alive()) return;
      log('Watchdog: main loop exited while still connected; restarting it in 5s.');
      await sleep(5000);
    }
  }

  // Limitation-area monitor: if the bot is ever far outside the farm
  // box (path strayed, knockback, portal), stop all movement at once.
  // Work stays paused until re-entering Survival spawns it at the
  // farm (last location persists) or a whitelisted TP brings it back;
  // it never walks or acts outside the area.
  const areaMonitor = setInterval(() => {
    if (!alive() || !auth.done) return;
    const pos = botPosition();
    if (!pos || insideFarmArea() || nearFarmArea()) return;
    try { bot.pathfinder.setGoal(null); } catch { /* ignore */ }
    try { bot.clearControlStates(); } catch { /* ignore */ }
  }, 1000);

  await ended;
  clearInterval(areaMonitor);
  status.connected = false;
  sessionId += 1; // stop this session's loop
  return bot;
}

// ------------------------------------------------------------------- main --
async function main() {
  startHealthServer();

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    setStatus('config-error', err.message);
    log('Config error:', err.message);
    log('Health server stays up; fix the config and restart/redeploy.');
    return;
  }

  const errors = validateConfig(config);
  if (errors.length > 0) {
    setStatus('config-error', errors[0]);
    log('Refusing to connect - config is not ready:');
    for (const e of errors) log(' -', e);
    log('Check config.json (shipped filled-in) and the MC_SERVER_PASSWORD env var. See README.md.');
    log('Health server stays up so the service does not crash-loop.');
    return;
  }

  const reconnect = config.reconnect || {};
  // Fixed delay (default 5 minutes): the server restarts sometimes, so
  // after any disconnect/kick/restart the bot waits this long and tries
  // again, re-running register/login on the new connection.
  const delay = reconnect.fixedDelayMs ?? 300000;
  let attempt = 0;

  while (!shuttingDown) {
    try {
      await runBot(config);
    } catch (err) {
      log('Connection error:', err.message);
    }
    if (shuttingDown || reconnect.enabled === false) break;
    attempt += 1;
    if (reconnect.maxAttempts > 0 && attempt > reconnect.maxAttempts) {
      log('Max reconnect attempts reached; stopping.');
      break;
    }
    setStatus('reconnecting', `attempt ${attempt}`);
    log(`Disconnected. Reconnecting in ${Math.round(delay / 1000)}s (attempt ${attempt}).`);
    await sleep(delay);
  }
  setStatus('stopped');
}

process.on('unhandledRejection', (err) => {
  log('Unhandled rejection (loop continues):', err && err.message ? err.message : String(err));
});
process.on('uncaughtException', (err) => {
  // Truly unexpected: log and exit so the host (Render) restarts the
  // process and the reconnect loop resumes cleanly.
  log('Uncaught exception; exiting for a clean restart:', err && err.message ? err.message : String(err));
  setTimeout(() => process.exit(1), 500);
});
process.on('SIGINT', () => { shuttingDown = true; sessionId += 1; log('Shutting down...'); setTimeout(() => process.exit(0), 500); });
process.on('SIGTERM', () => { shuttingDown = true; sessionId += 1; log('Shutting down...'); setTimeout(() => process.exit(0), 500); });

main().catch((err) => {
  setStatus('config-error', err.message);
  log('Fatal:', err.message);
});
