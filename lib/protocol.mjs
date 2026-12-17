// 协议层：请求体构造 + 响应归一化 + 错误分类
//
// 三个兼容协议：
// - openai    /images/generations（gpt-image、聚合网关）
// - anthropic messages 风格（混元 wand 等）
// - responses /responses
//
// 重要：混元 v3.5 端点是 Chat/Messages 协议，不是 /images/generations。
// 之前配置里写 protocol=openai（选了 "OpenAI" 胶囊）却指向 v35-generation，
// 请求体发成 { model, prompt, size, n }，端点找不到 messages → 报
// "Input Prompt and ImageUrl is empty"。这里按端点路径自动纠正协议，避免再踩。

import { ASPECTS } from './prompt.mjs'

export const PROTOCOLS = {
  openai: { label: 'OpenAI', path: '/v1/images/generations', defaultModel: 'gpt-image-1' },
  anthropic: { label: 'Messages', path: '/v1/messages', defaultModel: 'hy-image-v3.5-preview' },
  responses: { label: 'Responses', path: '/v1/responses', defaultModel: 'gpt-image-1' },
}

/** 端点路径 → 实际协议。混元 v3.5 / wand 系列、/messages 都是 messages 风格。 */
export function protocolForPath (routePath) {
  const p = String(routePath || '').toLowerCase()
  if (/hunyuan-image|wand\/|v3\.?5-generation|v35-generation/.test(p)) return 'anthropic'
  if (/\/messages(\?|$)/.test(p) || p.endsWith('/messages')) return 'anthropic'
  if (/\/responses(\?|$)/.test(p) || p.endsWith('/responses')) return 'responses'
  if (/\/images\/generations(\?|$)/.test(p)) return 'openai'
  return null
}

export function normalizeProtocol (v) {
  if (v === 'openai' || v === 'anthropic' || v === 'responses') return v
  // 兼容旧配置里的 messages 方言
  if (v === 'messages') return 'anthropic'
  return 'anthropic'
}

/**
 * 实际生效的协议：端点路径优先于用户配置。
 * 用户选了 OpenAI 但端点是混元 v3.5 时，按 messages 发，并让调用方知道被纠正了。
 * @returns {{protocol: string, path: string, corrected: boolean, note?: string}}
 */
export function resolveProtocol ({ baseUrl, protocol, path: routePath, model }) {
  const configured = normalizeProtocol(protocol)
  const hint = protocolForPath(routePath) ?? protocolForPath(baseUrl)
  // 只有「配置成 openai/responses 但端点是混元 messages」才纠正；
  // 用户明确选 Messages 时不动。
  if (configured !== 'anthropic' && hint === 'anthropic') {
    return {
      protocol: 'anthropic',
      path: routePath,
      corrected: true,
      note: '端点是混元 messages 风格（wand / v35-generation），已按 Messages 协议发送；设置里的「OpenAI」选项对这类端点不适用。',
    }
  }
  return { protocol: configured, path: routePath, corrected: false }
}

export function resolveEndpoint ({ baseUrl, protocol, path: routePath }) {
  const p = normalizeProtocol(protocol)
  const u = new URL(baseUrl)
  const base = u.pathname.replace(/\/+$/, '')
  let path
  if (routePath && routePath.trim()) {
    path = routePath.trim().startsWith('/') ? routePath.trim() : `/${routePath.trim()}`
  } else if (/\/images\/generations$|\/messages$|\/responses$/.test(base)) {
    path = base
  } else {
    path = base + PROTOCOLS[p].path
  }
  return { url: `${u.origin}${path}${u.search}`, origin: u.origin, path, protocol: p }
}

/** image_url 元素：官方结构 { image_url: { url } }；请求体里要带 data URI 或公网 URL */
function imageUrlPart (url) {
  return { type: 'image_url', image_url: { url } }
}

export function buildRequestBody ({ protocol, model, prompt, size, count, quality, background, format, extraBody, referenceUrls }) {
  const p = normalizeProtocol(protocol)
  let body
  if (p === 'openai') {
    body = { model, prompt, n: count, size, response_format: 'b64_json' }
    if (quality) body.quality = quality
    if (background === 'transparent') body.background = 'transparent'
    if (format) body.output_format = format
    if (referenceUrls?.length) body.images = referenceUrls
  } else if (p === 'anthropic') {
    // messages 协议：messages[0].content = [{type:'text'}, {type:'image_url', image_url:{url}}]
    // 混元 v3.5 取最后一条 role=user 的消息作为本轮生图指令。
    const content = [{ type: 'text', text: prompt }]
    for (const url of referenceUrls ?? []) content.push(imageUrlPart(url))
    body = { model, messages: [{ role: 'user', content }] }
    // v3.5 的尺寸控制走 size: "宽x高"（宽高 ∈ [256, 8192]，面积 ≤ 4096²）
    if (size) body.size = size
    // 混元一次只出一张；其它 messages 网关可能认 n，但多张会在响应里体现
    if (count > 1) body.n = count
  } else {
    const content = [{ type: 'input_text', text: prompt }]
    for (const url of referenceUrls ?? []) content.push({ type: 'input_image', image_url: url })
    body = { model, input: [{ role: 'user', content }] }
    if (count > 1) body.n = count
  }
  return { ...body, ...(extraBody ?? {}) }
}

function pickImage (v) {
  if (!v) return null
  if (typeof v === 'string') return { url: v }
  if (v.b64_json) return { b64: v.b64_json }
  if (v.b64) return { b64: v.b64 }
  if (v.url) return { url: v.url }
  return null
}

