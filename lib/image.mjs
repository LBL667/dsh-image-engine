// P0 探针：纯 Node 内置模块的 PNG 解码 / 圆形·圆角蒙版 / 编码
// 目标：证明不引入原生依赖也能做「生成后裁剪」，并输出可被 Pillow 验证的 PNG。

import zlib from 'node:zlib'

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

let CRC_TABLE = null
function crc32 (buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c
    }
  }
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk (type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

export function decodePng (buf) {
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG')
  let off = 8
  let ihdr = null
  const idat = []
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('latin1', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0), height: data.readUInt32BE(4),
        bitDepth: data[8], colorType: data[9], interlace: data[12],
      }
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    off += 12 + len
  }
  if (!ihdr) throw new Error('no IHDR')
  if (ihdr.bitDepth !== 8) throw new Error(`unsupported bitDepth ${ihdr.bitDepth}`)
  if (ihdr.interlace !== 0) throw new Error('interlaced PNG unsupported (rare for AI output)')
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[ihdr.colorType]
  if (!channels) throw new Error(`unsupported colorType ${ihdr.colorType}`)
  const { width, height } = ihdr
  const stride = width * channels
  const raw = zlib.inflateSync(Buffer.concat(idat))
  if (raw.length < height * (stride + 1)) throw new Error('truncated IDAT')

  const px = Buffer.alloc(width * height * 4)
  let prev = Buffer.alloc(stride)
  let p = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[p++]
    const line = Buffer.from(raw.subarray(p, p + stride)); p += stride
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0
      const b = prev[x]
      const c = x >= channels ? prev[x - channels] : 0
      let v = line[x]
      if (filter === 1) v = (v + a) & 0xff
      else if (filter === 2) v = (v + b) & 0xff
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c)
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
      }
      line[x] = v
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const s = x * channels
      if (channels === 1) { px[o] = px[o + 1] = px[o + 2] = line[s]; px[o + 3] = 255 }
      else if (channels === 2) { px[o] = px[o + 1] = px[o + 2] = line[s]; px[o + 3] = line[s + 1] }
      else if (channels === 3) { px[o] = line[s]; px[o + 1] = line[s + 1]; px[o + 2] = line[s + 2]; px[o + 3] = 255 }
      else { px[o] = line[s]; px[o + 1] = line[s + 1]; px[o + 2] = line[s + 2]; px[o + 3] = line[s + 3] }
    }
    prev = line
  }
  return { width, height, data: px }
}

export function encodePng ({ width, height, data }) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function coverage (x, y, w, h, shape, radius) {
  // 4x4 超采样求覆盖率，得到抗锯齿边缘
  let hit = 0
  const N = 4
  const cx = (w - 1) / 2
  const cy = (h - 1) / 2
  for (let sy = 0; sy < N; sy++) {
    for (let sx = 0; sx < N; sx++) {
      const px = x + (sx + 0.5) / N - 0.5
      const py = y + (sy + 0.5) / N - 0.5
      let inside
      if (shape === 'circle') {
        const r = Math.min(w, h) / 2
        inside = (px - cx) ** 2 + (py - cy) ** 2 <= r * r
      } else {
        // rounded rect 内缩 0.5，避免贴边被裁
        const r = radius
        const left = 0.5, top = 0.5, right = w - 0.5, bottom = h - 0.5
        if (px >= left + r && px <= right - r) inside = py >= top && py <= bottom
        else if (py >= top + r && py <= bottom - r) inside = px >= left && px <= right
        else {
          const ccx = px < left + r ? left + r : right - r
          const ccy = py < top + r ? top + r : bottom - r
          inside = (px - ccx) ** 2 + (py - ccy) ** 2 <= r * r
        }
      }
      if (inside) hit++
    }
  }
  return hit / (N * N)
}

export function applyMask ({ width, height, data }, { shape, radiusPct = 8 }) {
  if (shape === 'none') return { width, height, data }
  const out = Buffer.from(data)
  let cutW = width, cutH = height
  if (shape === 'circle') {
    const side = Math.min(width, height)
    // 居中方形裁切
    const x0 = Math.floor((width - side) / 2), y0 = Math.floor((height - side) / 2)
    cutW = side; cutH = side
    const cropped = Buffer.alloc(side * side * 4)
    for (let y = 0; y < side; y++) data.copy(cropped, y * side * 4, ((y0 + y) * width + x0) * 4, ((y0 + y) * width + x0) * 4 + side * 4)
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const cov = coverage(x, y, side, side, 'circle', 0)
        const o = (y * side + x) * 4
        cropped[o + 3] = Math.round(cropped[o + 3] * cov)
      }
    }
    return { width: side, height: side, data: cropped }
  }
  const radius = Math.max(0, Math.min(50, radiusPct)) / 100 * Math.min(width, height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const cov = coverage(x, y, width, height, 'rounded', radius)
      out[o + 3] = Math.round(out[o + 3] * cov)
    }
  }
  return { width: cutW, height: cutH, data: out }
}