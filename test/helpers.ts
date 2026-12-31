import pg from 'pg'
import { Database } from '../src/database.ts'
import type { Store } from '../src/journal.ts'
import { type RunningServer, serve } from '../src/server.ts'

export class MemoryStore implements Store {
  name = 'memory'
  commits: string[][] = []
  /** Set to make the next append fail after storing this many games. */
  failAfter: number | undefined

  async load() {
    return this.commits.flat().map((pgn) => ({ id: pgn, pgn }))
  }

  async remove(ids: string[]) {
    const failed = this.failAfter !== undefined
    if (failed) ids = ids.slice(0, this.failAfter)
    this.commits = this.commits.map((games) => games.filter((pgn) => !ids.includes(pgn))).filter((games) => games.length)
    if (failed) throw new Error('the board caught fire')
  }

  async append(pgns: string[]): Promise<string[]> {
    if (this.failAfter !== undefined) {
      this.commits.push(pgns.slice(0, this.failAfter))
      throw new Error('the board caught fire')
    }
    this.commits.push(pgns)
    return pgns
  }
}

export interface Running {
  db: Database
  server: RunningServer
  panics: Error[]
  config: { host: string; port: number; user: string; database: string }
  connect(): Promise<pg.Client>
  stop(): Promise<void>
}

export async function start(store: Store, snapshotAfter?: number): Promise<Running> {
  const db = await Database.open(store, { snapshotAfter })
  const panics: Error[] = []
  const server = await serve(db, { port: 0, host: '127.0.0.1', onPanic: (error) => panics.push(error) })
  const config = { host: '127.0.0.1', port: server.port, user: 'postgres', database: 'postgres' }
  const clients: pg.Client[] = []
  return {
    db, server, panics, config,
    async connect() {
      const client = new pg.Client(config)
      client.on('error', () => {})
      await client.connect()
      clients.push(client)
      return client
    },
    // Nothing is flushed here: stopping is no different from pulling the plug.
    async stop() {
      await Promise.all(clients.map((client) => client.end().catch(() => {})))
      await server.close()
      await db.close()
    },
  }
}
