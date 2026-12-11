// AIBotV2 movement test course: commands to build it (all lanes, or one lane to reset it).
// Area x 70..110, z 19..163, floor y 70 (stand at y 71). One station per walled lane.
const X0 = 70; const X1 = 110; const Z0 = 19; const Z1 = 163
const lane = (i) => ({ z0: 20 + 6 * i, z1: 24 + 6 * i, zc: 22 + 6 * i })
const LANES = {
  pits: 0, pockets: 1, pillar: 2, cliff: 3, gap: 4, river: 5, jump: 6, trap: 7, lava: 8, ravine: 9, wall: 10, cave: 11, trees: 13, crafting: 14, arena: 15, farm: 16, field: 17, lake: 18, dive: 19, ledge: 20, tunnel: 21, canyon: 22, lavalake: 23
}
const f = (x0, y0, z0, x1, y1, z1, b, mode = '') => `fill ${x0} ${y0} ${z0} ${x1} ${y1} ${z1} minecraft:${b}${mode ? ' ' + mode : ''}`

// Plain lane: stone base, grass top, air above, walls on both sides.
function blankLane (z0, z1) {
  return [
    f(X0 - 1, 40, z0 - 1, X1 + 1, 70, z1 + 1, 'stone_bricks'), // under the walls too (bricks: not stone to mine) (water must not leak out)
    f(X0, 40, z0, X1, 69, z1, 'stone'),
    f(X0, 70, z0, X1, 70, z1, 'grass_block'),
    f(X0, 71, z0, X1, 100, z1, 'air'),
    f(X0 - 1, 79, z0 - 1, X1 + 1, 100, z1 + 1, 'air'), // leftovers on top of the walls
    f(X0, 71, z0 - 1, X1, 78, z0 - 1, 'stone_bricks'),
    f(X0, 71, z1 + 1, X1, 78, z1 + 1, 'stone_bricks'),
    f(X0 - 1, 71, z0 - 1, X0 - 1, 78, z1 + 1, 'stone_bricks'),
    f(X1 + 1, 71, z0 - 1, X1 + 1, 78, z1 + 1, 'stone_bricks')
  ]
}

