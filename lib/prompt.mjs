// 结构化字段 → 规范化提示词；比例、风格锚、透明底、文字可辨都在这里强制
//
// 提示词写法刻意贴近自然语言（不再堆【主体】【用途】这类小标题）：
// 混元 v3.5 / 多数生图模型自带 prompt 改写，自然句子效果更稳，也省 token。
export const ASPECTS = {
  '1:1': { zh: '正方形，1:1', ratio: '1:1', en: 'square, aspect ratio 1:1', size: '1024x1024', size2k: '2048x2048' },
  '4:3': { zh: '横版，4:3', ratio: '4:3', en: 'landscape, aspect ratio 4:3', size: '1408x1056', size2k: '2048x1536' },
  '3:2': { zh: '横版，3:2', ratio: '3:2', en: 'landscape, aspect ratio 3:2', size: '1536x1024', size2k: '2304x1536' },
  '16:9': { zh: '横版宽幅，16:9', ratio: '16:9', en: 'widescreen landscape, aspect ratio 16:9', size: '1536x1024', size2k: '2560x1440' },
  '3:4': { zh: '竖版，3:4', ratio: '3:4', en: 'portrait, aspect ratio 3:4', size: '1056x1408', size2k: '1536x2048' },
  '2:3': { zh: '竖版，2:3', ratio: '2:3', en: 'portrait, aspect ratio 2:3', size: '1024x1536', size2k: '1536x2304' },
  '9:16': { zh: '竖版长图，9:16', ratio: '9:16', en: 'tall portrait, aspect ratio 9:16', size: '1024x1536', size2k: '1440x2560' },
}

const DEFAULT_NEGATIVE = '模糊，变形，比例失调，低对比度，脏背景，拼接痕迹，多余肢体，水印，签名，多余文字'

/**
 * 把结构化参数拼成一段可复现的提示词。
 * @param {object} input 生成参数
 * @returns {{text: string, negative: string, aspect: string, size: string}}
 */
export function composePrompt (input) {
  const locale = input.locale === 'en' ? 'en' : 'zh'
  const aspect = ASPECTS[input.aspect] ?? ASPECTS['16:9']
  const style = input.style ?? {}
  const palette = (style.palette ?? []).filter(Boolean)
  const zh = locale === 'zh'

  const parts = []
  // 主体：放在最前面、最完整
  parts.push(String(input.subject ?? '').trim())

  if (input.intent && input.intent.trim()) {
    parts.push(zh ? `用途：${input.intent.trim()}。` : `Purpose: ${input.intent.trim()}.`)
  }

  const comp = [
    input.composition?.trim(),
    zh ? `画面比例 ${aspect.ratio}` : aspect.en,
    zh ? '主体完整，不出画、不被裁切' : 'keep the subject fully inside the frame',
  ].filter(Boolean)
  parts.push(zh ? `构图：${comp.join('；')}。` : `Composition: ${comp.join('; ')}.`)

  const art = []
  if (style.artDirection) art.push(style.artDirection)
  if (palette.length) art.push(zh ? `配色：主色 ${palette[0]}${palette[1] ? '、辅助色 ' + palette.slice(1).join('、') : ''}，整体色调统一` : `palette: ${palette.join(', ')}, harmonious`)
  if (style.lighting) art.push(style.lighting)
  if (art.length) parts.push(zh ? `画面风格：${art.join('；')}。` : `Style: ${art.join('; ')}.`)

  if (input.background === 'transparent') {
    parts.push(zh
      ? '背景：透明背景，主体边缘干净、无白色描边、无背景杂色，可直接叠加在任意底色上；输出 PNG 并保留 alpha 透明通道。'
      : 'Background: transparent background, clean cut-out edges, no halo, PNG with alpha channel.')
  } else {
    parts.push(zh ? '背景：干净统一的纯色背景，无杂乱元素。' : 'Background: clean solid backdrop, no clutter.')
  }

  if (input.textInImage && input.textInImage.trim()) {
    parts.push(zh
      ? `画面中出现的文字为「${input.textInImage.trim()}」，必须清晰可辨、字形端正、笔画完整、拼写正确；除这段文字外不要出现任何其他文字、字母或符号。`
      : `The only text in the image is "${input.textInImage.trim()}"; it must be sharp, correctly spelled, fully legible, with no extra glyphs or gibberish.`)
  }

  parts.push(zh ? '画质：高清，细节丰富，边缘干净，光线自然，无噪点，无水印，无签名。' : 'Quality: high detail, clean edges, natural light, no noise, no watermark, no signature.')

  const negText = (style.negative || DEFAULT_NEGATIVE) + (style.negative && !style.negative.includes('多余文字') ? '，水印，签名，多余文字' : '')
  parts.push(zh ? `避免：${negText}。` : `Avoid: ${negText}.`)

  return { text: parts.join('\n'), negative: negText, aspect: input.aspect ?? '16:9', size: aspect.size, size2k: aspect.size2k }
}

/** 没有 palette 时给一套克制的默认色，保证同一任务里配色不飘 */
export function defaultPalette () {
  return ['#E8F2FB', '#2B6CB0', '#F7FAFC', '#D6E6F5']
}
