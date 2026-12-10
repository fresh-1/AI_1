// Minecraft AI bot: joins your server and plays by itself using its brain.
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const collectBlock = require('mineflayer-collectblock').plugin
const pvp = require('mineflayer-pvp').plugin
const Vec3 = require('vec3')
const { createSkills } = require('./skills')
const { createBrain } = require('./brain')
const { createHouseBuilder } = require('./house')
const { createBase } = require('./base')
const { startDashboard } = require('./dashboard')
const { createVillage } = require('./village')
const { createMemory } = require('./memory')
const { createBlackBox } = require('./blackbox')
// In a console window: easier-to-read coloured lines with icons (log files keep the plain lines).
require('./pretty').installPrettyConsole()
const config = { ...require('../config.json') }
// Optional overrides for testing, e.g. BOT_PORT=25566 npm start
if (process.env.BOT_PORT) config.port = Number(process.env.BOT_PORT)
if (process.env.BOT_VERSION) config.version = process.env.BOT_VERSION

const bot = mineflayer.createBot({
  host: config.host,
  port: config.port,
  username: config.botName,
  version: config.version,
  auth: 'offline' // works because the server has online-mode=false
})

bot.loadPlugin(pathfinder)
bot.loadPlugin(collectBlock)
bot.loadPlugin(pvp)

let brain = null
// Memory watch: it once ran out of memory (4 GB) in two minutes. Say what it was doing if it starts to climb.
let memoryWarned = 0
setInterval(() => {
  const mb = Math.round(process.memoryUsage().heapUsed / 1048576)
  if (process.env.BOT_DEBUG && mb > 400 && Date.now() - memoryWarned > 10000) { memoryWarned = Date.now(); console.log(`[debug] memory ${mb} MB during "${brain ? brain.status() : '?'}"`) }
  if (mb > 1500 && Date.now() - memoryWarned > 60000) {
    memoryWarned = Date.now()
    console.log(`[bot] Using a lot of memory (${mb} MB) during "${brain ? brain.status() : '?'}"`)
  }
}, 5000).unref()
let village = null
let memory = null
let blackBox = null

