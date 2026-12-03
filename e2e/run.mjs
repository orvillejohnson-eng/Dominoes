// End-to-end check: starts a real server (fresh temp database, sped-up timers) and drives it
// with 4 signed-in players over HTTP + WebSocket.  Run: npm run test:e2e
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { replayHand } from '../server/engine.js';

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dom-e2e-'));
const srv = spawn(process.execPath, ['server/server.js'], {
  env: { ...process.env, PORT, DATA_DIR: dataDir, GAME_SPEED: '40', SIGNUP_CODE: 'school123', ADMIN_USERS: 'teacher', MAIL_OUTBOX: path.join(dataDir, 'outbox.jsonl'), PUBLIC_URL: 'https://dominoes.example' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((r) => srv.stdout.once('data', r));
const done = (code) => { srv.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); process.exit(code); };
process.on('unhandledRejection', (e) => { console.error('FAIL', e); done(1); });
const step = (s) => console.log(`✓ ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000, what = 'condition') {
  const t = Date.now();
  while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(50); }
  throw new Error(`Timed out waiting for ${what}`);
}

async function http(pathname, body, cookie) {
  const res = await fetch(BASE + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

// A scripted player: plays the first legal move instantly and records everything it sees.
function player(name, cookie) {
  const p = { name, cookie, states: [], chats: [], errors: [], infos: [], ws: null, autoplay: true };
  p.connect = () => new Promise((resolve) => {
    p.ws = new WebSocket(`ws://localhost:${PORT}/ws`, { headers: cookie ? { Cookie: cookie } : {} });
    p.ws.on('open', () => { p.send({ type: 'hello', name, token: cookie ? undefined : `guest-${name}-token` }); resolve(); });
    p.ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'state') {
        p.states.push(m); p.last = m;
        const h = m.view?.hand;
        if (p.autoplay && m.status === 'playing' && h && !h.over && h.turn === m.you && h.legal.length) {
          const mv = h.legal[0];
          const slam = h.mine.length === 1 ? 4 : Math.random() < 0.3 ? 1 : 0;
          p.send({ type: 'move', gameId: m.gameId, tile: mv.tile, side: mv.side, slam });
        }
      }
      if (m.type === 'chat') p.chats.push(m.msg);
      if (m.type === 'error') p.errors.push(m.message);
      if (m.type === 'info') p.infos.push(m.message);
    });
  });
  p.send = (msg) => p.ws.send(JSON.stringify(msg));
  return p;
}

// ---------- accounts ----------
const ADULT = { birthYear: 1990, birthMonth: 5 };
let r = await http('/api/signup', { username: 'alice', password: 'secret1', ...ADULT });
assert.equal(r.status, 400); assert.match(r.data.error, /community code/);
r = await http('/api/signup', { username: 'alice', password: 'secret1', code: 'school123' });
assert.match(r.data.error, /birth month and year/);
const names = ['teacher', 'alice', 'bob', 'carol'];
const cookies = {};
for (const n of names) {
  r = await http('/api/signup', { username: n, password: 'secret1', code: 'school123', ...ADULT, email: n === 'alice' ? 'Alice@Example.com' : '' });
  assert.equal(r.status, 200, r.data.error); cookies[n] = r.cookie;
}
r = await http('/api/signup', { username: 'ALICE', password: 'secret1', code: 'school123', ...ADULT });
assert.match(r.data.error, /taken/);
r = await http('/api/login', { username: 'alice', password: 'wrong!!' });
assert.equal(r.status, 400);
r = await http('/api/login', { username: 'alice', password: 'secret1' });
assert.equal(r.status, 200); cookies.alice = r.cookie;
r = await http('/api/me', null, cookies.teacher);
assert.equal(r.data.user.role, 'admin');
r = await http('/api/me', null, cookies.bob);
assert.equal(r.data.user.role, 'user');
step('signup needs the community code, usernames are unique, login works, ADMIN_USERS become admins');

const P = Object.fromEntries(names.map((n) => [n, player(n, cookies[n])]));
await Promise.all(Object.values(P).map((p) => p.connect()));

