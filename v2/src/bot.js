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
function dropBelow (p) {
  for (let d = 1; d <= 40; d++) {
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
    if (dropBelow(side.position) > MAX_DROP) return true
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
  m.infiniteLiquidDropdownDistance = false // no jumping down any height into water
  m.liquidCost = 50 // stay out of water
  m.allowSprinting = true
  // Extra cost for each spot it would stand on.
  m.exclusionAreasStep.push((block) => {
    if (!block || !block.position) return 0
    const p = block.position
    if (!solid(bot.blockAt(p.offset(0, -1, 0))) && !isWater(block)) return 0 // not a standing spot (e.g. head height)
    let cost = 0
    if (nearLava(p)) cost += 100 // never next to lava
    if (nearRim(p)) cost += 20 // keep off ravine and cliff edges
    if (p.y < DEEP_Y && !targetIsDeep) cost += 40 // stay out of deep caves
    if (isWater(block) && isWater(bot.blockAt(p.offset(0, 1, 0)))) cost += 60 // deep water (head under)
    if (isFlowing(block)) cost += 60 // flowing water pushes it
    return cost
  })
  return m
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

  // When it steers by hand (not the path-finder), stop at the edge of a drop over MAX_DROP or lava.
  let edgeLogged = 0
  bot.on('physicsTick', () => {
    if (!bot.controlState.forward || bot.entity.isInWater || bot.pathfinder.isMoving()) return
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
  if (moves && bot.pathfinder.movements !== moves) { bot.pathfinder.setMovements(moves); bot.pathfinder.thinkTimeout = 5000 }
  job = { name, cancelled: false }
  return job
}
function stopAll () {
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
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => { bot.pathfinder.setGoal(null); reject(new Error('took too long')) }, ms)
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
  } finally { clearTimeout(timer); clearInterval(check) }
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
    try {
      await walk(goal, 40000)
      fails = 0
    } catch (err) {
      if (j.cancelled) return false
      // Target is up high (on a pillar, a ledge, out of a pit): build itself up with blocks
      // (break the block above, place a block below), then step over.
      const up = target.y !== null ? target.y - bot.entity.position.y : 0
      const buildUp = up > 2 && hasBuildBlocks() && fails < 3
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
  bot.pathfinder.thinkTimeout = 10000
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
  for (let dx = -10; dx <= 10; dx++) {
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
const climbBlock = () => bot.inventory.items().find((i) => CLIMB_BLOCKS.test(i.name))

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
// untilY: stop once its feet are this high (else: once out under open sky, above the deep caves).
async function climbUp (j, maxLevels = 40, untilY = null) {
  log('Climbing up')
  bot.pathfinder.setGoal(null)
  for (let level = 0; level < maxLevels; level++) {
    if (j && j.cancelled) return false
    const feet = feetPos()
    if (untilY !== null && feet.y >= untilY) return true
    if (untilY === null && openSky(feet) && feet.y >= DEEP_Y) { log('Out in the open'); return true }
    const above = at(feet, 0, 2, 0)
    const twoUp = at(feet, 0, 3, 0)
    if (isWater(twoUp) || isLava(twoUp) || isLava(above) || isWater(above)) { log('Water or lava above: not climbing here'); return false }
    if (solid(twoUp) && /sand|gravel|powder/.test(twoUp.name) && !twoUp.name.includes('stone')) { log('Sand or gravel above would fall on me: not climbing here'); return false }
    if (solid(above)) {
      if (!above.diggable) { log(`Can't break ${above.name} above me`); return false }
      await holdBestToolFor(above) // 1) the pickaxe (or best tool) to break the block above
      await bot.dig(above, true)
      await sleep(400) // let the dropped item fall to me and be picked up
    }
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
    if (bot.entity.position.y < startY + 1.05) continue // didn't get high enough; try again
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
        bot.pathfinder.thinkTimeout = 10000
        bot.pathfinder.setMovements(builderMoves())
        if (job.goal) bot.pathfinder.setGoal(job.goal, true)
        setTimeout(() => {
          if (bot.pathfinder.movements !== builder) return
          bot.pathfinder.thinkTimeout = 5000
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
const commands = {
  help: () => bot.chat('Commands: come, follow, stop, goto x y z, where'),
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
  bot.pathfinder.setMovements(moves)
  bot.pathfinder.thinkTimeout = 5000
  bot.pathfinder.tickTimeout = 20 // smooth movement (v1)
  startSafety()
  startWatchdog()
  // Never dig out the block it stands on when there's a long drop or lava under it (v1 fix).
  const dig = bot.dig.bind(bot)
  bot.dig = async (block, ...rest) => {
    const me = bot.entity.position
    const p = block && block.position
    if (p && p.y === Math.floor(me.y) - 1 && Math.abs(me.x - (p.x + 0.5)) < 0.8 && Math.abs(me.z - (p.z + 0.5)) < 0.8 &&
      dropBelow(p) > MAX_DROP) throw new Error(`digging ${block.name} under me would drop me too far`)
    return dig(block, ...rest)
  }
  log(`Joined ${config.host}:${config.port} as ${bot.username} at ${fmt(bot.entity.position)}`)
  bot.chat(`Hi! I'm ${bot.username}. I only walk. Say "help" for commands.`)
})

bot.on('chat', (username, message) => {
  if (username === bot.username) return
  const [word, ...args] = message.trim().split(/\s+/)
  const cmd = commands[(word || '').toLowerCase()]
  if (!cmd) return
  log(`${username}: ${message}`)
  Promise.resolve(cmd(username, args)).catch((err) => log(`Command failed: ${err.message}`))
})

bot.on('death', () => { log('I died. Respawning.'); stopAll() })
bot.on('kicked', (reason) => log('Kicked: ' + JSON.stringify(reason)))
bot.on('error', (err) => log('Error: ' + err.message))
bot.on('end', (reason) => { log('Disconnected: ' + reason); process.exit(1) })
