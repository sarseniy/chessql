// Speaks the PostgreSQL wire protocol on one side and drives a single PostgreSQL backend on
// the other. Clients take turns: whoever opens a transaction keeps the backend until it ends.

import { createServer, type Server, type Socket } from 'node:net'
import { type CopyIn, findCopyIn } from './copy.ts'
import type { Database } from './database.ts'

const PROTOCOL_3 = 3
const SSL_REQUEST = 80877103, GSSENC_REQUEST = 80877104, CANCEL_REQUEST = 80877102
const MAX_STARTUP = 10_000

const message = (type: string, body: Uint8Array | string = '') => {
  const data = typeof body === 'string' ? Buffer.from(body) : body
  const head = Buffer.alloc(5)
  head.write(type)
  head.writeInt32BE(data.length + 4, 1)
  return Buffer.concat([head, data])
}
const query = (sql: string) => message('Q', sql + '\0')
const errorResponse = (severity: string, code: string, text: string) =>
  message('E', `S${severity}\0V${severity}\0C${code}\0M${text}\0\0`)

const SYNC = message('S')
const FLUSH = message('H')
// Follows everything that executes. If that turns out to be a COPY FROM STDIN after all, this ends
// it, where the backend would otherwise wait for ever. Outside COPY, PostgreSQL ignores it.
const COPY_REFUSED = message('f', 'chessql supports COPY FROM STDIN only as a statement of its own\0')

function* split(stream: Buffer): Generator<{ type: string; raw: Buffer; body: Buffer }> {
  for (let at = 0; at + 5 <= stream.length;) {
    const end = at + 1 + stream.readInt32BE(at + 1)
    yield { type: String.fromCharCode(stream[at]), raw: stream.subarray(at, end), body: stream.subarray(at + 5, end) }
    at = end
  }
}

const failed = (response: Buffer) => [...split(response)].some((part) => part.type === 'E')

/** The tag of a CommandComplete at the very end of a response, or nothing. */
const lastTag = (response: Buffer) => {
  const last = [...split(response)].at(-1)
  return last?.type === 'C' ? last.body.toString() : ''
}

/** 'I' idle, 'T' in a transaction, 'E' in a failed one, undefined before the reply to a Sync. */
function transactionStatus(response: Buffer): string | undefined {
  let status: string | undefined
  for (const { type, body } of split(response)) if (type === 'Z') status = String.fromCharCode(body[0])
  return status
}

/** Hands the backend to one session at a time, in order of arrival. */
class Turnstile {
  private holder: Session | undefined
  private waiting: { session: Session; enter: () => void }[] = []

  get busy(): boolean {
    return this.holder !== undefined
  }

  async enter(session: Session): Promise<void> {
    if (this.holder === session) return
    if (!this.holder) { this.holder = session; return }
    await new Promise<void>((enter) => this.waiting.push({ session, enter }))
  }

  leave(session: Session): void {
    if (this.holder !== session) return
    const next = this.waiting.shift()
    this.holder = next?.session
    next?.enter()
  }
}

interface Shared {
  db: Database
  turnstile: Turnstile
  greeting: Buffer
  sessions: Set<Session>
  panic: (error: Error) => void
}

export interface RunningServer {
  port: number
  close(): Promise<void>
}

/** `onPanic` is called when data can no longer be stored. The process should then exit. */
export async function serve(db: Database, options: { port: number; host: string; onPanic: (error: Error) => void }): Promise<RunningServer> {
  let panicked = false
  const shared: Shared = {
    db,
    turnstile: new Turnstile(),
    greeting: await db.run(startupMessage()),
    sessions: new Set(),
    panic(error) {
      if (panicked) return
      panicked = true
      for (const session of shared.sessions) session.kill('chessql could not store the games and has stopped, see its log', '58030')
      server.close()
      options.onPanic(error)
    },
  }
  const server: Server = createServer((socket) => {
    if (panicked) socket.destroy()
    else new Session(socket, shared)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, resolve)
  })
  return {
    port: (server.address() as { port: number }).port,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve))
      for (const session of shared.sessions) session.kill('the server is shutting down', '57P01')
      await closed
      // The last sessions still clean up after themselves, and that may be stored as well.
      while (!panicked && (shared.sessions.size > 0 || shared.turnstile.busy)) await new Promise((resolve) => setTimeout(resolve, 5))
    },
  }
}