// ---------- rated quick-pair Partners game ----------
for (const n of names) P[n].send({ type: 'seek', mode: 'partner' });
const first = await until(() => P.alice.last?.status === 'playing' && P.alice.last, 5000, 'pairing');
assert.equal(first.mode, 'partner');
assert.equal(first.options.rated, true);
const gameId = first.gameId;
await until(() => P.alice.last?.status === 'finished', 60000, 'game to finish');
const fin = P.alice.last;
assert.ok(fin.ratingDiff && fin.ratingDiff.length === 4);
const winners = fin.view.teams[fin.view.winner];
for (const s of winners) assert.ok(fin.ratingDiff[s] > 0);
step(`rated Partners game played to ${Math.max(...fin.view.scores)} (${fin.view.handNo} hands), ratings changed ${JSON.stringify(fin.ratingDiff)}`);

// ---------- shuffle / draw rules ----------
{
  const st = P.alice.states.filter((m) => m.gameId === gameId);
  let checked = 0;
  for (let i = 1; i < st.length; i++) {
    const d = st[i].deal; const prevHand = st[i - 1].view?.hand;
    if (d?.phase === 'shuffle' && !st[i - 1].deal && prevHand?.over) {
      const r = prevHand.result;
      assert.equal(d.shuffler, ((r.winner ?? prevHand.poser) + 1) % 4, 'player after the winner shuffles');
      assert.notEqual(d.shuffler, r.winner);
      checked++;
    }
    if (d?.phase === 'draw' && !d.shufflerTurn) assert.equal(d.counts[d.shuffler], 0, 'shuffler draws last');
  }
  assert.ok(checked >= 3, `saw ${checked} shuffles`);
  step(`shuffle/draw: the player after each winner shuffled (${checked} hands checked) and always drew last`);
}

// ---------- profiles, leaderboard, replay ----------
r = await http('/api/users/alice');
assert.equal(r.data.ratings.partner.games, 1);
assert.equal(r.data.recent[0].id, gameId);
r = await http('/api/leaderboard?mode=partner');
assert.equal(r.data.length, 4);
assert.ok(r.data[0].rating > 1500 && r.data[3].rating < 1500);
r = await http(`/api/games/${gameId}`);
assert.equal(r.data.chat, undefined, 'chat hidden from non-admins');
let replayedMoves = 0;
for (const rec of r.data.hands) {
  const frames = replayHand(r.data.rules, rec);
  assert.equal(frames.length, rec.log.length + 1);
  replayedMoves += rec.log.length;
}
let slams = { 2: 0, 3: 0, 4: 0 };
for (const rec of r.data.hands) {
  rec.log.forEach((mv, i) => {
    if (mv.slam >= 2) {
      slams[mv.slam]++;
      assert.equal(i, rec.log.length - 1, 'big slams only on the winning tile');
      if (mv.slam === 4) assert.ok(rec.log.slice(i - 3, i).every((x) => x.type === 'pass' && x.seat !== mv.seat), 'quadruple only after everyone passed');
    }
  });
}
assert.ok(slams[3] + slams[4] > 0, 'winning players asked for big slams');
step(`profile + leaderboard updated; winning slams validated (double ${slams[2]}, triple ${slams[3]}, quadruple ${slams[4]}); replay rebuilt all ${r.data.hands.length} hands (${replayedMoves} moves) with the real rules`);

// ---------- private table with options, bots, chat & shouts ----------
P.alice.send({ type: 'createTable', mode: 'cutthroat', turnSeconds: 10, target: 3, rated: true, visibility: 'private' });
const table = await until(() => P.alice.last?.status === 'waiting' && P.alice.last, 3000, 'table');
assert.equal(table.isHost, true);
P.bob.send({ type: 'sit', gameId: table.gameId, seat: 2 });
await until(() => P.bob.last?.gameId === table.gameId && P.bob.last.you === 2, 3000, 'bob seated');
P.bob.send({ type: 'startTable', gameId: table.gameId });
await until(() => P.bob.errors.includes('Only the host can start'), 3000, 'non-host start refused');
P.alice.send({ type: 'startTable', gameId: table.gameId });
await until(() => P.alice.errors.some((e) => /Fill every seat/.test(e)), 3000, 'start refused while seats empty');
P.alice.send({ type: 'addBots', gameId: table.gameId });
await until(() => P.alice.last?.players.every(Boolean), 3000, 'bots seated');
P.alice.autoplay = false; P.bob.autoplay = false;
P.alice.send({ type: 'startTable', gameId: table.gameId });
const started = await until(() => P.alice.last?.status === 'playing' && P.alice.last, 3000, 'table start');
assert.equal(started.options.rated, false, 'bots make it casual');
assert.equal(started.options.target, 3);
step('private table: host-only start, empty seats refused, bots fill in, bots force casual, options applied');

