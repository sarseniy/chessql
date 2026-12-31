import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Chess } from 'chess.js'
import { parseSan, Position } from '../src/chess.ts'

test('legal moves and SAN match chess.js over random games', () => {
  let seed = 1
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  const seen = { castle: 0, enPassant: 0, promotion: 0, mate: 0 }
  for (let game = 0; game < 60; game++) {
    const ours = new Position()
    const theirs = new Chess()
    for (let ply = 0; ply < 300; ply++) {
      const legal = ours.legalMoves()
      const sans = legal.map((m) => ours.san(m, legal))
      const expected = theirs.moves()
      assert.deepEqual([...sans].sort(), expected.map((s) => s.replace(/[+#]/, '')).sort(), theirs.fen())
      assert.equal(ours.inCheck(), theirs.isCheck())
      if (!legal.length) { if (theirs.isCheckmate()) seen.mate++; break }
      if (theirs.isInsufficientMaterial()) break
      sans.forEach((san, i) => assert.equal(parseSan(san, legal), legal[i], san))
      const i = random(legal.length)
      if (sans[i].startsWith('O')) seen.castle++
      if (legal[i].enPassant) seen.enPassant++
      if (legal[i].promotion) seen.promotion++
      theirs.move(sans[i])
      ours.play(legal[i])
    }
  }
  for (const [kind, count] of Object.entries(seen)) assert.ok(count > 0, `random games never reached: ${kind}`)
})

test('perft from the starting position', () => {
  const perft = (line: string[], depth: number): number => {
    const position = new Position()
    for (const san of line) position.play(parseSan(san, position.legalMoves())!)
    const legal = position.legalMoves()
    if (depth === 1) return legal.length
    return legal.reduce((sum, m) => sum + perft([...line, position.san(m, legal)], depth - 1), 0)
  }
  assert.equal(perft([], 3), 8902)
})
