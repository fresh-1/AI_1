// Learning from experience: the bot keeps score of how things went and changes what it does next time.
// Saved in learned.json, so it carries over when the bot restarts. This isn't neural-network training
// (that needs thousands of hours of play on a big GPU); it's the bot's own track record, used for:
//  - fights: per monster, how often it won, lost (died or nearly died) or ran. A monster it keeps losing
//    to, it runs from; one it nearly always beats, it fights even when a bit hurt.
//  - deaths: where and how it died. Two or more deaths close together make a danger zone it keeps away from.
//  - jobs: how often each goal fails. One that keeps failing gets put aside for a while (longer each time)
//    instead of being retried over and over.
// Every change in behaviour is written down as a "lesson" (shown on the dashboard and with "learned" in chat).
const fs = require('fs')
const path = require('path')

const SAVE_FILE = path.join(__dirname, '..', 'learned.json')
const ZONE = 16 // deaths closer than this count as the same place

function createLearning () {
  const data = load()
  let saveTimer = null

  function load () {
    try {
      const d = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'))
      return { fights: d.fights || {}, deaths: d.deaths || [], goals: d.goals || {}, lessons: d.lessons || [] }
    } catch (err) {
      return { fights: {}, deaths: [], goals: {}, lessons: [] }
    }
  }
  function save () {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try { fs.writeFileSync(SAVE_FILE, JSON.stringify(data, null, 2)) } catch (err) { /* try again next time */ }
    }, 2000)
  }
  function lesson (text) {
    if (data.lessons.some((l) => l.text === text)) return
    data.lessons.push({ text, when: new Date().toISOString() })
    if (data.lessons.length > 50) data.lessons.shift()
    console.log(`[learn] ${text}`)
    save()
  }

  // ---------- fights ----------
  function fightRecord (mob) {
    if (!data.fights[mob]) data.fights[mob] = { won: 0, lost: 0, fled: 0 }
    return data.fights[mob]
  }
  // outcome: 'won', 'lost' (died, or got down to 6 health) or 'fled'
  function recordFight (mob, outcome) {
    const r = fightRecord(mob)
    r[outcome]++
    save()
    const fought = r.won + r.lost
    if (fought >= 3 && r.lost / fought >= 0.5) lesson(`I lose to ${mob}s too often (${r.lost} of ${fought}): I'll run from them`)
    else if (fought >= 5 && r.won / fought >= 0.8) lesson(`I usually beat ${mob}s (${r.won} of ${fought}): I'll fight them even when a bit hurt`)
  }
  // How it should treat this monster: 'avoid', 'confident' or 'normal'.
  function fightAdvice (mob) {
    const r = data.fights[mob]
    if (!r) return 'normal'
    const fought = r.won + r.lost
    if (fought >= 3 && r.lost / fought >= 0.5) return 'avoid'
    if (fought >= 5 && r.won / fought >= 0.8) return 'confident'
    return 'normal'
  }

  // ---------- deaths ----------
  function recordDeath (pos, cause, goal) {
    data.deaths.push({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z), cause, goal, when: new Date().toISOString() })
    if (data.deaths.length > 100) data.deaths.shift()
    save()
    const near = data.deaths.filter((d) => dist(d, pos) < ZONE)
    if (near.length >= 2) lesson(`I died ${near.length} times around ${Math.floor(pos.x)}, ${Math.floor(pos.y)}, ${Math.floor(pos.z)}: I'll keep away from there`)
    const sameCause = data.deaths.filter((d) => d.cause === cause).length
    if (sameCause >= 3) lesson(`I've died from ${cause} ${sameCause} times`)
  }
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
  // A place where it died twice or more (within ZONE blocks): somewhere to stay away from.
  function deathZone (pos) {
    const near = data.deaths.filter((d) => dist(d, pos) < ZONE)
    return near.length >= 2 ? near[0] : null
  }

  // ---------- jobs ----------
  const pausedUntil = {} // goal name -> time (not saved: a restart gives every job a fresh chance)
  function goalRecord (name) {
    if (!data.goals[name]) data.goals[name] = { ok: 0, fail: 0, failStreak: 0, pauses: 0 }
    return data.goals[name]
  }
  function recordGoal (name, ok) {
    const r = goalRecord(name)
    if (ok) {
      r.ok++
      r.failStreak = 0
    } else {
      r.fail++
      r.failStreak++
      if (r.failStreak >= 5) {
        // Put it aside for 2, 4, 8... minutes (at most 30), depending on how often that has happened before.
        r.pauses++
        const minutes = Math.min(30, 2 ** Math.min(r.pauses, 5))
        pausedUntil[name] = Date.now() + minutes * 60000
        r.failStreak = 0
        console.log(`[learn] "${name}" failed 5 times in a row: putting it aside for ${minutes} minutes`)
        if (r.pauses >= 3) lesson(`"${name}" often fails for me (${r.fail} times): I try it less often`)
      }
    }
    save()
  }
  const isPaused = (name) => (pausedUntil[name] || 0) > Date.now()

  return {
    recordFight,
    fightAdvice,
    recordDeath,
    deathZone,
    recordGoal,
    isPaused,
    summary: () => ({
      lessons: data.lessons.slice(-10).map((l) => l.text),
      fights: data.fights,
      deaths: data.deaths.length
    })
  }
}

module.exports = { createLearning }
