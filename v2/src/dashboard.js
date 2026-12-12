// Dashboard: a web page with a 3D view of the bot and the world around it, and a status panel.
// Open http://localhost:3000 on the PC the bot runs on (the port can be changed with "dashPort" in
// config.json). It only listens on this PC (127.0.0.1), and it only reads: it can't control the bot.
//
// The 3D view is drawn from what the bot itself knows about the world. The block looks are made up
// here from colours and simple patterns (no Minecraft textures are used).
// prismarine-viewer would show real textures, but it doesn't support Minecraft 26.1.
const http = require('http')
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')

const RADIUS = 28 // blocks around the bot, each way
const DOWN = 20
const UP = 22

// ---------- block looks ----------
// Each look: a colour, a pattern (drawn on a 16x16 tile in the browser), and for some blocks a
// different top and bottom. "shape" says how it is drawn: full block, slab, plant, post, panel...
const LOOKS = []
const look = (key, test, o) => LOOKS.push({ key, test, ...o })
look('water', (n) => n === 'water' || n === 'bubble_column', { c: '#3c6fd8', p: 'water', shape: 'water' })
look('lava', (n) => n === 'lava', { c: '#f06a10', p: 'lava', shape: 'water' })
look('kelp', (n) => /kelp|seagrass|sea_pickle/.test(n), { c: '#3a8a3a', p: 'leaves', shape: 'plant' })
look('grass_block', (n) => n === 'grass_block', { c: '#6aa84f', side: '#7a5532', p: 'grass' })
look('podzol', (n) => n === 'podzol' || n === 'mycelium', { c: '#5e4a2c', side: '#7a5532', p: 'grass' })
look('snowy', (n) => n === 'snow_block' || n === 'powder_snow', { c: '#f4f7fb', p: 'noise' })
look('snow', (n) => n === 'snow', { c: '#f4f7fb', p: 'noise', shape: 'carpet' })
look('path', (n) => n === 'dirt_path' || n === 'farmland', { c: '#9a7b45', side: '#7a5532', p: 'noise', shape: 'path' })
look('dirt', (n) => /^(dirt|coarse_dirt|rooted_dirt|mud|packed_mud|muddy_mangrove_roots)$/.test(n), { c: '#7a5532', p: 'noise' })
look('clay', (n) => n === 'clay', { c: '#9aa3b2', p: 'noise' })
look('sand', (n) => /^(sand|suspicious_sand)$/.test(n), { c: '#dccf98', p: 'noise' })
look('red_sand', (n) => n === 'red_sand', { c: '#c06a2e', p: 'noise' })
look('sandstone', (n) => /sandstone/.test(n), { c: '#d6c88f', p: 'bands' })
look('gravel', (n) => /gravel/.test(n), { c: '#857d78', p: 'pebbles' })
look('diamond_ore', (n) => /diamond_ore/.test(n), { c: '#7d7d7d', spot: '#5ee7e0', p: 'ore' })
look('iron_ore', (n) => /iron_ore/.test(n), { c: '#7d7d7d', spot: '#e0b896', p: 'ore' })
look('coal_ore', (n) => /coal_ore/.test(n), { c: '#7d7d7d', spot: '#1e1e1e', p: 'ore' })
look('gold_ore', (n) => /gold_ore/.test(n), { c: '#7d7d7d', spot: '#f8dc4a', p: 'ore' })
look('copper_ore', (n) => /copper_ore/.test(n), { c: '#7d7d7d', spot: '#e0834e', p: 'ore' })
look('redstone_ore', (n) => /redstone_ore/.test(n), { c: '#7d7d7d', spot: '#e02424', p: 'ore' })
look('emerald_ore', (n) => /emerald_ore/.test(n), { c: '#7d7d7d', spot: '#2fd05a', p: 'ore' })
look('lapis_ore', (n) => /lapis_ore/.test(n), { c: '#7d7d7d', spot: '#2a4fd8', p: 'ore' })
look('deepslate', (n) => /deepslate|^tuff|bedrock|basalt|blackstone/.test(n), { c: '#4b4b55', p: 'stone' })
look('cobblestone', (n) => /cobblestone/.test(n), { c: '#7a7a7a', p: 'cobble' })
look('stone_bricks', (n) => /stone_bricks|^bricks$|_bricks$/.test(n), { c: '#7f7f7f', p: 'bricks' })
look('granite', (n) => /granite/.test(n), { c: '#9b6b58', p: 'stone' })
look('diorite', (n) => /diorite|calcite/.test(n), { c: '#c9c9c9', p: 'stone' })
look('andesite', (n) => /andesite/.test(n), { c: '#888a8a', p: 'stone' })
look('stone', (n) => /stone|^furnace$|dripstone|obsidian/.test(n) && !/glowstone|redstone/.test(n), { c: '#7d7d7d', p: 'stone' })
look('birch_log', (n) => /birch_(log|wood)$/.test(n), { c: '#d9d3c0', top: '#c9b27a', p: 'birch' })
look('dark_log', (n) => /(dark_oak|spruce|mangrove)_(log|wood)$/.test(n), { c: '#3e2b18', top: '#7a5a34', p: 'log' })
look('log', (n) => /_(log|wood|stem|hyphae)$/.test(n), { c: '#6b4f2a', top: '#b08850', p: 'log' })
look('cherry_leaves', (n) => /cherry_leaves/.test(n), { c: '#e8a3c4', p: 'leaves', see: true })
look('birch_leaves', (n) => /birch_leaves/.test(n), { c: '#6f9a42', p: 'leaves', see: true })
look('dark_leaves', (n) => /(spruce|dark_oak|mangrove)_leaves/.test(n), { c: '#2f5a26', p: 'leaves', see: true })
look('leaves', (n) => /leaves/.test(n), { c: '#3f7a2a', p: 'leaves', see: true })
look('chest', (n) => /chest|barrel/.test(n), { c: '#a8742e', p: 'chest', shape: 'chest' })
look('crafting_table', (n) => n === 'crafting_table', { c: '#a6743e', top: '#c39a5a', p: 'table' })
look('door', (n) => /_door$|trapdoor/.test(n), { c: '#b08850', p: 'planks', shape: 'panel' })
look('fence', (n) => /_fence$|_wall$|fence_gate|iron_bars|glass_pane/.test(n), { c: '#b08850', p: 'planks', shape: 'post' })
look('bed', (n) => /_bed$/.test(n), { c: '#e6e6e6', side: '#b08850', p: 'wool', shape: 'bed' })
look('slab', (n) => /_slab$/.test(n), { c: '#b08850', p: 'planks', shape: 'slab' })
look('planks', (n) => /planks|_stairs$|bookshelf/.test(n), { c: '#b08850', p: 'planks' })
look('wool', (n) => /wool$/.test(n), { c: '#ececec', p: 'wool' })
look('carpet', (n) => /carpet|moss_carpet|lily_pad/.test(n), { c: '#ececec', p: 'wool', shape: 'carpet' })
look('glass', (n) => /glass/.test(n), { c: '#cfe9f2', p: 'glass', see: true })
look('ice', (n) => /ice$/.test(n), { c: '#9cc2ff', p: 'glass', see: true })
look('light', (n) => /torch|lantern|glowstone|sea_lantern|shroomlight|campfire/.test(n), { c: '#ffd23f', p: 'noise', shape: 'torch' })
look('flower', (n) => /flower|tulip|dandelion|poppy|orchid|allium|azure|daisy|cornflower|lily_of|rose|peony|lilac|petals|torchflower/.test(n), { c: '#e8d040', p: 'noise', shape: 'plant' })
look('mushroom', (n) => /mushroom$/.test(n), { c: '#c23b2e', p: 'noise', shape: 'plant' })
look('crop', (n) => /wheat|carrots|potatoes|beetroots|sugar_cane|bamboo|cactus|sweet_berry/.test(n), { c: '#5fa83a', p: 'leaves', shape: 'plant' })
look('moss', (n) => /moss_block|azalea/.test(n), { c: '#5a8a2e', p: 'noise' })
look('terracotta', (n) => /terracotta|concrete/.test(n), { c: '#a0624a', p: 'noise' })
look('netherrack', (n) => /netherrack|nylium|soul_s/.test(n), { c: '#6e2a2a', p: 'noise' })
look('other', () => true, { c: '#9a9a7a', p: 'noise' })
const lookOf = new Map() // block name -> look index (worked out once per name)
function lookIndex (name) {
  let i = lookOf.get(name)
  if (i === undefined) { i = LOOKS.findIndex((l) => l.test(name)); lookOf.set(name, i) }
  return i
}
const LOOKS_OUT = LOOKS.map(({ key, c, side, top, spot, p, shape, see }) => ({ key, c, side, top, spot, p, shape: shape || 'full', see: !!see }))
// Not drawn: air and small grass that would only clutter the view.
const SKIP = /^(air|cave_air|void_air|short_grass|tall_grass|fern|large_fern|leaf_litter|short_dry_grass|tall_dry_grass|bush|vine|glow_lichen|light|structure_void|barrier|firefly_bush)$/

