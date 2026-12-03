// Game server: HTTP (static files + JSON API) and WebSocket (lobby, tables, games, chat).
// The server is authoritative (like lichess): clients send intentions, the server validates
// with the engine and pushes each player a personalised view.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  SEATS, MODES, createMatch, startHand, legalMoves, play, pass, botMove, viewFor, parseTile, isDouble,
  fullSet, tileId, shuffle as shuffleTiles, maxSlam,
} from './engine.js';
import { q, tx, logActivity } from './db.js';
import * as auth from './auth.js';
import { ratingChanges, START } from './ratings.js';
import { sendMail, mailEnabled } from './mail.js';

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const SPEED = Number(process.env.GAME_SPEED) || 1; // >1 only for automated tests
const BOT_DELAY = 1100 / SPEED;
const PASS_DELAY = 900 / SPEED;
const AWAY_MOVE_DELAY = 5000 / SPEED;        // a disconnected player's turn is auto-played after this
const TAKEOVER_AFTER = 120_000 / SPEED;      // disconnected this long => a bot takes the seat for good
const NEXT_HAND_DELAY = 5000 / SPEED;
const BIG_SLAM_EXTRA = 3000 / SPEED;         // extra time to admire a double/triple/quadruple slam
const SHUFFLE_TIME = 15_000 / SPEED;         // shuffler must finish washing within this
const SHUFFLE_MIN = 1200 / SPEED;            // ...and wash for at least this long
const BOT_SHUFFLE = 2500 / SPEED;
const DRAW_TIME = 25_000 / SPEED;            // everyone (except the shuffler) picks 7 tiles
const SHUFFLER_DRAW_TIME = 12_000 / SPEED;   // then the shuffler takes the last 7
const DEAL_TICK = Math.max(30, 220 / SPEED); // bots pick a tile about every tick
const KEEP_FINISHED = 10 * 60_000;   // finished games stay watchable in memory this long
const MAX_AVATAR_BYTES = 60_000;
const TURN_CHOICES = [0, 10, 20, 30, 60];
const TARGET_CHOICES = [3, 6];
const SHOUTS = { bam: 'BAM! 💥', tek: 'Tek dat!', pass: 'Knock knock ✊', six: 'Six love! 🔥', gg: 'Good game 🤝', lie: 'A lie! 😤', nice: 'Nice play 👏', hurry: 'Play nuh! ⏱' };
const BAD_WORDS = ['fuck', 'shit', 'bitch', 'cunt', 'nigger', 'faggot', 'bombo', 'bumbo', 'rassclaat', 'rasshole', 'pussy', 'dick']; // extend as needed

const secureRandom = () => crypto.randomInt(0, 2 ** 32) / 2 ** 32;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, ''); // e.g. https://dominoes.tkcinnovate.com (used in emailed links)
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || '';
const OPERATOR_NAME = process.env.OPERATOR_NAME || 'TKC Innovate';
const PATREON_URL = process.env.PATREON_URL || '';
const PAYPAL_URL = process.env.PAYPAL_URL || '';
// badges: [{ id, emoji, name, color }] for one user, or a map for many
const badgesOf = (userId) => (userId ? q.all('SELECT b.id, b.emoji, b.name, b.color FROM user_badges ub JOIN badges b ON b.id = ub.badge_id WHERE ub.user_id = ? ORDER BY b.id', userId) : []);
function badgesFor(ids) {
  const map = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return map;
  for (const r of q.all(`SELECT ub.user_id, b.id, b.emoji, b.name, b.color FROM user_badges ub JOIN badges b ON b.id = ub.badge_id WHERE ub.user_id IN (${ids.map(() => '?').join(',')}) ORDER BY b.id`, ...ids)) {
    map.get(r.user_id)?.push({ id: r.id, emoji: r.emoji, name: r.name, color: r.color });
  }
  return map;
}
const isSupporter = (row) => !!row && Number(row.supporter_until || 0) > Date.now();
const shortId = (n = 6) => crypto.randomBytes(n).toString('base64url').replace(/[-_]/g, 'x').slice(0, n + 2);
const modeOf = (m) => (MODES.includes(m) ? m : 'cutthroat');

// =====================================================================================
// Connected users. Account users are keyed "a:<id>", guests by the token in their browser.
// =====================================================================================
const users = new Map(); // key -> { key, accountId, name, role, muted, guest, avatar, pid, sockets, gameId, lastChat, lastShout }
const guestByPid = new Map();

const send = (ws, msg) => ws.readyState === 1 && ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
const sendUser = (key, msg) => { const s = typeof msg === 'string' ? msg : JSON.stringify(msg); users.get(key)?.sockets.forEach((ws) => send(ws, s)); };
const online = (key) => !!users.get(key)?.sockets.size;

function accountAvatar(row) {
  if (row.avatar_ver) return { img: `/avatar/u/${row.id}?v=${row.avatar_ver}` };
  return { emoji: row.avatar_emoji || '🙂' };
}
function publicAvatar(u) {
  if (!u) return { emoji: '🙂' };
  if (u.accountId) return u.avatar;
  return u.avatar?.img ? { img: `/avatar/g/${u.pid}?v=${u.avatar.ver}` } : { emoji: u.avatar?.emoji || '🙂' };
}
function parseAvatar(a) {
  if (!a || typeof a !== 'object') return null;
  if (typeof a.emoji === 'string' && a.emoji.length <= 16) return { emoji: a.emoji };
  const m = typeof a.img === 'string' && a.img.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (m) {
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length <= MAX_AVATAR_BYTES) return { img: buf, mime: m[1], ver: Date.now().toString(36) };
  }
  return null;
}
const getRating = (accountId, mode) =>
  q.get('SELECT rating, games, wins FROM ratings WHERE user_id = ? AND mode = ?', accountId, mode) || { rating: START, games: 0, wins: 0 };

function meFor(u) {
  return {
    key: u.accountId ? null : u.key, name: u.name, guest: !u.accountId, role: u.role, avatar: publicAvatar(u), accountId: u.accountId, ageGroup: u.ageGroup || 'guest',
    timeout: timedOut(u) ? { until: u.timeoutUntil, reason: u.timeoutReason || '' } : null,
  };
}
// Only signed-in adults may upload a photo or type in chat. Juniors, accounts waiting for parent consent,
// accounts without a birth date, and guests (whose age we don't know) use emojis and quick shouts.
// Timeouts: the player can log in and watch, but not play, chat or shout until it ends.
const timedOut = (u) => !!u?.timeoutUntil && u.timeoutUntil > Date.now();
const timeoutMsg = (u) => `You're in a timeout until ${new Date(u.timeoutUntil).toUTCString().replace(' GMT', ' UTC')}${u.timeoutReason ? ` (${u.timeoutReason})` : ''}`;
const fullAccess = (u) => !!u?.accountId && u.ageGroup === 'adult';
const canPlayRated = (u) => !!u?.accountId && (u.ageGroup === 'adult' || u.ageGroup === 'junior');

// =====================================================================================
// Games and tables
// =====================================================================================
const games = new Map(); // id -> Game
const queues = Object.fromEntries(MODES.map((m) => [m, []])); // quick-pair queues (user keys)
const unqueue = (key) => MODES.forEach((m) => { queues[m] = queues[m].filter((k) => k !== key); });

const BOTS = [['Bot Babsy', '🦜'], ['Bot Dukes', '🦁'], ['Bot Pinchie', '🦀'], ['Bot Marva', '🌺'], ['Bot Teacha', '🐐'], ['Bot Shortie', '🐓']];
function botSeat(taken = []) {
  const free = BOTS.filter(([n]) => !taken.includes(n));
  const [name, emoji] = free[Math.floor(Math.random() * free.length)] || ['Bot', '🤖'];
  return { key: `bot:${shortId()}`, name, emoji, bot: true };
}
function seatFor(u, mode) {
  const s = { key: u.key, accountId: u.accountId, name: u.name, guest: !u.accountId, bot: false, supporter: !!u.supporter, adult: fullAccess(u), ratedOk: canPlayRated(u), badges: u.badges || [] };
  if (u.accountId) s.rating = Math.round(getRating(u.accountId, mode).rating);
  return s;
}

class Game {
  // visibility: 'quick' (matchmaking), 'open' (listed in lobby), 'private' (link only), 'bots', 'arena'
  constructor({ mode = 'cutthroat', turnSeconds = 30, target = 6, rated = false, visibility = 'quick', hostKey = null, tournamentId = null }) {
    this.id = shortId();
    this.mode = modeOf(mode);
    this.options = {
      turnSeconds: TURN_CHOICES.includes(turnSeconds) ? turnSeconds : 30,
      target: TARGET_CHOICES.includes(target) ? target : 6,
      rated: !!rated,
    };
    this.visibility = visibility;
    this.hostKey = hostKey;
    this.tournamentId = tournamentId;
    this.seats = [null, null, null, null];
    this.status = 'waiting';
    this.spectators = new Set();
    this.chat = [];
    this.timer = null;
    this.deadline = null;
    this.ratingDiff = null;
    this.created = Date.now();
    games.set(this.id, this);
  }

  seatOf(key) { return this.seats.findIndex((s) => s?.key === key); }
  humans() { return this.seats.filter((s) => s && !s.bot); }

  sit(u, seat) {
    if (this.status !== 'waiting') throw new Error('Game already started');
    if (u.gameId && u.gameId !== this.id) throw new Error('You are already at another table');
    if (!(seat >= 0 && seat < SEATS) || this.seats[seat]) throw new Error('Seat taken');
    const cur = this.seatOf(u.key);
    if (cur >= 0) this.seats[cur] = null;
    this.seats[seat] = seatFor(u, this.mode);
    u.gameId = this.id;
    unqueue(u.key);
    this.update();
  }
  stand(u) {
    const i = this.seatOf(u.key);
    if (i < 0 || this.status !== 'waiting') return;
    this.seats[i] = null;
    u.gameId = null;
    if (u.key === this.hostKey) {
      const next = this.humans()[0];
      if (next) this.hostKey = next.key; else return this.abort('The host left');
    }
    this.update();
  }
  fillBots() {
    for (let i = 0; i < SEATS; i++) if (!this.seats[i]) this.seats[i] = botSeat(this.seats.filter(Boolean).map((s) => s.name));
  }

  start() {
    if (this.status !== 'waiting') return;
    if (this.seats.some((s) => !s)) throw new Error('Fill every seat first (or add bots)');
    this.ratedAtStart = this.options.rated && this.seats.every((s) => !s.bot && s.accountId && s.ratedOk);
    this.options.rated = this.ratedAtStart;
    this.status = 'playing';
    this.started = Date.now();
    this.match = createMatch({ mode: this.mode, target: this.options.target, turnSeconds: this.options.turnSeconds });
    for (const s of this.humans()) { const u = users.get(s.key); if (u) u.gameId = this.id; }
    this.beginShuffle(Math.floor(Math.random() * SEATS)); // a random player shuffles for the first hand
    for (const s of this.humans()) this.sendChatHistory(s.key);
  }

