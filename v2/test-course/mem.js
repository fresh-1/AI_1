// Phase 2 tests: memory (deaths, danger spots, woods, ores; kept across restarts) and try-and-compare tuning.
// Usage: node mem.js [test names...]   (in the field area of the course; the bot must be running)
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')
const mineflayer = require('../node_modules/mineflayer')
const Vec3 = require('../node_modules/vec3')
const CONSOLE = 'E:/Minecraft_Server_261/console_input.txt'
const BOTLOG = process.env.BOTLOG || ''
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (t) => { const s = `[${new Date().toLocaleTimeString()}] ${t}`; console.log(s); fs.appendFileSync(__dirname + '/results.log', s + '\n') }
const send = (cmds) => { const fd = fs.openSync(CONSOLE, 'a'); fs.writeSync(fd, cmds.join('\n') + '\n'); fs.closeSync(fd) }
const CLEAR = ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt', 'fill 113 70 18 147 70 52 minecraft:grass_block',
  'kill @e[type=!minecraft:player,x=110,y=60,z=15,dx=40,dy=50,dz=40]', 'time set 1000', 'weather clear']
const LEARNED = path.join(__dirname, '..', 'learned.json')
const MEMFILE = path.join(__dirname, '..', 'memory.json')

let tester; let replies = []
const said = (re) => replies.find((m) => re.test(m))
async function waitReply (re, ms = 15000) { const t = Date.now(); while (Date.now() - t < ms) { const m = said(re); if (m) return m; await sleep(300) } return null }
async function ask (text, re, ms) { replies = []; tester.chat(text); return waitReply(re, ms) }
const botEnt = () => tester.players.AIBotV2 && tester.players.AIBotV2.entity
async function setup (x = 120, z = 22, extra = []) {
  tester.chat('stop'); await sleep(600)
  send(['tp TestPlayer 130 100 35']); await sleep(2500)
  send([...CLEAR, 'spawnpoint AIBotV2 120 71 20', `tp AIBotV2 ${x + 0.5} 71 ${z + 0.5}`, 'clear AIBotV2', 'effect give AIBotV2 minecraft:instant_health 1 10 true', 'effect give AIBotV2 minecraft:saturation 1 10 true', ...extra])
  await sleep(2500)
}
async function restartBot () {
  execSync(`powershell -c "Get-CimInstance Win32_Process | ? { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'src.bot\\.js' } | % { Stop-Process -Id $_.ProcessId -Force }"`)
  await sleep(4000)
  for (let i = 0; i < 60 && !botEnt(); i++) await sleep(500)
  await sleep(6000)
  return !!botEnt()
}

