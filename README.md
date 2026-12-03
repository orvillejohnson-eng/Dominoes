# CutThroat Dominoes

A lichess-style site for Jamaican dominoes, built for a school or community. It runs on one small server.

- **Two games:** Cut Throat (every player for themselves) and Partners (2 v 2, partner across).
- **Accounts** with an optional community signup code. Guests can still play casual games.
- **Ratings** for each mode, a **leaderboard**, **player profiles** with game history, and **replays** of every saved game.
- **Quick pairing**, **private tables** you invite friends to by link, **open tables** listed in the lobby, and **bots** for empty seats.
- **Game options:** time per move (10/20/30/60 s or no clock), play to 3 or 6, rated or casual.
- **Players who leave:** if someone disconnects, their turn is auto-played after 5 s. After 2 minutes, or if they click *Leave game*, a bot plays out their seat.
- **Chat** for signed-in players, **quick shouts** for everyone at the table, a bad-word filter, **reporting**, and an **admin page** to mute and ban.
- **Arena tournaments:** an admin schedules one, players join, and everyone who's free is paired automatically until time runs out. Winning a game is worth 2 points.
- The tiles look like real dominoes. Your hand is fanned in a hand that moves, you can drag to play or slam, the table shakes on a slam, and you can upload a photo or pick an emoji avatar.

## Run locally

```bash
npm install
npm start               # http://localhost:3000
npm test                # rules + ratings unit tests (2,000 simulated matches)
npm run test:e2e        # full end-to-end run: accounts, rated game, tables, chat, moderation, arena, bans
```

Needs **Node 22.13+**, because it uses Node's built-in SQLite and has no database server to install.

## Settings (`.env`)

Copy `.env.example` to `.env`:

| Setting | What it does |
|---|---|
| `SIGNUP_CODE` | People must enter this code to create an account. Share it only with your community. Leave it empty to allow anyone. |
| `ADMIN_USERS` | Comma-separated usernames that are always admins. **The very first account created is an admin automatically.** |
| `DATA_DIR` | Where the database file lives (default `./data`). |

## Deploy on Amazon Lightsail

1. Create an **Ubuntu 24.04** instance in **us-east-1 (Virginia)**, on the $5 plan or higher. Attach a **Static IP**, and open ports **80** and **443** under *Networking*.
2. *(Optional)* Point your domain's A record at the static IP.
3. Copy the project to the server (`git clone …` or `scp`), then run:
   ```bash
   cd domino
   sudo bash deploy/setup-lightsail.sh yourdomain.com you@email.com   # with free HTTPS
   sudo bash deploy/setup-lightsail.sh                                # no domain: http://<ip>
   ```
   This installs Node 22, Nginx (with WebSocket forwarding), PM2 (restarts after crashes and reboots), a free Let's Encrypt HTTPS certificate if you gave a domain, and a **nightly database backup** (kept for 14 days in `data/backups/`). It also creates `.env` with a random community code and prints the code.
4. **Open the site and sign up first.** That account becomes the admin.
5. To ship changes later, run `bash deploy/update.sh`. It warns you if games are being played, **backs up the database first** (to `data/backups/before-update-*.db`), then downloads, installs and restarts. Members, ratings and games are never touched by an update. To change settings, edit `.env`, then run `pm2 restart deploy/ecosystem.config.cjs --update-env`.

Restarting the server ends games in progress. Finished games, accounts, ratings and tournaments are all kept in the database.

## How things work

### Ratings
Everyone starts at **1500**, with a separate rating for each mode. A game is **rated only when all 4 seats are signed-in people**, so guests or bots make it casual. Ratings move faster for a player's first 10 rated games.
- **Partners:** each team is rated at the average of its two players, using standard Elo.
- **Cut Throat:** the winner gains against each of the three others, and the losers don't trade points with each other.