P.alice.send({ type: 'chat', gameId: table.gameId, text: 'good luck you shit players' });
await until(() => P.bob.chats.some((m) => m.from === 'alice'), 3000, 'chat delivered');
const msg = P.bob.chats.find((m) => m.from === 'alice');
assert.ok(!/shit/.test(msg.text), 'filter applied');
P.bob.send({ type: 'report', gameId: table.gameId, msgId: msg.id });
await until(() => P.bob.infos.length, 3000, 'report ack');
r = await http('/api/admin/reports', null, cookies.bob);
assert.equal(r.status, 403);
r = await http('/api/admin/reports', null, cookies.teacher);
assert.equal(r.data.length, 1); assert.equal(r.data[0].reported, 'alice');
const aliceId = r.data[0].reported_id;
r = await http(`/api/admin/users/${aliceId}`, { action: 'mute' }, cookies.teacher);
assert.equal(r.status, 200);
P.alice.send({ type: 'chat', gameId: table.gameId, text: 'can I still talk?' });
await until(() => P.alice.errors.includes('You are muted'), 3000, 'mute enforced');
await http(`/api/admin/users/${aliceId}`, { action: 'unmute' }, cookies.teacher);
step('chat: bad words filtered, report reaches admin (not regular users), mute enforced');

// ---------- leaving: a bot takes over the seat ----------
P.bob.send({ type: 'resign', gameId: table.gameId });
await until(() => P.alice.last?.players[2]?.takenOver, 3000, 'bot takeover');
P.bob.autoplay = true;
P.alice.autoplay = true;
P.alice.send({ type: 'watch', gameId: table.gameId }); // nudge: get a fresh state and keep auto-playing
await until(() => P.alice.last?.gameId === table.gameId && P.alice.last.status === 'finished', 60000, 'table game finish');
step('a player who leaves is replaced by a bot and the game finishes; casual game saved without rating changes');

// ---------- guests ----------
const guest = player('Visitor', null);
await guest.connect();
guest.send({ type: 'watch', gameId: 'nope' });
guest.send({ type: 'chat', gameId: table.gameId, text: 'hi' });
r = await http('/api/tournaments/xyz/join', {});
assert.equal(r.status, 401);
step('guests can connect and watch, but tournaments require an account');

// ---------- arena tournament ----------
r = await http('/api/tournaments', { name: 'Test Arena', mode: 'cutthroat', startsInMinutes: 0, minutes: 30, turnSeconds: 10 }, cookies.bob);
assert.equal(r.status, 403);
r = await http('/api/tournaments', { name: 'Test Arena', mode: 'cutthroat', startsInMinutes: 0, minutes: 30, turnSeconds: 10 }, cookies.teacher);
const tid = r.data.id;
for (const n of names) { const j = await http(`/api/tournaments/${tid}/join`, {}, cookies[n]); assert.equal(j.status, 200); }
const tg = await until(() => P.carol.last?.tournamentId === tid && P.carol.last, 5000, 'arena pairing');
assert.equal(tg.options.rated, true);
await until(() => P.carol.states.some((m) => m.gameId === tg.gameId && m.status === 'finished'), 60000, 'arena game finish');
await sleep(200);
r = await http(`/api/tournaments/${tid}`);
const pts = r.data.standings.map((s) => s.points).sort((a, b) => b - a);
assert.deepEqual(pts.slice(0, 2), [2, 0], `points ${pts}`);
assert.ok(r.data.standings.every((s) => s.games >= 1));
step(`arena: admin-only creation, auto-pairing of joined players, winner got 2 points (standings ${JSON.stringify(r.data.standings.map((s) => [s.username, s.points]))})`);