bot.once('spawn', () => {
  // Keep a hair's breadth (0.01 block) between the bot and walls. With the exact player width,
  // Paper treats the bot as touching/inside the block it walks against and keeps teleporting
  // it back, so the bot gets stuck next to every tree and hill.
  // If the server puts the bot closer than that to a wall (on spawn or after a correction), step it
  // a tiny bit away first: the physics engine ignores a wall the bot already overlaps and would walk
  // straight into it.
  const WIDE = 0.31
  bot.physics.playerHalfWidth = WIDE
  bot.on('physicsTick', () => {
    const pos = bot.entity.position
    if (!overlapsBlock(pos, WIDE)) return
    for (const d of [0.012, 0.02, 0.035]) {
      for (const [dx, dz] of [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [d, -d], [-d, d], [-d, -d]]) {
        const moved = pos.offset(dx, 0, dz)
        if (!overlapsBlock(moved, WIDE)) {
          bot.entity.position = moved
          return
        }
      }
    }
  })

  // Keep its head above water: whenever its head is under water, hold "jump" (= swim up), also while
  // it's digging or the path-finder is busy. Otherwise it sank while mining and drowned.
  // (Runs after the path-finder's own tick, so the path-finder can't switch it off.)
  let floating = false
  bot.on('physicsTick', () => {
    const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
    const headUnder = !!head && (head.name === 'water' || head.name === 'bubble_column')
    if (bot.entity.isInWater && headUnder) {
      bot.setControlState('jump', true)
      floating = true
    } else if (floating) {
      bot.setControlState('jump', false)
      floating = false
    }
  })

  const moves = makeMovements()
  bot.pathfinder.setMovements(moves)
  // A gentler copy for short walks: digging costs 10x, so it walks around things instead of
  // tunnelling through them. Shares the house protection (exclusion areas) with `moves`.
  mainMoves = moves
  gentleMoves = makeMovements()
  gentleMoves.digCost = 10
  gentleMoves.exclusionAreasBreak = moves.exclusionAreasBreak
  gentleMoves.exclusionAreasPlace = moves.exclusionAreasPlace
  gentleMoves.exclusionAreasStep = moves.exclusionAreasStep
  startDoorHelper()
  // collectblock swaps in its own default movements (1x1 towers on, no water penalty) on every
  // gathering trip, which undid the settings above. That is why the bot kept trying to pillar up
  // (the server refuses a block placed where the bot still stands: "block is still air") and
  // walked into deep water. Make it use ours.
  bot.collectBlock.movements = moves
  bot.pvp.movements = moves // mineflayer-pvp does the same thing whenever the bot fights or hunts
  // mineflayer-pvp listens to the old 'physicTick' event, which Mineflayer says it may remove.
  // Drive it from 'physicsTick' instead (Mindcraft patches the same thing). Done here, after the plugins are loaded.
  if (bot.listenerCount('physicTick') > 0) {
    bot.removeAllListeners('physicTick')
    bot.on('physicsTick', () => bot.pvp.update())
  }
  addTimeouts()
  // The path-finder thinks for up to 40 ms of every 50 ms tick by default, which made the bot stutter
  // (on top of everything else it does). 20 ms keeps its movement smooth; long walks are split into short legs.
  bot.pathfinder.tickTimeout = 20
  useRightTool()
  edgeGuard()
  suffocationGuard()

  const skills = createSkills(bot)
  village = createVillage(bot, skills)
  skills.setVillage(village)
  // Never dig through village houses, paths or fields on the way somewhere (shared with gentleMoves).
  moves.exclusionAreasBreak.push((block) => skills.isVillageBuilt(block) ? 100 : 0)
  // Keep off the rim of a drop it died falling into (see learn.js fallEdge).
  // (Drops it only saw cost less than ones it died in: 100 on hundreds of rim blocks made paths to nearby
  // trees take too long to work out.)
  // Deep down (below y 52) costs more on paths unless the job is down there (mining, its base, its things):
  // with no pickaxe it walked into the big cave by the house looking for wood and food, and skeletons
  // there killed it again and again (black box: y 17-27, "gather wood", "find food").
  const DEEP_JOBS = /mine|iron|coal|diamond|stone|base|come up|go up|get my things|rest underground|cave/
  moves.exclusionAreasStep.push((block) => {
    if (!block || block.position.y >= 52 || bot.entity.position.y < 40) return 0
    return DEEP_JOBS.test(bot.currentGoal || '') ? 0 : 30
  })
  // Only the rim costs more on paths (not the floor of a drop): with the floor too, getting home from inside
  // the ravine made the path-finder search so far that the bot ran out of memory in 90 s.
  moves.exclusionAreasStep.push((block) => {
    if (!block) return 0
    if (bot.diedFallingNear && bot.diedFallingNear(block.position)) return 100
    return bot.drops && bot.drops.nearRim(block.position) && !bot.drops.inPit(bot.entity.position) ? 15 : 0
  })
  // Deep water (head under water too) costs a lot extra: it used to walk along lake beds, run out of air,
  // swim up and walk straight back in. Shallow water is fine.
  moves.exclusionAreasStep.push((block) => {
    if (!block || !block.name || !block.name.includes('water')) return 0
    if (skills.isPushyWater(block.position)) return 200 // water that pushed it lately: go round (Faze)
    return (bot.blockAt(block.position.offset(0, 1, 0))?.name || '').includes('water') ? 60 : 0
  })
  const house = createHouseBuilder(bot, skills, village)
  blackBox = createBlackBox(bot, { house })
  const base = createBase(bot, skills)
  brain = createBrain(bot, skills, house, village, base)
  memory = createMemory(bot, skills, village)
  brain.setMemory(memory)
  if (config.dashboard !== false) {
    const viewerPort = startViewer()
    startDashboard(bot, {
      port: config.dashboardPort || 3000,
      brain,
      house,
      village,
      memory,
      skills,
      viewerPort,
      runCommand: (cmd, who) => commands[cmd](who)
    })
  }

  console.log(`[bot] Joined ${config.host}:${config.port} as ${bot.username}`)
  bot.chat(`Hi! I'm ${bot.username}. I'll play on my own. Say "help" for commands.`)
  if (config.autoPlay !== false) setTimeout(() => brain.start(), 3000)
})

