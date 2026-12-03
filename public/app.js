// Browser client: renders whatever the server says. It never decides legality itself —
// it only offers the moves the server listed in view.hand.legal.
import { $, $$, el, store, toast, avatarEl, TABLES, MODE_INFO, tileEl, backEl, parse, keyOf, fmt, api, userLink } from './ui.js';
import * as pages from './pages.js';

let ws;
let reconnectNow = false;
let me = null;          // { id, username, role, avatar } when signed in
let signupNeedsCode = false;
let token = store.get('dom.token', null);   // guest identity
let myName = store.get('dom.name', '');
let myAvatar = store.get('dom.avatar', { emoji: '🙂' });
if (myAvatar?.img) { myAvatar = { emoji: '🙂' }; store.set('dom.avatar', myAvatar); } // guests no longer keep photos
let siteInfo = {};
let myTimeout = null;   // { until, reason } while an admin has put you in a timeout      // from /api/me: mail enabled, contact, min age...
let skin = store.get('dom.skin', 3);
let mode = store.get('dom.mode', 'cutthroat');
let tableTheme = store.get('dom.table', 0);
let seeking = false;
let lastLobby = null;
let state = null;       // last game 'state' message (status playing/finished)
let wait = null;        // last waiting-room 'state' message
let myGameId = null;    // a game you're seated in
let sel = null;         // { tile, sides } — tile picked up / being dragged
let pending = null;     // { tile, side } — waiting for Play / Slam

const EMOJIS = ['🙂', '😎', '🤠', '🥳', '😈', '👑', '🦁', '🐐', '🦜', '🦀', '🐓', '🌺', '🌴', '🥥', '🍍', '🔥', '⚡', '💎', '🎲', '🇯🇲', '🏝️', '🎸', '🥁', '🐊'];
const SKINS = [['#f1c27d', '#d29f5c'], ['#e0ac69', '#bb8546'], ['#c68642', '#9e642b'], ['#8d5524', '#6b3d17'], ['#5c3317', '#3c1f0b']];
const SLAM_SHOUTS = ['BAM!', 'Tek dat!', 'WHAP!', 'Hold dat!', 'BOOM!'];
const SHOUT_BUTTONS = [['bam', '💥 BAM!'], ['tek', 'Tek dat!'], ['pass', '✊ Knock'], ['nice', '👏 Nice'], ['gg', '🤝 GG'], ['lie', '😤 A lie!'], ['hurry', '⏱ Play nuh!'], ['six', '🔥 Six love!']];

// ---------- connection ----------
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    $('#status').textContent = '';
    send({ type: 'hello', token, name: myName, avatar: me ? undefined : myAvatar });
    route(); // re-subscribe to whatever page we're on
  };
  ws.onmessage = (e) => onMessage(JSON.parse(e.data));
  ws.onclose = () => {
    if (!reconnectNow) $('#status').textContent = 'Reconnecting…';
    setTimeout(connect, reconnectNow ? 0 : 1500);
    reconnectNow = false;
  };
}
let expectTableUntil = 0; // you just asked to sit somewhere: take you there when the table appears
const send = (msg) => {
  if (['createTable', 'sit', 'playBots', 'seek', 'inviteReply', 'invite', 'watch'].includes(msg.type)) expectTableUntil = Date.now() + 8000;
  return ws?.readyState === 1 && ws.send(JSON.stringify(msg));
};
const reconnect = () => { reconnectNow = true; ws?.close(); };

function onMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      if (msg.token) { token = msg.token; store.set('dom.token', token); }
      myTimeout = msg.me.timeout;
      if (msg.me.guest) { myName = msg.me.name; store.set('dom.name', myName); $('#name').value = myName; } else { myAvatar = msg.me.avatar; if (me) { me.avatar = msg.me.avatar; renderUserBox(); } }
      renderProfile();
      break;
    case 'lobby': renderLobby(msg); break;
    case 'state': onState(msg); break;
    case 'notLive': if (location.pathname === `/g/${msg.gameId}`) { show('page'); pages.replay(msg.gameId); } break;
    case 'aborted': toast(msg.reason || 'The game was cancelled'); if (location.pathname === `/g/${msg.gameId}`) navigate('/'); break;
    case 'chatHistory': if (msg.gameId === state?.gameId) renderChat(msg.msgs); break;
    case 'chat': if (msg.gameId === state?.gameId) appendChat(msg.msg); break;
    case 'shout': if (msg.gameId === state?.gameId) { bubble(msg.seat, msg.text); clickSound(); } break;
    case 'info': toast(msg.message, 'ok'); break;
    case 'invite': showInvite(msg); break;
    case 'friends':
      if (msg.event === 'request') toast(`👋 ${msg.name} sent you a friend request`, 'ok');
      if (msg.event === 'accepted') toast(`🤝 ${msg.name} is now your friend`, 'ok');
      refreshFriendCount();
      if (location.pathname === '/friends') pages.friends();
      if (wait) renderInviteBox();
      break;
    case 'error': toast(msg.message); break;
  }
}

const seenGameStatus = new Set(); // "gameId:status" — only a new table or a game starting pulls you to the table
function onState(msg) {
  if (msg.you >= 0 && (msg.status === 'playing' || msg.status === 'waiting')) myGameId = msg.gameId;
  else if (msg.gameId === myGameId && msg.status === 'finished') myGameId = null;
  const key = `${msg.gameId}:${msg.status}`;
  const firstSight = !seenGameStatus.has(key);
  seenGameStatus.add(key);
  if (location.pathname !== `/g/${msg.gameId}`) {
    const watchingIt = state?.gameId === msg.gameId || wait?.gameId === msg.gameId;
    const goThere = msg.you >= 0 && firstSight && (msg.status === 'playing' || location.pathname === '/' || Date.now() < expectTableUntil);
    if (!goThere && !watchingIt) { updateReturnPill(); return; } // keep browsing; the pill leads back
    history.pushState(null, '', `/g/${msg.gameId}`);
  }
  updateReturnPill();
  pages.stop();
  if (msg.status === 'waiting') { wait = msg; state = null; show('waiting'); renderWaiting(); return; }
  wait = null;
  const prev = state;
  if (!prev || prev.gameId !== msg.gameId) { $('#chatLog').replaceChildren(); resetResign(); }
  seeking = false;
  if (msg.deal) {                       // shuffle or draw in progress
    sel = null; pending = null;
    state = msg;
    show('table');
    renderDeal(prev?.gameId === msg.gameId ? prev.deal : null);
    return;
  }
  stopWashing();
  const revealing = prev?.gameId === msg.gameId && !!prev.deal;
  const sameHand = !revealing && prev?.gameId === msg.gameId && prev.view.hand && prev.view.hand.no === msg.view.hand?.no;
  const fresh = sameHand ? msg.view.hand.log.slice(prev.view.hand.log.length) : [];
  if (!sameHand) { sel = null; pending = null; }
  state = msg;
  show('table');
  renderTable(fresh, { reveal: revealing });
}

// "Back to your table" button while you browse other pages
function updateReturnPill() {
  let pill = $('#returnPill');
  const away = myGameId && location.pathname !== `/g/${myGameId}`;
  if (!away) { pill?.remove(); return; }
  if (!pill) {
    pill = el('a', 'returnpill', '↩ Back to your table'); pill.id = 'returnPill'; pill.dataset.nav = '';
    document.body.append(pill);
  }
  pill.href = `/g/${myGameId}`;
}
function show(view) {
  for (const v of ['lobby', 'waiting', 'table', 'page']) $(`#${v}`).classList.toggle('hidden', v !== view);
  $$('.mainnav a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === location.pathname
    || (a.getAttribute('href') === '/tournaments' && location.pathname.startsWith('/tournament'))));
}

