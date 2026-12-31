#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { buffer, text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { decodeGame, encodeGame, WINDOW } from './codec.ts'
import { Database } from './database.ts'
import { formatPgn, parsePgn, type Store } from './journal.ts'
import { serve } from './server.ts'
import { ChesscomStore } from './stores/chesscom.ts'
import { FileStore } from './stores/files.ts'
import { LichessStore } from './stores/lichess.ts'

const USAGE = `chessql: a PostgreSQL server that stores its data as chess games

Usage:
  chessql serve <store> [--port 5432] [--host 127.0.0.1]
  chessql encode < file > games.pgn
  chessql decode < games.pgn > file

Stores:
  ./some/folder                     PGN files on this machine
  https://lichess.org/study/...     a Lichess study. Set LICHESS_TOKEN to a token with the
                                    study:read and study:write scopes
  https://www.chess.com/library/collections/...
                                    a Chess.com collection. Set CHESSCOM_CURL to a file with a
                                    www.chess.com request saved from the browser with "Copy as cURL"
`

function openStore(location: string): Store {
  const env = (name: string) => process.env[name] || fail(`set ${name} to use ${location}`)
  if (/^https:\/\/lichess\.org\//.test(location)) return new LichessStore(location, env('LICHESS_TOKEN').trim())
  if (/^https:\/\/(www\.)?chess\.com\//.test(location)) return new ChesscomStore(location, readFileSync(env('CHESSCOM_CURL'), 'utf8'))
  if (/^\w+:\/\//.test(location)) fail(`unknown store: ${location}`)
  return new FileStore(location)
}

function fail(problem: string): never {
  console.error(`chessql: ${problem}`)
  process.exit(1)
}

const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`)
const count = (n: number, noun: string) => `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`

async function runServer(location: string, port: number, host: string): Promise<void> {
  const store = openStore(location)
  log(`replaying the games in ${store.name}`)
  const started = performance.now()
  const db = await Database.open(store)
  const snapshot = db.stats.snapshotGames ? `a snapshot of ${count(db.stats.snapshotGames, 'game')} and ` : ''
  log(`recovered ${snapshot}${count(db.stats.commits, 'commit')} (${count(db.stats.walBytes, 'byte')} of WAL) in ${((performance.now() - started) / 1000).toFixed(1)} s`)
  if (db.stats.unfinished) {
    log(`WARNING: skipped ${count(db.stats.unfinished, 'commit')} at the end with games missing. That is expected after a crash or a failed upload. Otherwise somebody has deleted games, and the next write will make the loss permanent.`)
  }
  db.onCommit = ({ games, walBytes, ms }) => log(`stored ${count(walBytes, 'byte')} of WAL in ${count(games, 'game')}, ${Math.round(ms)} ms`)
  db.onSnapshot = (result) => log(result instanceof Error
    ? `WARNING: no snapshot this time, will try again later: ${result.message}`
    : `snapshot of the database in ${count(result.games, 'game')}, ${count(result.removed, 'older game')} removed, ${(result.ms / 1000).toFixed(1)} s`)

  const server = await serve(db, {
    port, host,
    onPanic(error) {
      console.error(`PANIC: ${error.message}\nStopping, because memory and the stored games no longer match. Restart to recover the last stored commit.`)
      setTimeout(() => process.exit(1), 200)
    },
  })
  log(`ready: postgres://postgres@${host.includes(':') ? `[${host}]` : host}:${server.port}/postgres`)
  const stop = async () => { await server.close(); process.exit(0) }
  process.once('SIGINT', stop).once('SIGTERM', stop)
}

async function encode(): Promise<void> {
  const data = await buffer(process.stdin)
  for (let offset = 0, game = 1; offset < data.length; game++) {
    const { lines, result, bytes } = encodeGame(data.subarray(offset, offset + WINDOW))
    // An empty game would never end, a last game may decode to extra bytes: the tag has the size.
    const pgn = formatPgn('Data', `Part ${game}`, lines, result).replace('[Site "?"]', `[Site "${bytes} bytes"]`)
    process.stdout.write((game > 1 ? '\n\n' : '') + pgn)
    offset += bytes
  }
}

async function decode(): Promise<void> {
  const pgn = await text(process.stdin)
  const sizes = [...pgn.matchAll(/^\[Site "(\d+) bytes"\]/gm)].map((match) => Number(match[1]))
  parsePgn(pgn).forEach(({ lines }, i) => {
    const data = decodeGame(lines)
    if (!data || data.length < sizes[i]) fail(`game ${i + 1} was not made by chessql encode`)
    process.stdout.write(data.subarray(0, sizes[i]))
  })
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '5432' }, host: { type: 'string', default: '127.0.0.1' }, help: { type: 'boolean', short: 'h' } },
})
const [command, location] = positionals
if (values.help || !command) console.log(USAGE)
else if (command === 'serve' && location) await runServer(location, Number(values.port), values.host).catch((error) => fail(error.message))
else if (command === 'encode') await encode()
else if (command === 'decode') await decode()
else fail(`unknown command. Try chessql --help`)