  publicSeat(s) {
    if (!s) return null;
    const u = users.get(s.key);
    return {
      name: s.name, bot: !!s.bot, guest: !!s.guest, takenOver: !!s.takenOver, rating: s.rating ?? null, supporter: !!s.supporter,
      badges: (s.badges || []).map((b) => ({ emoji: b.emoji, name: b.name })),
      avatar: s.bot ? { emoji: s.emoji } : publicAvatar(u) || { emoji: '🙂' },
      away: !s.bot && !online(s.key),
    };
  }

  stateFor(seat, viewerKey) {
    const base = {
      type: 'state', gameId: this.id, status: this.status, mode: this.mode, options: this.options,
      visibility: this.visibility, tournamentId: this.tournamentId, you: seat,
      players: this.seats.map((s) => this.publicSeat(s)),
    };
    if (this.status === 'waiting') return { ...base, isHost: viewerKey === this.hostKey };
    base.chat = this.chatRule(users.get(viewerKey));
    return { ...base, deadline: this.deadline, ratingDiff: this.ratingDiff, view: viewFor(this.match, seat), deal: this.dealView(seat) };
  }

  broadcast() {
    this.seats.forEach((s, seat) => { if (s && !s.bot) sendUser(s.key, this.stateFor(seat, s.key)); });
    this.spectators.forEach((ws) => send(ws, this.stateFor(-1, ws.userKey)));
  }
  toAll(msg) {
    const s = JSON.stringify(msg);
    this.seats.forEach((p) => { if (p && !p.bot) sendUser(p.key, s); });
    this.spectators.forEach((ws) => send(ws, s));
  }
  update() { this.broadcast(); broadcastLobby(); }

  move(seat, tile, side, { slam = 0, auto = false } = {}) {
    const level = Math.max(0, Math.min(Number(slam === true ? 1 : slam) || 0, maxSlam(this.match.hand, seat)));
    play(this.match, seat, tile, side);
    const entry = this.match.hand.log.at(-1);
    if (level) entry.slam = level;
    if (auto) entry.auto = true;
    this.tick();
  }

  tick() {
    clearTimeout(this.timer);
    this.deadline = null;
    if (this.status !== 'playing') return;
    if (this.deal) return this.dealTick();
    const { match } = this;
    const hand = match.hand;

    if (match.winner != null) return this.finish();
    if (hand.over) {
      // the player after the winner (never the winner) shuffles; on a tied block, the player after the poser
      const r = hand.result;
      const shuffler = ((r.winner ?? hand.poser) + 1) % SEATS;
      const big = (hand.log.at(-1)?.slam || 0) >= 2;
      this.timer = setTimeout(() => this.beginShuffle(shuffler), NEXT_HAND_DELAY + (big ? BIG_SLAM_EXTRA : 0));
    } else {
      const seat = hand.turn;
      const p = this.seats[seat];
      const moves = legalMoves(hand, seat);
      const autoMove = (opts) => { const m = botMove(hand, seat); this.move(seat, m.tile, m.side, opts); };
      if (!moves.length) {
        this.timer = setTimeout(() => { pass(match, seat); this.tick(); }, PASS_DELAY);
      } else if (p.bot) {
        this.timer = setTimeout(() => {
          const m = botMove(hand, seat);
          const top = maxSlam(hand, seat);
          let slam = !p.takenOver && (isDouble(parseTile(m.tile)) || hand.hands[seat].length <= 2 || Math.random() < 0.2) ? 1 : 0;
          if (!p.takenOver && top >= 3) slam = top === 4 ? 4 : 2 + Math.floor(Math.random() * 2);
          this.move(seat, m.tile, m.side, { slam });
        }, BOT_DELAY + (Math.random() * 600) / SPEED);
      } else if (!online(p.key)) {
        this.deadline = Date.now() + AWAY_MOVE_DELAY;
        this.timer = setTimeout(() => autoMove({ auto: true }), AWAY_MOVE_DELAY);
      } else if (this.options.turnSeconds > 0) {
        this.deadline = Date.now() + this.options.turnSeconds * 1000;
        this.timer = setTimeout(() => autoMove({ auto: true }), this.options.turnSeconds * 1000);
      }
    }
    this.update();
  }

  // A player left for good: a bot plays out their seat (their result still counts).
  takeOver(seat, reason) {
    const s = this.seats[seat];
    if (!s || s.bot) return;
    s.bot = true; s.takenOver = true; s.emoji = '🤖';
    const u = users.get(s.key);
    if (u?.gameId === this.id) u.gameId = null;
    this.systemChat(`${s.name} ${reason}. A bot is playing their tiles.`);
    if (!this.seats.some((x) => !x.bot)) return this.abort('Everyone left');
    this.tick();
  }

  // ======== shuffle → draw → reveal ========
  // Shuffle: the shuffler "washes" the face-down tiles (everyone sees it), then presses Done.
  // Draw: the tiles are laid out face down; everyone picks 7, the shuffler last.
  // The server secretly decides which tile is under each spot, so nobody can peek.
  beginShuffle(shuffler) {
    clearTimeout(this.timer);
    this.deal = { phase: 'shuffle', shuffler, washing: false, washStart: 0, washed: 0, started: Date.now(), deadline: Date.now() + SHUFFLE_TIME };
    this.dealTick();
  }
  isAuto(seat) { const s = this.seats[seat]; return s.bot || !online(s.key); }
  wash(seat, on) {
    const d = this.deal;
    if (!d || d.phase !== 'shuffle' || seat !== d.shuffler) return;
    if (on && !d.washing) { d.washing = true; d.washStart = Date.now(); }
    if (!on && d.washing) { d.washing = false; d.washed += Date.now() - d.washStart; }
    this.broadcast();
  }
  shuffleDone(seat, force = false) {
    const d = this.deal;
    if (!d || d.phase !== 'shuffle' || (!force && seat !== d.shuffler)) return;
    if (!force && Date.now() - d.started < SHUFFLE_MIN) return;
    // 28 face-down spots in a loose, messy spread; which tile is where stays on the server
    const layout = Array.from({ length: 28 }, (_, i) => {
      const col = i % 7; const row = Math.floor(i / 7);
      return {
        x: Math.round((14 + col * 12 + (Math.random() * 6 - 3)) * 10) / 10,
        y: Math.round((22 + row * 18 + (Math.random() * 8 - 4)) * 10) / 10,
        r: Math.round(Math.random() * 50 - 25),
      };
    });
    this.deal = {
      phase: 'draw', shuffler: d.shuffler, layout, owners: Array(28).fill(null),
      secret: shuffleTiles(fullSet(), secureRandom).map(tileId),
      deadline: Date.now() + DRAW_TIME, shufflerTurn: false,
    };
    this.dealTick();
  }
  pick(seat, pos) {
    const d = this.deal;
    if (!d || d.phase !== 'draw') return 'Not drawing now';
    if (!(pos >= 0 && pos < 28) || d.owners[pos] != null) return 'That tile is taken';
    const count = d.owners.filter((o) => o === seat).length;
    if (count >= 7) return 'You have your 7';
    if (seat === d.shuffler && !d.shufflerTurn) return 'The shuffler draws last';
    d.owners[pos] = seat;
    if (!d.shufflerTurn && d.owners.filter((o) => o != null && o !== d.shuffler).length === 21) {
      d.shufflerTurn = true;
      d.deadline = Date.now() + SHUFFLER_DRAW_TIME;
    }
    if (d.owners.every((o) => o != null)) return this.reveal();
    this.broadcast();
    return null;
  }
  reveal() {
    const d = this.deal;
    const hands = [0, 1, 2, 3].map((s) => d.secret.filter((_, i) => d.owners[i] === s));
    this.deal = null;
    clearTimeout(this.timer);
    startHand(this.match, null, hands);
    this.tick();
  }
  dealTick() {
    clearTimeout(this.timer);
    const d = this.deal;
    if (!d || this.status !== 'playing') return;
    const now = Date.now();
    if (d.phase === 'shuffle') {
      if (this.isAuto(d.shuffler)) {
        if (!d.washing && now - d.started < BOT_SHUFFLE) { d.washing = true; d.washStart = now; }
        if (now - d.started >= BOT_SHUFFLE) { d.washing = false; return this.shuffleDone(d.shuffler, true); }
        this.broadcast();
        this.timer = setTimeout(() => this.dealTick(), BOT_SHUFFLE - (now - d.started) + 5);
        return;
      }
      if (now >= d.deadline) return this.shuffleDone(d.shuffler, true);
      this.broadcast();
      this.timer = setTimeout(() => this.dealTick(), d.deadline - now + 5);
      return;
    }
    // draw: bots, away players and (after the deadline) everyone left get a random free tile, one per tick
    const free = () => d.owners.flatMap((o, i) => (o == null ? [i] : []));
    const overdue = now >= d.deadline;
    for (let seat = 0; seat < SEATS; seat++) {
      if (!this.deal || this.deal !== d) return;
      const mine = d.owners.filter((o) => o === seat).length;
      if (mine >= 7) continue;
      if (seat === d.shuffler && !d.shufflerTurn) continue;
      if (this.isAuto(seat) || overdue) {
        const f = free();
        this.pick(seat, f[Math.floor(Math.random() * f.length)]);
        if (!this.deal) return; // revealed
      }
    }
    this.broadcast();
    this.timer = setTimeout(() => this.dealTick(), DEAL_TICK);
  }
  dealView(seat) {
    const d = this.deal;
    if (!d) return null;
    const base = { phase: d.phase, shuffler: d.shuffler, deadline: d.deadline };
    if (d.phase === 'shuffle') return { ...base, washing: d.washing, canFinish: seat === d.shuffler && Date.now() - d.started >= SHUFFLE_MIN };
    const counts = [0, 1, 2, 3].map((s) => d.owners.filter((o) => o === s).length);
    const canPick = seat >= 0 && counts[seat] < 7 && (seat !== d.shuffler || d.shufflerTurn);
    return { ...base, layout: d.layout, owners: d.owners, counts, canPick, shufflerTurn: d.shufflerTurn };
  }