// ---------- routing ----------
function navigate(path) {
  if (location.pathname !== path) history.pushState(null, '', path);
  route();
}
function route() {
  const p = location.pathname;
  pages.stop();
  closePrompt();
  if (!p.startsWith('/g/')) { state = null; wait = null; send({ type: 'leave' }); }
  updateReturnPill();
  let m;
  if (p === '/' || p === '') { show('lobby'); if (lastLobby) renderLobby(lastLobby); return; }
  if ((m = p.match(/^\/g\/([\w-]+)/))) { send({ type: 'watch', gameId: m[1] }); return; }
  // old-style links: /<gameId>
  const PAGES = ['/admin', '/support', '/leaderboard', '/tournaments', '/privacy', '/watch', '/friends'];
  if ((m = p.match(/^\/([\w]{6,10})$/)) && !PAGES.includes(p)) { history.replaceState(null, '', `/g/${m[1]}`); send({ type: 'watch', gameId: m[1] }); return; }
  show('page');
  if ((m = p.match(/^\/@\/([\w-]+)/))) return pages.profile(m[1]);
  if (p === '/leaderboard') return pages.leaderboard();
  if (p === '/tournaments') return pages.tournaments();
  if ((m = p.match(/^\/tournament\/([\w-]+)/))) return pages.tournament(m[1]);
  if (p === '/admin' || p.startsWith('/admin/')) return pages.admin(p.slice('/admin'.length));
  if (p === '/support') return pages.support();
  if (p === '/watch') return pages.watch();
  if (p === '/friends') return pages.friends();
  if (p === '/privacy') return pages.privacy(siteInfo);
  if (p === '/reset') return pages.resetPassword(new URLSearchParams(location.search).get('token'), async () => { await loadMe(); reconnect(); });
  pages.notFound();
}
window.addEventListener('popstate', route);
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-nav]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  navigate(a.getAttribute('href'));
});

// ---------- accounts ----------
async function loadMe() {
  const r = await api('/api/me').catch(() => ({ user: null }));
  me = r.user; signupNeedsCode = r.signupCode; siteInfo = r;
  if (me) myAvatar = me.avatar;
  renderUserBox(); renderProfile();
  if (me?.needsBirth) openBirth();
  refreshFriendCount();
}

// ---------- friends: request count in the menu, invite pop-ups ----------
async function refreshFriendCount() {
  const c = $('#friendCount');
  $('#navFriends').classList.toggle('hidden', !me);
  if (!me) return c.classList.add('hidden');
  try {
    const f = await api('/api/friends');
    c.textContent = String(f.incoming.length);
    c.classList.toggle('hidden', !f.incoming.length);
  } catch { /* offline */ }
}
function showInvite(inv) {
  const card = el('div', 'invitecard');
  card.append(avatarEl(inv.from.avatar));
  const text = el('div');
  text.append(el('b', '', `${inv.from.name} invites you to play`), el('div', 'muted small', `${MODE_INFO[inv.mode].name} · ${inv.options.turnSeconds ? `${inv.options.turnSeconds}s per move` : 'no clock'} · play to ${inv.options.target}`));
  const yes = el('button', 'primary small', 'Join'); const no = el('button', 'ghost small', 'No thanks');
  const done = () => { card.classList.add('gone'); setTimeout(() => card.remove(), 300); clearTimeout(t); };
  yes.onclick = () => { unlockAudio(); send({ type: 'inviteReply', id: inv.id, accept: true }); done(); };
  no.onclick = () => { send({ type: 'inviteReply', id: inv.id, accept: false }); done(); };
  const row = el('div', 'row'); row.append(yes, no);
  text.append(row);
  card.append(text);
  $('#invites').append(card);
  knockSound();
  const t = setTimeout(done, 85_000);
}
const invited = new Set();
async function renderInviteBox() {
  const box = $('#wInvite');
  if (!wait || !me || wait.you < 0 || wait.players.every(Boolean)) return box.classList.add('hidden');
  box.classList.remove('hidden');
  let f;
  try { f = await api('/api/friends'); } catch { return; }
  box.replaceChildren(el('h3', '', '👋 Invite friends'));
  const on = f.friends.filter((x) => x.online);
  if (!f.friends.length) { box.append(el('p', 'muted small', 'Add friends on the Friends page, then invite them straight to your table.')); return; }
  if (!on.length) { box.append(el('p', 'muted small', 'None of your friends are online right now. You can still share the invite link above.')); return; }
  for (const fr of on) {
    const row = el('div', 'friendrow');
    row.append(avatarEl(fr.avatar, 'sm'), el('span', 'strong', fr.username), el('span', 'muted small', fr.doing));
    const b = el('button', 'primary small', 'Invite');
    b.disabled = !!fr.status;
    const key = `${wait.gameId}:${fr.username}`;
    if (invited.has(key)) { b.disabled = true; b.textContent = 'Invited ✓'; }
    b.onclick = () => { send({ type: 'invite', username: fr.username, mode: wait.mode }); invited.add(key); b.disabled = true; b.textContent = 'Invited ✓'; };
    row.append(b);
    box.append(row);
  }
}
const isAdultAccount = () => me?.ageGroup === 'adult';

// birth month/year pickers (sign-up and the one-time question for older accounts)
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function fillBirthSelects(form) {
  const ms = form.querySelector('[name=birthMonth]'); const ys = form.querySelector('[name=birthYear]');
  if (ms.options.length > 1) return;
  MONTHS.forEach((m, i) => ms.append(new Option(m, i + 1)));
  const y = new Date().getFullYear();
  for (let yr = y - 12; yr >= y - 100; yr--) ys.append(new Option(yr, yr));
  ys.onchange = () => updateEmailLabel(form);
}
function updateEmailLabel(form) {
  const lab = form.querySelector('#emailLabel'); if (!lab) return;
  const yr = Number(form.birthYear.value);
  const minor = yr && new Date().getFullYear() - yr < 19;
  lab.textContent = minor ? 'Parent’s email (optional, for password resets)' : 'Recovery email (optional, for password resets)';
}
function openBirth() {
  const f = $('#birthForm'); fillBirthSelects(f); $('#birthError').textContent = '';
  if (!$('#birthDialog').open) $('#birthDialog').showModal();
}
$('#birthForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/account/birth', { birthYear: f.birthYear.value, birthMonth: f.birthMonth.value });
    $('#birthDialog').close();
    await loadMe(); reconnect();
  } catch (err) { $('#birthError').textContent = err.message; }
};
$('#birthDialog').addEventListener('cancel', (e) => { if (me?.needsBirth) e.preventDefault(); }); // must answer once
$('#forgotLink').onclick = (e) => {
  e.preventDefault();
  $('#authDialog').close();
  $('#forgotMsg').textContent = siteInfo.mail ? '' : 'Email resets aren’t switched on yet. Ask an admin for a reset link.';
  $('#forgotDialog').showModal();
};
$('#forgotForm').onsubmit = async (e) => {
  e.preventDefault();
  try { const r = await api('/api/forgot', { who: e.target.who.value }); $('#forgotMsg').textContent = r.message; }
  catch (err) { $('#forgotMsg').textContent = err.message; }
};
function renderUserBox() {
  const box = $('#userBox'); box.replaceChildren();
  $('#navAdmin').classList.toggle('hidden', me?.role !== 'admin');
  if (me) {
    const a = userLink(me.username); a.classList.add('me-link');
    a.prepend(avatarEl(me.avatar, 'sm'));
    const out = el('button', 'ghost small', 'Log out');
    out.onclick = async () => { await api('/api/logout', {}); me = null; myAvatar = store.get('dom.avatar', { emoji: '🙂' }); renderUserBox(); renderProfile(); reconnect(); };
    box.append(a, out);
  } else {
    const li = el('button', 'ghost small', 'Log in'); li.onclick = () => openAuth('login');
    const su = el('button', 'primary small', 'Sign up'); su.onclick = () => openAuth('signup');
    box.append(li, su);
  }
}
let authMode = 'login';
export function openAuth(m = 'login') {
  authMode = m;
  const f = $('#authForm');
  $('#authTitle').textContent = m === 'login' ? 'Log in' : 'Create your account';
  $('#authSubmit').textContent = m === 'login' ? 'Log in' : 'Sign up';
  $('#authSwitch').textContent = m === 'login' ? 'Need an account? Sign up' : 'Have an account? Log in';
  $('#codeField').classList.toggle('hidden', !(m === 'signup' && signupNeedsCode));
  $('#signupExtra').classList.toggle('hidden', m !== 'signup');
  $('#forgotLine').classList.toggle('hidden', m !== 'login');
  f.birthMonth.required = f.birthYear.required = m === 'signup';
  if (m === 'signup') { fillBirthSelects(f); updateEmailLabel(f); }
  f.password.autocomplete = m === 'login' ? 'current-password' : 'new-password';
  $('#authError').textContent = '';
  $('#authDialog').showModal();
  f.username.focus();
}
$('#authSwitch').onclick = () => openAuth(authMode === 'login' ? 'signup' : 'login');
$('#authCancel').onclick = () => $('#authDialog').close();
$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api(`/api/${authMode}`, { username: f.username.value, password: f.password.value, code: f.code.value, birthYear: f.birthYear.value, birthMonth: f.birthMonth.value, email: f.email.value });
    $('#authDialog').close(); f.reset();
    await loadMe();
    // carry a guest emoji/photo over to a brand-new account
    if (authMode === 'signup' && store.get('dom.avatar', null)?.emoji) { pendingAvatarSync = store.get('dom.avatar'); }
    reconnect();
    toast(authMode === 'signup' ? `Welcome, ${me.username}!` : `Welcome back, ${me.username}`, 'ok');
  } catch (err) { $('#authError').textContent = err.message; }
};
let pendingAvatarSync = null;
setInterval(() => { if (pendingAvatarSync && me && ws?.readyState === 1) { send({ type: 'profile', avatar: pendingAvatarSync }); pendingAvatarSync = null; } }, 500);

