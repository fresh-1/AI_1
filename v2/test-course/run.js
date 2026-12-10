// Runs AIBotV2 through the test course. Usage: node run.js [build] [test names...]
const fs = require('fs')
const mineflayer = require('../node_modules/mineflayer')
const { lane, laneCommands, allCommands } = require('./course')
const CONSOLE = 'E:/Minecraft_Server_261/console_input.txt'
const SERVERLOG = 'E:/Minecraft_Server_261/logs/latest.log'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (t) => { const s = `[${new Date().toLocaleTimeString()}] ${t}`; console.log(s); fs.appendFileSync(__dirname + '/results.log', s + '\n') }

function send (cmds) {
  const fd = fs.openSync(CONSOLE, 'a')
  fs.writeSync(fd, cmds.join('\n') + '\n')
  fs.closeSync(fd)
}
let logPos = fs.statSync(SERVERLOG).size
function newServerLines () {
  const size = fs.statSync(SERVERLOG).size
  if (size < logPos) logPos = 0
  const fd = fs.openSync(SERVERLOG, 'r')
  const buf = Buffer.alloc(size - logPos)
  fs.readSync(fd, buf, 0, buf.length, logPos)
  fs.closeSync(fd)
  logPos = size
  return buf.toString('utf8').split('\n').filter(Boolean)
}
async function query (cmds, wait = 600) {
  newServerLines()
  send(cmds)
  await sleep(wait)
  return newServerLines()
}
async function health () {
  const lines = await query(['data get entity AIBotV2 Health'], 400)
  const m = lines.map((l) => l.match(/AIBotV2 has the following entity data: ([\d.]+)f/)).find(Boolean)
  return m ? Number(m[1]) : null
}
async function blocksAre (list, name) { // list of [x,y,z]; how many are `name`
  const lines = await query(list.map(([x, y, z]) => `execute if block ${x} ${y} ${z} minecraft:${name}`), 800)
  return lines.filter((l) => l.includes('Test passed')).length
}