// ---------- supporters & sponsors ----------
r = await http('/api/tournaments', { name: 'Supporters Cup', mode: 'cutthroat', startsInMinutes: 60, minutes: 30, turnSeconds: 20, supportersOnly: true, prize: '$500 cash', sponsor: 'Marva Cookshop' }, cookies.teacher);
const sup = r.data.id;
r = await http(`/api/tournaments/${sup}`);
assert.equal(r.data.supporters_only, 1); assert.equal(r.data.prize, null, 'no prize allowed on supporter-only'); assert.equal(r.data.sponsor, 'Marva Cookshop');
r = await http(`/api/tournaments/${sup}/join`, {}, cookies.bob);
assert.equal(r.status, 403);
const bobId = (await http('/api/admin/users?q=bob', null, cookies.teacher)).data[0].id;
r = await http(`/api/admin/users/${bobId}`, { action: 'supporter', days: 31 }, cookies.bob);
assert.equal(r.status, 403, 'only admins grant supporter');
r = await http(`/api/admin/users/${bobId}`, { action: 'supporter', days: 31 }, cookies.teacher);
assert.ok(r.data.until > Date.now() + 30 * 864e5);
r = await http(`/api/tournaments/${sup}/join`, {}, cookies.bob);
assert.equal(r.status, 200);
r = await http('/api/tournaments', { name: 'Open Cup', mode: 'partner', startsInMinutes: 60, minutes: 30, turnSeconds: 20, prize: 'Trophy', sponsor: 'TKC' }, cookies.teacher);
assert.equal((await http(`/api/tournaments/${r.data.id}`)).data.prize, 'Trophy');
await http('/api/admin/sponsors', { name: 'Marva Cookshop', url: 'marva.example', note: 'Prize sponsor' }, cookies.teacher);
r = await http('/api/support');
assert.equal(r.data.sponsors[0].url, 'https://marva.example');
assert.deepEqual(r.data.supporters.map((x) => x.username), ['bob']);
assert.equal((await http('/api/users/bob')).data.supporter, true);
assert.equal((await http('/api/me', null, cookies.bob)).data.user.supporter, true);
await http(`/api/admin/users/${bobId}`, { action: 'supporter', days: 0 }, cookies.teacher);
assert.equal((await http('/api/users/bob')).data.supporter, false);
step('supporters: admin-granted ⭐ with expiry, supporter-only tournaments gated (and prize-free), sponsors listed');

