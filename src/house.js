// House builder: picks a flat spot, then builds a furnished 7x7 house.
//
//   Floor:    cobblestone
//   Corners:  logs (4 high)
//   Walls:    one row of cobblestone, then planks, with glass windows
//   Door:     wooden door on the front, with a torch outside
//   Roof:     planks, 9x9 so it hangs over the walls
//   Inside:   torches, crafting table, furnace, chest, bed (if it has wool)
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { sleep } = require('./skills')

const SIZE = 7 // outside width of the walls
const WALL_HEIGHT = 4
const SAVE_FILE = path.join(__dirname, '..', 'house.json')

// Material types in the blueprint. "log" and "planks" accept any kind of wood.
const MATERIAL = { LOG: 'log', PLANKS: 'planks', STONE: 'cobblestone', GLASS: 'glass' }

const WINDOWS = [
  [1, 2, 0], [5, 2, 0], // front, either side of the door
  [2, 2, 6], [3, 2, 6], [4, 2, 6], // back
  [0, 2, 3], [6, 2, 3] // sides
]
const DOOR = [3, 1, 0] // bottom half; the top half is [3, 2, 0]

// Blocks that go inside after the shell is built: [x, y, z, item, wallDirection for torches]
const FURNITURE = [
  [1, 1, 5, 'crafting_table'],
  [2, 1, 5, 'furnace'],
  [5, 1, 5, 'chest']
]
const TORCHES = [
  // [x, y, z, dx, dz] - torch position and the direction of the wall it hangs on
  [3, 3, 5, 0, 1],
  [1, 3, 3, -1, 0],
  [5, 3, 3, 1, 0],
  [3, 3, 1, 0, -1]
]
const OUTSIDE_TORCH = [2, 3, -1, 0, 1]
const BED = [1, 1, 2] // bed foot; head goes toward +z (the bot stands at z=1 facing +z)

function blueprint () {
  const blocks = []
  const add = (x, y, z, material) => blocks.push({ offset: new Vec3(x, y, z), material })
  const isWindow = (x, y, z) => WINDOWS.some(([a, b, c]) => a === x && b === y && c === z)
  const isDoor = (x, y, z) => x === DOOR[0] && z === DOOR[2] && (y === 1 || y === 2)
  const last = SIZE - 1

  for (let x = 0; x < SIZE; x++) for (let z = 0; z < SIZE; z++) add(x, 0, z, MATERIAL.STONE)

  for (let y = 1; y <= WALL_HEIGHT; y++) {
    for (let x = 0; x < SIZE; x++) {
      for (let z = 0; z < SIZE; z++) {
        const onEdge = x === 0 || z === 0 || x === last || z === last
        if (!onEdge || isDoor(x, y, z)) continue
        const corner = (x === 0 || x === last) && (z === 0 || z === last)
        if (corner) add(x, y, z, MATERIAL.LOG)
        else if (isWindow(x, y, z)) add(x, y, z, MATERIAL.GLASS)
        else add(x, y, z, y === 1 ? MATERIAL.STONE : MATERIAL.PLANKS)
      }
    }
  }

  for (let x = -1; x <= SIZE; x++) for (let z = -1; z <= SIZE; z++) add(x, WALL_HEIGHT + 1, z, MATERIAL.PLANKS)
  return blocks
}

const BLUEPRINT = blueprint()

