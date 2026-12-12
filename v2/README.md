# AIBotV2

A Minecraft survival bot: it walks and swims safely, gets wood, food, stone and iron tools, builds
itself a small house with a bed, fights monsters like a player (with a shield), and stays alive by itself.

## Start it

1. Start the server (E:\Minecraft_Server_261\start.bat) and wait for "Done".
2. Double-click `start-v2.bat`. A black window opens and AIBotV2 joins the server (localhost:25566).
3. To stop the bot, close that window.

## Watch it in the browser (dashboard)

While the bot runs you can watch it live in your web browser: a 3D view of the bot and the world around
it, and a panel with its health, food, air, what it is doing, its items, what is near it and what happened.

1. Start the bot (see above) and wait until the black window says `[dashboard] open http://localhost:3000`.
2. Open Chrome or Edge.
3. Click the address bar at the top, type `localhost:3000` and press Enter.
4. The page opens. Left: the 3D view. Right: the status panel.

**Progress page** (Thai + English, updates every 2 seconds): type `localhost:3000/progress` instead.
It shows what the bot is doing now and why, health, food, deaths, learning rounds, the "first bot
complete" steps, the full plan (7 phases, 21 steps) and which parts of its plot are built. The plan
list is in `progress.json` (open it in Notepad to tick a step: `"status": "done"`, `"doing"` or
`"todo"`); plot parts tick themselves when the bot builds them.

In the 3D view:
- **Drag** with the left mouse button to turn around the bot. **Right-drag** to move sideways. **Mouse wheel** to zoom.
- **Follow** (on): the camera stays with the bot. Turn it off to look around freely.
- **Cut roof**: when the bot is in a cave, hides the rock above its head so you can see it.
- **Shadows**: turn off if the page is slow on your PC.
- **Names**: the names over the bot, players and animals.
- **Top view**: look straight down. **＋ / －**: zoom.
- The yellow beam shows where it is walking to. The purple box is its house.

Good to know:
- The page only works on this PC, and it only watches: it can't give the bot orders (use the game chat).
- If the bot stops, the page says "The bot isn't running" and connects again by itself when it is back.
- The blocks are drawn from what the bot knows, with made-up looks (not real Minecraft textures).
- Another port: put `"dashPort": 3001` in config.json, then open `localhost:3001`.
- If the page says three.js is missing: open a terminal in this folder and run `npm install` once.

## Chat commands (type them in Minecraft chat)

