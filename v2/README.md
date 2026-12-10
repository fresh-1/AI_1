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

Settings are in `config.json`. Set `BOT_DEBUG=1` to print what it is doing every second.