### Tables
- **Quick pair:** the first 4 people in the queue for a mode are seated together. In Partners, the first two seekers become partners.
- **Create a table:** pick the options, then share the invite link (`/g/<id>`). People choose their seats, and the host can remove someone, fill empty seats with bots, and start the game. "Who can join" controls whether it shows in the lobby.
- **Game links last.** While a game is live, its link opens the live game. Once it's over, the same link opens the replay.

### Moderation
- Only signed-in players can type in chat. Guests get the quick-shout buttons.
- There's a light bad-word filter (`BAD_WORDS` in `server/server.js`; add your own).
- Hovering a chat message shows ⚑ to report it. Reports go to **Admin**, where you can **mute** (no chat), **ban** (signs them out, blocks login, and a bot takes their seat), **dismiss** the report, or make someone an admin.

### Tournaments (arena)
- Admins create them on **Tournaments**: game mode, start time, length (30 min to 2 h) and time per move.
- Players join with an account. While the arena is running, anyone who has joined and isn't already in a game is paired automatically, 4 at a time. Arena games are rated.
- Points: **2 for each game you win** (both partners score in Partners). The order is points, then wins, then fewest games played.

## Shuffle, draw and slams

- **Shuffle:** before every hand the tiles lie face down on the table. Before the first hand a random player shuffles. After that, the player **right after the hand's winner** shuffles (never the winner; in Partners, always someone from the losing team; after a tied lock, the player after the poser). The shuffler presses and drags on the table to wash the tiles while everyone watches, then presses **Done** (within 15 s, or the server finishes for them).
- **Draw:** the tiles are spread out face down and everyone clicks 7 to pick them up. **The shuffler draws last**, so they get the final 7. The server decides secretly which tile lies under each spot, so nobody can peek. Bots and players who don't pick in time (25 s) get random tiles.
- **Reveal:** your 7 tiles flip into your hand and play begins.
- **Slams:** any tile can be played normally or slammed. On your **winning (last) tile** you can also do a **Double** or **Triple** slam, which knocks the line out of shape. A **Quadruple** slam is unlocked only when the three other players all passed in a row right before your winning tile; it scatters the whole board. The server checks these rules, and slams show as 💥 in the move list and replays.

## Supporters & sponsors (Patreon / PayPal)

- Put your links in `.env` as `PATREON_URL=` and `PAYPAL_URL=`, then restart. The **⭐ Support** page shows them, plus supporter perks, sponsors and a supporters wall.
- When someone pays (with their username in the note), go to **Admin → Players** and click **⭐ +1 month** or **⭐ +1 year**. That adds to any time they already have. **Remove ⭐** ends it. Supporters get a ⭐ next to their name everywhere, and can join **supporter-only tournaments**.
- Add sponsors under **Admin → Sponsors**. When creating a tournament you can name a sponsor and a prize.
- **Prizes are allowed only on free tournaments.** Supporter-only tournaments can't carry a prize, because paid entry plus a prize is what PayPal and many laws treat as gambling. This isn't legal advice; check local rules before offering valuable prizes.

## Friends, invites and watching

- **Friends** (top menu): search players by username, send, accept or decline friend requests, see which friends are online and what they're doing, and remove friends. For safety, adults and juniors can't find, friend or invite each other (admins excepted).
- **Invites:** on the Friends page, or in a table's waiting room, click **Invite**. If you're not at a table yet, a private one is made for you. Your friend gets a pop-up with **Join** or **No thanks**, valid for 90 seconds.
- **📺 Watch:** every public live game as a small live board, plus running and upcoming tournaments with time left and the top 3. Private tables aren't shown.
- While you're seated at a table you can browse other pages; a **↩ Back to your table** button takes you back, and you're pulled to the table automatically when the game starts.

## Members and badges (Admin → Members)

- Everyone who has signed up, with join date and time, last seen, games played, age group, status and badges. There are filters (online, new this month, juniors, waiting for a parent, supporters, with badges, in timeout, removed), search, sorting and **Download CSV**. The CSV has no emails or birth dates.
- **Badges:** **Manage badges** to create your own (emoji, name, colour); five starter badges are included. Give one with the **+ badge** menu in a member's row and remove it with ✕. Badges show next to names at the table, on profiles and on the leaderboard.
- **Quick actions per row:** ⭐ supporter, a 1-day timeout, approve a junior, remove (ban), unban, delete, or **Open** for full details and more options.

