# Minecraft AI Bot

A bot that joins your Minecraft Java server and plays by itself.

**Plan**
1. Get a bot into your world (join, chat, come, follow) ← *we are here*
2. Survival basics: chop wood, mine, craft tools, eat, fight
3. Build a house
4. Stretch goal: Nether, stronghold, Ender Dragon

## What you need

- Your Minecraft Java server, version **26.1**, running on your PC
- `online-mode=false` in the server's `server.properties`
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

1. Start your Minecraft server and join it yourself.
2. In the terminal, type:
   ```
   npm start
   ```
3. A player called **AIBot** joins and says hi.

To stop the bot, press `Ctrl + C` in the terminal.

## Talk to the bot (type in Minecraft chat)

| Say | What it does |
|---|---|
| `help` | Lists commands |
| `come` | Walks to where you are |
| `follow` | Keeps following you |
| `stop` | Stops moving |
| `where` | Says its coordinates |
| `hi` | Says hello |

## Settings

Edit `config.json` to change the bot's name, or the server address and port if your server isn't on `localhost:25565`.

## Problems?

- **"ECONNREFUSED"**: the server isn't running, or the port in `config.json` is wrong.
- **Kicked for "not whitelisted"**: run `/whitelist add AIBot` in the server console.
- **Kicked with a version message**: make sure the server is on 26.1.
