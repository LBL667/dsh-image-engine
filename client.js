/**
 * dsh-image-engine · Client 半边
 *
 * 1) 输入框工具栏「技能」右侧的「图片」按钮（conversation.input.left，order 120）：
 *    默认灰色 = 禁止生图；点一下蓝色 = 开启，模型按意图识别决定是否生成。
 *    状态按会话存（GET/POST /api/dsh-image-engine/switch）。
 * 2) tool.call.toolview[dsh-image-engine]：生成中 / 图廊卡片（用附件 ref + loadImage 预览，
 *    不再依赖插件自己的 /file 路由，避免「图片无法预览」）。
 * 3) 设置页（settings.section，排在 Git it for free 之后）：协议三选一 + Base URL + API Key。
 *
 * 已移除：侧边栏「图片」入口与 main 面板（用户要求删掉，打不开也没必要）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-image-engine',
  factory (require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const API = (() => {
      try { return new URL('api/dsh-image-engine', document.baseURI).pathname } catch { return '/api/dsh-image-engine' }
    })()

    /** apply() 拿到的 Client context；组件闭包通过它访问宿主服务 */
    let appCtx = null

    const COLOR = {
      text: 'var(--dsw-alias-label-primary, #1f2329)',
      sub: 'var(--dsw-alias-label-secondary, #646a73)',
      line: 'var(--dsw-alias-border-l1, #e5e6eb)',
      line2: 'var(--dsw-alias-border-l2, #c9cdd4)',
      layer: 'var(--dsw-alias-bg-layer-1, #fff)',
      layer2: 'var(--dsw-alias-bg-layer-2, #f7f8fa)',
      brand: 'var(--dsw-alias-brand-primary, #247bbf)',
      error: 'var(--dsw-alias-state-error-primary, #d54941)',
      ok: 'var(--dsw-alias-state-success-primary, #2ba471)',
      warn: 'var(--dsw-alias-state-warn-primary, #e37318)',
    }

    const PROTOCOLS = [
      { id: 'openai', label: 'OpenAI', hint: 'OpenAI 兼容的 /images/generations（gpt-image、聚合网关、多数国产网关）' },
      { id: 'anthropic', label: 'Messages', hint: 'messages 风格（混元 wand / v3.5、Anthropic 兼容网关）——混元生图选这个' },
      { id: 'responses', label: 'Responses', hint: 'OpenAI Responses API（/responses，input + image_generation_call）' },
    ]

    const css = `
@keyframes dsh-img-spin { to { transform: rotate(360deg) } }
@keyframes dsh-img-pulse { 0%,100% { opacity: .55 } 50% { opacity: .95 } }
@property --dsh-img-angle { syntax: '<angle>'; inherits: false; initial-value: 0deg; }
@property --dsh-img-chase { syntax: '<angle>'; inherits: false; initial-value: 0deg; }
@keyframes dsh-img-flow { to { --dsh-img-angle: 360deg; } }
@keyframes dsh-img-chase { to { --dsh-img-chase: 360deg; } }
.dsh-img-toggle {
  position: relative;
  display: inline-flex; align-items: center; gap: 5px; cursor: pointer;
  padding: 5px 11px; border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary, #1f2329) 13%, transparent);
  background:
    linear-gradient(180deg, rgba(255,255,255,.46), rgba(255,255,255,.08) 46%, rgba(255,255,255,0) 62%),
    color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 56%, transparent);
  -webkit-backdrop-filter: blur(14px) saturate(1.7);
  backdrop-filter: blur(14px) saturate(1.7);
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.6),
    inset 0 -1px 0 rgba(255,255,255,.12),
    0 2px 8px -2px rgba(15,23,42,.18);
  color: var(--dsw-alias-label-secondary, #8a8f99);
  font-size: 12px; line-height: 1.4; white-space: nowrap; font-family: inherit;
  isolation: isolate;
  transition: color .18s, background .18s, border-color .18s, box-shadow .18s, transform .12s;
}
.dsh-img-toggle > svg, .dsh-img-toggle > span { position: relative; z-index: 3; }
.dsh-img-toggle:hover {
  color: var(--dsw-alias-label-primary, #1f2329);
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.7),
    inset 0 -1px 0 rgba(255,255,255,.16),
    0 4px 12px -3px rgba(15,23,42,.22);
}
.dsh-img-toggle:active { transform: translateY(.5px) scale(.985); }
.dsh-img-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #247bbf); outline-offset: 2px; }
.dsh-img-toggle::before,
.dsh-img-toggle::after {
  content: ""; position: absolute; inset: 0; border-radius: inherit;
  padding: 1.6px; pointer-events: none; opacity: 0;
  transition: opacity .22s ease;
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  mask-composite: exclude;
}
.dsh-img-toggle[data-on="true"] {
  color: var(--dsw-alias-label-primary, #1f2329);
  border-color: transparent;
  background:
    linear-gradient(180deg, rgba(255,255,255,.5), rgba(255,255,255,.09) 48%, rgba(255,255,255,0) 64%),
    color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 50%, transparent),
    linear-gradient(135deg, rgba(34,211,238,.22), rgba(139,92,246,.22) 48%, rgba(236,72,153,.2) 100%);
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.62),
    inset 0 -1px 0 rgba(255,255,255,.14),
    0 0 18px -4px rgba(139,92,246,.62),
    0 3px 10px -3px rgba(15,23,42,.25);
}
.dsh-img-toggle[data-on="true"]:hover {
  background:
    linear-gradient(180deg, rgba(255,255,255,.6), rgba(255,255,255,.12) 48%, rgba(255,255,255,0) 64%),
    color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 46%, transparent),
    linear-gradient(135deg, rgba(34,211,238,.28), rgba(139,92,246,.28) 48%, rgba(236,72,153,.26) 100%);
}
.dsh-img-toggle[data-on="true"]::before,
.dsh-img-toggle[data-on="true"]::after { opacity: 1; }
.dsh-img-toggle[data-on="true"]::before {
  z-index: 1;
  background: conic-gradient(from var(--dsh-img-angle, 0deg),
    #22d3ee 0deg, #3b82f6 55deg, #8b5cf6 110deg, #ec4899 170deg,
    #f59e0b 235deg, #84cc16 295deg, #22d3ee 360deg);
  animation: dsh-img-flow 1.8s linear infinite;
  filter: drop-shadow(0 0 2.5px rgba(168,85,247,.55));
}
.dsh-img-toggle[data-on="true"]::after {
  z-index: 2;
  background: conic-gradient(from var(--dsh-img-chase, 0deg),
    transparent 0deg, transparent 300deg,
    rgba(255,255,255,.10) 314deg,
    rgba(255,255,255,.62) 332deg,
    rgba(255,255,255,.96) 345deg,
    rgba(255,255,255,.62) 354deg,
    rgba(255,255,255,.10) 358deg,
    transparent 360deg);
  animation: dsh-img-chase .95s linear infinite;
  filter: drop-shadow(0 0 3px rgba(255,255,255,.95));
}
@media (prefers-reduced-motion: reduce) {
  .dsh-img-toggle[data-on="true"]::before,
  .dsh-img-toggle[data-on="true"]::after { animation: none; }
}
`

    function StyleTag () { return h('style', { dangerouslySetInnerHTML: { __html: css } }) }

    function useNow (active) {
      const [now, setNow] = useState(Date.now())
      useEffect(() => {
        if (!active) return
        const id = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(id)
      }, [active])
      return now
    }

    // ---------- 图标 ----------
    function ImageIcon (props) {
      const size = props?.size ?? 14
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': true, style: { display: 'block' },
      },
      h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2.2, stroke: 'currentColor', strokeWidth: 1.2 }),
      h('circle', { cx: 5.4, cy: 6.2, r: 1.2, fill: 'currentColor' }),
      h('path', { d: 'M2.6 11.4 6.2 8.2l2.6 2.3 2-1.7 2.6 2.2', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    // ---------- 输入框「图片」开关按钮 ----------
    function ImageSwitchButton (props) {
      const sessionId = props.sessionId
      const [enabled, setEnabled] = useState(false)
      const [busy, setBusy] = useState(false)
      const [ready, setReady] = useState(false)
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        if (!sessionId) { setEnabled(false); setReady(false); return () => { alive.current = false } }
        fetch(`${API}/switch?sessionId=${encodeURIComponent(sessionId)}`)
          .then(r => r.json())
          .then(j => { if (alive.current) { setEnabled(!!j.enabled); setReady(true) } })
          .catch(() => { if (alive.current) setReady(true) })
        return () => { alive.current = false }
      }, [sessionId])

      const toggle = useCallback(async () => {
        if (!sessionId || busy) return
        const next = !enabled
        setBusy(true)
        try {
          const r = await fetch(`${API}/switch`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, enabled: next }),
          })
          const j = await r.json().catch(() => null)
          if (r.ok && j && typeof j.enabled === 'boolean') setEnabled(j.enabled)
          else setEnabled(next)
        } catch {
          setEnabled(next)
        } finally { setBusy(false) }
      }, [sessionId, enabled, busy])

      const title = !sessionId
        ? '图片生成（当前没有会话）'
        : enabled
          ? '图片生成：已开启。模型会按意图识别，只在确实需要配图时生成。点击关闭。'
          : '图片生成：已关闭。任何情况下都不会生成图片，包括 PPT 或提示词明确要求。点击开启。'
      return h(React.Fragment, null,
        h(StyleTag),
        h('button', {
          type: 'button', className: 'dsh-img-toggle',
          'data-on': enabled ? 'true' : 'false',
          'aria-pressed': enabled,
          'aria-disabled': !sessionId || busy ? 'true' : undefined,
          'aria-label': enabled ? '图片生成已开启，点击关闭' : '图片生成已关闭，点击开启',
          title,
          onClick: toggle,
          onMouseDown: (e) => e.preventDefault(),
          style: { opacity: busy ? 0.65 : 1, pointerEvents: !sessionId ? 'none' : undefined, ...(ready ? {} : { opacity: 0.5 }) },
        }, h(ImageIcon, { size: 14 }), h('span', null, '图片')),
      )
    }

    // ---------- 工具卡片 ----------
    const CARD = {
      wrap: { border: `1px solid ${COLOR.line}`, borderRadius: 10, background: COLOR.layer, overflow: 'hidden', margin: '4px 0' },
      head: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: `1px solid ${COLOR.line}` },
      title: { fontSize: 13, fontWeight: 600, color: COLOR.text },
      sub: { fontSize: 12, color: COLOR.sub },
      body: { padding: 12 },
      path: { fontSize: 12, color: COLOR.sub, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
      thumb: { width: 148, height: 148, objectFit: 'cover', borderRadius: 8, border: `1px solid ${COLOR.line}`, background: COLOR.layer2, cursor: 'zoom-in', display: 'block' },
      chip: { fontSize: 11, padding: '1px 6px', borderRadius: 999, background: COLOR.layer2, color: COLOR.sub },
    }

    /** 从工具结果文本里解析图片路径（行格式：- 路径 | 宽x高 | 用途） */
    function parseImages (text) {
      const out = []
      for (const line of String(text ?? '').split('\n')) {
        const m = line.match(/^-\s+(.+?)\s+\|\s+(\d+)x(\d+)\s+\|\s*(.*)$/)
        if (m) out.push({ path: m[1].trim(), width: Number(m[2]), height: Number(m[3]), purpose: (m[4] || '').replace(/^用途：/, '') })
      }
      return out
    }

    /** 结果里的 image 块 → 附件 ref（有就直接用宿主 loadImage 渲染，这是官方图廊路径） */
    function imageRefsOf (block) {
      const content = block?.content ?? block?.result?.content ?? []
      const refs = []
      for (const b of content) {
        if (b && b.type === 'image' && b.attachment) refs.push(b.attachment)
      }
      return refs
    }

    function textOf (block) {
      const content = block?.content ?? block?.result?.content ?? []
      return content.filter(b => b && b.type === 'text').map(b => b.text).join('\n')
    }

    /** 一张预览：优先用附件 ref（loadImage）；旧结果没有附件时退回插件 /file 路由 */
    function ImagePreview (props) {
      const { image, attachmentRef, loadImage, cwd, onOpen } = props
      const [url, setUrl] = useState(null)
      const [failed, setFailed] = useState(false)
      const [attempt, setAttempt] = useState(0)
      const fileUrl = `${API}/file?p=${encodeURIComponent([String(cwd || '').replace(/[\\/]+$/, ''), image.path.replace(/^\.?\//, '')].filter(Boolean).join('/'))}`

      useEffect(() => {
        let live = true
        setFailed(false)
        if (attachmentRef && loadImage) {
          // 官方路径：Gateway 授权的 loader
          Promise.resolve().then(() => (loadImage.peek ? loadImage.peek(attachmentRef) : undefined)).then(peek => {
            if (!live) return
            if (peek) { setUrl(peek); return }
            return loadImage(attachmentRef).then(u => { if (live) setUrl(u) })
          }).catch(() => { if (live) { setFailed(true); setUrl(null) } })
        } else {
          setUrl(fileUrl)
        }
        return () => { live = false }
      }, [attachmentRef, image.path, cwd, attempt])

      if (failed) {
        return h('div', { style: { ...CARD.thumb, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 6, cursor: 'default' } },
          h('span', { style: { fontSize: 12, color: COLOR.sub } }, '图片无法预览'),
          h('button', {
            type: 'button', onClick: () => setAttempt(a => a + 1),
            style: { fontSize: 11, padding: '3px 10px', borderRadius: 6, border: `1px solid ${COLOR.line}`, background: COLOR.layer, color: COLOR.text, cursor: 'pointer' },
          }, '重试'))
      }
      if (!url) {
        return h('div', { style: { ...CARD.thumb, animation: 'dsh-img-pulse 1.4s ease-in-out infinite', cursor: 'default' } })
      }
      return h('img', {
        src: url, alt: image.purpose || image.path, style: CARD.thumb,
        onClick: () => { try { if (onOpen) onOpen(url); else window.open(url, '_blank', 'noopener') } catch { /* ignore */ } },
        onError: () => setFailed(true),
      })
    }

    function ImageToolCard (props) {
      const phase = props.phase
      const args = props.block?.args ?? props.block?.call?.args ?? null
      const running = phase !== 'result'
      const now = useNow(running)
      const startedAt = useRef(Date.now())
      const text = phase === 'result' ? textOf(props.block) : ''
      const images = phase === 'result' ? parseImages(text) : []
      const refs = phase === 'result' ? imageRefsOf(props.block) : []
      const aspect = typeof args?.aspect === 'string' ? args.aspect : ''
      const count = args?.count ? `${args.count} 张` : ''
      const purpose = typeof args?.purpose === 'string' ? args.purpose : (typeof args?.subject === 'string' ? args.subject : '')
      const elapsed = Math.max(0, Math.round((now - startedAt.current) / 1000))
      const cwd = props.cwd ?? ''
      const loadImage = props.loadImage
      const [lightbox, setLightbox] = useState(null)

      if (running) {
        return h('div', { style: CARD.wrap },
        h(StyleTag),
        h('div', { style: CARD.head },
        h('span', {
          'aria-hidden': true,
          style: {
            display: 'inline-block', width: 14, height: 14, borderRadius: '50%',
            border: `2px solid ${COLOR.brand}`, borderTopColor: 'transparent',
            animation: 'dsh-img-spin 0.9s linear infinite',
          },
        }),
        h('span', { style: CARD.title }, '生成图片'),
        aspect ? h('span', { style: CARD.chip }, aspect) : null,
        count ? h('span', { style: CARD.chip }, count) : null,
        h('span', { style: { ...CARD.sub, marginLeft: 'auto' } }, `生成中 · 已用 ${elapsed}s`),
        ),
        h('div', { style: { ...CARD.body, display: 'flex', gap: 10, alignItems: 'center' } },
        h('div', { style: { width: 96, height: 72, borderRadius: 8, background: COLOR.layer2, animation: 'dsh-img-pulse 1.6s ease-in-out infinite' } }),
        h('div', { style: { minWidth: 0 } },
        h('div', { style: { fontSize: 12, color: COLOR.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 380 } }, purpose || '正在构图与配色…'),
        h('div', { style: { ...CARD.sub, marginTop: 4 } }, '排队或生成中；图片出来后会换成图廊。'),
        ),
        ),
        )
      }

      const hasError = /失败|错误|IMAGE_|没有配置|401|429|HTTP|Input Prompt/.test(text) && images.length === 0
      return h(React.Fragment, null,
      h('div', { style: CARD.wrap },
      h(StyleTag),
      h('div', { style: CARD.head },
      h('span', { style: { color: hasError ? COLOR.error : COLOR.ok, fontSize: 13, fontWeight: 600 } }, hasError ? '✕' : '✓'),
      h('span', { style: CARD.title }, hasError ? '生成失败' : `已生成 ${images.length || ''} 张图片`),
      aspect ? h('span', { style: CARD.chip }, aspect) : null,
      ),
      h('div', { style: CARD.body },
      images.length
        ? h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
          images.map((img, idx) => h('figure', { key: img.path, style: { margin: 0, width: 148 } },
          h(ImagePreview, { image: img, attachmentRef: refs[idx], loadImage, cwd, onOpen: (u) => setLightbox({ url: u, img }) }),
          h('figcaption', { style: { ...CARD.path, marginTop: 4, wordBreak: 'break-all', fontSize: 11 } }, img.path.split('/').pop()),
          )))
        : h('div', { style: { fontSize: 12, color: hasError ? COLOR.error : COLOR.sub, whiteSpace: 'pre-wrap', lineHeight: 1.6 } }, text || '（没有内容）'),
      ),
      ),
      lightbox ? h('div', {
        onClick: () => setLightbox(null),
        style: { position: 'fixed', inset: 0, zIndex: 9999, background: 'rgba(0,0,0,0.72)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, cursor: 'zoom-out' },
      }, h('img', { src: lightbox.url, alt: lightbox.img.purpose || lightbox.img.path, style: { maxWidth: '92vw', maxHeight: '92vh', borderRadius: 10, boxShadow: '0 24px 64px rgba(0,0,0,0.5)' } })) : null,
      )
    }

    // ---------- 设置页 ----------
    const FIELD = {
      display: 'block', width: '100%', boxSizing: 'border-box',
      padding: '9px 11px', borderRadius: 8, border: `1px solid ${COLOR.line}`,
      background: COLOR.layer, color: COLOR.text, fontSize: 13, outline: 'none',
    }
    const LABEL = { display: 'block', fontSize: 12, color: COLOR.sub, margin: '14px 0 6px' }

    function ProtocolChips ({ value, onChange }) {
      return h('div', { role: 'radiogroup', 'aria-label': '兼容协议', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        PROTOCOLS.map(p => {
          const active = (value ?? 'openai') === p.id
          return h('button', {
            key: p.id,
            type: 'button',
            role: 'radio',
            'aria-checked': active,
            onClick: () => onChange(p.id),
            style: {
              padding: '7px 14px', borderRadius: 999, fontSize: 13, cursor: 'pointer',
              border: `1px solid ${active ? COLOR.brand : COLOR.line}`,
              background: active ? 'color-mix(in srgb, ' + COLOR.brand + ' 10%, transparent)' : COLOR.layer,
              color: active ? COLOR.brand : COLOR.text,
              fontWeight: active ? 600 : 400,
            },
          }, p.label)
        }),
      )
    }

    function SettingsPage () {
      const [state, setState] = useState({ loading: true, saving: false, cfg: null, error: '', probe: null })
      const [draft, setDraft] = useState(null)
      const [apiKey, setApiKey] = useState('')

      useEffect(() => {
        let alive = true
        fetch(`${API}/config`).then(async r => {
          const text = await r.text()
          let d
          try { d = JSON.parse(text) } catch {
            throw new Error(`接口没就绪（HTTP ${r.status}）：${text.slice(0, 80) || '空响应'}。多半是插件还没激活，重启 DSH 或刷新页面再试。`)
          }
          return d
        }).then(d => {
          if (!alive) return
          setState(s => ({ ...s, loading: false, cfg: d.config, error: '' }))
          setDraft({ ...d.config, apiKey: '' })
        }).catch(e => alive && setState(s => ({ ...s, loading: false, error: e.message })))
        return () => { alive = false }
      }, [])

      const set = (k, v) => setDraft(d => ({ ...d, [k]: v }))

      const save = useCallback(async () => {
        setState(s => ({ ...s, saving: true, error: '' }))
        try {
          const body = { ...draft }
          delete body.apiKeyPresent
          delete body.apiKeyHint
          if (apiKey.trim()) body.apiKey = apiKey.trim(); else delete body.apiKey
          const r = await fetch(`${API}/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
          const text = await r.text()
          let d
          try { d = JSON.parse(text) } catch { throw new Error(`保存失败：接口返回了非 JSON（HTTP ${r.status}）${text ? ' ' + text.slice(0, 60) : ''}`) }
          if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`)
          setState(s => ({ ...s, saving: false, cfg: d.config }))
          setDraft(x => ({ ...d.config, apiKey: '' }))
          setApiKey('')
        } catch (e) {
          setState(s => ({ ...s, saving: false, error: e.message }))
        }
      }, [draft, apiKey])

      const probe = useCallback(async () => {
        setState(s => ({ ...s, probe: { loading: true } }))
        try {
          const r = await fetch(`${API}/probe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: draft?.baseUrl, apiKey: apiKey.trim() || undefined }) })
          const text = await r.text()
          let d
          try { d = JSON.parse(text) } catch { d = { ok: false, error: `接口没就绪（HTTP ${r.status}）${text ? '：' + text.slice(0, 60) : ''}` } }
          setState(s => ({ ...s, probe: d }))
        } catch (e) {
          setState(s => ({ ...s, probe: { ok: false, error: e.message } }))
        }
      }, [draft, apiKey])

      if (state.loading) return h('div', { style: { padding: 16, color: COLOR.sub } }, '读取配置…')
      if (!draft) return h('div', { style: { padding: 16, color: COLOR.error } }, state.error || '配置不可用')

      const proto = draft.protocol ?? 'openai'
      const hint = PROTOCOLS.find(p => p.id === proto)?.hint ?? ''

      return h('div', { style: { padding: '4px 0 24px', color: COLOR.text } },
      h(StyleTag),

      h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 4 } }, '图像生成'),
      h('div', { style: { fontSize: 12, color: COLOR.sub, lineHeight: 1.7, marginBottom: 6 } },
        '接入任意生图模型：选一种兼容协议，填 Base URL 和 API Key 即可。混元生图（hunyuan-image）请选「Messages」。图片默认不会生成：在对话输入框「技能」右边点开「图片」按钮后，模型才会按意图识别出图。'),

      h('label', { style: LABEL }, '名称'),
      h('input', { style: FIELD, value: draft.name ?? '', placeholder: '比如：我的生图网关', onChange: e => set('name', e.target.value) }),

      h('label', { style: LABEL }, '兼容协议'),
      h(ProtocolChips, { value: proto, onChange: v => set('protocol', v) }),
      h('div', { style: { fontSize: 11, color: COLOR.sub, marginTop: 6, lineHeight: 1.6 } }, hint),

      h('label', { style: LABEL }, 'Base URL'),
      h('input', { style: FIELD, value: draft.baseUrl ?? '', placeholder: 'https://api.example.com/v1', onChange: e => set('baseUrl', e.target.value) }),

      h('label', { style: LABEL }, 'API Key'),
      h('input', {
        style: FIELD, type: 'password', value: apiKey,
        placeholder: state.cfg?.apiKeyPresent ? `已配置：${state.cfg.apiKeyHint}（留空表示不修改）` : '粘贴 API Key',
        onChange: e => setApiKey(e.target.value), autoComplete: 'off', spellCheck: false,
      }),

      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 18 } },
        h('button', {
          onClick: save, disabled: state.saving,
          style: { padding: '9px 18px', borderRadius: 8, border: 'none', background: COLOR.brand, color: '#fff', fontSize: 13, cursor: state.saving ? 'default' : 'pointer', opacity: state.saving ? 0.6 : 1 },
        }, state.saving ? '保存中…' : '保存'),
        h('button', {
          onClick: probe, disabled: state.probe?.loading,
          style: { padding: '9px 18px', borderRadius: 8, border: `1px solid ${COLOR.line}`, background: COLOR.layer, color: COLOR.text, fontSize: 13, cursor: 'pointer' },
        }, state.probe?.loading ? '测试中…' : '测试连接'),
        state.error ? h('span', { style: { fontSize: 12, color: COLOR.error } }, state.error) : null,
      ),
      state.probe && !state.probe.loading
        ? h('div', { style: { marginTop: 10, fontSize: 12, color: state.probe.ok ? COLOR.ok : COLOR.warn } },
          state.probe.ok
            ? `连接正常 · HTTP ${state.probe.status} · ${state.probe.ms}ms${state.probe.models?.length ? ` · 可用模型 ${state.probe.models.slice(0, 6).join(', ')}` : ''}`
            : `连接失败：${state.probe.error || '未知原因'}（测试只探测 /v1/models，不消耗生图额度）`)
        : null,

      h('details', { style: { marginTop: 18, borderTop: `1px solid ${COLOR.line}`, paddingTop: 12 } },
        h('summary', { style: { cursor: 'pointer', fontSize: 12, color: COLOR.sub } }, '高级'),
        h('label', { style: LABEL }, '模型名'),
        h('input', { style: FIELD, value: draft.model ?? '', placeholder: 'hy-image-v3.5-preview / gpt-image-1 / doubao-seedream-…', onChange: e => set('model', e.target.value) }),
        h('label', { style: LABEL }, '端点路径（留空按协议推导）'),
        h('input', { style: FIELD, value: draft.path ?? '', placeholder: '例如 /v1/wand/hunyuan-image/v35-generation', onChange: e => set('path', e.target.value) }),
        h('label', { style: LABEL }, '单张超时（毫秒）'),
        h('input', { style: FIELD, value: String(draft.timeoutMs ?? 300000), onChange: e => set('timeoutMs', Number(e.target.value) || 300000) }),
      ),

      h('div', { style: { marginTop: 16, fontSize: 11, color: COLOR.sub, lineHeight: 1.7 } },
        'API Key 只保存在本机配置里，不会进入对话模型的上下文。配置文件：',
        h('code', { style: { fontFamily: 'ui-monospace, monospace' } }, state.cfg?.configFile ?? '')),
      )
    }

    // ---------- 注册 ----------
    return {
      inject: ['slots'],
      apply (ctx) {
        appCtx = ctx

        // 输入框：技能按钮右边加「图片」开关（同插槽，order 120 > 技能 100）
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'image-switch', order: 120,
        }, ImageSwitchButton))

        // 工具卡片：生成中 / 图廊（带附件 ref 与 loadImage 走官方预览）
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview', key: 'dsh-image-engine',
        }, ImageToolCard))

        // 设置页：排在 Git it for free（order 35）之后
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'image-engine', order: 40, label: '图像生成',
        }, SettingsPage))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: 'image-engine',
        }, ImageIcon))
      },
    }
  },
})
