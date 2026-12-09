// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Icon,
  Lightbox,
  SchemaForm,
  SelectInput,
  usePluginConfig,
  usePluginContext,
} from '@luckylillia/plugin-sdk/webui'

const stack = { display: 'grid', gap: 16, minWidth: 0 }
const stackSm = { display: 'grid', gap: 8, minWidth: 0 }
const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const rowBetween = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }
const mutedText = { fontSize: 12, lineHeight: 1.6 }
const errorText = { color: 'rgb(239 68 68)', fontSize: 12, overflowWrap: 'anywhere' }
const inputStyle = {
  width: '100%',
  padding: '8px 12px',
  borderRadius: 10,
  border: '1px solid var(--border-color, rgba(148,163,184,0.3))',
  background: 'transparent',
  color: 'inherit',
  fontSize: 13,
  outline: 'none',
}

const msgOf = (err) => (err instanceof Error ? err.message : String(err))

// ── Shared AI dropdown helper (for other plugins using .role('ai') / .role('ai-model')) ──
let cachedAis = { at: 0, promise: undefined }
function fetchAis(ctx, fresh = false) {
  if (fresh || !cachedAis.promise || Date.now() - cachedAis.at > 5000) {
    const req = ctx.api('/api/aiprovider/ais')
    cachedAis = { at: Date.now(), promise: req }
    req.catch(() => {
      if (cachedAis.promise === req) cachedAis = { at: 0, promise: undefined }
    })
  }
  return cachedAis.promise
}

function useAis() {
  const ctx = usePluginContext()
  const [state, setState] = useState(null)
  const load = useCallback(
    (fresh = false) => {
      fetchAis(ctx, fresh).then(setState, (err) => setState({ failed: msgOf(err) }))
    },
    [ctx],
  )
  useEffect(() => {
    load(false)
  }, [load])
  return [state, () => load(true)]
}

function AiField({ value, onChange, error }) {
  const [state] = useAis()
  const ais = state?.ais ?? []
  const options = [{ value: '', label: '跟随默认服务' }, ...ais.map((ai) => ({ value: ai.name, label: ai.name }))]
  return h(
    'div',
    { style: stackSm },
    h(SelectInput, { value: value ?? '', options, onChange, disabled: !state }),
    error && h('span', { style: errorText }, error),
  )
}

function AiModelField({ value, onChange, error }) {
  const [state] = useAis()
  const selection = typeof value === 'string' ? { ai: value, model: '' } : value ?? { ai: '', model: '' }
  const ais = state?.ais ?? []
  const activeName = selection.ai || state?.default || ais[0]?.name || ''
  const provider = ais.find((a) => a.name === activeName)
  const models = Array.isArray(provider?.models) ? provider.models : []
  const aiOptions = [{ value: '', label: '跟随默认服务' }, ...ais.map((a) => ({ value: a.name, label: a.name }))]
  const modelOptions = [{ value: '', label: '使用默认模型' }, ...models.map((m) => ({ value: m, label: m }))]
  return h(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 } },
    h(SelectInput, {
      value: selection.ai ?? '',
      options: aiOptions,
      onChange: (ai) => onChange({ ...selection, ai }),
      disabled: !state,
    }),
    h(SelectInput, {
      value: selection.model ?? '',
      options: modelOptions,
      onChange: (model) => onChange({ ...selection, model }),
      disabled: !state,
    }),
    error && h('span', { style: errorText }, error),
  )
}

// ── Visual Primitives ────────────────────────────────────────────────────────

function PillBadge({ label, tone = 'neutral' }) {
  const tones = {
    green: { bg: 'rgba(16,185,129,0.14)', fg: 'rgb(16,185,129)' },
    amber: { bg: 'rgba(245,158,11,0.16)', fg: 'rgb(217,119,6)' },
    purple: { bg: 'rgba(139,92,246,0.15)', fg: 'rgb(139,92,246)' },
    blue: { bg: 'rgba(59,130,246,0.15)', fg: 'rgb(59,130,246)' },
    red: { bg: 'rgba(239,68,68,0.15)', fg: 'rgb(239,68,68)' },
    neutral: { bg: 'rgba(148,163,184,0.14)', fg: 'inherit' },
  }
  const c = tones[tone] ?? tones.neutral
  return h(
    'span',
    {
      className: 'rounded-full text-xs font-medium',
      style: {
        padding: '2px 10px',
        background: c.bg,
        color: c.fg,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        whiteSpace: 'nowrap',
      },
    },
    label,
  )
}

function KpiCard({ icon, label, value, sub }) {
  return h(
    'div',
    {
      className: 'rounded-xl bg-theme-item border border-theme-divider',
      style: { padding: 14, display: 'grid', gap: 6, minWidth: 0 },
    },
    h(
      'div',
      { style: { ...row, justifyContent: 'space-between' } },
      h('span', { className: 'text-xs text-theme-muted' }, label),
      h(Icon, { name: icon, size: 15, className: 'text-theme-secondary' }),
    ),
    h('div', { className: 'text-lg font-semibold text-theme', style: { overflowWrap: 'anywhere' } }, value),
    sub && h('div', { className: 'text-xs text-theme-muted' }, sub),
  )
}

function ToggleCard({ icon, title, desc, checked, onToggle }) {
  return h(
    'button',
    {
      type: 'button',
      onClick: () => onToggle(!checked),
      className: 'rounded-xl border border-theme-divider text-left',
      style: {
        padding: '12px 14px',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        cursor: 'pointer',
        background: checked ? 'rgba(16,185,129,0.09)' : 'transparent',
        borderColor: checked ? 'rgba(16,185,129,0.45)' : undefined,
        transition: 'all 0.15s ease',
      },
    },
    h(
      'div',
      {
        className: 'rounded-lg',
        style: {
          width: 32,
          height: 32,
          display: 'grid',
          placeItems: 'center',
          flexShrink: 0,
          background: checked ? 'rgba(16,185,129,0.18)' : 'rgba(148,163,184,0.14)',
          color: checked ? 'rgb(16,185,129)' : 'inherit',
        },
      },
      h(Icon, { name: icon, size: 16 }),
    ),
    h(
      'div',
      { style: { flex: 1, minWidth: 0 } },
      h(
        'div',
        { style: rowBetween },
        h('span', { className: 'text-sm font-medium text-theme' }, title),
        h(PillBadge, { label: checked ? '已开启' : '已关闭', tone: checked ? 'green' : 'neutral' }),
      ),
      h('div', { className: 'text-xs text-theme-muted', style: { marginTop: 4, lineHeight: 1.5 } }, desc),
    ),
  )
}

