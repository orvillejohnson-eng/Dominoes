// Shared helpers used by every view.
export const $ = (s) => document.querySelector(s);
export const $$ = (s) => [...document.querySelectorAll(s)];
export const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
export const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};


export function toast(text, kind = 'error') {
  const t = $('#toast'); t.textContent = text; t.className = `toast ${kind}`;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.add('hidden'), 2800);
}


export function avatarEl(av, cls = '') {
  const a = el('div', `avatar ${cls}`);
  if (av?.img) { const img = el('img'); img.src = av.img; img.alt = ''; a.append(img); } else a.textContent = av?.emoji || '🙂';
  return a;
}


export const TABLES = [
  { name: 'Green felt', felt: '#1f5a37', felt2: '#123821', wood: '#5b3a1e' },
  { name: 'Domino yellow', felt: '#f4c824', felt2: '#d9a612', wood: '#2e2b27' },
  { name: 'Ocean blue', felt: '#1f5582', felt2: '#0f3050', wood: '#4a2d16' },
  { name: 'Mahogany', felt: '#7a3b22', felt2: '#45200f', wood: '#24140a' },
];
export const MODE_INFO = {
  cutthroat: { name: 'Cut Throat', blurb: 'Every player for themselves · first to 6 · One All Play Two at 1-1-1-1.' },
  partner: { name: 'Partners', blurb: '2 v 2 · your partner sits across the table · team with the fewest pips wins a locked board · first team to 6.' },
};

// ---------- tiles ----------
export const PIPS_V = { 0: [], 1: [4], 2: [0, 8], 3: [0, 4, 8], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8] };
export const PIPS_H = { ...PIPS_V, 2: [2, 6], 3: [2, 4, 6], 6: [0, 1, 2, 6, 7, 8] };
export function tileEl([a, b], vertical = false) {
  const t = el('div', `tile ${vertical ? 'v' : 'h'}`);
  const layout = vertical ? PIPS_V : PIPS_H;
  for (const n of [a, b]) {
    const half = el('div', 'half');
    for (let i = 0; i < 9; i++) half.append(el('div', layout[n].includes(i) ? 'cell pip' : 'cell'));
    t.append(half);
  }
  return t;
}
export const backEl = () => { const b = el('div', 'tile back'); b.append(el('span', 'logo', 'CT')); return b; };
export const parse = (id) => id.split('-').map(Number);
export const keyOf = (pair) => [...pair].sort((x, y) => x - y).join('-');
export const fmt = (id) => `[${id.replace('-', '|')}]`;

export async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString();
}
export const fmtDate = (ts) => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
export const userLink = (name) => { const a = el('a', 'ulink', name); a.href = `/@/${name}`; a.dataset.nav = ''; return a; };
