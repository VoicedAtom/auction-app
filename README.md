
# JIDO Engineering Auction server

A live, multi-hall auction. Teams bid on their phones or laptops, everyone in a hall sees every bid
as it happens, and the server runs the clock, checks every bid and settles every session.

## Run it

You need Node.js 18 or newer. There is nothing to install.

    node server.js

- Teams open:      http://YOUR-SERVER:3000/
- Organiser opens: http://YOUR-SERVER:3000/organiser   (locked with the organiser key)

On a local network use the server computer's IP address, for example http://192.168.1.20:3000/.
The pages use system fonts only, so everything works with no internet connection.

File names starting with an underscore (`_dockerignore`, `_gitignore`, `_env.example`) are there because some
tools hide dotfiles. Rename them to `.dockerignore`, `.gitignore` and `.env` (after editing) when you use them.

## Settings (environment variables, or a `.env` file)

| Variable | Default | Meaning |
|---|---|---|
| PORT | 3000 | Port to listen on |
| ORGANISER_KEY | JCkPwM | Key for the organiser console. Change it before the event. |
| EVENT_NAME | JIDO Engineering Auction | Name shown on the pages |
| BUDGET | 10000 | Starting JC for every team |
| HALLS | 5 | Number of halls |
| HALL_CAPACITY | 10 | Teams per hall. A full hall sends the next team to the next hall. |
| PER_SLOT | 6 | Lots opened together in one session |
| ROUND_SEC | 90 | Length of a session |
| GAP_SEC | 5 | Pause between sessions |
| SNIPE_SEC | 10 | A bid in the last N seconds resets the clock to N seconds |
| MAX_EXTENSIONS | 3 | Most resets per session |
| MIN_INCREMENT | 2 | Smallest raise over your own last bid |
| DATA_DIR | ./data | Where state.json and the backups are saved |
| ITEMS_FILE | ./items.json | Component list to use |
| TRUST_PROXY | 0 | Set to 1 behind Render, Caddy or nginx |

Example: `ORGANISER_KEY=MyNewKey HALLS=3 HALL_CAPACITY=12 node server.js`
(Windows PowerShell: `$env:ORGANISER_KEY="MyNewKey"; node server.js`)

## What teams see

1. **Join.** A team enters its name and gets a paddle number such as `H2-07` (hall 2, seat 7) and a
   4-digit **recovery PIN** on a ticket. The PIN gets the team back in from any device if it clears its browser.
2. **Problem statement.** The team picks one and locks it. Edit `problems.json` to set your own statements
   (`id`, `title`, `brief`). Delete the file's entries to skip this step.
3. **Auction room.** A sticky clock board calls "going once" and "going twice" in the last 10 seconds. Each lot shows
   the high bid, the **entry price** (what it takes to win a place right now), a seat meter, the team's own
   bid and a standings ladder with the cut-off line. Outbid and win alerts use sound and vibration (switchable).
   A bid tape and the hall roster sit beside the lots.
4. **Catalogue** (every session and its result), **Shop** (fixed-price basics), **My kit** (what you own, printable).

## What the organiser can do

Open `/organiser` and enter the key. The console never puts the key in a URL.

- **Start, pause, resume, add time, close a session now, open the next one now.**
  The clock closes every session on time even in manual mode. The "open next automatically" switch only controls opening.
- **Announcements** shown as a banner on every team's screen.
- **Registration** can be closed once the event starts. Returning teams can still get in.
- **Teams:** see PINs, adjust a balance (penalties or bonuses, logged), change or unlock a problem statement,
  remove a team that owns nothing yet.
- **Live view** per hall: bids, high bid, entry price and who is winning each lot.
- **Results:** standings by spend per hall, winners of every lot, CSV downloads (results and the full bid log).
- **Activity:** a timestamped log of joins, bids, sales and organiser actions.
- **Setup:** current settings and **Reset auction** (you must type RESET).

## How bidding works

- Each lot has some number of units for sale in each hall (`lots available per hall` in `items.json`).
  The highest bidders take them and every winner pays **their own bid**. Equal bids: the earlier one wins.
- You can raise your own bid by at least MIN_INCREMENT. Bids cannot be withdrawn.
- A bid that is in a winning place holds that many JC, and you cannot bid more than your free balance.
- Items in Wiring & Basics, and items starting at 3 JC or less, are not auctioned. They go to the shop at a fixed price.

`items.json` rows are `[category, name, lot size, lots available per hall, starting bid]`.

## Safety and limits

- The server checks everything: bid size, balance, timing, hall, stock, problem lock. A modified page cannot cheat.
- The organiser key is sent in a request header and checked on the server, with a limit on wrong tries.
  Use HTTPS in production, because the key and team tokens travel with each request.
- Recovery PINs are limited to 5 wrong tries per team, then a 30 second wait.
- State is saved to `data/state.json` after each change and reloaded on restart. A copy is also written to
  `data/backup-session-N.json` each time a session closes.
- All state is kept in one process in memory. Run exactly one copy of the server. This is fine for a few hundred teams.
- Press **Reset auction** before the real event to clear rehearsal data.

## Put it online

Teams only need a normal web address. The server must stay running for the whole event, so do not
use a host that puts the site to sleep. You also need a place to keep the `data` folder, otherwise a
restart wipes the auction.

### Option A: Render (no server skills needed)
1. Create a free GitHub account and upload this folder as a new repository.
2. On render.com choose New, then Blueprint, and pick that repository. It reads `render.yaml`.
3. When it asks for ORGANISER_KEY, type your own secret key.
4. Wait for the deploy. Render gives you an address like https://jido-auction.onrender.com.
   Teams open that address. You open the same address followed by /organiser.
Note: `render.yaml` uses a paid plan, because a free plan sleeps when idle and has no disk. Check
Render's current plans and prices before you choose.

### Option B: your own server (a cheap VPS or a college server)
1. Install Node.js 18 or newer and Caddy (it gets the HTTPS certificate by itself).
2. Copy this folder to the server and start it so it survives restarts, for example with pm2:

       npm install -g pm2
       ORGANISER_KEY=YourSecretKey TRUST_PROXY=1 pm2 start server.js --name jido
       pm2 save && pm2 startup

3. Point a domain name at the server, then create a Caddyfile:

       auction.yourdomain.com {
         reverse_proxy localhost:3000 {
           flush_interval -1
         }
       }

### Option C: same Wi-Fi only (no internet)
Run `node server.js` on one laptop, find its IP address, and have everyone on the same Wi-Fi open
http://THAT-IP:3000. This is the simplest and most reliable choice if everyone is in one building.

### Before the event
- Set your own ORGANISER_KEY and your own `problems.json`. Open /healthz to check the server is up.
- Rehearse with a few phones and a laptop, then press **Reset auction**.
- Keep TRUST_PROXY=1 behind Render or Caddy, so the wrong-key limit counts each person separately.

## Test

    npm test

Starts a throwaway server and checks joining, PIN recovery, problem locking, bid rules, pay-your-bid
settlement, pause, balance adjustments, shop purchases and reset (43 checks).

Project files: `server.js`, `items.json`, `problems.json`, `public/index.html` (teams),
`public/organiser.html` (organiser), `public/assets/` (styles and scripts), `test.js`,
plus `Dockerfile` and `render.yaml` for hosting.
