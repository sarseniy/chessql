import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatPgn, Journal } from '../src/journal.ts'
import { MemoryStore, start } from './helpers.ts'

const rows = async (client: { query(sql: string): Promise<{ rows: unknown[] }> }, sql: string) => (await client.query(sql)).rows

test('data survives restarts, and reads store nothing', async () => {
  const store = new MemoryStore()
  let run = await start(store)
  let client = await run.connect()
  await client.query('create table players (id serial primary key, name text unique, joined timestamptz default now())')
  await client.query(`insert into players (name) values ('Judit Polgar'), ('Mikhail Tal')`)
  await client.query(`create view everyone as select name from players order by name`)
  const before = await rows(client, 'select * from players order by id')
  const commits = store.commits.length
  await client.query('select count(*) from players')
  assert.equal(store.commits.length, commits)
  await run.stop()

  for (let round = 0; round < 3; round++) {
    run = await start(store)
    client = await run.connect()
    assert.deepEqual(await rows(client, `select * from players where id <= 2 order by id`), before)
    await client.query('insert into players (name) values ($1)', [`Player ${round}`])
    await run.stop()
  }
  run = await start(store)
  client = await run.connect()
  assert.equal((await rows(client, 'table everyone')).length, 5)
  await assert.rejects(client.query(`insert into players (name) values ('Mikhail Tal')`), /duplicate key/)
  await run.stop()
})

test('rolled back work is gone, commits hidden in a longer transaction block are not', async () => {
  const store = new MemoryStore()
  let run = await start(store)
  let client = await run.connect()
  await client.query('create table t (a int)')
  await client.query('begin; insert into t values (1); rollback')
  await client.query('begin; insert into t values (2); commit; begin; insert into t values (3)')
  await run.stop()
  run = await start(store)
  client = await run.connect()
  assert.deepEqual(await rows(client, 'table t'), [{ a: 2 }])
  await run.stop()
})

test('when storing fails the client gets an error and a restart returns to the last stored commit', async () => {
  const store = new MemoryStore()
  let run = await start(store)
  let client = await run.connect()
  await client.query('create table t (a text)')
  await client.query(`insert into t values ('safe')`)
  store.failAfter = 1
  await assert.rejects(client.query(`insert into t select md5(g::text) from generate_series(1, 200) g`))
  assert.match(run.panics[0].message, /caught fire/)
  await run.db.close()

  store.failAfter = undefined
  for (const expected of [1, 2]) {
    run = await start(store)
    client = await run.connect()
    assert.deepEqual(await rows(client, 'select count(*)::int as n from t'), [{ n: expected }])
    await client.query(`insert into t values ('later')`)
    await run.stop()
  }
})

test('the journal notices missing games, forks and foreign databases, and tolerates duplicates', async () => {
  const store = new MemoryStore()
  const journal = new Journal(store, 7)
  const chunk = (text: string) => ({ position: 0, bytes: Buffer.from(text) })
  for (const text of ['one', 'two', 'three']) await journal.append(chunk(text))
  const saved = [...store.commits]
  const load = async (commits: string[][], genesis = 7) => {
    store.commits = commits
    return (await new Journal(store, genesis).load()).chunks.map((c) => c.bytes.toString())
  }
  const human = formatPgn('Anderssen', 'Kieseritzky', [{ at: 0, moves: 'e4 e5 Nf3 Nc6 Bb5 a6'.split(' ') }], '*')
  assert.deepEqual(await load([[human], saved[2], saved[0], saved[1], saved[0]]), ['one', 'two', 'three'])
  await assert.rejects(load([saved[0], saved[2]]), /missing or damaged/)
  await assert.rejects(load(saved, 8), /not created by this version/)

  const rival = new MemoryStore()
  const other = new Journal(rival, 7)
  await other.append(chunk('uno'))
  await assert.rejects(load([...saved, ...rival.commits]), /two servers/)
})
