'use server'

/**
 * Live Game — Server Actions
 *
 * Persists the in-progress board state for an online backgammon game played
 * directly inside a Match. One `LiveGame` row exists per Match and is reset
 * in place for each successive game. Clients sync via Supabase Realtime
 * broadcast on channel `live-game-{id}`, using this row as the source of
 * truth on first load / reconnect.
 *
 * A turn is: (optionally double) → roll → move → end turn. `dice === null`
 * means the player on turn has not rolled yet, which is the only moment they
 * may double. The opening roll is made for the players, so it can't be doubled.
 *
 * Every write is conditional on the row's `updatedAt`, so two requests that
 * race (double tap, two tabs) can never both apply.
 *
 * Authorization: only the two players of the match (player1/player2, matched
 * by `TournamentMember.playerId === SessionUser.id`) may read or act on a
 * live game. Each player is assigned a fixed `Player` color ('white' |
 * 'black') for the current game via `LiveGame.player1Color`, alternating
 * each game.
 */

import { revalidatePath }     from 'next/cache'
import { Prisma }             from '@prisma/client'
import { db }                 from '@/lib/db'
import { requireSessionUser } from '@/lib/session'
import { canViewMatchesOf }   from '@/lib/access'
import { recordGameTx, afterGameRecorded } from '@/lib/match-engine'
import { isCrawfordGame }     from '@/lib/backgammon/crawford'
import {
  createInitialBoard, rollDice, getLegalSequences, applyMove, isSequencePrefix,
  isGameOver, getGameType, opponent,
  type Board, type Player, type Dice, type Move, type GameType,
} from '@/lib/backgammon'
import type { ActionResult } from '@/types'

export interface LiveGameData {
  id:             string
  matchId:        string
  gameNumber:     number
  board:          Board
  turnStartBoard: Board
  currentPlayer:  Player
  dice:           Dice | null
  movesPlayed:    Move[]
  cubeValue:      number
  cubeOwner:      Player | null
  doubleOffer:    Player | null
  player1Color:   Player
  status:         'PLAYING' | 'FINISHED'
  winner:         Player | null
}

type PrismaLiveGame = {
  id: string; matchId: string; gameNumber: number
  board: unknown; turnStartBoard: unknown; currentPlayer: string; dice: unknown; movesPlayed: unknown
  cubeValue: number; cubeOwner: string | null; doubleOffer: string | null
  player1Color: string; status: string; winner: string | null
}

function shape(g: PrismaLiveGame): LiveGameData {
  return {
    id:             g.id,
    matchId:        g.matchId,
    gameNumber:     g.gameNumber,
    board:          g.board as Board,
    turnStartBoard: g.turnStartBoard as Board,
    currentPlayer:  g.currentPlayer as Player,
    dice:           g.dice as Dice | null,
    movesPlayed:    g.movesPlayed as Move[],
    cubeValue:      g.cubeValue,
    cubeOwner:      g.cubeOwner as Player | null,
    doubleOffer:    g.doubleOffer as Player | null,
    player1Color:   g.player1Color as Player,
    status:         g.status as 'PLAYING' | 'FINISHED',
    winner:         g.winner as Player | null,
  }
}

function rollOpening(): { player: Player; dice: Dice } {
  let dice: Dice
  do { dice = rollDice() } while (dice[0] === dice[1])
  return { player: dice[0] > dice[1] ? 'white' : 'black', dice }
}

const matchMemberSelect = {
  id:       true,
  tournamentId: true,
  status:   true,
  targetScore: true,
  player1Id: true,
  player2Id: true,
  player1: { select: { playerId: true } },
  player2: { select: { playerId: true } },
} as const

type MatchForLive = NonNullable<Awaited<ReturnType<typeof loadMatch>>>

async function loadMatch(matchId: string) {
  return db.match.findUnique({ where: { id: matchId }, select: matchMemberSelect })
}

/** The color the given user plays in this game, or null if they're not a participant. */
function colorForUser(match: MatchForLive, player1Color: Player, userId: string): Player | null {
  if (match.player1?.playerId === userId) return player1Color
  if (match.player2?.playerId === userId) return opponent(player1Color)
  return null
}

