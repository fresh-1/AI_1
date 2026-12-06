// Skills: small, reusable actions the brain can choose from.
// Each skill does one short piece of work and returns, so the brain can
// re-check for danger or hunger often.
const { goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const FOOD_ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'rabbit']

function createSkills (bot) {
  const reg = () => bot.registry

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
  async function collect (test, amount = 1, maxDistance = 48) {
    const positions = bot.findBlocks({
      matching: (block) => block && test(block.name),
      maxDistance,
      count: amount
    })
    if (positions.length === 0) return 0
    const blocks = positions.map((p) => bot.blockAt(p)).filter(Boolean)
    await bot.collectBlock.collect(blocks, { ignoreNoPath: true })
    return blocks.length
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
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [2, 2], [-2, -2], [2, -2], [-2, 2]]) {
      for (const dy of [0, -1, 1]) {
        const ground = bot.blockAt(base.offset(dx, dy - 1, dz))
        const spot = bot.blockAt(base.offset(dx, dy, dz))
        if (ground && ground.boundingBox === 'block' && spot && spot.name === 'air') {
          await bot.equip(item, 'hand')
          await bot.lookAt(ground.position.offset(0.5, 1, 0.5))
          await bot.placeBlock(ground, new Vec3(0, 1, 0))
          return bot.blockAt(spot.position)
        }
      }
    }
    throw new Error(`no free spot to place ${itemName}`)
  }

  async function getCraftingTable () {
    let table = bot.findBlock({ matching: reg().blocksByName.crafting_table.id, maxDistance: 24 })
    if (!table) {
      if (count('crafting_table') === 0) {
        await ensurePlanks(4) // a crafting table takes 4 planks
        await craft('crafting_table')
      }
      table = await placeBlockNearby('crafting_table')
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
    await bot.craft(recipe, times, table)
    console.log(`[bot] Crafted ${name} x${times}`)
  }

  async function ensurePlanks (needed) {
    while (count(isPlanks) < needed) {
      const log = bot.inventory.items().find((i) => isLog(i.name))
      if (!log) throw new Error('no logs to make planks')
      await craft(log.name.replace('_log', '_planks'))
    }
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
  function hasFood () {
    return bot.inventory.items().some((i) => reg().foodsByName[i.name])
  }

  async function eat () {
    const foods = reg().foodsByName
    const food = bot.inventory.items()
      .filter((i) => foods[i.name])
      .sort((a, b) => foods[b.name].foodPoints - foods[a.name].foodPoints)[0]
    if (!food) return false
    await bot.equip(food, 'hand')
    await bot.consume()
    console.log(`[bot] Ate ${food.name}`)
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

  // ---------- water ----------
  // Low on air (oxygen goes 20 -> 0 under water): stop everything, swim up, then get to dry land.
  const needsAir = () => !!bot.entity.isInWater && bot.oxygenLevel !== undefined && bot.oxygenLevel < 12
  async function getAir () {
    console.log(`[bot] Running out of air (${bot.oxygenLevel}/20), swimming up!`)
    bot.pathfinder.setGoal(null)
    bot.clearControlStates()
    bot.setControlState('jump', true)
    const start = Date.now()
    // Swim straight up until the head is out of the water (air refills) or we stop being in water.
    while (Date.now() - start < 8000) {
      const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
      if (!bot.entity.isInWater || (head && head.name !== 'water' && bot.oxygenLevel >= 18)) break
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

  async function equipBestWeapon () {
    const order = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'wooden_sword',
      'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe']
    for (const name of order) {
      const weapon = bot.inventory.items().find((i) => i.name === name)
      if (weapon) return bot.equip(weapon, 'hand')
    }
  }

  async function fight (target, maxMs = 15000) {
    await equipBestWeapon()
    bot.pvp.attack(target)
    const start = Date.now()
    while (target.isValid && Date.now() - start < maxMs && bot.health > 6) await sleep(250)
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
    const roofItem = bot.inventory.items().find((i) => SHELTER_BLOCKS.includes(i.name))
    if (!roofItem) throw new Error('no dirt or cobblestone to make a shelter roof')
    bot.pathfinder.setGoal(null)
    for (let t = 0; t < 20 && !bot.entity.onGround; t++) await sleep(100) // don't measure mid-jump
    const start = bot.entity.position.floored()
    for (let i = 1; i <= 4; i++) {
      const b = bot.blockAt(start.offset(0, -i, 0))
      if (unsafeBelow(b)) throw new Error(`ground here is not safe to dig into (${b && b.name} ${i} below)`)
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
      while (isNight() && bot.food >= 6 && bot.health > 6) await sleep(2000)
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
    await fight(animal, 20000)
    await sleep(500)
    await pickUpNearbyItems()
    return true
  }

  // ---------- smelting ----------
  async function getFurnace () {
    let furnace = bot.findBlock({ matching: reg().blocksByName.furnace.id, maxDistance: 24 })
    if (!furnace) {
      if (count('furnace') === 0) await craft('furnace')
      furnace = await placeBlockNearby('furnace')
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
    eat,
    nearestHostile,
    fight,
    flee,
    equipBestWeapon,
    isNight,
    isSheltered: () => sheltered,
    needsAir,
    getAir,
    nightShelter,
    huntForFood
  }
}

module.exports = { createSkills, sleep }
