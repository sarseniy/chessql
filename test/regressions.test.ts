// One test for each way the first version lost data, mixed up a transaction or hung.

import assert from 'node:assert/strict'
import { connect, type Socket } from 'node:net'
import { test } from 'node:test'
import { decodeGame, encodeGame } from '../src/codec.ts'
import { readFileSync } from 'node:fs'
import { brotliDecompressSync, crc32 } from 'node:zlib'
import { formatPgn, Journal, parsePgn } from '../src/journal.ts'
import { request } from '../src/stores/http.ts'
import { MemoryStore, type Running, start } from './helpers.ts'

const msg = (type: string, ...parts: (string | Buffer)[]) => {
  const body = Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : p)))
  const head = Buffer.alloc(5)
  head.write(type)
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}
const Q = (sql: string) => msg('Q', sql + '\0')
const parse = (sql: string, name = '') => msg('P', `${name}\0${sql}\0\0\0`)
const bind = (name = '') => msg('B', `\0${name}\0\0\0\0\0\0\0`)
const execute = msg('E', '\0\0\0\0\0')
const describe = msg('D', 'P\0')
const flush = msg('H'), sync = msg('S'), copyDone = msg('c')
const run = (sql: string) => Buffer.concat([parse(sql), bind(), execute])

/** A client that sends exactly the bytes it is told to. */
class RawClient {
  socket: Socket
  private received = ''
  private raw = Buffer.alloc(0)
  constructor(port: number) {
    this.socket = connect(port, '127.0.0.1')
    this.socket.on('error', () => {})
    this.socket.on('data', (data: Buffer) => {
      this.raw = Buffer.concat([this.raw, data])
      while (this.raw.length >= 5 && this.raw.length > this.raw.readInt32BE(1)) {
        const end = 1 + this.raw.readInt32BE(1)
        const type = String.fromCharCode(this.raw[0])
        this.received += type === 'Z' ? 'Z' + String.fromCharCode(this.raw[5]) : type === 'S' ? '' : type
        this.raw = this.raw.subarray(end)
      }
    })
    const startup = Buffer.from('\0\0\0\0\0\x03\0\0user\0me\0\0', 'latin1')
    startup.writeInt32BE(startup.length)
    this.socket.write(startup)
  }
  /** Sends messages and waits until the reply since the last call ends with `ending`. */
  async send(ending: string, ...messages: Buffer[]): Promise<string> {
    this.socket.write(Buffer.concat(messages))
    for (let i = 0; i < 400; i++) {
      if (this.received.endsWith(ending)) {
        const reply = this.received
        this.received = ''
        return reply
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`waited for ${ending}, got "${this.received}"`)
  }
}
const raw = async (server: Running) => {
  const client = new RawClient(server.config.port)
  await client.send('ZI')
  return client
}

async function restarted(store: MemoryStore, stop: () => Promise<void>, check: (server: Running) => Promise<void>) {
  const commits = [...store.commits]
  await stop()
  store.commits = commits // what a crash at this moment would have left behind
  const server = await start(store)
  await check(server)
  await server.stop()
}
const ints = async (server: Running, sql = 'select i from t order by i') => (await (await server.connect()).query({ text: sql, rowMode: 'array' })).rows.flat()

test('COMMIT is not confirmed on Flush before it is stored', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  await client.send('ZT', Q('begin; insert into t values (1)'))
  await client.send('C', run('commit'), flush)
  await restarted(store, () => server.stop(), async (again) => assert.deepEqual(await ints(again), [1]))
})

test('writes after a WAL segment switch are stored', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const client = await raw(server)
  for (const sql of ['create table t (i int)', 'select pg_switch_wal()', 'insert into t values (1)', 'select pg_switch_wal()', 'insert into t values (2)']) {
    await client.send('ZI', Q(sql))
  }
  await restarted(store, () => server.stop(), async (again) => assert.deepEqual(await ints(again), [1, 2]))
})

test('synchronous_commit = off does not lose commits', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  await client.send('ZI', Q('set synchronous_commit = off'))
  await client.send('ZI', Q('insert into t values (1)'))
  await restarted(store, () => server.stop(), async (again) => assert.deepEqual(await ints(again), [1]))
})

test('after a storage failure nothing else runs', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const [a, b] = [await raw(server), await raw(server)]
  await a.send('ZI', Q('create table t (i int)'))
  store.failAfter = 0
  a.socket.write(Q('insert into t values (1)'))
  b.socket.write(Q('insert into t values (2)'))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(server.panics.length, 1)
  assert.equal(store.commits.length, 2) // the table, and the attempt that failed
  await server.db.close()
})

test('a simple query does not overtake the extended protocol', async () => {
  const server = await start(new MemoryStore())
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  await client.send('ZT', Q('begin'))
  assert.equal(await client.send('ZI', run('insert into t values (1)'), Q('rollback')), '12CCZI')
  assert.deepEqual(await ints(server), [])
  await server.stop()
})

