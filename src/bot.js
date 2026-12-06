// Minecraft AI bot: joins your server and plays by itself using its brain.
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const collectBlock = require('mineflayer-collectblock').plugin
const pvp = require('mineflayer-pvp').plugin
const Vec3 = require('vec3')
const { createSkills } = require('./skills')
const { createBrain } = require('./brain')
const { createHouseBuilder } = require('./house')
const config = { ...require('../config.json') }
// Optional overrides for testing, e.g. BOT_PORT=25566 npm start
if (process.env.BOT_PORT) config.port = Number(process.env.BOT_PORT)
if (process.env.BOT_VERSION) config.version = process.env.BOT_VERSION

const bot = mineflayer.createBot({
  host: config.host,
  port: config.port,
  username: config.botName,
  version: config.version,
  auth: 'offline' // works because the server has online-mode=false
})

bot.loadPlugin(pathfinder)
bot.loadPlugin(collectBlock)
bot.loadPlugin(pvp)

let brain = null

bot.once('spawn', () => {
  // Keep a hair's breadth (0.01 block) between the bot and walls. With the exact player width,
  // Paper treats the bot as touching/inside the block it walks against and keeps teleporting
  // it back, so the bot gets stuck next to every tree and hill.
  // If the server puts the bot closer than that to a wall (on spawn or after a correction), step it
  // a tiny bit away first: the physics engine ignores a wall the bot already overlaps and would walk
  // straight into it.
  const WIDE = 0.31
  bot.physics.playerHalfWidth = WIDE
  bot.on('physicsTick', () => {
    const pos = bot.entity.position
    if (!overlapsBlock(pos, WIDE)) return
    for (const d of [0.012, 0.02, 0.035]) {
      for (const [dx, dz] of [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [d, -d], [-d, d], [-d, -d]]) {
        const moved = pos.offset(dx, 0, dz)
        if (!overlapsBlock(moved, WIDE)) {
          bot.entity.position = moved
          return
        }
      }
    }
  })

  // Keep its head above water: whenever its head is under water, hold "jump" (= swim up), also while
  // it's digging or the path-finder is busy. Otherwise it sank while mining and drowned.
  // (Runs after the path-finder's own tick, so the path-finder can't switch it off.)
  let floating = false
  bot.on('physicsTick', () => {
    const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))
    const headUnder = !!head && (head.name === 'water' || head.name === 'bubble_column')
    if (bot.entity.isInWater && headUnder) {
      bot.setControlState('jump', true)
      floating = true
    } else if (floating) {
      bot.setControlState('jump', false)
      floating = false
    }
  })

  const moves = new Movements(bot)
  moves.canDig = true
  // Jump-and-place towers fail on Paper (the server still has the bot where the block goes),
  // so the bot got stuck under tall trees retrying them. Reach logs by walking/digging instead.
  moves.allow1by1towers = false
  moves.liquidCost = 50 // stay out of water: swimming makes the server keep pulling the bot back
  // No scaffolding: the path-finder sometimes plans a block where the bot is already standing,
  // the server refuses it ("block is still air") and the bot retried it hundreds of times.
  // Without blocks to place, it walks around or digs through instead.
  moves.scafoldingBlocks = []
  bot.pathfinder.setMovements(moves)
  // collectblock swaps in its own default movements (1x1 towers on, no water penalty) on every
  // gathering trip, which undid the settings above. That is why the bot kept trying to pillar up
  // (the server refuses a block placed where the bot still stands: "block is still air") and
  // walked into deep water. Make it use ours.
  bot.collectBlock.movements = moves
  bot.pvp.movements = moves // mineflayer-pvp does the same thing whenever the bot fights or hunts
  addTimeouts()

  const skills = createSkills(bot)
  const house = createHouseBuilder(bot, skills)
  brain = createBrain(bot, skills, house)

  console.log(`[bot] Joined ${config.host}:${config.port} as ${bot.username}`)
  bot.chat(`Hi! I'm ${bot.username}. I'll play on my own. Say "help" for commands.`)
  if (config.autoPlay !== false) setTimeout(() => brain.start(), 3000)
})

