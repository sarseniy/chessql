import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Store, StoredGames } from '../journal.ts'

/** A folder with one PGN file per commit, and a few for a snapshot. */
export class FileStore implements Store {
  readonly name: string
  private dir: string
  private count = 0

  constructor(dir: string) {
    this.dir = dir
    this.name = dir
  }

  async load(): Promise<StoredGames[]> {
    await mkdir(this.dir, { recursive: true })
    const files = (await readdir(this.dir)).filter((file) => file.endsWith('.pgn'))
    this.count = Math.max(0, ...files.map((file) => parseInt(file, 10) || 0))
    const games = []
    for (const file of files) games.push({ id: file, pgn: await readFile(join(this.dir, file), 'utf8') })
    return games
  }

  async append(pgns: string[]): Promise<string[]> {
    const file = `${String(++this.count).padStart(8, '0')}.pgn`
    const path = join(this.dir, file)
    await sync(path + '.tmp', 'w', pgns.join('\n\n'))
    await rename(path + '.tmp', path)
    await sync(this.dir, 'r')
    return [file]
  }

  async remove(ids: string[]): Promise<void> {
    for (const file of ids) await rm(join(this.dir, file), { force: true })
  }
}

async function sync(path: string, flags: string, content?: string): Promise<void> {
  const file = await open(path, flags)
  try {
    if (content !== undefined) await file.writeFile(content)
    await file.sync()
  } finally {
    await file.close()
  }
}
