// The brain: every moment the bot asks "what is the most important thing to do now?"
// It walks down the list of goals from top to bottom and works on the first one
// that isn't done yet. Safety and hunger are at the top, so they always win.
const { sleep } = require('./skills')
const { GoalNear, GoalNearXZ } = require('mineflayer-pathfinder').goals

const PICKAXES = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
const BETTER_THAN_WOOD = PICKAXES.slice(1)
const isStone = (name) => name === 'stone' || name === 'cobblestone'
const isSand = (name) => name === 'sand' || name === 'red_sand'
const TORCHES_WANTED = 6 // 4 inside, 2 by the door

function createBrain (bot, s, house) {
  // How much wood we have, counting 4 planks as 1 log.
  // (Once the house has its own kind of wood, only that wood counts.)
  const woodHave = () => {
    const w = house.woodType()
    if (!w) return s.count(s.isLog) + s.count(s.isPlanks) / 4
    return s.count(`${w}_log`) + s.count(`${w}_planks`) / 4
  }
  // Wood still needed: what's left of the house, plus ~12 logs for the door, chest,
  // crafting table, bed, sticks, charcoal and furnace fuel.
  const woodNeed = () => {
    const n = house.remainingNeeds()
    return n.log + n.planks / 4 + 12
  }
  const DANGER_RANGE = 16
  let fightsWon = 0
  let fled = 0
  let sandSearches = 0
  let woolHunts = 0
  let cookPausedUntil = 0
  let stuck = false
  s.setTorchReserve(() => house.isFurnished() ? 0 : TORCHES_WANTED) // torches for the house come first

  // Where it last died: it goes back for its things if that's close and recent (dropped items vanish
  // after 5 minutes). Mindcraft remembers this as last_death_position.
  let lastDeath = null
  let homeLegFails = 0 // "go back to the house" legs in a row whose path took too long to plan
  let recoveryTries = 0
  bot.on('death', () => {
    const p = bot.entity.position.clone()
    const at = (dy) => bot.blockAt(p.offset(0, dy, 0).floored())?.name || ''
    let waterDepth = 0
    for (let dy = 1; dy >= -4; dy--) if (at(dy).includes('water')) waterDepth++
    let why = null
    if (bot.entity.isInLava || at(0).includes('lava') || at(-1).includes('lava')) why = 'lava'
    else if (p.y < (bot.game.minY ?? -64) + 2) why = 'the void'
    else if (waterDepth >= 4) why = 'deep water'
    if (why) {
      lastDeath = null
      console.log(`[brain] Died in ${why}, my things are gone`)
    } else {
      lastDeath = { pos: p, time: Date.now() }
      recoveryTries = 0
    }
  })

  const goalsList = [
    {
      name: 'get air', // drowning beats everything else
      needed: () => s.needsAir(),
      run: () => s.getAir()
    },
    {
      // Hasn't got anywhere for 20 s while trying to walk: step away and plan again.
      name: 'get unstuck',
      needed: () => stuck,
      run: async () => {
        stuck = false
        const ok = await s.moveAway(5)
        console.log(ok ? "[bot] I'm free." : '[bot] Still stuck, trying something else')
      }
    },
    {
      name: 'stay safe',
      // Spot monsters early (16 blocks). Inside a night shelter the bot is walled in, so it ignores them.
      needed: () => !s.isSheltered() && !!s.nearestHostile(DANGER_RANGE),
      run: async () => {
        const enemy = s.nearestHostile(DANGER_RANGE)
        if (!enemy) return
        await s.equipBestWeapon()
        const dist = enemy.position.distanceTo(bot.entity.position)
        const ranged = enemy.name === 'skeleton' || enemy.name === 'stray' || enemy.name === 'bogged'
        // Without a sword or axe it only fights when it's at full health.
        const canFight = bot.health >= (s.hasWeapon() ? 12 : 20) && enemy.name !== 'creeper' && !(ranged && dist > 6)
        if (canFight) {
          console.log(`[bot] Fighting ${enemy.name} (${Math.round(dist)} blocks away, health ${Math.round(bot.health)})`)
          await s.fight(enemy)
          if (!enemy.isValid) { fightsWon++; console.log(`[bot] Beat the ${enemy.name} (${fightsWon} won so far)`) }
        } else {
          fled++
          console.log(`[bot] Running from ${enemy.name} (health ${Math.round(bot.health)}, fled ${fled} times)`)
          await s.flee(enemy, 24)
        }
      }
    },
    {
      name: 'eat',
      // Eat when hungry, and also to heal: health only comes back by itself with food at 18 or more,
      // so when hurt it eats until it's full.
      needed: () => s.hasFood() && (bot.food < 14 || (bot.health < 18 && bot.food < 20)),
      run: () => s.eat()
    },
    {
      name: 'get my things back',
      needed: () => {
        if (!lastDeath) return false
        const age = Date.now() - lastDeath.time
        if (age > 4.5 * 60000 || recoveryTries >= 6) { lastDeath = null; return false }
        return bot.entity.position.distanceTo(lastDeath.pos) < 120
      },
      run: async () => {
        recoveryTries++
        const target = lastDeath.pos
        const me = bot.entity.position
        const dist = me.distanceTo(target)
        console.log(`[bot] Going back for my things where I died (${Math.round(dist)} blocks away)`)
        if (dist > 3) {
          if (dist > 40) {
            const leg = me.plus(target.minus(me).normalize().scaled(40))
            await bot.pathfinder.goto(new GoalNearXZ(leg.x, leg.z, 3))
            return
          }
          await bot.pathfinder.goto(new GoalNear(target.x, target.y, target.z, 1))
        }
        const before = bot.inventory.items().length
        await s.pickUpNearbyItems()
        console.log(`[bot] Got my things back (${bot.inventory.items().length - before} more kinds of items)`)
        lastDeath = null
      }
    },
    {
      name: 'cook food',
      // In daylight (or at home), with raw meat and a furnace around (or one to put down).
      needed: () => Date.now() > cookPausedUntil && !!s.rawFood() && (!s.isNight() || (!!house.home() && bot.entity.position.distanceTo(house.home()) < 6)) &&
        (s.count('furnace') > 0 || !!bot.findBlock({ matching: bot.registry.blocksByName.furnace.id, maxDistance: 32 })),
      run: async () => {
        try {
          await s.cookFood()
        } catch (err) {
          cookPausedUntil = Date.now() + 120000 // e.g. no fuel: try again in 2 minutes
          throw err
        }
      }
    },
    {
      name: 'shelter for the night',
      // Near an unfinished house it keeps building instead (and never digs into the house).
      needed: () => {
        if (!s.isNight() || bot.food < 6) return false
        const home = house.home()
        if (!home) return true
        const dist = bot.entity.position.distanceTo(home)
        if (dist > 64) return true // too far to walk home in the dark
        return dist > 24 && !house.canShelter()
      },
      run: () => s.nightShelter()
    },
    {
      name: 'go home for the night',
      needed: () => {
        const home = house.home()
        if (!s.isNight() || !home) return false
        const dist = bot.entity.position.distanceTo(home)
        return dist > 3 && dist <= 64 && house.canShelter()
      },
      run: async () => {
        const home = house.home()
        await bot.pathfinder.goto(new GoalNear(home.x, home.y, home.z, 1))
      }
    },
    {
      name: 'pick up items',
      needed: () => !!s.itemToPickUp(),
      run: () => s.pickUpNearbyItems()
    },
    {
      name: 'find food',
      // Hungry, or hurt with nothing to eat (it can't heal without food): go hunting.
      needed: () => (bot.food < 10 || (bot.health <= 14 && bot.food < 18)) && !s.hasFood() && !s.rawFood(),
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
        await s.ensureSticks(2) // sticks first: they use up planks too
        await s.ensurePlanks(3)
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
      // A furnace placed nearby counts too (otherwise it crafts a new one every time it smelts something).
      needed: () => s.count('furnace') === 0 &&
        !bot.findBlock({ matching: bot.registry.blocksByName.furnace.id, maxDistance: 32 }),
      run: async () => {
        if (s.count('cobblestone') < 8) return gather(isStone, 'stone')
        await s.craft('furnace')
        s.say('Made a furnace.')
      }
    },
    {
      // After dying it respawns at world spawn, maybe hundreds of blocks away: walk back in legs.
      name: 'go back to the house',
      needed: () => !!house.home() && !house.isFurnished() && bot.entity.position.distanceTo(house.home()) > 64,
      run: async () => {
        const home = house.home()
        const me = bot.entity.position
        const toHome = home.minus(me)
        toHome.y = 0
        // When planning a leg takes too long (water, cliffs), try shorter legs, a bit to the side.
        const leg = Math.min(48 / 2 ** Math.min(homeLegFails, 2), toHome.norm())
        const dir = toHome.normalize()
        const turn = homeLegFails === 0 ? 0 : (Math.random() - 0.5) * (Math.PI / 2)
        const target = me.offset(
          (dir.x * Math.cos(turn) - dir.z * Math.sin(turn)) * leg, 0,
          (dir.x * Math.sin(turn) + dir.z * Math.cos(turn)) * leg)
        console.log(`[bot] Heading back to my house (${Math.round(me.distanceTo(home))} blocks away)`)
        try {
          await bot.pathfinder.goto(new GoalNearXZ(target.x, target.z, 4))
          homeLegFails = 0
        } catch (err) {
          homeLegFails++
          throw err
        }
      }
    },
    {
      name: 'gather wood for the house',
      needed: () => !house.isFurnished() && woodHave() < woodNeed(),
      run: () => gather(house.logTest(), 'logs')
    },
    {
      name: 'mine stone for the house',
      needed: () => !house.isFurnished() && s.count('cobblestone') < house.remainingNeeds().cobblestone + 8,
      run: () => gather(isStone, 'stone')
    },
    {
      name: 'find sand for windows',
      needed: () => !house.isBuilt() && sandSearches < 6 &&
        s.count('glass') + s.count(isSand) < house.remainingNeeds().glass,
      run: async () => {
        const got = await s.collect(isSand, 4, 64)
        if (got === 0) {
          sandSearches++
          console.log(`[bot] No sand nearby (search ${sandSearches}/6)`)
          if (sandSearches >= 6) {
            house.openWindows()
            s.say("I couldn't find sand, so my windows will be open holes.")
          } else {
            await s.explore()
          }
        }
      }
    },
    {
      name: 'make glass',
      needed: () => !house.isBuilt() && s.count('glass') < house.remainingNeeds().glass && s.count(isSand) > 0,
      run: async () => {
        const sand = bot.inventory.items().find((i) => isSand(i.name))
        await s.smelt(sand.name, Math.min(sand.count, house.remainingNeeds().glass - s.count('glass')))
      }
    },
    {
      name: 'make torches',
      // A few more than the house needs, for dark caves on the way.
      needed: () => !house.isFurnished() && s.count('torch') < TORCHES_WANTED + 4,
      run: async () => {
        if (s.count('coal') + s.count('charcoal') === 0) {
          const log = bot.inventory.items().find((i) => s.isLog(i.name))
          if (!log) return gather(s.isLog, 'logs')
          return s.smelt(log.name, 2) // logs -> charcoal
        }
        await s.ensureSticks(1)
        await s.craft('torch', 1)
      }
    },
    {
      name: 'get wool for a bed',
      needed: () => !house.isFurnished() && !s.woolColorForBed() && woolHunts < 8 &&
        !bot.inventory.items().some((i) => i.name.endsWith('_bed')),
      run: async () => {
        woolHunts++
        if (!await s.huntSheep()) await s.explore()
      }
    },
    {
      name: 'build the house',
      needed: () => !house.isBuilt(),
      run: () => house.buildStep()
    },
    {
      name: 'furnish the house',
      needed: () => !house.isFurnished(),
      run: () => house.furnishStep()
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
  let interrupted = false

  // Unstuck watchdog (adapted from Mindcraft's unstuck mode, MIT licence): while the bot is trying to walk
  // somewhere, if it moves less than 2 blocks in 20 s and isn't digging its way through, it is stuck.
  const watch = { pos: null, dig: null, since: 0 }
  setInterval(() => {
    if (!running || !bot.entity) return
    const dig = bot.targetDigBlock ? bot.targetDigBlock.position.toString() : null
    if (!bot.pathfinder.goal || s.isSheltered() || current === 'get unstuck' || bot.pvp.target) { // (fighting stays put on purpose)
      watch.pos = null
      return
    }
    if (!watch.pos || bot.entity.position.distanceTo(watch.pos) >= 2 || dig !== watch.dig) {
      watch.pos = bot.entity.position.clone()
      watch.dig = dig
      watch.since = Date.now()
      return
    }
    if (Date.now() - watch.since > 20000 && !stuck) {
      console.log(`[brain] I'm stuck (moved less than 2 blocks in 20 s during "${current}")`)
      stuck = true
      watch.pos = null
    }
  }, 1000)

  // A monster within 10 blocks interrupts whatever the bot is busy with (walking, chopping...),
  // so the brain can deal with it right away instead of finishing the task first.
  // (Running out of air or being stuck interrupts it too.)
  setInterval(() => {
    if (!running || !bot.entity || interrupted || current === 'get air') return
    if (s.needsAir()) {
      console.log(`[brain] Low on air! Dropping "${current}"`)
    } else if (stuck && current !== 'get unstuck') {
      console.log(`[brain] Dropping "${current}" to get unstuck`)
    } else {
      if (s.isSheltered() || current === 'stay safe' || current === 'eat') return
      const enemy = s.nearestHostile(10)
      if (!enemy) return
      console.log(`[brain] ${enemy.name} nearby! Dropping "${current}"`)
    }
    interrupted = true
    bot.pathfinder.setGoal(null)
    if (bot.collectBlock.cancelTask) bot.collectBlock.cancelTask().catch(() => {})
    bot.stopDigging()
  }, 500)

  async function loop () {
    while (running) {
      await s.tidyInventory().catch(() => {}) // only does something when the inventory is nearly full
      const goal = goalsList.find((g) => g.needed())
      if (!goal) {
        current = 'relaxing at home'
        if (!announcedDone) announcedDone = true
        const home = house.home()
        if (home && bot.entity.position.distanceTo(home) > 12) {
          await bot.pathfinder.goto(new GoalNear(home.x, home.y, home.z, 6)).catch(() => {})
        }
        await sleep(3000)
        continue
      }
      if (goal.name !== current) console.log(`[brain] New goal: ${goal.name}`)
      current = goal.name
      interrupted = false
      try {
        await goal.run()
        if (!s.isNight() || goal.name !== 'stay safe') await s.lightUp().catch(() => {})
        failures = 0
      } catch (err) {
        if (interrupted) { // a monster showed up mid-task; not a real failure
          interrupted = false
          continue
        }
        failures++
        console.log(`[brain] "${goal.name}" failed: ${err.message}`)
        // Out of wood for planks/sticks (e.g. after dying): go chop some instead of retrying.
        if (/no logs|materials for stick|materials for .*planks/.test(err.message)) {
          await gather(s.isLog, 'logs').catch(() => {})
          continue
        }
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
    stats: () => ({ fightsWon, fled }),
    status: () => current
  }
}

module.exports = { createBrain }
