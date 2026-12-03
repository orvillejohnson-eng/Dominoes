// Non-game pages: profile, leaderboard, replay, tournaments, admin.
import { $, el, toast, avatarEl, MODE_INFO, tileEl, parse, fmt, api, timeAgo, fmtDate, userLink } from './ui.js';

let ctx;            // { send, navigate, getMe, openAuth, show }
let timer = null;   // polling timer for live pages
let replayKeys = null;
export function init(c) { ctx = c; }
export function stop() {
  clearInterval(timer); timer = null;
  if (replayKeys) { window.removeEventListener('keydown', replayKeys); replayKeys = null; }
}

const page = () => $('#page');
function frame(title) {
  const p = page(); p.replaceChildren();
  const wrap = el('section', 'panel pagewrap');
  if (title) wrap.append(el('h2', '', title));
  p.append(wrap);
  return wrap;
}
const link = (href, text, cls = '') => { const a = el('a', cls, text); a.href = href; a.dataset.nav = ''; return a; };
const pct = (w, g) => (g ? `${Math.round((100 * w) / g)}%` : '–');
function errorBox(wrap, e) { wrap.append(el('p', 'error', e.message || String(e))); }

export function notFound() { frame('Page not found').append(link('/', '← Back to the lobby')); }

// ---------------- profile ----------------
export async function profile(name) {
  const wrap = frame();
  try {
    const u = await api(`/api/users/${encodeURIComponent(name)}`);
    const head = el('div', 'phead');
    head.append(avatarEl(u.avatar, 'xl'));
    const info = el('div');
    const h = el('h2', '', u.username);
    if (u.online) h.append(el('span', 'online-dot', ' ● online'));
    if (u.supporter) h.append(el('span', 'tag supporter', '⭐ Supporter'));
    for (const b of u.badges || []) h.append(badgeChip(b));
    if (u.role === 'admin') h.append(el('span', 'tag', 'ADMIN'));
    if (u.banned) h.append(el('span', 'tag danger', 'BANNED'));
    info.append(h, el('div', 'muted', `Member since ${new Date(u.created).toLocaleDateString()} · ${u.totals.games} game${u.totals.games === 1 ? '' : 's'} · ${u.totals.wins} win${u.totals.wins === 1 ? '' : 's'} (${pct(u.totals.wins, u.totals.games)})`));
    head.append(info);
    wrap.append(head);

    const cards = el('div', 'rcards');
    for (const [mode, r] of Object.entries(u.ratings)) {
      const c = el('div', 'rcard');
      c.append(el('div', 'muted', MODE_INFO[mode].name), el('div', 'rbig', r.games ? String(r.rating) : `${r.rating}?`),
        el('div', 'muted small', r.games ? `${r.games} rated games · ${pct(r.wins, r.games)} won` : 'no rated games yet'));
      cards.append(c);
    }
    wrap.append(cards);

    const me = ctx.getMe();
    if (me && me.username.toLowerCase() === u.username.toLowerCase()) wrap.append(accountSettings(me));
    else if (me && ['adult', 'junior'].includes(me.ageGroup)) {
      const fb = el('button', 'primary small', '+ Add friend');
      fb.onclick = async () => { try { const r = await api('/api/friends/request', { username: u.username }); fb.disabled = true; fb.textContent = r.state === 'friends' ? '✓ Friends' : 'Request sent ✓'; ctx.refreshFriendCount?.(); } catch (e) { toast(e.message); } };
      info.append(fb);
    }

    wrap.append(el('h3', 'mt', 'Recent games'));
    if (!u.recent.length) { wrap.append(el('p', 'muted', 'No games yet.')); return; }
    const t = el('table', 'list');
    t.innerHTML = '<tr><th>When</th><th>Game</th><th>Players</th><th>Result</th><th>Rating</th><th></th></tr>';
    for (const g of u.recent) {
      const tr = el('tr');
      const players = g.teams.map((team) => team.map((s) => g.players[s]).join(' & ')).join(g.mode === 'partner' ? ' vs ' : ', ');
      const result = el('td', g.won ? 'win' : 'loss', g.won ? (g.sixLove ? 'Won · six love!' : 'Won') : 'Lost');
      const diff = el('td', g.diff == null ? 'muted' : g.diff >= 0 ? 'win' : 'loss', g.diff == null ? (g.rated ? '' : 'casual') : `${g.diff >= 0 ? '+' : ''}${g.diff}`);
      const game = el('td');
      game.append(MODE_INFO[g.mode].name);
      if (g.tournament) game.append(' 🏆');
      const go = el('td'); go.append(link(`/g/${g.id}`, 'Replay ▸'));
      tr.append(el('td', 'muted', timeAgo(g.finished)), game, el('td', '', players), result, diff, go);
      t.append(tr);
    }
    wrap.append(t);
  } catch (e) { errorBox(wrap, e); }
}

function accountSettings(me) {
  const box = el('details', 'createbox settings');
  box.append(el('summary', '', '⚙ Account settings'));
  const msg = (form, text, ok) => { const p = form.querySelector('.formmsg'); p.textContent = text; p.className = `formmsg ${ok ? 'ok-tag' : 'error'}`; };

  const pw = el('form', 'grid-form');
  pw.innerHTML = `<label>Current password <input name="current" type="password" autocomplete="current-password" required></label>
    <label>New password <input name="next" type="password" autocomplete="new-password" minlength="6" required></label>
    <button class="primary">Change password</button><p class="formmsg"></p>`;
  pw.onsubmit = async (e) => { e.preventDefault(); try { await api('/api/account/password', Object.fromEntries(new FormData(pw))); pw.reset(); msg(pw, 'Password changed ✓', true); } catch (err) { msg(pw, err.message); } };

  const em = el('form', 'grid-form');
  const junior = me.ageGroup !== 'adult';
  em.innerHTML = `<label>${junior ? 'Parent’s email' : 'Recovery email'} (for password resets) <input name="email" type="email" maxlength="254" placeholder="none"></label>
    <button class="primary">Save email</button><p class="formmsg"></p>`;
  em.email.value = me.email || '';
  em.onsubmit = async (e) => { e.preventDefault(); try { await api('/api/account/email', { email: em.email.value }); msg(em, em.email.value ? 'Saved ✓ — reset links will go here' : 'Email removed ✓', true); } catch (err) { msg(em, err.message); } };

  const del = el('form', 'grid-form');
  del.innerHTML = `<label>Delete my account — type your password to confirm <input name="password" type="password" autocomplete="current-password" required></label>
    <button class="ghost danger">Delete my account forever</button><p class="formmsg"></p>`;
  del.onsubmit = async (e) => {
    e.preventDefault();
    const b = del.querySelector('button');
    if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Click again: this cannot be undone'; return; }
    try { await api('/api/account/delete', { password: del.password.value }); await ctx.reload(); ctx.navigate('/'); } catch (err) { msg(del, err.message); b.dataset.armed = ''; b.textContent = 'Delete my account forever'; }
  };
  box.append(el('h4', '', 'Password'), pw, el('h4', '', 'Email'), em, el('h4', '', 'Delete account'),
    el('p', 'muted small', 'Removes your account, ratings and photo. Your name is replaced with “deleted player” in old games.'), del);
  return box;
}

// ---------------- password reset (link from email or an admin) ----------------
export function resetPassword(token, done) {
  const wrap = frame('Choose a new password');
  if (!token) { wrap.append(el('p', 'error', 'This link is missing its code. Ask for a new reset link.')); return; }
  const f = el('form', 'grid-form narrow');
  f.innerHTML = `<label>New password <input name="password" type="password" autocomplete="new-password" minlength="6" required></label>
    <label>Type it again <input name="again" type="password" autocomplete="new-password" minlength="6" required></label>
    <button class="primary">Save new password</button><p class="formmsg"></p>`;
  f.onsubmit = async (e) => {
    e.preventDefault();
    const p = f.querySelector('.formmsg');
    if (f.password.value !== f.again.value) { p.className = 'formmsg error'; p.textContent = 'The two passwords don’t match'; return; }
    try {
      await api('/api/reset', { token, password: f.password.value });
      history.replaceState(null, '', '/');
      await done();
      toast('Password changed — you’re signed in ✓', 'ok');
      ctx.navigate('/');
    } catch (err) { p.className = 'formmsg error'; p.textContent = err.message; }
  };
  wrap.append(el('p', 'muted', 'Pick something you’ll remember (at least 6 characters). You’ll be signed in afterwards.'), f);
}

