// Black box and bug alarms (Faze: "add the black box and bug alarms").
//
// Black box: like on a plane, the bot keeps a record of its last 60 seconds: where it walked, every block it
// dug or placed, every hit it took (and what was near), its health and food, the job it was doing and every
// log line. When something goes wrong it saves that record, with a small map of the blocks around it, to
// blackbox/<time>_<what>.txt, so a bug can be looked at afterwards even when nobody was watching.
//
// Alarms: "[ALARM] ..." in the log (and in blackbox/alarms.log) the moment something goes wrong:
//   death, stuck again and again, not moved for 3 minutes, a job frozen, a job failing over and over,
//   rejoining over and over, and a whole day with no progress on the house.
// Each alarm saves the black box.
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')

const KEEP_MS = 60000 // the black box remembers this long
const DIR = path.join(__dirname, '..', 'blackbox')
const KEEP_FILES = 40 // oldest records are removed past this
const ALARM_GAP_MS = 2 * 60000 // the same alarm at most once in 2 minutes
// Jobs where standing still for minutes is right.
const STILL_OK = /night|sleep|rest|shelter|relaxing|idle|wait|heal|furnace|smelt/i
const HOSTILE = /zombie|skeleton|creeper|spider|witch|drowned|husk|stray|pillager|vindicator|slime|phantom|enderman|silverfish|bogged|breeze|piglin|hoglin|ravager|evoker|vex|guardian|blaze|ghast|magma/i