// ---------- avatars & profile card ----------
function renderProfile() {
  $('#myAvatar').replaceWith(Object.assign(avatarEl(myAvatar, 'xl'), { id: 'myAvatar' }));
  $('#clearPhoto').classList.toggle('hidden', !myAvatar?.img);
  $$('#emojis button').forEach((b) => b.classList.toggle('on', !myAvatar?.img && b.textContent === myAvatar?.emoji));
  $$('#skins button').forEach((b, i) => b.classList.toggle('on', i === skin));
  document.documentElement.style.setProperty('--skin', SKINS[skin][0]);
  document.documentElement.style.setProperty('--skin-shade', SKINS[skin][1]);
  const th = TABLES[tableTheme] || TABLES[0];
  document.documentElement.style.setProperty('--felt', th.felt);
  document.documentElement.style.setProperty('--felt2', th.felt2);
  document.documentElement.style.setProperty('--wood', th.wood);
  $$('#tables button').forEach((b, i) => b.classList.toggle('on', i === tableTheme));
  $$('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $('#modeBlurb').textContent = MODE_INFO[mode].blurb;
  $('#guestName').classList.toggle('hidden', !!me);
  const photoOk = isAdultAccount();
  $('label[for=photo]').classList.toggle('hidden', !photoOk);
  const note = $('#statusNote'); note.replaceChildren(); note.className = 'small';
  if (myTimeout && myTimeout.until > Date.now()) note.append(el('div', 'pendingnote', `⏸ You're in a timeout until ${new Date(myTimeout.until).toLocaleString()}${myTimeout.reason ? ` — ${myTimeout.reason}` : ''}. You can watch games, but not play or chat until then.`));
  if (me?.ageGroup === 'pending') note.append(el('div', 'pendingnote', '⏳ Your account is waiting for a parent’s OK. Ask your parent or teacher to tell the site admin. Until then you can play casual games.'));
  else if (me && !photoOk) note.append(el('div', 'muted', 'Emoji avatars only on junior accounts.'));
  else if (!me) note.append(el('div', 'muted', 'Guests pick an emoji. Sign up (adults) to use a photo.'));
  const line = $('#accountLine'); line.replaceChildren();
  if (me) { line.append('Signed in as ', userLink(me.username)); }
  else {
    line.className = 'muted small';
    line.append('Playing as a guest. ');
    const b = el('a', '', 'Sign up'); b.href = '#'; b.onclick = (e) => { e.preventDefault(); openAuth('signup'); };
    line.append(b, ' for a rating, chat and tournaments.');
  }
}
function setAvatar(av) {
  if (!me) { myAvatar = av; store.set('dom.avatar', av); }
  send({ type: 'profile', avatar: av });
  if (!me) renderProfile();
}

for (const e of EMOJIS) { const b = el('button', '', e); b.onclick = () => setAvatar({ emoji: e }); $('#emojis').append(b); }
SKINS.forEach(([c], i) => { const b = el('button'); b.style.background = c; b.onclick = () => { skin = i; store.set('dom.skin', i); renderProfile(); }; $('#skins').append(b); });
TABLES.forEach((t, i) => {
  const b = el('button'); b.title = t.name;
  b.style.background = `radial-gradient(${t.felt}, ${t.felt2})`; b.style.borderColor = t.wood;
  b.onclick = () => { tableTheme = i; store.set('dom.table', i); renderProfile(); };
  $('#tables').append(b);
});
$$('#modes button').forEach((b) => {
  b.onclick = () => {
    mode = b.dataset.mode; store.set('dom.mode', mode);
    if (seeking) send({ type: 'seek', mode }); // move your seek to the other queue
    renderProfile(); if (lastLobby) renderLobby(lastLobby);
  };
});
$('#clearPhoto').onclick = () => setAvatar({ emoji: '🙂' });
$('#photo').onchange = async (e) => {
  const file = e.target.files[0]; if (!file) return;
  try {
    // Center-crop and shrink to 128px so it's tiny on the wire.
    const bmp = await createImageBitmap(file);
    const s = Math.min(bmp.width, bmp.height);
    const c = document.createElement('canvas'); c.width = c.height = 128;
    c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, 128, 128);
    setAvatar({ img: c.toDataURL('image/jpeg', 0.82) });
  } catch { toast('Could not read that picture'); }
  e.target.value = '';
};
$('#name').onchange = (e) => { myName = e.target.value.trim(); store.set('dom.name', myName); send({ type: 'profile', name: myName }); };

// ---------- lobby ----------
function gameRow(g, label, onClick) {
  const li = el('li');
  const left = el('span');
  left.append(el('span', 'mode-tag', MODE_INFO[g.mode].name));
  if (g.status === 'waiting') left.append(`${g.players.filter(Boolean).join(', ') || 'empty'} · ${g.players.filter(Boolean).length}/4 seated`);
  else left.append(g.teams.map((t, i) => `${t.map((s) => g.players[s]).join(' & ')} ${g.scores?.[i] ?? 0}`).join(g.mode === 'partner' ? '  vs  ' : ' · '));
  if (g.options?.rated) left.append(el('span', 'rated-tag', 'rated'));
  li.append(left, el('span', 'muted', label));
  li.onclick = onClick;
  return li;
}
function renderLobby(l) {
  lastLobby = l;
  const total = Object.values(l.seeking).reduce((a, b) => a + b, 0);
  $('#status').textContent = `${l.online} online${total ? ` · ${total} seeking` : ''}`;
  const n = l.seeking[mode] || 0;
  $('#seek').textContent = seeking ? `Seeking ${MODE_INFO[mode].name}… (${n}/4) — cancel` : `Quick pair · ${MODE_INFO[mode].name}${n ? ` (${n} waiting)` : ''}`;
  $('#seek').classList.toggle('seeking', seeking);
  $('#bots').textContent = mode === 'partner' ? 'Play vs bots (bot partner)' : 'Play vs 3 bots';

  const tl = $('#lobbyTourneys'); tl.replaceChildren();
  $('#tourneyBox').classList.toggle('hidden', !l.tournaments.length);
  for (const t of l.tournaments) {
    const li = el('li');
    const when = t.status === 'running' ? el('span', 'live-tag', 'LIVE') : el('span', 'muted', `starts ${new Date(t.starts).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`);
    const left = el('span'); left.append(el('span', 'mode-tag', MODE_INFO[t.mode].name), `🏆 ${t.name} · ${t.players} joined`);
    li.append(left, when);
    li.onclick = () => navigate(`/tournament/${t.id}`);
    tl.append(li);
  }

  $('#tableCount').textContent = l.tables.length ? `(${l.tables.length})` : '';
  const ot = $('#openTables'); ot.replaceChildren();
  if (!l.tables.length) ot.append(el('li', 'empty', 'No open tables — create one!'));
  for (const g of l.tables) ot.append(gameRow(g, 'join', () => navigate(`/g/${g.id}`)));

  $('#gameCount').textContent = l.games.length ? `(${l.games.length})` : '';
  const ul = $('#games'); ul.replaceChildren();
  if (!l.games.length) ul.append(el('li', 'empty', 'No games right now.'));
  for (const g of l.games) ul.append(gameRow(g, `hand ${g.handNo} · watch`, () => navigate(`/g/${g.id}`)));
}
$('#seek').onclick = () => { unlockAudio(); seeking = !seeking; send(seeking ? { type: 'seek', mode } : { type: 'cancelSeek' }); if (lastLobby) renderLobby(lastLobby); };
$('#bots').onclick = () => { unlockAudio(); seeking = false; send({ type: 'playBots', mode }); };
$('#createTable').onclick = () => { const f = $('#tableForm'); f.mode.value = mode; f.rated.checked = !!me; f.rated.disabled = !me; $('#tableDialog').showModal(); };
$('#tableForm').onsubmit = (e) => {
  e.preventDefault();
  const f = e.target;
  unlockAudio(); seeking = false;
  send({ type: 'createTable', mode: f.mode.value, turnSeconds: Number(f.turnSeconds.value), target: Number(f.target.value), rated: f.rated.checked, visibility: f.visibility.value });
  $('#tableDialog').close();
};
$('#leave').onclick = () => navigate('/');