// ---------------- privacy notice ----------------
export function privacy(info = {}) {
  const wrap = frame('Privacy notice');
  const who = info.operator || 'the site operator';
  const contact = info.contact ? `email ${info.contact}` : 'contact the site admin';
  const sections = [
    ['Who runs this site', `This dominoes site is run by ${who} for our community. Questions, or a request to see or delete data: ${contact}.`],
    ['What we store', 'Your username, a scrambled (hashed) password, your birth month and year, your avatar (an emoji, or a photo for adult accounts), your games, ratings and tournament results, chat messages typed at adult tables, reports, and an optional recovery email. If you support us, the end date of your supporter perks. Guests are not stored: a random code in your browser remembers your guest name.'],
    ['Why', 'To run your account and games, show ratings and replays, keep chat safe, let you reset your password, and give supporter perks. We do not sell data or show adverts, and we do not use tracking cookies: the only cookie keeps you signed in.'],
    ['Children', 'You must be 12 or older to make an account. Accounts for under-18s stay switched off until a parent or guardian has agreed (through the school, club or the admin). Junior accounts cannot upload photos or type in chat, and chat is turned off at any table with a junior or a guest. Parents can ask to see, change or delete their child’s data at any time.'],
    ['Payments', 'Support payments go through Patreon or PayPal, which have their own privacy policies; we only see the payer’s name and note. Junior accounts don’t pay: a parent can support on their behalf.'],
    ['Your choices', 'You can change your password and recovery email, or delete your account, from your profile’s Account settings. Deleting removes your account, ratings and photo, and replaces your name with “deleted player” in old games.'],
    ['Where data lives', 'On our server in the United States (Amazon Lightsail), with nightly backups kept for 14 days.'],
  ];
  for (const [h, t] of sections) wrap.append(el('h3', 'mt', h), el('p', '', t));
}

// ---------------- leaderboard ----------------
export async function leaderboard(mode = 'cutthroat') {
  const wrap = frame('Leaderboard');
  const tabs = el('div', 'tabs wide');
  for (const m of Object.keys(MODE_INFO)) {
    const b = el('button', m === mode ? 'on' : '', MODE_INFO[m].name);
    b.onclick = () => leaderboard(m);
    tabs.append(b);
  }
  wrap.append(tabs);
  try {
    const rows = await api(`/api/leaderboard?mode=${mode}`);
    if (!rows.length) { wrap.append(el('p', 'muted', 'No rated games yet. Rated games need 4 players with accounts.')); return; }
    const t = el('table', 'list');
    t.innerHTML = '<tr><th>#</th><th>Player</th><th>Rating</th><th>Games</th><th>Won</th></tr>';
    rows.forEach((r, i) => {
      const tr = el('tr');
      const who = el('td', 'who'); who.append(avatarEl(r.avatar, 'sm'), userLink(r.username));
      if (r.supporter) who.append(el('span', 'star', '⭐'));
      for (const b of r.badges || []) { const sp = el('span', 'star', b.emoji); sp.title = b.name; who.append(sp); }
      tr.append(el('td', 'rank', i < 3 ? ['🥇', '🥈', '🥉'][i] : String(i + 1)), who, el('td', 'strong', String(r.rating)), el('td', '', String(r.games)), el('td', '', pct(r.wins, r.games)));
      t.append(tr);
    });
    wrap.append(t);
    wrap.append(el('p', 'muted small', 'Everyone starts at 1500. New players move faster for their first 10 rated games.'));
  } catch (e) { errorBox(wrap, e); }
}

// ---------------- replay ----------------
export async function replay(gameId) {
  stop();
  ctx.show('page');
  const wrap = frame();
  let g; let engine;
  try {
    [g, engine] = await Promise.all([api(`/api/games/${gameId}`), import('/engine.js')]);
  } catch (e) {
    wrap.append(el('h2', '', 'Game not found'), el('p', 'muted', 'Only finished games with at least one signed-in player are saved.'), link('/', '← Lobby'));
    return;
  }
  const teamName = (t) => g.teams[t].map((s) => g.players[s].name).join(' & ');
  const head = el('div', 'rhead');
  head.append(el('h2', '', `${MODE_INFO[g.mode].name} · ${teamName(g.winnerTeam)} won${g.sixLove ? ' · SIX LOVE!' : ''}`));
  const sub = el('div', 'muted');
  sub.append(`${fmtDate(g.finished)} · ${g.rated ? 'rated' : 'casual'} · final score ${g.scores.join('–')}`);
  if (g.tournament) { sub.append(' · '); sub.append(link(`/tournament/${g.tournament}`, '🏆 tournament')); }
  head.append(sub);
  const plist = el('div', 'rplayers');
  g.players.forEach((p, i) => {
    const chip = el('span', `rplayer${g.mode === 'partner' ? ` team-${i % 2}` : ''}`);
    chip.append(avatarEl(p.avatar, 'sm'));
    chip.append(p.username ? userLink(p.username) : p.name);
    if (p.bot) chip.append(el('span', 'tag', p.takenOver ? 'bot took over' : 'BOT'));
    if (p.guest) chip.append(el('span', 'tag', 'GUEST'));
    const d = g.ratingDiff?.[i];
    if (d != null) chip.append(el('span', d >= 0 ? 'win' : 'loss', ` ${d >= 0 ? '+' : ''}${d}`));
    plist.append(chip);
  });
  head.append(plist);
  wrap.append(head);

  const handTabs = el('div', 'tabs wide handtabs');
  const board = el('div', 'rboard');
  const controls = el('div', 'rcontrols');
  const caption = el('div', 'rcaption');
  wrap.append(handTabs, board, caption, controls);

  let hi = 0; let fi = 0; let frames = [];
  const rules = { ...g.rules };
  function loadHand(i) {
    hi = i;
    frames = engine.replayHand(rules, g.hands[i]);
    fi = frames.length - 1 > 0 ? 0 : 0;
    [...handTabs.children].forEach((b, j) => b.classList.toggle('on', j === i));
    draw();
  }
  g.hands.forEach((hrec, i) => {
    const r = hrec.result;
    const who = r.winner == null ? 'tie' : g.players[r.winner].name;
    const b = el('button', '', `Hand ${hrec.no} · ${r.type === 'domino' ? '🁫' : '🔒'} ${who}`);
    b.onclick = () => loadHand(i);
    handTabs.append(b);
  });

  function draw() {
    const f = frames[fi];
    const rec = g.hands[hi];
    board.replaceChildren();
    const pos = ['bottom', 'right', 'top', 'left'];
    g.players.forEach((p, s) => {
      const box = el('div', `rseat ${pos[s]}${f.move?.seat === s ? ' active' : ''}${g.mode === 'partner' ? ` team-${s % 2}` : ''}`);
      const label = el('div', 'rlabel'); label.append(avatarEl(p.avatar, 'sm'), p.name);
      const tiles = el('div', 'rtiles');
      f.hands[s].forEach((id) => tiles.append(tileEl(parse(id), true)));
      box.append(label, tiles);
      board.append(box);
    });
    const line = el('div', 'line rline');
    f.line.forEach((x, i) => {
      const t = tileEl(x.tile, x.double);
      if (f.move?.type === 'play' && (f.move.side === 'L' ? i === 0 : i === f.line.length - 1)) t.classList.add('last');
      line.append(t);
    });
    const center = el('div', 'rcenter'); center.append(line);
    board.append(center);
    // caption
    let text;
    if (!f.move) text = `Deal — ${g.players[rec.poser].name} ${rec.mustPose ? 'poses the [6|6]' : 'poses'}`;
    else if (f.move.type === 'pass') text = `${g.players[f.move.seat].name} passes`;
    else text = `${g.players[f.move.seat].name} plays ${fmt(f.move.tile)}${fi > 1 ? (f.move.side === 'L' ? ' on the left' : ' on the right') : ''}${f.move.slam ? ' — SLAM 💥' : ''}${f.move.auto ? ' (out of time)' : ''}`;
    if (fi === frames.length - 1) {
      const r = rec.result;
      text += r.type === 'domino' ? ` · Domino! ${g.players[r.winner].name} is out` : r.winner == null ? ' · Locked — tie, no point' : ` · Locked — ${g.mode === 'partner' ? teamName(r.team) : g.players[r.winner].name} win on low pips`;
      text += ` · score ${rec.scores.join('–')}`;
    }
    caption.textContent = `Move ${fi}/${frames.length - 1} · ${text}`;
  }
  const step = (d) => { fi = Math.max(0, Math.min(frames.length - 1, fi + d)); draw(); };
  const btn = (label, fn, title) => { const b = el('button', '', label); b.title = title; b.onclick = fn; controls.append(b); };
  btn('⏮', () => { fi = 0; draw(); }, 'Start of hand (Home)');
  btn('◀', () => step(-1), 'Back (←)');
  btn('▶', () => step(1), 'Forward (→)');
  btn('⏭', () => { fi = frames.length - 1; draw(); }, 'End of hand (End)');
  let autoplay = null;
  const playBtn = el('button', 'primary', '▶ Auto-play');
  playBtn.onclick = () => {
    if (autoplay) { clearInterval(autoplay); autoplay = null; playBtn.textContent = '▶ Auto-play'; return; }
    playBtn.textContent = '⏸ Pause';
    autoplay = setInterval(() => {
      if (fi < frames.length - 1) step(1);
      else if (hi < g.hands.length - 1) loadHand(hi + 1);
      else { clearInterval(autoplay); autoplay = null; playBtn.textContent = '▶ Auto-play'; }
    }, 900);
    timer = autoplay;
  };
  controls.append(playBtn);
  replayKeys = (e) => {
    if (e.target.closest('input, textarea')) return;
    if (e.key === 'ArrowRight') step(1); else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'Home') { fi = 0; draw(); } else if (e.key === 'End') { fi = frames.length - 1; draw(); }
  };
  window.addEventListener('keydown', replayKeys);
  loadHand(0);
}

