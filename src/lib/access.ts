import { db } from '@/lib/db'
import type { SessionUser } from '@/types'

type Viewer = Pick<SessionUser, 'id' | 'role'>

/** Prisma filter: tournaments this viewer may see results from. */
export function visibleTournamentWhere(viewer: Viewer) {
  if (viewer.role === 'ADMIN') return { deletedAt: null }
  return {
    deletedAt: null,
    OR: [
      { isPrivate: false },
      { isSystem: true },
      { createdById: viewer.id },
      { members: { some: { playerId: viewer.id } } },
    ],
  }
}

/** Public tournaments are open to every member of the club; private ones only to insiders. */
export async function canViewTournament(tournamentId: string, viewer: Viewer): Promise<boolean> {
  const t = await db.tournament.findFirst({
    where:  { id: tournamentId, isSystem: false, ...visibleTournamentWhere(viewer) },
    select: { id: true },
  })
  return !!t
}

/** Same rule for a match, plus 1-on-1 club matches (the hidden system tournament), which are public results. */
export async function canViewMatchesOf(tournamentId: string, viewer: Viewer): Promise<boolean> {
  const t = await db.tournament.findFirst({
    where:  { id: tournamentId, ...visibleTournamentWhere(viewer) },
    select: { id: true },
  })
  return !!t
}
