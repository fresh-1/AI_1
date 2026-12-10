// What the bot knows about the world: places it has found by itself (villages, dungeons, mineshafts,
// ruined portals, strongholds, diamonds...), saved in memory.json and shown on the dashboard.
// It spots them from tell-tale blocks within 24 blocks. The search takes ~30-60 ms, so it only looks again
// after walking 16 blocks.
const fs = require('fs')
const path = require('path')
const Vec3 = require('vec3')

const SAVE_FILE = path.join(__dirname, '..', 'memory.json')
// Tell-tale block -> what it means.
const SIGNS = {
  bell: 'village',
  spawner: 'monster spawner (dungeon)',
  rail: 'mineshaft',
  cobweb: 'mineshaft',
  end_portal_frame: 'stronghold (End portal)',
  crying_obsidian: 'ruined portal',
  nether_portal: 'Nether portal',
  diamond_ore: 'diamonds',
  deepslate_diamond_ore: 'diamonds',
  prismarine_bricks: 'ocean monument',
  chiseled_sandstone: 'desert temple',
  mossy_stone_bricks: 'ruins or stronghold'
}
const SAME_PLACE = 48 // two finds closer than this are the same place

function createMemory (bot, s, village) {
  const places = load()
  let lastScan = { pos: null }

  function load () {
    try {
      return JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')).places || []
    } catch (err) {
      return []
    }
  }
  function save () {
    fs.writeFileSync(SAVE_FILE, JSON.stringify({ places }, null, 2))
  }

  function remember (type, pos, quiet = false) {
    const p = pos.floored()
    if (places.some((pl) => pl.type === type && !pl.done && new Vec3(pl.x, pl.y, pl.z).distanceTo(p) < SAME_PLACE)) return
    // A wood it just found empty (only logs it can't reach left): not "found" again for 20 minutes (it went
    // back and forth: found, walked there, nothing, found again).
    if (type.endsWith(' wood') && places.some((pl) => pl.type === type && pl.done && pl.doneAt && Date.now() - pl.doneAt < 20 * 60000 &&
      new Vec3(pl.x, pl.y, pl.z).distanceTo(p) < SAME_PLACE)) return
    places.push({ type, x: p.x, y: p.y, z: p.z, found: new Date().toISOString(), seen: true })
    save()
    console.log(`[memory] Found a ${type} at ${p}`)
    if (!quiet) s.say(`I found a ${type} at ${p.x}, ${p.y}, ${p.z}!`)
    if (type === 'village' && village && !village.center()) village.set(p, 'Found a village bell')
  }

  function scan () {
    if (!bot.entity) return
    const me = bot.entity.position
    if (lastScan.pos && me.distanceTo(lastScan.pos) < 8) return // nothing new to see
    lastScan = { pos: me.clone() }
    const ids = Object.keys(SIGNS).map((n) => bot.registry.blocksByName[n]?.id).filter((id) => id !== undefined)
    const found = bot.findBlocks({ matching: ids, maxDistance: 24, count: 40 })
    for (const p of found) {
      const b = bot.blockAt(p)
      if (!b) continue
      // Only what it can actually see from where it stands (Faze: "it always goes for diamonds for no reason,
      // like it didn't find them by accident": the block search sees through rock, so it "found" diamonds
      // buried deep in the stone and went straight for them).
      if (!bot.canSeeBlock(b)) continue
      // Rails and cobwebs on their own can be anything; a mineshaft has both.
      if ((b.name === 'rail' || b.name === 'cobweb') &&
        !found.some((q) => bot.blockAt(q)?.name === (b.name === 'rail' ? 'cobweb' : 'rail'))) continue
      remember(SIGNS[b.name], p)
    }
    // Pillagers come in groups around their outpost: remember it so it stays away (one killed it).
    const pillagers = Object.values(bot.entities).filter((e) => e.name === 'pillager' && e.position.distanceTo(me) < 48)
    if (pillagers.length >= 2) {
      const sum = pillagers.reduce((a, e) => a.plus(e.position), new Vec3(0, 0, 0))
      remember('pillager outpost', sum.scaled(1 / pillagers.length))
    }
    // Woods: 15+ logs of one kind within 24 blocks, on the surface (for the house's wood: it walked 100+
    // blocks at random looking for oak while it had passed an oak wood the day before).
    const logIds = Object.values(bot.registry.blocksByName).filter((b) => /_log$/.test(b.name) && !b.name.startsWith('stripped')).map((b) => b.id)
    const logs = bot.findBlocks({ matching: logIds, maxDistance: 24, count: 120 })
    const kinds = {}
    for (const p of logs) {
      if (p.y < me.y - 8) continue // (not in a ravine or cave below)
      const k = bot.blockAt(p)?.name.replace(/_log$/, '')
      if (k) (kinds[k] = kinds[k] || []).push(p)
    }
    for (const [k, ps] of Object.entries(kinds)) {
      if (ps.length < 15) continue
      const mid = ps.reduce((a, p) => a.plus(p), new Vec3(0, 0, 0)).scaled(1 / ps.length)
      remember(`${k} wood`, mid, true)
    }
    // A village also shows by its villagers (see village.js); note it here too.
    if (village && village.center()) remember('village', village.center(), true)
  }
  setInterval(() => { try { scan() } catch (err) { /* world changing under us */ } }, 5000)

  // Places to keep away from, and how far.
  const DANGER = { 'pillager outpost': 80 }
  function dangerNear (pos) {
    return places.find((pl) => DANGER[pl.type] && Math.hypot(pl.x - pos.x, pl.z - pos.z) < DANGER[pl.type]) || null
  }
  s.setDangerCheck(dangerNear)

  // A place that's finished with (e.g. diamonds mined out): kept in the list, marked done.
  function markDone (type, pos) {
    const pl = places.find((p) => p.type === type && !p.done && Math.hypot(p.x - pos.x, p.y - pos.y, p.z - pos.z) < SAME_PLACE)
    if (!pl) return
    pl.done = true
    pl.doneAt = Date.now()
    save()
    console.log(`[memory] Done with the ${type} at ${pl.x}, ${pl.y}, ${pl.z}`)
  }

  return {
    places: () => places.slice(),
    markDone,
    dangerNear,
    remember
  }
}

module.exports = { createMemory }