function TabBar({ tabs, active, onSelect }) {
  return h(
    'div',
    {
      className: 'rounded-xl bg-theme-item border border-theme-divider',
      style: { padding: 4, display: 'flex', gap: 4, flexWrap: 'wrap' },
    },
    ...tabs.map((tab) => {
      const isActive = tab.id === active
      return h(
        'button',
        {
          key: tab.id,
          type: 'button',
          onClick: () => onSelect(tab.id),
          className: isActive ? 'btn-primary text-sm' : 'btn-glass text-sm',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '7px 14px',
            borderRadius: 10,
            border: isActive ? undefined : 'none',
            boxShadow: isActive ? undefined : 'none',
          },
        },
        h(Icon, { name: tab.icon, size: 15 }),
        tab.label,
      )
    }),
  )
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsText(file, 'utf-8')
  })
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

// ── Tab 1: AGY Service & Capabilities Overview ───────────────────────────────

function OverviewTab({ draft, patchDraft, schema, errors, status, reloadStatus }) {
  const ctx = usePluginContext()
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const [discovering, setDiscovering] = useState(false)
  const [discovered, setDiscovered] = useState([])
  const [showAdvanced, setShowAdvanced] = useState(false)

  const agy = draft?.agy ?? {}
  const chat = draft?.chat ?? {}
  const stats = status?.stats ?? { calls: 0, failures: 0 }
  const successRate =
    stats.calls > 0 ? `${Math.round(((stats.calls - stats.failures) / stats.calls) * 100)}%` : '—'

  const runHealthTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const res = await ctx.api('/api/luckygemini/test', {
        method: 'POST',
        body: { model: agy.defaultModel || undefined },
      })
      setTestResult(res)
      ctx.toast(res.ok ? `连接正常 (${res.latency}ms)` : `测活失败：${res.error}`, res.ok ? 'success' : 'error')
      reloadStatus()
    } catch (err) {
      ctx.toast(`测活请求失败：${msgOf(err)}`, 'error')
    } finally {
      setTesting(false)
    }
  }

  const discoverModels = async () => {
    setDiscovering(true)
    try {
      const res = await ctx.api('/api/luckygemini/models', { method: 'POST' })
      const models = Array.isArray(res?.models) ? res.models : []
      setDiscovered(models)
      if (models.length > 0) {
        patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, models: [...new Set([...models, ...(cur.agy.models ?? [])])] } }))
      }
      ctx.toast(`已从原生 agy-cli 获取 ${models.length} 个模型`, 'success')
    } catch (err) {
      ctx.toast(`拉取模型失败：${msgOf(err)}`, 'error')
    } finally {
      setDiscovering(false)
    }
  }

  const modelChoices = useMemo(
    () => [...new Set([...(discovered ?? []), ...(status?.service?.models ?? []), ...(agy.models ?? [])])].filter(Boolean),
    [discovered, status, agy.models],
  )

  return h(
    'div',
    { style: stack },
    // KPI Grid
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 } },
      h(KpiCard, {
        icon: 'cpu',
        label: '当前默认模型',
        value: agy.defaultModel || 'agy 默认',
        sub: `服务名：${agy.serviceName || 'agy-cli'}`,
      }),
      h(KpiCard, {
        icon: 'activity',
        label: '累计调用 / 成功率',
        value: `${stats.calls} 次`,
        sub: `成功率 ${successRate}${stats.latency ? ` · 最近 ${stats.latency}ms` : ''}`,
      }),
      h(KpiCard, {
        icon: 'book-open',
        label: '已挂载世界书',
        value: `${status?.lorebooks?.length ?? 0} 本`,
        sub: `活跃群聊记忆：${status?.groups?.length ?? 0} 个群`,
      }),
      h(KpiCard, {
        icon: 'smile',
        label: '表情包库存',
        value: `${status?.stickersCount ?? 0} 张`,
        sub: chat.allowModelStickers ? '允许模型主动发送' : '仅手动查看',
      }),
    ),

    // Quick Connection & Model Discovery Card
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: rowBetween },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '原生 AGY CLI 模型与连通性'),
          h('p', { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } }, '点选任意模型即可设为默认模型，点击顶部「保存配置」立即热生效。'),
        ),
        h(
          'div',
          { style: row },
          h(
            'button',
            { type: 'button', className: 'btn-glass text-sm', disabled: discovering, onClick: discoverModels },
            h(Icon, { name: 'refresh-cw', size: 14 }),
            discovering ? '获取中…' : '拉取 agy models',
          ),
          h(
            'button',
            { type: 'button', className: 'btn-primary text-sm', disabled: testing, onClick: runHealthTest },
            h(Icon, { name: 'zap', size: 14 }),
            testing ? '测试中…' : '一键测活',
          ),
        ),
      ),
      testResult &&
        h(
          'div',
          {
            className: 'rounded-lg bg-theme-item text-xs',
            style: {
              padding: '10px 12px',
              borderLeft: `3px solid ${testResult.ok ? 'rgb(16,185,129)' : 'rgb(239,68,68)'}`,
            },
          },
          testResult.ok
            ? `✅ 连通正常 · 模型 ${testResult.model} · 耗时 ${testResult.latency}ms · 返回：${testResult.text}`
            : `❌ 调用失败 (${testResult.latency}ms)：${testResult.error}`,
        ),
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, defaultModel: '' } })),
            className: !agy.defaultModel ? 'btn-primary text-xs' : 'btn-glass text-xs',
            style: { padding: '5px 10px', borderRadius: 999 },
          },
          '跟随 agy 默认',
        ),
        ...modelChoices.map((modelId) =>
          h(
            'button',
            {
              key: modelId,
              type: 'button',
              onClick: () => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, defaultModel: modelId } })),
              className: agy.defaultModel === modelId ? 'btn-primary text-xs' : 'btn-glass text-xs',
              style: { padding: '5px 10px', borderRadius: 999 },
            },
            modelId,
          ),
        ),
      ),
    ),

    // Quick Capability Toggle Matrix
    h(
      'section',
      { style: { display: 'grid', gap: 10 } },
      h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '原生能力与互动快捷开关'),
      h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 10 } },
        h(ToggleCard, {
          icon: 'globe',
          title: '原生联网搜索',
          desc: '允许模型按需调用 agy-cli 内置 search_web 检索最新资讯',
          checked: Boolean(agy.enableWebSearch),
          onToggle: (v) => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, enableWebSearch: v } })),
        }),
        h(ToggleCard, {
          icon: 'image',
          title: '原生多模态识图',
          desc: '自动暂存 QQ 图片/表情包/音视频并挂载给 agy-cli 直接理解',
          checked: Boolean(agy.enableMultimodal),
          onToggle: (v) => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, enableMultimodal: v } })),
        }),
        h(ToggleCard, {
          icon: 'messages-square',
          title: '合并转发聊天记录读取',
          desc: '递归展开群聊合并转发卡片（含嵌套转发与附图）',
          checked: Boolean(chat.readForwardMessages),
          onToggle: (v) => patchDraft((cur) => ({ ...cur, chat: { ...cur.chat, readForwardMessages: v } })),
        }),
        h(ToggleCard, {
          icon: 'hand',
          title: '戳一戳自然反馈',
          desc: '被群友或好友戳一戳时按人设回应，并可自然反戳回去',
          checked: Boolean(chat.respondToPoke),
          onToggle: (v) => patchDraft((cur) => ({ ...cur, chat: { ...cur.chat, respondToPoke: v } })),
        }),
        h(ToggleCard, {
          icon: 'heart',
          title: '双向贴表情互动',
          desc: '感知群友贴表情并在合适时让模型主动给消息贴表情',
          checked: Boolean(chat.respondToReaction && chat.allowModelReactions),
          onToggle: (v) =>
            patchDraft((cur) => ({
              ...cur,
              chat: { ...cur.chat, respondToReaction: v, allowModelReactions: v },
            })),
        }),
        h(ToggleCard, {
          icon: 'sticker',
          title: '主动表情包回复',
          desc: '允许模型在合适语境下从表情包库挑图回复群友',
          checked: Boolean(chat.allowModelStickers),
          onToggle: (v) => patchDraft((cur) => ({ ...cur, chat: { ...cur.chat, allowModelStickers: v } })),
        }),
        h(ToggleCard, {
          icon: 'shield',
          title: '危险工具隔离锁',
          desc: '群聊对话期间禁止 agy-cli 执行主机命令与写文件',
          checked: agy.denyDangerousTools !== false,
          onToggle: (v) => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, denyDangerousTools: v } })),
        }),
      ),
    ),

    // Collapsible full schema settings for agy & openaiBridge
    h(
      'div',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14 } },
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-sm',
          onClick: () => setShowAdvanced((v) => !v),
          style: { width: '100%', justifyContent: 'space-between', display: 'flex' },
        },
        h('span', null, '高级服务参数 & 本地 OpenAI 桥接设置'),
        h(Icon, { name: showAdvanced ? 'chevron-up' : 'chevron-down', size: 16 }),
      ),
      showAdvanced &&
        h(
          'div',
          { style: { marginTop: 14 } },
          h(SchemaForm, {
            schema,
            value: draft,
            onChange: (next) => patchDraft(() => next),
            errors,
            fields: ['agy', 'openaiBridge'],
          }),
        ),
    ),
  )
}

