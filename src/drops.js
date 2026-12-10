// Deep drops round its home (ravines, sinkholes, cave mouths), found by looking at the ground, before it falls
// into one. The ravine next to the house in the new world killed it 11 times: falling in while mining, then
// stuck on its floor. learn.js only knew a drop after dying there twice.
//
// Every few minutes it measures the ground height of every column within RADIUS blocks of home (a few hundred
// columns at a time, so the bot doesn't freeze). A column is a "pit" when its ground is 7+ blocks below the
// ground within 4 blocks on both sides of it (not just the foot of a cliff); the columns beside a pit that stand 5+ blocks above it are its "rim".
// Paths avoid the rim (and the pit floor), it doesn't mine there, and it never shelters on a pit floor.
const Vec3 = require('vec3')

const RADIUS = 40
const RESCAN_MS = 5 * 60000
const PER_SLICE = 300 // columns measured per slice
const DEEP = 7 // a pit is this much below the ground on both sides of it
const RIM_HIGH = 5 // a rim column stands this much above the pit next to it

function createDrops (bot, { home }) {
  let ground = new Map() // "x,z" -> ground y (or null: not loaded)
  let rim = new Map() // "x,z" -> rim ground y
  let pit = new Map() // "x,z" -> pit floor y
  let centre = null
  let lastScan = 0
  let scanning = false
  const key = (x, z) => `${x},${z}`

  // Ground height: the highest block you could stand on (trees don't count, water does).
  function groundAt (x, z, fromY, toY) {
    for (let y = fromY; y >= toY; y--) {
      const b = bot.blockAt(new Vec3(x, y, z))
      if (!b) return null
      if (/_log$|_leaves$|_wood$|vine|mushroom_block/.test(b.name)) continue
      if (b.boundingBox === 'block' || b.name.includes('water') || b.name.includes('lava')) return y
    }
    return toY
  }

  async function scan () {
    if (scanning || !bot.entity) return
    scanning = true
    try {
      const c = (home() || bot.entity.position).floored()
      const g = new Map()
      const top = Math.min(c.y + 40, 300)
      const bottom = Math.max(c.y - 50, -60)
      let n = 0
      for (let dx = -RADIUS - 3; dx <= RADIUS + 3; dx++) {
        for (let dz = -RADIUS - 3; dz <= RADIUS + 3; dz++) {
          g.set(key(c.x + dx, c.z + dz), groundAt(c.x + dx, c.z + dz, top, bottom))
          if (++n % PER_SLICE === 0) await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      const newPit = new Map()
      for (let dx = -RADIUS; dx <= RADIUS; dx++) {
        for (let dz = -RADIUS; dz <= RADIUS; dz++) {
          const x = c.x + dx
          const z = c.z + dz
          const y = g.get(key(x, z))
          if (y === null || y === undefined) continue
          // High ground on both sides (east and west, north and south, or across a diagonal) within 4
          // blocks: a ravine or a hole. The foot of a cliff or a hillside has it on one side only.
          const highOn = (sx, sz) => {
            for (let d = 1; d <= 4; d++) {
              const h = g.get(key(x + sx * d, z + sz * d))
              if (h !== null && h !== undefined && h - y >= DEEP) return true
            }
            return false
          }
          const sides = [[1, 0], [0, 1], [1, 1], [1, -1]]
          if (sides.some(([sx, sz]) => highOn(sx, sz) && highOn(-sx, -sz))) newPit.set(key(x, z), y)
        }
      }
      const newRim = new Map()
      for (const [k, py] of newPit) {
        const [x, z] = k.split(',').map(Number)
        for (let ax = -2; ax <= 2; ax++) {
          for (let az = -2; az <= 2; az++) {
            const kk = key(x + ax, z + az)
            const h = g.get(kk)
            if (h === null || h === undefined || newPit.has(kk)) continue
            if (h - py >= RIM_HIGH && (!newRim.has(kk) || newRim.get(kk) < h)) newRim.set(kk, h)
          }
        }
      }
      ground = g
      pit = newPit
      rim = newRim
      const first = !centre
      centre = c
      lastScan = Date.now()
      if (first || pit.size) console.log(`[bot] Looked at the ground round home: ${pit.size} columns of deep drop, ${rim.size} rim blocks to keep off`)
      if (process.env.BOT_DEBUG) {
        // The drops it found, biggest first (joined-up pit columns), to check against the world.
        const seen = new Set()
        const groups = []
        for (const k of pit.keys()) {
          if (seen.has(k)) continue
          const todo = [k]
          const g2 = { n: 0, x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity, y: Infinity }
          seen.add(k)
          while (todo.length) {
            const [x, z] = todo.pop().split(',').map(Number)
            g2.n++; g2.x0 = Math.min(g2.x0, x); g2.x1 = Math.max(g2.x1, x); g2.z0 = Math.min(g2.z0, z); g2.z1 = Math.max(g2.z1, z); g2.y = Math.min(g2.y, pit.get(key(x, z)))
            for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
              const kk = key(x + ax, z + az)
              if (pit.has(kk) && !seen.has(kk)) { seen.add(kk); todo.push(kk) }
            }
          }
          groups.push(g2)
        }
        groups.sort((a, b) => b.n - a.n)
        for (const g2 of groups.slice(0, 6)) console.log(`[debug] drop: ${g2.n} columns, x ${g2.x0}..${g2.x1} z ${g2.z0}..${g2.z1}, floor y ${g2.y}`)
      }
    } finally {
      scanning = false
    }
  }

  const timer = setInterval(() => {
    const h = home()
    const moved = h && centre && h.distanceTo(centre) > 8
    if (!scanning && (Date.now() - lastScan > RESCAN_MS || moved)) scan().catch(() => {})
  }, 10000)
  timer.unref()
  setTimeout(() => scan().catch(() => {}), 8000).unref()

  // Standing on (or just above) the rim of a deep drop.
  function nearRim (pos) {
    const h = rim.get(key(Math.floor(pos.x), Math.floor(pos.z)))
    return h !== undefined && pos.y >= h - 1 && pos.y <= h + 3
  }
  // On the floor of a deep drop (a ravine floor: open, with monsters falling in from above).
  function inPit (pos) {
    const y = pit.get(key(Math.floor(pos.x), Math.floor(pos.z)))
    return y !== undefined && pos.y <= y + 3
  }

  return { nearRim, inPit, scan, stats: () => ({ pit: pit.size, rim: rim.size }) }
}

module.exports = { createDrops }