// ---------- items: a colour and a plain name for the inventory panel ----------
function itemColour (n) {
  if (/diamond/.test(n)) return '#5ee7e0'
  if (/netherite/.test(n)) return '#4a3f45'
  if (/iron/.test(n)) return '#d8d8d8'
  if (/gold/.test(n)) return '#f8dc4a'
  if (/stone|cobble|furnace/.test(n)) return '#8a8a8a'
  if (/wooden|planks|stick|crafting_table|chest|_door|fence|bowl/.test(n)) return '#b08850'
  if (/_log|_wood/.test(n)) return '#6b4f2a'
  if (/beef|porkchop|mutton|chicken|rabbit|cod|salmon|bread|apple|carrot|potato|stew|cookie|melon|berries/.test(n)) return '#e07a4a'
  if (/wool|_bed/.test(n)) return '#ececec'
  if (/shield/.test(n)) return '#9a7a4a'
  if (/dirt|grass/.test(n)) return '#7a5532'
  if (/sand/.test(n)) return '#dccf98'
  if (/coal|charcoal/.test(n)) return '#2b2b2b'
  if (/raw_iron/.test(n)) return '#c9a48a'
  if (/sapling|leaves|seeds/.test(n)) return '#3f7a2a'
  return '#9aa3b2'
}

