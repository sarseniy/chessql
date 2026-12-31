// A small, fast chess move generator.
//
// Every byte the database stores costs a few plies, and every ply needs the full list of
// legal moves, so this is the hot loop of the whole server. The board is a 0x88 mailbox:
// squares are 0..127 with a1 = 0, h1 = 7, a8 = 112, and `sq & 0x88` means "off the board".

const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6
const LETTERS = ' PNBRQK'
const BLACK = 8 // piece = type | colour

const KNIGHT_STEPS = [-33, -31, -18, -14, 14, 18, 31, 33]
const DIAGONALS = [-17, -15, 15, 17]
const STRAIGHTS = [-16, -1, 1, 16]
const ALL_STEPS = [...DIAGONALS, ...STRAIGHTS]
const STEPS = [[], [], KNIGHT_STEPS, DIAGONALS, STRAIGHTS, ALL_STEPS, ALL_STEPS]

const A1 = 0, E1 = 4, H1 = 7, A8 = 112, E8 = 116, H8 = 119
// Castling rights: 1 = K, 2 = Q, 4 = k, 8 = q. A move touching one of these squares loses them.
const RIGHTS_LOST = new Uint8Array(128)
RIGHTS_LOST[A1] = 2; RIGHTS_LOST[E1] = 3; RIGHTS_LOST[H1] = 1
RIGHTS_LOST[A8] = 8; RIGHTS_LOST[E8] = 12; RIGHTS_LOST[H8] = 4

export interface Move {
  from: number
  to: number
  /** Type of the piece that moves. */
  piece: number
  /** Piece captured, 0 if none. */
  captured: number
  /** Type to promote to, 0 if none. */
  promotion: number
  enPassant: boolean
}

const squareName = (sq: number) => 'abcdefgh'[sq & 7] + ((sq >> 4) + 1)

export class Position {
  private board = new Uint8Array(128)
  private kings = [E1, E8]
  private turn = 0 // 0 = white, BLACK = black
  private castling = 15
  private epSquare = -1

  constructor() {
    const back = [ROOK, KNIGHT, BISHOP, QUEEN, KING, BISHOP, KNIGHT, ROOK]
    for (let file = 0; file < 8; file++) {
      this.board[file] = back[file]
      this.board[16 + file] = PAWN
      this.board[96 + file] = PAWN | BLACK
      this.board[112 + file] = back[file] | BLACK
    }
  }

  get whiteToMove(): boolean {
    return this.turn === 0
  }

  /** Legal moves in a fixed order: by origin square, then destination, then promotion piece. */
  legalMoves(): Move[] {
    const moves = this.pseudoMoves().filter((m) => this.isLegal(m))
    return moves.sort((a, b) => a.from - b.from || a.to - b.to || a.promotion - b.promotion)
  }

  inCheck(): boolean {
    return this.isAttacked(this.kings[this.turn >> 3], this.turn ^ BLACK)
  }