// ---------------- tournaments ----------------
function tStatus(t) {
  if (t.status === 'running') return el('span', 'live-tag', 'LIVE');
  if (t.status === 'scheduled') return el('span', 'muted', `starts ${fmtDate(t.starts)}`);
  return el('span', 'muted', `finished ${timeAgo(t.starts + t.minutes * 60_000)}`);
}
export async function tournaments() {
  const wrap = frame('Tournaments');
  wrap.append(el('p', 'muted', 'Arena tournaments: join, and while the arena runs you are paired automatically whenever you are free. Each game you win is worth 2 points (both partners score in Partners). Most points when the clock runs out wins.'));
  const me = ctx.getMe();
  if (me?.role === 'admin') wrap.append(createForm());
  try {
    const list = await api('/api/tournaments');
    if (!list.length) { wrap.append(el('p', 'muted', 'No tournaments yet.')); return; }
    const t = el('table', 'list');
    t.innerHTML = '<tr><th>Name</th><th>Game</th><th>Length</th><th>Players</th><th>When</th></tr>';
    for (const x of list) {
      const tr = el('tr', 'click');
      const nm = el('td'); nm.append(link(`/tournament/${x.id}`, `🏆 ${x.name}`));
      if (x.supporters_only) nm.append(el('span', 'tag supporter', '⭐ supporters'));
      if (x.prize) nm.append(el('span', 'tag prize', `🎁 ${x.prize}`));
      const when = el('td'); when.append(tStatus(x));
      tr.append(nm, el('td', '', MODE_INFO[x.mode].name), el('td', '', `${x.minutes} min · ${x.turn_seconds}s/move`), el('td', '', String(x.players)), when);
      tr.onclick = (e) => { if (!e.target.closest('a')) ctx.navigate(`/tournament/${x.id}`); };
      t.append(tr);
    }
    wrap.append(t);
  } catch (e) { errorBox(wrap, e); }
}
function createForm() {
  const d = el('details', 'createbox');
  d.append(el('summary', '', '＋ Create a tournament (admin)'));
  const f = el('form', 'grid-form');
  f.innerHTML = `
    <label>Name <input name="name" value="Friday Arena" maxlength="60" required></label>
    <label>Game <select name="mode"><option value="cutthroat">Cut Throat</option><option value="partner">Partners</option></select></label>
    <label>Starts in <select name="startsInMinutes"><option value="0">right now</option><option value="5">5 minutes</option><option value="15">15 minutes</option><option value="30">30 minutes</option><option value="60">1 hour</option><option value="1440">tomorrow (24 h)</option></select></label>
    <label>Length <select name="minutes"><option value="30">30 minutes</option><option value="45">45 minutes</option><option value="60" selected>60 minutes</option><option value="90">90 minutes</option><option value="120">2 hours</option></select></label>
    <label>Time per move <select name="turnSeconds"><option value="10">10 s</option><option value="20" selected>20 s</option><option value="30">30 s</option></select></label>
    <label>Sponsored by (optional) <input name="sponsor" maxlength="80" placeholder="e.g. Marva's Cookshop"></label>
    <label>Prize (optional, free tournaments only) <input name="prize" maxlength="120" placeholder="e.g. Trophy + lunch voucher"></label>
    <label class="check"><input type="checkbox" name="supportersOnly"> ⭐ Supporters only (no prize)</label>
    <button class="primary">Create</button>`;
  const so = f.querySelector('[name=supportersOnly]'); const pz = f.querySelector('[name=prize]');
  so.onchange = () => { pz.disabled = so.checked; if (so.checked) pz.value = ''; };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(f));
    body.supportersOnly = f.querySelector('[name=supportersOnly]').checked;
    try { const r = await api('/api/tournaments', body); ctx.navigate(`/tournament/${r.id}`); } catch (err) { toast(err.message); }
  };
  d.append(f);
  return d;
}
export async function tournament(id) {
  const wrap = frame();
  const body = el('div');
  wrap.append(body);
  const me = ctx.getMe();
  async function refresh() {
    let t;
    try { t = await api(`/api/tournaments/${id}`); } catch (e) { body.replaceChildren(); errorBox(body, e); stop(); return; }
    body.replaceChildren();
    const h = el('h2', '', `🏆 ${t.name} `); h.append(tStatus(t));
    body.append(h);
    const left = t.status === 'running' ? Math.max(0, t.starts + t.minutes * 60_000 - t.now) : t.status === 'scheduled' ? Math.max(0, t.starts - t.now) : 0;
    const mm = Math.floor(left / 60_000); const ss = Math.floor((left % 60_000) / 1000);
    body.append(el('p', 'muted', `${MODE_INFO[t.mode].name} · ${t.minutes} minutes · ${t.turn_seconds}s per move${t.status !== 'finished' ? ` · ${t.status === 'running' ? 'ends' : 'starts'} in ${mm}:${String(ss).padStart(2, '0')}` : ''}`));
    const badges = el('div', 'tbadges');
    if (t.supporters_only) badges.append(el('span', 'tag supporter big', '⭐ Supporters-only tournament'));
    if (t.sponsor) badges.append(el('span', 'tag sponsor big', `🤝 Sponsored by ${t.sponsor}`));
    if (t.prize) badges.append(el('span', 'tag prize big', `🎁 Prize: ${t.prize}`));
    if (badges.children.length) body.append(badges);

    const actions = el('div', 'row');
    if (t.status !== 'finished') {
      if (!me) { const b = el('button', 'primary', 'Sign up to join'); b.onclick = () => ctx.openAuth('signup'); actions.append(b); }
      else if (t.joined) {
        const b = el('button', 'ghost', 'Withdraw / pause'); b.onclick = async () => { await api(`/api/tournaments/${id}/withdraw`, {}); refresh(); };
        actions.append(el('span', 'ok-tag', t.status === 'running' ? '✓ You are in — stay on this page to be paired' : '✓ You are registered'), b);
      } else if (!t.canJoin) {
        const b = el('button', 'primary', '⭐ Become a supporter to join'); b.onclick = () => ctx.navigate('/support');
        actions.append(b);
      } else {
        const b = el('button', 'primary', t.status === 'running' ? 'Join now' : 'Join'); b.onclick = async () => { try { await api(`/api/tournaments/${id}/join`, {}); ctx.unlock?.(); refresh(); } catch (e) { toast(e.message); } };
        actions.append(b);
      }
    }
    if (me?.role === 'admin') {
      const del = el('button', 'ghost danger small', 'Delete tournament');
      del.onclick = async () => { if (del.dataset.armed) { await api(`/api/admin/tournaments/${id}/delete`, {}); ctx.navigate('/tournaments'); } else { del.dataset.armed = '1'; del.textContent = 'Click again to delete'; } };
      actions.append(del);
    }
    body.append(actions);

    if (t.status === 'running') {
      const waitingNote = t.standings.filter((s) => s.active).length < 4 ? 'Waiting for at least 4 players…' : 'Players are paired 4 at a time as they become free.';
      body.append(el('p', 'muted small', waitingNote));
    }

    const cols = el('div', 'tcols');
    const st = el('div');
    st.append(el('h3', '', 'Standings'));
    if (!t.standings.length) st.append(el('p', 'muted', 'Nobody has joined yet.'));
    else {
      const tb = el('table', 'list');
      tb.innerHTML = '<tr><th>#</th><th>Player</th><th>Points</th><th>Games</th><th>Wins</th></tr>';
      t.standings.forEach((s, i) => {
        const tr = el('tr', s.active ? '' : 'muted');
        const who = el('td'); who.append(userLink(s.username)); if (!s.active) who.append(el('span', 'tag', 'paused'));
        tr.append(el('td', 'rank', t.status === 'finished' && i < 3 ? ['🥇', '🥈', '🥉'][i] : String(i + 1)), who, el('td', 'strong', String(s.points)), el('td', '', String(s.games)), el('td', '', String(s.wins)));
        tb.append(tr);
      });
      st.append(tb);
    }
    const lv = el('div');
    lv.append(el('h3', '', 'Games in progress'));
    if (!t.live.length) lv.append(el('p', 'muted', 'None right now.'));
    for (const g of t.live) {
      const p = el('p');
      p.append(link(`/g/${g.id}`, `👁 ${g.teams.map((tm) => tm.map((s) => g.players[s]).join(' & ')).join(g.mode === 'partner' ? ' vs ' : ', ')}`));
      lv.append(p);
    }
    cols.append(st, lv);
    body.append(cols);
    if (t.status === 'finished') stop();
  }
  await refresh();
  timer = setInterval(refresh, 3000);
}

