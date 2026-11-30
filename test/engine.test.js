import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fullSet, createMatch, startHand, legalMoves, play, pass, botMove, viewFor, tileId,
} from '../server/engine.js';

// Deterministic RNG so failures are reproducible
const seeded = (seed) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);

test('double-six set has 28 unique tiles', () => {
  const ids = fullSet().map(tileId);
  assert.equal(ids.length, 28);
  assert.equal(new Set(ids).size, 28);
});

test('deal: 7 each, no boneyard, 6-6 holder must pose 6-6', () => {
  const m = createMatch();
  const h = startHand(m, seeded(1));
  assert.deepEqual(h.hands.map((x) => x.length), [7, 7, 7, 7]);
  assert.ok(h.hands[h.poser].some((t) => tileId(t) === '6-6'));
  assert.deepEqual(legalMoves(h, h.poser), [{ tile: '6-6', side: 'L' }]);
  assert.deepEqual(legalMoves(h, (h.poser + 1) % 4), []); // not their turn
});

test('cannot pass while holding a legal tile', () => {
  const m = createMatch();
  const h = startHand(m, seeded(2));
  assert.throws(() => pass(m, h.poser), /legal move/);
});

test('ends update correctly and illegal moves are rejected', () => {
  const m = createMatch();
  const h = startHand(m, seeded(3));
  play(m, h.poser, '6-6', 'L');
  assert.deepEqual(h.ends, [6, 6]);
  const seat = h.turn;
  const bad = h.hands[seat].find((t) => !t.includes(6));
  if (bad) assert.throws(() => play(m, seat, tileId(bad), 'L'), /Illegal/);
});

test('views hide opponents\' tiles until the hand ends', () => {
  const m = createMatch();
  startHand(m, seeded(4));
  const v = viewFor(m, 0);
  assert.equal(v.hand.mine.length, 7);
  assert.equal(v.hand.revealed, null);
  assert.ok(!JSON.stringify(v).includes('"hands"'));
  assert.equal(viewFor(m, -1).hand.mine, null);
});

for (const mode of ['cutthroat', 'partner']) test(`${mode}: 1000 bot matches finish with consistent state`, () => {
  for (let g = 0; g < 1000; g++) {
    const rng = seeded(g + 100);
    const m = createMatch({ turnSeconds: 0, mode });
    let hands = 0;
    while (m.winner == null) {
      const h = startHand(m, rng);
      hands++;
      while (!h.over) {
        const mv = botMove(h, h.turn);
        if (mv) play(m, h.turn, mv.tile, mv.side); else pass(m, h.turn);
        // tile conservation: line + all hands == 28
        assert.equal(h.line.length + h.hands.reduce((s, x) => s + x.length, 0), 28);
        // adjacent tiles in the line must match
        for (let i = 1; i < h.line.length; i++) assert.equal(h.line[i - 1].tile[1], h.line[i].tile[0]);
      }
      assert.ok(hands < 500, 'match should terminate');
    }
    assert.ok(m.scores[m.winner] >= 6);
    if (m.sixLove) assert.equal(m.scores.filter((s) => s > 0).length, 1);
  }
});

// Board where seat 0's play locks the game: team pips decide the partner result.
function lockingMatch(mode) {
  const m = createMatch({ mode });
  m.hand = {
    no: 1, line: [{ tile: [2, 5], seat: 3, double: false }], ends: [2, 5], turn: 0, poser: 0, mustPose: null,
    value: 1, log: [], over: false, result: null,
    hands: [[[2, 5], [3, 3]], [[6, 6], [6, 4]], [[0, 0], [0, 1]], [[1, 1]]],
  };
  m.handNo = 1;
  play(m, 0, '2-5', 'L'); // ends become 5|5 and nobody holds a 5
  return m;
}

test('partner: teams are 0+2 vs 1+3 and a lock is won on combined team pips', () => {
  const m = lockingMatch('partner');
  const r = m.hand.result;
  assert.deepEqual(m.teams, [[0, 2], [1, 3]]);
  assert.equal(r.type, 'block');
  assert.deepEqual(r.teamPips, [7, 24]);
  assert.equal(r.team, 0);
  assert.equal(r.winner, 2);          // lowest-pip player on the winning team poses next
  assert.deepEqual(m.scores, [1, 0]);
  assert.equal(m.nextPoser, 2);
});

test('cut-throat: same lock is won by the single lowest player', () => {
  const m = lockingMatch('cutthroat');
  assert.equal(m.hand.result.winner, 2);
  assert.deepEqual(m.scores, [0, 0, 1, 0]);
});

test('partner: going out scores for the whole team, first team to 6 wins', () => {
  const m = createMatch({ mode: 'partner', turnSeconds: 0 });
  const rng = seeded(7);
  while (m.winner == null) {
    const h = startHand(m, rng);
    while (!h.over) { const mv = botMove(h, h.turn); if (mv) play(m, h.turn, mv.tile, mv.side); else pass(m, h.turn); }
    if (h.result.type === 'domino') assert.equal(h.result.team, h.result.winner % 2);
  }
  assert.equal(m.scores.length, 2);
  assert.equal(m.scores[m.winner], 6);
  assert.equal(m.handValue, 1); // One-All-Play-Two never applies to partners
});

test('preset deal (players drew their own tiles) and slam levels', async () => {
  const { maxSlam } = await import('../server/engine.js');
  const ids = fullSet().map(tileId);
  const preset = [ids.slice(0, 7), ids.slice(7, 14), ids.slice(14, 21), ids.slice(21)];
  const m = createMatch();
  const h = startHand(m, Math.random, preset);
  assert.deepEqual(h.hands.map((x) => x.length), [7, 7, 7, 7]);
  assert.ok(h.hands[h.poser].some((t) => tileId(t) === '6-6'));
  assert.equal(maxSlam(h, h.poser), 1);
  assert.throws(() => startHand(createMatch(), Math.random, [ids.slice(0, 7), ids.slice(0, 7), ids.slice(14, 21), ids.slice(21)]), /Bad deal/);
  // one tile left => double/triple allowed; after three passes by the others => quadruple
  h.hands[0] = [[1, 2]]; h.turn = 0; h.log = [{ seat: 1, type: 'pass' }, { seat: 2, type: 'pass' }, { seat: 3, type: 'pass' }];
  assert.equal(maxSlam(h, 0), 4);
  h.log[1] = { seat: 2, type: 'play', tile: '0-0', side: 'L' };
  assert.equal(maxSlam(h, 0), 3);
});
