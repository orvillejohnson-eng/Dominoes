// Elo-style ratings adapted to 4-player dominoes.
//   Partners:   each team is rated at its average; a normal 2-player Elo update applied to both partners.
//   Cut Throat: the winner "beat" each of the 3 others (pairwise Elo, K split three ways);
//               losers don't trade points with each other.
// New players move faster (K=48 for their first 10 games, then 24).
export const START = 1500;
const expected = (a, b) => 1 / (1 + 10 ** ((b - a) / 400));
const kFor = (games) => (games < 10 ? 48 : 24);

// players: [{ rating, games }] by seat; teams: [[seats]]; winnerTeam: index
// returns per-seat rating change (rounded to 0.1)
export function ratingChanges(mode, players, teams, winnerTeam) {
  const delta = players.map(() => 0);
  if (mode === 'partner') {
    const avg = teams.map((t) => t.reduce((s, i) => s + players[i].rating, 0) / t.length);
    teams.forEach((t, ti) => {
      const score = ti === winnerTeam ? 1 : 0;
      const e = expected(avg[ti], avg[1 - ti]);
      for (const i of t) delta[i] = kFor(players[i].games) * (score - e);
    });
  } else {
    const w = teams[winnerTeam][0];
    players.forEach((p, i) => {
      if (i === w) return;
      const e = expected(players[w].rating, p.rating);
      delta[w] += (kFor(players[w].games) / 3) * (1 - e);
      delta[i] += (kFor(p.games) / 3) * (0 - (1 - e));
    });
  }
  return delta.map((d) => Math.round(d * 10) / 10);
}
