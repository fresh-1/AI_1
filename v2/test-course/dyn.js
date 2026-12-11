// Dynamic test: AIBotV2 out in the real world, at random places, with random jobs and random surprises.
// Usage: node dyn.js [rounds=10] [seed]      (a failing round prints its seed: node dyn.js 1 <seed>)
// Force one case: DYN_TASK=wood DYN_KIT=empty DYN_EVENTS=horde@6 node dyn.js 3 [seed]
// Places are at least 400 blocks from 0,0 (away from spawn and the test course).
const fs = require('fs')
const mineflayer = require('../node_modules/mineflayer')
const CONSOLE = 'E:/Minecraft_Server_261/console_input.txt'
const SERVERLOG = 'E:/Minecraft_Server_261/logs/latest.log'
const OUT = __dirname + '/dynamic.log'
const BOTLOG = process.env.BOTLOG || 'C:/Users/User/AppData/Local/Temp/claude/s/232399449834/scratchpad/course/bot28.log'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (t) => { const s = `[${new Date().toLocaleTimeString()}] ${t}`; console.log(s); fs.appendFileSync(OUT, s + '\n') }
function send (cmds) { const fd = fs.openSync(CONSOLE, 'a'); fs.writeSync(fd, [].concat(cmds).join('\n') + '\n'); fs.closeSync(fd) }
let logPos = fs.statSync(SERVERLOG).size
function newServerLines () {
  const size = fs.statSync(SERVERLOG).size
  if (size < logPos) logPos = 0
  const fd = fs.openSync(SERVERLOG, 'r'); const buf = Buffer.alloc(size - logPos)
  fs.readSync(fd, buf, 0, buf.length, logPos); fs.closeSync(fd); logPos = size
  return buf.toString('utf8').split('\n').filter(Boolean)
}
const serverLines = [] // everything new, kept for death messages
async function query (cmd, re, wait = 700) {
  for (let t = 0; t < 3; t++) {
    const before = serverLines.length
    send(cmd); await sleep(wait); pump()
    const m = serverLines.slice(before).map((l) => l.match(re)).find(Boolean)
    if (m) return m
  }
  return null
}
function pump () { serverLines.push(...newServerLines()) }
const rng = (seed) => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }

