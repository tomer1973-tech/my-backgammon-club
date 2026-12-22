import type { Prisma } from '@prisma/client'

/** Re-derives every member's cached wins/losses/points from the completed matches. */
export async function rebuildStandings(tx: Prisma.TransactionClient, tournamentId: string) {
  const [t, members, matches] = await Promise.all([
    tx.tournament.findUniqueOrThrow({ where: { id: tournamentId }, select: { pointsPerWin: true } }),
    tx.tournamentMember.findMany({ where: { tournamentId }, select: { id: true, pointsAdjustment: true } }),
    tx.match.findMany({
      where:  { tournamentId, status: 'COMPLETED', winnerId: { not: null } },
      select: { winnerId: true, player1Id: true, player2Id: true },
    }),
  ])
  for (const m of members) {
    const wins   = matches.filter(x => x.winnerId === m.id).length
    const losses = matches.filter(x => x.winnerId !== m.id && (x.player1Id === m.id || x.player2Id === m.id)).length
    await tx.tournamentMember.update({
      where: { id: m.id },
      data:  { wins, losses, points: wins * t.pointsPerWin + m.pointsAdjustment },
    })
  }
}
