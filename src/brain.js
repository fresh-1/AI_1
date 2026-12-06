// The brain: every moment the bot asks "what is the most important thing to do now?"
// It walks down the list of goals from top to bottom and works on the first one
// that isn't done yet. Safety and hunger are at the top, so they always win.
const { sleep } = require('./skills')

const PICKAXES = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
const BETTER_THAN_WOOD = PICKAXES.slice(1)
const isStone = (name) => name === 'stone' || name === 'cobblestone'

function createBrain (bot, s) {
  const goalsList = [
    {
      name: 'stay safe',
      needed: () => !!s.nearestHostile(8),
      run: async () => {
        const enemy = s.nearestHostile(8)
        if (!enemy) return
        if (bot.health > 10 && enemy.name !== 'creeper') {
          console.log(`[bot] Fighting ${enemy.name}`)
          await s.fight(enemy)
        } else {
          console.log(`[bot] Running from ${enemy.name}`)
          await s.flee(enemy)
        }
      }
    },
    {
      name: 'eat',
      needed: () => bot.food < 14 && s.hasFood(),
      run: () => s.eat()
    },
    {
      name: 'find food',
      needed: () => bot.food < 10 && !s.hasFood(),
      run: async () => { if (!await s.huntForFood()) await s.explore() }
    },
    {
      name: 'gather wood',
      needed: () => s.count(s.isLog) < 4 && !s.hasAny(PICKAXES),
      run: () => gather(s.isLog, 'logs')
    },
    {
      name: 'make a wooden pickaxe',
      needed: () => !s.hasAny(PICKAXES),
      run: async () => {
        await s.ensurePlanks(3)
        await s.ensureSticks(2)
        await s.craft('wooden_pickaxe')
        s.say('I made a wooden pickaxe!')
      }
    },
    {
      name: 'mine stone',
      needed: () => !s.hasAny(BETTER_THAN_WOOD) && s.count('cobblestone') < 3,
      run: () => gather(isStone, 'stone')
    },
    {
      name: 'make a stone pickaxe',
      needed: () => !s.hasAny(BETTER_THAN_WOOD),
      run: async () => {
        await s.ensureSticks(2)
        await s.craft('stone_pickaxe')
        s.say('Stone pickaxe ready!')
      }
    },
    {
      name: 'make a stone sword',
      needed: () => !s.hasAny(['stone_sword', 'iron_sword', 'diamond_sword']),
      run: async () => {
        if (s.count('cobblestone') < 2) return gather(isStone, 'stone')
        await s.ensureSticks(1)
        await s.craft('stone_sword')
        s.say('Stone sword ready!')
      }
    },
    {
      name: 'make a stone axe',
      needed: () => !s.hasAny(['stone_axe', 'iron_axe', 'diamond_axe']),
      run: async () => {
        if (s.count('cobblestone') < 3) return gather(isStone, 'stone')
        await s.ensureSticks(2)
        await s.craft('stone_axe')
        s.say('Stone axe ready!')
      }
    },
    {
      name: 'make a furnace',
      needed: () => s.count('furnace') === 0,
      run: async () => {
        if (s.count('cobblestone') < 8) return gather(isStone, 'stone')
        await s.craft('furnace')
        s.say('Made a furnace.')
      }
    },
    {
      name: 'stock up wood for a house',
      needed: () => s.count(s.isLog) + s.count(s.isPlanks) / 4 < 24,
      run: () => gather(s.isLog, 'logs')
    },
    {
      name: 'stock up stone for a house',
      needed: () => s.count('cobblestone') < 64,
      run: () => gather(isStone, 'stone')
    }
  ]

  // Collect a few blocks; if none are nearby, go exploring.
  async function gather (test, label) {
    const got = await s.collect(test, 3)
    if (got === 0) {
      console.log(`[bot] No ${label} nearby`)
      await s.explore()
    }
  }

  let running = false
  let current = 'idle'
  let announcedDone = false
  let failures = 0

  async function loop () {
    while (running) {
      const goal = goalsList.find((g) => g.needed())
      if (!goal) {
        current = 'idle'
        if (!announcedDone) {
          s.say("I've got tools and materials. Ready to build a house (coming in step 3)!")
          announcedDone = true
        }
        await sleep(2000)
        continue
      }
      if (goal.name !== current) console.log(`[brain] New goal: ${goal.name}`)
      current = goal.name
      try {
        await goal.run()
        failures = 0
      } catch (err) {
        failures++
        console.log(`[brain] "${goal.name}" failed: ${err.message}`)
        // After a few failures in a row, wander somewhere new and try again.
        if (failures >= 3) {
          failures = 0
          await s.explore()
        }
        await sleep(1000)
      }
      await sleep(200)
    }
  }

  return {
    start () {
      if (running) return
      running = true
      announcedDone = false
      loop()
    },
    stop () {
      running = false
      current = 'paused'
      bot.pathfinder.setGoal(null)
      bot.pvp.stop()
      if (bot.collectBlock.cancelTask) bot.collectBlock.cancelTask().catch(() => {})
    },
    isRunning: () => running,
    status: () => current
  }
}

module.exports = { createBrain }
