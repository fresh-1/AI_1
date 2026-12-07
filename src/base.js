// Underground base: a temporary home dug into the rock once it has stone tools, until the house is done.
// (Faze: "after get stone tool make a temporary base underground to storage item and place to keep AI
// safe ... make sure it has a door for way to out".)
//
//   Way in:   from the surface, a staircase 4 steps down, 1 wide, 3 high
//   Door:     a wooden door where the stairs meet the room
//   Room:     5 deep x 7 wide x 3 high, dug out of the rock; any hole in the floor, walls or ceiling
//             (a cave, water, gravel) is filled with cobblestone
//   Inside:   along the back wall 2 chests (a double chest), a furnace and a crafting table, a torch on
//             each side wall; it puts its own bed down here at night
//   Use:      it stores spare things in the chest, comes here for the night when it's near, and smelts here
//
// Layout, seen from above (d = the way the stairs go down, b = sideways):
//
//   a=6  # # # # # # # # #      back wall
//   a=5  # C C F T . . . #      C chest, F furnace, T crafting table
//   a=4  # . . . . . . . #
//   a=3  # t . . . . . t #      t torches (on the side walls)
//   a=2  # . . . . . . . #
//   a=1  # . . . . . . . #
//   a=0  # # # # D # # # #      D door
//                S              stairs going up toward -a
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')
const { goals } = require('mineflayer-pathfinder')

const SAVE_FILE = path.join(__dirname, '..', 'base.json')
// Steps down from the surface. Shallow (Faze: "it doesn't have to be deep"): the ceiling is the layer of
// ground just under the grass, so it's quick to dig and easy to get out of.
const DEPTH = 4
const LENGTH = 5 // along d
const HALF = 3 // b from -3 to 3: 7 wide
const HEIGHT = 3
const FURNITURE = [[5, -3, 'chest'], [5, -2, 'chest'], [5, -1, 'furnace'], [5, 0, 'crafting_table']]
const TORCHES = [[3, -HALF, -1], [3, HALF, 1]] // [a, b, side of the wall it hangs on]
const FALLING = ['sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel']
const EMPTY = (b) => !!b && (b.name === 'air' || b.name === 'cave_air')
const SOLID = (b) => !!b && b.boundingBox === 'block' && !FALLING.includes(b.name)
const LIQUID = (b) => !!b && (b.name === 'water' || b.name === 'lava' || b.name === 'bubble_column')

