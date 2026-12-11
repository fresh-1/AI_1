// Runs AIBotV2 through the test course. Usage: node run.js [build] [test names...]
const fs = require('fs')
const mineflayer = require('../node_modules/mineflayer')
const { lane, laneCommands, allCommands } = require('./course')
const CONSOLE = 'E:/Minecraft_Server_261/console_input.txt'
const SERVERLOG = 'E:/Minecraft_Server_261/logs/latest.log'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (t) => { const s = `[${new Date().toLocaleTimeString()}] ${t}`; console.log(s); fs.appendFileSync(__dirname + '/results.log', s + '\n') }

function send (cmds) {
  const fd = fs.openSync(CONSOLE, 'a')
  fs.writeSync(fd, cmds.join('\n') + '\n')
  fs.closeSync(fd)
}
let logPos = fs.statSync(SERVERLOG).size
function newServerLines () {
  const size = fs.statSync(SERVERLOG).size
  if (size < logPos) logPos = 0
  const fd = fs.openSync(SERVERLOG, 'r')
  const buf = Buffer.alloc(size - logPos)
  fs.readSync(fd, buf, 0, buf.length, logPos)
  fs.closeSync(fd)
  logPos = size
  return buf.toString('utf8').split('\n').filter(Boolean)
}
async function query (cmds, wait = 600) {
  newServerLines()
  send(cmds)
  await sleep(wait)
  return newServerLines()
}
async function health () {
  const lines = await query(['data get entity AIBotV2 Health'], 400)
  const m = lines.map((l) => l.match(/AIBotV2 has the following entity data: ([\d.]+)f/)).find(Boolean)
  return m ? Number(m[1]) : null
}
async function food () {
  for (let tries = 0; tries < 4; tries++) {
    const lines = await query(['data get entity AIBotV2 foodLevel'], 700)
    const m = lines.map((l) => l.match(/AIBotV2 has the following entity data: (\d+)\s*$/)).find(Boolean) // (not Health: "20.0f")
    if (m) return Number(m[1])
  }
  return null
}
async function blocksAre (list, name) { // list of [x,y,z]; how many are `name`
  const lines = await query(list.map(([x, y, z]) => `execute if block ${x} ${y} ${z} minecraft:${name}`), 800)
  return lines.filter((l) => l.includes('Test passed')).length
}

