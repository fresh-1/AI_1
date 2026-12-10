// House builder: picks a flat spot, then builds a furnished 7x9 house (v4), the "basic house in 9 layers"
// from the video Faze sent (youtube.com/shorts/iL4s_vUAGwc):
//
//   1 Foundation: 7 wide x 9 deep; a ring of cobblestone with a planks floor inside, sitting in the ground
//                 (cobblestone filled in under any low corner, so it never floats)
//   2-4 Walls:    planks, logs up the corners, glass pane windows 2 high on every side
//   5 Beams:      a ring of logs on top of the walls with a planks ceiling inside, and stairs all along
//                 both long sides hanging over the edge (the eaves)
//   6-8 Roof:     rows of stairs, each one block in and one block up, from both sides
//   9 Ridge:      a row of slabs along the top
//   The front and back are closed with planks under the roof (a window in the back one).
//   Door:         wooden door in the middle of the front, a cobblestone path and a torch on each side
//   Inside:       torches, crafting table, furnace, chest, bed (if it has wool)
// All the wood (logs, planks, stairs, slabs) is one kind.
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { sleep } = require('./skills')

const W = 7 // width (x), the front with the door is at z = 0
const L = 9 // depth (z)
const WALL_HEIGHT = 4 // walls y 1-3, the log ring and ceiling at y 4
const SAVE_FILE = path.join(__dirname, '..', 'house.json')
const VERSION = 4 // houses saved by an older version get renovated to this design

// Material types in the blueprint. Logs, planks, stairs and slabs are the house's own kind of wood.
const DEBUG = !!process.env.BOT_DEBUG
const MATERIAL = { LOG: 'log', PLANKS: 'planks', STAIRS: 'stairs', SLAB: 'slab', STONE: 'cobblestone', GLASS: 'glass_pane' }
const WOODEN = [MATERIAL.LOG, MATERIAL.PLANKS, MATERIAL.STAIRS, MATERIAL.SLAB]

const WINDOWS = [
  [1, 2, 0], [5, 2, 0], [1, 3, 0], [5, 3, 0], // front, either side of the door
  [0, 2, 2], [0, 3, 2], [0, 2, 6], [0, 3, 6], // left side
  [6, 2, 2], [6, 3, 2], [6, 2, 6], [6, 3, 6], // right side
  [3, 2, 8], [3, 3, 8], // back
  [3, 5, 8] // back gable
]
const PANES_PER_CRAFT = 16 // 6 glass -> 16 glass panes
const DOOR = [3, 1, 0] // bottom half; the top half is [3, 2, 0]
const PATH = [[3, -1, -1], [3, -1, -2], [3, -1, -3]] // cobblestone path from the door, in the ground

// Blocks that go inside after the shell is built: [x, y, z, item]
const FURNITURE = [
  [1, 1, 7, 'crafting_table'],
  [2, 1, 7, 'furnace'],
  [5, 1, 7, 'chest']
]
const CHEST = FURNITURE.find((f) => f[3] === 'chest')
const TORCHES = [
  // [x, y, z, dx, dz] - torch position and the direction of the wall it hangs on
  [2, 3, 7, 0, 1], // (not on the back window)
  [1, 3, 4, -1, 0],
  [5, 3, 4, 1, 0],
  [3, 3, 1, 0, -1]
]
const OUTSIDE_TORCHES = [[2, 2, -1, 0, 1], [4, 2, -1, 0, 1]] // either side of the door
const BED = [1, 1, 2] // bed foot; head goes toward +z (the bot stands at z=1 facing +z)