function startupMessage(): Buffer {
  const body = Buffer.concat([Buffer.from([0, PROTOCOL_3, 0, 0]), Buffer.from('user\0postgres\0database\0postgres\0\0')])
  const length = Buffer.alloc(4)
  length.writeInt32BE(body.length + 4)
  return Buffer.concat([length, body])
}

let sessionCount = 0

class Session {
  private socket: Socket
  private shared: Shared
  private id = ++sessionCount
  private input: Buffer = Buffer.alloc(0)
  private started = false
  private working = false
  private closed = false
  /** Messages of the extended protocol that have not been run yet. */
  private batch: { raw: Buffer; copy?: CopyIn }[] = []
  /** Prepared statements of this client, and the COPY each one contains, if any. */
  private statements = new Map<string, CopyIn | undefined>()
  private portals = new Map<string, CopyIn | undefined>()
  /** After an error in the extended protocol, PostgreSQL ignores everything up to a Sync. */
  private skipping = false
  /** A COPY FROM STDIN whose data is still coming in, and the message that starts it. */
  private copy: { begin: Buffer; extended: boolean; data: Buffer[] } | undefined

  constructor(socket: Socket, shared: Shared) {
    this.socket = socket
    this.shared = shared
    shared.sessions.add(this)
    socket.setNoDelay(true)
    socket.on('data', (data: Buffer) => {
      this.input = this.input.length ? Buffer.concat([this.input, data]) : data
      void this.work()
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.closed = true
      void this.work()
    })
  }

  kill(text: string, code: string): void {
    if (!this.closed) this.socket.end(errorResponse('FATAL', code, text))
    this.socket.destroySoon()
  }

  /** Handles buffered input. Only one instance runs per session, so messages stay in order. */
  private async work(): Promise<void> {
    if (this.working) return
    this.working = true
    this.socket.pause()
    try {
      while (!this.closed && (this.started ? await this.nextMessage() : this.nextStartup()));
      if (this.closed) await this.cleanUp()
    } catch (error) {
      this.shared.panic(error as Error)
    } finally {
      this.working = false
      this.socket.resume()
    }
    if (this.closed && this.shared.sessions.has(this)) void this.work()
  }

  private nextStartup(): boolean {
    if (this.input.length < 8) return false
    const length = this.input.readInt32BE(0), code = this.input.readInt32BE(4)
    if (length < 8 || length > MAX_STARTUP) { this.socket.destroy(); return false }
    if (this.input.length < length) return false
    const packet = this.input.subarray(8, length)
    this.input = this.input.subarray(length)

    if (code === SSL_REQUEST || code === GSSENC_REQUEST) { this.socket.write('N'); return true }
    if (code === CANCEL_REQUEST) { this.socket.end(); return false } // one thread: nothing can interrupt a query
    if (code >> 16 !== PROTOCOL_3) { this.kill('unsupported frontend protocol', '08P01'); return false }
    // Newer minor versions and _pq_ options are negotiated down to plain 3.0.
    const extras = packet.toString().split('\0').filter((word, i) => i % 2 === 0 && word.startsWith('_pq_.'))
    if (code & 0xffff || extras.length) {
      const counts = Buffer.alloc(8)
      counts.writeInt32BE(PROTOCOL_3 << 16, 0)
      counts.writeInt32BE(extras.length, 4)
      this.socket.write(message('v', Buffer.concat([counts, Buffer.from(extras.map((name) => name + '\0').join(''))])))
    }
    this.socket.write(this.shared.greeting)
    this.started = true
    return true
  }

