/**
 * dsh-image-engine · Host 半边
 *
 * 一个生图引擎，两个入口共用：模型工具（dsh-image-engine / image_assets_audit）、
 * 设置页与图片开关（走本插件自己的 /api/dsh-image-engine/* 路由）。
 *
 * 设计约束：
 * - 零第三方依赖，只用 node 内置模块；
 * - 不新增 Session 事件类型（查不到持久化也安全）；
 * - 失败降级而不是抛错，缺少可选服务时插件仍可用；
 * - 图片开关是按会话的：默认关 = 模型看不到工具、调用被拒、提示词禁止；开了才按意图识别出图。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { composePrompt, ASPECTS, defaultPalette } from './lib/prompt.mjs'
import {
  resolveEndpoint, resolveProtocol, buildRequestBody, extractImages, classifyHttp, sizeFor, inferAspect, normalizeProtocol,
} from './lib/protocol.mjs'
import { decodePng, encodePng, applyMask } from './lib/image.mjs'
import {
  loadConfig, saveConfig, maskConfig, resolveDir, loadStyle, saveStyle, makeStyle, loadManifest,
  appendManifest, configFile, stateDir, loadSwitches, setImageEnabled,
} from './lib/store.mjs'
import { SWITCH_HINT_DEFAULT, SWITCH_HINT_ON, SWITCH_HINT_OFF } from './lib/switches.mjs'
import { auditWorkspace, nodeIo } from './lib/audit.mjs'

export const name = 'dsh-image-engine'
export const inject = ['tools']

/** 预设注册结果，供 /diag 与面板兜底判断 */
let presetState = { status: 'idle', error: null }

const API_BASE = '/api/dsh-image-engine'
const TOOL_NAME = 'dsh-image-engine'
const AUDIT_NAME = 'image_assets_audit'

const TOOL_DESCRIPTION = [
  '生成位图，用于成品里的配图、封面、氛围图、界面素材、示意图。',
  '只有用户打开了本轮会话的「图片」开关（输入框里技能按钮右边、圆角玻璃按钮，点亮时带彩色流光）时才可用；开关关闭时本工具不会出现在工具表里。',
  '开启后按意图识别：任务确实缺一张图时才调用，不是每次都要生成；纯文字回答、不需要图的步骤直接跳过。',
  '返回图片在工作区里的相对路径（默认放在 <工作目录>/图片/ 下），可以直接写进 PPT 页面、HTML 的 img、或文档里。',
  '同一任务的后续图片请沿用返回的 styleId，保证配色与画风一致；交付前用 image_assets_audit 检查有没有生成了却没被引用的图。',
].join('')

function jsonSafe (v) { return JSON.parse(JSON.stringify(v, (k, x) => (x === undefined ? undefined : x))) }

function logError (err) {
  // 只写本地日志，不抛给宿主
  try {
    const f = path.join(stateDir(), 'error.log')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.appendFileSync(f, `${new Date().toISOString()} ${err?.stack ?? err}\n`)
  } catch { /* ignore */ }
}

/** 简易串行队列：多个调用排队，避免把上游限流打死 */
function createQueue (limit = 1) {
  let active = 0
  const waiting = []
  const state = { active: 0, queued: 0 }
  const run = (fn) => new Promise((resolve, reject) => {
    const start = () => {
      active++
      state.active = active
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        active--
        state.active = active
        const next = waiting.shift()
        state.queued = waiting.length
        if (next) next()
      })
    }
    waiting.push(start)
    state.queued = waiting.length
    if (active < Math.max(1, limit)) { waiting.shift(); state.queued = waiting.length; start() }
  })
  return { run, state }
}