function attachDashboard (bot, info, { port = 3000 } = {}) {
  let snapshot = null
  let building = false
  let lastAsked = 0

  // The blocks around the bot that can be seen (touching air, water or see-through blocks), built a few
  // rows at a time so the bot keeps running smoothly meanwhile.
  async function build () {
    if (!bot.entity || building) return
    building = true
    try {
      const c = bot.entity.position.floored()
      const p = new Vec3(0, 0, 0)
      const SX = RADIUS * 2 + 3; const SY = DOWN + UP + 3
      const ids = new Int32Array(SX * SY * SX).fill(-2)
      const blockAt = (x, y, z) => {
        const ix = x - c.x + RADIUS + 1; const iy = y - c.y + DOWN + 1; const iz = z - c.z + RADIUS + 1
        if (ix < 0 || iy < 0 || iz < 0 || ix >= SX || iy >= SY || iz >= SX) return null
        const k = (ix * SY + iy) * SX + iz
        if (ids[k] === -2) {
          p.x = x; p.y = y; p.z = z
          const id = bot.world.getBlockStateId(p)
          ids[k] = id === undefined || id === null ? -1 : id
        }
        return ids[k] < 0 ? null : bot.registry.blocksByStateId[ids[k]]
      }
      const open = (x, y, z) => {
        const b = blockAt(x, y, z)
        if (!b) return true
        if (b.boundingBox !== 'block' || b.transparent) return true
        const li = lookIndex(b.name)
        return LOOKS[li].see || (LOOKS[li].shape && LOOKS[li].shape !== 'full')
      }
      const out = []
      const t0 = Date.now(); let longest = 0; let since = Date.now()
      for (let dx = -RADIUS; dx <= RADIUS; dx++) {
        if ((dx + RADIUS) % 2 === 0) { longest = Math.max(longest, Date.now() - since); await new Promise((resolve) => setTimeout(resolve, 2)); since = Date.now() }
        for (let dz = -RADIUS; dz <= RADIUS; dz++) {
          for (let dy = -DOWN; dy <= UP; dy++) {
            const x = c.x + dx; const y = c.y + dy; const z = c.z + dz
            const b = blockAt(x, y, z)
            if (!b || SKIP.test(b.name)) continue
            const li = lookIndex(b.name)
            const shape = LOOKS[li].shape
            let shown
            if (shape === 'water') { const a = blockAt(x, y + 1, z); shown = !a || (a.name !== 'water' && a.name !== 'lava' && a.boundingBox !== 'block') } else if (shape) shown = true
            else shown = open(x + 1, y, z) || open(x - 1, y, z) || open(x, y + 1, z) || open(x, y - 1, z) || open(x, y, z + 1) || open(x, y, z - 1)
            if (!shown) continue
            // which way doors, beds and the like face (for their shape)
            let f = 0
            if (shape === 'panel' || shape === 'bed') {
              const props = b.getProperties ? b.getProperties() : {}
              f = { north: 0, east: 1, south: 2, west: 3 }[props.facing] || 0
              if (shape === 'panel' && String(props.open) === 'true') f = (f + 1) % 4
              if (shape === 'panel' && props.half === 'upper') f += 4
              if (shape === 'bed' && props.part === 'head') f += 4
            }
            if (shape === 'slab') { const props = b.getProperties ? b.getProperties() : {}; f = props.type === 'top' ? 1 : props.type === 'double' ? 2 : 0 }
            out.push(dx, dy, dz, li, f)
          }
        }
      }
      snapshot = { origin: { x: c.x, y: c.y, z: c.z }, blocks: out, looks: LOOKS_OUT, at: Date.now() }
      if (process.env.BOT_DEBUG) console.log(`[debug] dashboard world: ${out.length / 5} blocks, longest step ${longest} ms, ${Date.now() - t0} ms in all`)
    } finally {
      building = false
    }
  }
  // Rebuilt only while someone is watching: when the bot has moved a few blocks, or every 6 s.
  setInterval(() => {
    if (Date.now() - lastAsked > 10000 || !bot.entity) return
    const o = snapshot && snapshot.origin
    const pos = bot.entity.position
    if (o && Math.abs(pos.x - o.x) < 4 && Math.abs(pos.y - o.y) < 3 && Math.abs(pos.z - o.z) < 4 && Date.now() - snapshot.at < 6000) return
    build().catch(() => { /* chunks changing under us */ })
  }, 1000)

  const HOSTILE = /zombie|skeleton|creeper|spider|witch|slime|phantom|drowned|husk|stray|enderman|pillager|vindicator|evoker|ravager|blaze|ghast|piglin_brute|hoglin|zoglin|warden|silverfish|endermite|guardian|shulker|vex|bogged|breeze|cave_spider/

  function state () {
    if (!bot.entity) return { connected: false }
    const me = bot.entity
    const near = []
    for (const e of Object.values(bot.entities)) {
      if (e === me || !e.position) continue
      const d = e.position.distanceTo(me.position)
      if (d > RADIUS + 6) continue
      const name = e.username || e.name || e.type || 'thing'
      const kind = e.type === 'player' ? 'player' : name === 'item' ? 'item'
        : HOSTILE.test(name) ? 'hostile'
          : /arrow|trident|snowball|fireball|potion|experience/.test(name) ? 'projectile' : 'animal'
      let itemName = null
      if (kind === 'item') { try { const it = e.getDroppedItem && e.getDroppedItem(); itemName = it ? it.name : null } catch (err) {} }
      near.push({ id: e.id, kind, name, item: itemName, d: Math.round(d * 10) / 10, x: e.position.x, y: e.position.y, z: e.position.z, yaw: e.yaw || 0, h: e.height || 1, w: e.width || 0.6 })
    }
    near.sort((a, b) => a.d - b.d)
    const inv = bot.inventory.items().map((i) => ({ name: i.name, count: i.count, slot: i.slot, c: itemColour(i.name) }))
    const slot = (s) => { const it = bot.inventory.slots[s]; return it ? { name: it.name, c: itemColour(it.name) } : null }
    const tod = bot.time ? bot.time.timeOfDay : 6000
    const extra = info() || {}
    let biome = null
    try { const b = bot.blockAt(me.position.floored()); biome = b && b.biome ? b.biome.name : null } catch (err) {}
    return {
      connected: true,
      name: bot.username,
      bot: { x: me.position.x, y: me.position.y, z: me.position.z, yaw: me.yaw, pitch: me.pitch, onGround: me.onGround, inWater: !!me.isInWater, sleeping: !!bot.isSleeping },
      health: bot.health,
      food: bot.food,
      saturation: bot.foodSaturation,
      air: bot.oxygenLevel === undefined ? 20 : bot.oxygenLevel,
      xp: bot.experience ? bot.experience.level : 0,
      hand: bot.heldItem ? { name: bot.heldItem.name, c: itemColour(bot.heldItem.name) } : null,
      offhand: slot(45),
      armour: [5, 6, 7, 8].map(slot),
      inventory: inv,
      tod,
      day: bot.time ? Math.floor(bot.time.age / 24000) + 1 : 1,
      rain: !!bot.isRaining,
      thunder: (bot.thunderState || 0) > 0.5,
      dimension: bot.game ? String(bot.game.dimension || '').replace('minecraft:', '') : '',
      biome,
      underground: (() => { try { for (let y = Math.floor(me.position.y) + 2; y < Math.floor(me.position.y) + 40; y++) { const b = bot.blockAt(new Vec3(Math.floor(me.position.x), y, Math.floor(me.position.z))); if (!b) return false; if (b.boundingBox === 'block' && !/leaves|_log/.test(b.name)) { const head = bot.blockAt(me.position.offset(0, 1.6, 0)); return !head || !(head.skyLight > 4) } } } catch (err) {} return false })(),
      near,
      ...extra
    }
  }

  // ---------- the web server ----------
  let THREE_DIR = null
  for (const d of [path.join(__dirname, '..', 'node_modules', 'three'), path.join(process.cwd(), 'node_modules', 'three')]) {
    if (!THREE_DIR && fs.existsSync(path.join(d, 'build', 'three.module.js'))) THREE_DIR = d
  }
  const THREE_FILES = { '/three/three.module.js': 'build/three.module.js', '/three/OrbitControls.js': 'examples/jsm/controls/OrbitControls.js' }
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0]
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)) }
    if (req.method !== 'GET') { res.writeHead(405); return res.end() }
    if (url === '/' || url === '/index.html') {
      return fs.readFile(path.join(__dirname, 'dashboard.html'), (err, data) => {
        if (err) { res.writeHead(500); return res.end('dashboard.html is missing') }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(data)
      })
    }
    // the progress page (plan from progress.json, ticked live from the bot's state)
    if (url === '/progress' || url === '/progress.html') {
      return fs.readFile(path.join(__dirname, 'progress.html'), (err, data) => {
        if (err) { res.writeHead(500); return res.end('progress.html is missing') }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(data)
      })
    }
    if (url === '/api/progress') {
      let plan = null
      try { plan = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'progress.json'), 'utf8')) } catch (e) { plan = { error: 'progress.json: ' + e.message } }
      let st = null
      try { st = state() } catch (e) { st = { connected: false } }
      return json({ plan, state: st })
    }
    if (url === '/api/state') { lastAsked = Date.now(); try { return json(state()) } catch (e) { return json({ connected: false, error: e.message }) } }
    if (url === '/api/world') {
      lastAsked = Date.now()
      if (!snapshot) build().catch(() => {})
      return json(snapshot || { blocks: [], looks: LOOKS_OUT, origin: null, at: 0 })
    }
    if (THREE_FILES[url]) {
      return fs.readFile(path.join(THREE_DIR || 'missing', THREE_FILES[url]), (err, data) => {
        if (err) { res.writeHead(404); return res.end('three.js is missing: run "npm install" in the bot folder') }
        res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'max-age=3600' })
        res.end(data)
      })
    }
    res.writeHead(404); res.end('not found')
  })
  server.on('error', (e) => console.log(`[dashboard] couldn't start on port ${port}: ${e.message}`))
  server.listen(port, '127.0.0.1', () => console.log(`[dashboard] open http://localhost:${port} in your browser`))
  return server
}

module.exports = { attachDashboard }
