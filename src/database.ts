// PostgreSQL itself, running in memory. It never sees a chess board: it writes ahead-log as it
// always does, and this file carries every new stretch of that log over to the journal.
//
// Startup is ordinary crash recovery. The base image is a freshly initialised cluster shipped
// with the package. The newest snapshot from the games turns it into the database as it was at a
// checkpoint, the WAL since then is laid on top, and PostgreSQL replays it.

import { readFileSync } from 'node:fs'
import { brotliDecompressSync, crc32 } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'
import { Journal, type Store, type WalChunk } from './journal.ts'
import { applySnapshot, takeSnapshot } from './snapshot.ts'
import { tarEntries, type TarEntry, tarPack } from './tar.ts'

const PAGE = 8192
const SEGMENT = 16 * 1024 * 1024
const DATA_DIR = '/pglite/data'
const WAL_DIR = DATA_DIR + '/pg_wal/'
const IS_SEGMENT = /\/pg_wal\/[0-9A-F]{24}$/

/** Take a snapshot after this many games, or as many as the last one had if that is more. */
const SNAPSHOT_AFTER = 128

const readBase = () => brotliDecompressSync(readFileSync(new URL('../assets/base.tar.br', import.meta.url)))

/** Name of the WAL segment file that holds a position. */
const segmentName = (position: number) => {
  const segment = Math.floor(position / SEGMENT)
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, '0')
  return hex(1) + hex(Math.floor(segment / 256)) + hex(segment % 256)
}

/** Reads WAL at a position. Returns fewer bytes, or none, where there is no log. */
type WalReader = (position: number, length: number) => Buffer

/**
 * Finds the end of the log. WAL is only ever appended to and every page in use starts with a
 * header, so walking the pages from a known position costs next to nothing.
 */
function walEnd(read: WalReader, from: number): number {
  const used = (page: number) => {
    const bytes = read(page, PAGE)
    return bytes.length === PAGE && bytes.readUInt16LE(0) !== 0 ? bytes : undefined
  }
  let end = from
  for (let page = from - (from % PAGE); ; page += PAGE) {
    let bytes = used(page)
    if (!bytes) {
      // pg_switch_wal() leaves the rest of a segment empty and goes on in the next one.
      page = Math.ceil(page / SEGMENT) * SEGMENT
      bytes = used(page)
      if (!bytes) return end
    }
    let length = PAGE
    while (bytes[length - 1] === 0) length--
    end = Math.max(end, page + length)
  }
}

export interface OpenStats {
  /** Games of the snapshot that was loaded, 0 if there was none. */
  snapshotGames: number
  commits: number
  walBytes: number
  /** Uploads at the end of the journal that never finished. */
  unfinished: number
}

export class Database {
  /** Called after each commit that reached the store. */
  onCommit: (info: { games: number; walBytes: number; ms: number }) => void = () => {}
  /** Called after each snapshot, or with the error if it could not be stored. That loses nothing. */
  onSnapshot: (result: { commit: number; games: number; removed: number; ms: number } | Error) => void = () => {}
  stats: OpenStats = { snapshotGames: 0, commits: 0, walBytes: 0, unfinished: 0 }

  private pg: PGlite
  private journal: Journal
  /** End of the WAL that is safely stored as games. */
  private stored: number
  /** End of the WAL when it was last looked at. */
  private seen = 0
  /** The first transaction ID not used yet, when it was last looked at. */
  private nextXid = 0
  private broken: Error | undefined
  private snapshotAfter: number
  /** The snapshot being stored in the background. */
  private snapshotting: Promise<void> | undefined

  private constructor(pg: PGlite, journal: Journal, stored: number, snapshotAfter: number) {
    this.snapshotAfter = snapshotAfter
    this.pg = pg
    this.journal = journal
    this.stored = stored
  }

  static async open(store: Store, { snapshotAfter = SNAPSHOT_AFTER } = {}): Promise<Database> {
    const base = readBase()
    const journal = new Journal(store, crc32(base))
    const { snapshot, chunks } = await journal.load()

    let entries = tarEntries(base)
    let wal: WalImage
    if (snapshot) {
      const applied = applySnapshot(snapshot, entries.filter(({ name }) => !IS_SEGMENT.test(name)))
      entries = applied.entries
      wal = new WalImage([], applied.wal)
    } else {
      wal = new WalImage(entries.filter(({ name }) => IS_SEGMENT.test(name)))
    }
    for (const chunk of chunks) wal.append(chunk)
    const image = tarPack([...entries.filter(({ name }) => !IS_SEGMENT.test(name)), ...wal.files()])
    const pg = await PGlite.create({ loadDataDir: new Blob([image as Buffer<ArrayBuffer>]) })

    const db = new Database(pg, journal, wal.end, snapshotAfter)
    try {
      await db.checkRecovery(wal)
    } catch (error) {
      await pg.close()
      throw error
    }
    db.stats = {
      snapshotGames: journal.snapshotGames,
      commits: chunks.length,
      walBytes: chunks.reduce((sum, c) => sum + c.bytes.length, 0),
      unfinished: journal.unfinished,
    }
    return db
  }