// ── Tab 2: Persona & Language Style ──────────────────────────────────────────

function PersonaTab({ draft, patchDraft, schema, errors }) {
  const ctx = usePluginContext()
  const [presets, setPresets] = useState({ personas: [], styles: [] })
  const [importing, setImporting] = useState(false)
  const fileRef = useRef(null)

  const loadPresets = useCallback(() => {
    ctx.api('/api/luckygemini/presets').then(setPresets, () => {})
  }, [ctx])

  useEffect(() => {
    loadPresets()
  }, [loadPresets])

  const handleImportFile = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    setImporting(true)
    try {
      const content = await readFileAsText(file)
      const res = await ctx.api('/api/luckygemini/presets/import', {
        method: 'POST',
        body: { filename: file.name.replace(/\.json$/i, ''), content },
      })
      ctx.toast(`已导入人设预设「${res.label}」(ID: ${res.id})`, 'success')
      loadPresets()
    } catch (err) {
      ctx.toast(msgOf(err), 'error')
    } finally {
      setImporting(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const activePersonaPreset = draft?.persona?.preset ?? 'custom'
  const activeStylePreset = draft?.style?.preset ?? 'custom'

  return h(
    'div',
    { style: stack },
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: rowBetween },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '快速切换人设与语言风格预设'),
          h('p', { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } }, '支持直接导入 LuckyGemini JSON 预设或 SillyTavern Character Card V2 角色卡 JSON。'),
        ),
        h(
          'div',
          { style: row },
          h('input', {
            ref: fileRef,
            type: 'file',
            accept: '.json,application/json',
            style: { display: 'none' },
            onChange: handleImportFile,
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-sm',
              disabled: importing,
              onClick: () => fileRef.current?.click(),
            },
            h(Icon, { name: 'upload', size: 14 }),
            importing ? '导入中…' : '导入角色卡 JSON',
          ),
        ),
      ),
      h(
        'div',
        { style: stackSm },
        h('span', { className: 'text-xs text-theme-muted' }, '人设预设：'),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          h(
            'button',
            {
              type: 'button',
              className: activePersonaPreset === 'custom' ? 'btn-primary text-xs' : 'btn-glass text-xs',
              style: { padding: '5px 12px', borderRadius: 999 },
              onClick: () => patchDraft((cur) => ({ ...cur, persona: { ...cur.persona, preset: 'custom' } })),
            },
            '自定义下方表单',
          ),
          ...presets.personas.map((p) =>
            h(
              'button',
              {
                key: p.id,
                type: 'button',
                className: activePersonaPreset === p.id ? 'btn-primary text-xs' : 'btn-glass text-xs',
                style: { padding: '5px 12px', borderRadius: 999 },
                onClick: () => patchDraft((cur) => ({ ...cur, persona: { ...cur.persona, preset: p.id } })),
              },
              `${p.label}${p.source === 'file' ? ' (文件)' : ''}`,
            ),
          ),
        ),
      ),
      h(
        'div',
        { style: stackSm },
        h('span', { className: 'text-xs text-theme-muted' }, '语言风格预设：'),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          h(
            'button',
            {
              type: 'button',
              className: activeStylePreset === 'custom' ? 'btn-primary text-xs' : 'btn-glass text-xs',
              style: { padding: '5px 12px', borderRadius: 999 },
              onClick: () => patchDraft((cur) => ({ ...cur, style: { ...cur.style, preset: 'custom' } })),
            },
            '自定义风格',
          ),
          ...presets.styles.map((s) =>
            h(
              'button',
              {
                key: s.id,
                type: 'button',
                className: activeStylePreset === s.id ? 'btn-primary text-xs' : 'btn-glass text-xs',
                style: { padding: '5px 12px', borderRadius: 999 },
                onClick: () => patchDraft((cur) => ({ ...cur, style: { ...cur.style, preset: s.id } })),
              },
              s.name,
            ),
          ),
        ),
      ),
    ),
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16 } },
      h(SchemaForm, {
        schema,
        value: draft,
        onChange: (next) => patchDraft(() => next),
        errors,
        fields: ['persona', 'style'],
      }),
    ),
  )
}