const L = (n) => lane({ pits: 0, pockets: 1, pillar: 2, cliff: 3, gap: 4, river: 5, jump: 6, trap: 7, lava: 8, ravine: 9, wall: 10, cave: 11, trees: 13, crafting: 14 }[n])
// Each test: lane, where the bot starts, where the tester stands, what to say, how to judge.
const TESTS = {
  pit: { lane: 'pits', bot: [76, 62, L('pits').zc], say: `goto 82 71 ${L('pits').zc}`, goal: [82, 71, L('pits').zc] },
  pocket_stone: { lane: 'pockets', bot: [76, 60, L('pockets').zc], say: `goto 79 71 ${L('pockets').zc}`, goal: [79, 71, L('pockets').zc] },
  pocket_gravel: { lane: 'pockets', bot: [86, 60, L('pockets').zc], say: `goto 89 71 ${L('pockets').zc}`, goal: [89, 71, L('pockets').zc] },
  pocket_water: { lane: 'pockets', bot: [96, 60, L('pockets').zc], say: `goto 99 71 ${L('pockets').zc}`, goal: [99, 71, L('pockets').zc] },
  pillar: { lane: 'pillar', bot: [80, 71, L('pillar').zc], tester: [90.5, 77, L('pillar').zc + 0.5], say: 'come', goal: 'tester', check: 'pillar' },
  cliff_down: { lane: 'cliff', bot: [96, 78, L('cliff').zc], say: `goto 82 71 ${L('cliff').zc}`, goal: [82, 71, L('cliff').zc] },
  cliff_up: { lane: 'cliff', bot: [82, 71, L('cliff').zc], say: `goto 96 78 ${L('cliff').zc}`, goal: [96, 78, L('cliff').zc] },
  gap: { lane: 'gap', bot: [80, 71, L('gap').zc], say: `goto 100 71 ${L('gap').zc}`, goal: [100, 71, L('gap').zc] },
  river: { lane: 'river', bot: [80, 71, L('river').zc], say: `goto 100 71 ${L('river').zc}`, goal: [100, 71, L('river').zc], check: 'dry', area: [88, 93] },
  jump: { lane: 'jump', bot: [82, 91, L('jump').zc], say: `goto 100 71 ${L('jump').zc}`, goal: [100, 71, L('jump').zc], check: 'jumped' },
  trap: { lane: 'trap', bot: [82, 91, L('trap').zc], say: `goto 100 71 ${L('trap').zc}`, goal: [100, 71, L('trap').zc], check: 'nofall' },
  lava: { lane: 'lava', bot: [80, 71, L('lava').zc], say: `goto 100 71 ${L('lava').zc}`, goal: [100, 71, L('lava').zc], check: 'awayFrom', zEdge: L('lava').z0 + 1, xr: [88, 91] },
  ravine: { lane: 'ravine', bot: [80, 71, L('ravine').zc + 1], say: `goto 100 71 ${L('ravine').zc + 1}`, goal: [100, 71, L('ravine').zc + 1], check: 'awayFrom', zEdge: L('ravine').z0 + 1, xr: [85, 95] },
  wall: { lane: 'wall', bot: [80, 71, L('wall').zc], say: `goto 100 71 ${L('wall').zc}`, goal: [100, 71, L('wall').zc], check: 'inLaneNoHole' },
  wall2: { lane: 'wall', bot: [86, 71, L('wall').z0], say: `goto 100 71 ${L('wall').z1}`, goal: [100, 71, L('wall').z1], check: 'inLaneNoHole' },
  tools: { lane: 'crafting', bot: [74, 71, L('crafting').zc], say: 'make tools', goal: null, check: 'tools', empty: true, time: 300000 },
  wood_all: { lane: 'trees', bot: [98, 71, L('trees').z0], say: 'get wood 60', goal: null, check: 'wood', all: true, xs: [94, 103] },
  wood_tall: { lane: 'trees', bot: [101, 71, L('trees').z0], say: 'get wood 60', goal: null, check: 'wood', all: true, xs: [99, 103] },
  wood: { lane: 'trees', bot: [74, 71, L('trees').zc], say: 'get wood 10', goal: null, check: 'wood' },
  cave: { lane: 'cave', bot: [80, 71, L('cave').z0 + 3], say: `goto 100 71 ${L('cave').z0 + 3}`, goal: [100, 71, L('cave').z0 + 3], check: 'noCave', zr: [L('cave').z0 + 2, L('cave').z0 + 4], xr: [86, 94] }
}