  /** Runs raw protocol messages and returns the raw response. Calls must not overlap. */
  async run(messages: Uint8Array): Promise<Buffer> {
    if (this.broken) throw this.broken
    // PGlite reuses its output buffer, so this has to be a copy.
    return Buffer.from(await this.pg.execProtocolRaw(messages, { syncToFs: false }))
  }

  /**
   * Stores whatever PostgreSQL has logged since the last call. When this resolves, every
   * transaction committed so far has been played out and saved. If it throws, memory is ahead
   * of the store and nothing works any more, just as PostgreSQL stops when it cannot flush WAL.
   * `idle` tells that no transaction is open.
   */
  async persist(idle: boolean): Promise<void> {
    try {
      // The checkpoint goes first, so that its record is part of the commit the snapshot follows.
      const due = idle && !this.snapshotting && this.journal.gamesSince >= Math.max(this.snapshotAfter, this.journal.snapshotGames)
      const checkpointed = due && await this.checkpoint()
      const flushed = idle ? await this.flush() : 0
      // walEnd() cannot see zeros at the end of the last record, the flush position includes them.
      const end = Math.max(walEnd(this.readWal, this.seen), flushed)
      if (end === this.seen) return
      const started = performance.now()
      const bytes = this.readWal(this.stored, end - this.stored)
      const games = await this.journal.append({ position: this.stored, bytes })
      this.stored = this.seen = end
      this.onCommit({ games, walBytes: bytes.length, ms: performance.now() - started })
      if (checkpointed) await this.startSnapshot().catch(this.snapshotFailed)
    } catch (error) {
      this.broken ??= error as Error
      throw error
    }
  }

  /** Makes PostgreSQL write all changed pages to its files. */
  private async checkpoint(): Promise<boolean> {
    return (await this.run(queryMessage('checkpoint'))).includes('CHECKPOINT\0')
  }

  /**
   * Reads the files right after a checkpoint, while nothing else runs, and leaves the rest to the
   * background. A snapshot that fails is only a missed chance to clean up, unlike a commit.
   */
  private async startSnapshot(): Promise<void> {
    const redo = Number(await this.ask(`select (redo_lsn - '0/0')::text from pg_catalog.pg_control_checkpoint()`))
    const [segment, page] = [redo - (redo % SEGMENT), redo - (redo % PAGE)]
    const wal = [{ position: page, bytes: this.readWal(page, this.stored - page) }]
    // PostgreSQL identifies a segment by the header of its first page.
    if (page !== segment) wal.unshift({ position: segment, bytes: this.readWal(segment, 40) })
    const started = performance.now()
    const snapshot = takeSnapshot(this.fs, DATA_DIR, tarEntries(readBase()), wal)

    // All of this log is stored, and nobody will read it again.
    const current = segmentName(segment)
    for (const name of this.fs.readdir(WAL_DIR)) if (/^[0-9A-F]{24}$/.test(name) && name < current) this.fs.unlink(WAL_DIR + name)

    this.snapshotting = this.journal.snapshot(snapshot)
      .then((info) => this.onSnapshot({ ...info, ms: performance.now() - started }))
      .catch(this.snapshotFailed)
      .finally(() => { this.snapshotting = undefined })
  }

  private snapshotFailed = (error: Error): void => {
    this.journal.gamesSince = 0 // try again later, not with every commit
    this.onSnapshot(error)
  }

  /**
   * Returns the position up to which PostgreSQL has written its log, after making it write what
   * has been committed. With synchronous_commit = off it leaves that to a background process,
   * and there is none here.
   */
  private async flush(): Promise<number> {
    const look = async () => (await this.ask(
      `select pg_catalog.concat_ws(' ', pg_catalog.pg_current_wal_insert_lsn() - '0/0', pg_catalog.pg_current_wal_flush_lsn() - '0/0',
         pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot()))`)).split(' ').map(Number)
    let [inserted, flushed, nextXid] = await look()
    if (inserted > flushed && nextXid !== this.nextXid) {
      await this.ask(`select pg_catalog.pg_logical_emit_message(false, 'chessql', '', true)::text`)
      flushed = (await look())[1]
    }
    this.nextXid = nextXid
    return flushed
  }

