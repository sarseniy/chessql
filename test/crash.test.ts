// Pulls the plug at random moments. After every restart the database must hold exactly what was
// confirmed. The one commit in flight may be there or not, but only as a whole.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryStore, start } from './helpers.ts'

test('random crashes never lose or invent a confirmed commit', async () => {
  let seed = Number(process.env.SEED ?? 20261231)
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  const store = new MemoryStore()
  const contents = 'select id, v from t order by id'
  let confirmed: string | undefined
  let model = new Map<number, string>()
  let crashes = 0, snapshots = 0

  for (let round = 0; round < Number(process.env.ROUNDS ?? 10); round++) {
    const run = await start(store, 5)
    run.db.onSnapshot = (result) => { if (!(result instanceof Error)) snapshots++ }
    const client = await run.connect()
    if (confirmed === undefined) await client.query('create table t (id int primary key, v text)')
    const found = new Map((await client.query(contents)).rows.map((row) => [row.id, row.v]))
    const state = JSON.stringify([...found])
    // After a crash the model holds the commit in flight, `confirmed` the state before it.
    if (confirmed !== undefined) assert.ok(state === confirmed || state === JSON.stringify([...model].sort((a, b) => a[0] - b[0])), `round ${round}, seed ${process.env.SEED}`)
    model = found
    confirmed = state

    const steps = 1 + random(6)
    for (let step = 0; step <= steps; step++) {
      const next = new Map(model)
      const statements: string[] = []
      for (let i = 0; i <= random(3); i++) {
        const id = random(500)
        const kind = random(4)
        if (kind === 0) { next.delete(id); statements.push(`delete from t where id = ${id}`) }
        else if (kind === 1) {
          const n = 1 + random(150)
          for (let k = id; k < id + n; k++) next.set(k, `${round}.${step}.${k}`)
          statements.push(`insert into t select k, '${round}.${step}.' || k from generate_series(${id}, ${id + n - 1}) k on conflict (id) do update set v = excluded.v`)
        } else { next.set(id, `v${seed}`); statements.push(`insert into t values (${id}, 'v${seed}') on conflict (id) do update set v = excluded.v`) }
      }
      if (random(8) === 0) statements.push('select pg_switch_wal()')
      if (step === steps) store.failAfter = random(3) // the plug: an upload that stops after so many games
      model = next
      try {
        await client.query(random(5) === 0 ? 'checkpoint' : 'select 1')
        await client.query(`begin; ${statements.join('; ')}; commit`)
        confirmed = JSON.stringify([...next].sort((a, b) => a[0] - b[0]))
      } catch {
        crashes++
        break
      }
    }
    store.failAfter = undefined
    await run.db.close()
    await run.server.close().catch(() => {})
  }
  assert.ok(crashes > 0 && snapshots > 0)
})
