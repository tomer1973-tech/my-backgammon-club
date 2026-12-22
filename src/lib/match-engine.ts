import { revalidatePath }  from 'next/cache'
import type { Prisma }     from '@prisma/client'
import { db }              from '@/lib/db'
import { applyEloIfRated } from '@/lib/elo'
import { GAME_TYPE_MULTIPLIER, type GameType } from '@/types'

/**
 * Match scoring core. Deliberately NOT a 'use server' module: every export of
 * those files is a public endpoint, and nothing here checks who is calling.
 * Callers must authorize first.
 */

export interface RecordedGame {
  matchId:       string
  tournamentId:  string
  matchComplete: boolean
  winnerId:      string | null
}

export async function recordGameTx(
  tx: Prisma.TransactionClient,
  input: { matchId: string; winnerId: string; gameType: GameType; cubeValue?: number },
): Promise<RecordedGame> {
  const { matchId, winnerId, gameType } = input
  const match = await tx.match.findUnique({
    where:   { id: matchId },
    include: { tournament: { select: { pointsPerWin: true } } },
  })
  if (!match) throw new Error('Match not found.')
  if (match.status !== 'ACTIVE') throw new Error('Match is not active.')
  if (!match.player1Id || !match.player2Id) throw new Error('This match is still waiting for both players.')
  if (winnerId !== match.player1Id && winnerId !== match.player2Id) {
    throw new Error('Winner must be one of the two players.')
  }

  const loserId       = winnerId === match.player1Id ? match.player2Id : match.player1Id
  const cubeValue     = input.cubeValue ?? match.cubeValue
  const pointsAwarded = cubeValue * GAME_TYPE_MULTIPLIER[gameType]
  const isP1Win       = winnerId === match.player1Id
  const player1Score  = match.player1Score + (isP1Win ? pointsAwarded : 0)
  const player2Score  = match.player2Score + (isP1Win ? 0 : pointsAwarded)
  const matchComplete = Math.max(player1Score, player2Score) >= match.targetScore

  // Conditional on the scores we just read, so a double submit can't count twice.
  const claimed = await tx.match.updateMany({
    where: { id: matchId, status: 'ACTIVE', player1Score: match.player1Score, player2Score: match.player2Score },
    data:  {
      player1Score,
      player2Score,
      cubeValue:   1,
      cubeOwnerId: null,
      ...(matchComplete ? {
        status:      'COMPLETED' as const,
        winnerId,
        completedAt: new Date(),
        duration:    match.startedAt ? Math.round((Date.now() - match.startedAt.getTime()) / 1000) : null,
      } : {}),
    },
  })
  if (claimed.count !== 1) throw new Error('This match was just updated. Please refresh and try again.')

  const gameNumber = await tx.matchGame.count({ where: { matchId } }) + 1
  await tx.matchGame.create({
    data: { matchId, gameNumber, winnerId, loserId, cubeValue, gameType, pointsAwarded },
  })

  if (matchComplete) {
    await tx.tournamentMember.update({
      where: { id: winnerId },
      data:  { wins: { increment: 1 }, points: { increment: match.tournament.pointsPerWin } },
    })
    await tx.tournamentMember.update({ where: { id: loserId }, data: { losses: { increment: 1 } } })
  }

  return { matchId, tournamentId: match.tournamentId, matchComplete, winnerId: matchComplete ? winnerId : null }
}

/** Follow-up once the recording transaction has committed: bracket, rating, page caches. */
export async function afterGameRecorded(r: RecordedGame): Promise<void> {
  if (r.matchComplete) {
    await advanceBracketWinner(r.matchId)
    await applyEloIfRated(r.matchId)
    revalidatePath(`/tournaments/${r.tournamentId}/matches`)
  }
  revalidatePath(`/tournaments/${r.tournamentId}/matches/${r.matchId}`)
  revalidatePath(`/tournaments/${r.tournamentId}/standings`)
}

/** Moves the winner of a finished bracket match into its next match. No-op otherwise. */
async function advanceBracketWinner(matchId: string): Promise<void> {
  const m = await db.match.findUnique({
    where:  { id: matchId },
    select: { status: true, winnerId: true, nextMatchId: true, nextMatchSlot: true },
  })
  if (!m || m.status !== 'COMPLETED' || !m.winnerId || !m.nextMatchId || !m.nextMatchSlot) return
  await db.match.update({
    where: { id: m.nextMatchId },
    data:  m.nextMatchSlot === 1 ? { player1Id: m.winnerId } : { player2Id: m.winnerId },
  })
}