// ---------------- admin ----------------
// /admin              overview: who's online, numbers, things waiting for you
// /admin/players      everyone (search, sort) → /admin/players/<id> details, game log, activity, actions
// /admin/activity     activity log
// /admin/moderation   juniors waiting for consent + reported chat
// /admin/sponsors     sponsors
const ACT_LABEL = {
  signup: '🆕 signed up', login: '🔓 logged in', login_failed: '⚠️ failed login', logout: '🚪 logged out',
  reset_requested: '📧 asked for a password reset', password_reset: '🔑 reset password', password_changed: '🔑 changed password',
  email_changed: '📧 changed recovery email', account_deleted: '🗑 account deleted', report: '⚑ was reported',
  game_won: '🏆 won a game', game_lost: '🎲 lost a game', tournament_join: '🏟 joined tournament', tournament_withdraw: '🏟 left tournament',
  admin_timeout: '⏸ put in timeout', admin_untimeout: '▶ timeout ended', admin_ban: '⛔ removed (banned)', admin_unban: '✅ unbanned',
  admin_mute: '🔇 muted', admin_unmute: '🔊 unmuted', admin_approve: '✅ junior approved', admin_resetLink: '🔑 reset link made',
  admin_delete: '🗑 account deleted by admin', admin_supporter: '⭐ supporter changed', admin_admin: '🛡 made admin', admin_unadmin: '🛡 admin removed',
};
const fmtSince = (ts) => (ts ? timeAgo(ts) : '—');
const AGE_TAG = { adult: null, junior: ['JUNIOR', 'age-junior'], pending: ['WAITING FOR PARENT', 'age-pending'], unknown: ['NO BIRTH DATE', 'age-unknown'], guest: ['GUEST', ''] };
function ageTag(g) { const t = AGE_TAG[g]; return t ? el('span', `tag ${t[1]}`, t[0]) : null; }
const playerLink = (id, name) => link(`/admin/players/${id}`, name, 'strong');

export async function admin(sub = '') {
  const wrap = frame('Admin');
  if (ctx.getMe()?.role !== 'admin') { wrap.append(el('p', 'muted', 'Admins only.')); return; }
  const [section, id] = sub.split('/').filter(Boolean);
  const tabs = el('div', 'tabs wide admintabs');
  for (const [key, label] of [['', 'Overview'], ['players', 'Members'], ['activity', 'Activity log'], ['moderation', 'Moderation'], ['sponsors', 'Sponsors']]) {
    const a = link(`/admin${key ? `/${key}` : ''}`, label, `tabbtn${(section || '') === key ? ' on' : ''}`);
    tabs.append(a);
  }
  wrap.append(tabs);
  const body = el('div'); wrap.append(body);
  try {
    if (!section) await adminOverview(body);
    else if (section === 'players' && id) await adminPlayer(body, Number(id));
    else if (section === 'players') await adminPlayers(body);
    else if (section === 'activity') await adminActivity(body);
    else if (section === 'moderation') await adminModeration(body);
    else if (section === 'sponsors') await adminSponsors(body);
  } catch (e) { errorBox(body, e); }
}

async function adminAct(id, action, extra = {}) {
  try { const r = await api(`/api/admin/users/${id}`, { action, ...extra }); toast('Done ✓', 'ok'); return r; } catch (e) { toast(e.message); return null; }
}

async function adminOverview(body) {
  const draw = async () => {
    const o = await api('/api/admin/overview');
    body.replaceChildren();
    const c = o.counts;
    const stats = el('div', 'statgrid');
    const stat = (n, label, href, warn) => { const b = el(href ? 'a' : 'div', `stat${warn && n ? ' warn' : ''}`); if (href) { b.href = href; b.dataset.nav = ''; } b.append(el('div', 'statn', String(n)), el('div', 'muted small', label)); stats.append(b); };
    stat(o.online.length, `online now (${c.guestsOnline} guests)`);
    stat(c.live, 'games being played');
    stat(c.accounts, 'accounts', '/admin/players');
    stat(c.newWeek, 'new this week', '/admin/players');
    stat(c.activeWeek, 'active this week');
    stat(c.gamesToday, `games today (${c.gamesWeek} this week)`);
    stat(c.pending, 'juniors waiting for a parent', '/admin/moderation', true);
    stat(c.reports, 'chat reports to review', '/admin/moderation', true);
    stat(c.timedOut, 'in timeout', '/admin/players');
    stat(c.banned, 'removed (banned)', '/admin/players');
    body.append(stats);

    body.append(el('h3', 'mt', `Online now (${o.online.length})`));
    if (!o.online.length) { body.append(el('p', 'muted', 'Nobody is online.')); return; }
    const t = el('table', 'list');
    t.innerHTML = '<tr><th>Player</th><th>Doing</th><th>Online for</th><th></th></tr>';
    for (const u of o.online) {
      const tr = el('tr');
      const who = el('td');
      who.append(u.accountId ? playerLink(u.accountId, u.name) : el('span', '', u.name));
      const tag = ageTag(u.ageGroup); if (tag) who.append(tag);
      if (u.timedOut) who.append(el('span', 'tag age-pending', 'TIMEOUT'));
      const go = el('td'); if (u.gameId) go.append(link(`/g/${u.gameId}`, '👁 watch'));
      tr.append(who, el('td', '', u.doing), el('td', 'muted', u.since ? timeAgo(u.since).replace(' ago', '') : ''), go);
      t.append(tr);
    }
    body.append(t);
  };
  await draw();
  timer = setInterval(() => draw().catch(() => {}), 5000);
}

