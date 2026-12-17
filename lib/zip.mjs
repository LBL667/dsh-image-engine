// P0 探针：纯 Node 内置模块读取 ZIP（pptx 的本质），用于「素材引用审计」
import zlib from 'node:zlib'

export function readZip (buf) {
  // 找 EOCD
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('not a zip (no EOCD)')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)

  const entries = new Map()
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('bad central directory')
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    entries.set(name, { method, compSize, localOff })
    off += 46 + nameLen + extraLen + commentLen
  }

  return {
    names: [...entries.keys()],
    read (name) {
      const e = entries.get(name)
      if (!e) return undefined
      if (buf.readUInt32LE(e.localOff) !== 0x04034b50) throw new Error('bad local header')
      const nameLen = buf.readUInt16LE(e.localOff + 26)
      const extraLen = buf.readUInt16LE(e.localOff + 28)
      const start = e.localOff + 30 + nameLen + extraLen
      const raw = buf.subarray(start, start + e.compSize)
      return e.method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw)
    },
  }
}