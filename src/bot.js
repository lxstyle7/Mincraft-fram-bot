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
    //   "AUTH Â» Login using /login <password>. You have 3 attempts"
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
  ... (70 KB left)