// 3D view of what the bot sees, in the browser (prismarine-viewer, optional: `npm install prismarine-viewer`).
// Turn it off with "viewer": false in config.json.
function startViewer () {
  if (config.viewer === false) return null
  let viewer
  let supported
  // prismarine-viewer also loads its headless (video) renderer, which needs the native 'canvas' package.
  // The browser view doesn't use it on our side, so hand it an empty stand-in while loading.
  const Module = require('module')
  const load = Module._load
  Module._load = function (request, ...rest) {
    if (request === 'canvas') return { createCanvas: () => { throw new Error('canvas is not installed') } }
    return load.call(this, request, ...rest)
  }
  try {
    const pv = require('prismarine-viewer')
    viewer = pv.mineflayer
    supported = pv.supportedVersions
  } catch (err) {
    const notInstalled = err.code === 'MODULE_NOT_FOUND' && err.message.includes("'prismarine-viewer'")
    const why = notInstalled ? 'prismarine-viewer is not installed' : err.message.split('\n')[0]
    console.log(`[bot] 3D view is off (${why})`)
    return null
  } finally {
    Module._load = load
  }
  // The browser page only draws Minecraft versions it ships textures for (1.21.4 at most in 1.33.0);
  // on newer versions it stays blank ("null is not supported").
  const major = (v) => String(v).split('.').slice(0, 2).join('.')
  if (supported && !supported.some((v) => major(v) === major(bot.version))) {
    console.log(`[bot] 3D view is off: it doesn't support Minecraft ${bot.version} yet (newest: ${supported[supported.length - 1]})`)
    return null
  }
  const port = config.viewerPort || 3007
  // It listens on every network address; keep it on this PC only, like the dashboard.
  const http = require('http')
  const listen = http.Server.prototype.listen
  http.Server.prototype.listen = function (p, ...rest) {
    return typeof p === 'number' && typeof rest[0] === 'function' ? listen.call(this, p, '127.0.0.1', ...rest) : listen.call(this, p, ...rest)
  }
  try {
    viewer(bot, { port, firstPerson: config.viewerFirstPerson !== false, viewDistance: 4 })
    console.log(`[bot] 3D view at http://localhost:${port}`)
    return port
  } catch (err) {
    console.log(`[bot] 3D view could not start: ${err.message}`)
    return null
  } finally {
    http.Server.prototype.listen = listen
  }
}

// Would a bot of half-width `w` standing at `p` overlap any solid block?
function overlapsBlock (p, w) {
  const minX = p.x - w; const maxX = p.x + w; const minZ = p.z - w; const maxZ = p.z + w
  const minY = p.y + 0.001; const maxY = p.y + 1.8
  for (let x = Math.floor(minX); x <= Math.floor(maxX); x++) {
    for (let y = Math.floor(minY); y <= Math.floor(maxY); y++) {
      for (let z = Math.floor(minZ); z <= Math.floor(maxZ); z++) {
        const block = bot.blockAt(new Vec3(x, y, z))
        if (!block) continue
        for (const s of block.shapes) {
          if (x + s[0] < maxX && x + s[3] > minX && y + s[1] < maxY && y + s[4] > minY &&
            z + s[2] < maxZ && z + s[5] > minZ) return true
        }
      }
    }
  }
  return false
}

// Our path-finder settings (also used by collectblock and pvp, see above).
let mainMoves = null
let gentleMoves = null
// For when there's no path otherwise: the normal settings plus building with dirt and stone (bridges and
// steps). Not the normal settings because placing blocks here sometimes gets refused by the server.
let builderCache = null
// Just getting somewhere: no building a path for these (it can go another way, or another time).
const TRAVEL_GOALS = ['look for a village', 'go to the village', 'go back to the house', 'relaxing at home', 'pick up items', 'get unstuck']
const BUILD_BLOCKS = ['dirt', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'netherrack']
function builderMoves () {
  if (!bot.inventory.items().some((i) => BUILD_BLOCKS.includes(i.name))) return null
  if (!builderCache) {
    builderCache = makeMovements()
    builderCache.scafoldingBlocks = BUILD_BLOCKS.map((n) => bot.registry.itemsByName[n]?.id).filter((id) => id !== undefined)
    // Same no-go rules as the normal settings: without them the "place and break blocks" retry dug
    // through its own house (it broke acacia stairs it had just put on).
    if (mainMoves) {
      builderCache.exclusionAreasBreak = mainMoves.exclusionAreasBreak
      builderCache.exclusionAreasPlace = mainMoves.exclusionAreasPlace
      builderCache.exclusionAreasStep = mainMoves.exclusionAreasStep
    }
  }
  return builderCache
}
function makeMovements () {
  const m = new Movements(bot)
  m.canDig = true
  // Jump-and-place towers fail on Paper (the server still has the bot where the block goes),
  // so the bot got stuck under tall trees retrying them. Reach logs by walking/digging instead.
  m.allow1by1towers = false
  // No running jumps over gaps: on a laggy server a jump that falls short ends in a fall (it died that way).
  m.allowParkour = false
  m.maxDropDown = 3 // a 4-block drop already hurts
  // No jumping down any height into water (the path-finder's default): running from a creeper it jumped 33
  // blocks into the ravine by the village, landed in its water, and was stuck in the caves without a pickaxe.
  m.infiniteLiquidDropdownDistance = false
  m.liquidCost = 50 // stay out of water: swimming makes the server keep pulling the bot back
  // No scaffolding: the path-finder sometimes plans a block where the bot is already standing,
  // the server refuses it ("block is still air") and the bot retried it hundreds of times.
  // Without blocks to place, it walks around or digs through instead.
  m.scafoldingBlocks = []
  // Never dig through windows or doors (its own house's windows are glass panes).
  for (const b of bot.registry.blocksArray) {
    if (b.name.endsWith('glass') || b.name.endsWith('glass_pane') || isWoodDoor(b.name) || b.name === 'iron_door') m.blocksCantBreak.add(b.id)
  }
  // Wooden doors count as passable: the door helper below opens them when the bot walks into one.
  // (The path-finder's own door opening is off by default, it "causes issues".)
  const getBlock = m.getBlock.bind(m)
  m.getBlock = (pos, dx, dy, dz) => {
    const b = getBlock(pos, dx, dy, dz)
    if (b && b.name && isWoodDoor(b.name)) { b.safe = true; b.physical = false }
    return b
  }
  return m
}
const isWoodDoor = (name) => (name.endsWith('_door') || name.endsWith('_fence_gate')) && !name.startsWith('iron')

