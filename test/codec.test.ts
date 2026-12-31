import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { Chess } from 'chess.js'
import { decodeGame, encodeGame, MAX_MOVES, MAX_PLIES } from '../src/codec.ts'
import { formatPgn, parsePgn } from '../src/journal.ts'

const noise = (label: string, length: number) => {
  const blocks = []
  for (let i = 0; i * 32 < length; i++) blocks.push(createHash('sha256').update(`${label}:${i}`).digest())
  return Buffer.concat(blocks).subarray(0, length)
}

test('short messages survive a round trip', () => {
  const samples = [Buffer.from('hello world!'), Buffer.alloc(40), Buffer.alloc(40, 0xff), Buffer.from([0x40]), Buffer.from([0x80, 0])]
  for (let n = 1; n < 60; n++) samples.push(noise(`short${n}`, n))
  for (const data of samples) {
    const game = encodeGame(data)
    assert.equal(game.bytes, data.length)
    assert.deepEqual(decodeGame(game.lines)!.subarray(0, data.length), data)
  }
})

test('long data fills a game, which chess.js accepts as legal', () => {
  let total = 0
  for (let i = 0; i < 8; i++) {
    const data = noise(`long${i}`, 2500)
    const game = encodeGame(data)
    assert.ok(game.lines.every(({ at, moves }) => at + moves.length <= MAX_PLIES))
    assert.ok(game.lines.reduce((sum, { moves }) => sum + moves.length, 0) <= MAX_MOVES)
    const [parsed] = parsePgn(formatPgn('a', 'b', game.lines, game.result))
    assert.deepEqual(parsed.lines, game.lines)
    assert.deepEqual(decodeGame(game.lines)!.subarray(0, game.bytes), data.subarray(0, game.bytes))
    for (const { at, moves } of game.lines) {
      const referee = new Chess()
      for (const san of game.lines[0].moves.slice(0, at)) referee.move(san)
      for (const san of moves) assert.equal(referee.move(san).san, san)
    }
    total += game.bytes
  }
  assert.ok(total / 8 > 1500, `only ${total / 8} bytes per game`)
})

test('games that would end in an early mate are replayed', () => {
  // Without the salt, about 1 game in 400 held less than the 9 bytes a journal header needs.
  for (let i = 0; i < 3000; i++) assert.ok(encodeGame(noise(`mate${i}`, 64)).bytes === 64, `sample ${i}`)
})

test('a human game is not mistaken for data', () => {
  assert.equal(decodeGame(parsePgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Bxc6')[0].lines), undefined)
  assert.equal(decodeGame(parsePgn('1. e4 (1. d4 d5 (1... Nf6 2. c4)) 1... e5 *')[0].lines), undefined)
})
