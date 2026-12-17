// 会话级图片开关的状态（Host / Client 共用一份逻辑，零依赖）
// Host 侧持久化在 ~/.dsh/.dsh-image-engine/switches.json，
// Client 通过 /api/dsh-image-engine/switch 读写，两边口径一致。
//
// 语义（用户定的）：
// - 默认关（灰色）：任何情况都不生成图片，包括 PPT/提示词要求 → 工具对模型不可见（when 条件），
//   调用被 guard 拒绝（防止模型在旧步骤里硬调），system prompt 里明确写「不要生成图片」。
// - 点了打开（蓝色）：模型做意图识别，只有确实需要配图时才生成，不是每次都生成。

export const SWITCH_DEFAULT = false

export function isEnabledFor (sessionId, switches) {
  if (!sessionId) return SWITCH_DEFAULT
  return switches && switches[sessionId] === true ? true : false
}

/** 对外展示的开关状态 */
export function describeSwitch (sessionId, switches) {
  const enabled = isEnabledFor(sessionId, switches)
  return { sessionId: sessionId ?? null, enabled, available: !!sessionId }
}

export const SWITCH_HINT_ON = '图片生成已开启：模型会按意图识别，只在需要配图时生成图片。'
export const SWITCH_HINT_OFF = '图片生成已关闭：任何情况下都不会生成图片（包括 PPT、提示词明确要求）。'
export const SWITCH_HINT_DEFAULT = '图片生成默认关闭：任何情况下都不会生成图片；点一下开启，模型会按意图识别决定是否生成。'