// Doors (adapted from Mindcraft's startDoorInterval, MIT licence): when the bot is walking but hasn't
// moved for a moment, open a closed wooden door or gate it is standing against. Close the doors it
// opened once it has walked through (so monsters stay out of the house).
function startDoorHelper () {
  let last = bot.entity.position.clone()
  let stillSince = Date.now()
  const opened = new Map() // "x,y,z" -> position
  const isOpenDoor = (b) => b && isWoodDoor(b.name) && b.getProperties().open === true
  setInterval(() => {
    if (!bot.entity) return
    const pos = bot.entity.position
    for (const [k, p] of opened) {
      const d = pos.distanceTo(p.offset(0.5, 0.5, 0.5))
      if (d > 6) { opened.delete(k); continue }
      if (d > 2.5 && d < 4.5) {
        const door = bot.blockAt(p)
        if (isOpenDoor(door)) bot.activateBlock(door).catch(() => {})
        opened.delete(k)
      }
    }
    if (pos.distanceTo(last) > 0.1 || !bot.pathfinder.isMoving()) {
      last = pos.clone()
      stillSince = Date.now()
      return
    }
    if (Date.now() - stillSince < 600) return
    stillSince = Date.now()
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [0, 1]) {
        const b = bot.blockAt(pos.offset(dx, dy, dz))
        if (b && isWoodDoor(b.name) && !isOpenDoor(b)) {
          // A door is two blocks high: remember the bottom half.
          const bottom = b.getProperties().half === 'upper' ? b.position.offset(0, -1, 0) : b.position
          console.log(`[bot] Opening the ${b.name.replace(/_/g, ' ')}`)
          bot.activateBlock(b).catch(() => {})
          opened.set(`${bottom.x},${bottom.y},${bottom.z}`, bottom)
          return
        }
      }
    }
  }, 200)
}

// Where a goal is, if it is a fixed spot (GoalNear, GoalBlock, GoalNearXZ, GoalPlaceBlock...).
function goalSpot (goal) {
  if (!goal || goal.entity || goal.goal || goal.goals) return null // following an entity, inverted or combined goals
  if (goal.pos) return goal.pos
  if (typeof goal.x === 'number' && typeof goal.z === 'number') return { x: goal.x, y: goal.y ?? bot.entity.position.y, z: goal.z }
  return null
}

// Short walks try a path without (much) digging first, and only dig through when there's no other way
// (adapted from Mindcraft's goToGoal, MIT licence). The trial runs for at most 40 ms (longer stalls the bot).
// It uses getPathFromTo, which, unlike getPathTo, doesn't disturb a path the bot is already following.
const DEBUG = !!process.env.BOT_DEBUG
function useGentlePath (goal) {
  const spot = goalSpot(goal)
  const current = bot.pathfinder.movements
  if (!spot || !gentleMoves || current !== mainMoves) return () => {} // only instead of our normal settings
  const dist = Math.hypot(spot.x - bot.entity.position.x, spot.z - bot.entity.position.z)
  if (dist > 40) return () => {}
  let result = null
  try {
    result = bot.pathfinder.getPathFromTo(gentleMoves, bot.entity.position, goal, { timeout: 40 }).next().value.result
  } catch (err) { return () => {} }
  if (!result || result.status !== 'success') return () => {}
  if (DEBUG) console.log(`[debug] walking without digging (${Math.round(dist)} blocks, ${result.path.length} steps)`)
  bot.pathfinder.setMovements(gentleMoves)
  return () => { if (bot.pathfinder.movements === gentleMoves) bot.pathfinder.setMovements(current) }
}

