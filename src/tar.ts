// Just enough tar to take PostgreSQL's data directory apart and put it together again.

const BLOCK = 512

export interface TarEntry {
  name: string
  data: Buffer
  directory?: boolean
}

export function tarEntries(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = []
  for (let at = 0; at + BLOCK <= tar.length && tar[at] !== 0;) {
    const name = tar.subarray(at, at + 100).toString().replace(/\0.*$/s, '')
    const size = parseInt(tar.subarray(at + 124, at + 136).toString(), 8) || 0
    entries.push({ name, data: tar.subarray(at + BLOCK, at + BLOCK + size), directory: tar[at + 156] === 0x35 })
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK
  }
  return entries
}

export function tarPack(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = []
  for (const { name, data, directory } of entries) {
    const header = Buffer.alloc(BLOCK)
    header.write(name, 0)
    header.write((directory ? '0000700\0' : '0000600\0') + '0000000\0' + '0000000\0', 100)
    header.write(data.length.toString(8).padStart(11, '0') + '\0' + '00000000000\0', 124)
    header.write('        ' + (directory ? '5' : '0'), 148)
    header.write('ustar\0' + '00', 257)
    const sum = header.reduce((a, b) => a + b, 0)
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    parts.push(header, data, Buffer.alloc(-data.length & (BLOCK - 1)))
  }
  parts.push(Buffer.alloc(2 * BLOCK))
  return Buffer.concat(parts)
}