// ── Tab 3: SillyTavern Lorebook Manager & Trigger Simulator ──────────────────

function LorebookTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  const [books, setBooks] = useState([])
  const [testInput, setTestInput] = useState('')
  const [testOut, setTestOut] = useState(null)
  const [testing, setTesting] = useState(false)
  const [showSchema, setShowSchema] = useState(false)
  const fileRef = useRef(null)

  const loadBooks = useCallback(() => {
    ctx.api('/api/luckygemini/lorebooks').then((res) => setBooks(res?.books ?? []), () => {})
  }, [ctx])

  useEffect(() => {
    loadBooks()
  }, [loadBooks])

  const reloadBooks = async () => {
    try {
      const res = await ctx.api('/api/luckygemini/lorebooks/reload', { method: 'POST' })
      setBooks(res?.books ?? [])
      reloadStatus()
      ctx.toast(`热重载完成：${res.lorebooks} 本世界书`, 'success')
    } catch (err) {
      ctx.toast(msgOf(err), 'error')
    }
  }

  const handleImport = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      const content = await readFileAsText(file)
      const res = await ctx.api('/api/luckygemini/lorebooks/import', {
        method: 'POST',
        body: { filename: file.name.replace(/\.json$/i, ''), content },
      })
      setBooks(res?.books ?? [])
      reloadStatus()
      ctx.toast(`已挂载世界书「${res.name}」(${res.entries} 条词条)`, 'success')
    } catch (err) {
      ctx.toast(msgOf(err), 'error')
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const runSimulator = async () => {
    if (!testInput.trim()) return
    setTesting(true)
    try {
      const res = await ctx.api('/api/luckygemini/lorebooks/test', {
        method: 'POST',
        body: { text: testInput },
      })
      setTestOut(res)
    } catch (err) {
      ctx.toast(msgOf(err), 'error')
    } finally {
      setTesting(false)
    }
  }

  return h(
    'div',
    { style: stack },
    // Mounted books list
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: rowBetween },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, `已挂载的世界书 (${books.length})`),
          h('p', { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } }, '完全兼容 SillyTavern V2/V3 导出的 World Info JSON（含递归、正则、选择性逻辑与深度注入）。'),
        ),
        h(
          'div',
          { style: row },
          h('input', {
            ref: fileRef,
            type: 'file',
            accept: '.json,application/json',
            style: { display: 'none' },
            onChange: handleImport,
          }),
          h(
            'button',
            { type: 'button', className: 'btn-glass text-sm', onClick: () => fileRef.current?.click() },
            h(Icon, { name: 'upload', size: 14 }),
            '导入 SillyTavern JSON',
          ),
          h(
            'button',
            { type: 'button', className: 'btn-glass text-sm', onClick: reloadBooks },
            h(Icon, { name: 'refresh-cw', size: 14 }),
            '热重载',
          ),
        ),
      ),
      books.length === 0
        ? h('div', { className: 'rounded-xl bg-theme-item text-theme-muted text-sm', style: { padding: 20, textAlign: 'center' } }, '暂未加载世界书，点击右上角「导入 SillyTavern JSON」或在下方配置内联词条。')
        : h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 } },
            ...books.map((b) =>
              h(
                'div',
                { key: b.id, className: 'rounded-xl bg-theme-item border border-theme-divider', style: { padding: 12, display: 'grid', gap: 6 } },
                h(
                  'div',
                  { style: rowBetween },
                  h('span', { className: 'font-medium text-sm text-theme' }, b.name),
                  h(PillBadge, { label: `${b.entries} 词条`, tone: 'blue' }),
                ),
                h('div', { className: 'text-xs text-theme-muted' }, `ID: ${b.id} · ${b.mountedGlobally ? '全局挂载' : '按群挂载'}`),
              ),
            ),
          ),
    ),

    // Interactive Trigger Tester
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '世界书实时触发模拟器'),
      h(
        'div',
        { style: { display: 'flex', gap: 8 } },
        h('input', {
          type: 'text',
          value: testInput,
          onChange: (e) => setTestInput(e.target.value),
          onKeyDown: (e) => e.key === 'Enter' && runSimulator(),
          placeholder: '输入一段模拟群聊消息（如：店长来一杯月影冷萃），按回车测试触发…',
          style: inputStyle,
        }),
        h(
          'button',
          { type: 'button', className: 'btn-primary text-sm', disabled: testing, onClick: runSimulator, style: { flexShrink: 0 } },
          testing ? '扫描中…' : '测试触发',
        ),
      ),
      testOut &&
        h(
          'div',
          { style: stackSm },
          h(
            'div',
            { className: 'text-xs text-theme-muted' },
            `共激活 ${testOut.activated.length} 条词条 · 估算 ${testOut.totalTokens} tokens${testOut.budgetTruncated ? ` · 预算截断 ${testOut.budgetTruncated} 条` : ''}`,
          ),
          ...testOut.activated.map((item) =>
            h(
              'div',
              {
                key: `${item.bookId}:${item.uid}`,
                className: 'rounded-lg bg-theme-item border border-theme-divider',
                style: { padding: 10, display: 'grid', gap: 6 },
              },
              h(
                'div',
                { style: rowBetween },
                h('span', { className: 'text-sm font-medium text-theme' }, item.comment),
                h(
                  'div',
                  { style: row },
                  h(PillBadge, {
                    label: item.matchedBy === 'recursion' ? `递归 L${item.recursionDepth}` : item.matchedBy,
                    tone: item.matchedBy === 'recursion' ? 'purple' : item.matchedBy === 'constant' ? 'blue' : 'green',
                  }),
                  h(PillBadge, { label: `${item.position} · #${item.order}`, tone: 'neutral' }),
                ),
              ),
              h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, item.content),
            ),
          ),
        ),
    ),

    // Collapsible Lorebook Schema Form
    h(
      'div',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14 } },
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-sm',
          onClick: () => setShowSchema((v) => !v),
          style: { width: '100%', justifyContent: 'space-between', display: 'flex' },
        },
        h('span', null, '扫描深度 / 预算与 WebUI 内联世界书编辑'),
        h(Icon, { name: showSchema ? 'chevron-up' : 'chevron-down', size: 16 }),
      ),
      showSchema &&
        h(
          'div',
          { style: { marginTop: 14 } },
          h(SchemaForm, {
            schema,
            value: draft,
            onChange: (next) => patchDraft(() => next),
            errors,
            fields: ['lorebook'],
          }),
        ),
    ),
  )
}

