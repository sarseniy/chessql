import type { Store, StoredGames } from '../journal.ts'
import { request } from './http.ts'

const SITE = 'https://www.chess.com'
const COLLECTIONS = `${SITE}/callback/library/collections`

/**
 * A Chess.com library collection.
 *
 * Chess.com has no public API for saving games, so this uses the endpoints of its own website
 * with the session of a logged-in user. They are undocumented and can change at any time.
 */
export class ChesscomStore implements Store {
  readonly name: string
  private slug: string
  private headers: Record<string, string>
  private id = ''
  private csrfToken = ''

  /** `curl` is any www.chess.com request copied from the browser with "Copy as cURL". */
  constructor(collection: string, curl: string) {
    this.slug = collection.replace(/[?#].*$/, '').replace(/\/(games)?\/?$/, '').split('/').at(-1)!
    if (!this.slug) throw new Error(`not a Chess.com collection: ${collection}`)
    this.name = `${SITE}/library/collections/${this.slug}`
    const cookie = curlOption(curl, /(?:-b|--cookie)\s+/) ?? curlOption(curl, /-H\s+/, 'cookie')
    const userAgent = curlOption(curl, /-H\s+/, 'user-agent')
    if (!cookie || !userAgent) throw new Error('the copied cURL command has no cookie or user-agent header')
    if (/[^\x20-\x7e]/.test(cookie)) throw new Error('the cookie was shortened by the browser: use "Copy as cURL" instead of copying the header')
    this.headers = { cookie, 'user-agent': userAgent, accept: 'application/json' }
  }

  async load(): Promise<StoredGames[]> {
    const mine = await this.pages<{ id: string; slug: string }>(COLLECTIONS, 10)
    const found = mine.find((collection) => collection.slug === this.slug || collection.id === this.slug)
    if (!found) throw new Error(`the logged-in Chess.com account has no collection ${this.slug}`)
    this.id = found.id

    const page = await (await request(`${SITE}/analysis/collection/${found.slug}`, { headers: { ...this.headers, accept: 'text/html' } })).text()
    this.csrfToken = /"csrf":\{"token":"([^"]+)"/.exec(page)?.[1] ?? ''
    if (!this.csrfToken) throw new Error('no CSRF token on the Chess.com collection page: the session may have expired')

    return (await this.items()).map((item) => ({ id: item.lucgId, pgn: item.typeSpecificData?.pgn ?? '' }))
  }

  async append(pgns: string[]): Promise<string[]> {
    const ids: string[] = []
    for (let done = 0; done < pgns.length; done += 20) {
      const batch = pgns.slice(done, done + 20)
      const response = await this.action('add-from-pgn', { pgn: batch.join('\n\n') })
      const result = await response.json() as { success?: boolean; itemsAdded?: number; lucgIds?: string[] }
      if (!result.success || result.itemsAdded !== batch.length) {
        throw new Error(`Chess.com stored ${result.itemsAdded ?? 0} of ${batch.length} games`)
      }
      ids.push(...result.lucgIds ?? [])
    }
    return ids
  }

  async remove(ids: string[]): Promise<void> {
    // Storing a game returns the ID of the game, removing it needs the ID of its place in the collection.
    const obsolete = new Set(ids)
    const places = (await this.items()).filter((item) => obsolete.has(item.lucgId)).map((item) => item.id)
    for (let done = 0; done < places.length; done += 100) await this.action('remove-items', { itemIds: places.slice(done, done + 100) })
  }

  private items() {
    return this.pages<{ id: string; lucgId: string; typeSpecificData?: { pgn?: string } }>(`${COLLECTIONS}/${this.id}/items`, 100)
  }

  private action(name: string, body: object): Promise<Response> {
    return request(`${COLLECTIONS}/${this.id}/actions/${name}`, {
      method: 'POST',
      headers: { ...this.headers, 'content-type': 'application/json', origin: SITE, referer: `${SITE}/analysis/collection/${this.slug}` },
      body: JSON.stringify({ _token: this.csrfToken, ...body }),
    })
  }

  private async pages<T>(url: string, size: number): Promise<T[]> {
    const all: T[] = []
    for (let page = 1; ; page++) {
      const response = await request(`${url}?page=${page}&itemsPerPage=${size}&gameSort=1`, { headers: this.headers })
      const { data, meta } = await response.json() as { data: T[]; meta: { totalPages: number } }
      all.push(...data)
      if (page >= meta.totalPages) return all
    }
  }
}

/** Finds a quoted option value in a cURL command, or a header with the given name. */
function curlOption(curl: string, flag: RegExp, header?: string): string | undefined {
  for (const [, , value] of curl.matchAll(new RegExp(flag.source + String.raw`\$?(['"])(.*?)\1`, 'g'))) {
    if (!header) return value
    const colon = value.indexOf(':')
    if (value.slice(0, colon).toLowerCase() === header) return value.slice(colon + 1).trim()
  }
}
