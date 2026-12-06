// Minecraft AI bot: joins your server and plays by itself using its brain.
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const collectBlock = require('mineflayer-collectblock').plugin
const pvp = require('mineflayer-pvp').plugin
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
  const moves = new Movements(bot)
  moves.canDig = true
  moves.allow1by1towers = true
  bot.pathfinder.setMovements(moves)

  const skills = createSkills(bot)
  const house = createHouseBuilder(bot, skills)
  brain = createBrain(bot, skills, house)

  console.log(`[bot] Joined ${config.host}:${config.port} as ${bot.username}`)
  bot.chat(`Hi! I'm ${bot.username}. I'll play on my own. Say "help" for commands.`)
  if (config.autoPlay !== false) setTimeout(() => brain.start(), 3000)
})

bot.on('death', () => console.log('[bot] I died! Respawning...'))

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
