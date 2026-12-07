// The brain: every moment the bot asks "what is the most important thing to do now?"
// It walks down the list of goals from top to bottom and works on the first one
// that isn't done yet. Safety and hunger are at the top, so they always win.
const { sleep } = require('./skills')
const { GoalNear, GoalNearXZ, GoalY } = require('mineflayer-pathfinder').goals
const { createLearning } = require('./learn')

const PICKAXES = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
const BETTER_THAN_WOOD = PICKAXES.slice(1)
const AXES = ['wooden_axe', 'stone_axe', 'copper_axe', 'iron_axe', 'golden_axe', 'diamond_axe', 'netherite_axe']
const isStone = (name) => name === 'stone' || name === 'cobblestone'
const isSand = (name) => name === 'sand' || name === 'red_sand'
const TORCHES_WANTED = 6 // 4 inside, 2 by the door
// Iron gear, in the order it makes it (iron ingots each takes). Better (diamond) gear counts too.
// Faze's way to play: first iron tools and a shield (step 3), then the house (step 4), then the armour.
// No sword at first: an axe hits harder (it waits for a full swing, see fight() in skills.js).
const IRON_TOOLS = [['iron_pickaxe', 3], ['shield', 1], ['iron_axe', 3]]
const IRON_ARMOUR = [['iron_chestplate', 8], ['iron_leggings', 7], ['iron_helmet', 5], ['iron_boots', 4]]
const STONE_OR_BETTER = ['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
const IRON_OR_BETTER = ['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
const DIAMOND_ORES = ['diamond_ore', 'deepslate_diamond_ore']
// Jobs that keep it alive: never put aside, however often they fail.
const NEVER_PAUSE = ['get air', 'get unstuck', 'stay safe', 'eat', 'shelter for the night', 'go home for the night', 'find food']

function createBrain (bot, s, house, village = null) {
  let villageSearches = 0
  const learn = createLearning()
  s.setTuner(learn)
  s.setAvoidCheck((pos) => learn.deathZone(pos)) // explore keeps away from where it died twice
  let memory = null // set by bot.js once it exists (diamonds it saw before)
  let diamondPausedUntil = 0
  // Diamond ore within 16 blocks (either kind), or null.
  // Diamonds it can actually see (in a cave wall, or uncovered while digging), not ones hidden in the rock.
  const diamondIds = () => DIAMOND_ORES.map((n) => bot.registry.blocksByName[n]?.id).filter((id) => id !== undefined)
  const diamondNear = () => bot.findBlocks({ matching: diamondIds(), maxDistance: 16, count: 20 })
    .map((p) => bot.blockAt(p)).find((b) => b && bot.canSeeBlock(b)) || null
  const diamondRightHere = () => { const d = diamondNear(); return !!d && d.position.distanceTo(bot.entity.position) <= 6 }
  // Something to go for: diamonds right here, or a spot it remembers (not mined out yet) within 160 blocks.
  function diamondTarget () {
    const near = diamondNear()
    if (near) return near.position
    if (!memory) return null
    const me = bot.entity.position
    return memory.places()
      // (Only places it really saw: older entries came from looking through the rock.)
      .filter((p) => p.type === 'diamonds' && p.seen && !p.done && Math.hypot(p.x - me.x, p.z - me.z) < 160)
      .sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z))[0] || null
  }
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
  let coalTries = 0
  let huntMisses = 0
  let huntPausedUntil = 0
  let stuck = false
  s.setTorchReserve(() => house.isFurnished() ? 0 : TORCHES_WANTED) // torches for the house come first

  // Where it last died: it goes back for its things if that's close and recent (dropped items vanish
  // after 5 minutes). Mindcraft remembers this as last_death_position.
  let lastDeath = null
  let recoveryTries = 0
  bot.on('death', () => {
    const p = bot.entity.position.clone()
    const at = (dy) => bot.blockAt(p.offset(0, dy, 0).floored())?.name || ''
    let why = null
    if (bot.entity.isInLava || at(0).includes('lava') || at(-1).includes('lava')) why = 'lava'
    else if (p.y < (bot.game.minY ?? -64) + 2) why = 'the void'
    else if (s.dangerNear(p) || Object.values(bot.entities).filter((e) => e.name === 'pillager' && e.position.distanceTo(p) < 32).length >= 2) why = 'pillager land'
    // What killed it, as far as it can tell (for learning).
    const killer = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && e.type === 'hostile' && e.position.distanceTo(p) < 8)
      .sort((a, b) => a.position.distanceTo(p) - b.position.distanceTo(p))[0]
    const cause = why === 'lava' ? 'lava' : why === 'the void' ? 'the void' : bot.entity.isInWater && s.airLevel() <= 2 ? 'drowning'
      : killer ? killer.name : lastBigHitFall ? 'a fall' : 'something'
    learn.recordDeath(p, cause, current)
    if (current === 'stay safe' && fightingNow && killer) learn.recordFight(killer.name, 'lost')
    if (why) {
      lastDeath = null
      console.log(`[brain] Died in ${why}, my things are gone`)
    } else {
      lastDeath = { pos: p, time: Date.now(), trail: s.takeTrail(p) }
      recoveryTries = 0
    }
  })

  // Big hits get logged with what was around, so deaths can be understood afterwards.
  let lastHealth = null // (the first update after joining just says how healthy it is)
  let lastBigHitFall = false
  let fightingNow = false
  bot.on('health', () => {
    const lost = lastHealth === null ? 0 : lastHealth - bot.health
    lastHealth = bot.health
    if (lost < 3) return
    lastBigHitFall = !Object.values(bot.entities).some((e) => e !== bot.entity && e.type === 'hostile' && e.position.distanceTo(bot.entity.position) < 6)
    const me = bot.entity.position
    const near = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && (e.type === 'hostile' || e.type === 'mob') && e.position.distanceTo(me) < 8)
      .map((e) => `${e.name} ${Math.round(e.position.distanceTo(me))}`)
    console.log(`[bot] Ouch, lost ${Math.round(lost)} health (now ${Math.round(bot.health)}) during "${current}"` +
      `${near.length ? `, near: ${near.join(', ')}` : ', nothing near (a fall?)'}`)
  })
  bot.on('respawn', () => { lastHealth = 20 })

  // ---------- iron gear ----------
  const gearMissing = (list) => list.filter(([name]) =>
    !s.hasGear(name) && !s.hasGear(name.replace('iron', 'diamond')) && !s.hasGear(name.replace('iron', 'netherite')))
  // Iron ingots still needed for all the missing gear, minus the ingots it already has.
  const ironNeeded = (list) => Math.max(0, gearMissing(list).reduce((n, [, iron]) => n + iron, 0) - s.count('iron_ingot'))

  // ---------- the village ----------
  // A house counts as "at the village" when it's within 160 blocks of it (or there's no village).
  const houseAtVillage = () => {
    const home = house.home()
    const c = village && village.center()
    return !!home && (!c || home.distanceTo(c) <= 160)
  }
  // A house far from the village that isn't finished yet: start a new one by the village instead.
  function moveHouseToVillage () {
    const c = village && village.center()
    const home = house.home()
    if (c && home && !house.isFurnished() && !houseAtVillage()) {
      house.abandon(`it's ${Math.round(home.distanceTo(c))} blocks from the village`)
      s.say("My old house is too far from the village, I'll build a new one next to it.")
    }
  }
  // Somewhere to sleep tonight that's close: its own house (walls and roof done).
  const houseForTonight = () => {
    const home = house.home()
    return !!home && house.canShelter() && bot.entity.position.distanceTo(home) <= 64
  }
  let bedTries = 0
  let bedNight = -1
  let ownBedTries = 0
  bot.on('wake', () => { ownBedTries = 0 })
  setInterval(() => { if (!s.isNight()) ownBedTries = 0 }, 10000)
  async function sleepInVillageBed () {
    const bed = village.findBed()
    if (!bed) throw new Error('no free bed in the village')
    bedTries++
    console.log(`[bot] Going to sleep in a village bed at ${bed.position}`)
    await bot.pathfinder.goto(new GoalNear(bed.position.x, bed.position.y, bed.position.z, 2))
    await bot.sleep(bed)
    s.say('Good night!')
    bedTries = 0
    while (bot.isSleeping && running) await sleep(1000)
  }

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
        const ok = s.inWater() ? await s.swimToLand() : await s.moveAway(5)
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
        // Without a sword or axe it only fights when it's at full health; in iron armour it keeps fighting
        // down to 8 health. Creepers: always run. Archers (skeletons): running just gets it shot in the
        // back (85 of last night's 226 escapes), so it charges them when it can reach them.
        // What it learned from earlier fights with this kind of monster (see learn.js).
        const advice = learn.fightAdvice(enemy.name)
        // Experiment: how much health it wants before taking a fight (braver, normal or more careful).
        const courage = learn.choose('fight courage', ['braver', 'normal', 'careful'])
        const courageShift = { braver: -4, normal: 0, careful: 4 }[courage]
        const minHealth = Math.min(20, (!s.hasWeapon() ? 20 : s.ironArmorWorn() >= 2 ? 8 : 12) - (advice === 'confident' ? 4 : 0) + courageShift)
        // Pillagers come in groups with crossbows: only with iron armour on.
        // Three or more monsters at once: only with (nearly) full iron armour on.
        const crowd = s.hostilesAround(10)
        const canFight = bot.health >= minHealth && enemy.name !== 'creeper' && (advice !== 'avoid' || dist < 2.5) &&
          !(enemy.name === 'pillager' && s.ironArmorWorn() < 2) && !(crowd >= 3 && s.ironArmorWorn() < 3)
        if (crowd >= 3 && !canFight) console.log(`[bot] ${crowd} monsters around me, too many to fight`)
        if (!canFight && s.isNight() && enemy.name !== 'creeper' && dist > 3 && !bot.entity.isInWater) {
          // At night, outrunning monsters rarely works (it died 25 times last night): dig in instead.
          console.log(`[bot] ${enemy.name} nearby at night and I'm too weak to fight (health ${Math.round(bot.health)}): digging in`)
          try { await s.nightShelter(); return } catch (err) { console.log(`[bot] Can't dig in here: ${err.message}`) }
        }
        if (canFight) {
          console.log(`[bot] Fighting ${enemy.name} (${Math.round(dist)} blocks away, health ${Math.round(bot.health)})`)
          fightingNow = true
          const startHealth = bot.health
          try { await s.fight(enemy) } finally { fightingNow = false }
          // Score: won without getting badly hurt 1, won but hurt 0.5 (less for each heart lost), lost 0.
          learn.reward('fight courage', courage, !enemy.isValid ? (bot.health > 8 ? 1 : 0.5) - Math.max(0, startHealth - bot.health) / 40 : 0)
          if (!enemy.isValid) { fightsWon++; console.log(`[bot] Beat the ${enemy.name} (${fightsWon} won so far)`); learn.recordFight(enemy.name, 'won') } else if (bot.health > 0 && bot.health <= 6) learn.recordFight(enemy.name, 'lost')
        } else {
          fled++
          learn.recordFight(enemy.name, 'fled')
          console.log(`[bot] Running from ${enemy.name} (health ${Math.round(bot.health)}, fled ${fled} times)`)
          // Experiment: how far to run. Score 1 if it got away without being hurt, less for each heart lost.
          const runFar = learn.choose('how far to run', [16, 24, 32])
          const before = bot.health
          await s.flee(enemy, runFar)
          learn.reward('how far to run', runFar, bot.health <= 0 ? 0 : 1 - Math.max(0, before - bot.health) / 10)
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
        return bot.entity.position.distanceTo(lastDeath.pos) < 320 // ~1.5 min walk: there before the items vanish
      },
      run: async () => {
        const target = lastDeath.pos
        const me = bot.entity.position
        const dist = me.distanceTo(target)
        if (Math.abs(dist - (lastDeath.said || 0)) > 4) { // (not every step: it printed the same line 1150 times)
          console.log(`[bot] Going back for my things where I died (${Math.round(dist)} blocks away)`)
          lastDeath.said = dist
        }
        if (dist > 3) {
          // Back the way it came (a cave, round a lake), along its own trail.
          if (lastDeath.trail.length > 2 && dist > 6) {
            const there = await s.followTrail(lastDeath.trail)
            if (!there) return
          } else if (Math.hypot(target.x - me.x, target.z - me.z) > 24) {
            await s.walkToward(target, 32) // long way: short legs (these don't count as tries)
            return
          }
          recoveryTries++
          await bot.pathfinder.goto(new GoalNear(target.x, target.y, target.z, 1))
        }
        const before = bot.inventory.items().length
        await s.pickUpNearbyItems()
        console.log(`[bot] Got my things back (${bot.inventory.items().length - before} more kinds of items)`)
        lastDeath = null
      }
    },
    {
      name: 'wear armour',
      needed: () => s.armorToWear().length > 0,
      run: () => s.wearArmor()
    },
    {
      name: 'cook food',
      // Raw meat is always cooked before it's eaten (cooked food fills more than twice as much).
      // In daylight (or at home), with a furnace around, one in its bag, or the stone to make one.
      needed: () => Date.now() > cookPausedUntil && !!s.rawFood() && (!s.isNight() || (!!house.home() && bot.entity.position.distanceTo(house.home()) < 6)) &&
        (s.count('furnace') > 0 || s.count('cobblestone') >= 8 || !!s.findNear('furnace')),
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
      name: 'sleep in my bed',
      // Its own bed in its bag and no house or village bed tonight: put it down, sleep, take it along again.
      // Sleeping keeps phantoms away (they come after 3 nights without sleep).
      needed: () => s.isNight() && bot.food >= 6 && !houseForTonight() && ownBedTries < 2 &&
        bot.inventory.items().some((i) => i.name.endsWith('_bed')) &&
        !(village && village.center() && village.distance() <= 64 && village.findBed()),
      run: async () => {
        ownBedTries++
        await s.sleepInOwnBed()
        ownBedTries = 0
      }
    },
    {
      name: 'sleep in the village',
      // No house to go to yet: sleep in a free village bed (that also makes the village its respawn point).
      // A few failed tries (no way in, monsters nearby) and it digs a shelter instead.
      needed: () => {
        if (!s.isNight() || bot.food < 6 || !village || !village.center() || houseForTonight()) return false
        if (bot.time.day !== bedNight) { bedNight = bot.time.day; bedTries = 0 }
        return bedTries < 3 && village.distance() <= 64 && !!village.findBed()
      },
      run: () => sleepInVillageBed()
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
      run: async () => {
        // Not in water or by a river: walk to dry ground first.
        if (bot.entity.isInWater) await s.goToDryGround()
        try {
          await s.nightShelter()
        } catch (err) {
          // Water, a cave below or rock it can't dig by hand: find better ground nearby and try there.
          if (!/water|lava|not safe|too hard/.test(err.message)) throw err
          await s.goToDryGround()
          await s.nightShelter()
        }
      }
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
      run: async () => { if (!await s.huntForFood(64)) await s.explore() }
    },
    {
      // Diamonds come first once it has an iron pickaxe: ones it sees close by, or ones it noticed before
      // (memory.json) within 160 blocks. It used to see them and walk on.
      name: 'mine diamonds',
      // The house comes first (Faze: "when it's going to build a house it keeps finding a diamond"): until the
      // house is furnished it only takes diamonds right next to it (6 blocks), never a trip for them.
      needed: () => s.hasAny(IRON_OR_BETTER) && s.pickaxeUsesLeft() > 3 && Date.now() > diamondPausedUntil && (!s.isNight() || s.isDark()) &&
        (house.isFurnished() ? !!diamondTarget() : diamondRightHere()),
      run: async () => {
        const near = diamondNear()
        if (near) {
          const before = s.count('diamond')
          // Only the ones it can see; the rest of a vein shows up as it mines (then it goes again).
          await s.collect((n) => DIAMOND_ORES.includes(n), 8, 16, (b) => bot.canSeeBlock(b)).catch((err) => { diamondPausedUntil = Date.now() + 120000; throw err })
          const got = s.count('diamond') - before
          if (got > 0) s.say(`I mined ${got} diamond${got > 1 ? 's' : ''}!`)
          if (!diamondNear() && memory) memory.markDone('diamonds', near.position)
          return
        }
        const place = diamondTarget()
        const me = bot.entity.position
        console.log(`[bot] Going back for the diamonds I saw at ${place.x}, ${place.y}, ${place.z}`)
        if (Math.hypot(place.x - me.x, place.z - me.z) > 16) { await s.walkToward(place, 32); return }
        try {
          await bot.pathfinder.goto(new GoalNear(place.x, place.y, place.z, 3), 40000)
        } catch (err) {
          diamondPausedUntil = Date.now() + 300000 // can't get there now: try again in 5 minutes
          throw err
        }
        if (!diamondNear() && memory) memory.markDone('diamonds', place) // mined already (or not there)
      }
    },
    {
      // A bed to carry around as soon as it has 3 wool of one colour.
      name: 'make a bed',
      needed: () => !!s.woolColorForBed() && !bot.inventory.items().some((i) => i.name.endsWith('_bed')) && s.count(s.isLog) + s.count(s.isPlanks) / 4 >= 1,
      run: async () => {
        await s.ensurePlanks(3)
        await s.craft(`${s.woolColorForBed()}_bed`)
        s.say('I made a bed, no more phantoms for me.')
      }
    },
    {
      // Its pickaxe (or axe) is nearly worn out and it has the stone for a new one: make it before the old
      // one breaks (with none left it ended up punching stone by hand, very slowly). Worn-out tools aren't
      // used any more (see bestToolFor in bot.js), so they never break.
      name: 'replace my worn tools',
      // (Wood for the crafting table and sticks, or a table nearby: deep underground with neither it kept
      // trying and failing; "gather wood" fetches some first then.)
      needed: () => s.count('cobblestone') >= 3 && (s.count(s.isLog) >= 1 || s.count(s.isPlanks) >= 4 ||
        (s.count('stick') >= 2 && !!bot.findBlock({ matching: (b) => b.name === 'crafting_table', maxDistance: 32 }))) &&
        ((s.hasAny(PICKAXES) && s.pickaxeUsesLeft() <= 20) || (s.hasAny(AXES) && s.toolUsesLeft('_axe') <= 15)),
      run: async () => {
        for (const [kind, list, left] of [['pickaxe', PICKAXES, 20], ['axe', AXES, 15]]) {
          if (!s.hasAny(list) || s.toolUsesLeft(`_${kind}`) > left) continue
          await s.ensureSticks(2)
          await s.craft(`stone_${kind}`)
          s.say(`Made a new stone ${kind} before my old one broke.`)
        }
      }
    },
    {
      name: 'gather wood',
      // No pickaxe, or a worn-out one and no wood to make a new one with. And on the surface, always keep
      // a little wood (2 logs) for a new pickaxe: once its pickaxe wore out deep underground with no wood,
      // and it took half an hour digging up by hand to reach a tree.
      needed: () => s.count(s.isLog) < 4 && (!s.hasAny(PICKAXES) ||
        (s.pickaxeUsesLeft() <= 20 && s.count(s.isLog) < 1 && s.count(s.isPlanks) < 4) ||
        (s.count(s.isLog) < 2 && s.count(s.isPlanks) < 8 && !s.isNight() && s.openSky(bot.entity.position))),
      run: async () => {
        // Trees are up top: from deep underground, climb out first (the path-finder gives up on that).
        if (!s.openSky(bot.entity.position) && bot.entity.position.y < 62) await s.toSurface()
        await gather(s.isLog, 'logs')
      }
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
      needed: () => s.hasAny(PICKAXES) && !s.hasAny(BETTER_THAN_WOOD) && s.count('cobblestone') < 3,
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
        !s.findNear('furnace'),
      run: async () => {
        if (s.count('cobblestone') < 8) return gather(isStone, 'stone')
        await s.craft('furnace')
        s.say('Made a furnace.')
      }
    },
    {
      // Keep a stock of food before going mining or exploring: hunt animals it sees (within 48 blocks) in
      // daylight until it carries 8 pieces of food; the raw meat gets cooked by "cook food" above.
      name: 'stock up on food',
      needed: () => !s.isNight() && s.foodStock() < 8 && Date.now() > huntPausedUntil && !!s.animalNear(48),
      run: async () => {
        const before = s.foodStock()
        console.log(`[bot] Stocking up on food (I have ${before})`)
        await s.huntForFood(48)
        if (s.foodStock() <= before && ++huntMisses >= 3) {
          huntMisses = 0
          huntPausedUntil = Date.now() + 120000 // the animals keep getting away: get on with other things
        }
      }
    },
    {
      name: 'make iron tools',
      needed: () => gearMissing(IRON_TOOLS).some(([, iron]) => s.count('iron_ingot') >= iron),
      run: async () => {
        const [name] = gearMissing(IRON_TOOLS).find(([, iron]) => s.count('iron_ingot') >= iron)
        if (/pickaxe|sword|axe/.test(name)) await s.ensureSticks(2)
        if (name === 'shield') await s.ensurePlanks(6)
        await s.craft(name)
        s.say(name === 'shield' ? 'I made a shield!' : `I made an ${name.replace('_', ' ')}!`)
        await s.wearArmor()
        if (gearMissing(IRON_TOOLS).length === 0) s.say('I have an iron pickaxe, an iron axe and a shield now!')
      }
    },
    {
      name: 'smelt iron for tools',
      // Smelt in batches of up to 16, once it has all the raw iron it needs (or 8 of it).
      // (With enough ingots already, ironNeeded is 0: it then "smelted 0 raw_iron" over and over.)
      needed: () => ironNeeded(IRON_TOOLS) > 0 && s.count('raw_iron') > 0 &&
        s.count('raw_iron') >= Math.min(8, ironNeeded(IRON_TOOLS)),
      run: () => s.smelt('raw_iron', Math.min(16, s.count('raw_iron'), ironNeeded(IRON_TOOLS)))
    },
    {
      name: 'mine iron for tools',
      // Caves first (iron shows on their walls), otherwise it digs down.
      needed: () => gearMissing(IRON_TOOLS).length > 0 && s.hasAny(STONE_OR_BETTER) && ironNeeded(IRON_TOOLS) > s.count('raw_iron'),
      run: () => s.mineIron()
    },
    {
      // No village known yet: go looking for one (it spots villagers and bells by itself), in long trips
      // that turn a little each time. After 40 trips (~1200 blocks) without one it gives up and lives at its house.
      name: 'look for a village',
      needed: () => !!village && !village.center() && villageSearches < 40 && s.hasAny(STONE_OR_BETTER),
      run: async () => {
        // Villages are on the surface: in a cave it went sideways deeper and deeper (and died at y -35).
        if (s.isDark() && bot.entity.position.y < 60) {
          const y = Math.floor(bot.entity.position.y)
          console.log(`[bot] I'm underground (y ${y}), going up before looking for a village`)
          await bot.pathfinder.goto(new GoalY(y + 12), 30000)
          return
        }
        console.log(`[bot] Looking for a village (trip ${villageSearches + 1}/40)`)
        if (bot.entity.isInWater) await s.swimToLand()
        const from = bot.entity.position.clone()
        try {
          await s.explore(true)
        } finally {
          // Only trips that got somewhere count (in water it once used up all 40 in a few seconds).
          if (bot.entity.position.distanceTo(from) >= 8) villageSearches++
          else await sleep(1500)
        }
        if (villageSearches >= 40 && !village.center()) s.say("I couldn't find a village, I'll stay at my house.")
      }
    },
    {
      // Living in a village: stay around it (it walks back in short legs when it's far away).
      name: 'go to the village',
      needed: () => !!village && !!village.center() && village.distance() > 80,
      run: async () => {
        console.log(`[bot] Heading back to the village (${Math.round(village.distance())} blocks away)`)
        await s.walkToward(village.center(), 32)
      }
    },
    {
      // After dying it respawns at world spawn, maybe hundreds of blocks away: walk back in legs.
      name: 'go back to the house',
      needed: () => houseAtVillage() && !house.isFurnished() && bot.entity.position.distanceTo(house.home()) > 64,
      run: async () => {
        const home = house.home()
        console.log(`[bot] Heading back to my house (${Math.round(bot.entity.position.distanceTo(home))} blocks away)`)
        await s.walkToward(home, 32)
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
          // Mine coal. Only if it really can't find any (after 8 tries) does it burn logs into charcoal.
          if (coalTries < 8 && s.hasAny(STONE_OR_BETTER.concat('wooden_pickaxe'))) {
            if (await s.mineCoal() > 0) coalTries = 0
            else coalTries++
            return
          }
          const log = bot.inventory.items().find((i) => s.isLog(i.name))
          if (!log) return gather(s.isLog, 'logs')
          console.log("[bot] Couldn't find coal, making charcoal from logs instead")
          coalTries = 0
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
    },
    {
      name: 'make iron armour',
      needed: () => gearMissing(IRON_ARMOUR).some(([, iron]) => s.count('iron_ingot') >= iron),
      run: async () => {
        const [name] = gearMissing(IRON_ARMOUR).find(([, iron]) => s.count('iron_ingot') >= iron)
        if (/pickaxe|sword|axe/.test(name)) await s.ensureSticks(2)
        if (name === 'shield') await s.ensurePlanks(6)
        await s.craft(name)
        s.say(name === 'shield' ? 'I made a shield!' : `I made an ${name.replace('_', ' ')}!`)
        await s.wearArmor()
        if (gearMissing(IRON_ARMOUR).length === 0) s.say('I have full iron armour now!')
      }
    },
    {
      name: 'smelt iron for armour',
      // Smelt in batches of up to 16, once it has all the raw iron it needs (or 8 of it).
      needed: () => ironNeeded(IRON_ARMOUR) > 0 && s.count('raw_iron') > 0 &&
        s.count('raw_iron') >= Math.min(8, ironNeeded(IRON_ARMOUR)),
      run: () => s.smelt('raw_iron', Math.min(16, s.count('raw_iron'), ironNeeded(IRON_ARMOUR)))
    },
    {
      name: 'mine iron for armour',
      // Caves first (iron shows on their walls), otherwise it digs down.
      needed: () => gearMissing(IRON_ARMOUR).length > 0 && s.hasAny(STONE_OR_BETTER) && ironNeeded(IRON_ARMOUR) > s.count('raw_iron'),
      run: () => s.mineIron()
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
    // Floating in water without getting anywhere counts too, goal or not (it floated in a river all night,
    // every walk failing straight away so the path-finder never had a goal).
    const adrift = bot.entity.isInWater && current !== 'get air'
    if ((!bot.pathfinder.goal && !adrift) || s.isSheltered() || current === 'get unstuck' || s.isFighting()) { // (fighting stays put on purpose)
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
      if (enemy.name === 'creeper' && enemy.position.distanceTo(bot.entity.position) < 8) {
        // A creeper blows up 1.5 s after it gets within 3 blocks: start running right now, before the brain
        // has even picked its next goal (it used to stand still that long and got blown up).
        interrupted = true
        if (bot.collectBlock.cancelTask) bot.collectBlock.cancelTask().catch(() => {})
        bot.stopDigging()
        // Sprint straight away from it by itself (planning a path first took too long).
        bot.pathfinder.setGoal(null)
        const me = bot.entity.position
        const away = me.minus(enemy.position)
        away.y = 0
        const dir = away.norm() > 0 ? away.normalize() : away.set(1, 0, 0)
        bot.lookAt(me.offset(dir.x * 5, 1.6, dir.z * 5), true).catch(() => {})
        bot.setControlState('forward', true)
        bot.setControlState('sprint', true)
        bot.setControlState('jump', true)
        return
      }
    }
    interrupted = true
    s.stopFighting() // e.g. hunting a cow when a zombie turns up
    bot.pathfinder.setGoal(null)
    if (bot.collectBlock.cancelTask) bot.collectBlock.cancelTask().catch(() => {})
    bot.stopDigging()
  }, 250)

  async function loop () {
    while (running) {
      await s.tidyInventory().catch(() => {}) // only does something when the inventory is nearly full
      moveHouseToVillage()
      const goal = goalsList.find((g) => (NEVER_PAUSE.includes(g.name) || !learn.isPaused(g.name)) && g.needed())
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
      if (goal.name !== 'stay safe') bot.clearControlStates() // (the creeper alarm above may have left it sprinting)
      interrupted = false
      try {
        await goal.run()
        learn.recordGoal(goal.name, true)
        if (!s.isNight() || goal.name !== 'stay safe') await s.lightUp().catch(() => {})
        // Between jobs, hold the weapon (not a block, food or a crafting table): it looks right and is ready.
        const held = bot.heldItem
        if (!held || !/_(axe|sword|pickaxe|shovel|hoe)$|^shield$/.test(held.name)) await s.equipBestWeapon().catch(() => {})
        failures = 0
      } catch (err) {
        if (interrupted) { // a monster showed up mid-task; not a real failure
          interrupted = false
          continue
        }
        failures++
        console.log(`[brain] "${goal.name}" failed: ${err.message}`)
        learn.recordGoal(goal.name, false)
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
      s.stopFighting()
      if (bot.collectBlock.cancelTask) bot.collectBlock.cancelTask().catch(() => {})
    },
    isRunning: () => running,
    // Everything it wants to do, top to bottom, and whether each still needs doing (for the dashboard and "plan").
    plan: () => goalsList.map((g) => {
      let todo = false
      try { todo = !!g.needed() } catch (err) { }
      return { name: g.name, todo, current: g.name === current }
    }),
    stats: () => ({ fightsWon, fled, ...s.fightStats() }),
    learned: () => learn.summary(),
    setMemory: (m) => { memory = m },
    status: () => current
  }
}

module.exports = { createBrain }
