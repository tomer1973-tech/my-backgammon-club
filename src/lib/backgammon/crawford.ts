/**
 * Crawford rule: in the first game after a player comes within one point of
 * winning the match, nobody may double. Later games are unrestricted.
 *
 * `games` are the finished games of the match, oldest first.
 */
export function isCrawfordGame(
  targetScore: number,
  games: { byPlayer1: boolean; points: number }[],
): boolean {
  const matchPoint = targetScore - 1
  let p1 = 0, p2 = 0
  let before = p1 === matchPoint || p2 === matchPoint   // true from the start of a 1-point match
  if (games.length === 0) return before
  for (let i = 0; i < games.length; i++) {
    before = p1 === matchPoint || p2 === matchPoint
    if (games[i].byPlayer1) p1 += games[i].points
    else p2 += games[i].points
  }
  return !before && (p1 === matchPoint || p2 === matchPoint)
}
