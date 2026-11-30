// Pure rules engine for Jamaican dominoes (double-six, 4 players, 7 tiles each, no boneyard).
// Two modes:
//   cutthroat — every player for themselves
//   partner   — seats 0+2 vs 1+3 (partners sit across from each other)
// No I/O, no timers: the server, bots and tests all drive this same code.
//
// Seats 0..3 are arranged counter-clockwise, so "next player" is always (seat + 1) % 4.
// Scores are kept per *team*. In cut-throat each seat is its own team, so team index === seat.

export const SEATS = 4;
export const HAND_SIZE = 7;

export const MODES = ['cutthroat', 'partner'];

export const DEFAULT_RULES = {
  mode: 'cutthroat',
  target: 6,        // first to this many points wins the match
  oapt: true,       // cut-throat only — "One All Play Two": at 1-1-1-1 the next hand is worth 2 and losers go back to 0
  turnSeconds: 30,  // server move clock; on timeout the server auto-plays (0 = off)
};

// ---------- tiles ----------
export const tileId = ([a, b]) => `${a}-${b}`;
export const parseTile = (id) => id.split('-').map(Number);
export const pips = ([a, b]) => a + b;
export const isDouble = ([a, b]) => a === b;

export function fullSet() {
  const tiles = [];
  for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++) tiles.push([a, b]);
  return tiles; // 28 tiles
}

export function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const byValue = (x, y) => x[0] - y[0] || x[1] - y[1];
const handPips = (hand) => hand.reduce((s, t) => s + pips(t), 0);

// ---------- match ----------
export const teamsFor = (mode) => (mode === 'partner' ? [[0, 2], [1, 3]] : [[0], [1], [2], [3]]);
export const teamOf = (match, seat) => match.teams.findIndex((t) => t.includes(seat));

export function createMatch(rules = {}) {
  const r = { ...DEFAULT_RULES, ...rules };
  if (!MODES.includes(r.mode)) throw new Error(`Unknown mode ${r.mode}`);
  const teams = teamsFor(r.mode);
  return {
    rules: r,
    teams,
    scores: Array(teams.length).fill(0),
    handNo: 0,
    nextPoser: null, // null => whoever holds [6-6] must pose it
    handValue: 1,
    hand: null,
    winner: null,
    sixLove: false,
    history: [],
  };
}

// presetHands: optional [[tileId x7] x4] when players drew their own tiles from the table.
export function startHand(match, rng = Math.random, presetHands = null) {
  if (match.winner != null) throw new Error('Match is over');
  let hands;
  if (presetHands) {
    hands = presetHands.map((h) => h.map(parseTile).sort(byValue));
    const all = hands.flat().map(tileId);
    if (hands.some((h) => h.length !== HAND_SIZE) || new Set(all).size !== 28) throw new Error('Bad deal');
  } else {
    const deck = shuffle(fullSet(), rng);
    hands = Array.from({ length: SEATS }, (_, s) => deck.slice(s * HAND_SIZE, (s + 1) * HAND_SIZE).sort(byValue));
  }

  const mustPose = match.nextPoser == null ? '6-6' : null;
  const poser = mustPose
    ? hands.findIndex((h) => h.some((t) => tileId(t) === '6-6'))
    : match.nextPoser;

  match.handNo += 1;
  match.hand = {
    no: match.handNo,
    hands,
    dealt: hands.map((h) => h.map(tileId)), // kept for replays
    line: [],       // [{tile:[l,r], seat, double}] in left→right display order
    ends: null,     // [leftPip, rightPip]
    turn: poser,
    poser,
    mustPose,
    value: match.handValue,
    log: [],        // [{seat, type:'play'|'pass', tile?, side?, auto?}]
    over: false,
    result: null,
  };
  return match.hand;
}

// Moves a seat could make on the current layout, regardless of whose turn it is.
function movesFor(hand, seat) {
  const moves = [];
  for (const t of hand.hands[seat]) {
    const id = tileId(t);
    if (!hand.ends) {
      if (!hand.mustPose || hand.mustPose === id) moves.push({ tile: id, side: 'L' });
      continue;
    }
    const [L, R] = hand.ends;
    if (t.includes(L)) moves.push({ tile: id, side: 'L' });
    if (t.includes(R)) moves.push({ tile: id, side: 'R' });
  }
  return moves;
}

export function legalMoves(hand, seat) {
  if (!hand || hand.over || hand.turn !== seat) return [];
  return movesFor(hand, seat);
}

export function play(match, seat, tile, side) {
  const hand = match.hand;
  if (!legalMoves(hand, seat).some((m) => m.tile === tile && m.side === side)) {
    throw new Error('Illegal move');
  }
  const t = parseTile(tile);
  hand.hands[seat] = hand.hands[seat].filter((x) => tileId(x) !== tile);

  const entry = { seat, double: isDouble(t) };
  if (!hand.ends) {
    entry.tile = t;
    hand.ends = [t[0], t[1]];
    hand.line.push(entry);
  } else if (side === 'L') {
    const L = hand.ends[0];
    const outer = t[0] === L ? t[1] : t[0];
    entry.tile = [outer, L];
    hand.ends[0] = outer;
    hand.line.unshift(entry);
  } else {
    const R = hand.ends[1];
    const outer = t[0] === R ? t[1] : t[0];
    entry.tile = [R, outer];
    hand.ends[1] = outer;
    hand.line.push(entry);
  }
  hand.log.push({ seat, type: 'play', tile, side });

  if (hand.hands[seat].length === 0) {
    return finishHand(match, { type: 'domino', winner: seat, team: teamOf(match, seat) });
  }
  if (hand.hands.every((_, s) => movesFor(hand, s).length === 0)) {
    return finishHand(match, blockedResult(match));
  }
  hand.turn = (seat + 1) % SEATS;
  return null;
}