## Ages, privacy and passwords

- **Sign-up asks for birth month and year** (never shown to others). Under 12: no account, but they can play as guests. Under 18: a **junior** account that stays *waiting for a parent* until an admin approves it (**Admin → Moderation**), after a parent or guardian has agreed.
- **Juniors, guests and accounts without a birth date** use emoji avatars (no photos) and quick shouts (no typing). **Chat is off at any table with a junior or a guest.** Juniors don't see payment buttons.
- **Privacy page** at `/privacy`. Set `OPERATOR_NAME` and `CONTACT_EMAIL` in `.env`. Players can change their password and email, or delete their account, under **Account settings** on their profile.
- **Forgot password:** players with a recovery email (a parent's, for juniors) get a one-time link valid for 1 hour, once SMTP is set up in `.env`. An admin can always make a 24-hour reset link from the player's admin page.

## Admin dashboard (`/admin`)

- **Overview:** who's online and what they're doing, numbers (accounts, new or active this week, games), and items needing attention.
- **Players:** search and sort by newest, last seen or name. Each player page shows their details, ratings, **game log** (with replays), reports and **activity**, plus actions:
  - **Timeout:** 15 min, 1 h, 1 day or 7 days, with a reason. They can watch but not play, chat or join tournaments; a bot takes over any game they're in.
  - **Mute**, **approve a junior**, **make a reset link**, **supporter ⭐**, **make or remove admin**.
  - **Remove from platform (ban,** with a reason; it can be undone**)** or **Delete account** (permanent; their name becomes "deleted player" in old games).
- **Activity log:** sign-ups, logins, failed logins, password resets, games, tournaments, reports and every admin action, kept for 180 days.

## Rules as implemented

### Both modes
| Rule | Implementation |
|---|---|
| Deal | 28 tiles, 7 each, no boneyard |
| First pose | Hand 1: the holder of [6\|6] must play it. After that, the previous hand's winner poses any tile |
| Turn order | Counter-clockwise. You're always at the bottom of the screen |
| Pass | Only allowed with no legal tile, and done automatically |
| Target | 6 points (or 3 for quick games). "SIX LOVE!" when the losers never scored |

### Cut Throat
Playing out wins the hand. On a locked board, the player with the fewest pips wins; a tie means no point. **One All Play Two:** at 1-1-1-1 the next hand is worth 2, and everyone else goes back to 0.

### Partners
Seats 0+2 vs 1+3. Playing out scores for the whole team. On a locked board, the team with the fewest combined pips wins (a tie means no point), and the lowest-pip player on that team poses next.
Not included (they vary by table): keybone bonus points and the strict Six Love streak reset. Both would go in `finishHand()` in `server/engine.js`.

## Code layout

```
server/engine.js    Pure rules engine (also served to the browser for replays)
server/server.js    HTTP API + WebSocket: lobby, tables, games, chat, tournaments, admin
server/db.js        SQLite schema (users, sessions, ratings, games, reports, tournaments)
server/auth.js      Accounts: scrypt passwords, HttpOnly session cookies, signup code
server/ratings.js   Elo for 4 players / teams
public/             No-build browser app: app.js (lobby, tables, game), pages.js (profile, leaderboard,
                    replay, tournaments, admin), ui.js (shared helpers), style.css
deploy/             Lightsail setup, Nginx config, PM2 process file, update script
test/               Unit tests        e2e/  End-to-end test against a real server
```

## Room to grow
- One server comfortably handles hundreds of players at once, which is plenty for a school or community. If you outgrow it, move to Postgres and run several servers with a shared message bus between them.
- Games in progress aren't saved, so they end when the server restarts. Saving them to the database would let them survive a restart.
- Ideas for later: password reset by email, friends lists, private messages, bot partners that play around their partner, tournament rounds with brackets.
