# AIBotV2

A small Minecraft bot that only moves, and moves safely. No wood, mining, crafting, fighting or building.

## Start it

1. Start the server (E:\Minecraft_Server_261\start.bat) and wait for "Done".
2. Double-click `start-v2.bat`. A black window opens and AIBotV2 joins the server (localhost:25566).
3. To stop the bot, close that window.

## Chat commands (type them in Minecraft chat)

- `come` - walks to you
- `follow` - follows you until you say `stop`
- `stop` - stops
- `goto x y z` (or `goto x z`) - walks to that spot
- `where` - says where it is
- `help` - lists the commands

## How it stays safe

- Never drops more than 3 blocks (also not into water). Stops at edges.
- Stays away from lava and keeps off ravine and cliff edges.
- Stays out of deep caves (below y 52) unless you send it there.
- Swims up for air, swims out of water to dry land.
- Gets unstuck: digs out fallen sand/gravel, steps aside, and if it is shut in underground it climbs
  straight up: it breaks the block above (with a pickaxe if it has one), jumps and places a block under itself.

## Breaking and placing blocks to reach you

It walks normally first. When there's no way by walking:

- **You are higher up** (on a pillar, a ledge, or it is down in a pit): it goes next to you (or to the pit
  wall nearest you), builds itself up with blocks it carries (breaks the block above, places one below),
  then steps across.
- **Otherwise** (you are down in a pit, a wall is in the way): it plans again, digging through blocks and
  placing blocks (steps up, small bridges) where needed.

Blocks it builds with: dirt, cobblestone, stone, deepslate, andesite, diorite, granite, tuff, netherrack,
sandstone and any planks. Give it some (for example `/give AIBotV2 minecraft:oak_planks 64`); digging also
gives it dirt and cobblestone.

Settings are in `config.json`. Set `BOT_DEBUG=1` to print what it is doing every second.