function createBlackBox (bot, { house } = {}) {
  const events = [] // { t, kind, text }
  const trail = [] // { t, pos } once a second
  const add = (kind, text) => {
    events.push({ t: Date.now(), kind, text })
    trim()
  }
  const trim = () => {
    const old = Date.now() - KEEP_MS
    while (events.length && events[0].t < old) events.shift()
    while (trail.length && trail[0].t < old) trail.shift()
  }
  const p3 = (p) => p ? `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})` : '(?)'
  const goal = () => bot.currentGoal || '-'

  // ---------- recording ----------
  // Every log line (they say what it decided and what went wrong).
  // Every line also goes to logs/bot-<date>.log, written by the bot itself: after a rejoin (a new process
  // started by a helper) the console output went nowhere, and the record of what it did was lost.
  const LOG_DIR = path.join(__dirname, '..', 'logs')
  try { fs.mkdirSync(LOG_DIR, { recursive: true }) } catch (err) {}
  const log = console.log
  console.log = (...args) => {
    log.apply(console, args)
    const line = args.map(String).join(' ')
    try {
      const d = new Date()
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      fs.appendFileSync(path.join(LOG_DIR, `bot-${day}.log`), `${d.toTimeString().slice(0, 8)} ${line}
`)
    } catch (err) {}
    if (!line.startsWith('[ALARM]')) add('log', line.length > 220 ? line.slice(0, 220) + '...' : line)
    watchLine(line)
  }

  // Where it is, once a second.
  const tick = setInterval(() => {
    if (!bot.entity) return
    const e = bot.entity
    if (bot.health <= 0) return // dead: the position is no longer where it was
    trail.push({ t: Date.now(), pos: e.position.clone() })
    add('state', `at ${p3(e.position)} health ${Math.round(bot.health)} food ${bot.food} ` +
      `${e.onGround ? 'on ground' : 'in the air'}${e.isInWater ? ', in water' : ''} | job: ${goal()} | holding ${bot.heldItem ? bot.heldItem.name : 'nothing'}`)
    checkStill()
    checkDay()
  }, 1000)
  tick.unref()

  // Blocks dug and placed (and whether it worked).
  const wrap = (name, describe) => {
    const orig = bot[name]
    if (typeof orig !== 'function') return
    bot[name] = async function (...args) {
      const what = describe(...args)
      try {
        const r = await orig.apply(this, args)
        add(name === 'dig' ? 'dig' : 'place', `${what}: ok`)
        return r
      } catch (err) {
        add(name === 'dig' ? 'dig' : 'place', `${what}: FAILED (${String(err && err.message).slice(0, 120)})`)
        throw err
      }
    }
  }
  wrap('dig', (block) => `dig ${block ? block.name : '?'} at ${p3(block && block.position)}`)
  wrap('placeBlock', (ref, face) => `place ${bot.heldItem ? bot.heldItem.name : '?'} against ${ref ? ref.name : '?'} at ${p3(ref && ref.position)} ` +
    `face (${face ? [face.x, face.y, face.z].join(',') : '?'}) -> ${p3(ref && face && ref.position.plus(face))}`)

  // Hits: health going down, and what was near when it did.
  let lastHealth = null
  bot.on('health', () => {
    if (lastHealth !== null && bot.health < lastHealth) {
      const near = Object.values(bot.entities)
        .filter((e) => e !== bot.entity && e.position && e.position.distanceTo(bot.entity.position) < 8 && (e.type === 'hostile' || HOSTILE.test(e.name || '') || e.type === 'player'))
        .map((e) => `${e.name || e.username} ${e.position.distanceTo(bot.entity.position).toFixed(1)}m`)
      const why = near.length ? `near: ${near.join(', ')}` : (bot.food === 0 ? 'starving' : bot.entity.isInWater ? 'in water (drowning?)' : 'nothing near (fall? fire? suffocating?)')
      add('hurt', `health ${Math.round(lastHealth)} -> ${Math.round(bot.health)} at ${p3(bot.entity.position)} (${why})`)
    }
    lastHealth = bot.health
  })
  // The server's death message says what killed it.
  bot.on('messagestr', (msg) => {
    if (msg.includes(bot.username) && /slain|drown|shot|blew|suffoc|fell|lava|burn|died|killed|starved|hit the ground|squash|pricked|withered/i.test(msg)) {
      add('server', msg)
      deathMessage = msg
    }
  })
  let deathMessage = null
  bot.on('death', () => {
    // (By now it may already stand at its respawn point: use where it last was before dying.)
    const pos = trail.length ? trail[trail.length - 1].pos : bot.entity && bot.entity.position
    setTimeout(() => { // (the death message comes just after)
      alarm('death', `I died at ${p3(pos)} during "${goal()}"${deathMessage ? `: ${deathMessage}` : ''}`, pos)
      deathMessage = null
    }, 1500)
  })
  bot.on('kicked', (reason) => add('server', `kicked: ${String(reason).slice(0, 200)}`))

  // ---------- alarms from what it says ----------
  const stuckTimes = []
  const fails = {} // job -> times it failed lately
  const rejoins = []
  function watchLine (line) {
    const now = Date.now()
    if (/I'm stuck \(moved less than/.test(line)) {
      stuckTimes.push(now)
      while (stuckTimes.length && stuckTimes[0] < now - 3 * 60000) stuckTimes.shift()
      if (stuckTimes.length >= 3) alarm('stuck', `stuck ${stuckTimes.length} times in 3 minutes (job "${goal()}")`)
    }
    if (/has run for 6 minutes without finishing/.test(line)) alarm('frozen', line.replace(/^\[\w+\]\s*/, ''))
    const m = line.match(/^\[brain\] "(.+?)" failed: (.*)$/)
    if (m) {
      const list = (fails[m[1]] = (fails[m[1]] || []).filter((t) => t > now - 10 * 60000))
      list.push(now)
      if (list.length >= 5) { alarm('failing', `"${m[1]}" failed ${list.length} times in 10 minutes, last: ${m[2].slice(0, 120)}`); fails[m[1]] = [] }
    }
    if (/^\[bot\] .*rejoining/i.test(line)) {
      rejoins.push(now)
      while (rejoins.length && rejoins[0] < now - 10 * 60000) rejoins.shift()
      if (rejoins.length >= 3) alarm('rejoins', `rejoined ${rejoins.length} times in 10 minutes (out of step with the server)`)
    }
  }
  // Not moved 3 blocks in 3 minutes while doing something that should move it.
  let stillSince = null
  let stillPos = null
  function checkStill () {
    const pos = bot.entity.position
    if (!stillPos || pos.distanceTo(stillPos) > 3 || STILL_OK.test(goal())) {
      stillPos = pos.clone()
      stillSince = Date.now()
      return
    }
    if (Date.now() - stillSince > 3 * 60000) {
      alarm('not moving', `hasn't moved 3 blocks in 3 minutes, job "${goal()}" at ${p3(pos)}`)
      stillSince = Date.now()
    }
  }

  // At each sunrise: did the house get anywhere since the last one?
  let lastDayTime = null
  let lastMissing = null
  function checkDay () {
    const t = bot.time && bot.time.timeOfDay
    if (t === undefined || t === null) return
    const sunrise = lastDayTime !== null && lastDayTime > 20000 && t < 4000
    lastDayTime = t
    if (!sunrise || !house || !house.progress) return
    const p = house.progress()
    if (!p || p.finished || p.missing === null) return
    if (lastMissing !== null && p.missing >= lastMissing) {
      alarm('no house progress', `a whole day and the house is no further: ${p.missing} blocks missing (was ${lastMissing})` +
        (p.missingBy ? `, needs ${Object.entries(p.missingBy).map(([k, v]) => `${v} ${k}`).join(', ')}` : ''))
    }
    lastMissing = p.missing
  }

  // ---------- alarms and saving ----------
  const lastAlarm = {}
  function alarm (kind, text, pos) {
    if (kind !== 'death' && Date.now() - (lastAlarm[kind] || 0) < ALARM_GAP_MS) return
    lastAlarm[kind] = Date.now()
    console.log(`[ALARM] ${kind}: ${text}`)
    add('alarm', `${kind}: ${text}`)
    try {
      fs.mkdirSync(DIR, { recursive: true })
      fs.appendFileSync(path.join(DIR, 'alarms.log'), `${new Date().toISOString()} ${kind}: ${text}\n`)
    } catch (err) {}
    save(kind, text, pos)
  }

  function save (kind, text, pos) {
    try {
      fs.mkdirSync(DIR, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
      const file = path.join(DIR, `${stamp}_${kind.replace(/\W+/g, '-')}.txt`)
      fs.writeFileSync(file, report(kind, text, pos))
      const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.txt')).sort()
      for (const f of files.slice(0, Math.max(0, files.length - KEEP_FILES))) fs.unlinkSync(path.join(DIR, f))
      console.log(`[bot] Black box saved: blackbox/${path.basename(file)}`)
      return file
    } catch (err) {
      console.log(`[bot] Could not save the black box: ${err.message}`)
      return null
    }
  }

  function report (kind, text, pos) {
    const now = Date.now()
    const out = []
    out.push(`BLACK BOX: ${kind}`, text, `saved ${new Date().toString()}`, '')
    const e = bot.entity
    if (e) {
      out.push(`Now: at ${p3(e.position)} health ${Math.round(bot.health)} food ${bot.food} job "${goal()}" time of day ${bot.time ? bot.time.timeOfDay : '?'}`)
      out.push(`Bag: ${bot.inventory.items().map((i) => `${i.name} ${i.count}`).join(', ') || 'empty'}`)
      if (house && house.progress) {
        const p = house.progress()
        if (p) out.push(`House: ${p.missing === null ? '?' : p.missing} of ${p.total} blocks missing` + (p.missingBy ? ` (${Object.entries(p.missingBy).map(([k, v]) => `${v} ${k}`).join(', ')})` : ''))
      }
    }
    out.push('', '--- last 60 seconds (seconds before now) ---')
    let lastState = null
    for (const ev of events) {
      // Positions once a second would fill the page: only every 5 s, or when something else happened just before.
      if (ev.kind === 'state') {
        if (lastState && ev.t - lastState < 5000) continue
        lastState = ev.t
      }
      out.push(`-${((now - ev.t) / 1000).toFixed(1).padStart(5)}s  ${ev.kind.padEnd(6)} ${ev.text}`)
    }
    out.push('', ...map(pos || (e && e.position)))
    return out.join('\n') + '\n'
  }

  // Top-down map round a spot, 31 x 31, and a side view of the column under it.
  function map (centre) {
    if (!centre) return []
    const c = centre.floored()
    const R = 15
    const walked = new Set(trail.map((t) => `${Math.floor(t.pos.x)},${Math.floor(t.pos.z)}`))
    const lines = [`--- map from above round ${p3(c)}, north at the top (feet level y ${c.y}) ---`,
      '@ bot   * where it walked   # wall   . floor   ~ water   L lava   v drop (2-5 down)   V deep drop (6+)   ^ step up   T tree   H house   r rim of a deep drop   p deep drop (ravine) below   ? not loaded']
    for (let dz = -R; dz <= R; dz++) {
      let row = ''
      for (let dx = -R; dx <= R; dx++) {
        if (dx === 0 && dz === 0) { row += '@'; continue }
        const x = c.x + dx
        const z = c.z + dz
        row += cell(x, c.y, z, walked.has(`${x},${z}`))
      }
      lines.push(row)
    }
    lines.push('', `--- the column it's in, top to bottom (y ${c.y + 3} to ${c.y - 12}) ---`)
    for (let y = c.y + 3; y >= c.y - 12; y--) {
      const b = bot.blockAt(c.offset(0, y - c.y, 0))
      lines.push(`y ${String(y).padStart(4)}  ${b ? b.name : '?'}${y === c.y ? '   <- feet' : ''}`)
    }
    return lines
  }

  function cell (x, y, z, walked) {
    const at = (dy) => bot.blockAt(new Vec3(x, y + dy, z))
    const feet = at(0)
    const head = at(1)
    if (!feet || !head) return '?'
    const solid = (b) => b && b.boundingBox === 'block'
    const name = feet.name
    if (house && house.isReserved && house.isReserved(feet.position) && solid(feet)) return 'H'
    if (bot.drops && bot.drops.inPit(new Vec3(x, -64, z))) return 'p' // (a ravine below this spot)
    if (bot.drops && bot.drops.nearRim(feet.position)) return 'r'
    if (name.includes('lava')) return 'L'
    if (name.includes('water')) return '~'
    if (/_log$|_leaves$/.test(name)) return 'T'
    if (solid(feet) && solid(head)) return '#'
    if (solid(feet)) return '^'
    // Open at the feet: how far down is the ground?
    let drop = 0
    for (let d = 1; d <= 8; d++) {
      const b = at(-d)
      if (!b) break
      if (b.boundingBox === 'block' || b.name.includes('water') || b.name.includes('lava')) break
      drop++
    }
    if (drop >= 5) return 'V'
    if (drop >= 2) return 'v'
    return walked ? '*' : '.'
  }

  return {
    alarm,
    // Save the black box now (for the "blackbox" chat command or a test).
    save: (why = 'asked') => save('asked', why),
    stop: () => { clearInterval(tick); console.log = log }
  }
}

module.exports = { createBlackBox }
