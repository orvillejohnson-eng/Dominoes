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
export async function admin() {
  const wrap = frame('Admin');
  if (ctx.getMe()?.role !== 'admin') { wrap.append(el('p', 'muted', 'Admins only.')); return; }
  const act = async (id, action) => { try { await api(`/api/admin/users/${id}`, { action }); toast(`Done: ${action}`, 'ok'); admin(); } catch (e) { toast(e.message); } };

  wrap.append(el('h3', '', 'Reported chat messages'));
  try {
    const reports = await api('/api/admin/reports');
    if (!reports.length) wrap.append(el('p', 'muted', 'No open reports. 🎉'));
    else {
      const t = el('table', 'list');
      t.innerHTML = '<tr><th>When</th><th>Player</th><th>Message</th><th>Reported by</th><th></th></tr>';
      for (const r of reports) {
        const tr = el('tr');
        const who = el('td'); who.append(userLink(r.reported || '?')); if (r.muted) who.append(el('span', 'tag', 'muted')); if (r.banned) who.append(el('span', 'tag danger', 'banned'));
        const btns = el('td', 'btns');
        const mk = (label, fn, cls = 'ghost small') => { const b = el('button', cls, label); b.onclick = fn; btns.append(b); };
        mk(r.muted ? 'Unmute' : 'Mute', () => act(r.reported_id, r.muted ? 'unmute' : 'mute'));
        mk(r.banned ? 'Unban' : 'Ban', () => act(r.reported_id, r.banned ? 'unban' : 'ban'), 'ghost small danger');
        mk('Dismiss', async () => { await api(`/api/admin/reports/${r.id}/resolve`, {}); admin(); });
        const g = el('td'); g.append(el('q', '', r.message), ' ', link(`/g/${r.game_id}`, 'game'));
        tr.append(el('td', 'muted', timeAgo(r.created)), who, g, el('td', '', r.reporter || '?'), btns);
        t.append(tr);
      }
      wrap.append(t);
    }
  } catch (e) { errorBox(wrap, e); }

  wrap.append(el('h3', 'mt', 'Players'));
  const search = el('input'); search.placeholder = 'Search usernames…';
  const res = el('div');
  wrap.append(search, res);
  async function find() {
    const users = await api(`/api/admin/users?q=${encodeURIComponent(search.value)}`);
    const t = el('table', 'list');
    t.innerHTML = '<tr><th>Player</th><th>Joined</th><th>Status</th><th></th></tr>';
    for (const u of users) {
      const tr = el('tr');
      const who = el('td'); who.append(userLink(u.username)); if (u.role === 'admin') who.append(el('span', 'tag', 'ADMIN'));
      const sup = u.supporter_until > Date.now();
      const status = [sup ? `⭐ supporter until ${new Date(u.supporter_until).toLocaleDateString()}` : '', u.banned ? 'banned' : '', u.muted ? 'muted' : ''].filter(Boolean).join(', ') || 'ok';
      const btns = el('td', 'btns');
      const mk = (label, action, cls = 'ghost small') => { const b = el('button', cls, label); b.onclick = () => act(u.id, action); btns.append(b); };
      mk(u.muted ? 'Unmute' : 'Mute', u.muted ? 'unmute' : 'mute');
      mk(u.banned ? 'Unban' : 'Ban', u.banned ? 'unban' : 'ban', 'ghost small danger');
      mk(u.role === 'admin' ? 'Remove admin' : 'Make admin', u.role === 'admin' ? 'unadmin' : 'admin');
      const supBtn = (label, days, cls = 'ghost small') => { const b = el('button', cls, label); b.onclick = async () => { try { await api(`/api/admin/users/${u.id}`, { action: 'supporter', days }); toast(days ? `⭐ ${u.username}: +${days} days` : `${u.username} is no longer a supporter`, 'ok'); find(); } catch (e) { toast(e.message); } }; btns.append(b); };
      supBtn('⭐ +1 month', 31, 'small supbtn'); supBtn('⭐ +1 year', 365, 'small supbtn');
      if (sup) supBtn('Remove ⭐', 0);
      tr.append(who, el('td', 'muted', new Date(u.created).toLocaleDateString()), el('td', '', status), btns);
      t.append(tr);
    }
    res.replaceChildren(t);
  }
  let deb; search.oninput = () => { clearTimeout(deb); deb = setTimeout(find, 250); };
  find();

  // sponsors
  wrap.append(el('h3', 'mt', 'Sponsors'));
  wrap.append(el('p', 'muted small', 'Shown on the Support page. Add the people or businesses who sponsor prizes or the site.'));
  const sf = el('form', 'grid-form');
  sf.innerHTML = `<label>Name <input name="name" maxlength="80" required></label>
    <label>Website (optional) <input name="url" maxlength="200" placeholder="example.com"></label>
    <label>Note (optional) <input name="note" maxlength="200" placeholder="e.g. Prize sponsor, Friday Arena"></label>
    <button class="primary">Add sponsor</button>`;
  const slist = el('div');
  sf.onsubmit = async (e) => { e.preventDefault(); try { await api('/api/admin/sponsors', Object.fromEntries(new FormData(sf))); sf.reset(); loadSponsors(); } catch (err) { toast(err.message); } };
  wrap.append(sf, slist);
  async function loadSponsors() {
    const { sponsors } = await api('/api/support');
    const t = el('table', 'list');
    if (!sponsors.length) { slist.replaceChildren(el('p', 'muted', 'No sponsors yet.')); return; }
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
  loadSponsors();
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

  const cards = el('div', 'paycards');
  const card = (title, text, href, label, cls) => {
    const c = el('div', `paycard ${cls}`);
    c.append(el('h3', '', title), el('p', 'muted', text));
    if (href) { const a = el('a', 'btn primary big', label); a.href = href; a.target = '_blank'; a.rel = 'noopener'; c.append(a); }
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