// Never let one walk or one gathering trip hang forever (e.g. stuck in water or on a ledge).
// When time runs out the bot gives up on that trip and the brain picks what to do next.
const WALK_TIMEOUT_MS = 45000
const COLLECT_TIMEOUT_MS = 90000
// ---------- the right tool for every block ----------
// It sometimes dug with the wrong thing: dirt with its sword (that wears the sword out twice as fast),
// a shelter with the sword it had just drawn, or whatever came first in its bag (the path-finder picks
// the first item when several are equally fast). Now every dig first takes the best item for that block:
// the fastest one that makes the block drop; when a tool isn't faster than a bare hand, no tool at all
// (so pickaxes and swords don't wear out on dirt); and of equally good tools, the cheaper one.
const TOOL_TIER = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite']
const TOOL_SPARE_USES = 3 // a tool with this few uses left is put away, not used until it breaks
const wears = (item) => !!item && !!(item.maxDurability || bot.registry.itemsByName[item.name]?.maxDurability)
function bestToolFor (block) {
  const time = (item) => block.digTime(item ? item.type : null, false, false, false, [], bot.entity.effects)
  const canHarvest = (item) => !block.harvestTools || block.canHarvest(item ? item.type : null)
  const handTime = time(null)
  let best = null // null = bare hand (or anything that isn't a tool)
  let bestTime = canHarvest(null) ? handTime : Infinity
  for (const item of bot.inventory.items()) {
    if (!wears(item) || !canHarvest(item)) continue
    if (item.name.endsWith('_sword') && block.name !== 'cobweb') continue // swords lose 2 durability per block: keep them for fighting
    const left = (item.maxDurability || bot.registry.itemsByName[item.name].maxDurability) - (item.durabilityUsed || 0)
    // About to break: never use it (Faze: tools mustn't break). The brain makes a new one first.
    if (left <= TOOL_SPARE_USES) continue
    const t = time(item)
    const tier = (i) => TOOL_TIER.indexOf(i.name.split('_')[0])
    if (t < bestTime || (t === bestTime && best && tier(item) < tier(best))) { best = item; bestTime = t }
  }
  return best
}
// Hold `best` (or, for a bare hand, something that doesn't wear out).
async function holdForDigging (best) {
  const held = bot.heldItem
  if (best) {
    if (!held || held.type !== best.type) await bot.equip(best, 'hand')
    return
  }
  if (!held) return
  // An empty hand: switch to an empty hotbar slot if there is one (it used to hold whatever wasn't a tool,
  // e.g. food or a crafting table, which looked wrong), else put the tool away, else hold a plain block.
  const emptyHotbar = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((i) => !bot.inventory.slots[36 + i])
  if (emptyHotbar !== undefined) { bot.setQuickBarSlot(emptyHotbar); return }
  if (bot.inventory.emptySlotCount() > 0) { await bot.unequip('hand'); return }
  if (!wears(held)) return
  const plain = bot.inventory.items().find((i) => !wears(i) && i.slot >= 36) || bot.inventory.items().find((i) => !wears(i))
  if (plain) await bot.equip(plain, 'hand')
}
// How far it would fall if it dug out this block, when the block is the one under its feet (0 if not).
// Water at the bottom breaks the fall; lava or unloaded chunks count as deadly (99).
function dropUnder (block) {
  const me = bot.entity.position
  const p = block.position
  if (p.y !== Math.floor(me.y) - 1 || Math.abs(me.x - (p.x + 0.5)) >= 0.8 || Math.abs(me.z - (p.z + 0.5)) >= 0.8) return 0
  return dropBelow(p)
}
// Empty blocks under this spot before something to land on (water counts, lava is 99).
function dropBelow (p) {
  for (let d = 1; d <= 40; d++) {
    const b = bot.blockAt(p.offset(0, -d, 0))
    if (!b || b.name === 'lava') return 99
    if (b.name === 'water' || b.boundingBox === 'block') return d - 1
  }
  return 99
}
// Gravel or sand that falls onto its head suffocates it (it died that way digging a staircase up under a
// gravel pocket): whenever a block fills its head space, dig it out at once, again and again as more falls.
let unburying = false
function suffocationGuard () {
  setInterval(async () => {
    if (unburying || !bot.entity || bot.health <= 0) return
    const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
    const feet = bot.blockAt(bot.entity.position.offset(0, 0.2, 0))
    const stuck = [head, feet].find((b) => b && b.boundingBox === 'block' && b.diggable &&
      /gravel|sand|concrete_powder/.test(b.name))
    if (!stuck) return
    unburying = true
    try {
      console.log(`[bot] ${stuck.name} fell on me, digging it out`)
      // Stop the path-finder too: its own digging and this one cancelled each other ("Digging aborted" 8
      // times in 2 s) and it suffocated under gravel with its head free to dig.
      bot.pathfinder.setGoal(null)
      bot.stopDigging()
      for (let i = 0; i < 12; i++) {
        const h = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
        const f = bot.blockAt(bot.entity.position.offset(0, 0.2, 0))
        const b = [h, f].find((x) => x && x.boundingBox === 'block' && x.diggable && /gravel|sand|concrete_powder/.test(x.name))
        if (!b) break
        bot.pathfinder.setGoal(null)
        await bot.dig(b, true).catch(() => {})
      }
    } catch (err) { /* try again next time */ } finally { unburying = false }
  }, 300)
}
// When something steers the bot by hand (running from a creeper, climbing out, swimming to shore) there's
// no path-finder checking the ground ahead: it could sprint straight off a cliff or into lava. Stop at
// the edge of a drop of more than 3 blocks. (The path-finder plans its own drops and is left alone.)
let edgeLogged = 0
function edgeGuard () {
  bot.on('physicsTick', () => {
    if (!bot.entity || !bot.controlState.forward || bot.entity.isInWater || bot.pathfinder.isMoving()) return
    const me = bot.entity.position
    const yaw = bot.entity.yaw
    for (const r of [0.6, 1.2]) {
      const p = me.offset(-Math.sin(yaw) * r, 0, -Math.cos(yaw) * r).floored()
      const feet = bot.blockAt(p)
      if (!feet || feet.boundingBox === 'block') return // a wall ahead, not a drop
      const drop = feet.name === 'lava' ? 99 : dropBelow(p)
      if (drop > 3) {
        bot.setControlState('forward', false)
        bot.setControlState('sprint', false)
        if (Date.now() - edgeLogged > 3000) {
          edgeLogged = Date.now()
          console.log(`[bot] Stopped at the edge: ${drop >= 99 ? 'lava or a deep drop' : drop + ' blocks down'} ahead`)
        }
        return
      }
    }
  })
}
function useRightTool () {
  const dig = bot.dig.bind(bot)
  bot.dig = async (block, ...rest) => {
    if (block && block.position) {
      // Never dig out the block it is standing on when there's a long drop (or lava) under it: it once
      // fell 30 blocks into a cave that way and died, and fell off a tree top while chopping.
      const drop = dropUnder(block)
      if (drop > 4) throw new Error(`digging the ${block.name} under me would drop me ${drop >= 99 ? 'into danger' : drop + ' blocks'}`)
      const before = bot.heldItem ? bot.heldItem.name : 'hand'
      // A block that needs a pickaxe, and the only one it has is worn (put away at 3 uses left): when the
      // climb out took that worn pickaxe on purpose, keep it (down to 1 use left, so it never breaks) instead
      // of swapping to a bare hand (Faze: "why it using hand???": punching stone, nothing drops).
      const best = bestToolFor(block)
      const held = bot.heldItem
      const keepWorn = !best && block.harvestTools && held && block.harvestTools[held.type] &&
        ((held.maxDurability || bot.registry.itemsByName[held.name]?.maxDurability || 0) - (held.durabilityUsed || 0)) >= 2
      try { if (!keepWorn) await holdForDigging(best) } catch (err) { /* dig with what it holds */ }
      const now = bot.heldItem ? bot.heldItem.name : 'hand'
      if (DEBUG && now !== before) console.log(`[debug] digging ${block.name} with ${now} (was holding ${before})`)
    }
    return dig(block, ...rest)
  }
  // The path-finder asks this before digging its way through; collectblock uses mineflayer-tool,
  // and both end in bot.dig above, which has the last word.
  // (The path-finder can ask about a block in a chunk that just unloaded: null. It crashed the bot once.)
  bot.pathfinder.bestHarvestTool = (block) => (block ? bestToolFor(block) : null)
}