const STALE = 'The board just changed. Please try again.'

type LiveUpdate = Prisma.LiveGameUpdateManyMutationInput

/** Loads a game and checks that the caller is one of its two players and it is still running. */
async function loadForPlayer(liveGameId: string) {
  const user = await requireSessionUser()
  const row = await db.liveGame.findUnique({ where: { id: liveGameId } })
  if (!row) return { error: 'Game not found.' }
  if (row.status !== 'PLAYING') return { error: 'This game has ended.' }

  const match = await loadMatch(row.matchId)
  if (!match) return { error: 'Match not found.' }

  const live = shape(row)
  const myColor = colorForUser(match, live.player1Color, user.id)
  if (!myColor) return { error: 'You are not a player in this match.' }
  return { live, match, myColor, updatedAt: row.updatedAt }
}

/** Applies `data` only if nobody else changed the game since we read it. */
async function commit(liveGameId: string, updatedAt: Date, data: LiveUpdate): Promise<ActionResult<LiveGameData>> {
  const res = await db.liveGame.updateMany({ where: { id: liveGameId, updatedAt, status: 'PLAYING' }, data })
  if (res.count !== 1) return { success: false, error: STALE }
  return { success: true, data: shape(await db.liveGame.findUniqueOrThrow({ where: { id: liveGameId } })) }
}