  finish() {
    if (this.status === 'finished') return;
    this.status = 'finished';
    clearTimeout(this.timer);
    const { match } = this;
    const winnerTeam = match.winner;
    const accounts = this.seats.map((s) => (s?.accountId ? s : null));

    let diffs = null;
    if (this.options.rated) {
      const before = this.seats.map((s) => getRating(s.accountId, this.mode));
      diffs = ratingChanges(this.mode, before, match.teams, winnerTeam);
      this.ratingDiff = diffs;
    }
    const winnersSeats = new Set(match.teams[winnerTeam]);
    const data = {
      players: this.seats.map((s) => ({ name: s.name, accountId: s.accountId || null, bot: !!s.bot, guest: !!s.guest, takenOver: !!s.takenOver, rating: s.rating ?? null, emoji: s.emoji || null })),
      teams: match.teams, scores: match.scores, rules: match.rules, options: this.options,
      hands: match.history, chat: this.chat.slice(-200), ratingDiff: diffs,
    };
    try {
      tx(() => {
        if (accounts.some(Boolean)) {
          q.run('INSERT INTO games (id, mode, rated, tournament_id, started, finished, winner_team, six_love, data) VALUES (?,?,?,?,?,?,?,?,?)',
            this.id, this.mode, this.options.rated ? 1 : 0, this.tournamentId, this.started, Date.now(), winnerTeam, match.sixLove ? 1 : 0, JSON.stringify(data));
        }
        accounts.forEach((s, seat) => {
          if (!s) return;
          const won = winnersSeats.has(seat) ? 1 : 0;
          let before = null; let after = null;
          if (diffs) {
            const r = getRating(s.accountId, this.mode);
            before = r.rating; after = r.rating + diffs[seat];
            q.run(`INSERT INTO ratings (user_id, mode, rating, games, wins) VALUES (?, ?, ?, 1, ?)
                   ON CONFLICT(user_id, mode) DO UPDATE SET rating = excluded.rating, games = games + 1, wins = wins + excluded.wins`,
            s.accountId, this.mode, after, won);
          }
          q.run('INSERT OR IGNORE INTO game_players (game_id, user_id, seat, won, rating_before, rating_after) VALUES (?,?,?,?,?,?)',
            this.id, s.accountId, seat, won, before, after);
          if (this.tournamentId) {
            q.run('UPDATE tournament_players SET games = games + 1, wins = wins + ?, points = points + ? WHERE tournament_id = ? AND user_id = ?',
              won, won ? 2 : 0, this.tournamentId, s.accountId);
          }
        });
      });
    } catch (e) { console.error('Saving game failed', e); }
    const summary = `${this.mode === 'partner' ? 'Partners' : 'Cut Throat'}${this.options.rated ? ' rated' : ''} · ${match.scores.join('–')} · game ${this.id}`;
    accounts.forEach((s, seat) => { if (s) logActivity(winnersSeats.has(seat) ? 'game_won' : 'game_lost', { userId: s.accountId, detail: summary }); });

    for (const s of this.seats) { const u = users.get(s.key); if (u?.gameId === this.id) u.gameId = null; }
    this.broadcast();
    broadcastLobby();
    setTimeout(() => games.delete(this.id), KEEP_FINISHED);
  }

  abort(reason) {
    clearTimeout(this.timer);
    this.status = 'aborted';
    for (const s of this.seats) { const u = s && users.get(s.key); if (u?.gameId === this.id) u.gameId = null; }
    this.toAll({ type: 'aborted', gameId: this.id, reason });
    games.delete(this.id);
    broadcastLobby();
  }

  // ---- chat ----
  // Free typing only when every human at the table is a signed-in adult; otherwise quick shouts only.
  chatRule(u) {
    if (!u?.accountId) return { allowed: false, reason: 'guest' };
    if (!fullAccess(u)) return { allowed: false, reason: 'junior' };
    if (this.seats.some((s) => s && !s.bot && !s.adult)) return { allowed: false, reason: 'table' };
    return { allowed: true };
  }
  canSee(u, ws) { return this.seatOf(u.key) >= 0 || this.spectators.has(ws); }
  systemChat(text) { this.pushChat({ id: shortId(), system: true, text, ts: Date.now() }); }
  pushChat(m) { this.chat.push(m); if (this.chat.length > 200) this.chat.shift(); this.toAll({ type: 'chat', gameId: this.id, msg: m }); }
  sendChatHistory(key, ws) {
    const msg = { type: 'chatHistory', gameId: this.id, msgs: this.chat.slice(-60) };
    if (ws) send(ws, msg); else sendUser(key, msg);
  }

  summary() {
    return {
      id: this.id, mode: this.mode, status: this.status, options: this.options, visibility: this.visibility,
      players: this.seats.map((s) => s?.name || null),
      teams: this.match?.teams || (this.mode === 'partner' ? [[0, 2], [1, 3]] : [[0], [1], [2], [3]]),
      scores: this.match?.scores || null, handNo: this.match?.handNo || 0,
    };
  }
}

function quickGame(keys, mode, extra = {}) {
  const seatsOrder = mode === 'partner' ? [keys[0], keys[2], keys[1], keys[3]] : keys; // first two seekers become partners
  const allAccounts = keys.every((k) => canPlayRated(users.get(k)));
  const g = new Game({ mode, rated: allAccounts, visibility: 'quick', ...extra });
  seatsOrder.forEach((k, i) => { const u = users.get(k); g.seats[i] = seatFor(u, mode); u.gameId = g.id; unqueue(k); });
  g.start();
  return g;
}

function tryPair() {
  for (const mode of MODES) {
    queues[mode] = queues[mode].filter((k) => online(k) && !users.get(k).gameId);
    while (queues[mode].length >= SEATS) quickGame(queues[mode].splice(0, SEATS), mode);
  }
  broadcastLobby();
}

// =====================================================================================
// Lobby
// =====================================================================================
function tournamentList() {
  return q.all(`SELECT t.*, (SELECT COUNT(*) FROM tournament_players p WHERE p.tournament_id = t.id AND p.active = 1) AS players
                FROM tournaments t WHERE t.status != 'finished' OR t.starts > ? ORDER BY t.starts LIMIT 20`, Date.now() - 864e5 * 3);
}
function lobbyState() {
  const list = [...games.values()];
  return {
    type: 'lobby',
    online: [...users.values()].filter((u) => u.sockets.size).length,
    seeking: Object.fromEntries(MODES.map((m) => [m, queues[m].length])),
    games: list.filter((g) => g.status === 'playing' && g.visibility !== 'private').map((g) => g.summary()),
    tables: list.filter((g) => g.status === 'waiting' && g.visibility === 'open').map((g) => g.summary()),
    tournaments: tournamentList(),
  };
}
let lobbyPending = false;
function broadcastLobby() {
  if (lobbyPending) return;
  lobbyPending = true;
  setTimeout(() => {
    lobbyPending = false;
    const msg = JSON.stringify(lobbyState());
    for (const u of users.values()) u.sockets.forEach((ws) => send(ws, msg));
  }, 50);
}

// =====================================================================================
// WebSocket messages
// =====================================================================================
const clean = (text) => BAD_WORDS.reduce((t, w) => t.replace(new RegExp(w, 'gi'), '*'.repeat(w.length)), text);

function attachUser(ws, req, msg) {
  const account = auth.userFromToken(auth.parseCookies(req.headers.cookie).sid);
  let u;
  if (account) {
    const key = `a:${account.id}`;
    u = users.get(key) || { key, sockets: new Set(), gameId: null };
    Object.assign(u, { accountId: account.id, name: account.username, role: account.role, muted: !!account.muted, avatar: accountAvatar(account), supporter: isSupporter(account), ageGroup: auth.ageGroup(account), badges: badgesOf(account.id),
      timeoutUntil: account.timeout_until || 0, timeoutReason: account.timeout_reason || '' });
    q.run('UPDATE users SET last_seen = ? WHERE id = ?', Date.now(), account.id);
  } else {
    const key = typeof msg.token === 'string' && msg.token.length >= 8 ? `g:${msg.token.slice(0, 64)}` : `g:${crypto.randomUUID()}`;
    u = users.get(key) || { key, sockets: new Set(), gameId: null, pid: shortId(), avatar: null };
    u.accountId = null; u.role = 'guest'; u.muted = false; u.ageGroup = 'guest';
    u.name = String(msg.name || '').trim().slice(0, 20) || u.name || `Guest-${u.pid.slice(0, 4)}`;
    if (msg.avatar) { const a = parseAvatar(msg.avatar); if (a?.emoji) u.avatar = a; } // guests: emoji only, never photos
    guestByPid.set(u.pid, u);
  }
  users.set(u.key, u);
  if (!u.sockets.size) u.onlineSince = Date.now();
  u.sockets.add(ws);
  ws.userKey = u.key;
  return u;
}

