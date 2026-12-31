// Turns bytes into legal chess games and back.
//
// In a position with k candidate moves, choosing one of them carries log2(k) bits. Rounding
// that down to whole bits wastes a lot, so this uses arithmetic coding instead: the data is
// read as one long binary fraction in [0, 1), every move picks the k-th of the current
// interval the fraction falls into, and the interval shrinks to that slice. The decoder
// replays the moves, rebuilds the interval, and outputs the bytes every number in it shares.

import { type Move, parseSan, Position } from './chess.ts'

/** Lichess keeps at most 600 plies of a study chapter. */
export const MAX_PLIES = 600

/** Moves in one game, variations included. Lichess lets a chapter grow to 3000. */
export const MAX_MOVES = 3000

/** More bytes than any game can hold. */
export const WINDOW = 2560

/** A sequence of moves. The first line of a game is its main line, the others are variations. */
export interface Line {
  /** How many moves of the main line come before it. */
  at: number
  /** Moves in SAN. */
  moves: string[]
}

/**
 * The moves that may carry data. Captures are avoided while there are enough quiet moves:
 * a full board has more legal moves, and random play that keeps its pieces rarely ends early.
 * Together that nearly doubles the bytes stored per game.
 */
function candidates(legal: Move[]): Move[] {
  const quiet = legal.filter((m) => !m.captured)
  return quiet.length >= 8 ? quiet : legal
}

/** The interval [low / range, (low + 1) / range) after some moves. */
class Interval {
  low = 0n
  range = 1n
  bits = 0

  narrow(index: number, count: number): void {
    this.low = this.low * BigInt(count) + BigInt(index)
    this.range *= BigInt(count)
    this.bits += Math.log2(count)
  }

  /** The leading bytes that every fraction in the interval has in common. */
  bytes(): Buffer {
    for (let n = Math.floor(this.bits / 8 + 1e-6); n > 0; n--) {
      const scale = 1n << BigInt(8 * n)
      const first = (this.low * scale) / this.range
      const last = ((this.low + 1n) * scale - 1n) / this.range
      if (first === last) return Buffer.from(first.toString(16).padStart(2 * n, '0'), 'hex')
    }
    return Buffer.alloc(0)
  }
}

export interface EncodedGame {
  lines: Line[]
  /** How the main line ends. */
  result: '1-0' | '0-1' | '1/2-1/2' | '*'
  /** How many bytes of the input this game holds. */
  bytes: number
}

/**
 * Plays one game that stores as many leading bytes of `data` as fit.
 *
 * What does not fit into the main line goes on in variations: one that replaces its first move,
 * one that replaces its second move, and so on.
 *
 * About one random line in ten ends in checkmate, and a very early one leaves few places for
 * variations. So the data is preceded by a byte that means nothing: a different one gives a
 * different game.
 */
export function encodeGame(data: Uint8Array): EncodedGame {
  let best: EncodedGame | undefined
  for (let salt = 0; salt < 256; salt++) {
    const game = play(Buffer.concat([Buffer.from([salt]), data.subarray(0, WINDOW - 2)]))
    if (!best || game.bytes > best.bytes) best = game
    if (best.bytes === data.length || best.bytes >= 1024) return best
  }
  if (best!.bytes < Math.min(data.length, 64)) throw new Error('every game ended before it could hold much data')
  return best!
}

function play(data: Uint8Array): EncodedGame {
  // 0x80 after the data keeps the fraction off byte boundaries, where the interval would
  // straddle two values for ever and the last byte would never become certain.
  const window = Buffer.alloc(data.length + 8)
  window[data.length] = 0x80
  window.set(data)
  const shift = BigInt(8 * window.length)
  const mask = (1n << shift) - 1n
  let fraction = BigInt('0x' + window.toString('hex'))

  const interval = new Interval()
  const main: Move[] = []
  const lines: Line[] = []
  let result: EncodedGame['result'] = '*'
  let total = 0
  const full = () => total === MAX_MOVES || (interval.bits >= 8 * data.length && interval.bytes().length >= data.length)

  for (let at = 0; !full() && (at === 0 || at <= main.length); at++) {
    // The first round plays the main line, round n + 1 the variation that replaces its nth move.
    const variation = at > 0
    const start = variation ? at - 1 : 0
    const position = new Position()
    for (const move of main.slice(0, start)) position.play(move)
    const moves: string[] = []
    for (;;) {
      const legal = position.legalMoves()
      const check = moves.length > 0 && position.inCheck()
      if (check) moves[moves.length - 1] += legal.length ? '+' : '#'
      if (!legal.length || position.insufficientMaterial()) {
        if (!variation) result = legal.length || !check ? '1/2-1/2' : position.whiteToMove ? '0-1' : '1-0'
        break
      }
      if (start + moves.length === MAX_PLIES || full()) break

      let options = candidates(legal)
      if (variation && !moves.length) options = without(options, main[start])
      if (!options.length) break
      fraction *= BigInt(options.length)
      const move = options[Number(fraction >> shift)]
      fraction &= mask
      interval.narrow(options.indexOf(move), options.length)
      moves.push(position.san(move, legal))
      if (!variation) main.push(move)
      position.play(move)
      total++
    }
    if (moves.length) lines.push({ at: start, moves })
  }
  return { lines, result, bytes: Math.max(0, Math.min(interval.bytes().length, data.length) - 1) }
}

const without = (moves: Move[], taken: Move) =>
  moves.filter((m) => m.from !== taken.from || m.to !== taken.to || m.promotion !== taken.promotion)

/** Returns the bytes a game holds, or undefined if this encoder cannot have produced it. */
export function decodeGame(lines: Line[]): Buffer | undefined {
  const interval = new Interval()
  const main: Move[] = []
  for (const [i, { at, moves }] of lines.entries()) {
    if (i ? !(at >= 0 && at < main.length) : at !== 0) return undefined
    const position = new Position()
    for (const move of main.slice(0, at)) position.play(move)
    for (const [n, san] of moves.entries()) {
      const legal = position.legalMoves()
      const move = parseSan(san, legal)
      if (!move) return undefined
      let options = candidates(legal)
      if (i && !n) options = without(options, main[at])
      const index = options.indexOf(move)
      if (index < 0) return undefined
      interval.narrow(index, options.length)
      if (!i) main.push(move)
      position.play(move)
    }
  }
  return interval.bytes().subarray(1)
}
