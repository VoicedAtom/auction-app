# JIDO PreDastaan: Quiz, Shop and Auction server

One server for the software side of the programme:

- **Round 1, Quiz.** Every team gets the paper in its own random order, with one timer for the whole quiz. The server marks it
  (including partial marks) and turns the score into JC. Teams never see their scores.
- **Round 3, Auction.** Teams bid for components in halls. The server runs the clock and settles every lot.
  Essential components are not auctioned. They are sold separately in the **Shop**, each at its own price.

The design round (Round 2) and everything after the handover happen outside the server.
After you hand over the components, stop the server. It is not needed again.

## Run it on your laptop

You need Node.js 18 or newer. There is nothing to install.

    node server.js

- Teams open:      http://YOUR-LAPTOP-IP:3000/
- Organiser opens: http://YOUR-LAPTOP-IP:3000/organiser   (locked with the organiser key)

## Deploy on Render

`render.yaml` is included, so the setup is a few clicks.

1. Put this folder in a GitHub repository (the `.gitignore` already keeps `data/` and `.env` out).
2. On Render: **New, Blueprint**, pick the repository, apply. It creates one web service with a 1 GB disk.
3. Open the service, **Environment**, and read the generated `ORGANISER_KEY`. Change the other values there if you want.
4. Teams open the `https://...onrender.com` address. The organiser adds `/organiser` and types the key.

Things that matter on Render:

- **Use a paid instance with the disk (the blueprint does).** A Free instance sleeps after 15 minutes without traffic and
  its files are wiped whenever it restarts, spins down or redeploys. That would delete teams, quiz answers and bids.
  The disk is mounted at `/var/data` and `DATA_DIR` points there, so state survives restarts.
- **Run exactly one instance.** All state lives in one process. Do not scale it up.
- **Do not redeploy during the event.** Pages reconnect by themselves, but a restart still interrupts everyone for a moment.
- `TRUST_PROXY=1` is set so wrong-key limits look at the client address and not at Render's proxy.
- `/healthz` is the health check.
- After the event, download the CSVs from the console, then suspend or delete the service.
- Do a full rehearsal on the real address first (teams on phones, on mobile data and on Wi-Fi), then **Setup, Reset everything**.

## How JC works

    balance = BASE_JC + (quiz points x JC_PER_POINT) + organiser adjustments - spent

- **BASE_JC** is the same for every team. **JC_PER_POINT** can have decimals (for example 2.5).
- Both are set in the console (Setup tab) or with environment variables, and lock when the auction starts.
- JC is rounded to a whole number. Quiz points can have decimals (partial marks).
- The defaults (1000 and 5) are placeholders. Set the real values before the event.
- Teams see only their **balance**, never their quiz points. (A team that knows the base and the multiplier could still work out
  its points from its first balance, so keep those two numbers to yourselves if that matters.)

## Event day, step by step

All of this is done in the organiser console. The three buttons at the top (**1. Quiz, 2. Design round, 3. Auction**)
are the stage. Teams see the screen that matches the stage.

1. **Before teams arrive.** Teams tab, box 1: paste or upload the team names. Every team gets a PIN.
   Download the list (teams and PINs) or press **Print PIN slips**. Quiz tab: load the questions. Setup tab: set the quiz time.
   Do a rehearsal, then **Setup, Reset everything**.
2. **Quiz.** Stage 1. Teams log in with team name and PIN and wait. Press **Open quiz to teams**. Each team presses **Start**
   and gets the whole paper with one countdown (default 20 minutes). Press **Close quiz now** when done: teams still
   writing are submitted with the answers they have saved. In the Quiz tab you see every team's progress and score.
   **Review** shows each answer and lets you override the marks for one question (useful for written answers).
3. **Design round.** Stage 2. Teams see a "please wait" screen. Volunteers check designs offline.
4. **Auction list.** Teams tab, box 2: paste the teams that passed, one per line, optionally with a hall:
   `Alpha Bots, 2`. This replaces the list. Press **Seat unassigned teams in halls** to fill the rest.
   Only these teams can enter the auction and the shop.
5. **Auction.** Stage 3, then **Start auction**. The auction runs as before: pay-your-bid, going once and twice, clock resets
   in the last seconds, pause, add time, announcements. Teams can buy essentials from the Shop at any time while the stage is
   Auction. Teams not on the list see "not for your team".
6. **Handover.** Handover tab: a checklist per team (won lots and shop buys, essentials included) you can print, a tick for
   "handed over", the total number of pieces to bring out of the store, and the final results CSV.

## Essentials (sold in the shop, not free, not auctioned)

`essentials.json` lists the essential components (ESP32 and the like). Each one is a separate shop item with its own price,
and a team buys only the ones it wants. Nothing is compulsory and nothing is included for free.

    { "name": "ESP32 DevKit (WiFi + Bluetooth)", "price": 40, "stock": 12, "qty": 1 }

- `price`: JC per purchase (whole number above 0). Rows without a price are skipped, with a message in the log.
- `stock`: how many purchases each hall can make (default 10). Halls have separate stock, as in the auction.
- `qty`: pieces handed over per purchase (default 1).
- They show first in the Shop tab, under the heading **Essentials**, and are paid from the team's free balance.
- Do not list the same part in `items.json`, or it will also be auctioned.
- **The list and prices in the package are placeholders. Edit them.**
- Any item in `items.json` in the category "Wiring & Basics", or starting at 3 JC or less, is also sold in the shop.

## Quiz questions