function createHouseBuilder (bot, s) {
  let site = loadSite()
  let failedSpots = new Map() // position key -> failure count
  let windowsOpen = false // set when we give up on finding sand

  const isLog = s.isLog
  const isPlanks = s.isPlanks
  const key = (p) => `${p.x},${p.y},${p.z}`

  function loadSite () {
    try {
      const data = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'))
      return { origin: new Vec3(data.x, data.y, data.z), finished: !!data.finished, furnished: !!data.furnished }
    } catch (err) {
      return null
    }
  }

  function saveSite () {
    const data = { x: site.origin.x, y: site.origin.y, z: site.origin.z, finished: site.finished, furnished: site.furnished }
    fs.writeFileSync(SAVE_FILE, JSON.stringify(data, null, 2))
  }

  function matches (block, material) {
    if (!block) return false
    if (material === MATERIAL.LOG) return isLog(block.name)
    if (material === MATERIAL.PLANKS) return isPlanks(block.name)
    return block.name === material
  }

  function isOpen (block) {
    return !block || block.boundingBox === 'empty' || block.name.endsWith('air')
  }

  function targets () {
    return BLUEPRINT
      .filter((b) => !(b.material === MATERIAL.GLASS && windowsOpen))
      .map((b) => ({ pos: site.origin.plus(b.offset), material: b.material }))
  }

  // Blueprint positions that don't have the right block yet.
  function missing () {
    if (!site) return BLUEPRINT.map((b) => ({ pos: null, material: b.material }))
    return targets().filter((t) => {
      const block = bot.blockAt(t.pos)
      return block && !matches(block, t.material)
    })
  }

  // How many of each material we still need to place.
  function remainingNeeds () {
    const needs = { log: 0, planks: 0, cobblestone: 0, glass: 0 }
    for (const t of missing()) needs[t.material]++
    if (windowsOpen) needs.glass = 0
    return needs
  }

  // ---------- choosing a building spot ----------
  function groundHeight (x, z, startY) {
    for (let y = startY + 8; y > startY - 8; y--) {
      const block = bot.blockAt(new Vec3(x, y, z))
      if (block && block.boundingBox === 'block' && !block.name.includes('leaves') && !isLog(block.name)) return { y, block }
    }
    return null
  }

  function scoreSite (x0, z0, startY) {
    const heights = []
    for (let x = 0; x < SIZE; x++) {
      for (let z = 0; z < SIZE; z++) {
        const g = groundHeight(x0 + x, z0 + z, startY)
        if (!g) return null
        if (['water', 'lava'].includes(g.block.name)) return null
        const above = bot.blockAt(new Vec3(x0 + x, g.y + 1, z0 + z))
        if (above && (above.name === 'water' || above.name === 'lava')) return null
        heights.push(g.y)
      }
    }
    const top = Math.max(...heights)
    if (top - Math.min(...heights) > 1) return null
    const y0 = top + 1
    let obstacles = 0
    for (let x = -1; x <= SIZE; x++) {
      for (let z = -1; z <= SIZE; z++) {
        for (let y = 1; y <= WALL_HEIGHT + 2; y++) {
          if (!isOpen(bot.blockAt(new Vec3(x0 + x, y0 + y, z0 + z)))) obstacles++
        }
      }
    }
    if (obstacles > 12) return null
    return { origin: new Vec3(x0, y0, z0), obstacles }
  }

  function chooseSite () {
    const here = bot.entity.position.floored()
    let best = null
    for (let r = 4; r <= 28; r += 4) {
      for (let dx = -r; dx <= r; dx += 4) {
        for (let dz = -r; dz <= r; dz += 4) {
          const found = scoreSite(here.x + dx, here.z + dz, here.y)
          if (found && (!best || found.obstacles < best.obstacles)) best = found
        }
      }
      if (best) break
    }
    return best
  }

  // ---------- placing ----------
  function itemFor (material) {
    const items = bot.inventory.items()
    if (material === MATERIAL.LOG) return items.find((i) => isLog(i.name))
    if (material === MATERIAL.PLANKS) return items.find((i) => isPlanks(i.name))
    return items.find((i) => i.name === material)
  }

  async function ensureItem (material) {
    let item = itemFor(material)
    if (!item && material === MATERIAL.PLANKS) {
      await s.ensurePlanks(4)
      item = itemFor(material)
    }
    if (!item) throw new Error(`I need more ${material} to keep building`)
    return item
  }

  // Find a solid neighbour we can place against.
  function reference (pos) {
    const dirs = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
    for (const [dx, dy, dz] of dirs) {
      const ref = bot.blockAt(pos.offset(dx, dy, dz))
      if (ref && ref.boundingBox === 'block') return { ref, face: new Vec3(-dx, -dy, -dz) }
    }
    return null
  }

  async function placeAt (pos, itemOrMaterial, refOverride) {
    const target = bot.blockAt(pos)
    if (target && !isOpen(target)) {
      await goNear(pos)
      await bot.dig(target)
    }
    const r = refOverride || reference(pos)
    if (!r) throw new Error('nothing to place against')
    await bot.pathfinder.goto(new goals.GoalPlaceBlock(pos, bot.world, { range: 4.5 }))
    const item = typeof itemOrMaterial === 'string' ? await ensureItem(itemOrMaterial) : itemOrMaterial
    await bot.equip(item, 'hand')
    await bot.placeBlock(r.ref, r.face)
  }

  async function goNear (pos) {
    await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3))
  }

  // Clear anything inside the house that would be in the way.
  async function clearInside () {
    for (let y = 1; y <= WALL_HEIGHT; y++) {
      for (let x = 1; x < SIZE - 1; x++) {
        for (let z = 1; z < SIZE - 1; z++) {
          const block = bot.blockAt(site.origin.offset(x, y, z))
          if (block && !isOpen(block) && !isFurniture(block)) {
            await goNear(block.position)
            await bot.dig(block)
            return true
          }
        }
      }
    }
    return false
  }

  function isFurniture (block) {
    return ['crafting_table', 'furnace', 'chest', 'torch', 'wall_torch'].includes(block.name) || block.name.endsWith('_bed')
  }

  // Stop the pathfinder from digging through the house.
  function protectHouse () {
    const moves = bot.pathfinder.movements
    if (!moves || moves.__houseProtected) return
    moves.__houseProtected = true
    moves.exclusionAreasBreak.push((block) => {
      if (!site) return 0
      const o = block.position.minus(site.origin)
      const inBox = o.x >= -1 && o.x <= SIZE && o.z >= -1 && o.z <= SIZE && o.y >= 0 && o.y <= WALL_HEIGHT + 1
      if (!inBox) return 0
      if (block.name.endsWith('_door')) return 0 // it may walk through the door
      return 100 // never break house blocks
    })
    moves.exclusionAreasPlace.push((block) => {
      if (!site) return 0
      const o = block.position.minus(site.origin)
      const inside = o.x >= 1 && o.x <= SIZE - 2 && o.z >= 1 && o.z <= SIZE - 2 && o.y >= 1 && o.y <= WALL_HEIGHT
      return inside ? 100 : 0 // don't leave scaffolding blocks inside
    })
  }

  // ---------- public steps for the brain ----------

  // One building step: place a single block (or clear one obstacle).
  async function buildStep () {
    if (!site) {
      const found = chooseSite()
      if (!found) {
        s.say("This area is too bumpy for a house. I'll look somewhere flatter.")
        await s.explore()
        return
      }
      site = { origin: found.origin, finished: false, furnished: false }
      saveSite()
      s.say(`Found a good spot for my house at ${site.origin.x}, ${site.origin.y}, ${site.origin.z}!`)
    }
    protectHouse()

    if (await clearInside()) return

    const todo = missing().filter((t) => (failedSpots.get(key(t.pos)) || 0) < 3)
    if (todo.length === 0) {
      site.finished = true
      saveSite()
      s.say('The house shell is finished! Now for the inside.')
      return
    }

    // Build bottom-up, always picking a block that has something to place against.
    const me = bot.entity.position
    const next = todo
      .filter((t) => reference(t.pos))
      .sort((a, b) => (a.pos.y - b.pos.y) || (a.pos.distanceTo(me) - b.pos.distanceTo(me)))[0]
    if (!next) throw new Error('no block I can reach to place next')

    try {
      await placeAt(next.pos, next.material)
      failedSpots.delete(key(next.pos))
    } catch (err) {
      if (err.message.startsWith('I need more')) throw err
      failedSpots.set(key(next.pos), (failedSpots.get(key(next.pos)) || 0) + 1)
      throw err
    }
  }

  // Each furnishing job gets a few tries, so one stuck item can't block the rest.
  const furnishTries = new Map()
  function tries (name) {
    const n = (furnishTries.get(name) || 0) + 1
    furnishTries.set(name, n)
    return n <= 4
  }

  // Add the door, torches, furniture and bed. Each call does one thing.
  async function furnishStep () {
    const o = site.origin
    const free = (pos) => isOpen(bot.blockAt(pos))

    for (const [x, y, z, name] of FURNITURE) {
      const pos = o.offset(x, y, z)
      const block = bot.blockAt(pos)
      if (block && block.name === name) continue
      if (!tries(name)) continue
      if (s.count(name) === 0) {
        try { await s.craft(name) } catch (err) { continue } // skip what we can't make
      }
      const item = bot.inventory.items().find((i) => i.name === name)
      if (item) return placeAt(pos, item, { ref: bot.blockAt(pos.offset(0, -1, 0)), face: new Vec3(0, 1, 0) })
    }

    for (const [x, y, z, dx, dz] of TORCHES) {
      const pos = o.offset(x, y, z)
      if (!free(pos) || !tries(key(pos))) continue
      const torch = bot.inventory.items().find((i) => i.name === 'torch')
      if (!torch) break
      return placeAt(pos, torch, { ref: bot.blockAt(pos.offset(dx, 0, dz)), face: new Vec3(-dx, 0, -dz) })
    }

    const bedFoot = o.offset(...BED)
    const hasBed = [bedFoot, bedFoot.offset(0, 0, 1)].some((p) => (bot.blockAt(p)?.name || '').endsWith('_bed'))
    if (!hasBed && tries('bed')) {
      let bed = bot.inventory.items().find((i) => i.name.endsWith('_bed'))
      if (!bed && s.woolColorForBed()) {
        try { await s.craft(`${s.woolColorForBed()}_bed`) } catch (err) { /* not enough planks yet */ }
        bed = bot.inventory.items().find((i) => i.name.endsWith('_bed'))
      }
      if (bed) {
        // A bed points the way you face, so stand just behind the foot, facing +z.
        const stand = bedFoot.offset(0, 0, -1)
        await bot.pathfinder.goto(new goals.GoalBlock(stand.x, stand.y, stand.z))
        await bot.equip(bed, 'hand')
        await bot.lookAt(bedFoot.offset(0.5, 0, 0.5), true)
        await bot.placeBlock(bot.blockAt(bedFoot.offset(0, -1, 0)), new Vec3(0, 1, 0))
        return
      }
    }

    await storeLoot()

    // Door and outside torch go last, from outside, so the bot doesn't lock itself in.
    const doorPos = o.offset(...DOOR)
    if (!(bot.blockAt(doorPos)?.name || '').endsWith('_door') && tries('door')) {
      let door = bot.inventory.items().find((i) => i.name.endsWith('_door'))
      if (!door) {
        await s.ensurePlanks(6)
        const planks = bot.inventory.items().find((i) => isPlanks(i.name))
        await s.craft(planks.name.replace('_planks', '_door'))
        door = bot.inventory.items().find((i) => i.name.endsWith('_door'))
      }
      const outside = doorPos.offset(0, 0, -2)
      await bot.pathfinder.goto(new goals.GoalBlock(outside.x, outside.y, outside.z))
      await bot.equip(door, 'hand')
      await bot.lookAt(doorPos.offset(0.5, 0, 0.5), true)
      await bot.placeBlock(bot.blockAt(doorPos.offset(0, -1, 0)), new Vec3(0, 1, 0))
      return
    }

    const [x, y, z, dx, dz] = OUTSIDE_TORCH
    const torchPos = o.offset(x, y, z)
    const torch = bot.inventory.items().find((i) => i.name === 'torch')
    if (free(torchPos) && torch && tries('outside torch')) {
      return placeAt(torchPos, torch, { ref: bot.blockAt(torchPos.offset(dx, 0, dz)), face: new Vec3(-dx, 0, -dz) })
    }

    site.furnished = true
    saveSite()
    s.say('My house is done! Come visit. 🏠')
  }

  // Put spare building materials in the chest, keeping tools, food and torches.
  async function storeLoot () {
    const chestBlock = bot.blockAt(site.origin.offset(5, 1, 5))
    if (!chestBlock || chestBlock.name !== 'chest' || site.lootStored) return
    const keep = (name) => name.includes('pickaxe') || name.includes('sword') || name.includes('axe') ||
      name.includes('shovel') || name === 'torch' || name.endsWith('_bed') || name.endsWith('_door') ||
      bot.registry.foodsByName[name] || isPlanks(name)
    await goNear(chestBlock.position)
    const chest = await bot.openContainer(chestBlock)
    for (const item of bot.inventory.items()) {
      if (keep(item.name)) continue
      try { await chest.deposit(item.type, null, item.count) } catch (err) { break } // chest full
    }
    chest.close()
    site.lootStored = true
  }

  return {
    hasSite: () => !!site,
    isBuilt: () => !!(site && site.finished),
    isFurnished: () => !!(site && site.furnished),
    remainingNeeds,
    openWindows: () => { windowsOpen = true },
    buildStep,
    furnishStep,
    home: () => site && site.origin.offset(3, 1, 3)
  }
}

module.exports = { createHouseBuilder, WINDOW_COUNT: WINDOWS.length, TORCH_COUNT: TORCHES.length + 1 }
