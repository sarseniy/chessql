// The two slow ones, in a file of their own so that they run in parallel with the rest.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryStore, start } from './helpers.ts'

const rows = async (client: { query(sql: string): Promise<{ rows: unknown[] }> }, sql: string) => (await client.query(sql)).rows

test('a crash during a large open transaction does not corrupt later writes', async () => {
  const store = new MemoryStore()
  let run = await start(store)
  let client = await run.connect()
  await client.query('create table big (a int, b text)')
  // Big enough to push unfinished WAL out of PostgreSQL's buffers and into the store.
  await client.query('begin')
  await client.query(`insert into big select g, repeat('x', 100) from generate_series(1, 32000) g`)
  assert.ok(store.commits.length > 1, 'expected part of the open transaction to be stored')
  const atCrash = [...store.commits]
  await run.stop()
  store.commits = atCrash // forget the rollback that stopping caused

  for (let round = 0; round < 3; round++) {
    run = await start(store)
    client = await run.connect()
    assert.deepEqual(await rows(client, 'select count(*)::int as n from big'), [{ n: round }])
    await client.query(`insert into big values ($1, 'after')`, [round])
    await run.stop()
  }
})

test('more WAL than one 16 MB segment', async () => {
  const store = new MemoryStore()
  let run = await start(store)
  let client = await run.connect()
  await client.query(`create table big as select g as id, repeat(chr(65 + g % 26), 1900) as filler from generate_series(1, 14000) g`)
  await client.query('create index on big (id)')
  await client.query('checkpoint')
  await client.query('update big set filler = $1 where id = 7', ['seven'])
  const sum = 'select count(*)::int as n, sum(hashtext(filler)::bigint)::text as h from big'
  const before = await rows(client, sum)
  const { rows: [{ lsn }] } = await client.query('select pg_current_wal_lsn()::text as lsn')
  assert.ok(parseInt(lsn.split('/')[1], 16) > 2 * 16 * 1024 * 1024, lsn)
  await run.stop()
  run = await start(store)
  client = await run.connect()
  assert.deepEqual(await rows(client, sum), before)
  await run.stop()
})