async function adminPlayers(body) {
  let data = await api('/api/admin/members');
  const FILTERS = [
    ['all', 'All', () => true], ['online', 'Online now', (m) => m.online],
    ['new', 'New this month', (m) => Date.now() - m.created < 31 * 864e5],
    ['juniors', 'Juniors', (m) => m.ageGroup === 'junior' || m.ageGroup === 'pending'],
    ['pending', 'Waiting for parent', (m) => m.ageGroup === 'pending'],
    ['supporters', '⭐ Supporters', (m) => m.supporter], ['badges', 'With badges', (m) => m.badges.length],
    ['timeout', 'In timeout', (m) => m.timedOut], ['removed', 'Removed', (m) => m.banned],
  ];
  let filter = 'all'; let sortBy = 'new';

  // --- badge manager ---
  const bm = el('details', 'createbox');
  bm.append(el('summary', '', '🏅 Manage badges'));
  const bmBody = el('div');
  bm.append(bmBody);
  function drawBadgeManager() {
    bmBody.replaceChildren();
    const list = el('div', 'badgelist');
    for (const b of data.badges) {
      const chip = badgeChip(b);
      const n = data.members.filter((m) => m.badges.some((x) => x.id === b.id)).length;
      const del = el('button', 'ghost small danger', 'Delete');
      del.onclick = async () => {
        if (!del.dataset.armed) { del.dataset.armed = '1'; del.textContent = `Click again (${n} member${n === 1 ? '' : 's'} have it)`; return; }
        await api(`/api/admin/badges/${b.id}/delete`, {}); await reload();
      };
      const row = el('div', 'badgerow'); row.append(chip, el('span', 'muted small', `${n} member${n === 1 ? '' : 's'}`), del);
      list.append(row);
    }
    const f = el('form', 'grid-form');
    f.innerHTML = `<label>Emoji <input name="emoji" maxlength="8" placeholder="🏅" required></label>
      <label>Badge name <input name="name" maxlength="30" placeholder="e.g. Tournament winner" required></label>
      <label>Colour <input name="color" type="color" value="#6a4bc4"></label>
      <button class="primary">Create badge</button>`;
    f.onsubmit = async (e) => { e.preventDefault(); try { await api('/api/admin/badges', Object.fromEntries(new FormData(f))); await reload(); toast('Badge created ✓', 'ok'); } catch (err) { toast(err.message); } };
    bmBody.append(list, el('p', 'muted small', 'Create badges for your community, then give them to members from the list below. The ⭐ supporter badge is separate and runs out on its own.'), f);
  }

  // --- toolbar ---
  const bar = el('div', 'row membersbar');
  const search = el('input'); search.placeholder = 'Search members…';
  const sort = el('select');
  [['new', 'Newest first'], ['old', 'Oldest first'], ['seen', 'Last seen'], ['name', 'A–Z'], ['games', 'Most games']].forEach(([v, l]) => sort.append(new Option(l, v)));
  const csv = el('a', 'btn small', '⬇ Download CSV'); csv.href = '/api/admin/members.csv';
  bar.append(search, sort, csv);
  const chips = el('div', 'filterchips');
  const count = el('p', 'muted small');
  const table = el('div');
  body.append(bm, bar, chips, count, table);

  async function reload() { data = await api('/api/admin/members'); drawBadgeManager(); draw(); }
  function drawChips() {
    chips.replaceChildren();
    for (const [key, label, fn] of FILTERS) {
      const n = data.members.filter(fn).length;
      const b = el('button', `chip${filter === key ? ' on' : ''}`, `${label} (${n})`);
      b.onclick = () => { filter = key; draw(); };
      chips.append(b);
    }
  }
  function draw() {
    drawChips();
    const fn = FILTERS.find((f) => f[0] === filter)[2];
    const q = search.value.trim().toLowerCase();
    let rows = data.members.filter(fn).filter((m) => !q || m.username.toLowerCase().includes(q));
    const cmp = { new: (a, b) => b.created - a.created, old: (a, b) => a.created - b.created, seen: (a, b) => (b.online - a.online) || ((b.last_seen || 0) - (a.last_seen || 0)),
      name: (a, b) => a.username.localeCompare(b.username), games: (a, b) => b.games - a.games }[sortBy];
    rows = rows.sort(cmp);
    count.textContent = `${rows.length} of ${data.members.length} members`;
    const t = el('table', 'list members');
    t.innerHTML = '<tr><th>Member</th><th>Joined</th><th>Last seen</th><th>Games</th><th>Badges</th><th>Actions</th></tr>';
    for (const m of rows) t.append(memberRow(m));
    table.replaceChildren(rows.length ? t : el('p', 'muted', 'No members match.'));
  }
  function memberRow(m) {
    const tr = el('tr');
    const who = el('td', 'who2');
    who.append(playerLink(m.id, m.username));
    if (m.online) who.append(el('span', 'online-dot', ' ●'));
    if (m.role === 'admin') who.append(el('span', 'tag', 'ADMIN'));
    const tag = ageTag(m.ageGroup); if (tag) who.append(tag);
    if (m.banned) who.append(el('span', 'tag danger', 'REMOVED'));
    if (m.timedOut) who.append(el('span', 'tag age-pending', 'TIMEOUT'));
    const joined = el('td', ''); joined.append(el('div', '', new Date(m.created).toLocaleDateString()), el('div', 'muted small', new Date(m.created).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })));
    const seen = el('td', 'muted', m.online ? 'online now' : m.last_seen ? timeAgo(m.last_seen) : '—');

    // badges: chips with ✕, plus "add" menu
    const bcell = el('td', 'badgecell');
    if (m.supporter) bcell.append(el('span', 'tag supporter', '⭐ Supporter'));
    for (const b of m.badges) {
      const c = badgeChip(b);
      const x = el('button', 'chipx', '✕'); x.title = `Remove ${b.name}`;
      x.onclick = async () => { if (await adminAct(m.id, 'badge', { badgeId: b.id, on: false })) { m.badges = m.badges.filter((y) => y.id !== b.id); draw(); } };
      c.append(x); bcell.append(c);
    }
    const missing = data.badges.filter((b) => !m.badges.some((x) => x.id === b.id));
    if (missing.length) {
      const add = el('select', 'addbadge');
      add.append(new Option('+ badge', ''));
      missing.forEach((b) => add.append(new Option(`${b.emoji} ${b.name}`, b.id)));
      add.onchange = async () => {
        const bd = data.badges.find((b) => b.id === Number(add.value)); if (!bd) return;
        if (await adminAct(m.id, 'badge', { badgeId: bd.id, on: true })) { m.badges = [...m.badges, bd].sort((a, b) => a.id - b.id); draw(); }
      };
      bcell.append(add);
    }

    // quick actions
    const acts = el('td', 'btns');
    const self = ctx.getMe()?.id === m.id;
    const mk = (label, fn, cls = 'ghost small', title = '') => { const b = el('button', cls, label); if (title) b.title = title; b.onclick = fn; acts.append(b); return b; };
    const armed = (label, fn, cls) => { const b = mk(label, async () => { if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Sure? Click again'; setTimeout(() => { b.dataset.armed = ''; b.textContent = label; }, 4000); return; } await fn(); }, cls); return b; };
    mk(m.supporter ? '⭐ +1 mo' : '⭐ Give', async () => { if (await adminAct(m.id, 'supporter', { days: 31 })) await reload(); }, 'small supbtn', 'Supporter for one more month');
    if (m.supporter) mk('⭐ ✕', async () => { if (await adminAct(m.id, 'supporter', { days: 0 })) await reload(); }, 'ghost small', 'Remove supporter badge');
    if (m.ageGroup === 'pending') mk('✓ Approve', async () => { if (await adminAct(m.id, 'approve')) await reload(); }, 'primary small', 'Parent agreed');
    if (!self) {
      if (m.timedOut) mk('▶ End timeout', async () => { if (await adminAct(m.id, 'untimeout')) await reload(); });
      else mk('⏸ 1 day', async () => { if (await adminAct(m.id, 'timeout', { minutes: 1440 })) await reload(); }, 'small timeoutbtn', 'Timeout for 1 day (open the member for other lengths and a reason)');
      if (m.banned) mk('✅ Unban', async () => { if (await adminAct(m.id, 'unban')) await reload(); });
      else armed('⛔ Remove', async () => { if (await adminAct(m.id, 'ban')) await reload(); }, 'small dangerbtn');
      if (m.role !== 'admin') armed('🗑', async () => { if (await adminAct(m.id, 'delete')) await reload(); }, 'ghost small danger');
    }
    mk('Open ▸', () => ctx.navigate(`/admin/players/${m.id}`));
    tr.append(who, joined, seen, el('td', '', String(m.games)), bcell, acts);
    return tr;
  }
  let deb; search.oninput = () => { clearTimeout(deb); deb = setTimeout(draw, 150); };
  sort.onchange = () => { sortBy = sort.value; draw(); };
  drawBadgeManager();
  draw();
}

function badgeChip(b) {
  const c = el('span', 'badgechip', `${b.emoji} ${b.name}`);
  c.style.background = b.color || '#3d3a36';
  return c;
}

function activityTable(rows, showWho = true) {
  const t = el('table', 'list activity');
  t.innerHTML = `<tr><th>When</th>${showWho ? '<th>Player</th>' : ''}<th>What</th><th>Details</th><th>By</th></tr>`;
  for (const a of rows) {
    const tr = el('tr', a.type.startsWith('admin_') ? 'adminrow' : a.type === 'login_failed' ? 'warnrow' : '');
    const when = el('td', 'muted'); when.textContent = timeAgo(a.ts); when.title = new Date(a.ts).toLocaleString();
    const cells = [when];
    if (showWho) { const w = el('td'); if (a.user_id && a.username) w.append(playerLink(a.user_id, a.username)); else w.append(el('span', 'muted', '—')); cells.push(w); }
    const detail = el('td', 'muted');
    const gm = String(a.detail || '').match(/game (\w{6,10})/);
    detail.append(a.detail || '');
    if (gm) { detail.append(' '); detail.append(link(`/g/${gm[1]}`, '▸ replay')); }
    cells.push(el('td', '', ACT_LABEL[a.type] || a.type), detail, el('td', 'muted', a.actor && a.actor_id !== a.user_id ? a.actor : ''));
    tr.append(...cells);
    t.append(tr);
  }
  return rows.length ? t : el('p', 'muted', 'Nothing logged yet.');
}

async function adminActivity(body) {
  const bar = el('div', 'row');
  const who = el('input'); who.placeholder = 'Filter by player…';
  const type = el('select');
  [['', 'Everything'], ['login', 'Logins & failed logins'], ['signup', 'Sign-ups'], ['admin_', 'Admin actions'], ['game_', 'Games'], ['report', 'Reports'], ['reset', 'Password resets'], ['tournament_', 'Tournaments']]
    .forEach(([v, l]) => type.append(new Option(l, v)));
  bar.append(who, type);
  const res = el('div');
  body.append(bar, el('p', 'muted small', 'Kept for 180 days. Newest first.'), res);
  async function load() { res.replaceChildren(activityTable(await api(`/api/admin/activity?type=${encodeURIComponent(type.value)}&user=${encodeURIComponent(who.value)}`))); }
  let deb; who.oninput = () => { clearTimeout(deb); deb = setTimeout(load, 250); };
  type.onchange = load;
  await load();
}

async function adminPlayer(body, id) {
  const d = await api(`/api/admin/users/${id}`);
  const u = d.user;
  const reload = () => adminPlayer(body, id);
  body.replaceChildren();
  body.append(link('/admin/players', '← All members', 'small'));
  const head = el('div', 'phead');
  head.append(avatarEl(u.avatar, 'xl'));
  const info = el('div');
  const h = el('h2', ''); h.append(link(`/@/${u.username}`, u.username));
  if (u.online) h.append(el('span', 'online-dot', ' ● online'));
  if (u.role === 'admin') h.append(el('span', 'tag', 'ADMIN'));
  const tag = ageTag(u.ageGroup); if (tag) h.append(tag);
  if (u.banned) h.append(el('span', 'tag danger', 'REMOVED'));
  if (u.timeoutUntil) h.append(el('span', 'tag age-pending', 'TIMEOUT'));
  if (u.muted) h.append(el('span', 'tag', 'MUTED'));
  if (u.supporterUntil) h.append(el('span', 'tag supporter', '⭐ SUPPORTER'));
  info.append(h);
  const facts = el('div', 'facts');
  const fact = (k, v) => { facts.append(el('span', 'muted', k), el('span', '', v)); };
  fact('Joined', new Date(u.created).toLocaleString());
  fact('Last login', u.lastLogin ? new Date(u.lastLogin).toLocaleString() : '—');
  fact('Last seen', u.online ? 'online now' : u.lastSeen ? `${new Date(u.lastSeen).toLocaleString()} (${timeAgo(u.lastSeen)})` : '—');
  fact('Age', u.age != null ? `${u.age}${u.ageGroup === 'pending' ? ' — waiting for parent consent' : u.ageGroup === 'junior' ? ` — junior (approved ${u.approvedAt ? new Date(u.approvedAt).toLocaleDateString() : ''})` : ''}` : 'not given yet');
  fact(u.ageGroup === 'adult' ? 'Recovery email' : 'Parent email', u.email || '—');
  if (u.currentGame) { const s = el('span'); s.append(link(`/g/${u.currentGame.id}`, `${u.currentGame.status} — watch ▸`)); facts.append(el('span', 'muted', 'Right now'), s); }
  if (u.timeoutUntil) fact('Timeout until', `${new Date(u.timeoutUntil).toLocaleString()}${u.timeoutReason ? ` — ${u.timeoutReason}` : ''}`);
  if (u.banned) fact('Removed because', u.banReason || '—');
  if (u.supporterUntil) fact('Supporter until', new Date(u.supporterUntil).toLocaleDateString());
  const rt = Object.entries(d.ratings).map(([m, r]) => `${MODE_INFO[m].name} ${r.rating}${r.games ? ` (${r.games} rated, ${pct(r.wins, r.games)} won)` : ' (no rated games)'}`).join(' · ');
  fact('Ratings', rt);
  info.append(facts);
  head.append(info);
  body.append(head);
  // badges
  const { badges: allBadges } = await api('/api/admin/members');
  const bbox = el('div', 'actionbox');
  bbox.append(el('h3', '', 'Badges'));
  const brow = el('div', 'row');
  for (const bd of allBadges) {
    const has = u.badges.some((x) => x.id === bd.id);
    const b = el('button', `badgetoggle${has ? ' on' : ''}`, `${has ? '✓ ' : ''}${bd.emoji} ${bd.name}`);
    if (has) b.style.background = bd.color;
    b.title = has ? 'Click to remove' : 'Click to give';
    b.onclick = async () => { if (await adminAct(id, 'badge', { badgeId: bd.id, on: !has })) reload(); };
    brow.append(b);
  }
  bbox.append(brow, el('p', 'muted small', 'Click a badge to give it or take it away. Create new badges on the Members tab.'));
  body.append(bbox);

  // ---- actions ----
  const self = ctx.getMe()?.id === u.id;
  const acts = el('div', 'actionbox');
  acts.append(el('h3', '', 'Actions'));
  const reason = el('input'); reason.placeholder = 'Reason (shown to the player for timeouts and removals)'; reason.maxLength = 140;
  const row1 = el('div', 'row');
  const btn = (label, fn, cls = 'ghost small') => { const b = el('button', cls, label); b.onclick = fn; return b; };
  const confirmBtn = (label, fn, cls) => { const b = btn(label, async () => { if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = `Click again: ${label}`; setTimeout(() => { b.dataset.armed = ''; b.textContent = label; }, 4000); return; } await fn(); }, cls); return b; };
  if (!self) {
    row1.append(el('span', 'muted small', '⏸ Timeout:'));
    for (const [label, mins] of [['15 min', 15], ['1 hour', 60], ['1 day', 1440], ['7 days', 10080]]) {
      row1.append(btn(label, async () => { if (await adminAct(id, 'timeout', { minutes: mins, reason: reason.value })) reload(); }, 'small timeoutbtn'));
    }
    if (u.timeoutUntil) row1.append(btn('▶ End timeout now', async () => { if (await adminAct(id, 'untimeout')) reload(); }));
  }
  const row2 = el('div', 'row');
  row2.append(btn(u.muted ? '🔊 Unmute' : '🔇 Mute chat', async () => { if (await adminAct(id, u.muted ? 'unmute' : 'mute', { reason: reason.value })) reload(); }));
  if (u.ageGroup === 'pending') row2.append(btn('✓ Parent agreed — approve', async () => { if (await adminAct(id, 'approve')) reload(); }, 'primary small'));
  row2.append(btn('🔑 Make reset link', async () => {
    const r = await adminAct(id, 'resetLink'); if (!r) return;
    const box = el('div', 'resetbox'); const inp = el('input'); inp.value = r.link; inp.readOnly = true;
    const cp = btn('Copy', async () => { try { await navigator.clipboard.writeText(r.link); } catch { inp.select(); document.execCommand('copy'); } toast('Copied — send it to the player (one use, 24 h)', 'ok'); }, 'small');
    box.append(inp, cp); acts.querySelector('.resetbox')?.remove(); acts.append(box);
  }));
  row2.append(btn('⭐ +1 month', async () => { if (await adminAct(id, 'supporter', { days: 31 })) reload(); }, 'small supbtn'));
  row2.append(btn('⭐ +1 year', async () => { if (await adminAct(id, 'supporter', { days: 365 })) reload(); }, 'small supbtn'));
  if (u.supporterUntil) row2.append(btn('Remove ⭐', async () => { if (await adminAct(id, 'supporter', { days: 0 })) reload(); }));
  if (!self) row2.append(btn(u.role === 'admin' ? 'Remove admin' : 'Make admin', async () => { if (await adminAct(id, u.role === 'admin' ? 'unadmin' : 'admin')) reload(); }));
  const row3 = el('div', 'row');
  if (!self) {
    if (u.banned) row3.append(btn('✅ Let back on the platform (unban)', async () => { if (await adminAct(id, 'unban')) reload(); }));
    else row3.append(confirmBtn('⛔ Remove from platform (ban)', async () => { if (await adminAct(id, 'ban', { reason: reason.value })) reload(); }, 'small dangerbtn'));
    if (u.role !== 'admin') row3.append(confirmBtn('🗑 Delete account', async () => { if (await adminAct(id, 'delete', { reason: reason.value })) ctx.navigate('/admin/players'); }, 'small dangerbtn'));
  }
  acts.append(reason, row1, row2, row3,
    el('p', 'muted small', 'Timeout: can log in and watch, but not play, chat or join tournaments until it ends (if they are mid-game, a bot takes their seat). Ban: signed out and blocked from logging in; you can undo it. Delete: removes the account for good.'));
  body.append(acts);

  // ---- game log ----
  body.append(el('h3', 'mt', `Game log (${d.games.length}${d.games.length === 60 ? '+' : ''})`));
  if (!d.games.length) body.append(el('p', 'muted', 'No saved games yet.'));
  else {
    const t = el('table', 'list');
    t.innerHTML = '<tr><th>When</th><th>Game</th><th>Players</th><th>Score</th><th>Result</th><th>Rating</th><th></th></tr>';
    for (const g of d.games) {
      const tr = el('tr');
      const go = el('td'); go.append(link(`/g/${g.id}`, 'Replay ▸'));
      tr.append(el('td', 'muted', new Date(g.finished).toLocaleString()), el('td', '', `${MODE_INFO[g.mode].name}${g.rated ? ' · rated' : ''}${g.tournament ? ' · 🏆' : ''}`),
        el('td', 'small', g.teams.map((tm) => tm.map((s) => g.players[s]).join(' & ')).join(g.mode === 'partner' ? ' vs ' : ', ')),
        el('td', '', `${g.scores.join('–')} (${g.hands} hands)`), el('td', g.won ? 'win' : 'loss', g.won ? 'Won' : 'Lost'),
        el('td', g.diff == null ? 'muted' : g.diff >= 0 ? 'win' : 'loss', g.diff == null ? '—' : `${g.diff >= 0 ? '+' : ''}${g.diff}`), go);
      t.append(tr);
    }
    body.append(t);
  }

  // ---- reports & activity ----
  if (d.reports.length) {
    body.append(el('h3', 'mt', `Reports about this player (${d.reports.length})`));
    const t = el('table', 'list');
    for (const r of d.reports) {
      const tr = el('tr'); const msg = el('td'); msg.append(el('q', '', r.message), ' ', link(`/g/${r.game_id}`, 'game'));
      tr.append(el('td', 'muted', timeAgo(r.created)), msg, el('td', 'muted', `by ${r.reporter || '?'}`), el('td', 'muted', r.resolved ? 'dismissed' : 'open'));
      t.append(tr);
    }
    body.append(t);
  }
  body.append(el('h3', 'mt', 'Activity'));
  body.append(activityTable(d.activity.map((a) => ({ ...a, username: u.username })), false));
}