test('a client that disconnects without Sync commits nothing', async () => {
  const server = await start(new MemoryStore())
  const observer = await raw(server)
  await observer.send('ZI', Q('create table t (i int primary key)'))
  const first = await raw(server)
  await first.send('C', run('insert into t values (1)'), flush)
  first.socket.destroy()
  const second = await raw(server) // the same, but the backend is skipping messages after an error
  await second.send('ZT', Q('begin; insert into t values (2)'))
  await second.send('E', run('insert into t values (2)'), flush)
  second.socket.destroy()
  assert.deepEqual(await ints(server), [])
  await server.stop()
})

test('a damaged last commit is an error, an unfinished one is reported', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const client = await raw(server)
  await client.send('ZI', Q(`create table t (${Array.from({ length: 60 }, (_, i) => `column${i} int unique`)})`))
  await client.send('ZI', Q('insert into t values (1)'))
  await server.stop()

  const [{ lines }] = parsePgn(store.commits[1][0])
  const data = decodeGame(lines)!
  data[30] ^= 1
  const forged = encodeGame(data.subarray(0, encodeGame(data).bytes))
  await assert.rejects(start(Object.assign(new MemoryStore(), { commits: [store.commits[0], [formatPgn('Commit 2', 'Game 1', forged.lines, '*')]] })), /damaged/)

  const cut = await start(Object.assign(new MemoryStore(), { commits: [store.commits[0].slice(0, -1)] }))
  assert.equal(cut.db.stats.unfinished, 1)
  await cut.stop()
})

test('COPY runs statement triggers once', async () => {
  const server = await start(new MemoryStore())
  const client = await raw(server)
  await client.send('ZI', Q(`create table t (i int); create table audit (i serial);
    create function log() returns trigger language plpgsql as 'begin insert into audit default values; return null; end';
    create trigger log after insert on t for each statement execute function log()`))
  await client.send('G', Q('copy t from stdin'))
  await client.send('ZI', msg('d', '1\n'), copyDone)
  assert.deepEqual(await ints(server, 'select count(*)::int from audit'), [1])
  await server.stop()
})

test('COPY FROM STDIN in all its spellings', async () => {
  const server = await start(new MemoryStore())
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int, "from; stdin" text)'))
  let i = 0
  for (const sql of ['copy t from /* a /* nested */ comment */ stdin', 'COPY t (i, "from; stdin") FROM STDOUT -- odd but legal\n;', `copy public.t from stdin with (delimiter E'\\t', null ';')`]) {
    assert.equal(await client.send('G', Q(sql)), 'G', sql)
    assert.equal(await client.send('ZI', msg('d', `${++i}\tx\n`), copyDone), 'CZI', sql)
  }
  // In a transaction, with FREEZE, which wants the table to be made in the same subtransaction.
  await client.send('ZT', Q('begin; create table f (i int)'))
  await client.send('G', Q('copy f from stdin with (freeze)'))
  await client.send('ZT', msg('d', '1\n'), copyDone)
  await client.send('ZI', Q('commit'))
  // Extended protocol, all at once, and described first.
  assert.equal(await client.send('G', parse('copy t from stdin'), bind(), describe, execute, sync), '12nG')
  assert.equal(await client.send('ZI', msg('d', '4\tx\n'), copyDone, sync), 'CZI')
  assert.equal(await client.send('n', parse('copy t from stdin'), msg('D', 'S\0'), flush), '1tn')
  assert.equal(await client.send('G', bind(), execute, flush), '2G')
  assert.equal(await client.send('ZI', msg('f', 'no\0'), sync), 'EZI')
  assert.equal(await client.send('ZI', run('copy t from stdin'), msg('d', '5\tx\n'), copyDone, sync), '12GCZI')
  // Mixed with other statements it is refused, and takes the others down with it.
  assert.match(await client.send('ZI', run(`insert into t values (9)`), run('copy t from stdin'), sync), /E.*ZI$/)
  assert.match(await client.send('ZI', Q('insert into t values (9); copy t from stdin')), /E.*ZI$/)
  assert.deepEqual(await ints(server), [1, 2, 3, 4, 5])
  await server.stop()
})

test('an asynchronous COMMIT is not confirmed on Flush before it is stored', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  await client.send('ZI', Q('set synchronous_commit = off'))
  await client.send('ZT', Q('begin; insert into t values (1)'))
  assert.equal(await client.send('C', run('commit'), flush), '12C')
  await restarted(store, () => server.stop(), async (again) => assert.deepEqual(await ints(again), [1]))
})

