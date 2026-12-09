// Learning from experience: the bot keeps score of how things went and changes what it does next time.
// Saved in learned.json, so it carries over when the bot restarts. This isn't neural-network training
// (that needs thousands of hours of play on a big GPU); it's the bot's own track record, used for:
//  - fights: per monster, how often it won, lost (died or nearly died) or ran. A monster it keeps losing
//    to, it runs from; one it nearly always beats, it fights even when a bit hurt.
//  - deaths: where and how it died. Two or more deaths close together make a danger zone it keeps away from.
//  - jobs: how often each goal fails. One that keeps failing gets put aside for a while (longer each time)
//    instead of being retried over and over.
//  - experiments ("try and compare"): for a few choices (how brave to be in a fight, how far to run, how
//    long a night tunnel to dig) it tries each option, scores how it went, and then mostly uses the one
//    that scored best, still trying the others now and then in case things change.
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
      return { fights: d.fights || {}, deaths: d.deaths || [], goals: d.goals || {}, lessons: d.lessons || [], tuning: d.tuning || {} }
    } catch (err) {
      return { fights: {}, deaths: [], goals: {}, lessons: [], tuning: {} }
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
    updateFallSpots()
    const near = data.deaths.filter((d) => dist(d, pos) < ZONE)
    if (near.length >= 2) lesson(`I died ${near.length} times around ${Math.floor(pos.x)}, ${Math.floor(pos.y)}, ${Math.floor(pos.z)}: I'll keep away from there`)
    const sameCause = data.deaths.filter((d) => d.cause === cause).length
    if (sameCause >= 3) lesson(`I've died from ${cause} ${sameCause} times`)
  }
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
  // A place where it died twice or more (within ZONE blocks): somewhere to stay away from.
  // The ground above a drop it died falling into twice or more (Faze: "staying alive": it respawned by its
  // house, walked to the edge of a ravine next to it and fell 40 blocks, 11 times in a row). Any spot
  // within 8 blocks (across) of such a death and well above it is the dangerous rim.
  let fallSpots = []
  function updateFallSpots () {
    const falls = data.deaths.filter((d) => d.cause === 'a fall')
    fallSpots = falls.filter((d) => falls.filter((e) => Math.hypot(e.x - d.x, e.z - d.z) < 6 && Math.abs(e.y - d.y) < 6).length >= 2)
  }
  updateFallSpots()
  function fallEdge (pos) {
    for (const d of fallSpots) {
      if (pos.y > d.y + 4 && Math.abs(pos.x - d.x) < 8 && Math.abs(pos.z - d.z) < 8) return true
    }
    return false
  }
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
  const pauseGoal = (name, ms) => { pausedUntil[name] = Math.max(pausedUntil[name] || 0, Date.now() + ms) }

  // ---------- experiments: try and compare ----------
  const TRIES_EACH = 3 // every option gets this many tries before it starts picking the best
  const EXPLORE = 0.2 // after that, still try a random other option 1 time in 5
  const average = (r) => (r.n ? r.sum / r.n : 0)
  function experiment (name, options) {
    if (!data.tuning[name]) data.tuning[name] = {}
    const t = data.tuning[name]
    for (const o of options) if (!t[o]) t[o] = { n: 0, sum: 0 }
    return t
  }
  // Which option to use this time. `options` are numbers or short words.
  function choose (name, options) {
    const t = experiment(name, options)
    const keys = options.map(String)
    const leastTried = keys.reduce((a, b) => (t[b].n < t[a].n ? b : a))
    let pick
    if (t[leastTried].n < TRIES_EACH) pick = leastTried
    else if (Math.random() < EXPLORE) pick = keys[Math.floor(Math.random() * keys.length)]
    else pick = keys.reduce((a, b) => (average(t[b]) > average(t[a]) ? b : a))
    return options[keys.indexOf(pick)]
  }
  // How well it went with that option: 0 (badly) to 1 (very well).
  function reward (name, option, score) {
    const t = data.tuning[name]
    if (!t || !t[option]) return
    t[option].n++
    t[option].sum += Math.max(0, Math.min(1, score))
    save()
    const keys = Object.keys(t)
    if (keys.some((k) => t[k].n < 5)) return
    const sorted = keys.slice().sort((a, b) => average(t[b]) - average(t[a]))
    if (average(t[sorted[0]]) - average(t[sorted[1]]) >= 0.15) {
      lesson(`Experiment "${name}": ${sorted[0]} works best for me (scored ${Math.round(average(t[sorted[0]]) * 100)}%)`)
    }
  }
  function experiments () {
    const out = {}
    for (const [name, t] of Object.entries(data.tuning)) {
      const keys = Object.keys(t)
      const ready = keys.every((k) => t[k].n >= TRIES_EACH)
      const best = keys.reduce((a, b) => (average(t[b]) > average(t[a]) ? b : a))
      out[name] = { options: keys.map((k) => ({ value: k, tries: t[k].n, score: Math.round(average(t[k]) * 100) })), best: ready ? best : null }
    }
    return out
  }

  return {
    recordFight,
    fightAdvice,
    recordDeath,
    deathZone,
    fallEdge,
    recordGoal,
    isPaused,
    pauseGoal,
    choose,
    reward,
    summary: () => ({
      experiments: experiments(),
      lessons: data.lessons.slice(-10).map((l) => l.text),
      fights: data.fights,
      deaths: data.deaths.length
    })
  }
}

module.exports = { createLearning }
