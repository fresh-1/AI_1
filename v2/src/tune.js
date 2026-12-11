// Try and compare: AIBotV2 tunes a few of its own settings by trying each choice, scoring how it went,
// and then mostly using the best one (it still tries the others now and then, 1 time in 5).
// Every choice stays inside safe limits (the lists below). Saved in learned.json (not in git), with a log
// of every round: what it tried, what happened, the score.
const fs = require('fs')
const path = require('path')

const FILE = path.join(__dirname, '..', 'learned.json')
// name: [choices], what it means
const SETTINGS = {
  fightHealth: { choices: [6, 8, 10], what: 'health it needs to take on a monster (below it runs)', def: 8 },
  fleeDistance: { choices: [16, 24, 32], what: 'how far it runs from a monster', def: 16 },
  woodRange: { choices: [32, 48, 64], what: 'how far it looks for trees', def: 64 },
  homeTime: { choices: [10500, 11500, 12000], what: 'time of day it heads home for the night', def: 11500 }
}
const TRIES = 3 // each choice is tried this many times before it picks
const EXPLORE = 0.2

function createTuner (log = () => {}) {
  let d = { tuning: {}, rounds: [] }
  try { const old = JSON.parse(fs.readFileSync(FILE, 'utf8')); d = Object.assign(d, old); d.tuning = d.tuning || {}; d.rounds = d.rounds || [] } catch (e) {}
  const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(d)) } catch (e) {} }
  const stats = (name) => {
    const s = d.tuning[name] || (d.tuning[name] = {})
    for (const c of SETTINGS[name].choices) if (!s[c]) s[c] = { n: 0, sum: 0 }
    return s
  }
  const avg = (x) => x.n ? x.sum / x.n : 0
  const current = {} // name -> { choice, since }
  // pick a choice for the next round
  function pick (name) {
    const set = SETTINGS[name]
    const s = stats(name)
    const untried = set.choices.filter((c) => s[c].n < TRIES)
    let choice
    if (untried.length) choice = untried[0]
    else if (Math.random() < EXPLORE) choice = set.choices[Math.floor(Math.random() * set.choices.length)]
    else choice = best(name)
    current[name] = { choice, since: Date.now() }
    return choice
  }
  function best (name) {
    const s = stats(name)
    return SETTINGS[name].choices.slice().sort((a, b) => avg(s[b]) - avg(s[a]))[0]
  }
  // the value to use now (picks one when no round is running)
  function get (name) { return current[name] ? current[name].choice : pick(name) }
  // a round is over: score 0..1 for the choice in use; the next round picks again
  function reward (name, score, why = '') {
    const c = current[name]
    if (!c) return
    score = Math.max(0, Math.min(1, score))
    const s = stats(name)
    s[c.choice].n++; s[c.choice].sum += score
    d.rounds.push({ t: Date.now(), name, choice: c.choice, score: Math.round(score * 100) / 100, why })
    if (d.rounds.length > 300) d.rounds.splice(0, d.rounds.length - 300)
    log(`[tuning] ${name} = ${c.choice}: score ${score.toFixed(2)}${why ? ` (${why})` : ''}`)
    // a clear winner after every choice had its tries: say so once
    const all = SETTINGS[name].choices
    if (all.every((x) => s[x].n >= TRIES)) {
      const b = best(name); const second = all.filter((x) => x !== b).sort((a2, b2) => avg(s[b2]) - avg(s[a2]))[0]
      if (avg(s[b]) - avg(s[second]) > 0.15 && d.winner !== `${name}=${b}`) { d.winner = `${name}=${b}`; log(`[tuning] ${name}: ${b} works best so far (${avg(s[b]).toFixed(2)} vs ${avg(s[second]).toFixed(2)})`) }
    }
    delete current[name]
    save()
  }
  function table () {
    return Object.keys(SETTINGS).map((name) => {
      const s = stats(name)
      return { name, what: SETTINGS[name].what, now: current[name] ? current[name].choice : null, best: best(name),
        choices: SETTINGS[name].choices.map((c) => ({ value: c, tries: s[c].n, score: Math.round(avg(s[c]) * 100) / 100 })) }
    })
  }
  const recent = (n = 12) => d.rounds.slice(-n)
  function sayLines () {
    return table().map((r) => `${r.name}: ${r.choices.map((c) => `${c.value}${c.tries ? ` ${c.score}x${c.tries}` : ' untried'}`).join(', ')}${r.choices.every((c) => c.tries >= TRIES) ? ` -> best ${r.best}` : ''}`)
  }
  function reset () { d.tuning = {}; d.rounds = []; delete d.winner; for (const k of Object.keys(current)) delete current[k]; save() }
  return { get, pick, reward, best, table, recent, sayLines, reset, SETTINGS }
}

module.exports = { createTuner, SETTINGS }