// ── Tab 4: Dynamic Memory Workbench ──────────────────────────────────────────

function MemoryTab({ draft, patchDraft, schema, errors }) {
  const ctx = usePluginContext()
  const [groups, setGroups] = useState([])
  const [groupId, setGroupId] = useState('')
  const [data, setData] = useState(null)
  const [subTab, setSubTab] = useState('memories')
  const [filter, setFilter] = useState('')
  const [newSummary, setNewSummary] = useState('')
  const [newPinned, setNewPinned] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showSchema, setShowSchema] = useState(false)

  const loadGroups = useCallback(async () => {
    try {
      const res = await ctx.api('/api/luckygemini/groups')
      const list = res?.groups ?? []
      setGroups(list)
      setGroupId((prev) => prev || list[0] || '')
    } catch {
      // ignore
    }
  }, [ctx])

  const loadGroupData = useCallback(
    async (gid) => {
      if (!gid) {
        setData(null)
        return
      }
      try {
        const res = await ctx.api(`/api/luckygemini/memories?groupId=${encodeURIComponent(gid)}`)
        setData(res)
      } catch (err) {
        ctx.toast(msgOf(err), 'error')
      }
    },
    [ctx],
  )

  useEffect(() => {
    loadGroups()
  }, [loadGroups])

  useEffect(() => {
    if (groupId) loadGroupData(groupId)
  }, [groupId, loadGroupData])

  const doAction = async (path, body, okMsg) => {
    if (!groupId) return
    setBusy(true)
    try {
      await ctx.api(path, { method: 'POST', body: { groupId, ...body } })
      ctx.toast(okMsg, 'success')
      await loadGroupData(groupId)
    } catch (err) {
      ctx.toast(msgOf(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const addManual = async () => {
    if (!groupId || !newSummary.trim()) return
    await doAction(
      '/api/luckygemini/memories/add',
      { summary: newSummary.trim(), pinned: newPinned, importance: newPinned ? 10 : 8 },
      '已写入长期记忆',
    )
    setNewSummary('')
  }

  const stats = data?.stats
  const filteredMemories = useMemo(() => {
    const list = data?.memories ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (m) =>
        m.summary.toLowerCase().includes(q) ||
        (m.gist ?? '').toLowerCase().includes(q) ||
        (m.entities ?? []).some((e) => e.toLowerCase().includes(q)),
    )
  }, [data, filter])

  const clarityTone = (c) => (c === 'vivid' ? 'green' : c === 'hazy' ? 'amber' : 'purple')
  const clarityLabel = (c) => (c === 'vivid' ? '清晰' : c === 'hazy' ? '模糊' : '沉睡')

  return h(
    'div',
    { style: stack },
    // Group selector + actions
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: rowBetween },
        h(
          'div',
          { style: { ...row, flex: '1 1 240px' } },
          h(SelectInput, {
            value: groupId,
            options: groups.length
              ? groups.map((g) => ({ value: g, label: g }))
              : [{ value: '', label: '暂无已记录群聊' }],
            onChange: setGroupId,
          }),
          h(
            'button',
            { type: 'button', className: 'btn-glass text-xs', onClick: () => loadGroups().then(() => groupId && loadGroupData(groupId)) },
            h(Icon, { name: 'refresh-cw', size: 13 }),
            '刷新',
          ),
        ),
        h(
          'div',
          { style: row },
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: busy || !groupId,
              onClick: () => doAction('/api/luckygemini/memories/consolidate', {}, '记忆提炼已完成'),
            },
            h(Icon, { name: 'sparkles', size: 13 }),
            '立即提炼',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: busy || !groupId,
              onClick: () => doAction('/api/luckygemini/memories/sweep', {}, '遗忘曲线维护已完成'),
            },
            h(Icon, { name: 'wind', size: 13 }),
            '执行遗忘维护',
          ),
        ),
      ),

      stats &&
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
          h(PillBadge, { label: `短期缓冲 ${stats.workingMessages}`, tone: 'neutral' }),
          h(PillBadge, { label: `清晰 ${stats.vivid}`, tone: 'green' }),
          h(PillBadge, { label: `模糊 ${stats.hazy}`, tone: 'amber' }),
          h(PillBadge, { label: `沉睡 ${stats.dormant}`, tone: 'purple' }),
          h(PillBadge, { label: `📌 固定 ${stats.pinned}`, tone: 'blue' }),
          h(PillBadge, { label: `已遗忘归档 ${stats.archived}`, tone: 'neutral' }),
          h(PillBadge, { label: `群友档案 ${stats.profiles}`, tone: 'blue' }),
        ),

      // Quick manual memory input
      groupId &&
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('input', {
            type: 'text',
            value: newSummary,
            onChange: (e) => setNewSummary(e.target.value),
            onKeyDown: (e) => e.key === 'Enter' && addManual(),
            placeholder: '手动写入一条长期记忆…',
            style: { ...inputStyle, flex: '1 1 220px' },
          }),
          h(
            'label',
            { className: 'text-xs text-theme-secondary', style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: newPinned, onChange: (e) => setNewPinned(e.target.checked) }),
            '永久固定',
          ),
          h('button', { type: 'button', className: 'btn-primary text-xs', disabled: busy || !newSummary.trim(), onClick: addManual }, '写入记忆'),
        ),
    ),

    // Sub-tabs: Memories vs Member Profiles
    groupId &&
      h(
        'div',
        { style: stack },
        h(
          'div',
          { style: rowBetween },
          h(
            'div',
            { style: row },
            h(
              'button',
              { type: 'button', className: subTab === 'memories' ? 'btn-primary text-xs' : 'btn-glass text-xs', onClick: () => setSubTab('memories') },
              `长期记忆 (${data?.memories?.length ?? 0})`,
            ),
            h(
              'button',
              { type: 'button', className: subTab === 'profiles' ? 'btn-primary text-xs' : 'btn-glass text-xs', onClick: () => setSubTab('profiles') },
              `群友印象档案 (${data?.profiles?.length ?? 0})`,
            ),
          ),
          subTab === 'memories' &&
            h('input', {
              type: 'text',
              value: filter,
              onChange: (e) => setFilter(e.target.value),
              placeholder: '筛选关键词…',
              style: { ...inputStyle, width: 200 },
            }),
        ),

        subTab === 'memories'
          ? filteredMemories.length === 0
            ? h('div', { className: 'rounded-xl bg-theme-item text-theme-muted text-sm', style: { padding: 24, textAlign: 'center' } }, '当前没有符合条件的活跃记忆。')
            : h(
                'div',
                { style: { display: 'grid', gap: 10 } },
                ...filteredMemories.map((m) => {
                  const pct = Math.round((m.retrievability ?? 0) * 100)
                  const barColor = m.clarity === 'vivid' ? 'rgb(16,185,129)' : m.clarity === 'hazy' ? 'rgb(245,158,11)' : 'rgb(139,92,246)'
                  return h(
                    'div',
                    { key: m.id, className: 'rounded-xl border border-theme-divider', style: { padding: 14, display: 'grid', gap: 8 } },
                    h(
                      'div',
                      { style: rowBetween },
                      h(
                        'div',
                        { style: row },
                        m.pinned && h(PillBadge, { label: '📌 固定', tone: 'blue' }),
                        h(PillBadge, { label: `${clarityLabel(m.clarity)} ${pct}%`, tone: clarityTone(m.clarity) }),
                        h(PillBadge, { label: m.type, tone: 'neutral' }),
                        h('span', { className: 'text-xs text-theme-muted' }, `稳定度 ${m.stabilityHours}h · 召回 ${m.recallCount} 次 · 重要度 ${m.importance}/10`),
                      ),
                      h(
                        'div',
                        { style: row },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'btn-glass text-xs',
                            disabled: busy,
                            onClick: () => doAction('/api/luckygemini/memories/pin', { memoryId: m.id, pinned: !m.pinned }, m.pinned ? '已取消固定' : '已永久固定'),
                          },
                          m.pinned ? '取消固定' : '固定',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'btn-glass text-xs text-red-500',
                            disabled: busy,
                            onClick: () => doAction('/api/luckygemini/memories/forget', { memoryId: m.id }, '已手动遗忘并归档'),
                          },
                          '遗忘',
                        ),
                      ),
                    ),
                    h('div', { className: 'text-sm text-theme', style: { lineHeight: 1.55 } }, m.summary),
                    m.gist && h('div', { className: 'text-xs text-theme-muted' }, `模糊印象：${m.gist}`),
                    // Retrievability progress bar
                    h(
                      'div',
                      { style: { height: 5, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' } },
                      h('div', { style: { width: `${pct}%`, height: '100%', background: barColor, transition: 'width 0.3s ease' } }),
                    ),
                  )
                }),
              )
          : h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 10 } },
              ...(data?.profiles ?? []).map((p) =>
                h(
                  'div',
                  { key: p.userId, className: 'rounded-xl border border-theme-divider', style: { padding: 14, display: 'grid', gap: 8 } },
                  h(
                    'div',
                    { style: rowBetween },
                    h('span', { className: 'font-semibold text-sm text-theme' }, p.displayName),
                    h(PillBadge, { label: `熟悉度 ${Math.round(p.familiarity)}/100`, tone: 'blue' }),
                  ),
                  h('div', { className: 'text-xs text-theme-muted' }, `QQ: ${p.userId} · 互动 ${p.interactionCount} 次`),
                  p.traits?.length > 0 && h('div', { className: 'text-xs text-theme-secondary' }, `性格：${p.traits.join('、')}`),
                  p.interests?.length > 0 && h('div', { className: 'text-xs text-theme-secondary' }, `兴趣：${p.interests.join('、')}`),
                  p.notableFacts?.length > 0 && h('div', { className: 'text-xs text-theme-muted' }, `记录：${p.notableFacts.slice(-3).join('；')}`),
                ),
              ),
            ),
      ),

    // Collapsible Memory Curve Config
    h(
      'div',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14 } },
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-sm',
          onClick: () => setShowSchema((v) => !v),
          style: { width: '100%', justifyContent: 'space-between', display: 'flex' },
        },
        h('span', null, '遗忘曲线阈值、提炼模式与记忆容量参数'),
        h(Icon, { name: showSchema ? 'chevron-up' : 'chevron-down', size: 16 }),
      ),
      showSchema &&
        h(
          'div',
          { style: { marginTop: 14 } },
          h(SchemaForm, {
            schema,
            value: draft,
            onChange: (next) => patchDraft(() => next),
            errors,
            fields: ['memory'],
          }),
        ),
    ),
  )
}

