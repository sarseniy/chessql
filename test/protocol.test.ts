import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { after, before, test } from 'node:test'
import postgres from 'postgres'
import { MemoryStore, type Running, start } from './helpers.ts'

let run: Running
before(async () => { run = await start(new MemoryStore()) })
after(() => run.stop())

test('it is PostgreSQL', async () => {
  const client = await run.connect()
  const { rows } = await client.query('select version()')
  assert.match(rows[0].version, /^PostgreSQL \d+/)
})

test('transactions of different clients do not mix', async () => {
  const [a, b] = await Promise.all([run.connect(), run.connect()])
  await a.query('create table mix (who text)')
  await a.query('begin')
  await a.query(`insert into mix values ('a')`)
  let done = false
  const waiting = b.query(`insert into mix values ('b')`).then(() => { done = true })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(done, false)
  await a.query('rollback')
  await waiting
  assert.deepEqual((await b.query('table mix')).rows, [{ who: 'b' }])
})

test('a client that vanishes in a transaction releases the others', async () => {
  const [a, b] = await Promise.all([run.connect(), run.connect()])
  await b.query('create table gone (a int)')
  await a.query('begin; insert into gone values (1)')
  await a.end()
  assert.deepEqual((await b.query('table gone')).rows, [])
})

test('clients can use the same prepared statement name, and errors do not break the session', async () => {
  const [a, b] = await Promise.all([run.connect(), run.connect()])
  for (let i = 0; i < 3; i++) {
    assert.deepEqual((await a.query({ name: 'q', text: 'select $1::int + 1 as r', values: [i] })).rows, [{ r: i + 1 }])
    assert.deepEqual((await b.query({ name: 'q', text: 'select $1::text as r', values: [i] })).rows, [{ r: String(i) }])
    await assert.rejects(a.query('selec 1', []), /syntax error/)
    await assert.rejects(b.query('select 1/$1::int', [0]), /division by zero/)
  }
})

test('postgres.js, which describes and flushes before it binds', async () => {
  const sql = postgres({ ...run.config, max: 4, onnotice() {} })
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => sql`select ${i}::int as n, ${'x' + i} as s`))
  assert.deepEqual(results.map(([row]) => ({ ...row })), Array.from({ length: 20 }, (_, i) => ({ n: i, s: 'x' + i })))
  await sql`create table pjs (a int, b text)`
  await sql.begin((tx) => tx`insert into pjs ${tx([{ a: 1, b: 'one' }, { a: 2, b: 'two' }])}`)
  const stream = await sql`copy pjs (a, b) from stdin`.writable()
  await new Promise<void>((resolve, reject) => stream.on('error', reject).on('finish', resolve).end('3\tthree\n4\tfour\n'))
  assert.equal((await sql`select from pjs`).count, 4)
  await sql.end()
})

/** Sends raw simple-protocol messages and returns the types of the reply up to ReadyForQuery. */
async function raw(...messages: [type: string, body: string][]): Promise<string> {
  const socket = connect(run.config.port, '127.0.0.1')
  const received: Buffer[] = []
  const reply = (untilReady: number) => new Promise<void>((resolve) => {
    const look = () => {
      if (types(Buffer.concat(received)).split('Z').length > untilReady) { socket.off('data', look); resolve() }
    }
    socket.on('data', look)
    look()
  })
  socket.on('data', (data: Buffer) => received.push(data))
  const startup = Buffer.from('\0\0\0\0\0\x03\0\0user\0me\0\0', 'latin1')
  startup.writeInt32BE(startup.length)
  socket.write(startup)
  await reply(1)
  const greeted = Buffer.concat(received).length
  for (const [type, body] of messages) {
    const head = Buffer.alloc(5)
    head.write(type)
    head.writeInt32BE(Buffer.byteLength(body) + 4, 1)
    socket.write(Buffer.concat([head, Buffer.from(body)]))
  }
  await reply(2)
  socket.destroy()
  return types(Buffer.concat(received).subarray(greeted))
}
const types = (stream: Buffer) => {
  let out = ''
  for (let at = 0; at + 5 <= stream.length; at += 1 + stream.readInt32BE(at + 1)) out += String.fromCharCode(stream[at])
  return out
}

test('COPY FROM STDIN: data, failure, bad table and unsupported form', async () => {
  const client = await run.connect()
  await client.query('create table copied (a int, b text)')
  assert.equal(await raw(['Q', '-- restore\nCOPY copied (a, b) FROM stdin;\0'], ['d', '1\tx\n2\t'], ['d', 'y\n'], ['c', '']), 'GCZ')
  assert.equal(await raw(['Q', 'copy copied from stdin\0'], ['d', '3\tz\n'], ['f', 'no\0']), 'GEZ')
  assert.equal(await raw(['Q', 'copy nowhere from stdin\0']), 'EZ')
  assert.equal(await raw(['Q', 'select 1; copy copied from stdin\0']), 'TDCGEZ')
  await client.query(`insert into copied values (9, 'how to copy this from stdin')`)
  assert.deepEqual((await client.query('select a from copied order by a')).rows, [{ a: 1 }, { a: 2 }, { a: 9 }])
})
