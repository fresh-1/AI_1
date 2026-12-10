// A small web page to watch the bot from outside the game: http://localhost:3000 (config.json "dashboardPort").
// Plain Node http + Server-Sent Events, no extra packages. Only reachable from this PC (127.0.0.1).
const http = require('http')
const Vec3 = require('vec3')
const { describe, IMPORTANT } = require('./pretty')
const { attachWatch } = require('./watch')

const LOG_LINES = 300
const MAP_RADIUS = 32

function startDashboard (bot, { port = 3000, brain, house, village = null, memory = null, skills = null, runCommand, viewerPort = null }) {
  // ---------- live log: keep the bot's own console lines ----------
  const log = []
  let logVersion = 0
  const origLog = console.log
  console.log = (...args) => {
    origLog(...args)
    const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    if (/^\[(bot|brain|house|village|memory|learn)\]/.test(line)) {
      // With an icon and a kind (for colour), and the same line again just counted (x3).
      const d = describe(line)
      const prev = log[log.length - 1]
      const t = new Date().toTimeString().slice(0, 5)
      if (prev && prev.text === d.text) { prev.n++; prev.t = t; logVersion++; return }
      log.push({ t, n: 1, important: IMPORTANT.has(d.kind), ...d })
      logVersion++
      if (log.length > LOG_LINES) log.shift()
    }
  }

  let deaths = 0
  bot.on('death', () => { deaths++ })

  // ---------- top-down map of the surface around the bot ----------
  const PALETTE = [
    ['unknown', '#1b1b1b'], ['water', '#3f76e4'], ['lava', '#e06a1b'], ['grass', '#5c9e3a'], ['leaves', '#2f6b22'],
    ['sand', '#dbcf8e'], ['log', '#6b4f2a'], ['planks', '#b08850'], ['dirt', '#7a5532'], ['stone', '#7d7d7d'],
    ['snow', '#f2f2f2'], ['ice', '#9cc2ff'], ['glass', '#c4e6f0'], ['gravel', '#8a817c'], ['flower', '#d9d24a'],
    ['clay', '#a1a7b4'], ['other', '#9a9a7a']
  ]
  const colourIndex = (name) => {
    if (name.includes('water') || name === 'kelp' || name === 'seagrass') return 1
    if (name.includes('lava')) return 2
    if (name === 'grass_block' || name === 'moss_block' || name.includes('grass')) return 3
    if (name.includes('leaves')) return 4
    if (name.includes('sand')) return 5
    if (name.endsWith('_log') || name.endsWith('_wood')) return 6
    if (name.includes('planks') || name.includes('_door') || name === 'crafting_table' || name === 'chest') return 7
    if (name.includes('dirt') || name === 'podzol' || name === 'mud' || name === 'farmland') return 8
    if (name.includes('stone') || name.includes('andesite') || name.includes('diorite') || name.includes('granite') ||
      name.includes('deepslate') || name === 'furnace' || name.includes('tuff')) return 9
    if (name.includes('snow')) return 10
    if (name.includes('ice')) return 11
    if (name.includes('glass')) return 12
    if (name === 'gravel') return 13
    if (name.includes('flower') || name.includes('tulip') || name.includes('dandelion') || name.includes('poppy')) return 14
    if (name === 'clay') return 15
    return 16
  }
  const SKIP = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'torch', 'wall_torch', 'leaf_litter'])
  let map = null
  let building = false
  // Built a few rows at a time, giving the bot a turn in between: in one go it took up to 350 ms
  // and froze the bot meanwhile.
  async function buildMap () {
    if (!bot.entity || building) return
    building = true
    try {
      const c = bot.entity.position.floored()
      const size = MAP_RADIUS * 2 + 1
      const cells = new Array(size * size).fill(0)
      const p = new Vec3(0, 0, 0)
      for (let dz = -MAP_RADIUS; dz <= MAP_RADIUS; dz++) {
        if ((dz + MAP_RADIUS) % 5 === 0) await new Promise((resolve) => setTimeout(resolve, 5))
        for (let dx = -MAP_RADIUS; dx <= MAP_RADIUS; dx++) {
          p.x = c.x + dx
          p.z = c.z + dz
          for (let y = c.y + 20; y >= c.y - 24; y--) {
            p.y = y
            const id = bot.world.getBlockStateId(p)
            if (id === undefined || id === null) break
            const block = bot.registry.blocksByStateId[id]
            if (!block || SKIP.has(block.name)) continue
            cells[(dz + MAP_RADIUS) * size + (dx + MAP_RADIUS)] = colourIndex(block.name)
            break
          }
        }
      }
      map = { centre: { x: c.x, z: c.z }, size, cells, palette: PALETTE.map((p) => p[1]) }
    } finally {
      building = false
    }
  }
  // Only redraw when someone is watching and the bot moved (or every 15 s): it reads ~100k blocks.
  let mapAt = 0
  setInterval(() => {
    if (clients.size === 0 || !bot.entity) return
    const c = bot.entity.position
    if (map && Math.hypot(c.x - map.centre.x, c.z - map.centre.z) < 3 && Date.now() - mapAt < 15000) return
    mapAt = Date.now()
    buildMap().catch(() => { /* chunk changing under us */ })
  }, 3000)

  // The brain's plan (which goals still need doing): checked every 5 s, some checks look around.
  let plan = []
  setInterval(() => { if (clients.size > 0 && brain && brain.plan) plan = brain.plan() }, 5000)

  // ---------- the state sent to the page every second ----------
  function state () {
    if (!bot.entity) return { connected: false }
    const p = bot.entity.position
    const tod = bot.time ? bot.time.timeOfDay : 0
    const stats = brain && brain.stats ? brain.stats() : {}
    const h = house && house.progress ? house.progress() : null
    const players = Object.values(bot.players).filter((pl) => pl.username !== bot.username).map((pl) => pl.username)
    return {
      connected: true,
      name: bot.username,
      health: bot.health,
      food: bot.food,
      saturation: bot.foodSaturation,
      air: skills && skills.airLevel ? skills.airLevel() : (bot.oxygenLevel ?? 20),
      goal: brain ? brain.status() : '?',
      running: brain ? brain.isRunning() : false,
      pos: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
      underground: skills && skills.openSky ? !skills.openSky(p) : p.y < 55,
      dimension: bot.game ? bot.game.dimension : '?',
      timeOfDay: tod,
      day: bot.time ? bot.time.day : 0,
      isNight: tod >= 12600 && tod < 23300,
      held: bot.heldItem ? bot.heldItem.name : null,
      inventory: bot.inventory.items().map((i) => ({ name: i.name, count: i.count, slot: i.slot })),
      house: h,
      stats: { deaths, ...stats },
      players,
      plan,
      village: village && village.center(),
      places: memory ? memory.places() : [],
      learned: brain.learned ? brain.learned() : null,
      viewerPort
    }
  }

  // ---------- web server ----------
  const clients = new Set()
  const watch = attachWatch(bot, { brain, skills }) // the 3D "watch" screen at /view
  const server = http.createServer((req, res) => {
    if (watch(req, res)) return
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(PAGE)
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.write('\n')
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (req.method === 'POST' && req.url.startsWith('/command/')) {
      const cmd = decodeURIComponent(req.url.slice('/command/'.length))
      let result = 'unknown command'
      if (cmd === 'blackbox') {
        runCommand(cmd, null)
        result = 'black box saved'
      } else if (['play', 'stop', 'come', 'follow'].includes(cmd)) {
        // "come"/"follow": go to the nearest player.
        const player = bot.nearestEntity((e) => e.type === 'player' && e !== bot.entity)
        runCommand(cmd, player ? player.username : null)
        result = cmd === 'come' || cmd === 'follow' ? (player ? `${cmd} ${player.username}` : 'no player nearby') : cmd
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ result }))
    }
    res.writeHead(404)
    res.end('not found')
  })
  let lastLog = 0
  let mapSent = null
  setInterval(() => {
    if (clients.size === 0) return
    const msg = { state: state() }
    if (logVersion !== lastLog) { msg.log = log.slice(-150); lastLog = logVersion }
    if (map && map !== mapSent) { msg.map = map; mapSent = map }
    const data = `data: ${JSON.stringify(msg)}\n\n`
    for (const res of clients) res.write(data)
  }, 1000)
  // A newly opened page gets the map and log on its next update.
  server.on('request', (req) => { if (req.url === '/events') { mapSent = null; lastLog = -1 } })
  server.on('error', (err) => origLog(`[dashboard] Could not start on port ${port}: ${err.message}`))
  server.listen(port, '127.0.0.1', () => origLog(`[dashboard] Watch the bot at http://localhost:${port}`))
  return server
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>AIBot dashboard</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { --bg:#14161a; --panel:#1d2026; --line:#2c3038; --text:#e6e6e6; --dim:#9aa0aa; --red:#e5484d; --food:#d9a23a; --air:#4aa3e5; --ok:#46a758; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.4 system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  header h1 { font-size: 16px; margin: 0; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--red); display: inline-block; }
  .dot.on { background: var(--ok); }
  button { background: #2b3038; color: var(--text); border: 1px solid #3a404a; border-radius: 6px; padding: 5px 12px; cursor: pointer; font: inherit; }
  button:hover { background: #353b45; }
  #msg { color: var(--dim); }
  main { display: grid; grid-template-columns: minmax(300px, 1fr) minmax(300px, 1fr) minmax(300px, 1.2fr); gap: 12px; padding: 12px; }
  @media (max-width: 1100px) { main { grid-template-columns: 1fr; } }
  section { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px; min-width: 0; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--dim); margin: 0 0 8px; }
  .bar { height: 14px; background: #2a2e35; border-radius: 4px; overflow: hidden; margin: 2px 0 8px; }
  .bar > div { height: 100%; transition: width .4s; }
  .row { display: flex; justify-content: space-between; gap: 8px; }
  .big { font-size: 18px; font-weight: 600; }
  .kv { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; }
  .kv span:nth-child(odd) { color: var(--dim); }
  #inv { display: grid; grid-template-columns: repeat(auto-fill, minmax(92px, 1fr)); gap: 4px; }
  .slot { background: #262a31; border: 1px solid #333842; border-radius: 4px; padding: 4px 6px; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .slot b { float: right; }
  .slot.held { border-color: var(--food); }
  #now { display: flex; gap: 12px; align-items: center; }
  #nowicon { font-size: 34px; }
  #nowgoal { font-size: 20px; font-weight: 700; }
  #nowsum { color: var(--dim); margin-top: 2px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  .chip { background: #262a31; border: 1px solid #333842; border-radius: 999px; padding: 2px 10px; font-size: 13px; }
  .chip.bad { border-color: var(--red); color: #ff9a9d; }
  .chip.good { border-color: #2f6b3a; }
  #recent div { padding: 3px 0; border-bottom: 1px solid #262a31; font-size: 13px; }
  #recent div:last-child { border-bottom: 0; }
  .k-goal { color: #ffd166; font-weight: 600; } .k-danger { color: #ff6b6b; font-weight: 600; } .k-fail { color: #ff9a6b; }
  .k-learn { color: #c9a0ff; } .k-ok { color: #7ee08a; } .k-fight { color: #ffb0b0; } .k-info { color: #d7d7d7; }
  .rep { color: var(--dim); font-size: 11px; }
  .tm { color: #6b717c; }
  #logfilter { float: right; font-size: 12px; padding: 2px 8px; }
  #log { height: 340px; overflow-y: auto; font: 12px/1.45 ui-monospace, Consolas, monospace; white-space: pre-wrap; background: #111317; border-radius: 6px; padding: 6px; }
  .l-brain { color: #8fb8ff; } .l-house { color: #c9a0ff; } .l-village, .l-memory { color: #9be39b; } .l-bot { color: #d7d7d7; }
  canvas { width: 100%; max-width: 420px; display: block; margin: 0 auto; image-rendering: pixelated; border-radius: 6px; background: #111; }
  iframe { width: 100%; height: 360px; border: 0; border-radius: 6px; background: #000; }
  .muted { color: var(--dim); }
  .goal { padding: 1px 0; font-size: 13px; }
  .goal.done { color: #5d636d; }
  .goal.cur { color: #ffd166; font-weight: 600; }
</style>
</head>
<body>
<header>
  <span class="dot" id="conn"></span><h1 id="title">AIBot</h1>
  <span id="goal" class="big"></span>
  <span style="flex:1"></span>
  <button onclick="cmd('play')">Play</button>
  <button onclick="cmd('stop')">Stop</button>
  <button onclick="cmd('come')">Come to me</button>
  <button onclick="window.open('/view', '_blank')">📺 Watch in 3D</button>
  <span id="msg"></span>
</header>
<main>
  <div style="display:grid; gap:12px; align-content:start">
    <section>
      <h2>Right now</h2>
      <div id="now"><span id="nowicon">🤖</span><div><div id="nowgoal"></div><div id="nowsum"></div></div></div>
      <div class="chips" id="chips"></div>
      <h2 style="margin-top:12px">Latest important things</h2>
      <div id="recent"><span class="muted">nothing yet</span></div>
    </section>
    <section>
      <h2>Status</h2>
      <div class="row"><span>Health</span><span id="hp"></span></div><div class="bar"><div id="hpb" style="background:var(--red)"></div></div>
      <div class="row"><span>Food</span><span id="food"></span></div><div class="bar"><div id="foodb" style="background:var(--food)"></div></div>
      <div class="row"><span>Air</span><span id="air"></span></div><div class="bar"><div id="airb" style="background:var(--air)"></div></div>
      <div class="kv">
        <span>Dimension</span><span id="dim"></span>
      </div>
    </section>
    <section>
      <h2>House</h2>
      <div id="house" class="kv"></div>
      <div class="bar"><div id="houseb" style="background:var(--ok)"></div></div>
    </section>
    <section>
      <h2>Counters</h2>
      <div id="stats" class="kv"></div>
    </section>
    <section>
      <h2>Places it knows</h2>
      <div id="places" class="kv"></div>
    </section>
    <section>
      <h2>What it learned</h2>
      <div id="learned"></div>
    </section>
    <section>
      <h2>Plan <span class="muted" style="text-transform:none">(top to bottom: the first one still to do wins)</span></h2>
      <div id="plan"></div>
    </section>
  </div>
  <div style="display:grid; gap:12px; align-content:start">
    <section>
      <h2>Map <span class="muted" style="text-transform:none">(64 × 64 blocks around the bot, north is up)</span></h2>
      <canvas id="map" width="65" height="65"></canvas>
    </section>
    <section>
      <h2>Inventory</h2>
      <div id="inv"></div>
    </section>
  </div>
  <div style="display:grid; gap:12px; align-content:start">
    <section id="viewer" style="display:none">
      <h2>What it sees <span class="muted" style="text-transform:none" id="vlink"></span></h2>
      <iframe id="vframe" title="3D view"></iframe>
    </section>
    <section>
      <h2>Live log <button id="logfilter" onclick="toggleLog()">Show only important</button></h2>
      <div id="log"></div>
    </section>
  </div>
</main>
<script>
const $ = (id) => document.getElementById(id)
let houseMarker = null
let lastState = null
let mapData = null
function bar (id, v, max) { $(id).style.width = Math.max(0, Math.min(100, v / max * 100)) + '%' }
function clock (t) {
  const h = Math.floor(((t / 1000) + 6) % 24), m = Math.floor((t % 1000) / 1000 * 60)
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0')
}
function cmd (c) {
  fetch('/command/' + c, { method: 'POST' }).then(r => r.json()).then(r => { $('msg').textContent = r.result; setTimeout(() => $('msg').textContent = '', 4000) })
}
let onlyImportant = false
let logData = []
function toggleLog () {
  onlyImportant = !onlyImportant
  $('logfilter').textContent = onlyImportant ? 'Show everything' : 'Show only important'
  drawLog(true)
}
function logLine (l) {
  return '<div class="k-' + l.kind + '"><span class="tm">' + l.t + '</span> ' + l.icon + ' ' + esc(l.text) +
    (l.n > 1 ? ' <span class="rep">×' + l.n + '</span>' : '') + '</div>'
}
function drawLog (force) {
  const el = $('log'), atBottom = force || el.scrollTop + el.clientHeight >= el.scrollHeight - 20
  el.innerHTML = logData.filter(l => !onlyImportant || l.important).map(logLine).join('')
  if (atBottom) el.scrollTop = el.scrollHeight
  const imp = logData.filter(l => l.important).slice(-6).reverse()
  if (imp.length) $('recent').innerHTML = imp.map(logLine).join('')
}
// A plain-words summary of how it's doing, for the "Right now" box.
function summary (s) {
  const chips = []
  const add = (text, cls) => chips.push('<span class="chip ' + (cls || '') + '">' + text + '</span>')
  add(s.health >= 16 ? '❤️ healthy' : s.health >= 8 ? '❤️ hurt (' + Math.round(s.health) + '/20)' : '❤️ badly hurt (' + Math.round(s.health) + '/20)', s.health < 8 ? 'bad' : s.health >= 16 ? 'good' : '')
  add(s.food >= 14 ? '🍖 fed' : s.food >= 6 ? '🍖 getting hungry' : '🍖 starving', s.food < 6 ? 'bad' : s.food >= 14 ? 'good' : '')
  if (s.air < 20) add('🫧 air ' + s.air + '/20', s.air < 8 ? 'bad' : '')
  add(s.isNight ? '🌙 night' : '☀️ day')
  add(s.underground ? '⛰️ underground (y ' + s.pos.y + ')' : '🌳 outside (y ' + s.pos.y + ')')
  add('✋ ' + (s.held ? s.held.replace(/_/g, ' ') : 'empty hand'))
  if (s.players.length) add('👥 ' + s.players.join(', '))
  return chips.join('')
}
// Try and compare: each option of each experiment, how often it was tried and how well it scored.
function experimentsHtml (ex) {
  const names = Object.keys(ex)
  if (!names.length) return ''
  return '<h2 style="margin-top:12px">Experiments (try and compare)</h2>' + names.map((n) => {
    const e = ex[n]
    return '<div style="margin:6px 0 2px"><b>' + esc(n) + '</b> <span class="muted">' + (e.best ? '→ best so far: ' + esc(e.best) : '(still trying each)') + '</span></div>' +
      e.options.map((o) => '<div class="row" style="font-size:12px"><span>' + (o.value === e.best ? '⭐ ' : '') + esc(o.value) + ' <span class="muted">(' + o.tries + ' tries)</span></span><span>' + (o.tries ? o.score + '%' : '–') + '</span></div>' +
        '<div class="bar" style="height:6px;margin:1px 0 4px"><div style="width:' + (o.tries ? o.score : 0) + '%;background:' + (o.value === e.best ? 'var(--ok)' : '#5a6270') + '"></div></div>').join('')
  }).join('')
}
function esc (s) { return s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) }
function render (s) {
  $('conn').className = 'dot' + (s.connected ? ' on' : '')
  if (!s.connected) { $('goal').textContent = 'not connected'; return }
  lastState = s
  $('title').textContent = s.name
  $('goal').textContent = (s.running ? '' : '⏸ ') + s.goal
  $('nowgoal').textContent = s.running ? s.goal : 'Paused (press Play)'
  $('nowicon').textContent = s.running ? (s.health < 8 ? '😰' : s.isNight ? '🌙' : '🤖') : '⏸'
  $('nowsum').textContent = 'Day ' + s.day + ', ' + clock(s.timeOfDay) + ' · at ' + s.pos.x + ', ' + s.pos.y + ', ' + s.pos.z
  $('chips').innerHTML = summary(s)
  $('hp').textContent = Math.round(s.health) + ' / 20'; bar('hpb', s.health, 20)
  $('food').textContent = s.food + ' / 20'; bar('foodb', s.food, 20)
  $('air').textContent = s.air + ' / 20'; bar('airb', s.air, 20)
  $('dim').textContent = String(s.dimension).replace('minecraft:', '')
  $('inv').innerHTML = s.inventory.length ? s.inventory.sort((a, b) => a.slot - b.slot).map(i =>
    '<div class="slot' + (i.name === s.held ? ' held' : '') + '" title="' + i.name + '">' + i.name.replace(/_/g, ' ') + ' <b>' + i.count + '</b></div>').join('') : '<span class="muted">empty</span>'
  const h = s.house
  if (h) {
    const placed = h.total - h.missing
    $('house').innerHTML = '<span>Site</span><span>' + h.origin.x + ', ' + h.origin.y + ', ' + h.origin.z + '</span>' +
      '<span>Design</span><span>v' + h.version + (h.wood ? ' (' + h.wood + ' wood)' : '') + '</span>' +
      '<span>Blocks</span><span>' + (h.missing === null ? 'too far away to check' : placed + ' / ' + h.total) + '</span>' +
      '<span>Shell</span><span>' + (h.finished ? '✅ finished' : 'building') + '</span>' +
      '<span>Furnished</span><span>' + (h.furnished ? '✅ yes' : 'not yet') + '</span>'
    bar('houseb', h.missing === null ? 0 : placed, h.total)
    houseMarker = h.origin
  } else {
    $('house').innerHTML = '<span>Site</span><span>not chosen yet</span>'
    bar('houseb', 0, 1)
  }
  const st = s.stats
  $('stats').innerHTML = '<span>Deaths</span><span>' + st.deaths + '</span><span>Fights won</span><span>' + (st.fightsWon ?? 0) +
    '</span><span>Ran away</span><span>' + (st.fled ?? 0) + '</span><span>Hits / critical</span><span>' + (st.hits ?? 0) + ' / ' + (st.crits ?? 0) + '</span>'
  if ($('viewer').style.display === 'none') {
    // The bot's own 3D view (/view) when prismarine-viewer can't run (it doesn't support 26.1).
    const url = s.viewerPort ? 'http://' + location.hostname + ':' + s.viewerPort : '/view'
    $('viewer').style.display = ''
    $('vframe').src = url
    $('vlink').innerHTML = '(<a href="' + url + '" target="_blank" style="color:#8fb8ff">open full screen</a>)'
  }
  const pl = [['village', s.village], ['house', s.house && s.house.origin]].filter((x) => x[1])
    .map((x) => '<span>' + x[0] + '</span><span>' + x[1].x + ', ' + x[1].y + ', ' + x[1].z + '</span>')
  for (const p of s.places) if (p.type !== 'village') pl.push('<span>' + esc(p.type) + (p.done ? ' (done)' : '') + '</span><span>' + p.x + ', ' + p.y + ', ' + p.z + '</span>')
  $('places').innerHTML = pl.length ? pl.join('') : '<span class="muted">nothing yet</span><span></span>'
  const L = s.learned
  if (L) {
    const fights = Object.entries(L.fights || {}).map(([m, r]) => esc(m) + ' ' + r.won + '/' + r.lost + '/' + r.fled).join(', ')
    $('learned').innerHTML = (L.lessons.length ? L.lessons.map((t) => '<div>' + esc(t) + '</div>').join('') : '<div class="muted">nothing yet</div>') +
      '<div class="muted">Fights (won/lost/ran): ' + (fights || 'none yet') + ' · deaths recorded: ' + L.deaths + '</div>' +
      experimentsHtml(L.experiments || {})
  }
  if (s.plan.length) {
    $('plan').innerHTML = s.plan.map((g) => '<div class="goal ' + (g.current ? 'cur' : g.todo ? '' : 'done') + '">' +
      (g.current ? '▶ ' : g.todo ? '○ ' : '✓ ') + esc(g.name) + '</div>').join('')
  }
  drawMap()
}
function drawMap () {
  if (!mapData || !lastState) return
  const c = $('map'), g = c.getContext('2d'), n = mapData.size
  if (c.width !== n) { c.width = n; c.height = n }
  const img = g.createImageData(n, n)
  for (let i = 0; i < mapData.cells.length; i++) {
    const hex = mapData.palette[mapData.cells[i]]
    img.data[i * 4] = parseInt(hex.slice(1, 3), 16); img.data[i * 4 + 1] = parseInt(hex.slice(3, 5), 16)
    img.data[i * 4 + 2] = parseInt(hex.slice(5, 7), 16); img.data[i * 4 + 3] = 255
  }
  g.putImageData(img, 0, 0)
  const r = (n - 1) / 2
  if (houseMarker) {
    const hx = houseMarker.x - mapData.centre.x + r, hz = houseMarker.z - mapData.centre.z + r
    if (hx > -8 && hx < n && hz > -8 && hz < n) { g.strokeStyle = '#ff4fd8'; g.lineWidth = 1; g.strokeRect(hx, hz, 7, 7) }
  }
  const bx = lastState.pos.x - mapData.centre.x + r, bz = lastState.pos.z - mapData.centre.z + r
  g.fillStyle = '#ff2020'; g.fillRect(bx - 1, bz - 1, 3, 3)
}
const es = new EventSource('/events')
es.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.map) mapData = m.map
  if (m.state) render(m.state)
  if (m.log) { logData = m.log; drawLog(false) }
}
es.onerror = () => { $('conn').className = 'dot'; $('goal').textContent = 'dashboard not reachable (is the bot running?)' }
</script>
</body>
</html>`

module.exports = { startDashboard }