const STATIONS = {
  // 1a: a deep pit (9 deep, 3x3) to climb out of
  pits: ({ zc }) => [f(75, 62, zc - 1, 77, 70, zc + 1, 'air')],
  // 1b: closed pockets (2 high) deep in rock: plain stone roof, gravel roof, water roof
  pockets: ({ zc }) => [
    f(76, 60, zc, 76, 61, zc, 'air'),
    f(86, 60, zc, 86, 61, zc, 'air'), f(86, 63, zc, 86, 65, zc, 'gravel'),
    f(96, 60, zc, 96, 61, zc, 'air'), f(96, 63, zc, 96, 64, zc, 'water')
  ],
  // 2: a 6-high stone pillar (a player stands on top)
  pillar: ({ zc }) => [f(90, 71, zc, 90, 76, zc, 'stone')],
  // 3: a 7-high plateau with a straight cliff at x 90
  cliff: ({ z0, z1 }) => [f(90, 71, z0, X1, 77, z1, 'stone')],
  // 4a: a gap 5 wide, 16 deep, across the whole lane
  gap: ({ z0, z1 }) => [f(88, 55, z0, 92, 70, z1, 'air')],
  // 4b: a river 6 wide, 4 deep, across the whole lane
  river: ({ z0, z1 }) => [f(88, 66, z0, 93, 70, z1, 'water')],
  // 5a: a 20-high tower with a water pool (4 deep) right beside it
  jump: ({ z0, z1 }) => [f(80, 71, z0, 84, 90, z1, 'stone'), f(85, 67, z0, 88, 70, z1, 'water')],
  // 5b: trap: same tower, but beside it is rock and the water starts one block further
  trap: ({ z0, z1 }) => [f(80, 71, z0, 84, 90, z1, 'stone'), f(86, 67, z0, 88, 70, z1, 'water')],
  // 6a: a lava pool on one side of the lane
  lava: ({ z0 }) => [f(88, 70, z0, 91, 70, z0 + 1, 'lava')],
  // 6b: a 20-deep ravine on one side of the lane
  // a real ravine: 3 wide, 24 deep (floor y 45), a pool 3 deep at the bottom and a dry ledge at its far end
  canyon: ({ z0, z1 }) => [f(85, 46, z0 + 1, 100, 70, z1 - 1, 'air'), f(85, 46, z0 + 1, 94, 48, z1 - 1, 'water'), f(95, 46, z0 + 1, 100, 48, z1 - 1, 'stone')],
  // a lava lake 25 wide, 3 deep: dropped in the middle it is 13 blocks from the nearest shore
  lavalake: ({ z0, z1 }) => [f(80, 67, z0, 104, 70, z1, 'lava')],
  ravine: ({ z0 }) => [f(85, 50, z0, 95, 70, z0 + 1, 'air')],
  // 7a: a wall right across the lane (no way round)
  wall: ({ z0, z1 }) => [f(88, 71, z0, 89, 78, z1, 'stone')],
  // 7b: a small cave (roofed tunnel) straight ahead, open ground beside it
  // Three real trees, and a log wall with no leaves (a "house") it must never cut.
  trees: ({ z0, z1, zc }) => [f(X0, 67, z0, X1, 69, z1, 'dirt'), 'place feature minecraft:oak 80 71 ' + zc, 'place feature minecraft:birch 88 71 ' + zc,
    'place feature minecraft:oak 96 71 ' + zc, 'place feature minecraft:jungle_tree 101 71 ' + zc,
    f(105, 71, zc - 1, 105, 74, zc + 1, 'oak_log')],
  // Two trees and a stone boulder in the open: start with nothing, end with stone tools.
  crafting: ({ zc }) => ['place feature minecraft:oak 80 71 ' + zc, 'place feature minecraft:birch 87 71 ' + zc,
    f(96, 71, zc - 1, 99, 72, zc + 1, 'stone')],
  // Staying alive: empty lanes; the test summons the mobs/animals and sets the time.
  arena: () => [],
  farm: () => [],
  field: ({ z0, z1 }) => [f(X0, 67, z0, X1, 69, z1, 'dirt')], // plains: dirt under the grass
  // Swimming (no blocks to bridge with): a wide deep lake right across the lane
  lake: ({ z0, z1 }) => [f(80, 60, z0, 104, 70, z1, 'water')],
    // a lake with a wall right across it down to 5 blocks under the water: it must dive under (obsidian: no digging)
  dive: ({ z0, z1 }) => [f(80, 60, z0, 104, 70, z1, 'water'), f(91, 65, z0, 93, 78, z1, 'obsidian')],
  // a pool whose far side is a ledge one block above the water
  ledge: ({ z0, z1 }) => [f(80, 62, z0, 100, 70, z1, 'water'), f(101, 71, z0, X1, 71, z1, 'grass_block'), f(101, 70, z0, X1, 70, z1, 'stone')], // water to the brim, the far bank one block higher
  // a long flooded tunnel: water 2 high under a roof for 30 blocks, open water at both ends
  tunnel: ({ z0, z1 }) => [f(76, 61, z0, 108, 70, z1, 'water'), f(79, 61, z0, 105, 78, z1, 'obsidian'), f(79, 62, z0 + 1, 105, 63, z1 - 1, 'water')],
  cave: ({ z0 }) => [f(85, 71, z0, 95, 76, z0 + 5, 'stone'), f(85, 71, z0 + 2, 95, 73, z0 + 4, 'air')]
}

function laneCommands (name) {
  const i = LANES[name]
  const l = lane(i)
  const z1 = name === 'cave' ? l.z0 + 8 : l.z1 // the cave lane is wider (9)
  return [...blankLane(l.z0, z1), ...STATIONS[name]({ ...l, z1 })]
}
// Solid end walls and floor along the whole course, so no strip between lanes is left open.
const ENDS = [f(X0 - 1, 60, Z0, X0 - 1, 78, Z1, 'stone_bricks'), f(X1 + 1, 60, Z0, X1 + 1, 78, Z1, 'stone_bricks'),
  f(X0, 60, 95, X1, 69, 97, 'stone'), f(X0, 70, 95, X1, 70, 97, 'grass_block'), f(X0, 71, 95, X1, 78, 97, 'stone_bricks')]
function allCommands () {
  const out = [...ENDS]
  for (const name of Object.keys(LANES)) out.push(...laneCommands(name))
  return out
}
module.exports = { LANES, lane, laneCommands, allCommands, ENDS }
if (require.main === module) console.log(allCommands().join('\n'))