// ---------- waiting room ----------
function optionsText(s) {
  const o = s.options;
  return [MODE_INFO[s.mode].name, o.turnSeconds ? `${o.turnSeconds}s per move` : 'no clock', `play to ${o.target}`, o.rated ? 'rated' : 'casual'].join(' · ');
}
function renderWaiting() {
  const s = wait;
  const seated = s.you >= 0;
  $('#wTitle').textContent = `${MODE_INFO[s.mode].name} table`;
  $('#wOptions').textContent = optionsText(s) + (s.visibility === 'open' ? ' · listed in the lobby' : ' · invite only');
  $('#wLink').value = `${location.origin}/g/${s.gameId}`;
  const seats = $('#wSeats'); seats.replaceChildren();
  s.players.forEach((p, i) => {
    const box = el('div', `wseat${s.mode === 'partner' ? ` team-${i % 2}` : ''}${i === s.you ? ' mine' : ''}`);
    box.append(el('div', 'wlabel', s.mode === 'partner' ? `Seat ${i + 1} · ${i % 2 ? 'Blue' : 'Gold'} team` : `Seat ${i + 1}`));
    if (p) {
      box.append(avatarEl(p.avatar));
      const nm = el('div', 'wname', p.name);
      if (p.rating) nm.append(el('span', 'muted', ` ${p.rating}`));
      if (p.guest) nm.append(el('span', 'tag', 'GUEST'));
      if (p.bot) nm.append(el('span', 'tag', 'BOT'));
      if (p.away) nm.append(el('span', 'tag', 'away'));
      box.append(nm);
      if (s.isHost && i !== s.you) { const k = el('button', 'ghost small', p.bot ? 'Remove bot' : 'Remove'); k.onclick = () => send({ type: 'kick', gameId: s.gameId, seat: i }); box.append(k); }
    } else {
      box.append(el('div', 'avatar empty', '+'));
      const b = el('button', seated ? 'ghost small' : 'primary small', seated ? 'Move here' : 'Sit here');
      b.onclick = () => send({ type: 'sit', gameId: s.gameId, seat: i });
      box.append(b);
    }
    seats.append(box);
  });
  const full = s.players.every(Boolean);
  const notes = [];
  if (s.options.rated && s.players.some((p) => p && (p.guest || p.bot))) notes.push('Guests or bots are seated, so this game will be casual (unrated).');
  if (s.mode === 'partner') notes.push('Partners sit across from each other: seats 1 & 3 vs seats 2 & 4.');
  if (!seated) notes.push('Pick a seat to join.');
  $('#wNote').textContent = notes.join(' ');
  const host = $('#wHost'); host.replaceChildren();
  if (s.isHost) {
    const bots = el('button', '', '🤖 Fill empty seats with bots'); bots.disabled = full;
    bots.onclick = () => send({ type: 'addBots', gameId: s.gameId });
    const start = el('button', 'primary', full ? '▶ Start game' : `Waiting for ${s.players.filter((p) => !p).length} more…`); start.disabled = !full;
    start.onclick = () => { unlockAudio(); send({ type: 'startTable', gameId: s.gameId }); };
    host.append(bots, start);
  } else if (seated) host.append(el('span', 'muted', 'Waiting for the host to start…'));
  $('#wLeave').textContent = seated ? 'Leave table' : '← Back to lobby';
  renderInviteBox();
}
$('#wCopy').onclick = async () => {
  const inp = $('#wLink');
  try { await navigator.clipboard.writeText(inp.value); toast('Invite link copied', 'ok'); } catch { inp.select(); document.execCommand('copy'); toast('Invite link copied', 'ok'); }
};
$('#wLeave').onclick = () => { if (wait?.you >= 0) { send({ type: 'stand', gameId: wait.gameId }); myGameId = null; } navigate('/'); };