async function adminModeration(body) {
  body.append(el('h3', '', 'Junior accounts waiting for a parent’s OK'));
  const pend = await api('/api/admin/pending');
  if (!pend.length) body.append(el('p', 'muted', 'None waiting.'));
  else {
    body.append(el('p', 'muted small', 'Approve only after a parent or guardian has agreed — for example a signed consent slip collected by the school or club, or a message from the parent.'));
    const t = el('table', 'list');
    t.innerHTML = '<tr><th>Player</th><th>Age</th><th>Signed up</th><th>Parent email</th><th></th></tr>';
    for (const p of pend) {
      const tr = el('tr'); const btns = el('td', 'btns');
      const ok = el('button', 'primary small', '✓ Parent agreed — approve'); ok.onclick = async () => { if (await adminAct(p.id, 'approve')) admin('moderation'); };
      btns.append(ok);
      const who = el('td'); who.append(playerLink(p.id, p.username));
      tr.append(who, el('td', '', String(p.age)), el('td', 'muted', timeAgo(p.created)), el('td', 'muted', p.hasEmail ? 'yes' : '—'), btns);
      t.append(tr);
    }
    body.append(t);
  }
  body.append(el('h3', 'mt', 'Reported chat messages'));
  const reports = await api('/api/admin/reports');
  if (!reports.length) { body.append(el('p', 'muted', 'No open reports. 🎉')); return; }
  const t = el('table', 'list');
  t.innerHTML = '<tr><th>When</th><th>Player</th><th>Message</th><th>Reported by</th><th></th></tr>';
  for (const r of reports) {
    const tr = el('tr');
    const who = el('td'); who.append(playerLink(r.reported_id, r.reported || '?')); if (r.muted) who.append(el('span', 'tag', 'muted'));
    const btns = el('td', 'btns');
    const mk = (label, fn, cls = 'ghost small') => { const b = el('button', cls, label); b.onclick = fn; btns.append(b); };
    mk(r.muted ? 'Unmute' : 'Mute', async () => { if (await adminAct(r.reported_id, r.muted ? 'unmute' : 'mute')) admin('moderation'); });
    mk('⏸ 1-day timeout', async () => { if (await adminAct(r.reported_id, 'timeout', { minutes: 1440, reason: 'chat report' })) admin('moderation'); });
    mk('Open player', () => ctx.navigate(`/admin/players/${r.reported_id}`));
    mk('Dismiss', async () => { await api(`/api/admin/reports/${r.id}/resolve`, {}); admin('moderation'); });
    const g = el('td'); g.append(el('q', '', r.message), ' ', link(`/g/${r.game_id}`, 'game'));
    tr.append(el('td', 'muted', timeAgo(r.created)), who, g, el('td', '', r.reporter || '?'), btns);
    t.append(tr);
  }
  body.append(t);
}

