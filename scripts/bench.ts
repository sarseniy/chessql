// Measures the parts that do not depend on somebody else's web site: npm run bench

import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { decodeGame, encodeGame, type Line } from '../src/codec.ts'
import { Database } from '../src/database.ts'
import { serve } from '../src/server.ts'
import { FileStore } from '../src/stores/files.ts'

const results: Record<string, string | number> = {}
const report = (name: string, value: string | number) => {
  results[name] = value
  console.log(name.padEnd(44), value)
}
const timed = async (work: () => unknown): Promise<number> => {
  const start = performance.now()
  await work()
  return performance.now() - start
}
const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]

// Codec
const games = Array.from({ length: 400 }, () => randomBytes(2500))
const endings: Record<string, number> = { checkmate: 0, draw: 0, 'ply limit': 0 }
let bytes = 0, plies = 0
const sizes: number[] = []
let encoded: Line[][] = []
const encodeMs = await timed(() => {
  for (const data of games) {
    const game = encodeGame(data)
    bytes += game.bytes
    plies += game.lines.reduce((sum, line) => sum + line.moves.length, 0)
    sizes.push(game.bytes)
    encoded.push(game.lines)
    endings[game.result === '*' ? 'ply limit' : game.result.includes('/') ? 'draw' : 'checkmate']++
  }
})
const decodeMs = await timed(() => encoded.forEach((lines) => decodeGame(lines)))
report('bytes per game, average', (bytes / games.length).toFixed(1))
report('bytes per game, fewest', Math.min(...sizes))
report('bytes per game, most', Math.max(...sizes))
report('bits per move', ((bytes * 8) / plies).toFixed(2))
report('games ended by checkmate / draw / ply limit', Object.values(endings).join(' / '))
report('encoding, kB/s', (bytes / encodeMs).toFixed(0))
report('decoding, kB/s', (bytes / decodeMs).toFixed(0))
encoded = []

// Server, with the games in a folder
const dir = await mkdtemp(join(tmpdir(), 'chessql-bench-'))
const open = async () => {
  const db = await Database.open(new FileStore(dir))
  const server = await serve(db, { port: 0, host: '127.0.0.1', onPanic: (error) => { throw error } })
  const client = new pg.Client({ host: '127.0.0.1', port: server.port, user: 'postgres', database: 'postgres' })
  await client.connect()
  let stored = 0
  db.onSnapshot = (result) => console.log('  snapshot', result)
  db.onCommit = (info) => { stored += info.games }
  return { client, count: () => stored, async stop() { await client.end(); await server.close(); await db.close() } }
}
report('start with no games, ms', (await timed(async () => (await open()).stop())).toFixed(0))

let run = await open()
await run.client.query('create table people (id int primary key, name text, score int)')
const latency = async (n: number, sql: (i: number) => string) => {
  const times: number[] = []
  for (let i = 0; i < n; i++) times.push(await timed(() => run.client.query(sql(i))))
  return median(times).toFixed(2)
}
let before = run.count()
report('insert one row, median ms', await latency(300, (i) => `insert into people values (${i}, 'Player ${i}', ${i})`))
report('games per single-row insert', ((run.count() - before) / 300).toFixed(2))
before = run.count()
report('insert 10,000 rows in one commit, ms', (await timed(() =>
  run.client.query(`insert into people select g, 'Player ' || g, g % 100 from generate_series(1000, 10999) g`))).toFixed(0))
report('games for those 10,000 rows', run.count() - before)
report('select by primary key, median ms', await latency(1000, (i) => `select * from people where id = ${1000 + i}`))
report('aggregate over 10,000 rows, median ms', await latency(50, () => 'select score, count(*) from people group by score'))

// Snapshots and recovery. Random text does not compress, so this makes a big database quickly.
await run.client.query('create table noise (h text)')
for (const megabytes of [1, 4]) {
  const { rows: [{ n }] } = await run.client.query('select count(*)::int as n from noise')
  for (let rows = n; rows < megabytes * 16_000; rows += 4000) {
    await run.client.query('insert into noise select md5(random()::text) from generate_series(1, 4000)')
  }
  await run.stop() // waits for a snapshot in progress
  report(`games for ${megabytes} MB of pages of random text`, await countGames())
  report(`start with ${megabytes} MB of pages of random text, ms`, (await timed(async () => { run = await open() })).toFixed(0))
}
await run.stop()
await rm(dir, { recursive: true })
console.log(JSON.stringify(results))
process.exit()

async function countGames(): Promise<number> {
  const { readFile } = await import('node:fs/promises')
  let n = 0
  for (const file of await readdir(dir)) n += (await readFile(join(dir, file), 'utf8')).match(/^\[Event /gm)?.length ?? 0
  return n
}