  /** Runs a query that returns one text value, without disturbing the clients' protocol state. */
  private async ask(sql: string): Promise<string> {
    const response = await this.run(queryMessage(sql))
    for (let at = 0; at < response.length; at += 1 + response.readInt32BE(at + 1)) {
      // DataRow: length, number of columns, length of the first one
      if (response[at] === 0x44) return response.toString('utf8', at + 11, at + 11 + response.readInt32BE(at + 7))
    }
    throw new Error(`PostgreSQL did not answer: ${sql}`)
  }

  async close(): Promise<void> {
    await this.snapshotting
    await this.pg.close()
  }

  /**
   * Checks that PostgreSQL replayed the log to its end. It stops quietly at the first record it
   * cannot read, and going on from there would write over the commits that follow.
   */
  private async checkRecovery(wal: WalImage): Promise<void> {
    const position = Number(await this.ask(`select coalesce(pg_catalog.pg_last_wal_replay_lsn() - '0/0', ${this.stored})::text`))
    if (position < this.stored && !wal.endsInside(position)) {
      throw new Error(`recovery stopped at WAL position ${position}, but the games go on to ${this.stored}`)
    }
    this.seen = Math.max(walEnd(this.readWal, this.stored), await this.flush())
  }

  private get fs() {
    return this.pg.Module.FS
  }

  private readWal: WalReader = (position, length) => {
    const parts: Buffer[] = []
    while (length > 0) {
      const path = WAL_DIR + segmentName(position)
      if (!this.fs.analyzePath(path).exists) break
      const offset = position % SEGMENT
      const part = Buffer.alloc(Math.min(length, SEGMENT - offset))
      const file = this.fs.open(path, 'r')
      this.fs.read(file, part, 0, part.length, offset)
      this.fs.close(file)
      parts.push(part)
      position += part.length
      length -= part.length
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts)
  }
}

function queryMessage(sql: string): Buffer {
  const text = Buffer.from(sql + '\0')
  const query = Buffer.alloc(5 + text.length)
  query.write('Q')
  query.writeInt32BE(4 + text.length, 1)
  query.set(text, 5)
  return query
}

/** The WAL segments of the base image or of a snapshot, continued with the log from the games. */
class WalImage {
  end: number
  private segments = new Map<string, Buffer>()

  constructor(files: TarEntry[], chunks: WalChunk[] = []) {
    this.end = 0
    for (const { name, data } of files) {
      const segment = name.slice(-24)
      this.segments.set(segment, Buffer.from(data))
      const start = (parseInt(segment.slice(8, 16), 16) * 256 + parseInt(segment.slice(16), 16)) * SEGMENT
      this.end = Math.max(this.end, walEnd(this.read, start))
    }
    for (const chunk of chunks) this.write(chunk)
  }

  read: WalReader = (position, length) => {
    const offset = position % SEGMENT
    return this.segments.get(segmentName(position))?.subarray(offset, offset + length) ?? Buffer.alloc(0)
  }

  append(chunk: WalChunk): void {
    if (chunk.position !== this.end) throw new Error(`the stored write-ahead log continues at ${chunk.position} instead of ${this.end}`)
    this.write(chunk)
  }

  private write({ position, bytes }: WalChunk): void {
    for (let at = 0; at < bytes.length;) at += bytes.copy(this.at(position + at), 0, at)
    this.end = position + bytes.length
  }

  /**
   * Whether the stored log ends inside the record that starts at a position. That is normal
   * after a crash during a large transaction, which had not been committed yet.
   */
  endsInside(position: number): boolean {
    let start = Math.ceil(position / 8) * 8
    if (start % PAGE === 0) start += start % SEGMENT === 0 ? 40 : 24 // page header
    if (start + 4 > this.end) return true
    const headers = Math.floor(this.end / PAGE) - Math.floor(start / PAGE)
    return start + this.read(start, 4).readUInt32LE() + headers * 24 > this.end
  }

  files(): TarEntry[] {
    return [...this.segments].map(([name, data]) => ({ name: '/pg_wal/' + name, data }))
  }

  /** The rest of the segment at a position, created if it does not exist yet. */
  private at(position: number): Buffer {
    const name = segmentName(position)
    let segment = this.segments.get(name)
    if (!segment) this.segments.set(name, (segment = Buffer.alloc(SEGMENT)))
    return segment.subarray(position % SEGMENT)
  }
}
