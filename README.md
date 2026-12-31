<div align="center">

<img src="https://raw.githubusercontent.com/sarseniy/chessql/main/assets/icon.svg" width="112" height="112" alt="">

# chessql

**A PostgreSQL server that stores its data as chess games on Lichess or Chess.com.**

[![npm](https://img.shields.io/npm/v/chessql?color=4f7a3a)](https://www.npmjs.com/package/chessql)
[![tests](https://github.com/sarseniy/chessql/actions/workflows/test.yml/badge.svg)](https://github.com/sarseniy/chessql/actions/workflows/test.yml)
[![node](https://img.shields.io/node/v/chessql?color=4f7a3a)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/chessql?color=4f7a3a)](https://github.com/sarseniy/chessql/blob/main/LICENSE)
![status: experiment](https://img.shields.io/badge/status-experiment-b3392b)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Limits](#limits) · [Full video with sound](https://github.com/sarseniy/chessql/blob/main/assets/demo.mp4)

<a href="https://github.com/sarseniy/chessql/blob/main/assets/demo.mp4"><img src="https://raw.githubusercontent.com/sarseniy/chessql/main/assets/demo.gif" width="800" alt="Three rows are inserted with psql and become a chess game. The server is killed, started again, and reads the rows back from the games."></a>

</div>

```sh
npx chessql serve ./games
psql postgres://postgres@127.0.0.1:5432/postgres
```

Insert a row, and it becomes a game of chess. Kill the server, delete everything on your machine,
start it again somewhere else, and the row is still there, because the games are the only copy.

- **Real PostgreSQL 19**, not a lookalike. `psql`, `pg_dump`, `pgbench` and ordinary drivers work.
- **Legal chess.** Every game can be replayed on a board, move by move.
- **Crash-safe.** A commit is confirmed only after its games are stored. The tests pull the plug at
  random moments and check that nothing confirmed is lost.
- **About 1,680 bytes per game**, thanks to arithmetic coding and variations.

> [!WARNING]
> **This is an experiment, not a database for production.** It exists to see whether it can be
> done. It is slow and small, it has no passwords, and the sites it writes to can change or close
> the door on any day. Do not put anything in it that you would miss. See [Limits](#limits).

## Quick start

You need Node.js 22.18 or newer. The command above needs no account: it keeps the games in a
folder. Open one of the `.pgn` files in your favourite chess program to see what your data looks like.

### Lichess

1. [Create a study](https://lichess.org/study) and make it private.
2. [Create a token](https://lichess.org/account/oauth/token/create?scopes[]=study:read&scopes[]=study:write&description=chessql)
   with the `study:read` and `study:write` scopes.
3. Start the server:

   ```sh
   LICHESS_TOKEN=lip_... npx chessql serve https://lichess.org/study/AbCdEfGh
   ```

A study holds 64 games. When it is full, chessql continues in more private studies named
`chessql AbCdEfGh 2`, `chessql AbCdEfGh 3` and so on. Do not rename them.

### Chess.com

Chess.com has no public API for saving games. This store uses the endpoints of the website's own
library with your login session. They are undocumented, they may stop working on any day, and
automated use may be against the terms of the site. **Use a separate account that you can afford to lose.**

1. Create a collection in your [library](https://www.chess.com/library) and open it.
2. In the browser's developer tools, open Network, reload, right-click a request to `www.chess.com`
   and choose *Copy as cURL*. Save it to a file. It contains your login, so treat it as a password.
3. Start the server:

   ```sh
   CHESSCOM_CURL=./request.txt npx chessql serve https://www.chess.com/library/collections/my-games-AbCdEfGh
   ```

The session expires after about a day. Then writes fail, the server stops, and you need a fresh copy.

## How it works

```
 psql ──► wire protocol ──► PostgreSQL in memory ──┬── log of each commit ──┬──► brotli ──► moves ──► Lichess
                                    ▲              └── snapshot of files ───┘                           │
                                    └────────── crash recovery: snapshot + log since then ◄─────────────┘
```

**PostgreSQL** runs in memory as [PGlite](https://pglite.dev), a WebAssembly build. Before it
confirms a commit, any PostgreSQL writes the change to its write-ahead log. chessql takes each new
piece of that log, turns it into games, uploads them, and only then lets the client know that the
commit succeeded.

**Snapshots** keep that log short. After 128 games, or as many as the last snapshot had if that is
more, PostgreSQL makes a checkpoint and chessql plays its data files as games too. What is stored
is the difference from an empty cluster, so a small database takes a handful of games. This
happens in the background while commits go on. When the whole snapshot is safe, the games it
replaces are deleted, which makes room for new ones. So the space a database needs depends on its
size, not on its history.

**Starting up** is ordinary crash recovery. PostgreSQL gets the files from the newest complete
snapshot and the log since then, concludes that it must have crashed, and replays that log. If the
last upload was cut short, that commit was never confirmed to anyone and is left out. A half-stored
snapshot does not count either, because the games it would replace are still there. If games are
damaged or missing from the middle, or two servers have written to the same place, chessql refuses
to start.

**The moves** come from arithmetic coding. The data is read as one long binary fraction between 0
and 1. The legal moves divide the interval into equal slices, the move whose slice contains the
fraction is played, and the next position divides that slice again. Each move carries
log2(number of moves) bits, with nothing lost to rounding. Captures are avoided while there are at
least eight other moves, because a full board offers more choices and random play that trades
everything off ends early.

**Variations** carry what does not fit into the main line, which stops at 600 plies, the most that
Lichess keeps. The first variation replaces White's first move, the second one Black's reply, and
so on, until the game has 3,000 moves in total. That is the limit of Lichess for a chapter. Now and
then the data walks into such an early checkmate that there is no room for variations. Then chessql
changes a byte at the front that means nothing and plays another game.

| Method | Bytes per game |
| --- | --- |
| Whole bits per move, any legal move | about 175 |
| Arithmetic coding, any legal move | about 177 |
| Arithmetic coding, captures avoided | about 334 |
| The same with variations | about 1,680 |

You can use the codec on its own:

```console
$ echo -n 'hello world!' | npx chessql encode
...
1. Na3 a5 2. f4 Ra6 3. g3 Ra8 4. Nh3 Ra7 5. Kf2 Na6 6. Ng1 b6 7. c3 f6 8. Ke1 g6 9. Qc2 h6 10. Qf5 Bg7 11. Qc2 a4 12. Nf3 Kf7 *
```

## Limits

- **It is slow.** Measured from one laptop:

  | | Folder | Lichess | Chess.com |
  | --- | --- | --- | --- |
  | Read a row by its key | 0.1 ms | 0.3 ms | 0.3 ms |
  | Insert one row (1 game) | 12 ms | 0.1 to 0.6 s | 0.3 to 1 s |
  | Create a table (2 games) | | 0.5 s | 0.8 s |
  | 800 rows of random text (15 games) | | 2.7 s | 4.8 s |

  Reads never leave memory. Every commit costs at least one game and a request, so put many
  inserts in one transaction. Chess.com asks for a pause after about ten quick requests, and
  chessql then waits a minute. Starting takes about 3 seconds for each megabyte of data that does
  not compress, plus the download. Lichess sends about 12 large games a second.
  `npm run bench` repeats the measurements that need no account.
- **It is small.** Lichess accepts 1,000 new chapters a day. That is at most 1,000 commits, or about
  1.7 MB after compression, and snapshots take their share of it. When the quota is used up, writes
  fail and the server stops. The whole database has to fit in memory.
- **Old games are deleted.** Do not keep notes in chapters that chessql made. Games of your own in
  the same study are left alone.
- **One server at a time** per study or collection.
- **The newest commits can go missing unnoticed.** If somebody deletes the last games, nothing is
  left to show that they existed. Part of a commit missing at the end gives a warning, anything
  missing before that, or from a snapshot, is an error.
- **`synchronous_commit = off`** means what it means in PostgreSQL: a crash may lose the latest commits.
- **One backend for everybody.** Queries run one after another, and an open transaction makes the
  others wait. `SET` and temporary tables are shared by all connections until the last one closes.
  Settings sent when connecting are ignored.
- **No passwords and no TLS.** Anybody who can reach the port is a superuser. It listens on
  127.0.0.1 unless you pass `--host`.
- **Not secret.** Games are encoded, not encrypted. Anybody who can see the study can read the database.
- **Tied to the PGlite version.** The log fits only the exact base image it was written on. To move
  to a release with a new one, use `pg_dump` and restore.

Lichess is a charity that runs on donations. Please do not use it as a warehouse, and
[consider donating](https://lichess.org/patron).

## Development

```sh
npm install
npm test
npm start -- serve ./games
```

| File | Purpose |
| --- | --- |
| `src/chess.ts` | Move generator and SAN, checked against chess.js in the tests |
| `src/codec.ts` | Bytes to moves and back |
| `src/journal.ts` | The chain of commits and snapshots, and PGN |
| `src/snapshot.ts`, `src/tar.ts` | The data files as a difference from an empty cluster |
| `src/database.ts` | PostgreSQL, its log, and recovery |
| `src/server.ts`, `src/copy.ts` | Wire protocol |
| `src/stores/` | Where the games go |

Ideas, bug reports and pull requests are welcome.

## License

[Apache-2.0](https://github.com/sarseniy/chessql/blob/main/LICENSE). Not affiliated with Lichess, Chess.com or the PostgreSQL project.
