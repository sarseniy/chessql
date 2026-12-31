// The journal is a chain of commits, and now and then a snapshot that replaces the ones before it.
// Each commit holds a stretch of PostgreSQL's write-ahead log, each snapshot the whole database.
// Both are spread over as many chess games as it takes.
//
//   game      magic u24 | commit number u32 | game number u16 | crc32 of the content u32 (*) | piece of the body
//   body      length of the content u32 | crc32 of the content u32 | content
//   commit    crc32 of the previous commit u32 | brotli(WAL position u64 | WAL bytes)
//   snapshot  crc32 of the commit it was taken after u32 | crc32 of the base image u32 | brotli(...)
//
//   (*) only in snapshots, to tell apart two that were taken after the same commit
//
// Everything needed for recovery is in the moves. The PGN tags are there for humans, and to tell
// a damaged game of ours from somebody's real one.

import { promisify } from 'node:util'
import { brotliCompress, brotliDecompressSync, constants, crc32 } from 'node:zlib'
import { decodeGame, encodeGame, type Line, WINDOW } from './codec.ts'

const COMMIT = 'CQL', SNAPSHOT = 'CQS'
const GAME_HEADER = 9
const BODY_HEADER = 8
/** Games of a snapshot stored at a time. Commits can get in between. */
const SNAPSHOT_BATCH = 20

export interface WalChunk {
  position: number
  bytes: Buffer
}

export interface StoredGames {
  /** Whatever the store needs to remove them again. */
  id: string
  /** PGN of one or more games. */
  pgn: string
}

export interface Store {
  /** Human-readable location, for logs. */
  readonly name: string
  /** Everything stored so far. Order does not matter. */
  load(): Promise<StoredGames[]>
  /** Resolves with their IDs once all games are durably stored. Storing a game twice is harmless. Calls do not overlap. */
  append(pgns: string[]): Promise<string[]>
  /** Removes games for good. May run during an append(). Games that are already gone are not an error. */
  remove(ids: string[]): Promise<void>
}

export interface Loaded {
  /** The newest snapshot, if there is one. */
  snapshot: Buffer | undefined
  /** The WAL of the commits after it, in order. */
  chunks: WalChunk[]
}

export class Journal {
  readonly store: Store
  /** Commits at the end of the journal with games missing. */
  unfinished = 0
  /** Games in the newest snapshot, and in the commits since then. */
  snapshotGames = 0
  gamesSince = 0
  private next = 1
  private lastCrc: number
  private genesis: number
  /** Where the games are. The number is that of the commit, or of the last one in a snapshot. */
  private games: { id: string; number: number }[] = []
  /** IDs that hold something else as well and must stay. */
  private foreign = new Set<string>()
  private uploads: Promise<unknown> = Promise.resolve()

  /** `genesis` identifies the base image the first commit builds on. */
  constructor(store: Store, genesis: number) {
    this.store = store
    this.genesis = this.lastCrc = genesis
  }