// ── Tab 5: Sticker Library & Interactive Chat Settings ───────────────────────

function InteractionTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  const [stickers, setStickers] = useState([])
  const [uploadName, setUploadName] = useState('')
  const [uploadEmotion, setUploadEmotion] = useState('开心')
  const [uploadTags, setUploadTags] = useState('')
  const [uploading, setUploading] = useState(false)
  const [lightboxIdx, setLightboxIdx] = useState(-1)
  const [showSchema, setShowSchema] = useState(true)
  const fileRef = useRef(null)

  const loadStickers = useCallback(() => {
    ctx.api('/api/luckygemini/stickers').then((res) => setStickers(res?.stickers ?? []), () => {})
  }, [ctx])

  useEffect(() => {
    loadStickers()
  }, [loadStickers])

  const handleUpload = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    setUploading(true)
    try {
      const dataUrl = await readFileAsDataUrl(file)
      const res = await ctx.api('/api/luckygemini/stickers/upload', {
        method: 'POST',
        body: {
          dataUrl,
          name: uploadName.trim() || file.name.replace(/\.[^.]+$/, ''),
          emotion: uploadEmotion.trim() || '通用',
          tags: uploadTags,
        },
      })
      ctx.toast(res.deduplicated ? '表情包已存在，已自动合并标签' : `已上传表情包「${res.entry.name}」`, 'success')
      setUploadName('')
      setUploadTags('')
      loadStickers()
      reloadStatus()
    } catch (err) {
      ctx.toast(msgOf(err), 'error')
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const removeSticker = async (id) => {
    try {
      await ctx.api(`/api/luckygemini/stickers/${encodeURIComponent(id)}`, { method: 'DELETE' })
      ctx.toast('已删除表情包', 'success')
      loadStickers()
      reloadStatus()
    } catch (err) {
      ctx.toast(msgOf(err), 'error')
    }
  }

  const lightboxImages = useMemo(
    () =>
      stickers.map((s) => ({
        url: ctx.authUrl(`/api/luckygemini/stickers/file/${encodeURIComponent(s.id)}`),
        caption: `${s.name} [${s.emotion}] · ${s.tags.join(' / ')}`,
      })),
    [stickers, ctx],
  )

  return h(
    'div',
    { style: stack },
    // Sticker Library Card
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: rowBetween },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, `表情包库 (${stickers.length})`),
          h('p', { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } }, '模型会在觉得合适时按情绪与标签自动挑选表情包回复群友，也可在下方开启自动收录群友表情包。'),
        ),
      ),
      // Upload bar
      h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, alignItems: 'center' } },
        h('input', {
          type: 'text',
          value: uploadName,
          onChange: (e) => setUploadName(e.target.value),
          placeholder: '表情包名称（可选）',
          style: inputStyle,
        }),
        h('input', {
          type: 'text',
          value: uploadEmotion,
          onChange: (e) => setUploadEmotion(e.target.value),
          placeholder: '情绪（如 开心/震惊/无语）',
          style: inputStyle,
        }),
        h('input', {
          type: 'text',
          value: uploadTags,
          onChange: (e) => setUploadTags(e.target.value),
          placeholder: '标签（逗号分隔，如 猫猫,摸鱼）',
          style: inputStyle,
        }),
        h('input', {
          ref: fileRef,
          type: 'file',
          accept: 'image/png,image/jpeg,image/gif,image/webp',
          style: { display: 'none' },
          onChange: handleUpload,
        }),
        h(
          'button',
          { type: 'button', className: 'btn-primary text-sm', disabled: uploading, onClick: () => fileRef.current?.click() },
          h(Icon, { name: 'upload', size: 14 }),
          uploading ? '上传中…' : '选择图片上传',
        ),
      ),
      stickers.length === 0
        ? h('div', { className: 'rounded-xl bg-theme-item text-theme-muted text-sm', style: { padding: 24, textAlign: 'center' } }, '表情包库还是空的，上传几张常用梗图或开启「自动收录群友表情包」试试吧！')
        : h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(135px, 1fr))', gap: 10 } },
            ...stickers.map((s, idx) =>
              h(
                'div',
                { key: s.id, className: 'rounded-xl bg-theme-item border border-theme-divider', style: { padding: 8, display: 'grid', gap: 6 } },
                h('img', {
                  src: ctx.authUrl(`/api/luckygemini/stickers/file/${encodeURIComponent(s.id)}`),
                  alt: s.name,
                  onClick: () => setLightboxIdx(idx),
                  style: {
                    width: '100%',
                    height: 96,
                    objectFit: 'contain',
                    borderRadius: 8,
                    cursor: 'zoom-in',
                    background: 'rgba(148,163,184,0.08)',
                  },
                }),
                h('div', { className: 'text-xs font-medium text-theme', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, s.name),
                h(
                  'div',
                  { style: rowBetween },
                  h(PillBadge, { label: s.emotion || '通用', tone: s.source === 'manual' ? 'blue' : 'neutral' }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass text-xs text-red-500',
                      style: { padding: '2px 6px' },
                      onClick: () => removeSticker(s.id),
                    },
                    '删',
                  ),
                ),
              ),
            ),
          ),
    ),

    // Chat trigger & interaction schema
    h(
      'div',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14 } },
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-sm',
          onClick: () => setShowSchema((v) => !v),
          style: { width: '100%', justifyContent: 'space-between', display: 'flex' },
        },
        h('span', null, '群聊触发规则、合并转发、戳一戳与贴表情详细设置'),
        h(Icon, { name: showSchema ? 'chevron-up' : 'chevron-down', size: 16 }),
      ),
      showSchema &&
        h(
          'div',
          { style: { marginTop: 14 } },
          h(SchemaForm, {
            schema,
            value: draft,
            onChange: (next) => patchDraft(() => next),
            errors,
            fields: ['chat'],
          }),
        ),
    ),

    lightboxIdx >= 0 &&
      h(Lightbox, {
        images: lightboxImages,
        index: lightboxIdx,
        onIndex: setLightboxIdx,
        onClose: () => setLightboxIdx(-1),
      }),
  )
}