const TESTS = {
  // dies in lava: remembered (cause, a danger spot), still remembered after the bot restarts
  mem_death: async (notes) => {
    await setup(120, 22)
    if (!await ask('memory forget', /I forgot/)) notes.push('no reply to forget')
    send(['tp AIBotV2 130.5 71 35.5']); await sleep(1500)
    send(['damage AIBotV2 1000 minecraft:lava']); await sleep(6000)
    const a = await ask('memory', /Danger spots/)
    const d = said(/^<AIBotV2> Deaths/)
    notes.push(`said: ${d} ${a}`)
    if (!/Deaths: 1 \(1 lava\/fire\)/.test(d || '') || !/where I died/.test(a || '')) return false
    if (!await restartBot()) { notes.push('bot did not come back'); return false }
    await ask('memory', /Danger spots/)
    const d2 = said(/^<AIBotV2> Deaths/)
    notes.push(`after restart: ${d2}`)
    return /Deaths: 1 \(1 lava\/fire\)/.test(d2 || '')
  },
  // walks across the field: keeps away from where it died (130 35, from mem_death)
  mem_avoid: async (notes) => {
    await setup(118, 35, ['give AIBotV2 minecraft:stone_pickaxe'])
    replies = []
    tester.chat('goto 142 71 35')
    let minD = 99; const t = Date.now(); let at = null
    while (Date.now() - t < 60000) {
      await sleep(300)
      const e = botEnt(); if (e) { minD = Math.min(minD, Math.hypot(e.position.x - 130.5, e.position.z - 35.5)); at = e.position }
      if (said(/I'm at|couldn't/)) break
    }
    notes.push(`closest to the death spot ${minD.toFixed(1)}, ended ${at ? `${Math.floor(at.x)} ${Math.floor(at.z)}` : '?'}, reply ${replies[replies.length - 1]}`)
    return minD > 4 && !!said(/I'm at/)
  },
  // sees iron ore and a birch tree: both remembered
  mem_see: async (notes) => {
    await setup(120, 22, ['fill 126 70 24 127 70 24 minecraft:iron_ore', 'place feature minecraft:birch 124 71 30'])
    await sleep(12000)
    const w = await ask('memory', /Ores:/)
    const all = replies.join(' | ')
    notes.push(`said: ${all}`)
    return /Woods: [1-9][^.]*birch/.test(all) && /Ores: [1-9][^.]*iron/.test(all) && !!w
  },
  // no tree in its search range (32 while tuning): goes to the birch wood it remembers and gets logs
  mem_wood: async (notes) => {
    // (no tree within 40 blocks of 146 51 outside the field; the birch wood 38 blocks away)
    await setup(146, 51, ['place feature minecraft:birch 120 71 22', 'place feature minecraft:birch 123 71 22', 'give AIBotV2 minecraft:stone_axe'])
    await ask('memory forget', /I forgot/)
    await ask('tuning reset', /Tuning reset/)
    // it sees them once (taken there), then back
    send(['tp AIBotV2 125.5 71 28.5']); await sleep(8000)
    send(['tp AIBotV2 146.5 71 51.5']); await sleep(2000)
    replies = []
    tester.chat('get wood 4')
    const r = await waitReply(/Got \d|couldn't|No trees/, 150000)
    notes.push(`said: ${replies.join(' | ')}`)
    return !!said(/wood I remember/) && /Got \d/.test(r || '')
  },
  // killed twice by zombies: with some damage it runs from the next zombie instead of fighting it
  mem_fear: async (notes) => {
    await setup(120, 22)
    await ask('memory forget', /I forgot/)
    for (let k = 0; k < 2; k++) {
      send(['summon minecraft:zombie 120 71 26 {NoAI:1b,PersistenceRequired:1b,Silent:1b}', 'tp AIBotV2 120.5 71 22.5']); await sleep(1500)
      send(['damage AIBotV2 1000 minecraft:mob_attack by @e[type=minecraft:zombie,limit=1,sort=nearest]']); await sleep(5000)
      send(['kill @e[type=minecraft:zombie]']); await sleep(1500)
    }
    const all = (await ask('memory', /Danger spots/)) && replies.join(' | ')
    notes.push(`memory: ${all}`)
    const start = BOTLOG ? fs.statSync(BOTLOG).size : 0
    send(['tp AIBotV2 125.5 71 40.5', 'give AIBotV2 minecraft:stone_sword', 'effect give AIBotV2 minecraft:instant_damage 1 0 true']); await sleep(2000)
    send(['summon minecraft:zombie 125 71 34 {PersistenceRequired:1b}'])
    await sleep(15000)
    let text = ''
    if (BOTLOG) { const fd = fs.openSync(BOTLOG, 'r'); const size = fs.statSync(BOTLOG).size; const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd); text = buf.toString() }
    send(['kill @e[type=minecraft:zombie]'])
    const ran = /killed me 2 times: not fighting it hurt/.test(text)
    notes.push(ran ? 'it ran (killed me 2 times)' : `no run line; log: ${text.split('\n').filter((l) => /zombie|Running|Killed/i.test(l)).slice(0, 4).join(' / ')}`)
    return /Deaths: 2 \(2 mob \(zombie\)\)/.test(all || '') && ran
  },
  // the house door at night: left open at dusk, it closes it going in; opened while it sleeps, it gets up
  // and closes it again
  door_night: async (notes) => {
    await setup(126, 36, ['give AIBotV2 minecraft:oak_log 40', 'give AIBotV2 minecraft:stone_axe', 'give AIBotV2 minecraft:white_bed'])
    tester.chat('_nohouse'); await sleep(800)
    if (!await ask('build house', /Done! My house|couldn't/, 400000)) { notes.push('no house'); return false }
    if (!await ask('bed', /Done! My bed|couldn't/, 200000)) { notes.push('no bed'); return false }
    let door = null
    for (let x = 113; x <= 147 && !door; x++) for (let z = 18; z <= 52 && !door; z++) { const b = tester.blockAt(new Vec3(x, 71, z)); if (b && /_door$/.test(b.name)) door = b }
    if (!door) { notes.push('no door found'); return false }
    const isOpen = () => { const b = tester.blockAt(door.position); const o = b && b.getProperties().open; return o === true || o === 'true' }
    const openIt = () => {
      const pr = tester.blockAt(door.position).getProperties()
      const st = (half) => Object.entries({ ...pr, open: true, half }).map(([k, v]) => `${k}=${v}`).join(',')
      send([`setblock ${door.position.x} 72 ${door.position.z} minecraft:${door.name}[${st('upper')}]`, `setblock ${door.position.x} 71 ${door.position.z} minecraft:${door.name}[${st('lower')}]`])
    }
    // the bot outside, the door left open, then dusk
    send(['tp AIBotV2 126.5 71 40.5']); await sleep(1500)
    openIt(); await sleep(1500)
    notes.push(`door open before dusk: ${isOpen()}`)
    send(['time set 12000'])
    const asleep = () => { const e = botEnt(); return e && e.metadata && e.metadata[6] === 2 }
    let t = Date.now()
    while (Date.now() - t < 90000 && !(asleep() && !isOpen())) await sleep(500)
    const first = asleep() && !isOpen()
    notes.push(`dusk: asleep ${asleep()}, door closed ${!isOpen()} (${Math.round((Date.now() - t) / 1000)}s)`)
    // opened while it sleeps
    openIt(); await sleep(800)
    t = Date.now()
    while (Date.now() - t < 20000 && isOpen()) await sleep(300)
    const second = !isOpen()
    notes.push(`opened at night: closed again ${second} (${Math.round((Date.now() - t) / 1000)}s)`)
    await sleep(6000)
    notes.push(`back in bed ${asleep()}`)
    send(['time set 1000'])
    return first && second
  },
  // try and compare: a fight and a wood job each end in a scored round, logged, kept in learned.json
  tune_rounds: async (notes) => {
    await setup(120, 22, ['give AIBotV2 minecraft:stone_sword', 'give AIBotV2 minecraft:stone_axe'])
    await ask('memory forget', /I forgot/)
    await ask('tuning reset', /Tuning reset/)
    send(['summon minecraft:zombie 120 71 30 {PersistenceRequired:1b}'])
    await sleep(20000)
    send(['place feature minecraft:oak 126 71 26', 'place feature minecraft:oak 132 71 30'])
    await sleep(1500)
    replies = []
    tester.chat('get wood 6')
    await waitReply(/Got \d|couldn't|No trees/, 120000)
    await ask('tuning', /homeTime/)
    const lines = replies.filter((m) => /fightHealth|woodRange|fleeDistance|homeTime/.test(m))
    notes.push(`said: ${lines.join(' | ')}`)
    let rounds = []
    try { rounds = JSON.parse(fs.readFileSync(LEARNED, 'utf8')).rounds || [] } catch (e) {}
    notes.push(`learned.json rounds: ${rounds.map((r) => `${r.name}=${r.choice}:${r.score}`).join(', ')}`)
    return rounds.some((r) => r.name === 'woodRange') && rounds.some((r) => r.name === 'fightHealth' || r.name === 'fleeDistance') && lines.some((l) => /x1/.test(l))
  }
}

async function main () {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(TESTS)
  tester = mineflayer.createBot({ host: 'localhost', port: 25566, username: 'TestPlayer', version: '26.1', auth: 'offline' })
  await new Promise((resolve) => tester.once('spawn', resolve))
  tester.on('messagestr', (m) => { if (m.startsWith('<AIBotV2>')) { replies.push(m); log('  ' + m) } })
  send(['gamemode creative TestPlayer'])
  const results = []
  for (const name of names) {
    log(`=== ${name} ===`)
    const notes = []; const t = Date.now()
    let pass = false
    try { pass = await TESTS[name](notes) } catch (e) { notes.push('error ' + e.message) }
    log(`RESULT ${name}: ${pass ? 'PASS' : 'FAIL'} (${Math.round((Date.now() - t) / 1000)}s, ${notes.join('; ')})`)
    results.push(`${name}: ${pass ? 'PASS' : 'FAIL'}`)
  }
  log('SUMMARY ' + results.join(', '))
  tester.quit(); process.exit(0)
}
main()