  async load(): Promise<Loaded> {
    const commits = new Map<number, Map<number, Buffer>>()
    const snapshots = new Map<string, { number: number; games: Map<number, Buffer> }>()
    // These only matter if no snapshot has made the games obsolete.
    const problems: { number: number; text: string }[] = []

    for (const { id, pgn } of await this.store.load()) {
      for (const { lines, tags } of parsePgn(pgn)) {
        const data = decodeGame(lines)
        const magic = data && data.length > GAME_HEADER ? data.toString('latin1', 0, 3) : ''
        if (!data || (magic !== COMMIT && magic !== SNAPSHOT)) {
          const [, number] = /^(?:Commit|Snapshot) (\d+)$/.exec(tags.White) ?? []
          if (number && /^Game \d+$/.test(tags.Black)) problems.push({ number: Number(number), text: `${tags.Black} of ${tags.White} is damaged` })
          else this.foreign.add(id) // somebody's real game
          continue
        }
        const number = data.readUInt32BE(3), game = data.readUInt16BE(7)
        this.games.push({ id, number })
        let games: Map<number, Buffer>, piece = data.subarray(GAME_HEADER)
        if (magic === COMMIT) {
          games = commits.get(number) ?? new Map()
          commits.set(number, games)
        } else {
          const key = `${number} ${piece.readUInt32BE(0)}`
          piece = piece.subarray(4)
          games = snapshots.get(key)?.games ?? new Map()
          snapshots.set(key, { number, games })
        }
        const twin = games.get(game)
        if (twin && !twin.equals(piece)) {
          problems.push({ number, text: `commit ${number} has two different versions of game ${game + 1}: two servers have written` })
        }
        games.set(game, piece)
      }
    }

    // Start from the newest snapshot that is complete.
    let start = 0
    let snapshot: Buffer | undefined
    for (const { number, games } of snapshots.values()) {
      const content = assemble(games)
      if (!content || content === 'damaged' || (snapshot && number <= start)) continue
      if (content.readUInt32BE(4) !== this.genesis) throw new Error(`${this.store.name} was not created by this version of chessql`)
      start = number
      snapshot = content
      this.snapshotGames = games.size
    }
    if (snapshot) this.lastCrc = snapshot.readUInt32BE(0)
    this.next = start + 1

    const problem = problems.find(({ number }) => number > start)
    if (problem) throw new Error(`${problem.text} in ${this.store.name}`)

    const chunks: WalChunk[] = []
    let reached = start
    for (const number of [...commits.keys()].filter((n) => n > start).sort((a, b) => a - b)) {
      this.next = number + 1
      const games = commits.get(number)!
      this.gamesSince += games.size
      const content = assemble(games)
      if (content === 'damaged') throw new Error(`commit ${number} is damaged in ${this.store.name}`)
      // A crash in the middle of an upload leaves a partial commit that was never confirmed to
      // any client. It is skipped. If commits were built on it, the chain breaks right below.
      if (!content) { this.unfinished++; continue }
      if (content.readUInt32BE(0) !== this.lastCrc) {
        throw new Error(
          chunks.length || this.unfinished || snapshot
            ? `the games before commit ${number} are missing or damaged in ${this.store.name}`
            : `${this.store.name} was not created by this version of chessql, or its first games are missing`)
      }
      this.unfinished = 0
      this.lastCrc = crc32(content)
      reached = number
      const plain = brotliDecompressSync(content.subarray(4))
      chunks.push({ position: Number(plain.readBigUInt64BE(0)), bytes: plain.subarray(8) })
    }
    // The commits a snapshot replaces are only removed once all of it is stored. So if they are
    // gone and the snapshot is not whole, somebody has deleted part of it.
    for (const { number } of snapshots.values()) {
      if (number > reached) throw new Error(`games of snapshot ${number} are missing or damaged in ${this.store.name}`)
    }
    return { snapshot: snapshot && brotliDecompressSync(snapshot.subarray(8)), chunks }
  }

  /** Plays the games for one commit and stores them. Returns the number of games. */
  async append({ position, bytes }: WalChunk): Promise<number> {
    const plain = Buffer.alloc(8 + bytes.length)
    plain.writeBigUInt64BE(BigInt(position))
    plain.set(bytes, 8)
    const content = Buffer.concat([u32(this.lastCrc), await compress(plain, bytes.length > 1 << 20 ? 9 : 11)])
    const pgns = await play(`Commit ${this.next}`, Buffer.concat([Buffer.from(COMMIT), u32(this.next)]), Buffer.alloc(0), content)
    await this.upload(pgns, this.next)
    this.next++
    this.lastCrc = crc32(content)
    this.gamesSince += pgns.length
    return pgns.length
  }

  /**
   * Stores a snapshot of the database as it is after the last commit, then removes the games it
   * replaces. New commits can be appended in the meantime.
   */
  async snapshot(plain: Buffer): Promise<{ commit: number; games: number; removed: number }> {
    const number = this.next - 1
    const before = this.gamesSince
    const prefix = Buffer.concat([u32(this.lastCrc), u32(this.genesis)])
    const content = Buffer.concat([prefix, await compress(plain, plain.length > 4 << 20 ? 9 : 11)])
    const pgns = await play(`Snapshot ${number}`, Buffer.concat([Buffer.from(SNAPSHOT), u32(number)]), u32(crc32(content)), content)
    const obsolete = this.games.filter((game) => game.number <= number)
    for (let i = 0; i < pgns.length; i += SNAPSHOT_BATCH) await this.upload(pgns.slice(i, i + SNAPSHOT_BATCH), number)
    this.gamesSince -= before
    this.snapshotGames = pgns.length

    const gone = new Set(obsolete.map((game) => game.id))
    for (const { id, number: other } of this.games) if (other > number) gone.delete(id)
    for (const id of this.foreign) gone.delete(id)
    await this.store.remove([...gone])
    this.games = this.games.filter((game) => !gone.has(game.id))
    return { commit: number, games: pgns.length, removed: obsolete.length }
  }

  private async upload(pgns: string[], number: number): Promise<void> {
    const turn = this.uploads.then(() => this.store.append(pgns))
    this.uploads = turn.catch(() => {})
    for (const id of await turn) this.games.push({ id, number })
  }
}

