// 素材引用审计：pptx（按页）/ html / md 里到底用没用上 manifest 里的图
// IO 通过注入的适配器走（Host 用 ctx.fs，单测/兜底用 node:fs），保证和 read/write 工具看到同一棵树
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { readZip } from './zip.mjs'

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i
const norm = p => p.replace(/\\/g, '/')

function sha (buf) { return crypto.createHash('sha256').update(buf).digest('hex') }

function pngSize (buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/** 默认 IO：本机 node:fs（Host 会换成 ctx.fs 适配器） */
export function nodeIo () {
  return {
    async list (dir) {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter(e => !/node_modules|^\.git$/i.test(e.name))
        .map(e => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file', path: path.join(dir, e.name) }))
    },
    async readBytes (p) { return fs.readFileSync(p) },
    async readText (p) { return fs.readFileSync(p, 'utf8') },
  }
}

/** 解析一个 pptx（传入字节），返回每页引用了哪些 media */
export function scanPptxBytes (bytes) {
  const zip = readZip(bytes)
  const media = zip.names.filter(n => /^ppt\/media\//i.test(n) && IMAGE_EXT.test(n))
  const mediaInfo = new Map()
  for (const m of media) {
    const buf = zip.read(m)
    mediaInfo.set(m, { hash: sha(buf), bytes: buf.length, size: pngSize(buf) })
  }

  const pres = zip.read('ppt/presentation.xml')?.toString('utf8') ?? ''
  const presRels = zip.read('ppt/_rels/presentation.xml.rels')?.toString('utf8') ?? ''
  const relMap = new Map()
  for (const tag of presRels.matchAll(/<Relationship\b[^>]*\/?>/g)) {
    const a = Object.fromEntries([...tag[0].matchAll(/(\w+)="([^"]*)"/g)].map(x => [x[1], x[2]]))
    if (a.Id && a.Target) relMap.set(a.Id, a.Target)
  }
  const order = []
  for (const m of pres.matchAll(/<p:sldId[^>]*r:id="([^"]+)"/g)) {
    const t = relMap.get(m[1])
    if (t) order.push(path.posix.normalize('ppt/' + t))
  }
  const slides = order.map((slidePath, i) => {
    const dir = path.posix.dirname(slidePath)
    const rels = zip.read(`${dir}/_rels/${path.posix.basename(slidePath)}.rels`)?.toString('utf8') ?? ''
    const images = []
    for (const tag of rels.matchAll(/<Relationship\b[^>]*\/?>/g)) {
      const a = Object.fromEntries([...tag[0].matchAll(/(\w+)="([^"]*)"/g)].map(x => [x[1], x[2]]))
      const t = a.Target
      if (!t) continue
      if (!/image/i.test(a.Type ?? '') && !IMAGE_EXT.test(t)) continue
      const resolved = path.posix.normalize(path.posix.join(dir, t))
      if (IMAGE_EXT.test(resolved)) images.push(resolved)
    }
    return { page: i + 1, images: [...new Set(images)] }
  })
  return { slides, mediaInfo }
}

/**
 * 扫描工作区，返回 已引用 / 未引用 / 引用失效 三类。
 * @param {object} input dir + manifest + io
 */
export async function auditWorkspace ({ dir, manifest, io = nodeIo(), maxDepth = 3, files = [] }) {
  const assets = manifest?.images ?? []
  const byHash = new Map()
  for (const a of assets) if (a.sha256) byHash.set(a.sha256, a)

  const used = new Map()
  const add = (id, hit) => {
    if (!used.has(id)) used.set(id, [])
    used.get(id).push(hit)
  }

  const checkFile = async (absPath) => {
    const name = path.basename(absPath)
    const ext = path.extname(name).toLowerCase()
    if (ext === '.pptx') {
      let parsed
      try { parsed = scanPptxBytes(Buffer.from(await io.readBytes(absPath))) } catch { return }
      for (const [m, info] of parsed.mediaInfo) {
        const asset = byHash.get(info.hash)
        if (!asset) continue
        for (const s of parsed.slides) {
          if (s.images.includes(m)) add(asset.id, { file: norm(path.relative(dir, absPath)), where: `第 ${s.page} 页` })
        }
      }
      for (const a of assets) {
        if (used.has(a.id)) continue
        for (const [m, info] of parsed.mediaInfo) {
          if (!info.size || info.size.width !== a.width || info.size.height !== a.height) continue
          if (a.bytes && Math.abs(info.bytes - a.bytes) / a.bytes > 0.6) continue
          for (const s of parsed.slides) {
            if (s.images.includes(m)) add(a.id, { file: norm(path.relative(dir, absPath)), where: `第 ${s.page} 页（尺寸匹配）` })
          }
          break
        }
      }
    } else if (ext === '.html' || ext === '.htm' || ext === '.md' || ext === '.txt') {
      let text = ''
      try { text = await io.readText(absPath) } catch { return }
      for (const a of assets) {
        const base = a.path.split('/').pop()
        const at = text.indexOf(a.path) >= 0 ? text.indexOf(a.path) : (base ? text.indexOf(base) : -1)
        if (at < 0) continue
        const line = text.slice(0, at).split('\n').length
        add(a.id, { file: norm(path.relative(dir, absPath)), where: `第 ${line} 行` })
      }
    }
  }

  const walk = async (d, depth) => {
    if (depth > maxDepth) return
    let entries = []
    try { entries = await io.list(d) } catch { return }
    for (const ent of entries) {
      if (ent.type === 'directory') {
        if (/node_modules|^\.git$/i.test(ent.name)) continue
        if (/^(图片|images)$/i.test(ent.name)) continue
        await walk(ent.path, depth + 1)
        continue
      }
      await checkFile(ent.path)
    }
  }

  if (files.length) {
    for (const f of files) await checkFile(path.isAbsolute(f) ? f : path.join(dir, f))
  } else {
    await walk(dir, 0)
  }

  const unused = assets.filter(a => !used.has(a.id))
  const missing = []
  for (const a of assets) {
    try {
      const stat = await io.list(path.dirname(path.join(dir, a.path)))
      if (!stat.some(e => e.name === path.basename(a.path))) missing.push(a.path)
    } catch { missing.push(a.path) }
  }
  return {
    total: assets.length,
    used: [...used.entries()].map(([id, hits]) => ({ id, hits })),
    unused: unused.map(a => ({ id: a.id, path: a.path, purpose: a.purpose })),
    missing,
  }
}