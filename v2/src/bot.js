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
const log = (text) => console.log(`[${new Date().toLocaleTimeString()}] ${text}`)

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
  // Extra cost for each spot it would stand on.
  m.exclusionAreasStep.push((block) => {
    if (!block || !block.position) return 0
    const p = block.position
    if (!solid(bot.blockAt(p.offset(0, -1, 0))) && !isWater(block)) return 0 // not a standing spot (e.g. head height)
    let cost = 0
    if (nearLava(p)) cost += 100 // never next to lava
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
function builderMoves () {
  if (!builder) {
    builder = makeMovements()
    builder.digCost = 1.5
    builder.placeCost = 2
    builder.rimCost = 2 // bridging is all edges: a high edge cost made it place extra blocks (Faze: wasted blocks)
    builder.scafoldingBlocks = bot.registry.itemsArray.filter((i) => BUILD_BLOCKS.test(i.name)).map((i) => i.id)
  }
  return builder
}
const hasBuildBlocks = () => bot.inventory.items().some((i) => BUILD_BLOCKS.test(i.name))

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
    if (!bot.controlState.forward || bot.entity.isInWater || bot.pathfinder.isMoving()) return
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
function newJob (name) {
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
  if (job) job.cancelled = true
  job = null
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
}

// Walk to a goal with the path-finder, giving up after ms.
// Also gives up when it hasn't moved for 8 s (stuck).
async function walk (goal, ms = 30000) {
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
    check = setInterval(() => {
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

// Go to x y z (y may be null): long walks in legs of LEG blocks; when a leg fails, get unstuck and try another way.
// target may be a function (for "come": where the player is now).
async function goTo (where, j, range = 2) {
  let fails = 0
  while (!j.cancelled) {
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
    // Far above the target with water below an edge nearby: jumping in is faster (Faze: water jumps).
    if (target.y !== null && me.y - target.y > MAX_DROP && await waterJump(target, j)) continue
    try {
      await walk(goal, 40000)
      fails = 0
    } catch (err) {
      if (j.cancelled) return false
      // Target is up high (on a pillar, a ledge, out of a pit): build itself up with blocks
      // (break the block above, place a block below), then step over.
      const up = target.y !== null ? target.y - bot.entity.position.y : 0
      if (inWater()) { fails++; if (fails >= 6) return false; await getOutOfLiquid(j); continue } // swim out first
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
      if (fails >= 6) return false
      await getUnstuck(j)
    }
  }
  return false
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
async function getOutOfLiquid (j) {
  const me = feetPos()
  let best = null
  let bestD = Infinity
  // In water: the nearest shore of this water (never a spot behind a wall).
  if (!inLava()) best = shoreSpots(me, 10).find((p) => !nearLava(p)) || null
  if (!best) for (let dx = -10; dx <= 10; dx++) {
    for (let dz = -10; dz <= 10; dz++) {
      for (let dy = -2; dy <= 3; dy++) {
        const p = me.offset(dx, dy, dz)
        if (!standable(p) || nearLava(p) || nearRim(p)) continue
        const d = Math.hypot(dx, dz) + Math.abs(dy) * 1.5
        if (d < bestD) { bestD = d; best = p }
      }
    }
  }
  if (!best) { log('In water/lava and no dry land close by: swimming up'); return false }
  log(`Getting out of ${inLava() ? 'lava' : 'water'} to ${fmt(best)}`)
  bot.pathfinder.setGoal(null)
  const until = Date.now() + 12000
  while (Date.now() < until && !(j && j.cancelled)) {
    if (!inWater() && !inLava() && standable(feetPos())) break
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
    await bot.equip(item, 'hand') // 2) a block to place under its feet
    const startY = bot.entity.position.y
    const ground = at(feet, 0, -1, 0)
    if (!solid(ground)) return false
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
  if (unsticking) return
  unsticking = true
  try {
    bot.pathfinder.setGoal(null)
    bot.clearControlStates()
    if (inWater() || inLava()) { await getOutOfLiquid(j); return }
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
    if (inWater() && stillFor >= 4) {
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
// A real tree (not a log in a player's house): standing on dirt-like ground, with natural leaves at the top.
function isTree (base) {
  const ground = at(base, 0, -1, 0)
  if (!ground || !/dirt|grass_block|podzol|mycelium|moss|mud|rooted/.test(ground.name)) return false
  const logs = trunkLogs(base)
  if (!logs.length) return false
  // A trunk is 1x1 or 2x2 at every height: logs on two opposite sides (a wall of logs) is a build.
  for (const b of logs) {
    const p = b.position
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
    for (let k = 0; k < 5 && at(base, 0, -1, 0) && at(base, 0, -1, 0).boundingBox === 'empty'; k++) base = base.offset(0, -1, 0)
    const key = `${base.x},${base.y},${base.z}`
    if (seen.has(key)) continue
    seen.add(key)
    if (badTrees.has(key) && Date.now() - badTrees.get(key) < 300000) continue
    if (base.y < DEEP_Y || underPlayer(base) || nearLava(base)) continue
    bases.push(base)
  }
  bases.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  if (process.env.BOT_DEBUG) log(`[debug] trees: ${bases.slice(0, 5).map((b) => `${fmt(b)}=${isTree(b)}`).join(' ')}`)
  return bases.find(isTree) || null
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
async function cutLog (b) {
  await holdBestToolFor(b)
  if (process.env.BOT_DEBUG) log(`[debug] cut ${b.name} at ${fmt(b.position)} from ${fmt(bot.entity.position)}`)
  await bot.dig(b, true)
}
// Chop one tree down: the logs it can reach from the ground, then from inside the trunk, then climbing
// up the trunk (breaking the log above, placing a block below) and coming back down.
async function chopTree (base, j) {
  const before = logCount()
  log(`Chopping the tree at ${fmt(base)}`)
  const ok = await goTo({ x: base.x, y: base.y, z: base.z }, j, 2)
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
  // 3) still logs up high: climb up the trunk column and come back down
  left = trunkLogs(base)
  if (left.length) log(`${left.length} logs still up the tree (I'm at ${fmt(bot.entity.position)}, trunk at ${fmt(base)})`)
  if (left.length && !feetPos().equals(base) && standable(base)) await centerOnBlock(base, 3000)
  if (left.length && feetPos().equals(base) && hasBuildBlocks()) {
    const topY = Math.max(...left.map((b) => b.position.y))
    const startY = feetPos().y
    j.upATree = true // night can wait until it is back down (don't leave it on top of a pillar)
    try {
      await climbUp(j, Math.min(12, topY - startY), topY - 3)
      for (const b of trunkLogs(base).sort((a, c) => c.position.y - a.position.y)) {
        if (j.cancelled) break
        if (inReach(b)) await cutLog(b).catch(() => {})
      }
      await comeDown(startY, j, base)
    } finally { j.upATree = false }
  }
  // anything left that it can reach now
  for (const b of trunkLogs(base)) if (!j.cancelled && inReach(b) && !underPlayer(b.position)) await cutLog(b).catch(() => {})
  await pickUpItems(base.offset(0.5, 0, 0.5), j)
  return logCount() - before
}
// Come back down a pillar it built: break the block under its feet, one at a time (only its own blocks).
async function comeDown (toY, j, base = null) {
  for (let i = 0; i < 16 && !j.cancelled && feetPos().y > toY; i++) {
    if (base) for (const b of trunkLogs(base)) if (inReach(b) && !underPlayer(b.position)) await cutLog(b).catch(() => {})
    const under = at(feetPos(), 0, -1, 0)
    if (!under || !BUILD_BLOCKS.test(under.name)) break
    await holdBestToolFor(under)
    await bot.dig(under, true).catch(() => {})
    const until = Date.now() + 1500
    const y = bot.entity.position.y
    while (bot.entity.position.y > y - 0.9 && Date.now() < until) await sleep(50)
  }
}
async function getWood (want, j) {
  const goal = logCount() + want
  const started = Date.now()
  while (!j.cancelled && logCount() < goal && Date.now() - started < 300000) {
    const base = findTree()
    if (!base) { bot.chat('No trees near me (64 blocks).'); return false }
    const got = await chopTree(base, j)
    if (got <= 0 && !j.cancelled) badTrees.set(`${base.x},${base.y},${base.z}`, Date.now())
  }
  return logCount() >= goal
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
// Put the crafting table down right next to it, on the ground.
async function placeTable () {
  const me = feetPos()
  for (const [dx, dz] of [...SIDES, [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const p = me.offset(dx, 0, dz)
    const ground = at(p, 0, -1, 0)
    if (!standable(p) || !solid(ground) || underPlayer(p)) continue
    await bot.equip(bot.inventory.items().find((i) => i.name === 'crafting_table'), 'hand')
    try { await bot.placeBlock(ground, new Vec3(0, 1, 0)) } catch (e) {}
    if (await waitFor(() => (at(p) || {}).name === 'crafting_table', 1500)) return at(p)
  }
  throw new Error("I couldn't find a spot to put the crafting table")
}
// Break the crafting table again and take it along.
async function takeTable (table, j) {
  await holdBestToolFor(table)
  await bot.dig(table, true).catch(() => {})
  await pickUpItems(table.position.offset(0.5, 0, 0.5), j, 4)
  if (!hasItem('crafting_table')) log('I lost the crafting table')
}
async function atTable (j, work) {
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
      return b && b.boundingBox === 'empty' && !isWater(b) && !isLava(b) && openSky(n.offset(0, -2, 0))
    })
  }
  // (checked while searching: the nearest stone is mostly underground, so a plain "nearest 400" misses it)
  const ok = bot.findBlocks({ matching: ids, useExtraInfo: (b) => surface(b.position), maxDistance: maxDist, count: 40 })
  ok.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  return ok
}
const badStone = new Map() // stone it couldn't mine, skipped for 5 minutes
async function mineCobble (want, j) {
  const started = Date.now()
  while (!j.cancelled && countItem('cobblestone') < want && Date.now() - started < 180000) {
    const p = findSurfaceStone().find((q) => !(Date.now() - (badStone.get(`${q.x},${q.y},${q.z}`) || 0) < 300000))
    if (!p) throw new Error("I can't find stone I can reach without going into a cave")
    const key = `${p.x},${p.y},${p.z}`
    const before = countItem('cobblestone')
    if (!pickMoves) { pickMoves = makeMovements(); pickMoves.canDig = false; pickMoves.allow1by1towers = false; pickMoves.scafoldingBlocks = [] }
    bot.pathfinder.setMovements(pickMoves) // walk there, don't dig to get there
    try { await walk(new goals.GoalNear(p.x, p.y, p.z, 2), 20000) } catch (e) {}
    bot.pathfinder.setMovements(moves)
    bot.pathfinder.setGoal(null) // a path-finder still busy cancels the dig ("Digging aborted")
    await sleep(200)
    const b = bot.blockAt(p)
    if (!b || !/stone/.test(b.name) || !inReach(b)) { badStone.set(key, Date.now()); continue }
    for (let tries = 0; tries < 3; tries++) {
      await holdBestToolFor(b)
      try { await bot.dig(b, true); break } catch (e) { log(`Couldn't mine stone: ${e.message}`); await sleep(300) }
    }
    await pickUpItems(p.offset(0.5, 0, 0.5), j, 4)
    if (countItem('cobblestone') <= before && (bot.blockAt(p) || {}).name !== 'air') badStone.set(key, Date.now())
  }
  return countItem('cobblestone') >= want
}
// wood -> planks -> sticks -> crafting table -> wooden pickaxe -> cobblestone -> stone pickaxe + stone axe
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
  if (!hasItem('wooden_pickaxe') && !hasItem('stone_pickaxe')) {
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


// ---------- staying alive: eat, fight, run, shelter at night, hunt for food ----------
// Runs by itself next to whatever job it is doing. When it has to act (a monster, night, no food) it
// pauses the job, deals with it, then starts the job again.
const FIGHT = /^(zombie|husk|drowned|zombie_villager|skeleton|stray|bogged|parched|spider|cave_spider|witch|pillager|vindicator|silverfish|endermite|slime|creeper)$/
const RUN_FROM = /^(warden|creaking|ravager|evoker|wither|wither_skeleton|elder_guardian|giant|piglin_brute|zoglin|breeze|blaze)$/
const ANIMALS = /^(cow|pig|sheep|chicken|rabbit|mooshroom)$/
const BAD_FOOD = /^(rotten_flesh|spider_eye|poisonous_potato|pufferfish|chicken|suspicious_stew)$/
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
const cooldownOf = (it) => !it ? 300 : /_axe$/.test(it.name) ? (/wooden|stone/.test(it.name) ? 1250 : 1100) : 650
function mobsNear (range, re) {
  const me = bot.entity.position
  return Object.values(bot.entities).filter((e) => e !== bot.entity && e.name && re.test(e.name) &&
    e.position.distanceTo(me) <= range && Math.abs(e.position.y - me.y) < 6 && (e.metadata ? true : true))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
}
const ignoreMob = new Map() // mobs it can't get to: leave them alone for a while

let surviving = null // what it is doing to stay alive right now, or null
let pausedCmd = null // the command it was doing before, to start again after
let lastCmd = null // the command being started (set by runCommand)
function runCommand (who, word, args) {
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
    const c = pausedCmd
    pausedCmd = null
    log(`Going back to: ${c.word} ${c.args.join(' ')}`)
    runCommand(c.who, c.word, c.args)
  }
}
function calmMoves () { // walk only: no digging, no building (for fights and hunting)
  if (!pickMoves) { pickMoves = makeMovements(); pickMoves.canDig = false; pickMoves.allow1by1towers = false; pickMoves.scafoldingBlocks = [] }
  return pickMoves
}

// ----- eating -----
let eating = false
async function eatIfNeeded (force = false) {
  if (eating || bot.food >= 20) return false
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
async function hit (mob) {
  await bot.lookAt(mob.position.offset(0, (mob.height || 1.6) * 0.8, 0), true)
  bot.attack(mob)
}
// Melee one mob until it is dead, gone, or it's no longer safe. Returns 'won', 'gone', 'run' or 'stuck'.
async function fightMob (mob, why, maxDist = 20) {
  const w = weapon()
  if (w) await bot.equip(w, 'hand').catch(() => {})
  const cd = cooldownOf(w)
  bot.pathfinder.setMovements(calmMoves())
  const started = Date.now()
  let lastHit = 0
  let noProgress = Date.now()
  let best = 99
  const isCreeper = mob.name === 'creeper'
  log(`Fighting a ${mob.name}${why ? ` (${why})` : ''}`)
  try {
    while (Date.now() - started < 40000) {
      if (!mob.isValid || !bot.entities[mob.id]) return 'won'
      if (bot.health <= 6) return 'run'
      const d = bot.entity.position.distanceTo(mob.position)
      if (d > maxDist) return 'gone'
      if (d < best - 0.5) { best = d; noProgress = Date.now() }
      if (d > 3 && Date.now() - noProgress > 6000) { ignoreMob.set(mob.id, Date.now()); return 'stuck' }
      if (d > 2.9) {
        bot.pathfinder.setGoal(new goals.GoalFollow(mob, 1.5), true)
      } else {
        bot.pathfinder.setGoal(null)
        noProgress = Date.now(); best = d
        const ready = Date.now() - lastHit >= cd
        if (ready) {
          // jump first when there is time, and hit while falling: a critical hit (1.5x)
          if (!isCreeper && bot.entity.onGround && d > 1.6) {
            bot.setControlState('jump', true)
            await sleep(80)
            bot.setControlState('jump', false)
            for (let t = 0; t < 8 && bot.entity.velocity.y > 0; t++) await sleep(50)
          }
          if (mob.isValid) { await hit(mob); lastHit = Date.now() }
          if (isCreeper) { // hit and back off: the knock-back and the distance stop the blast
            bot.setControlState('back', true); bot.setControlState('sprint', false)
            await sleep(700)
            bot.setControlState('back', false)
          }
        } else {
          await bot.lookAt(mob.position.offset(0, (mob.height || 1.6) * 0.8, 0), true).catch(() => {})
          if (isCreeper && d < 2.5) { bot.setControlState('back', true); await sleep(150); bot.setControlState('back', false) }
        }
      }
      await sleep(50)
    }
    return 'gone'
  } finally { bot.pathfinder.setGoal(null); bot.clearControlStates() }
}
// Run from a mob until it's far away (or a few seconds pass).
async function runFrom (mob, secs = 10) {
  log(`Running away from a ${mob.name} (health ${Math.round(bot.health)})`)
  bot.pathfinder.setMovements(calmMoves())
  const until = Date.now() + secs * 1000
  try {
    while (Date.now() < until && mob.isValid && bot.entities[mob.id]) {
      const d = bot.entity.position.distanceTo(mob.position)
      if (d > 16) return true
      bot.setControlState('sprint', true)
      bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(mob, 18)), true)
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
function findShelterSpot () {
  const me = feetPos()
  const spots = []
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++) for (let dy = -2; dy <= 2; dy++) {
    const p = me.offset(dx, dy, dz)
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
    try { await bot.dig(b, true) } catch (e) { log(`Couldn't dig the shelter: ${e.message}`); break }
    await waitFor(() => bot.entity.onGround && feetPos().y <= spot.y - dy, 2000)
  }
  const inHole = feetPos().y === spot.y - 3
  if (!inHole) { log('The shelter hole did not work out'); await leaveShelter(); return false }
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
async function leaveShelter () {
  if (!shelter) return
  const topY = shelter.top.y
  log('Coming out of the shelter')
  refill = { list: shelter.dug || [], base: topY - 3 } // bottom first, one block per level
  try {
    for (let tries = 0; tries < 3 && feetPos().y < topY; tries++) await climbUp(null, 4, topY)
  } finally { refill = null }
  if (feetPos().y >= topY) shelter = null
}
const inShelter = () => shelter && feetPos().y < shelter.top.y && Math.abs(feetPos().x - shelter.top.x) < 1 && Math.abs(feetPos().z - shelter.top.z) < 1

// ----- food: hunting -----
async function huntFood (wantPoints, j) {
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
let lastShelterTry = 0
function startSurvival () {
  let busy = false
  setInterval(async () => {
    if (busy || !bot.entity || unsticking || bot.health <= 0) return
    busy = true
    try { await surviveTick() } catch (e) { log(`Staying alive: ${e.message}`); surviving = null } finally { busy = false }
  }, 300)
}
async function surviveTick () {
  // 1. monsters
  const me = bot.entity.position
  const threats = mobsNear(16, FIGHT).filter((e) => !(Date.now() - (ignoreMob.get(e.id) || 0) < 30000) &&
    (e.name === 'skeleton' || e.name === 'stray' || e.name === 'bogged' || e.name === 'pillager' ? e.position.distanceTo(me) < 14 : e.position.distanceTo(me) < 8))
  const scary = mobsNear(12, RUN_FROM)[0]
  if (scary) { takeOver('run'); await runFrom(scary); giveBack(); return }
  if (threats.length && !inShelter()) {
    const mob = threats[0]
    const armed = !!weapon()
    const weak = bot.health <= 8 || (!armed && (isNight() || threats.length > 1))
    const creeperAvoid = mob.name === 'creeper' && (bot.health < 16 || !armed || threats.length > 1)
    takeOver('fight')
    let r = (weak || creeperAvoid) ? 'run' : await fightMob(mob)
    if (r === 'run') await runFrom(mob)
    if (r === 'won') log(`Killed the ${mob.name}`)
    giveBack()
    return
  }
  // 2. eat
  if (bot.food < 20 && !eating && (bot.food <= 14 || bot.health < 16)) {
    if (await eatIfNeeded()) return
  }
  // 3. night: get into a shelter (not while following a player: it stays with them and fights)
  if (isNight() && !shelter && !(job && (job.name === 'follow' || job.upATree)) && Date.now() - lastShelterTry > 15000 && bot.entity.onGround && !inWater()) {
    lastShelterTry = Date.now()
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
    if (mobsNear(48, ANIMALS).length === 0) return
    takeOver('hunt')
    bot.chat("I'm hungry, getting some food.")
    await huntFood(24, { cancelled: false }) // raw meat fills only 3: enough to eat up and keep a little
    for (let k = 0; k < 8 && bot.food < 18 && goodFood().length; k++) if (!(await eatIfNeeded(true))) break
    giveBack()
    return
  }
  // 5. after dying: go back for its things in the day, with some health (3 tries, items last 5 min)
  if (deathSpot && !job && fullDay() && bot.health >= 10 && Date.now() - deathSpot.t < 280000 && deathSpot.tries < 3) {
    deathSpot.tries++
    takeOver('items')
    log(`Going back for my things at ${fmt(deathSpot.p)} (try ${deathSpot.tries})`)
    const j = newJob('items')
    const ok = await goTo({ x: deathSpot.p.x, y: deathSpot.p.y, z: deathSpot.p.z }, j, 2)
    if (ok) { await pickUpItems(deathSpot.p, j, 8); deathSpot = null }
    if (job === j) job = null
    giveBack()
  }
}

const commands = {
  help: () => bot.chat('Commands: come, follow, stop, goto x y z, where, get wood [how many], get food, make tools'),
  make: async (who, args) => {
    if (!/^tools?$/i.test(args[0] || '')) return bot.chat('I can make: tools. Say: make tools')
    const j = newJob('tools')
    j.who = who
    bot.chat('Making tools: wooden pickaxe, then stone pickaxe and stone axe.')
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
    if (job === j) job = null
  },
  where: () => bot.chat(`I'm at ${fmt(bot.entity.position)}`),
  stop: () => { stopAll(); bot.chat('Stopped.') },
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
  startSafety()
  startWatchdog()
  startSurvival()
  // 26.1: inventory clicks sent back to back get lost (a stick craft left one plank in the grid and the
  // sticks arrived late or never). A short pause around each click fixed it every time in tests.
  const click = bot.clickWindow.bind(bot)
  bot.clickWindow = async (...a) => { await sleep(250); const r = await click(...a); await sleep(250); return r }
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
  bot.chat(`Hi! I'm ${bot.username}. I only walk. Say "help" for commands.`)
})

bot.on('chat', (username, message) => {
  if (username === bot.username) return
  const [word, ...args] = message.trim().split(/\s+/)
  const w = (word || '').toLowerCase()
  if (!commands[w]) return
  log(`${username}: ${message}`)
  runCommand(username, w, args)
})

bot.on('death', () => {
  log(`I died at ${fmt(bot.entity.position)}. Respawning.`)
  const p = bot.entity.position.floored()
  // go back for its things later, unless it died in lava or deep down
  deathSpot = (p.y >= DEEP_Y && !inLava()) ? { p, t: Date.now(), tries: 0 } : null
  shelter = null
  surviving = null
  stopAll()
})
bot.on('kicked', (reason) => log('Kicked: ' + JSON.stringify(reason)))
bot.on('error', (err) => log('Error: ' + err.message))
bot.on('end', (reason) => { log('Disconnected: ' + reason); process.exit(1) })