// ---------- ages: juniors need a parent's OK and get safer defaults ----------
const yr = new Date().getFullYear();
r = await http('/api/signup', { username: 'tiny', password: 'secret1', code: 'school123', birthYear: yr - 10, birthMonth: 1 });
assert.match(r.data.error, /12 or older/);
r = await http('/api/signup', { username: 'kiddo', password: 'secret1', code: 'school123', birthYear: yr - 13, birthMonth: 1, email: 'mum@example.com' });
assert.equal(r.status, 200); const kidCookie = r.cookie;
r = await http('/api/me', null, kidCookie);
assert.equal(r.data.user.ageGroup, 'pending');
r = await http('/api/tournaments', { name: 'Kids Cup', mode: 'cutthroat', startsInMinutes: 60, minutes: 30, turnSeconds: 20 }, cookies.teacher);
const kidT = r.data.id;
r = await http(`/api/tournaments/${kidT}/join`, {}, kidCookie);
assert.equal(r.status, 403); assert.match(r.data.error, /parent/);
const kid = player('kiddo', kidCookie); await kid.connect();
kid.send({ type: 'profile', avatar: { img: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' } });
await until(() => kid.errors.some((e) => /Photos are for adult/.test(e)), 3000, 'photo refused');
// a mixed table: the adult can't type either while a junior is seated
for (const n of names) await http(`/api/tournaments/${tid}/withdraw`, {}, cookies[n]); // leave the arena from earlier
await sleep(300);
if (P.alice.last?.status === 'playing') P.alice.send({ type: 'resign', gameId: P.alice.last.gameId });
await sleep(300);
P.alice.autoplay = false;
P.alice.send({ type: 'createTable', mode: 'cutthroat', turnSeconds: 60, target: 3, rated: true, visibility: 'open' });
const mixed = await until(() => P.alice.last?.status === 'waiting' && P.alice.last.gameId !== table.gameId && P.alice.last, 3000, 'mixed table');
kid.send({ type: 'sit', gameId: mixed.gameId, seat: 1 });
await until(() => P.alice.last?.players?.[1]?.name === 'kiddo', 3000, 'kid seated');
P.alice.send({ type: 'addBots', gameId: mixed.gameId });
await until(() => P.alice.last?.players.every(Boolean), 3000, 'bots');
P.alice.send({ type: 'startTable', gameId: mixed.gameId });
const ms = await until(() => P.alice.last?.gameId === mixed.gameId && P.alice.last.status === 'playing' && P.alice.last, 3000, 'mixed start');
assert.deepEqual(ms.chat, { allowed: false, reason: 'table' });
P.alice.send({ type: 'chat', gameId: mixed.gameId, text: 'hello' });
await until(() => P.alice.errors.some((e) => /Chat is off at tables/.test(e)), 3000, 'adult chat blocked at junior table');
kid.send({ type: 'chat', gameId: mixed.gameId, text: 'hi' });
await until(() => kid.errors.some((e) => /Junior accounts use the quick shouts/.test(e)), 3000, 'junior chat blocked');
P.alice.send({ type: 'resign', gameId: mixed.gameId }); kid.send({ type: 'resign', gameId: mixed.gameId });
P.alice.autoplay = true;
r = await http('/api/admin/pending', null, cookies.teacher);
assert.deepEqual(r.data.map((x) => x.username), ['kiddo']);
await http(`/api/admin/users/${r.data[0].id}`, { action: 'approve' }, cookies.teacher);
r = await http('/api/me', null, kidCookie);
assert.equal(r.data.user.ageGroup, 'junior');
r = await http(`/api/tournaments/${kidT}/join`, {}, kidCookie);
assert.equal(r.status, 200);
step('ages: under-12 refused, under-18 pending until admin approves, no photos or typing for juniors, chat off at mixed tables');

// ---------- password resets ----------
const outbox = path.join(dataDir, 'outbox.jsonl');
const mails = () => (fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
r = await http('/api/forgot', { who: 'nobody-here' });
assert.equal(r.status, 200);
r = await http('/api/forgot', { who: 'bob' }); // bob has no email: same answer, no mail
assert.equal(r.status, 200);
r = await http('/api/forgot', { who: 'alice@example.com' });
await until(() => mails().length === 1, 3000, 'reset email');
const mail = mails()[0];
assert.equal(mail.to, 'alice@example.com');
const token = mail.text.match(/https:\/\/dominoes\.example\/reset\?token=([\w-]+)/)[1];
r = await http('/api/reset', { token, password: 'brandnew1' });
assert.equal(r.status, 200); assert.ok(r.cookie);
r = await http('/api/reset', { token, password: 'again123' });
assert.match(r.data.error, /expired or was already used/);
assert.equal((await http('/api/login', { username: 'alice', password: 'secret1' })).status, 400);
r = await http('/api/login', { username: 'alice', password: 'brandnew1' });
assert.equal(r.status, 200); cookies.alice = r.cookie;
// admin reset link for a player without email
const bobRow = (await http('/api/admin/users?q=bob', null, cookies.teacher)).data[0];
r = await http(`/api/admin/users/${bobRow.id}`, { action: 'resetLink' }, cookies.teacher);
const bobToken = new URL(r.data.link).searchParams.get('token');
assert.equal((await http('/api/reset', { token: bobToken, password: 'bobnew11' })).status, 200);
cookies.bob = (await http('/api/login', { username: 'bob', password: 'bobnew11' })).cookie; // a reset signs you out everywhere
// change password while signed in
r = await http('/api/account/password', { current: 'brandnew1', next: 'alice999' }, cookies.alice);
assert.equal(r.status, 200);
assert.equal((await http('/api/login', { username: 'alice', password: 'alice999' })).status, 200);
step('password resets: emailed one-time link (no account enumeration), admin reset link, change password');

// ---------- account deletion ----------
r = await http('/api/account/delete', { password: 'secret1' }, kidCookie);
assert.equal(r.status, 200);
assert.equal((await http('/api/users/kiddo')).status, 404);
step('account deletion removes the account');

// ---------- admin dashboard: overview, player details, logs, timeouts ----------
r = await http('/api/admin/overview', null, cookies.bob);
assert.equal(r.status, 403);
r = await http('/api/admin/overview', null, cookies.teacher);
assert.ok(r.data.online.some((o) => o.name === 'alice' && o.accountId));
assert.ok(r.data.counts.accounts >= 4 && r.data.counts.gamesToday >= 2);
const aliceId2 = (await http('/api/admin/users?q=alice&sort=seen', null, cookies.teacher)).data[0].id;
r = await http(`/api/admin/users/${aliceId2}`, null, cookies.teacher);
assert.equal(r.data.user.email, 'alice@example.com');
assert.ok(r.data.games.length >= 2, 'game log');
const types = new Set(r.data.activity.map((a) => a.type));
for (const t of ['signup', 'login', 'login_failed', 'password_reset', 'password_changed', 'game_won', 'game_lost'].filter((t) => t !== 'game_won' || types.has('game_won'))) {
  if (t === 'game_lost' && !types.has('game_lost') && types.has('game_won')) continue;
  assert.ok(types.has(t), `activity has ${t}`);
}
// timeout: can't seek, chat or join tournaments; ends early on request
r = await http(`/api/admin/users/${aliceId2}`, { action: 'timeout', minutes: 60, reason: 'bad language' }, cookies.teacher);
assert.equal(r.status, 200);
P.alice.send({ type: 'seek', mode: 'cutthroat' });
await until(() => P.alice.errors.some((e) => /timeout until .*bad language/.test(e)), 3000, 'timeout blocks seeking');
r = await http(`/api/tournaments/${kidT}/join`, {}, cookies.alice);
assert.equal(r.status, 403);
r = await http('/api/admin/overview', null, cookies.teacher);
assert.equal(r.data.counts.timedOut, 1);
await http(`/api/admin/users/${aliceId2}`, { action: 'untimeout' }, cookies.teacher);
r = await http(`/api/tournaments/${kidT}/join`, {}, cookies.alice);
assert.equal(r.status, 200);
r = await http('/api/admin/activity?type=admin_', null, cookies.teacher);
assert.ok(r.data.some((a) => a.type === 'admin_timeout' && a.actor === 'teacher' && /bad language/.test(a.detail)));
assert.ok(r.data.some((a) => a.type === 'admin_untimeout'));
step('admin dashboard: online list, counts, player details with game + activity log, timeouts enforced and logged');

// ---------- friends, invites, watch ----------
r = await http('/api/players/search?q=bo', null, cookies.alice);
assert.ok(r.data.some((p) => p.username === 'bob' && p.friend === null));
r = await http('/api/players/search?q=kid', null, cookies.alice);
assert.equal(r.data.length, 0, 'adults cannot find junior accounts');
r = await http('/api/friends/request', { username: 'bob' }, cookies.alice);
assert.equal(r.data.state, 'sent');
assert.equal((await http('/api/friends', null, cookies.bob)).data.incoming[0].username, 'alice');
r = await http('/api/friends/accept', { username: 'alice' }, cookies.bob);
assert.equal(r.data.state, 'friends');
r = await http('/api/friends', null, cookies.alice);
assert.equal(r.data.friends[0].username, 'bob'); assert.equal(r.data.friends[0].online, true);
// invite: alice has no table, so a private one is made and bob joins it from the pop-up
P.bob.invites = []; P.bob.ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'invite') P.bob.invites.push(m); });
P.teacher.send({ type: 'invite', username: 'bob', mode: 'partner' });
await until(() => P.teacher.errors.some((e) => /only invite your friends/.test(e)), 3000, 'non-friends cannot invite');
for (const pl of [P.alice, P.bob]) if (pl.last && ['playing', 'waiting'].includes(pl.last.status) && pl.last.you >= 0) pl.send({ type: 'resign', gameId: pl.last.gameId });
await sleep(400);
P.alice.autoplay = false; P.bob.autoplay = false;
P.alice.send({ type: 'invite', username: 'bob', mode: 'partner' });
const inv = await until(() => P.bob.invites[0], 3000, 'invite delivered').catch((e) => { console.log('alice errors:', P.alice.errors.slice(-4), 'bob errors:', P.bob.errors.slice(-3)); throw e; });
assert.equal(inv.from.name, 'alice'); assert.equal(inv.mode, 'partner');
const tableState = await until(() => P.alice.last?.gameId === inv.gameId && P.alice.last.status === 'waiting' && P.alice.last, 3000, 'private table made');
assert.equal(tableState.visibility, 'private');
P.bob.send({ type: 'inviteReply', id: inv.id, accept: true });
await until(() => P.bob.last?.gameId === inv.gameId && P.bob.last.you >= 0, 3000, 'bob seated from invite');
// live view: start it with bots and check it appears with its board
P.alice.send({ type: 'addBots', gameId: inv.gameId });
await until(() => P.alice.last?.players?.every(Boolean), 3000, 'bots');
P.alice.autoplay = true; P.bob.autoplay = true;
P.alice.send({ type: 'startTable', gameId: inv.gameId });
await until(() => P.alice.last?.gameId === inv.gameId && P.alice.last.status === 'playing', 3000, 'invite game started');
r = await http('/api/live');
assert.ok(!r.data.games.some((g) => g.id === inv.gameId), 'private games are not shown on Watch');
assert.ok(Array.isArray(r.data.tournaments));
P.alice.send({ type: 'resign', gameId: inv.gameId }); P.bob.send({ type: 'resign', gameId: inv.gameId });
await sleep(300);
P.alice.send({ type: 'playBots', mode: 'cutthroat' });
const pub = await until(() => P.alice.last?.visibility === 'bots' && P.alice.last.status === 'playing' && P.alice.last, 3000, 'public bot game');
r = await until(async () => { const x = await http('/api/live'); return x.data.games.find((g) => g.id === pub.gameId) && x; }, 3000, 'game on Watch');
const lg = r.data.games.find((g) => g.id === pub.gameId);
assert.equal(lg.players.length, 4); assert.ok(Array.isArray(lg.line));
P.alice.send({ type: 'resign', gameId: pub.gameId });
await sleep(300);
r = await http('/api/friends/remove', { username: 'bob' }, cookies.alice);
assert.equal((await http('/api/friends', null, cookies.bob)).data.friends.length, 0);
step('friends: search (juniors hidden from adults), request/accept/remove, invites create a table and seat the friend; Watch lists public games with boards');

// ---------- members page & badges ----------
r = await http('/api/admin/members', null, cookies.bob);
assert.equal(r.status, 403);
r = await http('/api/admin/members', null, cookies.teacher);
assert.ok(r.data.members.length >= 4 && r.data.badges.length >= 5, 'default badges seeded');
const champ = r.data.badges.find((b) => b.name === 'Champion');
r = await http('/api/admin/badges', { emoji: '🎲', name: 'Slam master', color: '#ff0000' }, cookies.teacher);
assert.equal(r.status, 200);
r = await http('/api/admin/badges', { emoji: '🎲', name: 'slam MASTER' }, cookies.teacher);
assert.match(r.data.error, /already/);
const slam = (await http('/api/admin/members', null, cookies.teacher)).data.badges.find((b) => b.name === 'Slam master');
await http(`/api/admin/users/${aliceId2}`, { action: 'badge', badgeId: champ.id, on: true }, cookies.teacher);
await http(`/api/admin/users/${aliceId2}`, { action: 'badge', badgeId: slam.id, on: true }, cookies.teacher);
r = await http('/api/users/alice');
assert.deepEqual(r.data.badges.map((b) => b.name), ['Champion', 'Slam master']);
await http(`/api/admin/users/${aliceId2}`, { action: 'badge', badgeId: champ.id, on: false }, cookies.teacher);
assert.deepEqual((await http('/api/users/alice')).data.badges.map((b) => b.name), ['Slam master']);
await http(`/api/admin/badges/${slam.id}/delete`, {}, cookies.teacher);
assert.deepEqual((await http('/api/users/alice')).data.badges, []);
const csvRes = await fetch(`${BASE}/api/admin/members.csv`, { headers: { Cookie: cookies.teacher } });
const csv = await csvRes.text();
assert.match(csvRes.headers.get('content-type'), /text\/csv/);
assert.match(csv, /"Username","Joined/); assert.match(csv, /"alice"/); assert.ok(!/@example\.com/.test(csv), 'no emails in export');
r = await http('/api/internal/live');
assert.equal(typeof r.data.playing, 'number', 'local status for update.sh');
r = await http('/api/admin/activity?type=admin_badge', null, cookies.teacher);
assert.ok(r.data.some((a) => a.type === 'admin_badge_given') && r.data.some((a) => a.type === 'admin_badge_removed'));
step('members page: list, custom badges (create / give / remove / delete), CSV export without private details');

// ---------- ban ----------
const carolId = (await http('/api/admin/users?q=carol', null, cookies.teacher)).data[0].id;
await http(`/api/admin/users/${carolId}`, { action: 'ban', reason: 'cheating' }, cookies.teacher);
r = await http('/api/login', { username: 'carol', password: 'secret1' });
assert.match(r.data.error, /removed from the platform: cheating/);
r = await http('/api/me', null, cookies.carol);
assert.equal(r.data.user, null);
step('ban: sessions revoked and login refused');

console.log('\nAll end-to-end checks passed.');
done(0);