function handle(ws, req, msg) {
  if (msg.type === 'hello') {
    const u = attachUser(ws, req, msg);
    send(ws, { type: 'welcome', token: u.accountId ? null : u.key.slice(2), me: meFor(u) });
    const g = u.gameId && games.get(u.gameId);
    if (g) { send(ws, g.stateFor(g.seatOf(u.key), u.key)); g.sendChatHistory(null, ws); g.broadcast(); }
    send(ws, lobbyState());
    return;
  }
  const u = users.get(ws.userKey);
  if (!u) return send(ws, { type: 'error', message: 'Say hello first' });
  const err = (message) => send(ws, { type: 'error', message });
  const game = () => games.get(msg.gameId);
  if (timedOut(u) && ['seek', 'playBots', 'createTable', 'sit', 'startTable', 'chat', 'shout', 'move', 'pick', 'wash', 'shuffleDone', 'invite', 'inviteReply'].includes(msg.type)) return err(timeoutMsg(u));

  switch (msg.type) {
    case 'profile': {
      const av = msg.avatar ? parseAvatar(msg.avatar) : null;
      if (msg.avatar && !av) return err('That picture is too big or not an image');
      if (av?.img && !fullAccess(u)) return err('Photos are for adult accounts — pick an emoji instead');
      if (u.accountId) {
        if (av?.img) q.run('UPDATE users SET avatar_img = ?, avatar_mime = ?, avatar_ver = ?, avatar_emoji = NULL WHERE id = ?', av.img, av.mime, av.ver, u.accountId);
        else if (av?.emoji) q.run('UPDATE users SET avatar_emoji = ?, avatar_img = NULL, avatar_mime = NULL, avatar_ver = NULL WHERE id = ?', av.emoji, u.accountId);
        u.avatar = accountAvatar(q.get('SELECT * FROM users WHERE id = ?', u.accountId));
      } else {
        if (typeof msg.name === 'string' && msg.name.trim()) u.name = msg.name.trim().slice(0, 20);
        if (av) u.avatar = av;
      }
      send(ws, { type: 'welcome', token: u.accountId ? null : u.key.slice(2), me: meFor(u) });
      const g = u.gameId && games.get(u.gameId);
      if (g) { const s = g.seats[g.seatOf(u.key)]; if (s && !u.accountId) s.name = u.name; g.broadcast(); }
      break;
    }

    // ---- quick pairing & bots ----
    case 'seek':
      if (u.gameId) return err('You are already at a table');
      unqueue(u.key);
      queues[modeOf(msg.mode)].push(u.key);
      tryPair();
      break;
    case 'cancelSeek':
      unqueue(u.key);
      broadcastLobby();
      break;
    case 'playBots': {
      if (u.gameId) return err('You are already at a table');
      unqueue(u.key);
      const g = new Game({ mode: msg.mode, visibility: 'bots', turnSeconds: Number(msg.turnSeconds) || 30, target: Number(msg.target) || 6 });
      g.seats[0] = seatFor(u, g.mode);
      u.gameId = g.id;
      g.fillBots();
      g.start();
      break;
    }

    // ---- private / open tables ----
    case 'createTable': {
      if (u.gameId) return err('You are already at a table');
      const g = new Game({
        mode: msg.mode, turnSeconds: Number(msg.turnSeconds), target: Number(msg.target), rated: !!msg.rated,
        visibility: msg.visibility === 'open' ? 'open' : 'private', hostKey: u.key,
      });
      g.sit(u, 0);
      break;
    }
    case 'sit': {
      const g = game(); if (!g) return err('Table not found');
      let seat = Number(msg.seat);
      if (seat === -1) seat = g.seats.findIndex((x) => !x);
      try { g.sit(u, seat); } catch (e) { err(e.message); }
      break;
    }
    case 'invite': {
      if (!u.accountId) return err('Sign up to invite friends');
      const meRow = q.get('SELECT * FROM users WHERE id = ?', u.accountId);
      const to = q.get('SELECT * FROM users WHERE username = ?', String(msg.username || ''));
      if (!to || friendState(u.accountId, to.id) !== 'friends' || !canConnect(meRow, to)) return err('You can only invite your friends');
      const tu = users.get(`a:${to.id}`);
      if (!tu?.sockets.size) return err(`${to.username} isn't online right now`);
      if (tu.gameId) return err(`${to.username} is already at a table`);
      if (timedOut(tu)) return err(`${to.username} can't play right now`);
      const recent = [...invites.values()].find((i) => i.fromId === u.accountId && i.toId === to.id && i.expires > Date.now());
      if (recent) return err(`You already invited ${to.username} — give them a moment`);
      let g = u.gameId && games.get(u.gameId);
      if (g && g.status !== 'waiting') return err('Finish your current game first');
      if (!g) { // no table yet: make a private one for you, with the usual options
        g = new Game({ mode: msg.mode, turnSeconds: 30, target: 6, rated: true, visibility: 'private', hostKey: u.key });
        g.sit(u, 0);
      }
      if (!g.seats.some((x) => !x)) return err('Your table is full');
      const id = shortId();
      invites.set(id, { fromId: u.accountId, toId: to.id, gameId: g.id, expires: Date.now() + 90_000 });
      notify(to.id, { type: 'invite', id, from: { name: u.name, avatar: publicAvatar(u) }, gameId: g.id, mode: g.mode, options: g.options });
      send(ws, { type: 'info', message: `Invite sent to ${to.username}` });
      break;
    }
    case 'inviteReply': {
      const inv = invites.get(String(msg.id));
      if (!inv || inv.toId !== u.accountId) return;
      invites.delete(String(msg.id));
      const from = q.get('SELECT username FROM users WHERE id = ?', inv.fromId)?.username;
      if (!msg.accept) { notify(inv.fromId, { type: 'info', message: `${u.name} said no thanks this time` }); return; }
      const g = games.get(inv.gameId);
      if (!g || g.status !== 'waiting' || inv.expires < Date.now()) return err(`That invite from ${from} has expired`);
      const seat = g.seats.findIndex((x) => !x);
      if (seat < 0) return err('The table filled up — ask for another invite');
      try { g.sit(u, seat); notify(inv.fromId, { type: 'info', message: `${u.name} joined your table 🎉` }); } catch (e) { err(e.message); }
      break;
    }
    case 'stand': { const g = game(); if (g) g.stand(u); send(ws, lobbyState()); break; }
    case 'addBots': { const g = game(); if (!g || g.hostKey !== u.key) return err('Only the host can do that'); if (g.status === 'waiting') { g.fillBots(); g.update(); } break; }
    case 'kick': {
      const g = game(); if (!g || g.hostKey !== u.key || g.status !== 'waiting') return err('Only the host can do that');
      const s = g.seats[Number(msg.seat)];
      if (s && s.key !== u.key) { const ku = users.get(s.key); if (ku) ku.gameId = null; g.seats[Number(msg.seat)] = null; g.update(); }
      break;
    }
    case 'startTable': { const g = game(); if (!g || g.hostKey !== u.key) return err('Only the host can start'); try { g.start(); } catch (e) { err(e.message); } break; }

    // ---- playing ----
    case 'move': {
      const g = game();
      const seat = g ? g.seatOf(u.key) : -1;
      if (seat < 0 || g.status !== 'playing' || g.seats[seat].bot) return err('Not a player in this game');
      if (g.deal) return err('Wait for the deal');
      try { g.move(seat, String(msg.tile), msg.side === 'R' ? 'R' : 'L', { slam: msg.slam }); } catch (e) { err(e.message); }
      break;
    }
    case 'wash': {
      const g = game(); const seat = g ? g.seatOf(u.key) : -1;
      if (seat >= 0 && g.deal) g.wash(seat, !!msg.on);
      break;
    }
    case 'shuffleDone': {
      const g = game(); const seat = g ? g.seatOf(u.key) : -1;
      if (seat >= 0 && g.deal) { g.wash(seat, false); g.shuffleDone(seat); }
      break;
    }
    case 'pick': {
      const g = game(); const seat = g ? g.seatOf(u.key) : -1;
      if (seat < 0 || !g.deal) return;
      const e = g.pick(seat, Number(msg.pos));
      if (e) err(e);
      break;
    }
    case 'resign': {
      const g = game(); const seat = g ? g.seatOf(u.key) : -1;
      if (seat >= 0 && g.status === 'playing') g.takeOver(seat, 'left the game');
      else if (seat >= 0 && g.status === 'waiting') g.stand(u);
      send(ws, lobbyState());
      break;
    }
    case 'watch': {
      const g = game();
      if (!g) return send(ws, { type: 'notLive', gameId: msg.gameId });
      games.forEach((other) => other.spectators.delete(ws));
      const seat = g.seatOf(u.key);
      if (seat < 0) g.spectators.add(ws);
      send(ws, g.stateFor(seat, u.key));
      if (g.status !== 'waiting') g.sendChatHistory(null, ws);
      break;
    }
    case 'leave':
      games.forEach((g) => g.spectators.delete(ws));
      send(ws, lobbyState());
      break;

    // ---- chat ----
    case 'chat': {
      const g = game(); if (!g || !g.canSee(u, ws)) return;
      const rule = g.chatRule(u);
      if (!rule.allowed) {
        return err({ guest: 'Sign up to chat (guests can use quick shouts)', junior: 'Junior accounts use the quick shouts', table: 'Chat is off at tables with junior players or guests — use the quick shouts' }[rule.reason]);
      }
      if (u.muted) return err('You are muted');
      const now = Date.now();
      if (now - (u.lastChat || 0) < 1500) return err('Slow down a little');
      const text = clean(String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 200));
      if (!text) return;
      u.lastChat = now;
      g.pushChat({ id: shortId(), from: u.name, fromId: u.accountId, text, ts: now });
      break;
    }
    case 'shout': {
      const g = game(); const seat = g ? g.seatOf(u.key) : -1;
      if (seat < 0 || !SHOUTS[msg.key]) return;
      if (Date.now() - (u.lastShout || 0) < 2000) return;
      u.lastShout = Date.now();
      g.toAll({ type: 'shout', gameId: g.id, seat, text: SHOUTS[msg.key] });
      break;
    }
    case 'report': {
      const g = game(); if (!g || !u.accountId) return err('Sign in to report');
      const m = g.chat.find((x) => x.id === msg.msgId);
      if (!m || !m.fromId) return;
      q.run('INSERT INTO reports (created, reporter_id, reported_id, game_id, message) VALUES (?,?,?,?,?)', Date.now(), u.accountId, m.fromId, g.id, m.text);
      logActivity('report', { userId: m.fromId, actorId: u.accountId, detail: `reported chat in game ${g.id}: “${m.text}”` });
      send(ws, { type: 'info', message: 'Thanks — an admin will review it.' });
      break;
    }
    default:
      err(`Unknown message: ${msg.type}`);
  }
}

// Players who stay disconnected too long are replaced by a bot.
setInterval(() => {
  for (const g of games.values()) {
    if (g.status === 'waiting') {
      // drop people who closed the page from waiting tables
      g.seats.forEach((s) => { if (s && !s.bot && !online(s.key) && Date.now() - (s.goneSince ||= Date.now()) > 60_000) { const u = users.get(s.key); if (u) g.stand(u); } });
      continue;
    }
    if (g.status !== 'playing') continue;
    g.seats.forEach((s, seat) => {
      if (!s || s.bot) return;
      if (online(s.key)) { s.goneSince = null; return; }
      s.goneSince ||= Date.now();
      if (Date.now() - s.goneSince > TAKEOVER_AFTER) g.takeOver(seat, 'disconnected');
    });
  }
}, Math.max(100, 10_000 / SPEED));

// =====================================================================================
// Tournaments (arena): during the arena, waiting players are paired automatically.
// Winning a game = 2 points (both partners in Partners mode).
// =====================================================================================
function tournamentLoop() {
  const now = Date.now();
  for (const t of q.all("SELECT * FROM tournaments WHERE status != 'finished'")) {
    if (t.status === 'scheduled' && now >= t.starts) { q.run("UPDATE tournaments SET status = 'running' WHERE id = ?", t.id); t.status = 'running'; broadcastLobby(); }
    if (t.status === 'running' && now >= t.starts + t.minutes * 60_000) { q.run("UPDATE tournaments SET status = 'finished' WHERE id = ?", t.id); broadcastLobby(); continue; }
    if (t.status !== 'running') continue;
    const pool = q.all('SELECT user_id FROM tournament_players WHERE tournament_id = ? AND active = 1', t.id)
      .map((r) => users.get(`a:${r.user_id}`))
      .filter((u) => u && u.sockets.size && !u.gameId)
      .sort(() => Math.random() - 0.5);
    while (pool.length >= SEATS) {
      const group = pool.splice(0, SEATS);
      quickGame(group.map((u) => u.key), t.mode, { visibility: 'arena', tournamentId: t.id, turnSeconds: t.turn_seconds });
    }
  }
}
setInterval(tournamentLoop, Math.max(100, 3000 / SPEED));

function tournamentDetail(id) {
  const t = q.get('SELECT * FROM tournaments WHERE id = ?', id);
  if (!t) return null;
  const standings = q.all(`SELECT u.username, u.id AS userId, p.points, p.games, p.wins, p.active FROM tournament_players p
    JOIN users u ON u.id = p.user_id WHERE p.tournament_id = ? ORDER BY p.points DESC, p.wins DESC, p.games ASC, u.username`, id);
  const live = [...games.values()].filter((g) => g.tournamentId === id && g.status === 'playing').map((g) => g.summary());
  return { ...t, standings, live, now: Date.now() };
}

// =====================================================================================
// HTTP: JSON API + static files
// =====================================================================================
const json = (res, code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 100_000) { reject(new Error('Too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { reject(new Error('Bad JSON')); } });
  });
}
const failedLogins = new Map(); // ip -> [count, firstTs]
function tooManyAttempts(ip) {
  const [n, t] = failedLogins.get(ip) || [0, Date.now()];
  if (Date.now() - t > 10 * 60_000) { failedLogins.delete(ip); return false; }
  return n >= 15;
}

