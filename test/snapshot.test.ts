import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Database } from '../src/database.ts'
import { formatPgn } from '../src/journal.ts'
import { MemoryStore, start } from './helpers.ts'

const titles = (store: MemoryStore) => store.commits.flat().map((pgn) => /White "(.*)"/.exec(pgn)![1])
const snapshotOf = (db: Database) => new Promise<{ commit: number; games: number; removed: number }>((resolve, reject) => {
  db.onSnapshot = (result) => (result instanceof Error ? reject(result) : resolve(result))
})

test('a snapshot replaces the games before it and holds the whole database', async () => {
  const store = new MemoryStore()
  store.commits.push([formatPgn('Anderssen', 'Kieseritzky', [{ at: 0, moves: ['e4', 'e5'] }], '*')])
  let run = await start(store, 30)
  let client = await run.connect()
  let snapshot = snapshotOf(run.db)
  await client.query(`create table t (id int primary key, v text); create unlogged table u (i int); create sequence s; create schema x; create materialized view m as select 1 as one`)
  await client.query('create database other strategy file_copy')
  await client.query('create temporary table temp as select 1')
  for (let i = 0; i < 40; i++) await client.query(`insert into t select g, md5(g::text) from generate_series(${i * 20}, ${i * 20 + 19}) g`)
  const { removed, games } = await snapshot
  assert.ok(games < 200, `a new database takes ${games} games`)
  assert.ok(removed >= 30)
  await client.query(`update t set v = 'changed' where id = 5; select nextval('s')`)
  await client.query('truncate u')
  await client.query('drop database other')

  const sum = 'select count(*)::int as n, md5(string_agg(id || v, \'\' order by id)) as h, (select one from m) as one from t'
  for (let round = 0; round < 3; round++) {
    const before = (await client.query(sum)).rows
    await run.stop()
    const left = titles(store).filter((title) => title !== 'Anderssen')
    const latest = Math.max(...left.map((title) => Number(/^Snapshot (\d+)$/.exec(title)?.[1] ?? 0)))
    assert.ok(left.length < titles(store).length && left.every((title) => title === `Snapshot ${latest}` || Number(/^Commit (\d+)$/.exec(title)?.[1]) > latest), left.join())
    run = await start(store, 5)
    assert.ok(run.db.stats.snapshotGames > 0)
    client = await run.connect()
    assert.deepEqual((await client.query(sum)).rows, before)
    assert.ok((await client.query(`select nextval('s')::int as n`)).rows[0].n > 1) // it skips some after a crash
    snapshot = snapshotOf(run.db)
    let done = false
    void snapshot.then(() => { done = true })
    for (let i = 0; !done && i < 200; i++) await client.query('insert into t values ($1, $2)', [10000 + round * 1000 + i, 'more'])
    if (round === 0) await client.query('select pg_switch_wal()')
    await snapshot
  }
  for (const sql of ['vacuum full t', 'reindex table t', 'analyze']) await client.query(sql)
  await run.stop()
})

test('commits go on while a snapshot is being stored, and it can fail without harm', async () => {
  const store = new MemoryStore()
  const append = store.append.bind(store)
  let release = () => {}
  let failing = true, held = false
  store.append = async (pgns) => {
    if (!/White "Snapshot/.test(pgns[0])) return append(pgns)
    if (failing) throw new Error('no room for snapshots')
    if (!held) {
      held = true
      await append(pgns.slice(0, 1))
      await new Promise<void>((resolve) => { release = resolve })
    }
    return append(pgns)
  }
  const run = await start(store, 5)
  const client = await run.connect()
  await client.query('create table t (i int)')
  const failure = snapshotOf(run.db)
  failure.catch(() => {})
  for (let i = 0; i < 5; i++) await client.query('insert into t values (1)')
  await assert.rejects(failure, /no room/)
  failing = false

  const snapshot = snapshotOf(run.db)
  const inserts = (async () => { for (let i = 0; i < 12; i++) await client.query('insert into t values (1)') })()
  while (!titles(store).some((title) => title.startsWith('Snapshot'))) await new Promise((resolve) => setTimeout(resolve, 5))
  release()
  await inserts
  await snapshot
  await run.stop()
  const again = await start(store)
  assert.deepEqual((await (await again.connect()).query('select count(*)::int as n from t')).rows, [{ n: 17 }])
  await again.stop()
})

test('a snapshot with games missing or damaged is an error once the games it replaced are gone', async () => {
  const store = new MemoryStore()
  const run = await start(store, 5)
  const client = await run.connect()
  const snapshot = snapshotOf(run.db)
  await client.query('create table t as select md5(g::text) from generate_series(1, 300) g')
  await client.query('insert into t values (1)')
  const { games } = await snapshot
  await run.stop()
  assert.ok(games > 1 && titles(store).every((title) => title.startsWith('Snapshot')))
  const whole = store.commits.flat()
  store.commits = [whole.slice(1)]
  await assert.rejects(start(store), /games of snapshot \d+ are missing/)
  store.commits = [[whole[0].replace(/\n\n1\. \S+/, '\n\n1. e9'), ...whole.slice(1)]]
  await assert.rejects(start(store), /Game 1 of Snapshot \d+ is damaged/)
})
