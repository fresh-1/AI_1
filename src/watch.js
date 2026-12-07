// "Watch" screen: a 3D view of the bot and the blocks around it, in the browser, without joining the game.
// http://localhost:3000/view (also shown on the dashboard). Drawn from what the bot itself knows about the
// world: plain coloured blocks (no Minecraft textures), the bot, players, monsters, animals and items.
// (prismarine-viewer would show textures, but it doesn't support Minecraft 26.1.)
// Uses three.js from node_modules (installed with prismarine-viewer; `npm install three@0.128` otherwise).
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')

const RADIUS = 24 // blocks around the bot, each way
const DOWN = 16
const UP = 16

// Block colours (the view has no textures).
const COLOURS = [
  ['#3f76e4', (n) => n.includes('water') || n === 'kelp' || n === 'kelp_plant' || n.includes('seagrass') || n === 'bubble_column'],
  ['#ff6a00', (n) => n.includes('lava') || n === 'magma_block'],
  ['#5edbd5', (n) => n.includes('diamond')],
  ['#d8af93', (n) => n.includes('iron_ore')],
  ['#2b2b2b', (n) => n.includes('coal_ore')],
  ['#f5d442', (n) => n.includes('gold')],
  ['#e07a4a', (n) => n.includes('copper_ore')],
  ['#d92b2b', (n) => n.includes('redstone')],
  ['#2fb84c', (n) => n.includes('emerald')],
  ['#2546b8', (n) => n.includes('lapis')],
  ['#5c9e3a', (n) => n === 'grass_block' || n === 'moss_block'],
  ['#2f6b22', (n) => n.includes('leaves')],
  ['#dbcf8e', (n) => n.includes('sand')],
  ['#6b4f2a', (n) => n.endsWith('_log') || n.endsWith('_wood')],
  ['#b08850', (n) => n.includes('planks') || n.includes('_door') || n === 'crafting_table' || n === 'chest' || n.includes('stairs') || n.includes('slab')],
  ['#7a5532', (n) => n.includes('dirt') || n === 'podzol' || n === 'mud' || n === 'farmland' || n === 'dirt_path'],
  ['#4a4a55', (n) => n.includes('deepslate') || n === 'bedrock' || n.includes('tuff')],
  ['#7d7d7d', (n) => n.includes('stone') || n.includes('andesite') || n.includes('diorite') || n.includes('granite') || n === 'furnace'],
  ['#f2f2f2', (n) => n.includes('snow')],
  ['#9cc2ff', (n) => n.includes('ice')],
  ['#c4e6f0', (n) => n.includes('glass')],
  ['#8a817c', (n) => n === 'gravel'],
  ['#ffd23f', (n) => n.includes('torch') || n.includes('lantern') || n === 'glowstone'],
  ['#d9d24a', (n) => n.includes('flower') || n.includes('tulip') || n.includes('dandelion') || n.includes('poppy')],
  ['#e6e6e6', (n) => n.includes('wool') || n.includes('_bed')],
  ['#9a9a7a', () => true]
]
const PALETTE = COLOURS.map((c) => c[0])
const colourOf = (name) => COLOURS.findIndex(([, test]) => test(name))
// Not drawn: air, and small plants that would only clutter the view.
const SKIP = /^(air|cave_air|void_air|short_grass|tall_grass|fern|large_fern|leaf_litter|short_dry_grass|tall_dry_grass|bush|vine|glow_lichen|light)$/

