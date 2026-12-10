// Skills: small, reusable actions the brain can choose from.
// Each skill does one short piece of work and returns, so the brain can
// re-check for danger or hunger often.
const { goals, Movements } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const FOOD_ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'rabbit']

function createSkills (bot) {
  const reg = () => bot.registry

  // The house builder marks its area: nothing is gathered or dug there, and crafting tables and
  // furnaces are never put down there.
  let reserved = () => false
  let missedCrafts = 0 // crafts in a row that never showed up in the inventory
  let lastMissed = null
  // (The house and the underground base each add theirs.)
  const reservers = []
  const setReserved = (fn) => { reservers.push(fn); reserved = (p) => reservers.some((f) => f(p)) }

  // The nearest block of a kind within `maxDistance`, remembered for `ttl` ms. Searching all blocks
  // around takes 50-300 ms on this server and freezes the bot meanwhile, and some goals ask every loop.
  const nearCache = new Map()
  function findNear (name, maxDistance = 32, ttl = 8000) {
    const key = `${name}/${maxDistance}`
    const c = nearCache.get(key)
    if (c && Date.now() - c.t < ttl) {
      if (!c.pos) return null
      const b = bot.blockAt(c.pos)
      if (b && b.name === name && c.pos.distanceTo(bot.entity.position) <= maxDistance) return b
    }
    const id = reg().blocksByName[name]?.id
    const b = id === undefined ? null : bot.findBlock({ matching: id, maxDistance })
    nearCache.set(key, { t: Date.now(), pos: b ? b.position : null })
    return b
  }

  // Places to stay away from (see memory.js), e.g. a pillager outpost.
  let dangerNear = () => null
  const setDangerCheck = (fn) => { dangerNear = fn }
  // Places it learned to keep away from (where it died twice, see learn.js); only for choosing where to explore.
  let avoidZone = () => null
  const setAvoidCheck = (fn) => { avoidZone = fn }
  const keepAway = (pos) => dangerNear(pos) || avoidZone(pos)

  // The village (see village.js): the bot stays around it and never takes its buildings apart.
  let village = null
  const setVillage = (v) => { village = v }
  const VILLAGE_RADIUS = 56
  const NATURAL_GROUND = /^(dirt|grass_block|podzol|coarse_dirt|rooted_dirt|mud|moss_block|mycelium|snow|snow_block|gravel|sand)$/
  const BUILT = /planks|cobblestone|glass|_door|_stairs|_slab|fence|_bed|bell|hay_block|composter|barrel|lectern|smoker|blast_furnace|table|grindstone|loom|stonecutter|brewing|cauldron|torch|lantern|terracotta|_wool|bookshelf|_wall|_stripped|chest|furnace|ladder|_carpet|dirt_path|farmland/
  // A block that is part of the village: anything man-made, and logs that aren't part of a tree (no leaves next to them).
  function isVillageBuilt (b) {
    const c = village && village.center()
    if (!c || !b || Math.hypot(b.position.x - c.x, b.position.z - c.z) > VILLAGE_RADIUS) return false
    if (BUILT.test(b.name)) return true
    if (b.name.endsWith('_log') || b.name.endsWith('_wood')) {
      // Lying logs are roofs and beams (Faze: "it cutting the roof a house of village": a spruce's leaves
      // touched a log roof, so the roof counted as a tree). Village trees here are spruces: standing logs.
      if (b.name.endsWith('_wood') || (b.getProperties?.().axis || 'y') !== 'y') return true
      const side = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([dx, dy, dz]) => bot.blockAt(b.position.offset(dx, dy, dz))?.name || '')
      if (side.some((n) => BUILT.test(n))) return true // a house block right next to it
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1], [0, 2, 0]]) {
        if ((bot.blockAt(b.position.offset(dx, dy, dz))?.name || '').includes('leaves')) return false
      }
      // No leaves next to it: a house corner post, or a tree trunk (Faze: "he still doesn't cut all the
      // wood": spruce trunks have no leaves low down, and once it chopped the top the stump looked like a
      // house post, so it left stumps all round the village). A trunk stands on dirt or grass and has no
      // house blocks (planks, glass, doors, stairs...) beside it anywhere up the column; a post stands on
      // the house's floor or foundation, or has its walls next to it.
      let bottom = b.position
      for (let i = 0; i < 30 && (bot.blockAt(bottom.offset(0, -1, 0))?.name || '') === b.name; i++) bottom = bottom.offset(0, -1, 0)
      // (A standing trunk left hanging in the air, after the bottom was chopped, counts as a trunk too.)
      const under = bot.blockAt(bottom.offset(0, -1, 0))
      const hanging = under?.boundingBox === 'empty' && !(under.name || '').includes('water') && b.getProperties?.().axis === 'y'
      if (!NATURAL_GROUND.test(under?.name || '') && !hanging) return true
      for (let p = bottom; (bot.blockAt(p)?.name || '') === b.name && p.y - bottom.y < 30; p = p.offset(0, 1, 0)) {
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          if (BUILT.test(bot.blockAt(p.offset(dx, 0, dz))?.name || '')) return true
        }
      }
      return false
    }
    return false
  }

  // ---------- inventory helpers ----------
  function count (match) {
    const test = typeof match === 'function' ? match : (name) => name === match
    return bot.inventory.items()
      .filter((item) => test(item.name))
      .reduce((sum, item) => sum + item.count, 0)
  }
  const isLog = (name) => name.endsWith('_log') && !name.startsWith('stripped_')
  const isPlanks = (name) => name.endsWith('_planks')
  const hasAny = (names) => names.some((n) => count(n) > 0)

  function say (text) {
    console.log(`[bot] ${text}`)
    bot.chat(text)
  }

  // ---------- movement ----------
  async function goNear (pos, range = 2) {
    await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, range))
  }

  // Keep roughly the same heading between explore trips so the bot actually travels
  // somewhere new instead of wandering in circles around a treeless spawn.
  // If a trip gets nowhere (a river, the ocean, a cliff), turn 90-180 degrees and try elsewhere.
  let heading = Math.random() * Math.PI * 2
  const turnAround = () => { heading += (Math.random() < 0.5 ? -1 : 1) * (Math.PI / 2 + Math.random() * Math.PI / 2) }

  // Fraction of the straight line from `from` towards `angle` whose surface is water.
  function waterAlong (from, angle, dist) {
    let water = 0
    let known = 0
    for (let d = 4; d <= dist; d += 4) {
      const x = from.x + Math.cos(angle) * d
      const z = from.z + Math.sin(angle) * d
      for (let y = Math.floor(from.y) + 6; y >= Math.floor(from.y) - 8; y--) {
        const block = bot.blockAt(new Vec3(x, y, z))
        if (!block) break // chunk not loaded
        if (block.name === 'air' || block.name === 'cave_air') continue
        known++
        if (block.name === 'water') water++
        break
      }
    }
    return known === 0 ? 0 : water / known
  }

  // far: searching for something far away (a village): 32-block trips keeping roughly the same
  // direction, so it covers new ground.
  let searchFrom = null
  async function explore (far = false) {
    bot.travelling = true
    try { return await exploreInner(far) } finally { bot.travelling = false }
  }
  let noPathHere = 0 // explore trips in a row that went nowhere with "No path"
  async function exploreInner (far) {
    // In the water, walking legs go nowhere ("Only got 0.0 blocks that way"): swim to land instead.
    if (inWater()) { await swimToLand(); return }
    if (far && bot.health > 8) {
      const p = bot.entity.position.clone()
      // Keep heading away from where the search started (it used to drift round in a big circle and
      // search the same ground again).
      if (!searchFrom) searchFrom = p.clone()
      const r = Math.hypot(p.x - searchFrom.x, p.z - searchFrom.z)
      if (r > 48) {
        // A spiral round where the search started, each round ~250 blocks wider (it can spot a village bell
        // ~140 blocks away). Walking straight away it missed a village 420 blocks from its start and only
        // got further from it.
        const out = Math.asin(Math.min(1, 40 / r))
        heading = Math.atan2(p.z - searchFrom.z, p.x - searchFrom.x) + (Math.PI / 2 - out) + (Math.random() - 0.5) * (Math.PI / 12)
      } else {
        heading += (Math.random() - 0.5) * (Math.PI / 6)
      }
      for (let tries = 0; tries < 4 && waterAlong(p, heading, 32) > 0.5; tries++) turnAround()
      let target = p.offset(Math.cos(heading) * 32, 0, Math.sin(heading) * 32)
      for (let tries = 0; tries < 6 && keepAway(target); tries++) {
        heading += Math.PI / 3
        target = p.offset(Math.cos(heading) * 32, 0, Math.sin(heading) * 32)
      }
      console.log(`[bot] Searching further away... (at ${p.floored()}, heading for ${target.floored()})`)
      try {
        await walkToward(target, 32)
      } finally {
        if (bot.entity.position.distanceTo(p) < 6) turnAround()
      }
      return
    }
    heading += (Math.random() - 0.5) * (Math.PI / 3)
    // Badly hurt: short trips, and no jumping down more than 2 blocks (a fall or a lava pool would kill it).
    const careful = bot.health <= 8
    // Short legs plan quickly (long ones left the bot standing still while the path-finder thought).
    const dist = careful ? 16 + Math.random() * 8 : 24 + Math.random() * 16
    const p = bot.entity.position.clone()
    // Living in a village: don't wander more than ~64 blocks from it, turn back towards it.
    const c = village && village.center()
    if (c && Math.hypot(p.x - c.x, p.z - c.z) > 64) heading = Math.atan2(c.z - p.z, c.x - p.x) + (Math.random() - 0.5) * (Math.PI / 3)
    for (let tries = 0; tries < 4 && waterAlong(p, heading, dist) > 0.5; tries++) turnAround()
    let target = p.offset(Math.cos(heading) * dist, 0, Math.sin(heading) * dist)
    for (let tries = 0; tries < 6 && keepAway(target); tries++) {
      heading += Math.PI / 3
      target = p.offset(Math.cos(heading) * dist, 0, Math.sin(heading) * dist)
    }
    console.log(`[bot] Exploring to find resources${careful ? " (carefully, I'm hurt)" : ''}... (at ${p.floored()}, heading for ${target.floored()})`)
    const moves = bot.pathfinder.movements
    const oldDrop = moves.maxDropDown
    let whyNot = null
    if (careful) moves.maxDropDown = 2
    try {
      await bot.pathfinder.goto(new goals.GoalNearXZ(target.x, target.z, 3))
    } catch (err) {
      whyNot = err.message // couldn't reach that spot (checked below)
    } finally {
      moves.maxDropDown = oldDrop
    }
    const moved = bot.entity.position.distanceTo(p)
    if (moved < 1 && /No path/.test(whyNot || '') && ++noPathHere >= 2) {
      noPathHere = 0
      if (await leaveBuilding().catch(() => false)) return
    } else if (moved >= 4) noPathHere = 0
    if (moved < 4) {
      console.log(`[bot] Only got ${moved.toFixed(1)} blocks that way, turning around${whyNot ? ` (${whyNot})` : ''}`)
      turnAround()
    }
  }

  // Long walks go in short legs: each one plans quickly, so the bot doesn't stand still thinking.
  // When a leg takes too long to plan (water, cliffs), the next ones are shorter and a bit to the side.
  // On the surface each leg ends on dry land where it can: it looks straight ahead, then a bit left and
  // right, for a leg end that isn't water (it used to head straight across lakes and swim for ages).
  let legFails = 0
  function wetAt (x, z) {
    const y0 = Math.floor(bot.entity.position.y)
    for (let y = y0 + 16; y >= y0 - 16; y--) {
      const b = bot.blockAt(new Vec3(Math.floor(x), y, Math.floor(z)))
      if (!b) return null // not loaded: don't know
      if (b.name.includes('water')) return true
      if (b.boundingBox === 'block' && !b.name.includes('leaves')) return false
    }
    return null
  }
  async function walkToward (target, maxLeg = 32) {
    bot.travelling = true
    try { return await walkTowardInner(target, maxLeg) } finally { bot.travelling = false }
  }
  // A block right above its head (Faze: "it can't find the path because there's a block on his head, it
  // happened many times"): in a 1x1 hole or under a ledge it can't jump, so every way out fails. Break it
  // (not when it's part of the house).
  async function clearAboveHead () {
    const head = bot.entity.position.offset(0, 2.1, 0).floored()
    const b = bot.blockAt(head)
    if (!b || b.boundingBox !== 'block' || !b.diggable || reserved(head) || isVillageBuilt(b)) return false
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => bot.blockAt(bot.entity.position.offset(dx, 0, dz).floored()))
    const boxedIn = sides.filter((s) => s && s.boundingBox === 'block').length >= 2
    if (!boxedIn && !b.name.includes('leaves')) return false
    console.log(`[bot] ${b.name} above my head is keeping me in, breaking it`)
    await bot.dig(b, true)
    return true
  }
  // Blocks it put down to make a path for a job (see bot.js): once the job is done, it takes the ones it
  // can still get to back (no ugly dirt towers and bridges left all over), and picks them up.
  async function cleanUpScaffold () {
    const list = bot.scaffoldBlocks || []
    bot.scaffoldBlocks = []
    let removed = 0
    for (const p of list.sort((a, b) => b.y - a.y)) { // top ones first
      const b = bot.blockAt(p)
      if (!b || !SHELTER_BLOCKS.concat('cobbled_deepslate', 'netherrack').includes(b.name) || reserved(p)) continue
      const under = bot.entity.position.offset(0, -0.5, 0).floored()
      if (p.equals(under)) continue // it's standing on it
      if (p.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position) > 16) continue
      if (p.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4.3) {
        bot.travelling = true // (no new building just to clean up)
        await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 3), 10000).catch(() => {})
        bot.travelling = false
      }
      if (p.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4.5) continue
      if (p.equals(bot.entity.position.offset(0, -0.5, 0).floored())) continue
      try { await bot.dig(bot.blockAt(p), true); removed++ } catch (err) { /* leave it */ }
    }
    if (removed) {
      console.log(`[bot] Took away ${removed} block${removed > 1 ? 's' : ''} I'd put down to get there`)
      await pickUpNearbyItems().catch(() => {})
    }
    return removed
  }
  async function walkTowardInner (target, maxLeg) {
    const me = bot.entity.position
    const dx = target.x - me.x
    const dz = target.z - me.z
    const dist = Math.hypot(dx, dz)
    if (dist < 3) return
    const leg = Math.min(maxLeg / 2 ** Math.min(legFails, 2), dist)
    const ux = dx / dist
    const uz = dz / dist
    const end = (turn) => ({ x: me.x + (ux * Math.cos(turn) - uz * Math.sin(turn)) * leg, z: me.z + (ux * Math.sin(turn) + uz * Math.cos(turn)) * leg })
    let turn = legFails === 0 ? 0 : (Math.random() - 0.5) * (Math.PI / 2)
    if (!isDark() && !bot.entity.isInWater) {
      const dry = [turn, turn + 0.5, turn - 0.5, turn + 1, turn - 1].find((t) => { const e = end(t); return wetAt(e.x, e.z) === false })
      if (dry !== undefined) turn = dry
    }
    const { x, z } = end(turn)
    try {
      await bot.pathfinder.goto(new goals.GoalNearXZ(x, z, leg >= dist ? 2 : 4))
      legFails = 0
    } catch (err) {
      legFails++
      throw err
    }
  }

  // ---------- lava reflex ----------
  // In lava: drop everything and get out at once (it died with a netherite pickaxe: it ended up in lava
  // and kept trying to mine diamonds while it burned, 4 health every half second).
  const lavaAt = (p) => (bot.blockAt(p)?.name || '').includes('lava')
  const inLava = () => !!bot.entity && (!!bot.entity.isInLava || lavaAt(bot.entity.position.floored()) ||
    lavaAt(bot.entity.position.offset(0, 1, 0).floored()))
  let escapingLava = false
  bot.on('physicsTick', () => {
    if (escapingLava || bot.health <= 0 || !inLava()) return
    escapingLava = true
    escapeLava().catch(() => {}).finally(() => { escapingLava = false })
  })
  async function escapeLava () {
    console.log(`[bot] I'm in lava! Getting out (health ${Math.round(bot.health)})`)
    bot.pathfinder.setGoal(null)
    try { bot.stopDigging() } catch (err) { /* wasn't digging */ }
    const t0 = Date.now()
    try {
      while (Date.now() - t0 < 6000 && bot.health > 0) {
        bot.pathfinder.setGoal(null) // keep the brain's walking out of the way meanwhile
        const f = bot.entity.position.floored()
        // The nearest spot with solid ground and no lava where it would stand (the trail first: it came that way).
        let best = null
        let bestD = Infinity
        const ok = (c) => {
          const floor = bot.blockAt(c.offset(0, -1, 0)), feet = bot.blockAt(c), head = bot.blockAt(c.offset(0, 1, 0))
          return floor && floor.boundingBox === 'block' && !floor.name.includes('lava') &&
            feet && feet.boundingBox === 'empty' && !feet.name.includes('lava') && head && head.boundingBox === 'empty' && !head.name.includes('lava')
        }
        for (const t of trail.slice(-6)) {
          if (t.distanceTo(f) < 6 && ok(t)) { const d = t.distanceTo(f); if (d < bestD) { best = t; bestD = d } }
        }
        if (!best) {
          for (let dx = -4; dx <= 4; dx++) {
            for (let dz = -4; dz <= 4; dz++) {
              for (let dy = -1; dy <= 2; dy++) {
                const c = f.offset(dx, dy, dz)
                const d = Math.hypot(dx, dz) + Math.abs(dy) * 0.5
                if (d < bestD && ok(c)) { best = c; bestD = d }
              }
            }
          }
        }
        if (best) await bot.lookAt(best.offset(0.5, 1.2, 0.5), true)
        bot.setControlState('forward', !!best)
        bot.setControlState('sprint', !!best)
        bot.setControlState('jump', true)
        await sleep(100)
        if (!inLava() && bot.entity.onGround) break
      }
    } finally {
      bot.clearControlStates()
    }
    if (!inLava()) console.log(`[bot] Out of the lava (health ${Math.round(bot.health)})`)
  }

  // Breadcrumbs: where it has walked lately (a point every 3+ blocks, the last ~600). After dying it goes
  // back along this trail, the way it came, instead of straight at the spot (which may be deep in a cave,
  // behind a lake or under a mountain).
  let trail = []
  setInterval(() => {
    if (!bot.entity || bot.health <= 0) return
    const p = bot.entity.position.floored()
    if (trail.length && trail[trail.length - 1].distanceTo(p) < 3) return
    p.sky = openSky(p)
    trail.push(p)
    if (trail.length > 600) trail.shift()
  }, 2000)
  // Called on death: hand over the trail that led here and start a new one.
  function takeTrail (deathPos) {
    const t = trail
    trail = []
    t.push(deathPos.floored())
    t.at = -1 // how far along it the bot has got
    return t
  }

  // One step along a trail towards its end: first to the trail (where joining it plus the rest of the way
  // is shortest), then ~12 blocks further along it each call. Returns true at the end.
  async function followTrail (t) {
    const me = bot.entity.position
    const n = t.length
    const rest = new Array(n).fill(0) // trail length from each point to the end
    for (let i = n - 2; i >= 0; i--) rest[i] = rest[i + 1] + t[i].distanceTo(t[i + 1])
    // Up and down counts 3 times: standing right above the spot doesn't make it close (it stood 60 blocks
    // above its things in a cave and went nowhere for minutes).
    const away = (p) => Math.hypot(p.x - me.x, p.z - me.z) + 3 * Math.abs(p.y - me.y)
    let i = Math.max(t.at, 0)
    let best = Infinity
    for (let j = Math.max(t.at, 0); j < n; j++) {
      const cost = away(t[j]) + rest[j]
      if (cost < best) { best = cost; i = j }
    }
    if (me.distanceTo(t[i]) > 24) { // get to the trail first
      if (Math.hypot(t[i].x - me.x, t[i].z - me.z) > 16) {
        await walkToward(t[i], 32)
      } else {
        // Close on the map but far up or down: let the path-finder dig its way (stairs).
        await bot.pathfinder.goto(new goals.GoalNear(t[i].x, t[i].y, t[i].z, 2), 30000)
      }
      return false
    }
    let k = i
    let run = 0
    while (k < n - 1 && run < 12) { run += t[k].distanceTo(t[k + 1]); k++ }
    try {
      await bot.pathfinder.goto(new goals.GoalNear(t[k].x, t[k].y, t[k].z, 1), 20000)
      t.at = k
    } catch (err) {
      t.at = Math.min(n - 1, k + 2) // can't get to that point: aim a bit further along next time
      throw err
    }
    return k === n - 1
  }

  // Nothing but air (or leaves, glass...) between here and the sky: it's on the surface.
  function openSky (p) {
    const top = bot.game.height + (bot.game.minY || 0)
    for (let y = Math.floor(p.y) + 1; y < top; y++) {
      const b = bot.blockAt(new Vec3(p.x, y, p.z))
      if (!b) return true // past the loaded part
      if (b.boundingBox === 'block' && !/leaves|glass/.test(b.name)) return false
    }
    return true
  }

  // Underground (e.g. morning after a night of tunnelling) with something to do up top, like chopping a
  // tree: get back up. The path-finder gives up on a long climb ("took too long", seen all morning with no
  // pickaxe at y 49), so go back the way it came, along its own trail, to the last place it saw the sky.
  // No such place on the trail: dig a staircase up.
  async function toSurface () {
    if (openSky(bot.entity.position)) return true
    let i = trail.length - 1
    while (i >= 0 && !trail[i].sky) i--
    if (i >= 0 && trail.length - i < 300) {
      const t = trail.slice(i).reverse()
      t.at = -1
      console.log(`[bot] Going back up the way I came (to ${t[t.length - 1]}, ${t.length} trail points)`)
      let fails = 0
      for (let step = 0; step < 40 && fails < 3; step++) {
        try {
          if (await followTrail(t)) break
        } catch (err) { fails++ }
        if (openSky(bot.entity.position)) return true
      }
      if (openSky(bot.entity.position)) return true
    }
    // A way up that's already there (a cave opening, a ravine side, steps of rock): walk it, without
    // digging. (Faze: "there's a way to get up but it chose to mine the block to get up".)
    if (await walkUpToSky()) return true
    // Straight up first; when water or sand is in the way, a short stretch of staircase/tunnel moves it to
    // another column, then straight up again from there.
    noToolHit = false
    for (let round = 0; round < 10 && !dangerClose() && !noToolHit; round++) {
      if (await digStraightUp().catch(() => false)) return true
      if (dangerClose() || noToolHit) break
      if (await digUpToSky(10)) return true
    }
    // No pickaxe it may use: make one first if it has the things for it (Faze: "make a new pickaxe instead
    // of mining stone by hand"), then try again.
    if (noToolHit && !openSky(bot.entity.position) && await makePickaxeNow()) {
      noToolHit = false
      for (let round = 0; round < 10 && !dangerClose() && !noToolHit; round++) {
        if (await digStraightUp().catch(() => false)) return true
        if (dangerClose() || noToolHit) break
        if (await digUpToSky(10)) return true
      }
    }
    // Still no pickaxe and no way up without digging: stuck down here for good otherwise. Dig a
    // staircase up by hand, slowly (the only time it punches rock).
    if (noToolHit && !openSky(bot.entity.position) && !dangerClose()) {
      console.log("[bot] No pickaxe and no way up without digging: digging up by hand (slow)")
      punchOk = true
      try { await digUpToSky(64) } finally { punchOk = false }
    }
    return openSky(bot.entity.position)
  }

  // Faze: badly hurt underground, find a safe way back up to the ground. Walking back through the caves
  // means monsters in the dark and drops it can't survive with so little health, so first choice is its own
  // shaft: break the block over its head, put one under its feet, repeat. Rock on every side, a block under
  // it all the time (nothing can follow it up, it can't fall), and the water/lava/gravel checks of
  // digStraightUp. Water in the way: a short staircase moves it to a dry column. The way it came or a cave
  // opening only when it can't dig (no pickaxe and no blocks).
  async function climbOutSafely () {
    if (openSky(bot.entity.position)) return true
    bot.pathfinder.setGoal(null)
    const blocks = () => bot.inventory.items().filter((i) => SHELTER_BLOCKS.includes(i.name)).reduce((n, i) => n + i.count, 0)
    if (pickaxeUsesLeft() <= 3) await makePickaxeNow()
    const pick = bot.inventory.items().some((i) => i.name.endsWith('_pickaxe') && usesLeft(i) >= 2)
    // A few blocks to start with; every stone block it breaks on the way up gives it the next one.
    if (blocks() < 4) await collect((n) => (pick && (n === 'stone' || n === 'deepslate')) || n === 'dirt', 4, 6).catch(() => {})
    if (blocks() > 0 && pick) {
      console.log(`[bot] Making my own shaft up (health ${Math.round(bot.health)}, ${blocks()} blocks to climb with)`)
      noToolHit = false
      for (let round = 0; round < 10 && !dangerClose() && !noToolHit; round++) {
        if (await digStraightUp().catch(() => false)) return true
        if (openSky(bot.entity.position) || dangerClose()) return openSky(bot.entity.position)
        if (await digUpToSky(10).catch(() => false)) return true
      }
    } else console.log(`[bot] ${pick ? 'Nothing to build a shaft with' : 'No pickaxe to dig a shaft with'}, going back up the way I came`)
    return toSurface()
  }

  // Open-sky spots to stand on within 32 blocks, nearest first.
  function skySpots () {
    const me = bot.entity.position.floored()
    const out = []
    for (let r = 4; r <= 32; r += 4) {
      for (let dx = -r; dx <= r; dx += 4) {
        for (let dz = -r; dz <= r; dz += 4) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
          for (let y = me.y + 40; y > me.y - 4; y--) {
            const ground = bot.blockAt(new Vec3(me.x + dx, y, me.z + dz))
            if (!ground) break
            if (ground.boundingBox !== 'block') continue
            const feet = ground.position.offset(0, 1, 0)
            const fb = bot.blockAt(feet)
            const hb = bot.blockAt(feet.offset(0, 1, 0))
            if (fb && hb && fb.boundingBox === 'empty' && hb.boundingBox === 'empty' && !/water|lava/.test(fb.name) && openSky(feet)) out.push(feet)
            break // the top block of this column decides it
          }
        }
      }
      if (out.length >= 6) break
    }
    return out.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  }
  async function walkUpToSky () {
    const spots = skySpots().slice(0, 3)
    if (spots.length === 0) return false
    const before = bot.pathfinder.movements
    bot.pathfinder.setMovements(noDigMoves())
    try {
      for (const p of spots) {
        try {
          console.log(`[bot] Walking up to the surface the way that's there (to ${p})`)
          await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 1), 30000)
          if (openSky(bot.entity.position)) return true
        } catch (err) { console.log(`[bot] No way up there without digging (${err.message})`) }
      }
    } finally {
      bot.pathfinder.setMovements(before)
    }
    return openSky(bot.entity.position)
  }

  // Dig a staircase up (one forward, one up, each step) until it sees the sky. (Putting blocks under itself
  // and jumping didn't work: the server refused the block every time, as the bot was still in the way.)
  // Faze's trick: break the block over its head, jump and put a block under its feet, again and again
  // until it's out. Quicker than a staircase and only one column to keep dry. Each block it breaks is
  // checked first: no water or lava in it, next to it or on top of it, and no sand or gravel above (it
  // would fall on its head). Stops (returns false) when that way is unsafe or a block won't go down;
  // the staircase (which can go round water) takes over from there.
  // Faze: when climbing out, hold the pickaxe to break, switch to a block to put under the feet, then
  // back to the pickaxe, every step. (The bot's own dig already picks the right tool; this makes sure of
  // it here too, so it never breaks stone by hand while it has a pickaxe.)
  // A new pickaxe from what it carries: stone with 3 cobblestone, else wooden with planks (sticks and a
  // crafting table are made from its wood as needed). False when it hasn't got the things for one.
  async function makePickaxeNow () {
    const wood = count(isLog) * 4 + count(isPlanks)
    const kind = count('cobblestone') >= 3 && (wood >= 2 || count('stick') >= 2) ? 'stone_pickaxe' : wood >= 5 ? 'wooden_pickaxe' : null
    if (!kind) return false
    console.log(`[bot] My pickaxe is worn out, making a new ${kind.replace('_', ' ')} first`)
    try {
      await ensureSticks(2)
      if (kind === 'wooden_pickaxe') await ensurePlanks(3)
      await craft(kind)
    } catch (err) { console.log(`[bot] Couldn't make one: ${err.message}`); return false }
    return pickaxeUsesLeft() > 3
  }
  let punchOk = false // (toSurface's last resort: no pickaxe at all, dig out by hand)
  let noToolHit = false // a climb stopped because nothing it carries can break the rock
  const withLimit = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error('took too long') })])
  // Faze: "why it using hand???" Its pickaxe was nearly worn out (it puts tools away at 3 uses left so they
  // never break) and the new one it crafted never arrived (the 26.1 inventory bug), so it punched the rock
  // with a bare hand: very slow, and stone broken by hand drops nothing. Climbing out it now uses a worn
  // pickaxe down to its very last use rather than a bare hand. Returns false when it has nothing that can
  // break this block (then the climb doesn't punch rock: it goes another way).
  async function holdToolFor (block) {
    let tool = block && bot.pathfinder.bestHarvestTool ? bot.pathfinder.bestHarvestTool(block) : null
    if (!tool && block?.harvestTools) {
      tool = bot.inventory.items().filter((i) => block.harvestTools[i.type] && usesLeft(i) >= 2)
        .sort((a, b) => usesLeft(b) - usesLeft(a))[0] || null
      if (!tool && punchOk) return true // last resort, see toSurface
      if (!tool) noToolHit = true
      if (process.env.BOT_DEBUG && !tool) console.log(`[debug] no tool for ${block.name}: ${bot.inventory.items().map((i) => `${i.name}#${i.type} used ${i.durabilityUsed} max ${i.maxDurability} harvests ${!!block.harvestTools[i.type]}`).join('; ')} | tools ${JSON.stringify(block.harvestTools)}`)
      if (!tool) return false
    }
    if (tool && bot.heldItem?.type !== tool.type) await withLimit(bot.equip(tool, 'hand'), 3000).catch(() => {})
    return true
  }

  const climbBlocks = () => bot.inventory.items().filter((i) => SHELTER_BLOCKS.includes(i.name)).reduce((n, i) => n + i.count, 0)
  async function digStraightUp (maxLevels = 120) {
    if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name))) return false
    console.log('[bot] Digging straight up and putting blocks under me to get to the surface')
    bot.pathfinder.setGoal(null)
    const until = Date.now() + 300000
    const wet = (b) => b && /water|lava/.test(b.name)
    const falls = (b) => b && /sand|gravel|powder/.test(b.name) && !b.name.includes('stone')
    for (let n = 0; n < maxLevels && Date.now() < until; n++) {
      if (openSky(bot.entity.position)) return true
      if (dangerClose()) return false // a monster that can get at it: deal with that first
      for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(50)
      const feet = bot.entity.position.floored()
      const top = feet.offset(0, 2, 0)
      const roof = bot.blockAt(top)
      const around = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].map(([x, y, z]) => bot.blockAt(top.offset(x, y, z)))
      if (!roof || wet(roof) || around.some(wet)) { console.log(`[bot] Water or lava above me at y ${top.y}, going round it instead`); return false }
      if (falls(bot.blockAt(top.offset(0, 1, 0))) || falls(roof)) { console.log(`[bot] Sand or gravel above me at y ${top.y}, going round it instead`); return false }
      if (roof.boundingBox === 'block') {
        if (!roof.diggable) return false
        const had = climbBlocks()
        if (!await holdToolFor(roof)) { console.log(`[bot] Nothing that can break ${roof.name} (no pickaxe left), not punching it`); return false }
        await withLimit(bot.dig(roof, true), 10000).catch(() => { bot.stopDigging() })
        if (bot.blockAt(top)?.boundingBox === 'block') return false
        // Let the broken block fall into its bag before jumping (it ran out of blocks after 10 levels: the
        // stone it broke never got picked up, so it wasn't really "one in, one out").
        for (let t = 0; t < 15 && climbBlocks() <= had; t++) await sleep(100)
      }
      if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name))) { console.log('[bot] Out of blocks to climb with'); return false }
      try {
        await pillarUp(1)
      } catch (err) {
        console.log(`[bot] Couldn't put a block under me (${err.message}), trying stairs instead`)
        return false
      }
    }
    return openSky(bot.entity.position)
  }

  // Which way (and how far) to the nearest column with dry rock for 6 blocks above head height.
  function dryDirection (dirs) {
    const f = bot.entity.position.floored()
    const wetOrLoose = (b) => !b || /water|lava/.test(b.name) || (/sand|gravel/.test(b.name) && !b.name.includes('stone'))
    let best = null
    dirs.forEach(([dx, dz], d) => {
      for (let k = 1; k <= 16 && (!best || k < best.k); k++) {
        const c = f.offset(dx * k, 0, dz * k)
        if (wetOrLoose(bot.blockAt(c)) || wetOrLoose(bot.blockAt(c.offset(0, 1, 0)))) return // can't tunnel through that
        let ok = true
        for (let y = 2; y <= 7 && ok; y++) {
          for (const [x, z] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
            if (wetOrLoose(bot.blockAt(c.offset(x, y, z)))) { ok = false; break }
          }
        }
        if (ok) { best = { d, k }; return }
      }
    })
    return best
  }

  async function digUpToSky (maxSteps = 64) {
    console.log('[bot] Digging a staircase up to the surface')
    bot.pathfinder.setGoal(null)
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]]
    let d = Math.floor(Math.random() * 4)
    let blocked = 0
    let flat = 0 // steps left to tunnel sideways (water above everywhere: go along under it a bit first)
    let sideways = 3
    const bad = (b) => b && /water|lava|sand|gravel/.test(b.name)
    const until = Date.now() + 300000 // never more than 5 minutes
    const timed = (p, ms) => Promise.race([p, sleep(ms).then(() => { throw new Error('took too long') })])
    for (let n = 0; n < maxSteps && Date.now() < until && !dangerClose(); n++) {
      if (openSky(bot.entity.position)) return true
      if (blocked >= 4) {
        if (sideways-- <= 0) break
        // Head for the nearest spot (up to 16 blocks along) with no water over it, not a random way.
        const dry = dryDirection(dirs)
        flat = dry ? dry.k + 1 : 4
        d = dry ? dry.d : Math.floor(Math.random() * 4)
        console.log(`[bot] Water or loose blocks above me on every side, tunnelling ${flat} blocks sideways first`)
        blocked = 0
      }
      const f = bot.entity.position.floored()
      const [dx, dz] = dirs[d]
      const up = flat === 0
      const step = up ? f.offset(dx, 0, dz) : f.offset(dx, -1, dz) // (the block it will stand on)
      const cells = up ? [f.offset(0, 2, 0), step.offset(0, 1, 0), step.offset(0, 2, 0)] : [step.offset(0, 1, 0), step.offset(0, 2, 0)]
      // Every block next to the ones it digs (sides and above, not just straight ahead): water there would
      // pour into the staircase (it dug into an underground lake twice and drowned). Sand/gravel only above.
      const mine = new Set(cells.concat([f, f.offset(0, 1, 0)]).map((p) => `${p.x},${p.y},${p.z}`))
      const look = []
      for (const c of cells) {
        for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
          const np = c.offset(x, y, z)
          if (!mine.has(`${np.x},${np.y},${np.z}`)) look.push([np, y === 1])
        }
      }
      const wet = (b) => b && /water|lava/.test(b.name)
      const falls = (b) => b && /sand|gravel|powder/.test(b.name) && !b.name.includes('stone')
      if (look.some(([p, above]) => { const b = bot.blockAt(p); return wet(b) || (above && falls(b)) }) || cells.some((p) => bad(bot.blockAt(p))) ||
        cells.some((p) => { const b = bot.blockAt(p); return !b || (b.boundingBox === 'block' && !b.diggable) })) {
        d = (d + 1) % 4 // water, lava, sand or bedrock that way: try another side
        blocked++
        continue
      }
      // A floor to step onto.
      let floor = bot.blockAt(step)
      if (!floor || floor.boundingBox !== 'block') {
        const item = bot.inventory.items().find((it) => SHELTER_BLOCKS.includes(it.name))
        const under = bot.blockAt(step.offset(0, -1, 0))
        // Something to put the floor block against: the block below the gap, or (going sideways off a pillar
        // of its own blocks) the side of the block it stands on.
        const beside = bot.blockAt(f.offset(0, -1, 0))
        const ref = under && under.boundingBox === 'block' ? [under, new Vec3(0, 1, 0)]
          : !up && beside && beside.boundingBox === 'block' ? [beside, new Vec3(dx, 0, dz)] : null
        if (!item || !ref) { d = (d + 1) % 4; blocked++; continue }
        try {
          await bot.equip(item, 'hand')
          await timed(bot.placeBlock(ref[0], ref[1]), 5000)
        } catch (err) { d = (d + 1) % 4; blocked++; continue }
        floor = bot.blockAt(step)
      }
      for (const p of cells) {
        const b = bot.blockAt(p)
        if (b && b.boundingBox === 'block') {
          if (!await holdToolFor(b)) { console.log(`[bot] Nothing that can break ${b.name} (no pickaxe left), not punching it`); return false }
          await timed(bot.dig(b, true), 10000).catch(() => { bot.stopDigging() })
        }
      }
      // In the middle of the step, not just over its edge: at the edge its head is still under the old,
      // undug ceiling and the next jump up hits it (it got stuck that way in the test).
      // Going up: on the step. Going sideways: in the middle of the new block, not just over its edge (at the
      // edge its head was still under the old ceiling and the next climb kept hitting it).
      const there = () => up
        ? bot.entity.position.floored().x === step.x && bot.entity.position.floored().z === step.z && bot.entity.position.y >= f.y + 0.9
        : Math.hypot(bot.entity.position.x - step.x - 0.5, bot.entity.position.z - step.z - 0.5) < 0.3
      const t0 = Date.now()
      try {
        while (Date.now() - t0 < 3000 && !there()) {
          await timed(bot.lookAt(step.offset(0.5, 1.6, 0.5), true), 500).catch(() => {})
          // Climbing: jump straight up first and only move on once its feet are above the step (moving while
          // still rising, its head caught the block over the step and it hung there mid-jump).
          const high = bot.entity.position.y >= f.y + 1.0
          bot.setControlState('jump', up && !high)
          bot.setControlState('forward', !up || high)
          await sleep(50)
          if (!up) { bot.setControlState('forward', false); await sleep(10) } // short steps: stop in the middle
        }
      } finally {
        bot.clearControlStates()
      }
      // Then into the middle of the block (from the edge its head would still be under the last ceiling).
      if (there()) {
        const mid = step.offset(0.5, 0, 0.5)
        for (let t = 0; t < 30 && Math.hypot(bot.entity.position.x - mid.x, bot.entity.position.z - mid.z) > 0.25; t++) {
          await timed(bot.lookAt(new Vec3(mid.x, bot.entity.position.y + 1.6, mid.z), true), 500).catch(() => {})
          bot.setControlState('forward', true)
          await sleep(40)
          bot.clearControlStates()
          await sleep(20)
        }
      }
      if (process.env.BOT_DEBUG) console.log(`[debug] staircase ${up ? 'up' : 'sideways'} to ${step}: ${there() ? 'ok' : 'did not get there'} (at ${bot.entity.position}, ground ${bot.entity.onGround}) ` +
        [f.offset(0, 2, 0), step, step.offset(0, 1, 0), step.offset(0, 2, 0), step.offset(0, 3, 0)].map((p) => bot.blockAt(p)?.name).join(' '))
      if (there()) { blocked = 0; if (!up) flat-- } else blocked++
    }
    if (process.env.BOT_DEBUG) console.log(`[debug] staircase stopped: sky ${openSky(bot.entity.position)}, time left ${Math.round((until - Date.now()) / 1000)} s, blocked ${blocked}, sideways left ${sideways}`)
    return openSky(bot.entity.position)
  }

  // ---------- mining ore ----------
  // Ore is mostly underground (iron around y 16, coal anywhere in stone). Mine any it can find within
  // 32 blocks; otherwise dig down in steps of 12 blocks to `deepY` (the path-finder digs the way and
  // won't dig next to lava or water), then tunnel sideways looking for more.
  const IRON_ORES = ['iron_ore', 'deepslate_iron_ore']
  const COAL_ORES = ['coal_ore', 'deepslate_coal_ore']
  let tunnelHeading = Math.random() * Math.PI * 2
  async function mineOre (ores, label, deepY) {
    const got = await collect((n) => ores.includes(n), 3, 32)
    if (got > 0) return got
    const p = bot.entity.position
    // A cave nearby is the easy way down: ore shows on its walls. Go into it first.
    if (await enterCave(label)) return 0
    if (p.y > deepY + 4) {
      const target = Math.max(deepY, Math.floor(p.y) - 12)
      console.log(`[bot] No ${label} in sight, digging down to y ${target}`)
      await bot.pathfinder.goto(new goals.GoalY(target), 30000).catch(() => {})
      if (bot.entity.position.y < p.y - 2) return 0
      tunnelHeading += Math.PI / 2 // couldn't get down here: move along a bit
    }
    tunnelHeading += (Math.random() - 0.5) * (Math.PI / 4)
    const to = p.offset(Math.cos(tunnelHeading) * 16, 0, Math.sin(tunnelHeading) * 16)
    console.log(`[bot] No ${label} in sight, tunnelling towards ${to.floored()}`)
    const before = bot.entity.position.clone()
    await walkToward(to, 16).catch(() => {})
    if (bot.entity.position.distanceTo(before) < 3) tunnelHeading += Math.PI / 2
    return 0
  }
  // Caves: open underground air (the game marks it "cave_air") at least 6 blocks below the bot.
  // Each cave spot is visited once; returns true if it walked into one.
  const cavesVisited = []
  let lastCaveLook = 0
  async function enterCave (label) {
    if (Date.now() - lastCaveLook < 20000) return false // the search is slow-ish: not every round
    lastCaveLook = Date.now()
    const me = bot.entity.position
    const caveAir = reg().blocksByName.cave_air?.id
    if (caveAir === undefined) return false
    const spots = bot.findBlocks({ matching: caveAir, maxDistance: 40, count: 60 })
      .filter((p) => p.y < me.y - 6 && !cavesVisited.some((v) => v.distanceTo(p) < 16))
      .filter((p) => (bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block'))
      .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
    const cave = spots[0]
    if (!cave) return false
    cavesVisited.push(cave)
    console.log(`[bot] Found a cave at ${cave}, going in to look for ${label}`)
    const before = bot.entity.position.clone()
    await bot.pathfinder.goto(new goals.GoalNear(cave.x, cave.y, cave.z, 2), 40000).catch(() => {})
    return bot.entity.position.distanceTo(before) > 4
  }

  async function mineIron () {
    const got = await mineOre(IRON_ORES, 'iron', 16)
    // Coal for the furnace on the way, when it's right there.
    if (got === 0 && count('coal') < 16) await collect((n) => COAL_ORES.includes(n), 2, 12).catch(() => {})
    return got
  }
  const mineCoal = () => mineOre(COAL_ORES, 'coal', 48)

  // ---------- armour ----------
  const ARMOR_SLOTS = { _helmet: ['head', 5], _chestplate: ['torso', 6], _leggings: ['legs', 7], _boots: ['feet', 8], shield: ['off-hand', 45] }
  const ARMOR_RANK = ['leather', 'golden', 'chainmail', 'iron', 'diamond', 'netherite']
  // How many armour pieces of iron or better it's wearing.
  const ironArmorWorn = () => [5, 6, 7, 8].filter((s) => wornIn(s) && armorRank(wornIn(s).name) >= 3).length
  const armorSlot = (name) => Object.entries(ARMOR_SLOTS).find(([end]) => name.endsWith(end))?.[1]
  const armorRank = (name) => ARMOR_RANK.indexOf(name.split('_')[0])
  const wornIn = (slot) => bot.inventory.slots[slot]
  // Armour in its bag that is better than what it's wearing in that slot.
  function armorToWear () {
    return bot.inventory.items().filter((i) => {
      const s = armorSlot(i.name)
      if (!s) return false
      const worn = wornIn(s[1])
      if (!worn) return true
      if (i.name === 'shield') return worn.name !== 'shield' || (!goodCondition(worn) && goodCondition(i))
      return armorRank(i.name) > armorRank(worn.name) ||
        (armorRank(i.name) === armorRank(worn.name) && !goodCondition(worn) && goodCondition(i))
    })
  }
  async function wearArmor () {
    for (const item of armorToWear()) {
      await bot.equip(item, armorSlot(item.name)[0])
      console.log(`[bot] Put on ${item.name.replace(/_/g, ' ')}`)
    }
  }
  // Still more than 10% left before it breaks?
  function goodCondition (item) {
    const max = item.maxDurability || reg().itemsByName[item.name]?.maxDurability
    if (!max) return true
    return (max - (item.durabilityUsed || 0)) / max > 0.1
  }
  // Has it got this item (in good condition), in its bag or on it? A nearly broken one doesn't count,
  // so it makes a new one before the old one breaks.
  const hasGear = (name) => bot.inventory.items().some((i) => i.name === name && goodCondition(i)) ||
    [5, 6, 7, 8, 45].some((s) => wornIn(s)?.name === name && goodCondition(wornIn(s)))

  // ---------- gathering ----------
  // Collect up to `amount` blocks whose name passes `test`. Returns how many it found.
  // Wood: it picks the nearest tree and chops the whole tree. Stone and the rest: the nearest
  // blocks it can actually see (with an open side), close to its own height first.
  // Water on any side of a block (or the block in water): mining it means swimming, running low on air and
  // letting the water in, and the bot kept getting stuck there. Leave those for blocks on dry ground.
  function touchesWater (pos) {
    for (const [x, y, z] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
      const n = bot.blockAt(pos.offset(x, y, z))?.name || ''
      if (n === 'water' || n.includes('seagrass') || n.includes('kelp') || n === 'bubble_column') return true
    }
    return false
  }
  // Water anywhere around a block it would stand next to while mining (it mined iron at the bottom of a
  // flooded hole, floating in the water: digging there is 5 times slower, and it lost its air). Checks a
  // 5x4x5 box around the block, so the spot it would stand on is dry too.
  function waterNearby (pos) {
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = -1; y <= 2; y++) {
      const n = bot.blockAt(pos.offset(x, y, z))?.name || ''
      if (n === 'water' || n.includes('seagrass') || n.includes('kelp') || n === 'bubble_column') return true
    }
    return false
  }
  // Lava next to a block (or above it): mining it lets the lava run onto the bot.
  function touchesLava (pos) {
    for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, 2, 0], [0, -1, 0]]) {
      if ((bot.blockAt(pos.offset(x, y, z))?.name || '').includes('lava')) return true
    }
    return false
  }
  // Something it carries makes this block drop (a pickaxe that isn't worn out, for stone and ore).
  const canHarvestNow = (b) => !b.harvestTools ||
    bot.inventory.items().some((i) => b.harvestTools[i.type] && usesLeft(i) > 3)
  async function collect (test, amount = 1, maxDistance = 48, where = null) {
    const me = bot.entity.position
    // Stone or ore it can't harvest (no usable pickaxe) drops nothing however long it digs: don't try.
    // (With no pickaxe it went to "mine stone", dug by hand for nothing and ran out of memory.)
    const sample = bot.findBlock({ matching: (block) => block && test(block.name), maxDistance })
    if (sample && !canHarvestNow(sample)) throw new Error(`I have no tool that can mine ${sample.name}`)
    // Floating in water it digs 5 times slower: get out first.
    if (inWater()) {
      await swimToLand().catch(() => {})
      if (inWater()) throw new Error("I'm in the water, getting out before I mine")
    }
    let candidates = bot.findBlocks({
      matching: (block) => block && test(block.name),
      maxDistance,
      count: Math.max(amount * 20, 64)
    })
      .map((p) => bot.blockAt(p))
      // Never gather from the house itself (its log corners and cobblestone used to look like the nearest wood and stone).
      .filter((b) => b && !reserved(b.position) && !isVillageBuilt(b) && !cantReachBlock(b.position) && !(bot.fallEdge && bot.fallEdge(b.position)) && safeToMine(b) && !touchesWater(b.position) && !touchesLava(b.position))
      .filter((b) => !where || where(b))
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me)) // findBlocks isn't strictly nearest-first
      // Stone and ore with water close by: leave them while there are dry ones (logs often stand by water: keep those).
    const dry = candidates.filter((b) => isLog(b.name) || !waterNearby(b.position))
    if (dry.length > 0) candidates = dry

    let blocks
    let highLogs = []
    if (candidates.length > 0 && isLog(candidates[0].name)) {
      // A trunk left hanging in the air (its bottom chopped, Faze: "he still doesn't cut all the wood"): it
      // can't be reached from the ground, so it used to stay there for ever. Go and build up under it.
      const hanging = candidates.find((b) => hangingTrunk(b.position))
      const reachable = candidates.find((b) => logReachable(b.position))
      const first = hanging && bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name)) &&
        (!reachable || hanging.position.distanceTo(me) < reachable.position.distanceTo(me)) ? hanging : reachable
      if (!first) return 0
      const tree = treeLogs(first)
      blocks = tree.filter((b) => logReachable(b.position))
      highLogs = tree.filter((b) => !logReachable(b.position))
      if (blocks.length === 0 && highLogs.length) {
        console.log(`[bot] A ${first.name.replace('_log', '')} trunk is left hanging in the air (${highLogs.length} logs), building up to it`)
        const got = await climbForLogs(highLogs.map((b) => b.position)).catch((err) => {
          console.log(`[bot] Couldn't build up to it: ${err.message}`)
          for (const b of highLogs) unreachable.set(key(b.position), Date.now())
          return 0
        })
        return got
      }
      if (highLogs.length) console.log(`[bot] Chopping a ${first.name.replace('_log', '')} tree: ${blocks.length} logs, ${highLogs.length} too high to reach (I'll build up to them)`)
    } else {
      const exposed = candidates.filter((b) => hasOpenSide(b.position))
      const level = exposed.filter((b) => Math.abs(b.position.y - me.y) <= 6)
      const pool = level.length > 0 ? level : exposed.length > 0 ? exposed : candidates
      if (pool.length === 0) return 0
      // The nearest one, then its neighbours (same patch), so it doesn't zig-zag around.
      const first = pool[0]
      blocks = pool.sort((a, b) => a.position.distanceTo(first.position) - b.position.distanceTo(first.position)).slice(0, amount)
    }
    if (blocks.length === 0) return 0
    // Ended up in water on the way (the path went through it, or water ran in once it dug): stop after 3 s
    // there, and leave these blocks alone for a while instead of mining them floating.
    let wetSince = 0
    let wet = false
    const wetWatch = setInterval(() => {
      if (!inWater()) { wetSince = 0; return }
      if (!wetSince) { wetSince = Date.now(); return }
      if (Date.now() - wetSince > 3000 && !wet) {
        wet = true
        if (bot.collectBlock.cancelTask) bot.collectBlock.cancelTask().catch(() => {})
        bot.stopDigging()
      }
    }, 250)
    // Wood: no "plan again, placing blocks" retry on the way to a tree (Faze: "it tries to place a block up
    // but it can't because it didn't jump": the path-finder's block placing doesn't jump first, so it got
    // stuck at the same tree over and over). A tree it can't walk to is left for 5 minutes and it takes
    // another one; logs too high are reached with its own jump-and-place climb (climbForLogs).
    const wood = isLog(blocks[0].name)
    if (wood) bot.noBuilderRetry = true
    try {
      if (wood) {
        // One log at a time, lowest first. Given the whole tree at once, a single log it couldn't find a way
        // to (e.g. hidden in acacia leaves) failed the whole tree: "Took too long to decide path", 0 logs,
        // on most trees in the new world. Now it skips just that log and still gets the rest.
        let got = 0
        let lastErr = null
        for (const b of blocks.slice().sort((a, c) => a.position.y - c.position.y)) {
          if (wet) break
          const now = bot.blockAt(b.position)
          if (!now || now.name !== b.name) continue // already fell / chopped
          try {
            await bot.collectBlock.collect(now, { ignoreNoPath: true })
            got++
          } catch (err) {
            lastErr = err
            unreachable.set(key(b.position), Date.now())
            if (!/too? long|no path|path|goal/i.test(err.message)) throw err
          }
        }
        if (got === 0 && lastErr) throw lastErr
      } else {
        await bot.collectBlock.collect(blocks, { ignoreNoPath: true })
      }
    } catch (err) {
      if (wood) { for (const b of blocks) unreachable.set(key(b.position), Date.now()); console.log(`[bot] Can't get to that tree (${err.message}), I'll try another one`); if (process.env.BOT_DEBUG) console.log(`[debug] tree at ${blocks[0].position} from ${bot.entity.position.floored()} (${blocks.length} logs: ${blocks.map((b) => b.position.y).join(',')})`) }
      if (wet) {
        for (const b of blocks) unreachable.set(key(b.position), Date.now())
        throw new Error(`I ended up in the water going for ${blocks[0].name}, leaving it for now`)
      }
      // Couldn't plan a way there: leave these blocks alone for 5 minutes and pick others next time.
      if (/too? long|no path|path/i.test(err.message)) for (const b of blocks) unreachable.set(key(b.position), Date.now())
      throw err
    } finally {
      clearInterval(wetWatch)
      bot.noBuilderRetry = false
    }
    if (wet) {
      for (const b of blocks) unreachable.set(key(b.position), Date.now())
      throw new Error(`I ended up in the water going for ${blocks[0].name}, leaving it for now`)
    }
    if (highLogs.length) {
      const more = await climbForLogs(highLogs.map((b) => b.position)).catch((err) => {
        console.log(`[bot] Couldn't build up to the high logs: ${err.message}`)
        return 0
      })
      return blocks.length + more
    }
    return blocks.length
  }

  // Logs too high to reach from the ground (Faze: "build a block up if it can't reach the wood"). It builds a
  // little two-column staircase up the trunk: stand on the trunk column, raise the column next to it by
  // placing dirt/stone on top (never under its own feet: the server refuses jump-and-place here), step
  // across and up, and so on, chopping the trunk logs that are in the way as it goes. Then it chops what
  // it can reach up there, and digs its way back down the column it stands on (picking the blocks up).
  async function climbForLogs (positions) {
    const stillLog = (p) => isLog(bot.blockAt(p)?.name || '')
    const left = () => positions.filter(stillLog)
    if (left().length === 0) return 0
    const trunk = positions.reduce((a, b) => (b.y < a.y ? b : a)) // the lowest high log: its column
    const blockItem = () => bot.inventory.items().find((i) => SHELTER_BLOCKS.includes(i.name))
    if (!blockItem()) throw new Error('no dirt or stone to build with')
    // Ground level of the trunk column: the first solid non-log block under it.
    let g = trunk.y
    while (g > trunk.y - 12 && (isLog(bot.blockAt(new Vec3(trunk.x, g - 1, trunk.z))?.name || '') ||
      bot.blockAt(new Vec3(trunk.x, g - 1, trunk.z))?.boundingBox !== 'block')) g--
    {
      const T = { x: trunk.x, z: trunk.z }
      const at = (col, y) => new Vec3(col.x, y, col.z)
      const solid = (p) => bot.blockAt(p)?.boundingBox === 'block'
      const reachTop = () => bot.entity.position.y + 1.62 + 4
      const stepOnto = async (col, feetY) => {
        let timer
        try {
          await Promise.race([
            bot.pathfinder.goto(new goals.GoalBlock(col.x, feetY, col.z)),
            new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error("couldn't step up")), 6000) })
          ])
        } catch (err) { bot.pathfinder.setGoal(null) } finally { clearTimeout(timer) }
        return Math.abs(bot.entity.position.y - feetY) < 0.6 && Math.floor(bot.entity.position.x) === col.x && Math.floor(bot.entity.position.z) === col.z
      }
      climbingTree = true
      try {
        // The trunk's lower logs are already chopped (it left the top hanging in the air: Faze "he still doesn't
        // cut all the wood"): stand where the trunk was and build straight up under its feet (Faze's trick) until
        // the logs are in reach, chop them, then dig back down.
        if (process.env.BOT_DEBUG) console.log(`[debug] trunk ${trunk} ground ${g}: ${[g - 1, g, g + 1].map((y) => bot.blockAt(at(T, y))?.name).join(', ')}`)
        if (!solid(at(T, g)) && !solid(at(T, g + 1)) && solid(at(T, g - 1)) && await stepOnto(T, g)) {
          let rose = 0
          while (rose < 8 && left().some((p) => p.y + 0.5 > reachTop()) && blockItem() && !solid(at(T, Math.floor(bot.entity.position.y) + 2))) {
            try { await pillarUp(1); rose++ } catch (err) { break }
          }
          let chopped = 0
          for (const p of left().sort((a, b) => a.y - b.y)) {
            if (p.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4.5) continue
            try { await bot.dig(bot.blockAt(p), true); chopped++ } catch (err) { /* leave it */ }
          }
          for (let i = 0; i < rose + 2 && Math.floor(bot.entity.position.y) > g; i++) {
            const below = bot.blockAt(bot.entity.position.offset(0, -0.5, 0).floored())
            if (!below || !SHELTER_BLOCKS.includes(below.name)) break
            await bot.dig(below, true).catch(() => {})
            for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(50)
            await sleep(150)
          }
          console.log(`[bot] Built straight up where the trunk was and chopped ${chopped} high log${chopped === 1 ? '' : 's'}`)
          await sleep(800) // (let them land)
          await pickUpNearbyItems().catch(() => {}) // the logs drop round the tree, not into its bag
          if (left().length === 0) return chopped
        }
      } finally { climbingTree = false }
    }
    // A side cell to build the second column on: solid ground under it, room to stand.
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => new Vec3(trunk.x + dx, g, trunk.z + dz))
      .filter((c) => bot.blockAt(c.offset(0, -1, 0))?.boundingBox === 'block' && passable(bot.blockAt(c)) && passable(bot.blockAt(c.offset(0, 1, 0))) && !reserved(c))
      .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))
    if (sides.length === 0) throw new Error('no room next to the trunk')
    const side = sides[0]
    const T = { x: trunk.x, z: trunk.z }
    const S = { x: side.x, z: side.z }
    const at = (col, y) => new Vec3(col.x, y, col.z)
    const solid = (p) => bot.blockAt(p)?.boundingBox === 'block'
    const clearCell = async (p) => {
      const b = bot.blockAt(p)
      if (b && b.boundingBox === 'block' && b.diggable && !reserved(p)) await bot.dig(b, true)
    }
    const fill = async (p) => {
      const b = bot.blockAt(p)
      if (b && b.boundingBox === 'block' && !b.name.includes('leaves')) return
      if (b && b.name.includes('leaves')) await bot.dig(b, true)
      const item = blockItem()
      if (!item) throw new Error('ran out of blocks to build with')
      const ref = bot.blockAt(p.offset(0, -1, 0))
      if (!ref || ref.boundingBox !== 'block') throw new Error(`nothing to build on at ${p}`)
      await bot.equip(item, 'hand')
      await bot.placeBlock(ref, new Vec3(0, 1, 0))
    }
    const stepOnto = async (col, feetY) => {
      const target = new goals.GoalBlock(col.x, feetY, col.z)
      let timer
      try {
        await Promise.race([
          bot.pathfinder.goto(target),
          new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('couldn\'t step up')), 6000) })
        ])
      } catch (err) { bot.pathfinder.setGoal(null) } finally { clearTimeout(timer) }
      return Math.abs(bot.entity.position.y - feetY) < 0.6 && Math.floor(bot.entity.position.x) === col.x && Math.floor(bot.entity.position.z) === col.z
    }
    const reachTop = () => bot.entity.position.y + 1.62 + 4
    console.log(`[bot] Building up to the high logs at ${trunk.x}, ${trunk.z}`)
    climbingTree = true
    try {
    // Start: stand on the side cell at ground level, then go up onto the trunk column.
    if (!await stepOnto(S, g)) throw new Error('couldn\'t get next to the trunk')
    let on = S
    let feet = g
    let steps = 0
    while (steps < 10 && left().some((p) => p.y + 0.5 > reachTop())) {
      const next = on === S ? T : S
      // Raise the other column so its top is at our feet level, then clear room above it, then step over.
      for (let y = g; y <= feet; y++) if (!solid(at(next, y))) await fill(at(next, y))
      await clearCell(at(next, feet + 1))
      await clearCell(at(next, feet + 2))
      if (!await stepOnto(next, feet + 1)) throw new Error('couldn\'t step up onto my blocks')
      on = next
      feet++
      steps++
    }
    // Chop everything left that it can reach from up here.
    let chopped = 0
    for (const p of left().sort((a, b) => a.y - b.y)) {
      if (p.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4.5) continue
      try { await bot.dig(bot.blockAt(p), true); chopped++ } catch (err) { /* leave it */ }
    }
    // Down again: dig out the block under its feet one at a time (falls 1 block each, no damage).
    for (let i = 0; i < 16 && Math.floor(bot.entity.position.y) > g; i++) {
      const below = bot.blockAt(bot.entity.position.offset(0, -0.5, 0).floored())
      if (!below || below.boundingBox !== 'block' || !below.diggable) break
      await bot.dig(below, true).catch(() => {})
      for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(50)
      await sleep(150)
    }
    // And the other column it built, as far as it can reach from the ground.
    const other = on === S ? T : S
    for (let y = feet; y >= g; y--) {
      const b = bot.blockAt(at(other, y))
      if (b && SHELTER_BLOCKS.includes(b.name) && b.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.62, 0)) <= 4.5) await bot.dig(b, true).catch(() => {})
    }
    console.log(`[bot] Built up and chopped ${chopped} high log${chopped === 1 ? '' : 's'}`)
    return chopped
    } finally {
      climbingTree = false
    }
  }
  let climbingTree = false // (the block-in-the-way reflex leaves its steps alone meanwhile)
  const unreachable = new Map() // "x,y,z" -> when it failed
  const key = (p) => `${p.x},${p.y},${p.z}`
  function cantReachBlock (pos) {
    const t = unreachable.get(key(pos))
    if (t === undefined) return false
    if (Date.now() - t < 5 * 60000) return true
    unreachable.delete(key(pos))
    return false
  }

  // All logs of one tree: logs of the same kind connected to `start` (also diagonally), bottom-up.
  function treeLogs (start) {
    const seen = new Set()
    const out = []
    const queue = [start.position]
    while (queue.length > 0 && out.length < 40) {
      const p = queue.shift()
      const k = `${p.x},${p.y},${p.z}`
      if (seen.has(k)) continue
      seen.add(k)
      const b = bot.blockAt(p)
      // (Never into a village roof or wall the tree touches: it followed the logs from a tree into a roof.)
      if (!b || b.name !== start.name || p.distanceTo(start.position) > 8 || reserved(p) || isVillageBuilt(b)) continue
      out.push(b)
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        if (dx || dy || dz) queue.push(p.offset(dx, dy, dz))
      }
    }
    return out.sort((a, b) => a.position.y - b.position.y)
  }

  // Only blocks the path-finder itself would break: not beside water or lava (that floods the hole and
  // leaves the bot swimming), not under sand or gravel (it falls on the bot), not glass, doors or the
  // house (adapted from Mindcraft's collectBlock, which uses movements.safeToBreak, MIT licence).
  // Sand mostly lies by water, so for sand only water on top counts.
  const waterAbove = (pos) => (bot.blockAt(pos.offset(0, 1, 0))?.name || '').includes('water')
  function safeToMine (b) {
    if (b.name.includes('sand') && !b.name.includes('stone')) return !waterAbove(b.position)
    const moves = bot.pathfinder.movements
    return moves ? moves.safeToBreak(b) : true
  }

  const hasOpenSide = (pos) => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    .some(([dx, dy, dz]) => {
      const n = bot.blockAt(pos.offset(dx, dy, dz))
      return n && n.boundingBox === 'empty' && !n.name.includes('lava')
    })

  // Without scaffolding the bot can only chop logs it can reach from the ground: skip logs more than
  // 4 blocks above a spot it can stand on (next to the trunk, or in the trunk once the lower logs are gone).
  // Its reach is 4.5 blocks from its eyes, so that covers most trees.
  const passable = (b) => b && (b.boundingBox === 'empty' || isLog(b.name)) && !b.name.includes('water') && !b.name.includes('lava')
  // The bottom log of a standing trunk with only air under it (1-6 blocks) and then solid ground.
  function hangingTrunk (pos) {
    const b = bot.blockAt(pos)
    if (!b || b.getProperties?.().axis !== 'y' || isLog(bot.blockAt(pos.offset(0, -1, 0))?.name || '')) return false
    for (let d = 1; d <= 7; d++) {
      const c = bot.blockAt(pos.offset(0, -d, 0))
      if (!c) return false
      if (c.boundingBox === 'block') return d >= 2 && !c.name.includes('leaves')
      if (c.name.includes('water') || c.name.includes('lava')) return false
    }
    return false
  }

  // (Only a log at most 2 above a spot it can stand on. A higher one, left hanging once the trunk under it
  // was chopped, it was sent to with the path-finder, which looks for a spot to see it from; through acacia
  // leaves it found none: "Took too long to decide path" on tree after tree, 12 s each. Those go to
  // climbForLogs, which builds up to them.)
  function logReachable (pos) {
    for (let up = 0; up <= 2; up++) {
      for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const feet = pos.offset(dx, -up, dz)
        const below = bot.blockAt(feet.offset(0, -1, 0))
        if (below && below.boundingBox === 'block' && !isLog(below.name) && !below.name.includes('leaves') &&
          passable(bot.blockAt(feet)) && passable(bot.blockAt(feet.offset(0, 1, 0)))) return true
      }
    }
    return false
  }

  // ---------- picking up items ----------
  // Drops lying around (logs that fell, saplings and apples from leaves, loot from mobs).
  // Adapted from Mindcraft's item_collecting mode and pickupNearbyItems (MIT licence): an item counts once
  // it has lain for 2 s (so it has landed), the bot can walk to it without digging, and it has free slots.
  const itemSeen = new Map() // entity id -> first time seen
  const itemGaveUp = new Set() // entity ids it couldn't reach
  function droppedName (e) {
    try { return e.getDroppedItem()?.name || null } catch (err) { return null }
  }
  function isWanted (e) {
    const name = droppedName(e)
    if (!name) return true
    if (name in JUNK) return count(name) < JUNK[name] // don't pick the junk it threw away back up
    return true
  }
  function itemToPickUp (range = 8) {
    if (bot.inventory.emptySlotCount() <= 1) return null
    const now = Date.now()
    const items = Object.values(bot.entities)
      .filter((e) => e.name === 'item' && e.isValid !== false && !itemGaveUp.has(e.id) &&
        e.position.distanceTo(bot.entity.position) < range && !reserved(e.position.floored()) && isWanted(e))
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
    for (const e of items) {
      if (!itemSeen.has(e.id)) itemSeen.set(e.id, now)
      if (now - itemSeen.get(e.id) < 2000) continue
      if (canReach(e)) return e
      itemGaveUp.add(e.id)
    }
    if (itemSeen.size > 200) itemSeen.clear()
    return null
  }

  async function pickUpNearbyItems () {
    let picked = 0
    const before = bot.inventory.items().reduce((n, i) => n + i.count, 0)
    for (let i = 0; i < 8; i++) {
      const drop = Object.values(bot.entities)
        .filter((e) => e.name === 'item' && !itemGaveUp.has(e.id) && e.position.distanceTo(bot.entity.position) < 8 && isWanted(e))
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0]
      if (!drop || bot.inventory.emptySlotCount() === 0) break
      const prev = bot.pathfinder.movements
      bot.pathfinder.setMovements(noDigMoves())
      try {
        const wet = (pos) => isWaterName(bot.blockAt(pos.floored())?.name || '')
        if (wet(drop.position) || bot.entity.isInWater) {
          await swimTo(drop.position, { maxMs: 8000, dive: true, range: 0.8 }) // swim/dive to it
        } else {
          await bot.pathfinder.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8), 8000)
        }
        await sleep(250)
      } catch (err) {
        // couldn't get there (or it was picked up / despawned on the way)
      } finally {
        bot.pathfinder.setMovements(prev)
      }
      if (drop.isValid !== false && bot.entities[drop.id]) itemGaveUp.add(drop.id) // still lying there: unreachable
      else picked++
    }
    const gained = bot.inventory.items().reduce((n, i) => n + i.count, 0) - before
    if (gained > 0) console.log(`[bot] Picked up ${gained} items`)
    return picked
  }

  // ---------- can it walk there? ----------
  // A short path search without digging or placing blocks (adapted from Mindcraft's world.isClearPath, MIT licence).
  // Used so the bot ignores monsters behind walls or in caves under it, and items it can't get to.
  // Results are cached for 3 s per entity; each search runs at most 25 ms (longer stalls the bot).
  let noDig = null
  function noDigMoves () {
    if (!noDig) {
      noDig = new Movements(bot)
      noDig.canDig = false
      noDig.scafoldingBlocks = []
      noDig.allow1by1towers = false
      noDig.allowParkour = false // the same moves the bot really walks with
      noDig.maxDropDown = 3
      noDig.infiniteLiquidDropdownDistance = false
      noDig.liquidCost = 50
    }
    return noDig
  }
  const reachCache = new Map() // entity id -> { t, ok }
  // A monster within 6 blocks that can get at it (climbs stop for it: a creeper blew up next to it mid-climb).
  // (Not one on the other side of the rock: in its own shaft it's safe from those.)
  const dangerClose = () => { const e = !sheltered && nearestHostile(6); return !!e && (canReach(e) || canSee(e)) }

  // A clear line from its eyes to the monster's (no solid block in between).
  function canSee (e) {
    const from = bot.entity.position.offset(0, 1.62, 0)
    const to = e.position.offset(0, (e.height || 1.6) * 0.85, 0)
    const dist = from.distanceTo(to)
    const step = to.minus(from).scaled(1 / Math.max(1, Math.ceil(dist / 0.25)))
    const n = Math.ceil(dist / 0.25)
    let p = from.clone()
    for (let i = 1; i < n; i++) {
      p = p.plus(step)
      const b = bot.blockAt(p.floored())
      if (b && b.boundingBox === 'block' && !b.name.includes('leaves') && !b.name.includes('glass')) return false
    }
    return true
  }

  function canReach (e, maxMs = 25) {
    const d = e.position.distanceTo(bot.entity.position)
    if (d < 2.5) return true
    const c = reachCache.get(e.id)
    if (c && Date.now() - c.t < 3000) return c.ok
    let ok = false
    try {
      const goal = new goals.GoalNear(e.position.x, e.position.y, e.position.z, 1.5)
      const result = bot.pathfinder.getPathFromTo(noDigMoves(), bot.entity.position, goal, { timeout: maxMs }).next().value.result
      ok = result.status === 'success'
    } catch (err) { ok = true } // when in doubt, assume it can
    if (reachCache.size > 100) reachCache.clear()
    reachCache.set(e.id, { t: Date.now(), ok })
    return ok
  }

  // ---------- crafting ----------
  async function placeBlockNearby (itemName) {
    const item = bot.inventory.items().find((i) => i.name === itemName)
    if (!item) throw new Error(`no ${itemName} to place`)
    const base = bot.entity.position.floored()
    const eye = bot.entity.position.offset(0, 1.62, 0)
    const me = bot.entity.position
    const w = bot.physics.playerHalfWidth || 0.3
    // Every spot 1-4 blocks away and up to 2 blocks up or down, nearest first.
    const spots = []
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        for (let dy = -2; dy <= 2; dy++) {
          if (dx === 0 && dz === 0) continue
          spots.push(base.offset(dx, dy, dz))
        }
      }
    }
    spots.sort((a, b) => a.offset(0.5, 0.5, 0.5).distanceTo(eye) - b.offset(0.5, 0.5, 0.5).distanceTo(eye))
    let lastErr = null
    for (const pos of spots) {
      if (pos.offset(0.5, 0.5, 0.5).distanceTo(eye) > 4.2) break // out of reach from here
      if (reserved(pos)) continue // never inside the house, its doorway or its path
      const ground = bot.blockAt(pos.offset(0, -1, 0))
      const spot = bot.blockAt(pos)
      if (!ground || ground.boundingBox !== 'block' || !spot || spot.name !== 'air') continue
      // The server refuses a block that would overlap the bot itself.
      const overlapsMe = pos.x < me.x + w && pos.x + 1 > me.x - w && pos.z < me.z + w && pos.z + 1 > me.z - w &&
        pos.y < me.y + 1.8 && pos.y + 1 > me.y
      if (overlapsMe) continue
      try {
        await bot.equip(item, 'hand')
        await bot.lookAt(ground.position.offset(0.5, 1, 0.5))
        await bot.placeBlock(ground, new Vec3(0, 1, 0))
        return bot.blockAt(pos)
      } catch (err) {
        lastErr = err
        if (bot.blockAt(pos)?.name === itemName) return bot.blockAt(pos)
        if (!bot.inventory.items().some((i) => i.name === itemName)) break
      }
    }
    throw new Error(`no free spot to place ${itemName}${lastErr ? ` (${lastErr.message})` : ''}`)
  }

  // Use any crafting table within 32 blocks; otherwise put one down and leave it there for next time
  // (it used to pick it up again after every craft and put it back down for the next one).
  // Crafting tables it couldn't walk up to (one stood on a 2-block dirt ledge: the path-finder planned a
  // way up but the bot just pushed against the wall, 10 times in a row). Skipped for 10 minutes.
  const badTables = new Map() // "x,y,z" -> when it gave up on it
  function usableTable () {
    const id = reg().blocksByName.crafting_table?.id
    if (id === undefined) return null
    const now = Date.now()
    for (const p of bot.findBlocks({ matching: id, maxDistance: 32, count: 8 })) {
      const t = badTables.get(`${p.x},${p.y},${p.z}`)
      if (t === undefined || now - t > 10 * 60000) return bot.blockAt(p)
    }
    return null
  }
  // Walk near a spot, but give up after `ms` (pathfinder.goto alone can push against a wall forever).
  async function goNearFor (pos, range, ms) {
    let timer
    const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('took too long to get there')), ms) })
    try {
      await Promise.race([goNear(pos, range), timeout])
    } catch (err) {
      bot.pathfinder.setGoal(null)
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
  async function getCraftingTable () {
    let table = usableTable()
    if (table && bot.entity.position.distanceTo(table.position) > 3) {
      try {
        await goNearFor(table.position, 2, 15000)
      } catch (err) {}
      if (bot.entity.position.distanceTo(table.position.offset(0.5, 0.5, 0.5)) > 4.5) {
        const p = table.position
        badTables.set(`${p.x},${p.y},${p.z}`, Date.now())
        console.log(`[bot] Can't get to the crafting table at ${p}, I'll put down my own`)
        table = null
      }
    }
    if (!table) {
      if (count('crafting_table') === 0) {
        await ensurePlanks(4) // a crafting table takes 4 planks
        await craft('crafting_table')
      }
      table = await placeBlockNearby('crafting_table')
      nearCache.clear()
    }
    if (bot.entity.position.distanceTo(table.position) > 3) await goNear(table.position, 2)
    return table
  }

  // Craft `times` batches of `name` (one batch = one use of the recipe).
  async function craft (name, times = 1) {
    const item = reg().itemsByName[name]
    if (!item) throw new Error(`unknown item ${name}`)
    let table = null
    let recipe = bot.recipesFor(item.id, null, 1, null)[0]
    // Planks, sticks and the crafting table itself fit the 2x2 inventory grid: never fetch a table
    // for them (that used to loop forever when the bot was short of planks for the table).
    const handOnly = name === 'crafting_table' || name === 'stick' || isPlanks(name)
    if (!recipe && !handOnly) {
      table = await getCraftingTable()
      recipe = bot.recipesFor(item.id, null, 1, table)[0]
    }
    if (!recipe) throw new Error(`missing materials for ${name}`)
    const before = count(name)
    await bot.craft(recipe, times, table)
    // The inventory update can arrive a moment after crafting: wait for it, or the brain thinks the
    // item is still missing and crafts another (it once made 3 stone pickaxes in a row).
    // (On 26.1 the update sometimes comes several seconds late: wait up to 4 s, and say so when it hasn't
    // arrived yet. Failing the goal over it made things worse: it threw away crafts that did work.)
    for (let t = 0; t < 40 && count(name) <= before; t++) await sleep(100)
    console.log(`[bot] Crafted ${name} x${times}${count(name) <= before ? ' (not in my bag yet)' : ''}`)
    // The same craft never arriving 3 times running means the server and the bot disagree about the
    // inventory (after dying it once "crafted" 56 wooden pickaxes that never came): rejoin fresh.
    if (count(name) <= before) {
      missedCrafts = lastMissed === name ? missedCrafts + 1 : 1
      lastMissed = name
      if (missedCrafts >= 3) { missedCrafts = 0; bot.emit('outOfStep', `crafted ${name} 3 times and it never arrived`) }
    } else missedCrafts = 0
  }

  async function ensurePlanks (needed) {
    while (count(isPlanks) < needed) {
      const log = bot.inventory.items().find((i) => isLog(i.name))
      if (!log) throw new Error('no logs to make planks')
      const before = count(isPlanks)
      await craft(log.name.replace('_log', '_planks'))
      await sleep(250)
      // With a full inventory the planks have nowhere to go: stop instead of crafting forever.
      if (count(isPlanks) <= before) {
        await tidyInventory(true)
        throw new Error('crafted planks did not show up (inventory full?)')
      }
    }
  }

  // Junk the bot picks up while digging. When the inventory is nearly full, throw some away
  // (keeping a little dirt and cobblestone for shelters and building).
  // What it throws away (and doesn't pick back up), and how many it keeps of each.
  const JUNK = {
    dirt: 16, gravel: 0, sand: 64, granite: 0, diorite: 0, andesite: 0, tuff: 0, flint: 0, wheat_seeds: 0,
    rotten_flesh: 0, cobbled_deepslate: 16, deepslate: 0, calcite: 0, pointed_dripstone: 0,
    leaf_litter: 0, firefly_bush: 0, bush: 0, short_grass: 0, tall_grass: 0, fern: 0, dead_bush: 0, vine: 0,
    egg: 0, blue_egg: 0, brown_egg: 0, kelp: 0, seagrass: 0, pink_petals: 0, wildflowers: 0, short_dry_grass: 0,
    tall_dry_grass: 0, dandelion: 0, poppy: 0, azure_bluet: 0, oxeye_daisy: 0, cornflower: 0, allium: 0,
    lily_of_the_valley: 0, red_tulip: 0, orange_tulip: 0, white_tulip: 0, pink_tulip: 0, blue_orchid: 0,
    moss_carpet: 0, glow_lichen: 0, cobweb: 0, mud: 0, clay_ball: 0, sweet_berries: 16, glow_berries: 16,
    // New world: its bag filled up with 8 stacks of cobblestone from digging shafts (the house needs about
    // 2), and then every gathering trip failed ("no defined chest locations" = bag full).
    cobblestone: 192, moss_block: 0, azalea: 0, flowering_azalea: 0, raw_copper: 0, oak_sapling: 0,
    birch_sapling: 0, spruce_sapling: 0, jungle_sapling: 0, acacia_sapling: 0, dark_oak_sapling: 0, cherry_sapling: 0
  }
  let lastToss = 0
  async function tidyInventory (force = false) {
    // Junk it keeps none of goes straight away; the rest only when the bag is nearly full.
    // (Not again soon after the last time: in a narrow tunnel it walks over what it threw and picks it all
    // back up; seen throwing the same stone away every few seconds.)
    const pureJunk = Date.now() - lastToss > 120000 && bot.inventory.items().some((i) => JUNK[i.name] === 0)
    if (!force && !pureJunk && bot.inventory.emptySlotCount() > 3) return false
    if (!force && nearestHostile(16)) return false // not now: throwing things away takes a few seconds
    let tossed = false
    for (const [name, keep] of Object.entries(JUNK)) {
      if (name === 'sand') continue // needed for glass
      let extra = count(name) - keep
      for (const item of bot.inventory.items().filter((i) => i.name === name)) {
        if (extra <= 0) break
        const n = Math.min(item.count, extra)
        await bot.toss(item.type, null, n)
        extra -= n
        tossed = true
      }
    }
    if (tossed) lastToss = Date.now()
    if (tossed) console.log(`[bot] Threw away junk to free inventory space (${bot.inventory.emptySlotCount()} free slots)`)
    return tossed
  }

  async function ensureSticks (needed) {
    while (count('stick') < needed) {
      await ensurePlanks(2)
      // Sticks need 2 planks of the same wood: with e.g. 1 oak + 1 spruce plank there is no recipe.
      if (!bot.recipesFor(reg().itemsByName.stick.id, null, 1, null)[0]) {
        const log = bot.inventory.items().find((i) => isLog(i.name))
        if (!log) throw new Error('no logs to make planks')
        await craft(log.name.replace('_log', '_planks'))
        continue
      }
      await craft('stick')
    }
  }

  // ---------- survival ----------
  // Raw food and what it cooks into. Raw meat only gets eaten when really hungry; some food is
  // bad for you (hunger or poison) and only gets eaten when starving.
  const COOKS_INTO = {
    beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', chicken: 'cooked_chicken',
    rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon', potato: 'baked_potato'
  }
  const BAD_FOOD = ['rotten_flesh', 'chicken', 'spider_eye', 'poisonous_potato', 'pufferfish']
  function edibleFoods () {
    const foods = reg().foodsByName
    const all = bot.inventory.items().filter((i) => foods[i.name])
    const good = all.filter((i) => !COOKS_INTO[i.name] && !BAD_FOOD.includes(i.name))
    if (good.length > 0) return good
    const raw = all.filter((i) => COOKS_INTO[i.name] && !BAD_FOOD.includes(i.name))
    if (raw.length > 0 && (bot.food < 6 || bot.health <= 14)) return raw // hurt: health only comes back when fed
    if (bot.food < 3) return all
    return []
  }
  const hasFood = () => edibleFoods().length > 0
  const rawFood = () => bot.inventory.items().find((i) => COOKS_INTO[i.name])
  // How much food it carries (raw meat counts: it gets cooked), not counting the bad stuff.
  const NOT_FOOD = ['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish']
  const foodStock = () => bot.inventory.items()
    .filter((i) => reg().foodsByName[i.name] && !NOT_FOOD.includes(i.name)).reduce((n, i) => n + i.count, 0)
  // An animal worth hunting within `range` blocks (none: null).
  const animalNear = (range = 48) => bot.nearestEntity((e) =>
    FOOD_ANIMALS.includes(e.name) && e.position.distanceTo(bot.entity.position) < range)

  async function eat () {
    const foods = reg().foodsByName
    const food = edibleFoods()
      .sort((a, b) => (foods[b.name].saturation - foods[a.name].saturation) || (foods[b.name].foodPoints - foods[a.name].foodPoints))[0]
    if (!food) return false
    await bot.equip(food, 'hand')
    await bot.consume()
    console.log(`[bot] Ate ${food.name}`)
    return true
  }

  // Cook all the raw food it carries in a furnace.
  async function cookFood () {
    const raw = rawFood()
    if (!raw) return false
    console.log(`[bot] Cooking ${count(raw.name)} ${raw.name}`)
    await smelt(raw.name, count(raw.name))
    return true
  }

  // Endermen and zombified piglins leave you alone unless provoked: never pick a fight with them.
  // But if one does attack the bot, it counts as hostile for a while, so the bot fights back or runs.
  const NEUTRAL = ['enderman', 'zombified_piglin', 'piglin']
  const PROVOKED_MS = 30000
  const provoked = new Map() // entity id -> time it last hurt the bot
  bot.on('entityHurt', (entity, source) => {
    if (entity !== bot.entity) return
    let attacker = source && source.position && NEUTRAL.includes(source.name) ? source : null
    if (!attacker) {
      attacker = bot.nearestEntity((e) => NEUTRAL.includes(e.name) && e.position.distanceTo(bot.entity.position) < 5)
    }
    if (!attacker) return
    if (!provoked.has(attacker.id)) console.log(`[bot] The ${attacker.name} attacked me! Defending myself.`)
    provoked.set(attacker.id, Date.now())
  })
  const isProvoked = (e) => {
    const t = provoked.get(e.id)
    if (t && Date.now() - t < PROVOKED_MS && e.isValid) return true
    if (t) provoked.delete(e.id)
    return false
  }
  const RANGED = ['skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'ghast']
  // The nearest monster within `range`. Only ones that can actually get to the bot count (no monsters behind
  // walls, across ravines or in caves below); archers count whenever they're in range.
  function nearestHostile (range = 8) {
    const me = bot.entity.position
    const hostiles = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && ((e.type === 'hostile' && !NEUTRAL.includes(e.name)) || isProvoked(e)) &&
        e.position.distanceTo(me) < range)
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
    let checked = 0
    for (const e of hostiles) {
      const d = e.position.distanceTo(me)
      if (isProvoked(e)) return e
      // Creepers: the blast goes through a thin wall, so a close one always counts; one further off only if
      // it can actually walk over (Faze: "it going to creeper that in other cave and can't attack him": it
      // kept charging a creeper 10 blocks away in another cave and digging through the rock towards it).
      if (e.name === 'creeper') { if (d <= 5 || canReach(e)) return e; continue }
      // Archers: only when they can see it (or walk over); through rock they can't shoot.
      if (RANGED.includes(e.name)) { if (canSee(e) || canReach(e)) return e; continue }
      if (checked++ >= 3) return e // don't spend too long searching paths
      if (canReach(e)) return e
    }
    return null
  }

  // ---------- climbing ----------
  // Jump and put a block under its feet, `levels` times. It waits until its feet are clearly above
  // the new block before placing (the server refuses a block where the bot still is).
  async function pillarUp (levels) {
    for (let i = 0; i < levels; i++) {
      const block = bot.inventory.items().find((it) => SHELTER_BLOCKS.includes(it.name))
      if (!block) throw new Error('no dirt or cobblestone to climb with')
      await bot.equip(block, 'hand')
      await bot.look(bot.entity.yaw, -Math.PI / 2, true)
      const feet = bot.entity.position.floored()
      const ground = bot.blockAt(feet.offset(0, -1, 0))
      let placed = false
      for (let attempt = 0; attempt < 3 && !placed; attempt++) {
        for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(50)
        bot.setControlState('jump', true)
        const start = Date.now()
        while (bot.entity.position.y < feet.y + 1.15 && Date.now() - start < 1000) await sleep(10)
        bot.setControlState('jump', false)
        try {
          await bot.placeBlock(ground, new Vec3(0, 1, 0))
          placed = true
        } catch (err) {
          if (bot.blockAt(feet)?.boundingBox === 'block') placed = true // it went in after all
        }
      }
      if (!placed) throw new Error(`couldn't climb up (got ${i} of ${levels} blocks high)`)
      for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(50)
    }
  }

  // ---------- water ----------
  // Low on air (oxygen goes 20 -> 0 under water): stop everything, swim up, then get to dry land.
  // Air (0-20, like the bubbles on screen). The server's air reading is unreliable on this version (it jumps
  // between 6, 20 and 300 out of water, and said 268 while the bot was drowning), so the bot keeps its own
  // count like the game does: 1 tick of air lost per tick with its head under water (300 = full), 4 back
  // per tick with its head out.
  let airTicks = 300
  bot.on('physicsTick', () => {
    if (!bot.entity) return
    const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
    const under = !!head && (isWaterName(head.name) || head.getProperties?.().waterlogged === true)
    airTicks = under ? Math.max(-20, airTicks - 1) : Math.min(300, airTicks + 4)
  })
  bot.on('respawn', () => { airTicks = 300 })
  // Counts deaths, so a wait in a shelter or behind a wall ends when it dies there (it once kept "resting"
  // in the village after respawning, at full health, until the 8-minute limit).
  let deathCount = 0
  bot.on('death', () => { deathCount++ })
  const airLevel = () => Math.max(0, Math.round(airTicks / 15))
  const needsAir = () => !!bot.entity.isInWater && airLevel() < 15
  async function getAir () {
    console.log(`[bot] Running out of air (${airLevel()}/20), swimming up!`)
    bot.pathfinder.setGoal(null)
    bot.clearControlStates()
    bot.setControlState('jump', true)
    const start = Date.now()
    // Swim straight up until the head is out of the water (air refills) or we stop being in water.
    let lastY = bot.entity.position.y
    let lastRise = Date.now()
    // Swims to air elsewhere at most twice; after that, or once air is down to 6, it digs straight up instead
    // (Faze's list #2: it swam at the same air pocket 3 blocks away again and again and drowned).
    let swims = 0
    while (Date.now() - start < 20000) {
      const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
      if (!bot.entity.isInWater || (head && head.name !== 'water' && airLevel() >= 18)) break
      if (bot.entity.position.y > lastY + 0.3) { lastY = bot.entity.position.y; lastRise = Date.now() }
      if (Date.now() - lastRise > 1200) {
        // Not getting any higher: something solid above. Dig it out of the way.
        const above = bot.blockAt(bot.entity.position.offset(0, 2, 0).floored())
        const desperate = airLevel() <= 6 || swims >= 2
        const back = !desperate && waterSurfaceY() === null ? breathableTrailPoint() : null
        const pocket = back || desperate ? null : nearestAirPocket()
        if (back || pocket) swims++
        if (desperate) {
          if (!await digUpForAir()) console.log(`[bot] Nothing I can dig above me (air ${airLevel()}/20)`)
        } else if (back) {
          // Flooded cave with rock above: swim back the way it came (it was breathing there).
          console.log(`[bot] Rock above me, swimming back the way I came to ${back} for air`)
          bot.setControlState('jump', false)
          await swimTo(back.offset(0.5, 0, 0.5), { maxMs: 8000, range: 0.8 })
          bot.setControlState('jump', true)
        } else if (pocket && waterSurfaceY() === null) {
          // Flooded cave: swim to the nearest spot with air over it instead of digging into rock.
          console.log(`[bot] Rock above me, swimming to air at ${pocket.position}`)
          bot.setControlState('jump', false)
          await swimTo(pocket.position.offset(0.5, 1, 0.5), { maxMs: 6000, range: 0.8 })
          bot.setControlState('jump', true)
        } else if (above && above.boundingBox === 'block' && above.diggable) {
          console.log(`[bot] ${above.name} above me, digging up`)
          await bot.dig(above, true).catch(() => {})
        }
        lastRise = Date.now()
      }
      await sleep(100)
    }
    bot.setControlState('jump', false)
    // Only swim off to land with its head out of the water. It used to set off for the shore with no air
    // left once the 8 s were up, and drowned on the way ("Could not swim straight there").
    const headNow = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
    if (!inWater() || (headNow && breathable(headNow.name))) await swimToLand()
  }

  // Dig out the blocks straight above its head (up to 3), to reach air. Water above them is fine: it's
  // under water anyway. Returns whether it dug anything.
  async function digUpForAir () {
    const eye = bot.entity.position.offset(0, 1.62, 0).floored()
    let dug = false
    for (let dy = 0; dy <= 3; dy++) {
      const b = bot.blockAt(eye.offset(0, dy, 0))
      if (!b) break
      if (breathable(b.name)) break // air: done
      if (b.boundingBox !== 'block') continue // water: swim on up through it
      if (!b.diggable || b.name.includes('lava')) break
      console.log(`[bot] Out of air: digging the ${b.name} above my head`)
      bot.setControlState('jump', false)
      await bot.dig(b, true).catch(() => {})
      bot.setControlState('jump', true)
      dug = true
    }
    return dug
  }

  // Dry ground nearby: a solid block with two air blocks above it. With `awayFromWater`, also no water
  // within 2 blocks around it (somewhere to dig a shelter).
  // With `soft`, also ground it can dig 3 blocks down into quickly with what it has (for a shelter).
  // With `maxY`, only land no higher than that (a low shore it can climb out onto from the water).
  function findLand (maxDistance = 24, awayFromWater = false, soft = false, maxY = Infinity) {
    return bot.findBlock({
      maxDistance,
      matching: (b) => b.boundingBox === 'block' && !b.name.includes('water') && !b.name.includes('lava') && !b.name.includes('leaves'),
      useExtraInfo: (b) => {
        if (b.position.y > maxY) return false
        const a1 = bot.blockAt(b.position.offset(0, 1, 0))
        const a2 = bot.blockAt(b.position.offset(0, 2, 0))
        if (!a1 || !a2 || a1.name !== 'air' || a2.name !== 'air') return false
        if (soft) {
          // 4 solid blocks down (no cave under it), the top 3 quick to dig.
          for (let dy = 0; dy >= -3; dy--) {
            const below = bot.blockAt(b.position.offset(0, dy, 0))
            if (unsafeBelow(below) || (dy > -3 && !quickToDig(below))) return false
          }
        }
        if (!awayFromWater) return true
        for (let dy = -3; dy <= 1; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            for (let dz = -2; dz <= 2; dz++) {
              const n = bot.blockAt(b.position.offset(dx, dy, dz))?.name || ''
              if (n.includes('water') || n.includes('lava')) return false
            }
          }
        }
        return true
      }
    })
  }

  // Get out of the water onto dry land. The path-finder often can't plan a way from a bot floating in a
  // river (it stood still in one all night, "Only got 0.0 blocks"), so if that doesn't work it swims there
  // itself: face the land, swim forward and keep jumping.
  // ---------- swimming ----------
  // Swims like a player instead of letting the path-finder paddle: faces where it's going, sprint-swims,
  // stays at the surface (or dives when the target is below, e.g. its things on a lake bed), comes up for
  // air when it runs low (or to the nearest air pocket in a flooded cave), turns aside when something is in
  // the way or it stops moving, and jumps out at the shore.
  // In water: the physics flag flickers off for a moment in shallow or flowing water (it said "I'm free"
  // while still floating in a pool), so the block at its feet counts too.
  const inWater = () => !!bot.entity.isInWater || isWaterName(bot.blockAt(bot.entity.position.floored())?.name || '')
  const isWaterName = (n) => n === 'water' || n === 'bubble_column' || n === 'kelp' || n === 'kelp_plant' || n === 'seagrass' || n === 'tall_seagrass'
  function waterSurfaceY () {
    const p = bot.entity.position.floored()
    for (let y = p.y; y < p.y + 24; y++) {
      const b = bot.blockAt(new Vec3(p.x, y, p.z))
      if (!b) return null
      if (!isWaterName(b.name)) return b.boundingBox === 'empty' ? y : null // air on top, or a ceiling
    }
    return null
  }
  // Nearest spot with air over the water (to breathe), for when there is rock straight above.
  // (Caves are full of cave_air, not air: it once swam to the same useless spot and drowned.)
  const breathable = (n) => n === 'air' || n === 'cave_air'
  function nearestAirPocket (range = 12) {
    return bot.findBlock({
      maxDistance: range,
      matching: (b) => isWaterName(b.name),
      useExtraInfo: (b) => breathable(bot.blockAt(b.position.offset(0, 1, 0))?.name) && breathable(bot.blockAt(b.position.offset(0, 2, 0))?.name || 'air')
    })
  }
  // The last place on its own trail (within 20 blocks) where its head was out of the water.
  function breathableTrailPoint () {
    const me = bot.entity.position
    for (let i = trail.length - 1; i >= 0 && i >= trail.length - 40; i--) {
      const p = trail[i]
      if (p.distanceTo(me) > 20) continue
      if (breathable(bot.blockAt(p.offset(0, 1, 0))?.name) && p.distanceTo(me) > 1.5) return p
    }
    return null
  }
  async function swimTo (target, { maxMs = 20000, dive = false, range = 1.2 } = {}) {
    bot.pathfinder.setGoal(null)
    const t0 = Date.now()
    const turns = [0, 0.7, -0.7, 1.4, -1.4, 2.2, -2.2]
    let turn = 0
    let lastPos = bot.entity.position.clone()
    let lastCheck = Date.now()
    let breathing = null // an air pocket it's heading for
    let stuckFor = 0
    try {
      while (Date.now() - t0 < maxMs) {
        const me = bot.entity.position
        const goal = breathing ? breathing.position.offset(0.5, 1, 0.5) : target
        const dx = goal.x - me.x
        const dz = goal.z - me.z
        const flat = Math.hypot(dx, dz)
        // There: for a dive, close enough; for land, actually out of the water (it used to call it done
        // while still floating in the hole below the edge).
        if (!breathing && flat < range && (dive ? Math.abs(goal.y - me.y) < 1.5 : (!inWater() && Math.abs(goal.y - me.y) < 0.6))) return true
        if (!inWater() && bot.entity.onGround && !dive) {
          if (flat < 3 || !(wetAt(goal.x, goal.z))) return true // out of the water, near the target or on land
        }
        // Air: come up when it gets low (readings over 20 are glitches). With rock above, find an air pocket.
        const air = airLevel()
        const lowAir = air < 8
        if (lowAir && !breathing) {
          const surf = waterSurfaceY()
          if (surf === null) {
            const tp = breathableTrailPoint() // back the way it came first: it was breathing there
            breathing = tp ? { position: tp.offset(0, -1, 0) } : nearestAirPocket()
            if (breathing) console.log(`[bot] Rock above me, swimming to air at ${breathing.position}`)
          }
        }
        if (breathing && (!lowAir || airLevel() >= 18)) breathing = null
        // Steer: towards the goal, turned aside while something is in the way.
        let yaw = Math.atan2(-dx, -dz) + turn
        const ahead = me.offset(-Math.sin(yaw) * 0.9, 0, -Math.cos(yaw) * 0.9).floored()
        const feetBlock = bot.blockAt(ahead)
        const headBlock = bot.blockAt(ahead.offset(0, 1, 0))
        const aboveHead = bot.blockAt(ahead.offset(0, 2, 0))
        const wall = (b) => b && b.boundingBox === 'block'
        const shore = wall(feetBlock) && !wall(headBlock) && !wall(aboveHead) // one block up: climb out
        if (wall(headBlock) && !shore && flat > 2) { turn = turns[(turns.indexOf(turn) + 1) % turns.length]; yaw = Math.atan2(-dx, -dz) + turn }
        const below = dive && !breathing && goal.y < me.y - 0.8
        await bot.look(yaw, below ? -0.9 : 0, true)
        bot.setControlState('forward', true)
        bot.setControlState('sprint', true)
        // Up: to breathe, to reach a higher target, to stay on the surface, or to climb out at the shore.
        const up = lowAir || !!breathing || shore || bot.entity.isCollidedHorizontally || goal.y > me.y + 0.3 || (!dive && !below)
        bot.setControlState('jump', up && !below)
        // Not getting anywhere for a second: try another angle. Stuck for 2 seconds: clear the way. It once
        // floated all night in a pond under a tree: leaves above its head, so it could never climb out.
        if (Date.now() - lastCheck > 1000) {
          if (me.distanceTo(lastPos) < 0.6) {
            stuckFor++
            turn = turns[(turns.indexOf(turn) + 1) % turns.length]
            if (stuckFor >= 2) {
              const head = me.offset(0, 1.62, 0).floored()
              const toward = me.offset(-Math.sin(Math.atan2(-dx, -dz)) * 0.9, 1.62, -Math.cos(Math.atan2(-dx, -dz)) * 0.9).floored()
              for (const p of [head.offset(0, 1, 0), toward, toward.offset(0, 1, 0)]) {
                const b = bot.blockAt(p)
                if (b && b.boundingBox === 'block' && b.diggable && quickToDig(b) && !/sand|gravel/.test(b.name) && !reserved(p) && !isVillageBuilt(b)) {
                  console.log(`[bot] ${b.name} in my way in the water, breaking it`)
                  bot.clearControlStates()
                  await bot.dig(b, true).catch(() => {})
                }
              }
              stuckFor = 0
            }
          } else {
            stuckFor = 0
            if (flat > 2 && me.distanceTo(lastPos) > 1.5) turn = 0 // moving well again: straight at it
          }
          lastPos = me.clone()
          lastCheck = Date.now()
        }
        await sleep(100)
      }
      return false
    } finally {
      bot.clearControlStates()
    }
  }

  // Just climbed out of a tiny pool (a few water blocks shut in by rock): fill it in, so it can't fall
  // back in (it climbed out of one and slid straight back in, again and again).
  async function fillSmallPool () {
    if (inWater()) return
    const water = bot.findBlocks({ matching: (b) => b.name === 'water', maxDistance: 4, count: 10 })
    if (water.length === 0 || water.length > 6) return // none, or a real lake/river
    const sorted = water.map((p) => bot.blockAt(p)).filter(Boolean).sort((a, b) => a.position.y - b.position.y)
    let filled = 0
    for (const w of sorted) {
      const item = bot.inventory.items().find((i) => SHELTER_BLOCKS.includes(i.name))
      if (!item) break
      for (const [x, y, z] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
        const ref = bot.blockAt(w.position.offset(x, y, z))
        if (!ref || ref.boundingBox !== 'block') continue
        try {
          await bot.equip(item, 'hand')
          await bot.placeBlock(ref, new Vec3(-x, -y, -z))
          filled++
          break
        } catch (err) { /* try another side */ }
      }
    }
    if (filled) console.log(`[bot] Filled in the little pool I was stuck in (${filled} blocks)`)
  }

  // Flowing water pushing it along (Faze: "make AI block water that is pushing him"): in a stream or a
  // waterfall it got pushed off its path again and again. When it has stood in flowing water for 1.5 s,
  // block off where the water comes from: the source blocks (or the fullest flowing water) next to it,
  // with a dirt or stone block. Only in small streams: never in a lake or the sea (it can't block those).
  const waterLevel = (b) => (b && b.name === 'water') ? (b.getProperties?.().level ?? 0) : -1
  let flowSince = 0
  let blocking = false
  // Faze: "block the water and go another way". Spots where water pushed it, for 10 minutes: the
  // path-finder treats water within 4 blocks of one as nearly a wall, so its next path goes round.
  const pushySpots = []
  let goalDynamic = false
  bot.on('goal_updated', (g, dynamic) => { goalDynamic = dynamic })
  function isPushyWater (pos) {
    const now = Date.now()
    while (pushySpots.length && now - pushySpots[0].at > 600000) pushySpots.shift()
    return pushySpots.some((p) => p.pos.distanceTo(pos) <= 4)
  }
  // Once per spot: planning again every second or two (it was pushed the whole time) meant it never set off.
  function goAnotherWay (feet) {
    if (pushySpots.some((p) => p.pos.distanceTo(feet) <= 2)) return false
    pushySpots.push({ pos: feet.clone(), at: Date.now() })
    const goal = bot.pathfinder.goal
    if (goal) {
      console.log('[bot] Going another way round that water')
      bot.pathfinder.setGoal(goal, goalDynamic) // plan again, now avoiding it
    }
    return true
  }
  const plugged = [] // times of recent blocks placed, to keep it to a few a minute
  setInterval(async () => {
    if (blocking || !bot.entity || sheltered) { flowSince = 0; return }
    const feet = bot.entity.position.floored()
    const lv = Math.max(waterLevel(bot.blockAt(feet)), waterLevel(bot.blockAt(feet.offset(0, 1, 0))))
    if (lv <= 0) { flowSince = 0; return } // dry, or still water (level 0 = a source block)
    if (!flowSince) { flowSince = Date.now(); return }
    if (Date.now() - flowSince < 1500) return
    const now = Date.now()
    while (plugged.length && now - plugged[0] > 60000) plugged.shift()
    if (plugged.length >= 8) return
    const nearby = bot.findBlocks({ matching: (b) => b.name === 'water', maxDistance: 5, count: 200 })
    // A lake or the sea (lots of still water) can't be blocked: just go another way. Lots of flowing water
    // from a few sources (a waterfall into a cave, like the one in Faze's picture) can.
    const sources = nearby.filter((q) => waterLevel(bot.blockAt(q)) === 0).length
    if (sources >= 30) { flowSince = 0; goAnotherWay(feet); return }
    // Where the water comes from: sources first, then the fullest flowing water (lowest level), at or above
    // its feet, within reach, never the spots it stands in.
    const occupied = (q) => q.x === feet.x && q.z === feet.z && (q.y === feet.y || q.y === feet.y + 1)
    const eye = bot.entity.position.offset(0, 1.62, 0)
    const targets = nearby.map((q) => bot.blockAt(q))
      .filter((w) => w && w.position.y >= feet.y && !occupied(w.position) && !reserved(w.position) &&
        w.position.offset(0.5, 0.5, 0.5).distanceTo(eye) <= 4.2)
      .map((w) => ({ w, lv: waterLevel(w) >= 8 ? 0.5 : waterLevel(w) })) // falling water: nearly a source
      .filter((t) => t.lv < lv)
      .sort((a, b) => a.lv - b.lv || a.w.position.distanceTo(feet) - b.w.position.distanceTo(feet))
      .slice(0, 3)
    if (targets.length === 0) { flowSince = 0; goAnotherWay(feet); return }
    blocking = true
    let placed = 0
    try {
      for (const { w } of targets) {
        const item = bot.inventory.items().find((i) => SHELTER_BLOCKS.includes(i.name))
        if (!item) break
        for (const [x, y, z] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
          const ref = bot.blockAt(w.position.offset(x, y, z))
          if (!ref || ref.boundingBox !== 'block') continue
          try {
            await bot.equip(item, 'hand')
            await bot.placeBlock(ref, new Vec3(-x, -y, -z))
            placed++
            plugged.push(Date.now())
            break
          } catch (err) { /* try another side */ }
        }
      }
      if (placed) console.log(`[bot] Water was pushing me: blocked it off with ${placed} block${placed > 1 ? 's' : ''}`)
      if (goAnotherWay(feet) && !placed) console.log("[bot] Water is pushing me and I can't block it (no blocks, or out of reach)")
    } finally {
      blocking = false
      flowSince = 0
    }
  }, 500)

  // Out of the water for good, not just bobbing up over the edge for a moment (it said "I'm free" and
  // slid straight back into the pool).
  async function stillOut () {
    for (let i = 0; i < 8; i++) {
      if (inWater()) return false
      await sleep(100)
    }
    return true
  }

  // Out at sea with no land within 32 blocks (it came up from an underwater cave into the ocean at night,
  // then floated in one spot for an hour: "no dry ground near here" over and over). Look further for land
  // and swim there; with none in sight, keep swimming the same way, 40 blocks at a time, until it finds some.
  let seaHeading = null
  async function swimToFarLand () {
    const surf = waterSurfaceY()
    let land = null
    for (const r of [64, 96]) {
      land = (surf !== null && findLand(r, false, false, surf)) || findLand(r)
      if (land) break
    }
    if (land) {
      const spot = land.position.offset(0, 1, 0)
      console.log(`[bot] Land at ${spot}, ${Math.round(bot.entity.position.distanceTo(spot))} blocks away: swimming there`)
      seaHeading = null
      for (let leg = 0; leg < 6 && inWater(); leg++) {
        if (await swimTo(spot.offset(0.5, 0, 0.5), { maxMs: 20000 })) break
      }
      return stillOut()
    }
    if (seaHeading === null) seaHeading = Math.random() * Math.PI * 2
    const target = bot.entity.position.offset(Math.cos(seaHeading) * 40, 0, Math.sin(seaHeading) * 40)
    console.log(`[bot] No land in sight, swimming on towards ${target.floored()}`)
    await swimTo(target, { maxMs: 25000, range: 3 })
    return stillOut()
  }

  async function swimToLand () {
    // A low shore first (one it can climb straight out onto), any land otherwise.
    const surf = waterSurfaceY()
    const land = (surf !== null && findLand(32, false, false, surf)) || findLand(32)
    if (!land) return swimToFarLand()
    const spot = land.position.offset(0, 1, 0)
    console.log(`[bot] Swimming to land at ${spot}`)
    if (await swimTo(spot.offset(0.5, 0, 0.5), { maxMs: 15000 }) && await stillOut()) { await fillSmallPool().catch(() => {}); return true }
    if (await stillOut()) return true
    if (await climbOutNearby() && await stillOut()) { await fillSmallPool().catch(() => {}); return true }
    console.log('[bot] Could not swim straight there, asking the path-finder')
    await bot.pathfinder.goto(new goals.GoalBlock(spot.x, spot.y, spot.z), 15000).catch(() => {})
    return stillOut()
  }

  // Shut in a little underground pool (rock all round, a low ceiling): swimming can't get it out, and the
  // path-finder doesn't plan well from water. Make a dry spot right next to it instead (dig out the block
  // or two in the way, on solid ground, at water level or one up) and climb onto it; from dry ground the
  // path-finder digs its way on as usual. (It floated in one of these all night.)
  async function climbOutNearby () {
    const feet = bot.entity.position.floored()
    const wet = (b) => !b || b.name.includes('water') || b.name.includes('lava')
    const clearable = (b) => b && !wet(b) && (b.boundingBox === 'empty' || (b.diggable && quickToDig(b) && !/sand|gravel/.test(b.name)))
    // One up first: a spot level with the water just fills with water when it's dug out (seen: it dug two
    // of them and stayed in the pool).
    const ownCellWet = wet(bot.blockAt(feet))
    for (const up of [1, 0]) {
      if (up === 0 && ownCellWet) continue
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const c = feet.offset(dx, up, dz)
        let below = bot.blockAt(c.offset(0, -1, 0))
        // Water where the step should be: build the step with a block (on solid ground under it).
        const needsStep = up === 1 && below && wet(below) && !below.name.includes('lava') &&
          bot.blockAt(below.position.offset(0, -1, 0))?.boundingBox === 'block'
        if (!needsStep && (!below || below.boundingBox !== 'block' || wet(below))) continue
        const cells = [c, c.offset(0, 1, 0)]
        if (up) cells.push(feet.offset(0, 2, 0)) // room above its own head to step up
        if (!cells.every((p) => clearable(bot.blockAt(p)))) continue
        // Floating, its head sticks up higher than when standing: clear one more block if it can.
        if (clearable(bot.blockAt(c.offset(0, 2, 0)))) cells.push(c.offset(0, 2, 0))
        // No lava next to the new spot.
        if ([c, c.offset(0, 1, 0)].some((p) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([x, z]) =>
          (bot.blockAt(p.offset(x, 0, z))?.name || '').includes('lava')))) continue
        if (needsStep) {
          const item = bot.inventory.items().find((i) => SHELTER_BLOCKS.includes(i.name))
          if (!item) continue
          try {
            await bot.equip(item, 'hand')
            await bot.placeBlock(bot.blockAt(below.position.offset(0, -1, 0)), new Vec3(0, 1, 0))
          } catch (err) { continue }
          below = bot.blockAt(c.offset(0, -1, 0))
          if (!below || below.boundingBox !== 'block') continue
          console.log(`[bot] Shut in a pool, built a step out with ${item.name} at ${below.position}`)
        }
        console.log(`[bot] Shut in a pool, making a way out at ${c}`)
        for (const p of cells) {
          const b = bot.blockAt(p)
          if (b && b.boundingBox === 'block') await bot.dig(b, true).catch(() => {})
        }
        const t0 = Date.now()
        try {
          while (Date.now() - t0 < 4000 && inWater()) {
            await bot.lookAt(c.offset(0.5, 1.6, 0.5), true)
            bot.setControlState('forward', true)
            bot.setControlState('jump', up === 1) // level: let it sink a little to fit in
            await sleep(100)
          }
        } finally {
          bot.clearControlStates()
        }
        if (!inWater()) return true
      }
    }
    return false
  }

  // Can it dig this block in under 1.5 s with the best thing it carries?
  function quickToDig (b) {
    if (!b) return false
    const tool = bot.pathfinder.bestHarvestTool(b)
    return b.digTime(tool ? tool.type : null, false, false, false, [], bot.entity.effects) <= 1500
  }

  // Before digging a night shelter: get to dry ground well away from water (it tried 30 times in a river).
  async function goToDryGround () {
    if (inWater() && !await swimToLand()) throw new Error('still at sea, swimming to find land')
    const spot = findLand(24, true, true)
    if (!spot) throw new Error('no dry ground near here')
    console.log(`[bot] Going to dry ground at ${spot.position.offset(0, 1, 0)} for my shelter`)
    await bot.pathfinder.goto(new goals.GoalBlock(spot.position.x, spot.position.y + 1, spot.position.z), 20000)
  }

  // Best weapon first: axes (they hit hardest with a full swing, which fight() always waits for), then swords.
  // With neither, fight with an empty hand (never with a block).
  const WEAPONS = ['netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe',
    'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'wooden_axe', 'wooden_sword']
  const bestWeapon = () => {
    for (const name of WEAPONS) {
      // Not one that's about to break (it's kept until a new one is made).
      const weapon = bot.inventory.items().find((i) => i.name === name && usesLeft(i) > 3)
      if (weapon) return weapon
    }
    return null
  }
  async function equipBestWeapon () {
    const weapon = bestWeapon()
    const held = bot.heldItem
    if (weapon) {
      if (!held || held.name !== weapon.name) await bot.equip(weapon, 'hand')
    } else if (held) {
      await bot.unequip('hand').catch(() => {}) // a fist beats hitting with a block of dirt
    }
  }

  // No axe or sword at all (e.g. lost them when it died)? Make an axe: stone if it has cobblestone, else wood.
  async function ensureWeapon () {
    if (bestWeapon()) return true
    try {
      if (count('cobblestone') >= 3) {
        await ensureSticks(2)
        await craft('stone_axe')
      } else {
        await ensureSticks(2)
        await ensurePlanks(3)
        await craft('wooden_axe')
      }
      say('Made myself an axe to fight with.')
      return true
    } catch (err) {
      console.log(`[bot] Couldn't make an axe (${err.message}), I'll fight with my fists`)
      return false
    }
  }

  // ---------- combat ----------
  // Its own fight loop, run every game tick (20 a second), instead of mineflayer-pvp's "follow and click":
  // - full-strength hits only: it waits until the weapon has charged up again (a sword takes 0.6 s,
  //   an axe ~1.2 s; hitting earlier does as little as 20% damage);
  // - critical hits: when the weapon is charged it jumps and strikes on the way down (+50% damage);
  //   under a low ceiling or in water it sprint-hits instead, knocking the monster back;
  // - a shield in its other hand goes up while the weapon recharges (blocks arrows and hits) and comes
  //   down just before each strike;
  // - footwork: it keeps 2.5-3 blocks away (inside its reach, just outside a zombie's) and side-steps
  //   left and right between hits, which makes skeletons miss;
  // - it chases with the path-finder when the target runs off, and gives up below `minHealth`.
  // Spacing adapted from Mindcraft's defendSelf (MIT licence); timing as in mineflayer-pvp (MIT licence).
  // Attacks per second of each weapon (Java Edition). Axes and hoes differ by material; the hand and
  // anything that isn't a weapon or tool (blocks, food, sticks...) is 4. (Faze: the crit timing was off
  // for the hand, axes and other items: the old table had every axe at 0.9 and every hoe at 1.0.)
  function attackSpeed (name) {
    if (name.endsWith('_sword')) return 1.6
    if (name.endsWith('_pickaxe')) return 1.2
    if (name.endsWith('_shovel')) return 1.0
    if (name.endsWith('_axe')) return ({ wooden: 0.8, stone: 0.8, iron: 0.9, copper: 0.8 })[name.split('_')[0]] || 1.0
    if (name.endsWith('_hoe')) return ({ wooden: 1.0, golden: 1.0, stone: 2.0, copper: 2.0, iron: 3.0 })[name.split('_')[0]] || 4.0
    if (name === 'trident') return 1.1
    if (name === 'mace') return 0.6
    return 4
  }
  // Game ticks for a full-strength hit; + 1 tick so it's surely charged on the server too.
  function cooldownTicks () {
    return Math.ceil(20 / attackSpeed(bot.heldItem ? bot.heldItem.name : '')) + 1
  }
  const hasShield = () => wornIn(45)?.name === 'shield'
  let shieldRaised = false
  function shield (up) {
    if (!hasShield()) up = false
    if (up === shieldRaised) return
    shieldRaised = up
    if (up) bot.activateItem(true)
    else bot.deactivateItem()
  }
  // Monsters that shoot: skeletons and their kin with bows, pillagers with crossbows.
  const BOWS = ['skeleton', 'stray', 'bogged', 'pillager']
  // An arrow flying at it while it isn't fighting (walking, chopping, fleeing): turn to it and block it
  // with the shield for a moment, then carry on.
  let blockingUntil = 0
  bot.on('physicsTick', () => {
    if (!bot.entity || fighting || !hasShield()) return
    const now = Date.now()
    if (blockingUntil) {
      if (now < blockingUntil) return
      blockingUntil = 0
      shield(false)
      return
    }
    const me = bot.entity.position.offset(0, 1, 0)
    const arrow = Object.values(bot.entities).find((e) => {
      if (!e.name || !/arrow/.test(e.name) || !e.velocity) return false
      const to = me.minus(e.position)
      const dist = to.norm()
      const speed = e.velocity.norm()
      if (dist > 10 || speed < 0.4) return false
      return (to.x * e.velocity.x + to.y * e.velocity.y + to.z * e.velocity.z) / (dist * speed) > 0.9 // coming straight at it
    })
    if (!arrow) return
    if (process.env.BOT_DEBUG) console.log(`[debug] arrow coming at me, blocking it with my shield`)
    bot.lookAt(arrow.position, true).catch(() => {})
    shield(true)
    blockingUntil = now + 700
  })
  let fighting = null
  const fightStats = { hits: 0, crits: 0 }

  async function fight (target, maxMs = 15000, minHealth = 6) {
    await equipBestWeapon()
    console.log(`[bot] Attacking ${target.name} with ${bot.heldItem ? bot.heldItem.name : 'my fists'}${hasShield() ? ' and my shield' : ''}`)
    fighting = target
    const start = Date.now()
    const animal = minHealth === 0
    let tick = 0
    let lastHit = -100
    let jumpedAt = -1
    let chasing = false
    let strafe = null
    let strafeUntil = 0
    let hits = 0
    let crits = 0
    // Several monsters at once (Faze: "it focuses on one and lets another one keep attacking him"): if
    // something else hits it while its target is out of reach, or one is right on top of it while the target
    // is further off, it turns to that one instead.
    let hurtAt = -100
    let heldName = bot.heldItem ? bot.heldItem.name : ''
    const onHurt = (e) => { if (e === bot.entity) hurtAt = tick }
    bot.on('entityHurt', onHurt)
    await new Promise((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        clearTimeout(guard)
        bot.removeListener('death', done)
        bot.removeListener('physicsTick', onTick)
        bot.removeListener('entityHurt', onHurt)
        bot.clearControlStates()
        shield(false)
        if (chasing) bot.pathfinder.setGoal(null)
        resolve()
      }
      const onTick = () => {
        tick++
        if (fighting !== target || !target.isValid || Date.now() - start > maxMs || bot.health <= minHealth) return done()
        if (!animal && tick % 5 === 0) {
          const here = bot.entity.position
          const dTarget = target.position.distanceTo(here)
          const closest = Object.values(bot.entities)
            .filter((e) => e !== bot.entity && e !== target && e.isValid && e.name !== 'creeper' &&
              ((e.type === 'hostile' && !NEUTRAL.includes(e.name)) || isProvoked(e)) && e.position.distanceTo(here) < 3.5)
            .sort((a, b) => a.position.distanceTo(here) - b.position.distanceTo(here))[0]
          const justHit = tick - hurtAt < 20
          if (closest && ((justHit && dTarget > 3.5) || (closest.position.distanceTo(here) < 2.2 && dTarget > 4))) {
            console.log(`[bot] The ${closest.name} next to me is attacking me, turning to it (leaving the ${target.name})`)
            target = closest
            fighting = closest
            if (chasing) { bot.pathfinder.setGoal(null); chasing = false }
          }
        }
        // Something else (digging, building, auto-tool) can swap what it holds: put the weapon back.
        if (tick % 10 === 0) equipBestWeapon().catch(() => {})
        // Switching what it holds starts the charge-up again (in the game too).
        const nowHeld = bot.heldItem ? bot.heldItem.name : ''
        if (nowHeld !== heldName) { heldName = nowHeld; lastHit = tick }
        const me = bot.entity.position
        const d = Math.hypot(target.position.x - me.x, target.position.z - me.z)
        const dy = target.position.y - me.y
        // Out of reach: chase it with the path-finder.
        if (d > 3.4 || Math.abs(dy) > 2.5) {
          if (!chasing) {
            bot.clearControlStates()
            shield(false)
            bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true)
            chasing = true
          }
          // Walking up to an archer: shield up the whole way (Faze: "shield for skeletons, they have bows").
          // It walks slower with it raised, but it walks straight at the skeleton, so the arrows hit the shield.
          shield(BOWS.includes(target.name))
          return
        }
        if (chasing) { bot.pathfinder.setGoal(null); chasing = false }
        bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true).catch(() => {})
        const charged = tick - lastHit >= cooldownTicks()
        const almost = tick - lastHit >= cooldownTicks() - 3
        // Keep its distance: close in beyond 3 blocks, back off within 1.8 (slimes split, chase those).
        // A creeper: hit it (a sprinting hit knocks it back, which stops its fuse) and back straight off again
        // until the weapon has charged (Faze's list #4: it ran from every creeper, 25 times in one night).
        const creeper = target.name === 'creeper'
        const backingOff = creeper && tick - lastHit < cooldownTicks() - 2
        bot.setControlState('forward', !backingOff && d > 2.9)
        bot.setControlState('back', backingOff || (d < 1.8 && target.name !== 'slime' && !animal))
        // Side-step while the weapon recharges.
        if (!animal && !almost && tick >= strafeUntil) {
          strafe = [null, 'left', 'right'][Math.floor(Math.random() * 3)]
          strafeUntil = tick + 8 + Math.floor(Math.random() * 12)
        }
        bot.setControlState('left', !almost && strafe === 'left')
        bot.setControlState('right', !almost && strafe === 'right')
        // Shield up while waiting, down just before striking.
        shield(!animal && !almost)
        // A critical hit needs it to be falling, and not sprinting (sprinting turns it into a knock-back hit).
        // A jump takes about 6 ticks to start falling, so it jumps that long before the weapon is charged and
        // strikes on the way down the moment it is: fast weapons (the hand, 5 ticks) jump right after a hit,
        // slow ones (axes, 25 ticks) wait. It used to jump only once charged, which wasted time with slow
        // weapons and let the fall end before the hit with fast ones.
        const head = bot.blockAt(me.offset(0, 2.2, 0))
        const canJump = !animal && !creeper && !bot.entity.isInWater && !bot.entity.isInLava && head && head.boundingBox === 'empty'
        const sinceHit = tick - lastHit
        if (canJump && jumpedAt < 0 && bot.entity.onGround && sinceHit >= cooldownTicks() - 6) {
          bot.setControlState('sprint', false)
          bot.setControlState('jump', true)
          jumpedAt = tick
          return
        }
        if (jumpedAt >= 0) bot.setControlState('jump', false)
        if (!charged) return
        if (jumpedAt >= 0) {
          const falling = !bot.entity.onGround && bot.entity.velocity.y < -0.08
          // Landed before it was charged (or never left the ground): jump again next tick.
          if (bot.entity.onGround && tick - jumpedAt > 2) { jumpedAt = -1; return }
          if (!falling && tick - jumpedAt < 12) return
        } else {
          bot.setControlState('sprint', true) // no crit: a sprinting hit knocks it back further
        }
        const crit = jumpedAt >= 0 && !bot.entity.onGround && bot.entity.velocity.y < 0
        bot.attack(target)
        hits++
        if (crit) crits++
        lastHit = tick
        jumpedAt = -1
        bot.setControlState('sprint', false)
      }
      bot.on('physicsTick', onTick)
      bot.once('death', done)
      const guard = setTimeout(done, maxMs + 2000) // in case the game ticks stop (e.g. disconnected)
    })
    if (fighting === target) fighting = null
    fightStats.hits += hits
    fightStats.crits += crits
    if (hits > 0 && !animal) console.log(`[bot] ${hits} hits on the ${target.name}, ${crits} of them critical`)
    if (!target.isValid) {
      await sleep(600) // let the loot drop
      await pickUpNearbyItems()
    }
  }
  const stopFighting = () => { fighting = null }

  // Several monsters at once (within `range`): too many to take on without good armour.
  function hostilesAround (range = 10) {
    const me = bot.entity.position
    return Object.values(bot.entities).filter((e) => e !== bot.entity && e.type === 'hostile' &&
      !NEUTRAL.includes(e.name) && e.position.distanceTo(me) < range).length
  }

  // ---------- getting unstuck ----------
  // Walk to any spot at least `distance` blocks away (Mindcraft's moveAway, MIT licence).
  // Shut in a building it may not break (a village house: it respawns in its village bed there). The
  // path-finder found no way out ("No path to the goal" for minutes: the village blocks round it can't be
  // broken and the drop outside the door threw it). So: walk to the nearest wooden door, open it and walk
  // straight on through it by itself, 3 blocks out the other side.
  async function leaveBuilding () {
    const me = bot.entity.position
    const door = bot.findBlock({ matching: (b) => /_door$/.test(b.name) && !b.name.startsWith('iron'), maxDistance: 8 })
    if (!door) return false
    const bottom = door.getProperties().half === 'upper' ? door.position.offset(0, -1, 0) : door.position
    // Which way is out: from the bot through the door, along the door's axis (doors face along x or z).
    const dx = bottom.x + 0.5 - me.x
    const dz = bottom.z + 0.5 - me.z
    const axis = ['north', 'south'].includes(bot.blockAt(bottom).getProperties().facing) ? 'z' : 'x'
    const dir = axis === 'z' ? new Vec3(0, 0, Math.sign(dz) || 1) : new Vec3(Math.sign(dx) || 1, 0, 0)
    const inside = bottom.minus(dir)
    const out = bottom.plus(dir.scaled(3))
    console.log(`[bot] Shut in a building, going out through the door at ${bottom}`)
    try { await bot.pathfinder.goto(new goals.GoalBlock(inside.x, inside.y, inside.z), 8000) } catch (err) { /* close enough, try anyway */ }
    const d = bot.blockAt(bottom)
    if (d && d.getProperties().open !== true) { await bot.activateBlock(d).catch(() => {}); await sleep(300) }
    const start = bot.entity.position.clone()
    await bot.lookAt(out.offset(0.5, 1.6, 0.5), true)
    bot.setControlState('forward', true)
    for (let t = 0; t < 40 && bot.entity.position.distanceTo(start) < 3.5; t++) {
      await bot.lookAt(out.offset(0.5, 1.6, 0.5), true)
      bot.setControlState('jump', bot.entity.isCollidedHorizontally)
      await sleep(100)
    }
    bot.clearControlStates()
    const ok = bot.entity.position.distanceTo(start) >= 2.5
    console.log(ok ? "[bot] I'm out of the building" : "[bot] Couldn't get out through the door")
    return ok
  }

  async function moveAway (distance = 5) {
    const p = bot.entity.position.clone()
    try {
      await bot.pathfinder.goto(new goals.GoalInvert(new goals.GoalNear(p.x, p.y, p.z, distance)), 12000)
    } catch (err) { /* checked below */ }
    const moved = bot.entity.position.distanceTo(p)
    if (moved >= 2) return true
    // Still boxed in: dig out the blocks in front of its feet and head in a random direction, then step there.
    const [dx, dz] = [[1, 0], [-1, 0], [0, 1], [0, -1]][Math.floor(Math.random() * 4)]
    const feet = p.floored()
    for (const dy of [1, 0]) {
      const b = bot.blockAt(feet.offset(dx, dy, dz))
      if (b && b.boundingBox === 'block' && b.diggable && !reserved(b.position) && safeToMine(b)) await bot.dig(b, true).catch(() => {})
    }
    try { await bot.pathfinder.goto(new goals.GoalBlock(feet.x + dx, feet.y, feet.z + dz), 5000) } catch (err) { }
    return bot.entity.position.distanceTo(p) >= 1
  }

  // ---------- a block in the way ----------
  // Walking somewhere but pressed against a block and not moving for 3 s (Faze: "stuck because a block is
  // blocking the path"; the path-finder kept planning through it and the bot pushed against it until the
  // 20 s stuck check, again and again). Break what is in front of its feet and head, then let it walk on.
  // How long to wait before breaking it is an experiment: it learns by itself which wait gets it moving
  // again (scored by whether it got 2 blocks further in the 5 s after breaking).
  let blockedSince = 0
  let clearing = false
  let blockWait = 3
  setInterval(async () => {
    if (clearing || climbingTree || !bot.entity || !bot.pathfinder.goal || bot.targetDigBlock || inWater() || sheltered) { blockedSince = 0; return }
    const v = bot.entity.velocity
    const pushing = bot.entity.isCollidedHorizontally && Math.hypot(v.x, v.z) < 0.03
    if (!pushing) { blockedSince = 0; return }
    if (!blockedSince) { blockedSince = Date.now(); blockWait = tuner ? tuner.choose('seconds to wait before breaking a block in my way', [1.5, 3, 5]) : 3; return }
    if (Date.now() - blockedSince < blockWait * 1000) return
    blockedSince = 0
    clearing = true
    try {
      const yaw = bot.entity.yaw
      const dx = -Math.sin(yaw)
      const dz = -Math.cos(yaw)
      const p = bot.entity.position
      // The block it's facing (one step ahead, on the main direction it's walking).
      const ahead = Math.abs(dx) > Math.abs(dz)
        ? p.floored().offset(Math.sign(dx), 0, 0)
        : p.floored().offset(0, 0, Math.sign(dz))
      const inWay = [ahead.offset(0, 1, 0), ahead, p.floored().offset(0, 2, 0)]
        .map((q) => bot.blockAt(q))
        .filter((b) => b && b.boundingBox === 'block' && b.diggable && !reserved(b.position) && !isVillageBuilt(b) &&
          safeToMine(b) && !touchesLava(b.position) && !touchesWater(b.position))
      // (The one above its head only matters when the block ahead is a step up it can't jump onto.)
      const blocks = inWay.filter((b, i) => i < 2 || inWay.some((o) => o.position.equals(ahead)))
      if (blocks.length === 0) return
      console.log(`[bot] ${blocks.map((b) => b.name).join(' and ')} in my way, breaking ${blocks.length > 1 ? 'them' : 'it'}`)
      for (const b of blocks) await bot.dig(b, true).catch(() => {})
      const from = bot.entity.position.clone()
      const wait = blockWait
      setTimeout(() => {
        if (tuner && bot.entity) tuner.reward('seconds to wait before breaking a block in my way', wait, bot.entity.position.distanceTo(from) >= 2 ? 1 : 0)
      }, 5000)
    } finally {
      clearing = false
    }
  }, 500)

  // ---------- placing blocks ----------
  // Before placing a block at `pos`: step back if the bot is (nearly) standing in that spot (the server refuses
  // a block that overlaps the player) and walk closer if it is out of reach.
  // Adapted from Mindcraft's placeBlock (MIT licence).
  async function makeRoomToPlace (pos) {
    const me = bot.entity.position
    const w = (bot.physics.playerHalfWidth || 0.3) + 0.1
    const overlaps = pos.x < me.x + w && pos.x + 1 > me.x - w && pos.z < me.z + w && pos.z + 1 > me.z - w &&
      pos.y < me.y + 1.9 && pos.y + 1 > me.y - 0.1
    if (overlaps) {
      console.log(`[bot] Stepping out of the way to place a block at ${pos}`)
      await bot.pathfinder.goto(new goals.GoalInvert(new goals.GoalNear(pos.x, pos.y, pos.z, 2)), 8000).catch(() => {})
    }
    const eye = bot.entity.position.offset(0, 1.62, 0)
    if (eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4.5) {
      await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3)).catch(() => {})
    }
  }

  // ---------- torches ----------
  // Put a torch down in dark places (caves, tunnels, at night), when it has torches to spare and none is
  // within 6 blocks; at most one every 5 s. Adapted from Mindcraft's torch_placing mode (MIT licence).
  let lastTorch = 0
  let torchReserve = () => 0
  const setTorchReserve = (fn) => { torchReserve = fn }
  // Mineflayer reports light level 0 everywhere on this server (even at noon), so "dark" means
  // "underground": rock or dirt overhead within 24 blocks (tree leaves and logs don't count).
  function isDark () {
    const head = bot.entity.position.floored().offset(0, 2, 0)
    for (let dy = 0; dy < 24; dy++) {
      const b = bot.blockAt(head.offset(0, dy, 0))
      if (!b) return false
      if (b.boundingBox !== 'block' || b.name.includes('leaves') || isLog(b.name)) continue
      return true
    }
    return false
  }
  async function lightUp () {
    if (Date.now() - lastTorch < 5000) return false
    if (count('torch') <= torchReserve()) return false
    if (bot.entity.isInWater || !bot.entity.onGround) return false
    const feet = bot.entity.position.floored()
    const here = bot.blockAt(feet)
    const below = bot.blockAt(feet.offset(0, -1, 0))
    if (!here || (here.name !== 'air' && here.name !== 'cave_air')) return false
    if (!below || below.boundingBox !== 'block' || below.name.includes('leaves') || reserved(feet)) return false
    if (!isDark()) return false
    const torchIds = ['torch', 'wall_torch'].map((n) => reg().blocksByName[n]?.id).filter((id) => id !== undefined)
    if (bot.findBlock({ matching: torchIds, maxDistance: 6 })) return false
    lastTorch = Date.now()
    try {
      await bot.equip(bot.inventory.items().find((i) => i.name === 'torch'), 'hand')
      await bot.placeBlock(below, new Vec3(0, 1, 0))
      console.log(`[bot] Placed a torch at ${feet} (dark here)`)
      return true
    } catch (err) {
      return false
    }
  }

  // Run until the monster is `distance` blocks away, hitting back if it still gets within 3 blocks
  // (that part adapted from Mindcraft's avoidEnemies, MIT licence). It runs to a spot 16 blocks away from
  // the monster, re-aimed every 1.5 s as it moves. It used to ask the path-finder to "get away from it"
  // (an inverted follow goal), which can take a while to plan: the bot stood still meanwhile and a creeper
  // blew it up. Now it sprints straight away by itself
  // first, and whenever it stops moving for half a second it sprints and jumps away by itself again
  // (turning a bit each time, in case something is in the way). A creeper that catches up anyway gets a
  // sprinting hit (knocks it back so it explodes further away), or the shield if it has one.
  async function flee (from, distance = 24) {
    const start = Date.now()
    let turn = 0
    const away = () => {
      const me = bot.entity.position
      let dx = me.x - from.position.x
      let dz = me.z - from.position.z
      const len = Math.hypot(dx, dz) || 1
      dx /= len; dz /= len
      const c = Math.cos(turn)
      const sn = Math.sin(turn)
      return { x: dx * c - dz * sn, z: dx * sn + dz * c }
    }
    // Is it safe to run this way? Not off a ledge (it ran off one in a cave and fell to its death) or into lava.
    const safeWay = (dir) => {
      const me = bot.entity.position
      for (const step of [1, 2, 3]) {
        const col = me.offset(dir.x * step, 0, dir.z * step).floored()
        let ground = null
        for (let dy = 0; dy >= -4; dy--) {
          const b = bot.blockAt(col.offset(0, dy, 0))
          if (!b) return true // not loaded: can't tell
          if (b.name.includes('lava')) return false
          if (b.boundingBox === 'block' || b.name.includes('water')) { ground = dy; break }
        }
        if (ground === null) return false // a drop of more than 4 blocks
      }
      return true
    }
    async function sprintAway (ms) {
      bot.pathfinder.setGoal(null)
      const me = bot.entity.position
      for (let t = 0; t < 7 && !safeWay(away()); t++) turn = turn > 0 ? -turn - 0.8 : -turn + 0.8 // try another way
      const dir = away()
      await bot.lookAt(me.offset(dir.x * 5, 1.6, dir.z * 5), true).catch(() => {})
      bot.setControlState('forward', true)
      bot.setControlState('sprint', true)
      bot.setControlState('jump', true)
      await sleep(ms)
      bot.clearControlStates()
    }
    const planRun = () => {
      const me = bot.entity.position
      const dir = away()
      bot.pathfinder.setGoal(new goals.GoalNearXZ(me.x + dir.x * 16, me.z + dir.z * 16, 3), true)
    }
    try {
      await sprintAway(700) // go now, plan later
      planRun()
      let lastPos = bot.entity.position.clone()
      let still = 0
      let lastPlan = Date.now()
      while (from.isValid && Date.now() - start < 30000) {
        await sleep(250)
        const me = bot.entity.position
        const d = from.position.distanceTo(me)
        if (d > distance) break
        if (d < 3.2 && from.name === 'creeper') {
          if (hasShield()) {
            // Too close to outrun it: face it behind the shield (blocks the blast).
            bot.pathfinder.setGoal(null)
            await bot.lookAt(from.position.offset(0, 1, 0), true).catch(() => {})
            shield(true)
            await sleep(1800)
            shield(false)
          } else {
            // Knock it back with a sprinting hit, then keep running.
            await equipBestWeapon().catch(() => {})
            await bot.lookAt(from.position.offset(0, 1, 0), true).catch(() => {})
            bot.setControlState('sprint', true)
            bot.attack(from)
            console.log('[bot] Knocked the creeper back')
          }
          await sprintAway(600)
          planRun()
          lastPlan = Date.now()
        } else if (d < 3 && from.name !== 'creeper') {
          await equipBestWeapon().catch(() => {})
          bot.attack(from)
        }
        // Not moving: run by itself for a moment, a bit to the side each time.
        if (me.distanceTo(lastPos) < 0.3) still++
        else still = 0
        lastPos = me.clone()
        if (still >= 2) {
          turn = turn > 0 ? -turn - 0.5 : -turn + 0.5
          if (Math.abs(turn) > 1.6) turn = 0
          await sprintAway(800)
          planRun()
          lastPlan = Date.now()
          still = 0
        } else if (Date.now() - lastPlan > 1500) {
          planRun() // re-aim: the monster moves too
          lastPlan = Date.now()
        }
      }
    } finally {
      bot.clearControlStates()
      bot.pathfinder.setGoal(null)
    }
  }

  // ---------- night shelter ----------
  // Minecraft time: night (when monsters spawn) is roughly 13000-23000.
  // From sunset (12600, when beds work) until the sun is well up again: it heads in a bit before the monsters come.
  const isNight = () => bot.time.timeOfDay >= 12600 && bot.time.timeOfDay < 23300
  let sheltered = false
  const SHELTER_BLOCKS = ['dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite', 'sandstone', 'oak_planks']
  // The 3 blocks to dig must be diggable, and the 4th (the floor) solid; no caves, water or lava.
  const unsafeBelow = (b) => !b || b.boundingBox !== 'block' || b.name.includes('water') ||
    b.name.includes('lava') || !b.diggable

  // Stay in the shelter until morning (or until hungry, hurt or short of air). With a pickaxe it keeps
  // working meanwhile: it mines a tunnel from the shelter (see nightTunnel).
  // Hurt is a reason to stay in, not to leave (Faze's list #1: it climbed out at night with 4 health 63 times
  // and died). It only leaves for air, or when it's hungry with nothing to eat (to go and find food).
  // Faze: stay in until the sun is fully up (time 0, not 23300, when it climbed out into the last monsters),
  // and only open up when no monster is within 8 blocks (walls or not: they're waiting right outside).
  // After sunrise it waits for monsters to burn or wander off. With a weapon it gives up waiting after 10
  // minutes and goes out to fight; without one it waits until they're gone (a husk killed it in the test
  // when it opened up after 3 minutes). Hunger still lets it out (see shelterOk).
  const beforeSunrise = () => bot.time.timeOfDay >= 12600 // from sunset until the day counter rolls over to 0
  const monsterWithin = (range) => Object.values(bot.entities).some((e) => e !== bot.entity && e.type === 'hostile' &&
    !NEUTRAL.includes(e.name) && e.position.distanceTo(bot.entity.position) < range)
  let sunUpSince = 0
  function stayInForNow () {
    if (beforeSunrise()) { sunUpSince = 0; return true }
    if (!monsterWithin(8)) return false
    if (!sunUpSince) { sunUpSince = Date.now(); console.log('[bot] The sun is up but a monster is right outside, waiting a bit') }
    return !bestWeapon() || Date.now() - sunUpSince < 10 * 60000
  }
  const shelterOk = () => stayInForNow() && (bot.food >= 6 || hasFood()) && !needsAir() && !(airLevel() <= 2)
  // Eat inside the shelter: when hungry, and when hurt (health only comes back with food at 18 or more).
  async function eatInShelter () {
    if (hasFood() && (bot.food < 14 || (bot.health < 18 && bot.food < 20))) await eat().catch(() => {})
  }
  async function waitInShelter () {
    sheltered = true
    sunUpSince = 0
    try {
      // Air can run low in the hole without the bot counting as "in water" (seen: 20 -> 6 one night): get out
      // before it drowns. (Only when nearly out: the reading jumps around, it once said 302.)
      // Faze: "i don't need it to make a tunnel every time it's dark". The tunnel went down to y 16 every night,
      // so every morning it woke up deep in the caves and spent the day (and the next night) down there.
      if (NIGHT_TUNNEL && shelterOk()) await nightTunnel().catch((err) => console.log(`[bot] Stopped night mining: ${err.message}`))
      const d0 = deathCount
      while (shelterOk() && deathCount === d0) { await eatInShelter(); await sleep(1000) }
      if (deathCount !== d0) { sheltered = false; throw new Error('I died in my shelter') }
      if (!beforeSunrise()) console.log(`[bot] Sun is fully up (time ${bot.time.timeOfDay}), ${monsterWithin(8) ? 'monster still near but I waited long enough' : 'no monster within 8 blocks'}: opening my shelter`)
      if (beforeSunrise()) console.log(`[bot] Leaving my shelter at night: food ${bot.food}, health ${Math.round(bot.health)}, air ${airLevel()}${needsAir() ? ' (needs air)' : ''}`)
      if (airLevel() <= 2) console.log(`[bot] Running out of air in my shelter (${airLevel()}/20), climbing out`)
    } finally {
      sheltered = false
    }
  }

  // Night work: from inside the shelter, mine a closed tunnel (1 wide, 2 high) and take the ores it passes.
  // Above y 20 it goes down like a staircase (iron is most common around y 16), then straight on.
  // Every block it digs is checked first: if digging it would open into a cave, water, lava or the open
  // air, or bring sand/gravel down, it doesn't dig it and turns another way. So the tunnel stays shut and
  // monsters can't get in (torches keep any from spawning inside). Up to 64 steps a night.
  const NIGHT_TUNNEL = false // (turned off for Faze; set to true to mine a tunnel from the shelter again)
  const ORE_RE = /_ore$|^ancient_debris$/
  const isAirName = (n) => n === 'air' || n === 'cave_air' || n === 'void_air'
  // Uses left in its best pickaxe (0 with none); toolUsesLeft('_axe') for axes and so on.
  const usesLeft = (i) => (i.maxDurability || bot.registry.itemsByName[i.name]?.maxDurability || 0) - (i.durabilityUsed || 0)
  const pickaxeUsesLeft = () => toolUsesLeft('_pickaxe')
  function toolUsesLeft (suffix) {
    let best = 0
    for (const i of bot.inventory.items()) {
      if (!i.name.endsWith(suffix)) continue
      const max = i.maxDurability || bot.registry.itemsByName[i.name].maxDurability
      best = Math.max(best, max - (i.durabilityUsed || 0))
    }
    return best
  }
  // A night tunnel wears the pickaxe out: stop while it still has enough uses left to dig its way back out
  // (it broke both its pickaxes one night and woke up at y 49 punching stone by hand).
  const TUNNEL_SPARE_USES = 15

  let tuner = null // the learning module's experiments (set by the brain)
  async function nightTunnel () {
    if (pickaxeUsesLeft() <= TUNNEL_SPARE_USES) return
    // Experiment: how long a tunnel to dig in one night (scored by ores found per block dug).
    const maxSteps = tuner ? tuner.choose('night tunnel length', [32, 64, 96]) : 64
    const key = (p) => `${p.x},${p.y},${p.z}`
    const start = bot.entity.position.floored()
    const open = new Set() // the shelter and the tunnel so far: their air is fine
    for (let dy = -1; dy <= 3; dy++) open.add(key(start.offset(0, dy, 0)))
    // Would digging these cells open the tunnel to the outside (or flood it)?
    const opensUp = (cells) => {
      const mine = new Set(cells.map(key))
      for (const c of cells) {
        const b = bot.blockAt(c)
        if (!b || b.name.includes('water') || b.name.includes('lava') || (!isAirName(b.name) && !b.diggable)) return true
        for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
          const np = c.offset(x, y, z)
          if (open.has(key(np)) || mine.has(key(np))) continue
          const nb = bot.blockAt(np)
          if (!nb || isAirName(nb.name) || nb.boundingBox !== 'block' || nb.name.includes('water') || nb.name.includes('lava')) return true
          if (y === 1 && /sand|gravel|powder/.test(nb.name)) return true // would fall in
        }
      }
      return false
    }
    const digCell = async (c) => {
      const b = bot.blockAt(c)
      if (b && b.boundingBox === 'block') await bot.dig(b, true)
      open.add(key(c))
    }
    let dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]].sort(() => Math.random() - 0.5)
    let steps = 0
    let ores = 0
    let blocked = 0
    let digErrors = 0
    console.log('[bot] Mining a tunnel from my shelter while it is night')
    // Not while hurt: it rests in the shelter instead (a tunnel can open into a cave full of monsters).
    while (shelterOk() && bot.health > 10 && steps < maxSteps && blocked < 4 && bot.inventory.emptySlotCount() >= 2) {
      await eatInShelter()
      if (pickaxeUsesLeft() <= TUNNEL_SPARE_USES) { console.log('[bot] My pickaxe is nearly worn out, stopping the tunnel'); break }
      const enemy = nearestHostile(4)
      if (enemy) {
        // No sword or axe: never start a fight at night (Faze), stop digging and stay shut in where it is.
        if (!bestWeapon()) { console.log(`[bot] ${enemy.name} near my tunnel and I have no weapon: stopping and staying shut in`); break }
        await fight(enemy, 15000).catch(() => {}); continue
      }
      const feet = bot.entity.position.floored()
      const [dx, dz] = dirs[0]
      const down = feet.y > 20
      const ahead = feet.offset(dx, down ? -1 : 0, dz)
      const cells = down ? [ahead, ahead.offset(0, 1, 0), ahead.offset(0, 2, 0)] : [ahead, ahead.offset(0, 1, 0)]
      if (opensUp(cells)) { // (this also checks the floor it will stand on)
        dirs = [...dirs.slice(1), dirs[0]] // try the next direction
        blocked++
        continue
      }
      blocked = 0
      try {
        for (const c of cells) await digCell(c)
        digErrors = 0
      } catch (err) {
        // e.g. "Digging aborted" when a block next to it changed: look again and carry on.
        if (++digErrors >= 3) throw err
        await sleep(500)
        continue
      }
      await bot.pathfinder.goto(new goals.GoalBlock(ahead.x, ahead.y, ahead.z)).catch(() => {})
      if (!bot.entity.position.floored().equals(ahead)) { dirs = [...dirs.slice(1), dirs[0]]; blocked++; continue }
      steps++
      // Ores in the tunnel walls, floor or ceiling around it: take them if that doesn't open anything up.
      for (const c of [ahead, ahead.offset(0, 1, 0)]) {
        for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
          const op = c.offset(x, y, z)
          const ore = bot.blockAt(op)
          if (!ore || !ORE_RE.test(ore.name) || open.has(key(op))) continue
          const tool = bot.pathfinder.bestHarvestTool(ore)
          if (ore.harvestTools && !(tool && ore.harvestTools[tool.type])) continue // e.g. iron with a wooden pickaxe
          if (opensUp([op])) continue
          await bot.dig(ore, true).catch(() => {})
          open.add(key(op))
          ores++
          console.log(`[bot] Found ${ore.name} in the tunnel`)
        }
      }
      await pickUpNearbyItems().catch(() => {})
      if (steps % 6 === 0) await lightUp().catch(() => {})
    }
    console.log(`[bot] Night mining: ${steps} blocks of tunnel, ${ores} ores${blocked >= 4 ? ' (no safe way on)' : ''}`)
    // Only a real try counts (it dug a fair way, or used up its length); an ore every 8 blocks scores 1.
    if (tuner && (steps >= 16 || steps >= maxSteps)) tuner.reward('night tunnel length', maxSteps, bot.health <= 0 ? 0 : Math.min(1, ores / steps * 8))
  }

  // Fill the open spaces around the bot (4 sides at feet and head height, and above its head) with dirt,
  // cobblestone or planks, each placed against a solid block next to it.
  async function sealInPlace (feet) {
    // Stand in the middle of the block first: half in the next block, the server refuses to put a block there.
    // (The path-finder counts any spot in the block as there, so it steps to the middle by itself.)
    const centre = feet.offset(0.5, 0, 0.5)
    const off = () => Math.hypot(bot.entity.position.x - centre.x, bot.entity.position.z - centre.z)
    for (let t = 0; t < 15 && off() > 0.15; t++) {
      await bot.lookAt(centre.offset(0, bot.entity.height * 0.9, 0), true)
      bot.setControlState('forward', true)
      bot.setControlState('sneak', true) // slow: don't overshoot
      await sleep(50)
      bot.clearControlStates()
    }
    const spots = []
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) spots.push(feet.offset(dx, 0, dz), feet.offset(dx, 1, dz))
    spots.push(feet.offset(0, 2, 0))
    const faces = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
    let open = 0
    for (let round = 0; round < 3; round++) { // more rounds: in an open cave the head-height blocks need the feet ones first, the roof needs those
      open = 0
      for (const spot of spots) {
        const here = bot.blockAt(spot)
        if (!here || here.boundingBox === 'block') continue
        open++
        const item = bot.inventory.items().find((i) => SHELTER_BLOCKS.includes(i.name))
        if (!item) break
        for (const [x, y, z] of faces) {
          const ref = bot.blockAt(spot.offset(x, y, z))
          if (!ref || ref.boundingBox !== 'block') continue
          try {
            await bot.equip(item, 'hand')
            await bot.lookAt(spot.offset(0.5, 0.5, 0.5), true)
            await bot.placeBlock(ref, new Vec3(-x, -y, -z))
            open--
            break
          } catch (err) {
            if (bot.blockAt(spot)?.boundingBox === 'block') { open--; break }
          }
        }
      }
      if (!open) break
    }
    return open
  }

  // In an open cave the gaps can't all be closed (nothing to place the blocks against). Instead, dig two
  // blocks into the cave wall (where the rock is solid all round, so the pocket opens into nothing), step
  // in and close the way in behind it.
  async function burrowIntoWall () {
    const feet = bot.entity.position.floored()
    const solidRock = (pos) => { const b = bot.blockAt(pos); return !!b && b.boundingBox === 'block' && b.diggable && quickToDig(b) && !/water|lava|sand|gravel/.test(b.name) }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const cells = [1, 2].flatMap((k) => [feet.offset(dx * k, 0, dz * k), feet.offset(dx * k, 1, dz * k)])
      if (!cells.every(solidRock)) continue
      // Everything around the pocket (except the way in) must be solid too.
      const inPocket = (pos) => cells.some((c) => c.equals(pos))
      let ok = true
      for (const c of cells) {
        for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
          const np = c.offset(x, y, z)
          if (inPocket(np) || np.equals(feet) || np.equals(feet.offset(0, 1, 0))) continue
          const nb = bot.blockAt(np)
          if (!nb || nb.boundingBox !== 'block' || /water|lava/.test(nb.name)) { ok = false; break }
        }
        if (!ok) break
      }
      if (!ok) continue
      console.log('[bot] This cave is too open, digging into the wall for the night')
      for (const c of cells) await bot.dig(bot.blockAt(c), true)
      const inside = feet.offset(dx * 2, 0, dz * 2)
      await bot.pathfinder.goto(new goals.GoalBlock(inside.x, inside.y, inside.z), 10000)
      return (await sealInPlace(inside)) === 0 ? inside : null
    }
    return null
  }

  // No house yet at nightfall: dig 3 blocks down, close the hole above, wait for morning, climb out.
  async function nightShelter () {
    if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name))) {
      // e.g. just respawned with empty pockets: grab a couple of dirt blocks for the roof first.
      await collect((n) => n === 'dirt' || n === 'grass_block' || n === 'coarse_dirt', 2, 16)
      // Desert (new world: no dirt anywhere near): sandstone or stone, with a pickaxe.
      if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name)) && pickaxeUsesLeft() > 3) {
        await collect((n) => n === 'sandstone' || n === 'stone', 2, 16).catch(() => {})
      }
      if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name))) throw new Error('no dirt or cobblestone to make a shelter roof')
    }
    bot.pathfinder.setGoal(null)
    for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100) // don't measure mid-jump
    // Already underground (e.g. rejoined in last night's hole, or in a cave): don't dig any deeper. Close any
    // open side and the top with blocks where it stands, and wait for morning there.
    const feet = bot.entity.position.floored()
    const solid = (pos) => bot.blockAt(pos)?.boundingBox === 'block'
    const rock = (pos) => solid(pos) && !/leaves|log|wood/.test(bot.blockAt(pos).name) // not a tree overhead
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => solid(feet.offset(dx, 1, dz))).length
    if ([2, 3, 4].some((dy) => rock(feet.offset(0, dy, 0))) && sides >= 2) {
      console.log("[bot] I'm already underground, closing myself in here for the night")
      let here = feet
      let gaps = await sealInPlace(feet)
      if (gaps) {
        const pocket = await burrowIntoWall().catch(() => null)
        if (pocket) { here = pocket; gaps = 0 }
      }
      if (gaps) {
        // Still open (e.g. no wall it can dig into): standing in a dark cave all night isn't safe (seen in
        // Faze's screenshot); dig down where it stands instead, as on the surface.
        console.log(`[bot] Could not close ${gaps} gap(s) around me, digging down instead`)
        return await digDownShelter()
      }
      await waitInShelter()
      say('Good morning! Back to work.')
      const lid = bot.blockAt(here.offset(0, 2, 0))
      if (lid && lid.diggable && lid.boundingBox === 'block') await bot.dig(lid, true).catch(() => {})
      // Faze: "for some reason it always goes in the cave": a night underground meant a whole day in the caves.
      // In the morning (not when it had to come out at night for air or food) it goes back up first.
      if (!beforeSunrise() && !openSky(bot.entity.position)) {
        console.log('[bot] Morning: going back up to the surface')
        await climbOutSafely().catch(() => {})
      }
      return
    }
    return digDownShelter()
  }

  // Badly hurt underground with nothing to eat (Faze: it kept exploring caves at 2 hearts and died): close
  // itself in right where it stands and rest. Health only comes back by itself with the food bar at 18+, so
  // it waits until it's at 16 health; if it can't heal (hungry), it waits until no monster is within 16 blocks
  // (at least 30 s), then comes out to go and find food. At night it stays in until morning, as in a shelter.
  async function restUnderground () {
    bot.pathfinder.setGoal(null)
    for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100)
    if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name))) {
      await collect((n) => n === 'stone' || n === 'deepslate' || n === 'dirt', 3, 6).catch(() => {})
    }
    console.log(`[bot] Badly hurt underground (health ${Math.round(bot.health)}, food ${bot.food}, nothing to eat): walling myself in here to rest`)
    let here = bot.entity.position.floored()
    let gaps = await sealInPlace(here)
    if (gaps) {
      const pocket = await burrowIntoWall().catch(() => null)
      if (pocket) { here = pocket; gaps = 0 }
    }
    if (gaps) {
      // Too open to wall in (nothing to put the blocks against): dig 2 blocks straight down where it stands
      // (if the ground is solid and dry) and close the top; the rock all round is the wall.
      const feet = bot.entity.position.floored()
      const below = [1, 2, 3].map((i) => bot.blockAt(feet.offset(0, -i, 0)))
      // (Never under its house: holes it dug there became gaps in the floor that it then had to fill.)
      if (below.every((b) => !unsafeBelow(b) && !reserved(b.position)) && !below.slice(0, 2).some((b) => /sand|gravel/.test(b.name))) {
        console.log(`[bot] Could not close ${gaps} gap(s) around me, digging down 2 blocks to rest instead`)
        for (const b of below.slice(0, 2)) { await bot.dig(b, true); await sleep(600) }
        for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100)
        here = bot.entity.position.floored()
        gaps = await sealInPlace(here)
      }
    }
    if (gaps) throw new Error(`could not wall myself in (${gaps} gaps)`)
    say("I'm badly hurt, resting here behind a wall.")
    const start = Date.now()
    const startHealth = bot.health
    sheltered = true
    try {
      const airOk = () => !needsAir() && airLevel() > 2
      const canHeal = () => bot.food >= 18 || hasFood()
      const d0 = deathCount
      while (airOk() && Date.now() - start < 8 * 60000) {
        if (deathCount !== d0) throw new Error('I died while resting')
        await eatInShelter()
        if (beforeSunrise() || isNight()) { await sleep(1000); continue } // night: stay in like a shelter
        if (canHeal() && bot.health < 16) { await sleep(1000); continue }
        if (Date.now() - start < 30000 || monsterWithin(16)) { await sleep(1000); continue }
        break
      }
      console.log(`[bot] Done resting: health ${Math.round(startHealth)} -> ${Math.round(bot.health)} in ${Math.round((Date.now() - start) / 1000)} s${monsterWithin(8) ? ' (a monster is still near)' : ''}`)
    } finally {
      sheltered = false
    }
    const lid = bot.blockAt(here.offset(0, 2, 0))
    if (lid && lid.diggable && lid.boundingBox === 'block' && airOkAbove(here)) await bot.dig(lid, true).catch(() => {})
  }
  // Only open the roof if there's no water or lava right above it.
  const airOkAbove = (here) => !/water|lava/.test(bot.blockAt(here.offset(0, 3, 0))?.name || '')

  async function digDownShelter () {
    const start = bot.entity.position.floored()
    if (reserved(start)) throw new Error('too close to the house to dig a shelter here')
    for (let i = 1; i <= 4; i++) {
      const b = bot.blockAt(start.offset(0, -i, 0))
      if (unsafeBelow(b)) throw new Error(`ground here is not safe to dig into (${b && b.name} ${i} below)`)
      // Stone without a pickaxe takes ~7 s a block by hand (and it stood there punching rock in the dark):
      // find softer ground (dirt, sand, gravel) instead.
      if (i <= 3 && !quickToDig(b)) throw new Error(`ground here is too hard to dig without a pickaxe (${b.name})`)
    }
    // No water or lava next to the hole (or 1 block further out): it would flow in and drown the bot.
    for (let i = 0; i <= 3; i++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          const b = bot.blockAt(start.offset(dx, -i, dz))
          if (b && (b.name.includes('water') || b.name.includes('lava'))) throw new Error(`${b.name} too close to dig a shelter here`)
        }
      }
    }
    say(isNight() ? "It's getting dark, I'm digging a shelter for the night." : "Monsters about, I'm digging in until they're gone.")
    await bot.pathfinder.goto(new goals.GoalBlock(start.x, start.y, start.z)) // stand in the middle of the block
    for (let i = 1; i <= 3; i++) {
      await bot.dig(bot.blockAt(start.offset(0, -i, 0)), true)
      await sleep(700) // fall into the hole
    }
    // Close the hole one block above the bot's head, using a wall of the hole as support.
    let roof = start.offset(0, -1, 0)
    for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100) // wait until it has landed
    let placed = false
    let why = 'no solid wall around the hole'
    for (let attempt = 0; attempt < 3 && !placed; attempt++) {
      if (attempt === 2) {
        // Still open (seen in a village: the ground by the top of the hole wasn't a full block, and a zombie
        // got in at night and killed it): dig one more block down and close it one lower, inside solid ground.
        const below = bot.blockAt(start.offset(0, -4, 0))
        if (!below || unsafeBelow(below) || !below.diggable) break
        await bot.dig(below, true).catch(() => {})
        await sleep(700)
        for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100)
        roof = start.offset(0, -2, 0)
      }
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const wall = bot.blockAt(roof.offset(dx, 0, dz))
        if (!wall || wall.boundingBox !== 'block') continue
        const block = bot.inventory.items().find((i) => SHELTER_BLOCKS.includes(i.name))
        if (!block) { why = 'ran out of blocks'; break }
        try {
          await bot.equip(block, 'hand')
          await bot.lookAt(roof.offset(0.5, 0.5, 0.5), true)
          await bot.placeBlock(wall, new Vec3(-dx, 0, -dz))
          placed = true
          break
        } catch (err) {
          why = err.message // try another wall
          if (bot.blockAt(roof)?.boundingBox === 'block') { placed = true; break } // it went in after all
        }
      }
      if (!placed) await sleep(500)
    }
    if (!placed) {
      // An open hole is a trap at night (monsters drop in and it can't get away): climb out and try elsewhere.
      console.log(`[bot] Could not close the shelter roof (${why}); this spot is not safe, trying another one`)
      await bot.pathfinder.goto(new goals.GoalNear(start.x + 3, start.y, start.z, 1)).catch(() => {})
      throw new Error('shelter roof would not close here, spot not safe')
    }
    console.log('[bot] Sheltered, waiting for morning')
    await waitInShelter()
    say('Good morning! Back to work.')
    const lid = bot.blockAt(roof)
    if (lid && lid.boundingBox === 'block') await bot.dig(lid, true)
    // Walk out; the path-finder digs steps as needed.
    await bot.pathfinder.goto(new goals.GoalNear(start.x + 3, start.y, start.z, 1))
  }

  async function huntForFood (range = 48) {
    const animal = animalNear(range)
    if (!animal) return false
    await ensureWeapon()
    await fight(animal, 20000, 0)
    await sleep(500)
    await pickUpNearbyItems()
    return true
  }

  // ---------- smelting ----------
  // Use any furnace within 32 blocks; otherwise put down the one it carries (or a new one).
  // A furnace it put down itself it picks up again once the smelting is done (Faze: "when all smelting is
  // done he should break the furnace, not make a new one": it left them behind and crafted a new one at
  // the next place). Furnaces it didn't place (the house's, the village's) stay where they are.
  const placedFurnaces = new Set() // "x,y,z"
  async function getFurnace () {
    let furnace = findNear('furnace', 32, 2000)
    if (!furnace) {
      if (count('furnace') === 0) await craft('furnace')
      furnace = await placeBlockNearby('furnace')
      placedFurnaces.add(key(furnace.position))
      nearCache.clear()
    }
    if (bot.entity.position.distanceTo(furnace.position) > 3) await goNear(furnace.position, 2)
    return furnace
  }

  // Smelt up to `amount` of `inputName` (e.g. sand -> glass, oak_log -> charcoal, raw_iron -> iron_ingot).
  // Fuel: coal or charcoal if it has enough to spare (one smelts 8 items), otherwise planks (1.5 items each).
  async function smelt (inputName, amount) {
    const input = bot.inventory.items().find((i) => i.name === inputName)
    if (!input) throw new Error(`no ${inputName} to smelt`)
    amount = Math.min(amount, count(inputName))
    // (Asked to smelt 0 it opened the furnace, "Smelted 0 raw_iron", and did it again 1196 times.)
    if (!(amount > 0)) throw new Error(`nothing to smelt (asked for ${amount} ${inputName})`)
    let fuel = null
    let fuelNeeded = Math.ceil(amount / 8)
    const coal = bot.inventory.items().find((i) => (i.name === 'coal' || i.name === 'charcoal') && i.count >= fuelNeeded + 2)
    if (coal && inputName !== 'oak_log' && !isLog(inputName)) {
      fuel = coal
    } else {
      fuelNeeded = Math.ceil(amount / 1.5) // one plank smelts 1.5 items
      await ensurePlanks(fuelNeeded)
      fuel = bot.inventory.items().find((i) => isPlanks(i.name))
    }
    const block = await getFurnace()
    const furnace = await bot.openFurnace(block)
    let taken = 0
    const outName = { chicken: 'cooked_chicken', beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon', sand: 'glass', raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', raw_copper: 'copper_ingot', cobblestone: 'stone' }[inputName]
    const outBefore = outName ? count(outName) : 0
    try {
      await furnace.putFuel(fuel.type, null, Math.min(fuelNeeded, fuel.count))
      await furnace.putInput(input.type, null, amount)
      const deadline = Date.now() + amount * 11000 + 5000
      while (taken < amount && Date.now() < deadline) {
        await sleep(2000)
        const out = furnace.outputItem()
        if (out) {
          taken += out.count
          await furnace.takeOutput()
        }
      }
      console.log(`[bot] Smelted ${taken} ${inputName}`)
    } finally {
      furnace.close()
    }
    // Taken out of the furnace but not in its bag (the 26.1 inventory bug): it cooked chicken twice, had none,
    // and went hunting at health 2. Rejoining shows the bag as the server has it.
    if (outName && taken > 0) {
      await sleep(1500)
      if (count(outName) <= outBefore) bot.emit('outOfStep', `took ${taken} ${outName} out of the furnace and it never arrived`)
    }
    await pickUpFurnace(block).catch((err) => console.log(`[bot] Couldn't pick up my furnace: ${err.message}`))
  }
  async function pickUpFurnace (block) {
    if (!placedFurnaces.has(key(block.position)) || reserved(block.position)) return
    const b = bot.blockAt(block.position)
    placedFurnaces.delete(key(block.position))
    if (!b || b.name !== 'furnace') return
    if (!canHarvestNow(b)) return // without a pickaxe it would drop nothing: leave it
    const before = count('furnace')
    await sleep(300) // (let the furnace window close properly first)
    await bot.dig(b, true)
    await sleep(2300) // (a dropped item counts once it has lain 2 s)
    await pickUpNearbyItems().catch(() => {})
    if (count('furnace') > before) console.log('[bot] Picked my furnace back up to take it with me')
  }

  // ---------- its own bed ----------
  // Put the bed down next to it (the foot where it looks, the head one block further, both on solid
  // ground with nothing in the way), sleep, and pick the bed up again in the morning.
  async function sleepInOwnBed () {
    const bedItem = bot.inventory.items().find((i) => i.name.endsWith('_bed'))
    if (!bedItem) throw new Error('no bed')
    const base = bot.entity.position.floored()
    const free = (p) => {
      const b = bot.blockAt(p)
      const g = bot.blockAt(p.offset(0, -1, 0))
      return b && (b.name === 'air' || b.name === 'cave_air') && g && g.boundingBox === 'block' && !reserved(p) &&
        bot.blockAt(p.offset(0, 1, 0))?.boundingBox === 'empty'
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const ux = Math.sign(dx)
      const uz = Math.sign(dz)
      const foot = base.offset(dx, 0, dz)
      const head = foot.offset(ux, 0, uz)
      if (!free(foot) || !free(head)) continue
      try {
        await bot.equip(bedItem, 'hand')
        await bot.lookAt(foot.offset(0.5 + ux * 0.4, 0, 0.5 + uz * 0.4), true) // face along the bed
        await bot.placeBlock(bot.blockAt(foot.offset(0, -1, 0)), new Vec3(0, 1, 0))
      } catch (err) { continue }
      const bed = [foot, head].map((p) => bot.blockAt(p)).find((b) => b && b.name.endsWith('_bed'))
      if (!bed) continue
      try {
        await bot.sleep(bed)
        say('Good night!')
        while (bot.isSleeping) await sleep(1000)
      } finally {
        // Take the bed along again.
        const b = [foot, head].map((p) => bot.blockAt(p)).find((x) => x && x.name.endsWith('_bed'))
        if (b) { await bot.dig(b, true).catch(() => {}); await sleep(300); await pickUpNearbyItems() }
      }
      return true
    }
    throw new Error('no room to put my bed down here')
  }

  // Which wool colour do we have 3 of (for a bed)? Returns e.g. 'white' or null.
  function woolColorForBed () {
    const wool = bot.inventory.items().find((i) => i.name.endsWith('_wool') && count(i.name) >= 3)
    return wool ? wool.name.replace('_wool', '') : null
  }

  async function huntSheep () {
    const sheep = bot.nearestEntity((e) =>
      e.name === 'sheep' && e.position.distanceTo(bot.entity.position) < 48)
    if (!sheep) return false
    await ensureWeapon()
    await fight(sheep, 20000, 0)
    await sleep(500)
    await pickUpNearbyItems()
    return true
  }

  return {
    climbOutSafely,
    // Start a new far search (spiral) from where it stands now.
    newSearch: () => { searchFrom = null },
    count,
    isUnderground: () => isDark() && bot.entity.position.y < 55,
    smelt,
    woolColorForBed,
    huntSheep,
    isLog,
    isPlanks,
    hasAny,
    say,
    explore,
    collect,
    logReachable,
    pickUpNearbyItems,
    craft,
    ensurePlanks,
    ensureSticks,
    getCraftingTable,
    hasFood,
    rawFood,
    cookFood,
    eat,
    nearestHostile,
    fight,
    flee,
    equipBestWeapon,
    hasWeapon: () => !!bestWeapon(),
    isNight,
    isSheltered: () => sheltered,
    restUnderground,
    monsterWithin,
    leaveBuilding,
    needsAir,
    airLevel,
    getAir,
    swimToLand,
    isPushyWater,
    swimTo,
    inWater,
    inLava,
    setTuner: (t) => { tuner = t },
    cleanUpScaffold,
    clearAboveHead,
    goToDryGround,
    setReserved,
    setVillage,
    setDangerCheck,
    setAvoidCheck,
    isDark,
    dangerNear: (pos) => dangerNear(pos),
    findNear,
    isVillageBuilt,
    walkToward,
    takeTrail,
    followTrail,
    openSky,
    toSurface,
    digUpToSky,
    digStraightUp,
    pickaxeUsesLeft,
    toolUsesLeft,
    mineIron,
    mineCoal,
    armorToWear,
    wearArmor,
    hasGear,
    ironArmorWorn,
    sleepInOwnBed,
    stopFighting,
    canTakeCreeper: () => !!bestWeapon() && bot.health >= 16 && hostilesAround(10) <= 1,
    isFighting: () => !!fighting,
    hostilesAround,
    fightStats: () => ({ ...fightStats }),
    pillarUp,
    tidyInventory,
    itemToPickUp,
    moveAway,
    makeRoomToPlace,
    lightUp,
    setTorchReserve,
    nightShelter,
    huntForFood,
    foodStock,
    animalNear
  }
}

module.exports = { createSkills, sleep }