function newGameData(player1Color: Player) {
  const { player, dice } = rollOpening()
  const board = createInitialBoard() as object
  return {
    board,
    turnStartBoard: board,
    currentPlayer:  player,
    dice:           dice as unknown as object,
    movesPlayed:    [],
    player1Color,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET OR CREATE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Reads the live game. Spectators only ever read. A player's first visit
 * creates game 1; the next game starts only when a player asks for it
 * (`startNext`), so a refresh never skips past the result of the last one.
 */
export async function getOrCreateLiveGame(
  matchId: string,
  startNext = false,
): Promise<ActionResult<{ liveGame: LiveGameData; myColor: Player | null }>> {
  const user = await requireSessionUser()

  const match = await loadMatch(matchId)
  if (!match || !await canViewMatchesOf(match.tournamentId, user)) {
    return { success: false, error: 'Match not found.' }
  }
  if (match.status !== 'ACTIVE' && match.status !== 'COMPLETED') {
    return { success: false, error: 'This match has not started yet.' }
  }

  const isPlayer = colorForUser(match, 'white', user.id) !== null
  let row = await db.liveGame.findUnique({ where: { matchId } })

  if (!row) {
    if (match.status !== 'ACTIVE') return { success: false, error: 'This match is over.' }
    if (!isPlayer) return { success: false, error: 'The players have not opened the board yet.' }
    // Both players may arrive at once: the unique matchId lets one win, and both read the same row.
    row = await db.liveGame.upsert({
      where:  { matchId },
      update: {},
      create: { matchId, gameNumber: 1, ...newGameData('white') },
    })
  } else if (startNext && isPlayer && row.status === 'FINISHED' && match.status === 'ACTIVE') {
    await db.liveGame.updateMany({
      where: { matchId, status: 'FINISHED', gameNumber: row.gameNumber },
      data:  {
        ...newGameData(row.player1Color === 'white' ? 'black' : 'white'),
        gameNumber:  row.gameNumber + 1,
        cubeValue:   1,
        cubeOwner:   null,
        doubleOffer: null,
        status:      'PLAYING',
        winner:      null,
      },
    })
    row = await db.liveGame.findUniqueOrThrow({ where: { matchId } })
  }

  const liveGame = shape(row)
  return { success: true, data: { liveGame, myColor: colorForUser(match, liveGame.player1Color, user.id) } }
}

// ─────────────────────────────────────────────────────────────────────────────
// FINISH A GAME — feed the result back into the Match
// ─────────────────────────────────────────────────────────────────────────────

/** Ends the live game and scores it in one transaction: both happen or neither does. */
async function finishLiveGame(
  live: LiveGameData,
  match: MatchForLive,
  updatedAt: Date,
  winner: Player,
  gameType: GameType,
  extra: LiveUpdate = {},
): Promise<ActionResult<LiveGameData>> {
  const winnerId = winner === live.player1Color ? match.player1Id : match.player2Id
  if (!winnerId) return { success: false, error: 'This match is missing a player.' }

  try {
    const recorded = await db.$transaction(async tx => {
      const claimed = await tx.liveGame.updateMany({
        where: { id: live.id, updatedAt, status: 'PLAYING' },
        data:  { ...extra, status: 'FINISHED', winner, doubleOffer: null },
      })
      if (claimed.count !== 1) throw new Error(STALE)
      return recordGameTx(tx, { matchId: match.id, winnerId, gameType, cubeValue: live.cubeValue })
    })
    await afterGameRecorded(recorded)
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Could not finish the game.' }
  }

  revalidatePath(`/tournaments/${match.tournamentId}/matches/${match.id}/live`)
  return { success: true, data: shape(await db.liveGame.findUniqueOrThrow({ where: { id: live.id } })) }
}

// ─────────────────────────────────────────────────────────────────────────────
// ROLL
// ─────────────────────────────────────────────────────────────────────────────

export async function rollLiveDice(liveGameId: string): Promise<ActionResult<LiveGameData>> {
  const g = await loadForPlayer(liveGameId)
  if ('error' in g) return { success: false, error: g.error! }
  const { live, myColor, updatedAt } = g
  if (myColor !== live.currentPlayer) return { success: false, error: "It's not your turn." }
  if (live.doubleOffer) return { success: false, error: 'Waiting for an answer to the double.' }
  if (live.dice) return { success: false, error: 'You have already rolled.' }

  return commit(liveGameId, updatedAt, { dice: rollDice() as unknown as object })
}

// ─────────────────────────────────────────────────────────────────────────────
// APPLY A MOVE
// ─────────────────────────────────────────────────────────────────────────────

export async function applyLiveMove(
  liveGameId: string,
  move: Move,
): Promise<ActionResult<LiveGameData>> {
  const g = await loadForPlayer(liveGameId)
  if ('error' in g) return { success: false, error: g.error! }
  const { live, match, myColor, updatedAt } = g
  if (myColor !== live.currentPlayer) return { success: false, error: "It's not your turn." }
  if (live.doubleOffer) return { success: false, error: 'Waiting for an answer to the double.' }
  if (!live.dice) return { success: false, error: 'Roll the dice first.' }

  // Legal sequences are full turns, so they are generated from the turn's start
  // and this turn's moves must be a prefix of one of them.
  const sequences = getLegalSequences(live.turnStartBoard, live.currentPlayer, live.dice)
  const candidate = [...live.movesPlayed, move]
  if (!sequences.some(seq => isSequencePrefix(candidate, seq.moves))) {
    return { success: false, error: 'Illegal move.' }
  }

  const board = applyMove(live.board, live.currentPlayer, move)
  const data: LiveUpdate = { board: board as object, movesPlayed: candidate as unknown as object }

  const winner = isGameOver(board)
  if (winner) return finishLiveGame(live, match, updatedAt, winner, getGameType(board, winner), data)
  return commit(liveGameId, updatedAt, data)
}

// ─────────────────────────────────────────────────────────────────────────────
// END TURN — the opponent then rolls (or doubles) for themselves
// ─────────────────────────────────────────────────────────────────────────────

export async function endLiveTurn(liveGameId: string): Promise<ActionResult<LiveGameData>> {
  const g = await loadForPlayer(liveGameId)
  if ('error' in g) return { success: false, error: g.error! }
  const { live, myColor, updatedAt } = g
  if (myColor !== live.currentPlayer) return { success: false, error: "It's not your turn." }
  if (live.doubleOffer) return { success: false, error: 'Waiting for an answer to the double.' }
  if (!live.dice) return { success: false, error: 'Roll the dice first.' }

  const sequences = getLegalSequences(live.turnStartBoard, live.currentPlayer, live.dice)
  const turnDone = sequences.every(seq =>
    seq.moves.length <= live.movesPlayed.length || !isSequencePrefix(live.movesPlayed, seq.moves),
  )
  if (!turnDone) return { success: false, error: 'You still have moves to play.' }

  return commit(liveGameId, updatedAt, {
    currentPlayer:  opponent(live.currentPlayer),
    dice:           Prisma.DbNull,
    movesPlayed:    [],
    turnStartBoard: live.board as unknown as object,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// UNDO LAST MOVE — replay this turn's moves minus the last one
// ─────────────────────────────────────────────────────────────────────────────

export async function undoLiveMove(liveGameId: string): Promise<ActionResult<LiveGameData>> {
  const g = await loadForPlayer(liveGameId)
  if ('error' in g) return { success: false, error: g.error! }
  const { live, myColor, updatedAt } = g
  if (myColor !== live.currentPlayer) return { success: false, error: "It's not your turn." }
  if (live.movesPlayed.length === 0) return { success: false, error: 'No moves to undo.' }

  const movesPlayed = live.movesPlayed.slice(0, -1)
  let board = live.turnStartBoard
  for (const m of movesPlayed) board = applyMove(board, live.currentPlayer, m)

  return commit(liveGameId, updatedAt, { board: board as object, movesPlayed: movesPlayed as unknown as object })
}

// ─────────────────────────────────────────────────────────────────────────────
// DOUBLING CUBE
// ─────────────────────────────────────────────────────────────────────────────

export async function offerLiveDouble(liveGameId: string): Promise<ActionResult<LiveGameData>> {
  const g = await loadForPlayer(liveGameId)
  if ('error' in g) return { success: false, error: g.error! }
  const { live, match, myColor, updatedAt } = g
  if (myColor !== live.currentPlayer) return { success: false, error: 'You can only double on your own turn.' }
  if (live.doubleOffer) return { success: false, error: 'A double is already pending.' }
  if (live.dice) return { success: false, error: 'You can only double before you roll.' }
  if (live.cubeOwner !== null && live.cubeOwner !== myColor) {
    return { success: false, error: "You don't own the cube." }
  }
  if (live.cubeValue >= 64) return { success: false, error: 'Cube is already at maximum (64).' }

  const games = await db.matchGame.findMany({
    where:   { matchId: match.id },
    orderBy: { gameNumber: 'asc' },
    select:  { winnerId: true, pointsAwarded: true },
  })
  if (isCrawfordGame(match.targetScore, games.map(x => ({ byPlayer1: x.winnerId === match.player1Id, points: x.pointsAwarded })))) {
    return { success: false, error: 'No doubling in this game (Crawford rule): a player is one point from winning.' }
  }

  return commit(liveGameId, updatedAt, { doubleOffer: myColor })
}

export async function respondLiveDouble(
  liveGameId: string,
  accept: boolean,
): Promise<ActionResult<LiveGameData>> {
  const g = await loadForPlayer(liveGameId)
  if ('error' in g) return { success: false, error: g.error! }
  const { live, match, myColor, updatedAt } = g
  if (!live.doubleOffer) return { success: false, error: 'No double is pending.' }
  if (live.doubleOffer === myColor) return { success: false, error: "You can't respond to your own double." }

  if (!accept) return finishLiveGame(live, match, updatedAt, live.doubleOffer, 'NORMAL')
  return commit(liveGameId, updatedAt, { cubeValue: live.cubeValue * 2, cubeOwner: myColor, doubleOffer: null })
}

// ─────────────────────────────────────────────────────────────────────────────
// RESIGN — concede the current game at the current cube value
// ─────────────────────────────────────────────────────────────────────────────

export async function resignLiveGame(liveGameId: string): Promise<ActionResult<LiveGameData>> {
  const g = await loadForPlayer(liveGameId)
  if ('error' in g) return { success: false, error: g.error! }
  return finishLiveGame(g.live, g.match, g.updatedAt, opponent(g.myColor), 'NORMAL')
}