const u32 = (value: number) => {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}

/** Quality 11 saves about an eighth compared to 9, and takes about a second per megabyte. */
const compress = (data: Buffer, quality: number): Promise<Buffer> =>
  promisify<Buffer, object, Buffer>(brotliCompress)(data, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: quality,
      [constants.BROTLI_PARAM_LGWIN]: 24,
      [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
    },
  })

/** Spreads content over games. Other work gets a turn after each of them. */
async function play(title: string, magic: Buffer, id: Buffer, content: Buffer): Promise<string[]> {
  const body = Buffer.concat([u32(content.length), u32(crc32(content)), content])
  const pgns: string[] = []
  for (let offset = 0; offset < body.length;) {
    const index = Buffer.alloc(2)
    index.writeUInt16BE(pgns.length) // throws past 65535 games, about 100 MB compressed
    const header = Buffer.concat([magic, index, id])
    const game = encodeGame(Buffer.concat([header, body.subarray(offset, offset + WINDOW)]))
    pgns.push(formatPgn(title, `Game ${pgns.length + 1}`, game.lines, game.result))
    offset += game.bytes - header.length
    await new Promise((resolve) => setImmediate(resolve))
  }
  return pgns
}

/** Joins the pieces of a body and returns its content. Undefined if any are missing. */
function assemble(games: Map<number, Buffer>): Buffer | 'damaged' | undefined {
  const pieces: Buffer[] = []
  for (let i = 0; games.has(i); i++) pieces.push(games.get(i)!)
  const body = Buffer.concat(pieces)
  if (body.length < BODY_HEADER) return undefined
  const end = BODY_HEADER + body.readUInt32BE(0)
  if (body.length < end) return undefined
  const content = body.subarray(BODY_HEADER, end)
  return crc32(content) === body.readUInt32BE(4) ? content : 'damaged'
}

export function formatPgn(white: string, black: string, lines: Line[], result: string): string {
  const text: string[] = []
  const write = (san: string, ply: number, first: boolean) =>
    text.push(ply % 2 === 0 ? `${ply / 2 + 1}. ${san}` : first ? `${(ply + 1) / 2}... ${san}` : san)
  const [main, ...variations] = lines.length ? lines : [{ at: 0, moves: [] }]
  let interrupted = false
  main.moves.forEach((san, ply) => {
    write(san, ply, interrupted)
    interrupted = false
    for (const { at, moves } of variations) {
      if (at !== ply) continue
      const start = text.length
      moves.forEach((san, i) => write(san, at + i, i === 0))
      text[start] = '(' + text[start]
      text[text.length - 1] += ')'
      interrupted = true
    }
  })
  const tags = {
    Event: 'chessql', Site: '?', Date: new Date().toISOString().slice(0, 10).replaceAll('-', '.'),
    Round: '?', White: white, Black: black, Result: result,
  }
  return `${Object.entries(tags).map(([k, v]) => `[${k} "${v}"]`).join('\n')}\n\n${[...text, result].join(' ')}\n`
}

/** Splits PGN text into games. Handles what the stores return, not every PGN in the wild. */
export function parsePgn(text: string): { lines: Line[]; tags: Record<string, string> }[] {
  return text
    .split(/(?:^|\n)\s*\n(?=\[)/)
    .map((game) => ({
      tags: Object.fromEntries([...game.matchAll(/^\[(\w+) "(.*)"\]\s*$/gm)].map(([, name, value]) => [name, value])),
      lines: parseMoves(game.replace(/^\[.*\]\s*$/gm, '').replace(/\{[^}]*\}/g, '')),
    }))
    .filter((game) => game.lines[0].moves.length > 0 || game.tags.White)
}

function parseMoves(text: string): Line[] {
  const lines: Line[] = [{ at: 0, moves: [] }]
  const open = [lines[0]]
  for (const token of text.match(/[()]|[^\s()]+/g) ?? []) {
    const line = open.at(-1)!
    if (token === '(') {
      // chessql never nests variations. A line that starts at -1 marks somebody else's game.
      const variation = { at: open.length === 1 ? line.moves.length - 1 : -1, moves: [] }
      lines.push(variation)
      open.push(variation)
    } else if (token === ')') {
      if (open.length > 1) open.pop()
    } else {
      const san = token.replace(/^\d+\.+/, '')
      if (san && !/^(\*|1-0|0-1|1\/2-1\/2|\$\d+)$/.test(san)) line.moves.push(san)
    }
  }
  return lines
}