  private async nextMessage(): Promise<boolean> {
    if (this.input.length < 5) return false
    const length = this.input.readInt32BE(1) + 1
    if (length < 5) { this.kill('invalid message length', '08P01'); return false }
    if (this.input.length < length) return false
    const raw = this.input.subarray(0, length)
    this.input = this.input.subarray(length)
    const type = String.fromCharCode(raw[0])

    if (type === 'X') { this.socket.end(); return false }
    // A client may send the data right behind the Execute, without waiting to be asked.
    if ('dcf'.includes(type) && this.batch.at(-1)?.copy) await this.runBatch(FLUSH)
    if (this.copy) { await this.continueCopy(type, raw); return true }

    switch (type) {
      case 'Q':
        if (this.batch.length) await this.runBatch(FLUSH)
        if (!this.copy) await this.simpleQuery(raw)
        break
      case 'S':
      case 'H':
        await this.runBatch(raw)
        break
      case 'P': case 'B': case 'D': case 'C':
        this.batch.push({ raw: this.renameStatement(type, raw) })
        break
      case 'E':
        this.batch.push({ raw, copy: this.portals.get(raw.toString('utf8', 5, raw.indexOf(0, 5))) })
        break
      case 'F':
        if (this.batch.length) await this.runBatch(FLUSH)
        if (!this.copy) this.finish(await this.run([raw]))
        break
      case 'd': case 'c': case 'f':
        break // left over from a COPY that failed
      default:
        this.kill(`invalid frontend message type "${type}"`, '08P01')
        return false
    }
    return true
  }

  /** Runs messages on the backend, waiting for it first if another session is using it. */
  private async run(messages: Buffer[]): Promise<Buffer> {
    await this.shared.turnstile.enter(this)
    const { db } = this.shared
    const output: Buffer[] = []
    let pending: Buffer[] = []
    let executed = false
    const step = async () => {
      if (pending.length) output.push(await db.run(Buffer.concat(pending)))
      // Between a COMMIT and whatever follows it is the one moment to flush it separately.
      if (executed && /^(COMMIT|PREPARE TRANSACTION)\0/.test(lastTag(output.at(-1)!))) await db.persist(true)
      pending = []
      executed = false
    }
    for (const raw of messages) {
      const type = String.fromCharCode(raw[0])
      if (executed && !'dcf'.includes(type)) await step() // COPY data belongs to the Execute before it
      // Clients share one backend, so even the unnamed statement has a name here. Parse replaces
      // the unnamed statement but not a named one, so the old one is dropped first, silently.
      if (type === 'P' && raw.toString('latin1', 5, raw.indexOf(0, 5)) === this.statementName('')) {
        await step()
        await db.run(message('C', 'S' + this.statementName('') + '\0'))
      }
      pending.push(raw)
      if (type === 'E') executed = true
    }
    await step()
    const response = Buffer.concat(output)
    const status = transactionStatus(response)
    if (status) this.skipping = false
    else if (failed(response)) this.skipping = true
    // Whatever this confirms must be stored before anybody gets to hear of it.
    await db.persist(status === 'I')
    return response
  }

  /** Sends the last response of a turn and lets the next session in, unless a transaction is open. */
  private finish(response: Buffer): void {
    this.send(response)
    if (transactionStatus(response) === 'I') this.shared.turnstile.leave(this)
  }

  private send(response: Buffer): void {
    if (response.length && !this.closed) this.socket.write(response)
  }

  private statementName(name: string): string {
    return `chessql_${this.id}_${name}`
  }

  /** Prepared statement names are per connection, but all connections share one backend. */
  private renameStatement(type: string, raw: Buffer): Buffer {
    const body = raw.subarray(5)
    let at = 0
    if (type === 'B') {
      at = body.indexOf(0) + 1
      this.portals.set(body.toString('utf8', 0, at - 1), this.statements.get(body.toString('utf8', at, body.indexOf(0, at))))
    }
    if (type === 'D' || type === 'C') {
      if (body[0] !== 0x53) return raw // a portal
      at = 1
    }
    const end = body.indexOf(0, at)
    const name = body.toString('utf8', at, end)
    if (type === 'P') this.statements.set(name, findCopyIn(body.toString('utf8', end + 1, body.indexOf(0, end + 1))))
    return message(type, Buffer.concat([body.subarray(0, at), Buffer.from(this.statementName(name)), body.subarray(end)]))
  }