async function adminSponsors(body) {
  body.append(el('p', 'muted small', 'Shown on the Support page. Add the people or businesses who sponsor prizes or the site.'));
  const sf = el('form', 'grid-form');
  sf.innerHTML = `<label>Name <input name="name" maxlength="80" required></label>
    <label>Website (optional) <input name="url" maxlength="200" placeholder="example.com"></label>
    <label>Note (optional) <input name="note" maxlength="200" placeholder="e.g. Prize sponsor, Friday Arena"></label>
    <button class="primary">Add sponsor</button>`;
  const slist = el('div');
  sf.onsubmit = async (e) => { e.preventDefault(); try { await api('/api/admin/sponsors', Object.fromEntries(new FormData(sf))); sf.reset(); loadSponsors(); } catch (err) { toast(err.message); } };
  body.append(sf, slist);
  async function loadSponsors() {
    const { sponsors } = await api('/api/support');
    if (!sponsors.length) { slist.replaceChildren(el('p', 'muted', 'No sponsors yet.')); return; }
    const t = el('table', 'list');
    for (const sp of sponsors) {
      const tr = el('tr');
      const del = el('button', 'ghost small danger', 'Remove');
      del.onclick = async () => { await api(`/api/admin/sponsors/${sp.id}/delete`, {}); loadSponsors(); };
      const td = el('td'); td.append(del);
      tr.append(el('td', 'strong', sp.name), el('td', 'muted', sp.url || ''), el('td', 'muted', sp.note || ''), td);
      t.append(tr);
    }
    slist.replaceChildren(t);
  }
  await loadSponsors();
}

// ---------------- watch: live games and tournaments ----------------
export async function watch() {
  const wrap = frame('📺 Watch');
  const body = el('div'); wrap.append(body);
  async function draw() {
    const d = await api('/api/live');
    body.replaceChildren();
    // tournaments first
    if (d.tournaments.length) {
      body.append(el('h3', '', '🏆 Tournaments'));
      const grid = el('div', 'tgrid');
      for (const t of d.tournaments) {
        const c = el('a', `tcard${t.status === 'running' ? ' live' : ''}`); c.href = `/tournament/${t.id}`; c.dataset.nav = '';
        const head = el('div', 'tchead'); head.append(el('b', '', t.name));
        head.append(t.status === 'running' ? el('span', 'live-tag', 'LIVE') : el('span', 'muted small', `starts ${fmtDate(t.starts)}`));
        c.append(head, el('div', 'muted small', `${MODE_INFO[t.mode].name} · ${t.minutes} min · ${t.players} player${t.players === 1 ? '' : 's'}${t.supporters_only ? ' · ⭐ supporters' : ''}${t.prize ? ` · 🎁 ${t.prize}` : ''}`));
        if (t.status === 'running') {
          const left = Math.max(0, t.starts + t.minutes * 60_000 - d.now);
          c.append(el('div', 'small', `⏱ ${Math.floor(left / 60_000)}:${String(Math.floor((left % 60_000) / 1000)).padStart(2, '0')} left`));
          if (t.top.length) c.append(el('div', 'small', t.top.map((p, i) => `${['🥇', '🥈', '🥉'][i]} ${p.username} ${p.points}`).join('   ')));
        }
        grid.append(c);
      }
      body.append(grid);
    }
    body.append(el('h3', 'mt', `🎲 Live games (${d.games.length})`));
    if (!d.games.length) { body.append(el('p', 'muted', 'No public games right now. Start one from the lobby!')); return; }
    const grid = el('div', 'livegrid');
    for (const g of d.games) grid.append(liveCard(g));
    body.append(grid);
  }
  function liveCard(g) {
    const c = el('a', 'livecard'); c.href = `/g/${g.id}`; c.dataset.nav = '';
    const head = el('div', 'lchead');
    head.append(el('span', 'mode-tag', MODE_INFO[g.mode].name));
    if (g.rated) head.append(el('span', 'rated-tag', 'rated'));
    if (g.tournamentId) head.append(el('span', 'small', '🏆'));
    const handNo = g.handNo + (g.phase === 'shuffle' || g.phase === 'draw' ? 1 : 0);
    head.append(el('span', 'muted small', `hand ${handNo} · to ${g.target}${g.watchers ? ` · 👁 ${g.watchers}` : ''}`));
    const table = el('div', 'minitable');
    const pos = ['bottom', 'right', 'top', 'left'];
    const teamOf = (s) => g.teams.findIndex((t) => t.includes(s));
    g.players.forEach((p, s) => {
      const box = el('div', `mseat ${pos[s]}${g.turn === s ? ' turn' : ''}${g.mode === 'partner' ? ` team-${teamOf(s)}` : ''}`);
      box.append(avatarEl(p.avatar, 'sm'));
      const nm = el('span', 'mname', p.name);
      for (const b of p.badges || []) nm.append(b.emoji);
      box.append(nm, el('span', 'mscore', String(g.scores[teamOf(s)])));
      table.append(box);
    });
    const center = el('div', 'mcenter');
    if (g.phase === 'shuffle' || g.phase === 'draw') center.append(el('span', 'muted small', g.phase === 'shuffle' ? '🔀 shuffling…' : '🫳 drawing tiles…'));
    else if (!g.line.length) center.append(el('span', 'muted small', 'waiting for the pose…'));
    else { const line = el('div', 'line mline'); g.line.forEach((x) => line.append(tileEl(x.tile, x.double))); center.append(line); }
    table.append(center);
    c.append(head, table, el('div', 'watchbtn', 'Watch ▸'));
    return c;
  }
  await draw();
  timer = setInterval(() => draw().catch(() => {}), 3000);
}