function attachWatch (bot, { brain = null, skills = null } = {}) {
  let snapshot = null
  let building = false
  let lastAsked = 0

  // The blocks around the bot that can be seen (touching air or water), a few rows at a time so the bot
  // keeps running smoothly meanwhile.
  async function build () {
    if (!bot.entity || building) return
    building = true
    try {
      const c = bot.entity.position.floored()
      const p = new Vec3(0, 0, 0)
      // Block types around the bot, looked up once each (a flat array: it's read ~7 times per block).
      const SX = RADIUS * 2 + 3, SY = DOWN + UP + 3
      const ids = new Int32Array(SX * SY * SX).fill(-2)
      const blockAt = (x, y, z) => {
        const ix = x - c.x + RADIUS + 1, iy = y - c.y + DOWN + 1, iz = z - c.z + RADIUS + 1
        const k = (ix * SY + iy) * SX + iz
        if (ids[k] === -2) {
          p.x = x; p.y = y; p.z = z
          const id = bot.world.getBlockStateId(p)
          ids[k] = id === undefined || id === null ? -1 : id
        }
        return ids[k] < 0 ? null : bot.registry.blocksByStateId[ids[k]]
      }
      const info = (x, y, z) => {
        const b = blockAt(x, y, z)
        return { b, see: !b || b.boundingBox !== 'block' || b.transparent }
      }
      const out = []
      for (let dx = -RADIUS; dx <= RADIUS; dx++) {
        if ((dx + RADIUS) % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 2))
        for (let dz = -RADIUS; dz <= RADIUS; dz++) {
          for (let dy = -DOWN; dy <= UP; dy++) {
            const x = c.x + dx, y = c.y + dy, z = c.z + dz
            const me = info(x, y, z)
            if (!me.b || SKIP.test(me.b.name)) continue
            const water = me.b.name === 'water'
            // Water: only its surface. Other blocks: when any side can be seen.
            const shown = water
              ? !info(x, y + 1, z).b || /air/.test(info(x, y + 1, z).b.name)
              : [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([a, b2, d]) => info(x + a, y + b2, z + d).see)
            if (shown) out.push(dx, dy, dz, colourOf(me.b.name))
          }
        }
      }
      snapshot = { origin: { x: c.x, y: c.y, z: c.z }, blocks: out, palette: PALETTE, at: Date.now() }
    } finally {
      building = false
    }
  }
  // Rebuilt only while someone is watching: when the bot has moved a few blocks, or every 8 s.
  setInterval(() => {
    if (Date.now() - lastAsked > 10000 || !bot.entity) return
    const o = snapshot && snapshot.origin
    const pos = bot.entity.position
    if (o && Math.abs(pos.x - o.x) < 4 && Math.abs(pos.y - o.y) < 3 && Math.abs(pos.z - o.z) < 4 && Date.now() - snapshot.at < 8000) return
    build().catch(() => { /* chunks changing under us */ })
  }, 1000)

  function entities () {
    if (!bot.entity) return { connected: false }
    const me = bot.entity
    const list = []
    for (const e of Object.values(bot.entities)) {
      if (e === me || !e.position || e.position.distanceTo(me.position) > RADIUS + 8) continue
      const name = e.username || e.displayName || e.name || e.type
      const kind = e.type === 'player' ? 'player' : e.name === 'item' ? 'item'
        : e.type === 'hostile' || /zombie|skeleton|creeper|spider|witch|slime|phantom|drowned|husk|stray|enderman|pillager/.test(e.name || '') ? 'hostile'
          : e.type === 'projectile' || /arrow|trident|snowball/.test(e.name || '') ? 'projectile' : 'animal'
      list.push({ kind, name, x: e.position.x, y: e.position.y, z: e.position.z, yaw: e.yaw || 0, h: e.height || 1, w: e.width || 0.6 })
    }
    const tod = bot.time ? bot.time.timeOfDay : 6000
    return {
      connected: true,
      name: bot.username,
      bot: { x: me.position.x, y: me.position.y, z: me.position.z, yaw: me.yaw, pitch: me.pitch },
      held: bot.heldItem ? bot.heldItem.name : null,
      health: bot.health,
      food: bot.food,
      goal: brain ? brain.status() : '',
      night: tod >= 12600 && tod < 23300,
      underground: skills && skills.openSky ? !skills.openSky(me.position) : false,
      list
    }
  }

  // Serves the page, three.js and the data. Returns false for any other address.
  let THREE_DIR = null
  try { THREE_DIR = path.dirname(require.resolve('three/package.json')) } catch (err) { /* not installed: the page says so */ }
  return function handle (req, res) {
    const url = req.url.split('?')[0]
    if (req.method !== 'GET') return false
    if (url === '/view') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(VIEW_PAGE)
      return true
    }
    if (url === '/view/world') {
      lastAsked = Date.now()
      if (!snapshot) build().catch(() => {})
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(snapshot || { blocks: [], palette: PALETTE, origin: null, at: 0 }))
      return true
    }
    if (url === '/view/ents') {
      lastAsked = Date.now()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(entities()))
      return true
    }
    // Only these two files of three.js.
    const files = { '/three/build/three.module.js': 'build/three.module.js', '/three/examples/jsm/controls/OrbitControls.js': 'examples/jsm/controls/OrbitControls.js' }
    if (files[url]) {
      fs.readFile(path.join(THREE_DIR || 'missing', files[url]), (err, data) => {
        if (err) { res.writeHead(404); return res.end('three.js is not installed (npm install three@0.128)') }
        res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'max-age=3600' })
        res.end(data)
      })
      return true
    }
    return false
  }
}

