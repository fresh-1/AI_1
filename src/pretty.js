// Easier-to-read log lines, for the dashboard's live log and the bot's console window: an icon and a colour
// for what kind of thing happened, without the [bot]/[brain] tags. The log files (when the output goes to a
// file) keep the plain lines.

// [kind, icon, test]: the first match wins.
const RULES = [
  ['danger', '🚨', /^\[ALARM\]/],
  ['goal', '🎯', /\[brain\] New goal:/],
  ['danger', '💀', /died|death|drown|in lava|running out of air|on fire/i],
  ['learn', '💡', /^\[learn\]/],
  ['fail', '⚠️', /failed|could not|couldn't|gave up|stuck|can't|cannot|refused|no safe way|not safe|too hard/i],
  ['fight', '⚔️', /fight|attack|running from|fled|creeper|zombie|skeleton|spider/i],
  ['ok', '🔨', /crafted|made a|ready!|smelted|built|placed the|i'm free|good morning/i],
  ['info', '💎', /diamond/i],
  ['info', '⛏️', /mining|tunnel|ore|digging|staircase|stone/i],
  ['info', '🪓', /chopping|logs?\b|tree|wood/i],
  ['info', '🌙', /shelter|night|morning|sleep|bed/i],
  ['info', '🌊', /swim|water|pool|air/i],
  ['info', '🍖', /food|eat|\bate\b|cook|hungry/i],
  ['info', '🎒', /picked up|threw away|inventory|chest/i],
  ['info', '🏠', /^\[(house|village)\]|house|village/i],
  ['info', '🧭', /exploring|going|walking|heading|back up/i]
]

// "[bot] Crafted stick x1" -> { kind: 'ok', icon: '🔨', text: 'Crafted stick x1' }
function describe (line) {
  const text = line.replace(/^\[(bot|brain|house|village|memory|learn|dashboard)\]\s*/, '')
    .replace(/^New goal: /, 'Now: ')
  for (const [kind, icon, re] of RULES) if (re.test(line)) return { kind, icon, text }
  return { kind: 'info', icon: '•', text }
}

// Worth seeing when only the important lines are shown.
const IMPORTANT = new Set(['goal', 'danger', 'learn', 'fail', 'ok'])

const COLOURS = { goal: '\x1b[1;33m', danger: '\x1b[1;31m', learn: '\x1b[35m', fail: '\x1b[31m', fight: '\x1b[91m', ok: '\x1b[32m', info: '\x1b[0m' }

// In a console window: "15:21 🎯 Now: gather wood", coloured, with the same line repeated shown as (x3)
// instead of filling the screen. Debug lines are shown dim.
function installPrettyConsole () {
  if (!process.stdout.isTTY) return
  const plain = console.log
  let last = null
  let repeats = 0
  console.log = (...args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    const time = new Date().toTimeString().slice(0, 5)
    if (line.startsWith('[debug]')) return plain(`\x1b[2m${time} ${line}\x1b[0m`)
    const d = describe(line)
    if (d.text === last) {
      repeats++
      process.stdout.write(`\x1b[1A\x1b[2K`) // over the previous copy
      return plain(`${COLOURS[d.kind]}${time} ${d.icon} ${d.text} \x1b[2m(x${repeats + 1})\x1b[0m`)
    }
    last = d.text
    repeats = 0
    plain(`${COLOURS[d.kind]}${time} ${d.icon} ${d.text}\x1b[0m`)
  }
}

module.exports = { describe, IMPORTANT, installPrettyConsole, RULES }