// ---------- chat ----------
function chatLine(m) {
  const li = el('li', m.system ? 'sys' : '');
  li.dataset.id = m.id;
  if (m.system) { li.textContent = m.text; return li; }
  li.append(userLink(m.from), ': ', el('span', 'txt', m.text));
  if (me && m.fromId !== me.id) {
    const r = el('button', 'report', '⚑'); r.title = 'Report this message';
    r.onclick = () => { send({ type: 'report', gameId: state.gameId, msgId: m.id }); r.remove(); };
    li.append(r);
  }
  return li;
}
function renderChat(msgs) { const ol = $('#chatLog'); ol.replaceChildren(...msgs.map(chatLine)); ol.scrollTop = ol.scrollHeight; }
function appendChat(m) { const ol = $('#chatLog'); ol.append(chatLine(m)); ol.scrollTop = ol.scrollHeight; }
$('#chatForm').onsubmit = (e) => {
  e.preventDefault();
  const inp = $('#chatInput');
  if (!me) return openAuth('signup');
  if (inp.value.trim()) send({ type: 'chat', gameId: state.gameId, text: inp.value });
  inp.value = '';
};
for (const [key, label] of SHOUT_BUTTONS) {
  const b = el('button', 'shout', label);
  b.onclick = () => state && send({ type: 'shout', gameId: state.gameId, key });
  $('#shouts').append(b);
}
$$('.tabs button').forEach((b) => {
  b.onclick = () => {
    $$('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    $('#chatPane').classList.toggle('hidden', b.dataset.tab !== 'chat');
    $('#movesPane').classList.toggle('hidden', b.dataset.tab !== 'moves');
  };
});
function resetResign() { const b = $('#resign'); b.textContent = 'Leave game'; b.dataset.armed = ''; }
$('#resign').onclick = () => {
  const b = $('#resign');
  if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Click again — a bot will finish for you'; setTimeout(resetResign, 4000); return; }
  send({ type: 'resign', gameId: state.gameId });
  myGameId = null;
  navigate('/');
};

// ---------- the hand graphic ----------
const HAND_BACK = `<svg class="hand-back" viewBox="0 0 300 140" aria-hidden="true">
  <path d="M96 140 C96 112 70 98 70 74 C70 52 108 48 150 50 C196 52 234 56 236 80 C238 104 206 114 206 140 Z" fill="var(--skin)" stroke="var(--skin-shade)" stroke-width="2"/>
  <path d="M200 60 C214 58 226 64 228 74" fill="none" stroke="var(--skin-shade)" stroke-width="2" opacity=".6"/>
  <path d="M86 126 L214 126 L218 140 L82 140 Z" fill="#111"/><path d="M85 130 L216 130 L217 134 L84 134 Z" fill="#f2c200"/><path d="M84 134 L217 134 L218 137 L83 137 Z" fill="#1b8a3a"/>
</svg>`;
const HAND_FRONT = `<svg class="hand-front" viewBox="0 0 300 140" aria-hidden="true">
  <path d="M80 112 C64 96 66 74 88 64 C110 55 134 50 150 55 C164 60 162 76 148 80 C128 86 112 92 104 110 Z" fill="var(--skin)" stroke="var(--skin-shade)" stroke-width="2"/>
  <ellipse cx="146" cy="63" rx="9" ry="6" transform="rotate(-12 146 63)" fill="#fff" opacity=".35"/>
  <path d="M96 92 C104 86 112 82 122 80" fill="none" stroke="var(--skin-shade)" stroke-width="1.6" opacity=".7"/>
</svg>`;

// ---------- table ----------
const POS = ['bottom', 'right', 'top', 'left']; // counter-clockwise from you

function plateEl(p, seat, turnSeat) {
  const { view, you } = state;
  const partner = view.mode === 'partner';
  const teamOf = (s) => view.teams.findIndex((t) => t.includes(s));
  const plate = el('div', `plate${partner ? ` team-${teamOf(seat)}` : ''}`);
  plate.dataset.seat = seat;
  const who = el('div', 'who');
  const nm = el('span', 'nm');
  if (p.supporter) nm.append(el('span', 'star', '⭐'));
  if (!p.bot && !p.guest) nm.append(userLink(p.name)); else nm.append(p.name);
  if (seat === you) nm.append(' (you)');
  for (const b of p.badges || []) { const sp = el('span', 'pbadge', b.emoji); sp.title = b.name; nm.append(sp); }
  if (p.rating) nm.append(el('span', 'rt', ` ${p.rating}`));
  who.append(nm);
  const meta = el('div', 'meta');
  const pts = view.scores[teamOf(seat)];
  meta.append(el('span', 'pts', `${pts} pt${pts === 1 ? '' : 's'}`));
  if (partner && you >= 0 && seat !== you && teamOf(seat) === teamOf(you)) meta.append(el('span', 'tag partner', 'PARTNER'));
  if (p.takenOver) meta.append(el('span', 'tag', '🤖 bot playing'));
  else if (p.bot) meta.append(el('span', 'tag', 'BOT'));
  if (p.guest) meta.append(el('span', 'tag', 'GUEST'));
  if (p.away && !p.takenOver) meta.append(el('span', 'tag away', 'away'));
  if (turnSeat === seat && state.deadline) { const c = el('span', 'clock'); c.dataset.deadline = state.deadline; meta.append(c); }
  who.append(meta);
  plate.append(avatarEl(p.avatar), who);
  return plate;
}

// Seeded random numbers, so every viewer sees the same knocked-about board and it survives re-renders.
function seeded(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return () => { h += 0x6D2B79F5; let t = h; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function disturbance(level, key, board) {
  const r = seeded(key);
  const pm = (n) => (r() * 2 - 1) * n;
  if (level === 2) return `translate(${pm(4)}px, ${pm(5)}px) rotate(${pm(7)}deg)`;
  if (level === 3) return `translate(${pm(10)}px, ${pm(12)}px) rotate(${pm(16)}deg)`;
  const w = board.clientWidth; const hgt = board.clientHeight; // 4: scatter the whole board
  return `translate(${pm(w * 0.38)}px, ${pm(hgt * 0.36)}px) rotate(${pm(175)}deg)`;
}

function renderTable(fresh = [], opts = {}) {
  const { view, players, you } = state;
  const h = view.hand;
  const me = you >= 0 ? you : 0;
  const posOf = (seat) => POS[(seat - me + 4) % 4];
  const legal = h.legal || [];
  const myTurn = you >= 0 && !h.over && h.turn === you;
  const partner = view.mode === 'partner';
  const teamOf = (seat) => view.teams.findIndex((t) => t.includes(seat));
  if (!myTurn) { sel = null; pending = null; }
  if (pending && !legal.some((m) => m.tile === pending.tile && m.side === pending.side)) pending = null;

  $('#dealArea')?.remove();
  $('#shuffleCtl')?.remove();
  $('#line').classList.remove('hidden');
  // seats
  players.forEach((p, seat) => {
    const pos = posOf(seat);
    const box = $(`.seat[data-pos="${pos}"]`);
    box.replaceChildren();
    box.classList.toggle('turn', !h.over && h.turn === seat);
    const plate = plateEl(p, seat, h.over ? -1 : h.turn);

    if (seat === you && !h.over) box.append(plate, rackEl(h.mine, legal, myTurn, opts.reveal));
    else box.append(plate, opponentFan(h.revealed ? h.revealed[seat] : h.counts[seat], pos));
  });

  // board line + drop zones at each open end
  const line = $('#line'); line.replaceChildren();
  if (myTurn) line.append(zoneEl('L', h));
  // a winning double/triple slam knocks the line out of shape; a quadruple scatters it
  const finalSlam = h.over && h.log.at(-1)?.type === 'play' ? (h.log.at(-1).slam || 0) : 0;
  const justEnded = fresh.length && fresh.at(-1) === h.log.at(-1) && finalSlam >= 2;
  const toDisturb = [];
  for (const x of h.line) {
    const t = tileEl(x.tile, x.double);
    t.dataset.key = keyOf(x.tile);
    line.append(t);
    if (finalSlam >= 2) toDisturb.push(t);
  }
  if (myTurn && h.line.length) line.append(zoneEl('R', h));
  $('#board').classList.toggle('scattered', finalSlam === 4);
  if (toDisturb.length) {
    const board = $('#board');
    const apply = () => toDisturb.forEach((t) => { t.style.transform = disturbance(finalSlam, `${state.gameId}:${h.no}:${t.dataset.key}`, board); });
    if (justEnded) {
      toDisturb.forEach((t) => t.classList.add(finalSlam === 4 ? 'scatter' : 'knock'));
      setTimeout(apply, finalSlam === 4 ? 380 : 260); // after the slam lands
    } else apply();
  }

  // info strip
  const turnName = players[h.turn]?.name;
  let info = `${MODE_INFO[view.mode].name} · Hand ${h.no}`;
  if (h.value === 2) info += ' · One All Play Two — worth 2!';
  if (!h.over) info += h.mustPose && !h.line.length ? ` · ${turnName} must pose [6|6]` : ` · ${myTurn ? 'Your move — drag a tile to an end' : `${turnName} to play`}`;
  if (you < 0) info += ' · spectating';
  $('#handInfo').textContent = info;

  renderScores(); renderLog(); renderOverlay(); renderGameMeta();
  updateSelectionUI();
  fitLine();
  if (pending) openPrompt(pending.tile, pending.side); else $('#prompt').classList.add('hidden');
  effects(fresh);
}

function zoneEl(side, h) {
  const z = el('div', 'zone');
  z.dataset.side = side;
  z.textContent = !h.ends ? 'Pose' : h.ends[side === 'L' ? 0 : 1];
  z.onclick = () => { if (sel?.sides.includes(side)) openPrompt(sel.tile, side); };
  return z;
}

// Your tiles, fanned in a hand.
function rackEl(mine, legal, myTurn, reveal = false) {
  const rack = el('div', `rack${myTurn ? ' myturn' : ''}${reveal ? ' reveal' : ''}`);
  if (reveal) setTimeout(() => flipSound(), 100);
  const wrap = el('div', 'handwrap');
  wrap.insertAdjacentHTML('beforeend', HAND_BACK);
  const fan = el('div', 'fan');
  const n = mine.length; const mid = (n - 1) / 2;
  const maxW = Math.min(520, window.innerWidth - 30);
  const spacing = Math.min(56, (maxW - 90) / Math.max(n, 1));
  mine.forEach((id, i) => {
    const moves = legal.filter((m) => m.tile === id);
    const slot = el('div', 'slot');
    slot.dataset.tile = id;
    const d = i - mid;
    slot.style.transform = `translateX(calc(-50% + ${d * spacing}px)) translateY(${d * d * 2.2}px) rotate(${d * 6.5}deg)`;
    slot.style.zIndex = i + 1;
    const t = tileEl(parse(id), true);
    t.style.setProperty('--d', `${(i * 0.37) % 2.8}s`);
    t.style.setProperty('--fd', `${i * 0.09}s`);
    if (moves.length) t.classList.add('legal'); else if (myTurn) t.classList.add('dim');
    if (moves.length) t.addEventListener('pointerdown', (e) => startDrag(e, id, moves.map((m) => m.side), slot, t));
    slot.append(t);
    fan.append(slot);
  });
  wrap.append(fan);
  wrap.insertAdjacentHTML('beforeend', HAND_FRONT);
  rack.append(wrap);
  return rack;
}

// Opponents: face-down fan (or face-up once the hand is over).
function opponentFan(tilesOrCount, pos) {
  const open = Array.isArray(tilesOrCount);
  const n = open ? tilesOrCount.length : tilesOrCount;
  const box = el('div', `ofan${open ? ' open' : ''}`);
  const rot = { top: 180, bottom: 0, left: 90, right: -90 }[pos];
  const mid = (n - 1) / 2;
  for (let i = 0; i < n; i++) {
    const t = open ? tileEl(parse(tilesOrCount[i]), true) : backEl();
    const d = i - mid;
    t.style.transform = `translate(-50%, -50%) rotate(${rot}deg) translateX(${d * 11}px) translateY(${d * d * 0.9}px) rotate(${d * 7}deg)`;
    box.append(t);
  }
  return box;
}

// Shrink board tiles until the whole line fits.
function fitLine() {
  const board = $('#board'); const line = $('#line');
  const avail = board.clientHeight - $('#handInfo').offsetHeight - 30;
  for (let size = 54; size >= 12; size -= 2) {
    line.style.setProperty('--bt', `${size}px`);
    if (line.scrollHeight <= avail && line.scrollWidth <= board.clientWidth - 10) break;
  }
}
new ResizeObserver(() => state && fitLine()).observe($('#board'));

// ---------- picking, dragging, playing ----------
function updateSelectionUI() {
  const line = $('#line');
  line.classList.toggle('zones-on', !!sel);
  $$('.zone').forEach((z) => {
    z.classList.toggle('legal', !!sel && sel.sides.includes(z.dataset.side));
    z.classList.remove('hot');
  });
  $$('.slot').forEach((s) => s.classList.toggle('sel', sel?.tile === s.dataset.tile));
}

function select(tile, sides) { sel = tile ? { tile, sides } : null; updateSelectionUI(); fitLine(); }

function zoneNear(x, y) {
  let best = null; let bestD = 60; // forgiving drop radius in px
  for (const z of $$('.zone.legal')) {
    const r = z.getBoundingClientRect();
    const dx = Math.max(r.left - x, 0, x - r.right); const dy = Math.max(r.top - y, 0, y - r.bottom);
    const dist = Math.hypot(dx, dy);
    if (dist < bestD) { bestD = dist; best = z; }
  }
  return best;
}

function startDrag(e, tile, sides, slot, tileNode) {
  if (e.button > 0) return;
  e.preventDefault();
  unlockAudio();
  closePrompt(false);
  const sx = e.clientX; const sy = e.clientY;
  let ghost = null;
  const onMove = (ev) => {
    if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 8) {
      ghost = el('div', 'drag-ghost'); ghost.append(tileNode.cloneNode(true));
      document.body.append(ghost);
      slot.classList.add('dragging');
      select(tile, sides);
    }
    if (ghost) {
      ghost.style.left = `${ev.clientX}px`; ghost.style.top = `${ev.clientY}px`;
      const hot = zoneNear(ev.clientX, ev.clientY);
      $$('.zone').forEach((z) => z.classList.toggle('hot', z === hot));
    }
  };
  const onUp = (ev) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    if (ghost) {
      ghost.remove(); slot.classList.remove('dragging');
      const z = zoneNear(ev.clientX, ev.clientY);
      if (z) openPrompt(tile, z.dataset.side);
    } else if (sel?.tile === tile) {
      select(null);
    } else {
      select(tile, sides);
      // only one possible end (or ends show the same number): go straight to Play/Slam
      const h = state.view.hand;
      if (sides.length === 1) openPrompt(tile, sides[0]);
      else if (h.ends && h.ends[0] === h.ends[1]) openPrompt(tile, 'R');
    }
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

function openPrompt(tile, side) {
  const h = state.view.hand;
  pending = { tile, side };
  if (!sel || sel.tile !== tile) select(tile, legalSidesFor(tile));
  // preview the tile sitting in the chosen end
  resetZones();
  const zone = $(`.zone[data-side="${side}"]`);
  if (!zone) return;
  const t = parse(tile);
  let shown = t;
  if (h.ends) {
    const end = h.ends[side === 'L' ? 0 : 1];
    const outer = t[0] === end ? t[1] : t[0];
    shown = side === 'L' ? [outer, end] : [end, outer];
  }
  zone.replaceChildren(tileEl(shown, t[0] === t[1]));
  // winning tile? offer the big slams
  const top = maxSlamFor(h);
  $('#pDouble').classList.toggle('hidden', top < 2);
  $('#pTriple').classList.toggle('hidden', top < 3);
  $('#pQuad').classList.toggle('hidden', top < 4);
  $('#prompt').classList.toggle('winning', top >= 2);
  zone.classList.add('preview');
  fitLine();
  const felt = $('#felt').getBoundingClientRect(); const zr = zone.getBoundingClientRect();
  const p = $('#prompt');
  p.classList.remove('hidden');
  const half = p.offsetWidth / 2 + 10; // keep the whole button bar on the table
  p.style.left = `${Math.min(Math.max(zr.left + zr.width / 2 - felt.left, half), felt.width - half)}px`;
  p.style.top = `${Math.max(zr.top - felt.top - 10, p.offsetHeight + 12)}px`;
}
// mirrors maxSlam() in the engine (the server re-checks it)
function maxSlamFor(h) {
  if (!h || h.over || h.turn !== state.you) return 0;
  if (h.mine.length !== 1) return 1;
  const last3 = h.log.slice(-3);
  return last3.length === 3 && last3.every((m) => m.type === 'pass' && m.seat !== state.you) ? 4 : 3;
}
const legalSidesFor = (tile) => (state.view.hand.legal || []).filter((m) => m.tile === tile).map((m) => m.side);

function resetZones() {
  const h = state?.view.hand;
  $$('.zone').forEach((z) => { z.classList.remove('preview', 'hot'); z.textContent = !h?.ends ? 'Pose' : h.ends[z.dataset.side === 'L' ? 0 : 1]; });
}
function closePrompt(clearSel = true) {
  $('#prompt').classList.add('hidden');
  pending = null;
  resetZones();
  if (clearSel) select(null);
}

function commit(slam) {
  if (!pending) return;
  const { tile, side } = pending;
  pending = null; sel = null;
  $('#prompt').classList.add('hidden');
  send({ type: 'move', gameId: state.gameId, tile, side, slam });
}
$('#pPlay').onclick = () => commit(0);
$('#pSlam').onclick = () => commit(1);
$('#pDouble').onclick = () => commit(2);
$('#pTriple').onclick = () => commit(3);
$('#pQuad').onclick = () => commit(4);
$('#pCancel').onclick = () => closePrompt();
window.addEventListener('keydown', (e) => {
  if (!pending) return;
  const top = maxSlamFor(state.view.hand);
  if (e.key === 'Enter') commit(0);
  else if (e.key.toLowerCase() === 's') commit(1);
  else if (['2', '3', '4'].includes(e.key) && Number(e.key) <= top) commit(Number(e.key));
  else if (e.key === 'Escape') closePrompt();
});

// ---------- shuffle → draw (between hands) ----------
let washTimer = null; let washSoundTimer = null; let localWashing = false; let washSpots = null; let washKey = null;
function stopWashing() {
  clearInterval(washTimer); washTimer = null;
  clearInterval(washSoundTimer); washSoundTimer = null;
  localWashing = false;
}
function scatterSpots() {
  return Array.from({ length: 28 }, () => ({ x: 22 + Math.random() * 56, y: 20 + Math.random() * 60, r: Math.random() * 360 }));
}
function renderDeal() {
  const { view, players, you, deal } = state;
  const me = you >= 0 ? you : 0;
  const posOf = (seat) => POS[(seat - me + 4) % 4];
  const shufflerName = players[deal.shuffler].name;
  const iShuffle = you === deal.shuffler;
  $('#overlay').classList.add('hidden');
  $('#prompt').classList.add('hidden');
  $('#line').classList.add('hidden');

  // seats: everyone shows the tiles they've drawn so far (face down)
  players.forEach((p, seat) => {
    const box = $(`.seat[data-pos="${posOf(seat)}"]`);
    box.replaceChildren();
    box.classList.toggle('turn', deal.phase === 'shuffle' ? seat === deal.shuffler : (deal.counts[seat] < 7 && (seat !== deal.shuffler || deal.shufflerTurn)));
    const plate = plateEl(p, seat, -1);
    if (seat === deal.shuffler) plate.querySelector('.meta').append(el('span', 'tag shuffler', '🔀 shuffler'));
    box.append(plate, opponentFan(deal.phase === 'draw' ? deal.counts[seat] : 0, posOf(seat)));
  });

  renderScores(); renderGameMeta();
  // the table
  let area = $('#dealArea');
  if (!area) { area = el('div', 'dealarea'); area.id = 'dealArea'; $('#board').append(area); }
  const info = $('#handInfo'); info.replaceChildren();
  const clock = el('span', 'clock'); clock.dataset.deadline = deal.deadline;
  const handNo = (view.hand?.no || 0) + 1;

  if (deal.phase === 'shuffle') {
    const key = `${state.gameId}:${handNo}`;
    if (washKey !== key) { washKey = key; washSpots = scatterSpots(); area.replaceChildren(); }
    if (!area.children.length || area.dataset.phase !== 'shuffle') {
      area.replaceChildren(); area.dataset.phase = 'shuffle';
      washSpots.forEach((s) => { const t = backEl(); t.classList.add('dtile'); place(t, s); area.append(t); });
    }
    info.append(`Hand ${handNo} · `, iShuffle ? 'Your shuffle — press and drag on the table to wash the tiles, then press Done ' : `${shufflerName} is shuffling… `, clock);
    const washing = iShuffle ? localWashing : deal.washing;
    setWashing(washing, area);
    let ctl = $('#shuffleCtl');
    if (iShuffle) {
      if (!ctl) {
        ctl = el('div', 'shufflectl'); ctl.id = 'shuffleCtl';
        const done = el('button', 'primary', 'Done shuffling ✓'); done.id = 'shuffleDone';
        done.onclick = () => { send({ type: 'wash', gameId: state.gameId, on: false }); send({ type: 'shuffleDone', gameId: state.gameId }); stopWashing(); };
        ctl.append(el('span', 'muted', '🖐 Hold & drag on the tiles'), done);
        $('#board').append(ctl);
        area.onpointerdown = (e) => { e.preventDefault(); unlockAudio(); localWashing = true; send({ type: 'wash', gameId: state.gameId, on: true }); setWashing(true, area); };
        const stop = () => { if (!localWashing) return; localWashing = false; send({ type: 'wash', gameId: state.gameId, on: false }); setWashing(false, area); };
        area.onpointerup = stop; area.onpointerleave = stop; area.onpointercancel = stop;
      }
      $('#shuffleDone').disabled = !deal.canFinish && !washTimer && !localWashing;
    } else { ctl?.remove(); area.onpointerdown = null; }
    area.classList.add('shuffling'); area.classList.remove('drawing');
    return;
  }

  // draw phase
  stopWashing();
  $('#shuffleCtl')?.remove();
  area.onpointerdown = area.onpointerup = area.onpointerleave = null;
  area.classList.remove('shuffling'); area.classList.add('drawing');
  if (area.dataset.phase !== 'draw') {
    area.replaceChildren(); area.dataset.phase = 'draw';
    deal.layout.forEach((s, i) => {
      const t = backEl(); t.classList.add('dtile', 'pickable'); t.dataset.pos = i;
      place(t, { x: washSpots?.[i]?.x ?? 50, y: washSpots?.[i]?.y ?? 50, r: washSpots?.[i]?.r ?? 0 });
      t.onclick = () => { if (state.deal?.canPick && !t.classList.contains('taken')) { send({ type: 'pick', gameId: state.gameId, pos: i }); t.classList.add('mine-pick'); clickSound(); } };
      area.append(t);
      requestAnimationFrame(() => requestAnimationFrame(() => place(t, s))); // slide from the pile into the spread
    });
  }
  [...area.children].forEach((t) => {
    const owner = deal.owners[t.dataset.pos];
    t.classList.toggle('can', deal.canPick && owner == null);
    if (owner != null && !t.classList.contains('taken')) {
      t.classList.add('taken', `to-${posOf(owner)}`);
      if (owner !== you) clickSound(0.3);
    }
  });
  const mine = you >= 0 ? deal.counts[you] : 0;
  info.append(`Hand ${handNo} · `);
  if (you < 0) info.append('Players are drawing their tiles… ');
  else if (mine >= 7) info.append('You have your 7 — waiting for the others… ');
  else if (iShuffle && !deal.shufflerTurn) info.append('You shuffled, so you draw last… ');
  else info.append(el('b', '', `Pick your tiles: ${mine}/7 `), iShuffle ? '(the last 7 are yours) ' : '');
  info.append(clock);
}
function place(t, s) { t.style.left = `${s.x}%`; t.style.top = `${s.y}%`; t.style.setProperty('--r', `${s.r}deg`); }
function setWashing(on, area) {
  area.classList.toggle('washing', on);
  if (on && !washTimer) {
    const move = () => [...area.children].forEach((t) => place(t, { x: 22 + Math.random() * 56, y: 20 + Math.random() * 60, r: Math.random() * 360 }));
    move();
    washTimer = setInterval(move, 380);
    washSoundTimer = setInterval(() => clickSound(0.25 + Math.random() * 0.3), 90);
  } else if (!on && washTimer) {
    clearInterval(washTimer); washTimer = null; clearInterval(washSoundTimer); washSoundTimer = null;
    washSpots = [...area.children].map((t) => ({ x: parseFloat(t.style.left), y: parseFloat(t.style.top), r: parseFloat(t.style.getPropertyValue('--r')) }));
  }
}

// ---------- effects: landing, slams, passes ----------
function effects(fresh) {
  if (!fresh.length) return;
  const last = fresh.at(-1);
  if (last.type === 'pass') { bubble(last.seat, 'Pass ✋', 'pass'); knockSound(); return; }
  const tile = $(`#line .tile[data-key="${keyOf(parse(last.tile))}"]`);
  if (last.slam >= 2) {
    bigSlam(last, tile);
  } else if (last.slam) {
    tile?.classList.add('land-slam');
    const felt = $('#felt');
    felt.classList.remove('quake'); void felt.offsetWidth; felt.classList.add('quake');
    $$('#line .tile').forEach((t) => {
      if (t === tile) return;
      t.style.setProperty('--hr', `${(Math.random() * 8 - 4).toFixed(1)}deg`);
      t.style.animationDelay = `${(Math.random() * 0.08).toFixed(2)}s`;
      t.classList.add('hop');
    });
    slamSound();
    navigator.vibrate?.([70, 40, 110]);
    bubble(last.seat, SLAM_SHOUTS[Math.floor(Math.random() * SLAM_SHOUTS.length)]);
  } else {
    tile?.classList.add('land');
    clickSound();
  }
}

const BIG_SLAM_NAMES = { 2: 'DOUBLE SLAM!', 3: 'TRIPLE SLAM!!', 4: 'QUADRUPLE SLAM!!!' };
function bigSlam(last, tile) {
  const level = last.slam;
  tile?.classList.add('land-slam', `slam-${level}`);
  const felt = $('#felt');
  const bang = (i) => setTimeout(() => {
    const cls = level === 4 && i === level - 1 ? 'quake-big' : 'quake';
    felt.classList.remove('quake', 'quake-big'); void felt.offsetWidth; felt.classList.add(cls);
    slamSound(1 + i * 0.25);
  }, i * 230);
  for (let i = 0; i < level; i++) bang(i);
  navigator.vibrate?.(Array.from({ length: level * 2 - 1 }, (_, i) => (i % 2 ? 50 : 90 + i * 20)));
  bubble(last.seat, BIG_SLAM_NAMES[level], level === 4 ? 'huge' : 'big');
}

function bubble(seat, text, size = '') {
  const plate = $(`.plate[data-seat="${seat}"]`);
  if (!plate) return;
  const b = el('div', `bubble ${size}`, text);
  plate.append(b);
  setTimeout(() => b.remove(), 1700);
}

// ---------- side panel & overlay ----------
function renderScores() {
  const { view, players } = state;
  const tbl = $('#scores'); tbl.replaceChildren();
  view.teams.forEach((team, i) => {
    const tr = el('tr', view.mode === 'partner' ? 'team' : '');
    const lead = el('td');
    if (view.mode === 'partner') lead.append(el('span', `dot team-${i}`));
    else lead.textContent = players[team[0]].avatar.emoji || '📷';
    tr.append(lead, el('td', '', team.map((s) => players[s].name).join(' & ')), el('td', '', String(view.scores[i])));
    tbl.append(tr);
  });
}

function renderLog() {
  const { view, players } = state;
  const ol = $('#log'); ol.replaceChildren();
  view.hand.log.forEach((m, i) => {
    const who = players[m.seat].name;
    const cls = m.type === 'pass' ? 'pass' : m.slam ? 'slammed' : m.auto ? 'auto' : '';
    const txt = m.type === 'pass' ? `${who} passes`
      : `${who} ${fmt(m.tile)}${i === 0 ? '' : ` ${m.side === 'L' ? '◀' : '▶'}`}${m.slam ? ` ${'💥'.repeat(m.slam)}` : ''}${m.auto ? ' (time)' : ''}`;
    ol.append(el('li', cls, txt));
  });
  ol.scrollTop = ol.scrollHeight;
}

let overlayKey = null; let overlayAt = 0;
function renderOverlay() {
  const { view, players, you } = state;
  const h = view.hand; const ov = $('#overlay');
  if (!h || !h.over || state.deal) return ov.classList.add('hidden');
  const key = `${state.gameId}:${h.no}`;
  if (overlayKey !== key) {
    overlayKey = key;
    const lastSlam = h.log.at(-1)?.slam || 0;
    overlayAt = Date.now() + (lastSlam >= 4 ? 3400 : lastSlam >= 2 ? 2600 : 1000);
  }
  if (Date.now() < overlayAt) {
    ov.classList.add('hidden');
    clearTimeout(renderOverlay.t);
    renderOverlay.t = setTimeout(() => { if (state && !state.deal && `${state.gameId}:${state.view.hand?.no}` === key) renderOverlay(); }, overlayAt - Date.now());
    return;
  }
  ov.replaceChildren(); ov.classList.remove('hidden');
  const r = h.result;
  const partner = view.mode === 'partner';
  const name = (s) => players[s].name;
  const teamName = (t) => {
    const seats = view.teams[t];
    if (you >= 0 && seats.includes(you)) return partner ? 'Your team' : 'You';
    return seats.map(name).join(' & ');
  };
  let title;
  if (r.type === 'domino') title = `Domino! ${name(r.winner)} played out`;
  else if (r.winner != null) title = partner
    ? `Locked! ${teamName(r.team)} win on low pips (${r.teamPips[r.team]} v ${r.teamPips[1 - r.team]})`
    : `Locked! ${name(r.winner)} wins on low pips (${r.pipCounts[r.winner]})`;
  else title = partner ? `Locked — teams tied on ${r.teamPips[0]} pips, no point` : `Locked — tie on ${r.pipCounts[r.tied[0]]} pips, no point`;
  ov.append(el('div', 'big', title));
  if (r.points) ov.append(el('div', '', `+${r.points} point${r.points > 1 ? 's' : ''} to ${teamName(r.team)}`));

  const reveal = el('div', 'reveal');
  const order = view.teams.flat(); // partners listed together
  order.forEach((s) => {
    const p = players[s];
    const tiles = el('div', 'tiles');
    h.revealed[s].forEach((id) => tiles.append(tileEl(parse(id))));
    const label = el('span');
    if (partner) label.append(el('span', `dot team-${view.teams.findIndex((t) => t.includes(s))}`));
    label.append(p.name);
    reveal.append(avatarEl(p.avatar), label, tiles, el('span', 'muted', `${r.pipCounts[s]} pips`));
  });
  ov.append(reveal);

  if (view.winner != null) {
    if (view.sixLove) ov.append(el('div', 'sixlove', 'SIX LOVE!'));
    const w = teamName(view.winner);
    ov.append(el('div', 'big', `${w} ${w === 'You' || w === 'Your team' || w.includes('&') ? 'win' : 'wins'} the match`));
    if (state.ratingDiff) {
      const rd = el('div', 'rdiffs');
      players.forEach((p, i) => {
        const d = state.ratingDiff[i];
        const chip = el('span', `rdiff ${d >= 0 ? 'up' : 'down'}`, `${p.name} ${p.rating ? Math.round(p.rating + d) : ''} (${d >= 0 ? '+' : ''}${d})`);
        rd.append(chip);
      });
      ov.append(rd);
    } else ov.append(el('div', 'muted small', 'Casual game — ratings unchanged'));
    const row = el('div', 'choice');
    if (state.tournamentId) {
      const t = el('button', 'primary', '🏆 Back to the tournament'); t.onclick = () => navigate(`/tournament/${state.tournamentId}`);
      row.append(t);
      ov.append(el('div', 'muted small', 'Stay on the tournament page and you will be paired again automatically.'));
    } else if (state.visibility === 'bots') {
      const again = el('button', 'primary', 'New game vs bots'); again.onclick = () => send({ type: 'playBots', mode: view.mode });
      row.append(again);
    }
    const replay = el('button', '', '⏮ Replay'); replay.onclick = () => { show('page'); pages.replay(state.gameId); };
    const lobby = el('button', '', 'Back to lobby'); lobby.onclick = () => navigate('/');
    row.append(replay, lobby); ov.append(row);
  } else {
    ov.append(el('div', 'muted', 'Next hand starting…'));
  }
}

function renderGameMeta() {
  const { you, view } = state;
  const meta = $('#gameMeta'); meta.replaceChildren();
  meta.append(optionsText({ mode: state.mode, options: state.options }));
  if (state.tournamentId) { const a = el('a', '', ' · 🏆 tournament'); a.href = `/tournament/${state.tournamentId}`; a.dataset.nav = ''; meta.append(a); }
  const seated = you >= 0 && !state.players[you]?.takenOver;
  $('#shouts').classList.toggle('hidden', !seated);
  $('#resign').classList.toggle('hidden', !(seated && view.winner == null));
  const inp = $('#chatInput');
  const rule = state.chat || { allowed: !!me };
  inp.disabled = !rule.allowed;
  $('#chatForm button').disabled = !rule.allowed;
  inp.placeholder = rule.allowed ? 'Say something nice…' : {
    guest: 'Sign up to chat — guests use the shout buttons',
    junior: 'Junior accounts use the shout buttons',
    table: 'Chat is off at tables with juniors or guests — use the shouts',
  }[rule.reason] || 'Chat is off';
}

// ---------- clock ----------
setInterval(() => {
  $$('.clock').forEach((c) => {
    const s = Math.max(0, Math.ceil((c.dataset.deadline - Date.now()) / 1000));
    c.textContent = `⏱ ${s}s`;
    c.classList.toggle('low', s <= 5);
  });
}, 250);

// ---------- sound (generated, no audio files) ----------
let audio;
function unlockAudio() { try { audio ||= new AudioContext(); audio.resume(); } catch { /* no audio */ } }
function noise(dur, freq, gain) {
  if (!audio) return;
  const len = Math.floor(audio.sampleRate * dur);
  const buf = audio.createBuffer(1, len, audio.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  const src = audio.createBufferSource(); src.buffer = buf;
  const f = audio.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = freq;
  const g = audio.createGain(); g.gain.value = gain;
  src.connect(f).connect(g).connect(audio.destination); src.start();
}
function thump(from, to, dur, gain) {
  if (!audio) return;
  const o = audio.createOscillator(); const g = audio.createGain();
  o.frequency.setValueAtTime(from, audio.currentTime);
  o.frequency.exponentialRampToValueAtTime(to, audio.currentTime + dur);
  g.gain.setValueAtTime(gain, audio.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + dur);
  o.connect(g).connect(audio.destination); o.start(); o.stop(audio.currentTime + dur);
}
const clickSound = (v = 1) => noise(0.06, 2500, 0.6 * v);
const flipSound = () => { for (let i = 0; i < 7; i++) setTimeout(() => noise(0.04, 3200, 0.35), i * 90); };
const knockSound = () => { thump(220, 90, 0.08, 0.4); setTimeout(() => thump(220, 90, 0.08, 0.4), 130); };
const slamSound = (v = 1) => { noise(0.18, 1200, 1.2 * v); thump(140, 38, 0.35, Math.min(1.6, v)); };

document.addEventListener('pointerdown', unlockAudio, { once: true });
renderProfile();
pages.init({ send, navigate, refreshFriendCount, getMe: () => me, openAuth, show, unlock: () => unlockAudio(), reload: async () => { await loadMe(); reconnect(); }, siteInfo: () => siteInfo });
loadMe().then(connect);