Load them in the console (Quiz tab) as JSON, or put them in `quiz.json` before the first start.
The right answers and marking never leave the server. A team sees the question, its options, its marks and a plain-words
description of the marking. It never sees the right answer or its own score.

Each question has `id`, `type`, `text`, `marks` and optional `negative` (taken off for a wrong answer).
A `seconds` field from older files is ignored: the time is for the whole paper.

| type | extra fields | marking |
|---|---|---|
| `mcq` | `options`, `answer` (number of the right option, from 0) | full marks if right, `-negative` if wrong, 0 if skipped |
| `multi` | `options`, `answer` (list), `partial` (default true) | Partial: marks shared across the right options, each wrong tick removes `negative` (or an equal share), never below 0. With `"partial": false`: all or nothing |
| `numeric` | `answer`, `tolerance`, `partial` (list of `{ "within", "fraction" }`) | full marks within the tolerance, a fraction of the marks when close, else `-negative` |
| `text` | `answer` (accepted answers), `keywords` (list of `{ "words": [...], "marks" }`) | full marks for an accepted answer (case and punctuation ignored), else the sum of the keyword marks (capped at `marks`) |

Example: see `quiz.json`.

How the paper works:

- **One timer for the whole quiz** (Setup tab, in minutes, or `QUIZ_SEC`). Each team's clock starts when that team presses
  Start. It is checked on the server, and a short grace period covers network delay.
- Teams can answer in **any order**, go back, and change answers until they press **Finish and submit** or the time ends.
  Every answer is saved as the team goes, so a reload or a new phone continues with the same answers and the same time left.
- Marking happens when the paper ends (submit, time up, or you close the quiz). Whatever was saved counts.
- Each team gets its own random order, and multiple-choice options are shuffled per team.
- Set **Questions per team** below the total to give each team a random subset. Then teams face different questions,
  so keep the marks equal if you do that.
- The quiz time and the number of questions cannot be changed while the quiz is open.

## Settings (environment variables, or a `.env` file)

| Variable | Default | Meaning |
|---|---|---|
| PORT | 3000 | Port to listen on (Render sets this) |
| ORGANISER_KEY | JCkPwM | Key for the organiser console. Change it before the event. |
| EVENT_NAME | JIDO PreDastaan | Name shown on the pages |
| BASE_JC | 1000 | JC every team starts with |
| JC_PER_POINT | 5 | JC added per quiz point |
| QUIZ_SEC | 1200 | Seconds for the whole quiz, per team |
| QUIZ_COUNT | 0 | Questions per team (0 = all) |
| HALLS | 5 | Number of halls (auction) |
| HALL_CAPACITY | 10 | Teams per hall |
| PER_SLOT | 6 | Lots opened together in one session |
| ROUND_SEC | 90 | Length of an auction session |
| GAP_SEC | 5 | Pause between sessions |
| SNIPE_SEC | 10 | A bid in the last N seconds resets the clock to N seconds |
| MAX_EXTENSIONS | 3 | Most resets per session |
| MIN_INCREMENT | 2 | Smallest raise over your own last bid |
| TRUST_PROXY | 0 | Set to 1 behind a proxy such as Render |
| DATA_DIR | ./data | Where state.json and the backups are saved (on Render: /var/data) |
| ITEMS_FILE, ESSENTIALS_FILE, QUIZ_FILE | ./items.json, ./essentials.json, ./quiz.json | Auction lots, essentials, first quiz |

Example: `ORGANISER_KEY=MyNewKey BASE_JC=800 node server.js`
(Windows PowerShell: `$env:ORGANISER_KEY="MyNewKey"; node server.js`)

## How bidding works

- Each lot has some number of lots for sale **in each hall** (`lots available per hall` in `items.json`).
  The highest bidders take them and every winner pays **their own bid**. Equal bids: the earlier one wins.
- Because every hall bids separately, the store needs (lots per hall x pieces) for each hall you use.
  The Handover tab shows the exact total once the auction is over.
- You can raise your own bid by at least MIN_INCREMENT. Bids cannot be withdrawn.
- A bid that is in a winning place holds that many JC, and you cannot bid more than your free balance.
  Shop purchases are paid from the same free balance.

`items.json` rows are `[category, name, lot size, lots available per hall, starting bid]`.

## Safety and limits

- The server checks everything: answers, timing, bid size, balance, hall, stock. A modified page cannot cheat.
- Only teams you imported can log in. Wrong PINs are limited to 5 tries, then a 30 second wait.
- The organiser key is sent in a request header and checked on the server, with a limit on wrong tries.
  Use a long random key (the Render blueprint generates one).
- State is saved to `DATA_DIR/state.json` after each change and reloaded on restart. A copy is written to
  `backup-session-N.json` each time an auction session closes.
- All state is kept in one process. Run exactly one copy of the server. This is fine for a few hundred teams.
- Quiz marks, base JC and the multiplier cannot be changed once the auction has started.

## Test

    npm test

Starts a throwaway server and runs 99 checks: login, the closed team list, the overall quiz timer and time-up submission,
saved answers, marking (all four question types, partial marks, overrides), hidden scores, base + quiz JC, stages, auction
list and halls, bidding, settlement, priced essentials in the shop, handover, CSV exports and reset.

Project files: `server.js`, `items.json`, `essentials.json`, `quiz.json`, `render.yaml`, `public/index.html` (teams),
`public/organiser.html` (organiser), `public/assets/` (styles and scripts), `test.js`.
