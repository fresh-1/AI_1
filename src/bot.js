// Minecraft AI bot - step 1: join the world, chat, come to you, follow you.
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const config = require('../config.json')

const bot = mineflayer.createBot({
  host: config.host,
  port: config.port,
  username: config.botName,
  version: config.version,
  auth: 'offline' // works because the server has online-mode=false
})

bot.loadPlugin(pathfinder)

bot.once('spawn', () => {
  const moves = new Movements(bot)
  moves.canDig = false // step 1: just walk, don't break blocks yet
  bot.pathfinder.setMovements(moves)
  bot.chat(`Hi! I'm ${bot.username}. Say "help" to see what I can do.`)
  console.log(`[bot] Joined ${config.host}:${config.port} as ${bot.username}`)
})

function findPlayer (name) {
  const player = bot.players[name]
  return player && player.entity ? player.entity : null
}

const commands = {
  help: () => bot.chat('Commands: come, follow, stop, where, hi'),
  hi: (who) => bot.chat(`Hello ${who}!`),
  where: () => {
    const p = bot.entity.position
    bot.chat(`I'm at ${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}`)
  },
  come: (who) => {
    const target = findPlayer(who)
    if (!target) return bot.chat("I can't see you. Come closer!")
    const p = target.position
    bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, 1))
    bot.chat('On my way!')
  },
  follow: (who) => {
    const target = findPlayer(who)
    if (!target) return bot.chat("I can't see you. Come closer!")
    bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true)
    bot.chat(`Following you, ${who}.`)
  },
  stop: () => {
    bot.pathfinder.setGoal(null)
    bot.chat('Stopped.')
  }
}

bot.on('chat', (username, message) => {
  if (username === bot.username) return
  const cmd = commands[message.trim().toLowerCase()]
  if (cmd) cmd(username)
})

bot.on('goal_reached', () => console.log('[bot] Reached goal'))
bot.on('kicked', (reason) => console.log('[bot] Kicked:', JSON.stringify(reason)))
bot.on('error', (err) => console.log('[bot] Error:', err.message))
bot.on('end', (reason) => console.log('[bot] Disconnected:', reason))
