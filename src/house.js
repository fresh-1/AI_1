// House builder: picks a flat spot, then builds a furnished 7x7 house (v2).
//
//   Floor:    cobblestone
//   Corners:  logs (4 high), all of one kind of wood
//   Walls:    one row of cobblestone, then planks of the same wood, with glass pane windows
//             (2 high at the front and sides)
//   Door:     wooden door on the front, a cobblestone path and a torch on each side
//   Roof:     stepped: 9x9 planks hanging over the walls, then 7x7 (cobblestone corners), 5x5 and 3x3
//   Inside:   torches, crafting table, furnace, chest, bed (if it has wool)
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { sleep } = require('./skills')

const SIZE = 7 // outside width of the walls
const WALL_HEIGHT = 4
const SAVE_FILE = path.join(__dirname, '..', 'house.json')
const VERSION = 2 // houses saved by an older version get renovated to this design

// Material types in the blueprint. "log" and "planks" mean the house's own kind of wood.
const MATERIAL = { LOG: 'log', PLANKS: 'planks', STONE: 'cobblestone', GLASS: 'glass_pane' }

const WINDOWS = [
  [1, 2, 0], [5, 2, 0], [1, 3, 0], [5, 3, 0], // front, either side of the door, 2 high
  [2, 2, 6], [3, 2, 6], [4, 2, 6], // back
  [0, 2, 3], [6, 2, 3], [0, 3, 3], [6, 3, 3] // sides, 2 high
]
const PANES_PER_CRAFT = 16 // 6 glass -> 16 glass panes
const DOOR = [3, 1, 0] // bottom half; the top half is [3, 2, 0]
const PATH = [[3, -1, -1], [3, -1, -2], [3, -1, -3]] // cobblestone path from the door, in the ground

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
const OUTSIDE_TORCHES = [[2, 2, -1, 0, 1], [4, 2, -1, 0, 1]] // either side of the door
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

  // Stepped roof. Each layer is solid so the one above has something to be placed against.
  const roof = (y, from, to, cornerMaterial) => {
    for (let x = from; x <= to; x++) {
      for (let z = from; z <= to; z++) {
        const corner = (x === from || x === to) && (z === from || z === to)
        add(x, y, z, corner && cornerMaterial ? cornerMaterial : MATERIAL.PLANKS)
      }
    }
  }
  roof(WALL_HEIGHT + 1, -1, SIZE) // 9x9, hangs over the walls
  roof(WALL_HEIGHT + 2, 0, last, MATERIAL.STONE) // 7x7 with cobblestone corners
  roof(WALL_HEIGHT + 3, 1, last - 1) // 5x5
  roof(WALL_HEIGHT + 4, 2, last - 2) // 3x3

  for (const [x, y, z] of PATH) add(x, y, z, MATERIAL.STONE)
  return blocks
}

const BLUEPRINT = blueprint()