function blueprint () {
  const blocks = []
  const add = (x, y, z, material, facing) => blocks.push({ offset: new Vec3(x, y, z), material, facing })
  const isWindow = (x, y, z) => WINDOWS.some(([a, b, c]) => a === x && b === y && c === z)
  const isDoor = (x, y, z) => x === DOOR[0] && z === DOOR[2] && (y === 1 || y === 2)
  const lastX = W - 1
  const lastZ = L - 1
  const edge = (x, z) => x === 0 || z === 0 || x === lastX || z === lastZ

  // 1: foundation
  for (let x = 0; x < W; x++) for (let z = 0; z < L; z++) add(x, 0, z, edge(x, z) ? MATERIAL.STONE : MATERIAL.PLANKS)
  // 2-4: walls, logs up the corners
  for (let y = 1; y < WALL_HEIGHT; y++) {
    for (let x = 0; x < W; x++) {
      for (let z = 0; z < L; z++) {
        if (!edge(x, z) || isDoor(x, y, z)) continue
        const corner = (x === 0 || x === lastX) && (z === 0 || z === lastZ)
        add(x, y, z, corner ? MATERIAL.LOG : isWindow(x, y, z) ? MATERIAL.GLASS : MATERIAL.PLANKS)
      }
    }
  }
  // 5: the log ring (beams) and a planks ceiling inside it; it stands on that to build the roof
  for (let x = 0; x < W; x++) for (let z = 0; z < L; z++) add(x, WALL_HEIGHT, z, edge(x, z) ? MATERIAL.LOG : MATERIAL.PLANKS)
  // 5-9: the roof. Row k of stairs sits at x = k-1 (left) and lastX-k+1 (right), at y = WALL_HEIGHT + k,
  // from the front overhang to the back one; the left ones face east (+x), the right ones west, so they
  // climb toward the middle. Under the roof, solid planks (so every stair has something to sit on, and
  // the front and back are closed). On top, a row of slabs.
  const mid = Math.floor(W / 2)
  for (let k = 0; k <= mid; k++) {
    const y = WALL_HEIGHT + k
    for (let z = -1; z <= L; z++) {
      add(k - 1, y, z, MATERIAL.STAIRS, 'east')
      add(lastX - k + 1, y, z, MATERIAL.STAIRS, 'west')
    }
  }
  for (let y = WALL_HEIGHT + 1; y < WALL_HEIGHT + mid; y++) {
    const k = y - WALL_HEIGHT // stairs of row k are at x = k-1 and lastX-k+1: fill between them
    for (let x = k; x <= lastX - k; x++) {
      for (let z = 0; z < L; z++) add(x, y, z, isWindow(x, y, z) ? MATERIAL.GLASS : MATERIAL.PLANKS)
    }
  }
  for (let z = -1; z <= L; z++) add(mid, WALL_HEIGHT + mid, z, MATERIAL.SLAB)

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
      const loaded = { origin: new Vec3(data.x, data.y, data.z), finished: !!data.finished, furnished: !!data.furnished, wood: data.wood, oldWoods: data.oldWoods || [] }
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
      oldWoods: site.oldWoods || [],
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
  const woodName = (material) => `${site.wood}_${material}` // log, planks, stairs or slab

  function matches (block, material, facing) {
    if (!block) return false
    if (!WOODEN.includes(material)) return block.name === material
    // Wood already built in from an earlier kind counts too (Faze 2026-12-10 let it finish with another wood
    // when its own ran out nearby).
    if (![site.wood, ...(site.oldWoods || [])].some((w) => block.name === `${w}_${material}`)) return false
    if (material === MATERIAL.STAIRS || material === MATERIAL.SLAB) {
      // Stairs the wrong way round, or upside down, get dug out and put back right.
      const p = block.getProperties ? block.getProperties() : {}
      if (facing && p.facing && p.facing !== facing) return false
      if ((p.half && p.half !== 'bottom') || (p.type && p.type !== 'bottom')) return false
    }
    return true
  }

  function isOpen (block) {
    return !block || block.boundingBox === 'empty' || block.name.endsWith('air')
  }

  function targets () {
    return foundation().concat(BLUEPRINT
      .filter((b) => !(b.material === MATERIAL.GLASS && windowsOpen))
      .map((b) => ({ pos: site.origin.plus(b.offset), material: b.material, facing: b.facing })))
  }
  // Under the floor: on ground that dips by a block it looked like it was floating (Faze). Fill any gap
  // under the floor and its walls with cobblestone, down to solid ground (at most 3 deep).
  function foundation () {
    const out = []
    for (let x = 0; x < W; x++) {
      for (let z = 0; z < L; z++) {
        for (let y = -1; y >= -3; y--) {
          const pos = site.origin.offset(x, y, z)
          const b = bot.blockAt(pos)
          if (!b || (b.boundingBox === 'block' && !b.name.includes('leaves') && !isLog(b.name))) break
          out.push({ pos, material: MATERIAL.STONE })
        }
      }
    }
    return out
  }
  // Trees right next to the house (in the walls' or roof's way, or growing through it) look wrong (Faze):
  // logs within 2 blocks of the walls, up to above the roof, that aren't part of the house.
  const blueprintKeys = new Set(BLUEPRINT.map((b) => `${b.offset.x},${b.offset.y},${b.offset.z}`))
  function treeLogsByHouse () {
    if (!site) return []
    const out = []
    for (let x = -3; x <= W + 2; x++) {
      for (let z = -3; z <= L + 2; z++) {
        for (let y = -1; y <= WALL_HEIGHT + 8; y++) {
          if (blueprintKeys.has(`${x},${y},${z}`)) continue
          const b = bot.blockAt(site.origin.offset(x, y, z))
          if (b && isLog(b.name)) out.push(b)
        }
      }
    }
    return out
  }
  async function clearTrees () {
    const logs = treeLogsByHouse()
    if (logs.length === 0) return false
    console.log(`[house] Cutting down the tree next to my house (${logs.length} logs)`)
    const keys = new Set(logs.map((b) => key(b.position)))
    const got = await s.collect((n) => isLog(n), Math.min(8, logs.length), 32, (b) => keys.has(key(b.position)))
    if (got === 0) {
      // Out of reach from the ground (above the roof): leave it, so it doesn't try forever.
      for (const b of logs) failedSpots.set('tree:' + key(b.position), 9)
      return false
    }
    return true
  }

  // Blueprint positions that don't have the right block yet.
  function missing () {
    if (!site) return BLUEPRINT.map((b) => ({ pos: null, material: b.material }))
    return targets().filter((t) => {
      const block = bot.blockAt(t.pos)
      return block && !matches(block, t.material, t.facing)
    })
  }

  // How many of each material we still need to place.
  function remainingNeeds () {
    const needs = { log: 0, planks: 0, stairs: 0, slab: 0, cobblestone: 0, glass_pane: 0, glass: 0 }
    for (const t of missing()) needs[t.material]++
    // Stairs come 4 from 6 planks, slabs 6 from 3: count them as planks.
    if (site && site.wood) {
      needs.planks += Math.ceil(Math.max(0, needs.stairs - s.count(woodName(MATERIAL.STAIRS))) / 4) * 6
      needs.planks += Math.ceil(Math.max(0, needs.slab - s.count(woodName(MATERIAL.SLAB))) / 6) * 3
    }
    if (windowsOpen) needs.glass_pane = 0
    // Panes come 16 at a time from 6 glass.
    const panesToCraft = Math.max(0, needs.glass_pane - s.count('glass_pane'))
    needs.glass = Math.ceil(panesToCraft / PANES_PER_CRAFT) * 6
    return needs
  }

  // Logs the house wants. Any kind of wood will do, but one kind for the whole house (Faze: "he can use any
  // type of wood but he has to use the same type for a house"). Before any wood is built in, the house takes
  // the kind that grows here when its own doesn't (it used to chop spruce for a birch house, which never
  // counted). Once wood is in the walls it only ever gathers that kind, searching further if it must.
  let woodBuiltCache = { t: 0, v: null }
  const woodBuilt = () => {
    if (!site) return null
    if (Date.now() - woodBuiltCache.t > 10000) woodBuiltCache = { t: Date.now(), v: woodAlreadyUsed() }
    return woodBuiltCache.v
  }
  function logTest () {
    if (!site || !site.wood) return isLog
    const own = `${site.wood}_log`
    // (Only logs it can reach count: trunks left hanging in the air kept the house on acacia with no
    // acacia it could chop.)
    const ownIds = [bot.registry.blocksByName[own]?.id].filter((x) => x !== undefined)
    const reachable = bot.findBlocks({ matching: ownIds, maxDistance: 48, count: 40 }).some((p) => !s.logReachable || s.logReachable(p))
    if (reachable) return (name) => name === own
    // None of its own wood growing within 48 blocks: finish with the kind that grows here (Faze 2026-12-10:
    // "I will give you all perm, but you have to make it all done before 6AM": the acacia by the house ran out
    // and every trip went far). The old kind already built in still counts.
    const here = bot.findBlock({ matching: (b) => isLog(b.name), maxDistance: 48 })
    if (here && woodOf(here.name) !== site.wood && s.count(own) + s.count(`${site.wood}_planks`) / 4 < 4) {
      console.log(`[house] No ${site.wood} trees here: the rest of the house will be ${woodOf(here.name)} wood`)
      if (woodBuilt()) site.oldWoods = [...new Set([...(site.oldWoods || []), site.wood])]
      site.wood = woodOf(here.name)
      saveSite()
    }
    const now = `${site.wood}_log`
    return (name) => name === now
  }

  // Keep the house area clear of crafting tables, furnaces and scaffolding.
  function isReserved (pos) {
    if (!site) return false
    const o = pos.minus(site.origin)
    return o.x >= -2 && o.x <= W + 1 && o.z >= -4 && o.z <= L + 1 && o.y >= -1 && o.y <= WALL_HEIGHT + 5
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
    for (let x = 0; x < W; x++) {
      for (let z = 0; z < L; z++) {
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
    const y0 = top // the floor replaces the top layer of ground (sits in it, not on it)
    let obstacles = 0
    for (let x = -1; x <= W; x++) {
      for (let z = -1; z <= L; z++) {
        for (let y = 1; y <= WALL_HEIGHT + 2; y++) {
          if (!isOpen(bot.blockAt(new Vec3(x0 + x, y0 + y, z0 + z)))) obstacles++
        }
      }
    }
    if (obstacles > 12) return null
    // Not by water (new world: it picked a spot at a lake shore, got pushed about by the water on every
    // trip home and drowned in a flooded cave under it). No water within 4 blocks of the walls.
    for (let x = -4; x <= W + 3; x++) {
      for (let z = -4; z <= L + 3; z++) {
        for (let y = -3; y <= 1; y++) {
          if ((bot.blockAt(new Vec3(x0 + x, y0 + y, z0 + z))?.name || '') === 'water') return null
        }
      }
    }
    // No trees right by the house (within 2 blocks of its walls): a tree growing next to or through it
    // looked wrong. Leaves are fine, they get cleared or fall off.
    for (let x = -2; x <= W + 1; x++) {
      for (let z = -2; z <= L + 1; z++) {
        for (let y = 0; y <= WALL_HEIGHT + 6; y++) {
          if (isLog(bot.blockAt(new Vec3(x0 + x, y0 + y, z0 + z))?.name || '')) return null
        }
      }
    }
    return { origin: new Vec3(x0, y0, z0), obstacles }
  }

  // With a village: build next to it, not in it (16-64 blocks from its centre, on no paths or fields).
  function nearVillageOk (origin) {
    const c = village && village.center()
    if (!c) return true
    const d = Math.hypot(origin.x + W / 2 - c.x, origin.z + L / 2 - c.z)
    if (d < 16 || d > 64) return false
    for (let x = -1; x <= W; x++) {
      for (let z = -1; z <= L; z++) {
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
    if (WOODEN.includes(material)) return items.find((i) => i.name === woodName(material))
    return items.find((i) => i.name === material)
  }

  // 1 when it has this material, or the wood to make it right now.
  function canPlaceNow (material) {
    if (itemFor(material)) return 1
    const logs = WOODEN.includes(material) ? s.count(woodName(MATERIAL.LOG)) : 0
    const planks = WOODEN.includes(material) ? s.count(woodName(MATERIAL.PLANKS)) : 0
    if (material === MATERIAL.PLANKS) return logs > 0 ? 1 : 0
    if (material === MATERIAL.STAIRS) return planks >= 6 || logs >= 2 ? 1 : 0
    if (material === MATERIAL.SLAB) return planks >= 3 || logs >= 1 ? 1 : 0
    if (material === MATERIAL.GLASS) return s.count('glass') >= 6 ? 1 : 0
    return 0
  }

  // How many of the missing blocks it could put on with what it carries now (stairs and slabs it holds).
  function placeableNow () {
    if (!site || !site.wood || site.finished) return 0
    const m = missing()
    const n = (mat) => m.filter((t) => t.material === mat).length
    return Math.min(n(MATERIAL.STAIRS), s.count(woodName(MATERIAL.STAIRS))) + Math.min(n(MATERIAL.SLAB), s.count(woodName(MATERIAL.SLAB))) +
      Math.min(n(MATERIAL.PLANKS), s.count(woodName(MATERIAL.PLANKS)) + 4 * s.count(woodName(MATERIAL.LOG)))
  }

  async function ensureItem (material) {
    let item = itemFor(material)
    if (!item && material === MATERIAL.PLANKS && s.count(woodName(MATERIAL.LOG)) > 0) {
      // 4 logs at a time (16 planks): every craft can get lost on this server ("never arrived"), so fewer
      // crafts means fewer of those, and fewer trips back to the crafting table.
      await s.craft(woodName(MATERIAL.PLANKS), Math.min(4, s.count(woodName(MATERIAL.LOG))))
      item = itemFor(material)
    }
    if (!item && (material === MATERIAL.STAIRS || material === MATERIAL.SLAB)) {
      const planksNeeded = material === MATERIAL.STAIRS ? 6 : 3
      if (s.count(woodName(MATERIAL.PLANKS)) < planksNeeded && s.count(woodName(MATERIAL.LOG)) > 0) {
        await s.craft(woodName(MATERIAL.PLANKS), Math.min(2, s.count(woodName(MATERIAL.LOG))))
      }
      if (s.count(woodName(MATERIAL.PLANKS)) >= planksNeeded) await s.craft(woodName(material))
      item = itemFor(material)
    }
    if (!item && material === MATERIAL.GLASS && s.count('glass') >= 6) {
      await s.craft('glass_pane')
      item = itemFor(material)
    }
    if (!item && WOODEN.includes(material)) {
      // None of the house's wood left and none growing nearby, but plenty of another kind: switch to that.
      const other = mostWood()
      const ownNearby = s.findNear(`${site.wood}_log`, 48, 15000)
      // (Only while no wood is built in yet: one kind of wood for the whole house.)
      if (other !== site.wood && !ownNearby && s.count((n) => n === `${other}_log`) >= 8) {
        console.log(`[house] No ${site.wood} wood around, switching the house to ${other}`)
        if (woodBuilt()) site.oldWoods = [...new Set([...(site.oldWoods || []), site.wood])]
        site.wood = other
        saveSite()
        return ensureItem(material)
      }
    }
    if (!item) throw new Error(`I need more ${WOODEN.includes(material) ? woodName(material === MATERIAL.LOG ? MATERIAL.LOG : MATERIAL.PLANKS) : material} to keep building`)
    return item
  }

  // Find a solid neighbour we can place against.
  function reference (pos, noAbove = false) {
    // (Stairs and slabs never against the block above: that puts them in upside down.)
    const dirs = noAbove ? [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] : [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
    for (const [dx, dy, dz] of dirs) {
      const ref = bot.blockAt(pos.offset(dx, dy, dz))
      if (ref && ref.boundingBox === 'block') return { ref, face: new Vec3(-dx, -dy, -dz) }
    }
    return null
  }

  const YAW = { north: 0, west: Math.PI / 2, south: Math.PI, east: -Math.PI / 2 }
  const wrongWay = new Map() // spot -> times it dug out its own stair/slab to put it back the right way
  async function placeAt (pos, itemOrMaterial, refOverride, facing) {
    const target = bot.blockAt(pos)
    // Clear anything in the spot, also flowers and grass: some (like wildflowers) can't be built over.
    if (target && !target.name.endsWith('air') && target.name !== 'water') {
      // Its own stair the wrong way round: it dug one out and put it back wrong 14 times in 25 s (and
      // lost 36 stairs that way). After 3 tries, leave it as it is.
      if (/_stairs$|_slab$/.test(target.name)) {
        const k = key(pos)
        const n = (wrongWay.get(k) || 0) + 1
        wrongWay.set(k, n)
        if (DEBUG) console.log(`[debug] ${target.name} at ${pos} is ${JSON.stringify(target.getProperties())}, want facing ${facing}: putting it back (try ${n})`)
        if (n > 3) throw new Error(`the ${target.name.replace(/_/g, ' ')} at ${pos} keeps going on the wrong way round, leaving it`)
      }
      await goNear(pos)
      await bot.dig(target)
    }
    const shaped = itemOrMaterial === MATERIAL.STAIRS || itemOrMaterial === MATERIAL.SLAB
    const r = refOverride || reference(pos, shaped)
    if (!r) throw new Error('nothing to place against')
    await bot.pathfinder.goto(new goals.GoalPlaceBlock(pos, bot.world, { range: 4.5 }))
    await s.makeRoomToPlace(pos) // never stand in the spot (the server refuses the block)
    const item = typeof itemOrMaterial === 'string' ? await ensureItem(itemOrMaterial) : itemOrMaterial
    await bot.equip(item, 'hand')
    if (shaped) {
      // Stairs face the way the player looks: turn that way first, then place without looking at the
      // spot (that would turn it again), clicking the lower half so they sit the right way up.
      if (facing) {
        await bot.look(YAW[facing], 0, true)
        await bot.waitForTicks(2) // (the server takes the facing from the last look it got)
      }
      await bot._placeBlockWithOptions(r.ref, r.face, { half: 'bottom', forceLook: 'ignore', swingArm: 'right' })
      return
    }
    await bot.placeBlock(r.ref, r.face)
  }

  async function goNear (pos) {
    await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3))
  }

  // Water got into the house (from a spring it dug open): it ran through the front wall and the floor, and
  // the bot couldn't find a path to half the walls ("No path to the goal", 5 times in a row). Fill each
  // water source on the site with dirt or stone; inside the house, dig the block out again afterwards.
  const FILLERS = ['dirt', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite']
  let drainTries = 0
  async function drainSite () {
    if (drainTries >= 12) return false
    const sources = []
    for (let y = 0; y <= WALL_HEIGHT; y++) {
      for (let x = -2; x <= W + 1; x++) {
        for (let z = -4; z <= L + 1; z++) {
          const b = bot.blockAt(site.origin.offset(x, y, z))
          if (b && b.name === 'water' && (b.getProperties().level ?? 0) === 0) sources.push(b)
        }
      }
    }
    if (sources.length === 0) return false
    const item = bot.inventory.items().find((i) => FILLERS.includes(i.name))
    if (!item) return false
    drainTries++
    const me = bot.entity.position
    const w = sources.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
    console.log(`[house] Water on the house site at ${w.position} (${sources.length} sources): filling it in`)
    try {
      await goNear(w.position)
      for (const [x, y, z] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
        const ref = bot.blockAt(w.position.offset(x, y, z))
        if (!ref || ref.boundingBox !== 'block') continue
        try {
          await bot.equip(item, 'hand')
          await bot.placeBlock(ref, new Vec3(-x, -y, -z))
          break
        } catch (err) { /* another side */ }
      }
      // A filler block inside the house would be in the way: take it out (the water is gone now).
      const o = w.position.minus(site.origin)
      const inside = o.x >= 1 && o.x <= W - 2 && o.z >= 1 && o.z <= L - 2 && o.y >= 1
      const placed = bot.blockAt(w.position)
      if (inside && placed && FILLERS.includes(placed.name)) await bot.dig(placed).catch(() => {})
    } catch (err) {
      if (DEBUG) console.log(`[debug] couldn't fill the water at ${w.position}: ${err.message}`)
    }
    return true
  }

  // Clear anything inside the house that would be in the way.
  const treesGivenUp = () => [...failedSpots.keys()].some((k) => k.startsWith('tree:'))
  async function clearInside () {
    for (let y = 1; y < WALL_HEIGHT; y++) {
      for (let x = 1; x < W - 1; x++) {
        for (let z = 1; z < L - 1; z++) {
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
  // climb it and step over the eaves onto the ceiling. (The path-finder digs the pillar away on the way down.)
  const ROOF_TOP = WALL_HEIGHT + 1 // standing height on top of the ceiling, relative to the floor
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
    await bot.pathfinder.goto(new goals.GoalNear(site.origin.x + 3, site.origin.y + ROOF_TOP + 1, site.origin.z + 4, 4))
  }

  // Blocks of an older design that aren't part of this one (the old roof above the new one, the old back
  // wall now inside...): planks, logs, glass panes and cobblestone in the house's space that aren't in the
  // blueprint. Leaving them looked like junk stuck to the house.
  function leftovers () {
    const out = []
    for (let x = -1; x <= W; x++) {
      for (let z = -1; z <= L; z++) {
        for (let y = 1; y <= WALL_HEIGHT + 6; y++) {
          if (blueprintKeys.has(`${x},${y},${z}`)) continue
          if (x === DOOR[0] && z === DOOR[2] && y <= 2) continue
          const b = bot.blockAt(site.origin.offset(x, y, z))
          if (!b || (failedSpots.get(key(b.position)) || 0) >= 3) continue
          if (isLog(b.name) || isPlanks(b.name) || b.name === 'glass_pane' || b.name === 'cobblestone' ||
            /_(stairs|slab)$/.test(b.name)) out.push(b)
        }
      }
    }
    return out
  }
  // Dig one: one in reach right now, or (with `any`) the nearest one, climbing onto the roof if it's up there.
  async function clearLeftover (any) {
    const eye = bot.entity.position.offset(0, 1.62, 0)
    const left = leftovers().sort((a, b) => eye.distanceTo(a.position) - eye.distanceTo(b.position))
    const b = left[0]
    if (!b || (!any && eye.distanceTo(b.position.offset(0.5, 0.5, 0.5)) > 4.3)) return false
    console.log(`[house] Taking away the old ${b.name} at ${b.position} (not part of the new design)`)
    try {
      if (b.position.y - site.origin.y >= ROOF_TOP && !onRoof()) await climbToRoof()
      await goNear(b.position)
      await bot.dig(b)
      failedSpots.delete(key(b.position))
    } catch (err) {
      failedSpots.set(key(b.position), (failedSpots.get(key(b.position)) || 0) + 1)
      throw err
    }
    return true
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
      const inBox = o.x >= -1 && o.x <= W && o.z >= -1 && o.z <= L && o.y >= 0 && o.y <= WALL_HEIGHT + 4
      if (!inBox) return 0
      if (block.name.endsWith('_door')) return 0 // it may walk through the door
      return 100 // never break house blocks
    })
    moves.exclusionAreasPlace.push((block) => {
      if (!site) return 0
      const o = block.position.minus(site.origin)
      const inside = o.x >= 1 && o.x <= W - 2 && o.z >= 1 && o.z <= L - 2 && o.y >= 1 && o.y < WALL_HEIGHT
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
    if (!treesGivenUp() && await clearTrees()) return

    if (await clearLeftover(false)) return
    if (await drainSite()) return
    const todo = missing().filter((t) => (failedSpots.get(key(t.pos)) || 0) < 3)
    if (todo.length === 0 && await clearLeftover(true)) return
    if (todo.length === 0) {
      site.finished = true
      saveSite()
      s.say('The house shell is finished! Now for the inside.')
      return
    }

    // Build bottom-up, always picking a block that has something to place against.
    const me = bot.entity.position
    const next = todo
      .filter((t) => reference(t.pos, t.material === MATERIAL.STAIRS || t.material === MATERIAL.SLAB))
      // What it carries (or can make on the spot) first: with 52 stairs in its bag and no planks it gave up
      // ("I need more acacia_planks") and walked off for wood instead of putting the stairs on.
      .sort((a, b) => (canPlaceNow(b.material) - canPlaceNow(a.material)) || (a.pos.y - b.pos.y) || (a.pos.distanceTo(me) - b.pos.distanceTo(me)))[0]
    if (!next) throw new Error('no block I can reach to place next')

    if (next.pos.y - site.origin.y >= ROOF_TOP && !onRoof()) await climbToRoof()

    try {
      await placeAt(next.pos, next.material, null, next.facing)
      failedSpots.delete(key(next.pos))
    } catch (err) {
      if (err.message.startsWith('I need more')) throw err
      if (DEBUG) console.log(`[debug] couldn't put ${next.material} at ${next.pos} (try ${(failedSpots.get(key(next.pos)) || 0) + 1}): ${err.message}`)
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
        // The kind it has most of (it picked 1 oak plank and failed: "missing materials for oak_door").
        const planks = bot.inventory.items().filter((i) => isPlanks(i.name)).sort((a, b) => s.count(b.name) - s.count(a.name))[0]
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
    const chestBlock = bot.blockAt(site.origin.offset(CHEST[0], CHEST[1], CHEST[2]))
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

  // Evening job at home (Faze: "add things to do when it's in the house"): turn the logs it carries into the
  // planks, stairs and slabs the house still needs, ready for building. Returns how many crafts it did.
  async function prepareMaterials () {
    if (!site || !site.wood) return 0
    const needs = remainingNeeds()
    const missingNow = missing()
    const want = { stairs: 0, slab: 0 }
    for (const t of missingNow) if (t.material === MATERIAL.STAIRS || t.material === MATERIAL.SLAB) want[t.material]++
    let crafts = 0
    const log = woodName(MATERIAL.LOG)
    const planks = woodName(MATERIAL.PLANKS)
    const planksWanted = needs.planks + 6 // (a few spare for a crafting table or a door)
    for (let i = 0; i < 8; i++) {
      const stairsShort = want.stairs - s.count(woodName(MATERIAL.STAIRS))
      const slabShort = want.slab - s.count(woodName(MATERIAL.SLAB))
      if (stairsShort > 0 && s.count(planks) >= 6) { await s.craft(woodName(MATERIAL.STAIRS)); crafts++; continue }
      if (slabShort > 0 && s.count(planks) >= 3) { await s.craft(woodName(MATERIAL.SLAB)); crafts++; continue }
      if (s.count(log) > 0 && s.count(planks) < planksWanted) { await s.craft(planks, Math.min(4, s.count(log))); crafts++; continue }
      break
    }
    return crafts
  }
  // Something it could make for the house from what it carries.
  function canPrepare () {
    if (!site || !site.wood) return false
    const log = s.count(woodName(MATERIAL.LOG))
    const planks = s.count(woodName(MATERIAL.PLANKS))
    if (log === 0 && planks < 3) return false
    const m = missing()
    const stairs = m.filter((t) => t.material === MATERIAL.STAIRS).length - s.count(woodName(MATERIAL.STAIRS))
    const slab = m.filter((t) => t.material === MATERIAL.SLAB).length - s.count(woodName(MATERIAL.SLAB))
    const plank = m.filter((t) => t.material === MATERIAL.PLANKS).length - planks
    return (stairs > 0 && (planks >= 6 || log > 0)) || (slab > 0 && (planks >= 3 || log > 0)) || (plank > 0 && log > 0)
  }

  return {
    isReserved,
    prepareMaterials,
    canPrepare,
    placeableNow,
    wood: () => site && site.wood,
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
        if (b.offset.y < 1 || b.offset.y > WALL_HEIGHT || b.material === MATERIAL.GLASS) return true
        const block = bot.blockAt(site.origin.plus(b.offset))
        return !!block && !isOpen(block) // too far away to see it: doesn't count
      })
    },
    // For the dashboard: how far the house is (missing = null when it's too far away to see).
    progress: () => {
      if (!site) return null
      const all = targets()
      let miss = 0
      const byMaterial = {}
      for (const t of all) {
        const block = bot.blockAt(t.pos)
        if (!block) { miss = null; break }
        if (!matches(block, t.material, t.facing)) { miss++; byMaterial[t.material] = (byMaterial[t.material] || 0) + 1 }
      }
      return { origin: site.origin, version: VERSION, wood: site.wood, total: all.length, missing: miss, missingBy: byMaterial, finished: !!site.finished, furnished: !!site.furnished }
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