- `come` - walks to you
- `follow` - follows you until you say `stop`
- `stop` - stops
- `goto x y z` (or `goto x z`) - walks to that spot
- `where` - says where it is
- `get wood` (or `get wood 32`) - chops trees nearby (its own tree farm first, see `plant trees`) until it has that many more logs (16 if you
  don't say). It only cuts real trees (a trunk with natural leaves on top), never logs in houses or
  other builds, and never under a player. Tall trees: it climbs up the trunk and comes back down.
  It picks up the logs. An axe makes it faster. If monsters chase it off a tree half cut, it finishes
  that tree first next time, and after the job it goes back to any it left (no logs left hanging).
- `make tools` - starting from nothing: gets 4 wood, makes planks, sticks and a crafting table, puts the
  table down, makes a wooden pickaxe, mines a few cobblestone from stone it can reach from the surface
  (never goes into caves), then makes a stone pickaxe and a stone axe (the axe is also its weapon).
  It picks the crafting table back up and carries it. If the server and the bot ever disagree about
  its inventory (a Minecraft 26.1 problem), it says so, rejoins, and carries on by itself.
- `get food` - hunts cows, pigs, sheep, rabbits (and chickens) nearby with its axe and picks up the meat.
- `cook` - cooks its raw meat and fish (beef, pork, mutton, chicken, rabbit, cod, salmon) in a furnace:
  cooked food fills 2-3 times as much. Near its house it uses the furnace in the house (it puts one there
  the first time, beside the door); away from home it uses one it carries, or makes one from 8 cobblestone,
  and picks it up again after. Fuel: coal or charcoal, else planks or logs. `get food` cooks what it
  hunted, and when it has nothing to do and a furnace at hand it cooks raw food by itself.
- `torches` (or `light`, `make torches`) - makes torches (a stick and a coal, or charcoal it burns from
  logs in its furnace when it has no coal: 4 torches each) and lights its house: one inside and six
  outside (beside the door and at the corners). With no house it just makes 16 torches. After `build
  house` it lights the house by itself when it has coal or torches. When it digs steps down to ore it puts
  a torch on every 6th step (it makes 8 torches first if it has coal).
- `bow` (or `make bow`, `arrows`) - makes a bow (3 string: from cobwebs with a sword, or spiders, which
  come out at night) and up to 16 arrows (feathers from chickens, flint from gravel: it digs gravel and puts
  it back down until flint drops). With a bow and arrows it shoots skeletons, creepers, witches and
  pillagers from 6-26 blocks (other monsters from over 9), and fights with its axe up close. It never
  shoots when a player, a villager or an animal is near the line of the shot, or a block is in the way.
- `bucket` (or `water bucket`, `make bucket`) - makes a bucket (3 iron; it mines and smelts them if it has
  none) and fills it with water. With a water bucket it pours water under itself just before landing
  from a long fall (6 blocks or more), and on itself when it is on fire, then takes the water back.
- `spare` - puts a spare kit in its house chest: a spare stone pickaxe and stone axe (it makes them), the
  armour it isn't wearing, a second shield or bow, and cooked food over 8. After it dies it goes home first
  (when its house is within 160 blocks) and takes what it is missing from the chest: tools, weapon, shield,
  armour (it puts it on), bow and arrows, water bucket and food. Then, in the day, it goes back for its
  things (3 tries; where a monster killed it, only with a weapon).
- `memory` (or `remember`) - says what it remembers: its deaths (where and what killed it), danger spots
  (lava, big drops, mob spawners, pillager outposts, where it died), woods by kind of wood, and ores it has
  seen. It is kept in `memory.json` (not in git), so it lasts after a restart. It uses it: its paths keep
  away from danger spots, it goes to a wood or ore it remembers when none is in sight, and a monster that
  killed it twice it only fights with full health (or a bow). `memory forget` clears it. Also on the
  dashboard ("Memory").
- `tuning` (or `learned`) - try and compare: it tunes 4 of its own settings by trying each choice 3
  times, scoring how it went, then mostly using the best one (1 time in 5 it tries another again). The
  settings and their safe choices: health it needs to fight (6/8/10), how far it runs from a monster
  (16/24/32), how far it looks for trees (32/48/64), when it heads home (time 10500/11500/12000). Every
  round is logged in `learned.json` (not in git) and on the dashboard ("Try and compare").
  `tuning reset` starts again.
- `live` - lives on its own: when it has no job it picks the next one by what it needs (house, bed,
  food, stone tools, wood, iron tools, iron armour, store; with all of that, more wood or planting
  trees). At night it goes home and sleeps as usual. It stays on after a restart (`live.flag`);
  `stop` ends it.
- `build house` - a small wooden house (5x5, walls 3 high, flat roof) all of one kind of wood, with a
  door, 3 fence windows, a chest and a crafting table inside. It gets the wood itself (about 25 logs,
  a few planks spare) if it has too little. While it builds it never uses its planks to bridge water or
  build steps on the way, and if it still runs short it goes out, gets more logs and finishes. The spot: flat natural ground within 40 blocks (64 if none), no water or lava
  within 8, no player-built or village blocks within 14, no player close by. It builds standing in the
  middle, so nothing is left behind. It remembers its house (`home.json`), also after a restart.
- `bed` (or `make bed`) - needs the house: kills 3 sheep for wool of one colour (it has no shears;
  the mutton is food), makes a bed and puts it in the house beside the chest.
- `home` - walks back to its house.
- `iron` (or `make iron`) - an iron pickaxe, an iron axe and a shield (7 iron). It finds iron ore
  within 32 blocks (never next to water or lava), digs steps down to it with its stone pickaxe (it
  makes the stone tools first if it has none), only mines ore it can see (so the iron doesn't drop in
  a closed pocket), climbs back up its steps, makes a furnace from 8 cobblestone, smelts with coal or
  planks, crafts, and puts the shield in its other hand. Back on top it fills the top of its steps
  with cobblestone, so no hole is left for anyone to fall in.
- `armour` (or `armor`, `make armour`, `iron armour`) - a full set of iron armour: helmet, chestplate,
  leggings and boots (24 iron). Mined, smelted and crafted the same way as `iron`, then it puts them on.
  It only makes the pieces it doesn't wear yet. If it finds too little iron it makes the most useful
  pieces it can (the chestplate first) and says which.
- `store` - goes into its house and puts what it doesn't need into its chest. It keeps its tools, weapon,
  shield, armour, food, saplings, its crafting table, torches, and up to 8 logs, 16 planks, 8 sticks and
  32 cobblestone/dirt (for building on the way). Everything else (stone and dirt over 32, ores, string,
  spare doors...) goes in.
- `plant trees` (or `trees`) - plants saplings on its tree farm near its house: 6 to 20 blocks from it,
  3 apart, never on or next to the house, in front of its door or in water (up to 10 trees). It also
  plants the saplings it picks up by itself after building the house and after `get wood` near home.
  When it needs wood near home it cuts grown farm trees first, and plants a new sapling in each place.

## Staying alive (always on, no command needed)
- **Orders while it is busy staying alive** (running from monsters, fighting, getting out of water):
  the order waits until that is over, then it starts it.

It pauses what it is doing, deals with it, then goes back to the job by itself:
- **Eating:** eats when its food bar is at 14 or less, or when it is hurt. It skips bad food (rotten
  flesh, spider eyes, raw chicken) unless it is starving.
- **Hungry with no food** (in the day): hunts animals, eats, and keeps a little meat.
- **Monsters:** fights zombies, skeletons, spiders and the like with its best axe (or sword), like a
  player, every game tick:
  - critical hits: it jumps just before the weapon is charged and hits on the way down;
  - spacing: it stays at the edge of its reach while the weapon charges and side-steps left and right;
  - several at once: it always hits the closest, backs off so they line up in front, and uses
    knock-back hits instead of jump hits;
  - creepers first: it stands still and hits from the very edge of reach (so the creeper doesn't
    light), backs off while charging, and sprints away if one lights;
  - skeletons: zig-zags in (or walks straight in behind its shield);
  - it never steps back or sideways off an edge, into water or next to lava.
  It runs away instead when its health is low (eats, then comes back), when 3 or more gang up on it
  while hurt, and always from strong mobs. With bare hands it never punches a monster: it sprints
  away from all of them (not just one) until none is within 32 blocks, chops a tree with no monster
  at it, and makes a wooden axe as soon as it has 3 logs. With only a wooden axe it still runs
  from a group.
- **Air:** whatever it is doing, if its head is under water and its air runs low, it swims to the
  nearest place it can breathe (through a flooded cave or tunnel if that is the only way).
- **Lava:** if it ends up in lava it heads for the nearest dry land it can reach in a straight line
  (never a spot behind a wall), looking up to 24 blocks away.
- **Shield** (from `iron`, or give it one): goes in its other hand by itself;
  up while the weapon charges, down just to swing; up while walking at a skeleton; faces a creeper
  behind it if one lights too close to run; blocks arrows flying at it while it works.
- **Swimming:** a lake or river in the way with no blocks to bridge: it sprint-swims across under
  the surface (twice as fast as paddling). It counts its own air (like the bubbles) and comes up in
  time. A wall in the water with a way under it: it dives under. A flooded tunnel: only if its air
  lasts the whole way with some to spare, and if air runs low it heads for the nearer open water.
  Climbs out onto a bank; if the bank is too high to jump onto, it breaks a step into it. Never
  fights a drowned in the water: it gets out first.
- **Night with a house** (within 64 blocks): at dusk it walks home, shuts the door, sleeps in its bed
  (if it has one) and stays inside until morning. It still fights anything that gets in. If it's
  walled off from home it digs in for the night instead.
- **Night and thunderstorms with no house near:** digs 3 blocks into natural ground near where it is, closes the hole
  over its head, and waits there. In full daylight with no monster near, it climbs out and fills the
  hole back in. It never sits in there more than 11 minutes. (When it is following you it stays with
  you and fights instead.)
- **After dying:** goes back for its things in the day if it has enough health (3 tries, items only
  last 5 minutes). Not if it died in lava or deep underground.
- `help` - lists the commands

## How it stays safe

- Never drops more than 3 blocks onto ground. Stops at edges.
- Jumps down into water from any height when that is faster, but only if it lands in water at least
  2 deep (never on the rock beside it) and can climb out there. If the water starts one block past the
  edge, it places one block out first and jumps from that.
- Stays away from lava and keeps off ravine and cliff edges.
- Stays out of deep caves (below y 52) unless you send it there.
- Swims up for air, swims out of water to dry land.
- Gets unstuck: digs out fallen sand/gravel, steps aside, and if it is shut in underground it climbs
  straight up: it breaks the block above (with a pickaxe if it has one), jumps and places a block under itself.

## Breaking and placing blocks to reach you

It walks normally first. When there's no way by walking:

- **You are higher up** (on a pillar, a ledge, or it is down in a pit): it goes next to you (or to the pit
  wall nearest you), builds itself up with blocks it carries (breaks the block above, places one below),
  then steps across. It never breaks the block a player stands on or the pillar under a player.
  When climbing it only breaks the blocks right above its head; if water, lava or sand/gravel is above
  (or right beside that spot), it steps aside first.
- **Otherwise** (you are down in a pit, a wall is in the way): it plans again, digging through blocks and
  placing blocks (steps up, small bridges) where needed. Breaking costs more than walking around,
  so it only digs when there's no better way. A wall straight in its way: it tunnels through (2 high). It bridges over gaps and deep water (crouched, so it
  can't fall off) instead of swimming, if it has blocks.

Blocks it builds with: dirt, cobblestone, stone, deepslate, andesite, diorite, granite, tuff, netherrack,
sandstone and any planks. Give it some (for example `/give AIBotV2 minecraft:oak_planks 64`); digging also
gives it dirt and cobblestone.

## Test course

There's a test course in the world at x 70 to 110, z 19 to 163 (floor y 70), 23 lanes:
pit, roofed pockets (stone / gravel / water above), pillar with a player on top, cliff down and up,
gap, river, high jump into water, jump trap (rock beside the water), lava, ravine edge, wall, cave,
trees (oak, birch, a tall jungle tree, and a log wall with no leaves it must not cut), and crafting
(two trees and a stone boulder: it starts with an empty inventory and must end with stone tools),
plus three empty lanes for staying alive: the test summons a zombie, a skeleton, a creeper or two
zombies (arena), cows with the bot starving (farm), or sets the time to night (field).

Fight stations (arena lane): one zombie, skeleton, creeper, 2 and 3 zombies, a skeleton further off,
creeper + zombie, spider, baby zombie, the same with a shield, and a fight beside the ravine.

Swim stations: a wide lake, a lake with a wall to dive under, a high bank to climb out onto, a
flooded tunnel (31 blocks under a roof), and the same tunnel with the bot dropped in the middle and no
command (it must notice its air running out). Also a real ravine (3 wide, 24 deep, a pool at the
bottom) to get down into, and a lava lake 25 wide with the bot dropped in the middle.

Building stations (an open clearing at x 113 to 147, z 18 to 52): `house` (24 logs given; a pond
and a small brick build it must keep away from), `bed` (builds the house, then gets wool from 4
sheep, makes the bed, and must be lying in it at dusk), `iron` (a stone pickaxe and 8 logs given;
8 iron ore 11 blocks down; it must end back on top with a shield in its other hand), plus `big_oak`
(two big branchy oaks, every log cut) and `hole_out` (it must get out of a night hole with no blocks).

**Random test** (`node test-course/dyn.js [rounds] [seed]`): drops the bot at random dry spots in the
wild with an empty or small kit, gives it a job (go somewhere, get wood, make tools, get food, come
to a player, cross a lake or river, build a house, get iron, or a whole day: tools, food, wood) and throws surprises at it (night, thunder, zombies,
a zombie horde, skeleton, spider, creeper, creeper + zombie, a drowned, hunger, the ground opening under it).
It logs deaths, 60 s stuck, the time per job, and stumps or floating logs it leaves; results go to
`test-course/dynamic.log`. To repeat one case: `DYN_TASK=wood DYN_KIT=empty DYN_EVENTS=horde@8 node
test-course/dyn.js 3` (the places still come from the seed).

If the bot program ever freezes for 30 s, a watcher restarts it and it carries on with its command.

To run the tests again (server running, AIBotV2 online): `node test-course/run.js build` rebuilds the
course, `node test-course/run.js` runs all stations (or name some: `node test-course/run.js gap river`).
A helper player "TestPlayer" joins to give the orders; results go to `test-course/results.log`.

Settings are in `config.json`. Set `BOT_DEBUG=1` to print what it is doing every second.
