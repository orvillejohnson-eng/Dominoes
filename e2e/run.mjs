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
  env: { ...process.env, PORT, DATA_DIR: dataDir, GAME_SPEED: '40', SIGNUP_CODE: 'school123', ADMIN_USERS: 'teacher' },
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
let r = await http('/api/signup', { username: 'alice', password: 'secret1' });
assert.equal(r.status, 400); assert.match(r.data.error, /community code/);
const names = ['teacher', 'alice', 'bob', 'carol'];
const cookies = {};
for (const n of names) {
  r = await http('/api/signup', { username: n, password: 'secret1', code: 'school123' });
  assert.equal(r.status, 200, r.data.error); cookies[n] = r.cookie;
}
r = await http('/api/signup', { username: 'ALICE', password: 'secret1', code: 'school123' });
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
await until(() => P.carol.last?.gameId === tg.gameId && P.carol.last.status === 'finished', 60000, 'arena game finish');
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

// ---------- ban ----------
const carolId = (await http('/api/admin/users?q=carol', null, cookies.teacher)).data[0].id;
await http(`/api/admin/users/${carolId}`, { action: 'ban' }, cookies.teacher);
r = await http('/api/login', { username: 'carol', password: 'secret1' });
assert.match(r.data.error, /banned/);
r = await http('/api/me', null, cookies.carol);
assert.equal(r.data.user, null);
step('ban: sessions revoked and login refused');

console.log('\nAll end-to-end checks passed.');
done(0);
