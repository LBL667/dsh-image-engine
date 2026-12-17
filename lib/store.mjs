// 配置 / 风格锚 / 台账 / 每会话图片开关 的读写（全部是普通 JSON 文件，零依赖）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { normalizeProtocol } from './protocol.mjs'

export const DEFAULTS = {
  name: '默认渠道',
  baseUrl: 'https://tokenhub.tencentmaas.com',
  path: '/v1/wand/hunyuan-image/v35-generation',
  protocol: 'anthropic',
  model: 'hy-image-v3.5-preview',
  apiKey: '',
  aspect: '16:9',
  count: 1,
  quality: 'high',
  format: 'png',
  promptLocale: 'zh',
  concurrency: 1,
  maxQueue: 8,
  timeoutMs: 300000,
  dirName: '图片',
  dirOverride: '',
  extraBody: {},
}

export function dshHome () {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** 插件自己的状态目录（配置、错误日志、每会话开关都在这） */
export function stateDir () {
  return path.join(dshHome(), '.dsh-image-engine')
}

export function configFile () {
  return path.join(stateDir(), 'config.json')
}

function readJson (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

/** 行配置 < 运行时文件配置：设置页写文件，patch 里有默认值 */
export function loadConfig (rowConfig) {
  const file = readJson(configFile()) ?? {}
  return { ...DEFAULTS, ...(rowConfig ?? {}), ...file }
}

export function saveConfig (patch) {
  const file = configFile()
  const cur = readJson(file) ?? {}
  const next = { ...cur, ...patch }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(next, null, 2))
  return next
}

export function maskConfig (cfg) {
  const key = cfg.apiKey ?? ''
  return {
    ...cfg,
    protocol: normalizeProtocol(cfg.protocol),
    apiKey: '',
    apiKeyPresent: key.length > 0,
    apiKeyHint: key.length > 8 ? `${key.slice(0, 5)}…${key.slice(-4)}（${key.length} 位）` : (key ? '已配置' : '未配置'),
  }
}

export function resolveDir (cwd, cfg) {
  if (cfg.dirOverride && cfg.dirOverride.trim()) return path.resolve(cfg.dirOverride.trim())
  const name = sanitizeDirName(cfg.dirName) || '图片'
  return path.join(cwd, name)
}

/**
 * 目录名兜底：profile 的 YAML 在 Windows 上可能按 ANSI 解码，配置里写中文会变成乱码
 * （例如「图片」→「鍥剧墖」）。这里把常见的乱码/不可用字符挡掉，回到代码里的默认值。
 */
export function sanitizeDirName (name) {
  if (typeof name !== 'string' || !name.trim()) return ''
  const n = name.trim()
  if (/[\uFFFD]/.test(n)) return ''
  // 这是 GBK 误读 UTF-8 中文的典型残留区（鍥 剧 墖 图 等）
  if (/[\u9500-\u953A\u5267\u5896]/.test(n)) return ''
  if (/[\\/:*?"<>|]/.test(n)) return ''
  return n
}

// ---- 每会话图片开关 ----
// 「图片」按钮是会话级的：默认关（灰色），点一下开。
// 开关状态按 sessionId 存，重启后还在；不用新 session 事件类型，避免会话格式兼容问题。
function switchesFile () { return path.join(stateDir(), 'switches.json') }

export function loadSwitches () {
  const j = readJson(switchesFile())
  return j && typeof j === 'object' && !Array.isArray(j) ? j : {}
}

export function saveSwitches (map) {
  fs.mkdirSync(stateDir(), { recursive: true })
  fs.writeFileSync(switchesFile(), JSON.stringify(map, null, 2))
}

export function isImageEnabled (sessionId, defaultValue = false) {
  if (!sessionId) return defaultValue
  const map = loadSwitches()
  return map[sessionId] === true
}

export function setImageEnabled (sessionId, enabled) {
  const map = loadSwitches()
  if (enabled) map[sessionId] = true
  else delete map[sessionId]
  saveSwitches(map)
  return enabled === true
}

// ---- 风格锚 ----
export function loadStyle (dir) {
  return readJson(path.join(dir, 'style.json'))
}

export function saveStyle (dir, style) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'style.json'), JSON.stringify(style, null, 2))
  return style
}

export function makeStyle ({ name, palette, artDirection, lighting, negative }) {
  return {
    id: 'st-' + crypto.randomBytes(3).toString('hex'),
    name: name || '默认风格',
    palette: palette ?? [],
    artDirection: artDirection || '',
    lighting: lighting || '柔和自然光，低对比',
    negative: negative || '',
    createdAt: new Date().toISOString(),
  }
}

// ---- 台账 ----
export function loadManifest (dir) {
  return readJson(path.join(dir, 'manifest.json')) ?? { version: 1, images: [] }
}

export function appendManifest (dir, images) {
  fs.mkdirSync(dir, { recursive: true })
  const m = loadManifest(dir)
  m.images.push(...images)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2))
  return m
}

export function touchManifest (dir, id, usedIn) {
  const m = loadManifest(dir)
  const a = m.images.find(x => x.id === id)
  if (a) { a.usedIn = [...(a.usedIn ?? []), ...usedIn] }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2))
}