// ── Main Sidebar Page: LuckyGemini Workbench ─────────────────────────────────

const WORKBENCH_TABS = [
  { id: 'overview', label: '服务与能力', icon: 'sparkles' },
  { id: 'persona', label: '人设与风格', icon: 'user-round' },
  { id: 'lorebook', label: '世界书', icon: 'book-open' },
  { id: 'memory', label: '动态记忆库', icon: 'brain' },
  { id: 'interaction', label: '互动与表情包', icon: 'smile' },
]

function LuckyGeminiWorkbench() {
  const ctx = usePluginContext()
  const config = usePluginConfig()
  const [tab, setTab] = useState('overview')
  const [draft, setDraft] = useState(null)
  const [status, setStatus] = useState(null)

  useEffect(() => {
    if (config.value) setDraft(config.value)
  }, [config.value])

  const reloadStatus = useCallback(() => {
    ctx.api('/api/luckygemini/status').then(setStatus, () => {})
  }, [ctx])

  useEffect(() => {
    reloadStatus()
  }, [reloadStatus])

  const patchDraft = useCallback((updater) => {
    setDraft((prev) => (prev ? updater(prev) : prev))
  }, [])

  const dirty = Boolean(draft && config.value && JSON.stringify(draft) !== JSON.stringify(config.value))

  const handleSave = async () => {
    if (!draft) return
    const ok = await config.save(draft, { message: 'LuckyGemini 配置已保存并热生效' })
    if (ok) {
      cachedAis = { at: 0, promise: undefined }
      reloadStatus()
    }
  }

  return h(
    'div',
    { className: 'card', style: { padding: 22, display: 'grid', gap: 18 } },
    // Hero Header
    h(
      'div',
      { style: rowBetween },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 } },
        h(
          'div',
          {
            className: 'gradient-primary-br text-white rounded-xl',
            style: { width: 46, height: 46, display: 'grid', placeItems: 'center', flexShrink: 0 },
          },
          h(Icon, { name: 'sparkles', size: 22 }),
        ),
        h(
          'div',
          { style: { minWidth: 0 } },
          h(
            'div',
            { style: row },
            h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0 } }, 'LuckyGemini 工作台'),
            dirty && h(PillBadge, { label: '有未保存修改', tone: 'amber' }),
          ),
          h(
            'p',
            { className: 'text-xs text-theme-secondary', style: { margin: '4px 0 0' } },
            '原生 agy-cli 多模态与联网服务源 · 人设风格 · SillyTavern 世界书 · 拟真动态遗忘群聊记忆',
          ),
        ),
      ),
      h(
        'div',
        { style: row },
        dirty &&
          h(
            'button',
            { type: 'button', className: 'btn-glass text-sm', onClick: () => setDraft(config.value) },
            '撤销修改',
          ),
        h(
          'button',
          { type: 'button', className: 'btn-primary text-sm', disabled: config.saving || !dirty, onClick: handleSave },
          config.saving ? '保存中…' : '保存配置',
        ),
      ),
    ),

    h(TabBar, { tabs: WORKBENCH_TABS, active: tab, onSelect: setTab }),

    config.error
      ? h('p', { style: errorText }, config.error)
      : !draft
        ? h('div', { className: 'text-theme-muted text-sm', style: { padding: 24, textAlign: 'center' } }, '正在载入配置…')
        : tab === 'overview'
          ? h(OverviewTab, { draft, patchDraft, schema: config.schema, errors: config.errors, status, reloadStatus })
          : tab === 'persona'
            ? h(PersonaTab, { draft, patchDraft, schema: config.schema, errors: config.errors })
            : tab === 'lorebook'
              ? h(LorebookTab, { draft, patchDraft, schema: config.schema, errors: config.errors, reloadStatus })
              : tab === 'memory'
                ? h(MemoryTab, { draft, patchDraft, schema: config.schema, errors: config.errors })
                : h(InteractionTab, { draft, patchDraft, schema: config.schema, errors: config.errors, reloadStatus }),
  )
}

