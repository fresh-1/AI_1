// AIBotV2: a small Minecraft bot that only moves, and moves safely.
// Chat commands: come, follow, stop, goto x y z (or goto x z), where, help.
// Safety: no drops over 3 blocks (also into water), stays away from lava, keeps off ravine edges,
// stays out of deep caves (below y 52), swims up for air, gets out of flowing water, gets unstuck,
// and climbs up safely (break the block above, place a block below) when it is shut in.
// Movement ideas and fixes copied from AIBot v1 (src/bot.js, src/skills.js).
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const config = { ...require('../config.json') }
if (process.env.BOT_PORT) config.port = Number(process.env.BOT_PORT)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// The last things that happened, for the dashboard (see dashboard.js). Debug lines are left out.
const events = []
function addEvent (text) {
  const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  events.push({ t, text: String(text).slice(0, 200) })
  if (events.length > 120) events.shift()
}
const log = (text) => { console.log(`[${new Date().toLocaleTimeString()}] ${text}`); if (!String(text).startsWith('[debug]')) addEvent(text) }

const DEEP_Y = 52 // below this is "deep cave"
const MAX_DROP = 3 // never drop further than this (also into water)
const LEG = 40 // long walks go in legs of this many blocks
const THINK_WALK = 3000 // ms to find a plain walking path before trying something else (Faze: it thought too long)
const THINK_BUILD = 6000 // ms to plan a way breaking/placing blocks

const bot = mineflayer.createBot({
  host: config.host,
  port: config.port,
  username: config.botName,
  version: config.version,
  auth: 'offline' // the server has online-mode=false
})
bot.loadPlugin(pathfinder)
bot.once('login', () => {
  const chat0 = bot.chat.bind(bot)
  // the same line again within 15 s is dropped; the rest go out at most one a second (queued)
  const lastSaid = new Map(); const queue = []; let timer = null
  const pump = () => { timer = null; const m = queue.shift(); if (m === undefined) return; try { chat0(m) } catch (e) {} if (queue.length) timer = setTimeout(pump, 1000) }
  bot.chat = (msg) => {
    const now = Date.now()
    if (now - (lastSaid.get(msg) || 0) < 15000) return
    lastSaid.set(msg, now); if (lastSaid.size > 200) lastSaid.clear()
    if (queue.length > 8) return
    queue.push(msg)
    if (!timer) timer = setTimeout(pump, 0)
  }
})

// ---------- small helpers ----------
const solid = (b) => !!b && b.boundingBox === 'block'
const isLava = (b) => !!b && (b.name === 'lava' || b.name === 'flowing_lava')
const isWater = (b) => !!b && (b.name === 'water' || b.name === 'bubble_column' || /kelp|seagrass/.test(b.name))
const at = (p, dx = 0, dy = 0, dz = 0) => bot.blockAt(p.offset(dx, dy, dz))
const feetPos = () => bot.entity.position.floored()
const fmt = (p) => `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]

// How many empty blocks under spot p before something to land on (water or a solid block).
// Lava or unknown (unloaded) ground counts as deadly: 99.
function dropBelow (p, max = 40) {
  for (let d = 1; d <= max; d++) {
    const b = bot.blockAt(p.offset(0, -d, 0))
    if (!b || isLava(b)) return 99
    if (isWater(b) || solid(b)) return d - 1
  }
  return 99
}
// Next to a drop of more than MAX_DROP (a ravine or cliff edge)?
function nearRim (p) {
  for (const [dx, dz] of SIDES) {
    const side = bot.blockAt(p.offset(dx, 0, dz))
    if (!side || solid(side) || isWater(side)) continue
    if (dropBelow(side.position, MAX_DROP + 1) > MAX_DROP) return true
  }
  return false
}
function nearLava (p) {
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 1; dy++) if (isLava(bot.blockAt(p.offset(dx, dy, dz)))) return true
    }
  }
  return false
}
// Water that moves (not a still source block) pushes the bot around.
function isFlowing (b) {
  if (!b || b.name !== 'water') return false
  const props = b.getProperties ? b.getProperties() : {}
  return Number(props.level || 0) > 0
}
function inWater () {
  return !!bot.entity.isInWater || isWater(bot.blockAt(bot.entity.position.floored()))
}
function inLava () {
  return !!bot.entity.isInLava || isLava(bot.blockAt(bot.entity.position.floored()))
}
// Open sky straight above (nothing solid up to the top of the world)?
function openSky (p) {
  for (let y = Math.floor(p.y) + 2; y < 320; y++) {
    const b = bot.blockAt(new Vec3(p.x, y, p.z))
    if (!b) return true // above loaded blocks
    if (b.boundingBox === 'block' || isWater(b) || isLava(b)) return false
  }
  return true
}
// Can the bot stand at p (feet) safely: solid ground, room for body, no water, no lava?
function standable (p) {
  const below = bot.blockAt(p.offset(0, -1, 0))
  const feet = bot.blockAt(p)
  const head = bot.blockAt(p.offset(0, 1, 0))
  return solid(below) && !isLava(below) && feet && head &&
    feet.boundingBox === 'empty' && head.boundingBox === 'empty' &&
    !isWater(feet) && !isWater(head) && !isLava(feet) && !isLava(head)
}
// Would a bot of half-width w standing at p overlap any solid block? (from v1)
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

// ---------- path-finder settings ----------
let targetIsDeep = false // true only when told to go somewhere below DEEP_Y
let moves = null
function makeMovements () {
  const m = new Movements(bot)
  m.canDig = true // only when there's no other way: digging costs a lot (digCost)
  m.digCost = 10
  m.allowParkour = false // no running jumps over gaps (a short jump is a fall)
  m.canOpenDoors = false // (in this path-finder that means fence gates only: it walked into its farm and got stuck; doors and gates are done by hand)
  m.allow1by1towers = false // jump-and-place towers get refused on Paper; climbUp() does this carefully
  m.scafoldingBlocks = [] // no building while walking
  m.maxDropDown = MAX_DROP
  // Jumping down into water is fine from any height (water stops the fall), but only when the landing
  // block itself is water (not rock beside it) and there's dry land close by to climb out (see canClimbOut).
  m.infiniteLiquidDropdownDistance = true
  const land = m.getLandingBlock.bind(m)
  m.getLandingBlock = (node, dir) => {
    const b = land(node, dir)
    if (!b || !b.liquid || node.y - b.position.y <= MAX_DROP) return b
    return canClimbOut(b.position) ? b : null
  }
  m.liquidCost = 50 // stay out of water
  m.allowSprinting = true
  // Never break a block under a player (the block they stand on, the pillar they're on).
  m.exclusionAreasBreak.push((block) => (block && block.position && underPlayer(block.position)) ? 100 : 0)
  // Never break into something a player built (walls, houses) just to get past or to reach a tree.
  m.exclusionAreasBreak.push((block) => (block && BUILT.test(block.name || '')) ? Infinity : 0)
  // (its wall, shed and farm: the pathfinder never plans through them: it would be refused and loop)
  m.exclusionAreasBreak.push((block) => (block && block.position && house && house.wall && block.name !== 'air' && houseBlock(block.position)) ? Infinity : 0)
  // never dig into its own house (bed, chest, table, the floor and the ground under it)
  m.exclusionAreasBreak.push((block) => { const p = block && block.position; return (p && house && p.x >= house.x0 && p.x <= house.x0 + 4 && p.z >= house.z0 && p.z <= house.z0 + 4 && p.y >= house.y - 1 && p.y <= house.y + 4) ? Infinity : 0 })
  // Extra cost for each spot it would stand on.
  m.exclusionAreasStep.push((block) => {
    if (!block || !block.position) return 0
    const p = block.position
    if (!solid(bot.blockAt(p.offset(0, -1, 0))) && !isWater(block)) return 0 // not a standing spot (e.g. head height)
    let cost = 0
    if (nearLava(p)) cost += 100 // never next to lava
    cost += memory.stepCost(block) // danger spots it remembers (where it died, lava, spawners, outposts, drops)
    if (nearRim(p)) cost += m.rimCost // keep off ravine and cliff edges
    if (p.y < DEEP_Y && !targetIsDeep) cost += 40 // stay out of deep caves
    if (!targetIsDeep && covered(p)) cost += 10 // stay out of small caves and overhangs
    // Water it can't stand in (more than 1 deep, or over its head): when walking that's too costly, so with
    // blocks it bridges instead (builder); without blocks, it swims.
    if (isWater(block) && (isWater(bot.blockAt(p.offset(0, -1, 0))) || isWater(bot.blockAt(p.offset(0, 1, 0))))) cost += m.deepWaterCost
    if (isFlowing(block)) cost += 60 // flowing water pushes it
    return cost
  })
  m.deepWaterCost = 60
  m.rimCost = 20
  return m
}

// Is block spot p in the column under a player (not the bot)? Those blocks are never broken.
function underPlayer (p) {
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || e.type !== 'player' || !e.position) continue
    if (p.y < e.position.y && p.y >= e.position.y - 12 &&
      Math.abs(p.x + 0.5 - e.position.x) < 0.9 && Math.abs(p.z + 0.5 - e.position.z) < 0.9) return true
  }
  return false
}
// Roof over this spot (rock within 8 blocks above; leaves and logs don't count)?
function covered (p) {
  for (let dy = 2; dy <= 8; dy++) {
    const b = bot.blockAt(p.offset(0, dy, 0))
    if (solid(b) && !/leaves|_log|_wood/.test(b.name)) return true
  }
  return false
}
// After landing in water at p: is there dry land within 6 blocks, at most 1 block above the water, to climb out?
const climbOutCache = new Map()
function canClimbOut (p) {
  if (p.y < DEEP_Y && !targetIsDeep) return false // not into deep cave water
  const key = `${p.x},${p.y},${p.z}`
  const c = climbOutCache.get(key)
  if (c && Date.now() - c.t < 30000) return c.ok
  const ok = shoreSpots(p, 8).length > 0
  climbOutCache.set(key, { ok, t: Date.now() })
  return ok
}
// Dry spots on the shore of the water body that contains p (found by following the water itself, so a spot
// behind a wall doesn't count), within `range` blocks sideways. Sorted nearest first.
function shoreSpots (p, range = 10) {
  const start = p.floored ? p.floored() : p
  const seen = new Set()
  const queue = [start]
  const spots = []
  const key = (q) => `${q.x},${q.y},${q.z}`
  seen.add(key(start))
  while (queue.length && seen.size < 600) {
    const w = queue.shift()
    for (const [dx, dz] of SIDES) {
      for (const dy of [0, 1]) {
        const n = w.offset(dx, dy, dz)
        if (standable(n)) spots.push(n)
      }
      const n = w.offset(dx, 0, dz)
      if (Math.abs(n.x - start.x) > range || Math.abs(n.z - start.z) > range || seen.has(key(n))) continue
      if (isWater(bot.blockAt(n))) { seen.add(key(n)); queue.push(n) }
    }
    // also follow the water up (it may be standing in deeper water)
    const up = w.offset(0, 1, 0)
    if (!seen.has(key(up)) && isWater(bot.blockAt(up))) { seen.add(key(up)); queue.push(up) }
  }
  return spots.sort((a, b) => a.distanceTo(start) - b.distanceTo(start))
}

// For when there's no way otherwise: the same safe settings, but digging is cheap and it may place the
// blocks it carries (dirt, stone, planks...) to build steps up and bridges. Not used all the time: on Paper
// placing sometimes gets refused (v1), so plain walking comes first.
const BUILD_BLOCKS = /^(dirt|coarse_dirt|cobblestone|cobbled_deepslate|stone|deepslate|andesite|diorite|granite|tuff|netherrack|sandstone|.*_planks)$/
let builder = null
let builderNoPlanks = null
// While building the house (and other jobs that need their planks), planks are kept: a bridge over a
// lake used up 17 of the house's planks once.
let keepPlanks = false
const isBuildBlock = (name) => BUILD_BLOCKS.test(name) && !(keepPlanks && /_planks$/.test(name))
function builderMoves () {
  const make = (planks) => {
    const b = makeMovements()
    b.digCost = 1.5
    b.placeCost = 2
    b.rimCost = 2 // bridging is all edges: a high edge cost made it place extra blocks (Faze: wasted blocks)
    b.scafoldingBlocks = bot.registry.itemsArray.filter((i) => BUILD_BLOCKS.test(i.name) && (planks || !/_planks$/.test(i.name))).map((i) => i.id)
    return b
  }
  if (!builder) { builder = make(true); builderNoPlanks = make(false) }
  return keepPlanks ? builderNoPlanks : builder
}
const hasBuildBlocks = () => bot.inventory.items().some((i) => isBuildBlock(i.name))

// ---------- always-on safety (every physics tick) ----------
function startSafety () {
  // Keep a hair (0.01 block) between the bot and walls: with the exact width Paper keeps
  // pulling it back next to every tree and hill (v1 fix).
  const WIDE = 0.31
  bot.physics.playerHalfWidth = WIDE
  bot.on('physicsTick', () => {
    const pos = bot.entity.position
    if (!overlapsBlock(pos, WIDE)) return
    for (const d of [0.012, 0.02, 0.035]) {
      for (const [dx, dz] of [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [d, -d], [-d, d], [-d, -d]]) {
        const moved = pos.offset(dx, 0, dz)
        if (!overlapsBlock(moved, WIDE)) { bot.entity.position = moved; return }
      }
    }
  })

  // Swim up for air: whenever its head is under water, hold jump (also while the path-finder walks).
  let floating = false
  bot.on('physicsTick', () => {
    const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
    if (bot.entity.isInWater && isWater(head)) {
      bot.setControlState('jump', true)
      floating = true
    } else if (floating) {
      bot.setControlState('jump', false)
      floating = false
    }
  })

  // Crouch while building at an edge (bridging, steps): crouching keeps it from slipping off.
  let crouching = false
  bot.on('physicsTick', () => {
    const building = builder && bot.pathfinder.movements === builder && bot.pathfinder.isMoving()
    let edge = false
    if (building && bot.entity.onGround) {
      const feet = feetPos()
      edge = SIDES.some(([dx, dz]) => { const s = at(feet, dx, 0, dz); return s && !solid(s) && !solid(at(feet, dx, -1, dz)) })
    }
    if (edge) { bot.setControlState('sneak', true); crouching = true } else if (crouching) { bot.setControlState('sneak', false); crouching = false }
  })

  // When it steers by hand (not the path-finder), stop at the edge of a drop over MAX_DROP or lava.
  let edgeLogged = 0
  bot.on('physicsTick', () => {
    if (!bot.controlState.forward || bot.entity.isInWater || inLava() || bot.pathfinder.isMoving()) return // (already in lava: the way out is forward)
    if (bot.controlState.sneak && bot.entity.onGround) return // crouching: it can't walk off an edge anyway
    if (allowDrop > Date.now()) return // a planned jump into water
    const me = bot.entity.position
    const yaw = bot.entity.yaw
    for (const r of [0.6, 1.2]) {
      const p = me.offset(-Math.sin(yaw) * r, 0, -Math.cos(yaw) * r).floored()
      const feet = bot.blockAt(p)
      if (!feet || solid(feet)) return // a wall ahead, not a drop
      const drop = isLava(feet) ? 99 : dropBelow(p)
      if (drop > MAX_DROP) {
        bot.setControlState('forward', false)
        bot.setControlState('sprint', false)
        if (Date.now() - edgeLogged > 3000) { edgeLogged = Date.now(); log(`Stopped at an edge (${drop >= 99 ? 'lava or a deep drop' : drop + ' blocks down'})`) }
        return
      }
    }
  })
}

// ---------- jobs: one at a time ----------
let job = null // { name, cancelled }
let tidyWalking = 0 // >0: walks only (no digging or placing on the way)
let homeFailedAt = 0 // when walking home for the night last failed
let doorWalking = 0 // >0: walking itself through a door or gate (the stuck check leaves it alone)
let houseDigOK = 0 // >0: its own code is changing a part of its plot (floor, signs)
function newJob (name) {
  if (survivalJob && (surviving === 'hunt' || surviving === 'items')) survivalJob.cancelled = true
  if (job) job.cancelled = true
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
  if (moves && bot.pathfinder.movements !== moves) { bot.pathfinder.setMovements(moves); bot.pathfinder.thinkTimeout = THINK_WALK }
  job = { name, cancelled: false, cmd: lastCmd }
  lastCmd = null
  return job
}
function stopAll () {
  pausedCmd = null
  if (survivalJob && (surviving === 'hunt' || surviving === 'items')) survivalJob.cancelled = true
  if (job) job.cancelled = true
  job = null
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
}

// Walk to a goal with the path-finder, giving up after ms.
// Also gives up when it hasn't moved for 8 s (stuck).
async function walk (goal, ms = 30000) {
  // A half-finished plan that got it closer: plan the next stretch from there (up to 8 stretches).
  const until = Date.now() + ms
  const far = () => goal.heuristic(bot.entity.position.floored())
  for (let stretch = 0; stretch < 9; stretch++) {
    if (stretch) await sleep(50) // always let the rest of the bot run between tries (a tight loop froze it once)
    const before = far()
    try { return await walkOnce(goal, Math.max(3000, until - Date.now())) } catch (e) {
      if (e.message !== 'its plan ended short of the goal' || stretch >= 8 || Date.now() > until || before - far() < 2) throw e
      if (process.env.BOT_DEBUG) log(`[debug] plan ended short, ${Math.round(before - far())} closer: planning the next stretch`)
    }
  }
  throw new Error('no path')
}
async function walkOnce (goal, ms) {
  if (goal.isEnd(bot.entity.position.floored())) return // already there
  let timer
  let check
  const started = Date.now()
  let last = bot.entity.position.clone()
  let lastMove = Date.now()
  let onPath
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => { bot.pathfinder.setGoal(null); reject(new Error('took too long')) }, ms)
    // While still thinking, the path-finder starts down its best guess so far. If that guess breaks or
    // places blocks it can dig the bot into a hole or up a corner the wrong way (Faze saw this at a wall):
    // stop and let goTo choose (tunnel, build up, plan with blocks) instead.
    onPath = (r) => {
      if (r.status !== 'partial' || bot.pathfinder.movements !== moves) return // plain walking only
      // Only the wrong-way guesses: going down while the goal isn't lower, or up while it isn't higher.
      const y0 = Math.floor(bot.entity.position.y)
      const gy = goal.y === undefined || goal.y === null ? y0 : goal.y
      const wrongWay = (n) => ((n.toBreak && n.toBreak.length) || (n.toPlace && n.toPlace.length)) &&
        ((n.y < y0 && gy >= y0) || (n.y > y0 && gy <= y0))
      if (r.path.some(wrongWay)) {
        bot.pathfinder.setGoal(null)
        reject(new Error('its first guess dug the wrong way'))
      }
    }
    bot.on('path_update', onPath)
    let idleSince = 0
    check = setInterval(() => {
      // At the end of a half-finished plan (it ran out of thinking time) the path-finder just stands
      // there and never plans again (seen on steep forest hills): give up on this try at once.
      if (!bot.pathfinder.isMoving() && !goal.isEnd(bot.entity.position.floored()) && Date.now() - started > bot.pathfinder.thinkTimeout + 1000) {
        if (!idleSince) idleSince = Date.now()
        else if (Date.now() - idleSince > 2000) { bot.pathfinder.setGoal(null); reject(new Error('its plan ended short of the goal')); return }
      } else idleSince = 0
      if (bot.entity.position.distanceTo(last) > 0.5) { last = bot.entity.position.clone(); lastMove = Date.now(); return }
      const limit = Math.max(8000, bot.pathfinder.thinkTimeout + 4000) // not while it is still thinking
      if (Date.now() - lastMove > limit && Date.now() - started > limit) { bot.pathfinder.setGoal(null); reject(new Error('not moving')) }
    }, 500)
  })
  if (process.env.BOT_DEBUG) log(`[debug] walk to ${JSON.stringify({ x: goal.x, y: goal.y, z: goal.z })}`)
  const going = bot.pathfinder.goto(goal)
  going.catch(() => {})
  try {
    await Promise.race([going, timeout])
  } finally { clearTimeout(timer); clearInterval(check); bot.removeListener('path_update', onPath) }
  // With no way at all the path-finder "arrives" at once without moving (v1 found this): that's a failure.
  if (!goal.isEnd(bot.entity.position.floored())) throw new Error('no path')
}

// Water in the way and no other way (no blocks to bridge, or bridging failed): swim straight across,
// steering by hand with its head up, until it is on land on the other side.
let swimming = false
function waterAhead (target, steps = 20) {
  const me = bot.entity.position
  const dx = target.x - me.x; const dz = target.z - me.z; const len = Math.hypot(dx, dz) || 1
  for (let k = 1; k <= Math.min(steps, len); k++) {
    const p = new Vec3(Math.floor(me.x + dx / len * k), Math.floor(me.y), Math.floor(me.z + dz / len * k))
    if ([0, -1, -2].some((dy) => isWater(at(p, 0, dy, 0)))) return true
  }
  return false
}
// ---------- swimming ----------
// mineflayer's physics has no sprint-swimming (Java 1.13+). Under water with sprint on, a player swims
// twice as fast (water drag 0.9 instead of 0.8) and goes up or down the way it looks. Add that.
const eyesInWater = (pos) => isWater(bot.blockAt(pos.offset(0, 1.62, 0).floored()))
function installSwimPhysics () {
  const ph = bot.physics
  const sim = ph.simulatePlayer
  ph.simulatePlayer = (state, world) => {
    // sneak in water goes down (Java: goDownInWater, -0.04 a tick)
    if (state.isInWater && state.control && state.control.sneak) state.vel.y -= 0.04
    const swim = state.isInWater && state.control && state.control.sprint && state.control.forward && eyesInWater(state.pos)
    if (!swim) return sim(state, world)
    const lookY = Math.sin(state.pitch) // (mineflayer: pitch up is positive)
    const q = lookY < -0.2 ? 0.085 : 0.06
    if (lookY <= 0 || state.control.jump || isWater(bot.blockAt(state.pos.offset(0, 0.9, 0).floored()))) state.vel.y += (lookY - state.vel.y) * q
    const was = ph.waterInertia
    ph.waterInertia = 0.9
    try { return sim(state, world) } finally { ph.waterInertia = was }
  }
}
// Its own air count (26.1 reports oxygen wrongly): 300 ticks under water, refills fast above.
let air = 300
function startAirCount () {
  bot.on('physicsTick', () => {
    if (!bot.entity) return
    if (eyesInWater(bot.entity.position)) air = Math.max(0, air - 1)
    else air = Math.min(300, air + 5)
  })
}
// Water all the way from here to p at about this depth (blocks at body height are water)?
function waterRoute (p, maxLen = 40, fromY = null) {
  const a = fromY === null ? bot.entity.position : new Vec3(bot.entity.position.x, fromY, bot.entity.position.z)
  const dx = p.x - a.x; const dz = p.z - a.z; const len = Math.hypot(dx, dz)
  if (len > maxLen) return null
  let covered = 0
  for (let t = 1; t < len; t += 1) {
    const q = new Vec3(Math.floor(a.x + dx * t / len), Math.floor(a.y), Math.floor(a.z + dz * t / len))
    const b = bot.blockAt(q); const h = bot.blockAt(q.offset(0, 1, 0))
    if (!isWater(b) || !(isWater(h) || !solid(h))) return null
    if (solid(bot.blockAt(q.offset(0, 2, 0))) || (isWater(h) && solid(bot.blockAt(q.offset(0, 3, 0))))) covered++
  }
  return { len, covered }
}
// Something solid across the way at swimming height (a wall into the water, a flooded tunnel's roof):
// the depth where water goes all the way under it, and how far it is to the open water past it.
function underpass (target) {
  const a = bot.entity.position; const y0 = Math.floor(a.y)
  const dx = target.x - a.x; const dz = target.z - a.z; const len = Math.hypot(dx, dz)
  const cell = (t, y) => new Vec3(Math.floor(a.x + dx * t / len), y, Math.floor(a.z + dz * t / len))
  const blocked = (t) => solid(bot.blockAt(cell(t, y0))) || solid(bot.blockAt(cell(t, y0 + 1)))
  let i = -1
  for (let t = 1; t < Math.min(len, 40); t++) if (blocked(t)) { i = t; break }
  if (i < 0) return null
  let jEnd = -1
  for (let t = i + 1; t < Math.min(len + 2, 60); t++) if (!blocked(t) && (isWater(bot.blockAt(cell(t, y0))) || isWater(bot.blockAt(cell(t, y0 - 1))))) { jEnd = t; break }
  if (jEnd < 0) return null
  for (let y = y0 - 1; y >= y0 - 12; y--) {
    let ok = true
    for (let t = 0; t <= jEnd + 1 && ok; t++) {
      const b = bot.blockAt(cell(t, y)); const h = bot.blockAt(cell(t, y + 1))
      if (!isWater(b) || !(isWater(h) || (t >= jEnd && !solid(h)))) ok = false
    }
    // and water straight down from here to that depth
    for (let yy = y; yy < y0 && ok; yy++) if (!isWater(bot.blockAt(new Vec3(Math.floor(a.x), yy, Math.floor(a.z))))) ok = false
    if (ok) return { y, len: jEnd + 1 }
  }
  return null
}
// Blocks along the way to p (at this height) until a spot with air straight above (null: none within 40).
function openAhead (p) {
  const a = bot.entity.position
  const dx = p.x - a.x; const dz = p.z - a.z; const len = Math.hypot(dx, dz) || 1
  for (let t = 1; t <= 40; t++) {
    const c = new Vec3(Math.floor(a.x + dx * t / len), Math.floor(a.y), Math.floor(a.z + dz * t / len))
    if (solid(bot.blockAt(c))) return null
    for (let dy = 1; dy <= 24; dy++) {
      const b = bot.blockAt(c.offset(0, dy, 0))
      if (!b || solid(b)) break
      if (!isWater(b)) return t
    }
  }
  return null
}
// Nearest air to breathe: straight up (no roof) within a few blocks.
function breathUp () {
  const p = bot.entity.position.floored()
  for (let dy = 1; dy <= 24; dy++) {
    const b = bot.blockAt(p.offset(0, dy, 0))
    if (!b) return null
    if (solid(b)) return null
    if (!isWater(b) && b.name !== 'bubble_column') return p.offset(0, dy, 0)
  }
  return null
}
// Nearest water block (by swimming through water) that has air right above it: where it can breathe.
function nearestAir (maxSteps = 24) {
  const start = bot.entity.position.offset(0, 1.62, 0).floored()
  const seen = new Set([start.toString()])
  let frontier = [start]
  for (let step = 0; step < maxSteps && frontier.length; step++) {
    const next = []
    for (const p of frontier) {
      const up = bot.blockAt(p.offset(0, 1, 0))
      if (up && !solid(up) && !isWater(up) && !isLava(up)) return p.offset(0, -1, 0) // feet there, head in the air
      for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
        const q = p.offset(dx, dy, dz)
        const k = q.toString()
        if (seen.has(k)) continue
        seen.add(k)
        if (isWater(bot.blockAt(q))) next.push(q)
      }
    }
    frontier = next
  }
  return null
}
// Swim to target (x, z, and y if known), like a player, every game tick:
// - on the surface it swims with its head up; to cross fast it dives a little and sprint-swims
//   (about twice as fast), coming up to breathe when its own air count gets low;
// - under a roof (a flooded tunnel) it only goes in when its air lasts the whole way (with room to spare),
//   and turns back to where it came from if it can't get through;
// - at the far side it jumps out onto a ledge one block up; up a waterfall it holds jump;
// - drowned close by: it heads for the nearest bank instead;
// - bobbing against a wall without getting anywhere: tries jumping out, then sliding along it, then gives up.
async function swimTo (target, j, ms = 60000) {
  swimming = true
  const start = bot.entity.position.clone()
  const until = Date.now() + ms
  let wasIn = false
  let lastProgress = Date.now(); let bestDist = 99; let slide = null; let slideUntil = 0
  let lastSurface = eyesInWater(bot.entity.position) ? (nearestAir(24) || bot.entity.position).clone() : bot.entity.position.clone()
  let tunnelOk = null
  let tick = 0
  let said = false
  let notched = false
  let plan = null
  const flat = (p) => Math.hypot(target.x - p.x, target.z - p.z)
  try {
    bot.pathfinder.setGoal(null)
    while (!j.cancelled && Date.now() < until) {
      await bot.waitForTicks(1); tick++
      const me = bot.entity.position
      const d = flat(me)
      if (d < 1.5 && (target.y == null || Math.abs(target.y - me.y) < 2)) return true
      const inW = bot.entity.isInWater
      if (inW) wasIn = true
      // out on solid ground past the water (or near the target): done
      if (wasIn && !inW && bot.entity.onGround && me.distanceTo(start) > 3) return true
      if (inLava() || bot.health < 6) return false
      if (!eyesInWater(me)) lastSurface = me.clone()
      // progress
      if (d < bestDist - 0.7) { bestDist = d; lastProgress = Date.now() }
      // drowned near: make for the closest bank
      const drowned = mobsNear(10, /^drowned$/)[0]
      // where to look: straight at the target, at a height that keeps it at the depth it wants
      // the way at this depth; a wall or roof in the way: the depth where it can pass under it
      let route = waterRoute(new Vec3(target.x, me.y, target.z))
      let routeY = Math.floor(me.y)
      const under = route ? null : underpass(target)
      if (under && !plan) plan = { y: under.y, len: under.len, from: me.clone() }
      // keep to the plan (the depth under the wall) until it is past the wall
      if (plan && Math.hypot(me.x - plan.from.x, me.z - plan.from.z) > plan.len + 0.5) plan = null
      if (plan) { route = { len: plan.len, covered: plan.len }; routeY = plan.y }
      const underRoof = !breathUp() && eyesInWater(me)
      if (route && route.covered > 0 && tunnelOk === null) {
        // a roof ahead: only if the air lasts the whole way, with a third to spare (sprint-swim ~0.19/tick)
        tunnelOk = air > (route.len / 0.19) * 1.35 + 20
        if (!tunnelOk) log(`Flooded tunnel ahead (${Math.round(route.len)} blocks): not enough air to swim it`)
      }
      if (tunnelOk === false && route && route.covered > 0 && !j.emergency) return false // (out of air: no choice)
      if (process.env.BOT_DEBUG && tick % 20 === 0) log(`[debug] swim at ${fmt(me)} air ${air} route ${route ? Math.round(route.len) + '/' + route.covered : 'none'} routeY ${routeY} under ${JSON.stringify(under)} tunnelOk ${tunnelOk} vy ${bot.entity.velocity.y.toFixed(3)} jump ${bot.controlState.jump} sprint ${bot.controlState.sprint} pitch ${bot.entity.pitch.toFixed(2)} eyes ${eyesInWater(me)}`)
      const needAir = air < 120 && !underRoof
      // under a roof and air getting low: make for the nearer open water, ahead or back where it came from
      let turnBack = false
      if (underRoof && air < 120 && !j.emergency) {
        const ahead = openAhead(new Vec3(target.x, me.y, target.z))
        const back = me.distanceTo(lastSurface)
        turnBack = ahead === null || back < ahead - 1
      }
      let aim = new Vec3(target.x, me.y, target.z)
      // under a roof it keeps sprint-swimming (no way up here anyway)
      let dive = (underRoof && !drowned) || (plan && !drowned && !needAir) || (!drowned && d > 4 && !needAir && route !== null && (route.covered > 0 || air > 120))
      if (turnBack) { aim = lastSurface; dive = true; if (!said) { said = true; log('Low on air under the roof: back the way I came') } }
      if (drowned) {
        const away = me.minus(drowned.position); away.y = 0
        aim = me.plus(away.scaled(8 / Math.max(0.1, away.norm())))
      }
      // climbing out at the far side: land ahead within 1.5 blocks, head-height free
      const ahead = me.plus(aim.minus(me).scaled(1.2 / Math.max(0.1, aim.minus(me).norm()))).floored()
      const landAhead = solid(bot.blockAt(ahead.offset(0, 0, 0))) || solid(bot.blockAt(ahead.offset(0, -1, 0)))
      const exitNow = landAhead && !solid(bot.blockAt(ahead.offset(0, 1, 0))) && !solid(bot.blockAt(ahead.offset(0, 2, 0))) && d < 8
      if (process.env.BOT_DEBUG && tick % 20 === 10) log(`[debug] swim mode: dive ${!!dive} exit ${exitNow} needAir ${needAir} drowned ${!!drowned} plan ${!!plan} roof ${underRoof}`)
      let lookY
      if (exitNow || needAir || drowned || !dive) {
        // surface swimming: head up, jump held (bobs up, and jumps out onto a ledge when it bumps it)
        lookY = me.y + 1.6
        bot.setControlState('sneak', false)
        bot.setControlState('jump', true)
        // head under water: sprint-swim up at a slant (much faster than bobbing up), unless climbing out
        const sub = eyesInWater(me) && !exitNow && breathUp()
        bot.setControlState('sprint', !!sub)
        if (sub) { const dir = aim.minus(me); dir.y = 0; const n = dir.norm() || 1; const k = (bot.entity.isCollidedHorizontally || air < 60) ? 0.3 : 1.5; aim = me.plus(dir.scaled(Math.min(k, n) / n)); lookY = me.y + 1.62 + 2 } // against a wall or short of air: straight up
      } else {
        // sprint-swim a block or so down (or along a tunnel): look a little down/up to hold that depth
        const surface = (() => { let y = Math.floor(me.y); while (isWater(bot.blockAt(new Vec3(Math.floor(me.x), y + 1, Math.floor(me.z))))) y++; return y })()
        const wantY = routeY < Math.floor(me.y) || plan ? routeY + (isWater(bot.blockAt(new Vec3(Math.floor(me.x), routeY - 1, Math.floor(me.z)))) ? -0.4 : 0.05) : underRoof || (route && route.covered) ? Math.floor(me.y) + 0.2 : surface - 1.2
        lookY = me.y + 1.62 + Math.max(-4, Math.min(1.5, (wantY - me.y) * 1.5))
        bot.setControlState('sprint', true)
        bot.setControlState('jump', false)
        // well above the depth it wants: sneak to sink, and look at a point close ahead (steeper)
        const deep = wantY < me.y - 0.6
        bot.setControlState('sneak', deep)
        if (deep) { const dir = aim.minus(me); dir.y = 0; const n = dir.norm() || 1; aim = me.plus(dir.scaled(Math.min(2, n) / n)) }
      }
      if (turnBack) { lookY = me.y + 1.62 + 1; bot.setControlState('sprint', true) }
      await bot.lookAt(new Vec3(aim.x, lookY, aim.z), true)
      bot.setControlState('forward', true)
      // bobbing at a bank too high to jump out onto (more than a block above the water): break the top
      // block of the bank in front, so there is a step it can climb (like a player would)
      if (Date.now() - lastProgress > 2000 && bot.entity.isCollidedHorizontally && !notched && d < 10) {
        const dir = aim.minus(me); dir.y = 0; const n = dir.norm() || 1
        const c = me.plus(dir.scaled(0.9 / n)).floored(); c.y = Math.floor(me.y) + 1
        const b = bot.blockAt(c)
        if (solid(b) && NATURAL.test(b.name) && b.diggable && !solid(bot.blockAt(c.offset(0, 1, 0))) && !solid(bot.blockAt(c.offset(0, 2, 0))) && solid(bot.blockAt(c.offset(0, -1, 0))) && !underPlayer(c)) {
          notched = true
          log(`Bank too high to climb out: breaking the ${b.name} in front for a step`)
          bot.clearControlStates()
          await holdBestToolFor(b)
          await bot.dig(b, true).catch(() => {})
          lastProgress = Date.now()
          continue
        }
      }
      // bobbing at a wall: jump out first, then slide along the wall, then give up
      if (Date.now() - lastProgress > 2500 && bot.entity.isCollidedHorizontally) {
        if (!slide) { slide = Math.random() < 0.5 ? 'left' : 'right'; slideUntil = Date.now() + 1500; log('Stuck at a wall in the water: sliding along it') }
        else if (Date.now() > slideUntil) { slide = slide === 'left' ? 'right' : 'left'; slideUntil = Date.now() + 3000; lastProgress = Date.now() - 1000 }
      }
      if (Date.now() - lastProgress > 9000) { log('Not getting anywhere in the water'); return false }
      bot.setControlState('left', slide === 'left' && Date.now() < slideUntil)
      bot.setControlState('right', slide === 'right' && Date.now() < slideUntil)
      if (Date.now() >= slideUntil) slide = null
    }
    return false
  } finally {
    bot.clearControlStates(); swimming = false
    if (process.env.BOT_DEBUG) log(`[debug] swam ${Math.round(bot.entity.position.distanceTo(start))} blocks, air ${air}`)
  }
}
// Water blocks on the straight line to target (at its own level or just below).
function waterSpan (target) {
  const me = bot.entity.position
  const dx = target.x - me.x; const dz = target.z - me.z; const len = Math.hypot(dx, dz) || 1
  let n = 0
  for (let k = 1; k <= Math.min(40, len); k++) {
    const p = new Vec3(Math.floor(me.x + dx / len * k), Math.floor(me.y), Math.floor(me.z + dz / len * k))
    if ([0, -1].some((dy) => isWater(at(p, 0, dy, 0)))) n++
  }
  return n
}
async function swimAcross (target, j) {
  log('Water in the way: swimming across')
  const ok = await swimTo(target, j)
  return ok && !bot.entity.isInWater
}

// Go to x y z (y may be null): long walks in legs of LEG blocks; when a leg fails, get unstuck and try another way.
// target may be a function (for "come": where the player is now).
async function goTo (where, j, range = 2, maxFails = 6, noDoors = false) {
  let fails = 0
  if (!noDoors && house && house.wall && house.wall.cells && (!house.wall.building || /_door$/.test((bot.blockAt(new Vec3(house.wall.door.x, house.wall.doorY, house.wall.door.z)) || {}).name || '')) && where && where.x !== undefined) {
    const tIn = inPlot(new Vec3(where.x, 0, where.z)); const meIn = inPlot(feetPos())
    if (meIn !== tIn) await walkPlotDoor(j, tIn)
  }
  if (!noDoors && farmBox() && farmBox().gate && where && where.x !== undefined) {
    const f = farmBox(); const target = where.x >= f.x1 && where.x <= f.x2 && where.z >= f.z1 && where.z <= f.z2
    if (farmInside() && !target) await farmGateWalk(j, false)
    else if (!farmField() && target) await farmGateWalk(j, true)
  }
  if (!noDoors && house && house.shed && where && where.x !== undefined) {
    const b = shedBox(); const target = where.x > b.x1 && where.x < b.x2 && where.z > b.z1 && where.z < b.z2
    if (inShed() && !target) await shedDoor(j, false)
    else if (!inShed() && target) { await shedDoor(j, true); if (feetPos().distanceTo(new Vec3(where.x, where.y == null ? feetPos().y : where.y, where.z)) <= range + 0.5) return }
  }
  // inside its house and going somewhere outside: out through the door first (the path-finder doesn't
  // open doors, and it must never dig or build its way out of its own house)
  if (house && house.built && inHouse() && where && where.x !== undefined && !(where.x > house.x0 && where.x < house.x0 + 4 && where.z > house.z0 && where.z < house.z0 + 4)) await leaveHouse(j).catch(() => {})
  try {
  while (!j.cancelled) {
    await sleep(20) // never spin without letting the rest of the bot run
    // after a failed try, think longer (hilly forests need more than 3 s)
    if (bot.pathfinder.movements === moves) bot.pathfinder.thinkTimeout = Math.min(10000, THINK_WALK * (1 + fails))
    const target = typeof where === 'function' ? where() : where
    if (!target) return false
    targetIsDeep = target.y !== null && target.y < DEEP_Y
    const me = bot.entity.position
    // Distance to the middle of the target block.
    const dist = Math.hypot(Math.floor(target.x) + 0.5 - me.x, Math.floor(target.z) + 0.5 - me.z)
    const close = dist <= range + 1 && (target.y === null || Math.abs(target.y - me.y) <= 2)
    if (close) return true
    let goal
    if (dist <= LEG) {
      goal = target.y === null ? new goals.GoalNearXZ(target.x, target.z, range) : new goals.GoalNear(target.x, target.y, target.z, range)
    } else {
      // A point LEG blocks along the way, turned a bit more each time a leg fails.
      const turn = fails === 0 ? 0 : (fails % 2 ? 1 : -1) * Math.ceil(fails / 2) * (Math.PI / 4)
      const a = Math.atan2(target.z - me.z, target.x - me.x) + turn
      goal = new goals.GoalNearXZ(me.x + Math.cos(a) * LEG, me.z + Math.sin(a) * LEG, 4)
    }
    // A lake or river across the way and nothing to bridge with: sprint-swim it straight away
    // (the path-finder only paddles on the surface, at half the speed).
    if (fails === 0 && !hasBuildBlocks() && !inLava() && dist < 40 && waterSpan(target) >= 6 && await swimAcross(target, j)) continue
    // Far above the target with water below an edge nearby: jumping in is faster (Faze: water jumps).
    if (target.y !== null && me.y - target.y > MAX_DROP && await waterJump(target, j)) continue
    try {
      await walk(goal, 40000)
      fails = 0
    } catch (err) {
      if (j.cancelled) return false
      // tidy work (the wall): no digging, no towers, no dirt steps: a spot it can't walk to is skipped
      if (tidyWalking) return false
      // Target is up high (on a pillar, a ledge, out of a pit): build itself up with blocks
      // (break the block above, place a block below), then step over.
      const up = target.y !== null ? target.y - bot.entity.position.y : 0
      // water between it and the target, and walking failed: swim (it can't walk across deep water)
      if (fails >= 1 && !inLava() && waterAhead(target) && await swimAcross(target, j)) { fails = 0; continue }
      if (inWater()) { fails++; if (fails >= 6) return false; await getOutOfLiquid(j); continue } // swim out first
      // first failure on a hill: think longer and walk around before building a pillar
      if (fails === 0 && up > 2 && !inWater() && /decide|ended short|no path|No path|not moving/.test(err.message)) { fails++; log(`Walk failed (${err.message}): thinking longer`); continue }
      const buildUp = up > 2 && hasBuildBlocks() && fails < 3
      // A wall straight ahead, target at about the same height: tunnel through (faster than planning again).
      if (Math.abs(up) <= 1 && await tunnelThrough(target, j)) continue
      // Otherwise: plan again, breaking blocks and placing the blocks it carries where needed.
      if (!buildUp && await walkBuilding(goal, j, err)) { fails = 0; continue }
      if (j.cancelled) return false
      if (buildUp) {
        fails++
        log(`You're ${Math.round(up)} blocks above me: building up`)
        // Close: stand right next to the spot. Further: stand against the wall nearest the target
        // (e.g. the side of a pit), so at the top it can step off onto the rim.
        const spot = dist <= 5 ? groundBeside(target) : wallSpotToward(target)
        if (spot) { try { await walk(new goals.GoalBlock(spot.x, spot.y, spot.z), 15000) } catch (e) {} }
        await climbUp(j, Math.ceil(up) + 1, Math.floor(target.y))
        continue
      }
      fails++
      log(`Walk failed (${err.message}), try ${fails}`)
      if (fails >= maxFails) return false
      await getUnstuck(j)
    }
  }
  return false
  } finally { if (bot.pathfinder.movements === moves) bot.pathfinder.thinkTimeout = THINK_WALK }
}

// If the way straight toward target (along x or z, whichever is longer) is blocked right in front by a
// wall, dig a 2-high tunnel through it (at most 6 blocks) and walk through. Only safe blocks: nothing
// under a player, no liquid or sand/gravel coming in, solid floor all the way.
async function tunnelThrough (target, j) {
  const me = feetPos()
  const ddx = Math.floor(target.x) - me.x
  const ddz = Math.floor(target.z) - me.z
  const [sx, sz] = Math.abs(ddx) >= Math.abs(ddz) ? [Math.sign(ddx), 0] : [0, Math.sign(ddz)]
  if (!sx && !sz) return false
  // The wall may start up to 3 blocks ahead (open floor up to it).
  let start = me
  for (let k = 1; k <= 3; k++) {
    const c = me.offset(sx * k, 0, sz * k)
    if (solid(at(c)) && solid(at(c, 0, 1, 0))) break
    if (!standable(c) || k === 3) return false // not a wall straight ahead
    start = c
  }
  if (!start.equals(me)) {
    await centerOnBlock(start, 3000)
    if (!feetPos().equals(start)) return false
  }
  return digTunnel(start, sx, sz, j)
}
async function digTunnel (me, sx, sz, j) {
  // Check the whole tunnel first.
  let len = 0
  for (let i = 1; i <= 6; i++) {
    const c = me.offset(sx * i, 0, sz * i)
    if (!solid(at(c)) && !solid(at(c, 0, 1, 0))) break // out the other side
    if (!solid(at(c, 0, -1, 0))) return false
    for (const b of [at(c), at(c, 0, 1, 0)]) {
      if (!b || isWater(b) || isLava(b)) return false
      if (solid(b) && (!b.diggable || underPlayer(b.position))) return false
      // only natural rock and earth: never dig through something built (a wall of bricks, planks, a house)
      if (solid(b) && !NATURAL.test(b.name) && !/^(sand|red_sand|gravel|snow_block|netherrack|calcite|mud|packed_mud)$/.test(b.name)) return false
      if (houseBlock(b.position)) return false // (its own wall, shed or farm)
    }
    if (falls(at(c, 0, 2, 0)) || isWater(at(c, 0, 2, 0)) || isLava(at(c, 0, 2, 0))) return false
    for (const [ax, az] of SIDES) {
      for (const dy of [0, 1]) { const n = at(c, ax, dy, az); if (isWater(n) || isLava(n)) return false }
    }
    len = i
  }
  const exit = me.offset(sx * (len + 1), 0, sz * (len + 1))
  if (len === 0 || len === 6 || !standable(exit)) return false
  log(`Wall in the way: digging through (${len} block${len > 1 ? 's' : ''})`)
  bot.pathfinder.setGoal(null)
  for (let i = 1; i <= len; i++) {
    if (j.cancelled) return false
    const c = me.offset(sx * i, 0, sz * i)
    for (const b of [at(c, 0, 1, 0), at(c)]) {
      if (solid(b)) { await holdBestToolFor(b); await bot.dig(b, true) }
    }
    await centerOnBlock(c, 2000) // step in, so the next block is in reach
  }
  await centerOnBlock(exit, 3000 + len * 600)
  return feetPos().equals(exit)
}

// Jump off an edge into water, when: the water is below the edge (nothing in between), it lands in water
// (never on the rock next to it), it can climb out there, and it gets it closer to the target.
let allowDrop = 0
async function waterJump (target, j) {
  const me = feetPos()
  const myDist = Math.hypot(target.x - me.x, target.z - me.z)
  let best = null
  for (let dx = -6; dx <= 6; dx++) {
    for (let dz = -6; dz <= 6; dz++) {
      const from = me.offset(dx, 0, dz)
      if (!standable(from) || nearLava(from)) continue
      for (const [sx, sz] of SIDES) {
        // reach 1: step off right at the edge. reach 2: the water starts one block further out (rock
        // right under the edge), so first it places one block out over the rock, then jumps from there.
        for (const reach of [1, 2]) {
          if (reach === 2 && !hasBuildBlocks()) continue
          const edge = from.offset(sx * reach, 0, sz * reach)
          if (solid(at(edge)) || solid(at(edge, 0, 1, 0))) continue
          if (reach === 2 && (solid(at(from, sx, 0, sz)) || solid(at(from, sx, 1, sz)) || solid(at(from, sx, -1, sz)))) continue
          let d = 1
          let b = null
          for (; d <= 60; d++) { b = at(edge, 0, -d, 0); if (!b || solid(b) || isWater(b) || isLava(b)) break }
          if (!b || !isWater(b) || d <= MAX_DROP) continue
          // It drifts a little while falling: the blocks around the landing spot must be water too.
          const land = b.position
          const around = [[sx, sz], [0, 0]].every(([ax, az]) => isWater(at(land, ax, 0, az)))
          if (!around || !isWater(at(land, 0, -1, 0)) || !canClimbOut(land)) continue
          const gain = myDist - Math.hypot(target.x - land.x, target.z - land.z)
          if (gain < 2) continue
          const score = from.distanceTo(me) - gain + (reach - 1) * 2
          if (!best || score < best.score) best = { from, edge, land, score, reach, sx, sz }
        }
      }
    }
  }
  if (!best) return false
  log(`Jumping down into the water at ${fmt(best.land)} (${me.y - best.land.y} blocks)`)
  if (!best.from.equals(me)) {
    try { await walk(new goals.GoalBlock(best.from.x, best.from.y, best.from.z), 15000) } catch (e) {}
    if (!feetPos().equals(best.from) && feetPos().distanceTo(best.from) < 4) await centerOnBlock(best.from, 4000)
    if (!feetPos().equals(best.from)) { log(`Couldn't get to the edge to jump from (${fmt(best.from)})`); return false }
  }
  await centerOnBlock(best.from)
  if (j.cancelled) return false
  bot.pathfinder.setGoal(null)
  if (best.reach === 2) {
    // Place one block out over the rock (crouched at the edge), step onto it.
    const step = best.from.offset(best.sx, 0, best.sz)
    const item = climbBlock()
    if (!item) return false
    await bot.equip(item, 'hand')
    bot.setControlState('sneak', true)
    try {
      await bot.placeBlock(at(best.from, 0, -1, 0), new Vec3(best.sx, 0, best.sz))
    } catch (e) { bot.setControlState('sneak', false); log(`Couldn't place a block to jump from (${e.message})`); return false }
    const placedBy = Date.now() + 800
    while (!solid(at(step, 0, -1, 0)) && Date.now() < placedBy) await sleep(50)
    if (!solid(at(step, 0, -1, 0))) { bot.setControlState('sneak', false); log('The block to jump from did not appear'); return false }
    await centerOnBlock(step, 2500)
    bot.setControlState('sneak', false)
    if (!feetPos().equals(step)) { log("Couldn't step onto the block to jump from"); return false }
  }
  await bot.lookAt(new Vec3(best.edge.x + 0.5, bot.entity.position.y + 1.6, best.edge.z + 0.5), true)
  allowDrop = Date.now() + 4000
  bot.setControlState('forward', true)
  const until = Date.now() + 1500
  while (bot.entity.onGround && Date.now() < until) await sleep(20)
  bot.setControlState('forward', false)
  const landBy = Date.now() + 6000
  while (!bot.entity.isInWater && Date.now() < landBy) await sleep(50)
  allowDrop = 0
  return bot.entity.isInWater
}

// A safe spot on the ground right beside the column below target (nearest to the bot).
function groundBeside (target) {
  const col = new Vec3(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z))
  const me = bot.entity.position
  let best = null
  for (const [dx, dz] of SIDES) {
    for (let dy = 0; dy >= -12; dy--) {
      const p = col.offset(dx, dy, dz)
      if (!standable(p)) continue
      if (!best || p.distanceTo(me) < best.distanceTo(me)) best = p
      break
    }
  }
  return best
}

// A safe spot within 6 blocks, right against a wall (solid at feet and head height), closest to the target.
function wallSpotToward (target) {
  const me = feetPos()
  let best = null
  let bestScore = Infinity
  for (let dx = -6; dx <= 6; dx++) {
    for (let dz = -6; dz <= 6; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        const p = me.offset(dx, dy, dz)
        if (!standable(p)) continue
        const againstWall = SIDES.some(([sx, sz]) => solid(at(p, sx, 0, sz)) && solid(at(p, sx, 1, sz)) &&
          Math.hypot(target.x - (p.x + sx), target.z - (p.z + sz)) < Math.hypot(target.x - p.x, target.z - p.z))
        if (!againstWall) continue
        const score = Math.hypot(target.x - p.x, target.z - p.z) + Math.hypot(dx, dz) * 0.5
        if (score < bestScore) { bestScore = score; best = p }
      }
    }
  }
  return best
}

async function walkBuilding (goal, j, why) {
  log(`No way by walking (${why.message}): trying again, breaking${hasBuildBlocks() ? ' and placing' : ''} blocks`)
  const think = bot.pathfinder.thinkTimeout
  bot.pathfinder.thinkTimeout = THINK_BUILD
  bot.pathfinder.setMovements(builderMoves())
  try {
    await walk(goal, 60000)
    return true
  } catch (err) {
    if (!j.cancelled) log(`Breaking/placing didn't work either (${err.message})`)
    return false
  } finally {
    bot.pathfinder.thinkTimeout = think
    bot.pathfinder.setMovements(moves)
  }
}

// ---------- getting out of trouble ----------
// Get out of flowing water or lava: head for the nearest safe dry spot, steering by hand.
// Nothing solid on the straight line from a to b at body height (other than the last step up onto b).
function swimLineClear (a, b) {
  const len = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z)))
  for (let k = 1; k < len; k++) {
    const x = Math.floor(a.x + (b.x - a.x) * k / len + 0.5); const z = Math.floor(a.z + (b.z - a.z) * k / len + 0.5)
    const y = Math.floor(a.y + (b.y - a.y) * k / len)
    if (solid(bot.blockAt(new Vec3(x, y + 1, z))) && solid(bot.blockAt(new Vec3(x, y + 2, z)))) return false
  }
  return true
}
async function getOutOfLiquid (j) {
  const me = feetPos()
  let best = null
  let bestD = Infinity
  // In water: the nearest shore of this water (never a spot behind a wall).
  if (!inLava()) best = shoreSpots(me, 10).find((p) => !nearLava(p)) || null
  // Otherwise the nearest dry spot it can swim straight to (nothing solid in the way: not one behind a
  // wall), looking further out (24) when close by there is none: a lava lake is often wider than 10.
  for (const R of [10, 24]) {
    if (best) break
    for (let dx = -R; dx <= R; dx++) {
      for (let dz = -R; dz <= R; dz++) {
        for (let dy = -2; dy <= 3; dy++) {
          const d = Math.hypot(dx, dz) + Math.abs(dy) * 1.5
          if (d >= bestD) continue
          const p = me.offset(dx, dy, dz)
          if (!standable(p) || nearLava(p) || nearRim(p) || !swimLineClear(me, p)) continue
          bestD = d; best = p
        }
      }
    }
  }
  if (!best) {
    // water in a pit (walls all round, no shore within 24): at the top of the water, next to a wall,
    // dig steps up out of it (never in lava; not when it would dig into a cave, sand or more water)
    if (!inLava() && !eyesInWater(bot.entity.position) && Date.now() - lastPitClimb > 20000) {
      lastPitClimb = Date.now()
      const wall = SIDES.some(([dx, dz]) => solid(at(feetPos(), dx, 0, dz)))
      if (wall) {
        log('In water in a pit with no shore: digging steps up out of it')
        const y0 = feetPos().y
        await digStairsUp(y0 + 12)
        if (feetPos().y > y0 && !inWater()) return true
      }
    }
    log('In water/lava and no dry land close by: swimming up')
    return false
  }
  log(`Getting out of ${inLava() ? 'lava' : 'water'} to ${fmt(best)}`)
  bot.pathfinder.setGoal(null)
  const until = Date.now() + 12000 + Math.max(0, me.distanceTo(best) - 8) * 1000 // further out: more time
  while (Date.now() < until && !(j && j.cancelled)) {
    if (!inWater() && !inLava() && standable(feetPos())) break
    // head under water and air running low: stop here, staying alive swims it to air first
    if (!inLava() && eyesInWater(bot.entity.position) && air < 160) { log('Low on air: swimming up to breathe first'); break }
    await bot.lookAt(best.offset(0.5, 1.2, 0.5), true)
    bot.setControlState('forward', true)
    bot.setControlState('jump', true)
    bot.setControlState('sprint', inLava())
    await sleep(150)
  }
  bot.clearControlStates()
  return !inWater() && !inLava()
}

const PICK_TIER = ['netherite', 'diamond', 'iron', 'copper', 'stone', 'golden', 'wooden']
async function holdBestToolFor (block) {
  const items = bot.inventory.items()
  let best = null
  let bestTime = block.digTime(null, false, false, false, [], bot.entity.effects)
  for (const it of items) {
    if (!/_(pickaxe|shovel|axe)$/.test(it.name)) continue
    if (block.harvestTools && !block.canHarvest(it.type)) continue
    const t = block.digTime(it.type, false, false, false, [], bot.entity.effects)
    if (t < bestTime) { best = it; bestTime = t }
  }
  if (!best && block.harvestTools) best = items.filter((i) => i.name.endsWith('_pickaxe')).sort((a, b) => PICK_TIER.indexOf(a.name.split('_')[0]) - PICK_TIER.indexOf(b.name.split('_')[0]))[0]
  if (best && (!bot.heldItem || bot.heldItem.type !== best.type)) await bot.equip(best, 'hand')
}
const CLIMB_BLOCKS = BUILD_BLOCKS
// Prefer blocks that are quick to break again by hand (dirt), planks last (slow without an axe).
const CLIMB_ORDER = ['dirt', 'coarse_dirt', 'netherrack', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'stone', 'tuff', 'deepslate', 'sandstone']
let refill = null // while filling its shelter hole back in: the blocks to use, bottom first
const climbBlock = () => {
  const items = bot.inventory.items().filter((i) => CLIMB_BLOCKS.test(i.name))
  if (refill) { // chosen while standing, so the block goes where its feet are now
    const name = refill.list[feetPos().y - refill.base]
    const want = name && items.find((i) => i.name === name)
    if (want) return want
  }
  const rank = (i) => { const k = CLIMB_ORDER.indexOf(i.name); return k < 0 ? 99 : k }
  return items.sort((a, b) => rank(a) - rank(b))[0]
}

// No block to stand on: break one out of the wall beside its head (never one with water,
// lava or an opening behind it) and pick up what drops.
async function mineBlockFromWall () {
  const head = feetPos().offset(0, 1, 0)
  for (const [dx, dz] of SIDES) {
    const b = at(head, dx, 0, dz)
    if (!solid(b) || !b.diggable || !CLIMB_BLOCKS.test(dropName(b))) continue
    const behind = at(head, dx * 2, 0, dz * 2)
    if (!behind || !solid(behind)) continue // keep the wall closed
    if (b.harvestTools && !bot.inventory.items().some((i) => b.canHarvest(i.type))) continue
    log(`Taking a ${b.name} block from the wall to climb with`)
    await holdBestToolFor(b)
    await bot.dig(b, true)
    await sleep(600) // let it drop and be picked up
    // Walk onto the item if it rolled into the hole.
    if (!climbBlock()) {
      await bot.lookAt(b.position.offset(0.5, 0.5, 0.5), true)
      bot.setControlState('forward', true); await sleep(300); bot.setControlState('forward', false)
      await sleep(400)
    }
    if (climbBlock()) return true
  }
  return false
}
// The block item a block drops when mined (stone -> cobblestone, grass -> dirt).
function dropName (b) {
  if (b.name === 'stone') return 'cobblestone'
  if (b.name === 'deepslate') return 'cobbled_deepslate'
  if (/grass_block|podzol|mycelium|dirt_path|farmland/.test(b.name)) return 'dirt'
  return b.name
}

// Climb straight up safely, one block at a time: break the block above with the right tool (pickaxe),
// jump, and place a block under its feet. Never digs into water, lava or falling sand/gravel.
const falls = (b) => solid(b) && /sand|gravel|powder/.test(b.name) && !b.name.includes('stone')
// What makes climbing straight up from feet unsafe: water or lava in the 2 blocks above its head,
// or sand/gravel there (it would fall on it). null = safe.
function badAbove (feet) {
  for (const dy of [2, 3]) {
    const b = at(feet, 0, dy, 0)
    if (isWater(b)) return 'Water'
    if (isLava(b)) return 'Lava'
    if (falls(b)) return 'Sand or gravel'
    // Water/lava right beside a block it will break would pour into the hole.
    for (const [sx, sz] of SIDES) {
      const n = at(feet, sx, dy, sz)
      if (isWater(n)) return 'Water'
      if (isLava(n)) return 'Lava'
    }
  }
  return null
}
// Dig into the wall beside it (feet and head height) where climbing up is safe, and step in.
// origin: where the trouble was. If no spot right beside is fully safe, it steps one block further away
// from origin (where the next step aside can find a safe one).
async function stepAside (feet, origin = feet) {
  const columnBad = (p) => [2, 3].some((dy) => { const b = at(p, 0, dy, 0); return isWater(b) || isLava(b) || falls(b) })
  const options = []
  for (const [dx, dz] of SIDES) {
    const s = feet.offset(dx, 0, dz)
    if (!badAbove(s)) options.push({ s, rank: 0 })
    else if (!columnBad(s) && s.distanceTo(origin) > feet.distanceTo(origin)) options.push({ s, rank: 1 })
  }
  options.sort((a, b) => a.rank - b.rank)
  for (const { s } of options) {
    const cells = [at(s, 0, 1, 0), at(s)]
    if (!solid(at(s, 0, -1, 0)) || underPlayer(s)) continue
    if (cells.some((b) => !b || isWater(b) || isLava(b) || falls(b) || (solid(b) && !b.diggable))) continue
    if (SIDES.some(([ex, ez]) => isWater(at(s, ex, 0, ez)) || isLava(at(s, ex, 0, ez)) ||
      isWater(at(s, ex, 1, ez)) || isLava(at(s, ex, 1, ez)))) continue // digging in would let water/lava in
    for (const b of cells) {
      if (solid(b)) { await holdBestToolFor(b); await bot.dig(b, true) }
    }
    await sleep(300)
    const until = Date.now() + 3000
    while (Date.now() < until && !feetPos().equals(s)) {
      await bot.lookAt(s.offset(0.5, 1.6, 0.5), true)
      bot.setControlState('forward', true)
      await sleep(100)
    }
    bot.setControlState('forward', false)
    if (feetPos().equals(s)) return true
  }
  return false
}

// untilY: stop once its feet are this high (else: once out under open sky, above the deep caves).
// Walk to the middle of block spot `feet` (hand steering, at most 1 s).
async function centerOnBlock (feet, ms = 1000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const p = bot.entity.position
    const dx = feet.x + 0.5 - p.x
    const dz = feet.z + 0.5 - p.z
    if (Math.abs(dx) < 0.2 && Math.abs(dz) < 0.2) break
    await bot.lookAt(new Vec3(feet.x + 0.5, p.y + 1.6, feet.z + 0.5), true)
    bot.setControlState('sneak', true)
    bot.setControlState('forward', true)
    await sleep(50)
  }
  bot.setControlState('forward', false)
  bot.setControlState('sneak', false)
}

async function climbUp (j, maxLevels = 40, untilY = null) {
  handsBusy++
  try { return await climbUpInner(j, maxLevels, untilY) } finally { handsBusy-- }
}
async function climbUpInner (j, maxLevels, untilY) {
  log('Climbing up')
  bot.pathfinder.setGoal(null)
  let sidesteps = 0
  let badJumps = 0
  let origin = null
  for (let level = 0; level < maxLevels; level++) {
    if (j && j.cancelled) return false
    const feet = feetPos()
    if (untilY !== null && feet.y >= untilY) return true
    if (untilY === null && openSky(feet) && feet.y >= DEEP_Y) { log('Out in the open'); return true }
    const above = at(feet, 0, 2, 0)
    const bad = badAbove(feet)
    if (process.env.BOT_DEBUG) log(`[debug] climb: feet ${fmt(bot.entity.position)} (${feet}) +2=${above && above.name} +3=${at(feet, 0, 3, 0) && at(feet, 0, 3, 0).name} bad=${bad}`)
    if (bad) {
      // Water, lava, or sand/gravel that would fall on it: move one block sideways and climb there.
      if (sidesteps >= 4) { log(`${bad} above and nowhere to step aside: not climbing here`); return false }
      sidesteps++
      log(`${bad} above me: stepping aside`)
      if (!origin) origin = feet
      if (!(await stepAside(feet, origin))) { log('No safe place to step aside'); return false }
      level--
      continue
    }
    // 1) Break the block above its head, and the one above that too, so the jump has room.
    for (const b of [above, at(feet, 0, 3, 0)]) {
      if (!solid(b)) continue
      if (!b.diggable || underPlayer(b.position)) { if (b === above) { log(`Can't break ${b.name} above me`); return false } continue }
      await holdBestToolFor(b)
      await bot.dig(b, true)
      await sleep(400) // let the dropped item fall to me and be picked up
    }
    await centerOnBlock(feet) // stand in the middle, so no block next door is over its head
    if (!climbBlock()) await mineBlockFromWall()
    const item = climbBlock()
    if (!item) { log('No blocks to put under me: stopping the climb'); return false }
    await waitFor(() => !eating, 4000)
    await bot.equip(item, 'hand') // 2) a block to place under its feet
    const startY = bot.entity.position.y
    const ground = at(feet, 0, -1, 0)
    if (!solid(ground)) return false
    // a thin cover where it stands (leaf litter, petals, snow layer: a block can't go there): off first
    { const cover = at(feet); if (cover && cover.name !== 'air' && cover.name !== 'cave_air' && cover.boundingBox === 'empty' && !isWater(cover) && !/torch|_door|ladder|vine/.test(cover.name)) await bot.dig(cover, true).catch(() => {}) }
    bot.setControlState('jump', true)
    const until = Date.now() + 1500
    while (bot.entity.position.y < startY + 1.05 && Date.now() < until) await sleep(20)
    bot.setControlState('jump', false)
    if (bot.entity.position.y < startY + 1.05) { // didn't get high enough
      if (++badJumps >= 3) { log("Can't jump high enough here: stopping the climb"); return false }
      continue
    }
    badJumps = 0
    // The server sometimes still has it where the block goes ("the block is still air"): try once more.
    for (let tryNo = 1; tryNo <= 2; tryNo++) {
      try {
        if (!bot.heldItem || bot.heldItem.name !== item.name) { const again = bot.inventory.items().find((i) => i.name === item.name); if (again) await bot.equip(again, 'hand') }
        await bot.placeBlock(ground, new Vec3(0, 1, 0))
        break
      } catch (err) {
        if (tryNo === 2 || solid(at(feet))) { log(`Couldn't place the block (${err.message})`); break }
        await sleep(100)
      }
    }
    await sleep(300)
  }
  return openSky(feetPos())
}

// Stuck (not moving, no path): try the easy things first, the climb last.
let unsticking = false
async function getUnstuck (j) {
  if (unsticking || doorWalking) return
  unsticking = true
  try {
    bot.pathfinder.setGoal(null)
    bot.clearControlStates()
    if (inWater() || inLava()) { await getOutOfLiquid(j); return }
    if (inHouse()) { log('Stuck in my house: going out the door'); await leaveHouse(j); return } // (it once climbed out through the roof)
    if (inShed()) { log('Stuck in my storage room: going out the door'); await shedDoor(j || { cancelled: false }, false); return }
    if (farmInside()) { log('Stuck in my farm: going out the gate'); await farmGateWalk(j || { cancelled: false }, false); return }
    if (house && house.wall && house.wall.door) { const d = wallDoor(); const me = feetPos(); if (me.x === d.x && me.z === d.z) { log('Stuck in my plot door: stepping through'); await walkPlotDoor(j || { cancelled: false }, true); return } }
    const me = feetPos()
    // Something in its head or feet (fallen sand/gravel): dig it out.
    for (const b of [at(me), at(me, 0, 1, 0)]) {
      if (solid(b) && b.diggable) { log(`Digging out ${b.name}`); await holdBestToolFor(b); await bot.dig(b, true).catch(() => {}) }
    }
    // Step to a safe spot a few blocks away.
    const spots = []
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          const p = me.offset(dx, dy, dz)
          if ((dx || dz) && standable(p) && !nearRim(p) && !nearLava(p)) spots.push(p)
        }
      }
    }
    spots.sort(() => Math.random() - 0.5)
    for (const p of spots.slice(0, 3)) {
      if (j && j.cancelled) return
      try { await walk(new goals.GoalBlock(p.x, p.y, p.z), 6000); log(`Unstuck: stepped to ${fmt(p)}`); return } catch (err) {}
    }
    // Shut in underground or in a hole: climb up.
    if (!openSky(me) || me.y < DEEP_Y) await climbUp(j)
  } catch (err) {
    log(`Getting unstuck failed: ${err.message}`)
  } finally { unsticking = false }
}

// Watchdog: every second, check for water/lava/stuck while a job runs.
function startWatchdog () {
  let lastPos = null
  let stillFor = 0
  setInterval(async () => {
    if (!bot.entity || unsticking) return
    // Flowing water or lava: get out even with no job.
    const here = bot.blockAt(bot.entity.position.floored())
    if (inLava() || (isFlowing(here) && !bot.pathfinder.isMoving())) {
      unsticking = true
      try { await getOutOfLiquid(job) } finally { unsticking = false }
      return
    }
    const pos = bot.entity.position
    if (lastPos && pos.distanceTo(lastPos) < 0.3) stillFor++
    else stillFor = 0
    lastPos = pos.clone()
    if (process.env.BOT_DEBUG) log(`[debug] ${fmt(pos)} feet=${here && here.name}${JSON.stringify(here && here.getProperties ? here.getProperties() : {})} isInWater=${bot.entity.isInWater} still=${stillFor} job=${job && job.name} moving=${bot.pathfinder.isMoving()}`)
    // Sitting in water (even still water) for 4 s: swim out to dry land.
    if (inWater() && stillFor >= 4 && !swimming) {
      stillFor = 0
      unsticking = true
      try { await getOutOfLiquid(job) } finally { unsticking = false }
      if (job && job.goal && !job.cancelled) bot.pathfinder.setGoal(job.goal, true)
      return
    }
    // "goto" and "come" handle being stuck themselves (see goTo); here only "follow".
    if (!job || job.name !== 'follow') return
    // Following and already next to the player: standing still is fine.
    if (job.name === 'follow' && job.target && job.target.isValid !== false &&
      job.target.position.distanceTo(pos) < 4) { stillFor = 0; return }
    if (stillFor >= 5) {
      stillFor = 0
      // First: allow breaking and placing blocks for 30 s (e.g. the player is down in a pit).
      if (bot.pathfinder.movements !== builder) {
        log('Can\'t reach you by walking: breaking/placing blocks for a while')
        const j = job
        bot.pathfinder.thinkTimeout = THINK_BUILD
        bot.pathfinder.setMovements(builderMoves())
        if (job.goal) bot.pathfinder.setGoal(job.goal, true)
        setTimeout(() => {
          if (bot.pathfinder.movements !== builder) return
          bot.pathfinder.thinkTimeout = THINK_WALK
          bot.pathfinder.setMovements(moves)
          if (job === j && j.goal && !j.cancelled) bot.pathfinder.setGoal(j.goal, true)
        }, 30000)
        return
      }
      log('Not moving for 5 s: getting unstuck')
      await getUnstuck(job)
      // "follow" keeps one goal: put it back. ("goto" picks its own next leg.)
      if (job && job.goal && !job.cancelled) bot.pathfinder.setGoal(job.goal, true)
    }
  }, 1000)
}

// ---------- chat commands ----------
function playerEntity (name) {
  const p = bot.players[name]
  return p && p.entity ? p.entity : null
}

// ---------- gathering: wood ----------
const isLog = (b) => !!b && /_log$/.test(b.name) && !b.name.startsWith('stripped_')
const isLeaves = (b) => !!b && b.name.endsWith('_leaves')
const logCount = () => bot.inventory.items().filter((i) => /_log$/.test(i.name)).reduce((n, i) => n + i.count, 0)
const REACH = 4.5
const inReach = (b) => b.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.62, 0)) <= REACH
const badTrees = new Map() // "x,y,z" of a tree base -> time it failed (skip it for 5 minutes)

// The trunk: logs in the column above base, and the 3x3 around it (2x2 trees), up to 14 high.
function trunkLogs (base) {
  const logs = []
  let empty = 0
  for (let dy = 0; dy <= 16; dy++) {
    let any = false
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const b = at(base, dx, dy, dz)
        if (isLog(b)) { logs.push(b); any = true }
      }
    }
    // The bottom logs may be cut already: allow a few empty levels before the trunk is "done".
    if (any) empty = 0
    else if (++empty > 14) break // (its own pillar under a tall trunk counts as empty: 10 cut the top of a jungle tree off the list)
  }
  return logs
}
// The whole tree: every log joined to the trunk (corners count), up to 6 out and 30 up. Big oaks and
// dark oaks have branches well outside the trunk column; those were left floating.
function treeLogs (base) {
  const out = []
  const seen = new Set()
  const todo = trunkLogs(base).map((b) => b.position)
  for (const p of todo) seen.add(p.toString())
  while (todo.length && out.length < 200) {
    const p = todo.pop()
    const b = bot.blockAt(p)
    if (!isLog(b)) continue
    out.push(b)
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const q = p.offset(dx, dy, dz)
      if (Math.abs(q.x - base.x) > 6 || Math.abs(q.z - base.z) > 6 || q.y < base.y - 2 || q.y > base.y + 30) continue // (on a slope a root log can sit below the base)
      const k = q.toString()
      if (seen.has(k)) continue
      seen.add(k)
      if (isLog(bot.blockAt(q))) todo.push(q)
    }
  }
  return out
}
// A real tree (not a log in a player's house): standing on dirt-like ground, with natural leaves at the top.
function isTree (base) {
  const ground = at(base, 0, -1, 0)
  if (!ground || !/dirt|grass_block|podzol|mycelium|moss|mud|rooted/.test(ground.name)) return false
  const logs = trunkLogs(base)
  if (!logs.length) return false
  // A trunk is 1x1 or 2x2 at every height: logs on two opposite sides (a wall of logs) is a build.
  // (only the bottom two levels: higher up, big oak branches run sideways through the trunk)
  for (const b of logs) {
    const p = b.position
    if (p.y - base.y > 1) continue
    if ((isLog(at(p, -1, 0, 0)) && isLog(at(p, 1, 0, 0))) || (isLog(at(p, 0, 0, -1)) && isLog(at(p, 0, 0, 1)))) return false
  }
  // Natural leaves right on top of or beside the top log (not just some other tree's leaves nearby).
  const top = logs.reduce((a, b) => (b.position.y > a.position.y ? b : a)).position
  const natural = (b) => { if (!isLeaves(b)) return false; const pr = b.getProperties(); return !pr || (pr.persistent !== true && pr.persistent !== 'true') }
  let leaves = 0
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = 0; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) if (natural(at(top, dx, dy, dz))) leaves++
    }
  }
  return leaves >= 3
}
// Logs in the 2x2 around a trunk base, up to 32 high (tells one tree from another grown in its place).
function treeLogCount (base) {
  let n = 0
  for (let dy = 0; dy < 32; dy++) for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1], [-1, 0], [0, -1]]) if (isLog(at(base, dx, dy, dz))) n++
  return n
}
// Nearest tree within maxDist blocks: the bottom log of its trunk.
function findTree (maxDist = 64) {
  const ids = bot.registry.blocksArray.filter((b) => /_log$/.test(b.name) && !b.name.startsWith('stripped_')).map((b) => b.id)
  const found = bot.findBlocks({ matching: ids, maxDistance: maxDist, count: 300 })
  const seen = new Set()
  const me = bot.entity.position
  const bases = []
  for (const p of found) {
    let base = p
    while (isLog(at(base, 0, -1, 0))) base = base.offset(0, -1, 0)
    // A tree whose bottom was cut already: its base is where the trunk stood on the ground.
    for (let k = 0; k < 10 && at(base, 0, -1, 0) && at(base, 0, -1, 0).boundingBox === 'empty'; k++) base = base.offset(0, -1, 0)
    const key = `${base.x},${base.y},${base.z}`
    if (seen.has(key)) continue
    seen.add(key)
    // (a tree given up on: skip it, unless it isn't the same tree any more, e.g. it was cut down and grew again)
    if (badTrees.has(key) && Date.now() - badTrees.get(key).t < 300000 && badTrees.get(key).logs === treeLogCount(base)) continue
    if (base.y < DEEP_Y || underPlayer(base) || nearLava(base)) continue
    // a monster standing at it (unarmed, a horde): another tree
    if (!weapon() && mobsNear(64, FIGHT).some((e) => e.position.distanceTo(base) < 16)) continue
    bases.push(base)
  }
  bases.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  if (process.env.BOT_DEBUG) log(`[debug] trees: ${bases.slice(0, 5).map((b) => `${fmt(b)}=${isTree(b)}`).join(' ')}`)
  return bases.find(isTree) || bases.find((b) => b.distanceTo(me) < 24 && treeRemnant(b)) || null
}
// Walk to dropped items near p and pick them up.
async function pickUpItems (p, j, radius = 8) {
  await sleep(700) // let them fall
  const skipped = new Set()
  for (let tries = 0; tries < 8 && !j.cancelled; tries++) {
    const items = Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(p) <= radius &&
      e.position.distanceTo(bot.entity.position) > 1 && !skipped.has(e.id))
    if (!items.length) return
    items.sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
    const it = items[0].position
    // Only walk to it: never dig or build for a dropped item (Faze saw it break the floor).
    if (!pickMoves) { pickMoves = makeMovements(); pickMoves.canDig = false; pickMoves.allow1by1towers = false; pickMoves.scafoldingBlocks = [] }
    bot.pathfinder.setMovements(pickMoves)
    try { await walk(new goals.GoalNear(it.x, it.y, it.z, 0), 6000) } catch (e) { skipped.add(items[0].id) }
    bot.pathfinder.setMovements(moves)
    await sleep(250)
  }
}
let pickMoves = null
let lastPitClimb = 0
let unfinishedTrees = [] // { base, t, tries }: trees it was cutting when it got stopped (monsters, night, "stop")
const cutLogs = new Map() // logs it cut in the last 10 minutes (position -> time)
async function cutLog (b) {
  await holdBestToolFor(b)
  if (process.env.BOT_DEBUG) log(`[debug] cut ${b.name} at ${fmt(b.position)} from ${fmt(bot.entity.position)}`)
  await bot.dig(b, true)
  cutLogs.set(b.position.toString(), Date.now())
  if (cutLogs.size > 500) for (const [k, t] of cutLogs) if (Date.now() - t > 600000) cutLogs.delete(k)
}
// Logs left of a tree it was cutting (e.g. the real trunk of a big oak whose low branch it took for the
// trunk): touching a log it cut in the last 10 minutes. Their leaves are gone, so they don't look like
// a tree any more; a log wall never touches a cut tree log, so it is still left alone.
function treeRemnant (base) {
  for (let y = 0; y < 12; y++) {
    const c = base.offset(0, y, 0)
    if (!isLog(bot.blockAt(c))) { if (y) break; continue }
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const t = cutLogs.get(c.offset(dx, dy, dz).toString())
      if (t && Date.now() - t < 600000) return true
    }
  }
  return false
}
// Logs still standing right next to logs it cut in the last 10 minutes (a giant tree's trunk when it
// started on a root or a branch, a half-cut tree): the bottom of that column, nearest first.
function remnantNear (maxDist = 48) {
  const me = bot.entity.position
  const out = []; const seen = new Set()
  for (const [k, t] of cutLogs) {
    if (Date.now() - t > 600000) continue
    const [x, y, z] = k.replace(/[()\s]/g, '').split(',').map(Number)
    const c = new Vec3(x, y, z)
    if (c.distanceTo(me) > maxDist) continue
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      let p = c.offset(dx, dy, dz)
      if (!isLog(bot.blockAt(p))) continue
      while (isLog(at(p, 0, -1, 0))) p = p.offset(0, -1, 0)
      const key = p.toString(); if (seen.has(key)) continue
      seen.add(key)
      // (only when it can stand near it: the column's bottom is on the ground or close above it)
      let ground = p; for (let k2 = 0; k2 < 6 && at(ground, 0, -1, 0) && at(ground, 0, -1, 0).boundingBox === 'empty'; k2++) ground = ground.offset(0, -1, 0)
      if (underPlayer(ground)) continue
      const bt = badTrees.get(`${ground.x},${ground.y},${ground.z}`); if (bt && Date.now() - bt.t < 300000) continue // (given up on)
      out.push(ground)
    }
  }
  return out.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))[0] || null
}
// Chop one tree down: the logs it can reach from the ground, then from inside the trunk, then climbing
// up the trunk (breaking the log above, placing a block below) and coming back down.
async function chopTree (base, j) {
  const before = logCount()
  log(`Chopping the tree at ${fmt(base)}`)
  const ok = await goTo({ x: base.x, y: base.y, z: base.z }, j, 2, 3) // a tree it can't reach: soon try another
  if (j.cancelled || !ok) return 0
  // 1) from the ground
  for (const b of trunkLogs(base).sort((a, c) => a.position.y - c.position.y)) {
    if (j.cancelled) return 0
    if (inReach(b) && !underPlayer(b.position)) await cutLog(b).catch((e) => log(`Couldn't cut ${b.name}: ${e.message}`))
  }
  // 2) step into the trunk's spot and cut what's above
  let left = trunkLogs(base)
  if (left.length && standable(base)) {
    await centerOnBlock(base, 3000)
    for (const b of left.sort((a, c) => a.position.y - c.position.y)) {
      if (j.cancelled) return 0
      if (inReach(b)) await cutLog(b).catch(() => {})
    }
  }
  // 3) still logs up high (the trunk, or branches): climb up the trunk column and come back down
  left = treeLogs(base)
  if (left.length) log(`${left.length} logs still up the tree (I'm at ${fmt(bot.entity.position)}, trunk at ${fmt(base)})`)
  if (left.length && !feetPos().equals(base) && standable(base)) await centerOnBlock(base, 3000)
  // right beside the trunk is fine too (the trunk spot itself may be a stump or not standable)
  const atTrunk = () => { const f = feetPos(); return Math.abs(f.x - base.x) <= 1 && Math.abs(f.z - base.z) <= 1 && Math.abs(f.y - base.y) <= 1 }
  // nothing to stand on while climbing: turn one log into 4 planks (no table needed)
  if (left.length && atTrunk() && logCount() > 0) {
    const need = Math.min(28, Math.max(...left.map((b) => b.position.y)) - feetPos().y)
    const have = bot.inventory.items().filter((i) => BUILD_BLOCKS.test(i.name)).reduce((n, i) => n + i.count, 0)
    if (have < need) { try { await makePlanks(countItem(/_planks$/) + need - have) } catch (e) {} }
  }
  if (left.length && atTrunk() && bot.inventory.items().some((i) => BUILD_BLOCKS.test(i.name))) { // (its pillar comes down again, so planks are fine here)
    const topY = Math.max(...left.map((b) => b.position.y))
    const startY = feetPos().y
    j.upATree = true // night can wait until it is back down (don't leave it on top of a pillar)
    try {
      await climbUp(j, Math.min(28, topY - startY), topY - 3)
      for (const b of treeLogs(base).sort((a, c) => c.position.y - a.position.y)) {
        if (j.cancelled) break
        if (inReach(b)) await cutLog(b).catch(() => {})
      }
      await comeDown(startY, j, base)
    } finally { j.upATree = false }
  }
  // logs still high up (a climb that got refused half way): back to the trunk and climb again, twice more
  for (let again = 0; again < 2 && !j.cancelled; again++) {
    const high = treeLogs(base).filter((b) => b.position.y - base.y >= 5)
    if (!high.length || !hasBuildBlocks()) break
    log(`${high.length} logs still high up: climbing again`)
    await goTo({ x: base.x, y: base.y, z: base.z }, j, 1, 2).catch(() => {})
    if (!atTrunk()) break
    const topY = Math.max(...high.map((b) => b.position.y))
    const startY = feetPos().y
    j.upATree = true
    try {
      await climbUp(j, Math.min(28, topY - startY), topY - 3)
      for (const b of treeLogs(base).sort((a, c) => c.position.y - a.position.y)) { if (j.cancelled) break; if (inReach(b)) await cutLog(b).catch(() => {}) }
      await comeDown(startY, j, base)
    } finally { j.upATree = false }
  }
  // anything left that it can reach now
  for (const b of treeLogs(base)) if (!j.cancelled && inReach(b) && !underPlayer(b.position)) await cutLog(b).catch(() => {})
  // branch logs still up there out of reach: walk under each and cut it from below (low ones), or
  // stand on the ground next to it
  for (let k = 0; k < 6 && !j.cancelled; k++) {
    const trunk = new Set(trunkLogs(base).map((x) => x.position.toString()))
    const b = treeLogs(base).filter((x) => !trunk.has(x.position.toString())).sort((a, c) => a.position.y - c.position.y)[0]
    if (!b || b.position.y - base.y > 7) break
    try { await walk(new goals.GoalNear(b.position.x, base.y, b.position.z, 1), 8000) } catch (e) {}
    if (inReach(b)) await cutLog(b).catch(() => {}); else break
  }
  await pickUpItems(base.offset(0.5, 0, 0.5), j)
  return logCount() - before
}
// Come back down a pillar it built: break the block under its feet, one at a time (only its own blocks).
async function comeDown (toY, j, base = null) {
  for (let i = 0; i < 32 && !j.cancelled && feetPos().y > toY; i++) {
    if (base) for (const b of treeLogs(base)) if (inReach(b) && !underPlayer(b.position)) await cutLog(b).catch(() => {})
    const under = at(feetPos(), 0, -1, 0)
    if (!under || !BUILD_BLOCKS.test(under.name)) break
    await holdBestToolFor(under)
    await bot.dig(under, true).catch(() => {})
    const until = Date.now() + 1500
    const y = bot.entity.position.y
    while (bot.entity.position.y > y - 0.9 && Date.now() < until) await sleep(50)
  }
}
// ---------- tree farm ----------
// Saplings (they drop from leaves while it chops) planted near the house, 3 blocks apart: when it needs
// wood near home it cuts the grown ones first and plants a new sapling in each place.
// Not on the house or close around it, not in front of the door, not in water. Saved in home.json.
// (Dark oak and pale oak need 4 saplings in a square, so they aren't used.)
const SAPLING = /^(oak|birch|spruce|cherry|acacia|jungle)_sapling$/
const FARM_MAX = 10
const saplingCount = () => countItem(SAPLING)
function farmSpots () { return (house && house.farm) || [] }
function farmSpotOk (p) {
  if (!house) return false
  const hx = house.x0; const hz = house.z0
  if (p.x >= hx - 3 && p.x <= hx + 7 && p.z >= hz - 3 && p.z <= hz + 7) return false // the house and around it
  if (p.x >= hx + 1 && p.x <= hx + 3 && p.z < hz && p.z >= hz - 12) return false // the way to the door
  const ground = bot.blockAt(p.offset(0, -1, 0))
  if (!ground || !/^(grass_block|dirt|podzol|coarse_dirt|rooted_dirt|moss_block)$/.test(ground.name)) return false
  for (let dy = 0; dy <= 5; dy++) { const b = bot.blockAt(p.offset(0, dy, 0)); if (!b || (b.boundingBox !== 'empty' && !isLeaves(b)) || isWater(b) || isLava(b)) return false }
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const b = bot.blockAt(p.offset(dx, -1, dz)); if (isWater(b) || isLava(b)) return false }
  return !farmSpots().some((f) => Math.abs(f.x - p.x) < 3 && Math.abs(f.z - p.z) < 3)
}
// a place on the ground in this column near height y (or null)
function groundAt (x, z, y) {
  for (let yy = y + 3; yy >= y - 3; yy--) {
    const p = new Vec3(x, yy, z)
    const b = bot.blockAt(p); const under = bot.blockAt(p.offset(0, -1, 0))
    if (b && b.boundingBox === 'empty' && !isWater(b) && under && under.boundingBox === 'block') return p
  }
  return null
}
async function plantSapling (p, j) {
  const it = bot.inventory.items().find((i) => SAPLING.test(i.name))
  if (!it) return false
  if (bot.entity.position.distanceTo(p.offset(0.5, 0, 0.5)) > 4) await goTo({ x: p.x, y: p.y, z: p.z }, j, 2, 2).catch(() => {})
  if (j.cancelled) return false
  const cur = bot.blockAt(p)
  if (cur && cur.name !== 'air' && cur.boundingBox === 'empty' && !SAPLING.test(cur.name)) await bot.dig(cur, true).catch(() => {}) // grass
  if (feetPos().equals(p)) return false
  try {
    await bot.equip(it, 'hand')
    await bot.lookAt(p.offset(0.5, 0, 0.5), true)
    await bot.placeBlock(bot.blockAt(p.offset(0, -1, 0)), new Vec3(0, 1, 0))
  } catch (e) { /* checked below */ }
  return waitFor(() => SAPLING.test((bot.blockAt(p) || {}).name || ''), 1500)
}
// Plant up to `max` new saplings on the farm (spots nearest the house first).
async function plantFarm (j, max = FARM_MAX) {
  if (!house || !house.built || !saplingCount() || farmSpots().length >= FARM_MAX) return 0
  await leaveHouse(j)
  const cx = house.x0 + 2; const cz = house.z0 + 2
  const cands = []
  for (let dx = -20; dx <= 20; dx += 3) {
    for (let dz = -20; dz <= 20; dz += 3) {
      const d = Math.hypot(dx, dz)
      if (d < 6 || d > 20) continue
      const p = groundAt(cx + dx, cz + dz, house.y + 1)
      if (p && farmSpotOk(p)) cands.push({ p, d })
    }
  }
  cands.sort((a, b) => a.d - b.d)
  let planted = 0
  for (const { p } of cands) {
    if (j.cancelled || planted >= max || !saplingCount() || farmSpots().length >= FARM_MAX) break
    if (!farmSpotOk(p)) continue
    const name = (bot.inventory.items().find((i) => SAPLING.test(i.name)) || {}).name
    if (await plantSapling(p, j)) {
      house.farm = [...farmSpots(), { x: p.x, y: p.y, z: p.z, type: name.replace('_sapling', ''), t: Date.now() }]
      saveHouse()
      planted++
    }
  }
  if (planted) log(`Planted ${planted} sapling${planted === 1 ? '' : 's'} on my tree farm (${farmSpots().length} in all)`)
  return planted
}
// A grown tree on the farm (its trunk stands where the sapling was), nearest first.
function farmTree () {
  if (!house || !farmSpots().length) return null
  const me = bot.entity.position
  const given = (p) => { const bt = badTrees.get(`${p.x},${p.y},${p.z}`); return bt && Date.now() - bt.t < 300000 } // (couldn't get to it lately)
  return farmSpots().map((f) => new Vec3(f.x, f.y, f.z)).filter((p) => isLog(bot.blockAt(p)) && p.distanceTo(me) < 96 && isTree(p) && !given(p))
    .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))[0] || null
}
// After cutting a farm tree: a new sapling in its place.
async function replant (base, j) {
  if (!farmSpots().some((f) => f.x === base.x && f.y === base.y && f.z === base.z)) return
  if (!saplingCount()) { log('No sapling left to plant again on my farm'); return }
  const b = bot.blockAt(base)
  if (b && b.boundingBox !== 'empty') return
  if (await plantSapling(base, j)) log(`Planted a new sapling at ${fmt(base)}`)
}
async function getWood (want, j) {
  if (typeof inHouse === 'function' && house) await leaveHouse(j)
  const goal = logCount() + want
  const started = Date.now()
  const woodRange = tuner.get('woodRange')
  const logs0 = logCount()
  try { return await getWoodInner(want, j, goal, started, woodRange) } finally {
    // score: logs a minute (20 a minute = 1), for jobs of 4 logs or more that weren't stopped
    const mins = (Date.now() - started) / 60000
    if (!j.cancelled && want >= 4) tuner.reward('woodRange', Math.min(1, (logCount() - logs0) / Math.max(mins, 0.25) / 20), `${logCount() - logs0} logs in ${mins.toFixed(1)} min`)
  }
}
async function getWoodInner (want, j, goal, started, woodRange) {
  while (!j.cancelled && logCount() < goal && Date.now() - started < 420000) {
    await sleep(20)
    // a tree it was cutting when something stopped it (monsters, night, a "stop"): finish that one first,
    // so no half tree is left hanging in the air
    let base = null
    unfinishedTrees = unfinishedTrees.filter((u) => Date.now() - u.t < 900000 && u.tries < 3 && (!bot.blockAt(u.base.offset(0, 1, 0)) || treeLogs(u.base).length > 0))
    const me0 = bot.entity.position
    const u = unfinishedTrees.filter((t) => t.base.distanceTo(me0) < 32 && (weapon() || !mobsNear(64, FIGHT).some((e) => e.position.distanceTo(t.base) < 16)))
      .sort((a, b) => a.base.distanceTo(me0) - b.base.distanceTo(me0))[0]
    if (u) { base = u.base; u.tries++; log(`Finishing the tree I started at ${fmt(base)}`) }
    // grown trees on its farm next, before walking off to the woods
    // what is left of a tree it was just cutting (a giant tree's real trunk, logs beside the cut ones)
    if (!base) { base = remnantNear(32); if (base) log(`Finishing the rest of a tree at ${fmt(base)}`) }
    if (!base) { base = farmTree(); if (base) log(`Cutting a tree on my farm at ${fmt(base)}`) }
    if (!base) base = findTree(woodRange)
    // none in sight: a wood it remembers first
    if (!base && !j.cancelled) {
      const w = memory.woodNear(200)
      if (w) {
        bot.chat(`Going to the ${w.kind.replace(/_/g, ' ')} wood I remember at ${w.x} ${w.z}.`)
        await goTo({ x: w.x, y: null, z: w.z }, j, 6, 4).catch(() => {})
        base = findTree(32)
        if (!base) memory.woodGone(w)
      }
    }
    // none in sight: walk off up to 3 times (about 50 blocks each, a different way each time) and look again
    for (let hop = 0; !base && hop < 3 && !j.cancelled; hop++) {
      if (hop === 0) bot.chat('No trees right here: looking further away.')
      const a = Math.random() * Math.PI * 2 + hop * 2.1
      const me = bot.entity.position
      await goTo({ x: Math.round(me.x + Math.cos(a) * 50), y: null, z: Math.round(me.z + Math.sin(a) * 50) }, j, 6, 3).catch(() => {})
      base = findTree()
    }
    if (!base) { bot.chat('No trees near me (64 blocks).'); return false }
    if (!unfinishedTrees.some((t) => t.base.equals(base))) unfinishedTrees.push({ base, t: Date.now(), tries: 0 })
    const got = await chopTree(base, j)
    if (!j.cancelled && (got <= 0 || treeLogs(base).length === 0)) unfinishedTrees = unfinishedTrees.filter((t) => !t.base.equals(base))
    if (!j.cancelled && treeLogs(base).length === 0) await replant(base, j)
    if (got <= 0 && !j.cancelled) badTrees.set(`${base.x},${base.y},${base.z}`, { t: Date.now(), logs: treeLogCount(base) })
  }
  return logCount() >= goal
}
// After a wood job (once it has answered): trees it left half cut (chased off by monsters) don't stay
// hanging in the air. At most 3 minutes; never to a tree with monsters at it when it has no weapon.
async function tidyTrees (j) {
  const tidyUntil = Date.now() + 180000
  let tidyRemnants = 0
  while (!j.cancelled && Date.now() < tidyUntil) {
    const me = bot.entity.position
    const t = unfinishedTrees.filter((u) => Date.now() - u.t < 900000 && u.tries < 3 && u.base.distanceTo(me) < 96 && treeLogs(u.base).length > 0 &&
      (weapon() || !mobsNear(64, FIGHT).some((e) => e.position.distanceTo(u.base) < 16))).sort((a, b) => a.base.distanceTo(me) - b.base.distanceTo(me))[0]
    if (!t) {
      // logs left standing beside ones it cut (giant trees): those too, a few times at most
      const r = remnantNear(64)
      if (!r || tidyRemnants >= 6 || (weapon() ? false : mobsNear(64, FIGHT).some((e) => e.position.distanceTo(r) < 16))) break
      tidyRemnants++
      log(`Going back to finish the rest of a tree at ${fmt(r)}`)
      if ((await chopTree(r, j)) <= 0) tidyRemnants += 2
      continue
    }
    t.tries++
    log(`Going back to finish the tree I left at ${fmt(t.base)}`)
    const got = await chopTree(t.base, j)
    if (!j.cancelled && (got <= 0 || treeLogs(t.base).length === 0)) unfinishedTrees = unfinishedTrees.filter((u) => u !== t)
  }
}


// ---------- crafting: tools ----------
const countItem = (re) => bot.inventory.items().filter((i) => (typeof re === 'string' ? i.name === re : re.test(i.name))).reduce((n, i) => n + i.count, 0)
const hasItem = (name) => countItem(name) > 0
async function waitFor (test, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (test()) return true; await sleep(100) }
  return test()
}
// Craft `times` times (each gives the recipe's amount). table: a crafting table block, or null (2x2 grid).
// On 26.1 the crafted item sometimes shows up seconds late, or the bot's idea of its inventory goes out of
// step with the server's (v1 found this). Never craft again right away (that wasted materials); wait up to
// 6 s, and if it still isn't there, rejoin the server fresh and carry on with the job.
async function craftItem (name, times = 1, table = null) {
  const item = bot.registry.itemsByName[name]
  const recipe = bot.recipesFor(item.id, null, 1, table)[0]
  if (!recipe) throw new Error(`I don't have the things to make ${name.replace(/_/g, ' ')}`)
  const before = countItem(name)
  try {
    await bot.craft(recipe, times, table)
  } catch (e) {
    log(`Crafting ${name}: ${e.message}`)
  }
  if (await waitFor(() => countItem(name) > before, 6000)) { log(`Made ${name}`); return }
  rejoin(`made ${name} but it never showed up in my inventory`)
  throw new Error('rejoining')
}
// Leave and come back (start-v2.bat starts it again); the job in hand is picked up again after joining.
const RESUME_FILE = require('path').join(__dirname, '..', 'resume.json')
function rejoin (why) {
  log(`Out of step with the server (${why}): rejoining`)
  try { require('fs').writeFileSync(RESUME_FILE, JSON.stringify({ job: job && job.name, who: job && job.who, t: Date.now() })) } catch (e) {}
  bot.chat('Hold on, my inventory got mixed up. I will rejoin and carry on.')
  if (job) job.cancelled = true
  setTimeout(() => { bot.quit('rejoining'); setTimeout(() => process.exit(0), 1000) }, 500)
}
// Logs -> planks of the same wood, as many as needed.
async function makePlanks (needed) {
  while (countItem(/_planks$/) < needed) {
    const logItem = bot.inventory.items().find((i) => /_log$/.test(i.name) && bot.registry.itemsByName[i.name.replace(/_log$/, '_planks')])
    if (!logItem) throw new Error('I have no logs left for planks')
    await craftItem(logItem.name.replace(/_log$/, '_planks'), 1)
  }
}
async function makeSticks (needed) {
  while (countItem('stick') < needed) {
    await makePlanks(2)
    await craftItem('stick', 1)
  }
}
// Put the crafting table down near it: any free spot (air or grass/flowers) with solid ground under
// it, within reach, not where it stands (on slopes and in forests "right beside it" is often not free).
async function placeTable () {
  const me = feetPos()
  const spots = []
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -1; dy <= 1; dy++) {
    if (!dx && !dz) continue
    const p = me.offset(dx, dy, dz)
    const cell = at(p); const ground = at(p, 0, -1, 0)
    if (!cell || !(cell.boundingBox === 'empty' && !isWater(cell) && !isLava(cell))) continue
    if (!solid(ground) || underPlayer(p) || !inReach(ground)) continue
    spots.push(p)
  }
  spots.sort((a, b) => a.distanceTo(me) - b.distanceTo(me) + (Math.abs(a.y - me.y) - Math.abs(b.y - me.y)))
  for (const p of spots.slice(0, 8)) {
    const table = bot.inventory.items().find((i) => i.name === 'crafting_table')
    if (!table) break
    await bot.equip(table, 'hand')
    try { await bot.placeBlock(at(p, 0, -1, 0), new Vec3(0, 1, 0)) } catch (e) {}
    if (await waitFor(() => (at(p) || {}).name === 'crafting_table', 1500)) return at(p)
  }
  throw new Error("I couldn't find a spot to put the crafting table")
}
// Break the crafting table again and take it along.
async function takeTable (table, j) {
  for (let k = 0; k < 3; k++) {
    const t = bot.blockAt(table.position)
    if (!t || t.name !== 'crafting_table') break
    if (k > 0 || !inReach(t) || inTheWay(t)) { bot.pathfinder.setMovements(calmMoves()); try { await walk(new goals.GoalNear(t.position.x, t.position.y, t.position.z, 1), 8000) } catch (e) {} bot.pathfinder.setMovements(moves) }
    await holdBestToolFor(t)
    await bot.dig(t, true).catch((e) => log(`Taking my crafting table: ${e.message}`))
  }
  await pickUpItems(table.position.offset(0.5, 0, 0.5), j, 4)
  if (!hasItem('crafting_table')) log('I lost the crafting table')
}
async function atTable (j, work) {
  // (a table standing near, the house one, is used first: no second table)
  const near = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 40 })
  if (near) {
    if (!inReach(near) || inTheWay(near)) await goTo({ x: near.position.x, y: near.position.y, z: near.position.z }, j, 2, 3).catch(() => {})
    const t2 = bot.blockAt(near.position)
    if (t2 && t2.name === 'crafting_table' && inReach(t2)) return await work(t2)
  }
  if (!hasItem('crafting_table')) { await makePlanks(4); await craftItem('crafting_table', 1) }
  const table = await placeTable()
  try { await work(table) } finally { if (!j.cancelled) await takeTable(table, j) }
}
// Stone it can mine without going into a cave: a stone block with open sky above one of its sides.
function findSurfaceStone (maxDist = 48) {
  const ids = ['stone', 'cobblestone'].map((n) => bot.registry.blocksByName[n].id)
  const me = bot.entity.position
  const surface = (p) => {
    if (p.y < DEEP_Y || underPlayer(p) || nearLava(p)) return false
    return [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => {
      const n = p.offset(dx, dy, dz)
      const b = bot.blockAt(n)
      return b && b.boundingBox === 'empty' && !isWater(b) && !isLava(b) && (openSky(n) || openSky(n.offset(0, -2, 0))) // (a cliff face or ravine wall too: not in a cave)
    })
  }
  // (checked while searching: the nearest stone is mostly underground, so a plain "nearest 400" misses it)
  const ok = bot.findBlocks({ matching: ids, useExtraInfo: (b) => surface(b.position), maxDistance: maxDist, count: 40 })
  ok.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  return ok
}
const badStone = new Map() // stone it couldn't mine, skipped for 5 minutes
// blocks it put down to climb, pillar or bridge (see the placeBlock wrapper); taken back when left standing free
const SCAFFOLD = /^(dirt|coarse_dirt|cobblestone|cobbled_deepslate|netherrack|[a-z_]+_planks)$/
const scaffolds = []
// left standing free: 2 or more sides open (air or water) - a pillar or a bridge, not a hole it filled
function standsFree (p) {
  let open = 0
  for (const [dx, dz] of SIDES) { const n = bot.blockAt(p.offset(dx, 0, dz)); if (n && (n.boundingBox === 'empty' || isWater(n))) open++ }
  return open >= 2
}
// Only from where it stands (no walking back to them, no going down to tidy): blocks in reach at or above its
// feet, never the one it stands on. Pillars it climbed stay on the list until it passes by them on the ground.
const tidyable = (s) => {
  const f = feetPos()
  if (s.p.y < f.y || (s.p.x === f.x && s.p.z === f.z)) return false
  const eye = bot.entity.position.offset(0, 1.62, 0)
  return s.p.offset(0.5, 0.5, 0.5).distanceTo(eye) <= 4.4 && standsFree(s.p) && (bot.blockAt(s.p) || {}).name === s.name
}
async function takeBackScaffolds (j, maxMs = 60000, walkTo = true) {
  const started = Date.now()
  let n = 0
  const me = () => bot.entity.position
  const left = scaffolds.filter((s) => s.p.distanceTo(me()) < 32)
  left.sort((a, b) => b.p.y - a.p.y) // top first (a pillar from the top down)
  for (const s of left) {
    if (j.cancelled || Date.now() - started > maxMs) break
    const b = bot.blockAt(s.p)
    const i = scaffolds.indexOf(s)
    if (!b || b.name !== s.name || !standsFree(s.p)) { if (i >= 0) scaffolds.splice(i, 1); continue }
    const feet = feetPos()
    if (s.p.equals(feet.offset(0, -1, 0))) continue // (standing on it)
    if (!walkTo && !tidyable(s)) continue
    if (walkTo && me().distanceTo(s.p.offset(0.5, 0.5, 0.5)) > 4.2) {
      bot.pathfinder.setMovements(calmMoves())
      try { await walk(new goals.GoalNear(s.p.x, s.p.y, s.p.z, 3), 15000) } catch (e) {}
      bot.pathfinder.setMovements(moves)
    }
    if (me().distanceTo(s.p.offset(0.5, 0.5, 0.5)) <= 4.5 && !s.p.equals(feetPos().offset(0, -1, 0))) {
      try { await bot.dig(bot.blockAt(s.p), true); n++ } catch (e) { log(`Taking back a ${s.name}: ${e.message}`) }
    }
    if (i >= 0 && scaffolds.indexOf(s) >= 0) scaffolds.splice(scaffolds.indexOf(s), 1)
  }
  if (n) log(`Took back ${n} block(s) I had put down to climb or bridge`)
  return n
}
const digStats = { n: 0, took: 0, expect: 0 }
let digTimeSwapped = false
// a block of its house (walls, roof, windows, door, bed, chest, table, floor, and the ground under it)
function houseBlock (p) {
  if (!(house && house.built && p)) return false
  if (p.x >= house.x0 && p.x <= house.x0 + 4 && p.z >= house.z0 && p.z <= house.z0 + 4 && p.y >= house.y - 12 && p.y <= house.y + 4) return true
  // the plot wall (and its door)
  if (house.wall && house.wall.cells && onRing(null, p.x, p.z) && p.y >= house.y - 4 && p.y <= house.y + 10) return true
  // the farm's fence and water
  const f = house.farmPlot
  if (f && p.y === f.y + 1 && p.x >= f.x1 - 1 && p.x <= f.x2 + 1 && p.z >= f.z1 - 1 && p.z <= f.z2 + 1 && (p.x < f.x1 || p.x > f.x2 || p.z < f.z1 || p.z > f.z2)) return true
  if (f && f.water && p.x === f.water.x && p.z === f.water.z && p.y === f.y) return true
  if (f && p.y === f.y && p.x >= f.x1 && p.x <= f.x2 && p.z >= f.z1 && p.z <= f.z2) return true // (the field itself)
  // the storage shed (walls, roof, door, chests, signs and the ground under it) once it is built
  const b = house.shed && shedBox()
  return !!(b && p.x >= b.x1 && p.x <= b.x2 && p.z >= b.z1 && p.z <= b.z2 && p.y >= house.y - 3 && p.y <= house.y + 3)
}
// The storage shed around the 4 chests: walls x0+5..x0+13, z0-4..z0-1, 2 high, a flat roof, a door in
// the front (north) wall; inside, the chests along the back with their signs facing the aisle.
// (small, joined to the house's east wall: inside 2 x 4, walls 2 high, roof lower than the house's)
// the cells right in front of and behind each door (house and storage room), feet and head high
function doorwayCell (p) {
  if (!house || !house.built) return false
  const doors = [housePlan(house).door]
  if (house.shed) doors.push(shedPlan().door)
  return doors.some((d) => p.x === d.x && Math.abs(p.z - d.z) === 1 && (p.y === d.y || p.y === d.y + 1))
}
function shedBox () { return house ? { x1: house.x0 + 4, x2: house.x0 + 7, z1: house.z0, z2: house.z0 + 5 } : null }
function shedPlan () {
  const b = shedBox(); const y = house.y
  const door = new Vec3(house.x0 + 5, y + 1, b.z1)
  const walls = []; const roof = []
  for (const dy of [1, 2]) for (let x = b.x1; x <= b.x2; x++) for (let z = b.z1; z <= b.z2; z++) {
    if (x !== b.x1 && x !== b.x2 && z !== b.z1 && z !== b.z2) continue
    if (x === door.x && z === door.z) continue
    if (x === b.x1 && z <= house.z0 + 4) continue // (the house's own east wall)
    walls.push(new Vec3(x, y + dy, z))
  }
  for (let x = b.x1; x <= b.x2; x++) for (let z = b.z1; z <= b.z2; z++) roof.push(new Vec3(x, y + 3, z))
  const inside = []
  for (let x = b.x1 + 1; x < b.x2; x++) for (let z = b.z1 + 1; z < b.z2; z++) inside.push(new Vec3(x, y + 1, z))
  return { walls, roof, door, inside, torch: new Vec3(b.x1 + 1, y + 2, b.z2 - 1) }
}
const shedMissing = () => { if (!house || !house.shed) return []; const pl = shedPlan(); return [...pl.walls, ...pl.roof, ...pl.inside.map((q) => q.offset(0, -1, 0))].filter((p) => { const b = bot.blockAt(p); return b && b.boundingBox === 'empty' }) }
// Before any building: clear the footprint and a 1-block margin (trees, leaves, bushes, grass, flowers,
// bumps of earth) up to 5 above the floor, and level it: holes in the floor filled with dirt, so every
// wall starts on the same flat floor (Faze: clear the area before building).
async function prepareSite (box, y, j, keep = /chest|_sign$|_door$|torch|_bed$|furnace|crafting_table/) {
  const plankName = house ? `${house.type}_planks` : null
  bot.chat('Clearing the area.')
  const cells = []
  for (let x = box.x1 - 1; x <= box.x2 + 1; x++) for (let z = box.z1 - 1; z <= box.z2 + 1; z++) for (let dy = 6; dy >= 1; dy--) cells.push(new Vec3(x, y + dy, z))
  let dug = 0
  for (const p of cells) {
    if (j.cancelled) return
    const b = bot.blockAt(p)
    if (!b || b.name === 'air' || b.name === 'cave_air' || keep.test(b.name) || (plankName && b.name === plankName) || isWater(b) || isLava(b) || !b.diggable) continue
    if (house && p.x >= house.x0 && p.x <= house.x0 + 4 && p.z >= house.z0 && p.z <= house.z0 + 4) continue // (never the house itself)
    if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4) await goTo({ x: p.x, y: y + 1, z: p.z }, j, 3, 2).catch(() => {})
    await holdBestToolFor(b).catch(() => {})
    try { await bot.dig(b, true); dug++ } catch (e) {}
  }
  await pickUpItems(new Vec3((box.x1 + box.x2) / 2, y + 1, (box.z1 + box.z2) / 2), j, 8)
  bot.chat('Levelling the ground.')
  let filled = 0
  for (let x = box.x1 - 1; x <= box.x2 + 1; x++) for (let z = box.z1 - 1; z <= box.z2 + 1; z++) for (const dy of [-1, 0]) {
    if (j.cancelled) return
    const p = new Vec3(x, y + dy, z); const b = bot.blockAt(p)
    if (!b || b.boundingBox === 'block') continue
    if (!hasItem('dirt')) await takeFromStorage('dirt', 16, j).catch(() => {})
    const fill = hasItem('dirt') ? 'dirt' : (hasItem('cobblestone') ? 'cobblestone' : null)
    if (!fill) break
    if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4) await goTo({ x: p.x, y: y + 1, z: p.z }, j, 3, 2).catch(() => {})
    if (await placeAt(p, fill).catch(() => false)) filled++
  }
  log(`Site ready: cleared ${dug} blocks, filled ${filled}`)
}
// ---------- plot sites: where a new part of its plot goes ----------
// the ground height at x,z near height y (the top solid block that isn't a tree)
function groundAt (x, z, y) {
  for (let yy = y + 6; yy >= y - 6; yy--) { const b = bot.blockAt(new Vec3(x, yy, z)); if (b && b.boundingBox === 'block' && !/leaves|_log$/.test(b.name)) return { y: yy, b } }
  return null
}
const boxesTouch = (a, b, gap = 1) => a.x1 - gap <= b.x2 && a.x2 + gap >= b.x1 && a.z1 - gap <= b.z2 && a.z2 + gap >= b.z1
function plotBoxes () {
  const out = []
  if (house) out.push({ x1: house.x0, x2: house.x0 + 4, z1: house.z0, z2: house.z0 + 4 })
  if (house && house.shed) out.push(shedBox())
  if (house && house.chests) for (const c of house.chests) out.push({ x1: c.x, x2: c.x, z1: c.z, z2: c.z })
  for (const k of ['farmPlot', 'pen']) if (house && house[k]) out.push(house[k])
  if (house && house.mine) out.push({ x1: house.mine.x - 3, x2: house.mine.x + 3, z1: house.mine.z - 3, z2: house.mine.z + 3 })
  return out
}
// a w x d square near home (10-20 blocks from its middle) on fairly flat, dry ground, away from the other parts
function pickSite (w, d) {
  const c = housePlan(house).center; const y0 = house.y
  let best = null
  for (let r = 9; r <= 21; r += 3) for (let a = 0; a < 16; a++) {
    const ang = a * Math.PI / 8
    const x1 = Math.round(c.x + Math.cos(ang) * r - w / 2); const z1 = Math.round(c.z + Math.sin(ang) * r - d / 2)
    const box = { x1, x2: x1 + w - 1, z1, z2: z1 + d - 1 }
    if (plotBoxes().some((o) => boxesTouch(box, o, 2))) continue
    const hs = []; let bad = false; let trees = 0
    for (let x = x1 - 1; x <= box.x2 + 1 && !bad; x++) for (let z = z1 - 1; z <= box.z2 + 1 && !bad; z++) {
      const g = groundAt(x, z, y0)
      if (!g) { bad = true; break }
      for (let dy = 0; dy <= 1; dy++) { const b = bot.blockAt(new Vec3(x, g.y + dy, z)); if (isWater(b) || isLava(b)) bad = true }
      if (isWater(bot.blockAt(new Vec3(x, g.y + 1, z)))) bad = true
      if (/_log$/.test((bot.blockAt(new Vec3(x, g.y + 1, z)) || {}).name || '')) trees++
      hs.push(g.y)
    }
    if (bad) continue
    const sorted = hs.slice().sort((a, b) => a - b); const mid = sorted[sorted.length >> 1]
    const off = hs.reduce((s2, h) => s2 + Math.abs(h - mid), 0)
    if (sorted[sorted.length - 1] - sorted[0] > 3) continue
    const score = off + trees * 4 + r
    if (!best || score < best.score) best = { box, y: mid, score }
  }
  return best
}
// a fence round the outside of box (one block out), a gate in the side nearest the house
async function fenceRing (box, y, j) {
  const type = house.type
  const ring = []
  for (let x = box.x1 - 1; x <= box.x2 + 1; x++) for (let z = box.z1 - 1; z <= box.z2 + 1; z++) if (x < box.x1 || x > box.x2 || z < box.z1 || z > box.z2) ring.push(new Vec3(x, y + 1, z))
  const c = housePlan(house).center
  const gate = ring.filter((p) => (p.x === box.x1 - 1 || p.x === box.x2 + 1) !== (p.z === box.z1 - 1 || p.z === box.z2 + 1)).sort((a, b) => a.distanceTo(c) - b.distanceTo(c))[0]
  // (the middle of that side)
  const mid = gate.x === box.x1 - 1 || gate.x === box.x2 + 1 ? new Vec3(gate.x, y + 1, Math.round((box.z1 + box.z2) / 2)) : new Vec3(Math.round((box.x1 + box.x2) / 2), y + 1, gate.z)
  const fences = ring.filter((p) => !p.equals(mid))
  const need = fences.filter((p) => !/_fence$/.test((bot.blockAt(p) || {}).name || '')).length
  const plankName = `${type}_planks`
  const planksNeed = Math.ceil(Math.max(0, need - countItem(`${type}_fence`)) / 3) * 4 + 2 + 6
  if (countItem(plankName) < planksNeed) {
    await takeFromStorage(`${type}_log`, Math.ceil(planksNeed / 4) + 1, j).catch(() => {})
    if (countItem(`${type}_log`) * 4 + countItem(plankName) < planksNeed) await getWood(Math.ceil(planksNeed / 4) + 2, j)
    await makePlanksOf(type, planksNeed).catch((e) => log(`Planks: ${e.message}`))
  }
  if (j.cancelled) return null
  await makeSticks(Math.ceil(need / 3) * 2 + 4).catch(() => {})
  await withTable(j, async (t) => {
    while (countItem(`${type}_fence`) < need) { const b = countItem(`${type}_fence`); await craftItem(`${type}_fence`, 1, t).catch(() => {}); if (countItem(`${type}_fence`) <= b) break }
    if (!hasItem(`${type}_fence_gate`) && !/_fence_gate$/.test((bot.blockAt(mid) || {}).name || '')) await craftItem(`${type}_fence_gate`, 1, t).catch(() => {})
  })
  for (const p of fences) {
    if (j.cancelled) return null
    if (/_fence$/.test((bot.blockAt(p) || {}).name || '')) continue
    if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4) await goTo({ x: p.x, y: p.y, z: p.z }, j, 2, 2).catch(() => {})
    await placeAt(p, `${type}_fence`).catch(() => {})
  }
  if (hasItem(`${type}_fence_gate`)) { await goTo({ x: mid.x, y: mid.y, z: mid.z }, j, 2, 2).catch(() => {}); await placeAt(mid, `${type}_fence_gate`).catch(() => {}) }
  return { gate: { x: mid.x, y: mid.y, z: mid.z } }
}
// ---------- personality and the wall round its plot ----------
// Each bot has a personality in its base file (home.json: personality). It picks the look of its wall
// from it: the same code, a different wall per bot.
const PERSONALITIES = {
  practical: { th: 'ใช้งานได้จริง', wall: 'cobblestone', post: 'cobblestone', postUp: 1, torchEvery: 6, why: 'plain cobblestone: strong, cheap, easy to mend' },
  cosy: { th: 'อบอุ่น', wall: 'PLANKS', post: 'LOG', postUp: 1, torchEvery: 5, why: 'warm wood planks with log posts' },
  proud: { th: 'ภูมิใจในตัวเอง', wall: 'cobblestone', post: 'LOG', postUp: 2, torchEvery: 4, why: 'stone with tall log towers at the corners and lots of light' },
  tidy: { th: 'เป็นระเบียบ', wall: 'cobblestone', post: 'LOG', postUp: 1, torchEvery: 6, why: 'neat stone with a wooden post every few blocks' }
}
function personality () {
  if (!house) return { name: 'practical', ...PERSONALITIES.practical }
  if (!house.personality) { house.personality = { name: 'practical', words: ['practical', 'tidy', 'careful'] }; saveHouse() }
  const name = PERSONALITIES[house.personality.name] ? house.personality.name : 'practical'
  return { name, ...PERSONALITIES[name] }
}
function wallStyle () {
  const pz = personality(); const t = house.type
  const fix = (m) => m.replace('PLANKS', `${t}_planks`).replace('LOG', `${t}_log`)
  return { ...pz, wall: fix(pz.wall), post: fix(pz.post) }
}
// ---------- the plot layout (planned first, saved in home.json: layout) ----------
// A tidy grid round the house: one straight main path east-west in front of the house; the farm and
// the animal pen in a row on the far side of it; the mine entrance at the foot of the hill (15+ blocks
// from the house); short straight paths from the main path to each door and gate; the wall's door at
// the end of the main path.
function planLayout () {
  const h = house; const zm = h.z0 - 4 // (main path: 4 north of the house front)
  const f = h.farmPlot
  const pen = h.pen || (f ? { x1: f.x2 + 3, x2: f.x2 + 9, z1: f.z1, z2: f.z1 + 6, y: f.y } : null)
  const c = housePlan(h).center
  // mine: on the far side of the main path, 15+ from the house, beside the pen
  const mine = h.layout && h.layout.mine ? h.layout.mine : { x: (pen ? pen.x2 + 4 : h.x0 + 4), z: Math.round(c.z - 16) }
  const spurs = []
  const door = housePlan(h).door; spurs.push({ to: 'house', x: door.x, z1: zm, z2: door.z - 1 })
  if (h.shed) { const d = shedPlan().door; spurs.push({ to: 'storage', x: d.x, z1: zm, z2: d.z - 1 }) }
  if (f && f.gate) spurs.push({ to: 'farm', x: f.gate.x + 1, z1: f.gate.z, z2: zm })
  if (pen) spurs.push({ to: 'pen', x: Math.round((pen.x1 + pen.x2) / 2), z1: pen.z2 + 2, z2: zm })
  spurs.push({ to: 'mine', x: mine.x, z1: mine.z + 2, z2: zm })
  h.layout = { mainPath: { z: zm, x1: f ? f.x1 - 1 : h.x0 - 10, x2: Math.max(h.x0 + 12, pen ? pen.x2 + 2 : 0) }, pen, mine, spurs, t: Date.now() }
  saveHouse()
  return h.layout
}
// ---------- the wall: round the land it can use ----------
// The land inside: from the house, every column whose ground is near the plot's height (not the sea,
// not the hill, within the planned box). The wall runs round its edge, so it follows the foot of the
// hill and the top of the shore instead of cutting through them.
function plotRect () {
  const bs = plotBoxes().filter((b) => !(house.mine && b.x1 === house.mine.x - 3))
  if (house.farmPlot) { const f = house.farmPlot; bs.push({ x1: f.x1 - 1, x2: f.x2 + 1, z1: f.z1 - 1, z2: f.z2 + 1 }) }
  const L = house.layout
  if (L && L.pen) bs.push({ x1: L.pen.x1 - 1, x2: L.pen.x2 + 1, z1: L.pen.z1 - 1, z2: L.pen.z2 + 1 })
  if (L && L.mine) bs.push({ x1: L.mine.x - 2, x2: L.mine.x + 2, z1: L.mine.z - 2, z2: L.mine.z + 2 })
  return { x1: Math.min(...bs.map((b) => b.x1)) - 3, x2: Math.max(...bs.map((b) => b.x2)) + 3, z1: Math.min(...bs.map((b) => b.z1)) - 3, z2: Math.max(...bs.map((b) => b.z2)) + 3 }
}
function planWall () {
  const r = plotRect(); const y0 = house.y
  const key = (x, z) => x + ',' + z
  const built = [{ x1: house.x0, x2: house.x0 + 4, z1: house.z0, z2: house.z0 + 4 }]; if (house.shed) built.push(shedBox())
  const ok = (x, z) => { if (x < r.x1 || x > r.x2 || z < r.z1 || z > r.z2) return false; if (built.some((b) => x >= b.x1 && x <= b.x2 && z >= b.z1 && z <= b.z2)) return true; const g = groundAt(x, z, y0); if (!g || g.y < y0 - 2 || g.y > y0 + 3) return false; return !isWater(bot.blockAt(new Vec3(x, g.y + 1, z))) && !isWater(g.b) }
  // flood from the house
  const c = housePlan(house).center; const start = [Math.floor(c.x), Math.floor(c.z)]
  const land = new Set([key(...start)]); const q = [start]
  while (q.length) {
    const [x, z] = q.pop()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const k = key(x + dx, z + dz); if (!land.has(k) && ok(x + dx, z + dz)) { land.add(k); q.push([x + dx, z + dz]) } }
  }
  // holes inside (a pit, the farm water) are inside too
  const outside = new Set(); const q2 = []
  for (let x = r.x1 - 1; x <= r.x2 + 1; x++) for (const z of [r.z1 - 1, r.z2 + 1]) { outside.add(key(x, z)); q2.push([x, z]) }
  for (let z = r.z1; z <= r.z2; z++) for (const x of [r.x1 - 1, r.x2 + 1]) { outside.add(key(x, z)); q2.push([x, z]) }
  while (q2.length) {
    const [x, z] = q2.pop()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const nx = x + dx; const nz = z + dz; const k = key(nx, nz); if (nx < r.x1 - 1 || nx > r.x2 + 1 || nz < r.z1 - 1 || nz > r.z2 + 1 || outside.has(k) || land.has(k)) continue; outside.add(k); q2.push([nx, nz]) }
  }
  for (let x = r.x1; x <= r.x2; x++) for (let z = r.z1; z <= r.z2; z++) if (!outside.has(key(x, z))) land.add(key(x, z))
  // the wall: land cells with a non-land cell all round them (8 ways): a closed ring
  const wall = []
  for (const k of land) { const [x, z] = k.split(',').map(Number); let edge = false; for (let dx = -1; dx <= 1 && !edge; dx++) for (let dz = -1; dz <= 1; dz++) if ((dx || dz) && !land.has(key(x + dx, z + dz))) { edge = true; break } if (edge) wall.push([x, z]) }
  // the door: where the main path meets the wall, at its east end
  const zm = house.layout ? house.layout.mainPath.z : house.z0 - 4
  const row = wall.filter(([, z]) => z === zm).sort((a, b) => b[0] - a[0])
  const door = row.length ? { x: row[0][0], z: zm, out: { x: 1, z: 0 } } : null
  return { rect: r, cells: wall, door }
}
const wallRect = () => house && house.wall && house.wall.rect
let wallSetCache = null; let wallInsideCache = null
function wallSets () {
  const w = house && house.wall
  if (!w || !w.cells) return null
  if (wallSetCache && wallSetCache.src === w.cells) return wallSetCache
  const set = new Set(w.cells.map(([x, z]) => x + ',' + z))
  // inside: flood from the house up to the wall
  const c = housePlan(house).center; const start = [Math.floor(c.x), Math.floor(c.z)]; const r = w.rect
  const inside = new Set([start.join(',')]); const q = [start]
  while (q.length) { const [x, z] = q.pop(); for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const nx = x + dx; const nz = z + dz; const k = nx + ',' + nz; if (nx < r.x1 || nx > r.x2 || nz < r.z1 || nz > r.z2 || inside.has(k) || set.has(k)) continue; inside.add(k); q.push([nx, nz]) } }
  wallSetCache = { src: w.cells, set, inside }
  return wallSetCache
}
const onRing = (r, x, z) => { const ws = wallSets(); return !!ws && ws.set.has(x + ',' + z) }
const inPlot = (p) => { const ws = wallSets(); return !!ws && ws.inside.has(Math.floor(p.x) + ',' + Math.floor(p.z)) }
function wallDoor () { return house.wall && house.wall.door }
// the natural ground under a wall column: the top solid block that is not the wall itself (its
// cobblestone, posts, torches), leaves or a log. (Counting the wall as ground made each run of the job
// build the wall higher: the jagged top.)
function wallGround (x, z) {
  const st = wallStyle(); const y0 = house.y
  // (below the lowest wall block in the column: a dirt block it left on top of the wall isn't ground)
  let from = y0 + 9
  for (let y = y0 - 8; y <= y0 + 9; y++) { const b = bot.blockAt(new Vec3(x, y, z)); if (b && (b.name === st.wall || b.name === st.post)) { from = y - 1; break } }
  for (let y = from; y >= y0 - 8; y--) {
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b || b.boundingBox !== 'block' || /leaves|_log$/.test(b.name) || b.name === st.wall || b.name === st.post) continue
    return { y, b }
  }
  return null
}
// the ring in order, each next column beside the last
function wallOrder (cols) {
  const order = []; const left = new Map(cols.map((c) => [c.x + ',' + c.z, c]))
  let cur = [...cols].sort((a, b) => a.x - b.x || a.z - b.z)[0]
  while (cur) {
    order.push(cur); left.delete(cur.x + ',' + cur.z)
    let next = null
    for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) { const n = left.get((cur.x + dx) + ',' + (cur.z + dz)); if (n) { next = n; break } }
    const last = order[order.length - 1]
    cur = next || [...left.values()].sort((a, b) => Math.hypot(a.x - last.x, a.z - last.z) - Math.hypot(b.x - last.x, b.z - last.z))[0]
  }
  return order
}
// each column of the wall: 3 blocks high from the natural ground (Faze)
// (was: up to 2 above the highest ground within 2 blocks
// (so nothing jumps over from the slope of the hill), then smoothed round the ring: a low spot between
// two higher ones is raised, and every flat run of the top is at least 4 long, so the top is a clean
// line with even steps, no single blocks sticking up or missing.
function wallColumns () {
  const ws = wallSets(); if (!ws) return []
  const y0 = house.y; const raw = []; const d = wallDoor()
  const isWall = (x, z) => ws.set.has(x + ',' + z)
  for (const [x, z] of house.wall.cells) {
    const g = wallGround(x, z)
    if (!g) continue
    let top = g.y
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) { if (isWall(x + dx, z + dz)) continue; const n = wallGround(x + dx, z + dz); if (n && n.y <= y0 + 8) top = Math.max(top, n.y) }
    const nWall = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => isWall(x + dx, z + dz))
    const corner = nWall.length === 2 && !(nWall[0][0] === -nWall[1][0] && nWall[0][1] === -nWall[1][1])
    raw.push({ x, z, base: g.y + 1, top: Math.min(top + 2, y0 + 8), corner, door: !!d && d.x === x && d.z === z })
  }
  // Faze: 3 blocks high everywhere (the clear strip by it keeps mobs from stepping over)
  for (const c of raw) c.top = c.base + 2
  const cols = wallOrder(raw); const n = cols.length
  if (n < 8) return cols
  const at = (i) => cols[((i % n) + n) % n]
  // no single-column dips in the top
  for (let i = 0; i < n; i++) if (at(i).top < at(i - 1).top && at(i).top < at(i + 1).top) at(i).top = Math.min(at(i - 1).top, at(i + 1).top)
  for (const c of cols) c.top = Math.max(c.top, c.base + 1)
  return cols
}
// wall blocks above where the top should be (old jagged bits) and torches no longer on top
function wallExtra () {
  const st = wallStyle(); const out = []
  for (const c of wallColumns()) {
    if (c.door) continue
    const up = c.corner ? st.postUp : 0
    for (let y = c.top + 1 + up; y <= c.top + 8; y++) {
      const b = bot.blockAt(new Vec3(c.x, y, c.z)); if (!b) continue
      if (b.name === st.wall || b.name === st.post || /^(dirt|cobblestone)$/.test(b.name) || (TORCH.test(b.name) && y !== c.top + 1 + up)) out.push(b.position)
    }
  }
  return out
}
// the ground 2 blocks each side of the wall: a lone lump (a block higher than every block round it:
// its climbing blocks, a dirt pillar) goes, a lone hole (lower than every block round it) is filled.
// Only single blocks: the slope and the hill stay as they are.
function wallStripFix () {
  const ws = wallSets(); if (!ws) return { cut: [], fill: [] }
  const cut = []; const fill = []; const seen = new Set()
  const ok = (x, z) => !ws.set.has(x + ',' + z) && !houseBlock(new Vec3(x, house.y, z)) && !(farmBox() && x >= farmBox().x1 - 1 && x <= farmBox().x2 + 1 && z >= farmBox().z1 - 1 && z <= farmBox().z2 + 1)
  for (const [wx, wz] of house.wall.cells) {
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      const x = wx + dx; const z = wz + dz; const k = x + ',' + z
      if (seen.has(k) || !ok(x, z)) continue
      seen.add(k)
      const g = wallGround(x, z); if (!g || g.y < house.y - 2 || g.y > house.y + 6 || isWater(bot.blockAt(new Vec3(x, g.y + 1, z)))) continue
      const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([a, b]) => !ws.set.has((x + a) + ',' + (z + b))).map(([a, b]) => wallGround(x + a, z + b)).filter(Boolean).map((q) => q.y)
      if (nb.length < 2) continue
      if (g.y > Math.max(...nb) && /dirt|grass_block|cobblestone|gravel|stone|andesite|diorite|granite|_planks$/.test(g.b.name)) cut.push(g.b.position)
      else if (g.y < Math.min(...nb)) fill.push(new Vec3(x, g.y + 1, z))
    }
  }
  return { cut, fill }
}
// leaves (and the parts of trees) round the wall: within 2 blocks of it and up to 3 above its top
function wallLeaves () {
  const out = []; const seen = new Set()
  for (const c of wallColumns()) {
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let y = c.base; y <= c.top + 3; y++) {
      const p = new Vec3(c.x + dx, y, c.z + dz); const k = p.toString(); if (seen.has(k)) continue; seen.add(k)
      const b = bot.blockAt(p); if (b && /leaves$/.test(b.name)) out.push(p)
    }
  }
  return out
}
function wallMissing () {
  if (!house || !house.wall || !house.wall.cells) return []
  const st = wallStyle(); const out = []
  for (const c of wallColumns()) {
    if (c.door) continue
    // (anything in the wall's place that isn't the wall: air, a torch, leaves, a dirt lump)
    for (let y = c.base; y <= c.top; y++) { const b = bot.blockAt(new Vec3(c.x, y, c.z)); if (b && b.name !== st.wall && b.name !== st.post) out.push({ p: new Vec3(c.x, y, c.z), item: c.corner ? st.post : st.wall }) }
  }
  return out
}
// the strip 2 blocks wide each side of the wall: a lone block standing up (one it or someone put there)
// is a step for a mob: it goes. The land itself is never dug (the wall is made taller by slopes instead).
function wallStripBumps () {
  const ws = wallSets(); if (!ws) return []
  const out = []
  for (const c of wallColumns()) {
    if (c.door) continue
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      const x = c.x + dx; const z = c.z + dz
      if (ws.set.has(x + ',' + z) || (Math.abs(dx) && Math.abs(dz))) continue
      if (houseBlock(new Vec3(x, c.base, z))) continue
      // only blocks something put there (cobblestone, planks, a stray dirt pillar): natural ground,
      // slopes and hills stay as they are (the wall is made taller beside them instead)
      for (let y = c.top; y >= c.base; y--) {
        const b = bot.blockAt(new Vec3(x, y, z))
        if (!b || b.boundingBox !== 'block') continue
        const placed = /cobblestone|_planks$|^dirt$|gravel|sand$|andesite|diorite|granite/.test(b.name) && !solid(bot.blockAt(new Vec3(x, y + 1, z))) && !solid(bot.blockAt(new Vec3(x - 1, y, z))) + !solid(bot.blockAt(new Vec3(x + 1, y, z))) + !solid(bot.blockAt(new Vec3(x, y, z - 1))) + !solid(bot.blockAt(new Vec3(x, y, z + 1))) >= 3
        if (placed) out.push(b.position)
        break
      }
    }
  }
  const seen = new Set(); return out.filter((p) => { const k = p.toString(); if (seen.has(k)) return false; seen.add(k); return true })
}
async function walkPlotDoor (j, goingIn) {
  const d = wallDoor(); if (!d) return false
  const y = house.wall.doorY
  const door = new Vec3(d.x, y, d.z); const outside = door.offset(d.out.x, 0, d.out.z); const inside = door.offset(-d.out.x, 0, -d.out.z)
  doorWalking++
  try {
    for (let k = 0; k < 3 && inPlot(feetPos()) !== goingIn && !j.cancelled; k++) {
      const from = goingIn ? outside : inside; const to = goingIn ? inside : outside
      await goTo({ x: from.x, y: from.y, z: from.z }, j, 0, 2, true).catch(() => {})
      const b = bot.blockAt(door)
      if (b && /_door$/.test(b.name) && String(b.getProperties().open) !== 'true') { await bot.activateBlock(b).catch(() => {}); await sleep(300) }
      await bot.lookAt(to.offset(0.5, 1.6, 0.5), true)
      bot.setControlState('forward', true)
      await waitFor(() => { const p = feetPos(); return p.x === to.x && p.z === to.z }, 2500)
      bot.setControlState('forward', false)
    }
  } finally { doorWalking-- }
  const ok = inPlot(feetPos()) === goingIn
  const b = bot.blockAt(door)
  if (ok && b && /_door$/.test(b.name) && String(b.getProperties().open) === 'true') await bot.activateBlock(b).catch(() => {})
  log(`Plot door: ${goingIn ? 'in' : 'out'}${ok ? '' : ' (failed)'}`)
  return ok
}
// every tree inside the plot (and on the wall line): the whole tree, logs then its leaves, nothing left floating
async function clearPlotTrees (j) {
  const ws = wallSets(); if (!ws) return 0
  const mine = (p) => ws.inside.has(p.x + ',' + p.z) || ws.set.has(p.x + ',' + p.z)
  let trees = 0; const failed = new Set()
  bot.chat('Cutting down every tree inside my plot (whole trees, leaves too).')
  for (let k = 0; k < 60 && !j.cancelled; k++) {
    const logs = bot.findBlocks({ matching: (b) => b && /_log$/.test(b.name), maxDistance: 48, count: 400 }).filter((p) => mine(p) && !failed.has(p.x + ',' + p.z) && !houseBlock(p))
    if (!logs.length) break
    // the bottom log of the nearest trunk
    logs.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))
    let base = logs[0]; while (/_log$/.test((bot.blockAt(base.offset(0, -1, 0)) || {}).name || '')) base = base.offset(0, -1, 0)
    if (!bot.inventory.items().some((i) => /_axe$/.test(i.name))) await ensureTools(j)
    const got = await chopTree(base, j).catch(() => 0)
    if (got <= 0 && /_log$/.test((bot.blockAt(base) || {}).name || '')) { failed.add(base.x + ',' + base.z); continue }
    trees++
    await clearLeavesNear(base, j)
  }
  // leaves still hanging in the plot (from trees cut before), within reach as it walks round
  await clearLeavesNear(null, j)
  log(`Cleared ${trees} trees from my plot`)
  house.wall.treesCleared = !bot.findBlocks({ matching: (b) => b && /_log$/.test(b.name), maxDistance: 48, count: 400 }).some((p) => mine(p) && !houseBlock(p)); saveHouse()
  return trees
}
async function clearLeavesNear (base, j) {
  const ws = wallSets()
  // (not leaves of a tree outside the plot that hang over the wall: those stay with their tree)
  const outsideLogs = bot.findBlocks({ matching: (b) => b && /_log$/.test(b.name), maxDistance: 48, count: 800 }).filter((p) => !ws.inside.has(p.x + ',' + p.z) && !ws.set.has(p.x + ',' + p.z))
  const leaves = bot.findBlocks({ matching: (b) => b && /leaves$/.test(b.name), maxDistance: base ? 8 : 40, count: 600, point: base || undefined })
    .filter((p) => (ws.inside.has(p.x + ',' + p.z) || ws.set.has(p.x + ',' + p.z)) && !outsideLogs.some((q) => q.distanceTo(p) <= 4))
  let n = 0; const t0 = Date.now()
  for (const p of leaves.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))) {
    if (j.cancelled || n > 300 || Date.now() - t0 > 180000) break
    const b = bot.blockAt(p); if (!b || !/leaves$/.test(b.name)) continue
    // (from the ground under it: it never climbs up for a leaf; ones out of reach decay by themselves)
    if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.5) { const g = groundAt(p.x, p.z, house.y); if (!g || p.y - g.y > 5) continue; await goTo({ x: p.x, y: g.y + 1, z: p.z }, j, 2, 1).catch(() => {}) }
    if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.5) continue
    try { await bot.dig(b, true); n++ } catch (e) {}
  }
  if (base) await pickUpItems(base, j, 6)
  return n
}
// (its own wall cells are 'house' to the dig guard: the wall job may dig them, the pathfinder still can't)
async function buildWall (j) {
  // walking round the plot it never digs a trench or leaves a dirt step (those were its own path-finder's)
  const keep = moves; const tidy = makeMovements(); tidy.canDig = false; tidy.allow1by1towers = false; tidy.scafoldingBlocks = []; tidy.allowParkour = false
  moves = tidy; bot.pathfinder.setMovements(tidy); houseDigOK++; tidyWalking++
  const t0 = Date.now()
  try { return await buildWall0(j) } finally { houseDigOK--; tidyWalking--; moves = keep; bot.pathfinder.setMovements(keep); log(`Wall job took ${Math.round((Date.now() - t0) / 1000)} s`) }
}
async function buildWall0 (j) {
  if (!house || !house.built) throw new Error('I have no house yet')
  const st = wallStyle()
  if (!house.layout) { planLayout(); bot.chat('Planned my plot: main path, farm, pen and mine in a tidy row.') }
  if (!house.wall || !house.wall.cells) {
    const w = planWall()
    if (!w.door) throw new Error('my main path never meets the wall line')
    house.wall = { rect: w.rect, cells: w.cells, door: w.door, style: st.name, building: true }
    const dg = groundAt(w.door.x, w.door.z, house.y); house.wall.doorY = dg ? dg.y + 1 : house.y + 1
    saveHouse(); wallSetCache = null
    bot.chat(`I'm ${st.name} (${st.th}), so my wall will be ${st.why}. It goes round the foot of the hill and along the top of the shore: ${w.cells.length} blocks long.`)
  }
  house.wall.building = true; saveHouse()
  // trees inside first (whole trees)
  if (!house.wall.treesCleared) await clearPlotTrees(j)
  if (j.cancelled) return false
  bot.chat('Clearing round the wall line: leaves, lumps and holes.')
  // where to stand for a block of the wall: a free spot within 3 blocks of it, inside the plot or
  // on the cleared strip outside (through the plot door), never in the block itself, eyes in reach
  const tried = new Set()
  const reach = async (p) => {
    const eyeD = () => bot.entity.position.offset(0, 1.6, 0).distanceTo(p.offset(0.5, 0.5, 0.5))
    const inIt = () => { const f = feetPos(); return f.x === p.x && f.z === p.z && (f.y === p.y || f.y + 1 === p.y) }
    if (eyeD() <= 4.5 && !inIt()) return true
    const ws = wallSets(); const spots = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      const x = p.x + dx; const z = p.z + dz; const k = x + ',' + z
      if ((!dx && !dz) || ws.set.has(k) || tried.has(k)) continue
      const g = wallGround(x, z); if (!g || isWater(bot.blockAt(new Vec3(x, g.y + 1, z))) || houseBlock(new Vec3(x, g.y + 1, z))) continue
      if (solid(bot.blockAt(new Vec3(x, g.y + 1, z))) || solid(bot.blockAt(new Vec3(x, g.y + 2, z)))) continue
      const e = new Vec3(x + 0.5, g.y + 2.6, z + 0.5); if (e.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.3) continue
      spots.push({ x, z, y: g.y + 1, inside: ws.inside.has(k), d: e.distanceTo(bot.entity.position) })
    }
    spots.sort((a, b) => (b.inside - a.inside) || a.d - b.d)
    for (const s of spots.slice(0, 3)) {
      await goTo(s, j, 0, 1).catch(() => {})
      if (eyeD() <= 4.5 && !inIt()) return true
      tried.add(s.x + ',' + s.z)
    }
    log(`Wall: can't get in reach of ${fmt(p)} (${spots.length} spots to stand on, from ${fmt(feetPos())})`)
    return false
  }
  // trees touching the wall (outside ones too: only those within 2 blocks of it), then leaves
  const nearWall = (p) => [...Array(81).keys()].some((i) => wallSets().set.has((p.x + (i % 9) - 4) + ',' + (p.z + Math.floor(i / 9) - 4)))
  // (logs of outside trees within 2 of the wall: the parts it can reach from inside)
  const t0 = Date.now()
  const lg = bot.findBlocks({ matching: (b) => b && /_log$/.test(b.name), maxDistance: 64, count: 600 }).filter((p) => nearWall(p))
  for (const p of lg.sort((q, r) => r.y - q.y)) {
    if (j.cancelled || Date.now() - t0 > 240000) break
    const b = bot.blockAt(p); if (!b || !/_log$/.test(b.name)) continue
    if (!(await reach(p))) continue
    await holdBestToolFor(b).catch(() => {}); await bot.dig(b, true).catch(() => {})
  }
  let leaf = 0
  const nearestOrder = (list) => { const out = []; let at = bot.entity.position; const left = [...list]; while (left.length) { left.sort((q, r) => q.distanceTo(at) - r.distanceTo(at)); const n = left.shift(); out.push(n); at = n } return out }
  for (const p of nearestOrder(wallLeaves())) {
    if (j.cancelled) return false
    if (Date.now() - t0 > 420000) { log('Leaves round the wall: time is up, the rest next round'); break }
    const b = bot.blockAt(p); if (!b || !/leaves$/.test(b.name)) continue
    if (!(await reach(p))) continue
    try { await bot.dig(b, true); leaf++ } catch (e) {}
  }
  // old wall blocks above the new even top
  let extra = 0
  for (const p of wallExtra().sort((q, r) => r.y - q.y)) {
    if (j.cancelled) return false
    const b = bot.blockAt(p); if (!b || b.name === 'air') continue
    if (!(await reach(p))) continue
    await holdBestToolFor(b).catch(() => {}); try { await bot.dig(b, true); extra++ } catch (e) {}
  }
  // lumps off, holes filled (dirt), along both sides
  let cut = 0; let filled = 0
  for (let round = 0; round < 3 && !j.cancelled; round++) {
  const fx = wallStripFix(); if (!fx.cut.length && !fx.fill.length) break
  if (fx.fill.length && countItem('dirt') < fx.fill.length) await takeFromHouseChest('dirt', fx.fill.length - countItem('dirt') + 4, j).catch(() => {})
  for (const p of fx.cut) {
    if (j.cancelled || cut >= 150) break
    const b = bot.blockAt(p); if (!b || b.boundingBox !== 'block') continue
    if (!(await reach(p))) continue
    await holdBestToolFor(b).catch(() => {}); try { await bot.dig(b, true); cut++ } catch (e) {}
  }
  for (const p of fx.fill) {
    if (j.cancelled || !countItem('dirt')) break
    if (solid(bot.blockAt(p))) continue
    if (!(await reach(p))) continue
    if (await placeAt(p, 'dirt').catch(() => false)) filled++
  }
  }
  // plants and the like on the wall line itself
  for (const c of wallColumns()) {
    if (j.cancelled) return false
    for (let y = c.base; y <= c.top + 1; y++) {
      const b = bot.blockAt(new Vec3(c.x, y, c.z))
      if (!b || b.name === 'air' || b.name === st.wall || b.name === st.post || /_door$|torch/.test(b.name) || isWater(b) || b.boundingBox === 'block') continue
      if (!(await reach(b.position))) continue
      await bot.dig(b, true).catch(() => {})
    }
  }
  await pickUpItems(bot.entity.position, j, 6).catch(() => {})
  log(`Wall line cleared: ${leaf} leaves, ${extra} old blocks over the top, ${cut} lumps cut, ${filled} holes filled`)
  // materials: all of it before the first block goes on (no half wall)
  const need = {}
  for (const m of wallMissing()) need[m.item] = (need[m.item] || 0) + 1
  for (const [item, n] of Object.entries(need)) {
    if (j.cancelled) return false
    if (countItem(item) >= n) continue
    await takeFromStorage(item, n - countItem(item) + 4, j).catch(() => {})
    if (countItem(item) < n) await takeFromHouseChest(item, n - countItem(item) + 4, j).catch(() => {})
    if (countItem(item) >= n) continue
    if (item === 'cobblestone') {
      bot.chat(`Mining ${n - countItem(item)} cobblestone for my wall.`)
      for (let t = 0; t < 3 && countItem(item) < n && !j.cancelled; t++) await mineCobble(n, j).catch((e) => log(`Stone for the wall: ${e.message}`))
    } else if (/_log$/.test(item)) await getWood(n - countItem(item) + 2, j)
    else if (/_planks$/.test(item)) { await takeFromStorage(`${house.type}_log`, Math.ceil(n / 4) + 1, j).catch(() => {}); if (countItem(`${house.type}_log`) * 4 < n) await getWood(Math.ceil(n / 4) + 2, j); await makePlanksOf(house.type, n).catch(() => {}) }
    if (countItem(item) < n) { bot.chat(`I need ${n} ${item.replace(/_/g, ' ')} for the whole wall and have ${countItem(item)}: I'll get the rest first, no half wall.`); return false }
  }
  const d = wallDoor()
  if (!bot.inventory.items().some((i) => /_door$/.test(i.name)) && !/_door$/.test((bot.blockAt(new Vec3(d.x, house.wall.doorY, d.z)) || {}).name || '')) {
    if (countItem(`${house.type}_planks`) < 6) { await takeFromStorage(`${house.type}_log`, 2, j).catch(() => {}); await makePlanksOf(house.type, 6).catch(() => {}) }
    await withTable(j, async (t) => { await craftItem(`${house.type}_door`, 1, t).catch(() => {}) })
  }
  const cols = wallColumns()
  const torchesNeed = Math.ceil(cols.length / st.torchEvery) + 2
  if (countItem('torch') < torchesNeed) await makeTorches(j, torchesNeed).catch(() => {})
  if (j.cancelled) return false
  bot.chat('Building my wall.')
  // round the ring in order (each next column is beside the last), standing inside, bottom to top
  const order = cols
  const ws = wallSets()
  const failedSpots = []
  // one block of the wall: whatever is in its place goes first (a torch, leaves, a dirt lump), then
  // the block (placeAt tries 3 faces 3 times); a spot that won't take is left for one more go at the end
  const wallBlock = async (q, item) => {
    const b = bot.blockAt(q); if (!b) return false
    if (b.name === item) return true
    if (!hasItem(item)) { log(`Out of ${item} for the wall`); return false }
    if (b.name !== 'air' && b.name !== 'cave_air' && !isWater(b)) {
      houseDigOK++; try { await holdBestToolFor(b).catch(() => {}); await bot.dig(b, true).catch(() => {}) } finally { houseDigOK-- }
    }
    return await placeAt(q, item).catch(() => false)
  }
  const standIn = (c) => { for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) if (ws.inside.has((c.x + dx) + ',' + (c.z + dz))) return { x: c.x + dx, z: c.z + dz }; return { x: c.x, z: c.z } }
  let placed = 0
  for (const c of order) {
    if (j.cancelled) break
    if (c.door) continue
    const item = c.corner ? st.post : st.wall
    const extra = c.corner ? st.postUp : 0
    const cells = []; for (let y = c.base; y <= c.top + extra; y++) cells.push(new Vec3(c.x, y, c.z))
    if (cells.every((q) => (bot.blockAt(q) || {}).name === item)) continue
    for (const q of cells) {
      if (j.cancelled) break
      if ((bot.blockAt(q) || {}).name === item) continue
      if (!(await reach(q))) { failedSpots.push({ q, item, c }); continue }
      if (await wallBlock(q, item)) placed++; else failedSpots.push({ q, item, c })
    }
  }
  // the spots that wouldn't take: once more, from the nearest inside spot
  for (const f of failedSpots) {
    if (j.cancelled) break
    tried.clear()
    if ((await reach(f.q)) && (await wallBlock(f.q, f.item))) placed++; else log(`Wall: couldn't place at ${fmt(f.q)}`)
  }
  const doorP = new Vec3(d.x, house.wall.doorY, d.z)
  const doorItem = bot.inventory.items().find((i) => /_door$/.test(i.name))
  if (doorItem && !/_door$/.test((bot.blockAt(doorP) || {}).name || '')) {
    houseDigOK++; try { for (const q of [doorP, doorP.offset(0, 1, 0)]) { const b = bot.blockAt(q); if (b && b.boundingBox === 'block') await bot.dig(b, true).catch(() => {}) } } finally { houseDigOK-- }
    if (!solid(bot.blockAt(doorP.offset(0, -1, 0)))) await placeAt(doorP.offset(0, -1, 0), st.wall).catch(() => {})
    await goTo({ x: doorP.x - d.out.x, y: doorP.y, z: doorP.z - d.out.z }, j, 0, 2, true).catch(() => {})
    await placeAt(doorP, doorItem.name).catch(() => {})
    await placeAt(doorP.offset(0, 2, 0), st.wall).catch(() => {}) // (a lintel over it)
  }
  let lit = 0; let k = 0
  for (const c of order) {
    if (j.cancelled || !countItem('torch')) break
    if (c.door) continue
    if (k++ % st.torchEvery) continue // (evenly spaced round the ring)
    const t = new Vec3(c.x, c.top + 1 + (c.corner ? st.postUp : 0), c.z)
    if (TORCH.test((bot.blockAt(t) || {}).name || '')) continue
    const si = standIn(c)
    if (bot.entity.position.distanceTo(t.offset(0.5, 0.5, 0.5)) > 4) await goTo({ x: si.x, y: c.base, z: si.z }, j, 1, 2).catch(() => {})
    if (await placeTorch(t).catch(() => false)) lit++
  }
  house.wall.building = false; house.wall.t = Date.now(); saveHouse()
  // the check before saying done: every column full to its top, nothing over it, no lumps or holes
  const miss = wallMissing().length + wallExtra().length
  const fx2 = wallStripFix(); log(`Wall check: ${wallMissing().length} missing, ${wallExtra().length} over the top, ${fx2.cut.length} lumps, ${fx2.fill.length} holes, ${wallLeaves().length} leaves`)
  bot.chat(miss ? `My wall is up, but ${miss} blocks are still missing (I'll finish it).` : `Wall done round my plot: ${cols.length} blocks long, a door at ${d.x} ${house.wall.doorY} ${d.z}, ${lit} torches on top.`)
  return true
}
// ---------- the wheat farm: 9 x 9 round one water block sunk in the middle, fenced ----------
// Field x1..x1+8, z1..z1+8 at height y (farmland), water at the centre flush with the ground (every
// tile within 4 blocks of it), a fence round the outside edge with a gate on the side facing the house
// and torches on the corner posts. It works standing on the field and never jumps on it (jumping
// tramples farmland back to dirt).
const farmBox = () => house && house.farmPlot
function farmCells () {
  const f = farmBox(); if (!f) return []
  const out = []
  for (let x = f.x1; x <= f.x2; x++) for (let z = f.z1; z <= f.z2; z++) if (!(x === f.water.x && z === f.water.z)) out.push(new Vec3(x, f.y, z))
  return out
}
function farmRing (f) {
  const ring = []
  for (let x = f.x1 - 1; x <= f.x2 + 1; x++) for (let z = f.z1 - 1; z <= f.z2 + 1; z++) if (x < f.x1 || x > f.x2 || z < f.z1 || z > f.z2) ring.push(new Vec3(x, f.y + 1, z))
  return ring
}
function farmGate (f) {
  const c = housePlan(house).center; const mx = (f.x1 + f.x2) / 2; const mz = (f.z1 + f.z2) / 2
  const sides = [new Vec3(f.x1 - 1, f.y + 1, mz), new Vec3(f.x2 + 1, f.y + 1, mz), new Vec3(mx, f.y + 1, f.z1 - 1), new Vec3(mx, f.y + 1, f.z2 + 1)]
  return sides.sort((a, b2) => a.distanceTo(c) - b2.distanceTo(c))[0]
}
const farmInside = () => {
  const f = farmBox(); if (!f) return false
  const p = feetPos(); const g = farmGate(f)
  if (p.x === g.x && p.z === g.z) return true // (in the gateway counts as inside: it walks on out)
  return p.x >= f.x1 && p.x <= f.x2 && p.z >= f.z1 && p.z <= f.z2
}
const farmField = () => { const f = farmBox(); if (!f) return false; const p = feetPos(); return p.x >= f.x1 && p.x <= f.x2 && p.z >= f.z1 && p.z <= f.z2 }
// through the farm's gate by hand (the path-finder won't open it)
async function farmGateWalk (j, goingIn) {
  const f = farmBox(); const g = farmGate(f)
  const outward = new Vec3(g.x < f.x1 ? -1 : g.x > f.x2 ? 1 : 0, 0, g.z < f.z1 ? -1 : g.z > f.z2 ? 1 : 0)
  const outside = g.plus(outward); const inside = g.minus(outward)
  doorWalking++
  try {
  for (let k = 0; k < 3 && (goingIn ? !farmField() : farmInside()) && !j.cancelled; k++) {
    const from = goingIn ? outside : inside; const to = goingIn ? inside : outside
    if (!goingIn) { bot.setControlState('jump', false) }
    await goTo({ x: from.x, y: from.y, z: from.z }, j, 0, 2, true).catch(() => {})
    const gb = bot.blockAt(g)
    if (gb && /_fence_gate$/.test(gb.name) && String(gb.getProperties().open) !== 'true') { await bot.activateBlock(gb).catch(() => {}); await sleep(300) }
    await bot.lookAt(to.offset(0.5, 1.6, 0.5), true)
    bot.setControlState('forward', true)
    await waitFor(() => { const p = feetPos(); return p.x === to.x && p.z === to.z }, 2500)
    bot.setControlState('forward', false)
  }
  } finally { doorWalking-- }
  const done = goingIn ? farmField() : !farmInside()
  log(`Farm gate: ${goingIn ? 'in' : 'out'}${done ? '' : ' (failed)'}`)
  const gb = bot.blockAt(g)
  if (done && gb && /_fence_gate$/.test(gb.name) && String(gb.getProperties().open) === 'true') await bot.activateBlock(gb).catch(() => {}) // (shut behind it, once through)
  return done
}
// walking on the field: no jumping, no parkour, no digging or placing (the farmland must stay)
let farmMoves = null
function onField (yes) {
  if (yes) {
    if (!farmMoves) { farmMoves = new Movements(bot); farmMoves.canDig = false; farmMoves.allow1by1towers = false; farmMoves.allowParkour = false; farmMoves.allowSprinting = false; farmMoves.maxDropDown = 0; farmMoves.scafoldingBlocks = [] }
    bot.pathfinder.setMovements(farmMoves)
  } else if (moves) bot.pathfinder.setMovements(moves)
}
async function getWaterBucket (j) {
  if (hasItem('water_bucket')) return true
  if (!hasItem('bucket')) {
    if (countItem('iron_ingot') < 3) {
      await takeFromStorage('iron_ingot', 3, j).catch(() => {})
      if (countItem('iron_ingot') < 3) { await takeFromStorage('raw_iron', 3 - countItem('iron_ingot'), j).catch(() => {}); await smeltIron(j, 3 - countItem('iron_ingot')).catch((e) => log(`Smelting: ${e.message}`)) }
    }
    if (countItem('iron_ingot') < 3) throw new Error('I need 3 iron for a bucket')
    await withTable(j, async (t) => { await craftItem('bucket', 1, t) })
  }
  const near = bot.findBlocks({ matching: (b) => b && b.name === 'water' && b.metadata === 0, maxDistance: 48, count: 80 })
    .filter((p) => (bot.blockAt(p.offset(0, 1, 0)) || {}).name === 'air').sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))
  for (const p of near.slice(0, 6)) {
    if (j.cancelled) return false
    bot.chat('Getting a bucket of water for my farm.')
    await goTo({ x: p.x, y: p.y + 1, z: p.z }, j, 3, 2).catch(() => {})
    const b = bot.blockAt(p)
    if (!b || b.name !== 'water' || bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4.5) continue
    await bot.equip(bot.inventory.items().find((i) => i.name === 'bucket'), 'hand').catch(() => {})
    await bot.lookAt(p.offset(0.5, 0.9, 0.5), true)
    bot.activateItem(); await sleep(400); bot.deactivateItem()
    if (await waitFor(() => hasItem('water_bucket'), 1500)) return true
  }
  return hasItem('water_bucket')
}
async function getSeeds (want, j, maxMs = 180000) {
  if (countItem('wheat_seeds') < want) await takeFromStorage('wheat_seeds', want, j).catch(() => {})
  const started = Date.now(); const tried = new Set()
  // (only grass within 32 blocks of its farm, or home: it doesn't wander off)
  const f = farmBox(); const home = f ? new Vec3(f.water.x, f.y, f.water.z) : housePlan(house).center
  while (countItem('wheat_seeds') < want && Date.now() - started < maxMs && !j.cancelled) {
    if (bot.entity.position.distanceTo(home) > 52) await goTo({ x: home.x, y: home.y + 1, z: home.z }, j, 6, 2).catch(() => {})
    const g = bot.findBlock({ matching: (b) => b && /^(short_grass|tall_grass|grass|fern)$/.test(b.name), maxDistance: 48, useExtraInfo: (b) => !tried.has(b.position.toString()) && b.position.distanceTo(home) <= 48 && !(f && b.position.x >= f.x1 - 1 && b.position.x <= f.x2 + 1 && b.position.z >= f.z1 - 1 && b.position.z <= f.z2 + 1 && false) })
    if (!g) break
    tried.add(g.position.toString())
    if (bot.entity.position.distanceTo(g.position) > 4) await goTo({ x: g.position.x, y: g.position.y, z: g.position.z }, j, 2, 2).catch(() => {})
    await bot.dig(bot.blockAt(g.position), true).catch(() => {})
    if (tried.size % 6 === 0) await pickUpItems(g.position, j, 6)
  }
  await pickUpItems(bot.entity.position, j, 6)
  return countItem('wheat_seeds')
}
// the water at the centre: a hole one deep, the source poured into it (flush, nothing over it)
async function sinkWater (f, j) {
  const w = new Vec3(f.water.x, f.y, f.water.z)
  if ((bot.blockAt(w) || {}).name === 'water' && (bot.blockAt(w) || {}).metadata === 0) return true
  await goTo({ x: w.x, y: w.y + 1, z: w.z - 2 }, j, 0, 2).catch(() => {})
  houseDigOK++
  try {
    for (const q of [w.offset(0, 2, 0), w.offset(0, 1, 0), w]) { const b = bot.blockAt(q); if (b && b.name !== 'air' && !isWater(b) && b.diggable) { await holdBestToolFor(b).catch(() => {}); await bot.dig(b, true).catch(() => {}) } }
  } finally { houseDigOK-- }
  if (!solid(bot.blockAt(w.offset(0, -1, 0)))) await placeAt(w.offset(0, -1, 0), hasItem('dirt') ? 'dirt' : 'cobblestone').catch(() => {})
  const wb = bot.inventory.items().find((i) => i.name === 'water_bucket'); if (!wb) { log('No water bucket for the farm'); return false }
  await bot.equip(wb, 'hand').catch(() => {})
  await bot.lookAt(w.offset(0.5, 0.05, 0.5), true)
  await bot.activateBlock(bot.blockAt(w.offset(0, -1, 0)), new Vec3(0, 1, 0)).catch(() => {})
  if (!(await waitFor(() => (bot.blockAt(w) || {}).name === 'water', 1500))) {
    // closer, looking straight down into the hole
    await goTo({ x: w.x, y: w.y + 1, z: w.z - 1 }, j, 0, 2, true).catch(() => {})
    await bot.lookAt(w.offset(0.5, 0.1, 0.5), true)
    bot.activateItem(); await sleep(300); bot.deactivateItem()
    await waitFor(() => (bot.blockAt(w) || {}).name === 'water', 1500)
  }
  await sleep(600)
  // any water that ended up on top: take it back up
  const up = bot.blockAt(w.offset(0, 1, 0))
  if (up && up.name === 'water' && hasItem('bucket')) { await bot.equip(bot.inventory.items().find((i) => i.name === 'bucket'), 'hand').catch(() => {}); await bot.lookAt(w.offset(0.5, 1.5, 0.5), true); bot.activateItem(); await sleep(300); bot.deactivateItem() }
  return (bot.blockAt(w) || {}).name === 'water'
}
// what it could do on the field right now (it goes in only if there is something)
function farmWork (c) {
  const b = bot.blockAt(c); const up = bot.blockAt(c.offset(0, 1, 0))
  if (!b || !up) return false
  if (/grass_block|^dirt$|dirt_path/.test(b.name)) return bot.inventory.items().some((i) => /_hoe$/.test(i.name))
  if (b.name !== 'farmland') return false
  if (up.name === 'wheat') return Number(up.getProperties().age) === 7
  if (up.name === 'air') return hasItem('wheat_seeds')
  return /short_grass|fern/.test(up.name)
}
// walking on the field by hand: straight, slow, never jumping (jumping tramples farmland); round the
// ring of stands, never across the water in the middle
async function fieldWalk (to, j) {
  const target = to.offset(0.5, 0, 0.5)
  bot.setControlState('jump', false); bot.setControlState('sprint', false)
  const t0 = Date.now()
  while (!j.cancelled && Date.now() - t0 < 5000) {
    const d = Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z)
    if (d < 0.35) break
    await bot.lookAt(new Vec3(target.x, bot.entity.position.y + 1.6, target.z), true)
    bot.setControlState('forward', true)
    await sleep(50)
  }
  bot.setControlState('forward', false)
  await sleep(150)
}
// till, sow and harvest every tile in one visit: in once, round the 8 stands (each tile within reach
// of one), out once
async function tendFarm (j) {
  const f = farmBox(); if (!f) return 0
  if (!farmCells().some(farmWork)) { log('Nothing to do on my farm right now'); return 0 }
  if (!farmField()) await farmGateWalk(j, true)
  if (!farmField()) { log("Couldn't get into my farm"); return 0 }
  let n = 0
  doorWalking++ // (the stuck check leaves it alone while it walks the field by hand)
  try {
    const cx = f.water.x; const cz = f.water.z
    const ring = [[-3, -3], [0, -3], [3, -3], [3, 0], [3, 3], [0, 3], [-3, 3], [-3, 0]].map(([dx, dz]) => new Vec3(cx + dx, f.y + 1, cz + dz))
    // start at the stand nearest where it came in
    const me = feetPos(); let k0 = 0
    ring.forEach((st, k) => { if (st.distanceTo(me) < ring[k0].distanceTo(me)) k0 = k })
    const order = ring.slice(k0).concat(ring.slice(0, k0))
    const done = new Set()
    for (const st of order) {
      if (j.cancelled) break
      const work = farmCells().filter((c) => !done.has(c.toString()) && Math.abs(c.x - st.x) <= 2 && Math.abs(c.z - st.z) <= 2 && farmWork(c))
      // (walk on to the next stand even with nothing here: it never crosses the middle)
      await fieldWalk(st, j)
      for (const c of work) {
        if (j.cancelled) break
        done.add(c.toString())
        let up = bot.blockAt(c.offset(0, 1, 0))
        if (up && (/short_grass|fern/.test(up.name) || (up.name === 'wheat' && Number(up.getProperties().age) === 7))) { await bot.dig(up, true).catch(() => {}); await sleep(120) }
        let b = bot.blockAt(c)
        if (/grass_block|^dirt$|dirt_path/.test(b.name)) {
          const hoe = bot.inventory.items().find((i) => /_hoe$/.test(i.name))
          if (hoe) {
            await bot.equip(hoe, 'hand').catch(() => {}); await bot.lookAt(c.offset(0.5, 1, 0.5), true)
            await bot.activateBlock(b, new Vec3(0, 1, 0)).catch(() => {})
            await waitFor(() => (bot.blockAt(c) || {}).name === 'farmland', 1000)
          }
        }
        b = bot.blockAt(c); up = bot.blockAt(c.offset(0, 1, 0))
        const seeds = bot.inventory.items().find((i) => i.name === 'wheat_seeds')
        if (b && b.name === 'farmland' && seeds && up && up.name === 'air') {
          await bot.equip(seeds, 'hand').catch(() => {}); await bot.lookAt(c.offset(0.5, 1, 0.5), true)
          await bot.activateBlock(b, new Vec3(0, 1, 0)).catch(() => {})
          if (await waitFor(() => (bot.blockAt(c.offset(0, 1, 0)) || {}).name === 'wheat', 1000)) n++
        }
      }
      // pick up what fell here (wheat, seeds) by stepping over the near tiles
      for (const e of Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(st) < 3)) { if (j.cancelled) break; await fieldWalk(e.position.floored(), j) }
      if (work.length) await fieldWalk(st, j)
    }
    // back to the stand by the gate, then out
    const g = farmGate(f); const inside = g.minus(new Vec3(g.x < f.x1 ? -1 : g.x > f.x2 ? 1 : 0, 0, g.z < f.z1 ? -1 : g.z > f.z2 ? 1 : 0))
    let near = ring[0]; for (const st of ring) if (st.distanceTo(inside) < near.distanceTo(inside)) near = st
    const kNear = ring.indexOf(near); const kNow = ring.findIndex((st) => st.distanceTo(feetPos()) < 1.5)
    if (kNow >= 0) { let k = kNow; const step = ((kNear - kNow + 8) % 8) <= 4 ? 1 : 7; while (k !== kNear && !j.cancelled) { k = (k + step) % 8; await fieldWalk(ring[k], j) } }
    await fieldWalk(inside, j)
  } finally { doorWalking-- }
  await farmGateWalk(j, false)
  return n
}
const ripeWheat = () => farmCells().filter((c) => { const u = bot.blockAt(c.offset(0, 1, 0)); return u && u.name === 'wheat' && Number(u.getProperties().age) === 7 }).length
const bareFarmland = () => farmCells().filter((c) => { const b = bot.blockAt(c); const u = bot.blockAt(c.offset(0, 1, 0)); return b && b.name === 'farmland' && u && u.name === 'air' }).length
async function buildFarm (j) {
  if (!house || !house.built) throw new Error('I have no house yet')
  let f = farmBox()
  if (!f) {
    const site = pickSite(11, 11) // (the field and its fence)
    if (!site) throw new Error("I couldn't find flat dry ground for a farm near my house")
    const x1 = site.box.x1 + 1; const z1 = site.box.z1 + 1
    f = { x1, x2: x1 + 8, z1, z2: z1 + 8, y: site.y, water: { x: x1 + 4, y: site.y, z: z1 + 4 } }
  }
  bot.chat(`Making a wheat farm (9 x 9 round a water block) at ${f.water.x} ${f.y} ${f.water.z}.`)
  const type = house.type
  // things first: a hoe, seeds, a bucket of water, wood for 40 fences, a gate
  if (!bot.inventory.items().some((i) => /_hoe$/.test(i.name))) {
    // (two planks of one kind for the sticks: a birch one and an oak one don't make sticks)
    if (countItem('stick') < 2 && countItem(`${house.type}_planks`) < 2) { if (!countItem(`${house.type}_log`)) await takeFromStorage(`${house.type}_log`, 2, j).catch(() => {}); await makePlanksOf(house.type, 4).catch(() => {}) }
    await makeSticks(2).catch(() => {})
    const kind = countItem('cobblestone') >= 2 ? 'stone_hoe' : `${(bot.inventory.items().find((i) => /_planks$/.test(i.name)) || { name: 'oak_planks' }).name.replace(/_planks$/, '')}_hoe`
    await withTable(j, async (t) => { await craftItem(kind, 1, t) })
  }
  const wcell = bot.blockAt(new Vec3(f.water.x, f.y, f.water.z))
  if (!(wcell && wcell.name === 'water') && !(await getWaterBucket(j).catch((e) => { log(`Water: ${e.message}`); return false }))) throw new Error("I couldn't get a bucket of water")
  if (j.cancelled) return false
  const ring = farmRing(f); const gate = farmGate(f)
  const posts = ring.filter((p) => !p.equals(gate))
  const fencesNeed = posts.filter((p) => !/_fence$/.test((bot.blockAt(p) || {}).name || '')).length
  const crafts = Math.ceil(Math.max(0, fencesNeed - countItem(`${type}_fence`)) / 3)
  const planksNeed = crafts * 4 + 2 + 4 // (+ gate, + spare)
  const sticksNeed = crafts * 2 + 4 + 2
  const totalPlanks = planksNeed + Math.ceil(Math.max(0, sticksNeed - countItem('stick')) / 4) * 2
  if (countItem(`${type}_planks`) < totalPlanks) {
    await takeFromStorage(`${type}_log`, Math.ceil(totalPlanks / 4) + 1, j).catch(() => {})
    if (countItem(`${type}_log`) * 4 + countItem(`${type}_planks`) < totalPlanks) await getWood(Math.ceil((totalPlanks - countItem(`${type}_planks`)) / 4) - countItem(`${type}_log`) + 2, j)
    await makePlanksOf(type, totalPlanks).catch((e) => log(`Planks: ${e.message}`))
  }
  if (j.cancelled) return false
  await makeSticks(sticksNeed).catch(() => {})
  await withTable(j, async (t) => {
    while (countItem(`${type}_fence`) < fencesNeed) { const b = countItem(`${type}_fence`); await craftItem(`${type}_fence`, 1, t).catch(() => {}); if (countItem(`${type}_fence`) <= b) break }
    if (!hasItem(`${type}_fence_gate`) && !/_fence_gate$/.test((bot.blockAt(gate) || {}).name || '')) await craftItem(`${type}_fence_gate`, 1, t).catch(() => {})
  })
  if (countItem('torch') < 4) await makeTorches(j, 4).catch(() => {})
  if (!hasItem('wheat_seeds')) await takeFromStorage('wheat_seeds', 64, j).catch(() => {})
  // clear and level the field, its fence line and one block round it (the first time)
  if (!house.farmPlot) await prepareSite({ x1: f.x1 - 1, x2: f.x2 + 1, z1: f.z1 - 1, z2: f.z2 + 1 }, f.y, j)
  if (j.cancelled) return false
  house.farmPlot = f; saveHouse()
  bot.chat('Sinking the water in the middle of my farm.')
  if (!(await sinkWater(f, j))) log('The farm water did not go in')
  // the fence, from inside the field (the gate last, then out through it)
  bot.chat('Fencing my farm.')
  onField(true)
  try {
    for (const p of posts.sort((a, b) => Math.atan2(a.z - f.water.z, a.x - f.water.x) - Math.atan2(b.z - f.water.z, b.x - f.water.x))) {
      if (j.cancelled) break
      if (/_fence$/.test((bot.blockAt(p) || {}).name || '')) continue
      const st = new Vec3(Math.min(Math.max(p.x, f.x1), f.x2), f.y + 1, Math.min(Math.max(p.z, f.z1), f.z2))
      if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 3.5) await goTo({ x: st.x, y: st.y, z: st.z }, j, 1, 2, true).catch(() => {})
      await placeAt(p, `${type}_fence`).catch(() => {})
    }
  } finally { onField(false) }
  const inside = gate.minus(new Vec3(gate.x < f.x1 ? -1 : gate.x > f.x2 ? 1 : 0, 0, gate.z < f.z1 ? -1 : gate.z > f.z2 ? 1 : 0))
  // the gate from outside (it can't climb the fence: walk round to it is the path-finder's job, so it
  // places the gate from inside and walks out through it)
  if (hasItem(`${type}_fence_gate`)) { await goTo({ x: inside.x, y: inside.y, z: inside.z }, j, 0, 2, true).catch(() => {}); await placeAt(gate, `${type}_fence_gate`).catch(() => {}) }
  house.farmPlot.gate = { x: gate.x, y: gate.y, z: gate.z }; saveHouse()
  // torches on the corner posts
  for (const [x, z] of [[f.x1 - 1, f.z1 - 1], [f.x2 + 1, f.z1 - 1], [f.x1 - 1, f.z2 + 1], [f.x2 + 1, f.z2 + 1]]) {
    if (j.cancelled || !countItem('torch')) break
    const t = new Vec3(x, f.y + 2, z)
    if (TORCH.test((bot.blockAt(t) || {}).name || '')) continue
    const st = new Vec3(Math.min(Math.max(x, f.x1), f.x2), f.y + 1, Math.min(Math.max(z, f.z1), f.z2))
    if (!farmField()) await farmGateWalk(j, true)
    onField(true); try { await goTo({ x: st.x, y: st.y, z: st.z }, j, 0, 2, true).catch(() => {}) } finally { onField(false) }
    await placeTorch(t).catch(() => {})
  }
  // seeds: what it has and what grass round about gives (the rest of the field fills as wheat gives more seeds)
  if (farmInside()) await farmGateWalk(j, false)
  const holes = farmCells().filter((c) => { const b = bot.blockAt(c); return b && b.boundingBox === 'empty' && !isWater(b) })
  if (holes.length) {
    if (!farmField()) await farmGateWalk(j, true)
    onField(true)
    try { for (const c of holes) { if (j.cancelled) break; await goTo({ x: c.x, y: c.y + 1, z: c.z }, j, 2, 2, true).catch(() => {}); await placeAt(c, hasItem('dirt') ? 'dirt' : 'cobblestone').catch(() => {}) } } finally { onField(false) }
  }
  if (farmInside()) await farmGateWalk(j, false)
  bot.chat('Getting wheat seeds from the grass.')
  await getSeeds(80, j)
  const sown = await tendFarm(j)
  const tiles = farmCells().filter((c) => (bot.blockAt(c) || {}).name === 'farmland').length
  bot.chat(`Farm done at ${f.x1} ${f.z1} to ${f.x2} ${f.z2}: ${tiles} farmland round the water, ${sown} planted, fenced with a gate.`)
  return true
}
// planks under the room (the aisle and under the chests): each cell from another aisle cell
async function shedFloor (j) {
  const pl = shedPlan(); const plankName = `${house.type}_planks`
  // (never under the door: a door with nothing under it pops off)
  const cells = pl.inside.map((q) => q.offset(0, -1, 0)).filter((q) => (bot.blockAt(q) || {}).name !== plankName)
  if (!cells.length) return await fixShedDoor(j)
  if (countItem(plankName) < cells.length) { await takeFromStorage(`${house.type}_log`, Math.ceil(cells.length / 4) + 1, j).catch(() => {}); await makePlanksOf(house.type, cells.length).catch(() => {}) }
  bot.chat('Putting a plank floor in my storage room.')
  let n = 0
  for (const q of cells) {
    if (j.cancelled) break
    // stand on a cell of the aisle that isn't this one
    const stand = pl.inside.filter((c) => (bot.blockAt(c) || {}).name !== 'chest' && !(c.x === q.x && c.z === q.z)).sort((a, b) => a.distanceTo(q) - b.distanceTo(q))[0]
    if (stand) await goTo({ x: stand.x, y: stand.y, z: stand.z }, j, 0, 2).catch(() => {})
    const b = bot.blockAt(q)
    if (b && b.boundingBox === 'block' && b.name !== plankName) { houseDigOK++; try { await holdBestToolFor(b).catch(() => {}); await bot.dig(b, true).catch(() => {}) } finally { houseDigOK-- } }
    if (await placeAt(q, plankName).catch(() => false)) n++
  }
  // a second go at any it missed
  for (const q of cells.filter((c) => (bot.blockAt(c) || {}).name !== plankName)) { if (j.cancelled) break; if (await placeAt(q, plankName).catch(() => false)) n++ }
  await fixShedDoor(j)
  return n
}
// the ground under the storage room's door, and the door itself
async function fixShedDoor (j) {
  const d = shedPlan().door; const under = d.offset(0, -1, 0)
  if (!solid(bot.blockAt(under))) { await goTo({ x: d.x, y: d.y, z: d.z + 1 }, j, 1, 2, true).catch(() => {}); await placeAt(under, `${house.type}_planks`).catch(() => {}) }
  if (/_door$/.test((bot.blockAt(d) || {}).name || '')) return 0
  if (!bot.inventory.items().some((i) => /_door$/.test(i.name))) {
    if (countItem(`${house.type}_planks`) < 6) await makePlanksOf(house.type, 6).catch(() => {})
    await withTable(j, async (t) => { await craftItem(`${house.type}_door`, 1, t).catch(() => {}) })
  }
  const door = bot.inventory.items().find((i) => /_door$/.test(i.name)); if (!door) return 0
  await goTo({ x: d.x, y: d.y, z: d.z + 1 }, j, 0, 2, true).catch(() => {})
  await placeAt(d, door.name).catch(() => {})
  return /_door$/.test((bot.blockAt(d) || {}).name || '') ? 1 : 0
}
// a sign over each chest, on the back wall (taking down old ones on the chests' fronts)
async function shedSigns (j) {
  const spots = storageSpots()
  for (const s of spots) {
    if (j.cancelled) return
    const old = bot.blockAt(s.p.plus(s.face))
    if (old && /_sign$/.test(old.name)) { houseDigOK++; try { await bot.dig(old, true).catch(() => {}) } finally { houseDigOK-- } }
  }
  await pickUpItems(spots[0].p, j, 4)
  const need = spots.filter((s) => !/_sign$/.test((bot.blockAt(s.sign) || {}).name || '')).length
  if (!need) return
  if (countItem(/_sign$/) < need) {
    if (countItem(/_planks$/) < 6) await makePlanks(6).catch(() => {})
    await makeSticks(1).catch(() => {})
    const sign = (bot.inventory.items().find((i) => /_planks$/.test(i.name)) || { name: 'oak_planks' }).name.replace(/_planks$/, '_sign')
    await withTable(j, async (t) => { while (countItem(/_sign$/) < need) { const b = countItem(/_sign$/); await craftItem(sign, 1, t).catch(() => {}); if (countItem(/_sign$/) <= b) break } })
  }
  for (const s of spots) {
    if (j.cancelled) return
    if (/_sign$/.test((bot.blockAt(s.sign) || {}).name || '')) continue
    const stand = s.p.plus(s.face)
    await goTo({ x: stand.x, y: stand.y, z: stand.z }, j, 1, 2).catch(() => {})
    await labelChest(s.p, s.label, s.face, s.sign).catch((e) => log(`Sign for the ${s.kind} chest: ${e.message}`))
  }
}
const shedNeedsWork = () => { if (!house || !house.shed) return false; const pl = shedPlan(); const plank = `${house.type}_planks`; return pl.inside.some((q) => (bot.blockAt(q.offset(0, -1, 0)) || {}).name !== plank) || !/_door$/.test((bot.blockAt(pl.door) || {}).name || '') || storageSpots().some((s) => !/_sign$/.test((bot.blockAt(s.sign) || {}).name || '')) }
async function buildShed (j) {
  if (!storageBuilt()) throw new Error('my storage chests come first')
  const pl = shedPlan()
  const plankName = `${house.type}_planks`
  const todo = () => [...pl.walls, ...pl.roof].filter((p) => (bot.blockAt(p) || {}).name !== plankName)
  const need = todo().length + 6 + 2 // (+ a door)
  if (countItem(plankName) < need) {
    const logName = `${house.type}_log`
    await takeFromStorage(logName, Math.ceil((need - countItem(plankName)) / 4) + 1, j).catch(() => {})
    if (countItem(logName) * 4 + countItem(plankName) < need) await getWood(Math.ceil((need - countItem(plankName)) / 4) + 2, j)
    await makePlanksOf(house.type, need).catch((e) => log(`Planks: ${e.message}`))
  }
  if (j.cancelled) return 0
  if (!bot.inventory.items().some((i) => /_door$/.test(i.name))) await withTable(j, async (t) => { await craftItem(`${house.type}_door`, 1, t).catch(() => {}) })
  bot.chat('Building a storage shed around my chests (oak walls, a roof and a door).')
  await leaveHouse(j)
  await prepareSite(shedBox(), house.y, j)
  let n = 0
  // from inside: walls (bottom row first), then the roof, then the door
  const aisle = pl.inside.filter((q) => (bot.blockAt(q) || {}).name !== 'chest') // (it can't stand on a chest's cell)
  const insideSpot = (q) => (aisle.length ? aisle : pl.inside).slice().sort((a, b) => a.distanceTo(q) - b.distanceTo(q))[0]
  const order = [...pl.walls.filter((q) => q.y === house.y + 1), ...pl.walls.filter((q) => q.y === house.y + 2)]
  for (let pass = 0; pass < 4; pass++) order.push(...pl.roof) // (roof: rows that touch a wall first, then the next, several passes)
  for (const p of order) {
    if (j.cancelled) break
    if ((bot.blockAt(p) || {}).name === plankName) continue
    const touching = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]].some(([dx, dy, dz]) => solid(bot.blockAt(p.offset(dx, dy, dz))))
    if (!touching) continue
    if (bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5)) > 4) { const st = insideSpot(p); await goTo({ x: st.x, y: st.y, z: st.z }, j, 0, 2).catch(() => {}) }
    if (await placeAt(p, plankName).catch(() => false)) n++
  }
  const door = bot.inventory.items().find((i) => /_door$/.test(i.name))
  if (door && !/_door$/.test((bot.blockAt(pl.door) || {}).name || '')) { const st = insideSpot(pl.door); await goTo({ x: st.x, y: st.y, z: st.z }, j, 0, 2).catch(() => {}); await placeAt(pl.door, door.name).catch(() => {}) }
  if (countItem('torch')) await placeTorch(pl.torch).catch(() => {})
  house.shed = { built: true, t: Date.now() }; saveHouse()
  await shedFloor(j)
  await shedSigns(j)
  const left = todo().length
  bot.chat(left ? `My storage shed is up, but ${left} blocks are still missing.` : 'Storage shed done: my chests are inside, out of the rain, behind a door.')
  return n
}
// the first solid block on the line from its eyes to the middle of this one, when that isn't the block itself
function inTheWay (block) {
  try {
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
    const mid = block.position.offset(0.5, 0.5, 0.5)
    const hit = bot.world.raycast(eye, mid.minus(eye).normalize(), eye.distanceTo(mid) + 0.5, (b) => b.boundingBox === 'block' && !/leaves/.test(b.name) ? true : b.position.equals(block.position))
    if (!hit || hit.position.equals(block.position)) return null
    return bot.blockAt(hit.position)
  } catch (e) { return null }
}
// Can it really see this block (no x-ray): a face open to air or water, and nothing solid between its eyes and it.
// Every search for ores goes through this; ore hidden in rock is not known about until it is uncovered.
function canSee (p) {
  const b = bot.blockAt(p); if (!b) return false
  const open = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => { const n = bot.blockAt(p.offset(dx, dy, dz)); return n && (n.boundingBox === 'empty' || isWater(n)) })
  if (!open) return false
  try {
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
    const mid = p.offset(0.5, 0.5, 0.5)
    const hit = bot.world.raycast(eye, mid.minus(eye).normalize(), eye.distanceTo(mid) + 0.5, (x) => x.boundingBox === 'block' || x.position.equals(p))
    return !!hit && hit.position.equals(p)
  } catch (e) { return false }
}
// house blocks missing from its plan (walls, roof; holes in the floor inside)
function houseMissing () {
  if (!house || !house.built) return []
  const plan = housePlan(house)
  const miss = []
  for (const p of [...plan.walls, ...plan.roof]) { const b = bot.blockAt(p); if (b && b.boundingBox === 'empty') miss.push({ p, item: `${house.type}_planks` }) }
  for (let x = house.x0 + 1; x <= house.x0 + 3; x++) for (let z = house.z0 + 1; z <= house.z0 + 3; z++) {
    const p = new Vec3(x, house.y, z); const b = bot.blockAt(p)
    if (b && b.boundingBox === 'empty') miss.push({ p, item: `${house.type}_planks` })
  }
  for (const p of shedMissing()) miss.push({ p, item: `${house.type}_planks` })
  return miss
}
// Inside the room: what belongs there is one bed, one chest, one furnace, one crafting table and torches.
const ROOM_OK = /_bed$|^chest$|^furnace$|^crafting_table$|torch$|_door$|^air$|^cave_air$|^light$/
function roomCells () {
  const out = []
  if (!house || !house.built) return out
  for (let x = house.x0 + 1; x <= house.x0 + 3; x++) for (let z = house.z0 + 1; z <= house.z0 + 3; z++) for (const dy of [1, 2]) out.push(new Vec3(x, house.y + dy, z))
  return out
}
// blocks in the room that don't belong (stone it stood on, a second table or furnace)
function roomClutter () {
  const seen = {}
  const out = []
  for (const p of roomCells()) {
    const b = bot.blockAt(p); if (!b) continue
    if (!ROOM_OK.test(b.name)) { out.push(b); continue }
    if (/^(furnace|crafting_table|chest)$/.test(b.name)) { if (seen[b.name]) out.push(b); else seen[b.name] = true }
  }
  return out
}
function inRoom (p) { return roomCells().some((c) => c.equals(p)) }
async function repairHouse (j) {
  const miss = houseMissing()
  // clear what doesn't belong in the room first (takes it back into its pack)
  let cleared = 0
  for (let pass = 0; pass < 3 && roomClutter().length && !j.cancelled; pass++) {
    await enterHouse(j).catch(() => {})
    for (const b of roomClutter()) {
      if (j.cancelled) break
      if (!inReach(b) || inTheWay(b)) { bot.pathfinder.setMovements(calmMoves()); try { await walk(new goals.GoalNear(b.position.x, b.position.y, b.position.z, 1), 5000) } catch (e) {} bot.pathfinder.setMovements(moves) }
      if (inTheWay(b) && pass < 2) continue // (next pass, once what is in front of it is gone)
      log(`Clearing a ${b.name} out of my house at ${fmt(b.position)}`)
      await holdBestToolFor(b).catch(() => {})
      try { await bot.dig(b, true); cleared++ } catch (e) { log(`Clearing: ${e.message}`) }
    }
    await pickUpItems(housePlan(house).center, j, 4)
  }
  if (!miss.length) return cleared
  const planks = miss.filter((m) => /_planks$/.test(m.item)).length
  if (countItem(`${house.type}_planks`) < planks) {
    if (countItem(/_log$/) * 4 < planks) await takeFromStorage(/_log$/, Math.ceil(planks / 4) + 1, j).catch(() => {})
    if (countItem(/_log$/) * 4 < planks) await getWood(Math.ceil(planks / 4) + 1, j)
    await makePlanks(planks).catch(() => {})
  }
  let fixed = 0
  await enterHouse(j).catch(() => {})
  for (const m of miss) {
    if (j.cancelled) break
    const item = m.item === 'dirt' && !hasItem('dirt') ? `${house.type}_planks` : m.item
    if (!hasItem(item)) continue
    if (bot.entity.position.distanceTo(m.p) > 4) await goTo({ x: m.p.x, y: null, z: m.p.z }, j, 3, 2).catch(() => {})
    if (await placeAt(m.p, item).catch(() => false)) fixed++
  }
  log(`Repaired my house: ${fixed} of ${miss.length} blocks`)
  return fixed
}
// near its house (the house and 6 blocks around it): never dig there (Faze: it dug a shaft through its floor)
const MINE_AWAY = 15 // a mine or any digging down starts at least this far from the house walls
// the way pointing away from the house (radians), for steps down
function awayAngle (p) { if (!house) return Math.random() * Math.PI * 2; const c = housePlan(house).center; return Math.atan2(p.z - c.z, p.x - c.x) + (Math.random() - 0.5) * 0.8 }
function nearHouse (p, r = 6) {
  return !!(house && house.built && p.x >= house.x0 - r && p.x <= house.x0 + 4 + r && p.z >= house.z0 - r && p.z <= house.z0 + 4 + r && p.y >= house.y - 20 && p.y <= house.y + 8)
}
// walk out of the house and off to a spot 14+ blocks from it, on natural dry ground
async function awayFromHouse (j) {
  const wet = () => bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 6, count: 1 }).length > 0
  if (!house || !house.built || (!nearHouse(feetPos(), MINE_AWAY) && !wet())) return
  if (inHouse()) await leaveHouse(j)
  const c = housePlan(house).center
  for (let k = 0; k < 8 && (nearHouse(feetPos(), MINE_AWAY) || wet()) && !j.cancelled; k++) {
    const a = Math.random() * Math.PI * 2
    await goTo({ x: Math.round(c.x + Math.cos(a) * 22), y: null, z: Math.round(c.z + Math.sin(a) * 22) }, j, 3, 2).catch(() => {})
  }
}
// Stone with no bare stone in sight: steps dug down at a slant (not a shaft), away from the house, until it
// has the stone; then back up the steps and the steps closed again (like going for iron).
async function mineStairs (want, j) {
  walkedTrail = []
  const old = await goToMine(j)
  if (old && feetPos().y < old.y - 3) {
    // in its mine: stone all around down there
    const before = countItem('cobblestone')
    const ids = ['stone'].map((n) => bot.registry.blocksByName[n].id)
    for (let k = 0; k < 30 && countItem('cobblestone') < want + 2 && !j.cancelled; k++) {
      const b = bot.findBlock({ matching: ids, maxDistance: 4.5, useExtraInfo: (x) => inReach(x) && !inTheWay(x) && !houseBlock(x.position) })
      if (!b) break
      await holdBestToolFor(b); await bot.dig(b, true).catch(() => {})
      await pickUpItems(b.position.offset(0.5, 0, 0.5), j, 3)
    }
    await climbBackTo(old, j)
    log(`Back up from my mine with ${countItem('cobblestone')} cobblestone`)
    if (countItem('cobblestone') > before && countItem('cobblestone') >= want) return true
  }
  if (!old) await awayFromHouse(j)
  if (j.cancelled) return false
  const start = feetPos()
  if (nearHouse(start, MINE_AWAY - 1) || !NATURAL.test((at(start, 0, -1, 0) || {}).name || '')) return false
  snapGround(start)
  log('No stone on the surface: digging steps down to the stone')
  const a = awayAngle(start)
  const target = start.offset(Math.round(Math.cos(a) * 14), -14, Math.round(Math.sin(a) * 14))
  const enough = () => countItem('cobblestone') >= want + 2 || feetPos().y <= start.y - 14 || nearHouse(feetPos())
  await stairDigTo(target, j, enough).catch((e) => log(`Steps down: ${e.message}`))
  // stone beside it at the bottom (only where nothing open or liquid is behind it)
  const feet = feetPos()
  for (const dy of [0, 1]) for (const [dx, dz] of SIDES) {
    if (j.cancelled || countItem('cobblestone') >= want + 2) break
    const b = at(feet, dx, dy, dz)
    if (!b || b.name !== 'stone') continue // (andesite, diorite, granite drop themselves, not cobblestone)
    const beyond = [at(b.position, dx, 0, dz), at(b.position, 0, 1, 0), at(b.position, 0, -1, 0)]
    if (beyond.some((x) => !x || isWater(x) || isLava(x) || x.boundingBox !== 'block')) continue
    await holdBestToolFor(b)
    await bot.dig(b, true).catch(() => {})
  }
  await pickUpItems(feet.offset(0.5, 0, 0.5), j, 3)
  await climbBackTo(start, j) // (closes the steps behind it)
  log(`Back up with ${countItem('cobblestone')} cobblestone`)
  return countItem('cobblestone') >= want
}
async function mineCobble (want, j) {
  if (countItem('cobblestone') < want) await takeFromStorage('cobblestone', want - countItem('cobblestone') + 2, j).catch(() => {})
  if (countItem('cobblestone') >= want) return true
  await awayFromHouse(j)
  const started = Date.now()
  let surfaceFails = 0
  let triedDown = false
  while (!j.cancelled && countItem('cobblestone') < want && Date.now() - started < 180000) {
    await sleep(20)
    let p = findSurfaceStone().find((q) => !nearHouse(q) && !(Date.now() - (badStone.get(`${q.x},${q.y},${q.z}`) || 0) < 300000))
    // surface stone it can't get at (6 tries): dig down for stone instead
    if (p && surfaceFails >= 6 && !triedDown) { triedDown = true; if (await mineStairs(want, j)) continue }
    if (!p) {
      // no bare stone near: steps down to the stone under the ground (2 places), then back up
      if (await mineStairs(want, j)) continue
      if (!j.cancelled && await mineStairs(want, j)) continue
      throw new Error("I couldn't dig down to stone here (water, sand or a cave in the way)")
    }
    const key = `${p.x},${p.y},${p.z}`
    const before = countItem('cobblestone')
    if (!pickMoves) { pickMoves = makeMovements(); pickMoves.canDig = false; pickMoves.allow1by1towers = false; pickMoves.scafoldingBlocks = [] }
    bot.pathfinder.setMovements(pickMoves) // walk there, don't dig to get there
    try { await walk(new goals.GoalNear(p.x, p.y, p.z, 2), 20000) } catch (e) {}
    bot.pathfinder.setMovements(moves)
    bot.pathfinder.setGoal(null) // a path-finder still busy cancels the dig ("Digging aborted")
    await sleep(200)
    const b = bot.blockAt(p)
    if (!b || !/stone/.test(b.name) || !inReach(b)) { badStone.set(key, Date.now()); surfaceFails++; continue }
    for (let tries = 0; tries < 3; tries++) {
      await holdBestToolFor(b)
      try { await bot.dig(b, true); break } catch (e) { log(`Couldn't mine stone: ${e.message}`); await sleep(300) }
    }
    await pickUpItems(p.offset(0.5, 0, 0.5), j, 4)
    if (countItem('cobblestone') <= before && (bot.blockAt(p) || {}).name !== 'air') badStone.set(key, Date.now())
  }
  return countItem('cobblestone') >= want
}
// Dig a 1x1 hole straight down (at most 10) until it reaches stone, mine the stone around the bottom,
// then build back up, filling the hole. Never into a cave, water, lava or sand/gravel.
const STONEISH = /^(stone|andesite|diorite|granite|tuff|deepslate)$/
async function mineDown (want, j) {
  // up to 3 different spots: one may have a cave, water or sand walls under it
  const tried = []
  for (let attempt = 0; attempt < 3 && !j.cancelled; attempt++) {
    if (await mineDownOnce(want, j, tried)) return true
    if (countItem('cobblestone') >= want) return true
  }
  return false
}
async function mineDownOnce (want, j, tried) {
  // sand or gravel under its feet is fine to dig; in the walls it would fall in
  const okCell = (b) => b && solid(b) && !isWater(b) && !isLava(b) && !/powder|_ore$/.test(b.name)
  const safeAround = (p) => SIDES.every(([dx, dz]) => { const s = at(p, dx, 0, dz); return s && !isWater(s) && !isLava(s) && s.boundingBox === 'block' && !/sand|gravel|powder/.test(s.name) })
  const top = feetPos()
  const usedNear = (p) => tried.some((t) => t.distanceTo(p) < 5)
  if (!NATURAL.test((at(top, 0, -1, 0) || {}).name || '') || underPlayer(top.offset(0, -1, 0)) || usedNear(top)) {
    let spot = findShelterSpot(usedNear)
    // none here (water, beach, something built): walk to drier ground further off and look again
    for (let r = 14; !spot && r <= 62 && !j.cancelled; r += 12) {
      const me = feetPos(); let far = null
      for (let k = 0; k < 16 && !far; k++) {
        const a = k / 16 * Math.PI * 2
        const x = Math.round(me.x + Math.cos(a) * r); const z = Math.round(me.z + Math.sin(a) * r)
        for (let y = me.y + 8; y > me.y - 8; y--) {
          const b = bot.blockAt(new Vec3(x, y, z))
          if (!b || b.name === 'air' || /leaves|grass$|fern|flower|bush|snow$/.test(b.name)) continue
          if (NATURAL.test(b.name) && !nearWater(b.position)) far = b.position.offset(0, 1, 0)
          break
        }
      }
      if (!far) continue
      try { await walk(new goals.GoalNear(far.x, far.y, far.z, 2), 20000) } catch (e) {}
      spot = findShelterSpot(usedNear)
    }
    if (!spot) { log('No safe ground to dig down here (water or something built nearby)'); return false }
    try { await walk(new goals.GoalBlock(spot.x, spot.y, spot.z), 15000) } catch (e) { return false }
  }
  const startY = feetPos().y
  tried.push(feetPos())
  log('No stone on the surface: digging down to the stone')
  await centerOnBlock(feetPos())
  let reached = false
  for (let k = 0; k < 10 && !j.cancelled; k++) {
    const feet = feetPos()
    const below = at(feet, 0, -1, 0); const under2 = at(feet, 0, -2, 0)
    if (STONEISH.test((below || {}).name || '')) reached = true
    if (reached && countItem('cobblestone') >= want + (startY - feet.y) + 1) break // enough, and enough to fill the hole
    const why = !okCell(below) ? `below is ${(below || {}).name}` : !okCell(under2) ? `under that is ${(under2 || {}).name}` : !safeAround(feet.offset(0, -1, 0)) ? 'open or loose walls' : feet.y - 1 < DEEP_Y ? 'too deep' : null
    if (why) { if (!reached) log(`Stopped digging down: ${why}`); break }
    await holdBestToolFor(below)
    try { await bot.dig(below, true) } catch (e) { break }
    await waitFor(() => bot.entity.onGround && feetPos().y < feet.y, 2000)
    if (STONEISH.test((at(feetPos(), 0, -1, 0) || {}).name || '')) reached = true
  }
  // mine the stone beside its feet and head (only where nothing open or liquid is behind it)
  const feet = feetPos()
  for (const dy of [0, 1]) for (const [dx, dz] of SIDES) {
    if (j.cancelled || countItem('cobblestone') >= want + (startY - feet.y)) break
    const b = at(feet, dx, dy, dz)
    if (!b || b.name !== 'stone') continue // (andesite, diorite, granite drop themselves, not cobblestone)
    const beyond = [at(b.position, dx, 0, dz), at(b.position, 0, 1, 0), at(b.position, 0, -1, 0)]
    if (beyond.some((x) => !x || isWater(x) || isLava(x) || x.boundingBox !== 'block')) continue
    await holdBestToolFor(b)
    await bot.dig(b, true).catch(() => {})
  }
  await pickUpItems(feet.offset(0.5, 0, 0.5), j, 3)
  // back up, filling the hole (dirt first, then cobblestone)
  for (let tries = 0; tries < 3 && feetPos().y < startY && !j.cancelled; tries++) await climbUp(j, startY - feetPos().y + 1, startY)
  log(`Back up with ${countItem('cobblestone')} cobblestone`)
  return reached && feetPos().y >= startY
}

// wood -> planks -> sticks -> crafting table -> wooden pickaxe -> cobblestone -> stone pickaxe + stone axe
// before a job that cuts, digs or builds: an axe and a pickaxe on it (they wear out and break). It
// takes iron ones if it has the iron, else stone ones. (No sword: the axe is its weapon.)
async function ensureTools (j) {
  const has = (re) => bot.inventory.items().some((i) => re.test(i.name))
  if (has(/_axe$/) && has(/_pickaxe$/)) return true
  bot.chat('My tools wore out: making new ones first.')
  const ironNeed = (has(/_axe$/) ? 0 : 3) + (has(/_pickaxe$/) ? 0 : 3)
  if (countItem('iron_ingot') < ironNeed) await takeFromStorage('iron_ingot', ironNeed - countItem('iron_ingot'), j).catch(() => {})
  if (countItem('iron_ingot') < ironNeed && countItem('iron_ingot') + countItem('raw_iron') < ironNeed) await takeFromStorage('raw_iron', ironNeed - countItem('iron_ingot') - countItem('raw_iron'), j).catch(() => {})
  if (countItem('iron_ingot') < ironNeed && countItem('raw_iron')) await smeltIron(j, ironNeed - countItem('iron_ingot')).catch(() => {})
  await makeSticks(6).catch(() => {})
  const iron = countItem('iron_ingot')
  if (iron >= 3 && (!has(/_pickaxe$/) || !has(/_axe$/))) {
    await withTable(j, async (t) => {
      if (!has(/_pickaxe$/) && countItem('iron_ingot') >= 3) await craftItem('iron_pickaxe', 1, t).catch(() => {})
      if (!has(/_axe$/) && countItem('iron_ingot') >= 3) await craftItem('iron_axe', 1, t).catch(() => {})
    })
  }
  if (!has(/_pickaxe$/) || !has(/_axe$/)) {
    if (countItem('cobblestone') < 6) await takeFromStorage('cobblestone', 8, j).catch(() => {})
    if (countItem('cobblestone') >= 3 && countItem('stick') >= 4) {
      await withTable(j, async (t) => {
        if (!has(/_pickaxe$/)) await craftItem('stone_pickaxe', 1, t).catch(() => {})
        if (!has(/_axe$/) && countItem('cobblestone') >= 3) await craftItem('stone_axe', 1, t).catch(() => {})
      })
    } else await makeTools(j)
  }
  return has(/_axe$/) && has(/_pickaxe$/)
}
async function makeTools (j) {
  const say = (t) => { log(t); bot.chat(t) }
  const needStone = !hasItem('stone_pickaxe') || !hasItem('stone_axe')
  if (!needStone) { say('I already have a stone pickaxe and a stone axe.'); return true }
  // wood: about 4 logs (16 planks) is enough for everything
  const planksWanted = 13
  const logsNeeded = Math.max(0, Math.ceil((planksWanted - countItem(/_planks$/)) / 4) - countItem(/_log$/))
  if (logsNeeded > 0) { say(`Getting ${logsNeeded} wood first.`); if (!(await getWood(logsNeeded, j))) throw new Error("I couldn't get enough wood") }
  if (j.cancelled) return false
  await makeSticks(6)
  // (at home there is cobblestone in the Stone chest: straight to stone tools, no wooden pickaxe first)
  if (countItem('cobblestone') < 6) await takeFromStorage('cobblestone', 8, j).catch(() => {})
  if (!hasItem('wooden_pickaxe') && !hasItem('stone_pickaxe') && countItem('cobblestone') < 3) {
    await makePlanks(3 + (hasItem('crafting_table') ? 0 : 4))
    await atTable(j, async (table) => { await craftItem('wooden_pickaxe', 1, table) })
    say('Made a wooden pickaxe.')
  }
  if (j.cancelled) return false
  const cobbleNeeded = (hasItem('stone_pickaxe') ? 0 : 3) + (hasItem('stone_axe') ? 0 : 3)
  if (countItem('cobblestone') < cobbleNeeded) { say('Mining some stone.'); await mineCobble(cobbleNeeded, j) }
  if (j.cancelled) return false
  await atTable(j, async (table) => {
    if (!hasItem('stone_pickaxe')) await craftItem('stone_pickaxe', 1, table)
    if (!hasItem('stone_axe')) await craftItem('stone_axe', 1, table)
  })
  return hasItem('stone_pickaxe') && hasItem('stone_axe')
}


// ---------- house ----------
// A small wooden house: 5x5 outside, walls 3 high, a flat roof, all one kind of wood; a door at the
// front, fence windows on the other three sides, a chest and a crafting table inside. It builds it
// standing in the middle (everything is in reach from there), so there is no scaffolding to take down.
// The spot: flat natural ground, no water or lava within 6, solid under it (no cave or ravine edge),
// no player-built or village blocks within 12, no player close by.
const HOME_FILE = require('path').join(__dirname, '..', 'home.json')
let house = null // { x0, z0, y (ground), type, built }
try { house = JSON.parse(require('fs').readFileSync(HOME_FILE, 'utf8')) } catch (e) {}
const saveHouse = () => { try { require('fs').writeFileSync(HOME_FILE, JSON.stringify(house)) } catch (e) {} }
const VILLAGE = /dirt_path|bell|composter|_bed$|hay_block|lantern|torch|chest|crafting_table|furnace|barrel|lectern|_sign$|carpet|farmland|_door$|_fence|glass/
const PLANKS_FOR_HOUSE = 92 // walls 43 + roof 25 + door 6 + fence 4 + sticks 2 + chest 8 + table 4
// cells of the house, relative to its corner (x0, z0) and the ground level y
function housePlan (h) {
  const walls = []; const windows = []; const roof = []
  const door = new Vec3(h.x0 + 2, h.y + 1, h.z0)
  const isWindow = (x, z) => (x === h.x0 && z === h.z0 + 2) || (x === h.x0 + 4 && z === h.z0 + 2) || (x === h.x0 + 2 && z === h.z0 + 4)
  for (let level = 1; level <= 3; level++) {
    for (let x = h.x0; x <= h.x0 + 4; x++) {
      for (let z = h.z0; z <= h.z0 + 4; z++) {
        if (x !== h.x0 && x !== h.x0 + 4 && z !== h.z0 && z !== h.z0 + 4) continue
        const p = new Vec3(x, h.y + level, z)
        if (x === door.x && z === door.z && level <= 2) continue
        if (level === 2 && isWindow(x, z)) { windows.push(p); continue }
        walls.push(p)
      }
    }
  }
  // roof: the outer ring first (it rests on the walls), then the inner ring, then the middle
  for (const ring of [2, 1, 0]) {
    for (let x = h.x0; x <= h.x0 + 4; x++) for (let z = h.z0; z <= h.z0 + 4; z++) {
      if (Math.max(Math.abs(x - h.x0 - 2), Math.abs(z - h.z0 - 2)) === ring) roof.push(new Vec3(x, h.y + 4, z))
    }
  }
  return { walls, windows, roof, door, center: new Vec3(h.x0 + 2, h.y + 1, h.z0 + 2),
    table: new Vec3(h.x0 + 1, h.y + 1, h.z0 + 3), chest: new Vec3(h.x0 + 3, h.y + 1, h.z0 + 3),
    bedFoot: new Vec3(h.x0 + 3, h.y + 1, h.z0 + 2), bedHead: new Vec3(h.x0 + 3, h.y + 1, h.z0 + 1),
    furnace: new Vec3(h.x0 + 1, h.y + 1, h.z0 + 1) }
}
// Find a flat spot for the house within r blocks.
function findHouseSpot (r = 40) {
  const me = feetPos()
  const ids = (test) => bot.registry.blocksArray.filter((b) => test(b.name)).map((b) => b.id)
  const wet = bot.findBlocks({ matching: ids((n) => n === 'water' || n === 'lava'), maxDistance: r + 10, count: 2000 })
  const built = bot.findBlocks({ matching: ids((n) => BUILT.test(n) || VILLAGE.test(n)), maxDistance: r + 16, count: 1000 })
  if (process.env.BOT_DEBUG) log(`[debug] house spot: ${wet.length} water/lava, ${built.length} built blocks near`)
  const players = Object.values(bot.players).filter((p) => p.entity && p.username !== bot.username).map((p) => p.entity.position)
  const ground = (x, z) => { // the top solid block of a column, near its own height
    for (let y = me.y + 8; y >= me.y - 10; y--) {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (!b) return null
      if (b.boundingBox === 'empty' || /leaves|_log$/.test(b.name)) { if (/leaves|_log$/.test(b.name)) return null; continue }
      return b
    }
    return null
  }
  let best = null; let bestD = Infinity
  for (let dx = -r; dx <= r; dx += 2) {
    for (let dz = -r; dz <= r; dz += 2) {
      const x0 = me.x + dx; const z0 = me.z + dz
      const d = Math.hypot(dx + 2, dz + 2)
      if (d > r || d >= bestD) continue
      const g = ground(x0 + 2, z0 + 2)
      if (!g || !NATURAL.test(g.name) || /sand|gravel/.test(g.name)) continue
      const y = g.position.y
      let ok = true
      // the house and one block around it: same ground level, solid 3 down, nothing above but plants
      for (let x = x0 - 1; x <= x0 + 5 && ok; x++) {
        for (let z = z0 - 1; z <= z0 + 5 && ok; z++) {
          const inside = x >= x0 && x <= x0 + 4 && z >= z0 && z <= z0 + 4
          const top = bot.blockAt(new Vec3(x, y, z))
          if (!top || !solid(top) || !NATURAL.test(top.name)) { ok = false; break }
          for (let k = 1; k <= 3; k++) if (!solid(bot.blockAt(new Vec3(x, y - k, z)))) ok = false
          for (let k = 1; k <= (inside ? 6 : 2); k++) {
            const c = bot.blockAt(new Vec3(x, y + k, z))
            if (!c || c.boundingBox !== 'empty' || isWater(c) || isLava(c)) ok = false
          }
        }
      }
      if (!ok) continue
      const c = new Vec3(x0 + 2, y, z0 + 2)
      if (wet.some((p) => p.distanceTo(c) < 8.5)) continue
      if (built.some((p) => p.distanceTo(c) < 14)) continue
      if (players.some((p) => p.distanceTo(c) < 10)) continue
      best = { x0, z0, y }; bestD = d
    }
  }
  return best
}
// Put a block of this item at p, against any solid neighbour (below first). True if it is there.
async function placeAt (p, itemName) {
  const cur = bot.blockAt(p)
  if (cur && cur.name === itemName) return true
  if (cur && cur.boundingBox !== 'empty') return false
  if (cur && cur.name !== 'air' && cur.name !== 'cave_air') { await bot.dig(cur, true).catch(() => {}) } // grass, flowers
  // Faces it can see from where it stands first: Paper refuses a click on a face turned away from the
  // player (the top of a wall, seen from inside the house, when putting the roof on).
  const eye = bot.entity.position.offset(0, bot.entity.height * 0.9, 0)
  const seen = ([dx, dy, dz]) => { const c = p.offset(0.5 + dx * 0.5, 0.5 + dy * 0.5, 0.5 + dz * 0.5); return (eye.x - c.x) * -dx + (eye.y - c.y) * -dy + (eye.z - c.z) * -dz > 0.05 }
  const faces = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].sort((a, b) => seen(b) - seen(a))
  for (let tries = 0; tries < 3; tries++) {
    const has = () => bot.inventory.items().some((i) => i.name === itemName)
    // (after a refused click the stack can be missing from its inventory for a few seconds)
    if (!has() && !(await waitFor(has, tries ? 3000 : 600))) return false
    // each solid neighbour in turn (one side can be refused where another works)
    for (const [dx, dy, dz] of faces) {
      const ref = bot.blockAt(p.offset(dx, dy, dz))
      if (!solid(ref) || /_door$|chest|crafting_table|_bed$/.test(ref.name)) continue
      // (looked up again each time: after a refused click the old stack is gone until the server resends it)
      const it = bot.inventory.items().find((i) => i.name === itemName)
      if (!it) { await waitFor(() => bot.inventory.items().some((i) => i.name === itemName), 3000); continue }
      let why = ''
      try { await bot.equip(it, 'hand'); await bot.lookAt(p.offset(0.5, 0.5, 0.5), true); await bot.placeBlock(ref, new Vec3(-dx, -dy, -dz)) } catch (e) { why = e.message }
      if (await waitFor(() => { const b = bot.blockAt(p); return b && b.boundingBox !== 'empty' || /_door$|_fence$/.test((b || {}).name || '') }, 800)) return true
      if (process.env.BOT_DEBUG) log(`[debug] place ${itemName} at ${fmt(p)} against ${ref.name} ${dx},${dy},${dz}: ${why || 'not there'}`)
    }
    await sleep(300)
  }
  const b = bot.blockAt(p)
  return !!b && b.name !== 'air'
}
// Logs of one kind -> that kind of planks
async function makePlanksOf (type, needed) {
  while (countItem(`${type}_planks`) < needed) {
    if (!hasItem(`${type}_log`)) throw new Error(`I have no ${type.replace(/_/g, ' ')} logs left`)
    await craftItem(`${type}_planks`, 1)
  }
}
// n planks of ONE kind (crafting won't mix oak and birch for one item)
async function planksOfOneKind (n) {
  const kinds = {}
  for (const i of bot.inventory.items()) {
    const m = i.name.match(/^(.*)_(planks|log)$/); if (!m) continue
    kinds[m[1]] = (kinds[m[1]] || 0) + (m[2] === 'log' ? 4 : 1) * i.count
  }
  for (const [t, c] of Object.entries(kinds)) if (countItem(`${t}_planks`) >= n) return t
  const best = Object.entries(kinds).sort((a, b) => b[1] - a[1])[0]
  if (!best || best[1] < n) throw new Error(`I don't have ${n} planks of one kind of wood`)
  await makePlanksOf(best[0], n)
  return best[0]
}
async function buildHouse (j) {
  keepPlanks = true
  try { return await buildHouseNow(j) } finally { keepPlanks = false }
}
const HOUSE_SPARE = 8 // extra planks, for blocks the server refuses or that drop
async function buildHouseNow (j) {
  const say = (t) => { log(t); bot.chat(t) }
  if (house && house.built) { say(`I already have a house at ${house.x0 + 2} ${house.y + 1} ${house.z0 + 2}.`); return true }
  // 1) wood: enough of one kind (the most common one around)
  const logTypes = () => { const m = {}; for (const i of bot.inventory.items()) if (/_log$/.test(i.name)) m[i.name.replace(/_log$/, '')] = (m[i.name.replace(/_log$/, '')] || 0) + i.count; return m }
  const plankTypes = () => { const m = {}; for (const i of bot.inventory.items()) if (/_planks$/.test(i.name)) m[i.name.replace(/_planks$/, '')] = (m[i.name.replace(/_planks$/, '')] || 0) + i.count; return m }
  const woodOf = (t) => (logTypes()[t] || 0) * 4 + (plankTypes()[t] || 0)
  const bestType = () => { const all = new Set([...Object.keys(logTypes()), ...Object.keys(plankTypes())]); let b = null; for (const t of all) if (!b || woodOf(t) > woodOf(b)) b = t; return b }
  // planks already placed (a house half built) count too
  const plan0 = house ? housePlan(house) : null
  const placed = plan0 ? [...plan0.walls, ...plan0.roof].filter((p) => /_planks$/.test((bot.blockAt(p) || {}).name || '')).length : 0
  const need = () => PLANKS_FOR_HOUSE + HOUSE_SPARE - placed - (hasItem('crafting_table') ? 4 : 0)
  let type = house && house.type ? house.type : bestType()
  for (let round = 0; round < 4 && !j.cancelled && (!type || woodOf(type) < need()); round++) {
    const missing = Math.ceil((need() - (type ? woodOf(type) : 0)) / 4)
    say(`Getting ${missing} more logs for the house.`)
    await getWood(missing, j)
    if (!house || !house.type) type = bestType()
  }
  if (j.cancelled) return false
  if (!type || woodOf(type) < need()) throw new Error(`I couldn't get enough of one kind of wood (${need()} planks)`)
  // 2) the spot (kept if it was half built already)
  if (!house) {
    let spot = findHouseSpot(40)
    if (!spot) { say('No good flat spot here: looking a bit further away.'); spot = findHouseSpot(64) }
    // still none (hills, water): walk off about 50 blocks (3 different ways) and look again
    for (let hop = 0; !spot && hop < 3 && !j.cancelled; hop++) {
      say('No flat dry spot here: looking somewhere else.')
      const a = Math.random() * Math.PI * 2 + hop * 2.1; const me = bot.entity.position
      await goTo({ x: Math.round(me.x + Math.cos(a) * 50), y: null, z: Math.round(me.z + Math.sin(a) * 50) }, j, 6, 3).catch(() => {})
      spot = findHouseSpot(48)
    }
    if (j.cancelled) return false
    if (!spot) throw new Error('there is no flat dry spot near here, away from water and buildings')
    house = { x0: spot.x0, z0: spot.z0, y: spot.y, type, built: false }
    saveHouse()
  }
  house.type = type; saveHouse()
  const plan = housePlan(house)
  say(`Building a ${type.replace(/_/g, ' ')} house at ${plan.center.x} ${plan.center.y} ${plan.center.z}.`)
  // 3) everything it will need, made before it starts (one table, taken back after)
  await makePlanksOf(type, Math.min(need(), woodOf(type)))
  if (countItem('stick') < 2) await craftItem('stick', 1)
  await atTable(j, async (table) => {
    if (!hasItem(`${type}_door`) && (bot.blockAt(plan.door) || {}).name !== `${type}_door`) await craftItem(`${type}_door`, 1, table)
    if (countItem(`${type}_fence`) < 3) await craftItem(`${type}_fence`, 1, table)
    if (!hasItem('chest') && (bot.blockAt(plan.chest) || {}).name !== 'chest') await craftItem('chest', 1, table)
  })
  if (j.cancelled) return false
  // 4) stand in the middle
  await goTo({ x: plan.center.x, y: plan.center.y, z: plan.center.z }, j, 0)
  if (j.cancelled) return false
  await centerOnBlock(plan.center, 3000)
  if (!feetPos().equals(plan.center)) throw new Error("I couldn't get to the middle of the house spot")
  // 5) walls (layer by layer, the windows before the layer above), roof
  const planks = `${type}_planks`
  const fails = []
  for (const level of [1, 2, 3]) {
    for (const p of plan.walls.filter((q) => q.y === house.y + level)) { if (j.cancelled) return false; if (!(await placeAt(p, planks))) fails.push(p) }
    if (level === 2) for (const p of plan.windows) { if (j.cancelled) return false; if (!(await placeAt(p, `${type}_fence`))) fails.push(p) }
  }
  for (const p of plan.roof) { if (j.cancelled) return false; if (!(await placeAt(p, planks))) fails.push(p) }
  // 6) door, table, chest
  await placeAt(plan.door, `${type}_door`)
  if (!(await placeAt(plan.table, 'crafting_table'))) fails.push(plan.table)
  if (!(await placeAt(plan.chest, 'chest'))) fails.push(plan.chest)
  // Out of planks (refused blocks, or some got used on the way): out of the door for more logs, back in.
  const plankCells = () => fails.filter((p) => !plan.windows.some((w) => w.equals(p)) && !p.equals(plan.table) && !p.equals(plan.chest)).length
  const allPlanks = () => bot.inventory.items().filter((i) => /_planks$/.test(i.name)).reduce((n, i) => n + i.count, 0) + logCount() * 4
  for (let k = 0; k < 2 && fails.length && allPlanks() < plankCells() && !j.cancelled; k++) {
    const logs = Math.ceil((plankCells() - allPlanks()) / 4) + 2
    say(`I ran out of planks: getting ${logs} more logs to finish the house.`)
    await leaveHouse(j)
    await getWood(logs, j)
    if (j.cancelled) return false
    if (!(await enterHouse(j))) { await goTo({ x: plan.center.x, y: plan.center.y, z: plan.center.z }, j, 0).catch(() => {}); await centerOnBlock(plan.center, 3000) }
  }
  // any kind of planks will do now (logs too: made into planks as needed)
  const anyPlanks = async () => {
    if (countItem(planks) > 0) return planks
    const other = bot.inventory.items().find((i) => /_planks$/.test(i.name))
    if (other) return other.name
    const log = bot.inventory.items().find((i) => /_log$/.test(i.name))
    if (log) { const t = log.name.replace(/_log$/, '_planks'); await craftItem(t, 1).catch(() => {}); await sleep(1200); if (countItem(t) > 0) return t } // (placed right after crafting, the server refused it)
    return planks
  }
  // second go at anything that didn't go in (a neighbour may be there now)
  for (const p of fails.splice(0)) {
    const name = plan.windows.some((w) => w.equals(p)) ? `${type}_fence` : p.equals(plan.table) ? 'crafting_table' : p.equals(plan.chest) ? 'chest' : await anyPlanks()
    if (!(await placeAt(p, name))) fails.push(p)
  }
  // and one last go, a moment later
  if (fails.length) { await sleep(1500); for (const p of fails.splice(0)) { const name = plan.windows.some((w) => w.equals(p)) ? `${type}_fence` : p.equals(plan.table) ? 'crafting_table' : p.equals(plan.chest) ? 'chest' : await anyPlanks(); if (!(await placeAt(p, name))) fails.push(p) } }
  if (fails.length) throw new Error(`${fails.length} block(s) wouldn't go in (first at ${fmt(fails[0])})`)
  house.built = true; saveHouse()
  say(`Done! My house is at ${plan.center.x} ${plan.center.y} ${plan.center.z}.`)
  return true
}

// ---------- bed ----------
// 3 wool of one colour (from sheep: no shears yet, so it kills them; the mutton is food) and 3 planks
// make a bed. It goes in the house beside the chest, and it sleeps there at night.
const WOOL = /^(\w+)_wool$/
function woolByColour () { const m = {}; for (const i of bot.inventory.items()) { const c = (i.name.match(WOOL) || [])[1]; if (c) m[c] = (m[c] || 0) + i.count } return m }
const bestWool = () => Object.entries(woolByColour()).sort((a, b) => b[1] - a[1])[0] || [null, 0]
// In through the door: walk to the front of it, open it, step in to the middle, shut it.
async function enterHouse (j) {
  if (inHouse()) return true
  const plan = housePlan(house)
  const front = plan.door.offset(0, 0, -1)
  for (let k = 0; k < 3 && !inHouse() && !j.cancelled; k++) {
    if (!(await goTo({ x: front.x, y: front.y, z: front.z }, j, 0, 3))) { if (j.cancelled) return false; continue }
    await centerOnBlock(front, 1500)
    const d = bot.blockAt(plan.door)
    if (d && /_door$/.test(d.name) && String(d.getProperties().open) !== 'true') { await bot.activateBlock(d).catch(() => {}); await sleep(300) }
    await bot.lookAt(plan.center.offset(0.5, 1.6, 0.5), true)
    bot.setControlState('forward', true)
    await waitFor(() => bot.entity.position.z > plan.door.z + 1.3, 3000)
    bot.setControlState('forward', false)
  }
  if (!inHouse()) return false
  await centerOnBlock(plan.center, 1500)
  const d = bot.blockAt(plan.door)
  if (d && /_door$/.test(d.name) && String(d.getProperties().open) === 'true') await bot.activateBlock(d).catch(() => {})
  return true
}
// Out through the door (opens it, steps out, shuts it). Nothing happens when it isn't inside.
// the storage shed has a door too (the path-finder won't use it): through it by hand, like the house
const inShed = () => {
  if (!house || !house.shed) return false
  const b = shedBox(); const f = feetPos(); const d = shedPlan().door
  if (Math.abs(f.y - house.y - 1) > 1) return false
  if (f.x === d.x && f.z === d.z) return true // (standing in the doorway counts as inside: it walks on out)
  return f.x > b.x1 && f.x < b.x2 && f.z > b.z1 && f.z < b.z2
}
const inShedRoom = () => { if (!house || !house.shed) return false; const b = shedBox(); const f = feetPos(); return f.x > b.x1 && f.x < b.x2 && f.z > b.z1 && f.z < b.z2 && Math.abs(f.y - house.y - 1) <= 1 }
async function shedDoor (j, goingIn) {
  const door = shedPlan().door
  const outside = door.offset(0, 0, -1); const inside = door.offset(0, 0, 1)
  doorWalking++
  try {
  for (let k = 0; k < 3 && (goingIn ? !inShedRoom() : inShed()) && !j.cancelled; k++) {
    const from = goingIn ? outside : inside; const to = goingIn ? inside : outside
    await goTo({ x: from.x, y: from.y, z: from.z }, j, 0, 2, true).catch(() => {})
    const d = bot.blockAt(door)
    if (d && /_door$/.test(d.name) && String(d.getProperties().open) !== 'true') { await bot.activateBlock(d).catch(() => {}); await sleep(300) }
    await bot.lookAt(to.offset(0.5, 1.6, 0.5), true)
    bot.setControlState('forward', true)
    await waitFor(() => goingIn ? bot.entity.position.z > door.z + 1.1 : bot.entity.position.z < door.z - 0.4, 2500)
    bot.setControlState('forward', false)
  }
  } finally { doorWalking-- }
  const d = bot.blockAt(door)
  const clear = goingIn ? inShedRoom() : !inShed()
  if (clear && d && /_door$/.test(d.name) && String(d.getProperties().open) === 'true') await bot.activateBlock(d).catch(() => {}) // (shut behind it, once through)
  return clear
}
async function leaveHouse (j) {
  if (!inHouse()) return true
  const plan = housePlan(house)
  const out = plan.door.offset(0, 0, -1)
  for (let k = 0; k < 3 && inHouse() && !j.cancelled; k++) {
    await goTo({ x: plan.door.x, y: plan.door.y, z: plan.door.z + 1 }, j, 0, 2).catch(() => {})
    const d = bot.blockAt(plan.door)
    if (d && /_door$/.test(d.name) && String(d.getProperties().open) !== 'true') { await bot.activateBlock(d).catch(() => {}); await sleep(300) }
    await bot.lookAt(out.offset(0.5, 1.6, 0.5), true)
    bot.setControlState('forward', true)
    await waitFor(() => bot.entity.position.z < plan.door.z - 0.2, 2500)
    bot.setControlState('forward', false)
  }
  const d = bot.blockAt(plan.door)
  if (!inHouse() && d && /_door$/.test(d.name) && String(d.getProperties().open) === 'true') await bot.activateBlock(d).catch(() => {})
  return !inHouse()
}
async function getWool (j) {
  await leaveHouse(j)
  // string makes wool (4 string = 1 white wool), no table needed
  while (bestWool()[1] < 3 && countItem('string') >= 4 && !j.cancelled) {
    const before = countItem('white_wool')
    try { await craftItem('white_wool', 1) } catch (e) { log(`Wool from string: ${e.message}`); break }
    if (countItem('white_wool') <= before) break
    log('Made white wool from string')
  }
  const started = Date.now()
  for (let hop = 0; bestWool()[1] < 3 && Date.now() - started < 300000 && !j.cancelled;) {
    const sheep = mobsNear(48, /^sheep$/).filter((e) => !(Date.now() - (ignoreMob.get(e.id) || 0) < 60000))
    // a sheep of the colour it already has most of first (beds need 3 of one colour)
    const want = bestWool()[0]
    const prey = sheep.find((e) => want && sheepColour(e) === want) || sheep[0]
    if (!prey) {
      if (hop >= 3) break
      if (hop === 0) bot.chat('No sheep here: looking further away.')
      hop++
      const a = Math.random() * Math.PI * 2 + hop * 2.1
      // (around its house when it has one: it stays near home, not further off with each look)
      const me = house && house.built ? housePlan(house).center : bot.entity.position
      await goTo({ x: Math.round(me.x + Math.cos(a) * 50), y: null, z: Math.round(me.z + Math.sin(a) * 50) }, j, 6, 3).catch(() => {})
      continue
    }
    const r = await fightMob(prey, 'food', 56)
    if (r === 'won') { await sleep(400); await pickUpItems(prey.position.clone(), j, 5) } else ignoreMob.set(prey.id, Date.now())
    if (r === 'run') return false
  }
  return bestWool()[1] >= 3
}
// a sheep's wool colour (entity metadata: the low 4 bits of the wool byte), as a name
const COLOURS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black']
function sheepColour (e) { const v = e.metadata && e.metadata[17]; return typeof v === 'number' ? COLOURS[v & 15] : null } // (the wool byte; bit 16 = sheared)
const isBed = (b) => !!b && /_bed$/.test(b.name)
function houseBed () {
  if (!house) return null
  const plan = housePlan(house)
  for (const p of [plan.bedFoot, plan.bedHead]) { const b = bot.blockAt(p); if (isBed(b)) return b }
  return null
}
async function makeBed (j) {
  const say = (t) => { log(t); bot.chat(t) }
  if (!house || !house.built) throw new Error("I need a house first (say: build house)")
  if (houseBed()) { say('I already have a bed in my house.'); return true }
  if (!bot.inventory.items().some((i) => /_bed$/.test(i.name))) {
    const woodHave = countItem(/_log$/) * 4 + countItem(/_planks$/)
    const woodNeed = 4 + (weapon() ? 0 : 8) // (one kind each: a bit spare)
    if (woodHave < woodNeed) { say('Getting a little wood first.'); await getWood(Math.ceil((woodNeed - woodHave) / 4), j) }
    if (j.cancelled) return false
    if (bestWool()[1] < 3 && !weapon()) { // bare hands: a sheep runs off before it goes down
      try { await enterHouse(j); await makeSticks(2); await planksOfOneKind(3); await withTable(j, async (t) => { await craftItem('wooden_axe', 1, t) }); log('Made a wooden axe for the sheep') } catch (e) { log(`No axe: ${e.message}`) }
    }
    if (bestWool()[1] < 3) { say('Getting 3 wool from sheep.'); if (!(await getWool(j))) throw new Error("I couldn't get 3 wool of one colour") }
    if (j.cancelled) return false
    await planksOfOneKind(3)
    await enterHouse(j)
    if (j.cancelled) return false
    const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 6 })
    const colour = bestWool()[0]
    if (table) await craftItem(`${colour}_bed`, 1, table)
    else await atTable(j, async (t) => { await craftItem(`${colour}_bed`, 1, t) })
  }
  return await placeBed(j)
}
// The bed's foot goes on the floor at plan.bedFoot and its head one block north (towards the door
// wall): a bed points the way the player faces, so it faces north first and places without turning.
async function placeBed (j) {
  const plan = housePlan(house)
  if (!(await enterHouse(j))) throw new Error("I couldn't get into my house")
  await centerOnBlock(plan.center, 3000)
  const it = bot.inventory.items().find((i) => /_bed$/.test(i.name))
  if (!it) throw new Error('I have no bed to put down')
  for (const p of [plan.bedFoot, plan.bedHead]) { const b = bot.blockAt(p); if (b && b.boundingBox !== 'empty' && !isBed(b)) throw new Error(`something is in the way of the bed at ${fmt(p)}`); if (b && b.name !== 'air' && !isBed(b)) await bot.dig(b, true).catch(() => {}) }
  // a bed goes the way it faces (yaw 0 = north): try each way with a free floor cell for the head
  const free = (q) => { const b = bot.blockAt(q); return b && b.name === 'air' && solid(bot.blockAt(q.offset(0, -1, 0))) }
  for (const [yaw, dx, dz] of [[0, 0, -1], [Math.PI, 0, 1], [Math.PI / 2, -1, 0], [-Math.PI / 2, 1, 0]]) {
    if (houseBed()) break
    const head = plan.bedFoot.offset(dx, 0, dz)
    if (!free(head) || head.equals(plan.center) || head.equals(plan.door) || head.equals(plan.door.offset(0, 0, 1))) continue
    const bedItem = bot.inventory.items().find((i) => /_bed$/.test(i.name))
    if (!bedItem) break
    await bot.equip(bedItem, 'hand')
    await bot.look(yaw, -1.2, true)
    await sleep(250)
    try { await bot._placeBlockWithOptions(bot.blockAt(plan.bedFoot.offset(0, -1, 0)), new Vec3(0, 1, 0), { forceLook: 'ignore', swingArm: 'right' }) } catch (e) { log(`Placing the bed (head at ${fmt(head)}): ${e.message}`) }
    await waitFor(() => !!houseBed(), 1500)
  }
  if (!houseBed()) throw new Error("the bed wouldn't go down")
  house.bed = true; saveHouse()
  bot.chat('Done! My bed is in my house.')
  return true
}
// Night: go home (when the house is close enough) and sleep in the bed; stay inside until morning.
let sleepingTried = 0
let lastDoorCheck = 0
// its house door: open? (either half says so)
function doorOpen () {
  if (!house) return false
  const plan = housePlan(house)
  for (const q of [plan.door, plan.door.offset(0, 1, 0)]) {
    const d = bot.blockAt(q)
    if (d && /_door$/.test(d.name) && d.getProperties) { const o = d.getProperties().open; if (o === true || o === 'true') return true }
  }
  return false
}
// close it (from inside, within reach), and check that it really is shut
async function shutDoor () {
  if (!house || !doorOpen()) return true
  const plan = housePlan(house)
  for (let k = 0; k < 3 && doorOpen(); k++) {
    const d = bot.blockAt(plan.door)
    if (!d || bot.entity.position.distanceTo(d.position.offset(0.5, 0.5, 0.5)) > 4.5) return false
    await bot.lookAt(d.position.offset(0.5, 0.9, 0.5), true).catch(() => {})
    await bot.activateBlock(d).catch((e) => log(`Closing the door: ${e.message}`))
    await waitFor(() => !doorOpen(), 1200)
  }
  if (!doorOpen()) log('Closed my door')
  return !doorOpen()
}
let homeFailAt = 0 // couldn't get home: dig in that night instead
async function goHomeToSleep () {
  const plan = housePlan(house)
  const j = { cancelled: false }
  survivalJob = j
  log(`Night is coming: going home${house.bed ? ' to sleep' : ''}`)
  bot.chat(house.bed ? 'Going home to sleep.' : 'Going home for the night.')
  const ok = await enterHouse(j)
  if (!ok && !j.cancelled) { homeFailAt = Date.now(); log("I can't get home: I'll dig in for the night instead") }
  if (!ok || j.cancelled) return false
  // shut the door behind it
  await shutDoor()
  const bed = houseBed()
  if (!bed) return true
  for (let k = 0; k < 80 && !j.cancelled && evening(); k++) {
    if (bot.isSleeping) { await sleep(1000); continue }
    if (doorOpen()) await shutDoor() // (never to bed with the door open)
    try { await bot.sleep(bed); log('Sleeping in my bed') } catch (e) { if (Date.now() - sleepingTried > 30000) log(`Can't sleep yet: ${e.message}`); sleepingTried = Date.now(); await sleep(3000) }
  }
  return true
}
// (the time it heads home is tuned: see homeRound)
const evening = () => isNight() || (timeOfDay() >= (typeof homeRound !== 'undefined' && homeRound ? homeRound.choice : 11500) && timeOfDay() < 23400)
const thunderOnlyDay = () => thunder() && timeOfDay() < 11500
const inHouseAsleep = () => inHouse() && (bot.isSleeping || surviving === 'home')
const homeNear = () => house && house.built && Date.now() - homeFailAt > 600000 && housePlan(house).center.distanceTo(bot.entity.position) < (living ? 160 : 64)
const inHouse = () => { if (!house) return false; const f = feetPos(); return f.x > house.x0 && f.x < house.x0 + 4 && f.z > house.z0 && f.z < house.z0 + 4 && Math.abs(f.y - house.y - 1) <= 1 }

// ---------- iron ----------
// 7 iron: 3 for a pickaxe, 3 for an axe, 1 for a shield. It finds iron ore it knows of within 32
// blocks (never next to water or lava), digs its way there with the stone pickaxe (the path-finder
// digs steps, so it can walk back up them), mines it, and comes back up to where it started. Then it
// makes a furnace from 8 cobblestone, smelts with coal if it has some, else planks, and crafts.
const IRON_ORE = /^(deepslate_)?iron_ore$/
const COAL_ORE = /^(deepslate_)?coal_ore$/
const badOre = new Map()
let digMoves = null
function wetNear (p) {
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 2; dy++) for (let dz = -1; dz <= 1; dz++) { const b = bot.blockAt(p.offset(dx, dy, dz)); if (isWater(b) || isLava(b)) return true }
  return false
}
function findOre (re, max = 32) {
  const ids = bot.registry.blocksArray.filter((b) => re.test(b.name)).map((b) => b.id)
  const me = bot.entity.position
  const cost = (p) => p.distanceTo(me) + Math.max(0, me.y - p.y) * 0.5 // going deep costs a bit more
  return bot.findBlocks({ matching: ids, maxDistance: max, count: 300 })
    .filter((p) => canSee(p) && !wetNear(p) && !(Date.now() - (badOre.get(p.toString()) || 0) < 600000) && !underPlayer(p))
    .sort((a, b) => cost(a) - cost(b))
}
// Dig a 1-wide staircase (2 high, one step down at a time) towards p until canMine(p). Before each
// block: no water or lava next to it, no sand or gravel over it, solid floor to step on. False if
// every way is blocked like that.
const FALLING = /sand|gravel|powder|anvil|concrete_powder/
// Blocks it dug out for its steps down (so it can close the way in again when it is back up).
let stairTrail = []
// Where its feet went on the way down (steps and tunnel), to walk back out the same way (no new exit).
let walkedTrail = []
async function retrace (start, j) {
  const trail = walkedTrail.filter((w) => Date.now() - w.t < 1800000 && w.p.distanceTo(start) < 60)
  if (!trail.length) return false
  // from the trail point nearest to it, back to the first one, one block at a time
  const me = feetPos()
  let i = trail.reduce((bi, w, k) => (w.p.distanceTo(me) < trail[bi].p.distanceTo(me) ? k : bi), 0)
  if (trail[i].p.distanceTo(me) > 3) return false
  log('Walking back up my own steps')
  bot.pathfinder.setMovements(calmMoves())
  try {
    for (; i >= 0 && !j.cancelled; i--) {
      const q = trail[i].p
      if (i < trail.length - 1 && trail[i + 1].p.distanceTo(q) > 2.5) break // (a gap: an older trip's steps)
      if (feetPos().equals(q)) continue
      try { await walk(new goals.GoalBlock(q.x, q.y, q.z), 6000) } catch (e) {}
      if (feetPos().distanceTo(q) > 1.5) { log(`Lost my steps at ${fmt(q)}`); return false }
    }
    try { await walk(new goals.GoalBlock(start.x, start.y, start.z), 8000) } catch (e) {}
  } finally { bot.pathfinder.setMovements(moves) }
  walkedTrail = walkedTrail.filter((w) => !trail.includes(w))
  return feetPos().distanceTo(start) < 3
}
// The ground around where it started digging down (solid cells 1-4 below the surface, 6 blocks each way):
// anything open there when it is back up (its steps, or what the path-finder dug) gets filled again.
let groundSnap = null
function snapGround (start) {
  const solidCells = []
  for (let dx = -6; dx <= 6; dx++) for (let dz = -6; dz <= 6; dz++) for (let dy = -4; dy <= -1; dy++) {
    const p = start.offset(dx, dy, dz); const b = bot.blockAt(p)
    if (b && b.boundingBox === 'block' && !isWater(b) && !isLava(b)) solidCells.push(p)
  }
  groundSnap = { start: start.clone(), cells: solidCells, t: Date.now() }
}
async function stairDigTo (p, j, canMine) {
  const bad = (q) => { const b = bot.blockAt(q); return !b || isWater(b) || isLava(b) || /bedrock|chest|spawner|_door$|_bed$/.test(b.name) || BUILT.test(b.name) || nearHouse(q, 2) }
  let lastDir = null
  for (let steps = 0; steps < 80 && !j.cancelled; steps++) {
    if (canMine(p)) return true
    const f = feetPos()
    const dx0 = p.x - f.x; const dz0 = p.z - f.z
    const down = f.y > p.y
    const order = []
    if (Math.abs(dx0) >= Math.abs(dz0) && dx0) order.push([Math.sign(dx0), 0])
    if (dz0) order.push([0, Math.sign(dz0)])
    if (dx0 && !order.some((d) => d[0] === Math.sign(dx0))) order.push([Math.sign(dx0), 0])
    if (lastDir) order.push(lastDir)
    for (const d of SIDES) order.push(d)
    let done = false
    for (const [dx, dz] of order) {
      const n = f.offset(dx, 0, dz)
      const dest = down ? n.offset(0, -1, 0) : n
      const cells = down ? [n.offset(0, 1, 0), n, dest] : [n.offset(0, 1, 0), n]
      const floor = bot.blockAt(dest.offset(0, -1, 0))
      if (!solid(floor) || isLava(floor) || isWater(floor)) continue
      if (cells.some((c) => bad(c) || wetNear(c))) continue
      if (FALLING.test((bot.blockAt(n.offset(0, 2, 0)) || {}).name || '')) continue
      if (down && FALLING.test((bot.blockAt(f.offset(0, 2, 0)) || {}).name || '')) continue
      let ok = true
      for (const c of cells) {
        const b = bot.blockAt(c)
        if (!b || b.boundingBox === 'empty') continue
        if (!b.diggable) { ok = false; break }
        await holdBestToolFor(b)
        try { await bot.dig(b, true) } catch (e) { ok = false; break }
        stairTrail.push({ p: c.clone(), t: Date.now() })
        if (stairTrail.length > 400) stairTrail.shift()
        if (canMine(p)) return true
      }
      if (!ok) continue
      // step in (and down)
      await bot.lookAt(dest.offset(0.5, 1.6, 0.5), true)
      bot.setControlState('forward', true)
      const there = await waitFor(() => { const q = feetPos(); return q.x === dest.x && q.z === dest.z && q.y === dest.y }, 3000)
      bot.setControlState('forward', false)
      if (!there) continue
      walkedTrail.push({ p: dest.clone(), t: Date.now() }); if (walkedTrail.length > 300) walkedTrail.shift()
      await centerOnBlock(dest, 800)
      // a torch on the step behind it, every 6 steps down (light for the way back, no monsters spawning)
      if (down && steps % 6 === 5 && countItem('torch') && covered(f)) { if (await placeTorch(f)) log(`Torch on my steps at ${fmt(f)}`) }
      lastDir = [dx, dz]
      done = true
      break
    }
    if (!done) { log(`Can't dig steps towards the ore at ${fmt(p)} (water, lava or sand in the way)`); return false }
  }
  return canMine(p)
}
// dig to one ore block and mine it (and the ore next to it: veins). True if it got some.
async function mineOreAt (p, re, j) {
  if (!digMoves) {
    digMoves = makeMovements(); digMoves.canDig = true; digMoves.digCost = 1; digMoves.allow1by1towers = false; digMoves.scafoldingBlocks = []
  }
  bot.pathfinder.setMovements(digMoves)
  // (stops as soon as the ore is in reach: the path-finder can stand there a long time thinking it isn't done)
  // in reach AND in sight: mined through rock, the ore would drop in a closed pocket it can't get to
  const canMine = (q) => { const b = bot.blockAt(q); return !!b && inReach(b) && bot.canSeeBlock(b) && bot.entity.onGround }
  const getTo = async (q, ms) => {
    if (canMine(q)) return true
    // under rock: dig stairs down to it (the way a player does), then walk back up them later
    if (await stairDigTo(q, j, canMine)) return true
    bot.pathfinder.setMovements(digMoves)
    const think = bot.pathfinder.thinkTimeout
    bot.pathfinder.thinkTimeout = 10000
    let walkErr = null
    const w = walk(new goals.GoalNear(q.x, q.y, q.z, 1), ms).catch((e) => { walkErr = e })
    await Promise.race([w, waitFor(() => canMine(q), ms)])
    if (walkErr && !canMine(q)) log(`Couldn't dig my way to the ore at ${fmt(q)}: ${walkErr.message}`)
    bot.pathfinder.thinkTimeout = think
    bot.pathfinder.setMovements(moves)
    bot.pathfinder.setGoal(null)
    await sleep(150)
    return canMine(q)
  }
  await getTo(p, 60000)
  let got = false
  const vein = [p]
  for (let k = 0; k < vein.length && k < 10 && !j.cancelled; k++) {
    const q = vein[k]
    const b = bot.blockAt(q)
    if (!b || !re.test(b.name)) continue
    if (!(await getTo(q, k ? 15000 : 1000))) { if (k === 0) badOre.set(q.toString(), Date.now()); continue }
    await holdBestToolFor(b)
    try { await bot.dig(b, true); got = true } catch (e) { log(`Couldn't mine the ore: ${e.message}`); badOre.set(q.toString(), Date.now()); continue }
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const n = q.offset(dx, dy, dz); const nb = bot.blockAt(n)
      if (nb && re.test(nb.name) && !vein.some((v) => v.equals(n)) && !wetNear(n)) vein.push(n)
    }
  }
  if (got) await pickUpItems(p.offset(0.5, 0, 0.5), j, 6)
  return got
}
// A pickaxe that can mine iron (stone or better). Long mining wears out a stone one (131 blocks):
// it makes a new one from its cobblestone when it has none left.
const canMineIron = () => bot.inventory.items().some((i) => /^(stone|iron|diamond|netherite)_pickaxe$/.test(i.name))
async function ensurePickaxe (j) {
  if (canMineIron() || countItem('cobblestone') < 3) return canMineIron()
  log('My pickaxe broke: making a new stone pickaxe')
  bot.chat('My pickaxe broke: making a new one.')
  try {
    await makeSticks(2)
    await withTable(j, async (t) => { await craftItem('stone_pickaxe', 1, t) })
  } catch (e) { log(`Couldn't make a pickaxe: ${e.message}`) }
  return canMineIron()
}
// One mine per house (Faze: not a new cave each trip): the top of its steps is remembered (house.mine),
// closed with a few blocks when it leaves (house.mineSeal), opened again next time; it walks down the
// same steps to the bottom (house.mineBottom) and works from there. A new mine only when the old one
// gave nothing twice or can't be reached.
async function goToMine (j) {
  if (!house || !house.built || !house.mine) return null
  const m = new Vec3(house.mine.x, house.mine.y, house.mine.z)
  if (nearHouse(m, MINE_AWAY - 1)) { log('My old mine is too near my house: forgetting it'); delete house.mine; delete house.mineSeal; delete house.mineBottom; saveHouse(); return null }
  if (m.distanceTo(bot.entity.position) > 200) return null
  bot.chat('Going to my mine.')
  if (inHouse()) await leaveHouse(j)
  await goTo({ x: m.x, y: m.y, z: m.z }, j, 1, 2).catch(() => {})
  if (feetPos().distanceTo(m) > 3) { log("Couldn't get to my mine"); return null }
  log(`At my mine ${fmt(m)}: opening it`)
  // open it again (the blocks it closed it with)
  // top first; a step down after each block so the next one is in sight
  const seal0 = (house.mineSeal || []).map((c) => new Vec3(c.x, c.y, c.z))
  // (and whatever has grown or fallen over the closed top since: grass, dirt, a block above a seal block)
  const seal = [...seal0]
  for (const c of seal0) for (let y = c.y + 1; y <= m.y + 2; y++) { const q = new Vec3(c.x, y, c.z); if (!seal.some((v) => v.equals(q))) seal.push(q) }
  seal.sort((a, b) => b.y - a.y)
  for (const c of seal) {
    if (j.cancelled) break
    const b = bot.blockAt(c)
    if (b && /^(cobblestone|cobbled_deepslate|dirt|grass_block|coarse_dirt|stone|andesite|diorite|granite|tuff|deepslate)$/.test(b.name)) { // (grass grows on its dirt seal)
      if (!inReach(b) || inTheWay(b)) { bot.pathfinder.setMovements(calmMoves()); try { await walk(new goals.GoalNear(c.x, c.y + 1, c.z, 1), 6000) } catch (e) {} bot.pathfinder.setMovements(moves) }
      await holdBestToolFor(b).catch(() => {})
      await bot.dig(b, true).catch((e) => log(`Opening my mine: ${e.message}`))
    }
    stairTrail.push({ p: c, t: Date.now() })
  }
  // down the old steps (walking only: no new holes)
  if (house.mineBottom) {
    const bt = house.mineBottom
    bot.pathfinder.setMovements(calmMoves())
    walkedTrail = [{ p: feetPos(), t: Date.now() }]
    const rec = setInterval(() => { const f = feetPos(); const last = walkedTrail[walkedTrail.length - 1]; if (bot.entity.onGround && !last.p.equals(f)) walkedTrail.push({ p: f, t: Date.now() }) }, 150)
    try { await walk(new goals.GoalNear(bt.x, bt.y, bt.z, 1), 40000) } catch (e) { log(`Down my mine: ${e.message}`) } finally { clearInterval(rec) }
    log(`Down my mine: at ${fmt(feetPos())} (bottom ${bt.x} ${bt.y} ${bt.z})`)
    bot.pathfinder.setMovements(moves)
  }
  return m
}
function mineTripDone (got) {
  if (!house || !house.built || !house.mine) return
  house.mineEmpty = got ? 0 : (house.mineEmpty || 0) + 1
  if (house.mineEmpty >= 2) { log('My mine gave nothing twice: next time a new one'); delete house.mine; delete house.mineSeal; delete house.mineBottom; house.mineEmpty = 0 }
  saveHouse()
}
// Ore it can see in a cave or ravine wall (open to the air), or remembers seeing: walk there (no digging,
// no building), torches on the way in the dark, mine it, then walk back out the same way. It leaves when
// hurt, hungry or near dusk. (Faze: the fast way to iron is a cave.)
async function caveOre (re, itemRe, want, j, what) {
  const kind = /iron/.test(what) ? 'iron' : /coal/.test(what) ? 'coal' : what.replace(/^raw /, '')
  const ids = bot.registry.blocksArray.filter((b) => re.test(b.name)).map((b) => b.id)
  const open = (p) => SIDES.some(([dx, dz]) => { const n = bot.blockAt(p.offset(dx, 0, dz)); return n && n.boundingBox === 'empty' && !isWater(n) && !isLava(n) }) ||
    [1, -1].some((dy) => { const n = bot.blockAt(p.offset(0, dy, 0)); return n && n.boundingBox === 'empty' && !isWater(n) && !isLava(n) })
  const out = feetPos()
  const before = countItem(itemRe)
  let said = false; let lastTorch = null
  for (let k = 0; k < 12 && countItem(itemRe) < want && !j.cancelled; k++) {
    if (bot.health < 10 || bot.food < 8 || evening()) { log(`Leaving the cave (${bot.health < 10 ? 'hurt' : bot.food < 8 ? 'hungry' : 'evening'})`); break }
    const me = bot.entity.position
    const seen = bot.findBlocks({ matching: ids, maxDistance: 48, count: 300 })
      .filter((p) => open(p) && canSee(p) && !wetNear(p) && !nearLava(p) && !houseBlock(p) && !(Date.now() - (badOre.get(p.toString()) || 0) < 600000))
      .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
    const mem = memory.oreNear(kind, 96)
    const p = seen[0] || (mem && !(Date.now() - (badOre.get(new Vec3(mem.x, mem.y, mem.z).toString()) || 0) < 600000) ? new Vec3(mem.x, mem.y, mem.z) : null)
    if (!p) break
    if (!said) { bot.chat(`Going to ${kind} ore I can see in a cave at ${p.x} ${p.y} ${p.z}.`); said = true }
    bot.pathfinder.setMovements(calmMoves()) // walk only: no new holes, no blocks put down
    try { await walk(new goals.GoalNear(p.x, p.y, p.z, 2), 60000) } catch (e) {}
    bot.pathfinder.setMovements(moves)
    // a torch where it is dark (under rock), every 8 blocks or so
    if (countItem('torch') && covered(feetPos()) && (!lastTorch || lastTorch.distanceTo(feetPos()) > 8)) { if (await placeTorch(feetPos()).catch(() => false)) lastTorch = feetPos() }
    const b = bot.blockAt(p)
    if (!b || !re.test(b.name)) { memory.oreDone(p); continue }
    if (!inReach(b) || inTheWay(b)) { badOre.set(p.toString(), Date.now()); continue }
    await holdBestToolFor(b)
    try { await bot.dig(b, true) } catch (e) { badOre.set(p.toString(), Date.now()); continue }
    memory.oreDone(p)
    await pickUpItems(p.offset(0.5, 0, 0.5), j, 4)
  }
  // back out the way it came (walking)
  if (feetPos().distanceTo(out) > 4 && !j.cancelled) {
    bot.pathfinder.setMovements(calmMoves())
    try { await walk(new goals.GoalNear(out.x, out.y, out.z, 2), 90000) } catch (e) { log(`Out of the cave: ${e.message}`) }
    bot.pathfinder.setMovements(moves)
  }
  const got = countItem(itemRe) - before
  if (said) log(`Cave trip: ${got} ${what}`)
  return got
}
async function mineOre (re, itemRe, want, j, what, maxMs = 360000) {
  const before0 = countItem(itemRe)
  walkedTrail = [] // (this trip's steps only)
  // 1. a cave: ore it can see (or saw), walking only
  await caveOre(re, itemRe, want, j, what).catch((e) => log(`Cave: ${e.message}`))
  if (countItem(itemRe) >= want || j.cancelled) return countItem(itemRe) >= want
  if (!(await ensurePickaxe(j))) { log('No pickaxe to mine with'); return false }
  // 2. its one mine: down the same steps, then a tunnel along the bottom (ore shows up in the walls)
  const t0 = Date.now()
  let start = await goToMine(j)
  // one mine (Faze): a trip that can't get down it tries again next time; a new mine only after 2 misses
  // (Faze: "can't open the mine" means clear what covers it, never start a new one)
  if (start && feetPos().y > start.y - 4) {
    house.mineMissed = (house.mineMissed || 0) + 1; saveHouse()
    log(`Couldn't get down my mine at ${fmt(start)} (try ${house.mineMissed}): I keep this one mine, no new one`)
    bot.chat(`I couldn't get down my mine at ${start.x} ${start.y} ${start.z}: something blocks the steps. I'll try again later.`)
    await climbBackTo(start, j).catch(() => {}); return false
  }
  if (start && feetPos().y <= start.y - 4 && house.mineMissed) { house.mineMissed = 0; saveHouse() }
  if (!start || feetPos().y > start.y - 4) {
    if (start) { log("Couldn't get down my old mine twice: starting a new one"); delete house.mine; delete house.mineSeal; delete house.mineBottom; delete house.mineRoom; delete house.mineBranch; house.mineMissed = 0; saveHouse() }
    await awayFromHouse(j)
    if (j.cancelled) return false
    start = feetPos()
    // dry ground: no water within 6 blocks (steps down by the sea or a lake just hit water)
    const wetBy = bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 6, count: 1 }).length > 0
    if (nearHouse(start, MINE_AWAY - 1) || wetBy || !NATURAL.test((at(start, 0, -1, 0) || {}).name || '')) { log(`Can't start a mine here (${wetBy ? 'water near' : 'too near my house or not natural ground'})`); return false }
    snapGround(start)
    bot.chat('Digging steps down for my mine (I will use it every time).')
    const a = awayAngle(start)
    const target = start.offset(Math.round(Math.cos(a) * 14), -14, Math.round(Math.sin(a) * 14))
    await stairDigTo(target, j, () => feetPos().y <= start.y - 14 || nearHouse(feetPos())).catch((e) => log(`Steps down: ${e.message}`))
  }
  try {
    if (feetPos().y <= start.y - 4) {
      // iron (Faze's guide): the mine goes down to y 16 in steps, a rest room there, then branch mining
      const lvl = ORE_LEVEL[/iron/.test(what) ? 'iron' : /coal/.test(what) ? 'coal' : 'other']
      if (lvl && feetPos().y > lvl + 4) await deepenMine(j, lvl).catch((e) => log(`Deeper: ${e.message}`))
      if (lvl && feetPos().y <= lvl + 4) {
        if (!house.mineRoom) await restRoom(j, start).catch((e) => log(`Rest room: ${e.message}`))
        await branchMine2(re, itemRe, want, j, maxMs).catch((e) => log(`Branches: ${e.message}`))
      } else await branchMine(re, itemRe, want, j, maxMs).catch((e) => log(`Tunnel: ${e.message}`))
    }
  } finally {
    await climbBackTo(start, j) // (the same steps up; closes the top)
    mineTripDone(countItem(itemRe) > before0)
    // how good the trip was: ore home per minute, the walk there and back counted (for try-and-compare)
    const got = countItem(itemRe) - before0; const min = (Date.now() - t0) / 60000
    log(`Mine trip: ${got} ${what} in ${min.toFixed(1)} min (${(got / Math.max(0.1, min)).toFixed(2)} a minute)`)
    try { memory.note && memory.note('mineTrip', { what, got, min: +min.toFixed(1), y: house.mineBottom && house.mineBottom.y }) } catch (e) {}
  }
  return countItem(itemRe) >= want
}
// ---------- mining (Faze's guide, 1.18+ ground) ----------
// Where each ore is most common, and the pickaxe it needs. (Diamonds, the open quarry, underwater caves and
// enchanting are left out until Faze says so.)
const ORE_LEVEL = { coal: null, iron: 16, copper: 48, lapis: 0, gold: -16, redstone: -55 } // (coal: high stone faces, any level)
const ORE_TIER = { coal: 'wooden', copper: 'stone', iron: 'stone', lapis: 'stone', gold: 'iron', redstone: 'iron', diamond: 'iron', emerald: 'iron' }
const MINE_SAFE = (q) => { const b = bot.blockAt(q); if (!b || isLava(b) || isWater(b)) return false; return ![[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]].some(([dx, dy, dz]) => { const n = bot.blockAt(q.offset(dx, dy, dz)); return !n || isLava(n) || isWater(n) }) }
// one step of tunnel: the 2 blocks ahead (feet, head) dug, a floor put under it if there is none, and it
// walks in. False when water, lava or sand/gravel overhead is there.
async function tunnelStep (dx, dz, j, wide = null) {
  const f = feetPos(); const a = f.offset(dx, 0, dz)
  const cells = [a.offset(0, 1, 0), a]; if (wide) cells.push(a.offset(wide[0], 1, wide[1]), a.offset(wide[0], 0, wide[1]))
  for (const q of cells) { if (!MINE_SAFE(q)) return false; const t = bot.blockAt(q.offset(0, 1, 0)); if (t && FALLING.test(t.name)) return false }
  for (const q of cells) { const b = bot.blockAt(q); if (b && b.boundingBox === 'block') { await holdBestToolFor(b); await bot.dig(b, true).catch(() => {}) } }
  const floor = bot.blockAt(a.offset(0, -1, 0))
  if (floor && floor.boundingBox !== 'block') { const it = bot.inventory.items().find((i) => /^(cobblestone|cobbled_deepslate|dirt)$/.test(i.name)); if (!it || !(await placeAt(a.offset(0, -1, 0), it.name))) return false }
  bot.pathfinder.setMovements(calmMoves())
  try { await walk(new goals.GoalBlock(a.x, a.y, a.z), 6000) } catch (e) {}
  bot.pathfinder.setMovements(moves)
  return feetPos().equals(a)
}
// ore it can see from where it stands: open the sides and under it first (lava shows up), then mine it,
// then the faces round it (the vein)
async function mineSeenOre (re, itemRe, want, j) {
  const ids = bot.registry.blocksArray.filter((b) => re.test(b.name)).map((b) => b.id)
  let n = 0
  for (let k = 0; k < 12 && !j.cancelled && countItem(itemRe) < want; k++) {
    const p = bot.findBlocks({ matching: ids, maxDistance: 5, count: 30 }).find((q) => canSee(q) && !houseBlock(q) && inReach(bot.blockAt(q)) && !nearLava(q) && !wetNear(q))
    if (!p) break
    if (await mineOreAt(p, re, j).catch(() => false)) n++
    memory.oreDone(p)
  }
  return n
}
// The steps go on down to the ore's level, 1 down per step with 3 blocks of headroom; every 20 steps a
// landing turns it round (180°, 2 to the side), so the steps never break into themselves.
async function deepenMine (j, targetY) {
  if (feetPos().y <= targetY + 2) return true
  const SIDE = [[1, 0], [0, 1], [-1, 0], [0, -1]]
  let dir = house.mineLegDir || SIDE[Math.round(((awayAngle(feetPos()) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 2)) % 4]
  bot.chat(`Taking my mine down to y ${targetY} for iron: steps, a landing every 20.`)
  for (let leg = 0; leg < 4 && feetPos().y > targetY + 2 && !j.cancelled; leg++) {
    if (bot.health < 12 || bot.food < 8 || evening()) { log('Not going deeper now (hurt, hungry or evening)'); break }
    const f = feetPos(); const n = Math.min(20, f.y - targetY)
    await stairDigTo(f.offset(dir[0] * n, -n, dir[1] * n), j, () => feetPos().y <= f.y - n).catch((e) => log(`Steps down: ${e.message}`))
    if (feetPos().y > f.y - 3) { log('The steps down are blocked (water, lava or sand): stopping here'); break }
    await mineSeenOre(IRON_ORE, /^raw_iron$/, 99, j)
    if (feetPos().y <= targetY + 2) break
    // the landing: 2 to the side, then back the other way
    const side = [-dir[1], dir[0]]
    for (let k = 0; k < 2; k++) if (!(await tunnelStep(side[0], side[1], j))) break
    if (countItem('torch')) await placeTorch(feetPos()).catch(() => {})
    dir = [-dir[0], -dir[1]]
  }
  const f = feetPos(); house.mineBottom = { x: f.x, y: f.y, z: f.z }; house.mineLegDir = dir; saveHouse()
  return f.y <= targetY + 4
}
// A rest room at the bottom of the steps (3 x 4, 2 high): crafting table, furnace, a chest, a torch and
// a sign with where home is.
async function restRoom (j, top) {
  const f = feetPos(); const d = house.mineLegDir || [1, 0]; const side = [-d[1], d[0]]
  const cells = []
  for (let a = 1; a <= 4; a++) for (let b = -1; b <= 1; b++) for (const dy of [0, 1]) cells.push(f.offset(side[0] * a + d[0] * b, dy, side[1] * a + d[1] * b))
  if (cells.some((q) => !MINE_SAFE(q) && !(bot.blockAt(q) || {}).name === 'air')) { log('No room for a rest room here (water or lava)'); return false }
  bot.chat('Making a small rest room at the bottom of my mine.')
  for (const q of cells.sort((p1, p2) => p1.distanceTo(f) - p2.distanceTo(f))) {
    if (j.cancelled) return false
    const b = bot.blockAt(q); if (!b || b.boundingBox !== 'block') continue
    if (bot.entity.position.distanceTo(q.offset(0.5, 0.5, 0.5)) > 4) { bot.pathfinder.setMovements(calmMoves()); try { await walk(new goals.GoalNear(q.x, q.y, q.z, 2), 8000) } catch (e) {} bot.pathfinder.setMovements(moves) }
    await holdBestToolFor(b); await bot.dig(b, true).catch(() => {})
    const fl = bot.blockAt(q.offset(0, -1, 0)); if (q.y === f.y && fl && fl.boundingBox !== 'block') { const it = bot.inventory.items().find((i) => /^(cobblestone|cobbled_deepslate|dirt)$/.test(i.name)); if (it) await placeAt(q.offset(0, -1, 0), it.name).catch(() => {}) }
  }
  const back = (b) => f.offset(side[0] * 4 + d[0] * b, 0, side[1] * 4 + d[1] * b)
  bot.pathfinder.setMovements(calmMoves()); try { await walk(new goals.GoalBlock(f.x + side[0] * 2, f.y, f.z + side[1] * 2), 8000) } catch (e) {} bot.pathfinder.setMovements(moves)
  if (!hasItem('crafting_table')) { await makePlanks(4).catch(() => {}); await craftItem('crafting_table', 1).catch(() => {}) }
  if (hasItem('crafting_table')) await placeAt(back(-1), 'crafting_table').catch(() => {})
  const tb = bot.blockAt(back(-1))
  if (!hasItem('furnace') && countItem('cobblestone') >= 8 && tb && tb.name === 'crafting_table') await craftItem('furnace', 1, tb).catch(() => {})
  if (hasItem('furnace')) await placeAt(back(0), 'furnace').catch(() => {})
  if (!hasItem('chest') && tb && tb.name === 'crafting_table') { await makePlanks(8).catch(() => {}); await craftItem('chest', 1, tb).catch(() => {}) }
  if (hasItem('chest')) await placeAt(back(1), 'chest').catch(() => {})
  if (countItem('torch')) await placeTorch(f.offset(side[0] * 2, 0, side[1] * 2)).catch(() => {})
  if ((bot.blockAt(back(1)) || {}).name === 'chest') await labelChest(back(1), [`Rest room y${f.y}`, `home ${house.x0} ${house.z0}`], new Vec3(-side[0], 0, -side[1])).catch((e) => log(`Rest room sign: ${e.message}`))
  house.mineRoom = { x: f.x, y: f.y, z: f.z }; saveHouse()
  log(`Rest room at ${fmt(f)}`)
  return true
}
// Branch mining from the bottom: a main tunnel 2 wide and 2 high; every 3 blocks (2 solid between) a
// branch 1 wide, 2 high, 24 long each side; a torch at the mouth of each finished branch. Where it got
// to is remembered (house.mineBranch), so each trip carries on. Ore it sees is mined (lava checked first).
async function branchMine2 (re, itemRe, want, j, maxMs) {
  const started = Date.now()
  const d = house.mineLegDir || [1, 0]; const side = [-d[1], d[0]]
  const st = house.mineBranch || (house.mineBranch = { x: feetPos().x, y: feetPos().y, z: feetPos().z, done: 0 })
  const origin = new Vec3(st.x, st.y, st.z)
  const back = async (to) => { bot.pathfinder.setMovements(calmMoves()); try { await walk(new goals.GoalBlock(to.x, to.y, to.z), 30000) } catch (e) {} bot.pathfinder.setMovements(moves) }
  const enough = () => countItem(itemRe) >= want || Date.now() - started > maxMs || j.cancelled || bot.health < 10 || bot.food < 6 || evening()
  bot.chat('Branch mining: a main tunnel with side tunnels every 3 blocks.')
  // walk to where the main tunnel got to
  const mainEnd = origin.offset(d[0] * st.done, 0, d[1] * st.done)
  if (st.done) await back(mainEnd)
  while (!enough()) {
    // 3 more along the main tunnel (2 wide)
    let ok = true
    for (let k = 0; k < 3 && ok && !enough(); k++) { ok = await tunnelStep(d[0], d[1], j, side); await mineSeenOre(re, itemRe, want, j) }
    if (!ok) { log('Main tunnel blocked (water, lava or gravel): stopping here'); break }
    st.done += 3; saveHouse()
    const mouth = feetPos()
    for (const s of [side, [-side[0], -side[1]]]) {
      if (enough()) break
      // (the main tunnel is 2 wide: the far-side branch starts one further over)
      if (s === side) await back(mouth.offset(side[0], 0, side[1]))
      for (let k = 0; k < 24 && !enough(); k++) { if (!(await tunnelStep(s[0], s[1], j))) break; await mineSeenOre(re, itemRe, want, j) }
      await back(s === side ? mouth.offset(side[0], 0, side[1]) : mouth)
      if (countItem('torch')) await placeTorch(feetPos()).catch(() => {}) // (marks a finished branch)
    }
    await back(mouth)
  }
  log(`Branch mining done: main tunnel ${st.done} long, ${countItem(itemRe)} ${String(itemRe.source || itemRe).replace(/[^a-z_ ]/g, '')}`)
  await back(origin)
}
// A 2-high tunnel along the bottom of the mine. Before each step: no lava or water beside it, no sand or
// gravel over it. Ore it can see from the tunnel (open to the tunnel or a cave it breaks into) is mined.
// It turns back when hurt, hungry or in the evening. Each trip goes a new way from the bottom.
async function branchMine (re, itemRe, want, j, maxMs) {
  const started = Date.now()
  const ids = bot.registry.blocksArray.filter((b) => re.test(b.name)).map((b) => b.id)
  const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]]
  let di = (house && house.mineDir) || 0
  let lastTorch = null; let turns = 0
  const mineSeen = async () => {
    for (let k = 0; k < 10 && !j.cancelled && countItem(itemRe) < want; k++) {
      const p = bot.findBlocks({ matching: ids, maxDistance: 6, count: 30 }).find((q) => canSee(q) && !houseBlock(q) && inReach(bot.blockAt(q)) && !nearLava(q))
      if (!p) return
      await holdBestToolFor(bot.blockAt(p))
      try { await bot.dig(bot.blockAt(p), true); log(`Got ore from my tunnel: I have ${countItem(itemRe)}`) } catch (e) { return }
      memory.oreDone(p)
      await pickUpItems(p.offset(0.5, 0, 0.5), j, 3)
    }
  }
  const unsafe = (q) => { const b = bot.blockAt(q); if (!b || isLava(b) || isWater(b)) return true; return [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => { const n = bot.blockAt(q.offset(dx, dy, dz)); return !n || isLava(n) || isWater(n) }) }
  bot.chat('Tunnelling along the bottom of my mine for ore.'); log('Tunnelling along the bottom of my mine')
  for (let step = 0; step < 32 && countItem(itemRe) < want && Date.now() - started < maxMs && !j.cancelled; step++) {
    if (bot.health < 10 || bot.food < 6 || evening()) { log(`Leaving my mine (${bot.health < 10 ? 'hurt' : bot.food < 6 ? 'hungry' : 'evening'})`); break }
    await mineSeen()
    if (countItem(itemRe) >= want) break
    const f = feetPos(); const d = dirs[di % 4]
    const a = f.offset(d[0], 0, d[1]); const a2 = a.offset(0, 1, 0)
    const top = bot.blockAt(a2.offset(0, 1, 0))
    if (unsafe(a) || unsafe(a2) || (top && FALLING.test(top.name)) || houseBlock(a)) {
      di++; if (++turns > 4) { log('Water, lava or gravel every way: leaving my mine'); break }
      continue
    }
    for (const q of [a2, a]) { const b = bot.blockAt(q); if (b && b.boundingBox === 'block') { await holdBestToolFor(b); await bot.dig(b, true).catch(() => {}) } }
    const floor = bot.blockAt(a.offset(0, -1, 0))
    if (floor && floor.boundingBox !== 'block') { const it = bot.inventory.items().find((i) => /^(cobblestone|cobbled_deepslate|dirt)$/.test(i.name)); if (!it || !(await placeAt(a.offset(0, -1, 0), it.name))) { di++; continue } }
    bot.pathfinder.setMovements(calmMoves())
    try { await walk(new goals.GoalBlock(a.x, a.y, a.z), 8000) } catch (e) {}
    bot.pathfinder.setMovements(moves)
    if (!feetPos().equals(a)) { di++; if (++turns > 4) break; continue }
    walkedTrail.push({ p: a.clone(), t: Date.now() }); if (walkedTrail.length > 300) walkedTrail.shift()
    if (countItem('torch') && (!lastTorch || lastTorch.distanceTo(a) > 8)) { if (await placeTorch(a).catch(() => false)) lastTorch = a }
  }
  await pickUpItems(feetPos().offset(0.5, 0, 0.5), j, 4)
  log(`Tunnel done at ${fmt(feetPos())}: ${countItem(itemRe)} ${String(itemRe.source || itemRe).replace(/[^a-z_ ]/g, '')}`)
  if (house) { house.mineDir = di + 1; saveHouse() }
}
async function mineOreFrom (re, itemRe, want, j, what, maxMs, start) {
  if (!groundSnap || groundSnap.start.distanceTo(start) > 8 || Date.now() - groundSnap.t > 1800000) snapGround(start)
  const started = Date.now()
  let fails = 0
  // torches for the way down, if it has coal (no charcoal trip for this)
  if (countItem('torch') < 8 && countItem(/^(coal|charcoal)$/)) await makeTorches(j, 8, false).catch((e) => log(`Torches: ${e.message}`))
  while (!j.cancelled && countItem(itemRe) < want && Date.now() - started < maxMs && fails < 6) {
    await sleep(20)
    if (!(await ensurePickaxe(j))) { log('No pickaxe to mine with'); break }
    let p = findOre(re)[0] || findOre(re, 64)[0]
    // none in sight: ore it remembers seeing (not mined out)
    if (!p && !j.cancelled) {
      const o = memory.oreNear(/iron/.test(what) ? 'iron' : /coal/.test(what) ? 'coal' : what.replace(/^raw /, ''), 96)
      if (o) {
        bot.chat(`Going to the ${what} I remember at ${o.x} ${o.y} ${o.z}.`)
        await climbBackTo(start, j)
        await goTo({ x: o.x, y: null, z: o.z }, j, 4, 3).catch(() => {})
        start.x = feetPos().x; start.y = feetPos().y; start.z = feetPos().z
        snapGround(start)
        p = findOre(re)[0] || findOre(re, 64)[0]
        if (!p) memory.oreDone(o)
      }
    }
    for (let hop = 0; !p && hop < 3 && !j.cancelled; hop++) {
      if (hop === 0) bot.chat(`No ${what} I know of near here: looking somewhere else.`)
      await climbBackTo(start, j)
      const a = Math.random() * Math.PI * 2 + hop * 2.1; const me = bot.entity.position
      await goTo({ x: Math.round(me.x + Math.cos(a) * 60), y: null, z: Math.round(me.z + Math.sin(a) * 60) }, j, 6, 3).catch(() => {})
      start.x = feetPos().x; start.y = feetPos().y; start.z = feetPos().z
      snapGround(start)
      p = findOre(re, 64)[0]
    }
    if (!p) break
    const before = countItem(itemRe)
    await mineOreAt(p, re, j)
    if (countItem(itemRe) <= before) { fails++; badOre.set(p.toString(), Date.now()) } else log(`Got ${what}: I have ${countItem(itemRe)} now`)
  }
  await climbBackTo(start, j)
  return countItem(itemRe) >= want
}
// back up to where it started (up the steps it dug)
async function climbBackTo (start, j) {
  const up = () => feetPos().y >= start.y - 1 && bot.entity.position.distanceTo(start) < 4
  // the bottom of its mine (to walk down to next time)
  if (house && house.built && feetPos().y <= start.y - 4 && feetPos().distanceTo(start) < 40) { const f = feetPos(); house.mineBottom = { x: f.x, y: f.y, z: f.z } }
  if (!up() && !j.cancelled) await retrace(start, j).catch((e) => log(`Back up my steps: ${e.message}`))
  if (!up() && !j.cancelled) {
    log('Going back up')
    bot.pathfinder.setMovements(digMoves || moves)
    const think = bot.pathfinder.thinkTimeout
    // all the way up (not standing in its top step, 1 below: it then closed the steps around itself)
    const free = (q) => { const b = bot.blockAt(q); return b && b.boundingBox === 'empty' && !isWater(b) }
    const top = () => feetPos().y >= start.y && bot.entity.position.distanceTo(start) < 4
    for (let k = 0; k < 6 && !top() && !j.cancelled; k++) {
      bot.pathfinder.thinkTimeout = Math.min(30000, 10000 + k * 5000)
      const goal = free(start) && free(start.offset(0, 1, 0)) && k < 3 ? new goals.GoalBlock(start.x, start.y, start.z) : new goals.GoalNear(start.x, start.y, start.z, 1)
      const w = walk(goal, 90000).catch((e) => log(`Going back up: ${e.message}`))
      await Promise.race([w, waitFor(top, 90000)])
      if (!top() && up() && k >= 2) break // (at the top step and the goal can't be reached exactly: good enough)
      await sleep(300)
    }
    bot.pathfinder.thinkTimeout = think
    bot.pathfinder.setMovements(moves)
    bot.pathfinder.setGoal(null)
    // still down there: dig steps straight up (like out of a night hole)
    for (let k = 0; k < 3 && feetPos().y < start.y - 1 && !j.cancelled; k++) await digStairsUp(start.y)
    if (feetPos().y < start.y - 1) log("I couldn't get back up")
  }
  if (up() && !j.cancelled) await closeStairs(start, j)
  return up()
}
// Back on top: fill the top of the steps it dug down (from the bottom up, so each block has one under
// it) with cobblestone or dirt, so the hole it made isn't left open for players and animals to fall in.
async function closeStairs (start, j) {
  const cells = stairTrail.filter((c) => Date.now() - c.t < 1800000 && c.p.y <= start.y + 1 && c.p.y >= start.y - 3 &&
    Math.abs(c.p.x - start.x) <= 5 && Math.abs(c.p.z - start.z) <= 5)
  if (groundSnap && Date.now() - groundSnap.t < 1800000 && groundSnap.start.distanceTo(start) < 8) {
    for (const p of groundSnap.cells) {
      const b = bot.blockAt(p)
      if (b && b.boundingBox === 'empty' && !cells.some((c) => c.p.equals(p))) cells.push({ p, t: Date.now() })
    }
  }
  if (!cells.length) return
  const filler = () => bot.inventory.items().find((i) => /^(cobblestone|cobbled_deepslate|dirt|stone|andesite|diorite|granite|tuff|deepslate)$/.test(i.name))
  if (!filler()) { log('Nothing to close my steps with'); return }
  // stand where it started, out of the way of the steps
  if (!feetPos().equals(start)) { await goTo({ x: start.x, y: start.y, z: start.z }, j, 0, 2).catch(() => {}); await centerOnBlock(start, 1500) }
  let filled = 0
  const sealed = []
  // only what it can reach from there (the top of the way down, which is what matters): quick
  const eye = bot.entity.position.offset(0, 1.6, 0)
  const near = (p) => { const q = new Vec3(Math.max(p.x, Math.min(eye.x, p.x + 1)), Math.max(p.y, Math.min(eye.y, p.y + 1)), Math.max(p.z, Math.min(eye.z, p.z + 1))); return q.distanceTo(eye) } // to the nearest corner
  for (const c of cells.filter((c2) => near(c2.p) <= 4.4).sort((a, b) => a.p.y - b.p.y)) {
    if (j.cancelled) break
    const b = bot.blockAt(c.p)
    if (!b || b.boundingBox !== 'empty' || isWater(b) || isLava(b)) continue
    const f = feetPos(); if ((c.p.x === f.x && c.p.z === f.z && (c.p.y === f.y || c.p.y === f.y + 1))) continue
    const it = filler(); if (!it) break
    if (await placeAt(c.p, it.name)) { filled++; sealed.push({ x: c.p.x, y: c.p.y, z: c.p.z }) } else log(`Couldn't close ${fmt(c.p)}`)
  }
  stairTrail = stairTrail.filter((c) => !cells.includes(c))
  log(`Closed my steps down (${filled} block${filled === 1 ? '' : 's'})`)
  // (the house's one mine: where it is and what closes it)
  if (house && house.built && filled && start.distanceTo(new Vec3(house.x0 + 2, house.y, house.z0 + 2)) < 200) {
    house.mine = { x: start.x, y: start.y, z: start.z }
    house.mineSeal = sealed
    saveHouse()
  }
}
// put a block of this item down beside it (like the crafting table)
async function placeNearMe (name) {
  const me = feetPos()
  const spots = []
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -1; dy <= 1; dy++) {
    if (!dx && !dz) continue
    const q = me.offset(dx, dy, dz); const cell = at(q); const ground = at(q, 0, -1, 0)
    if (!cell || cell.boundingBox !== 'empty' || isWater(cell) || isLava(cell) || !solid(ground) || underPlayer(q) || !inReach(ground)) continue
    spots.push(q)
  }
  spots.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  for (const q of spots.slice(0, 8)) {
    const it = bot.inventory.items().find((i) => i.name === name)
    if (!it) break
    await bot.equip(it, 'hand')
    try { await bot.placeBlock(at(q, 0, -1, 0), new Vec3(0, 1, 0)) } catch (e) {}
    if (await waitFor(() => (at(q) || {}).name === name, 1500)) return at(q)
  }
  throw new Error(`I couldn't find a spot to put the ${name.replace(/_/g, ' ')}`)
}
// a crafting table already standing close by (the house one), or the one it carries
async function withTable (j, work) {
  // a table standing within 40 blocks (the house one) first, walking to it; its own one only when
  // there is none (far from home), placed where it can see the spot and always taken back
  const t = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 40 })
  if (t) {
    if (!inReach(t) || inTheWay(t)) await goTo({ x: t.position.x, y: t.position.y, z: t.position.z }, j, 2, 3).catch(() => {})
    const t2 = bot.blockAt(t.position)
    if (t2 && t2.name === 'crafting_table' && inReach(t2)) return await work(t2)
  }
  return await atTable(j, work)
}
async function smeltIron (j, want = 99) {
  const n = Math.min(countItem('raw_iron'), want) // (only what it needs: 10 s each)
  if (!n) return
  if (!hasItem('furnace')) {
    if (countItem('cobblestone') < 8) { bot.chat('Mining stone for a furnace.'); await mineCobble(8, j) }
    if (countItem('cobblestone') < 8) throw new Error("I couldn't get 8 cobblestone for a furnace")
    await withTable(j, async (t) => { await craftItem('furnace', 1, t) })
  }
  // fuel: coal is best (8 items each); planks do 1.5 each
  const coal = countItem(/^(coal|charcoal)$/)
  const planksNeeded = coal ? 0 : Math.ceil(n / 1.5)
  if (planksNeeded) await makePlanks(planksNeeded)
  // the house furnace (or any standing one within 40) first; its own one placed only far from home
  let fb = null; let own = false
  const stand = bot.findBlock({ matching: bot.registry.blocksByName.furnace.id, maxDistance: 40 })
  if (stand) { await goTo({ x: stand.position.x, y: stand.position.y, z: stand.position.z }, j, 2, 3).catch(() => {}); fb = bot.blockAt(stand.position); if (!fb || fb.name !== 'furnace' || !inReach(fb)) fb = null }
  if (!fb) { fb = await placeNearMe('furnace'); own = true }
  log(`Smelting ${n} raw iron`)
  bot.chat(`Smelting ${n} iron.`)
  try {
    const f = await bot.openFurnace(fb)
    const fuel = bot.inventory.items().find((i) => /^(coal|charcoal)$/.test(i.name)) || bot.inventory.items().find((i) => /_planks$/.test(i.name))
    await f.putFuel(fuel.type, null, coal ? Math.min(fuel.count, Math.ceil(n / 8)) : Math.min(fuel.count, planksNeeded))
    await f.putInput(bot.registry.itemsByName.raw_iron.id, null, n)
    const until = Date.now() + n * 10500 + 15000
    let got = 0
    while (got < n && Date.now() < until && !j.cancelled) {
      await sleep(1000)
      if (f.outputItem()) { got += f.outputItem().count; await f.takeOutput().catch(() => {}) }
    }
    // anything left in it comes back out
    if (f.inputItem()) await f.takeInput().catch(() => {})
    if (f.fuelItem()) await f.takeFuel().catch(() => {})
    f.close()
  } finally {
    if (own) {
      await holdBestToolFor(fb)
      houseDigOK++; try { await bot.dig(bot.blockAt(fb.position), true).catch(() => {}) } finally { houseDigOK-- } // (its own furnace: never left behind)
      await pickUpItems(fb.position.offset(0.5, 0, 0.5), j, 4)
    }
  }
}
// ---------- cooking ----------
// Raw meat and fish go in a furnace: cooked food fills 2-3 times as much. It uses the furnace in its house
// (it puts one there the first time), or else one it carries (or makes from 8 cobblestone), placed
// beside it and picked up again. Fuel: coal or charcoal (8 items each), else planks or logs (1.5 each).
const RAW_FOOD = { beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', chicken: 'cooked_chicken', rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon' }
const rawFood = () => bot.inventory.items().filter((i) => RAW_FOOD[i.name])
const rawFoodCount = () => rawFood().reduce((n, i) => n + i.count, 0)
const cookedCount = () => bot.inventory.items().filter((i) => Object.values(RAW_FOOD).includes(i.name)).reduce((n, i) => n + i.count, 0)
const houseFurnaceNear = (d = 48) => house && house.built && housePlan(house).center.distanceTo(bot.entity.position) < d
async function makeFurnace (j) {
  if (hasItem('furnace') || j.cancelled) return
  if (countItem('cobblestone') < 8) { bot.chat('Mining stone for a furnace.'); await mineCobble(8, j) }
  if (j.cancelled) return
  if (countItem('cobblestone') < 8) throw new Error("I couldn't get 8 cobblestone for a furnace")
  await withTable(j, async (t) => { await craftItem('furnace', 1, t) })
  if (!(await waitFor(() => hasItem('furnace'), 3000))) throw new Error("the furnace I made didn't arrive")
}
// fuel for n items: returns false when there's nothing to burn
async function fuelReady (n) {
  if (countItem(/^(coal|charcoal)$/) * 8 >= n) return true
  const wood = () => countItem(/_planks$/) + countItem(/_log$/) * 4
  const need = Math.ceil(n / 1.5)
  if (wood() < need) return countItem(/^(coal|charcoal)$/) > 0 || wood() > 0
  if (countItem(/_planks$/) < need) await makePlanks(need)
  return true
}
// smelt or cook n of `input` in furnace block fb; returns how many came out
async function useFurnace (j, fb, input, n) {
  const f = await bot.openFurnace(fb)
  let got = 0
  try {
    // last time's output (house furnace) comes out first
    if (f.outputItem()) await f.takeOutput().catch(() => {})
    if (f.inputItem() && f.inputItem().name !== input) await f.takeInput().catch(() => {})
    const coal = bot.inventory.items().find((i) => /^(coal|charcoal)$/.test(i.name))
    const planks = bot.inventory.items().find((i) => /_planks$/.test(i.name))
    const logs = bot.inventory.items().find((i) => /_log$/.test(i.name))
    const fuel = coal && (coal.count * 8 >= n || !(planks || logs)) ? coal : planks || logs || coal
    if (!fuel) throw new Error('I have nothing to burn in the furnace')
    const fuelN = /coal/.test(fuel.name) ? Math.ceil(n / 8) : Math.ceil(n / 1.5)
    if (!f.fuelItem() || f.fuelItem().name === fuel.name) await f.putFuel(fuel.type, null, Math.min(fuel.count, fuelN))
    await f.putInput(bot.registry.itemsByName[input].id, null, n)
    const until = Date.now() + n * 10500 + 15000
    while (got < n && Date.now() < until && !j.cancelled) {
      await sleep(1000)
      const out = f.outputItem()
      if (out) { const c = out.count; await f.takeOutput().then(() => { got += c }).catch(() => {}) }
      if (!f.inputItem() && !f.outputItem() && got < n) break // nothing left to do (it ran out of fuel or the input is gone)
    }
    if (f.inputItem()) await f.takeInput().catch(() => {})
    if (f.fuelItem() && !house) await f.takeFuel().catch(() => {})
  } finally { f.close() }
  return got
}
// the furnace to use: the house one (put there the first time), or one it carries / makes, placed beside it
async function furnaceToUse (j) {
  if (houseFurnaceNear()) {
    const plan = housePlan(house)
    if (!(await enterHouse(j))) { if (j.cancelled) return null; throw new Error("I couldn't get into my house to use the furnace") }
    if ((bot.blockAt(plan.furnace) || {}).name !== 'furnace') {
      await makeFurnace(j)
      if (j.cancelled) return null
      if (!inHouse()) await enterHouse(j)
      if (!(await placeAt(plan.furnace, 'furnace'))) throw new Error("I couldn't put a furnace in my house")
      log('Put a furnace in my house')
    }
    return { fb: bot.blockAt(plan.furnace), carried: false }
  }
  await makeFurnace(j)
  if (j.cancelled) return null
  return { fb: await placeNearMe('furnace'), carried: true }
}
async function putFurnaceAway (fb, j) {
  await holdBestToolFor(fb)
  await bot.dig(bot.blockAt(fb.position), true).catch(() => {})
  await pickUpItems(fb.position.offset(0.5, 0, 0.5), j, 4)
}
async function cookFood (j) {
  if (!rawFoodCount()) return 0
  const got = await furnaceToUse(j)
  if (!got || j.cancelled) return 0
  const { fb, carried } = got
  let total = 0
  try {
    for (const it of rawFood()) {
      if (j.cancelled) break
      const n = Math.min(it.count, 64)
      if (!(await fuelReady(n))) { if (!total) throw new Error('I have nothing to burn (no coal, planks or logs)'); break }
      log(`Cooking ${n} ${it.name}`)
      total += await useFurnace(j, bot.blockAt(fb.position), it.name, n)
    }
  } finally {
    if (carried) await putFurnaceAway(fb, j)
  }
  return total
}
// ---------- torches ----------
// A torch is a stick and a coal (or charcoal): 4 torches. No coal: logs burnt into charcoal in a furnace.
// It lights its house (one inside, two by the door, one at each outside corner) and puts torches down in
// the steps it digs underground (one every 6 steps).
const TORCH = /^(torch|wall_torch)$/
async function makeTorches (j, want, charcoalOk = true) {
  const need = () => Math.ceil(Math.max(0, want - countItem('torch')) / 4)
  if (!need()) return true
  let coal = countItem(/^(coal|charcoal)$/)
  if (coal < need() && charcoalOk && !j.cancelled) {
    const n = need() - coal
    if (logCount() < n + 1) { bot.chat('Getting wood for charcoal.'); await getWood(n + 1 - logCount() + 1, j) }
    if (j.cancelled) return false
    const log1 = bot.inventory.items().find((i) => /_log$/.test(i.name))
    if (!log1) throw new Error('I have no logs to make charcoal')
    const got = await furnaceToUse(j)
    if (!got || j.cancelled) return false
    try {
      // fuel: planks from one more log (keeps the logs for burning into charcoal)
      if (!countItem(/^(coal|charcoal)$/) && countItem(/_planks$/) < Math.ceil(n / 1.5)) await makePlanks(Math.ceil(n / 1.5))
      log(`Making ${n} charcoal`)
      await useFurnace(j, bot.blockAt(got.fb.position), bot.inventory.items().find((i) => /_log$/.test(i.name)).name, n)
    } finally { if (got.carried) await putFurnaceAway(got.fb, j) }
    coal = countItem(/^(coal|charcoal)$/)
  }
  const times = Math.min(need(), coal)
  if (!times) return countItem('torch') > 0
  if (countItem('stick') < times) await makeSticks(times)
  await craftItem('torch', times)
  await waitFor(() => countItem('torch') >= want || countItem('torch') >= times * 4, 3000)
  return countItem('torch') >= want
}
// a torch in cell p, standing on the block below it (or on a wall next to it)
async function placeTorch (p) {
  const cur = bot.blockAt(p)
  if (!cur) return false
  if (TORCH.test(cur.name)) return true
  if (cur.boundingBox !== 'empty' || isWater(cur) || isLava(cur)) return false
  for (const [dx, dy, dz] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
    const ref = bot.blockAt(p.offset(dx, dy, dz))
    const onPost = dy === -1 && ref && /_fence$|_wall$/.test(ref.name) // (a torch can stand on top of a fence post)
    if (!onPost && (!solid(ref) || /_door$|chest|crafting_table|_bed$|furnace|_fence|leaves|glass/.test(ref.name))) continue
    const it = bot.inventory.items().find((i) => i.name === 'torch')
    if (!it) return false
    handsBusy++
    try {
      await bot.equip(it, 'hand')
      await bot.lookAt(p.offset(0.5 + dx * 0.5, 0.5 + dy * 0.5, 0.5 + dz * 0.5), true)
      await bot.placeBlock(ref, new Vec3(-dx, -dy, -dz))
    } catch (e) {} finally { handsBusy-- }
    if (await waitFor(() => TORCH.test((bot.blockAt(p) || {}).name || ''), 1000)) return true
  }
  return false
}
function houseTorchSpots () {
  const h = house
  return [new Vec3(h.x0 + 2, h.y + 1, h.z0 + 3), // inside, between the table and the chest
    new Vec3(h.x0 + 1, h.y + 1, h.z0 - 1), new Vec3(h.x0 + 3, h.y + 1, h.z0 - 1), // either side of the door, outside
    new Vec3(h.x0 - 1, h.y + 1, h.z0 - 1), new Vec3(h.x0 + 5, h.y + 1, h.z0 - 1), new Vec3(h.x0 - 1, h.y + 1, h.z0 + 5), new Vec3(h.x0 + 5, h.y + 1, h.z0 + 5)]
}
const houseLit = () => house && house.built && houseTorchSpots().every((p) => { const b = bot.blockAt(p); return !b || TORCH.test(b.name) || b.boundingBox !== 'empty' })
async function lightHouse (j) {
  if (!house || !house.built) throw new Error('I have no house yet (say: build house)')
  const spots = houseTorchSpots().filter((p) => !TORCH.test((bot.blockAt(p) || {}).name || ''))
  if (!spots.length) return 0
  if (countItem('torch') < spots.length) await makeTorches(j, spots.length + 8)
  if (j.cancelled) return 0
  let n = 0
  // inside first, then round the outside
  for (const p of spots) {
    if (j.cancelled || !countItem('torch')) break
    const inside = p.x > house.x0 && p.x < house.x0 + 4 && p.z > house.z0 && p.z < house.z0 + 4
    if (inside) { if (!(await enterHouse(j))) continue } else {
      await leaveHouse(j)
      if (bot.entity.position.distanceTo(p.offset(0.5, 0, 0.5)) > 3.5) await goTo({ x: p.x, y: p.y, z: p.z }, j, 2, 2).catch(() => {})
    }
    if (await placeTorch(p)) n++; else log(`Couldn't put a torch at ${fmt(p)}`)
  }
  return n
}
async function cookJob (j, quiet = false) {
  const n = rawFoodCount()
  if (!n) { if (!quiet) bot.chat('I have no raw meat or fish to cook.'); return 0 }
  bot.chat(`Cooking ${n} raw food.`)
  const got = await cookFood(j)
  if (!j.cancelled) bot.chat(got ? `Done! I cooked ${got} food (I have ${cookedCount()} cooked food now).` : "I couldn't cook anything.")
  return got
}
// ---------- store things in the house chest ----------
// What it keeps on it: tools, weapon, shield, armour, food, a crafting table, saplings, and a few of the
// blocks and wood it uses all the time. Everything else goes into the chest in its house.
const KEEP = [
  [/_(pickaxe|axe|sword|shovel|hoe)$|^shield$|^bow$|^water_bucket$|_(helmet|chestplate|leggings|boots)$|^crafting_table$|^shears$|^flint_and_steel$|^bucket$|_bed$/, Infinity],
  [/_sapling$/, Infinity], [/^wheat_seeds$/, Infinity], [/^(coal|charcoal)$/, 16], [/^(arrow|spectral_arrow)$/, Infinity], [/^(string|feather|flint)$/, 16], [/_log$/, 8], [/_planks$/, 16], [/^stick$/, 8], [/^(cobblestone|cobbled_deepslate|dirt)$/, 32], [/^torch$/, Infinity]
]
// how many things it carries that it would put away
function storableCount () {
  const have = {}
  for (const i of bot.inventory.items()) have[i.name] = (have[i.name] || 0) + i.count
  return Object.entries(have).reduce((a, [name, n]) => a + Math.max(0, n - keepCount(name)), 0)
}
function keepCount (name) {
  if (bot.registry.foodsByName[name]) {
    if (Object.keys(RAW_FOOD).includes(name)) return Infinity // (raw: kept to cook)
    if (!storageBuilt()) return Infinity
    // cooked food: 10 on it, more goes into the food chest
    const cookedTotal = bot.inventory.items().filter((i) => bot.registry.foodsByName[i.name] && !Object.keys(RAW_FOOD).includes(i.name)).reduce((a, i) => a + i.count, 0)
    const mine = countItem(name)
    return cookedTotal <= 10 ? mine : Math.floor(mine * 10 / cookedTotal) // (10 in all, shared over the kinds)
  }
  if (storageBuilt()) { const tight = { log: 4, planks: 8, stick: 4, coal: 8, block: 16 }; if (/_log$/.test(name)) return tight.log; if (/_planks$/.test(name)) return tight.planks; if (name === 'stick') return tight.stick; if (/^(coal|charcoal)$/.test(name)) return tight.coal }
  const k = KEEP.find(([re]) => re.test(name))
  return k ? k[1] : 0
}
async function storeInChest (j) {
  if (!house || !house.built) throw new Error('I have no house with a chest yet (say: build house)')
  const plan = housePlan(house)
  const chestBlock = () => bot.blockAt(plan.chest)
  if (!chestBlock() || chestBlock().name !== 'chest') throw new Error('my chest is missing from my house')
  if (!(await enterHouse(j))) { await goTo({ x: plan.center.x, y: plan.center.y, z: plan.center.z }, j, 1, 2).catch(() => {}) }
  if (j.cancelled) return -1
  const chest = await bot.openContainer(chestBlock())
  let moved = 0
  try {
    // per kind of item: how many it keeps; the rest goes in
    const have = {}
    for (const i of bot.inventory.items()) have[i.name] = (have[i.name] || 0) + i.count
    for (const [name, n] of Object.entries(have)) {
      const extra = n - keepCount(name)
      if (extra <= 0 || j.cancelled) continue
      try { await chest.deposit(bot.registry.itemsByName[name].id, null, extra); moved += extra } catch (e) { log(`Couldn't put ${name} in the chest: ${e.message}`); if (/full|space/i.test(e.message)) break }
    }
  } finally { chest.close() }
  return moved
}
// ---------- storage: labelled chests beside the house ----------
// Four chests in a row east of the house (a gap between them, so they stay single chests), each with a
// sign on its front: Wood, Stone, Ores, Food. At the end of a trip it puts what it doesn't need into
// them by kind (anything else into the chest in the house); before a job it takes what the job needs.
const STORE_KINDS = [
  { kind: 'wood', label: ['Wood', 'ไม้'], re: /_log$|_wood$|_planks$|^stick$|_sapling$/ },
  { kind: 'stone', label: ['Stone', 'หิน'], re: /^(cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|tuff|deepslate|dirt|coarse_dirt|gravel|sand|red_sand|sandstone|flint|calcite|clay_ball)$/ },
  { kind: 'ores', label: ['Ores', 'แร่'], re: /^raw_|_ingot$|_nugget$|^(coal|charcoal|diamond|emerald|lapis_lazuli|redstone|quartz|amethyst_shard)$/ },
  { kind: 'food', label: ['Food', 'อาหาร'], re: /^(wheat|wheat_seeds|egg|sugar|sugar_cane|beetroot_seeds|pumpkin_seeds|melon_seeds|cocoa_beans)$/, food: true }
]
const kindOf = (name) => { const k = STORE_KINDS.find((x) => x.re.test(name) || (x.food && bot.registry.foodsByName[name])); return k ? k.kind : null }
function storageSpots () {
  if (!house) return []
  // in the storage room on the east side of the house: a row of 4 along its back wall, signs facing the aisle
  return STORE_KINDS.map((k, i) => ({ kind: k.kind, label: k.label, p: new Vec3(house.x0 + 6, house.y + 1, house.z0 + 1 + i), face: new Vec3(-1, 0, 0), sign: new Vec3(house.x0 + 6, house.y + 2, house.z0 + 1 + i) }))
}
const storageBuilt = () => !!(house && house.chests && house.chests.length >= 4 && house.chests.every((c) => (bot.blockAt(new Vec3(c.x, c.y, c.z)) || { name: 'chest' }).name === 'chest'))
async function buildStorage (j) {
  if (!house || !house.built) throw new Error('I have no house yet')
  const spots = storageSpots()
  const need = spots.filter((s) => (bot.blockAt(s.p) || {}).name !== 'chest').length
  const signsNeed = spots.filter((s) => !/_sign$/.test((bot.blockAt(s.sign) || {}).name || '')).length
  // 8 planks a chest; signs: 6 planks + 1 stick make 3
  const planks = need * 8 + 12
  if (countItem(/_planks$/) < planks) {
    await takeFromStorage(/_log$/, Math.ceil(planks / 4), j).catch(() => {})
    const logsNeed = Math.ceil((planks - countItem(/_planks$/)) / 4)
    if (countItem(/_log$/) < logsNeed) await getWood(logsNeed + 1, j)
    await makePlanks(planks).catch((e) => log(`Planks: ${e.message}`))
  }
  if (j.cancelled) return 0
  if (countItem('stick') < 2) await makeSticks(2).catch(() => {})
  bot.chat('Building my storage: 4 labelled chests beside my house (wood, stone, ores, food).')
  await withTable(j, async (t) => {
    while (countItem('chest') < need) { const b = countItem('chest'); await craftItem('chest', 1, t); if (countItem('chest') <= b) break }
    const sign = bot.inventory.items().find((i) => /_planks$/.test(i.name)).name.replace(/_planks$/, '_sign')
    while (countItem(/_sign$/) < signsNeed && bot.registry.itemsByName[sign]) { const b = countItem(/_sign$/); await craftItem(sign, 1, t).catch(() => {}); if (countItem(/_sign$/) <= b) break }
  })
  await leaveHouse(j)
  const chests = []
  for (const s of spots) {
    if (j.cancelled) break
    // stand in the aisle beside it (the chest then faces the aisle, its sign on that side)
    const stand = s.p.plus(s.face).offset(0, 0, s.p.z > house.z0 + 2 ? -1 : 1)
    await goTo({ x: stand.x, y: stand.y, z: stand.z }, j, 0, 2).catch(() => {})
    const ground = bot.blockAt(s.p.offset(0, -1, 0))
    if (ground && ground.boundingBox !== 'block' && hasItem('dirt')) await placeAt(s.p.offset(0, -1, 0), 'dirt')
    const cell = bot.blockAt(s.p)
    if (cell && cell.boundingBox === 'block' && cell.name !== 'chest') await bot.dig(cell, true).catch(() => {})
    if ((bot.blockAt(s.p) || {}).name !== 'chest') {
      bot.setControlState('sneak', true) // (sneaking: it stays a single chest, not joined to the one beside it)
      let ok = false
      try { ok = await placeAt(s.p, 'chest') } finally { bot.setControlState('sneak', false) }
      if (!ok) { log(`Couldn't put a chest at ${fmt(s.p)}`); continue }
    }
    chests.push({ kind: s.kind, x: s.p.x, y: s.p.y, z: s.p.z })
    if (house.shed) await labelChest(s.p, s.label, s.face, s.sign).catch((e) => log(`Sign for the ${s.kind} chest: ${e.message}`))
  }
  if (chests.length) { house.chests = chests; saveHouse() }
  bot.chat(chests.length >= 4 ? 'Storage done: chests for wood, stone, ores and food, east of my house.' : `I put down ${chests.length} of my 4 chests.`)
  return chests.length
}
async function labelChest (p, label, face = new Vec3(0, 0, -1), signAt = null) {
  // (signAt: a wall sign there, on the wall behind it, instead of on the chest's front)
  const front = signAt || p.plus(face)
  const backing = signAt ? signAt.minus(face) : p
  if (/_sign$/.test((bot.blockAt(front) || {}).name || '')) return
  const sign = bot.inventory.items().find((i) => /_sign$/.test(i.name) && !/hanging/.test(i.name))
  if (!sign) throw new Error('no sign')
  let sb = null
  for (let k = 0; k < 3 && !sb; k++) {
    const it = bot.inventory.items().find((i) => /_sign$/.test(i.name) && !/hanging/.test(i.name)); if (!it) break
    await bot.equip(it, 'hand')
    bot.setControlState('sneak', true) // (else the click opens the chest)
    try {
      await sleep(400)
      await bot.lookAt(backing.offset(0.5 + face.x * 0.5, 0.5, 0.5 + face.z * 0.5), true)
      await bot.placeBlock(bot.blockAt(backing), face).catch(() => {})
    } finally { bot.setControlState('sneak', false) }
    sb = await waitFor(() => /_sign$/.test((bot.blockAt(front) || {}).name || ''), 1500) ? bot.blockAt(front) : null
  }
  if (!sb) throw new Error('the sign did not stay')
  await sleep(300)
  try { bot.updateSign(sb, `${label[0]}\n${label[1]}`) } catch (e) { log(`Writing the sign: ${e.message}`) }
}
function storageChest (kind) {
  const c = house && house.chests && house.chests.find((x) => x.kind === kind)
  if (!c) return null
  const b = bot.blockAt(new Vec3(c.x, c.y, c.z))
  return b && b.name === 'chest' ? b : null
}
async function openStorage (kind, j) {
  const b = storageChest(kind); if (!b) return null
  if (bot.entity.position.distanceTo(b.position.offset(0.5, 0.5, 0.5)) > 4) { await leaveHouse(j); await goTo({ x: b.position.x - 1, y: b.position.y, z: b.position.z }, j, 1, 2).catch(() => {}) }
  if (j.cancelled) return null
  return await bot.openContainer(storageChest(kind))
}
// put what it doesn't need into the chests by kind; the rest (string, wool, spare gear) into the house chest
async function storeSorted (j) {
  let moved = 0
  if (storageBuilt()) {
    for (const k of STORE_KINDS) {
      if (j.cancelled) break
      const have = {}
      for (const i of bot.inventory.items()) if (kindOf(i.name) === k.kind) have[i.name] = (have[i.name] || 0) + i.count
      const extra = Object.entries(have).map(([name, n]) => [name, n - keepCount(name)]).filter(([, e]) => e > 0)
      if (!extra.length) continue
      const chest = await openStorage(k.kind, j).catch((e) => { log(`Opening the ${k.kind} chest: ${e.message}`); return null })
      if (!chest) continue
      try {
        for (const [name, e] of extra) { try { await chest.deposit(bot.registry.itemsByName[name].id, null, e); moved += e } catch (err) { log(`Couldn't put ${name} in the ${k.kind} chest: ${err.message}`) } }
        house.chestKnown = house.chestKnown || {}
        house.chestKnown[k.kind] = chest.containerItems().reduce((a, i) => { a[i.name] = (a[i.name] || 0) + i.count; return a }, {})
      } finally { chest.close() }
    }
    saveHouse()
  }
  const rest = await storeInChest(j).catch((e) => { log(`House chest: ${e.message}`); return 0 })
  return moved + Math.max(0, rest)
}
// take up to n of an item (name or /re/) from the storage chests (it goes there only when near home)
async function takeFromStorage (what, n, j) {
  if (!storageBuilt() || !house || bot.entity.position.distanceTo(housePlan(house).center) > 64) return 0
  const re = what instanceof RegExp ? what : new RegExp(`^${what}$`)
  const probe = what instanceof RegExp ? (bot.registry.itemsArray.find((i) => re.test(i.name)) || {}).name : what
  const kind = probe ? kindOf(probe) : null
  if (!kind) return 0
  const known = house.chestKnown && house.chestKnown[kind]
  if (known && !Object.keys(known).some((k) => re.test(k))) return 0
  const chest = await openStorage(kind, j); if (!chest) return 0
  let got = 0
  try {
    for (const it of chest.containerItems().filter((i) => re.test(i.name))) {
      if (got >= n) break
      const c = Math.min(n - got, it.count)
      try { await chest.withdraw(it.type, null, c); got += c } catch (e) { log(`Taking ${it.name}: ${e.message}`) }
    }
    house.chestKnown = house.chestKnown || {}
    house.chestKnown[kind] = chest.containerItems().reduce((a, i) => { a[i.name] = (a[i.name] || 0) + i.count; return a }, {})
    saveHouse()
  } finally { chest.close() }
  if (got) log(`Took ${got} ${String(probe).replace(/_/g, ' ')} from my ${kind} chest`)
  return got
}
// ---------- spare gear in the chest ----------
// 'spare' puts a spare kit in the house chest: a stone pickaxe and a stone axe (made from 6 cobblestone),
// cooked food over 8, and armour, tools and weapons it has two of. After dying it goes home first and
// takes what it is missing from the chest (tools, weapon, shield, armour, bow and arrows, food), puts the
// armour on, and only then (in the day) goes back for its things.
const GEAR = [['pickaxe', /_pickaxe$/, 'stone_pickaxe'], ['axe', /_axe$/, 'stone_axe']]
const TIER = (n) => { const i = PICK_TIER.indexOf(n.split('_')[0]); return i < 0 ? 99 : i } // (0 = best)
async function openHouseChest (j) {
  if (!house || !house.built) throw new Error('I have no house with a chest yet (say: build house)')
  const plan = housePlan(house)
  if ((bot.blockAt(plan.chest) || {}).name !== 'chest') throw new Error('my chest is missing from my house')
  if (!(await enterHouse(j))) { if (j.cancelled) return null; await goTo({ x: plan.center.x, y: plan.center.y, z: plan.center.z }, j, 1, 2).catch(() => {}) }
  if (j.cancelled) return null
  return await bot.openContainer(bot.blockAt(plan.chest))
}
// take up to n of an item from the chest in the house
async function takeFromHouseChest (name, n, j) {
  const chest = await openHouseChest(j); if (!chest) return 0
  let got = 0
  try {
    for (const it of chest.containerItems().filter((i) => i.name === name)) {
      if (got >= n || j.cancelled) break
      const c = Math.min(n - got, it.count)
      try { await chest.withdraw(it.type, null, c); got += c } catch (e) { log(`Taking ${name}: ${e.message}`); break }
    }
  } finally { chest.close() }
  if (got) log(`Took ${got} ${name.replace(/_/g, ' ')} from the chest in my house`)
  return got
}
async function stockSpare (j) {
  // spare stone tools first (cobblestone it has, or mines)
  for (const [, re, make] of GEAR) {
    if (countItem(re) >= 2 || j.cancelled) continue
    if (countItem('cobblestone') < 3) { bot.chat('Mining stone for spare tools.'); await mineCobble(3, j) }
    if (countItem('cobblestone') < 3) throw new Error('I need 3 cobblestone for each spare tool')
    if (countItem('stick') < 2) await makeSticks(2)
    const before = countItem(re)
    await withTable(j, async (t) => { await craftItem(make, 1, t) })
    await waitFor(() => countItem(re) > before, 3000)
  }
  if (j.cancelled) return 0
  const chest = await openHouseChest(j)
  if (!chest) return 0
  let n = 0
  const put = async (it, count) => { try { await chest.deposit(it.type, null, count); n += count } catch (e) { log(`Couldn't put ${it.name} in the chest: ${e.message}`) } }
  try {
    const inChest = (re) => chest.containerItems().filter((i) => re.test(i.name)).length
    // the worse of each pair of tools / weapons goes in (it keeps the best)
    for (const [, re] of [...GEAR, ['sword', /_sword$/]]) {
      const mine = bot.inventory.items().filter((i) => re.test(i.name)).sort((a, b) => TIER(a.name) - TIER(b.name))
      if (mine.length >= 2 && inChest(re) < 2) await put(mine[mine.length - 1], 1)
    }
    // armour it has but isn't wearing (spares)
    for (const it of bot.inventory.items().filter((i) => /_(helmet|chestplate|leggings|boots)$/.test(i.name))) await put(it, it.count)
    // a second shield, bucket or bow
    for (const name of ['shield', 'bow']) { const all = bot.inventory.items().filter((i) => i.name === name); if (all.length >= 2) await put(all[1], 1) }
    // cooked food over 8 (up to 16 in the chest)
    const cooked = bot.inventory.items().filter((i) => Object.values(RAW_FOOD).includes(i.name) || i.name === 'bread')
    let extra = cooked.reduce((a, i) => a + i.count, 0) - 8
    const room = 16 - chest.containerItems().filter((i) => bot.registry.foodsByName[i.name]).reduce((a, i) => a + i.count, 0)
    extra = Math.min(extra, room)
    for (const it of cooked) { if (extra <= 0) break; const c = Math.min(extra, it.count); await put(it, c); extra -= c }
  } finally { chest.close() }
  house.spare = true; saveHouse()
  return n
}
async function takeSpare (j) {
  const chest = await openHouseChest(j)
  if (!chest) return 0
  let n = 0
  const take = async (it, count) => { try { await chest.withdraw(it.type, null, count); n += count } catch (e) { log(`Couldn't take ${it.name}: ${e.message}`) } }
  try {
    const box = () => chest.containerItems()
    const best = (re) => box().filter((i) => re.test(i.name)).sort((a, b) => TIER(a.name) - TIER(b.name))[0]
    for (const [, re] of GEAR) if (!countItem(re)) { const it = best(re); if (it) await take(it, 1) }
    if (!countItem(/_sword$/) && !countItem(/_axe$/)) { const it = best(/_sword$/); if (it) await take(it, 1) }
    for (const [name, slot] of ARMOUR.map(([nm, sl]) => [nm.replace('iron_', ''), sl])) {
      if (wearing(slot) || countItem(new RegExp(`_${name}$`))) continue
      const it = box().filter((i) => new RegExp(`_${name}$`).test(i.name)).sort((a, b) => armourRank(b.name) - armourRank(a.name))[0]
      if (it) await take(it, 1)
    }
    for (const name of ['shield', 'bow', 'water_bucket']) if (!hasItem(name) && !(name === 'shield' && hasShield())) { const it = box().find((i) => i.name === name); if (it) await take(it, 1) }
    if (hasItem('bow') && countItem('arrow') < 16) { const it = box().find((i) => i.name === 'arrow'); if (it) await take(it, Math.min(it.count, 32)) }
    const food = goodFood().reduce((a, i) => a + i.count, 0)
    if (food < 8) for (const it of box().filter((i) => bot.registry.foodsByName[i.name] && !BAD_FOOD.test(i.name))) { const want = 12 - goodFood().reduce((a, i) => a + i.count, 0); if (want <= 0) break; await take(it, Math.min(want, it.count)) }
  } finally { chest.close() }
  await sleep(300)
  await wearArmour()
  await wearShield()
  return n
}
// ---------- iron armour ----------
// Helmet 5, chestplate 8, leggings 7, boots 4 iron (24 for all four). It mines it (several veins), smelts
// it, crafts the pieces it hasn't got and puts them on.
const ARMOUR = [['iron_helmet', 'head', 5], ['iron_chestplate', 'torso', 8], ['iron_leggings', 'legs', 7], ['iron_boots', 'feet', 4]]
const ARMOUR_SLOT = { head: 5, torso: 6, legs: 7, feet: 8 }
const wearing = (slot) => { const it = bot.inventory.slots[ARMOUR_SLOT[slot]]; return it ? it.name : null }
const ARMOUR_RANK = ['leather', 'golden', 'chainmail', 'copper', 'iron', 'diamond', 'netherite']
const armourRank = (name) => name ? ARMOUR_RANK.indexOf(name.split('_')[0]) : -1
async function wearArmour () {
  for (const [name, slot] of ARMOUR) {
    const it = bot.inventory.items().find((i) => i.name === name)
    if (it && armourRank(wearing(slot)) < armourRank(name)) await bot.equip(it, slot).catch((e) => log(`Couldn't put on the ${name}: ${e.message}`))
  }
}
async function makeIronArmour (j) {
  const say = (t) => { log(t); bot.chat(t) }
  await wearArmour()
  const todo = ARMOUR.filter(([name, slot]) => armourRank(wearing(slot)) < armourRank(name) && !hasItem(name))
  if (!todo.length) { await wearArmour(); say('I already wear iron armour.'); return true }
  const need = todo.reduce((n, [, , k]) => n + k, 0)
  if (!hasItem('stone_pickaxe') && !hasItem('iron_pickaxe') && !hasItem('diamond_pickaxe')) { say('I need a stone pickaxe first.'); await makeTools(j); if (j.cancelled) return false }
  const start = feetPos()
  const ore = need - countItem('iron_ingot') - countItem('raw_iron')
  if (ore > 0) {
    say(`Mining ${ore} iron for ${todo.map(([n]) => n.replace('iron_', '')).join(', ')}.`)
    await mineOre(IRON_ORE, 'raw_iron', ore + countItem('raw_iron'), j, 'raw iron', 900000)
    if (j.cancelled) return false
  }
  // fuel: planks when there's no coal (1.5 iron each)
  const smelt = Math.max(0, Math.min(countItem('raw_iron'), need - countItem('iron_ingot')))
  const planksNeeded = (countItem(/^(coal|charcoal)$/) ? 0 : Math.ceil(smelt / 1.5)) + (hasItem('crafting_table') ? 0 : 4)
  const haveWood = countItem(/_log$/) * 4 + countItem(/_planks$/)
  if (haveWood < planksNeeded) { say('Getting some wood for the furnace.'); await getWood(Math.ceil((planksNeeded - haveWood) / 4) + 1, j) }
  if (j.cancelled) return false
  await smeltIron(j, smelt)
  if (j.cancelled) return false
  // the pieces it can make with what it has, the chestplate first (most protection)
  let ingots = countItem('iron_ingot')
  const make = [...todo].sort((a, b) => b[2] - a[2]).filter(([, , k]) => { if (ingots >= k) { ingots -= k; return true } return false })
  if (make.length) await withTable(j, async (t) => { for (const [name] of make) await craftItem(name, 1, t) })
  await wearArmour()
  await climbBackTo(start, j)
  const worn = ARMOUR.filter(([name, slot]) => wearing(slot) === name).map(([n]) => n.replace('iron_', ''))
  if (worn.length === 4) { say('Done! I wear a full set of iron armour.'); return true }
  say(`I wear iron ${worn.join(', ') || 'nothing'} now: I found no more iron near here for the rest.`)
  return false
}
async function makeIronGear (j) {
  const say = (t) => { log(t); bot.chat(t) }
  const wantPick = !hasItem('iron_pickaxe'); const wantAxe = !hasItem('iron_axe'); const wantShield = !hasItem('shield') && !hasShield()
  const need = (wantPick ? 3 : 0) + (wantAxe ? 3 : 0) + (wantShield ? 1 : 0)
  if (!need) { say('I already have an iron pickaxe, an iron axe and a shield.'); return true }
  if (!hasItem('stone_pickaxe') && !hasItem('iron_pickaxe')) { say('I need a stone pickaxe first.'); await makeTools(j); if (j.cancelled) return false }
  const start = feetPos()
  const ore = need - countItem('iron_ingot') - countItem('raw_iron')
  if (ore > 0) {
    say(`Mining ${ore} iron.`)
    await mineOre(IRON_ORE, 'raw_iron', ore + countItem('raw_iron'), j, 'raw iron')
    if (j.cancelled) return false
    // a little coal on the way is nice, not needed
  }
  if (j.cancelled) return false
  // wood: fuel (planks, when there's no coal), the shield, sticks, a table if it has none
  const planksNeeded = (countItem(/^(coal|charcoal)$/) ? 0 : Math.ceil(Math.min(countItem('raw_iron'), need) / 1.5)) + (wantShield ? 6 : 0) + 2 +
    (hasItem('crafting_table') ? 0 : 4) + (hasItem('furnace') ? 0 : 0)
  const haveWood = countItem(/_log$/) * 4 + countItem(/_planks$/)
  if (haveWood < planksNeeded) { say('Getting some wood for the furnace and the shield.'); await getWood(Math.ceil((planksNeeded - haveWood) / 4), j) }
  if (j.cancelled) return false
  await smeltIron(j, need - countItem('iron_ingot'))
  const ingots = countItem('iron_ingot')
  if (ingots < need) throw new Error(`I only have ${ingots} iron (I found no more iron ore near here)`)
  await makeSticks(4)
  if (wantShield) await planksOfOneKind(6)
  await withTable(j, async (t) => {
    if (wantPick) await craftItem('iron_pickaxe', 1, t)
    if (wantAxe) await craftItem('iron_axe', 1, t)
    if (wantShield) await craftItem('shield', 1, t)
  })
  await wearShield()
  await climbBackTo(start, j) // (picking things up can take it back down the steps)
  say('Done! I have an iron pickaxe, an iron axe and a shield.')
  return true
}

// ---------- staying alive: eat, fight, run, shelter at night, hunt for food ----------
// Runs by itself next to whatever job it is doing. When it has to act (a monster, night, no food) it
// pauses the job, deals with it, then starts the job again.
const FIGHT = /^(zombie|husk|drowned|zombie_villager|skeleton|stray|bogged|parched|spider|cave_spider|witch|pillager|vindicator|silverfish|endermite|slime|creeper)$/
const RUN_FROM = /^(warden|creaking|ravager|evoker|wither|wither_skeleton|elder_guardian|giant|piglin_brute|zoglin|breeze|blaze)$/
const ANIMALS = /^(cow|pig|sheep|chicken|rabbit|mooshroom)$/
const BAD_FOOD = /^(rotten_flesh|spider_eye|poisonous_potato|pufferfish|chicken|suspicious_stew)$/
const BUILT = /bricks|_planks$|glass|wool$|concrete|polished_|^cut_|^smooth_|_door$|_fence|_wall$|_stairs$|_slab$|bookshelf|^chiseled_|_tiles$|obsidian/
const NATURAL = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mycelium|stone|andesite|diorite|granite|tuff|deepslate|clay|terracotta|.*_terracotta|sandstone)$/
const foodItems = () => bot.inventory.items().filter((i) => bot.registry.foodsByName[i.name])
const goodFood = () => foodItems().filter((i) => !BAD_FOOD.test(i.name))
const timeOfDay = () => (bot.time && bot.time.timeOfDay) || 0
const thunder = () => (bot.thunderState || 0) > 0
const isNight = () => (timeOfDay() >= 12300 && timeOfDay() < 23400) || thunder()
const fullDay = () => timeOfDay() >= 1000 && timeOfDay() < 12000 && !thunder()
const weapon = () => {
  const order = ['netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe', 'diamond_sword', 'iron_sword', 'stone_sword', 'wooden_sword']
  for (const n of order) { const it = bot.inventory.items().find((i) => i.name === n); if (it) return it }
  return null
}
function mobsNear (range, re) {
  const me = bot.entity.position
  return Object.values(bot.entities).filter((e) => e !== bot.entity && e.name && re.test(e.name) &&
    e.position.distanceTo(me) <= range && Math.abs(e.position.y - me.y) < 6 && (e.metadata ? true : true))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
}
const ignoreMob = new Map() // mobs it can't get to: leave them alone for a while

let surviving = null // what it is doing to stay alive right now, or null
let survivalJob = null // can be cancelled by a player's command (hunting only)
let pausedCmd = null // the command it was doing before, to start again after
let lastCmd = null // the command being started (set by runCommand)
function runCommand (who, word, args) {
  // busy staying alive (running from monsters, fighting, getting out of water): the order waits for
  // that to end (two things steering it at once got it killed). Night at home doesn't hold orders up.
  if (surviving && surviving !== 'home' && !/^(stop|where|help|_\w+)$/.test(word)) {
    pausedCmd = { who, word, args }
    log(`Order "${word}" waits: I'm busy (${surviving})`)
    return Promise.resolve()
  }
  lastCmd = { who, word, args }
  return Promise.resolve(commands[word](who, args)).catch((err) => log(`Command failed: ${err.message}`))
}
function takeOver (what) {
  surviving = what
  if (job && job.name !== 'follow') {
    if (job.cmd && !pausedCmd) pausedCmd = job.cmd
    job.cancelled = true
    job = null
  }
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
}
function giveBack () {
  surviving = null
  bot.clearControlStates()
  if (moves) bot.pathfinder.setMovements(moves)
  if (job && job.name === 'follow' && !job.cancelled) { bot.pathfinder.setGoal(job.goal, true); return }
  if (pausedCmd && !job) {
    // not straight back into the job while still in the water, short of air or badly hurt (it drowned
    // like that: the job pulled it under again every time it swam up, ~20 times a second)
    if (bot.entity.isInWater || air < 280 || bot.health < 8) { if (!resumeTimer) resumeTimer = setTimeout(() => { resumeTimer = null; if (!surviving) giveBack() }, 2000); return }
    const c = pausedCmd
    pausedCmd = null
    log(`Going back to: ${c.word} ${c.args.join(' ')}`)
    runCommand(c.who, c.word, c.args)
  }
}
let resumeTimer = null
function calmMoves () { // walk only: no digging, no building (for fights and hunting)
  if (!pickMoves) { pickMoves = makeMovements(); pickMoves.canDig = false; pickMoves.allow1by1towers = false; pickMoves.scafoldingBlocks = [] }
  return pickMoves
}

// ----- eating -----
let eating = false
let handsBusy = 0
async function eatIfNeeded (force = false) {
  if (eating || bot.food >= 20) return false
  // climbing or building holds a block: eating then would swap it for food (it once placed bread). Wait, unless low.
  if (handsBusy > 0 && bot.health > 6) return false
  const hungry = bot.food <= 14 || (bot.health < 16 && bot.food < 20) || force
  if (!hungry || bot.targetDigBlock || bot.currentWindow) return false
  let list = goodFood()
  if (!list.length && bot.food <= 6) list = foodItems().filter((i) => i.name === 'rotten_flesh' || i.name === 'chicken')
  if (!list.length) return false
  const pts = (i) => { const f = bot.registry.foodsByName[i.name]; return f.foodPoints + f.saturation }
  // the food that fills it without much waste: biggest that still fits, or else the smallest
  const room = 20 - bot.food
  list.sort((a, b) => pts(b) - pts(a))
  const pick = list.find((i) => bot.registry.foodsByName[i.name].foodPoints <= room) || list[list.length - 1]
  eating = true
  try {
    const held = bot.heldItem
    await bot.equip(pick, 'hand')
    log(`Eating ${pick.name} (food ${bot.food}, health ${Math.round(bot.health)})`)
    await bot.consume()
    if (held && held.name !== pick.name) { const again = bot.inventory.items().find((i) => i.name === held.name); if (again) await bot.equip(again, 'hand').catch(() => {}) }
    return true
  } catch (e) {
    log(`Couldn't eat: ${e.message}`)
    return false
  } finally { eating = false }
}

// ----- fighting -----
// Walkable in a straight line to p: flat ground the whole way (no drop, no step), nothing at feet or head.
function clearLine (p) {
  const a = bot.entity.position; const y = Math.floor(a.y)
  const dx = p.x - a.x; const dz = p.z - a.z; const len = Math.hypot(dx, dz)
  for (let t = 0.5; t < len; t += 0.5) {
    const q = new Vec3(Math.floor(a.x + dx * t / len), y, Math.floor(a.z + dz * t / len))
    if (solid(bot.blockAt(q)) || solid(bot.blockAt(q.offset(0, 1, 0)))) return false
    const g = bot.blockAt(q.offset(0, -1, 0))
    if (!solid(g) || isWater(bot.blockAt(q)) || isLava(bot.blockAt(q.offset(0, -1, 0))) || nearLava(q)) return false
  }
  return true
}
// ----- shield (off-hand) -----
// Raised it blocks hits and arrows from the front (it takes 5 ticks to start working); it must come down
// to swing the axe. A crafted shield needs iron, which comes later: for now it uses one it was given.
const offHand = () => bot.inventory.slots[45]
const hasShield = () => !!offHand() && offHand().name === 'shield'
let shieldIsUp = false
let fightingNow = false
async function wearShield () {
  if (hasShield()) return true
  const it = bot.inventory.items().find((i) => i.name === 'shield')
  if (!it) return false
  try { await bot.equip(it, 'off-hand'); log('Shield in my other hand'); return true } catch (e) { return false }
}
function shield (up) {
  if (!hasShield() || eating) up = false
  if (up === shieldIsUp) return
  shieldIsUp = up
  if (up) bot.activateItem(true)
  else bot.deactivateItem()
}
function watchShield () {
  bot.inventory.on('updateSlot', (slot, before, after) => {
    if (slot === 45 && before && before.name === 'shield' && !after) { shieldIsUp = false; if ((before.durabilityUsed || 0) > 280) log('My shield broke') }
  })
  // An arrow flying at it while it isn't fighting (walking, chopping): turn to it and block it for a moment.
  let blockingUntil = 0
  bot.on('physicsTick', () => {
    if (!bot.entity || fightingNow || !hasShield() || eating) return
    if (blockingUntil) { if (Date.now() < blockingUntil) return; blockingUntil = 0; shield(false); return }
    const me = bot.entity.position.offset(0, 1, 0)
    const arrow = Object.values(bot.entities).find((e) => {
      if (!e.name || !/arrow/.test(e.name) || !e.velocity) return false
      const to = me.minus(e.position); const dist = to.norm(); const speed = e.velocity.norm()
      if (dist > 10 || speed < 0.4) return false
      return to.dot(e.velocity) / (dist * speed) > 0.9 // coming straight at it
    })
    if (!arrow) return
    if (process.env.BOT_DEBUG) log('[debug] arrow coming at me: shield up')
    bot.lookAt(arrow.position, true).catch(() => {})
    shield(true)
    blockingUntil = Date.now() + 700 // never stuck blocking: down again after a moment
  })
  bot.inventory.on('updateSlot', (slot, before, after) => { if (after && after.name === 'shield' && slot !== 45) setTimeout(() => wearShield(), 500) })
}
// Hit counter: the server sends a "critical effect" animation for the target of a critical hit.
const hitStats = { hits: 0, crits: 0 }
let lastSwing = null
function watchCrits () {
  bot._client.on('animation', (p) => {
    if (p.animation === 4 && lastSwing && p.entityId === lastSwing.id && Date.now() - lastSwing.t < 600 && !lastSwing.crit) { lastSwing.crit = true; hitStats.crits++ }
  })
}
async function hit (mob) {
  await bot.lookAt(mob.position.offset(0, (mob.height || 1.6) * 0.8, 0), true)
  bot.attack(mob)
  hitStats.hits++
  lastSwing = { id: mob.id, t: Date.now(), crit: false }
}
// Attacks per second of each weapon (Java): a full-strength hit needs 20/speed game ticks (+1 to be sure).
function attackSpeed (it) {
  const name = it ? it.name : ''
  if (name.endsWith('_sword')) return 1.6
  if (name.endsWith('_pickaxe')) return 1.2
  if (name.endsWith('_shovel')) return 1.0
  if (name.endsWith('_axe')) return ({ wooden: 0.8, stone: 0.8, iron: 0.9, copper: 0.8 })[name.split('_')[0]] || 1.0
  if (name.endsWith('_hoe')) return ({ wooden: 1.0, golden: 1.0, stone: 2.0, copper: 2.0, iron: 3.0 })[name.split('_')[0]] || 4.0
  if (name === 'trident') return 1.1
  if (name === 'mace') return 0.6
  return 4
}
// From its eyes to the nearest point of the mob's body (the server allows hits up to 3 blocks).
function reachTo (mob) {
  const e = bot.entity.position.offset(0, 1.62, 0)
  const w = (mob.width || 0.6) / 2; const h = mob.height || 1.8; const p = mob.position
  const c = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
  return e.distanceTo(new Vec3(c(e.x, p.x - w, p.x + w), c(e.y, p.y, p.y + h), c(e.z, p.z - w, p.z + w)))
}
// Safe to step to the spot `dir` (a unit Vec3) about a block away: ground under it, no drop, lava, water or edge.
function safeStep (dir) {
  const q = bot.entity.position.plus(dir.scaled(1.2)).floored()
  if (solid(bot.blockAt(q)) || solid(bot.blockAt(q.offset(0, 1, 0)))) return false
  if (dropBelow(q) > 1 || isWater(bot.blockAt(q)) || nearLava(q) || nearRim(q)) return false
  return true
}
const HOSTILE = /^(zombie|husk|drowned|zombie_villager|skeleton|stray|bogged|parched|spider|cave_spider|creeper|witch|pillager|vindicator|slime|silverfish|enderman)$/
// Melee one mob until it is dead, gone, or it's no longer safe. Returns 'won', 'gone', 'run' or 'stuck'.
// Runs every game tick, like a player:
// - critical hits: it jumps a little before the weapon is charged and strikes on the way down (+50%);
// - spacing: it keeps at the edge of its reach while the weapon charges (backs off, steps in), so mobs
//   rarely touch it, and side-steps left and right (skeletons miss);
// - crowded (2+ monsters close): sprinting hits instead, to knock them back;
// - a creeper: one sprinting hit then straight back until charged (the knock-back stops the fuse);
// - it never steps back or sideways off an edge, into water or next to lava.
// ---------- water bucket ----------
// A bucket is 3 iron. Filled with water it stops a long fall (water poured on the ground just before
// landing) and puts out fire on it. Each time it takes the water back up into the bucket.
let pouring = false
function waterSource (p) { const b = bot.blockAt(p); return b && b.name === 'water' && Number((b.getProperties() || {}).level || 0) === 0 }
async function takeWaterBack (near, tries = 6) {
  for (let k = 0; k < tries; k++) {
    const bucket = bot.inventory.items().find((i) => i.name === 'bucket')
    if (!bucket || hasItem('water_bucket')) return hasItem('water_bucket')
    // the source block it made (within reach), else any source in reach
    let src = null
    for (let dx = -2; dx <= 2 && !src; dx++) for (let dy = -2; dy <= 1 && !src; dy++) for (let dz = -2; dz <= 2 && !src; dz++) { const q = near.offset(dx, dy, dz); if (waterSource(q)) src = q }
    if (!src) return false
    await bot.equip(bucket, 'hand').catch(() => {})
    await bot.lookAt(src.offset(0.5, 0.5, 0.5), true).catch(() => {})
    bot.activateItem()
    if (await waitFor(() => hasItem('water_bucket'), 800)) return true
    await sleep(200)
  }
  return hasItem('water_bucket')
}
async function pourWater (why) {
  const wb = bot.inventory.items().find((i) => i.name === 'water_bucket')
  if (!wb || pouring) return false
  pouring = true
  try {
    await bot.equip(wb, 'hand')
    const feet = bot.entity.position.floored()
    let ground = null
    for (let dy = 0; dy <= 6 && !ground; dy++) { const b = bot.blockAt(feet.offset(0, -dy - 1, 0)); if (solid(b)) ground = b.position }
    const aim = ground ? ground.offset(0.5, 1, 0.5) : feet.offset(0.5, -1, 0.5)
    await bot.lookAt(aim, true)
    bot.activateItem()
    log(`Poured water (${why})`)
    return true
  } catch (e) { log(`Couldn't pour water: ${e.message}`); return false } finally { pouring = false }
}
function startBucketReflexes () {
  // falling: highest point since it left the ground; with the ground close below and still far to fall, pour
  let top = null; let poured = 0
  bot.on('physicsTick', () => {
    const e = bot.entity
    if (e.onGround || e.isInWater || inLava() || (bot.entity.elytraFlying)) {
      if (poured && e.onGround || poured && e.isInWater) { const at0 = bot.entity.position.floored(); const t = poured; poured = 0; if (Date.now() - t < 6000) setTimeout(() => takeWaterBack(at0).then((ok) => log(ok ? 'Took my water back' : "Couldn't take my water back")), 250) }
      if (top !== null && e.onGround && top - e.position.y >= 8) memory.noteFall(e.position, top - e.position.y) // a big drop: remembered
      top = null; return
    }
    if (top === null || e.position.y > top) top = e.position.y
    if (poured || pouring || !hasItem('water_bucket') || e.velocity.y > -0.5) return
    const fallen = top - e.position.y
    // ground below: how far
    const f = e.position.floored(); let gap = 99
    for (let dy = 0; dy <= 6; dy++) { const b = bot.blockAt(f.offset(0, -dy - 1, 0)); if (b && (solid(b) || isWater(b))) { gap = e.position.y - (f.y - dy); if (isWater(b)) gap = 99; break } }
    if (gap > 3.2) return // not yet (or water below anyway)
    if (fallen + gap < 6) return // a short drop: it'll take a little damage at most
    poured = Date.now()
    pourWater(`falling ${Math.round(fallen + gap)} blocks`).then((ok) => { if (!ok) poured = 0 })
  })
  // on fire (not in lava: that has its own escape): pour water on itself, then take it back
  let lastFire = 0
  bot.on('physicsTick', () => {
    if (Date.now() - lastFire < 3000 || pouring || !hasItem('water_bucket') || inLava() || bot.entity.isInWater) return
    const flags = bot.entity.metadata && bot.entity.metadata[0]
    const feetB = bot.blockAt(bot.entity.position.floored())
    const burning = (typeof flags === 'number' && (flags & 1)) || (feetB && /fire$/.test(feetB.name))
    if (!burning || !bot.entity.onGround) return
    lastFire = Date.now()
    const at0 = bot.entity.position.floored()
    pourWater('I was on fire').then(async (ok) => { if (ok) { await sleep(900); log((await takeWaterBack(at0)) ? 'Took my water back' : "Couldn't take my water back") } })
  })
}
async function fillBucket (j) {
  if (hasItem('water_bucket')) return true
  const me = bot.entity.position
  // still water open to the sky at about its own height (the search filters by height: water deep down
  // would fill the count first)
  const src = bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 48, count: 60, useExtraInfo: (b) => Math.abs(b.position.y - me.y) <= 4 && waterSource(b.position) && (bot.blockAt(b.position.offset(0, 1, 0)) || {}).name === 'air' })
    .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))[0]
  if (!src) throw new Error('I found no water near here to fill my bucket')
  await goTo({ x: src.x, y: src.y + 1, z: src.z }, j, 3, 3).catch(() => {})
  if (j.cancelled) return false
  if (bot.entity.position.offset(0, 1.62, 0).distanceTo(src.offset(0.5, 0.5, 0.5)) > 4.5) log(`The water at ${fmt(src)} is out of reach`)
  return await takeWaterBack(src, 4)
}
async function makeBucket (j) {
  if (!hasItem('bucket') && !hasItem('water_bucket')) {
    if (countItem('iron_ingot') < 3) {
      if (countItem('raw_iron') < 3 - countItem('iron_ingot')) { bot.chat('Getting 3 iron for a bucket.'); await mineOre(IRON_ORE, /^raw_iron$/, 3 - countItem('iron_ingot'), j, 'iron') }
      if (j.cancelled) return false
      await smeltIron(j, 3 - countItem('iron_ingot'))
    }
    if (countItem('iron_ingot') < 3) throw new Error(`I need 3 iron for a bucket and have ${countItem('iron_ingot')}`)
    await withTable(j, async (t) => { await craftItem('bucket', 1, t) })
    if (!(await waitFor(() => hasItem('bucket'), 3000))) throw new Error("the bucket I made didn't arrive")
  }
  return await fillBucket(j)
}
// ---------- bow and arrows ----------
// It shoots skeletons, creepers, witches and pillagers from 6-26 blocks when it has a bow and arrows, and
// fights with the axe up close. It never shoots when a player, a villager or a tame or farm animal is near
// the line of the shot, or a block is in the way (it then walks in as before).
const SHOOT_AT = /^(skeleton|stray|bogged|parched|pillager|creeper|witch|blaze|zombie|husk|drowned|spider|slime)$/
const bowReady = () => hasItem('bow') && countItem(/^(arrow|spectral_arrow)$/) > 0
function aimPoint (mob) {
  const eye = bot.entity.position.offset(0, 1.62, 0)
  let target = mob.position.offset(0, (mob.height || 1.8) * 0.6, 0)
  const flat = Math.hypot(target.x - eye.x, target.z - eye.z)
  const t = flat / 2.8 // ticks in the air (full draw: about 3 blocks a tick, slowed by the air)
  const v = mob.velocity || new Vec3(0, 0, 0)
  target = target.offset(v.x * t, 0, v.z * t)
  return target.offset(0, 0.025 * t * t, 0) // it drops 0.05 a tick per tick
}
function shotClear (mob) {
  const eye = bot.entity.position.offset(0, 1.62, 0)
  const to = mob.position.offset(0, (mob.height || 1.8) * 0.6, 0)
  const line = to.minus(eye); const len = line.norm()
  if (len < 1) return false
  const dir = line.scaled(1 / len)
  // blocks in the way
  try { const hitBlock = bot.world.raycast(eye, dir, len - 0.5); if (hitBlock && hitBlock.boundingBox === 'block') return false } catch (e) {}
  // anyone it mustn't hit, near the line (or just behind the target)
  for (const e of Object.values(bot.entities)) {
    if (e === mob || e === bot.entity || !e.position) continue
    if (e.type !== 'player' && HOSTILE.test(e.name || '')) continue
    if (/^(object|orb|projectile|other)$/.test(e.type || '') || /arrow|item|experience|boat|minecart/.test(e.name || '')) continue
    const c = e.position.offset(0, (e.height || 1.8) / 2, 0)
    const k = c.minus(eye).dot(dir)
    if (k < 0 || k > len + 4) continue
    const off = c.minus(eye.plus(dir.scaled(k))).norm()
    if (off < 1.6) return false
  }
  return true
}
async function shootAt (mob) {
  const bow = bot.inventory.items().find((i) => i.name === 'bow')
  if (!bow) return false
  shield(false)
  bot.clearControlStates()
  await bot.equip(bow, 'hand')
  bot.activateItem()
  let fired = false
  try {
    const t0 = Date.now()
    while (Date.now() - t0 < 1150) { if (!mob.isValid) break; await bot.lookAt(aimPoint(mob), true).catch(() => {}); await bot.waitForTicks(1) }
    if (mob.isValid && shotClear(mob)) {
      await bot.lookAt(aimPoint(mob), true).catch(() => {})
      bot.deactivateItem(); fired = true
      await bot.waitForTicks(2)
    }
  } finally {
    // (changing the held item lets the string go without shooting)
    const w = weapon()
    if (w) await bot.equip(w, 'hand').catch(() => {}); else if (!fired) bot.deactivateItem()
  }
  if (fired && process.env.BOT_DEBUG) log(`[debug] shot an arrow at the ${mob.name} (${bot.entity.position.distanceTo(mob.position).toFixed(1)} away)`)
  return fired
}
// gravel dug again and again until it drops flint (put back each time it drops gravel)
async function getFlint (want, j) {
  // gravel it can walk to: about its own height, open on top (not buried deep down)
  const gravelNear = () => {
    const me = bot.entity.position
    // (the check on height is inside the search: buried gravel down below would fill the count first)
    return bot.findBlocks({ matching: bot.registry.blocksByName.gravel.id, maxDistance: 32, count: 40, useExtraInfo: (b) => Math.abs(b.position.y - me.y) <= 3 }).map((p) => bot.blockAt(p))
      .filter((b) => b && Math.abs(b.position.y - me.y) <= 3 && !wetNear(b.position) && !solid(bot.blockAt(b.position.offset(0, 1, 0))) && !badOre.has(b.position.toString()))
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0] || null
  }
  if (!gravelNear() && !hasItem('gravel')) return false
  const started = Date.now()
  for (let k = 0; k < 90 && countItem('flint') < want && !j.cancelled && Date.now() - started < 240000; k++) {
    let b = gravelNear()
    // gravel it is carrying goes down right here, unless there is some just beside it
    if (hasItem('gravel') && (!b || b.position.distanceTo(bot.entity.position) > 4)) b = null
    if (!b) {
      // put a gravel it got back down beside it and dig that
      if (!hasItem('gravel')) break
      const q = await placeNearMe('gravel').catch(() => null)
      if (!q) break
      b = q
    }
    if (!inReach(b)) { if (!(await goTo({ x: b.position.x, y: b.position.y, z: b.position.z }, j, 2, 2).catch(() => false))) { badOre.set(b.position.toString(), Date.now()); await sleep(200); continue } }
    b = bot.blockAt(b.position)
    if (!b || b.name !== 'gravel') continue
    await holdBestToolFor(b)
    await bot.dig(b, true).catch(() => {})
    await pickUpItems(b.position.offset(0.5, 0, 0.5), j, 3)
  }
  return countItem('flint') >= want
}
async function hunt (re, itemRe, want, j, what) {
  const started = Date.now()
  while (countItem(itemRe) < want && Date.now() - started < 120000 && !j.cancelled) {
    const prey = mobsNear(48, re).filter((e) => !(Date.now() - (ignoreMob.get(e.id) || 0) < 60000))[0]
    if (!prey) break
    const r = await fightMob(prey, re.test('chicken') ? 'food' : 'hunt', 56)
    if (r === 'won') { await sleep(400); await pickUpItems(prey.position.clone(), j, 5) } else ignoreMob.set(prey.id, Date.now())
    if (r === 'run') break
  }
  return countItem(itemRe) >= want
}
async function makeBow (j, arrowsWanted = 16) {
  const say = (t) => { log(t); bot.chat(t) }
  if (!hasItem('bow')) {
    if (countItem('string') < 3) {
      // cobwebs give string when cut with a sword; spiders drop it
      const webs = bot.findBlocks({ matching: bot.registry.blocksByName.cobweb.id, maxDistance: 24, count: 6 })
      if (webs.length && hasItem(/_sword$/)) for (const p of webs) { if (countItem('string') >= 3 || j.cancelled) break; await goTo({ x: p.x, y: p.y, z: p.z }, j, 2, 2).catch(() => {}); const b = bot.blockAt(p); if (b && b.name === 'cobweb') { const sw = bot.inventory.items().find((i) => /_sword$/.test(i.name)); await bot.equip(sw, 'hand'); await bot.dig(b, true).catch(() => {}); await pickUpItems(p, j, 3) } }
      if (countItem('string') < 3) { say('Hunting spiders for string.'); await hunt(/^(spider|cave_spider)$/, 'string', 3, j) }
      if (j.cancelled) return false
      if (countItem('string') < 3) throw new Error(`I need 3 string for a bow and have ${countItem('string')}: spiders drop it (they come out at night)`)
    }
    if (countItem('stick') < 3) await makeSticks(3)
    await withTable(j, async (t) => { await craftItem('bow', 1, t) })
    if (!(await waitFor(() => hasItem('bow'), 3000))) throw new Error("the bow I made didn't arrive")
  }
  const crafts = Math.ceil(Math.max(0, arrowsWanted - countItem('arrow')) / 4)
  if (crafts) {
    if (countItem('feather') < crafts) { say('Hunting chickens for feathers.'); await hunt(/^chicken$/, 'feather', crafts, j) }
    if (countItem('flint') < crafts && !j.cancelled) { say('Digging gravel for flint.'); await getFlint(crafts, j) }
    if (j.cancelled) return false
    const n = Math.min(crafts, countItem('feather'), countItem('flint'))
    if (n) {
      if (countItem('stick') < n) await makeSticks(n)
      await withTable(j, async (t) => { await craftItem('arrow', n, t) })
      await waitFor(() => countItem('arrow') >= n * 4, 3000)
    }
  }
  return hasItem('bow') && countItem('arrow') > 0
}
async function fightMob (firstMob, why, maxDist = 20, cornered = false) {
  let mob = firstMob
  const w = weapon()
  if (w) await bot.equip(w, 'hand').catch(() => {})
  const cdTicks = Math.ceil(20 / attackSpeed(w || bot.heldItem)) + 1
  bot.pathfinder.setMovements(calmMoves())
  const started = Date.now()
  let tick = 0; let lastHit = -999; let jumpedAt = -1
  let noProgress = Date.now()
  let best = 99
  let manual = false
  let switchedAt = -99
  let strafe = null; let strafeUntil = 0
  const animal = why === 'food'
  const stop = (k) => bot.setControlState(k, false)
  log(`Fighting a ${mob.name}${why ? ` (${why})` : ''}`)
  if (!animal) await wearShield()
  fightingNow = true
  try {
    while (Date.now() - started < 40000) {
      await bot.waitForTicks(1); tick++
      if (why === 'food' && survivalJob && survivalJob.cancelled && surviving === 'hunt') return 'gone'
      // several monsters: always hit the most urgent one, not just the first (Faze: the others hit it from behind)
      if (!animal && tick % 4 === 0) {
        const near = mobsNear(5, HOSTILE).filter((e) => e !== mob && e.isValid)
        const lit = near.find((e) => e.name === 'creeper' && e.metadata && e.metadata[16] === 1)
        // a creeper close by stays the target (turning away from it let it blow up); else the clearly closer one
        const creeperNear = near.find((e) => e.name === 'creeper' && reachTo(e) < 4.5)
        const keep = mob.isValid && mob.name === 'creeper' && reachTo(mob) < 6
        // finish the one in reach; switch only when it is out of reach and another one is in reach
        const closer = keep ? null : near.find((e) => reachTo(e) < 3 && (!mob.isValid || reachTo(mob) > 3.3))
        const next = lit || (mob.name !== 'creeper' && creeperNear) || closer
        if (next && (!mob.isValid || next !== mob) && (next === lit || (next.name === 'creeper' && mob.name !== 'creeper') || tick - switchedAt > 30 || !mob.isValid)) { // no flipping back and forth
          switchedAt = tick
          if (process.env.BOT_DEBUG) log(`[debug] switching to the ${next.name} (closer)`)
          mob = next; jumpedAt = -1; bot.clearControlStates(); manual = true; bot.pathfinder.setGoal(null)
          continue
        }
        if ((!mob.isValid || !bot.entities[mob.id]) && near.length) { mob = near[0]; continue }
      }
      if (!mob.isValid || !bot.entities[mob.id]) return 'won'
      // bare hands and more monsters coming in: get away while it still can
      if (!cornered && !animal && !weapon() && tick % 10 === 0 && Object.values(bot.entities).filter((e) => e !== bot.entity && e.position && HOSTILE.test(e.name || '') && e.position.distanceTo(bot.entity.position) < 8).length >= 2) return 'run'
      if (!cornered && bot.health <= (animal ? 6 : 8)) return 'run' // low: get away, eat, come back healed (unless it can't get away)
      const d = bot.entity.position.distanceTo(mob.position)
      if (d > maxDist) return 'gone'
      if (d < best - 0.5) { best = d; noProgress = Date.now() }
      if (d > 4.5 && Date.now() - noProgress > 6000) { ignoreMob.set(mob.id, Date.now()); return 'stuck' }
      const isCreeper = mob.name === 'creeper'
      const ranged = /^(skeleton|stray|bogged|parched|pillager)$/.test(mob.name)
      const level = Math.abs(mob.position.y - bot.entity.position.y) < 1.8
      const reach = reachTo(mob)
      // ---- far: get there (by hand on open flat ground, else the path-finder; its goal set once) ----
      // a lit creeper (it is swelling): turn and sprint away until it calms down (it stops past 7 blocks)
      if (isCreeper && mob.metadata && mob.metadata[16] === 1) {
        if (!manual || bot.pathfinder.goal) { bot.pathfinder.setGoal(null); manual = true }
        if (hasShield() && d < 3.5) { // too close to outrun it: face it behind the shield (blocks the blast)
          bot.clearControlStates(); bot.setControlState('back', safeStep(bot.entity.position.minus(mob.position).scaled(1 / Math.max(0.1, d))))
          await bot.lookAt(mob.position.offset(0, 1, 0), true).catch(() => {})
          shield(true)
          continue
        }
        shield(false)
        const away = bot.entity.position.minus(mob.position); away.y = 0
        let dir = away.norm() > 0 ? away.scaled(1 / away.norm()) : new Vec3(1, 0, 0)
        if (!safeStep(dir)) { const l = new Vec3(-dir.z, 0, dir.x); dir = safeStep(l) ? l : safeStep(l.scaled(-1)) ? l.scaled(-1) : dir }
        await bot.lookAt(bot.entity.position.offset(dir.x * 5, 1.6, dir.z * 5), true).catch(() => {})
        bot.setControlState('back', false); bot.setControlState('left', false); bot.setControlState('right', false)
        bot.setControlState('forward', safeStep(dir)); bot.setControlState('sprint', true)
        bot.setControlState('jump', bot.entity.isCollidedHorizontally && bot.entity.onGround)
        continue
      }
      // a creeper while the weapon charges: never walk in (keep well away, it lights at 3 blocks)
      if (isCreeper && tick - lastHit < cdTicks && d > 4.5) {
        if (manual || bot.pathfinder.goal) { bot.pathfinder.setGoal(null); bot.clearControlStates(); manual = true }
        bot.setControlState('back', d < 6 && safeStep(mob.position.minus(bot.entity.position).scaled(-1 / Math.max(0.1, d))))
        continue
      }
      // a bow and arrows: shoot it from range (not a lit creeper: that one is run from above)
      if (!animal && d > 6 && d < 26 && SHOOT_AT.test(mob.name) && (ranged || isCreeper || mob.name === 'witch' || d > 9) && bowReady() && shotClear(mob)) {
        if (manual || bot.pathfinder.goal) { bot.pathfinder.setGoal(null); bot.clearControlStates() }
        manual = true
        if (await shootAt(mob)) { noProgress = Date.now(); best = Math.min(best, d) }
        continue
      }
      if (d > 4.5 || !level) {
        const straight = level && d < 24 && clearLine(mob.position)
        if (!straight) {
          if (manual) { bot.clearControlStates(); manual = false }
          const g = bot.pathfinder.goal
          if (!(g instanceof goals.GoalFollow && g.entity === mob)) bot.pathfinder.setGoal(new goals.GoalFollow(mob, 1.5), true)
          shield(ranged)
          continue
        }
        if (!manual) { bot.pathfinder.setGoal(null); manual = true }
        await bot.lookAt(mob.position.offset(0, (mob.height || 1.6) * 0.6, 0), true).catch(() => {})
        bot.setControlState('forward', true); bot.setControlState('sprint', d > 5)
        // an archer: zig-zag on the way in, so its arrows miss
        // an archer: shield up the whole way in if it has one (it walks slower, straight at it), else zig-zag
        const shieldIn = ranged && hasShield()
        shield(shieldIn)
        const zig = ranged && !shieldIn && Math.floor(tick / 10) % 2 === 0 ? 'left' : 'right'
        bot.setControlState('left', ranged && !shieldIn && zig === 'left'); bot.setControlState('right', ranged && !shieldIn && zig === 'right')
        if (bot.entity.isCollidedHorizontally && bot.entity.onGround) bot.setControlState('jump', true); else if (jumpedAt < 0) stop('jump')
        continue
      }
      // ---- close: footwork and hits, every tick ----
      if (!manual) { bot.pathfinder.setGoal(null); manual = true }
      noProgress = Date.now(); best = Math.min(best, d)
      await bot.lookAt(mob.position.offset(0, (mob.height || 1.6) * 0.75, 0), true).catch(() => {})
      const me = bot.entity.position
      const toMob = mob.position.minus(me); toMob.y = 0
      const fwd = toMob.norm() > 0 ? toMob.scaled(1 / toMob.norm()) : new Vec3(1, 0, 0)
      const side = new Vec3(-fwd.z, 0, fwd.x)
      const sinceHit = tick - lastHit
      const charged = sinceHit >= cdTicks
      const crowd = mobsNear(5, HOSTILE).length >= 2
      const head = at(feetPos(), 0, 2, 0)
      const canJump = !animal && !isCreeper && !crowd && !bot.entity.isInWater && !bot.entity.isInLava && head && head.boundingBox === 'empty'
      // footwork: creeper hit-and-back; others hold at the edge of reach while charging, step in when charged
      let want = 'hold'
      // a creeper: hit from the very edge of reach (its centre over 3 blocks away, so it doesn't light), then back
      if (isCreeper) want = !charged ? (reach < 4.2 ? 'back' : 'hold') : reach > 3.8 ? 'in' : 'hold' // charged: stand and let it walk into reach
      else if (animal) want = reach > 2.6 ? 'in' : 'hold'
      else if (crowd && mobsNear(3.2, HOSTILE).length >= 2) want = 'back' // two in reach: back off so they line up in front
      else if (charged || sinceHit >= cdTicks - 6) want = reach > 2.7 ? 'in' : 'hold'
      else want = reach < 2.3 ? 'back' : reach > 2.9 ? 'in' : 'hold'
      const canBack = safeStep(fwd.scaled(-1))
      bot.setControlState('forward', want === 'in')
      if (isCreeper) stop('sprint')
      bot.setControlState('back', want === 'back' && canBack)
      // side-steps while charging (not with a creeper, an animal or on the way down for a crit)
      if (!animal && !isCreeper && !charged && tick >= strafeUntil) {
        strafe = [null, 'left', 'right'][Math.floor(Math.random() * 3)]
        strafeUntil = tick + 8 + Math.floor(Math.random() * 12)
      }
      const strafeOk = strafe && !charged && jumpedAt < 0 && safeStep(strafe === 'left' ? side.scaled(-1) : side)
      bot.setControlState('left', !!strafeOk && strafe === 'left')
      bot.setControlState('right', !!strafeOk && strafe === 'right')
      // shield up while the axe charges (blocks its hits); down just before the jump or the swing
      shield(!animal && !isCreeper && sinceHit < cdTicks - (canJump ? 7 : 1) && jumpedAt < 0)
      // the jump for a critical hit: it takes about 6 ticks to start falling
      if (canJump && jumpedAt < 0 && bot.entity.onGround && sinceHit >= cdTicks - 6 && reach < 3.6) {
        shield(false); stop('sprint'); bot.setControlState('jump', true); jumpedAt = tick
        continue
      }
      if (jumpedAt >= 0) stop('jump')
      if (!charged || reach > (isCreeper ? 3.0 : 2.95)) {
        if (jumpedAt >= 0 && bot.entity.onGround && tick - jumpedAt > 2) jumpedAt = -1 // landed first: jump again
        continue
      }
      if (jumpedAt >= 0) {
        const falling = !bot.entity.onGround && bot.entity.velocity.y < -0.08
        if (bot.entity.onGround && tick - jumpedAt > 2) jumpedAt = -1 // landed: hit now, no crit
        else if (!falling && tick - jumpedAt < 12) continue // still going up: wait for the way down
      } else if (!animal && !isCreeper) {
        bot.setControlState('sprint', true) // no crit: a sprinting hit knocks it back further
      }
      shield(false)
      await hit(mob)
      lastHit = tick; jumpedAt = -1
      stop('sprint')
    }
    return 'gone'
  } finally {
    fightingNow = false; shield(false)
    bot.pathfinder.setGoal(null); bot.clearControlStates()
    if (process.env.BOT_DEBUG && hitStats.hits) log(`[debug] hits so far ${hitStats.hits}, critical ${hitStats.crits}`)
  }
}
// Run from a mob until it's far away (or a few seconds pass).
// Get away from every monster around (not just one: running from one into the others is how it died),
// sprinting the other way from where they are, until none is within 24 blocks (at most 30 s).
async function runFromGroup () {
  const all = () => mobsNear(48, FIGHT)
  log(`Running away from ${all().length} monster(s), no weapon (health ${Math.round(bot.health)})`)
  bot.pathfinder.setMovements(calmMoves())
  const until = Date.now() + 40000
  let last = 0
  try {
    while (Date.now() < until) {
      const them = all()
      const me = bot.entity.position
      if (!them.some((e) => e.position.distanceTo(me) < 32)) return true
      if (Date.now() - last > 1500 || !bot.pathfinder.isMoving()) {
        last = Date.now()
        // away from the middle of them, weighted to the closest ones
        let ax = 0; let az = 0
        for (const e of them) { const d = Math.max(1, e.position.distanceTo(me)); ax += (me.x - e.position.x) / (d * d); az += (me.z - e.position.z) / (d * d) }
        const n = Math.hypot(ax, az) || 1
        bot.pathfinder.setGoal(new goals.GoalNearXZ(me.x + ax / n * 20, me.z + az / n * 20, 3), true)
      }
      bot.setControlState('sprint', true)
      await sleep(250)
    }
    return false
  } finally { bot.pathfinder.setGoal(null); bot.clearControlStates() }
}
async function runFrom (mob, secs = 10, far = null) {
  if (far === null) { far = tuner.get('fleeDistance'); fleeRound = { until: Date.now() + secs * 1000 + 10000, hs: bot.health } }
  log(`Running away from a ${mob.name} (health ${Math.round(bot.health)})`)
  bot.pathfinder.setMovements(calmMoves())
  const until = Date.now() + secs * 1000
  try {
    let closeSince = 0
    const runStart = Date.now(); let seenHurt = 0; let hurtCount = 0
    while (Date.now() < until && mob.isValid && bot.entities[mob.id]) {
      const d = bot.entity.position.distanceTo(mob.position)
      if (d > far) return true
      // it keeps up (a dead end, a walled place): running only gets it hit in the back
      // (only with a weapon: bare-handed against a crowd, running is still the best it can do)
      if (!weapon()) { closeSince = 0 } else if (d < 2.5) { if (!closeSince) closeSince = Date.now(); if (Date.now() - closeSince > 2000) { log('Cornered: fighting back'); return 'cornered' } } else closeSince = 0
      // hit twice while running: it isn't getting away
      if (weapon() && lastHurt > runStart) { if (lastHurt !== seenHurt) { seenHurt = lastHurt; hurtCount++ } if (hurtCount >= 2) { log('Getting hit while running: fighting back'); return 'cornered' } }
      bot.setControlState('sprint', true)
      if (!bot.pathfinder.goal) bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(mob, far + 2)), true) // once (dynamic: it follows the mob)
      await sleep(250)
    }
    return !mob.isValid
  } finally { bot.pathfinder.setGoal(null); bot.clearControlStates() }
}

// ----- night shelter: a hole 3 deep with a lid, filled back in the morning -----
let shelter = null // { top: Vec3 (where it stood), since }
function shelterSpotOk (feet) {
  for (let dy = 1; dy <= 3; dy++) {
    const b = at(feet, 0, -dy, 0)
    if (!b || !NATURAL.test(b.name)) return false
    for (const [dx, dz] of SIDES) {
      const s = at(feet, dx, -dy, dz)
      if (!s || !solid(s) || isWater(s) || isLava(s) || /sand|gravel|powder/.test(s.name)) return false
    }
  }
  // open natural ground only: nothing built (walls, houses, paths) right next to it
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = -3; dy <= 2; dy++) {
    if (!dx && !dz) continue
    const b = at(feet, dx, dy, dz)
    if (b && solid(b) && !NATURAL.test(b.name) && !/_log$|leaves|grass|fern|flower/.test(b.name)) return false
  }
  const floor = at(feet, 0, -4, 0)
  return floor && solid(floor) && !isLava(floor) && !underPlayer(feet.offset(0, -1, 0)) && !nearLava(feet.offset(0, -3, 0))
}
// Water within 3 blocks sideways of p (same level or one below)?
function nearWater (p) {
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 0; dy++) if (isWater(bot.blockAt(p.offset(dx, dy, dz)))) return true
  return false
}
function findShelterSpot (skip = null) {
  const me = feetPos()
  const spots = []
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++) for (let dy = -2; dy <= 2; dy++) {
    const p = me.offset(dx, dy, dz)
    if (skip && skip(p)) continue
    if (p.y - 4 < DEEP_Y - 10) continue
    if (standable(p) && shelterSpotOk(p)) spots.push(p)
  }
  // dirt all the way down is best: it can be put back exactly as it was
  const dirtDeep = (p) => [1, 2, 3].every((dy) => /dirt|grass|podzol|mycelium/.test(at(p, 0, -dy, 0).name))
  spots.sort((a, b) => (dirtDeep(b) - dirtDeep(a)) || (a.distanceTo(me) - b.distanceTo(me)))
  return spots[0] || null
}
async function makeShelter () {
  const spot = findShelterSpot()
  if (!spot) { log('No good ground for a shelter here'); return false }
  log(`Going into the ground for the night at ${fmt(spot)}`)
  bot.pathfinder.setMovements(calmMoves())
  if (feetPos().distanceTo(spot) > 0.5) {
    try { await walk(new goals.GoalBlock(spot.x, spot.y, spot.z), 15000) } catch (e) {}
  }
  bot.pathfinder.setMovements(moves)
  if (!feetPos().equals(spot)) { log('Couldn\'t get to the shelter spot'); return false }
  await centerOnBlock(spot)
  shelter = { top: spot.clone(), since: Date.now(), dug: [] }
  for (let dy = 1; dy <= 3; dy++) {
    const b = at(spot, 0, -dy, 0)
    // put back the same kind of block: dirt for dirt and grass, cobblestone for stone
    shelter.dug.unshift(/dirt|grass|podzol|mycelium/.test(b.name) ? 'dirt' : /^(stone|deepslate)$/.test(b.name) ? (b.name === 'stone' ? 'cobblestone' : 'cobbled_deepslate') : b.name)
    await holdBestToolFor(b)
    await centerOnBlock(spot.offset(0, -dy + 1, 0), 1500)
    try { await bot.dig(b, true) } catch (e) { log(`Couldn't dig the shelter: ${e.message}`); break }
    // didn't drop into it (standing half on the next block): stop digging, it gets filled again
    if (!(await waitFor(() => bot.entity.onGround && feetPos().y <= spot.y - dy, 2000))) break
  }
  const inHole = feetPos().y === spot.y - 3
  if (!inHole) {
    log('The shelter hole did not work out')
    if (feetPos().y < spot.y) await leaveShelter()
    else { await fillHole(spot, shelter.dug); shelter = null } // it never went down: fill what it dug from up here
    return false
  }
  // lid: a block at the top of the hole, against the side of the ground next to it
  const lid = spot.offset(0, -1, 0)
  const blk = climbBlock()
  if (!blk) { log('No block for the lid'); return true }
  await bot.equip(blk, 'hand')
  for (const [dx, dz] of SIDES) {
    const ref = at(lid, dx, 0, dz)
    if (!ref || !solid(ref)) continue
    try { await bot.placeBlock(ref, new Vec3(-dx, 0, -dz)) } catch (e) {}
    if (await waitFor(() => solid(at(lid)), 800)) break
  }
  log(solid(at(lid)) ? 'Closed in for the night' : 'Couldn\'t close the lid')
  return true
}
// Come out: dig the lid and build back up, filling the hole with the blocks it dug out.
// Fill a hole it dug under spot (bottom first), from beside or above it, with the same kind of blocks.
async function fillHole (spot, kinds) {
  for (let dy = 3; dy >= 1; dy--) {
    const cell = spot.offset(0, -dy, 0)
    if (solid(bot.blockAt(cell))) continue
    const below = bot.blockAt(cell.offset(0, -1, 0))
    if (!solid(below)) continue
    const want = kinds[3 - dy] || 'dirt'
    const it = bot.inventory.items().find((i) => i.name === want) || bot.inventory.items().find((i) => BUILD_BLOCKS.test(i.name))
    if (!it) { log('Nothing to fill the hole with'); return }
    if (feetPos().equals(cell) || feetPos().equals(cell.offset(0, 1, 0))) return // it is standing in it
    try { await bot.equip(it, 'hand'); await bot.placeBlock(below, new Vec3(0, 1, 0)) } catch (e) { log(`Couldn't fill the hole: ${e.message}`); return }
    await sleep(250)
  }
  // grass on top again where it was grass (dirt is what it carries)
}
async function leaveShelter () {
  if (!shelter) return
  const topY = shelter.top.y
  log('Coming out of the shelter')
  refill = { list: shelter.dug || [], base: topY - 3 } // bottom first, one block per level
  try {
    for (let tries = 0; tries < 3 && feetPos().y < topY; tries++) await climbUp(null, 4, topY)
  } finally { refill = null }
  // climbing up failed (no blocks to stand on): dig steps up and out the side instead
  if (feetPos().y < topY) await digStairsUp(topY)
  if (feetPos().y >= topY) { shelter = null; leaveFails = 0; return }
  // still in: try again a few times, then stop trying (no endless loop down there)
  if (++leaveFails >= 3) { log("I can't get out of my shelter hole: giving up on it"); shelter = null; leaveFails = 0 }
}
let leaveFails = 0
// Dig a staircase up and out of a hole: each step breaks the two blocks in front one level up (and the
// one over its head), then jumps up onto the step. Only natural ground, never into water, lava or sand.
async function digStairsUp (topY) {
  log('Digging steps up out of the hole')
  let lastStep = null
  const ok = (b) => !b || b.boundingBox === 'empty' || (NATURAL.test(b.name) && b.diggable)
  const wet = (b) => b && (isWater(b) || isLava(b) || /sand|gravel|powder/.test(b.name))
  for (const [dx, dz] of SIDES) {
    let guard = 0
    while (feetPos().y < topY && guard++ < 8) {
      const f = feetPos()
      // (a monster close, or moved somewhere else, e.g. teleported: stop, staying alive comes first)
      if (mobsNear(10, FIGHT).length || (lastStep && f.distanceTo(lastStep) > 3)) { log('Stopped digging steps'); return false }
      lastStep = f
      const step = f.offset(dx, 0, dz)
      const cells = [f.offset(0, 2, 0), step.offset(0, 1, 0), step.offset(0, 2, 0)]
      const around = [...cells, step.offset(0, 3, 0), step.offset(dx, 1, dz), step.offset(dx, 2, dz)].map((c) => bot.blockAt(c))
      if (!solid(bot.blockAt(step)) || around.some(wet) || !cells.every((c) => ok(bot.blockAt(c)))) break
      for (const c of cells) {
        const b = bot.blockAt(c)
        if (b && b.boundingBox !== 'empty') { await holdBestToolFor(b); await bot.dig(b, true).catch(() => {}) }
      }
      await bot.lookAt(step.offset(0.5, 1.6, 0.5), true)
      bot.setControlState('forward', true); bot.setControlState('jump', true)
      await waitFor(() => feetPos().y > f.y, 1500)
      bot.clearControlStates()
      await sleep(200)
      if (feetPos().y <= f.y) break
    }
    if (feetPos().y >= topY) return true
  }
  return feetPos().y >= topY
}
const inShelter = () => shelter && feetPos().y < shelter.top.y && Math.abs(feetPos().x - shelter.top.x) < 1 && Math.abs(feetPos().z - shelter.top.z) < 1

// ----- food: hunting -----
async function huntFood (wantPoints, j) {
  if (house && j) await leaveHouse(j)
  const pointsNow = () => goodFood().reduce((n, i) => n + bot.registry.foodsByName[i.name].foodPoints * i.count, 0)
  const started = Date.now()
  while (pointsNow() < wantPoints && Date.now() - started < 180000) {
    if (j && j.cancelled) return false
    const prey = mobsNear(48, ANIMALS).filter((e) => !(Date.now() - (ignoreMob.get(e.id) || 0) < 60000))[0]
    if (!prey) { log('No animals near me'); return pointsNow() > 0 }
    const r = await fightMob(prey, 'food', 56)
    if (r === 'won') { await sleep(400); await pickUpItems(prey.position.clone(), j, 5) }
    if (r === 'run') return false
    if (r !== 'won') ignoreMob.set(prey.id, Date.now())
    await sleep(200)
  }
  return pointsNow() >= wantPoints
}

// ----- the loop -----
let deathSpot = null
let lastHurt = 0
let lastShelterTry = 0
let lastCookTry = 0
function startSurvival () {
  let busy = false
  setInterval(async () => {
    if (busy || !bot.entity || unsticking || bot.health <= 0) return
    busy = true
    try { await surviveTick() } catch (e) { log(`Staying alive: ${e.message}`); surviving = null } finally { busy = false }
  }, 300)
}
async function surviveTick () {
  if (fleeRound && Date.now() > fleeRound.until) { const r = fleeRound; fleeRound = null; tuner.reward('fleeDistance', bot.health >= r.hs - 1 ? 1 - (tuner.get('fleeDistance') - 16) / 64 : 0.2, bot.health >= r.hs - 1 ? 'got away' : 'still got hurt') }
  // 0. head under water and air running low, whatever it is doing (a flooded cave, a path under water):
  //    swim to the nearest place it can breathe (the swim routine has its own air check)
  if (!swimming && eyesInWater(bot.entity.position) && air < 160) {
    const spot = nearestAir(24)
    takeOver('air')
    log(`Running out of air (${air}): swimming to ${spot ? fmt(spot) : 'the surface'} to breathe`)
    survivalJob = { cancelled: false, emergency: true }
    if (spot) await swimTo({ x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 }, survivalJob, 25000).catch(() => {})
    else { bot.setControlState('jump', true); await sleep(2000); bot.clearControlStates() }
    giveBack()
    return
  }
  // 1. monsters
  const me = bot.entity.position
  const threats = mobsNear(bowReady() ? 24 : 16, FIGHT).filter((e) => !(Date.now() - (ignoreMob.get(e.id) || 0) < 30000) &&
    // (archers: from 18 blocks; with a bow and arrows, from 24: it shoots first, before they come)
    (e.name === 'skeleton' || e.name === 'stray' || e.name === 'bogged' || e.name === 'pillager' ? e.position.distanceTo(me) < (bowReady() ? 24 : 18) : e.position.distanceTo(me) < 8))
  const scary = mobsNear(12, RUN_FROM)[0]
  if (scary) { takeOver('run'); await runFrom(scary); giveBack(); return }
  // Being hurt by a mob it gave up on (can't reach it: a skeleton on a hill, a spider on a wall): never
  // ignore it, get out of its range instead (Faze's test: killed by a skeleton and a spider it ignored).
  const RANGED = /^(skeleton|stray|bogged|parched|pillager|witch)$/
  if (Date.now() - lastHurt < 4000 && !inShelter()) {
    const attacker = mobsNear(20, FIGHT).find((e) => (Date.now() - (ignoreMob.get(e.id) || 0) < 30000) || (RANGED.test(e.name) && !weapon()))
    if (attacker) {
      takeOver('run')
      await runFrom(attacker, 12, RANGED.test(attacker.name) ? 24 : 16)
      giveBack()
      return
    }
  }
  if (threats.length && !inShelter()) {
    // target: a creeper close by first (it is the one that blows up), else the closest
    const mob = threats.find((e) => e.name === 'creeper' && e.position.distanceTo(me) < 5) || threats[0]
    const armed = !!weapon()
    // no weapon: run from archers and groups; a single zombie or spider only when healthy and in the day
    // never fight surrounded: 3 or more at once with some damage taken already
    const fightHealth = tuner.get('fightHealth')
    const weak = bot.health <= fightHealth || (threats.length >= 3 && bot.health < 14) ||
      !armed // bare hands: a zombie takes 20 punches, it takes 3 hits a second from a group: never punch
    // a wooden or gold weapon against a group: still too weak (5 hits a zombie), get away from them all
    const weakWeapon = armed && /^(wooden|golden)_/.test(weapon().name) && mobsNear(16, FIGHT).length >= 2
    if (!armed || weakWeapon) {
      lastScare = Date.now()
      takeOver('run')
      await runFromGroup()
      giveBack()
      return
    }
    const creeperAvoid = mob.name === 'creeper' && (bot.health < 14 || !armed || threats.length > 2)
    takeOver('fight')
    // a drowned with it (or the drowned) in the water: never fight there, get out (drowned swim fast)
    const drownedWet = mob.name === 'drowned' && (inWater() || isWater(bot.blockAt(mob.position.floored())))
    // a monster that killed it twice before: only with a bow or full health
    const feared = memory.deathsBy(mob.name) >= 2 && !bowReady() && bot.health < 20
    if (feared) log(`A ${mob.name} killed me ${memory.deathsBy(mob.name)} times: not fighting it hurt`)
    fightRound = (feared || creeperAvoid || drownedWet) ? null : { hs: bot.health } // (only its own fight-or-run choice is scored)
    let r = (weak || creeperAvoid || drownedWet || feared) ? 'run' : await fightMob(mob)
    if (r === 'run') {
      const ran = await runFrom(mob)
      if (ran === 'cornered' && weapon() && mob.isValid && bot.health > 2) { r = await fightMob(mob, null, 20, true) }
    }
    if (r === 'won') log(`Killed the ${mob.name}`)
    endFightRound(r === 'won' ? 'won' : r === 'run' ? 'run' : 'other')
    giveBack()
    return
  }
  // 1b. scared off with bare hands and it has the wood: make a wooden axe right away (the axe is its
  //     weapon: 2 logs make a table, sticks and the axe), with no monster close
  if (!weapon() && Date.now() - lastScare < 180000 && mobsNear(32, FIGHT).length === 0 && !swordFailed &&
      countItem(/_log$/) * 4 + countItem(/_planks$/) >= (hasItem('crafting_table') ? 5 : 9) && bot.entity.onGround && !inWater()) {
    takeOver('weapon')
    survivalJob = { cancelled: false }
    // (crafting takes about 15 s: a zombie walks 30 blocks in that time, so it checks between steps)
    const close = () => { if (mobsNear(12, FIGHT).length) throw new Error('a monster is coming') }
    try {
      await makeSticks(2); close()
      if (!hasItem('crafting_table')) { await makePlanks(4); await craftItem('crafting_table', 1); close() }
      await planksOfOneKind(3); close()
      await atTable(survivalJob, async (table) => { close(); await craftItem('wooden_axe', 1, table) })
      if (weapon()) { log('Made a wooden axe to fight with'); bot.chat('Made a wooden axe.') }
    } catch (e) { log(`Couldn't make an axe: ${e.message}`); if (!/monster is coming/.test(e.message)) { swordFailed = true; setTimeout(() => { swordFailed = false }, 60000) } else lastScare = Date.now() }
    giveBack()
    return
  }
  // 2. eat
  if (bot.food < 20 && !eating && (bot.food <= 14 || bot.health < 16)) {
    if (await eatIfNeeded()) return
  }
  // 3a. a house with a bed, close enough: before dark, go home and sleep (not while following a player)
  // (when it heads home is one of the settings it tunes)
  if (homeNear() && !homeRound && timeOfDay() >= 6000 && timeOfDay() < 9000) homeRound = { day: Math.floor(((bot.time && bot.time.age) || 0) / 24000), choice: tuner.get('homeTime'), hurt: 0, h: bot.health }
  if (homeRound && timeOfDay() >= 13000 && timeOfDay() < 14000) {
    const r = homeRound; homeRound = null
    const inside = inHouse()
    tuner.reward('homeTime', inside ? Math.max(0.5, 1 - (bot.health < r.h ? 0.3 : 0)) - (r.choice < 11000 ? 0.15 : 0) : 0.2, inside ? 'home by dark' : 'not home by dark')
  }
  if (homeNear() && evening() && !thunderOnlyDay() && !(job && job.name === 'house') && !(job && (job.name === 'follow' || job.upATree)) &&
      !inHouseAsleep() && Date.now() - lastShelterTry > 15000 && !inWater()) {
    lastShelterTry = Date.now()
    takeOver('home')
    await goHomeToSleep().catch((e) => log(`Going home: ${e.message}`))
    // stay in until morning (fights still happen: the loop keeps running)
    if (inHouse() && evening()) { surviving = 'home'; return }
    giveBack()
    return
  }
  if (surviving === 'home') {
    if (!evening() || !inHouse()) { if (bot.isSleeping) await bot.wake().catch(() => {}); giveBack(); return }
    // home for the night: the door stays shut (someone opened it: up and close it again), then back to bed
    if (doorOpen() && Date.now() - lastDoorCheck > 2000) {
      lastDoorCheck = Date.now()
      log('My door is open: closing it')
      if (bot.isSleeping) await bot.wake().catch(() => {})
      await shutDoor()
    } else if (!bot.isSleeping && isNight() && houseBed() && Date.now() - sleepingTried > 5000) {
      try { await bot.sleep(houseBed()); log('Sleeping in my bed') } catch (e) { sleepingTried = Date.now() }
    }
    return
  }
  // 3. night: get into a shelter (not while following a player: it stays with them and fights)
  if (isNight() && !shelter && !(homeNear() && inHouse()) && !(job && job.name === 'house' && house && housePlan(house).center.distanceTo(bot.entity.position) < 12) && !(job && (job.name === 'follow' || job.upATree)) && Date.now() - lastShelterTry > 15000 && bot.entity.onGround && !inWater()) {
    lastShelterTry = Date.now()
    // a house within 160 blocks: walk home first; digging in is the last resort
    if (house && house.built && housePlan(house).center.distanceTo(bot.entity.position) < 160 && Date.now() - homeFailedAt > 120000 && !inWater()) {
      takeOver('home')
      log('Night: walking home instead of digging in')
      await goHomeToSleep().catch((e) => log(`Going home: ${e.message}`))
      if (inHouse()) { surviving = 'home'; return }
      homeFailedAt = Date.now()
      giveBack()
      return
    }
    takeOver('shelter')
    if (!(await makeShelter())) giveBack() // no shelter: carry on (it will still fight), try again soon
    return
  }
  if (shelter) {
    const stayed = Date.now() - shelter.since
    const monsterNear = mobsNear(8, FIGHT).length > 0
    if (!inShelter()) { shelter = null; if (surviving === 'shelter') giveBack(); return }
    // leave in full daylight with no monster near; never sit in there for more than 11 minutes
    if ((fullDay() && !monsterNear) || stayed > 11 * 60000) { await leaveShelter(); giveBack(); return }
    return
  }
  // 4. hungry and nothing to eat, in the day: go hunting
  if (bot.food <= 10 && !goodFood().length && !isNight() && !(job && job.name === 'follow') && surviving !== 'hunt') {
    // same animals the hunt would chase (not ones it gave up on), and not again right after a hunt that got nothing
    if (mobsNear(48, ANIMALS).filter((e) => !(Date.now() - (ignoreMob.get(e.id) || 0) < 60000)).length === 0) return
    if (Date.now() - lastHuntFail < 60000) return
    takeOver('hunt')
    bot.chat("I'm hungry, getting some food.")
    survivalJob = { cancelled: false }
    await huntFood(24, survivalJob) // raw meat fills only 3: enough to eat up and keep a little
    if (survivalJob.cancelled) { surviving = null; return } // a player's command came first
    if (!goodFood().length) lastHuntFail = Date.now()
    for (let k = 0; k < 8 && bot.food < 18 && goodFood().length; k++) if (!(await eatIfNeeded(true))) break
    giveBack()
    return
  }
  // 4b. nothing to do, raw food on it and a furnace at hand (house, or carried): cook it
  if (!job && !surviving && rawFoodCount() >= 3 && Date.now() - lastCookTry > 300000 && ((houseFurnaceNear(32) && (bot.blockAt(housePlan(house).furnace) || {}).name === 'furnace') || hasItem('furnace')) && (!isNight() || inHouse())) {
    lastCookTry = Date.now()
    const j = newJob('cook')
    j.cmd = null
    ;(async () => {
      try { await cookFood(j).then((n) => { if (n) log(`Cooked ${n} food while I had nothing else to do`) }) } catch (e) { log(`Cooking: ${e.message}`) }
      if (job === j) job = null
    })()
    return
  }
  // 5a. after dying: first home, for the spare gear in its chest (also at night: the house is safe)
  if (deathSpot && !deathSpot.regeared && !job && house && house.built && house.spare && Date.now() - deathSpot.t > 3000 &&
      housePlan(house).center.distanceTo(bot.entity.position) < 160 && (!weapon() || !countItem(/_pickaxe$/))) {
    deathSpot.regeared = true
    const j = newJob('spare')
    j.cmd = null
    bot.chat('I died: getting my spare gear from my chest.')
    ;(async () => {
      try { const n = await takeSpare(j); log(`Took ${n} things from my chest`); if (!j.cancelled) bot.chat(n ? `Got my spare gear (${n} things).` : 'My chest had no spare gear.') } catch (e) { log(`Spare gear: ${e.message}`) }
      if (job === j) job = null
    })()
    return
  }
  // 5. after dying: go back for its things in the day, with some health (3 tries, items last 5 min); where
  //    a monster killed it, only with a weapon
  if (deathSpot && deathSpot.monster && !weapon()) { if (!deathSpot.toldNoWeapon) { deathSpot.toldNoWeapon = true; log('Not going back for my things: a monster was there and I have no weapon') } }
  else if (deathSpot && !job && fullDay() && bot.health >= 10 && Date.now() - deathSpot.t > 20000 && Date.now() - deathSpot.t < 280000 && deathSpot.tries < 3) {
    deathSpot.tries++
    takeOver('items')
    log(`Going back for my things at ${fmt(deathSpot.p)} (try ${deathSpot.tries})`)
    const j = newJob('items')
    j.cmd = null // not a player's command: nothing to go back to after it
    surviving = null // a plain job: staying alive keeps watching (monsters, air) while it walks back
    const spot = deathSpot
    ;(async () => {
      try {
        const ok = await goTo({ x: spot.p.x, y: spot.p.y, z: spot.p.z }, j, 2)
        if (ok && !j.cancelled) { await pickUpItems(spot.p, j, 8); if (deathSpot === spot) deathSpot = null }
      } catch (e) { log(`Going back for my things: ${e.message}`) }
      if (job === j) job = null
    })()
  }
}

const commands = {
  help: () => bot.chat('Commands: come, follow, stop, goto x y z, where, get wood [how many], get food, cook, torches, bow, bucket, spare, memory, tuning, live, repair, make tools, iron, armour, build house, bed, home, plant trees, store'),
  make: async (who, args) => {
    if (/^iron$/i.test(args[0] || '') && /^armou?r$/i.test(args[1] || '')) return commands.armour(who)
    if (/^armou?r$/i.test(args[0] || '')) return commands.armour(who)
    if (/^iron$/i.test(args[0] || '')) return commands.iron(who)
    if (/^beds?$/i.test(args[0] || '')) return commands.bed(who)
    if (/^(bow|arrows?)$/i.test(args[0] || '')) return commands.bow(who)
    if (/^(bucket|water)$/i.test(args[0] || '')) return commands.bucket(who)
    if (/^torch(es)?$/i.test(args[0] || '')) return commands.torches(who)
    if (!/^tools?$/i.test(args[0] || '')) return bot.chat('I can make: tools, iron, armour, bed. Say: make tools')
    const j = newJob('tools')
    j.who = who
    bot.chat('Making tools: a stone pickaxe and a stone axe (a wooden pickaxe first only if I have no stone).')
    let ok = false
    try { ok = await makeTools(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't finish: ${e.message}.`); if (job === j) job = null; return }
    if (j.cancelled) return
    bot.chat(ok ? 'Done! I have a stone pickaxe and a stone axe.' : "I couldn't make all the tools.")
    if (job === j) job = null
  },
  get: async (who, args) => {
    const what = (args[0] || '').toLowerCase()
    if (what === 'food') {
      const j = newJob('food')
      bot.chat('Getting food.')
      const ok = await huntFood(20, j)
      if (j.cancelled) return
      const n = goodFood().reduce((a, i) => a + i.count, 0)
      bot.chat(ok ? `Got food. I have ${n} food now.` : n ? `I got some food (I have ${n}).` : "I couldn't find any animals.")
      // raw meat gets cooked (house furnace, or one it has or can make from stone)
      if (rawFoodCount() && (houseFurnaceNear() || hasItem('furnace') || countItem('cobblestone') >= 8)) {
        try { await cookJob(j, true) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't cook it: ${e.message}.`) }
      }
      if (job === j) job = null
      return
    }
    if (what !== 'wood' && what !== 'logs') return bot.chat('I can get: wood, food. Say: get wood 16')
    const n = Math.max(1, Math.min(256, Number(args[1]) || 16))
    const j = newJob('wood')
    bot.chat(`Getting ${n} wood.`)
    const before = logCount()
    const ok = await getWood(n, j)
    if (j.cancelled) return
    bot.chat(ok ? `Got ${logCount() - before} wood. I have ${logCount()} logs now.` : `I got ${logCount() - before} wood (I have ${logCount()}).`)
    await tidyTrees(j)
    // saplings it picked up go on its tree farm (when home is near)
    if (!j.cancelled && house && house.built && saplingCount() && bot.entity.position.distanceTo(new Vec3(house.x0 + 2, house.y, house.z0 + 2)) < 64) await plantFarm(j).catch((e) => log(`Planting: ${e.message}`))
    if (job === j) job = null
  },
  cook: async (who) => {
    const j = newJob('cook')
    j.who = who
    try { await cookJob(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't cook: ${e.message}.`) }
    if (job === j) job = null
  },
  torches: async (who) => {
    if (!house || !house.built) {
      const j = newJob('torches')
      j.who = who
      bot.chat('Making torches.')
      try { await makeTorches(j, 16); if (!j.cancelled) bot.chat(`Done! I have ${countItem('torch')} torches.`) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't make torches: ${e.message}.`) }
      if (job === j) job = null
      return
    }
    const j = newJob('torches')
    j.who = who
    bot.chat('Making torches and lighting up my house.')
    try {
      const n = await lightHouse(j)
      if (!j.cancelled) bot.chat(houseLit() ? `Done! My house is lit (${n} new torches; I have ${countItem('torch')} left).` : `I put up ${n} torches, but some spots are still dark.`)
    } catch (e) { if (!j.cancelled) bot.chat(`I couldn't light my house: ${e.message}.`) }
    if (job === j) job = null
  },
  torch: (who) => commands.torches(who),
  bow: async (who) => {
    const j = newJob('bow')
    j.who = who
    bot.chat('Making a bow and arrows.')
    try {
      await makeBow(j)
      if (!j.cancelled) bot.chat(countItem('arrow') ? `Done! I have a bow and ${countItem('arrow')} arrows.` : `I have a bow but no arrows yet (I need feathers from chickens and flint from gravel).`)
    } catch (e) { if (!j.cancelled) bot.chat(`I couldn't make a bow: ${e.message}.`) }
    if (job === j) job = null
  },
  arrows: (who) => commands.bow(who),
  water: (who) => commands.bucket(who),
  memory: (who, args) => {
    if (args && /^(forget|clear|reset)$/.test(args[0] || '')) { memory.forget(); bot.chat('I forgot everything I remembered.'); return }
    for (const l of memory.sayLine()) bot.chat(l)
  },
  remember: () => commands.memory(),
  tuning: (who, args) => {
    if (args && /^(reset|clear)$/.test(args[0] || '')) { tuner.reset(); bot.chat('Tuning reset: trying every choice again.'); return }
    for (const l of tuner.sayLines()) bot.chat(l)
  },
  learned: () => commands.tuning(),
  spare: async (who) => {
    const j = newJob('spare')
    j.who = who
    bot.chat('Putting spare gear in my chest.')
    try { const n = await stockSpare(j); if (!j.cancelled) bot.chat(`Done! My chest has spare gear (${n} things put in).`) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't put spare gear away: ${e.message}.`) }
    if (job === j) job = null
  },
  bucket: async (who) => {
    const j = newJob('bucket')
    j.who = who
    bot.chat('Making a water bucket.')
    try { const ok = await makeBucket(j); if (!j.cancelled) bot.chat(ok ? 'Done! I have a water bucket: it saves me from long falls and puts out fire.' : "I made a bucket but couldn't fill it.") } catch (e) { if (!j.cancelled) bot.chat(`I couldn't make a water bucket: ${e.message}.`) }
    if (job === j) job = null
  },
  light: (who) => commands.torches(who),
  plan: (who) => {
    const L = planLayout(); const w = planWall()
    try { require('fs').writeFileSync(require('path').join(__dirname, '..', 'wallplan.json'), JSON.stringify(w)) } catch (e) {}
    bot.chat(`My plot plan: main path along z ${L.mainPath.z}; animal pen at ${L.pen ? L.pen.x1 + '..' + L.pen.x2 + ' ' + L.pen.z1 + '..' + L.pen.z2 : '-'}; mine entrance at ${L.mine.x} ${L.mine.z}; wall ${w.cells.length} blocks long, door at ${w.door ? w.door.x + ' ' + w.door.z : 'none'}.`)
  },
  wall: async (who) => {
    const j = newJob('wall'); j.who = who
    try { await ensureTools(j); await buildWall(j) } catch (e) { log(`Wall: ${e.stack}`); if (!j.cancelled) bot.chat(`I couldn't build my wall: ${e.message}.`) }
    if (job === j) job = null
  },
  wallcheck: () => {
    if (!house || !house.wall) { bot.chat('No wall planned yet.'); return }
    const cols = wallColumns(); const fx = wallStripFix()
    require('fs').writeFileSync(require('path').join(__dirname, '..', 'wallcheck.json'), JSON.stringify({ cols: cols.map((c) => [c.x, c.z, c.base, c.top, c.corner ? 1 : 0, c.door ? 1 : 0]), missing: wallMissing().map((m) => [m.p.x, m.p.y, m.p.z]), extra: wallExtra().map((p) => [p.x, p.y, p.z]), cut: fx.cut.map((p) => [p.x, p.y, p.z]), fill: fx.fill.map((p) => [p.x, p.y, p.z]), leaves: wallLeaves().map((p) => [p.x, p.y, p.z]) }))
    bot.chat(`Wall check: ${cols.length} columns, ${wallMissing().length} blocks missing, ${wallExtra().length} over the top, ${fx.cut.length} lumps, ${fx.fill.length} holes, ${wallLeaves().length} leaves by it.`)
  },
  personality: (who, args) => {
    if (args && args[0] && PERSONALITIES[args[0]]) { house.personality = { name: args[0] }; saveHouse(); bot.chat(`OK, I'm ${args[0]} now.`); return }
    const p = personality(); bot.chat(`I'm ${p.name} (${p.th}). My wall: ${p.why}. (Choices: ${Object.keys(PERSONALITIES).join(', ')})`)
  },
  farm: async (who) => {
    const j = newJob('wheat'); j.who = who
    try {
      await ensureTools(j)
      const f = house && house.farmPlot
      const whole = f && (bot.blockAt(new Vec3(f.water.x, f.y, f.water.z)) || {}).name === 'water' && farmRing(f).every((q) => /_fence/.test((bot.blockAt(q) || {}).name || '')) && farmCells().every((c) => (bot.blockAt(c) || {}).name === 'farmland')
      if (!whole) await buildFarm(j)
      else {
        // seeds first (enough for every bare tile), then one visit
        if (bareFarmland() > countItem('wheat_seeds')) await getSeeds(bareFarmland(), j, 90000)
        if (!farmCells().some(farmWork)) bot.chat(bareFarmland() && !hasItem('wheat_seeds') ? "My farm needs seeds and I couldn't find any grass for them." : 'My farm is all planted; nothing is ripe yet.')
        else { bot.chat('Looking after my farm.'); const r = ripeWheat(); const n = await tendFarm(j); bot.chat(`Farm: harvested ${r}, planted ${n} (${bareFarmland()} bare tiles left).`) }
      }
      if (countItem('wheat') >= 3 && !j.cancelled) await withTable(j, async (t) => { while (countItem('wheat') >= 3) { const b = countItem('bread'); await craftItem('bread', 1, t).catch(() => {}); if (countItem('bread') <= b) break } })
    } catch (e) { if (!j.cancelled) bot.chat(`I couldn't make my farm: ${e.message}.`) }
    if (job === j) job = null
  },
  storage: async (who) => {
    const j = newJob('storage'); j.who = who
    try {
      await ensureTools(j)
      if (!storageBuilt()) await buildStorage(j)
      if (!j.cancelled && storageBuilt() && !(house.shed && !shedMissing().length)) await buildShed(j)
      else if (!j.cancelled && shedNeedsWork()) { await shedFloor(j); await shedSigns(j); bot.chat('My storage room has its floor and signs.') }
    } catch (e) { if (!j.cancelled) bot.chat(`I couldn't build my storage: ${e.message}.`) }
    if (job === j) job = null
  },
  store: async (who) => {
    const j = newJob('store')
    j.who = who
    bot.chat('Putting my things in my chest.')
    try {
      const n = await storeSorted(j)
      if (!j.cancelled) bot.chat(n > 0 ? `Done! I put ${n} things in my chest.` : 'Done! I had nothing to put away.')
    } catch (e) { if (!j.cancelled) bot.chat(`I couldn't put things away: ${e.message}.`) }
    if (job === j) job = null
  },
  plant: async (who) => {
    if (!house || !house.built) return bot.chat('I plant my tree farm next to my house: I need a house first (say: build house).')
    if (!saplingCount()) return bot.chat('I have no saplings (oak, birch, spruce, cherry, acacia or jungle). I get them from leaves when I cut trees.')
    if (farmSpots().length >= FARM_MAX) return bot.chat(`My tree farm is full (${FARM_MAX} trees).`)
    const j = newJob('farm')
    j.who = who
    bot.chat('Planting saplings on my tree farm.')
    let n = 0
    try { n = await plantFarm(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't finish: ${e.message}.`) }
    if (!j.cancelled) bot.chat(n ? `Done! I planted ${n} sapling${n === 1 ? '' : 's'} (${farmSpots().length} on my farm).` : "I couldn't find a good place to plant near my house.")
    if (job === j) job = null
  },
  trees: (who) => commands.plant(who),
  wheat: (who) => commands.farm(who),
  armour: async (who) => {
    const j = newJob('armour')
    j.who = who
    bot.chat('Getting iron for armour: helmet, chestplate, leggings and boots.')
    try { await makeIronArmour(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't finish: ${e.message}.`) }
    if (job === j) job = null
  },
  armor: (who) => commands.armour(who),
  iron: async (who, args) => {
    if (/^(armou?r)$/i.test((args && args[0]) || '')) return commands.armour(who)
    const j = newJob('iron')
    j.who = who
    bot.chat('Getting iron for an iron pickaxe, an iron axe and a shield.')
    try { await makeIronGear(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't finish: ${e.message}.`) }
    if (job === j) job = null
  },
  build: async (who, args) => {
    if (!/^house$/i.test(args[0] || '')) return bot.chat('I can build: a house. Say: build house')
    const j = newJob('house')
    j.who = who
    bot.chat('Building a house.')
    try { await buildHouse(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't finish the house: ${e.message}.`) }
    if (!j.cancelled) await tidyTrees(j)
    if (!j.cancelled) await plantFarm(j).catch((e) => log(`Planting: ${e.message}`))
    // torches round the house, when it can make them without a trip (it has torches or coal)
    if (!j.cancelled && house && house.built && (countItem('torch') >= 7 || countItem(/^(coal|charcoal)$/) >= 2)) await lightHouse(j).catch((e) => log(`Lighting the house: ${e.message}`))
    if (job === j) job = null
  },
  // test: build a pillar of n blocks under itself (then 'tidy' takes it back)
  _pillar: async (who, args) => { const j = newJob('pillar'); const y = feetPos().y; await climbUp(j, Number(args[0]) || 4, y + (Number(args[0]) || 4)).catch((e) => log(`Pillar: ${e.message}`)); if (job === j) job = null; bot.chat(`Pillar done: I'm ${feetPos().y - y} up.`) },
  _og: async () => { const r = []; for (let k = 0; k < 20; k++) { r.push(bot.entity.onGround ? 1 : 0); await sleep(100) } bot.chat(`onGround ${r.join('')} y ${bot.entity.position.y.toFixed(3)} vy ${bot.entity.velocity.y.toFixed(4)} phys ${bot.physicsEnabled}`) },
  _digtest: async () => { const f = feetPos(); const b = bot.blockAt(f.offset(1, -1, 0)); const og = []; for (let k = 0; k < 5; k++) { og.push(bot.entity.onGround ? 1 : 0); await sleep(50) } await holdBestToolFor(b); og.push(bot.entity.onGround ? 1 : 0); await bot.dig(b, true).catch((e) => bot.chat(e.message)); bot.chat(`dig test ${b.name}: onGround before ${og.join('')}`) },
  _stairs: async () => { if (!process.env.BOT_DEBUG && !require('fs').existsSync(require('path').join(__dirname, '..', 'debug.flag'))) return; const j = newJob('stairs'); const st = feetPos(); await stairDigTo(st.offset(10, -10, 0), j, () => feetPos().y <= st.y - 3).catch((e) => log(e.message)); if (job === j) job = null; bot.chat('stairs test done') },
  tidy: async (who, args) => {
    const j = newJob('tidy')
    j.who = who
    const n = await takeBackScaffolds(j, 60000, !(who === 'live' || (args && args[0] === 'here'))).catch((e) => { log(`Tidying: ${e.message}`); return 0 })
    if (who !== 'live' || n) bot.chat(n ? `Done! I took back ${n} block(s) I had put down.` : 'Nothing of mine to take back here.')
    if (job === j) job = null
  },
  repair: async (who) => {
    if (!house || !house.built) return bot.chat("I don't have a house yet.")
    const j = newJob('repair')
    j.who = who
    const n = houseMissing().length; const c = roomClutter().length
    if (!n && !c) { bot.chat('My house has no holes and nothing out of place.'); if (job === j) job = null; return }
    bot.chat(`Repairing my house (${n} blocks missing${c ? `, ${c} things that don't belong inside` : ''}).`)
    let fixed = 0
    try { fixed = await repairHouse(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't finish: ${e.message}.`) }
    if (!j.cancelled) bot.chat(houseMissing().length ? `I repaired ${fixed}; ${houseMissing().length} still missing.` : `Done! My house is whole and tidy again (${fixed} fixed).`)
    if (job === j) job = null
  },
  bed: async (who) => {
    const j = newJob('bed')
    j.who = who
    bot.chat('Making a bed for my house.')
    try { await makeBed(j) } catch (e) { if (!j.cancelled) bot.chat(`I couldn't make the bed: ${e.message}.`) }
    if (job === j) job = null
  },
  sleep: async () => {
    if (!house || !house.bed) return bot.chat("I don't have a bed yet. Say: bed")
    if (!isNight()) return bot.chat('I can only sleep at night.')
    lastShelterTry = 0
  },
  home: async (who) => {
    if (!house) return bot.chat("I don't have a house yet. Say: build house")
    const j = newJob('home')
    const c = housePlan(house).center
    bot.chat(`Going home to ${c.x} ${c.y} ${c.z}.`)
    const ok = house.built ? await enterHouse(j) : await goTo({ x: c.x, y: c.y, z: c.z }, j, 1)
    if (!j.cancelled) bot.chat(ok ? "I'm home." : "I couldn't get home.")
    if (job === j) job = null
  },
  where: () => bot.chat(`I'm at ${fmt(bot.entity.position)}`),
  // test only (BOT_DEBUG): freeze the program for 60 s, to check the freeze guard
  // test: treat the hole it stands in as its night shelter (the ground it stood on 4 above its feet), so it leaves it
  _inhole: () => { if (!process.env.BOT_DEBUG) return; shelter = { top: feetPos().offset(0, 4, 0), since: Date.now() - 20 * 60000, dug: [] } },
  // test: forget its house (a new round somewhere else)
  _nohouse: () => { if (!process.env.BOT_DEBUG) return; house = null; try { require('fs').unlinkSync(HOME_FILE) } catch (e) {} },
  _freeze: () => { if (!process.env.BOT_DEBUG) return; const t = Date.now(); while (Date.now() - t < 60000) {} },
  stop: (who) => { stopAll(); if (living && who !== 'live') { setLiving(false); bot.chat('Stopped (and stopped living on my own).') } else bot.chat('Stopped.') },
  live: () => { setLiving(true); bot.chat('Living on my own: I pick my own jobs (house, bed, food, tools, wood, iron, armour). Say stop to end it.') },
  come: async (who) => {
    const e = playerEntity(who)
    if (!e) return bot.chat("I can't see you. Come closer, or use: goto x y z")
    const j = newJob('come')
    bot.chat('Coming!')
    const ok = await goTo(() => {
      const now = playerEntity(who) || e
      return { x: now.position.x, y: now.position.y, z: now.position.z }
    }, j, 2)
    if (j.cancelled) return
    bot.chat(ok ? "I'm here." : "I couldn't find a safe way to you.")
    if (job === j) job = null
  },
  follow: (who) => {
    const e = playerEntity(who)
    if (!e) return bot.chat("I can't see you. Come closer!")
    const j = newJob('follow')
    targetIsDeep = e.position.y < DEEP_Y
    j.target = e
    j.goal = new goals.GoalFollow(e, 2)
    bot.pathfinder.setGoal(j.goal, true)
    bot.chat(`Following you, ${who}. Say "stop" to stop.`)
  },
  goto: async (who, args) => {
    const n = args.map(Number)
    if (n.some((v) => !Number.isFinite(v)) || (n.length !== 3 && n.length !== 2)) return bot.chat('Say: goto x y z (or goto x z)')
    const target = n.length === 3 ? { x: n[0], y: n[1], z: n[2] } : { x: n[0], y: null, z: n[1] }
    const j = newJob('goto')
    bot.chat(`Going to ${n.join(' ')}`)
    if (target.y !== null && target.y < DEEP_Y) bot.chat('That is deep down. I will be careful.')
    const ok = await goTo(target, j, 1)
    if (j.cancelled) return
    bot.chat(ok ? `I'm at ${fmt(bot.entity.position)}.` : "I couldn't find a safe way there.")
    if (job === j) job = null
  }
}

// ---------- freeze guard ----------
// A second thread watches the main one. If the main one stops answering for 30 s (stuck in a loop), it
// writes down the job and ends the program; start-v2.bat starts it again and it carries on.
function startFreezeGuard () {
  const { Worker } = require('worker_threads')
  const beat = new Int32Array(new SharedArrayBuffer(4))
  const w = new Worker(`
    const { workerData } = require('worker_threads')
    const beat = workerData.beat
    let last = Atomics.load(beat, 0); let since = Date.now()
    setInterval(() => {
      const now = Atomics.load(beat, 0)
      if (now !== last) { last = now; since = Date.now(); return }
      if (Date.now() - since > 30000) {
        try { const fs = require('fs'); const r = JSON.parse(fs.readFileSync(workerData.file, 'utf8')); r.frozen = true; fs.writeFileSync(workerData.file, JSON.stringify(r)) } catch (e) {}
        console.log('[' + new Date().toLocaleTimeString() + '] Froze for 30 s: restarting')
        process.kill(workerData.pid)
      }
    }, 2000)`, { eval: true, workerData: { beat, pid: process.pid, file: RESUME_FILE + '.frozen' } })
  w.unref()
  setInterval(() => {
    Atomics.add(beat, 0, 1)
    try { require('fs').writeFileSync(RESUME_FILE + '.frozen', JSON.stringify({ job: job && job.name, cmd: job && job.cmd, t: Date.now() })) } catch (e) {}
  }, 5000)
}

// ---------- living on its own ('live'): picks its next job by what it needs ----------
// (kept on in live.flag, so it carries on after a restart; 'stop' turns it off)
const LIVE_FILE = require('path').join(__dirname, '..', 'live.flag')
let living = (() => { try { return require('fs').existsSync(LIVE_FILE) } catch (e) { return false } })()
let liveStep = 0
function setLiving (on) {
  living = on
  try { if (on) require('fs').writeFileSync(LIVE_FILE, String(Date.now())); else require('fs').unlinkSync(LIVE_FILE) } catch (e) {}
}
const liveTries = new Map() // job -> times picked lately (a job that keeps failing waits 20 min)
function liveWants (key) {
  const t = (liveTries.get(key) || []).filter((x) => Date.now() - x < 15 * 60000)
  liveTries.set(key, t)
  return t.length < 3 || Date.now() - t[t.length - 1] > 20 * 60000
}
function nextLiveJob () {
  const pickIf = (key, ok, cmd) => { if (ok && liveWants(key)) { liveTries.get(key).push(Date.now()); lastLivePick = { key, t: Date.now() }; return cmd } return null }
  return pickIf('tidy', scaffolds.some(tidyable), ['tidy', ['here']]) ||
    pickIf('house', !house || !house.built, ['build', ['house']]) || pickIf('repair', houseMissing().length > 0 || roomClutter().length > 0, ['repair', []]) || pickIf('bed', house && house.built && !houseBed(), ['bed', []]) || nextLiveJob2()
}
// why it picked a job (for the dashboard), English / Thai
let lastLivePick = null
const LIVE_WHY = {
  tidy: ['Taking back blocks it put down', 'เก็บบล็อกที่วางไว้คืน'],
  house: ['It has no house yet', 'ยังไม่มีบ้าน'],
  repair: ['Its house has a hole or something out of place', 'บ้านมีรูหรือของวางผิดที่'],
  bed: ['No bed in the house', 'ไม่มีเตียงในบ้าน'],
  food: ['Low on food', 'อาหารเหลือน้อย'],
  cook: ['Has raw food to cook', 'มีของดิบต้องปรุง'],
  tools: ['Needs a pickaxe or a weapon', 'ต้องการพลั่วหรืออาวุธ'],
  wood: ['Fewer than 8 logs', 'ไม้เหลือไม่ถึง 8 ท่อน'],
  iron: ['No iron pickaxe yet', 'ยังไม่มีพลั่วเหล็ก'],
  armour: ['Not wearing full armour', 'ยังใส่เกราะไม่ครบ'],
  store: ['Putting away what it does not need right now', 'เก็บของที่ยังไม่ใช้เข้าหีบ'],
  storage: ['No storage chests yet: building them', 'ยังไม่มีหีบเก็บของ: กำลังสร้าง'],
  farm: ['No wheat farm yet: making one by water', 'ยังไม่มีฟาร์มข้าวสาลี: กำลังสร้างข้างน้ำ'],
  wall: ['The wall round its plot is missing, broken, or has a step by it', 'กำแพงรอบพล็อตยังไม่มี พัง หรือมีบล็อกให้มอนกระโดดข้าม'],
  harvest: ['Wheat is ripe (or soil is bare): harvesting and replanting', 'ข้าวสาลีสุกแล้ว: เก็บเกี่ยวและปลูกใหม่'],
  plant: ['Planting trees for later', 'ปลูกต้นไม้ไว้ใช้ทีหลัง']
}
function nextLiveJob2 () {
  const armour = [5, 6, 7, 8].filter((k) => bot.inventory.slots[k]).length
  const pick = countItem(/^(stone|iron|diamond)_pickaxe$/)
  const food = goodFood().reduce((a, i) => a + i.count, 0)
  const canCook = houseFurnaceNear() || hasItem('furnace') || countItem('cobblestone') >= 8
  // (every job goes through pickIf: one that it picked 3 times in 15 min waits 20 min)
  const pickIf = (key, ok, cmd) => { if (ok && liveWants(key)) { liveTries.get(key).push(Date.now()); lastLivePick = { key, t: Date.now() }; return cmd } return null }
  const next = pickIf('food', food < 6, ['get', ['food']]) ||
    pickIf('cook', rawFoodCount() >= 3 && canCook && cookedCount() < 8, ['cook', []]) ||
    pickIf('tools', !pick || !weapon() || !bot.inventory.items().some((i) => /_axe$/.test(i.name)), ['make', ['tools']]) ||
    pickIf('wood', countItem(/_log$/) < 8, ['get', ['wood', '16']]) ||
    pickIf('iron', pick && bot.health >= 12 && !bot.entity.isInWater && !hasItem('iron_pickaxe'), ['iron', []]) ||
    pickIf('armour', hasItem('iron_pickaxe') && bot.health >= 12 && !bot.entity.isInWater && armour < 4, ['armour', []]) ||
    pickIf('storage', house && house.built && (!storageBuilt() || !house.shed || shedNeedsWork()) && !!weapon(), ['storage', []]) ||
    pickIf('farm', house && house.shed && !house.farmPlot && !!weapon(), ['farm', []]) ||
    pickIf('wall', house && house.farmPlot && (!house.wall || house.wall.building || wallMissing().length > 0 || wallStripBumps().length > 0) && bot.health >= 12, ['wall', []]) ||
    pickIf('harvest', house && house.farmPlot && (ripeWheat() >= 6 || (bareFarmland() >= 4 && countItem('wheat_seeds') >= Math.min(4, bareFarmland()))), ['farm', []]) ||
    pickIf('store', bot.inventory.emptySlotCount() < 8 || (storageBuilt() && storableCount() >= 12), ['store', []])
  if (next) return next
  // nothing it needs (or all waiting): wood for later, or trees planted (taking turns)
  liveStep++
  return liveStep % 3 === 0 ? ['plant', ['trees']] : ['get', ['wood', '16']]
}
let lastLiveHome = 0
function startLiving () {
  setInterval(() => {
    // late afternoon, away from its house: stop and walk home in time for the night (Faze: home at night)
    if (living && bot.entity && house && house.built && !surviving && !bot.isSleeping && timeOfDay() >= 9500 && timeOfDay() < 12300 &&
        housePlan(house).center.distanceTo(bot.entity.position) > 40 && Date.now() - lastLiveHome > 60000 && !(job && job.name === 'home')) {
      lastLiveHome = Date.now()
      log('[live] afternoon: heading home for the night')
      stopAll()
      runCommand('live', 'home', [])
      return
    }
    if (!living || !bot.entity || job || surviving || pausedCmd || evening() || bot.isSleeping) return
    if (house && house.built && timeOfDay() >= 9500) return // (late afternoon: no new job, it stays near home)
    // (Faze: it paused between jobs: it waited 15 s and checked every 5 s; now the next job starts within
    // about 3 s, the failing-job limit in liveTries still stops a job that fails over and over)
    if (Date.now() - (startLiving.last || 0) < 3000) return
    startLiving.last = Date.now()
    const [word, args] = nextLiveJob()
    log(`[live] next: ${word} ${args.join(' ')}`)
    runCommand('live', word, args)
  }, 1000)
}

// ---------- memory and tuning (Phase 2) ----------
const memory = require('./memory').createMemory(bot, (t) => log(t))
const tuner = require('./tune').createTuner((t) => log(t))
// open "try and compare" rounds that end in a score later
let fightRound = null // { hs }
let fleeRound = null // { until, hs }
let woodRound = null // { t, logs }
let homeRound = null // { day }
function endFightRound (r) {
  if (!fightRound) return
  const hs = fightRound.hs; fightRound = null
  const h = bot.health
  const score = r === 'died' ? 0 : r === 'won' ? 0.4 + 0.6 * (h / 20) : r === 'run' ? (h >= hs - 2 ? 0.55 : 0.25) : 0.3
  tuner.reward('fightHealth', score, `${r}, health ${Math.round(hs)} -> ${Math.round(h)}`)
}

// ---------- start ----------
bot.once('spawn', () => {
  moves = makeMovements()
  moves.deepWaterCost = 150 // walking: avoid deep water, so with blocks it bridges (builder) rather than swim
  // Walking: breaking a block costs a lot, so it walks around or builds up first (Faze: place blocks to go
  // up rather than break them). It still digs through when there is no other way (a wall across the path).
  moves.digCost = 15 // (above ~35 a stone block costs over 100 and the path-finder never digs at all)
  bot.pathfinder.setMovements(moves)
  bot.pathfinder.thinkTimeout = THINK_WALK
  bot.pathfinder.tickTimeout = 20 // smooth movement (v1)
  memory.start()
  startSafety()
  startBucketReflexes()
  startWatchdog()
  // The dashboard: http://localhost:3000 (a 3D view and a status panel; see dashboard.js).
  try {
    require('./dashboard').attachDashboard(bot, () => {
      const g = bot.pathfinder && bot.pathfinder.goal
      return {
        job: job && !job.cancelled ? { name: job.name, cmd: job.cmd ? [job.cmd.word, ...(job.cmd.args || [])].join(' ') : '', who: job.cmd && job.cmd.who } : null,
        surviving,
        paused: pausedCmd ? [pausedCmd.word, ...(pausedCmd.args || [])].join(' ') : null,
        house,
        air: Math.round(air / 15), // its own count (300 ticks = 20 bubbles)
        goal: g && Number.isFinite(g.x) && Number.isFinite(g.z) ? { x: g.x, y: Number.isFinite(g.y) ? g.y : undefined, z: g.z } : null,
        events,
        memory: memory.summary(),
        live: { on: living, pick: lastLivePick, why: lastLivePick ? (LIVE_WHY[lastLivePick.key] || [lastLivePick.key, lastLivePick.key]) : null },
        plot: { house: !!(house && house.built), chests: storageBuilt(), chestKnown: (house && house.chestKnown) || null, inventoryRule: storageBuilt(), mine: !!(house && house.mine), farm: !!(house && house.farmPlot), farmAt: (house && house.farmPlot) || null, shed: !!(house && house.shed), wall: !!(house && house.wall && house.wall.cells && !house.wall.building), wallDoor: (house && house.wall && house.wall.door) || null, trees: !!(house && house.wall && house.wall.treesCleared), layout: (house && house.layout) || null, pen: !!(house && house.pen), paths: !!(house && house.paths), lit: !!(house && house.lit) },
        deathsToday: memory.deathsSince(Date.now() - 24 * 3600 * 1000),
        tuning: { table: tuner.table(), recent: tuner.recent(10) }
      }
    }, { port: config.dashPort || 3000 })
  } catch (e) { log(`The dashboard didn't start: ${e.message}`) }
  // What it says in the game chat goes into the dashboard's list too (once: say() logs it already).
  const chat = bot.chat.bind(bot)
  let lastSaid = ''; let lastSaidAt = 0
  bot.chat = (t) => {
    // the same line again within 30 s (e.g. "Getting 120 wood." each time it goes back to the job after a
    // fight) is only logged, not said again
    if (t === lastSaid && Date.now() - lastSaidAt < 30000 && !/Done|Stopped|couldn't/i.test(t)) { log(`(not said again: ${t})`); return }
    lastSaid = t; lastSaidAt = Date.now()
    if (!events.length || events[events.length - 1].text !== String(t).slice(0, 200)) addEvent('💬 ' + t)
    return chat(t)
  }
  startSurvival()
  startLiving()
  startFreezeGuard()
  watchCrits()
  watchShield()
  installSwimPhysics()
  startAirCount()
  setTimeout(() => wearShield(), 3000)
  // 26.1: inventory clicks sent back to back get lost (a stick craft left one plank in the grid and the
  // sticks arrived late or never). A short pause around each click fixed it every time in tests.
  const click = bot.clickWindow.bind(bot)
  bot.clickWindow = async (...a) => { await sleep(250); const r = await click(...a); await sleep(250); return r }
  // Digging: (1) never a block of its house (walls, roof, door, bed, chest, table, the floor and the
  // ground under it), except while building/repairing it; (2) only a block it can see: a block in the
  // way of the line from its eyes is dug first (unless that is a house block: then it doesn't dig).
  // Every dirt/cobblestone/planks block it puts down (climbing, pillars, bridges) is written down, so
  // it can take the ones left standing free back afterwards (Faze: it cleans up its mess).
  for (const name of ['placeBlock', '_placeBlockWithOptions']) {
    const orig = bot[name].bind(bot)
    bot[name] = async (ref, face, ...rest) => {
      const item = bot.heldItem && bot.heldItem.name
      if (item && ref && face && house && house.built && !(job && job.name === 'house')) {
        const p = ref.position.plus(face)
        if (doorwayCell(p) && !/torch$|_door$/.test(item)) throw new Error(`not blocking my doorway with ${item}`)
        if (house.wall && house.wall.cells && !(job && job.name === 'wall') && !/torch$/.test(item) && !onRing(null, p.x, p.z)) {
          let near = false
          for (let dx = -2; dx <= 2 && !near; dx++) for (let dz = -2; dz <= 2; dz++) if (Math.abs(dx) + Math.abs(dz) <= 2 && onRing(null, p.x + dx, p.z + dz)) { near = true; break }
          if (near && p.y >= house.y - 1) throw new Error(`not putting ${item} against my wall`)
        }
        if (inRoom(p)) {
          const kinds = roomCells().map((c) => (bot.blockAt(c) || {}).name)
          const ok = /torch$/.test(item) || (/_bed$|^chest$|^furnace$|^crafting_table$/.test(item) && !kinds.some((k) => k === item || (/_bed$/.test(item) && /_bed$/.test(k || ''))))
          if (!ok) throw new Error(`not putting ${item} inside my house`)
        }
      }
      const r = await orig(ref, face, ...rest)
      if (item && SCAFFOLD.test(item) && !(job && (job.name === 'house' || job.name === 'repair')) && ref && face) {
        const p = ref.position.plus(face)
        if (!houseBlock(p)) { scaffolds.push({ p, name: item, t: Date.now() }); if (scaffolds.length > 200) scaffolds.shift() }
      }
      return r
    }
  }
  // Dig time: mineflayer reads bot.entity.onGround at the moment it starts, and that is sometimes false
  // while it stands still on solid ground (seen on every step of its stairs and tunnels), so it waited 5x
  // as long per block (the in-the-air penalty). Standing = onGround, or feet resting on a solid block.
  const standing = () => {
    if (bot.entity.onGround) return true
    const p = bot.entity.position; const v = bot.entity.velocity
    if (v.y > 0.01 || v.y < -0.1 || Math.abs(p.y - Math.round(p.y)) > 0.01) return false
    const w = 0.3
    for (const [dx, dz] of [[-w, -w], [-w, w], [w, -w], [w, w], [0, 0]]) { const b = bot.blockAt(p.offset(dx, -0.05, dz)); if (b && b.boundingBox === 'block') return true }
    return false
  }
  const myDigTime = (block) => {
    const held = bot.heldItem
    const headIn = isWater(bot.blockAt(bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)))
    return block.digTime(held ? held.type : null, bot.game.gameMode === 'creative', headIn, !standing(), (held && held.enchants) || [], bot.entity.effects)
  }
  // every block it puts down (its own code, the path-finder's steps, tables, furnaces, torches, the wall):
  // only on a face its eyes can see (Faze: it placed blocks through other blocks), and never inside its
  // house or storage room unless the job is building or repairing them
  const place0 = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, ...rest) => {
    if (ref && ref.position && face) {
      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
      const hitAt = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
      const dist = eye.distanceTo(hitAt)
      if (dist > 0.3) {
        const dir = hitAt.minus(eye).scaled(1 / dist)
        const hit = bot.world.raycast(eye, dir, dist + 0.2)
        if (hit && !hit.position.equals(ref.position)) {
          log(`Not placing through ${hit.name} at ${fmt(hit.position)} (to ${fmt(ref.position.plus(face))})`)
          throw new Error(`no clear view: ${hit.name} in the way`)
        }
      }
      const q = ref.position.plus(face)
      const building = (job && /^(house|repair|storage|bed|build)$/.test(job.name)) || houseDigOK > 0
      const inRoom = house && house.built && ((q.x > house.x0 && q.x < house.x0 + 4 && q.z > house.z0 && q.z < house.z0 + 4 && q.y >= house.y + 1 && q.y <= house.y + 3) || (house.shed && (() => { const b = shedBox(); return q.x > b.x1 && q.x < b.x2 && q.z > b.z1 && q.z < b.z2 && q.y >= house.y + 1 && q.y <= house.y + 2 })()))
      if (inRoom && !building) { const it = bot.heldItem; if (!it || !/torch|_bed$/.test(it.name)) { log(`Not putting ${it ? it.name : 'a block'} inside my house or storage room at ${fmt(q)}`); throw new Error('not inside my house') } }
    }
    return place0(ref, face, ...rest)
  }
  const dig0 = bot.dig.bind(bot)
  bot.dig = async (block, ...rest) => {
    const fromPathfinder = /pathfinder/i.test(new Error().stack || '')
    const mayTouchHouse = ((job && (job.name === 'house' || job.name === 'repair')) || houseDigOK > 0) && !fromPathfinder
    if (block && houseBlock(block.position) && !mayTouchHouse) {
      log(`Not breaking my house at ${fmt(block.position)} (from: ${(new Error().stack.split('\n')[2] || '').trim().slice(0, 80)})`)
      throw new Error('that block is part of my house')
    }
    // a block touching its body (beside, under, over it) is always fine; one further off only when nothing
    // is in the way of its eyes (no digging through a block to the one behind it, and no extra holes)
    if (block) {
      const f = feetPos(); const q = block.position
      const touching = Math.abs(q.x - f.x) <= 1 && Math.abs(q.z - f.z) <= 1 && q.y >= f.y - 1 && q.y <= f.y + 2
      const blocker = touching ? null : inTheWay(block)
      if (blocker) throw new Error(`I can't see that ${block.name} (${blocker.name} in the way)`)
    }
    // still landing from a step down: wait for its feet to touch (in the air every block takes 5x as long)
    if (block && !bot.entity.onGround && !bot.entity.isInWater) await waitFor(() => bot.entity.onGround || bot.entity.isInWater, 700).catch(() => {})
    const t0 = Date.now()
    const held = bot.heldItem
    const expect = block ? block.digTime(held ? held.type : null, false, false, false, [], bot.entity.effects) : 0
    if (bot.digTime !== myDigTime) { if (!digTimeSwapped) log('[dig] using my own dig time (standing check)'); digTimeSwapped = true; bot.digTime = myDigTime }
    const r = await dig0(block, ...rest)
    const took = Date.now() - t0
    if (block) { digStats.n++; digStats.took += took; digStats.expect += expect; if (took > expect + 400) log(`[dig] ${block.name} took ${took} ms (should be ${Math.round(expect)} ms with ${held ? held.name : 'hand'})`) }
    return r
  }
  // After a freeze (see startFreezeGuard): carry on with the command it was doing.
  try {
    const fz = RESUME_FILE + '.frozen'
    const r = JSON.parse(require('fs').readFileSync(fz, 'utf8'))
    require('fs').unlinkSync(fz)
    if (r.frozen && r.cmd && Date.now() - r.t < 120000) setTimeout(() => { log(`Carrying on after a freeze: ${r.cmd.word} ${r.cmd.args.join(' ')}`); runCommand(r.cmd.who, r.cmd.word, r.cmd.args) }, 4000)
  } catch (e) {}
  // Picked up again after a rejoin (see rejoin()).
  try {
    const r = JSON.parse(require('fs').readFileSync(RESUME_FILE, 'utf8'))
    require('fs').unlinkSync(RESUME_FILE)
    if (r.job === 'tools' && Date.now() - r.t < 120000) setTimeout(() => { log('Carrying on: make tools'); runCommand(r.who || '', 'make', ['tools']) }, 4000)
  } catch (e) {}
  // Never dig out the block it stands on when there's a long drop or lava under it (v1 fix).
  const dig = bot.dig.bind(bot)
  bot.dig = async (block, ...rest) => {
    const me = bot.entity.position
    const p = block && block.position
    if (p && p.y === Math.floor(me.y) - 1 && Math.abs(me.x - (p.x + 0.5)) < 0.8 && Math.abs(me.z - (p.z + 0.5)) < 0.8 &&
      dropBelow(p) > MAX_DROP) throw new Error(`digging ${block.name} under me would drop me too far`)
    if (p && underPlayer(p)) throw new Error(`not breaking ${block.name}: a player is standing on it`)
    return dig(block, ...rest)
  }
  log(`Joined ${config.host}:${config.port} as ${bot.username} at ${fmt(bot.entity.position)}`)
  bot.chat(`Hi! I'm ${bot.username}. I get wood, food and tools, swim, fight and stay safe. Say "help" for commands.`)
})

bot.on('chat', (username, message) => {
  if (username === bot.username) return
  const [word, ...args] = message.trim().split(/\s+/)
  const w = (word || '').toLowerCase()
  if (!commands[w]) return
  log(`${username}: ${message}`)
  runCommand(username, w, args)
})

let lastHealth = 20
let lastHuntFail = 0
let lastScare = 0 // when it last ran from a monster with bare hands
let swordFailed = false
bot.on('health', () => { if (bot.health < lastHealth) lastHurt = Date.now(); lastHealth = bot.health })
bot.on('death', () => {
  log(`I died at ${fmt(bot.entity.position)}. Respawning.`)
  const p = bot.entity.position.floored()
  memory.noteDeath(p, job && job.name)
  endFightRound('died')
  if (fleeRound) { fleeRound = null; tuner.reward('fleeDistance', 0, 'died') }
  if (homeRound) { homeRound = null; tuner.reward('homeTime', 0, 'died') }
  // go back for its things later (after a while), unless it died in lava, deep down, or a monster was there
  const monster = mobsNear(16, FIGHT).length > 0 || mobsNear(16, RUN_FROM).length > 0
  if (monster) log('A monster was there: I only go back for my things with a weapon')
  deathSpot = (p.y >= DEEP_Y && !inLava()) ? { p, t: Date.now(), tries: 0, monster, regeared: false } : null
  shelter = null
  surviving = null
  stopAll()
})
// Anything that goes wrong outside a job (a rejected promise nobody waited for, a bad packet):
// log it and keep running, instead of the whole bot stopping.
process.on('unhandledRejection', (e) => log(`Something went wrong (kept going): ${e && e.message ? e.message : e}`))
process.on('uncaughtException', (e) => log(`Something went wrong (kept going): ${e && e.stack ? e.stack.split('\n').slice(0, 2).join(' ') : e}`))
bot.on('kicked', (reason) => log('Kicked: ' + JSON.stringify(reason)))
bot.on('error', (err) => log('Error: ' + err.message))
bot.on('end', (reason) => { log('Disconnected: ' + reason); process.exit(1) })
