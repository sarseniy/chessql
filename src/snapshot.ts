// A snapshot is the data directory at a checkpoint, stored as its difference from the base image.
// Most of a small database is system catalogs that hardly differ from the base, so files are
// XORed with their original: what has not changed becomes zeros, and those compress to nothing.
//
//   length of the index u32 | index as JSON | contents of the files | contents of the WAL

import type { WalChunk } from './journal.ts'
import type { TarEntry } from './tar.ts'

interface Index {
  directories: string[]
  /** Files of the base image that no longer exist. */
  deleted: string[]
  files: [name: string, size: number][]
  wal: [position: number, size: number][]
}

/** The part of Emscripten's file system that is needed here. */
export interface FileSystem {
  readdir(path: string): string[]
  stat(path: string): { mode: number }
  isDir(mode: number): boolean
  readFile(path: string): Uint8Array
}

// WAL is handled separately. The others are caches, or belong to a running process: PostgreSQL
// recreates or ignores them. Files named t<n>_<n> are temporary tables.
const SKIP = /^\/pg_wal\/|^\/postmaster\.|^\/pg_stat_tmp\/|\/pg_internal\.init|\/pgsql_tmp|\/t\d+_\d+[^/]*$/

/** What a file is stored as a difference from. A new database starts as a copy of template1, which is number 1. */
const originalOf = (base: Map<string, TarEntry>, name: string) =>
  (base.get(name) ?? base.get(name.replace(/^\/base\/\d+\//, '/base/1/')))?.data

function xor(data: Buffer, original: Buffer | undefined): void {
  if (!original) return
  for (let i = Math.min(data.length, original.length) - 1; i >= 0; i--) data[i] ^= original[i]
}

export function takeSnapshot(fs: FileSystem, root: string, base: TarEntry[], wal: WalChunk[]): Buffer {
  const originals = new Map(base.filter(({ name }) => !SKIP.test(name)).map((entry) => [entry.name, entry]))
  const missing = new Set(originals.keys())
  const index: Index = { directories: [], deleted: [], files: [], wal: wal.map(({ position, bytes }) => [position, bytes.length]) }
  const contents: Buffer[] = []
  const visit = (directory: string) => {
    for (const child of fs.readdir(root + directory)) {
      const name = `${directory}/${child}`
      if (child === '.' || child === '..' || SKIP.test(name)) continue
      missing.delete(name)
      if (fs.isDir(fs.stat(root + name).mode)) {
        if (!originals.has(name)) index.directories.push(name)
        visit(name)
        continue
      }
      const data = Buffer.from(fs.readFile(root + name))
      if (originals.get(name)?.data.equals(data)) continue
      xor(data, originalOf(originals, name))
      index.files.push([name, data.length])
      contents.push(data)
    }
  }
  visit('')
  index.deleted = [...missing]
  const json = Buffer.from(JSON.stringify(index))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(json.length)
  return Buffer.concat([length, json, ...contents, ...wal.map((chunk) => chunk.bytes)])
}

/** Returns the data directory without its WAL, and the WAL to put into it. */
export function applySnapshot(snapshot: Buffer, base: TarEntry[]): { entries: TarEntry[]; wal: WalChunk[] } {
  let at = 4 + snapshot.readUInt32BE(0)
  const index = JSON.parse(snapshot.toString('utf8', 4, at)) as Index
  const take = (size: number) => snapshot.subarray(at, (at += size))
  const originals = new Map(base.map((entry) => [entry.name, entry]))
  const entries = new Map([...originals].filter(([name]) => !/\/pg_internal\.init$/.test(name)))
  for (const name of index.deleted) entries.delete(name)
  for (const name of index.directories) entries.set(name, { name, data: Buffer.alloc(0), directory: true })
  for (const [name, size] of index.files) {
    const data = Buffer.from(take(size))
    xor(data, originalOf(originals, name))
    entries.set(name, { name, data })
  }
  return { entries: [...entries.values()], wal: index.wal.map(([position, size]) => ({ position, bytes: take(size) })) }
}