function slug (s, max = 12) {
  const t = String(s || '').replace(/[\\/:*?"<>|\s]+/g, '').slice(0, max)
  return t || 'image'
}

function stamp () {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function mediaTypeOf (buf) {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png'
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (buf.length > 6 && buf.toString('latin1', 0, 3) === 'GIF') return 'image/gif'
  return 'image/png'
}

function extOf (mediaType) {
  return mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/webp' ? 'webp' : mediaType === 'image/gif' ? 'gif' : 'png'
}

export function apply (ctx, rowConfig) {
  const queue = createQueue(1)
  // 生成过的图片根目录，供 /file 路由做白名单校验（重启后仍可读）
  const knownDirs = new Set()
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(stateDir(), 'dirs.json'), 'utf8'))
    for (const d of saved) knownDirs.add(d)
  } catch { /* ignore */ }

  const rememberDir = (dir) => {
    if (knownDirs.has(dir)) return
    knownDirs.add(dir)
    try {
      fs.mkdirSync(stateDir(), { recursive: true })
      fs.writeFileSync(path.join(stateDir(), 'dirs.json'), JSON.stringify([...knownDirs], null, 2))
    } catch { /* ignore */ }
  }

  const resolveCwd = async (agent, signal) => {
    const wd = ctx.get('workingDirectory')
    if (wd && agent) {
      try { return await wd.ensure(agent, signal) } catch { /* fall through */ }
    }
    if (wd?.defaultDirectory) return wd.defaultDirectory
    return process.cwd()
  }

  /** 当前会话的图片开关状态（默认关：只有明确点开过的会话才是开） */
  const enabledForAgent = (agent) => {
    const sid = agent?.session?.id ?? agent?.sessionId
    if (!sid) return false
    return loadSwitches()[sid] === true
  }

  const callUpstream = async ({ cfg, prompt, count, aspect, background, format, referenceUrls, agent, signal }) => {
    // 端点路径优先纠正协议（混元 v3.5 是 messages 风格，不能按 OpenAI /images/generations 发）
    const proto = resolveProtocol({ baseUrl: cfg.baseUrl, protocol: cfg.protocol, path: cfg.path, model: cfg.model })
    const endpoint = resolveEndpoint({ baseUrl: cfg.baseUrl, protocol: proto.protocol, path: proto.path })
    // messages 协议用 2K 档（v3.5 支持精确 size）；OpenAI 协议用其标准尺寸
    const size = proto.protocol === 'anthropic' ? sizeFor(aspect, true) : sizeFor(aspect, false)
    const body = buildRequestBody({
      protocol: proto.protocol, model: cfg.model, prompt, size, count, quality: cfg.quality,
      background, format, extraBody: cfg.extraBody, referenceUrls,
      session: `dsh-image-${agent?.session?.id ?? agent?.id ?? 'shared'}`,
    })
    // 会话级的 session 值优先于固定 extraBody.session（混元用它做一致性哈希调度）
    if (proto.protocol === 'anthropic' && agent) body.session = `dsh-image-${agent?.session?.id ?? agent?.id ?? 'shared'}`
    // 混元默认模型一次一张；多张时靠循环（见 generate）而不是 n
    const timeout = Number(cfg.timeoutMs) || 300000
    const signals = [AbortSignal.timeout(timeout)]
    if (signal) signals.push(signal)
    const composed = signals.length > 1 && AbortSignal.any ? AbortSignal.any(signals) : signals[0]
    let res
    try {
      res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: composed,
      })
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        const err = Object.assign(new Error(`上游 ${Math.round(timeout / 1000)}s 内没有返回（生成超时）。可以稍后重试，或在设置→高级调大「单张超时」。`), { code: 'IMAGE_TIMEOUT' })
        throw err
      }
      throw Object.assign(new Error(`连接上游失败：${e?.message ?? e}（检查 Base URL 与网络代理）`), { code: 'IMAGE_NETWORK_FAILED' })
    }
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* keep text */ }
    if (!res.ok) {
      const err = classifyHttp(res.status, json ?? { message: text.slice(0, 800) })
      throw err
    }
    if (!json) throw Object.assign(new Error(`上游返回非 JSON：${text.slice(0, 300)}`), { code: 'IMAGE_RESPONSE_UNRECOGNIZED' })
    if (json.status === 'failed') throw Object.assign(new Error(json.error?.message ?? '上游生成失败'), { code: 'IMAGE_GENERATION_FAILED' })
    const normalized = extractImages(json)
    if (!normalized.images.length) {
      // 有可能返回的是审查/业务错误帧：error 对象 + finish_reason=error
      const why = json.error?.message || json.choices?.[0]?.finish_reason || '没有图片字段'
      throw Object.assign(new Error(`上游没有返回图片（${why}）。响应摘要：${text.slice(0, 300)}`), { code: 'IMAGE_RESPONSE_UNRECOGNIZED' })
    }
    return { ...normalized, endpoint, correctedProtocol: proto.corrected, protocolNote: proto.note }
  }

  const downloadImage = async ({ item, signal }) => {
    if (item.b64) return Buffer.from(item.b64, 'base64')
    if (!item.url) throw Object.assign(new Error('图片条目既没有 url 也没有 b64'), { code: 'IMAGE_RESPONSE_UNRECOGNIZED' })
    const res = await fetch(item.url, { signal: signal ?? AbortSignal.timeout(120000) })
    if (!res.ok) throw Object.assign(new Error(`下载图片失败 HTTP ${res.status}（生成结果的临时链接可能已过期）`), { code: 'IMAGE_DOWNLOAD_FAILED' })
    return Buffer.from(await res.arrayBuffer())
  }

  const styleFor = (dir, args) => {
    const stored = loadStyle(dir)
    if (args.styleId) {
      if (stored?.id === args.styleId) return stored
      const hit = (stored?.list ?? []).find(s => s.id === args.styleId)
      if (hit) return hit
    }
    if (stored?.id) return stored
    return null
  }

  const saveStyleFor = (dir, args, existing) => {
    const style = existing ?? makeStyle({
      name: args.styleName || args.subject.slice(0, 12),
      palette: args.palette?.length ? args.palette : defaultPalette(),
      artDirection: args.artDirection || '真实摄影风格，自然光影，细节丰富',
      lighting: '柔和自然光，低对比',
    })
    if (!fs.existsSync(path.join(dir, 'style.json'))) saveStyle(dir, style)
    return style
  }

  /** 生成完毕的图片直接存一份到附件库，工具结果里带 image 块，聊天里就有原生图廊/预览 */
  const saveAttachment = async (attachments, bytes, mediaType, name) => {
    if (!attachments) return null
    try {
      if (typeof attachments.saveImage === 'function') {
        const ref = await attachments.saveImage({ data: bytes, mediaType, name })
        if (ref) return ref
      }
    } catch (e) { logError(e) }
    return null
  }

  const generate = async (args, exec) => {
    const cfg = loadConfig(rowConfig)
    if (!cfg.apiKey) throw Object.assign(new Error('还没有配置 API Key：在 设置 → 图像生成 里填写'), { code: 'IMAGE_NO_CREDENTIAL' })
    const cwd = await resolveCwd(exec.agent, exec.signal)
    const dir = resolveDir(cwd, cfg)
    fs.mkdirSync(dir, { recursive: true })
    rememberDir(dir)
    const style = saveStyleFor(dir, args, styleFor(dir, args))
    const aspect = inferAspect(args)
    const background = args.background === 'transparent' ? 'transparent' : 'opaque'
    const format = background === 'transparent' ? 'png' : (args.format || cfg.format || 'png')
    const count = Math.max(1, Math.min(4, Number(args.count ?? cfg.count ?? 1) || 1))
    const prompt = composePrompt({
      subject: args.subject, intent: args.intent, composition: args.composition,
      aspect, background, textInImage: args.textInImage, style, locale: cfg.promptLocale,
    })
    const t0 = Date.now()
    // 一次一张：v3.5 的响应只有一个 choices[0].delta.image；要多张就多次调用
    const batches = []
    for (let n = 0; n < count; n++) {
      const result = await queue.run(async () => callUpstream({
        cfg, prompt: prompt.text, count: 1, aspect, background, format,
        referenceUrls: args.reference ? [args.reference] : [], agent: exec.agent, signal: exec.signal,
      }))
      batches.push(result)
      if (n === 0 && result.correctedProtocol && result.protocolNote) {
        try {
          const cur = JSON.parse(fs.readFileSync(configFile(), 'utf8'))
          if (cur.protocol !== 'anthropic') {
            cur.protocol = 'anthropic'
            fs.writeFileSync(configFile(), JSON.stringify(cur, null, 2))
          }
        } catch { /* ignore */ }
      }
    }
    const items = batches.flatMap(r => r.images).slice(0, count)
    const out = []
    const attachments = ctx.get('attachments')
    for (let i = 0; i < items.length; i++) {
      const bytes0 = await downloadImage({ item: items[i], signal: exec.signal })
      let bytes = bytes0
      let width = items[i].width
      let height = items[i].height
      const isPng = mediaTypeOf(bytes0) === 'image/png'
      let cropped = false
      if (args.crop && args.crop.shape && args.crop.shape !== 'none' && isPng) {
        const img = decodePng(bytes0)
        width = img.width; height = img.height
        const masked = applyMask(img, { shape: args.crop.shape, radiusPct: args.crop.radius ?? 8 })
        width = masked.width; height = masked.height
        bytes = encodePng(masked)
        cropped = true
      }
      const mediaType = isPng && cropped ? 'image/png' : mediaTypeOf(bytes0)
      const name = `${stamp()}-${slug(args.purpose || args.subject)}-${i + 1}.${extOf(mediaType)}`
      const abs = path.join(dir, name)
      fs.writeFileSync(abs, bytes)
      const rel = path.relative(cwd, abs).replace(/\\/g, '/')
      const attachment = await saveAttachment(attachments, bytes, mediaType, name)
      out.push({
        id: `img-${crypto.randomBytes(3).toString('hex')}`,
        path: rel,
        width, height,
        bytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        purpose: args.purpose,
        styleId: style.id,
        crop: args.crop ?? { shape: 'none' },
        mediaType,
        ...(attachment ? { attachment } : {}),
      })
    }
    const manifest = appendManifest(dir, out.map(o => ({ ...o, usedIn: [] })))
    void manifest
    return {
      styleId: style.id,
      images: out,
      promptUsed: prompt.text,
      model: cfg.model,
      aspect,
      count: out.length,
      dir: path.relative(cwd, dir).replace(/\\/g, '/') || '.',
      elapsedMs: Date.now() - t0,
      notes: buildNotes(args, background, format, items.length, count),
    }
  }

  const buildNotes = (args, background, format, got, asked) => {
    const notes = []
    if (args.textInImage) notes.push('图里要文字时，中文长句容易糊字或错字；PPT 封面这类建议图里只放极短标题，文字用 PPT 文本框叠上去更稳。')
    if (background === 'transparent') notes.push('透明底已按 PNG 输出；如果你的端点不支持透明，会返回不透明底图，请核对卡片里的预览。')
    if (args.crop?.shape && args.crop.shape !== 'none') notes.push(`已做 ${args.crop.shape === 'circle' ? '圆形' : '圆角'} 裁剪。`)
    if (got < asked) notes.push(`请求 ${asked} 张，上游实际返回 ${got} 张。`)
    return notes
  }

  const summaryText = (value) => {
    const lines = [`已生成 ${value.count} 张（${value.aspect}，${value.model}，${Math.round(value.elapsedMs / 1000)}s），保存在 ${value.dir}/`]
    for (const img of value.images) {
      lines.push(`- ${img.path} | ${img.width}x${img.height} | ${img.purpose ? `用途：${img.purpose}` : '用途：未填写'}`)
    }
    lines.push(`风格锚：${value.styleId}（同一任务后续图片传入这个 styleId 可保持配色一致）`)
    if (value.notes?.length) for (const n of value.notes) lines.push(`注意：${n}`)
    return lines.join('\n')
  }

  /** 解析工具失败：给模型可执行的原因，不只是一句上游报错 */
  const errorForModel = (e) => {
    const err = new Error(e?.message ?? String(e))
    err.code = e?.code ?? 'IMAGE_FAILED'
    if (e?.hint) err.message = `${e.message}\n\n排查：${e.hint}`
    return err
  }

  /** 工具 1：生成 */
  const tool = {
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: '画面主体与动作，具体到能画出来的程度' },
        intent: { type: 'string', description: '这张图用来干什么、给谁看（会写进台账）' },
        composition: { type: 'string', description: '可选。构图要求：视角、主体位置、留白位置' },
        aspect: {
          type: 'string',
          enum: Object.keys(ASPECTS),
          description: '图片比例。由你按用途自己选：PPT/网页配图用 16:9 或 3:2，图标/头像用 1:1，海报/竖版用 3:4 或 9:16；用户明确要求了比例就用用户的',
        },
        purpose: { type: 'string', description: '这张图将用在哪一页/哪个区块；说不清用途就别生成' },
        styleId: { type: 'string', description: '风格锚 id；同一任务的后续图片传同一个值，保证配色与画风一致' },
        palette: { type: 'array', items: { type: 'string' }, description: '可选。十六进制配色，如 ["#E8F2FB","#2B6CB0"]' },
        background: { type: 'string', enum: ['opaque', 'transparent'], description: '透明底用于 UI 素材、图标、贴纸' },
        crop: {
          type: 'object',
          description: '可选。生成后裁剪：圆形头像/图标，或微圆角卡片',
          properties: {
            shape: { type: 'string', enum: ['none', 'circle', 'rounded'] },
            radius: { type: 'number', description: '圆角半径，按短边的百分比，0-50，默认 8' },
          },
        },
        textInImage: { type: 'string', description: '图里必须出现的文字原文；只在必须时使用，且尽量短' },
        count: { type: 'number', description: '1-4 张，默认 1' },
        format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: '图片格式；透明底强制 png' },
        reference: { type: 'string', description: '可选。工作区里一张参考图的路径（部分端点支持）' },
      },
      required: ['subject', 'purpose'],
    },
    output: {
      schema: { type: 'object', description: '生成结果：图片列表、实际提示词、风格锚' },
      render (args, value) {
        const blocks = [{ type: 'text', text: summaryText(value) }]
        // 图片以附件形式进结果 → 聊天里走官方图廊，可点开大图（不再是只有文字路径）
        for (const img of value.images ?? []) if (img.attachment) blocks.push({ type: 'image', attachment: img.attachment })
        return blocks
      },
    },
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    async execute (args, exec) {
      try {
        if (!enabledForAgent(exec.agent)) {
          throw Object.assign(new Error('图片生成已关闭（输入框里「技能」右边那个灰色玻璃圆角的图片按钮没点亮）：不要生成图片，用文字/SVG/CSS 或其它方式完成。'), { code: 'IMAGE_DISABLED' })
        }
        return jsonSafe(await generate(args, exec))
      } catch (e) {
        logError(e)
        throw errorForModel(e)
      }
    },
  }

  /** 工具 2：引用审计。默认关时也隐藏，开着才用得上 */
  const auditTool = {
    name: AUDIT_NAME,
    description: '检查本次任务生成的图片有没有真的被用上：把本次产出的文件路径放进 files（pptx / html / md），和 图片/manifest.json 比对，列出「已引用」「生成了但没引用」「引用了但文件不存在」三类。用图任务结束前调用一次。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '可选。要审计的目录，默认当前会话工作目录' },
        files: { type: 'array', items: { type: 'string' }, description: '本次产出的文件路径（pptx / html / md）；不传则扫描 dir' },
      },
    },
    output: {
      schema: { type: 'object', description: '审计结论' },
      render (args, value) {
        return [{ type: 'text', text: value.text }]
      },
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    async execute (args, exec) {
      const cfg = loadConfig(rowConfig)
      const cwd = args.dir ? path.resolve(args.dir) : await resolveCwd(exec.agent, exec.signal)
      const dir = resolveDir(cwd, cfg)
      const manifest = loadManifest(dir)
      const io = nodeIo()
      const result = await auditWorkspace({ dir: cwd, manifest, io, files: Array.isArray(args.files) ? args.files : [] })
      const lines = [`素材审计（台账 ${result.total} 张）：`]
      lines.push(`已引用 ${result.used.length} 张` + (result.used.length ? '：' + result.used.map(u => `${u.id}（${u.hits.map(h => h.file + ' ' + h.where).join('、')}）`).join('；') : ''))
      lines.push(`未引用 ${result.unused.length} 张` + (result.unused.length ? '：' + result.unused.map(u => `${u.path}（用途：${u.purpose || '未填写'}）`).join('；') + '。请用上它们，或删除并说明为什么不用。' : '。'))
      if (result.missing.length) lines.push(`引用了但文件不存在：${result.missing.join('、')}`)
      return jsonSafe({ ...result, text: lines.join('\n') })
    },
  }

  // 注册时挂上「按会话开关」的 step 条件：关 → 该步骤工具表里没有这个工具。
  // 工具在注册时是全局的，when 每次步骤准备都会带 agent；这里按 agent 的会话开关判断。
  const registerGated = (definition, label) => {
    ctx.effect(() => ctx.tools.register(definition, { when: (activation) => enabledForAgent(activation.agent) }), label)
  }
  registerGated(tool, 'image-engine tool')
  registerGated(auditTool, 'image-engine audit tool')

  // 两道保险：即使模型在旧步骤里硬调（或开关刚被关掉），guard 也会拒绝，不让请求发出去
  ctx.effect(() => ctx.tools.guard((execution) => {
    if (execution.name !== TOOL_NAME && execution.name !== AUDIT_NAME) return undefined
    if (!enabledForAgent(execution.agent)) {
      return `图片生成已关闭（输入框里「技能」右边那个灰色玻璃圆角的图片按钮没点亮）。不要生成图片，用文字/SVG/CSS 或其它方式完成；也不要再重试本工具。`
    }
    return undefined
  }), 'image-engine switch guard')

  // 系统提示：默认关 / 开启两种口径都要写清，按会话开关动态切换
  ctx.inject(['systemPrompt'], (sctx) => {
    sctx.effect(() => sctx.systemPrompt.section({
      name: 'dsh-image-engine',
      order: 210,
      text: (assembly) => {
        const agent = assembly?.agent
        // 无 agent 的装配（例如标题生成等 root 调用）不贡献任何提示，避免噪音
        if (!agent) return ''
        const enabled = enabledForAgent(agent)
        if (!enabled) {
          return [
            '图片生成当前是关闭的（输入框里那个灰色玻璃圆角的图片按钮没点亮）：任何情况下都不要生成图片，包括用户或 PPT/文档要求配图时。',
            '需要画面时，改用文字描述、SVG/CSS/HTML 画几何图形，或用 find_photos 找现成照片；不要调用 dsh-image-engine，也不要声称已经生成图片。',
            '如果用户明确要求生图，告诉用户：先在输入框「技能」右边点一下那个图片按钮点亮（虹彩流光），再发一次需求。',
          ].join('\n')
        }
        return [
          '图片生成已开启（输入框里那个图片按钮已点亮，带彩色虹彩流光）。按意图识别使用它，不是每次都要生成图：',
          '只有当成品确实需要一张工作区里没有的具体图像（说明性配图、封面、氛围图、界面素材）时才用 dsh-image-engine；',
          '纯文字回答、表格、代码、不需要配图的步骤，不要生成图片。',
          '找现成照片用 find_photos，找图标用 find_icons，纯几何图形优先用 CSS/SVG。',
          '同一任务先定一个风格锚（第一次生成返回的 styleId），之后每张都传它，保证配色与画风一致；比例用 aspect 明确指定。',
          '带透明底的 UI 素材请传 background=transparent；图里必须有字时用 textInImage 且尽量短。',
          '用图任务结束前调用 image_assets_audit；有「生成了但没引用」的图，要么用上，要么删掉并说明。',
        ].join('\n')
      },
    }), 'image-engine prompt section')
  })

  // 图片会话预设：运行时注册，卸载即消失，不写 profile（保留给已有会话使用）
  ctx.inject(['agentPresets'], (pctx) => {
    pctx.effect(() => {
      const p = pctx.agentPresets.register({
        id: 'image',
        name: '图片助手',
        description: '专门用来生成图片的会话：先定风格，再批量出图，收尾检查素材有没有用上。',
        order: 10,
        plugins: [{
          id: 'image-engine-persona',
          name: '@deepseek-ai/dsh-persona',
          config: {
            prefix: [
              '你是图片助手，专门把用户的想法变成可用的图片素材。',
              '流程：先确认用途与比例 → 定一个风格锚（配色 + 画风）→ 生成 → 把路径交给用户或写进成品 → 收尾跑 image_assets_audit。',
              '默认用中文回答；描述画面时说清主体、构图、光线、配色；一次不要生成太多张，先给 1-2 张看方向。',
              '透明底素材要说清是给什么用的；图里的文字尽量短，并提醒中文长句容易糊字。',
            ].join(''),
          },
        }],
      })
      p.then(() => { presetState = { status: 'ok', error: null } }).catch(e => { presetState = { status: 'failed', error: e?.message ?? String(e) } })
      return () => { p.then(d => d()).catch(() => {}) }
    }, 'image-engine preset')
  })

  // ---- 浏览器路由（设置页 / 图片开关 / 卡片取图）----
  ctx.inject(['webServer'], (wctx) => {
    const ws = wctx.webServer
    const json = (res, code, body) => {
      res.statusCode = code
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(body))
    }
    const readBody = (req) => new Promise((resolve, reject) => {
      let raw = ''
      req.on('data', c => { raw += c; if (raw.length > 1_000_000) reject(new Error('body too large')) })
      req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}) } catch (e) { reject(e) } })
    })

    ctx.effect(() => ws.register({
      kind: 'exact',
      path: `${API_BASE}/config`,
      handler: async (req, res) => {
        try {
          if (req.method === 'GET') return json(res, 200, { config: maskConfig(loadConfig(rowConfig)), configFile: configFile() })
          if (req.method === 'POST') {
            const patch = await readBody(req)
            const allowed = {}
            for (const k of ['name', 'baseUrl', 'path', 'protocol', 'model', 'apiKey', 'count', 'quality', 'format', 'promptLocale', 'dirName', 'dirOverride', 'timeoutMs', 'concurrency', 'maxQueue', 'extraBody']) {
              if (patch[k] !== undefined) allowed[k] = patch[k]
            }
            saveConfig(allowed)
            return json(res, 200, { ok: true, config: maskConfig(loadConfig(rowConfig)) })
          }
          return json(res, 405, { error: 'method not allowed' })
        } catch (e) {
          logError(e)
          return json(res, 500, { error: e.message })
        }
      },
    }), 'image-engine config route')

    // 图片开关：GET ?sessionId=xxx → { enabled }；POST { sessionId, enabled } → { enabled }
    ctx.effect(() => ws.register({
      kind: 'exact',
      path: `${API_BASE}/switch`,
      handler: async (req, res) => {
        try {
          if (req.method === 'GET') {
            const u = new URL(req.url, 'http://127.0.0.1')
            const sessionId = u.searchParams.get('sessionId') || ''
            const enabled = sessionId ? loadSwitches()[sessionId] === true : false
            return json(res, 200, { sessionId: sessionId || null, enabled, available: !!sessionId })
          }
          if (req.method === 'POST') {
            const body = await readBody(req)
            const sessionId = String(body?.sessionId ?? '')
            if (!sessionId) return json(res, 400, { error: 'missing sessionId' })
            const enabled = setImageEnabled(sessionId, body?.enabled === true)
            return json(res, 200, { sessionId, enabled, available: true })
          }
          return json(res, 405, { error: 'method not allowed' })
        } catch (e) {
          logError(e)
          return json(res, 500, { error: e.message })
        }
      },
    }), 'image-engine switch route')

    // 测试连接：只做一次轻量探测（/v1/models），不消耗生图额度
    ctx.effect(() => ws.register({
      kind: 'exact',
      path: `${API_BASE}/probe`,
      handler: async (req, res) => {
        try {
          const body = req.method === 'POST' ? await readBody(req) : {}
          const cfg = loadConfig(rowConfig)
          const baseUrl = body.baseUrl || cfg.baseUrl
          const apiKey = body.apiKey || cfg.apiKey
          const origin = new URL(baseUrl).origin
          const t0 = Date.now()
          let status = 0
          for (const p of ['/v1/models', '/models']) {
            const r = await fetch(origin + p, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(12000) }).catch(() => null)
            if (!r) continue
            status = r.status
            if (r.ok) {
              const j = await r.json().catch(() => null)
              const models = (j?.data ?? j?.models ?? []).map(m => m?.id ?? m?.name).filter(Boolean)
              return json(res, 200, { ok: true, status, ms: Date.now() - t0, models })
            }
            if (r.status === 401 || r.status === 403) break
          }
          return json(res, 200, { ok: false, status, ms: Date.now() - t0, error: status === 401 || status === 403 ? '密钥无效' : `端点没有可用的探测接口（HTTP ${status}）` })
        } catch (e) {
          return json(res, 200, { ok: false, error: e.message })
        }
      },
    }), 'image-engine probe route')

    // 图片助手预设状态（保留）
    ctx.effect(() => ws.register({
      kind: 'exact',
      path: API_BASE + '/preset',
      handler: async (req, res) => {
        const info = { ok: presetState.status === 'ok', state: presetState }
        try {
          const r = await ctx.get('agentPresets')?.resolve('image')
          info.preset = r ? { id: r.id, name: r.name, broken: r.broken } : null
          if (r?.broken) info.ok = false
          if (r?.broken && !info.error) info.error = String(r.broken)
        } catch (e) { info.error = e.message; info.ok = false }
        return json(res, 200, info)
      },
    }), 'image-engine preset route')

    // 诊断：确认 Host 看到的目录、协议、开关
    ctx.effect(() => ws.register({
      kind: 'exact',
      path: `${API_BASE}/diag`,
      handler: async (req, res) => {
        const cfg = loadConfig(rowConfig)
        const proto = resolveProtocol({ baseUrl: cfg.baseUrl, protocol: cfg.protocol, path: cfg.path, model: cfg.model })
        const info = {
          knownDirs: [...knownDirs],
          presetState,
          protocol: { configured: cfg.protocol, effective: proto.protocol, corrected: proto.corrected, note: proto.note },
          switches: loadSwitches(),
          hints: { default: SWITCH_HINT_DEFAULT, on: SWITCH_HINT_ON, off: SWITCH_HINT_OFF },
        }
        info.views = [...knownDirs].map(d => ({ dir: d, exists: fs.existsSync(d), entries: fs.existsSync(d) ? fs.readdirSync(d).slice(0, 50) : [] }))
        try {
          info.presets = (await ctx.get('agentPresets')?.list())?.map(p => ({ id: p.id, name: p.name, broken: p.broken })) ?? null
        } catch (e) { info.presetListError = e.message }
        return json(res, 200, info)
      },
    }), 'image-engine diag route')

    // 取图：只允许已知图片目录下的文件
    ctx.effect(() => ws.register({
      kind: 'exact',
      path: `${API_BASE}/file`,
      handler: async (req, res) => {
        try {
          const u = new URL(req.url, 'http://127.0.0.1')
          const p = u.searchParams.get('p')
          if (!p) return json(res, 400, { error: 'missing p' })
          const abs = path.resolve(p)
          const allowed = [...knownDirs].some(d => abs === d || abs.startsWith(d + path.sep))
          if (!allowed) return json(res, 403, { error: 'forbidden' })
          const st = fs.statSync(abs)
          if (!st.isFile() || st.size > 40 * 1024 * 1024) return json(res, 404, { error: 'not found' })
          const mt = mediaTypeOf(fs.readFileSync(abs))
          res.statusCode = 200
          res.setHeader('content-type', mt)
          res.setHeader('content-length', String(st.size))
          res.setHeader('cache-control', 'private, max-age=60')
          fs.createReadStream(abs).pipe(res)
        } catch (e) {
          json(res, 404, { error: e.message })
        }
      },
    }), 'image-engine file route')
  })

  // 卸载时把队列里排着的任务放掉，避免悬挂
  ctx.effect(() => () => { queue.state.active = 0; queue.state.queued = 0 }, 'image-engine teardown')
}
