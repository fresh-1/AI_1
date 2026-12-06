// Skills: small, reusable actions the brain can choose from.
// Each skill does one short piece of work and returns, so the brain can
// re-check for danger or hunger often.
const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const FOOD_ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'rabbit']

function createSkills (bot) {
  const reg = () => bot.registry

  // The house builder marks its area: nothing is gathered or dug there, and crafting tables and
  // furnaces are never put down there.
  let reserved = () => false
  const setReserved = (fn) => { reserved = fn }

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

  async function explore () {
    heading += (Math.random() - 0.5) * (Math.PI / 3)
    const dist = 32 + Math.random() * 32
    const p = bot.entity.position.clone()
    for (let tries = 0; tries < 4 && waterAlong(p, heading, dist) > 0.5; tries++) turnAround()
    const target = p.offset(Math.cos(heading) * dist, 0, Math.sin(heading) * dist)
    console.log(`[bot] Exploring to find resources... (at ${p.floored()}, heading for ${target.floored()})`)
    try {
      await bot.pathfinder.goto(new goals.GoalNearXZ(target.x, target.z, 3))
    } catch (err) {
      // Couldn't reach that spot (checked below).
    }
    const moved = bot.entity.position.distanceTo(p)
    if (moved < 4) {
      console.log(`[bot] Only got ${moved.toFixed(1)} blocks that way, turning around`)
      turnAround()
    }
  }

  // ---------- gathering ----------
  // Collect up to `amount` blocks whose name passes `test`. Returns how many it found.
  // Wood: it picks the nearest tree and chops the whole tree. Stone and the rest: the nearest
  // blocks it can actually see (with an open side), close to its own height first.
  async function collect (test, amount = 1, maxDistance = 48) {
    const me = bot.entity.position
    const candidates = bot.findBlocks({
      matching: (block) => block && test(block.name),
      maxDistance,
      count: Math.max(amount * 20, 64)
    })
      .map((p) => bot.blockAt(p))
      // Never gather from the house itself (its log corners and cobblestone used to look like the nearest wood and stone).
      // (Sand mostly lies by water, so for sand only water on top counts.)
      .filter((b) => b && !reserved(b.position) && !(b.name.includes('sand') ? waterAbove(b.position) : nextToWater(b.position)))
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me)) // findBlocks isn't strictly nearest-first

    let blocks
    if (candidates.length > 0 && isLog(candidates[0].name)) {
      const first = candidates.find((b) => logReachable(b.position))
      if (!first) return 0
      const tree = treeLogs(first)
      blocks = tree.filter((b) => logReachable(b.position))
      if (blocks.length < tree.length) console.log(`[bot] Chopping a ${first.name.replace('_log', '')} tree: ${blocks.length} logs, ${tree.length - blocks.length} too high to reach`)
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
    await bot.collectBlock.collect(blocks, { ignoreNoPath: true })
    return blocks.length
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
      if (!b || b.name !== start.name || p.distanceTo(start.position) > 8 || reserved(p)) continue
      out.push(b)
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        if (dx || dy || dz) queue.push(p.offset(dx, dy, dz))
      }
    }
    return out.sort((a, b) => a.position.y - b.position.y)
  }

  // Blocks in or beside water (river banks, lake beds): mining those leaves the bot swimming.
  const nextToWater = (pos) => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]]
    .some(([dx, dy, dz]) => (bot.blockAt(pos.offset(dx, dy, dz))?.name || '').includes('water'))

  const waterAbove = (pos) => (bot.blockAt(pos.offset(0, 1, 0))?.name || '').includes('water')

  const hasOpenSide = (pos) => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    .some(([dx, dy, dz]) => {
      const n = bot.blockAt(pos.offset(dx, dy, dz))
      return n && n.boundingBox === 'empty' && !n.name.includes('lava')
    })

  // Without scaffolding the bot can only chop logs it can reach from the ground: skip logs more than
  // 4 blocks above a spot it can stand on (next to the trunk, or in the trunk once the lower logs are gone).
  // Its reach is 4.5 blocks from its eyes, so that covers most trees.
  const passable = (b) => b && (b.boundingBox === 'empty' || isLog(b.name)) && !b.name.includes('water') && !b.name.includes('lava')
  function logReachable (pos) {
    for (let up = 0; up <= 4; up++) {
      for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const feet = pos.offset(dx, -up, dz)
        const below = bot.blockAt(feet.offset(0, -1, 0))
        if (below && below.boundingBox === 'block' && !isLog(below.name) && !below.name.includes('leaves') &&
          passable(bot.blockAt(feet)) && passable(bot.blockAt(feet.offset(0, 1, 0)))) return true
      }
    }
    return false
  }

  async function pickUpNearbyItems () {
    const drop = bot.nearestEntity((e) =>
      e.name === 'item' && e.position.distanceTo(bot.entity.position) < 8)
    if (!drop) return
    try {
      await bot.pathfinder.goto(new goals.GoalBlock(
        Math.floor(drop.position.x), Math.floor(drop.position.y), Math.floor(drop.position.z)))
    } catch (err) { /* item may have despawned or been picked up */ }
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

  // Use any crafting table within 32 blocks. Otherwise put one down, and pick it up again
  // after crafting (see craft), so it doesn't leave tables all over the world.
  let tempTable = null
  async function getCraftingTable () {
    let table = bot.findBlock({ matching: reg().blocksByName.crafting_table.id, maxDistance: 32 })
    if (!table) {
      if (count('crafting_table') === 0) {
        await ensurePlanks(4) // a crafting table takes 4 planks
        await craft('crafting_table')
      }
      table = await placeBlockNearby('crafting_table')
      tempTable = table.position
    }
    if (bot.entity.position.distanceTo(table.position) > 3) await goNear(table.position, 2)
    return table
  }

  // Pick up a crafting table or furnace the bot put down just to use once (never the house's own).
  async function pickUpTemporary (name) {
    const pos = name === 'furnace' ? tempFurnace : tempTable
    if (!pos) return
    if (name === 'furnace') tempFurnace = null
    else tempTable = null
    const block = bot.blockAt(pos)
    if (!block || block.name !== name || reserved(pos)) return
    try {
      if (bot.tool) await bot.tool.equipForBlock(block, {}) // a furnace needs a pickaxe to drop
      await bot.dig(block, true)
      await sleep(300)
      await pickUpNearbyItems()
    } catch (err) { /* leave it there */ }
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
    try {
      await bot.craft(recipe, times, table)
    } finally {
      if (table) await pickUpTemporary('crafting_table')
    }
    console.log(`[bot] Crafted ${name} x${times}`)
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
  const JUNK = { dirt: 16, gravel: 0, sand: 64, granite: 0, diorite: 0, andesite: 0, tuff: 0, flint: 0, wheat_seeds: 0, rotten_flesh: 0, cobbled_deepslate: 16, deepslate: 0, calcite: 0, pointed_dripstone: 0 }
  async function tidyInventory (force = false) {
    if (!force && bot.inventory.emptySlotCount() > 3) return false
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
    if (raw.length > 0 && (bot.food < 6 || bot.health <= 10)) return raw // hurt: health only comes back when fed
    if (bot.food < 3) return all
    return []
  }
  const hasFood = () => edibleFoods().length > 0
  const rawFood = () => bot.inventory.items().find((i) => COOKS_INTO[i.name])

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
  function nearestHostile (range = 8) {
    return bot.nearestEntity((e) =>
      ((e.type === 'hostile' && !NEUTRAL.includes(e.name)) || isProvoked(e)) &&
      e.position.distanceTo(bot.entity.position) < range)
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
  const needsAir = () => !!bot.entity.isInWater && bot.oxygenLevel !== undefined && bot.oxygenLevel < 15
  async function getAir () {
    console.log(`[bot] Running out of air (${bot.oxygenLevel}/20), swimming up!`)
    bot.pathfinder.setGoal(null)
    bot.clearControlStates()
    bot.setControlState('jump', true)
    const start = Date.now()
    // Swim straight up until the head is out of the water (air refills) or we stop being in water.
    let lastY = bot.entity.position.y
    let lastRise = Date.now()
    while (Date.now() - start < 8000) {
      const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
      if (!bot.entity.isInWater || (head && head.name !== 'water' && bot.oxygenLevel >= 18)) break
      if (bot.entity.position.y > lastY + 0.3) { lastY = bot.entity.position.y; lastRise = Date.now() }
      if (Date.now() - lastRise > 1200) {
        // Not getting any higher: something solid above. Dig it out of the way.
        const above = bot.blockAt(bot.entity.position.offset(0, 2, 0).floored())
        if (above && above.boundingBox === 'block' && above.diggable) {
          console.log(`[bot] ${above.name} above me, digging up`)
          await bot.dig(above, true).catch(() => {})
        }
        lastRise = Date.now()
      }
      await sleep(100)
    }
    // Head for the nearest dry spot: solid ground with two air blocks above it.
    const land = bot.findBlock({
      maxDistance: 24,
      count: 1,
      matching: (b) => b.boundingBox === 'block' && !b.name.includes('water') && !b.name.includes('lava') && !b.name.includes('leaves'),
      useExtraInfo: (b) => {
        const a1 = bot.blockAt(b.position.offset(0, 1, 0))
        const a2 = bot.blockAt(b.position.offset(0, 2, 0))
        return a1 && a2 && a1.name === 'air' && a2.name === 'air'
      }
    })
    if (land) {
      console.log(`[bot] Swimming to land at ${land.position.offset(0, 1, 0)}`)
      try {
        await bot.pathfinder.goto(new goals.GoalBlock(land.position.x, land.position.y + 1, land.position.z))
      } catch (err) { /* the brain checks again */ }
    }
    bot.setControlState('jump', false)
  }

  // Best weapon first: swords, then axes. With neither, fight with an empty hand (never with a block).
  const WEAPONS = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'wooden_sword',
    'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe']
  const bestWeapon = () => {
    for (const name of WEAPONS) {
      const weapon = bot.inventory.items().find((i) => i.name === name)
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

  // No sword or axe at all (e.g. lost them when it died)? Make a sword: stone if it has cobblestone, else wood.
  async function ensureWeapon () {
    if (bestWeapon()) return true
    try {
      if (count('cobblestone') >= 1) {
        await ensureSticks(1)
        await craft('stone_sword')
      } else {
        await ensureSticks(1)
        await ensurePlanks(2)
        await craft('wooden_sword')
      }
      say('Made myself a sword.')
      return true
    } catch (err) {
      console.log(`[bot] Couldn't make a sword (${err.message}), I'll fight with my fists`)
      return false
    }
  }

  async function fight (target, maxMs = 15000) {
    await equipBestWeapon()
    console.log(`[bot] Attacking ${target.name} with ${bot.heldItem ? bot.heldItem.name : 'my fists'}`)
    bot.pvp.attack(target)
    const start = Date.now()
    let lastCheck = 0
    while (target.isValid && Date.now() - start < maxMs && bot.health > 6) {
      // Something else (digging, building, auto-tool) can swap what the bot holds: put the weapon back.
      if (Date.now() - lastCheck > 500) {
        lastCheck = Date.now()
        await equipBestWeapon().catch(() => {})
      }
      await sleep(100)
    }
    bot.pvp.stop()
  }

  async function flee (from, distance = 24) {
    const away = bot.entity.position.minus(from.position)
    away.y = 0
    const target = bot.entity.position.plus(away.normalize().scaled(distance))
    try {
      await bot.pathfinder.goto(new goals.GoalNearXZ(target.x, target.z, 3)) // the path-finder sprints
    } catch (err) { /* keep going, brain will re-check */ }
  }

  // ---------- night shelter ----------
  // Minecraft time: night (when monsters spawn) is roughly 13000-23000.
  const isNight = () => bot.time.timeOfDay >= 13000 && bot.time.timeOfDay < 23000
  let sheltered = false
  const SHELTER_BLOCKS = ['dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite', 'oak_planks']
  // The 3 blocks to dig must be diggable, and the 4th (the floor) solid; no caves, water or lava.
  const unsafeBelow = (b) => !b || b.boundingBox !== 'block' || b.name.includes('water') ||
    b.name.includes('lava') || !b.diggable

  // No house yet at nightfall: dig 3 blocks down, close the hole above, wait for morning, climb out.
  async function nightShelter () {
    if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name))) {
      // e.g. just respawned with empty pockets: grab a couple of dirt blocks for the roof first.
      await collect((n) => n === 'dirt' || n === 'grass_block' || n === 'coarse_dirt', 2, 16)
      if (!bot.inventory.items().some((i) => SHELTER_BLOCKS.includes(i.name))) throw new Error('no dirt or cobblestone to make a shelter roof')
    }
    bot.pathfinder.setGoal(null)
    for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100) // don't measure mid-jump
    const start = bot.entity.position.floored()
    if (reserved(start)) throw new Error('too close to the house to dig a shelter here')
    for (let i = 1; i <= 4; i++) {
      const b = bot.blockAt(start.offset(0, -i, 0))
      if (unsafeBelow(b)) throw new Error(`ground here is not safe to dig into (${b && b.name} ${i} below)`)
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
    say("It's getting dark, I'm digging a shelter for the night.")
    await bot.pathfinder.goto(new goals.GoalBlock(start.x, start.y, start.z)) // stand in the middle of the block
    for (let i = 1; i <= 3; i++) {
      await bot.dig(bot.blockAt(start.offset(0, -i, 0)), true)
      await sleep(700) // fall into the hole
    }
    // Close the hole one block above the bot's head, using a wall of the hole as support.
    const roof = start.offset(0, -1, 0)
    for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100) // wait until it has landed
    let placed = false
    let why = 'no solid wall around the hole'
    for (let attempt = 0; attempt < 2 && !placed; attempt++) {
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
    if (!placed) console.log(`[bot] Could not close the shelter roof (${why}); waiting in the hole anyway`)
    sheltered = true
    console.log('[bot] Sheltered, waiting for morning')
    try {
      while (isNight() && bot.food >= 6 && bot.health > 6 && !needsAir()) await sleep(1000)
    } finally {
      sheltered = false
    }
    say('Good morning! Back to work.')
    const lid = bot.blockAt(roof)
    if (lid && lid.boundingBox === 'block') await bot.dig(lid, true)
    // Walk out; the path-finder digs steps as needed.
    await bot.pathfinder.goto(new goals.GoalNear(start.x + 3, start.y, start.z, 1))
  }

  async function huntForFood () {
    const animal = bot.nearestEntity((e) =>
      FOOD_ANIMALS.includes(e.name) && e.position.distanceTo(bot.entity.position) < 32)
    if (!animal) return false
    await ensureWeapon()
    await fight(animal, 20000)
    await sleep(500)
    await pickUpNearbyItems()
    return true
  }

  // ---------- smelting ----------
  let tempFurnace = null
  async function getFurnace () {
    let furnace = bot.findBlock({ matching: reg().blocksByName.furnace.id, maxDistance: 32 })
    if (!furnace) {
      if (count('furnace') === 0) await craft('furnace')
      furnace = await placeBlockNearby('furnace')
      tempFurnace = furnace.position
    }
    if (bot.entity.position.distanceTo(furnace.position) > 3) await goNear(furnace.position, 2)
    return furnace
  }

  // Smelt up to `amount` of `inputName` (e.g. sand -> glass, oak_log -> charcoal), using planks as fuel.
  async function smelt (inputName, amount) {
    const input = bot.inventory.items().find((i) => i.name === inputName)
    if (!input) throw new Error(`no ${inputName} to smelt`)
    amount = Math.min(amount, count(inputName))
    const fuelNeeded = Math.ceil(amount / 1.5) // one plank smelts 1.5 items
    await ensurePlanks(fuelNeeded)
    const fuel = bot.inventory.items().find((i) => isPlanks(i.name))
    const block = await getFurnace()
    const furnace = await bot.openFurnace(block)
    try {
      await furnace.putFuel(fuel.type, null, Math.min(fuelNeeded, fuel.count))
      await furnace.putInput(input.type, null, amount)
      let taken = 0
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
      await pickUpTemporary('furnace')
    }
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
    await fight(sheep, 20000)
    await sleep(500)
    await pickUpNearbyItems()
    return true
  }

  return {
    count,
    smelt,
    woolColorForBed,
    huntSheep,
    isLog,
    isPlanks,
    hasAny,
    say,
    explore,
    collect,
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
    needsAir,
    getAir,
    setReserved,
    pillarUp,
    tidyInventory,
    nightShelter,
    huntForFood
  }
}

module.exports = { createSkills, sleep }
