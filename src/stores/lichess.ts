import type { Store, StoredGames } from '../journal.ts'
import { request } from './http.ts'

const API = 'https://lichess.org/api'
const CHAPTERS_PER_STUDY = 64

interface Study { id: string; free: number }

/**
 * Lichess studies, one game per chapter, through the official API.
 *
 * A study holds 64 chapters. When all are full, a private study named "chessql <root id> <n>"
 * is created to continue it, and all of them are found again by that name.
 */
export class LichessStore implements Store {
  readonly name: string
  private root: string
  private headers: Record<string, string>
  private studies: Study[] = []

  constructor(study: string, token: string) {
    const id = /^(?:https:\/\/lichess\.org\/study\/)?(\w{8})(?:\/|$)/.exec(study)?.[1]
    if (!id) throw new Error(`not a Lichess study: ${study}`)
    if (!/^\w+$/.test(token)) throw new Error('LICHESS_TOKEN does not look like a token')
    this.root = id
    this.name = `https://lichess.org/study/${id}`
    this.headers = { authorization: `Bearer ${token}`, 'user-agent': 'chessql' }
  }

  async load(): Promise<StoredGames[]> {
    const me = await (await request(`${API}/account`, { headers: this.headers })).json() as { id: string }
    const list = await (await request(`${API}/study/by/${me.id}`, { headers: this.headers })).text()
    const prefix = `chessql ${this.root} `
    const overflow = list.split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { id: string; name: string })
      .filter((study) => study.name.startsWith(prefix))
      .sort((a, b) => Number(a.name.slice(prefix.length)) - Number(b.name.slice(prefix.length)))

    const games: StoredGames[] = []
    this.studies = []
    for (const id of [this.root, ...overflow.map((study) => study.id)]) {
      const pgn = await (await request(`${API}/study/${id}.pgn?clocks=false&comments=false`, { headers: this.headers })).text()
      const chapters = pgn.split(/\n\s*\n(?=\[Event )/).filter((text) => text.trim()).map((text) => {
        const chapter = /^\[ChapterURL ".*\/(\w{8})"\]/m.exec(text)?.[1]
        if (!chapter) throw new Error(`Lichess sent a chapter of study ${id} without its address`)
        return { id: `${id}/${chapter}`, pgn: text }
      })
      this.studies.push({ id, free: CHAPTERS_PER_STUDY - chapters.length })
      games.push(...chapters)
    }
    return games
  }

  async append(pgns: string[]): Promise<string[]> {
    const ids: string[] = []
    for (let done = 0; done < pgns.length;) {
      let study = this.studies.find((study) => study.free > 0)
      if (!study) this.studies.push((study = await this.createStudy()))
      const batch = pgns.slice(done, done + Math.min(study.free, 20))
      const response = await request(`${API}/study/${study.id}/import-pgn`, {
        method: 'POST',
        headers: this.headers,
        body: new URLSearchParams({ pgn: batch.join('\n\n') }),
      }).catch((error: Error) => {
        throw / 429 /.test(error.message) ? new Error(`Lichess accepts no more games for now, its limit is 1,000 a day (${error.message})`) : error
      })
      const { chapters } = await response.json() as { chapters?: { id: string }[] }
      if (chapters?.length !== batch.length) {
        throw new Error(`Lichess stored ${chapters?.length ?? 0} of ${batch.length} games in study ${study.id}`)
      }
      ids.push(...chapters.map((chapter) => `${study.id}/${chapter.id}`))
      study.free -= batch.length
      done += batch.length
    }
    return ids
  }

  async remove(ids: string[]): Promise<void> {
    for (const id of ids) { // one at a time, as Lichess asks
      await request(`${API}/study/${id}`, { method: 'DELETE', headers: this.headers }, undefined, [404])
      const study = this.studies.find((study) => id.startsWith(study.id + '/'))
      // Lichess puts an empty chapter into a study that has lost its last one.
      if (study) study.free = Math.min(study.free + 1, CHAPTERS_PER_STUDY - 1)
    }
  }

  private async createStudy(): Promise<Study> {
    const response = await request(`${API}/study`, {
      method: 'POST',
      headers: this.headers,
      body: new URLSearchParams({
        name: `chessql ${this.root} ${this.studies.length + 1}`,
        visibility: 'private', computer: 'everyone', explorer: 'everyone',
        cloneable: 'member', shareable: 'member', chat: 'member',
      }),
    })
    const { id } = await response.json() as { id: string }
    return { id, free: CHAPTERS_PER_STUDY - 1 } // a new study starts with one empty chapter
  }
}
