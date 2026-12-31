// Finds COPY ... FROM STDIN, the one statement the server has to understand by itself.

const TOKEN = /\s+|--[^\n\r]*|[eE]'(?:[^'\\]+|\\[^]|'')*'|'[^']*'|"[^"]*"|\$((?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?)\$[^]*?\$\1\$|[\w\u0080-\uffff]+|[^]/giy

export interface CopyIn {
  /** A query with the same columns as the COPY target. */
  columns: string
  binary: boolean
}

interface Token { text: string; at: number }

function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  for (let at = 0; at < sql.length;) {
    if (sql.startsWith('/*', at)) {
      const edges = /\/\*|\*\//g
      edges.lastIndex = at
      let depth = 0
      do {
        const edge = edges.exec(sql)
        if (!edge) return tokens
        depth += edge[0] === '/*' ? 1 : -1
      } while (depth)
      at = edges.lastIndex
      continue
    }
    TOKEN.lastIndex = at
    const text = TOKEN.exec(sql)![0]
    if (!/^(\s|--)/.test(text)) tokens.push({ text, at })
    at += text.length
  }
  return tokens
}

/** Returns the COPY if the text is one COPY ... FROM STDIN and nothing else. */
export function findCopyIn(sql: string): CopyIn | undefined {
  // PostgreSQL's grammar takes STDIN and STDOUT for the same thing here.
  if (!/copy/i.test(sql) || !/std(in|out)/i.test(sql)) return undefined
  const statements: Token[][] = [[]]
  for (const token of tokenize(sql)) {
    if (token.text === ';') statements.push([])
    else statements.at(-1)!.push(token)
  }
  const filled = statements.filter((tokens) => tokens.length)
  return filled.length === 1 ? parseCopy(sql, filled[0]) : undefined
}

function parseCopy(sql: string, tokens: Token[]): CopyIn | undefined {
  const is = (i: number, word: RegExp) => word.test(tokens[i]?.text ?? '')
  if (!is(0, /^copy$/i)) return undefined
  const from = tokens.findIndex((_, i) => is(i, /^from$/i) && is(i + 1, /^std(in|out)$/i))
  if (from < 0) return undefined
  const first = is(1, /^binary$/i) && !is(2, /^(from|\.|\()$/i) ? 2 : 1 // COPY BINARY t, the syntax of 7.2
  const paren = tokens.findIndex((token, i) => i > first && i < from && token.text === '(')
  const table = sql.slice(tokens[first].at, tokens[paren < 0 ? from : paren].at)
  const list = paren < 0 ? '*' : sql.slice(tokens[paren].at + 1, tokens[from - 1].at)
  return {
    columns: `select ${list}\nfrom ${table}\nlimit 0`,
    binary: first === 2 || tokens.slice(from + 2).some((token) => /^'?binary'?$/i.test(token.text)),
  }
}