  /** Neither side can possibly mate: bare kings, or a single minor piece between them. */
  insufficientMaterial(): boolean {
    let minors = 0
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue
      const type = this.board[sq] & 7
      if (type === PAWN || type === ROOK || type === QUEEN) return false
      if (type === KNIGHT || type === BISHOP) minors++
    }
    return minors < 2
  }

  play(move: Move): void {
    const { from, to, piece } = move
    const us = this.turn
    this.board[to] = move.promotion ? move.promotion | us : this.board[from]
    this.board[from] = 0
    if (move.enPassant) this.board[to + (us ? 16 : -16)] = 0
    if (piece === KING) {
      this.kings[us >> 3] = to
      if (to - from === 2) { this.board[to - 1] = this.board[to + 1]; this.board[to + 1] = 0 }
      if (from - to === 2) { this.board[to + 1] = this.board[to - 2]; this.board[to - 2] = 0 }
    }
    this.castling &= ~(RIGHTS_LOST[from] | RIGHTS_LOST[to])
    this.epSquare = piece === PAWN && Math.abs(to - from) === 32 ? (from + to) >> 1 : -1
    this.turn = us ^ BLACK
  }

  /** Standard algebraic notation without the check suffix. `legal` is `legalMoves()` here. */
  san(move: Move, legal: Move[]): string {
    if (move.piece === KING && Math.abs(move.to - move.from) === 2) return move.to > move.from ? 'O-O' : 'O-O-O'
    const target = (move.captured ? 'x' : '') + squareName(move.to)
    if (move.piece === PAWN) {
      return (move.captured ? squareName(move.from)[0] : '') + target + (move.promotion ? '=' + LETTERS[move.promotion] : '')
    }
    const rivals = legal.filter((m) => m.piece === move.piece && m.to === move.to && m.from !== move.from)
    let origin = ''
    if (rivals.length) {
      const [file, rank] = squareName(move.from)
      if (!rivals.some((m) => (m.from & 7) === (move.from & 7))) origin = file
      else if (!rivals.some((m) => m.from >> 4 === move.from >> 4)) origin = rank
      else origin = file + rank
    }
    return LETTERS[move.piece] + origin + target
  }

  private isLegal(move: Move): boolean {
    const { from, to } = move
    const us = this.turn
    const victim = move.enPassant ? to + (us ? 16 : -16) : to
    const moving = this.board[from], taken = this.board[victim]
    this.board[victim] = 0
    this.board[from] = 0
    this.board[to] = moving
    const king = move.piece === KING ? to : this.kings[us >> 3]
    const legal = !this.isAttacked(king, us ^ BLACK)
    this.board[to] = 0
    this.board[from] = moving
    this.board[victim] = taken
    return legal
  }

  private isAttacked(sq: number, by: number): boolean {
    const b = this.board
    const pawnFrom = by ? 16 : -16
    for (const side of [-1, 1]) {
      const s = sq + pawnFrom + side
      if (!(s & 0x88) && b[s] === (PAWN | by)) return true
    }
    for (const step of KNIGHT_STEPS) {
      const s = sq + step
      if (!(s & 0x88) && b[s] === (KNIGHT | by)) return true
    }
    for (let i = 0; i < 8; i++) {
      const step = ALL_STEPS[i]
      const slider = i < 4 ? BISHOP : ROOK
      let s = sq + step
      if (!(s & 0x88) && b[s] === (KING | by)) return true
      while (!(s & 0x88)) {
        const p = b[s]
        if (p) {
          if (p === (slider | by) || p === (QUEEN | by)) return true
          break
        }
        s += step
      }
    }
    return false
  }

  private pseudoMoves(): Move[] {
    const moves: Move[] = []
    const b = this.board
    const us = this.turn
    const add = (from: number, to: number, piece: number, captured: number, promotion = 0, enPassant = false) =>
      moves.push({ from, to, piece, captured, promotion, enPassant })

    for (let from = 0; from < 128; from++) {
      if (from & 0x88) continue
      const p = b[from]
      if (!p || (p & BLACK) !== us) continue
      const type = p & 7

      if (type === PAWN) {
        const up = us ? -16 : 16
        const lastRank = us ? 0 : 7
        const addPawn = (to: number, captured: number) => {
          if (to >> 4 === lastRank) for (let promo = KNIGHT; promo <= QUEEN; promo++) add(from, to, PAWN, captured, promo)
          else add(from, to, PAWN, captured)
        }
        if (!b[from + up]) {
          addPawn(from + up, 0)
          if (from >> 4 === (us ? 6 : 1) && !b[from + 2 * up]) add(from, from + 2 * up, PAWN, 0)
        }
        for (const side of [-1, 1]) {
          const to = from + up + side
          if (to & 0x88) continue
          if (b[to] && (b[to] & BLACK) !== us) addPawn(to, b[to])
          else if (to === this.epSquare) add(from, to, PAWN, PAWN | (us ^ BLACK), 0, true)
        }
        continue
      }

      for (const step of STEPS[type]) {
        for (let to = from + step; !(to & 0x88); to += step) {
          if (!b[to]) add(from, to, type, 0)
          else {
            if ((b[to] & BLACK) !== us) add(from, to, type, b[to])
            break
          }
          if (type === KNIGHT || type === KING) break
        }
      }

      if (type === KING) {
        const them = us ^ BLACK
        const rights = us ? this.castling >> 2 : this.castling
        if (rights & 3 && !this.isAttacked(from, them)) {
          if (rights & 1 && !b[from + 1] && !b[from + 2] && !this.isAttacked(from + 1, them)) add(from, from + 2, KING, 0)
          if (rights & 2 && !b[from - 1] && !b[from - 2] && !b[from - 3] && !this.isAttacked(from - 1, them)) add(from, from - 2, KING, 0)
        }
      }
    }
    return moves
  }
}

const SAN = /^([NBRQK])?([a-h])?([1-8])?x?([a-h])([1-8])(?:=?([NBRQ]))?[+#]?[!?]*$/

/** Finds the legal move a SAN string refers to, or undefined if there is not exactly one. */
export function parseSan(san: string, legal: Move[]): Move | undefined {
  const castle = /^[O0]-[O0](-[O0])?[+#]?$/.exec(san)
  if (castle) return legal.find((m) => m.piece === KING && m.to - m.from === (castle[1] ? -2 : 2))
  const match = SAN.exec(san)
  if (!match) return undefined
  const [, letter, file, rank, toFile, toRank, promo] = match
  const piece = letter ? LETTERS.indexOf(letter) : PAWN
  const to = 'abcdefgh'.indexOf(toFile) + (Number(toRank) - 1) * 16
  const promotion = promo ? LETTERS.indexOf(promo) : 0
  const found = legal.filter((m) =>
    m.piece === piece && m.to === to && m.promotion === promotion &&
    (!file || (m.from & 7) === 'abcdefgh'.indexOf(file)) &&
    (!rank || m.from >> 4 === Number(rank) - 1))
  return found.length === 1 ? found[0] : undefined
}