const VIEW_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Watch AIBot</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #0d1017; font: 14px/1.4 system-ui, Segoe UI, sans-serif; color: #eee; }
  #hud { position: absolute; top: 10px; left: 10px; background: rgba(0,0,0,.55); padding: 8px 12px; border-radius: 8px; max-width: 60%; }
  #goal { font-weight: 700; font-size: 16px; }
  #info { color: #bbb; font-size: 13px; }
  #tools { position: absolute; top: 10px; right: 10px; display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
  button { background: rgba(30,34,42,.85); color: #eee; border: 1px solid #444b57; border-radius: 6px; padding: 5px 10px; cursor: pointer; font: inherit; font-size: 13px; }
  button.on { border-color: #ffd166; color: #ffd166; }
  #help { position: absolute; bottom: 8px; left: 10px; color: #8a909c; font-size: 12px; }
  #wait { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #8a909c; pointer-events: none; }
</style>
<script type="importmap">{ "imports": { "three": "/three/build/three.module.js" } }</script>
</head>
<body>
<div id="hud"><div id="goal">connecting...</div><div id="info"></div></div>
<div id="tools">
  <button id="follow" class="on">Follow the bot</button>
  <button id="roof" class="on">Cut away the roof</button>
  <button id="near">Closer</button>
  <button id="far">Further</button>
</div>
<div id="wait">Loading the world around the bot...</div>
<div id="help">Drag to turn around · right-drag to move · wheel to zoom · colours: blue water, orange lava, cyan diamond, red monsters, blue players, green animals</div>
<script type="module">
import * as THREE from 'three'
import { OrbitControls } from '/three/examples/jsm/controls/OrbitControls.js'

const renderer = new THREE.WebGLRenderer({ antialias: true })
renderer.setPixelRatio(window.devicePixelRatio)
document.body.appendChild(renderer.domElement)
const scene = new THREE.Scene()
const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 400)
camera.position.set(14, 14, 14)
const controls = new OrbitControls(camera, renderer.domElement)
controls.enableDamping = true
scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 0.85))
const sun = new THREE.DirectionalLight(0xffffff, 0.6)
sun.position.set(30, 60, 20)
scene.add(sun)
function resize () {
  renderer.setSize(innerWidth, innerHeight)
  camera.aspect = innerWidth / innerHeight
  camera.updateProjectionMatrix()
}
addEventListener('resize', resize); resize()