test('COPY does not commit an implicit transaction before it has its data', async () => {
  const server = await start(new MemoryStore())
  await (await raw(server)).send('ZI', Q('create table t (i int)'))
  const failing = await raw(server)
  await failing.send('C', run('insert into t values (1)'), flush)
  await failing.send('G', Q('copy t from stdin'))
  await failing.send('ZI', msg('d', 'not a number\n'), copyDone)
  const vanishing = await raw(server)
  await vanishing.send('C', run('insert into t values (2)'), flush)
  await vanishing.send('G', Q('copy t from stdin'))
  vanishing.socket.destroy()
  assert.deepEqual(await ints(server), [])
  await server.stop()
})

test('a last game that can no longer be decoded is an error', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  await client.send('ZI', Q('insert into t values (1)'))
  await server.stop()
  const game = store.commits[1][0]
  for (const damaged of [game.replace(/\S+( \S+\n)$/, 'e9$1'), game.replace(/\n\n.*/, '\n\n*')]) {
    store.commits[1][0] = damaged
    await assert.rejects(start(store), /Game 1 of Commit 2 is damaged/)
  }
})

test('a replay that stops at the last record is an error', async () => {
  const store = new MemoryStore()
  const server = await start(store)
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  await client.send('ZI', Q('insert into t values (1)'))
  await server.stop()
  // The same journal, with the checksum of the last WAL record broken.
  const genesis = crc32(brotliDecompressSync(readFileSync(new URL('../assets/base.tar.br', import.meta.url))))
  const { chunks } = await new Journal(store, genesis).load()
  const { position, bytes } = chunks.at(-1)!
  const length = 34 // a commit record: 24 bytes of header, with the checksum in the last four, and 10 of data
  const record = [...Array(bytes.length).keys()].reverse().find((i) => (position + i) % 8 === 0 && i + 4 <= bytes.length && bytes.readUInt32LE(i) === length)!
  bytes[record + 20] ^= 1
  const forged = new MemoryStore()
  const journal = new Journal(forged, genesis)
  for (const chunk of chunks) await journal.append(chunk)
  await assert.rejects(start(forged), /recovery stopped/)
})

test('COPY that the server fails to foresee does not hang', async () => {
  const server = await start(new MemoryStore())
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  assert.match(await client.send('ZI', run('copy t from stdin'), run('select 1'), sync), /E.*ZI$/)
  await client.send('G', Q('-- hi\rcopy t from stdin'))
  assert.equal(await client.send('ZI', msg('d', '1\n'), copyDone), 'CZI')
  await server.stop()
})

test('COPY while the backend is skipping to Sync', async () => {
  const server = await start(new MemoryStore())
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  await client.send('E', run('select 1/0'), flush)
  assert.equal(await client.send('ZI', run('copy t from stdin'), sync), 'ZI')
  await client.send('E', run('select 1/0'), flush)
  assert.equal(await client.send('ZI', Q('copy t from stdin'), sync), 'ZI')
  assert.deepEqual(server.panics, [])
  await server.stop()
})

test('an idle Flush does not block the others', async () => {
  const server = await start(new MemoryStore())
  const [a, b] = [await raw(server), await raw(server)]
  a.socket.write(flush)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(await b.send('ZI', Q('select 1')), 'TDCZI')
  await server.stop()
})

test('credentials stay out of error messages', async () => {
  const real = globalThis.fetch
  const headers = { authorization: 'Bearer lip_secret', cookie: 'lang=en; session=hunter22; mode=1' }
  try {
    globalThis.fetch = async () => new Response('bad header: Bearer lip_secret, lip_secret, session=hunter22, hunter22', { status: 400 })
    await assert.rejects(request('https://example.test/', { headers }), (error: Error) => /400/.test(error.message) && !/lip_secret|hunter22/.test(error.message))
    globalThis.fetch = async () => { throw new TypeError('invalid header value Bearer lip_secret') }
    await assert.rejects(request('https://example.test/', { headers }, 1), (error: Error) => !/lip_secret/.test(error.message))
  } finally {
    globalThis.fetch = real
  }
})

test('a rate limit is waited out, whatever the status code', async (t) => {
  t.mock.method(console, 'error', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response('{"message":"Rate limit exceeded - slow down."}', { status: 400 }) : new Response('ok'))
  const response = request('https://example.test/')
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(60_000)
  assert.equal(calls, 1)
  t.mock.timers.tick(2_000)
  assert.equal(await (await response).text(), 'ok')
})

test('an unnamed statement survives the Sync after its Parse', async () => {
  const server = await start(new MemoryStore())
  const client = await raw(server)
  await client.send('ZI', Q('create table t (i int)'))
  for (let round = 0; round < 2; round++) {
    assert.equal(await client.send('ZI', parse('insert into t values (1)'), msg('D', 'S\0'), sync), '1tnZI')
    assert.equal(await client.send('ZI', bind(), execute, sync), '2CZI')
  }
  await server.stop()
})
