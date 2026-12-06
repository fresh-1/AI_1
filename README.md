# Minecraft AI Bot

A bot that joins your Minecraft Java server and plays by itself.

**Plan**
1. Get a bot into your world (join, chat, come, follow) ✓
2. Give it its own brain: chop wood, mine, craft tools, eat, fight ✓
3. Gather materials and build the best house it can ← *we are here*
4. Add a Claude AI brain on top that plans and chats
5. Stretch goal: Nether, stronghold, Ender Dragon

## How the brain works

The bot keeps asking itself "what's the most important thing to do right now?" and works down this list,
doing the first thing that isn't done yet:

1. **Stay safe**: fight a nearby monster, or run if it's a creeper or health is low
2. **Eat** when hungry, or **hunt** cows, pigs, sheep or chickens if it has no food
3. Gather wood → craft a **wooden pickaxe**
4. Mine stone → craft a **stone pickaxe**, **sword** and **axe**, then a **furnace**
5. Gather what the house needs: about 60 logs and 76 cobblestone, sand for glass windows,
   charcoal for torches, and wool from sheep for a bed
6. Find a flat spot nearby and **build the house**
7. **Furnish it**: torches, crafting table, furnace, chest (it stores spare loot there), bed, and finally the door

### The house

A 7×7 house with a cobblestone floor, log corners, plank walls on a stone base, 7 glass windows,
a wooden door with a torch outside, and a 9×9 plank roof that hangs over the walls.
The bot remembers where it's building in `house.json`, so it carries on after a restart.
Delete `house.json` if you want it to pick a new spot and build another one.

It also watches for monsters 16 blocks away and drops what it's doing if one gets within 10. It fights only when healthy, runs from creepers, eats to heal, and digs a shelter at night until its house is built.

If it can't find something nearby, it wanders off to explore, and turns around when a river or cliff blocks the way. You can watch what it's thinking in the terminal window.

## What you need

- A Minecraft Java server, version **26.1** (Paper works well), running on your PC. Ours is on port **25566**.
- In that server's `server.properties`:
  - `online-mode=false` so the bot can join without an account
  - `spawn-protection=0`, otherwise the server secretly puts back blocks the bot breaks near spawn and the bot gets stuck
- A world with trees near spawn (a desert or ocean spawn is a very hard start)
- **Node.js 22 or newer**: download the "LTS" installer from <https://nodejs.org> and click through it

## First-time setup

1. On this GitHub page, click the green **Code** button, then **Download ZIP**. Unzip it somewhere, for example your Desktop.
2. Open a terminal in that folder:
   - **Windows:** open the folder, click the address bar, type `cmd`, press Enter.
   - **Mac:** right-click the folder → *New Terminal at Folder*.
3. Type this and press Enter (only needed once):
   ```
   npm install
   ```

## Run the bot

1. Start your Minecraft server. To watch, join it yourself at `localhost:25566` (Multiplayer → Direct Connection).
2. In the terminal, type:
   ```
   npm start
   ```
3. A player called **AIBot** joins, says hi, and starts playing on its own after a few seconds.

To stop the bot, press `Ctrl + C` in the terminal.

## Talk to the bot (type in Minecraft chat)

| Say | What it does |
|---|---|
| `help` | Lists commands |
| `play` | Plays on its own (it does this by default) |
| `stop` | Pauses the brain and stands still |
| `status` | Says what it's working on, plus health and food |
| `inventory` | Lists what it's carrying |
| `come` | Pauses the brain and walks to you |
| `follow` | Pauses the brain and follows you |
| `where` | Says its coordinates |
| `hi` | Says hello |

## Settings

Edit `config.json` to change the bot's name, or the server address and port (default `localhost:25566`).
Set `"autoPlay": false` if you'd rather the bot wait until you say `play`.

**Tip:** if you already ran `npm install` for step 1, run it once more after downloading this version, because the brain uses two new add-ons.

## Problems?

- **Shutting down:** type `stop` in the server window instead of closing it, so the world saves.

- **"ECONNREFUSED"**: the server isn't running, or the port in `config.json` is wrong.
- **Kicked for "not whitelisted"**: run `/whitelist add AIBot` in the server console.
- **Kicked with a version message**: make sure the server is on 26.1.
