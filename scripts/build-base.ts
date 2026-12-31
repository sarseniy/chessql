// Builds assets/base.tar.br, the empty cluster every database starts from.
//
// The stored WAL only makes sense on top of the exact image it was written against, so
// rebuilding this file makes all existing databases unreadable. Do it only when upgrading
// PGlite, and treat it as a breaking change.

import { writeFileSync } from 'node:fs'
import { brotliCompressSync, constants, gunzipSync } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'
import { tarEntries } from '../src/tar.ts'

const settings = {
  // 'minimal' skips WAL for bulk loads into new tables, which would silently lose them here.
  wal_level: 'replica',
  // Torn pages cannot happen: the base image is immutable. Page images would cost 8 kB each.
  full_page_writes: 'off',
  // Keep segments in place, and never reuse one with old contents.
  wal_recycle: 'off',
  wal_keep_size: '64GB',
  autovacuum: 'off',
}

const first = await PGlite.create()
for (const [name, value] of Object.entries(settings)) await first.exec(`alter system set ${name} = '${value}'`)
await first.exec('vacuum (freeze, analyze)')
await first.exec('checkpoint')
const configured = await first.dumpDataDir('none')

// Start once more so that the settings are in effect for the final checkpoint.
const second = await PGlite.create({ loadDataDir: configured })
await second.exec('checkpoint')
const dump = Buffer.from(await (await second.dumpDataDir('gzip')).arrayBuffer())
const tar = gunzipSync(dump)
for (const { name } of tarEntries(tar)) if (/pg_wal\/0/.test(name)) console.log(name)

const packed = brotliCompressSync(tar, {
  params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: tar.length },
})
writeFileSync(new URL('../assets/base.tar.br', import.meta.url), packed)
console.log(`assets/base.tar.br: ${(packed.length / 1e6).toFixed(1)} MB (${(tar.length / 1e6).toFixed(1)} MB unpacked)`)
process.exit()
