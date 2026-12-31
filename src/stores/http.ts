const ATTEMPTS = 4
const RATE_LIMIT_PAUSE = 61_000

/**
 * fetch() that retries what is worth retrying. All requests made through it are safe to repeat:
 * a game that gets stored twice is recognised as a duplicate when it is read.
 * `accept` lists error codes that count as success.
 */
export async function request(url: string, init: RequestInit = {}, attempts = ATTEMPTS, accept: number[] = []): Promise<Response> {
  const secrets = Object.entries(init.headers ?? {})
    .filter(([name]) => /^(authorization|cookie)$/i.test(name))
    .flatMap(([, value]) => [value, ...value.split(/;\s*/), ...value.split(/;\s*|=|\s/)])
    .filter((value) => value.length >= 6)
    .sort((a, b) => b.length - a.length)
  const hide = (text: string) => secrets.reduce((out, secret) => out.replaceAll(secret, '[hidden]'), text)
  for (let attempt = 1; ; attempt++) {
    let failure: string
    let wait = 1000 * 2 ** attempt
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) })
      if (response.ok || accept.includes(response.status)) return response
      failure = `${response.status} ${hide(await response.text()).replace(/\s+/g, ' ').slice(0, 200)}`
      // Lichess answers 429 and asks for a full minute of silence. Chess.com answers 400.
      if (response.status === 429 || /rate limit/i.test(failure)) {
        wait = RATE_LIMIT_PAUSE
        if (attempt < attempts) console.error(`${new URL(url).host} asks to slow down, waiting ${Math.round(wait / 1000)} s`)
      }
      else if (response.status < 500) attempt = attempts
    } catch (error) {
      failure = String((error as Error).cause ?? error)
    }
    if (attempt >= attempts) throw new Error(`${init.method ?? 'GET'} ${url} failed: ${hide(failure)}`)
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}