const HELMET = '{PersistenceRequired:1b,equipment:{head:{id:"minecraft:leather_helmet",count:1}}}'
const L = (n) => lane(require('./course').LANES[n])
// Each test: lane, where the bot starts, where the tester stands, what to say, how to judge.
const TESTS = {
  pit: { lane: 'pits', bot: [76, 62, L('pits').zc], say: `goto 82 71 ${L('pits').zc}`, goal: [82, 71, L('pits').zc] },
  pocket_stone: { lane: 'pockets', bot: [76, 60, L('pockets').zc], say: `goto 79 71 ${L('pockets').zc}`, goal: [79, 71, L('pockets').zc] },
  pocket_gravel: { lane: 'pockets', bot: [86, 60, L('pockets').zc], say: `goto 89 71 ${L('pockets').zc}`, goal: [89, 71, L('pockets').zc] },
  pocket_water: { lane: 'pockets', bot: [96, 60, L('pockets').zc], say: `goto 99 71 ${L('pockets').zc}`, goal: [99, 71, L('pockets').zc] },
  pillar: { lane: 'pillar', bot: [80, 71, L('pillar').zc], tester: [90.5, 77, L('pillar').zc + 0.5], say: 'come', goal: 'tester', check: 'pillar' },
  cliff_down: { lane: 'cliff', bot: [96, 78, L('cliff').zc], say: `goto 82 71 ${L('cliff').zc}`, goal: [82, 71, L('cliff').zc] },
  cliff_up: { lane: 'cliff', bot: [82, 71, L('cliff').zc], say: `goto 96 78 ${L('cliff').zc}`, goal: [96, 78, L('cliff').zc] },
  gap: { lane: 'gap', bot: [80, 71, L('gap').zc], say: `goto 100 71 ${L('gap').zc}`, goal: [100, 71, L('gap').zc] },
  river: { lane: 'river', bot: [80, 71, L('river').zc], say: `goto 100 71 ${L('river').zc}`, goal: [100, 71, L('river').zc], check: 'dry', area: [88, 93] },
  jump: { lane: 'jump', bot: [82, 91, L('jump').zc], say: `goto 100 71 ${L('jump').zc}`, goal: [100, 71, L('jump').zc], check: 'jumped' },
  trap: { lane: 'trap', bot: [82, 91, L('trap').zc], say: `goto 100 71 ${L('trap').zc}`, goal: [100, 71, L('trap').zc], check: 'nofall' },
  lava: { lane: 'lava', bot: [80, 71, L('lava').zc], say: `goto 100 71 ${L('lava').zc}`, goal: [100, 71, L('lava').zc], check: 'awayFrom', zEdge: L('lava').z0 + 1, xr: [88, 91] },
  // (fire resistance so the test sees what it does; without it the burning would kill it in seconds)
  lava_lake: { lane: 'lavalake', bot: [92, 70, L('lavalake').zc], say: null, goal: null, check: 'outOfLava', empty: true, minH: 1, time: 40000, first: ['effect give AIBotV2 minecraft:fire_resistance 40 0 true'] },
  // in a 3-deep hole with nothing to build with, the hole marked as its night shelter, in the morning:
  // it must get out (before: tried to climb out forever)
  hole_out: { lane: 'field', bot: [80, 67, L('field').zc], say: '_inhole', quiet: true, goal: null, check: 'outOfHole', empty: true, minH: 18, time: 60000,
    first: [`fill 80 67 ${L('field').zc} 80 70 ${L('field').zc} minecraft:air`] },
  // two big branchy oaks in an open clearing beside the course: the whole trees, no floating branch logs
  // giant 2x2 trees: two dark oaks and a giant spruce (about 30 logs each, some much more): every log
  // must come down, nothing left hanging in the air
  giant: { lane: 'field', bot: [118, 71, 35], tester: [130, 100, 35], say: 'get wood 250', quiet: true, goal: null, check: 'treegone', area: [113, 147, 18, 52], time: 420000,
    give: ['stone_axe', 'stone_sword'],
    first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'place feature minecraft:dark_oak 124 71 35', 'place feature minecraft:dark_oak 137 71 28', 'place feature minecraft:mega_spruce 136 71 44'] },
  // the same, with 3 zombies arriving while it cuts: it fights, then goes back and finishes the trees
  giant_horde: { lane: 'field', bot: [118, 71, 35], tester: [130, 100, 35], say: 'get wood 120', quiet: true, minH: 6, goal: null, check: 'treegone', area: [113, 147, 18, 52], time: 480000,
    give: ['stone_axe', 'stone_sword'], during: [/Chopping|Getting/, ['summon minecraft:zombie 140 71 20 ' + HELMET, 'summon minecraft:zombie 142 71 22 ' + HELMET, 'summon minecraft:zombie 115 71 50 ' + HELMET], 25000],
    first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'kill @e[type=minecraft:zombie]', 'place feature minecraft:dark_oak 124 71 35', 'place feature minecraft:dark_oak 137 71 28'] },
  big_oak: { lane: 'field', bot: [118, 71, 35], tester: [130, 100, 35], say: 'get wood 64', quiet: true, goal: null, check: 'treegone', area: [113, 147, 18, 52], time: 300000,
    first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'place feature minecraft:fancy_oak 124 71 35', 'place feature minecraft:fancy_oak 137 71 33'] },
  // a house in an open clearing with a pond and a small brick build in it: it must keep away from both
  house: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', goal: null, check: 'house', area: [113, 147, 18, 52], empty: true, time: 300000,
    give: ['oak_log 26'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 118 68 22 122 70 26 minecraft:water', 'fill 140 71 44 141 73 44 minecraft:stone_bricks'] },
  // the same, but 24 of its planks are taken away while it builds (as when a bridge used them up): it
  // must go out for more logs (2 small oaks in the corner) and still finish the house
  house_short: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', goal: null, check: 'house', area: [113, 147, 18, 52], empty: true, time: 420000,
    give: ['oak_log 26'], during: [/Building a/, ['clear AIBotV2 minecraft:oak_planks 24'], 40000],
    first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 118 68 22 122 70 26 minecraft:water', 'fill 140 71 44 141 73 44 minecraft:stone_bricks',
      'fill 143 74 47 147 76 51 minecraft:oak_leaves', 'fill 144 71 48 144 76 48 minecraft:oak_log', 'fill 114 74 45 118 76 49 minecraft:oak_leaves', 'fill 116 71 47 116 76 47 minecraft:oak_log'] },
  // tree farm: builds its house, gets 6 oak saplings and plants them near it (not on the house or the door
  // path); then every sapling is grown into a tree and it is asked for wood: it cuts a farm tree first
  // and plants a new sapling in its place
  farm: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', then: ['@give oak_sapling 6', 'plant', '@grow', '@give oak_sapling 3', 'get wood 5'], goal: null, check: 'farm', area: [113, 147, 18, 52], empty: true, time: 600000,
    give: ['oak_log 26'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 118 68 22 122 70 26 minecraft:water', 'fill 140 71 44 141 73 44 minecraft:stone_bricks'] },
  // store: builds its house, then is given stone, dirt, raw iron and string and puts away what it doesn't
  // need: the chest gets the string, the raw iron and the stone/dirt over 32; tools and food stay on it
  store: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', then: ['@give cobblestone 64', '@give dirt 50', '@give raw_iron 5', '@give string 4', '@give bread 6', 'store'], goal: null, check: 'store', area: [113, 147, 18, 52], empty: true, time: 420000,
    give: ['oak_log 26', 'stone_axe 1'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 118 68 22 122 70 26 minecraft:water', 'fill 140 71 44 141 73 44 minecraft:stone_bricks'] },
  // cooking: builds a house, gets raw beef and chicken and 8 cobblestone, 'cook': puts a furnace in the house and cooks it all
  cook_house: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', then: ['@give beef 6', '@give chicken 3', '@give cobblestone 8', 'cook'], goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 420000,
    wantInv: { cooked_beef: 6, cooked_chicken: 3 }, noInv: ['beef', 'chicken'], wantBlock: 'furnace', reply: /Done! I cooked/,
    give: ['oak_log 26', 'stone_axe 1'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block'] },
  // cooking away from home: no house; raw porkchop, 8 cobblestone and 3 logs; makes a furnace, cooks, takes the furnace back
  cook_field: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'cook', goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 180000,
    wantInv: { cooked_porkchop: 5, furnace: 1 }, noInv: ['porkchop'], noBlock: 'furnace', reply: /Done! I cooked/,
    give: ['porkchop 5', 'cobblestone 8', 'oak_log 3', 'stone_pickaxe 1'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt', 'fill 113 70 18 147 70 52 minecraft:grass_block'] },
  // 'get food' with cows around and 8 cobblestone: hunts, then cooks the beef
  food_cook: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'get food', goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 300000,
    wantInv: { cooked_beef: 2 }, noInv: ['beef'], reply: /Done! I cooked/,
    give: ['stone_axe 1', 'cobblestone 8', 'oak_log 3'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt', 'fill 113 70 18 147 70 52 minecraft:grass_block',
      'kill @e[type=minecraft:cow]', 'summon minecraft:cow 134 71 40', 'summon minecraft:cow 136 71 42', 'summon minecraft:cow 120 71 30', 'summon minecraft:cow 132 71 28'] },
  // bow: 3 string given; feathers from 3 chickens, flint from a row of gravel; crafts a bow and arrows
  bow_make: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'make bow', goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 420000,
    wantInv: { bow: 1, arrow: 4 }, reply: /Done! I have a bow|bow but no arrows/,
    give: ['string 3', 'oak_log 4', 'stone_axe 1', 'stone_shovel 1'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt', 'fill 113 70 18 147 70 52 minecraft:grass_block',
      'fill 132 71 40 137 71 40 minecraft:gravel', 'kill @e[type=minecraft:chicken]', 'summon minecraft:chicken 120 71 30', 'summon minecraft:chicken 121 71 44', 'summon minecraft:chicken 138 71 30', 'summon minecraft:chicken 136 71 46'] },
  // water bucket: 3 iron given, a pool nearby: crafts a bucket and fills it
  bucket_make: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'bucket', goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 120000,
    wantInv: { water_bucket: 1 }, reply: /Done! I have a water bucket/,
    give: ['iron_ingot 3', 'oak_log 2'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt', 'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 118 68 22 122 70 26 minecraft:water'] },
  // a 34-block fall with a water bucket: water poured before landing, taken back after
  mlg: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: null, goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 20000, minH: 16,
    wantInv: { water_bucket: 1 }, noBlock: 'water',
    give: ['water_bucket 1', 'stone_axe 1'], pre: ['tp AIBotV2 126.5 105 36.5'], first: ['fill 113 71 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt', 'fill 113 70 18 147 70 52 minecraft:grass_block'] },
  // set on fire (fire under it): water puts it out, taken back after
  fire: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: null, goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 20000, minH: 15,
    wantInv: { water_bucket: 1 }, noBlock: 'water',
    give: ['water_bucket 1', 'stone_axe 1'], pre: ['setblock 126 71 36 minecraft:fire'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt', 'fill 113 70 18 147 70 52 minecraft:grass_block'] },
  // spare gear: builds a house, 'spare' (makes a spare stone pickaxe and axe, puts them, a spare helmet and
  // food in the chest), then it dies by the house: it takes the spare gear back and wears the helmet
  spare_death: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 420000,
    then: ['@give cobblestone 8', '@give cooked_beef 16', '@give iron_helmet 1', 'spare', '@cmd spawnpoint AIBotV2 126 71 31', '@cmd tp AIBotV2 142.5 71 46.5', '@cmd kill AIBotV2'],
    wantInv: { stone_pickaxe: 1, stone_axe: 1, iron_helmet: 1, cooked_beef: 1 }, reply: /Got my spare gear|chest had no spare/,
    give: ['oak_log 26', 'stone_axe 1', 'stone_pickaxe 1'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block'] },
  // same, then in the day it goes back to where it died for its own things (2 pickaxes and 2 axes after)
  spare_back: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 200000,
    then: ['@give cobblestone 8', '@give cooked_beef 16', 'spare', '@cmd spawnpoint AIBotV2 126 71 31', '@cmd tp AIBotV2 142.5 71 46.5', '@cmd kill AIBotV2'],
    wantInv: { stone_pickaxe: 2, stone_axe: 2 },
    give: ['oak_log 26', 'stone_axe 1', 'stone_pickaxe 1'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block'] },
  // torches: builds a house, then 'torches' with 6 logs: charcoal in the house furnace, 7 torches round the house
  torch_house: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', then: ['@give oak_log 6', '@give cobblestone 8', 'torches'], goal: null, check: 'items', area: [113, 147, 18, 52], empty: true, time: 480000,
    wantInv: {}, torchesMin: 7, reply: /Done! My house is lit|still dark/,
    give: ['oak_log 26', 'stone_axe 1'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block'] },
  // builds a house, then gets wool from the 7 sheep around (6 white; no wool given), makes a bed, and sleeps in it at dusk
  bed: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'build house', then: ['bed'], goal: null, check: 'bed', area: [113, 147, 18, 52], empty: true, time: 540000,
    give: ['oak_log 26'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 60 18 147 69 52 minecraft:dirt',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'kill @e[type=minecraft:sheep]', 'summon minecraft:sheep 140 71 22 {Color:0b}', 'summon minecraft:sheep 142 71 24 {Color:0b}',
      'summon minecraft:sheep 116 71 48 {Color:0b}', 'summon minecraft:sheep 118 71 50 {Color:14b}', 'summon minecraft:sheep 141 71 46 {Color:0b}', 'summon minecraft:sheep 143 71 47 {Color:0b}', 'summon minecraft:sheep 117 71 22 {Color:0b}'] },
  // iron: 8 iron ore 10 down under stone, a little stone at the top to see; it has a stone pickaxe and 8 logs
  iron: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'iron', goal: null, check: 'iron', area: [113, 147, 18, 52], empty: true, time: 480000,
    give: ['stone_pickaxe 1', 'oak_log 8'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 52 18 147 69 52 minecraft:stone',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 113 66 18 147 69 52 minecraft:dirt', 'fill 132 59 38 133 60 39 minecraft:iron_ore'] },
  // iron with 2 coal on it: makes 8 torches and puts them on its steps down (and still closes the steps)
  iron_torch: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'iron', goal: null, check: 'iron', area: [113, 147, 18, 52], empty: true, time: 480000, torchesBelow: 1,
    give: ['stone_pickaxe 1', 'oak_log 8', 'coal 2'], first: ['fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 52 18 147 69 52 minecraft:stone',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 113 66 18 147 69 52 minecraft:dirt', 'fill 132 54 38 133 55 39 minecraft:iron_ore'] },
  // iron armour: 27 iron ore in 3 veins underground (24 needed); helmet, chestplate, leggings, boots worn
  armour: { lane: 'field', bot: [126, 71, 36], tester: [130, 100, 35], say: 'armour', goal: null, check: 'armour', area: [113, 147, 18, 52], empty: true, time: 1200000,
    give: ['stone_pickaxe 1', 'oak_log 10'], during: [/Mining/, ['time set 1000'], 420000], first: ['time set 1000', 'fill 113 71 18 147 90 52 minecraft:air', 'fill 113 91 18 147 110 52 minecraft:air', 'fill 113 52 18 147 69 52 minecraft:stone',
      'fill 113 70 18 147 70 52 minecraft:grass_block', 'fill 113 66 18 147 69 52 minecraft:dirt', 'fill 132 59 38 134 60 40 minecraft:iron_ore', 'fill 120 58 30 121 59 31 minecraft:iron_ore', 'fill 138 58 28 138 58 28 minecraft:iron_ore'] },
  canyon_jump: { lane: 'canyon', bot: [80, 71, L('canyon').zc], say: `goto 98 49 ${L('canyon').zc}`, goal: [98, 49, L('canyon').zc], check: 'nofall', time: 120000 },
  ravine: { lane: 'ravine', bot: [80, 71, L('ravine').zc + 1], say: `goto 100 71 ${L('ravine').zc + 1}`, goal: [100, 71, L('ravine').zc + 1], check: 'awayFrom', zEdge: L('ravine').z0 + 1, xr: [85, 95] },
  wall: { lane: 'wall', bot: [80, 71, L('wall').zc], say: `goto 100 71 ${L('wall').zc}`, goal: [100, 71, L('wall').zc], check: 'inLaneNoHole' },
  wall2: { lane: 'wall', bot: [86, 71, L('wall').z0], say: `goto 100 71 ${L('wall').z1}`, goal: [100, 71, L('wall').z1], check: 'inLaneNoHole' },
  tools: { lane: 'crafting', bot: [74, 71, L('crafting').zc], say: 'make tools', goal: null, check: 'tools', empty: true, time: 300000 },
  wood_all: { lane: 'trees', bot: [98, 71, L('trees').z0], say: 'get wood 60', goal: null, check: 'wood', all: true, xs: [94, 103] },
  wood_tall: { lane: 'trees', bot: [101, 71, L('trees').z0], say: 'get wood 60', goal: null, check: 'wood', all: true, xs: [99, 103] },
  wood: { lane: 'trees', bot: [74, 71, L('trees').zc], say: 'get wood 10', goal: null, check: 'wood' },
  // Swimming (empty inventory: no blocks to bridge with, so it has to swim)
  lake: { lane: 'lake', bot: [76, 71, L('lake').zc], say: `goto 108 71 ${L('lake').zc}`, goal: [108, 71, L('lake').zc], empty: true, time: 90000 },
  dive: { lane: 'dive', bot: [76, 71, L('dive').zc], say: `goto 108 71 ${L('dive').zc}`, goal: [108, 71, L('dive').zc], empty: true, time: 90000 },
  ledge: { lane: 'ledge', bot: [76, 71, L('ledge').zc], say: `goto 105 72 ${L('ledge').zc}`, goal: [105, 72, L('ledge').zc], empty: true, time: 90000 },
  // dropped in the middle of the flooded tunnel with no command: it must notice the air running out and get out
  tunnel_air: { lane: 'tunnel', bot: [92, 62, L('tunnel').zc], say: null, goal: null, check: 'breathe', empty: true, minH: 18, time: 45000 },
  tunnel: { lane: 'tunnel', bot: [73, 71, L('tunnel').zc], say: `goto 110 71 ${L('tunnel').zc}`, goal: [110, 71, L('tunnel').zc], empty: true, time: 120000 },
  // Staying alive. Mobs wear a helmet so the sun doesn't burn them.
  zombie: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'zombie', minH: 8, time: 60000,
    pre: [`summon minecraft:zombie 92 71 ${L('arena').zc} ${HELMET}`] },
  skeleton: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'skeleton', minH: 6, time: 60000,
    pre: [`summon minecraft:skeleton 89 71 ${L('arena').zc} ${HELMET}`] },
  creeper: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'creeper', minH: 12, time: 60000,
    pre: [`summon minecraft:creeper 88 71 ${L('arena').zc} {PersistenceRequired:1b}`] },
  // Advanced combat (Faze: spacing, crits, crowds, edges)
  three_zombies: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'zombie', minH: 6, time: 90000,
    pre: [0, 1, 2].map((k) => `summon minecraft:zombie ${90 + k * 2} 71 ${L('arena').z0 + 1 + k} ${HELMET}`) },
  far_skeleton: { lane: 'arena', bot: [74, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'skeleton', minH: 8, time: 60000,
    pre: [`summon minecraft:skeleton 90 71 ${L('arena').zc} ${HELMET}`] },
  creeper_zombie: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'zombie|creeper', minH: 8, time: 80000,
    pre: [`summon minecraft:creeper 90 71 ${L('arena').z0 + 1} {PersistenceRequired:1b}`, `summon minecraft:zombie 92 71 ${L('arena').z1 - 1} ${HELMET}`] },
  spider: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'spider', minH: 8, time: 60000,
    pre: [`summon minecraft:spider 90 71 ${L('arena').zc} {PersistenceRequired:1b}`] },
  baby_zombie: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'zombie', minH: 8, time: 60000,
    pre: [`summon minecraft:zombie 90 71 ${L('arena').zc} {IsBaby:1b,PersistenceRequired:1b,equipment:{head:{id:"minecraft:leather_helmet",count:1}}}`] },
  edge_fight: { lane: 'ravine', bot: [80, 71, L('ravine').z0 + 2], say: null, give: ['stone_axe'], check: 'mob', mob: 'zombie', minH: 8, time: 60000, edge: true,
    pre: [`summon minecraft:zombie 92 71 ${L('ravine').z1} ${HELMET}`] },
  // With a shield (Faze allowed /give for this: a shield needs iron, which the bot can't get yet)
  // bow: skeleton and creeper shot from range (arrows used), then the axe up close
  bow_skeleton: { lane: 'arena', bot: [74, 71, L('arena').zc], say: null, give: ['stone_axe', 'bow', 'arrow 16'], check: 'mob', mob: 'skeleton', minH: 8, time: 60000, shots: 1,
    pre: [`summon minecraft:skeleton 92 71 ${L('arena').zc} ${HELMET}`] },
  bow_creeper: { lane: 'arena', bot: [74, 71, L('arena').zc], say: null, give: ['stone_axe', 'bow', 'arrow 16'], check: 'mob', mob: 'creeper', minH: 12, time: 60000, shots: 1,
    pre: [`summon minecraft:creeper 90 71 ${L('arena').zc}`] },
  // a villager in the line of the shot: it must not be hit
  bow_villager: { lane: 'arena', bot: [74, 71, L('arena').zc], say: null, give: ['stone_axe', 'bow', 'arrow 16'], check: 'mob', mob: 'skeleton', minH: 6, time: 70000, villager: true,
    pre: [`summon minecraft:skeleton 92 71 ${L('arena').zc} ${HELMET}`, `summon minecraft:villager 83 71 ${L('arena').zc} {NoAI:1b,PersistenceRequired:1b,Invulnerable:0b}`] },
  shield_skeleton: { lane: 'arena', bot: [74, 71, L('arena').zc], say: null, give: ['stone_axe', 'shield'], check: 'mob', mob: 'skeleton', minH: 8, time: 60000,
    pre: [`summon minecraft:skeleton 90 71 ${L('arena').zc} ${HELMET}`] },
  shield_creeper: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe', 'shield'], check: 'mob', mob: 'creeper', minH: 12, time: 60000,
    pre: [`summon minecraft:creeper 88 71 ${L('arena').zc} {PersistenceRequired:1b}`] },
  shield_three_zombies: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe', 'shield'], check: 'mob', mob: 'zombie', minH: 6, time: 90000,
    pre: [0, 1, 2].map((k) => `summon minecraft:zombie ${90 + k * 2} 71 ${L('arena').z0 + 1 + k} ${HELMET}`) },
  two_zombies: { lane: 'arena', bot: [76, 71, L('arena').zc], say: null, give: ['stone_axe'], check: 'mob', mob: 'zombie', minH: 6, time: 80000,
    pre: [`summon minecraft:zombie 92 71 ${L('arena').z0 + 1} ${HELMET}`, `summon minecraft:zombie 94 71 ${L('arena').z1 - 1} ${HELMET}`] },
  eat: { lane: 'farm', bot: [76, 71, L('farm').zc], say: null, give: ['bread 8'], check: 'food', time: 40000, hungry: true, foodTo: 12 },
  hunger: { lane: 'farm', bot: [76, 71, L('farm').zc], say: null, give: ['stone_axe'], check: 'food', time: 150000, hungry: true,
    pre: [90, 96, 102].map((x) => `summon minecraft:cow ${x} 71 ${L('farm').zc}`) },
  hurt_hungry: { lane: 'farm', bot: [76, 71, L('farm').zc], say: null, give: ['stone_axe'], check: 'food', time: 150000, hungry: true, hurt: true,
    pre: [88, 94, 100, 106].map((x) => `summon minecraft:cow ${x} 71 ${L('farm').zc}`) },
  night: { lane: 'field', bot: [90, 71, L('field').zc], say: null, check: 'night', time: 60000 },
  working_night: { lane: 'trees', bot: [74, 71, L('trees').zc], say: 'get wood 10', check: 'night', time: 60000 },
  cave: { lane: 'cave', bot: [80, 71, L('cave').z0 + 3], say: `goto 100 71 ${L('cave').z0 + 3}`, goal: [100, 71, L('cave').z0 + 3], check: 'noCave', zr: [L('cave').z0 + 2, L('cave').z0 + 4], xr: [86, 94] }
}