function kickAccount(accountId) {
  const u = users.get(`a:${accountId}`);
  if (!u) return;
  u.sockets.forEach((ws) => ws.close(4001, 'banned'));
  const g = u.gameId && games.get(u.gameId);
  if (g && g.status === 'playing') g.takeOver(g.seatOf(u.key), 'was removed');
  else if (g) g.stand(u);
}

// ---------- friends ----------
// Safety rule: adults and juniors can't friend or invite each other (admins excepted). Accounts waiting
// for a parent's OK, or without a birth date, can't use friends yet.
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
function friendRow(x, y) { const [a, b] = pair(x, y); return q.get('SELECT * FROM friends WHERE a = ? AND b = ?', a, b); }
function canConnect(r1, r2) {
  if (!r1 || !r2 || r1.id === r2.id || r1.banned || r2.banned) return false;
  if (r1.role === 'admin' || r2.role === 'admin') return true;
  const g1 = auth.ageGroup(r1); const g2 = auth.ageGroup(r2);
  if (!['adult', 'junior'].includes(g1) || !['adult', 'junior'].includes(g2)) return false;
  return g1 === g2;
}
function friendState(meId, otherId) {
  const r = friendRow(meId, otherId);
  if (!r) return null;
  if (r.status === 'accepted') return 'friends';
  return r.requested_by === meId ? 'sent' : 'received';
}
function whatDoing(u) {
  if (!u?.sockets.size) return { online: false };
  const g = u.gameId && games.get(u.gameId);
  if (!g) return { online: true, doing: 'in the lobby' };
  return { online: true, doing: g.status === 'waiting' ? 'at a table, waiting to start' : `playing ${g.mode === 'partner' ? 'Partners' : 'Cut Throat'}`, gameId: g.visibility === 'private' ? null : g.id, status: g.status };
}
const notify = (accountId, msg) => sendUser(`a:${accountId}`, msg);
const invites = new Map(); // id -> { fromId, toId, gameId, expires }

// After badges change, update the player live (their seat at a table and anyone watching).
function refreshBadges(userId) {
  const u = users.get(`a:${userId}`);
  if (!u) return;
  u.badges = badgesOf(userId);
  const g = u.gameId && games.get(u.gameId);
  if (g) { const s = g.seats[g.seatOf(u.key)]; if (s) s.badges = u.badges; g.broadcast(); }
}

// Delete an account: remove the user (ratings, sessions, tournament entries cascade) and
// replace their name in saved games and chat with "deleted player", so nothing identifies them.
function deleteAccount(id) {
  const u = q.get('SELECT username FROM users WHERE id = ?', id);
  if (!u) return;
  kickAccount(id);
  for (const g of games.values()) g.seats.forEach((s) => { if (s?.accountId === id) { s.accountId = null; s.name = 'deleted player'; s.guest = true; } });
  tx(() => {
    for (const g of q.all('SELECT g.id, g.data FROM games g JOIN game_players gp ON gp.game_id = g.id WHERE gp.user_id = ?', id)) {
      const d = JSON.parse(g.data);
      d.players = d.players.map((p) => (p.accountId === id ? { ...p, name: 'deleted player', accountId: null, guest: true, emoji: '👤' } : p));
      if (d.chat) d.chat = d.chat.filter((c) => c.fromId !== id);
      q.run('UPDATE games SET data = ? WHERE id = ?', JSON.stringify(d), g.id);
    }
    q.run('DELETE FROM reports WHERE reported_id = ? OR reporter_id = ?', id, id);
    q.run('DELETE FROM users WHERE id = ?', id);
  });
  users.delete(`a:${id}`);
}