  /** Runs the extended-protocol messages collected so far. `end` is Sync or Flush. */
  private async runBatch(end: Buffer): Promise<void> {
    const batch = this.batch
    this.batch = []
    const syncs = end[0] === SYNC[0]
    if (!batch.length && !syncs) return // a Flush of nothing must not occupy the backend

    const last = batch.at(-1)
    if (last?.copy && !this.skipping && batch.filter(({ raw }) => raw[0] === last.raw[0]).length === 1) {
      let response = await this.run([...batch.slice(0, -1).map(({ raw }) => raw), FLUSH])
      if (!failed(response)) response = Buffer.concat([response, await this.probeCopy(last.copy)])
      this.send(response)
      if (!failed(response)) this.copy = { begin: last.raw, extended: true, data: [] } // PostgreSQL ignores a Sync here
      else if (syncs) this.finish(await this.run([SYNC]))
      return
    }

    const response = await this.run([...batch.flatMap(({ raw }) => (raw[0] === 0x45 ? [raw, COPY_REFUSED] : [raw])), end])
    if (syncs) this.finish(response)
    else this.send(response)
  }

  // COPY FROM STDIN
  //
  // The backend cannot pause in the middle of a statement to wait for the network. So the server
  // asks the client for the data by itself, and runs the statement once it has all of it.

  private async simpleQuery(raw: Buffer): Promise<void> {
    const copy = this.skipping ? undefined : findCopyIn(raw.toString('utf8', 5, raw.length - 1))
    if (!copy) return this.finish(await this.run([raw, COPY_REFUSED]))
    // No Sync after success: it would commit an implicit transaction that is still open.
    const ready = await this.probeCopy(copy)
    if (failed(ready)) return this.finish(Buffer.concat([ready, await this.run([SYNC])]))
    this.send(ready)
    this.copy = { begin: raw, extended: false, data: [] }
  }

  /** Builds CopyInResponse from the columns of the target. Returns the error if that fails. */
  private async probeCopy({ columns, binary }: CopyIn): Promise<Buffer> {
    const name = this.statementName('copy probe') + '\0'
    const response = await this.run([message('P', `${name}${columns}\0\0\0`), message('D', `S${name}`), message('C', `S${name}`), FLUSH])
    for (const { type, raw, body } of split(response)) {
      if (type === 'E') return raw
      if (type !== 'T') continue
      const ready = Buffer.alloc(3 + 2 * body.readInt16BE(0))
      ready[0] = Number(binary)
      ready.set(body.subarray(0, 2), 1)
      for (let i = 3; i < ready.length; i += 2) ready.writeInt16BE(Number(binary), i)
      return message('G', ready)
    }
    throw new Error('PostgreSQL did not describe the COPY target')
  }

  private async continueCopy(type: string, raw: Buffer): Promise<void> {
    if (type === 'd') { this.copy!.data.push(raw); return }
    if (type !== 'c' && type !== 'f') return // Flush and Sync are ignored during COPY
    const { begin, extended, data } = this.copy!
    this.copy = undefined
    const response = await this.run([begin, ...(type === 'c' ? data : []), raw, ...(extended ? [FLUSH] : [])])
    // The client has already had its CopyInResponse.
    const rest = Buffer.concat([...split(response)].filter((part) => part.type !== 'G').map((part) => part.raw))
    if (extended) this.send(rest)
    else this.finish(rest)
  }

  /** Leaves the backend as if this client had never been there. */
  private async cleanUp(): Promise<void> {
    if (!this.shared.sessions.delete(this)) return
    await this.shared.turnstile.enter(this)
    const { db, sessions, turnstile } = this.shared
    // Sync would commit an implicit transaction, so roll back first. After an error the backend
    // skips everything up to a Sync, so roll back again behind it.
    await db.run(Buffer.concat([query('rollback'), SYNC, query('rollback')]))
    // Session state such as SET and temporary tables is shared, so it goes when nobody is left.
    if (sessions.size === 0) await db.run(query('discard all'))
    else for (const name of this.statements.keys()) await db.run(message('C', 'S' + this.statementName(name) + '\0'))
    await db.run(SYNC)
    await db.persist(true)
    turnstile.leave(this)
  }
}