export function extractImages (json) {
  const out = []
  const push = (v) => { const p = pickImage(v); if (p) out.push(p) }

  // OpenAI images / 网关
  for (const d of json?.data ?? []) push(d)
  // Responses：output[].result 是 base64；也有 output[].content[].type==='output_image'
  for (const item of json?.output ?? []) {
    if (item?.type === 'image_generation_call' && typeof item.result === 'string') out.push({ b64: item.result, mime: 'image/png' })
    for (const part of item?.content ?? []) {
      if (part?.type === 'output_image' && (part.image_url || part.image_base64)) push({ url: part.image_url, b64: part.image_base64 })
    }
  }
  // Anthropic messages：content[].type==='image' → source.data
  for (const block of json?.content ?? []) {
    if (block?.type === 'image') {
      const src = block.source ?? {}
      if (src.type === 'base64' && src.data) out.push({ b64: src.data, mime: src.media_type })
      if (src.type === 'url' && src.url) out.push({ url: src.url })
    }
  }
  // 混元 v3.5：choices[0].delta.image = { url, width, height, ... }（非流式一次性终态帧）
  for (const c of json?.choices ?? []) {
    const img = c?.delta?.image ?? c?.message?.image ?? c?.image
    if (img) {
      const p = pickImage(img)
      if (p) out.push({ ...p, width: num(img.width), height: num(img.height), source: img.source })
    }
    for (const block of c?.message?.content ?? []) {
      if (block?.type === 'image_url') {
        const src = block.image_url
        if (typeof src === 'string') out.push({ url: src })
        else if (src?.url) out.push({ url: src.url })
      }
      if (block?.type === 'image' && block.source?.data) out.push({ b64: block.source.data, mime: block.source.media_type })
    }
    for (const img2 of c?.message?.images ?? []) push(img2?.image_url?.url ?? img2)
  }
  // Gemini 风格
  for (const cand of json?.candidates ?? []) {
    for (const part of cand?.content?.parts ?? []) {
      const inline = part?.inlineData ?? part?.inline_data
      if (inline?.data) out.push({ b64: inline.data, mime: inline.mimeType ?? inline.mime_type })
    }
  }
  return {
    images: out,
    status: json?.status,
    model: json?.model,
    usage: json?.tokenhub_usage ?? json?.usage,
    taskId: json?.task_id ?? json?.id,
    finishReason: json?.choices?.[0]?.finish_reason,
    error: json?.error,
  }
}

function num (v) {
  if (v == null) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** 把端点返回的中文/英文报错翻译成可执行的排查提示，并保留原文 */
export function classifyHttp (status, payload) {
  const raw = payload?.error?.message ?? payload?.error?.code ?? payload?.message ?? payload?.error ?? `HTTP ${status}`
  const message = typeof raw === 'string' ? raw : JSON.stringify(raw)
  const err = new Error(message)
  err.status = status
  err.code = status === 401 || status === 403
    ? 'IMAGE_AUTH_FAILED'
    : status === 404
      ? 'IMAGE_MODEL_NOT_FOUND'
      : status === 422
        ? 'IMAGE_CONTENT_REJECTED'
        : status === 429
          ? 'IMAGE_RATE_LIMITED'
          : status >= 500 ? 'IMAGE_UPSTREAM_ERROR' : 'IMAGE_REQUEST_REJECTED'
  err.hint = httpHint(err.code, message)
  return err
}

function httpHint (code, message) {
  if (/Input Prompt and ImageUrl is empty/i.test(message)) {
    return '端点收到了空提示词：发送的是生图之外的请求体格式（常见是把 messages 端点当成了 OpenAI /images/generations）。请在 设置 → 图像生成 把「兼容协议」改成「Messages」后重试；引擎下一次也会自动按端点纠正。'
  }
  if (code === 'IMAGE_AUTH_FAILED') return 'API Key 无效或没有该模型的权限；到设置页重新粘贴，并确认控制台已开启该模型的付费。'
  if (code === 'IMAGE_MODEL_NOT_FOUND') return '模型名或端点路径不对；到 设置 → 图像生成 → 高级 核对模型名（hy-image-v3.5-preview）与端点路径。'
  if (code === 'IMAGE_CONTENT_REJECTED') return '内容审核未通过；换一种描述再试。'
  if (code === 'IMAGE_RATE_LIMITED') return '触发限流；等一会儿再试，或减少同时生成的张数。'
  if (code === 'IMAGE_UPSTREAM_ERROR') return '上游服务异常；可以稍后重试。'
  return ''
}

/** 尺寸：v3.5 的 size 是 "宽x高"，按比例给出 2K 档位（面积不超过 4096²，宽高 ∈ [256,8192]）
 * @param {boolean} highRes 是否用 2K 档（messages 协议用；OpenAI 协议传 false 用标准尺寸） */
export function sizeFor (aspect, highRes = true) {
  const preset = ASPECTS[aspect] ?? ASPECTS['16:9']
  if (highRes && preset.size2k) return preset.size2k
  return preset.size
}

/** 比例由模型自己决定；这里只是缺失时的兜底推断 */
export function inferAspect (args = {}) {
  if (args.aspect && ASPECTS[args.aspect]) return args.aspect
  if (args.crop?.shape === 'circle') return '1:1'
  const text = `${args.purpose ?? ''} ${args.intent ?? ''} ${args.subject ?? ''}`
  if (/图标|头像|logo|icon|avatar|贴纸|sticker/i.test(text)) return '1:1'
  if (/海报|竖版|手机|封面图|poster|portrait|mobile/i.test(text)) return '3:4'
  if (/长图|故事|story|9:16/i.test(text)) return '9:16'
  return '16:9'
}