async function api(req, res, urlPath, url) {
  const cookies = auth.parseCookies(req.headers.cookie);
  const me = auth.userFromToken(cookies.sid);
  const secure = req.headers['x-forwarded-proto'] === 'https';
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;
  const isAdmin = me?.role === 'admin';
  const M = req.method;
  let m;

  if (urlPath === '/api/me') {
    return json(res, 200, {
      user: me && {
        id: me.id, username: me.username, role: me.role, avatar: accountAvatar(me), supporter: isSupporter(me), supporterUntil: me.supporter_until || 0,
        ageGroup: auth.ageGroup(me), email: me.email || '', needsBirth: !me.birth_year,
      },
      signupCode: !!auth.SIGNUP_CODE, support: { patreon: PATREON_URL, paypal: PAYPAL_URL },
      mail: mailEnabled, contact: CONTACT_EMAIL, operator: OPERATOR_NAME, minAge: auth.MIN_AGE,
    });
  }
  if (urlPath === '/api/support') {
    return json(res, 200, {
      patreon: PATREON_URL, paypal: PAYPAL_URL,
      sponsors: q.all('SELECT id, name, url, note FROM sponsors ORDER BY created DESC'),
      supporters: q.all('SELECT username, avatar_emoji, avatar_ver, id FROM users WHERE supporter_until > ? AND banned = 0 ORDER BY username', Date.now())
        .map((r) => ({ username: r.username, avatar: accountAvatar(r) })),
    });
  }
  if (urlPath === '/api/signup' && M === 'POST') {
    const b = await readBody(req);
    const token = auth.signup(b);
    const nu = q.get('SELECT id, status FROM users WHERE username = ?', String(b.username).trim());
    logActivity('signup', { userId: nu?.id, detail: nu?.status === 'pending' ? 'junior account — waiting for parent consent' : '' });
    return json(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(token, secure) });
  }
  if (urlPath === '/api/login' && M === 'POST') {
    if (tooManyAttempts(ip)) return json(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
    const b = await readBody(req);
    const target = q.get('SELECT id FROM users WHERE username = ?', String(b.username || '').trim());
    try {
      const token = auth.login(b);
      failedLogins.delete(ip);
      logActivity('login', { userId: target?.id });
      return json(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(token, secure) });
    } catch (e) {
      const [n, t] = failedLogins.get(ip) || [0, Date.now()];
      failedLogins.set(ip, [n + 1, t]);
      logActivity('login_failed', { userId: target?.id, detail: target ? e.message : `unknown username “${String(b.username || '').slice(0, 30)}”` });
      throw e;
    }
  }
  if (urlPath === '/api/logout' && M === 'POST') {
    auth.logout(cookies.sid);
    if (me) logActivity('logout', { userId: me.id });
    return json(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie('', secure) });
  }
  // ---- password reset & account settings ----
  if (urlPath === '/api/forgot' && M === 'POST') {
    if (tooManyAttempts(`forgot:${ip}`)) return json(res, 429, { error: 'Too many requests. Try again in a few minutes.' });
    const [n, t] = failedLogins.get(`forgot:${ip}`) || [0, Date.now()];
    failedLogins.set(`forgot:${ip}`, [n + 3, t]); // at most ~5 requests per 10 minutes per address
    if (!mailEnabled) return json(res, 400, { error: 'Email resets aren’t switched on yet — ask an admin for a reset link.' });
    const b = await readBody(req);
    const who = String(b.who || '').trim();
    const u = who && q.get('SELECT * FROM users WHERE (username = ? OR email = ?) AND banned = 0', who, who.toLowerCase());
    if (u) logActivity('reset_requested', { userId: u.id, detail: u.email ? 'email sent' : 'no recovery email on account' });
    if (u?.email) {
      const token = auth.createResetToken(u.id, 60);
      const base = PUBLIC_URL || `${secure ? 'https' : 'http'}://${req.headers.host}`;
      sendMail(u.email, 'Reset your dominoes password',
        `Hi ${u.username},\n\nSomeone (hopefully you) asked to reset the password for "${u.username}" on ${base}.\n\nChoose a new password here (the link works once, for 1 hour):\n${base}/reset?token=${token}\n\nIf you didn't ask for this, you can ignore this email.\n\n— ${OPERATOR_NAME}`).catch((e) => console.error('Reset email failed:', e.message));
    }
    // same answer either way, so nobody can find out which usernames or emails exist
    return json(res, 200, { ok: true, message: 'If that account has a recovery email, a reset link is on its way. No email on the account? Ask an admin for a reset link.' });
  }
  if (urlPath === '/api/reset' && M === 'POST') {
    const b = await readBody(req);
    const token = auth.resetPassword(b.token, b.password);
    const who = auth.userFromToken(token);
    logActivity('password_reset', { userId: who?.id });
    return json(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(token, secure) });
  }
  if (urlPath.startsWith('/api/account') && M === 'POST') {
    if (!me) return json(res, 401, { error: 'Sign in first' });
    const b = await readBody(req);
    if (urlPath === '/api/account/password') { auth.changePassword(me.id, b.current, b.next); logActivity('password_changed', { userId: me.id }); return json(res, 200, { ok: true }); }
    if (urlPath === '/api/account/email') { q.run('UPDATE users SET email = ? WHERE id = ?', auth.cleanEmail(b.email), me.id); logActivity('email_changed', { userId: me.id }); return json(res, 200, { ok: true }); }
    if (urlPath === '/api/account/birth') {
      auth.setBirth(me.id, b.birthYear, b.birthMonth);
      const live = users.get(`a:${me.id}`);
      if (live) { const row = q.get('SELECT * FROM users WHERE id = ?', me.id); live.ageGroup = auth.ageGroup(row); live.avatar = accountAvatar(row); }
      return json(res, 200, { ok: true });
    }
    if (urlPath === '/api/account/delete') {
      if (!auth.checkPassword(String(b.password || ''), me.pass)) return json(res, 400, { error: 'Wrong password' });
      if (me.role === 'admin' && q.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n < 2) return json(res, 400, { error: 'Make someone else an admin before deleting the only admin account' });
      logActivity('account_deleted', { detail: `${me.username} deleted their own account` });
      deleteAccount(me.id);
      return json(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie('', secure) });
    }
  }
  // ---- players & friends ----
  if (urlPath === '/api/players/search') {
    if (!me) return json(res, 401, { error: 'Sign in to find friends' });
    const term = String(url.searchParams.get('q') || '').trim().slice(0, 20);
    if (term.length < 2) return json(res, 200, []);
    const rows = q.all(`SELECT * FROM users WHERE username LIKE ? AND id != ? AND banned = 0 ORDER BY (username LIKE ?) DESC, username COLLATE NOCASE LIMIT 60`,
      `%${term}%`, me.id, `${term}%`).filter((r) => canConnect(me, r)).slice(0, 20);
    const bmap = badgesFor(rows.map((r) => r.id));
    return json(res, 200, rows.map((r) => ({
      username: r.username, avatar: accountAvatar(r), badges: bmap.get(r.id), supporter: isSupporter(r),
      rating: Math.round(getRating(r.id, 'cutthroat').rating), online: online(`a:${r.id}`), friend: friendState(me.id, r.id),
    })));
  }
  if (urlPath === '/api/friends' && M === 'GET') {
    if (!me) return json(res, 401, { error: 'Sign in first' });
    const rows = q.all('SELECT * FROM friends WHERE a = ? OR b = ?', me.id, me.id);
    const ids = rows.map((r) => (r.a === me.id ? r.b : r.a));
    const people = new Map(ids.length ? q.all(`SELECT * FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids).map((r) => [r.id, r]) : []);
    const bmap = badgesFor(ids);
    const card = (id) => { const r = people.get(id); return r && { username: r.username, avatar: accountAvatar(r), badges: bmap.get(id), ...whatDoing(users.get(`a:${id}`)) }; };
    const out = { friends: [], incoming: [], outgoing: [] };
    for (const r of rows) {
      const other = r.a === me.id ? r.b : r.a;
      const c = card(other); if (!c) continue;
      if (r.status === 'accepted') out.friends.push(c);
      else (r.requested_by === me.id ? out.outgoing : out.incoming).push(c);
    }
    out.friends.sort((x, y) => Number(y.online) - Number(x.online) || x.username.localeCompare(y.username));
    return json(res, 200, out);
  }
  if ((m = urlPath.match(/^\/api\/friends\/(request|accept|decline|remove)$/)) && M === 'POST') {
    if (!me) return json(res, 401, { error: 'Sign in first' });
    const b = await readBody(req);
    const other = q.get('SELECT * FROM users WHERE username = ?', String(b.username || '').trim());
    if (!other || other.id === me.id) return json(res, 404, { error: 'No such player' });
    const [a, z] = pair(me.id, other.id);
    const st = friendState(me.id, other.id);
    if (m[1] === 'request') {
      if (!canConnect(me, other)) return json(res, 403, { error: 'You can’t add this player as a friend' });
      if (st === 'friends') return json(res, 200, { ok: true, state: 'friends' });
      if (st === 'received') { // they already asked you: that's a yes
        q.run("UPDATE friends SET status = 'accepted' WHERE a = ? AND b = ?", a, z);
        notify(other.id, { type: 'friends', event: 'accepted', name: me.username });
        return json(res, 200, { ok: true, state: 'friends' });
      }
      if (st === 'sent') return json(res, 200, { ok: true, state: 'sent' });
      if (q.get("SELECT COUNT(*) AS n FROM friends WHERE requested_by = ? AND status = 'pending'", me.id).n >= 50) return json(res, 429, { error: 'You have lots of requests waiting — wait for some answers first' });
      q.run("INSERT INTO friends (a, b, status, requested_by, created) VALUES (?, ?, 'pending', ?, ?)", a, z, me.id, Date.now());
      notify(other.id, { type: 'friends', event: 'request', name: me.username });
      return json(res, 200, { ok: true, state: 'sent' });
    }
    if (m[1] === 'accept') {
      if (st !== 'received') return json(res, 400, { error: 'No request to accept' });
      q.run("UPDATE friends SET status = 'accepted' WHERE a = ? AND b = ?", a, z);
      notify(other.id, { type: 'friends', event: 'accepted', name: me.username });
      return json(res, 200, { ok: true, state: 'friends' });
    }
    q.run('DELETE FROM friends WHERE a = ? AND b = ?', a, z); // decline, cancel or remove
    notify(other.id, { type: 'friends', event: 'changed' });
    return json(res, 200, { ok: true, state: null });
  }
  // ---- watch: live games (with their boards) and tournaments ----
  if (urlPath === '/api/live') {
    const list = [...games.values()].filter((g) => g.status === 'playing' && g.visibility !== 'private');
    const ids = list.flatMap((g) => g.seats.map((x) => x?.accountId).filter(Boolean));
    const bmap = badgesFor([...new Set(ids)]);
    const live = list.map((g) => {
      const h = g.match.hand;
      return {
        id: g.id, mode: g.mode, rated: g.options.rated, tournamentId: g.tournamentId, handNo: g.match.handNo,
        scores: g.match.scores, teams: g.match.teams, target: g.options.target,
        phase: g.deal ? g.deal.phase : h?.over ? 'between hands' : 'playing', turn: h && !h.over && !g.deal ? h.turn : null,
        line: g.deal || !h ? [] : h.line.map((x) => ({ tile: x.tile, double: x.double })),
        counts: h && !g.deal ? h.hands.map((x) => x.length) : [7, 7, 7, 7],
        players: g.seats.map((x) => { const pub = g.publicSeat(x); return { name: pub.name, avatar: pub.avatar, bot: pub.bot, guest: pub.guest, rating: pub.rating, supporter: pub.supporter, badges: x.accountId ? bmap.get(x.accountId) : [] }; }),
        watchers: g.spectators.size,
      };
    });
    const tours = q.all(`SELECT * FROM tournaments WHERE status = 'running' OR (status = 'scheduled' AND starts < ?) ORDER BY status DESC, starts LIMIT 12`, Date.now() + 14 * 864e5)
      .map((t) => ({ ...t, players: q.get('SELECT COUNT(*) AS n FROM tournament_players WHERE tournament_id = ? AND active = 1', t.id).n,
        top: q.all('SELECT u.username, p.points FROM tournament_players p JOIN users u ON u.id = p.user_id WHERE p.tournament_id = ? ORDER BY p.points DESC, p.wins DESC LIMIT 3', t.id) }));
    return json(res, 200, { games: live, tournaments: tours, now: Date.now() });
  }
  if (urlPath === '/api/leaderboard') {
    const mode = modeOf(url.searchParams.get('mode'));
    const rows = q.all(`SELECT u.username, u.id, r.rating, r.games, r.wins, u.avatar_emoji, u.avatar_ver, u.supporter_until FROM ratings r JOIN users u ON u.id = r.user_id
      WHERE r.mode = ? AND r.games > 0 AND u.banned = 0 ORDER BY r.rating DESC LIMIT 50`, mode);
    const bmap = badgesFor(rows.map((r) => r.id));
    return json(res, 200, rows.map((r) => ({ username: r.username, rating: Math.round(r.rating), games: r.games, wins: r.wins, avatar: accountAvatar(r), supporter: isSupporter(r), badges: bmap.get(r.id) })));
  }
  if ((m = urlPath.match(/^\/api\/users\/([\w-]+)$/))) {
    const u = q.get('SELECT * FROM users WHERE username = ?', m[1]);
    if (!u) return json(res, 404, { error: 'No such player' });
    const ratings = Object.fromEntries(MODES.map((mode) => { const r = getRating(u.id, mode); return [mode, { rating: Math.round(r.rating), games: r.games, wins: r.wins }]; }));
    const recent = q.all(`SELECT g.id, g.mode, g.rated, g.finished, g.winner_team, g.six_love, g.tournament_id, gp.seat, gp.won, gp.rating_before, gp.rating_after, g.data
      FROM game_players gp JOIN games g ON g.id = gp.game_id WHERE gp.user_id = ? ORDER BY g.finished DESC LIMIT 40`, u.id)
      .map((r) => {
        const d = JSON.parse(r.data);
        return {
          id: r.id, mode: r.mode, rated: !!r.rated, finished: r.finished, sixLove: !!r.six_love, won: !!r.won, seat: r.seat,
          tournament: r.tournament_id, players: d.players.map((p) => p.name), teams: d.teams, scores: d.scores,
          diff: r.rating_after != null ? Math.round((r.rating_after - r.rating_before) * 10) / 10 : null,
        };
      });
    const totals = q.get('SELECT COUNT(*) AS games, COALESCE(SUM(won),0) AS wins FROM game_players WHERE user_id = ?', u.id);
    return json(res, 200, { username: u.username, created: u.created, role: u.role, banned: !!u.banned, avatar: accountAvatar(u), ratings, recent, totals, online: online(`a:${u.id}`), supporter: isSupporter(u), badges: badgesOf(u.id) });
  }
  if ((m = urlPath.match(/^\/api\/games\/([\w-]+)$/))) {
    const g = q.get('SELECT * FROM games WHERE id = ?', m[1]);
    if (!g) return json(res, 404, { error: 'Game not found' });
    const d = JSON.parse(g.data);
    if (!isAdmin) delete d.chat;
    d.players = d.players.map((p) => {
      if (!p.accountId) return { ...p, avatar: { emoji: p.emoji || (p.bot ? '🤖' : '🙂') } };
      const row = q.get('SELECT id, username, avatar_emoji, avatar_ver FROM users WHERE id = ?', p.accountId);
      return { ...p, username: row?.username, avatar: row ? accountAvatar(row) : { emoji: '🙂' } };
    });
    return json(res, 200, { id: g.id, mode: g.mode, rated: !!g.rated, started: g.started, finished: g.finished, winnerTeam: g.winner_team, sixLove: !!g.six_love, tournament: g.tournament_id, ...d });
  }

  // ---- tournaments ----
  if (urlPath === '/api/tournaments' && M === 'GET') {
    return json(res, 200, q.all(`SELECT t.*, (SELECT COUNT(*) FROM tournament_players p WHERE p.tournament_id = t.id) AS players FROM tournaments t ORDER BY
      CASE status WHEN 'running' THEN 0 WHEN 'scheduled' THEN 1 ELSE 2 END, CASE status WHEN 'finished' THEN -starts ELSE starts END LIMIT 50`));
  }
  if (urlPath === '/api/tournaments' && M === 'POST') {
    if (!isAdmin) return json(res, 403, { error: 'Only admins can create tournaments' });
    const b = await readBody(req);
    const name = String(b.name || '').trim().slice(0, 60) || 'Arena';
    const startsIn = Math.max(0, Math.min(Number(b.startsInMinutes) || 0, 60 * 24 * 30));
    const minutes = Math.max(10, Math.min(Number(b.minutes) || 60, 240));
    const turn = TURN_CHOICES.includes(Number(b.turnSeconds)) && Number(b.turnSeconds) > 0 ? Number(b.turnSeconds) : 20;
    const supportersOnly = b.supportersOnly === true || b.supportersOnly === 'on' ? 1 : 0;
    // Prizes are only for free tournaments: pay-to-enter + prize is what payment providers treat as gambling.
    const prize = supportersOnly ? null : String(b.prize || '').trim().slice(0, 120) || null;
    const sponsor = String(b.sponsor || '').trim().slice(0, 80) || null;
    const id = shortId();
    q.run('INSERT INTO tournaments (id, name, mode, starts, minutes, turn_seconds, created_by, supporters_only, prize, sponsor) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, name, modeOf(b.mode), Date.now() + startsIn * 60_000, minutes, turn, me.id, supportersOnly, prize, sponsor);
    broadcastLobby();
    return json(res, 200, { id });
  }
  if ((m = urlPath.match(/^\/api\/tournaments\/([\w-]+)$/))) {
    const t = tournamentDetail(m[1]);
    if (!t) return json(res, 404, { error: 'Tournament not found' });
    t.joined = !!(me && t.standings.find((s) => s.userId === me.id && s.active));
    t.canJoin = !t.supporters_only || isSupporter(me) || isAdmin;
    return json(res, 200, t);
  }
  if ((m = urlPath.match(/^\/api\/tournaments\/([\w-]+)\/(join|withdraw)$/)) && M === 'POST') {
    if (!me) return json(res, 401, { error: 'Sign in to join tournaments' });
    const t = q.get('SELECT * FROM tournaments WHERE id = ?', m[1]);
    if (!t || t.status === 'finished') return json(res, 400, { error: 'This tournament is over' });
    if (m[2] === 'join' && me.timeout_until > Date.now()) return json(res, 403, { error: 'You’re in a timeout and can’t join tournaments right now' });
    if (m[2] === 'join' && !['adult', 'junior'].includes(auth.ageGroup(me))) {
      return json(res, 403, { error: auth.ageGroup(me) === 'unknown' ? 'Please add your birth month and year first (on your profile)' : 'Your account is waiting for a parent’s OK — ask an admin' });
    }
    if (m[2] === 'join' && t.supporters_only && !isSupporter(me) && !isAdmin) return json(res, 403, { error: 'This tournament is for supporters ⭐ — see the Support page to join' });
    if (m[2] === 'join') q.run('INSERT INTO tournament_players (tournament_id, user_id) VALUES (?, ?) ON CONFLICT DO UPDATE SET active = 1', t.id, me.id);
    else q.run('UPDATE tournament_players SET active = 0 WHERE tournament_id = ? AND user_id = ?', t.id, me.id);
    logActivity(m[2] === 'join' ? 'tournament_join' : 'tournament_withdraw', { userId: me.id, detail: t.name });
    broadcastLobby();
    return json(res, 200, { ok: true });
  }

  // ---- admin ----
  if (urlPath.startsWith('/api/admin/')) {
    if (!isAdmin) return json(res, 403, { error: 'Admins only' });
    if (urlPath === '/api/admin/reports') {
      return json(res, 200, q.all(`SELECT r.*, a.username AS reporter, b.username AS reported, b.muted, b.banned FROM reports r
        LEFT JOIN users a ON a.id = r.reporter_id LEFT JOIN users b ON b.id = r.reported_id WHERE r.resolved = 0 ORDER BY r.created DESC LIMIT 100`));
    }
    if ((m = urlPath.match(/^\/api\/admin\/reports\/(\d+)\/resolve$/)) && M === 'POST') {
      q.run('UPDATE reports SET resolved = 1 WHERE id = ?', Number(m[1]));
      return json(res, 200, { ok: true });
    }
    if (urlPath === '/api/admin/users') {
      const s = `%${url.searchParams.get('q') || ''}%`;
      const order = { seen: 'COALESCE(last_seen, 0) DESC', name: 'username COLLATE NOCASE', new: 'created DESC' }[url.searchParams.get('sort')] || 'created DESC';
      return json(res, 200, q.all(`SELECT id, username, role, banned, muted, created, supporter_until, birth_year, birth_month, status, email, last_seen, timeout_until
        FROM users WHERE username LIKE ? ORDER BY ${order} LIMIT 200`, s)
        .map(({ birth_year, birth_month, email, ...r }) => ({ ...r, ageGroup: auth.ageGroup({ birth_year, birth_month, status: r.status }), hasEmail: !!email, online: online(`a:${r.id}`) })));
    }
    if (urlPath === '/api/admin/overview') {
      const now = Date.now(); const day = new Date(); day.setHours(0, 0, 0, 0);
      const onlineNow = [...users.values()].filter((u) => u.sockets.size).map((u) => {
        const g = u.gameId && games.get(u.gameId);
        return {
          name: u.name, accountId: u.accountId, guest: !u.accountId, ageGroup: u.ageGroup || 'guest', since: u.onlineSince || null,
          doing: g ? `${g.status === 'waiting' ? 'waiting at a table' : 'playing'} ${g.mode === 'partner' ? 'Partners' : 'Cut Throat'}` : 'in the lobby',
          gameId: g?.id || null, timedOut: timedOut(u),
        };
      }).sort((a, b) => Number(b.guest === false) - Number(a.guest === false) || a.name.localeCompare(b.name));
      const c = (sql, ...a) => q.get(sql, ...a).n;
      return json(res, 200, {
        online: onlineNow,
        counts: {
          accounts: c('SELECT COUNT(*) AS n FROM users'),
          newWeek: c('SELECT COUNT(*) AS n FROM users WHERE created > ?', now - 7 * 864e5),
          activeWeek: c('SELECT COUNT(*) AS n FROM users WHERE last_seen > ?', now - 7 * 864e5),
          pending: c("SELECT COUNT(*) AS n FROM users WHERE status = 'pending' AND banned = 0"),
          juniors: q.all('SELECT birth_year, birth_month, status FROM users WHERE banned = 0').filter((r) => ['junior', 'pending'].includes(auth.ageGroup(r))).length,
          timedOut: c('SELECT COUNT(*) AS n FROM users WHERE timeout_until > ?', now),
          banned: c('SELECT COUNT(*) AS n FROM users WHERE banned = 1'),
          gamesToday: c('SELECT COUNT(*) AS n FROM games WHERE finished > ?', day.getTime()),
          gamesWeek: c('SELECT COUNT(*) AS n FROM games WHERE finished > ?', now - 7 * 864e5),
          live: [...games.values()].filter((g) => g.status === 'playing').length,
          reports: c('SELECT COUNT(*) AS n FROM reports WHERE resolved = 0'),
          guestsOnline: onlineNow.filter((x) => x.guest).length,
        },
      });
    }
    if ((m = urlPath.match(/^\/api\/admin\/users\/(\d+)$/)) && M === 'GET') {
      const id = Number(m[1]);
      const u = q.get('SELECT * FROM users WHERE id = ?', id);
      if (!u) return json(res, 404, { error: 'No such player' });
      const live = users.get(`a:${id}`);
      const g = live?.gameId && games.get(live.gameId);
      const gamesList = q.all(`SELECT g.id, g.mode, g.rated, g.finished, g.data, gp.seat, gp.won, gp.rating_before, gp.rating_after, g.tournament_id
        FROM game_players gp JOIN games g ON g.id = gp.game_id WHERE gp.user_id = ? ORDER BY g.finished DESC LIMIT 60`, id).map((r) => {
        const d = JSON.parse(r.data);
        return { id: r.id, mode: r.mode, rated: !!r.rated, finished: r.finished, won: !!r.won, tournament: r.tournament_id,
          players: d.players.map((p) => p.name), teams: d.teams, scores: d.scores, hands: d.hands.length,
          diff: r.rating_after != null ? Math.round((r.rating_after - r.rating_before) * 10) / 10 : null };
      });
      const activity = q.all(`SELECT a.*, x.username AS actor FROM activity a LEFT JOIN users x ON x.id = a.actor_id
        WHERE a.user_id = ? OR a.actor_id = ? ORDER BY a.ts DESC LIMIT 150`, id, id);
      const reports = q.all(`SELECT r.created, r.message, r.game_id, r.resolved, x.username AS reporter FROM reports r LEFT JOIN users x ON x.id = r.reporter_id
        WHERE r.reported_id = ? ORDER BY r.created DESC LIMIT 50`, id);
      return json(res, 200, {
        user: {
          id: u.id, username: u.username, role: u.role, created: u.created, email: u.email || '', ageGroup: auth.ageGroup(u), age: auth.ageOf(u),
          status: u.status, approvedAt: u.approved_at, banned: !!u.banned, banReason: u.ban_reason || '', muted: !!u.muted,
          timeoutUntil: u.timeout_until > Date.now() ? u.timeout_until : 0, timeoutReason: u.timeout_reason || '',
          supporterUntil: u.supporter_until > Date.now() ? u.supporter_until : 0, lastLogin: u.last_login, lastSeen: u.last_seen,
          online: online(`a:${id}`), currentGame: g ? { id: g.id, status: g.status } : null, avatar: accountAvatar(u), badges: badgesOf(id),
        },
        ratings: Object.fromEntries(MODES.map((mode) => { const r = getRating(id, mode); return [mode, { rating: Math.round(r.rating), games: r.games, wins: r.wins }]; })),
        games: gamesList, activity, reports,
      });
    }
    if (urlPath === '/api/admin/activity') {
      const type = url.searchParams.get('type') || '';
      const who = url.searchParams.get('user') || '';
      const rows = q.all(`SELECT a.*, u.username AS username, x.username AS actor FROM activity a
        LEFT JOIN users u ON u.id = a.user_id LEFT JOIN users x ON x.id = a.actor_id
        WHERE (? = '' OR a.type LIKE ?) AND (? = '' OR u.username LIKE ? OR x.username LIKE ?)
        ORDER BY a.ts DESC LIMIT 300`, type, `${type}%`, who, `%${who}%`, `%${who}%`);
      return json(res, 200, rows);
    }
    if (urlPath === '/api/admin/members' || urlPath === '/api/admin/members.csv') {
      const now = Date.now();
      const rows = q.all(`SELECT u.id, u.username, u.role, u.created, u.last_seen, u.banned, u.muted, u.timeout_until, u.supporter_until,
          u.birth_year, u.birth_month, u.status, (SELECT COUNT(*) FROM game_players gp WHERE gp.user_id = u.id) AS games
        FROM users u ORDER BY u.created DESC`);
      const bmap = badgesFor(rows.map((r) => r.id));
      const members = rows.map(({ birth_year, birth_month, ...r }) => ({
        ...r, ageGroup: auth.ageGroup({ birth_year, birth_month, status: r.status }), online: online(`a:${r.id}`),
        supporter: r.supporter_until > now, timedOut: r.timeout_until > now, badges: bmap.get(r.id),
      }));
      if (urlPath.endsWith('.csv')) {
        // no emails or birth dates in the export: it's a list of members, not their private details
        const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const iso = (t) => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) : '');
        const lines = [['Username', 'Joined (UTC)', 'Last seen (UTC)', 'Age group', 'Role', 'Status', 'Supporter until', 'Badges', 'Games'].map(esc).join(',')];
        for (const m of members) {
          const status = m.banned ? 'removed' : m.timedOut ? 'timeout' : m.muted ? 'muted' : 'ok';
          lines.push([m.username, iso(m.created), iso(m.last_seen), m.ageGroup, m.role, status, m.supporter ? iso(m.supporter_until).slice(0, 10) : '',
            m.badges.map((b) => b.name).join('; '), m.games].map(esc).join(','));
        }
        logActivity('admin_export', { actorId: me.id, detail: `downloaded the members list (${members.length})` });
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="members-${new Date().toISOString().slice(0, 10)}.csv"` });
        return res.end(`\uFEFF${lines.join('\r\n')}`);
      }
      return json(res, 200, { members, badges: q.all('SELECT * FROM badges ORDER BY id') });
    }
    if (urlPath === '/api/admin/badges' && M === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 30);
      const emoji = String(b.emoji || '').trim().slice(0, 8);
      const color = /^#[0-9a-f]{6}$/i.test(b.color) ? b.color : '#3d3a36';
      if (!name || !emoji) return json(res, 400, { error: 'A badge needs an emoji and a name' });
      if (q.get('SELECT 1 FROM badges WHERE name = ? COLLATE NOCASE', name)) return json(res, 400, { error: 'There is already a badge with that name' });
      q.run('INSERT INTO badges (emoji, name, color, created) VALUES (?,?,?,?)', emoji, name, color, Date.now());
      logActivity('admin_badge_created', { actorId: me.id, detail: `${emoji} ${name}` });
      return json(res, 200, { ok: true });
    }
    if ((m = urlPath.match(/^\/api\/admin\/badges\/(\d+)\/delete$/)) && M === 'POST') {
      const bd = q.get('SELECT * FROM badges WHERE id = ?', Number(m[1]));
      if (bd) {
        const holders = q.all('SELECT user_id FROM user_badges WHERE badge_id = ?', bd.id).map((r) => r.user_id);
        q.run('DELETE FROM badges WHERE id = ?', bd.id);
        holders.forEach(refreshBadges);
        logActivity('admin_badge_deleted', { actorId: me.id, detail: `${bd.emoji} ${bd.name} (was held by ${holders.length})` });
      }
      return json(res, 200, { ok: true });
    }
    if (urlPath === '/api/admin/pending') {
      return json(res, 200, q.all("SELECT id, username, created, birth_year, birth_month, email FROM users WHERE status = 'pending' AND banned = 0 ORDER BY created")
        .map((r) => ({ id: r.id, username: r.username, created: r.created, age: auth.ageOf(r), hasEmail: !!r.email })));
    }
    if ((m = urlPath.match(/^\/api\/admin\/users\/(\d+)$/)) && M === 'POST') {
      const id = Number(m[1]);
      const b2 = await readBody(req);
      const { action, days, minutes, reason } = b2;
      const target = q.get('SELECT username FROM users WHERE id = ?', id);
      if (!target) return json(res, 404, { error: 'No such player' });
      const why = String(reason || '').trim().slice(0, 140);
      const alog = (detail) => logActivity(`admin_${action}`, { userId: id, actorId: me.id, detail });
      if (action === 'timeout') {
        if (id === me.id) return json(res, 400, { error: "You can't put yourself in a timeout" });
        const mins = Math.max(1, Math.min(Number(minutes) || 60, 60 * 24 * 30));
        const until = Date.now() + mins * 60_000;
        q.run('UPDATE users SET timeout_until = ?, timeout_reason = ? WHERE id = ?', until, why || null, id);
        const live = users.get(`a:${id}`);
        if (live) {
          live.timeoutUntil = until; live.timeoutReason = why;
          unqueue(live.key);
          const g = live.gameId && games.get(live.gameId);
          if (g?.status === 'playing') g.takeOver(g.seatOf(live.key), 'was put in a timeout');
          else if (g) g.stand(live);
          sendUser(live.key, { type: 'welcome', token: null, me: meFor(live) });
          sendUser(live.key, { type: 'error', message: timeoutMsg(live) });
        }
        alog(`${mins >= 1440 ? `${Math.round(mins / 1440)} day(s)` : mins >= 60 ? `${Math.round(mins / 60)} hour(s)` : `${mins} min`}${why ? ` — ${why}` : ''}`);
        return json(res, 200, { ok: true, until });
      }
      if (action === 'untimeout') {
        q.run('UPDATE users SET timeout_until = 0, timeout_reason = NULL WHERE id = ?', id);
        const live = users.get(`a:${id}`);
        if (live) { live.timeoutUntil = 0; live.timeoutReason = ''; sendUser(live.key, { type: 'welcome', token: null, me: meFor(live) }); }
        alog('timeout ended early');
        return json(res, 200, { ok: true });
      }
      if (id === me.id && ['ban', 'unadmin'].includes(action)) return json(res, 400, { error: "You can't do that to yourself" });
      if (action === 'badge') {
        const bd = q.get('SELECT * FROM badges WHERE id = ?', Number(b2.badgeId));
        if (!bd) return json(res, 400, { error: 'No such badge' });
        if (b2.on) q.run('INSERT OR IGNORE INTO user_badges (user_id, badge_id, given_at, given_by) VALUES (?,?,?,?)', id, bd.id, Date.now(), me.id);
        else q.run('DELETE FROM user_badges WHERE user_id = ? AND badge_id = ?', id, bd.id);
        logActivity(b2.on ? 'admin_badge_given' : 'admin_badge_removed', { userId: id, actorId: me.id, detail: `${bd.emoji} ${bd.name}` });
        refreshBadges(id);
        return json(res, 200, { ok: true });
      }
      if (action === 'approve') {
        alog('parent consent confirmed');
        q.run("UPDATE users SET status = 'active', approved_at = ? WHERE id = ?", Date.now(), id);
        const live = users.get(`a:${id}`); if (live) live.ageGroup = auth.ageGroup(q.get('SELECT * FROM users WHERE id = ?', id));
        return json(res, 200, { ok: true });
      }
      if (action === 'resetLink') {
        alog('reset link created');
        const token = auth.createResetToken(id, 24 * 60);
        const base = PUBLIC_URL || `${secure ? 'https' : 'http'}://${req.headers.host}`;
        return json(res, 200, { ok: true, link: `${base}/reset?token=${token}` });
      }
      if (action === 'delete') {
        if (id === me.id) return json(res, 400, { error: 'Delete your own account from your profile instead' });
        logActivity('admin_delete', { actorId: me.id, detail: `deleted account “${target.username}”${why ? ` — ${why}` : ''}` });
        deleteAccount(id);
        return json(res, 200, { ok: true });
      }
      if (action === 'supporter') {
        // extend from today, or from their current end date if they're already a supporter
        const row = q.get('SELECT supporter_until FROM users WHERE id = ?', id);
        const d = Math.max(0, Math.min(Number(days) || 0, 3660));
        const until = d ? Math.max(Date.now(), row?.supporter_until || 0) + d * 864e5 : 0;
        q.run('UPDATE users SET supporter_until = ? WHERE id = ?', until, id);
        alog(d ? `+${d} days (until ${new Date(until).toLocaleDateString()})` : 'supporter removed');
        const live = users.get(`a:${id}`); if (live) live.supporter = until > Date.now();
        return json(res, 200, { ok: true, until });
      }
      const sql = {
        ban: 'UPDATE users SET banned = 1 WHERE id = ?', unban: 'UPDATE users SET banned = 0 WHERE id = ?',
        mute: 'UPDATE users SET muted = 1 WHERE id = ?', unmute: 'UPDATE users SET muted = 0 WHERE id = ?',
        admin: "UPDATE users SET role = 'admin' WHERE id = ?", unadmin: "UPDATE users SET role = 'user' WHERE id = ?",
      }[action];
      if (!sql) return json(res, 400, { error: 'Unknown action' });
      q.run(sql, id);
      if (action === 'ban') { q.run('UPDATE users SET ban_reason = ? WHERE id = ?', why || null, id); q.run('DELETE FROM sessions WHERE user_id = ?', id); kickAccount(id); }
      if (action === 'unban') q.run('UPDATE users SET ban_reason = NULL WHERE id = ?', id);
      alog(why);
      const live = users.get(`a:${id}`);
      if (live && (action === 'mute' || action === 'unmute')) live.muted = action === 'mute';
      return json(res, 200, { ok: true });
    }
    if (urlPath === '/api/admin/sponsors' && M === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 80);
      if (!name) return json(res, 400, { error: 'Sponsor needs a name' });
      let link = String(b.url || '').trim().slice(0, 200);
      if (link && !/^https?:\/\//i.test(link)) link = `https://${link}`;
      q.run('INSERT INTO sponsors (name, url, note, created) VALUES (?,?,?,?)', name, link || null, String(b.note || '').trim().slice(0, 200) || null, Date.now());
      return json(res, 200, { ok: true });
    }
    if ((m = urlPath.match(/^\/api\/admin\/sponsors\/(\d+)\/delete$/)) && M === 'POST') {
      q.run('DELETE FROM sponsors WHERE id = ?', Number(m[1]));
      return json(res, 200, { ok: true });
    }
    if ((m = urlPath.match(/^\/api\/admin\/tournaments\/([\w-]+)\/delete$/)) && M === 'POST') {
      q.run('DELETE FROM tournaments WHERE id = ?', m[1]);
      broadcastLobby();
      return json(res, 200, { ok: true });
    }
  }
  return json(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const urlPath = decodeURIComponent(url.pathname);
  try {
    // used by deploy/update.sh on the server itself: are games being played right now?
    if (urlPath === '/api/internal/live') {
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-forwarded-for'];
      if (!local) return json(res, 404, { error: 'Not found' });
      const list = [...games.values()];
      return json(res, 200, { playing: list.filter((g) => g.status === 'playing').length, waiting: list.filter((g) => g.status === 'waiting').length,
        online: [...users.values()].filter((u) => u.sockets.size).length });
    }
    if (urlPath.startsWith('/api/')) return await api(req, res, urlPath, url);

    let m;
    if ((m = urlPath.match(/^\/avatar\/u\/(\d+)$/))) {
      const r = q.get('SELECT avatar_img, avatar_mime FROM users WHERE id = ?', Number(m[1]));
      if (!r?.avatar_img) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': r.avatar_mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
      return res.end(Buffer.from(r.avatar_img));
    }
    if ((m = urlPath.match(/^\/avatar\/g\/([\w-]+)$/))) {
      const a = guestByPid.get(m[1])?.avatar;
      if (!a?.img) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': a.mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
      return res.end(a.img);
    }
    // the browser reuses the real rules engine for replays
    if (urlPath === '/engine.js') {
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(ROOT, 'server', 'engine.js')).pipe(res);
    }

    // Any other path serves the single-page app (/g/<id>, /@/<name>, /tournament/<id>, /admin ...)
    let file = path.join(PUBLIC, urlPath === '/' ? 'index.html' : urlPath);
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    json(res, 400, { error: e.message || 'Bad request' });
  }
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 200_000 });
wss.on('connection', (ws, req) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    try { handle(ws, req, msg); } catch (e) { console.error(e); send(ws, { type: 'error', message: 'Something went wrong' }); }
  });
  ws.on('close', () => {
    const u = users.get(ws.userKey);
    u?.sockets.delete(ws);
    if (u?.accountId) q.run('UPDATE users SET last_seen = ? WHERE id = ?', Date.now(), u.accountId);
    games.forEach((g) => g.spectators.delete(ws));
    const g = u?.gameId && games.get(u.gameId);
    // if it's their turn, re-evaluate so the away player is auto-moved after a few seconds
    if (g && g.status === 'playing' && !g.deal && !online(u.key) && g.seats[g.match.hand.turn]?.key === u.key && !g.match.hand.over) g.tick();
    else if (g?.deal) g.dealTick(); // a player who drops during the deal is drawn for automatically
    tryPair();
  });
});

server.listen(PORT, () => console.log(`Dominoes server on http://localhost:${PORT}`));