// ── Custom Config Dialog (replaces giant ungrouped modal in Plugin Manager) ──

const MODAL_TABS = [
  { id: 'agy', label: 'AGY 与能力', icon: 'cpu', fields: ['agy'] },
  { id: 'chat', label: '群聊与互动', icon: 'messages-square', fields: ['chat'] },
  { id: 'persona', label: '人设与风格', icon: 'user-round', fields: ['persona', 'style'] },
  { id: 'lorebook', label: '世界书', icon: 'book-open', fields: ['lorebook'] },
  { id: 'memory', label: '动态记忆', icon: 'brain', fields: ['memory'] },
  { id: 'bridge', label: 'OpenAI 桥接', icon: 'plug', fields: ['openaiBridge'] },
]

function TabbedConfigEditor({ value, onChange, schema, errors }) {
  const ctx = usePluginContext()
  const [tab, setTab] = useState('agy')
  const active = MODAL_TABS.find((t) => t.id === tab) ?? MODAL_TABS[0]

  return h(
    'div',
    { style: stack },
    h(
      'div',
      { className: 'rounded-xl bg-theme-item border border-theme-divider', style: { padding: '10px 14px', ...rowBetween } },
      h('span', { className: 'text-xs text-theme-secondary' }, '想要可视化管理记忆库、测试世界书触发或上传表情包？'),
      h(
        'a',
        { href: ctx.pageHref('workbench'), className: 'btn-glass text-xs', style: { textDecoration: 'none' } },
        '打开 LuckyGemini 工作台 →',
      ),
    ),
    h(TabBar, { tabs: MODAL_TABS, active: tab, onSelect: setTab }),
    h(SchemaForm, { schema, value, onChange, errors, fields: active.fields }),
  )
}

// ── Dashboard Status Card ────────────────────────────────────────────────────

function DashboardOverviewCard() {
  const ctx = usePluginContext()
  const [status, setStatus] = useState(null)

  useEffect(() => {
    ctx.api('/api/luckygemini/status').then(setStatus, () => {})
  }, [ctx])

  if (!status) {
    return h('div', { className: 'text-xs text-theme-muted' }, '正在读取 LuckyGemini 状态…')
  }

  const caps = status.capabilities ?? {}
  return h(
    'div',
    { style: { display: 'grid', gap: 10 } },
    h(
      'div',
      { style: rowBetween },
      h('span', { className: 'text-sm font-medium text-theme' }, status.service?.model || 'agy 默认模型'),
      h(PillBadge, { label: `${status.stats?.calls ?? 0} 次调用`, tone: 'blue' }),
    ),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      caps.webSearch && h(PillBadge, { label: '联网搜索', tone: 'green' }),
      caps.multimodal && h(PillBadge, { label: '原生多模态', tone: 'green' }),
      caps.forwardMessages && h(PillBadge, { label: '合并转发', tone: 'purple' }),
      h(PillBadge, { label: `世界书 ${status.lorebooks?.length ?? 0}`, tone: 'neutral' }),
      h(PillBadge, { label: `表情包 ${status.stickersCount ?? 0}`, tone: 'neutral' }),
    ),
    h(
      'a',
      { href: ctx.pageHref('workbench'), className: 'btn-glass text-xs', style: { textAlign: 'center', textDecoration: 'none' } },
      '打开工作台管理记忆与表情包',
    ),
  )
}

export default function apply(ctx) {
  ctx.config(TabbedConfigEditor)
  ctx.page({
    id: 'workbench',
    title: 'LuckyGemini',
    icon: 'sparkles',
    component: LuckyGeminiWorkbench,
    settings: true,
    order: 45,
  })
  ctx.slot('dashboard.cards', {
    id: 'overview',
    title: 'LuckyGemini',
    icon: 'sparkles',
    size: 'normal',
    component: DashboardOverviewCard,
  })
  ctx.field('ai', AiField)
  ctx.field('ai-model', AiModelField)
}