const HELMET = '{PersistenceRequired:1b,Tags:["dyn"],equipment:{head:{id:"minecraft:leather_helmet",count:1}}}'
const MOB = (name) => `{PersistenceRequired:1b,Tags:["dyn"]${name === 'creeper' || name === 'spider' ? '' : ',equipment:{head:{id:"minecraft:leather_helmet",count:1}}'}}`
const DEATH = /AIBotV2 (was |died|drowned|fell|burned|blew up|suffocated|starved|hit the ground|went up|tried to swim|experienced|froze|walked into)/
const TASKS = {
  // say, how long it may take, what counts as done / skip (nothing there to do)
  goto: { s: 180, done: /I'm at/, skip: null },
  cross: { s: 180, done: /I'm at/, skip: null }, // to land on the far side of a lake or river near it (it must swim)
  wood: { say: 'get wood 8', s: 240, done: /Got \d+ wood/, skip: /No trees/ },
  tools: { say: 'make tools', s: 360, done: /Done!/, skip: /No trees|can't find stone/ },
  food: { say: 'get food', s: 200, done: /Got food|some food/, skip: /couldn't find any animals/ },
  come: { say: 'come', s: 150, done: /I'm here/, skip: null },
  iron: { say: 'iron', s: 900, done: /Done! I have an iron/, skip: /found no more iron ore|can't find stone/ },
  house: { say: 'build house', s: 720, done: /My house is at/, skip: /no flat dry spot/ },
  life: { say: 'make tools', then: ['get food', 'get wood 16'], s: 720, done: /Got \d+ wood|I got \d+ wood/, skip: /No trees|can't find stone/ }
}
const EVENTS = ['night', 'thunder', 'zombie', 'skeleton', 'spider', 'creeper', 'hunger', 'pit', 'horde', 'creeper_zombie', 'drowned', 'none']

const V3 = require('../node_modules/vec3')
// Dry land seen from above near x,z: between minR and maxR blocks away. null if none (sea, not loaded).
function findLand (tester, px, pz, minR, maxR) {
  for (let rr = minR; rr <= maxR; rr += 3) {
    const n = Math.max(1, rr * 2)
    for (let k = 0; k < n; k++) {
      const a = k / n * Math.PI * 2
      const x = Math.round(px + Math.cos(a) * rr); const z = Math.round(pz + Math.sin(a) * rr)
      for (let y = 190; y > 40; y--) {
        const b = tester.blockAt(new V3(x, y, z))
        if (!b) break
        if (b.name === 'air' || b.name === 'cave_air' || /leaves|vine|short_grass|tall_grass|fern|flower|bush|snow$|litter/.test(b.name)) continue
        if (b.boundingBox === 'block' && !/ice|magma|cactus/.test(b.name)) return { x, y: y + 1, z }
        break
      }
    }
  }
  return null
}

async function main () {
  const rounds = Number(process.argv[2]) || 10
  const seed0 = Number(process.argv[3]) || (Date.now() % 100000)
  const tester = mineflayer.createBot({ host: 'localhost', port: 25566, username: 'TestPlayer', version: '26.1', auth: 'offline' })
  await new Promise((resolve) => tester.once('spawn', resolve))
  const replies = []
  tester.on('messagestr', (m) => { if (m.startsWith('<AIBotV2>')) { replies.push(m); log('  ' + m) } })
  const summary = []
  for (let r = 0; r < rounds; r++) {
    const seed = seed0 + r
    const rand = rng(seed)
    const pick = (a) => a[Math.floor(rand() * a.length)]
    let task = pick(Object.keys(TASKS))
    const nEvents = Math.floor(rand() * 3) // 0..2 surprises
    const events = []
    for (let i = 0; i < nEvents; i++) events.push({ what: pick(EVENTS), at: 3 + Math.floor(rand() * 25) })
    let kit = task === 'tools' || task === 'life' || task === 'cross' || task === 'house' ? 'empty' : pick(['empty', 'basic', 'armed', 'shield'])
    // forced rounds for one problem (the place still comes from the seed):
    // DYN_TASK=wood DYN_KIT=empty DYN_EVENTS=horde@6,night@20 node dyn.js 3
    if (process.env.DYN_TASK) task = process.env.DYN_TASK
    if (process.env.DYN_KIT) kit = process.env.DYN_KIT
    if (process.env.DYN_EVENTS) { events.length = 0; for (const e of process.env.DYN_EVENTS.split(',')) { const [what, at] = e.split('@'); events.push({ what, at: Number(at) || 5 }) } }
    // a place: 400..1500 from 0,0
    const ang = rand() * Math.PI * 2; const dist = 400 + rand() * 1100
    const px = Math.round(Math.cos(ang) * dist); const pz = Math.round(Math.sin(ang) * dist)
    log(`=== round ${r + 1}/${rounds} seed ${seed}: ${task} at ${px} ${pz}, kit ${kit}, surprises: ${events.map((e) => `${e.what}@${e.at}s`).join(' ') || 'none'} ===`)
    pump()
    send(['time set 1000', 'weather clear', 'kill @e[tag=dyn]', 'gamemode creative TestPlayer', 'stop'.replace('stop', 'effect clear AIBotV2')])
    tester.chat('stop')
    tester.chat('_nohouse')
    await sleep(800)
    // put both on the surface there (spreadplayers never lands on water or lava); the tester watches from above
    // find dry land there: the tester flies above and looks down (spreadplayers kept failing)
    send(`tp TestPlayer ${px} 200 ${pz}`)
    try { tester.creative.startFlying() } catch (e) {}
    await sleep(5000)
    let land = null
    for (let w = 0; w < 6 && !land; w++) { land = findLand(tester, px, pz, 0, 48); if (!land) await sleep(2500) } // chunks load slowly
    if (!land) { log('  no dry land there (sea?): skipping'); continue }
    send([`tp AIBotV2 ${land.x + 0.5} ${land.y} ${land.z + 0.5}`, 'clear AIBotV2',
      'effect give AIBotV2 minecraft:instant_health 1 10 true', 'effect give AIBotV2 minecraft:saturation 1 10 true',
      ...(kit === 'basic' ? ['give AIBotV2 minecraft:stone_pickaxe', 'give AIBotV2 minecraft:dirt 32'] : []),
      ...(kit === 'armed' || kit === 'shield' ? ['give AIBotV2 minecraft:stone_axe', 'give AIBotV2 minecraft:stone_pickaxe', 'give AIBotV2 minecraft:bread 4', 'give AIBotV2 minecraft:dirt 32'] : []),
      ...(kit === 'shield' ? ['give AIBotV2 minecraft:shield'] : [])])
    await sleep(3000)
    let m = await query('data get entity AIBotV2 Pos', /AIBotV2 has the following entity data: \[([-\d.]+)d, ([-\d.]+)d, ([-\d.]+)d\]/)
    if (!m) { log('  could not place the bot: skipping'); continue }
    let pos = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) }
    send([`tp TestPlayer ${pos.x.toFixed(1)} ${(pos.y + 25).toFixed(1)} ${pos.z.toFixed(1)}`])
    tester.creative && tester.creative.startFlying && tester.creative.startFlying()
    await sleep(2500)
    let say = TASKS[task].say
    let target = null
    if (task === 'goto') {
      // somewhere on land (not in a lake or the sea)
      const V = require('../node_modules/vec3')
      const top = (x, z) => { for (let y = 140; y > 30; y--) { const b = tester.blockAt(new V(x, y, z)); if (!b) return null; if (b.name !== 'air' && b.name !== 'cave_air' && !/leaves|vine/.test(b.name)) return b.name } return null }
      for (let k = 0; k < 15; k++) {
        const a = rand() * Math.PI * 2; const d = 30 + rand() * 50
        target = { x: Math.round(pos.x + Math.cos(a) * d), z: Math.round(pos.z + Math.sin(a) * d) }
        const t = top(target.x, target.z)
        if (t && !/water|lava|ice|kelp|seagrass/.test(t)) break
      }
      say = `goto ${target.x} ${target.z}`
    }
    if (task === 'cross') {
      // a lake, river or bay within 40 blocks: land on the far side of at least 6 blocks of water
      const V = require('../node_modules/vec3')
      const top = (x, z) => { for (let y = 140; y > 30; y--) { const b = tester.blockAt(new V(x, y, z)); if (!b) return null; if (b.name !== 'air' && b.name !== 'cave_air' && !/leaves|vine|grass$|fern|flower|bush/.test(b.name)) return b.name } return null }
      for (let k = 0; k < 24 && !target; k++) {
        const a = k / 24 * Math.PI * 2
        let wet = 0
        for (let d = 2; d <= 60; d++) {
          const x = Math.round(pos.x + Math.cos(a) * d); const z = Math.round(pos.z + Math.sin(a) * d)
          const t = top(x, z)
          if (!t) break
          if (/water|seagrass|kelp/.test(t)) { wet++; continue }
          if (wet >= 6 && !/lava|ice/.test(t)) { const x2 = Math.round(pos.x + Math.cos(a) * (d + 2)); const z2 = Math.round(pos.z + Math.sin(a) * (d + 2)); target = { x: x2, z: z2 }; break }
          if (wet > 0) wet = -999 // a puddle then land: not this way
        }
      }
      if (!target) { log('  no lake or river near: skipping'); continue }
      say = `goto ${target.x} ${target.z}`
    }
    if (task === 'come') {
      // the tester stands on the ground 20-40 blocks away
      const a = rand() * Math.PI * 2; const d = 20 + rand() * 20
      const spot = findLand(tester, Math.round(pos.x + Math.cos(a) * d), Math.round(pos.z + Math.sin(a) * d), 0, 12)
      if (spot) send(`tp TestPlayer ${spot.x + 0.5} ${spot.y} ${spot.z + 0.5}`)
      tester.creative.stopFlying && tester.creative.stopFlying()
      await sleep(2500)
    }
    replies.length = 0
    const roundStartClock = new Date().toTimeString().slice(0, 8)
    let treeMess = false
    const started = Date.now()
    tester.chat(say)
    const queue = (TASKS[task].then || []).slice()
    const notes = []; const evDone = new Set(); let pit = null
    let smeltUntil = 0 // standing at its furnace is not being stuck
    let homeUntil = 0; let homeSeen = 0 // nor is sitting at home at night
    let deaths = 0; let stuckFor = 0; let stuckTimes = 0; let last = pos; let minH = 20; let nightUntil = 0; let thunderUntil = 0
    let outcome = 'timeout'
    let doneAt = 0
    let arrived = null // where it said it was when done (it may wander off later, e.g. hunting when hungry)
    let budget = TASKS[task].s * 1000 + events.filter((e) => e.what === 'night' || e.what === 'thunder').length * 60000
    while (Date.now() - started < budget) {
      await sleep(2000)
      pump()
      const secs = (Date.now() - started) / 1000
      // surprises
      for (const ev of events) {
        if (evDone.has(ev) || secs < ev.at) continue
        evDone.add(ev)
        const bx = Math.round(last.x); const bz = Math.round(last.z); const by = Math.floor(last.y)
        log(`  surprise at ${Math.round(secs)}s: ${ev.what}`)
        if (ev.what === 'night') { send('time set 13000'); nightUntil = Date.now() + 40000 }
        if (ev.what === 'thunder') { send('weather thunder'); thunderUntil = Date.now() + 40000 }
        const mobs = { horde: ['zombie', 'zombie', 'zombie'], creeper_zombie: ['creeper', 'zombie'] }[ev.what] || (['zombie', 'skeleton', 'spider', 'creeper', 'drowned'].includes(ev.what) ? [ev.what] : [])
        for (const m of mobs) {
          send([`summon minecraft:${m} ${bx} ${by + 1} ${bz} ${MOB(m)}`, `spreadplayers ${bx} ${bz} 4 10 false @e[tag=dyn,type=minecraft:${m},limit=1,sort=nearest,x=${bx},y=${by},z=${bz}]`])
        }
        if (ev.what === 'hunger') send('effect give AIBotV2 minecraft:hunger 25 60 true')
        if (ev.what === 'pit') { // the ground opens: a 3x3 hole 5 deep under it (filled again after the round)
          pit = { x: bx, y: by, z: bz }
          send([`fill ${bx - 1} ${by - 5} ${bz - 1} ${bx + 1} ${by - 1} ${bz + 1} minecraft:air replace #minecraft:dirt`,
            `fill ${bx - 1} ${by - 5} ${bz - 1} ${bx + 1} ${by - 1} ${bz + 1} minecraft:air replace #minecraft:base_stone_overworld`,
            `fill ${bx - 1} ${by - 5} ${bz - 1} ${bx + 1} ${by - 1} ${bz + 1} minecraft:air replace minecraft:grass_block`])
        }
      }
      if (nightUntil && Date.now() > nightUntil) { send('time set 1000'); nightUntil = 0 }
      if (thunderUntil && Date.now() > thunderUntil) { send('weather clear'); thunderUntil = 0 }
      // where is it, how is it
      m = await query('data get entity AIBotV2 Pos', /AIBotV2 has the following entity data: \[([-\d.]+)d, ([-\d.]+)d, ([-\d.]+)d\]/, 500)
      const h = await query('data get entity AIBotV2 Health', /AIBotV2 has the following entity data: ([\d.]+)f/, 400)
      if (h) minH = Math.min(minH, Number(h[1]))
      const died = serverLines.splice(0).filter((l) => DEATH.test(l))
      for (const d of died) { deaths++; notes.push('DIED: ' + d.replace(/.*INFO\]: /, '')); log('  ' + d.replace(/.*INFO\]: /, '')) }
      if (m) {
        const p = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) }
        const moved = Math.hypot(p.x - last.x, p.y - last.y, p.z - last.z)
        const resting = nightUntil || thunderUntil || Date.now() < smeltUntil || Date.now() < homeUntil
        if (moved < 1 && !resting) stuckFor += 2; else stuckFor = 0
        if (stuckFor === 60) { stuckTimes++; notes.push(`stuck 60s at ${p.x.toFixed(0)} ${p.y.toFixed(0)} ${p.z.toFixed(0)}`); log(`  STUCK 60s at ${p.x.toFixed(0)} ${p.y.toFixed(0)} ${p.z.toFixed(0)}`) }
        last = p
        if (task !== 'come' && (Math.hypot(p.x - pos.x, p.z - pos.z) > 15 || secs % 20 < 2)) { send(`tp TestPlayer ${p.x.toFixed(1)} ${(p.y + 25).toFixed(1)} ${p.z.toFixed(1)}`); pos = p } // (for 'come' the tester stays on the ground)
      }
      // the job's own answer may not be the last line (e.g. "Done! ..." then "Going home for the night.")
      const reply = [...replies].reverse().find((m) => TASKS[task].done.test(m) || (TASKS[task].skip && TASKS[task].skip.test(m)) || /couldn't|Done!|Got food|some food/.test(m)) || replies[replies.length - 1] || ''
      { const n = replies.filter((m) => /Going home (to sleep|for the night)/.test(m)).length; if (n > homeSeen) { homeSeen = n; homeUntil = Date.now() + 240000 } }
      { const sm = reply.match(/Smelting (\d+)/); if (sm) smeltUntil = Date.now() + (+sm[1]) * 11000 + 15000 }
      if (TASKS[task].done.test(reply) || /Got food|some food|Done!/.test(reply)) {
        if (queue.length && !/Got \d+ wood|I got \d+ wood/.test(reply)) { const next = queue.shift(); replies.length = 0; log(`  next job: ${next}`); tester.chat(next); continue }
        if (TASKS[task].done.test(reply)) { outcome = 'done'; if (!doneAt) { doneAt = Date.now(); const m = reply.match(/I'm at (-?\d+) (-?\d+) (-?\d+)/); if (m) arrived = { x: +m[1] + 0.5, z: +m[3] + 0.5 } } }
      }
      if (queue.length && /couldn't find any animals|I got some food/.test(reply)) { const next = queue.shift(); replies.length = 0; log(`  next job: ${next}`); tester.chat(next); continue }
      if (TASKS[task].skip && TASKS[task].skip.test(reply)) { outcome = 'skip (nothing there)'; if (!doneAt) doneAt = Date.now() }
      // after the job: keep watching until every surprise has happened, plus 25 s (it must survive them idle too)
      if (doneAt && evDone.size === events.length && Date.now() - doneAt > 25000 && !nightUntil && !thunderUntil) break
      if (/couldn't|I couldn't/.test(reply) && !/couldn't find any animals/.test(reply)) { outcome = 'gave up: ' + reply.replace('<AIBotV2> ', ''); break }
    }
    const secs = Math.round((Date.now() - started) / 1000)
    if ((task === 'goto' || task === 'cross') && outcome === 'done') {
      const at = arrived || last
      const off = Math.hypot(at.x - (target.x + 0.5), at.z - (target.z + 0.5))
      if (off > 4) outcome = `said it arrived but is ${off.toFixed(1)} blocks off`
    }
    // after a wood job it goes back to trees it left half cut: give it up to 3 min, until it stops cutting for 30 s
    if (/wood|house|life/.test(task) && outcome === 'done') {
      const clock = () => new Date().toTimeString().slice(0, 8)
      const lastCut = () => { const ls = fs.readFileSync(BOTLOG, 'utf8').split('\n').filter((l) => l.includes('[debug] cut ')); return ls.length ? ls[ls.length - 1].slice(1, 9) : '' }
      const t0 = Date.now()
      while (Date.now() - t0 < 180000) {
        await sleep(5000)
        const lc = lastCut(); const now = clock()
        const ago = lc ? (Date.parse(`1970-01-01T${now}Z`) - Date.parse(`1970-01-01T${lc}Z`)) / 1000 : 999
        if (ago > 30) break
      }
    }
    // trees it cut: nothing left of them (no stump below, no logs floating above)
    try {
      const V = require('../node_modules/vec3')
      const botLog = fs.readFileSync(BOTLOG, 'utf8').split('\n').filter((l) => l.includes('[debug] cut ') && l.slice(1, 9) >= roundStartClock)
      const cols = new Map()
      for (const l of botLog) { const m2 = l.match(/cut (\w+_log) at (-?\d+) (-?\d+) (-?\d+)/); if (!m2) continue; const k = `${m2[2]} ${m2[4]}`; const c = cols.get(k) || { x: +m2[2], z: +m2[4], lo: +m2[3], hi: +m2[3], name: m2[1] }; c.lo = Math.min(c.lo, +m2[3]); c.hi = Math.max(c.hi, +m2[3]); cols.set(k, c) }
      send(`tp TestPlayer ${last.x.toFixed(1)} ${(last.y + 25).toFixed(1)} ${last.z.toFixed(1)}`); await sleep(1500)
      let left = 0; const where = []
      for (const c of cols.values()) for (let y = c.lo - 3; y <= c.hi + 12; y++) { const b = tester.blockAt(new V(c.x, y, c.z)); if (b && b.name === c.name) { left++; where.push(`${c.x} ${y} ${c.z}`) } }
      if (cols.size) notes.push(left ? `LEFT ${left} logs of trees it cut (${where.slice(0, 3).join(', ')})` : `cut ${cols.size} trunks clean`)
      if (left) treeMess = true
    } catch (e) { notes.push('tree check failed: ' + e.message) }
    if (pit) send(`fill ${pit.x - 1} ${pit.y - 5} ${pit.z - 1} ${pit.x + 1} ${pit.y - 1} ${pit.z + 1} minecraft:dirt replace minecraft:air`)
    send(['time set 1000', 'weather clear', 'kill @e[tag=dyn]', 'effect clear AIBotV2'])
    const ok = outcome === 'done' || outcome.startsWith('skip')
    const clean = ok && deaths === 0 && stuckTimes === 0 && !treeMess
    log(`RESULT round ${r + 1} seed ${seed} ${task}: ${clean ? 'PASS' : 'FAIL'} (${outcome}, ${secs}s, min health ${minH}, deaths ${deaths}, stuck ${stuckTimes}${notes.length ? ', ' + notes.join('; ') : ''})`)
    summary.push({ r: r + 1, seed, task, clean, outcome, deaths, stuckTimes, secs })
  }
  tester.chat('stop')
  const passed = summary.filter((s) => s.clean).length
  log(`SUMMARY ${passed}/${summary.length} clean; deaths ${summary.reduce((n, s) => n + s.deaths, 0)}; stuck ${summary.reduce((n, s) => n + s.stuckTimes, 0)}; ` +
    summary.map((s) => `${s.r}:${s.task}=${s.clean ? 'ok' : 'FAIL'}`).join(' '))
  tester.quit(); await sleep(500); process.exit(0)
}
main().catch((e) => { log('ERROR ' + e.stack); process.exit(1) })
