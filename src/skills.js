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
    // Badly hurt: short trips, and no jumping down more than 2 blocks (a fall or a lava pool would kill it).
    const careful = bot.health <= 8
    const dist = careful ? 16 + Math.random() * 8 : 32 + Math.random() * 32
    const p = bot.entity.position.clone()
    for (let tries = 0; tries < 4 && waterAlong(p, heading, dist) > 0.5; tries++) turnAround()
    const target = p.offset(Math.cos(heading) * dist, 0, Math.sin(heading) * dist)
    console.log(`[bot] Exploring to find resources${careful ? " (carefully, I'm hurt)" : ''}... (at ${p.floored()}, heading for ${target.floored()})`)
    const moves = bot.pathfinder.movements
    const oldDrop = moves.maxDropDown
    if (careful) moves.maxDropDown = 2
    try {
      await bot.pathfinder.goto(new goals.GoalNearXZ(target.x, target.z, 3))
    } catch (err) {
      // Couldn't reach that spot (checked below).
    } finally {
      moves.maxDropDown = oldDrop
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
      .filter((b) => b && !reserved(b.position) && safeToMine(b))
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
        await bot.pathfinder.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.8), 8000)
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
  // Results are cached for 3 s per entity; each search runs at most 60 ms.
  let noDig = null
  function noDigMoves () {
    if (!noDig) {
      noDig = new Movements(bot)
      noDig.canDig = false
      noDig.scafoldingBlocks = []
      noDig.allow1by1towers = false
      noDig.liquidCost = 50
    }
    return noDig
  }
  const reachCache = new Map() // entity id -> { t, ok }
  function canReach (e, maxMs = 60) {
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
    const before = count(name)
    try {
      await bot.craft(recipe, times, table)
      // The inventory update can arrive a moment after crafting: wait for it, or the brain thinks the
      // item is still missing and crafts another (it once made 3 stone pickaxes in a row).
      for (let t = 0; t < 15 && count(name) <= before; t++) await sleep(100)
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
    if (raw.length > 0 && (bot.food < 6 || bot.health <= 14)) return raw // hurt: health only comes back when fed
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
      if (RANGED.includes(e.name) || isProvoked(e)) return e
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

  // Fight spacing adapted from Mindcraft's defendSelf (MIT licence): close in to about 3 blocks (in reach),
  // and step back when the monster gets right on top of the bot (≤ 1.6 blocks), checked every 0.5 s.
  bot.pvp.followRange = 3
  // minHealth: it gives up below this (animals don't hit back, so hunting goes on even when hurt).
  async function fight (target, maxMs = 15000, minHealth = 6) {
    await equipBestWeapon()
    console.log(`[bot] Attacking ${target.name} with ${bot.heldItem ? bot.heldItem.name : 'my fists'}`)
    bot.pvp.attack(target)
    const start = Date.now()
    let lastCheck = 0
    let backingOff = 0
    while (target.isValid && Date.now() - start < maxMs && bot.health > minHealth) {
      if (Date.now() - lastCheck > 500) {
        lastCheck = Date.now()
        // Something else (digging, building, auto-tool) can swap what the bot holds: put the weapon back.
        await equipBestWeapon().catch(() => {})
        const d = target.position.distanceTo(bot.entity.position)
        if (backingOff) {
          backingOff = 0
          bot.pathfinder.setGoal(new goals.GoalFollow(target, bot.pvp.followRange), true)
        } else if (d <= 1.6 && target.name !== 'slime') {
          backingOff = 1
          bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(target, 2.5)), true)
        }
      }
      await sleep(100)
    }
    bot.pvp.stop()
    if (!target.isValid) {
      await sleep(600) // let the loot drop
      await pickUpNearbyItems()
    }
  }

  // ---------- getting unstuck ----------
  // Walk to any spot at least `distance` blocks away (Mindcraft's moveAway, MIT licence).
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

  // Run until the monster is `distance` blocks away, any direction that works (not a fixed spot, which may
  // have no path, e.g. in a cave). Adapted from Mindcraft's avoidEnemies (MIT licence): an inverted follow
  // goal, re-checked every 0.5 s, hitting back if it still gets within 3 blocks.
  async function flee (from, distance = 24) {
    const start = Date.now()
    bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(from, distance + 1)), true) // the path-finder sprints
    try {
      while (from.isValid && Date.now() - start < 20000) {
        await sleep(500)
        const d = from.position.distanceTo(bot.entity.position)
        if (d > distance) break
        if (d < 3 && from.name !== 'creeper') {
          await equipBestWeapon().catch(() => {})
          bot.attack(from)
        }
      }
    } finally {
      bot.pathfinder.setGoal(null)
    }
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
      FOOD_ANIMALS.includes(e.name) && e.position.distanceTo(bot.entity.position) < (bot.health <= 14 ? 48 : 32))
    if (!animal) return false
    await ensureWeapon()
    await fight(animal, 20000, 0)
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
    await fight(sheep, 20000, 0)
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
    itemToPickUp,
    moveAway,
    makeRoomToPlace,
    lightUp,
    setTorchReserve,
    nightShelter,
    huntForFood
  }
}

module.exports = { createSkills, sleep }