// ---------------- friends ----------------
export async function friends() {
  const wrap = frame('Friends');
  const me = ctx.getMe();
  if (!me) {
    wrap.append(el('p', 'muted', 'Sign up or log in to add friends and invite them to games.'));
    const b = el('button', 'primary', 'Sign up'); b.onclick = () => ctx.openAuth('signup'); wrap.append(b);
    return;
  }
  if (!['adult', 'junior'].includes(me.ageGroup)) {
    wrap.append(el('p', 'pendingnote', me.ageGroup === 'pending' ? 'Friends switch on once a parent has OK’d your account.' : 'Please add your birth month and year first.'));
    return;
  }
  const act = async (what, username) => { try { await api(`/api/friends/${what}`, { username }); ctx.refreshFriendCount?.(); friends(); } catch (e) { toast(e.message); } };

  // search
  const sbox = el('div', 'friendsearch');
  const inp = el('input'); inp.placeholder = '🔍 Search players by username…';
  const results = el('div');
  sbox.append(inp, results);
  wrap.append(sbox);
  let deb;
  inp.oninput = () => {
    clearTimeout(deb);
    deb = setTimeout(async () => {
      if (inp.value.trim().length < 2) { results.replaceChildren(); return; }
      const list = await api(`/api/players/search?q=${encodeURIComponent(inp.value.trim())}`);
      results.replaceChildren();
      if (!list.length) { results.append(el('p', 'muted small', 'Nobody found.')); return; }
      for (const p of list) {
        const row = el('div', 'friendrow');
        row.append(avatarEl(p.avatar, 'sm'), userLink(p.username));
        if (p.supporter) row.append(el('span', 'star', '⭐'));
        for (const b of p.badges || []) { const sp = el('span', 'star', b.emoji); sp.title = b.name; row.append(sp); }
        row.append(el('span', 'muted small', `${p.rating}${p.online ? ' · ● online' : ''}`));
        const label = { friends: '✓ Friends', sent: 'Request sent', received: 'Accept request' }[p.friend] || '+ Add friend';
        const b = el('button', p.friend ? 'ghost small' : 'primary small', label);
        b.disabled = p.friend === 'friends' || p.friend === 'sent';
        b.onclick = () => act(p.friend === 'received' ? 'accept' : 'request', p.username);
        row.append(b);
        results.append(row);
      }
    }, 250);
  };
  if (me.ageGroup === 'junior') wrap.append(el('p', 'muted small', 'Junior accounts can add other junior players as friends.'));

  let f;
  try { f = await api('/api/friends'); } catch (e) { errorBox(wrap, e); return; }
  if (f.incoming.length) {
    wrap.append(el('h3', 'mt', `👋 Friend requests (${f.incoming.length})`));
    for (const p of f.incoming) {
      const row = el('div', 'friendrow');
      row.append(avatarEl(p.avatar, 'sm'), userLink(p.username));
      const y = el('button', 'primary small', 'Accept'); y.onclick = () => act('accept', p.username);
      const n = el('button', 'ghost small', 'Decline'); n.onclick = () => act('decline', p.username);
      row.append(y, n);
      wrap.append(row);
    }
  }
  wrap.append(el('h3', 'mt', `Your friends (${f.friends.length})`));
  if (!f.friends.length) wrap.append(el('p', 'muted', 'No friends yet — search above to add some.'));
  for (const p of f.friends) {
    const row = el('div', `friendrow${p.online ? ' on' : ''}`);
    row.append(avatarEl(p.avatar, 'sm'), userLink(p.username));
    for (const b of p.badges || []) { const sp = el('span', 'star', b.emoji); sp.title = b.name; row.append(sp); }
    row.append(el('span', p.online ? 'online-dot small' : 'muted small', p.online ? `● ${p.doing}` : 'offline'));
    if (p.online && !p.status) {
      for (const mode of ['cutthroat', 'partner']) {
        const b = el('button', 'primary small', `Invite · ${MODE_INFO[mode].name}`);
        b.onclick = () => { ctx.send({ type: 'invite', username: p.username, mode }); b.disabled = true; b.textContent = 'Invited ✓'; };
        row.append(b);
      }
    }
    if (p.gameId && p.status === 'playing') row.append(link(`/g/${p.gameId}`, '👁 Watch'));
    const rm = el('button', 'ghost small', 'Remove');
    rm.onclick = () => { if (rm.dataset.armed) act('remove', p.username); else { rm.dataset.armed = '1'; rm.textContent = 'Click again'; } };
    row.append(rm);
    wrap.append(row);
  }
  if (f.outgoing.length) {
    wrap.append(el('h3', 'mt', 'Requests you sent'));
    for (const p of f.outgoing) {
      const row = el('div', 'friendrow');
      row.append(avatarEl(p.avatar, 'sm'), userLink(p.username), el('span', 'muted small', 'waiting…'));
      const c = el('button', 'ghost small', 'Cancel'); c.onclick = () => act('remove', p.username);
      row.append(c);
      wrap.append(row);
    }
  }
  wrap.append(el('p', 'muted small mt', 'Inviting a friend opens a private table for you (or uses the table you’re at). They get a pop-up to join.'));
  timer = setInterval(async () => {
    // keep online status fresh without disturbing the search box
    try { const g = await api('/api/friends'); if (JSON.stringify(g) !== JSON.stringify(f)) friends(); } catch { /* ignore */ }
  }, 10_000);
}

// ---------------- support ----------------
export async function support() {
  const wrap = frame();
  let d;
  try { d = await api('/api/support'); } catch (e) { errorBox(wrap, e); return; }
  const me = ctx.getMe();
  const hero = el('div', 'supporthero');
  hero.append(el('h2', '', '⭐ Keep the tables slamming'),
    el('p', '', 'This site is run for our community. Supporters and sponsors pay for the server and the prizes — and supporters get perks.'));
  if (me?.supporter) hero.append(el('p', 'ok-tag', `Thank you! You are a supporter until ${new Date(me.supporterUntil).toLocaleDateString()}.`));
  wrap.append(hero);

  const perks = el('ul', 'perks');
  ['⭐ Supporter badge next to your name at every table', '🏆 Entry to supporter-only tournaments while your support lasts', '💬 Our thanks on the supporters wall below'].forEach((t) => perks.append(el('li', '', t)));
  wrap.append(el('h3', '', 'Supporter perks'), perks);

  if (me && me.ageGroup !== 'adult') {
    wrap.append(el('p', 'pendingnote', 'Junior accounts can’t make payments. If you’d like to support us, ask a parent — they can mention your username so your ⭐ gets switched on.'));
  }
  const cards = el('div', 'paycards');
  const card = (title, text, href, label, cls) => {
    const c = el('div', `paycard ${cls}`);
    c.append(el('h3', '', title), el('p', 'muted', text));
    if (href && me && me.ageGroup !== 'adult') { c.append(el('p', 'muted small', 'For parents and adult players.')); }
    else if (href) { const a = el('a', 'btn primary big', label); a.href = href; a.target = '_blank'; a.rel = 'noopener'; c.append(a); }
    else c.append(el('p', 'muted small', 'Coming soon.'));
    return c;
  };
  cards.append(
    card('Patreon — monthly', 'Become a monthly supporter. Your ⭐ stays on as long as your membership is active.', d.patreon, 'Join on Patreon', 'patreon'),
    card('PayPal — one-off', 'Give once — any amount. Use it for a month of supporter perks, or simply to help with costs.', d.paypal, 'Give with PayPal', 'paypal'),
  );
  wrap.append(cards);
  const how = el('div', 'howto');
  how.append(el('h3', '', 'How your ⭐ gets switched on'));
  const ol = el('ol');
  [me ? `Include your username “${me.username}” in the Patreon or PayPal note.` : 'Create an account here first, then include your username in the Patreon or PayPal note.',
    'An admin switches on your supporter perks, usually within a day.',
    'Sponsoring a tournament prize or the site as a business? Mention it in the note and you will be listed below.'].forEach((t) => ol.append(el('li', '', t)));
  how.append(ol);
  wrap.append(how);

  wrap.append(el('h3', 'mt', '🤝 Our sponsors'));
  if (!d.sponsors.length) wrap.append(el('p', 'muted', 'Be our first sponsor!'));
  else {
    const g = el('div', 'sponsors');
    for (const sp of d.sponsors) {
      const c = el('div', 'sponsor');
      const nm = sp.url ? Object.assign(el('a', 'strong', sp.name), { href: sp.url, target: '_blank', rel: 'noopener' }) : el('span', 'strong', sp.name);
      c.append(nm); if (sp.note) c.append(el('div', 'muted small', sp.note));
      g.append(c);
    }
    wrap.append(g);
  }
  wrap.append(el('h3', 'mt', '⭐ Supporters wall'));
  if (!d.supporters.length) wrap.append(el('p', 'muted', 'No supporters yet — you could be the first.'));
  else {
    const g = el('div', 'wall');
    for (const s of d.supporters) { const c = el('span', 'wallchip'); c.append(avatarEl(s.avatar, 'sm'), userLink(s.username)); g.append(c); }
    wrap.append(g);
  }
  wrap.append(el('p', 'muted small mt', 'Supporter-only tournaments are played for trophies and bragging rights, not money. Prizes are only offered in free tournaments, paid for by sponsors.'));
}