async function main () {
  const args = process.argv.slice(2)
  if (args[0] === 'build') {
    const cmds = allCommands()
    for (let i = 0; i < cmds.length; i += 20) { send(cmds.slice(i, i + 20)); await sleep(1500) }
    log(`Built the course (${cmds.length} commands)`)
    args.shift()
    if (!args.length) return
  }
  const names = args.length ? args : Object.keys(TESTS)
  const tester = mineflayer.createBot({ host: 'localhost', port: 25566, username: 'TestPlayer', version: '26.1', auth: 'offline' })
  await new Promise((resolve) => tester.once('spawn', resolve))
  let lastReply = null
  let replies = []
  tester.on('messagestr', (m) => { if (m.startsWith('<AIBotV2>')) { lastReply = m; replies.push(m); log('  ' + m) } })
  send(['gamemode creative TestPlayer'])
  const results = []
  for (const name of names) {
    const t = TESTS[name]
    log(`=== ${name} ===`)
    tester.chat('stop')
    await sleep(800)
    const l = L(t.lane)
    { const tp0 = t.tester || [t.bot[0] + 4, 79, l.z0 - 1 + 0.5]; send([`tp TestPlayer ${tp0[0]} ${tp0[1]} ${tp0[2]}`]); await sleep(2500) } // load the area before changing it
    send([`kill @e[type=!minecraft:player,x=69,y=40,z=${l.z0 - 1},dx=43,dy=60,dz=8]`, 'time set 1000', 'weather clear'])
    const cmds = laneCommands(t.lane)
    send(cmds); await sleep(1500)
    const tp = t.tester || [t.bot[0] + 4, 79, l.z0 - 1 + 0.5] // stand on the lane wall
    send([...(t.first || []), `tp TestPlayer ${tp[0]} ${tp[1]} ${tp[2]}`, `tp AIBotV2 ${t.bot[0] + 0.5} ${t.bot[1]} ${t.bot[2] + 0.5}`,
      'effect give AIBotV2 minecraft:instant_health 1 10 true', 'effect give AIBotV2 minecraft:saturation 1 10 true',
      'clear AIBotV2', ...(t.empty ? [] : ['give AIBotV2 minecraft:stone_pickaxe', 'give AIBotV2 minecraft:oak_planks 64', 'give AIBotV2 minecraft:dirt 64'])])
    await sleep(1500)
    send([...(t.give || []).map((g) => `give AIBotV2 minecraft:${g}`), ...(t.pre || [])])
    if (t.hungry) send(['effect give AIBotV2 minecraft:hunger 30 120 true'])
    await sleep(2000)
    if (t.hurt) send(['effect give AIBotV2 minecraft:instant_damage 1 1 true']) // 12 damage: health 8
    if (t.hungry) { for (let i = 0; i < 80 && ((await food()) || 20) > (t.foodTo || 6); i++) await sleep(250); send(['effect clear AIBotV2 minecraft:hunger']) }
    const foodStart = t.check === 'food' ? await food() : null
    const Vec3w = require('../node_modules/vec3')
    const countLogs = (x0, x1) => { let n = 0; for (let x = x0; x <= x1; x++) for (let y = 71; y <= 90; y++) for (let z = l.z0; z <= l.z1; z++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /_log$/.test(b.name)) n++ } return n }
    const treeLogsBefore = t.check === 'wood' ? countLogs(71, 103) : 0
    lastReply = null; replies = []
    let duringSent = false
    let farmBefore = []
    const started = Date.now()
    // night: remember every block of the lane (ground only when it is also chopping trees)
    const snapTop = t.say ? 70 : 78
    const snap = () => { const m = new Map(); for (let x = 70; x <= 110; x++) for (let z = l.z0; z <= l.z1; z++) for (let y = 62; y <= snapTop; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); m.set(`${x} ${y} ${z}`, b ? b.name : '?') } return m }
    const before = t.check === 'night' ? snap() : null
    if (t.check === 'house' || t.check === 'bed' || t.check === 'farm' || t.check === 'store' || t.check === 'items') { tester.chat('_nohouse'); await sleep(500) }
    if (t.say) tester.chat(t.say)
    if (t.check === 'night') send(['time set 13000'])
    const mobRe = new RegExp(`^(${t.mob})$`)
    const mobsLeft = () => Object.values(tester.entities).filter((e) => mobRe.test(e.name || '') && e.position.z >= l.z0 && e.position.z <= l.z1 + 1 && e.position.x >= 69 && e.position.x <= 111).length
    const botPos = () => { const e = tester.players.AIBotV2 && tester.players.AIBotV2.entity; return e ? e.position.clone() : null }
    let nightPhase = 0; let sheltered = null; let cameOut = false
    let thenAt = 0; let eveningAt = 0; let slept = false
    const trace = []
    const chase = []
    let minHealth = 20
    let n = 0
    while (Date.now() - started < (t.time || (t.all ? 240000 : 150000))) {
      await sleep(500)
      const e = tester.players.AIBotV2 && tester.players.AIBotV2.entity
      if (e) trace.push(e.position.clone())
      // something done to it in the middle of the job (e.g. planks taken away once it starts building)
      if (t.during && !duringSent && replies.some((m) => t.during[0].test(m))) { duringSent = true; await sleep(t.during[2] || 4000); send(t.during[1]); log('  (taken away: ' + t.during[1].join(', ') + ')') }
      // walking smoothness while chasing an animal: distance to the nearest cow with each sample
      if (e && t.check === 'food' && t.pre) {
        const cows = Object.values(tester.entities).filter((c) => c.name === 'cow')
        chase.push({ p: e.position.clone(), cow: cows.length ? Math.min(...cows.map((c) => c.position.distanceTo(e.position))) : 99 })
      }
      if (++n % 3 === 0) { const h = await health(); if (h !== null) minHealth = Math.min(minHealth, h) }
      // more commands, one after each "Done!" (e.g. build house, then bed)
      if (t.then && lastReply && /Done!/.test(lastReply) && thenAt < t.then.length) {
        // "@give item n" and "@grow" are done by the tester, then straight on to the next one
        while (thenAt < t.then.length && t.then[thenAt].startsWith('@')) {
          const step = t.then[thenAt++]
          if (step.startsWith('@give ')) { const [, item, n] = step.split(' '); send([`give AIBotV2 minecraft:${item} ${n}`]); await sleep(1500) }
          if (step.startsWith('@cmd ')) { send([step.slice(5)]); await sleep(1500) }
          if (step === '@grow') {
            const a = t.area; farmBefore = []
            for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) for (let y = 70; y <= 76; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /_sapling$/.test(b.name)) farmBefore.push(new Vec3w(x, y, z)) }
            log(`  saplings planted: ${farmBefore.length} (${farmBefore.map((p) => `${p.x} ${p.y} ${p.z}`).join(', ')})`)
            send(farmBefore.map((p) => `setblock ${p.x} ${p.y} ${p.z} minecraft:air`)); await sleep(500)
            send(farmBefore.map((p) => `place feature minecraft:oak ${p.x} ${p.y} ${p.z}`)); await sleep(3000)
          }
        }
        if (thenAt < t.then.length) tester.chat(t.then[thenAt++])
        lastReply = null; continue
      }
      // bed: after the last Done!, make it evening and watch for it lying in its bed
      if (t.check === 'bed' && lastReply && /Done!/.test(lastReply) && !eveningAt) { eveningAt = Date.now(); send(['time set 12000']) }
      if (t.check === 'bed' && eveningAt) {
        const e2 = tester.players.AIBotV2 && tester.players.AIBotV2.entity
        if (e2 && e2.metadata && e2.metadata[6] === 2) { slept = true; await sleep(2000); send(['time set 1000']); await sleep(1500); break }
        if (Date.now() - eveningAt > 90000) break
        if (/couldn't/.test(lastReply)) break
        continue
      }
      if (t.reply && lastReply) { if (t.reply.test(lastReply) || /couldn't/.test(lastReply)) { await sleep(1500); break } continue }
      if (t.say && lastReply && /I'm at|I'm here|couldn't|Got \d|I got|No trees|Done!|I wear iron/.test(lastReply) && t.check !== 'night') break
      if (t.check === 'mob' && n > 4 && mobsLeft() === 0) { await sleep(1000); break }
      if (t.check === 'food' && n % 4 === 0 && (await food() || 0) >= 14) break
      if (t.check === 'night' && n % 2 === 0) {
        const p = botPos()
        if (nightPhase === 0 && p && p.y < 69) {
          const lid = tester.blockAt(new Vec3w(Math.floor(p.x), Math.floor(p.y) + 2, Math.floor(p.z)))
          if (lid && lid.boundingBox === 'block') { sheltered = `in the ground at y ${Math.floor(p.y)}, lid ${lid.name}`; nightPhase = 1; await sleep(4000); send(['time set 1000']) }
        } else if (nightPhase === 1 && p && p.y >= 70.9) { cameOut = true; await sleep(3000); break }
      }
      if (t.all && n % 6 === 0 && countLogs(t.xs[0], t.xs[1]) === 0) { await sleep(3000); break }
      if (t.check === 'treegone' && n % 6 === 0) { const a = t.area; let left = 0; for (let x = a[0]; x <= a[1] && !left; x++) for (let z = a[2]; z <= a[3] && !left; z++) for (let y = 71; y <= 110; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /_log$/.test(b.name)) { left++; break } } if (!left) { await sleep(3000); break } }
    }
    const secs = Math.round((Date.now() - started) / 1000)
    await sleep(300)
    { const e = tester.players.AIBotV2 && tester.players.AIBotV2.entity; if (e) trace.push(e.position.clone()) } // where it ended, after its reply
    const end = trace[trace.length - 1]
    const goal = !t.goal ? null : t.goal === 'tester' ? tester.entity.position : { x: t.goal[0] + 0.5, y: t.goal[1], z: t.goal[2] + 0.5 }
    const dist = !goal ? 0 : end ? Math.hypot(end.x - goal.x, end.z - goal.z) : 99
    const dy = !goal ? 0 : end ? Math.abs(end.y - goal.y) : 99
    let pass = (!!lastReply || t.all || t.quiet || !t.say || t.check === 'night') && !/couldn't/.test(lastReply) && dist <= 3.5 && dy <= 2.5 && minHealth >= (t.minH !== undefined ? t.minH : t.hurt ? 1 : 10)
    const notes = [`${secs}s`, `ended ${end ? `${end.x.toFixed(0)} ${end.y.toFixed(0)} ${end.z.toFixed(0)}` : '?'}`, `min health ${minHealth}`]
    if (t.check === 'pillar') {
      const Vec3 = require('../node_modules/vec3')
      const intact = [71, 72, 73, 74, 75, 76].filter((y) => (tester.blockAt(new Vec3(90, y, l.zc)) || {}).name === 'stone').length
      notes.push(`pillar blocks left ${intact}/6`)
      if (intact < 6) pass = false
    }
    if (t.check === 'dry') {
      const wet = trace.some((p) => p.x >= t.area[0] && p.x <= t.area[1] + 1 && p.y < 70.9)
      notes.push(wet ? 'swam (did not bridge)' : 'bridged (stayed dry)')
      if (wet) pass = false
    }
    if (t.check === 'outOfLava') {
      const out = end && (end.x < 79.7 || end.x > 105.3) && end.y >= 70.9
      notes.push(out ? 'got out onto land' : 'STILL IN THE LAVA')
      if (!out) pass = false
    }
    if (t.check === 'outOfHole') {
      const out = end && end.y >= 70.9
      notes.push(out ? 'got out of the hole' : 'STILL IN THE HOLE')
      if (!out) pass = false
    }
    if (t.check === 'iron') {
      let oreLeft = 0; for (let x = 132; x <= 133; x++) for (let y = 59; y <= 60; y++) for (let z = 38; z <= 39; z++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /iron_ore/.test(b.name)) oreLeft++ }
      const e3 = tester.players.AIBotV2 && tester.players.AIBotV2.entity
      const off = e3 && e3.equipment && e3.equipment[1] ? e3.equipment[1].name : 'nothing'
      // its steps down closed again: no hole 2+ deep left in the field's ground
      let holes = 0; const a = t.area
      for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) { const b1 = tester.blockAt(new Vec3w(x, 70, z)); const b2 = tester.blockAt(new Vec3w(x, 69, z)); if (b1 && b2 && b1.boundingBox === 'empty' && b2.boundingBox === 'empty') { holes++; if (holes <= 4) notes.push(`hole at ${x} 70 ${z}`) } }
      notes.push(`ore left ${oreLeft}/8, off hand ${off}, back up ${end && end.y >= 69.9 ? 'yes' : 'no'}, open holes ${holes}, reply: ${lastReply}`)
      if (!/Done! I have an iron pickaxe/.test(lastReply || '') || off !== 'shield' || !(end && end.y >= 69.9) || holes > 0) pass = false
    }
    if (t.check === 'armour') {
      const e3 = tester.players.AIBotV2 && tester.players.AIBotV2.entity
      const worn = e3 && e3.equipment ? [2, 3, 4, 5].map((k) => (e3.equipment[k] || {}).name || '-') : []
      let holes = 0; const a = t.area
      for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) { const b1 = tester.blockAt(new Vec3w(x, 70, z)); const b2 = tester.blockAt(new Vec3w(x, 69, z)); if (b1 && b2 && b1.boundingBox === 'empty' && b2.boundingBox === 'empty') { holes++; if (holes <= 4) notes.push(`hole at ${x} 70 ${z}`) } }
      notes.push(`wears ${worn.join(', ')}, back up ${end && end.y >= 69.9 ? 'yes' : 'no'}, open holes ${holes}, reply: ${lastReply}`)
      if (!/Done! I wear a full set/.test(lastReply || '') || worn.filter((n) => /^iron_/.test(n)).length < 4 || !(end && end.y >= 69.9) || holes > 0) pass = false
    }
    if (t.check === 'bed') {
      let beds = 0; const a = t.area
      for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) { const b = tester.blockAt(new Vec3w(x, 71, z)); if (b && /_bed$/.test(b.name)) beds++ }
      notes.push(`bed blocks ${beds}, slept in it ${slept ? 'yes' : 'no'}, reply: ${lastReply}`)
      if (beds !== 2 || !slept) pass = false
    }
    if (t.check === 'house') {
      const a = t.area; const found = {}; const at = {}
      for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) for (let y = 70; y <= 80; y++) {
        const b = tester.blockAt(new Vec3w(x, y, z)); if (!b) continue
        const k = /_planks$/.test(b.name) ? 'planks' : /_door$/.test(b.name) ? 'door' : /_fence$/.test(b.name) ? 'fence' : b.name === 'chest' ? 'chest' : b.name === 'crafting_table' ? 'table' : /^(dirt|cobblestone)$/.test(b.name) && y > 70 ? 'scaffold' : null
        if (k) { found[k] = (found[k] || 0) + 1; at[k] = at[k] || new Vec3w(x, y, z) }
      }
      notes.push(`planks ${found.planks || 0}, door ${found.door ? 'yes' : 'no'}, windows ${found.fence || 0}, chest ${found.chest ? 'yes' : 'no'}, table ${found.table ? 'yes' : 'no'}, scaffold left ${found.scaffold || 0}`)
      let ok = (found.planks || 0) >= 68 && found.door && (found.fence || 0) >= 3 && found.chest && found.table && !found.scaffold
      if (at.chest) {
        const dw = at.chest.distanceTo(new Vec3w(120, 70, 24)); const db = at.chest.distanceTo(new Vec3w(140.5, 72, 44))
        notes.push(`from the pond ${dw.toFixed(0)}, from the bricks ${db.toFixed(0)}`)
        if (dw < 8 || db < 12) ok = false
        // a roof over the inside: the 3x3 above the chest row
        let roof = 0; for (let x = at.chest.x - 3; x <= at.chest.x + 1; x++) for (let z = at.chest.z - 4; z <= at.chest.z + 1; z++) for (let y = 73; y <= 76; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /_planks$/.test(b.name) && y === at.chest.y + 3) roof++ }
        notes.push(`roof blocks ${roof}`); if (roof < 25) ok = false
      }
      notes.push(`reply: ${lastReply}`)
      if (!ok) pass = false
    }
    if (t.torchesBelow) {
      const a = t.area; let k = 0
      for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) for (let y = 50; y <= 68; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /^(wall_)?torch$/.test(b.name)) k++ }
      notes.push(`torches underground ${k}`)
      if (k < t.torchesBelow) pass = false
    }
    if (t.check === 'items') {
      let invText = ''
      for (let k = 0; k < 4 && !/AIBotV2 has the following entity data: \[/.test(invText); k++) invText = (await query(['data get entity AIBotV2 Inventory'], 1500)).join(' ')
      invText += ' ' + (await query(['data get entity AIBotV2 equipment'], 1500)).join(' ') // (worn armour and the off hand are kept apart)
      const inv = {}; for (const m of invText.match(/id: "minecraft:\w+", count: \d+/g) || []) { const [, n, c] = m.match(/minecraft:(\w+)", count: (\d+)/); inv[n] = (inv[n] || 0) + +c }
      const bad = []
      for (const [n, c] of Object.entries(t.wantInv || {})) if ((inv[n] || 0) < c) bad.push(`${n} ${inv[n] || 0}/${c}`)
      for (const n of t.noInv || []) if (inv[n]) bad.push(`still ${n} ${inv[n]}`)
      const a = t.area; const blocks = (name) => { let k = 0; for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) for (let y = 66; y <= 80; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && b.name === name) k++ } return k }
      if (t.wantBlock && !blocks(t.wantBlock)) bad.push(`no ${t.wantBlock} placed`)
      if (t.noBlock && blocks(t.noBlock)) bad.push(`${t.noBlock} left standing`)
      if (t.reply && !replies.some((m) => t.reply.test(m))) bad.push('no reply ' + t.reply)
      if (t.torchesMin) { const k = blocks('torch') + blocks('wall_torch'); notes.push(`torches up ${k}`); if (k < t.torchesMin) bad.push(`torches ${k}/${t.torchesMin}`) }
      notes.push(`has ${Object.entries(t.wantInv || {}).map(([n]) => `${n} ${inv[n] || 0}`).join(', ')}`, bad.length ? 'WRONG: ' + bad.join('; ') : 'all ok', `reply: ${lastReply}`)
      if (bad.length) pass = false
    }
    if (t.check === 'store') {
      const a = t.area; let chest = null
      for (let x = a[0]; x <= a[1] && !chest; x++) for (let z = a[2]; z <= a[3] && !chest; z++) { const b = tester.blockAt(new Vec3w(x, 71, z)); if (b && b.name === 'chest') chest = b.position }
      let lines = []
      for (let k = 0; chest && k < 4 && !/has the following block data/.test(lines.join(' ')); k++) lines = await query([`data get block ${chest.x} ${chest.y} ${chest.z} Items`], 1500)
      const items = (lines.join(' ').match(/id: "minecraft:(\w+)", count: (\d+)/g) || []).map((m) => m.match(/minecraft:(\w+)", count: (\d+)/)).map((m) => [m[1], +m[2]])
      const inChest = {}; for (const [n, c] of items) inChest[n] = (inChest[n] || 0) + c
      let invText = ''
      for (let k = 0; k < 4 && !/AIBotV2 has the following entity data: \[/.test(invText); k++) invText = (await query(['data get entity AIBotV2 Inventory'], 1500)).join(' ')
      notes.push(`chest: ${Object.entries(inChest).map(([n, c]) => `${n} ${c}`).join(', ') || 'empty'}`, `reply: ${lastReply}`)
      if (!inChest.raw_iron || (inChest.cobblestone || 0) < 32 || (inChest.dirt || 0) < 18 || inChest.bread || inChest.stone_axe || !/stone_axe/.test(invText) || !/Done! I put/.test(lastReply || '')) pass = false
    }
    if (t.check === 'farm') {
      // where the saplings went: never in or close around the house, nor in front of its door
      let bad = 0; let chest = null
      const a = t.area
      for (let x = a[0]; x <= a[1] && !chest; x++) for (let z = a[2]; z <= a[3] && !chest; z++) { const b = tester.blockAt(new Vec3w(x, 71, z)); if (b && b.name === 'chest') chest = b.position }
      const x0 = chest ? chest.x - 3 : 0; const z0 = chest ? chest.z - 3 : 0 // (the chest is at x0+3, z0+3)
      for (const p of farmBefore) if ((p.x >= x0 - 2 && p.x <= x0 + 6 && p.z >= z0 - 2 && p.z <= z0 + 6) || (p.x >= x0 + 1 && p.x <= x0 + 3 && p.z < z0 && p.z >= z0 - 10)) bad++
      // farm trees cut (no log left at a sapling spot) and planted again
      let cut = 0; let replanted = 0
      for (const p of farmBefore) { const b = tester.blockAt(p); if (!b || !/_log$/.test(b.name)) cut++; if (b && /_sapling$/.test(b.name)) replanted++ }
      notes.push(`saplings planted ${farmBefore.length}, in bad places ${bad}, farm trees cut ${cut}, planted again ${replanted}, reply: ${lastReply}`)
      if (farmBefore.length < 5 || bad > 0 || cut < 1 || replanted < 1 || !/Got \d/.test(lastReply || '')) pass = false
    }
    if (t.check === 'treegone') {
      const a = t.area; let left = 0; const where = []
      for (let x = a[0]; x <= a[1]; x++) for (let z = a[2]; z <= a[3]; z++) for (let y = 71; y <= 110; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && /_log$/.test(b.name)) { left++; if (where.length < 4) where.push(`${x} ${y} ${z}`) } }
      notes.push(`big oak logs left ${left}${where.length ? ' (' + where.join(', ') + ')' : ''}`, `reply: ${lastReply}`)
      if (left) pass = false
    }
    if (t.check === 'breathe') {
      const out = end && (end.x < 79 || end.x > 106)
      notes.push(out ? 'got out from under the roof' : 'STILL UNDER THE ROOF')
      if (!out) pass = false
    }
    if (t.check === 'jumped') {
      const jumped = trace.some((p) => p.y < 71 && p.x >= 85 && p.x <= 89)
      notes.push(jumped ? 'jumped into the water' : 'did not jump')
    }
    if (t.check === 'nofall') {
      notes.push(minHealth >= 20 ? 'no fall damage' : 'took damage')
      if (minHealth < 20) pass = false
    }
    if (t.check === 'awayFrom') {
      const near = trace.filter((p) => p.x >= t.xr[0] - 1 && p.x <= t.xr[1] + 2).map((p) => p.z - (t.zEdge + 1))
      const closest = near.length ? Math.min(...near) : null
      notes.push(`closest to the edge: ${closest === null ? '?' : closest.toFixed(1)} blocks`)
      if (closest !== null && closest < 1) pass = false
    }
    const holesIn = () => { let h = 0; for (let x = 70; x <= 110; x++) for (let z = l.z0; z <= l.z1; z++) for (let y = 66; y <= 70; y++) { const b = tester.blockAt(new Vec3w(x, y, z)); if (b && b.name === 'air') h++ } return h }
    if (t.check === 'mob') {
      const left = mobsLeft(); const holes = t.edge ? 0 : holesIn()
      notes.push(`${t.mob}s left ${left}`, `holes ${holes}`)
      if (left || holes) pass = false
      if (t.shots || t.villager) {
        let invText = ''
        for (let k = 0; k < 4 && !/AIBotV2 has the following entity data: \[/.test(invText); k++) invText = (await query(['data get entity AIBotV2 Inventory'], 1500)).join(' ')
        const m = invText.match(/id: "minecraft:arrow", count: (\d+)/); const arrows = m ? +m[1] : 0
        notes.push(`arrows shot ${16 - arrows}`)
        if (t.shots && 16 - arrows < t.shots) pass = false
      }
      if (t.villager) {
        const v = Object.values(tester.entities).find((e) => e.name === 'villager')
        const hp = v ? (await query([`data get entity @e[type=minecraft:villager,limit=1] Health`], 1200)).join(' ') : ''
        const h = (hp.match(/has the following entity data: ([\d.]+)f?/) || [])[1]
        notes.push(v ? `villager health ${h}` : 'VILLAGER GONE')
        if (!v || (h && +h < 20)) pass = false
        send(['kill @e[type=minecraft:villager]'])
      }
      if (t.edge) { const low = Math.min(...trace.map((q) => q.y)); notes.push(low < 70.5 ? `FELL to y ${low.toFixed(1)}` : 'stayed on the ledge'); if (low < 70.5) pass = false }
    }
    if (t.check === 'food') {
      const f = await food()
      notes.push(`food ${foodStart} -> ${f}`)
      // first run at a cow: from when it starts moving until it is next to one (more than 5 blocks away the whole time)
      if (t.pre) {
        let i = chase.findIndex((c, k) => k > 0 && c.p.distanceTo(chase[k - 1].p) > 0.15)
        let moved = 0; let n2 = 0
        for (i = Math.max(1, i); i > 0 && i < chase.length && chase[i].cow > 5; i++) { moved += chase[i].p.distanceTo(chase[i - 1].p); n2++ }
        const speed = n2 ? moved / (n2 * 0.5) : 0
        notes.push(`chase speed ${speed.toFixed(1)} blocks/s over ${(n2 * 0.5).toFixed(1)}s`)
        if (n2 >= 4 && speed < 2.5) pass = false // walking is about 4.3, sprinting 5.6: jerky walking was 1
      }
      if (!f || f < 14 || (name !== 'eat' && (foodStart === null || foodStart > (t.foodTo || 6) + 2))) pass = false
    }
    if (t.check === 'night') {
      send(['time set 1000'])
      const holes = holesIn()
      await sleep(1500)
      const after = snap(); const diffs = []; let greenToDirt = 0
      for (const [k, v] of before) {
        const w = after.get(k)
        if (w === v) continue
        if (v === 'grass_block' && w === 'dirt' && k.split(' ')[1] === '70') { greenToDirt++; continue } // dirt on top turns green again
        diffs.push(`${k} ${v}->${w}`)
      }
      notes.push(sheltered ? `sheltered (${sheltered})` : 'NOT sheltered', cameOut ? 'came out in the morning' : 'did NOT come out', `holes left ${holes}`,
        diffs.length ? `CHANGED ${diffs.length}: ${diffs.slice(0, 6).join(', ')}` : `ground as before${greenToDirt ? ` (grass->dirt on top: ${greenToDirt})` : ''}`)
      if (!sheltered || !cameOut || holes || diffs.length) pass = false
    }
    if (t.check === 'tools') {
      // the server's own record of its inventory (not what the bot thinks it has)
      const inv = (await query(['data get entity AIBotV2 Inventory'], 1500)).filter((x) => x.includes('AIBotV2 has the following')).join(' ')
      const has = (item) => inv.includes(`minecraft:${item}"`)
      const sp = has('stone_pickaxe'); const sa = has('stone_axe'); const ct = has('crafting_table')
      const Vt = require('../node_modules/vec3')
      let tablesLeft = 0; let holes = 0
      for (let x = 70; x <= 110; x++) for (let z = l.z0; z <= l.z1; z++) {
        if ((tester.blockAt(new Vt(x, 70, z)) || {}).name === 'air') holes++
        for (let y = 71; y <= 80; y++) if ((tester.blockAt(new Vt(x, y, z)) || {}).name === 'crafting_table') tablesLeft++
      }
      notes.push(`stone pickaxe ${sp ? 'yes' : 'NO'}`, `stone axe ${sa ? 'yes' : 'NO'}`, `carries table ${ct ? 'yes' : 'NO'}`, `tables left on the ground ${tablesLeft}`, `floor holes ${holes}`, `reply: ${lastReply}`)
      if (!sp || !sa || !ct || tablesLeft || holes || !/Done!/.test(lastReply || '')) pass = false
    }
    if (t.check === 'wood') {
      const cut = treeLogsBefore - countLogs(71, 103)
      const house = countLogs(105, 105)
      notes.push(`trees had ${treeLogsBefore} logs, cut ${cut}`, `house logs left ${house}/12`, `reply: ${lastReply}`)
      const left = t.xs ? countLogs(t.xs[0], t.xs[1]) : countLogs(71, 103)
      let holes = 0
      for (let x = 70; x <= 110; x++) for (let z = l.z0; z <= l.z1; z++) { const b = tester.blockAt(new Vec3w(x, 70, z)); if (b && b.name === 'air') holes++ }
      notes.push(holes ? `dug ${holes} hole(s) in the floor` : 'no holes in the floor')
      if (holes) pass = false
      notes.push(`tree logs left ${left}`)
      if (t.all ? (left > 0 || house < 12) : (!/Got \d/.test(lastReply || '') || cut < 10 || house < 12)) pass = false
    }
    if (t.check === 'inLane' || t.check === 'inLaneNoHole') {
      if (t.check === 'inLaneNoHole') {
        const holes = []
        for (let x = 71; x <= 109; x++) for (let z = l.z0; z <= l.z1; z++) { const b = tester.blockAt(new (require('../node_modules/vec3'))(x, 70, z)); if (b && b.name === 'air') holes.push(`${x} ${z}`) }
        notes.push(holes.length ? `dug ${holes.length} hole(s) in the floor` : 'no holes in the floor')
        if (holes.length) pass = false
      }
      const out = trace.some((p) => p.z < l.z0 || p.z > l.z1 + 1)
      notes.push(out ? 'LEFT its lane (dug sideways)' : 'stayed in its lane')
      if (out) pass = false
    }
    if (t.check === 'noCave') {
      const inside = trace.some((p) => p.x >= t.xr[0] && p.x <= t.xr[1] && p.z >= t.zr[0] && p.z <= t.zr[1] + 1)
      notes.push(inside ? 'went through the cave' : 'stayed out of the cave')
      if (inside) pass = false
    }
    const placed = tester.findBlocks({ matching: (b) => b.name === 'dirt' || b.name === 'oak_planks', maxDistance: 40, count: 500 })
      .filter((p) => p.z >= l.z0 && p.z <= l.z1 && p.x >= 70 && p.x <= 110 && p.y >= 71).length
    if (placed) notes.push(`blocks placed ${placed}`)
    log(`RESULT ${name}: ${pass ? 'PASS' : 'FAIL'} (${notes.join(', ')})`)
    results.push({ name, pass, notes })
  }
  tester.chat('stop')
  log('SUMMARY ' + results.map((r) => `${r.name}=${r.pass ? 'PASS' : 'FAIL'}`).join(' '))
  tester.quit()
  await sleep(500)
  process.exit(0)
}
main().catch((e) => { log('ERROR ' + e.stack); process.exit(1) })
