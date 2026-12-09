// The village: once the bot finds one (a bell, or a few villagers), it becomes its home area.
// It stays around the village in the day and builds its house next to it; at night it sleeps in its
// house, or in a village bed while it has no house there yet. Saved in village.json.
// Say "village" in chat to make the spot where you stand its village instead.
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')

const SAVE_FILE = path.join(__dirname, '..', 'village.json')

function createVillage (bot, s) {
  let center = load()

  function load () {
    try {
      const d = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'))
      return new Vec3(d.x, d.y, d.z)
    } catch (err) {
      return null
    }
  }

  function set (pos, why) {
    center = pos.floored()
    fs.writeFileSync(SAVE_FILE, JSON.stringify({ x: center.x, y: center.y, z: center.z }, null, 2))
    console.log(`[village] ${why} at ${center}: this is home now`)
  }

  // Look for a village nearby (only until it has one). Villagers first: they're cheap to check, while
  // searching the blocks around for a bell takes ~300 ms and freezes the bot, so only then.
  function look () {
    if (center || !bot.entity) return
    const me = bot.entity.position
    const villagers = Object.values(bot.entities).filter((e) => e.name === 'villager' && e.position.distanceTo(me) < 64)
    if (villagers.length === 0) return
    const bell = s.findNear('bell', 64, 60000)
    if (bell) {
      set(bell.position, 'Found a village bell')
      s.say(`I found a village at ${center.x}, ${center.y}, ${center.z}! I'll live here.`)
      return
    }
    if (villagers.length >= 3) {
      const sum = villagers.reduce((a, e) => a.plus(e.position), new Vec3(0, 0, 0))
      set(sum.scaled(1 / villagers.length), `Found ${villagers.length} villagers`)
      s.say(`I found a village at ${center.x}, ${center.y}, ${center.z}! I'll live here.`)
    }
  }
  setInterval(look, 5000)
  // Villagers are only seen within ~64 blocks, so it walked right past a village 100 blocks to the side
  // (new world). A bell is only in villages; the loaded world reaches ~150 blocks, and a search for one
  // rare block skips whole chunk sections without it, so look that far every 20 s while it has none.
  // (The search takes ~1 s and freezes the bot meanwhile, so only while it is out looking for a village.)
  function lookFar () {
    if (center || !bot.entity || bot.currentGoal !== 'look for a village') return
    const t = Date.now()
    const bell = s.findNear('bell', 144, 15000)
    if (process.env.BOT_DEBUG) console.log(`[debug] far bell search took ${Date.now() - t} ms`)
    if (!bell) return
    set(bell.position, `Spotted a village bell ${Math.round(bell.position.distanceTo(bot.entity.position))} blocks away`)
    s.say(`I can see a village at ${center.x}, ${center.y}, ${center.z}! I'll live there.`)
  }
  setInterval(lookFar, 30000)

  // Across the ground only: straight under the village (y 20, after dying in a cave) it counted the 47 blocks
  // of rock above as distance, "walked" towards it without moving and said so 30 times in a row.
  const distance = () => (center && bot.entity ? Math.hypot(bot.entity.position.x - center.x, bot.entity.position.z - center.z) : Infinity)

  // A free bed in the village, closest first (remembered for 10 s: the search is slow).
  let bedCache = { t: 0, bed: null }
  function findBed () {
    if (!center) return null
    if (Date.now() - bedCache.t < 10000) {
      const b = bedCache.bed && bot.blockAt(bedCache.bed.position)
      return b && b.name.endsWith('_bed') && !b.getProperties().occupied ? b : null
    }
    bedCache = { t: Date.now(), bed: searchBed() }
    return bedCache.bed
  }
  function searchBed () {
    const beds = bot.findBlocks({
      matching: (b) => b && b.name.endsWith('_bed'),
      maxDistance: 48,
      count: 40
    })
      .map((p) => bot.blockAt(p))
      .filter((b) => b && b.position.distanceTo(center) < 80 && !b.getProperties().occupied)
    return beds[0] || null
  }

  return {
    center: () => center,
    distance,
    set,
    findBed
  }
}

module.exports = { createVillage }