let origin = null // world position of the scene's (0, 0, 0)
let blocks = null
let mesh = null
let follow = true
let cutRoof = true
let lastCut = null
let state = null
const $ = (id) => document.getElementById(id)
$('follow').onclick = () => { follow = !follow; $('follow').classList.toggle('on', follow) }
$('roof').onclick = () => { cutRoof = !cutRoof; $('roof').classList.toggle('on', cutRoof); lastCut = null }
$('near').onclick = () => zoom(0.7)
$('far').onclick = () => zoom(1.4)
function zoom (f) {
  const d = camera.position.clone().sub(controls.target).multiplyScalar(f)
  camera.position.copy(controls.target).add(d)
}

// The blocks, as one mesh of coloured cubes. Blocks above the bot's head are left out when the roof is cut
// (so you can look into caves and tunnels).
const box = new THREE.BoxGeometry(1, 1, 1)
const blockMat = new THREE.MeshLambertMaterial()
function rebuild () {
  if (!blocks || !origin || !state) return
  const top = cutRoof && state.underground ? Math.floor(state.bot.y) + 2 - origin.y : Infinity
  if (mesh && lastCut === top && mesh.userData.blocks === blocks) return
  lastCut = top
  if (mesh) { scene.remove(mesh); mesh.dispose && mesh.dispose() }
  const b = blocks.blocks, n = b.length / 4
  let count = 0
  for (let i = 0; i < n; i++) if (b[i * 4 + 1] + blocks.origin.y - origin.y <= top) count++
  mesh = new THREE.InstancedMesh(box, blockMat, Math.max(count, 1))
  mesh.userData.blocks = blocks
  const m = new THREE.Matrix4(), col = new THREE.Color()
  const cols = blocks.palette.map((h) => new THREE.Color(h))
  let k = 0
  for (let i = 0; i < n; i++) {
    const x = b[i * 4] + blocks.origin.x - origin.x, y = b[i * 4 + 1] + blocks.origin.y - origin.y, z = b[i * 4 + 2] + blocks.origin.z - origin.z
    if (y > top) continue
    const water = blocks.palette[b[i * 4 + 3]] === '#3f76e4'
    m.makeScale(1, water ? 0.85 : 1, 1)
    m.setPosition(x + 0.5, y + (water ? 0.425 : 0.5), z + 0.5)
    mesh.setMatrixAt(k, m)
    col.copy(cols[b[i * 4 + 3]])
    // A little shading by height, so flat ground isn't one flat colour.
    col.multiplyScalar(0.85 + 0.15 * (((x * 7 + z * 13 + y * 5) % 5 + 5) % 5) / 4)
    mesh.setColorAt(k, col)
    k++
  }
  mesh.count = k
  mesh.instanceMatrix.needsUpdate = true
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
  scene.add(mesh)
  $('wait').style.display = 'none'
}

// A name above someone's head.
function label (text, colour) {
  const c = document.createElement('canvas'), g = c.getContext('2d')
  g.font = 'bold 28px sans-serif'
  c.width = Math.ceil(g.measureText(text).width) + 16; c.height = 40
  g.font = 'bold 28px sans-serif'
  g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(0, 0, c.width, c.height)
  g.fillStyle = colour; g.fillText(text, 8, 30)
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false }))
  s.scale.set(c.width / 80, 0.5, 1)
  s.renderOrder = 10
  return s
}
// A simple person: legs, body, head (the bot, and other players).
function person (shirt, name, colour) {
  const g = new THREE.Group()
  const part = (w, h, d, c, y) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color: c })); m.position.y = y; g.add(m); return m }
  part(0.5, 0.75, 0.25, 0x2a3a8c, 0.375)
  part(0.5, 0.7, 0.25, shirt, 1.1)
  part(0.45, 0.45, 0.45, 0xe0ac7e, 1.6)
  const nose = part(0.12, 0.08, 0.05, 0x333333, 1.62); nose.position.z = -0.25 // which way it faces
  const l = label(name, colour); l.position.y = 2.2; g.add(l)
  return g
}
const botModel = person(0x00a8a8, 'AIBot', '#ffd166')
scene.add(botModel)
const others = new Map()
const KIND = { hostile: 0xd03030, animal: 0x6fbf4a, item: 0xffd23f, projectile: 0xaaaaaa }
function otherModel (e) {
  if (e.kind === 'player') return person(0x3a6bd8, e.name, '#9cc2ff')
  const g = new THREE.Group()
  const w = e.kind === 'item' ? 0.3 : Math.max(0.3, e.w), h = e.kind === 'item' ? 0.3 : Math.max(0.3, e.h)
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, w), new THREE.MeshLambertMaterial({ color: KIND[e.kind] || 0x999999 }))
  m.position.y = h / 2
  g.add(m)
  if (e.kind !== 'item' && e.kind !== 'projectile') { const l = label(String(e.name).replace(/_/g, ' '), e.kind === 'hostile' ? '#ff8a8a' : '#c8f0b0'); l.position.y = h + 0.4; g.add(l) }
  return g
}