function addTimeouts () {
  const goto = bot.pathfinder.goto.bind(bot.pathfinder)
  bot.pathfinder.goto = async (goal, ms = WALK_TIMEOUT_MS) => {
    const restore = useGentlePath(goal)
    const started = Date.now()
    // The path-finder's goto counts an empty path as arriving: with no way at all (in water, boxed in) it
    // "got there" at once without moving. Seen: "cant click the bed" every night, 10 blocks from the bed.
    const arrived = async (p) => {
      const r = await p
      const at = bot.entity.position.floored()
      if (goal && typeof goal.isEnd === 'function' && !goal.isEnd(at) && !goal.isEnd(bot.entity.position)) {
        const e = new Error('No path to the goal! (the path-finder found an empty path)')
        e.name = 'NoPath'
        throw e
      }
      return r
    }
    try {
      return await withTimeout(arrived(goto(goal)), ms, 'walking', () => bot.pathfinder.setGoal(null))
    } catch (err) {
      // No way there with the normal settings (Faze: "if it fails to find the path but there's still a way
      // by placing blocks or breaking blocks, let the AI do it"): plan once more, this time also building
      // with the dirt and stone it carries, and thinking longer.
      // Only for jobs that matter (Faze: "if the path is just for travelling, don't care about it; but if it's
      // the way to build the house or cut wood, something important, then build"): never while just
      // travelling or exploring, where it can simply go another way.
      const left = ms - (Date.now() - started)
      if (!/no ?path|decide path|path was stopped/i.test(err.message) || left < 5000 || !builderMoves() ||
        bot.pathfinder.movements !== mainMoves || bot.travelling || bot.noBuilderRetry || TRAVEL_GOALS.includes(bot.currentGoal)) throw err
      console.log(`[bot] No path that way: planning again for "${bot.currentGoal}", placing and breaking blocks where needed`)
      const think = bot.pathfinder.thinkTimeout
      bot.pathfinder.thinkTimeout = 10000
      bot.pathfinder.setMovements(builderMoves())
      // Remember every block it puts down on the way, to take them away again afterwards (Faze: "if the
      // blocks the AI placed look bad, break them once it isn't using them").
      const place = bot.placeBlock
      bot.placeBlock = async (ref, face, ...rest) => {
        const r = await place.call(bot, ref, face, ...rest)
        if (!bot.scaffoldBlocks) bot.scaffoldBlocks = []
        bot.scaffoldBlocks.push(ref.position.plus(face))
        return r
      }
      try {
        return await withTimeout(arrived(goto(goal)), left, 'walking', () => bot.pathfinder.setGoal(null))
      } finally {
        bot.placeBlock = place
        bot.pathfinder.thinkTimeout = think
        if (bot.pathfinder.movements !== mainMoves) bot.pathfinder.setMovements(mainMoves)
      }
    } finally {
      restore()
    }
  }
  const collect = bot.collectBlock.collect.bind(bot.collectBlock)
  // A gathering trip that hangs (e.g. waiting forever to pick up an item it can't reach) keeps its target
  // list. Every later trip then first waits for that old one to finish, which never happens: in the new
  // world it stood still and "Gave up gathering after 90s" on stone, wood and the furnace, one after
  // another. Clearing the list and saying it's finished lets the next trip start.
  // mineflayer-tool: with no item that can harvest the block (stone and no pickaxe) and no chests listed,
  // equipForBlock calls itself again forever without ever waiting: the bot froze and ran out of memory
  // (4 GB) within a minute, every time it started next to stone with no pickaxe. Stop it with an error.
  if (bot.tool && !bot.tool.equipForBlockGuarded) {
    const equip = bot.tool.equipForBlock.bind(bot.tool)
    bot.tool.equipForBlock = async (block, options = {}, cb) => {
      if (options.requireHarvest && !(bot.tool.chestLocations || []).length) {
        const items = bot.inventory.items().map((i) => i.type)
        if (bot.inventory.emptySlotCount() >= 1) items.push(null)
        if (!items.some((t) => block.canHarvest(t))) {
          const err = new Error(`I have no tool that can mine ${block.name}`)
          if (cb) cb(err)
          throw err
        }
      }
      return equip(block, options, cb)
    }
    bot.tool.equipForBlockGuarded = true
  }
  const resetCollect = () => {
    bot.collectBlock.targets.clear()
    bot.emit('collectBlock_finished')
  }
  bot.collectBlock.collect = (target, options, cb) => {
    if (!bot.collectBlock.targets.empty) resetCollect()
    return withTimeout(collect(target, options, cb), COLLECT_TIMEOUT_MS,
      'gathering', () => { bot.pathfinder.setGoal(null); bot.stopDigging(); resetCollect() })
  }
}