async function main () {
  const args = process.argv.slice(2)
  if (args[0] === 'build') {
    const cmds = allCommands()
    for (let i = 0; i < cmds.length; i += 20) { send(cmds.slice(i, i + 20)); await sleep(1500) }
    log(`Built the course (${cmds.length} commands)`)
    args.shift()
    if (!args.length) return
  }
  const names = args.length ? args : Object.keys(TESTS)
  const tester = mineflayer.createBot({ host: 'localhost', port: 25566, username: 'TestPlayer', version: '26.1', auth: 'offline' })
  await new Promise((resolve) => tester.once('spawn', resolve))
  let lastReply = null
  tester.on('messagestr', (m) => { if (m.startsWith('<AIBotV2>')) { lastReply = m; log('  ' + m) } })
  send(['gamemode creative TestPlayer'])
  const results = []
  for (const name of names) {
    const t = TESTS[name]
    log(`=== ${name} ===`)
    tester.chat('stop')
    await sleep(800)
    const cmds = laneCommands(t.lane)
    send(cmds); await sleep(1500)
    const l = L(t.lane)
    const tp = t.tester || [t.bot[0] + 4, 79, l.z0 - 1 + 0.5] // stand on the lane wall
    send([`tp TestPlayer ${tp[0]} ${tp[1]} ${tp[2]}`, `tp AIBotV2 ${t.bot[0] + 0.5} ${t.bot[1]} ${t.bot[2] + 0.5}`,
      'effect give AIBotV2 minecraft:instant_health 1 10 true', 'effect give AIBotV2 minecraft:saturation 1 10 true',
      'clear AIBotV2', ...(t.empty ? [] : ['give AIBotV2 minecraft:stone_pickaxe', 'give AIBotV2 minecraft:oak_planks 64', 'give AIBotV2 minecraft:dirt 64'])])
    await sleep(3500)
    const Vec3w = require('../node_modules/vec3')
    const countLogs = (x0, x1) => { let n = 0; for (let x = x0; x <= x1; x++) for (let y = 71; y <= 90; y++) for (let z = l.z0; z <= l.z1; z++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /_log$/.test(b.name)) n++ } return n }
    const treeLogsBefore = t.check === 'wood' ? countLogs(71, 103) : 0
    lastReply = null
    const started = Date.now()
    tester.chat(t.say)
    const trace = []
    let minHealth = 20
    let n = 0
    while (Date.now() - started < (t.time || (t.all ? 240000 : 150000))) {
      await sleep(500)
      const e = tester.players.AIBotV2 && tester.players.AIBotV2.entity
      if (e) trace.push(e.position.clone())
      if (++n % 3 === 0) { const h = await health(); if (h !== null) minHealth = Math.min(minHealth, h) }
      if (lastReply && /I'm at|I'm here|couldn't|Got \d|I got|No trees|Done!/.test(lastReply)) break
      if (t.all && n % 6 === 0 && countLogs(t.xs[0], t.xs[1]) === 0) { await sleep(3000); break }
    }
    const secs = Math.round((Date.now() - started) / 1000)
    const end = trace[trace.length - 1]
    const goal = t.goal === null ? null : t.goal === 'tester' ? tester.entity.position : { x: t.goal[0] + 0.5, y: t.goal[1], z: t.goal[2] + 0.5 }
    const dist = !goal ? 0 : end ? Math.hypot(end.x - goal.x, end.z - goal.z) : 99
    const dy = !goal ? 0 : end ? Math.abs(end.y - goal.y) : 99
    let pass = (!!lastReply || t.all) && !/couldn't/.test(lastReply) && dist <= 3.5 && dy <= 2.5 && minHealth >= 10
    const notes = [`${secs}s`, `ended ${end ? `${end.x.toFixed(0)} ${end.y.toFixed(0)} ${end.z.toFixed(0)}` : '?'}`, `min health ${minHealth}`]
    if (t.check === 'pillar') {
      const Vec3 = require('../node_modules/vec3')
      const intact = [71, 72, 73, 74, 75, 76].filter((y) => (tester.blockAt(new Vec3(90, y, l.zc)) || {}).name === 'stone').length
      notes.push(`pillar blocks left ${intact}/6`)
      if (intact < 6) pass = false
    }
    if (t.check === 'dry') {
      const wet = trace.some((p) => p.x >= t.area[0] && p.x <= t.area[1] + 1 && p.y < 70.9)
      notes.push(wet ? 'swam (did not bridge)' : 'bridged (stayed dry)')
      if (wet) pass = false
    }
    if (t.check === 'jumped') {
      const jumped = trace.some((p) => p.y < 71 && p.x >= 85 && p.x <= 89)
      notes.push(jumped ? 'jumped into the water' : 'did not jump')
    }
    if (t.check === 'nofall') {
      notes.push(minHealth >= 20 ? 'no fall damage' : 'took damage')
      if (minHealth < 20) pass = false
    }
    if (t.check === 'awayFrom') {
      const near = trace.filter((p) => p.x >= t.xr[0] - 1 && p.x <= t.xr[1] + 2).map((p) => p.z - (t.zEdge + 1))
      const closest = near.length ? Math.min(...near) : null
      notes.push(`closest to the edge: ${closest === null ? '?' : closest.toFixed(1)} blocks`)
      if (closest !== null && closest < 1) pass = false
    }
    if (t.check === 'tools') {
      // the server's own record of its inventory (not what the bot thinks it has)
      const inv = (await query(['data get entity AIBotV2 Inventory'], 1500)).filter((x) => x.includes('AIBotV2 has the following')).join(' ')
      const has = (item) => inv.includes(`minecraft:${item}"`)
      const sp = has('stone_pickaxe'); const sa = has('stone_axe'); const ct = has('crafting_table')
      const Vt = require('../node_modules/vec3')
      let tablesLeft = 0; let holes = 0
      for (let x = 70; x <= 110; x++) for (let z = l.z0; z <= l.z1; z++) {
        if ((tester.blockAt(new Vt(x, 70, z)) || {}).name === 'air') holes++
        for (let y = 71; y <= 80; y++) if ((tester.blockAt(new Vt(x, y, z)) || {}).name === 'crafting_table') tablesLeft++
      }
      notes.push(`stone pickaxe ${sp ? 'yes' : 'NO'}`, `stone axe ${sa ? 'yes' : 'NO'}`, `carries table ${ct ? 'yes' : 'NO'}`, `tables left on the ground ${tablesLeft}`, `floor holes ${holes}`, `reply: ${lastReply}`)
      if (!sp || !sa || !ct || tablesLeft || holes || !/Done!/.test(lastReply || '')) pass = false
    }
    if (t.check === 'wood') {
      const cut = treeLogsBefore - countLogs(71, 103)
      const house = countLogs(105, 105)
      notes.push(`trees had ${treeLogsBefore} logs, cut ${cut}`, `house logs left ${house}/12`, `reply: ${lastReply}`)
      const left = t.xs ? countLogs(t.xs[0], t.xs[1]) : countLogs(71, 103)
      let holes = 0
      for (let x = 70; x <= 110; x++) for (let z = l.z0; z <= l.z1; z++) { const b = tester.blockAt(new Vec3w(x, 70, z)); if (b && b.name === 'air') holes++ }
      notes.push(holes ? `dug ${holes} hole(s) in the floor` : 'no holes in the floor')
      if (holes) pass = false
      notes.push(`tree logs left ${left}`)
      if (t.all ? (left > 0 || house < 12) : (!/Got \d/.test(lastReply || '') || cut < 10 || house < 12)) pass = false
    }
    if (t.check === 'inLane' || t.check === 'inLaneNoHole') {
      if (t.check === 'inLaneNoHole') {
        const holes = []
        for (let x = 71; x <= 109; x++) for (let z = l.z0; z <= l.z1; z++) { const b = tester.blockAt(new (require('../node_modules/vec3'))(x, 70, z)); if (b && b.name === 'air') holes.push(`${x} ${z}`) }
        notes.push(holes.length ? `dug ${holes.length} hole(s) in the floor` : 'no holes in the floor')
        if (holes.length) pass = false
      }
      const out = trace.some((p) => p.z < l.z0 || p.z > l.z1 + 1)
      notes.push(out ? 'LEFT its lane (dug sideways)' : 'stayed in its lane')
      if (out) pass = false
    }
    if (t.check === 'noCave') {
      const inside = trace.some((p) => p.x >= t.xr[0] && p.x <= t.xr[1] && p.z >= t.zr[0] && p.z <= t.zr[1] + 1)
      notes.push(inside ? 'went through the cave' : 'stayed out of the cave')
      if (inside) pass = false
    }
    const placed = tester.findBlocks({ matching: (b) => b.name === 'dirt' || b.name === 'oak_planks', maxDistance: 40, count: 500 })
      .filter((p) => p.z >= l.z0 && p.z <= l.z1 && p.x >= 70 && p.x <= 110 && p.y >= 50).length
    if (placed) notes.push(`blocks placed ${placed}`)
    log(`RESULT ${name}: ${pass ? 'PASS' : 'FAIL'} (${notes.join(', ')})`)
    results.push({ name, pass, notes })
  }
  tester.chat('stop')
  log('SUMMARY ' + results.map((r) => `${r.name}=${r.pass ? 'PASS' : 'FAIL'}`).join(' '))
  tester.quit()
  await sleep(500)
  process.exit(0)
}
main().catch((e) => { log('ERROR ' + e.stack); process.exit(1) })