async function poll () {
  try {
    state = await (await fetch('/view/ents')).json()
  } catch (err) { $('goal').textContent = 'The bot is not running'; return }
  if (!state.connected) { $('goal').textContent = 'The bot is not connected'; return }
  if (!origin) origin = { x: Math.floor(state.bot.x), y: Math.floor(state.bot.y), z: Math.floor(state.bot.z) }
  const bx = state.bot.x - origin.x, by = state.bot.y - origin.y, bz = state.bot.z - origin.z
  const moved = new THREE.Vector3(bx, by + 1, bz).sub(botModel.position.clone().add(new THREE.Vector3(0, 1, 0)))
  botModel.position.set(bx, by, bz)
  botModel.rotation.y = state.bot.yaw
  if (follow) { controls.target.add(moved); camera.position.add(moved) }
  const seen = new Set()
  for (const e of state.list) {
    const key = e.kind + ':' + e.name + ':' + Math.round(e.x) + ':' + Math.round(e.z)
    let id = null
    // Match each entity to the nearest model of the same kind and name from last time.
    let best = 3
    for (const [k, o] of others) {
      if (seen.has(k) || o.userData.kind !== e.kind || o.userData.name !== e.name) continue
      const d = Math.hypot(o.position.x - (e.x - origin.x), o.position.z - (e.z - origin.z))
      if (d < best) { best = d; id = k }
    }
    if (!id) { id = key + ':' + Math.random(); const o = otherModel(e); o.userData = { kind: e.kind, name: e.name }; others.set(id, o); scene.add(o) }
    const o = others.get(id)
    o.position.set(e.x - origin.x, e.y - origin.y, e.z - origin.z)
    o.rotation.y = e.yaw
    seen.add(id)
  }
  for (const [k, o] of others) if (!seen.has(k)) { scene.remove(o); others.delete(k) }
  scene.background = new THREE.Color(state.underground ? 0x0d1017 : state.night ? 0x0b1430 : 0x87b7ff)
  $('goal').textContent = (state.underground ? '⛰️ ' : state.night ? '🌙 ' : '☀️ ') + (state.goal || '')
  $('info').textContent = '❤️ ' + Math.round(state.health) + '/20  🍖 ' + state.food + '/20  ✋ ' + (state.held ? state.held.replace(/_/g, ' ') : 'nothing') +
    '  📍 ' + Math.floor(state.bot.x) + ', ' + Math.floor(state.bot.y) + ', ' + Math.floor(state.bot.z)
  rebuild()
}
async function pollWorld () {
  try {
    const w = await (await fetch('/view/world')).json()
    if (w.origin && (!blocks || w.at !== blocks.at)) { blocks = w; rebuild() }
  } catch (err) { /* try again */ }
}
setInterval(poll, 200)
setInterval(pollWorld, 2000)
poll(); pollWorld()
function frame () {
  controls.update()
  renderer.render(scene, camera)
  requestAnimationFrame(frame)
}
frame()
</script>
</body>
</html>`

module.exports = { attachWatch }
