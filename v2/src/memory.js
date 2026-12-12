// What AIBotV2 remembers between runs (memory.json next to the code; not in git):
//  - deaths: where, how (from the server's death message), what it was doing
//  - danger spots: lava, deep drops, mob spawners, pillager outposts, places it died
//  - trees, grouped into woods by kind of wood
//  - ores it has seen (and which ones it mined out)
// It uses it: paths keep away from danger spots, it goes to woods and ores it knows when none are in
// sight, and a death the same way twice (same cause close by) makes that spot bigger and costlier.
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')

const FILE = path.join(__dirname, '..', 'memory.json')
const ORES = /^(deepslate_)?(coal|iron|copper|gold|redstone|lapis|diamond|emerald)_ore$/
const LOGS = /^(oak|birch|spruce|jungle|acacia|dark_oak|mangrove|cherry|pale_oak)_log$/

function createMemory (bot, log = () => {}) {
  let m = { deaths: [], danger: [], woods: [], ores: [], causes: {} }
  try { m = Object.assign(m, JSON.parse(fs.readFileSync(FILE, 'utf8'))) } catch (e) {}
  const v = (o) => new Vec3(o.x, o.y, o.z)
  const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
  let dirty = false
  let saveTimer = null
  const save = () => {
    dirty = true
    if (saveTimer) return
    saveTimer = setTimeout(() => { saveTimer = null; if (!dirty) return; dirty = false; try { fs.writeFileSync(FILE, JSON.stringify(m)) } catch (e) { log(`Couldn't save my memory: ${e.message}`) } }, 2000)
  }
  const now = () => Date.now()
  const P = (p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })

  // ---- danger spots ----
  function addDanger (p, kind, r = 4) {
    const old = m.danger.find((d) => d.kind === kind && v(d).distanceTo(p) < Math.max(r, d.r))
    if (old) { old.t = now(); old.n = (old.n || 1) + 1; return old }
    const d = Object.assign(P(p), { kind, r, t: now(), n: 1 })
    m.danger.push(d)
    if (m.danger.length > 300) m.danger.splice(0, m.danger.length - 300)
    log(`Remembered a danger spot: ${kind} at ${d.x} ${d.y} ${d.z}`)
    save()
    return d
  }
  const dangerAt = (p, extra = 0) => m.danger.find((d) => Math.abs(d.y - p.y) < d.r + 4 && flat(d, p) <= d.r + extra) || null

  // ---- deaths ----
  // the server says it in chat: "AIBotV2 was slain by Zombie", "... fell from a high place", "... drowned"
  let lastCause = null
  bot.on('messagestr', (msg) => {
    if (!msg.startsWith(bot.username + ' ')) return
    const rest = msg.slice(bot.username.length + 1)
    if (/^(was|fell|drowned|burned|tried|went|hit|suffocated|starved|blew|died|walked|experienced|froze|discovered|was squashed|was pricked|withered|left)/.test(rest)) lastCause = rest
  })
  function cause (text) {
    if (!text) return { cause: 'unknown' }
    let by = (text.match(/by (?:an? )?([A-Za-z ]+?)(?: using| whilst|$)/) || [])[1]
    if (by) by = by.trim().replace(/ /g, '_')
    if (/lava|burn|fire|flames/.test(text)) return { cause: 'lava/fire' }
    if (/drown/.test(text)) return { cause: 'drowned' }
    if (/fell|hit the ground|high place|doomed to fall/.test(text)) return { cause: 'fall', by: by && by.toLowerCase() }
    if (/blew up|blown up/.test(text)) return { cause: 'explosion', by: (by || 'creeper').toLowerCase() }
    if (/suffocat/.test(text)) return { cause: 'suffocated' }
    if (/starved/.test(text)) return { cause: 'starved' }
    if (/slain|shot|killed|pummeled|stung|impaled/.test(text) && by) return { cause: 'mob', by: by.toLowerCase() }
    return { cause: 'other' }
  }
  // called from bot.js on 'death' (the chat line comes just before or just after)
  function noteDeath (p, job) {
    const at = P(p)
    setTimeout(() => {
      const c = cause(lastCause)
      lastCause = null
      const d = Object.assign(at, c, { t: now(), job: job || null, text: undefined })
      m.deaths.push(d)
      if (m.deaths.length > 100) m.deaths.shift()
      const key = c.cause + (c.by ? ':' + c.by : '')
      m.causes[key] = (m.causes[key] || 0) + 1
      // the same death close by before: a bigger danger spot there
      const again = m.deaths.filter((x) => x !== d && x.cause === d.cause && flat(x, d) < 12).length
      if (!/^(other|unknown|starved)$/.test(c.cause)) addDanger(v(d), 'death:' + key, again ? 8 : 5)
      log(`Remembered my death: ${key} at ${d.x} ${d.y} ${d.z}${again ? ` (${again + 1} times here)` : ''}`)
      save()
    }, 1500)
  }
  const deathsBy = (mob) => m.causes['mob:' + mob] || 0

  // ---- looking around (every few seconds, small searches) ----
  function scan () {
    if (!bot.entity) return
    const me = bot.entity.position
    const near = (re, r, count) => bot.findBlocks({ matching: ids(re), maxDistance: r, count })
    // trees: one entry per wood (24 blocks apart), with the kind and how many logs were seen
    try {
      for (const p of near(LOGS, 24, 12)) {
        const b = bot.blockAt(p); if (!b) continue
        const kind = b.name.replace(/_log$/, '')
        const w = m.woods.find((x) => x.kind === kind && flat(x, p) < 24)
        if (w) { w.t = now(); w.seen = Math.max(w.seen || 0, 1) } else { m.woods.push(Object.assign(P(p), { kind, t: now(), seen: 1 })); save() }
      }
      if (m.woods.length > 200) m.woods.splice(0, m.woods.length - 200)
    } catch (e) {}
    // ores it can see (not ones behind rock)
    try {
      for (const p of near(ORES, 16, 16)) {
        const b = bot.blockAt(p); if (!b) continue
        if (m.ores.some((o) => o.x === p.x && o.y === p.y && o.z === p.z)) continue
        if (!seen(b)) continue
        m.ores.push(Object.assign(P(p), { ore: b.name.replace(/^deepslate_/, '').replace(/_ore$/, ''), t: now() }))
        save()
      }
      if (m.ores.length > 400) m.ores.splice(0, m.ores.length - 400)
      // mined out (or gone): marked done
      for (const o of m.ores) { if (o.done || v(o).distanceTo(me) > 12) continue; const b = bot.blockAt(v(o)); if (b && !ORES.test(b.name)) { o.done = true; save() } }
    } catch (e) {}
    // lava pools, spawners
    try {
      for (const p of near(/^lava$/, 12, 4)) addDanger(p, 'lava', 3)
      for (const p of near(/^(spawner|trial_spawner)$/, 24, 2)) addDanger(p, 'spawner', 10)
    } catch (e) {}
    // a pillager outpost: pillagers standing about with no raid
    try {
      const pill = Object.values(bot.entities).filter((e) => e.name === 'pillager' && e.position.distanceTo(me) < 32)
      if (pill.length >= 2) addDanger(pill[0].position, 'outpost', 24)
    } catch (e) {}
  }
  // can it see this ore: open to the air on some side (an ore buried in rock it can't know about)
  function seen (b) {
    for (const [dx, dy, dz] of [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
      const n = bot.blockAt(b.position.offset(dx, dy, dz))
      if (n && (n.boundingBox === 'empty' || /water/.test(n.name))) return lineOfSight(b)
    }
    return false
  }
  // and nothing solid between its eyes and the ore (no seeing through rock)
  function lineOfSight (b) {
    try {
      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
      const mid = b.position.offset(0.5, 0.5, 0.5)
      const hit = bot.world.raycast(eye, mid.minus(eye).normalize(), eye.distanceTo(mid) + 0.5, (x) => x.boundingBox === 'block' || x.position.equals(b.position))
      return !!hit && hit.position.equals(b.position)
    } catch (e) { return false }
  }
  const idCache = new Map()
  function ids (re) { // block ids by name (much faster for findBlocks than a test on each block)
    const k = re.source
    if (!idCache.has(k)) idCache.set(k, bot.registry.blocksArray.filter((b) => re.test(b.name)).map((b) => b.id))
    return idCache.get(k)
  }
  let scanTimer = null
  function start () { if (!scanTimer) scanTimer = setInterval(scan, 5000) }

  // ---- using it ----
  // nearest known wood (of a kind if given) within range, not at a danger spot
  function woodNear (range = 200, kind = null) {
    const me = bot.entity.position
    return m.woods.filter((w) => (!kind || w.kind === kind) && !w.gone && flat(w, me) <= range && flat(w, me) > 24 && !dangerAt(v(w)))
      .sort((a, b) => flat(a, me) - flat(b, me))[0] || null
  }
  function woodGone (w) { w.gone = true; save() }
  function oreNear (oreName, range = 96) {
    const me = bot.entity.position
    return m.ores.filter((o) => o.ore === oreName && !o.done && v(o).distanceTo(me) <= range && !dangerAt(v(o)))
      .sort((a, b) => v(a).distanceTo(me) - v(b).distanceTo(me))[0] || null
  }
  function oreDone (p) { const o = m.ores.find((x) => x.x === p.x && x.y === p.y && x.z === p.z); if (o) { o.done = true; save() } }
  // for the path-finder: an extra cost for each block step inside a danger spot
  function stepCost (block) {
    if (!m.danger.length || !block || !block.position) return 0
    return dangerAt(block.position) ? 40 : 0
  }
  function noteFall (p, blocks) { if (blocks >= 6) addDanger(p, 'drop', 4) }

  function summary () {
    const by = {}
    for (const d of m.deaths) { const k = d.cause + (d.by ? ` (${d.by})` : ''); by[k] = (by[k] || 0) + 1 }
    const woodKinds = {}
    for (const w of m.woods.filter((x) => !x.gone)) woodKinds[w.kind] = (woodKinds[w.kind] || 0) + 1
    const oreKinds = {}
    for (const o of m.ores.filter((x) => !x.done)) oreKinds[o.ore] = (oreKinds[o.ore] || 0) + 1
    const dangerKinds = {}
    for (const d of m.danger) { const k = d.kind.replace(/^death:.*/, 'where I died'); dangerKinds[k] = (dangerKinds[k] || 0) + 1 }
    return { deaths: m.deaths.length, deathsBy: by, danger: m.danger.length, dangerKinds, woods: m.woods.filter((x) => !x.gone).length, woodKinds, ores: m.ores.filter((x) => !x.done).length, oreKinds,
      lastDeath: m.deaths[m.deaths.length - 1] || null }
  }
  function sayLine () {
    const s = summary()
    const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(', ')
    return [`Deaths: ${s.deaths}${s.deaths ? ` (${list(s.deathsBy)})` : ''}.`,
      `Danger spots: ${s.danger}${s.danger ? ` (${list(s.dangerKinds)})` : ''}.`,
      `Woods: ${s.woods}${s.woods ? ` (${list(s.woodKinds)})` : ''}.`,
      `Ores: ${s.ores}${s.ores ? ` (${list(s.oreKinds)})` : ''}.`]
  }
  function forget () { m = { deaths: [], danger: [], woods: [], ores: [], causes: {} }; save() }
  // (for the dashboard: the spots themselves)
  const spots = () => ({ danger: m.danger.slice(-60), woods: m.woods.filter((w) => !w.gone).slice(-60), ores: m.ores.filter((o) => !o.done).slice(-80), deaths: m.deaths.slice(-20) })

  const deathsSince = (t) => m.deaths.filter((d) => (d.t || 0) >= t).length
  return { deathsSince, start, scan, noteDeath, noteFall, addDanger, dangerAt, deathsBy, woodNear, woodGone, oreNear, oreDone, stepCost, summary, sayLine, forget, spots, get data () { return m } }
}

module.exports = { createMemory }