function createHouseBuilder (bot, s, village = null) {
  let site = loadSite()
  let failedSpots = new Map() // position key -> failure count
  let windowsOpen = false // set when we give up on finding sand

  const isLog = s.isLog
  const isPlanks = s.isPlanks
  const key = (p) => `${p.x},${p.y},${p.z}`

  function loadSite () {
    try {
      const data = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'))
      const loaded = { origin: new Vec3(data.x, data.y, data.z), finished: !!data.finished, furnished: !!data.furnished, wood: data.wood }
      if ((data.version || 1) < VERSION) {
        // Built with an older design: renovate it (wrong blocks get dug out and replaced).
        console.log(`[house] Renovating the house at ${loaded.origin} to design v${VERSION}`)
        loaded.finished = false
        loaded.furnished = false
      }
      return loaded
    } catch (err) {
      return null
    }
  }

  function saveSite () {
    const data = {
      version: VERSION,
      x: site.origin.x,
      y: site.origin.y,
      z: site.origin.z,
      wood: site.wood,
      finished: site.finished,
      furnished: site.furnished
    }
    fs.writeFileSync(SAVE_FILE, JSON.stringify(data, null, 2))
  }

  // ---------- one kind of wood ----------
  const woodOf = (name) => name.replace(/_(log|planks)$/, '')
  // The wood the bot has most of (logs count 4x planks), or oak.
  function mostWood () {
    const totals = {}
    for (const i of bot.inventory.items()) {
      if (isLog(i.name)) totals[woodOf(i.name)] = (totals[woodOf(i.name)] || 0) + i.count * 4
      else if (isPlanks(i.name)) totals[woodOf(i.name)] = (totals[woodOf(i.name)] || 0) + i.count
    }
    const best = Object.entries(totals).sort((a, b) => b[1] - a[1])[0]
    return best ? best[0] : 'oak'
  }
  // For a house saved before v2: keep the wood most of its walls are already made of.
  function woodAlreadyUsed () {
    const totals = {}
    for (const b of BLUEPRINT) {
      if (b.material !== MATERIAL.PLANKS && b.material !== MATERIAL.LOG) continue
      const block = bot.blockAt(site.origin.plus(b.offset))
      if (block && (isLog(block.name) || isPlanks(block.name))) totals[woodOf(block.name)] = (totals[woodOf(block.name)] || 0) + 1
    }
    const best = Object.entries(totals).sort((a, b) => b[1] - a[1])[0]
    return best ? best[0] : null
  }
  function chooseWood () {
    if (site.wood) return
    site.wood = woodAlreadyUsed() || mostWood()
    console.log(`[house] Building with ${site.wood} wood`)
    saveSite()
  }
  const woodName = (material) => `${site.wood}_${material === MATERIAL.LOG ? 'log' : 'planks'}`

  function matches (block, material) {
    if (!block) return false
    if (material === MATERIAL.LOG || material === MATERIAL.PLANKS) return block.name === woodName(material)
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
    const needs = { log: 0, planks: 0, cobblestone: 0, glass_pane: 0, glass: 0 }
    for (const t of missing()) needs[t.material]++
    if (windowsOpen) needs.glass_pane = 0
    // Panes come 16 at a time from 6 glass.
    const panesToCraft = Math.max(0, needs.glass_pane - s.count('glass_pane'))
    needs.glass = Math.ceil(panesToCraft / PANES_PER_CRAFT) * 6
    return needs
  }

  // Logs the house wants: its own wood if any grows nearby, otherwise any log (to swap for planks later).
  function logTest () {
    if (!site || !site.wood) return isLog
    const own = `${site.wood}_log`
    const nearby = s.findNear(own, 48, 15000)
    return nearby ? (name) => name === own : isLog
  }

  // Keep the house area clear of crafting tables, furnaces and scaffolding.
  function isReserved (pos) {
    if (!site) return false
    const o = pos.minus(site.origin)
    return o.x >= -2 && o.x <= SIZE + 1 && o.z >= -4 && o.z <= SIZE + 1 && o.y >= -1 && o.y <= WALL_HEIGHT + 5
  }
  if (s.setReserved) s.setReserved(isReserved)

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

  // With a village: build next to it, not in it (16-64 blocks from its centre, on no paths or fields).
  function nearVillageOk (origin) {
    const c = village && village.center()
    if (!c) return true
    const d = Math.hypot(origin.x + SIZE / 2 - c.x, origin.z + SIZE / 2 - c.z)
    if (d < 16 || d > 64) return false
    for (let x = -1; x <= SIZE; x++) {
      for (let z = -1; z <= SIZE; z++) {
        const g = bot.blockAt(new Vec3(origin.x + x, origin.y - 1, origin.z + z))
        if (g && /dirt_path|farmland|bell|composter|hay_block/.test(g.name)) return false
      }
    }
    return true
  }

  function chooseSite () {
    const here = bot.entity.position.floored()
    let best = null
    for (let r = 4; r <= 28; r += 4) {
      for (let dx = -r; dx <= r; dx += 4) {
        for (let dz = -r; dz <= r; dz += 4) {
          const found = scoreSite(here.x + dx, here.z + dz, here.y)
          if (found && nearVillageOk(found.origin) && (!best || found.obstacles < best.obstacles)) best = found
        }
      }
      if (best) break
    }
    return best
  }

  // ---------- placing ----------
  function itemFor (material) {
    const items = bot.inventory.items()
    if (material === MATERIAL.LOG || material === MATERIAL.PLANKS) return items.find((i) => i.name === woodName(material))
    return items.find((i) => i.name === material)
  }

  async function ensureItem (material) {
    let item = itemFor(material)
    if (!item && material === MATERIAL.PLANKS && s.count(woodName(MATERIAL.LOG)) > 0) {
      await s.craft(woodName(MATERIAL.PLANKS))
      item = itemFor(material)
    }
    if (!item && material === MATERIAL.GLASS && s.count('glass') >= 6) {
      await s.craft('glass_pane')
      item = itemFor(material)
    }
    if (!item && (material === MATERIAL.LOG || material === MATERIAL.PLANKS)) {
      // None of the house's wood left and none growing nearby, but plenty of another kind: switch to that.
      const other = mostWood()
      const ownNearby = s.findNear(`${site.wood}_log`, 48, 15000)
      if (other !== site.wood && !ownNearby && s.count((n) => n === `${other}_log`) >= 8) {
        console.log(`[house] No ${site.wood} wood around, switching the house to ${other}`)
        site.wood = other
        saveSite()
        return ensureItem(material)
      }
    }
    if (!item) throw new Error(`I need more ${material === MATERIAL.LOG || material === MATERIAL.PLANKS ? woodName(material) : material} to keep building`)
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
    // Clear anything in the spot, also flowers and grass: some (like wildflowers) can't be built over.
    if (target && !target.name.endsWith('air') && target.name !== 'water') {
      await goNear(pos)
      await bot.dig(target)
    }
    const r = refOverride || reference(pos)
    if (!r) throw new Error('nothing to place against')
    await bot.pathfinder.goto(new goals.GoalPlaceBlock(pos, bot.world, { range: 4.5 }))
    await s.makeRoomToPlace(pos) // never stand in the spot (the server refuses the block)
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

  // The doorway must stay open (a crafting table once ended up there).
  async function clearDoorway () {
    for (const dy of [0, 1]) {
      const block = bot.blockAt(site.origin.offset(DOOR[0], DOOR[1] + dy, DOOR[2]))
      if (block && !isOpen(block) && !block.name.endsWith('_door')) {
        console.log(`[house] Clearing the ${block.name} out of the doorway`)
        await goNear(block.position)
        await bot.dig(block)
        return true
      }
    }
    return false
  }

  // The upper roof layers are too high to reach from the ground: build a pillar next to the house,
  // climb it and step onto the overhanging roof. (The path-finder digs the pillar away on the way down.)
  const ROOF_TOP = WALL_HEIGHT + 2 // standing height on top of the first roof layer, relative to the floor
  const onRoof = () => bot.entity.position.y >= site.origin.y + ROOF_TOP - 0.1
  async function climbToRoof () {
    const x = site.origin.x - 2
    const z = site.origin.z + 3
    const g = groundHeight(x, z, site.origin.y)
    if (!g) throw new Error('no ground next to the house to climb from')
    const feetY = g.y + 1
    await bot.pathfinder.goto(new goals.GoalBlock(x, feetY, z))
    const levels = site.origin.y + ROOF_TOP - feetY
    console.log(`[house] Climbing onto the roof (${levels} blocks up)`)
    await s.pillarUp(levels)
    await bot.pathfinder.goto(new goals.GoalBlock(x + 1, site.origin.y + ROOF_TOP, z))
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
      const inBox = o.x >= -1 && o.x <= SIZE && o.z >= -1 && o.z <= SIZE && o.y >= 0 && o.y <= WALL_HEIGHT + 4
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
      // Pick the spot by the village: walk there first.
      if (village && village.center() && village.distance() > 40) {
        console.log(`[house] Going to the village to pick a spot for my house (${Math.round(village.distance())} blocks away)`)
        await s.walkToward(village.center(), 32)
        return
      }
      // Deep under the village (in a cave): climb out first, the house goes on the surface.
      if (village && village.center() && bot.entity.position.y < village.center().y - 8) {
        console.log(`[house] I'm underground (y ${Math.floor(bot.entity.position.y)}), going up to build my house`)
        await s.toSurface()
        return
      }
      const found = chooseSite()
      if (!found) {
        s.say("This area is too bumpy for a house. I'll look somewhere flatter.")
        await s.explore()
        return
      }
      site = { origin: found.origin, finished: false, furnished: false, wood: mostWood() }
      saveSite()
      s.say(`Found a good spot for my house at ${site.origin.x}, ${site.origin.y}, ${site.origin.z}!`)
    }
    chooseWood()
    protectHouse()

    if (await clearInside()) return
    if (await clearDoorway()) return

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

    if (next.pos.y - site.origin.y >= ROOF_TOP && !onRoof()) await climbToRoof()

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

    // Come down off the roof first (the path-finder digs down the pillar).
    if (onRoof()) await bot.pathfinder.goto(new goals.GoalNear(o.x - 3, o.y, o.z + 3, 1))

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

    for (const [x, y, z, dx, dz] of OUTSIDE_TORCHES) {
      const torchPos = o.offset(x, y, z)
      const torch = bot.inventory.items().find((i) => i.name === 'torch')
      if (free(torchPos) && torch && tries(`outside torch ${x}`)) {
        return placeAt(torchPos, torch, { ref: bot.blockAt(torchPos.offset(dx, 0, dz)), face: new Vec3(-dx, 0, -dz) })
      }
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
    logTest,
    woodType: () => site && site.wood,
    // Good enough to spend the night in: walls and the first roof layer have no holes
    // (wrong wood or missing glass don't matter for that).
    canShelter: () => {
      if (!site) return false
      return BLUEPRINT.every((b) => {
        if (b.offset.y < 1 || b.offset.y > WALL_HEIGHT + 1 || b.material === MATERIAL.GLASS) return true
        const block = bot.blockAt(site.origin.plus(b.offset))
        return !!block && !isOpen(block) // too far away to see it: doesn't count
      })
    },
    // For the dashboard: how far the house is (missing = null when it's too far away to see).
    progress: () => {
      if (!site) return null
      const all = targets()
      let miss = 0
      for (const t of all) {
        const block = bot.blockAt(t.pos)
        if (!block) { miss = null; break }
        if (!matches(block, t.material)) miss++
      }
      return { origin: site.origin, version: VERSION, wood: site.wood, total: all.length, missing: miss, finished: !!site.finished, furnished: !!site.furnished }
    },
    // Start over somewhere else (the old house stays standing; its save is kept as house-<x>_<z>.json).
    abandon: (why) => {
      if (!site) return
      const o = site.origin
      try { fs.copyFileSync(SAVE_FILE, path.join(path.dirname(SAVE_FILE), `house-${o.x}_${o.z}.json`)) } catch (err) { }
      try { fs.unlinkSync(SAVE_FILE) } catch (err) { }
      console.log(`[house] Leaving the house at ${o} (${why}); I'll build a new one`)
      site = null
    },
    buildStep,
    furnishStep,
    home: () => site && site.origin.offset(3, 1, 3)
  }
}

module.exports = { createHouseBuilder, WINDOW_COUNT: WINDOWS.length, TORCH_COUNT: TORCHES.length + OUTSIDE_TORCHES.length }