// Would a bot of half-width `w` standing at `p` overlap any solid block?
function overlapsBlock (p, w) {
  const minX = p.x - w; const maxX = p.x + w; const minZ = p.z - w; const maxZ = p.z + w
  const minY = p.y + 0.001; const maxY = p.y + 1.8
  for (let x = Math.floor(minX); x <= Math.floor(maxX); x++) {
    for (let y = Math.floor(minY); y <= Math.floor(maxY); y++) {
      for (let z = Math.floor(minZ); z <= Math.floor(maxZ); z++) {
        const block = bot.blockAt(new Vec3(x, y, z))
        if (!block) continue
        for (const s of block.shapes) {
          if (x + s[0] < maxX && x + s[3] > minX && y + s[1] < maxY && y + s[4] > minY &&
            z + s[2] < maxZ && z + s[5] > minZ) return true
        }
      }
    }
  }
  return false
}

// Never let one walk or one gathering trip hang forever (e.g. stuck in water or on a ledge).
// When time runs out the bot gives up on that trip and the brain picks what to do next.
const WALK_TIMEOUT_MS = 45000
const COLLECT_TIMEOUT_MS = 90000
function addTimeouts () {
  const goto = bot.pathfinder.goto.bind(bot.pathfinder)
  bot.pathfinder.goto = (goal) => withTimeout(goto(goal), WALK_TIMEOUT_MS, 'walking',
    () => bot.pathfinder.setGoal(null))
  const collect = bot.collectBlock.collect.bind(bot.collectBlock)
  bot.collectBlock.collect = (target, options, cb) => withTimeout(collect(target, options, cb), COLLECT_TIMEOUT_MS,
    'gathering', () => { bot.collectBlock.cancelTask().catch(() => {}); bot.pathfinder.setGoal(null) })
}

function withTimeout (promise, ms, what, onTimeout) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      console.log(`[bot] Gave up ${what} after ${ms / 1000}s (stuck?)`)
      onTimeout()
      reject(new Error(`${what} took too long`))
    }, ms)
  })
  promise.catch(() => {}) // the original rejects too once cancelled; ignore that copy
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

bot.on('death', () => {
  const p = bot.entity.position
  console.log(`[bot] I died at ${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}! Respawning and carrying on...`)
})

function findPlayer (name) {
  const player = bot.players[name]
  return player && player.entity ? player.entity : null
}

function pauseBrain () {
  if (brain && brain.isRunning()) brain.stop()
}

const commands = {
  help: () => bot.chat('Commands: play, stop, status, inventory, come, follow, where'),
  play: () => {
    brain.start()
    bot.chat('Playing on my own!')
  },
  stop: () => {
    pauseBrain()
    bot.pathfinder.setGoal(null)
    bot.chat('Stopped. Say "play" to let me play again.')
  },
  status: () => {
    bot.chat(`Goal: ${brain.status()} | Health ${Math.round(bot.health)}/20 | Food ${bot.food}/20`)
  },
  inventory: () => {
    const items = bot.inventory.items().map((i) => `${i.name} x${i.count}`)
    bot.chat(items.length ? items.join(', ').slice(0, 250) : 'My inventory is empty.')
  },
  where: () => {
    const p = bot.entity.position
    bot.chat(`I'm at ${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}`)
  },
  come: (who) => {
    const target = findPlayer(who)
    if (!target) return bot.chat("I can't see you. Come closer!")
    pauseBrain()
    const p = target.position
    bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, 1))
    bot.chat('On my way! Say "play" when you want me to go back to playing.')
  },
  follow: (who) => {
    const target = findPlayer(who)
    if (!target) return bot.chat("I can't see you. Come closer!")
    pauseBrain()
    bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true)
    bot.chat(`Following you, ${who}. Say "play" to let me play again.`)
  }
}
commands.hi = (who) => bot.chat(`Hello ${who}!`)

bot.on('chat', (username, message) => {
  if (username === bot.username || !brain) return
  const cmd = commands[message.trim().toLowerCase()]
  if (cmd) cmd(username)
})

bot.on('kicked', (reason) => console.log('[bot] Kicked:', JSON.stringify(reason)))
bot.on('error', (err) => console.log('[bot] Error:', err.message))
bot.on('end', (reason) => console.log('[bot] Disconnected:', reason))