function withTimeout (promise, ms, what, onTimeout) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      console.log(`[bot] Gave up ${what} after ${ms / 1000}s (stuck?)`)
      onTimeout()
      reject(new Error(`${what} took too long`))
    }, ms)
  })
  promise.catch(() => {}) // the original rejects too once cancelled; ignore that copy
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

bot.on('death', () => {
  const p = bot.entity.position
  console.log(`[bot] I died at ${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}! Respawning and carrying on...`)
})

function findPlayer (name) {
  const player = bot.players[name]
  return player && player.entity ? player.entity : null
}

function pauseBrain () {
  if (brain && brain.isRunning()) brain.stop()
}

const commands = {
  help: () => bot.chat('Commands: play, stop, status, plan, places, learned, inventory, come, follow, where, village (stand in the village I should live in), blackbox (save what just happened)'),
  blackbox: () => {
    const f = blackBox && blackBox.save('asked in chat')
    bot.chat(f ? 'Saved what happened in the last minute (blackbox folder).' : 'Could not save the black box.')
  },
  learned: () => {
    const l = brain.learned().lessons
    bot.chat(l.length ? ('What I learned: ' + l.slice(-4).join(' | ')).slice(0, 250) : "I haven't learned anything yet.")
    const ex = Object.entries(brain.learned().experiments || {}).map(([n, e]) => `${n}: ${e.best || 'still testing'}`)
    if (ex.length) bot.chat(('Experiments: ' + ex.join(' | ')).slice(0, 250))
  },
  play: () => {
    brain.start()
    bot.chat('Playing on my own!')
  },
  stop: () => {
    pauseBrain()
    bot.pathfinder.setGoal(null)
    bot.chat('Stopped. Say "play" to let me play again.')
  },
  status: () => {
    bot.chat(`Goal: ${brain.status()} | Health ${Math.round(bot.health)}/20 | Food ${bot.food}/20`)
  },
  inventory: () => {
    const items = bot.inventory.items().map((i) => `${i.name} x${i.count}`)
    bot.chat(items.length ? items.join(', ').slice(0, 250) : 'My inventory is empty.')
  },
  where: () => {
    const p = bot.entity.position
    bot.chat(`I'm at ${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}`)
  },
  come: (who) => {
    const target = findPlayer(who)
    if (!target) return bot.chat("I can't see you. Come closer!")
    pauseBrain()
    const p = target.position
    bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, 1))
    bot.chat('On my way! Say "play" when you want me to go back to playing.')
  },
  follow: (who) => {
    const target = findPlayer(who)
    if (!target) return bot.chat("I can't see you. Come closer!")
    pauseBrain()
    bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true)
    bot.chat(`Following you, ${who}. Say "play" to let me play again.`)
  }
}
commands.hi = (who) => bot.chat(`Hello ${who}!`)
commands.plan = () => {
  const todo = brain.plan().filter((g) => g.todo).map((g) => g.name)
  bot.chat(todo.length ? `Now: ${brain.status()}. Still to do: ${todo.slice(0, 6).join(', ')}` : 'Nothing left to do!')
}
commands.places = () => {
  const list = memory.places().map((p) => `${p.type} at ${p.x} ${p.y} ${p.z}`)
  bot.chat(list.length ? `I know: ${list.join('; ')}`.slice(0, 250) : "I haven't found anything special yet.")
}
commands.village = (who) => {
  const target = findPlayer(who)
  if (!target || !village) return bot.chat("I can't see you. Come closer!")
  village.set(target.position, `${who} showed me the village`)
  const c = village.center()
  bot.chat(`OK, the village at ${c.x}, ${c.y}, ${c.z} is my home now.`)
}

bot.on('chat', (username, message) => {
  if (username === bot.username || !brain) return
  const cmd = commands[message.trim().toLowerCase()]
  if (cmd) cmd(username)
})

bot.on('kicked', (reason) => console.log('[bot] Kicked:', JSON.stringify(reason)))
bot.on('error', (err) => console.log('[bot] Error:', err.message))
bot.on('end', (reason) => console.log('[bot] Disconnected:', reason))
