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

  async function explore () {
    const angle = Math.random() * Math.PI * 2
    const dist = 24 + Math.random() * 24
    const p = bot.entity.position
    const target = p.offset(Math.cos(angle) * dist, 0, Math.sin(angle) * dist)
    console.log('[bot] Exploring to find resources...')
    try {
      await bot.pathfinder.goto(new goals.GoalNearXZ(target.x, target.z, 3))
    } catch (err) {
      // Couldn't reach that spot; the brain will try somewhere else next time.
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
      if (count('crafting_table') === 0) await craft('crafting_table')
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
    if (!recipe) {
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

  function nearestHostile (range = 8) {
    return bot.nearestEntity((e) =>
      e.type === 'hostile' && e.position.distanceTo(bot.entity.position) < range)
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

  async function flee (from) {
    const away = bot.entity.position.minus(from.position).normalize().scaled(16)
    const target = bot.entity.position.plus(away)
    try {
      await bot.pathfinder.goto(new goals.GoalNearXZ(target.x, target.z, 2))
    } catch (err) { /* keep going, brain will re-check */ }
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
    huntForFood
  }
}

module.exports = { createSkills, sleep }