export function pass(match, seat) {
  const hand = match.hand;
  if (!hand || hand.over || hand.turn !== seat) throw new Error('Not your turn');
  if (legalMoves(hand, seat).length) throw new Error('You have a legal move — passing is not allowed');
  hand.log.push({ seat, type: 'pass' });
  hand.turn = (seat + 1) % SEATS;
}

// Locked board: the team with the fewest pips left wins (a team's pips = all its players' tiles).
// A tie means nobody scores (house rule; change here if your table differs).
// The player who poses next is the lowest-pip player on the winning team.
function blockedResult(match) {
  const counts = match.hand.hands.map(handPips);
  const teamPips = match.teams.map((t) => t.reduce((s, seat) => s + counts[seat], 0));
  const min = Math.min(...teamPips);
  const lowest = teamPips.flatMap((c, i) => (c === min ? [i] : []));
  if (lowest.length > 1) return { type: 'block', winner: null, team: null, teamPips, tied: lowest };
  const team = lowest[0];
  const winner = match.teams[team].reduce((best, s) => (counts[s] < counts[best] ? s : best));
  return { type: 'block', winner, team, teamPips };
}

function finishHand(match, result) {
  const hand = match.hand;
  const { scores, rules } = match;
  hand.over = true;
  hand.result = { ...result, pipCounts: hand.hands.map(handPips), points: 0 };

  if (result.winner == null) {
    match.nextPoser = hand.poser; // drawn block: same player poses again, hand value carries over
  } else {
    const t = result.team;
    if (hand.value === 2) {
      scores.fill(0);   // One All Play Two: winner takes 2, everyone else resets
      scores[t] = 2;
    } else {
      scores[t] += 1;
    }
    hand.result.points = hand.value;
    match.nextPoser = result.winner; // hand winner poses the next hand with any tile
    const oapt = rules.oapt && rules.mode === 'cutthroat';
    match.handValue = oapt && scores.every((s) => s === 1) ? 2 : 1;
    if (scores[t] >= rules.target) {
      match.winner = t; // winning team index (=== seat in cut-throat)
      match.sixLove = scores.every((s, i) => i === t || s === 0);
    }
  }
  match.history.push({
    no: hand.no, result: hand.result, scores: [...scores],
    // everything needed to replay the hand move by move
    dealt: hand.dealt, poser: hand.poser, mustPose: hand.mustPose, value: hand.value, log: hand.log,
  });
  return hand.result;
}

// ---------- bots ----------
// Simple, decent heuristic: dump the heaviest tile; prefer doubles (they're hardest to place later).
export function botMove(hand, seat) {
  const moves = legalMoves(hand, seat);
  if (!moves.length) return null;
  const score = (m) => { const t = parseTile(m.tile); return pips(t) + (isDouble(t) ? 4 : 0); };
  return moves.reduce((best, m) => (score(m) > score(best) ? m : best));
}

// ---------- views ----------
// What a given seat is allowed to see. seat = -1 for spectators.
// Opponents' tiles stay hidden until the hand is over (no cheating via devtools).
export function viewFor(match, seat) {
  const h = match.hand;
  return {
    rules: match.rules,
    mode: match.rules.mode,
    teams: match.teams,
    scores: match.scores,
    handNo: match.handNo,
    handValue: match.handValue,
    winner: match.winner,
    sixLove: match.sixLove,
    history: match.history.map((x) => ({ no: x.no, type: x.result.type, winner: x.result.winner, team: x.result.team, scores: x.scores })),
    hand: h && {
      no: h.no,
      line: h.line,
      ends: h.ends,
      turn: h.turn,
      poser: h.poser,
      mustPose: h.mustPose,
      value: h.value,
      log: h.log,
      over: h.over,
      result: h.result,
      counts: h.hands.map((x) => x.length),
      mine: seat >= 0 ? h.hands[seat].map(tileId) : null,
      legal: seat >= 0 ? legalMoves(h, seat) : [],
      revealed: h.over ? h.hands.map((x) => x.map(tileId)) : null,
    },
  };
}

// ---------- replays ----------
// Rebuilds every position of a recorded hand by re-running the real rules.
// Returns frames: [{ line, ends, hands, move }] — frame 0 is the deal.
export function replayHand(rules, rec) {
  const m = createMatch(rules);
  m.hand = {
    no: rec.no, hands: rec.dealt.map((h) => h.map(parseTile)), dealt: rec.dealt, line: [], ends: null,
    turn: rec.poser, poser: rec.poser, mustPose: rec.mustPose, value: rec.value, log: [], over: false, result: null,
  };
  const snap = (move) => ({
    line: m.hand.line.map((x) => ({ ...x, tile: [...x.tile] })),
    ends: m.hand.ends && [...m.hand.ends],
    hands: m.hand.hands.map((h) => h.map(tileId)),
    move,
  });
  const frames = [snap(null)];
  for (const mv of rec.log) {
    if (mv.type === 'pass') pass(m, mv.seat); else play(m, mv.seat, mv.tile, mv.side);
    frames.push(snap(mv));
  }
  return frames;
}

// ---------- winning slams ----------
// 0 = normal play, 1 = slam (any move), 2 = double, 3 = triple (only on the winning, last tile),
// 4 = quadruple: winning tile AND the three moves just before it were all passes by the others
// (you went round the whole board with everyone knocking).
export function maxSlam(hand, seat) {
  if (!hand || hand.over || hand.turn !== seat) return 0;
  if (hand.hands[seat].length !== 1) return 1;
  const last3 = hand.log.slice(-3);
  const allPassed = last3.length === 3 && last3.every((m) => m.type === 'pass' && m.seat !== seat);
  return allPassed ? 4 : 3;
}