function createBase (bot, s) {
  let base = load() // { x, y, z, dx, dz, stage: 'dig' | 'fill' | 'furnish' | 'done' }
  let failedUntil = 0
  let stored = 0

  function load () {
    try { return JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')) } catch (err) { return null }
  }
  function save () { fs.writeFileSync(SAVE_FILE, JSON.stringify(base)) }

  // Cell (a, b, h) of a base whose doorway is at `door` and that goes the way (dx, dz).
  function cellOf (door, dx, dz, a, b, h) {
    return new Vec3(door.x + dx * a - dz * b, door.y + h, door.z + dz * a + dx * b)
  }
  const cell = (a, b, h) => cellOf(new Vec3(base.x, base.y, base.z), base.dx, base.dz, a, b, h)

  // Everything to dig out, in order (stairs from the top, the doorway, then the room from the door back).
  function digCells (door, dx, dz) {
    const out = []
    for (let i = DEPTH; i >= 1; i--) for (let h = 2; h >= 0; h--) out.push(cellOf(door, dx, dz, -i, 0, i - 1 + h)) // step i is i-1 up
    out.push(cellOf(door, dx, dz, 0, 0, 1), cellOf(door, dx, dz, 0, 0, 0))
    for (let a = 1; a <= LENGTH; a++) {
      for (const b of [0, -1, 1, -2, 2, -3, 3]) for (let h = HEIGHT - 1; h >= 0; h--) out.push(cellOf(door, dx, dz, a, b, h))
    }
    return out
  }
  // Floor, walls and ceiling: these must be solid rock (or get filled with cobblestone).
  function shellCells (door, dx, dz) {
    const out = []
    for (let a = 1; a <= LENGTH; a++) {
      for (let b = -HALF; b <= HALF; b++) out.push(cellOf(door, dx, dz, a, b, -1), cellOf(door, dx, dz, a, b, HEIGHT))
      for (let h = 0; h < HEIGHT; h++) out.push(cellOf(door, dx, dz, a, -HALF - 1, h), cellOf(door, dx, dz, a, HALF + 1, h))
    }
    for (let b = -HALF; b <= HALF; b++) {
      for (let h = 0; h < HEIGHT; h++) {
        out.push(cellOf(door, dx, dz, LENGTH + 1, b, h))
        if (b !== 0) out.push(cellOf(door, dx, dz, 0, b, h))
      }
    }
    out.push(cellOf(door, dx, dz, 0, 0, 2), cellOf(door, dx, dz, 0, 0, -1)) // over and under the door
    // Under the stairs and beside them (a cave there would let monsters in).
    for (let i = 1; i <= DEPTH; i++) {
      out.push(cellOf(door, dx, dz, -i, 0, i - 2))
      for (let h = 0; h < 3; h++) out.push(cellOf(door, dx, dz, -i, -1, i - 1 + h), cellOf(door, dx, dz, -i, 1, i - 1 + h))
    }
    return out
  }

  // A spot for the base from where it stands: all in rock, no water, lava or caves (a few holes are fine).
  function chooseSite () {
    const me = bot.entity.position.floored()
    if (me.y - DEPTH < -50) return null // deep down there's lava everywhere
    for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]].sort(() => Math.random() - 0.5)) {
      const door = new Vec3(me.x + dx * (DEPTH + 1), me.y - DEPTH, me.z + dz * (DEPTH + 1))
      const dig = digCells(door, dx, dz).map((p) => bot.blockAt(p))
      const shell = shellCells(door, dx, dz).map((p) => bot.blockAt(p))
      if (dig.some((b) => !b || LIQUID(b)) || shell.some((b) => !b || LIQUID(b))) continue
      if (s.isVillageBuilt && dig.some((b) => s.isVillageBuilt(b))) continue // not under a village path or house
      // Gravel or sand overhead comes down when it digs under it.
      if (shell.some((b) => FALLING.includes(b.name))) continue
      if (dig.slice(DEPTH * 3).filter(EMPTY).length > 6) continue // the room is in a cave
      if (shell.filter((b) => !SOLID(b)).length > 8) continue
      return { x: door.x, y: door.y, z: door.z, dx, dz, stage: 'dig' }
    }
    return null
  }

  // Protect it: nothing else digs its walls, floor, ceiling, door or furniture. (The room itself isn't
  // reserved: it picks up items and puts its bed down in there.)
  let partKeys = null
  const isPart = (pos) => {
    if (!base) return false
    if (!partKeys || partKeys.of !== base) {
      const door = new Vec3(base.x, base.y, base.z)
      const cells = shellCells(door, base.dx, base.dz).concat([cell(0, 0, 0), cell(0, 0, 1)],
        FURNITURE.map(([a, b]) => cell(a, b, 0)))
      partKeys = { of: base, set: new Set(cells.map((p) => `${p.x},${p.y},${p.z}`)) }
    }
    return partKeys.set.has(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`)
  }
  if (s.setReserved) s.setReserved(isPart)

  async function goNear (pos, range = 3) {
    const eye = bot.entity.position.offset(0, 1.62, 0)
    if (eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= 4.3) return
    await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, range))
  }

  function reference (pos) {
    for (const [dx, dy, dz] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
      const ref = bot.blockAt(pos.offset(dx, dy, dz))
      if (ref && ref.boundingBox === 'block') return { ref, face: new Vec3(-dx, -dy, -dz) }
    }
    return null
  }
  async function placeAt (pos, name, r = reference(pos)) {
    if (!r) throw new Error('nothing to place against')
    const target = bot.blockAt(pos)
    if (target && !EMPTY(target) && !LIQUID(target)) { await goNear(pos); await bot.dig(target) }
    await s.makeRoomToPlace(pos)
    await goNear(pos)
    const item = bot.inventory.items().find((i) => i.name === name)
    if (!item) throw new Error(`no ${name}`)
    await bot.equip(item, 'hand')
    await bot.placeBlock(r.ref, r.face)
  }

  // One piece of work per call (the brain checks for danger in between).
  async function step () {
    if (!base) {
      // Start from the surface, not from a cave or a tunnel (the first one ended up at y 26).
      if (!s.openSky(bot.entity.position)) {
        console.log('[base] Going up to the surface first: the base goes just under the ground')
        if (!await s.toSurface()) {
          failedUntil = Date.now() + 120000 // try again later, when it's up top anyway
          throw new Error("couldn't get up to the surface")
        }
      }
      const site = chooseSite()
      if (!site) {
        failedUntil = Date.now() + 120000
        throw new Error('no solid rock under here for a base, trying somewhere else later')
      }
      base = site
      save()
      console.log(`[base] Digging an underground base at ${new Vec3(base.x, base.y, base.z)}, stairs going ${dirName()}`)
      s.say('Digging myself a little base underground.')
    }
    const door = new Vec3(base.x, base.y, base.z)
    if (base.stage === 'dig') {
      let done = 0
      for (const p of digCells(door, base.dx, base.dz)) {
        const b = bot.blockAt(p)
        if (!b || EMPTY(b) || b.name.endsWith('_door') || ['chest', 'furnace', 'crafting_table', 'torch', 'wall_torch'].includes(b.name) || b.name.endsWith('_bed')) continue
        if (LIQUID(b)) { await placeAt(p, cobble()); continue } // water came in: plug it, dig it out next time
        await goNear(p)
        await bot.dig(b)
        if (++done >= 12) return
      }
      await s.pickUpNearbyItems().catch(() => {})
      base.stage = 'fill'
      save()
      console.log('[base] Dug out, now closing any holes')
      return
    }
    if (base.stage === 'fill') {
      for (const p of shellCells(door, base.dx, base.dz)) {
        const b = bot.blockAt(p)
        if (SOLID(b)) continue
        if (s.count(cobble()) === 0) throw new Error('no cobblestone left to close the holes')
        await placeAt(p, cobble())
        return
      }
      base.stage = 'furnish'
      save()
      return
    }
    if (base.stage === 'furnish') {
      // The door first: it's what makes it safe.
      const doorPos = cell(0, 0, 0)
      if (!(bot.blockAt(doorPos)?.name || '').endsWith('_door')) {
        if (!bot.inventory.items().some((i) => i.name.endsWith('_door'))) {
          const planks = await woodFor(6)
          await s.craft(planks.replace('_planks', '_door'))
        }
        const door = bot.inventory.items().find((i) => i.name.endsWith('_door'))
        if (!door) throw new Error("couldn't make a door")
        // Place it from inside the room, facing out.
        const stand = cell(2, 0, 0)
        await bot.pathfinder.goto(new goals.GoalBlock(stand.x, stand.y, stand.z))
        await bot.equip(door, 'hand')
        await bot.lookAt(doorPos.offset(0.5, 0.5, 0.5), true)
        await bot.placeBlock(bot.blockAt(doorPos.offset(0, -1, 0)), new Vec3(0, 1, 0))
        return
      }
      for (const [a, b, name] of FURNITURE) {
        const p = cell(a, b, 0)
        if (bot.blockAt(p)?.name === name) continue
        if (s.count(name) === 0) {
          try {
            if (name !== 'furnace') await woodFor(name === 'chest' ? 8 : 4)
            await s.craft(name)
          } catch (err) { continue } // not enough wood or stone yet: it stays without it
        }
        if (s.count(name) === 0) continue
        await placeAt(p, name, { ref: bot.blockAt(p.offset(0, -1, 0)), face: new Vec3(0, 1, 0) })
        return
      }
      for (const [a, b, side] of TORCHES) {
        const p = cell(a, b, 1)
        if (bot.blockAt(p)?.name === 'wall_torch' || s.count('torch') === 0) continue
        const wall = cell(a, b + side, 1)
        await placeAt(p, 'torch', { ref: bot.blockAt(wall), face: p.minus(wall) })
        return
      }
      const missing = FURNITURE.filter(([a, b, name]) => bot.blockAt(cell(a, b, 0))?.name !== name).length
      base.stage = 'done'
      save()
      console.log(`[base] My underground base is ready${missing ? ` (${missing} piece(s) of furniture still to add)` : ''}`)
      s.say('My underground base is ready: a door, chests, a furnace and a crafting table.')
    }
  }

  // Planks for the door or a chest: chop a tree nearby when it hasn't got the wood (the door kept failing
  // with "missing materials" and the base stayed without one).
  // A door needs 6 planks of one kind (it had 3 birch and 3 oak and failed): use the kind it has most of.
  async function woodFor (planks) {
    const best = () => {
      const kinds = {}
      for (const i of bot.inventory.items()) {
        const k = i.name.replace(/_(log|planks)$/, '')
        if (s.isLog(i.name)) kinds[k] = (kinds[k] || 0) + i.count * 4
        else if (s.isPlanks(i.name)) kinds[k] = (kinds[k] || 0) + i.count
      }
      return Object.entries(kinds).sort((a, b) => b[1] - a[1])[0] || [null, 0]
    }
    if (best()[1] < planks) {
      console.log('[base] Getting wood for the base')
      await s.collect(s.isLog, Math.ceil((planks - best()[1]) / 4) + 1, 48)
    }
    const [kind] = best()
    if (!kind) throw new Error('no wood for the base')
    while (s.count(`${kind}_planks`) < planks && s.count(`${kind}_log`) > 0) await s.craft(`${kind}_planks`)
    if (s.count(`${kind}_planks`) < planks) throw new Error(`not enough ${kind} wood for the base yet`)
    return `${kind}_planks`
  }
  const usable = () => !!base && (base.stage === 'done' ||
    (base.stage === 'furnish' && (bot.blockAt(cell(0, 0, 0))?.name || '').endsWith('_door')))
  const cobble = () => ['cobblestone', 'cobbled_deepslate'].find((n) => s.count(n) > 0) || 'cobblestone'
  const dirName = () => ({ '1,0': 'east', '-1,0': 'west', '0,1': 'south', '0,-1': 'north' })[`${base.dx},${base.dz}`]

  // Put spare things in the chests: everything but tools, weapons, armour, food, torches, the bed, wood,
  // what it smelts or builds with (iron, coal, sand, glass, wool) and up to 64 cobblestone.
  function keep (item) {
    const n = item.name
    if (/_(pickaxe|axe|sword|shovel|hoe|helmet|chestplate|leggings|boots|bed|door|log|planks)$/.test(n)) return true
    if (['shield', 'torch', 'stick', 'coal', 'charcoal', 'iron_ingot', 'raw_iron', 'crafting_table', 'furnace', 'glass', 'glass_pane', 'bucket', 'water_bucket'].includes(n)) return true
    if (n.endsWith('_wool') || n.includes('sand') || bot.registry.foodsByName[n]) return true
    return false
  }
  async function storeThings () {
    const chests = FURNITURE.filter(([, , name]) => name === 'chest').map(([a, b]) => bot.blockAt(cell(a, b, 0))).filter((b) => b && b.name === 'chest')
    if (!chests.length) throw new Error('no chest in my base yet')
    await goNear(chests[0].position, 2)
    const chest = await bot.openContainer(chests[0])
    let n = 0
    const stones = ['cobblestone', 'cobbled_deepslate']
    try {
      for (const item of bot.inventory.items()) {
        let amount = item.count
        if (stones.includes(item.name)) amount = Math.max(0, s.count(item.name) - 64)
        else if (keep(item)) continue
        if (amount <= 0) continue
        try { await chest.deposit(item.type, null, Math.min(amount, item.count)) } catch (err) { break } // full
        n += Math.min(amount, item.count)
      }
    } finally { chest.close() }
    stored = Date.now()
    console.log(`[base] Put ${n} things in my chest`)
  }
  const spareCount = () => bot.inventory.items().filter((i) => !keep(i) && !['cobblestone', 'cobbled_deepslate'].includes(i.name)).length

  return {
    exists: () => !!base,
    isDone: () => !!base && base.stage === 'done',
    canTry: () => Date.now() > failedUntil,
    step,
    storeThings,
    // Worth a trip to the chest: the bag is getting full of things it can put away.
    wantsToStore: () => !!base && base.stage === 'done' && Date.now() - stored > 60000 &&
      bot.inventory.emptySlotCount() < 8 && spareCount() >= 3,
    // Inside the room, in the middle. Usable for the night once it has its door, even with furniture
    // still missing (it dug a new night shelter instead, right next to its own base).
    home: () => usable() ? cell(3, 0, 0) : null,
    inside: () => {
      if (!usable()) return false
      const p = bot.entity.position.floored()
      for (let a = 1; a <= LENGTH; a++) for (let b = -HALF; b <= HALF; b++) if (cell(a, b, 0).equals(p)) return true
      return false
    },
    // Where it is and how far along.
    progress: () => base && { origin: new Vec3(base.x, base.y, base.z), stage: base.stage }
  }
}

module.exports = { createBase }
