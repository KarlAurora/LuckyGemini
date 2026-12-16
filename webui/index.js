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

const GLOBAL_SCOPE_ID = '__global__'
const NEW_PROFILE_SENTINEL = '__new__'
const AI_LIST_CACHE_TTL_MS = 5000
const HEX_SCOPE_PATTERN = /^(?:group|direct|channel):[0-9A-F]{32}$/i

const WARMTH_THRESHOLDS = {
  close: 0.45,
  friendly: 0.1,
  distant: -0.3,
}

const COLORS = {
  green: 'rgb(16,185,129)',
  greenTint: 'rgba(16,185,129,0.14)',
  greenSoft: 'rgba(16,185,129,0.09)',
  greenBorder: 'rgba(16,185,129,0.45)',
  greenIconBg: 'rgba(16,185,129,0.18)',
  amber: 'rgb(245,158,11)',
  amberDark: 'rgb(217,119,6)',
  amberTint: 'rgba(245,158,11,0.16)',
  purple: 'rgb(139,92,246)',
  purpleTint: 'rgba(139,92,246,0.15)',
  blue: 'rgb(59,130,246)',
  blueTint: 'rgba(59,130,246,0.15)',
  red: 'rgb(239,68,68)',
  redTint: 'rgba(239,68,68,0.15)',
  neutralTint: 'rgba(148,163,184,0.14)',
  trackBg: 'rgba(148,163,184,0.2)',
  surfaceSubtle: 'rgba(148,163,184,0.08)',
  borderSubtle: 'var(--border-color, rgba(148,163,184,0.18))',
  borderInput: 'var(--border-color, rgba(148,163,184,0.3))',
}

const PILL_TONES = {
  green: { bg: COLORS.greenTint, fg: COLORS.green },
  amber: { bg: COLORS.amberTint, fg: COLORS.amberDark },
  purple: { bg: COLORS.purpleTint, fg: COLORS.purple },
  blue: { bg: COLORS.blueTint, fg: COLORS.blue },
  red: { bg: COLORS.redTint, fg: COLORS.red },
  neutral: { bg: COLORS.neutralTint, fg: 'inherit' },
}

const STACK_STYLE = { display: 'grid', gap: 16, minWidth: 0 }
const STACK_SM_STYLE = { display: 'grid', gap: 8, minWidth: 0 }
const ROW_STYLE = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const ROW_BETWEEN_STYLE = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  flexWrap: 'wrap',
}
const ERROR_TEXT_STYLE = { color: COLORS.red, fontSize: 12, overflowWrap: 'anywhere' }
const INPUT_STYLE = {
  width: '100%',
  padding: '8px 12px',
  borderRadius: 10,
  border: `1px solid ${COLORS.borderInput}`,
  background: 'transparent',
  color: 'inherit',
  fontSize: 13,
  outline: 'none',
}
const TEXTAREA_STYLE = {
  ...INPUT_STYLE,
  resize: 'vertical',
  minHeight: 68,
  lineHeight: 1.5,
  fontFamily: 'inherit',
}

const getErrorMessage = (err) => (err instanceof Error ? err.message : String(err))

function readFile(file, asDataUrl = false) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () =>
      reject(reader.error ?? new Error(asDataUrl ? '读取图片失败' : '读取文件失败'))
    if (asDataUrl) {
      reader.readAsDataURL(file)
    } else {
      reader.readAsText(file, 'utf-8')
    }
  })
}

// ── Shared AI dropdown helper (for other plugins using .role('ai') / .role('ai-model')) ──

let cachedAis = { at: 0, promise: undefined }
function fetchAis(ctx, isFresh = false) {
  if (isFresh || !cachedAis.promise || Date.now() - cachedAis.at > AI_LIST_CACHE_TTL_MS) {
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
  useEffect(() => {
    fetchAis(ctx, false).then(setState, () => setState({ ais: [] }))
  }, [ctx])
  return state
}

function AiField({ value, onChange, error }) {
  const state = useAis()
  const ais = state?.ais ?? []
  const options = [
    { value: '', label: '跟随默认服务' },
    ...ais.map((ai) => ({ value: ai.name, label: ai.name })),
  ]
  return h(
    'div',
    { style: STACK_SM_STYLE },
    h(SelectInput, { value: value ?? '', options, onChange, disabled: !state }),
    error && h('span', { style: ERROR_TEXT_STYLE }, error),
  )
}

function AiModelField({ value, onChange, error }) {
  const state = useAis()
  const selection =
    typeof value === 'string' ? { ai: value, model: '' } : value ?? { ai: '', model: '' }
  const ais = state?.ais ?? []
  const activeName = selection.ai || state?.default || ais[0]?.name || ''
  const provider = ais.find((entry) => entry.name === activeName)
  const models = Array.isArray(provider?.models) ? provider.models : []
  const aiOptions = [
    { value: '', label: '跟随默认服务' },
    ...ais.map((entry) => ({ value: entry.name, label: entry.name })),
  ]
  const modelOptions = [
    { value: '', label: '使用默认模型' },
    ...models.map((modelId) => ({ value: modelId, label: modelId })),
  ]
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
    error && h('span', { style: ERROR_TEXT_STYLE }, error),
  )
}

// ── Visual Primitives ────────────────────────────────────────────────────────

function PillBadge({ label, tone = 'neutral' }) {
  const palette = PILL_TONES[tone] ?? PILL_TONES.neutral
  return h(
    'span',
    {
      className: 'rounded-full text-xs font-medium',
      style: {
        padding: '2px 10px',
        background: palette.bg,
        color: palette.fg,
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
      { style: { ...ROW_STYLE, justifyContent: 'space-between' } },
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
        background: checked ? COLORS.greenSoft : 'transparent',
        borderColor: checked ? COLORS.greenBorder : undefined,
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
          background: checked ? COLORS.greenIconBg : COLORS.neutralTint,
          color: checked ? COLORS.green : 'inherit',
        },
      },
      h(Icon, { name: icon, size: 16 }),
    ),
    h(
      'div',
      { style: { flex: 1, minWidth: 0 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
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

function CollapsibleSchemaSection({
  title,
  defaultOpen = false,
  schema,
  value,
  onChange,
  errors,
  fields,
}) {
  const [isOpen, setIsOpen] = useState(defaultOpen)
  return h(
    'div',
    { className: 'rounded-xl border border-theme-divider', style: { padding: 14 } },
    h(
      'button',
      {
        type: 'button',
        className: 'btn-glass text-sm',
        onClick: () => setIsOpen((open) => !open),
        style: { width: '100%', justifyContent: 'space-between', display: 'flex' },
      },
      h('span', null, title),
      h(Icon, { name: isOpen ? 'chevron-up' : 'chevron-down', size: 16 }),
    ),
    isOpen &&
      h(
        'div',
        { style: { marginTop: 14 } },
        h(SchemaForm, { schema, value, onChange, errors, fields }),
      ),
  )
}

function ConfirmActionButton({
  actionKey,
  confirmKey,
  setConfirmKey,
  label,
  confirmLabel = '确认删除',
  icon,
  isBusy,
  isDanger = true,
  onConfirm,
}) {
  if (confirmKey === actionKey) {
    return h(
      'span',
      { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
      h(
        'button',
        {
          type: 'button',
          className: 'btn-primary text-xs',
          disabled: isBusy,
          style: { background: COLORS.red, borderColor: COLORS.red },
          onClick: onConfirm,
        },
        confirmLabel,
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-xs',
          disabled: isBusy,
          onClick: () => setConfirmKey(null),
        },
        '取消',
      ),
    )
  }

  return h(
    'button',
    {
      type: 'button',
      className: isDanger ? 'btn-glass text-xs text-red-500' : 'btn-glass text-xs',
      disabled: isBusy,
      onClick: () => setConfirmKey(actionKey),
    },
    icon && h(Icon, { name: icon, size: 13 }),
    label,
  )
}

function FormField({ label, children, asLabel = true }) {
  return h(
    asLabel ? 'label' : 'div',
    { style: STACK_SM_STYLE },
    h('span', { className: 'text-xs text-theme-muted' }, label),
    children,
  )
}

function PresetPillSelector({
  title,
  customLabel,
  activeId,
  items,
  getLabel,
  onSelectCustom,
  onSelectItem,
}) {
  return h(
    'div',
    { style: STACK_SM_STYLE },
    h('span', { className: 'text-xs text-theme-muted' }, title),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      h(
        'button',
        {
          type: 'button',
          className: activeId === 'custom' ? 'btn-primary text-xs' : 'btn-glass text-xs',
          style: { padding: '5px 12px', borderRadius: 999 },
          onClick: onSelectCustom,
        },
        customLabel,
      ),
      ...items.map((item) =>
        h(
          'button',
          {
            key: item.id,
            type: 'button',
            className: activeId === item.id ? 'btn-primary text-xs' : 'btn-glass text-xs',
            style: { padding: '5px 12px', borderRadius: 999 },
            onClick: () => onSelectItem(item),
          },
          getLabel(item),
        ),
      ),
    ),
  )
}

// ── Tab 1: AGY Service & Capabilities Overview ───────────────────────────────

function OverviewTab({ draft, patchDraft, schema, errors, status, reloadStatus }) {
  const ctx = usePluginContext()
  const [isTesting, setIsTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const [isDiscovering, setIsDiscovering] = useState(false)
  const [discoveredModels, setDiscoveredModels] = useState([])

  const agy = draft?.agy ?? {}
  const chat = draft?.chat ?? {}
  const bilibili = draft?.bilibili ?? {}
  const stats = status?.stats ?? { calls: 0, failures: 0 }
  const successRate =
    stats.calls > 0 ? `${Math.round(((stats.calls - stats.failures) / stats.calls) * 100)}%` : '—'

  const runHealthTest = async () => {
    setIsTesting(true)
    setTestResult(null)
    try {
      const res = await ctx.api('/api/luckygemini/test', {
        method: 'POST',
        body: { model: agy.defaultModel || undefined },
      })
      setTestResult(res)
      ctx.toast(
        res.ok ? `连接正常 (${res.latency}ms)` : `测活失败：${res.error}`,
        res.ok ? 'success' : 'error',
      )
      reloadStatus()
    } catch (err) {
      ctx.toast(`测活请求失败：${getErrorMessage(err)}`, 'error')
    } finally {
      setIsTesting(false)
    }
  }

  const discoverModels = async () => {
    setIsDiscovering(true)
    try {
      const res = await ctx.api('/api/luckygemini/models', { method: 'POST' })
      const models = Array.isArray(res?.models) ? res.models : []
      setDiscoveredModels(models)
      if (models.length > 0) {
        patchDraft((cur) => ({
          ...cur,
          agy: { ...cur.agy, models: [...new Set([...models, ...(cur.agy.models ?? [])])] },
        }))
      }
      ctx.toast(`已从原生 agy-cli 获取 ${models.length} 个模型`, 'success')
    } catch (err) {
      ctx.toast(`拉取模型失败：${getErrorMessage(err)}`, 'error')
    } finally {
      setIsDiscovering(false)
    }
  }

  const modelChoices = useMemo(
    () =>
      [...new Set([...discoveredModels, ...(status?.service?.models ?? []), ...(agy.models ?? [])])].filter(
        Boolean,
      ),
    [discoveredModels, status, agy.models],
  )

  return h(
    'div',
    { style: STACK_STYLE },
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

    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '原生 AGY CLI 模型与连通性'),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '点选任意模型即可设为默认模型，点击顶部「保存配置」立即热生效。',
          ),
        ),
        h(
          'div',
          { style: ROW_STYLE },
          h(
            'button',
            { type: 'button', className: 'btn-glass text-sm', disabled: isDiscovering, onClick: discoverModels },
            h(Icon, { name: 'refresh-cw', size: 14 }),
            isDiscovering ? '获取中…' : '拉取 agy models',
          ),
          h(
            'button',
            { type: 'button', className: 'btn-primary text-sm', disabled: isTesting, onClick: runHealthTest },
            h(Icon, { name: 'zap', size: 14 }),
            isTesting ? '测试中…' : '一键测活',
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
              borderLeft: `3px solid ${testResult.ok ? COLORS.green : COLORS.red}`,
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
          onToggle: (value) => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, enableWebSearch: value } })),
        }),
        h(ToggleCard, {
          icon: 'image',
          title: '原生多模态识图',
          desc: '自动暂存 QQ 图片/表情包/音视频并挂载给 agy-cli 直接理解',
          checked: Boolean(agy.enableMultimodal),
          onToggle: (value) => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, enableMultimodal: value } })),
        }),
        h(ToggleCard, {
          icon: 'video',
          title: 'B 站视频解析缓存',
          desc: `解析聊天中的 B 站链接与小程序卡片，缓存最高 ${bilibili.maxQuality ?? 1080}P 视频（${bilibili.cacheTtlDays ?? 3} 天）供 agy-cli 按需观看`,
          checked: bilibili.enabled !== false,
          onToggle: (value) =>
            patchDraft((cur) => ({ ...cur, bilibili: { ...(cur.bilibili ?? {}), enabled: value } })),
        }),
        h(ToggleCard, {
          icon: 'messages-square',
          title: '合并转发聊天记录读取',
          desc: '递归展开群聊合并转发卡片（含嵌套转发与附图）',
          checked: Boolean(chat.readForwardMessages),
          onToggle: (value) => patchDraft((cur) => ({ ...cur, chat: { ...cur.chat, readForwardMessages: value } })),
        }),
        h(ToggleCard, {
          icon: 'hand',
          title: '戳一戳自然反馈',
          desc: '被群友或好友戳一戳时按人设回应，并可自然反戳回去',
          checked: Boolean(chat.respondToPoke),
          onToggle: (value) => patchDraft((cur) => ({ ...cur, chat: { ...cur.chat, respondToPoke: value } })),
        }),
        h(ToggleCard, {
          icon: 'heart',
          title: '双向贴表情互动',
          desc: '感知群友贴表情并在合适时让模型主动给消息贴表情',
          checked: Boolean(chat.respondToReaction && chat.allowModelReactions),
          onToggle: (value) =>
            patchDraft((cur) => ({
              ...cur,
              chat: { ...cur.chat, respondToReaction: value, allowModelReactions: value },
            })),
        }),
        h(ToggleCard, {
          icon: 'sticker',
          title: '主动表情包回复',
          desc: '允许模型在合适语境下从表情包库挑图回复群友',
          checked: Boolean(chat.allowModelStickers),
          onToggle: (value) => patchDraft((cur) => ({ ...cur, chat: { ...cur.chat, allowModelStickers: value } })),
        }),
        h(ToggleCard, {
          icon: 'shield',
          title: '危险工具隔离锁',
          desc: '群聊对话期间禁止 agy-cli 执行主机命令与写文件',
          checked: agy.denyDangerousTools !== false,
          onToggle: (value) => patchDraft((cur) => ({ ...cur, agy: { ...cur.agy, denyDangerousTools: value } })),
        }),
      ),
    ),

    h(CollapsibleSchemaSection, {
      title: '高级服务参数、B 站视频缓存 & 本地 OpenAI 桥接设置',
      schema,
      value: draft,
      onChange: (next) => patchDraft(() => next),
      errors,
      fields: ['agy', 'bilibili', 'openaiBridge'],
    }),
  )
}

// ── Tab 2: Persona & Language Style ──────────────────────────────────────────

const PERSONA_CONTENT_FIELDS = [
  'name',
  'aliases',
  'description',
  'personality',
  'scenario',
  'systemPrompt',
  'postHistoryInstructions',
  'exampleDialogues',
]

const STYLE_CONTENT_FIELDS = [
  'name',
  'tone',
  'verbosity',
  'maxCharsHint',
  'catchphrases',
  'avoidPhrases',
  'formattingRules',
  'shouldAvoidAiCliche',
  'multiBubbleDelimiter',
]

function hasSectionFieldsChanged(previous, next, fields) {
  for (const key of fields) {
    if (JSON.stringify(previous?.[key] ?? null) !== JSON.stringify(next?.[key] ?? null)) return true
  }
  return false
}

function mergePersonaPreset(cur, presetObj) {
  if (!cur || !presetObj) return cur
  const persona = presetObj.persona ?? {}
  const nextPersona = {
    ...(cur.persona ?? {}),
    preset: presetObj.id,
    name: typeof persona.name === 'string' ? persona.name : '',
    aliases: Array.isArray(persona.aliases) ? [...persona.aliases] : [],
    description: typeof persona.description === 'string' ? persona.description : '',
    personality: typeof persona.personality === 'string' ? persona.personality : '',
    scenario: typeof persona.scenario === 'string' ? persona.scenario : '',
    systemPrompt: typeof persona.systemPrompt === 'string' ? persona.systemPrompt : '',
    postHistoryInstructions:
      typeof persona.postHistoryInstructions === 'string' ? persona.postHistoryInstructions : '',
    exampleDialogues: Array.isArray(persona.exampleDialogues)
      ? persona.exampleDialogues.map((pair) => ({
          user: String(pair?.user ?? ''),
          assistant: String(pair?.assistant ?? ''),
        }))
      : [],
  }
  let nextStyle = cur.style ?? {}
  if (presetObj.style && typeof presetObj.style === 'object') {
    const style = presetObj.style
    const shouldAvoidAiCliche =
      typeof style.shouldAvoidAiCliche === 'boolean' ? style.shouldAvoidAiCliche : undefined
    nextStyle = {
      ...nextStyle,
      preset: 'custom',
      ...(typeof style.name === 'string' ? { name: style.name } : {}),
      ...(typeof style.tone === 'string' ? { tone: style.tone } : {}),
      ...(typeof style.verbosity === 'string' ? { verbosity: style.verbosity } : {}),
      ...(typeof style.maxCharsHint === 'number' ? { maxCharsHint: style.maxCharsHint } : {}),
      ...(Array.isArray(style.catchphrases) ? { catchphrases: [...style.catchphrases] } : {}),
      ...(Array.isArray(style.avoidPhrases) ? { avoidPhrases: [...style.avoidPhrases] } : {}),
      ...(typeof style.formattingRules === 'string' ? { formattingRules: style.formattingRules } : {}),
      ...(shouldAvoidAiCliche !== undefined ? { shouldAvoidAiCliche } : {}),
      multiBubbleDelimiter:
        typeof style.multiBubbleDelimiter === 'string' ? style.multiBubbleDelimiter : '',
    }
  }
  return { ...cur, persona: nextPersona, style: nextStyle }
}

function mergeStylePreset(cur, styleObj) {
  if (!cur || !styleObj) return cur
  return {
    ...cur,
    style: {
      ...(cur.style ?? {}),
      preset: styleObj.id,
      name: styleObj.name ?? '',
      tone: styleObj.tone ?? '',
      verbosity: styleObj.verbosity ?? 'concise',
      maxCharsHint: typeof styleObj.maxCharsHint === 'number' ? styleObj.maxCharsHint : 140,
      catchphrases: Array.isArray(styleObj.catchphrases) ? [...styleObj.catchphrases] : [],
      avoidPhrases: Array.isArray(styleObj.avoidPhrases) ? [...styleObj.avoidPhrases] : [],
      formattingRules: styleObj.formattingRules ?? '',
      shouldAvoidAiCliche: styleObj.shouldAvoidAiCliche !== false,
      multiBubbleDelimiter:
        typeof styleObj.multiBubbleDelimiter === 'string' ? styleObj.multiBubbleDelimiter : '',
    },
  }
}

function applyPresetSwitch(next, displayDraft, presets) {
  const nextPersonaPreset = next.persona?.preset ?? 'custom'
  const prevPersonaPreset = displayDraft.persona?.preset ?? 'custom'
  if (nextPersonaPreset !== prevPersonaPreset) {
    const matched =
      nextPersonaPreset !== 'custom'
        ? presets.personas.find((item) => item.id === nextPersonaPreset)
        : undefined
    return {
      isHandled: true,
      nextValue: matched ? mergePersonaPreset(next, matched) : next,
      shouldBumpRev: Boolean(matched),
    }
  }

  const nextStylePreset = next.style?.preset ?? 'custom'
  const prevStylePreset = displayDraft.style?.preset ?? 'custom'
  if (nextStylePreset !== prevStylePreset) {
    const matched =
      nextStylePreset !== 'custom'
        ? presets.styles.find((item) => item.id === nextStylePreset)
        : undefined
    return {
      isHandled: true,
      nextValue: matched ? mergeStylePreset(next, matched) : next,
      shouldBumpRev: Boolean(matched),
    }
  }

  return { isHandled: false, nextValue: next, shouldBumpRev: false }
}

function resolveAutoCustomSwitch(next, displayDraft, activePersonaObj) {
  const prevPersonaPreset = displayDraft.persona?.preset ?? 'custom'
  const prevStylePreset = displayDraft.style?.preset ?? 'custom'
  let adjusted = next
  const isPersonaEdited = hasSectionFieldsChanged(
    displayDraft.persona,
    next.persona,
    PERSONA_CONTENT_FIELDS,
  )
  const isStyleEdited = hasSectionFieldsChanged(displayDraft.style, next.style, STYLE_CONTENT_FIELDS)

  if (isPersonaEdited && prevPersonaPreset !== 'custom') {
    adjusted = { ...adjusted, persona: { ...adjusted.persona, preset: 'custom' } }
  }
  if (isStyleEdited) {
    if (prevStylePreset !== 'custom') {
      adjusted = { ...adjusted, style: { ...adjusted.style, preset: 'custom' } }
    }
    if (prevPersonaPreset !== 'custom' && activePersonaObj?.style) {
      adjusted = { ...adjusted, persona: { ...adjusted.persona, preset: 'custom' } }
    }
  }
  return adjusted
}

function PersonaTab({ draft, patchDraft, schema, errors }) {
  const ctx = usePluginContext()
  const [presets, setPresets] = useState({ personas: [], styles: [] })
  const [isImporting, setIsImporting] = useState(false)
  const [formRev, setFormRev] = useState(0)
  const fileRef = useRef(null)
  const syncedPresetSigRef = useRef('')

  const loadPresets = useCallback(() => {
    ctx.api('/api/luckygemini/presets').then(setPresets, () => {})
  }, [ctx])

  useEffect(() => {
    loadPresets()
  }, [loadPresets])

  const activePersonaPreset = draft?.persona?.preset ?? 'custom'
  const activeStylePreset = draft?.style?.preset ?? 'custom'

  const activePersonaObj = useMemo(
    () =>
      activePersonaPreset !== 'custom'
        ? presets.personas.find((item) => item.id === activePersonaPreset)
        : undefined,
    [presets.personas, activePersonaPreset],
  )
  const activeStyleObj = useMemo(
    () =>
      activeStylePreset !== 'custom'
        ? presets.styles.find((item) => item.id === activeStylePreset)
        : undefined,
    [presets.styles, activeStylePreset],
  )

  const displayDraft = useMemo(() => {
    if (!draft) return draft
    let resolved = draft
    if (activePersonaObj) resolved = mergePersonaPreset(resolved, activePersonaObj)
    if (activeStyleObj) resolved = mergeStylePreset(resolved, activeStyleObj)
    return resolved
  }, [draft, activePersonaObj, activeStyleObj])

  useEffect(() => {
    const signature = `${activePersonaObj?.id ?? ''}|${activeStyleObj?.id ?? ''}`
    if (signature !== syncedPresetSigRef.current) {
      syncedPresetSigRef.current = signature
      if (activePersonaObj || activeStyleObj) setFormRev((rev) => rev + 1)
    }
  }, [activePersonaObj, activeStyleObj])

  const selectPersonaPreset = (preset) => {
    patchDraft((cur) => mergePersonaPreset(cur, preset))
    setFormRev((rev) => rev + 1)
  }

  const selectStylePreset = (style) => {
    patchDraft((cur) => mergeStylePreset(cur, style))
    setFormRev((rev) => rev + 1)
  }

  const handleImportFile = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    setIsImporting(true)
    try {
      const content = await readFile(file, false)
      const res = await ctx.api('/api/luckygemini/presets/import', {
        method: 'POST',
        body: { filename: file.name.replace(/\.json$/i, ''), content },
      })
      if (res?.persona) {
        patchDraft((cur) => mergePersonaPreset(cur, res))
        setFormRev((rev) => rev + 1)
      }
      ctx.toast(`已导入并载入人设预设「${res.label}」(ID: ${res.id})`, 'success')
      loadPresets()
    } catch (err) {
      ctx.toast(getErrorMessage(err), 'error')
    } finally {
      setIsImporting(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const handleSchemaChange = (next) => {
    if (!next || !displayDraft) {
      patchDraft(() => next)
      return
    }
    const presetSwitch = applyPresetSwitch(next, displayDraft, presets)
    if (presetSwitch.isHandled) {
      patchDraft(() => presetSwitch.nextValue)
      if (presetSwitch.shouldBumpRev) setFormRev((rev) => rev + 1)
      return
    }
    patchDraft(() => resolveAutoCustomSwitch(next, displayDraft, activePersonaObj))
  }

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '快速切换人设与语言风格预设'),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '支持直接导入 LuckyGemini JSON 预设或 SillyTavern Character Card V2 角色卡 JSON；选择预设后会自动将内容填入下方表单，直接修改字段会自动切换为自定义模式。',
          ),
        ),
        h(
          'div',
          { style: ROW_STYLE },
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
              disabled: isImporting,
              onClick: () => fileRef.current?.click(),
            },
            h(Icon, { name: 'upload', size: 14 }),
            isImporting ? '导入中…' : '导入角色卡 JSON',
          ),
        ),
      ),
      h(PresetPillSelector, {
        title: '人设预设：',
        customLabel: '自定义下方表单',
        activeId: activePersonaPreset,
        items: presets.personas,
        getLabel: (item) => `${item.label}${item.source === 'file' ? ' (文件)' : ''}`,
        onSelectCustom: () =>
          patchDraft(() => ({
            ...displayDraft,
            persona: { ...(displayDraft?.persona ?? {}), preset: 'custom' },
          })),
        onSelectItem: selectPersonaPreset,
      }),
      h(PresetPillSelector, {
        title: '语言风格预设：',
        customLabel: '自定义风格',
        activeId: activeStylePreset,
        items: presets.styles,
        getLabel: (item) => item.name,
        onSelectCustom: () =>
          patchDraft(() => ({
            ...displayDraft,
            style: { ...(displayDraft?.style ?? {}), preset: 'custom' },
          })),
        onSelectItem: selectStylePreset,
      }),
    ),
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16 } },
      h(SchemaForm, {
        key: `persona-form-${formRev}`,
        schema,
        value: displayDraft,
        onChange: handleSchemaChange,
        errors,
        fields: ['persona', 'style'],
      }),
    ),
  )
}

// ── Tab 3: SillyTavern Lorebook Manager & Trigger Simulator ──────────────────

function LorebookSimulatorSection({ ctx }) {
  const [testInput, setTestInput] = useState('')
  const [testOutput, setTestOutput] = useState(null)
  const [isTesting, setIsTesting] = useState(false)

  const runSimulator = async () => {
    if (!testInput.trim()) return
    setIsTesting(true)
    try {
      const res = await ctx.api('/api/luckygemini/lorebooks/test', {
        method: 'POST',
        body: { text: testInput },
      })
      setTestOutput(res)
    } catch (err) {
      ctx.toast(getErrorMessage(err), 'error')
    } finally {
      setIsTesting(false)
    }
  }

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
    h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '世界书实时触发模拟器'),
    h(
      'div',
      { style: { display: 'flex', gap: 8 } },
      h('input', {
        type: 'text',
        value: testInput,
        onChange: (event) => setTestInput(event.target.value),
        onKeyDown: (event) => event.key === 'Enter' && runSimulator(),
        placeholder: '输入一段模拟群聊消息（如：店长来一杯月影冷萃），按回车测试触发…',
        style: INPUT_STYLE,
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'btn-primary text-sm',
          disabled: isTesting,
          onClick: runSimulator,
          style: { flexShrink: 0 },
        },
        isTesting ? '扫描中…' : '测试触发',
      ),
    ),
    testOutput &&
      h(
        'div',
        { style: STACK_SM_STYLE },
        h(
          'div',
          { className: 'text-xs text-theme-muted' },
          `共激活 ${testOutput.activated.length} 条词条 · 估算 ${testOutput.totalTokens} tokens${testOutput.budgetTruncated ? ` · 预算截断 ${testOutput.budgetTruncated} 条` : ''}`,
        ),
        ...testOutput.activated.map((item) =>
          h(
            'div',
            {
              key: `${item.bookId}:${item.uid}`,
              className: 'rounded-lg bg-theme-item border border-theme-divider',
              style: { padding: 10, display: 'grid', gap: 6 },
            },
            h(
              'div',
              { style: ROW_BETWEEN_STYLE },
              h('span', { className: 'text-sm font-medium text-theme' }, item.comment),
              h(
                'div',
                { style: ROW_STYLE },
                h(PillBadge, {
                  label:
                    item.matchedBy === 'recursion'
                      ? `递归 L${item.recursionDepth}`
                      : item.matchedBy,
                  tone:
                    item.matchedBy === 'recursion'
                      ? 'purple'
                      : item.matchedBy === 'constant'
                        ? 'blue'
                        : 'green',
                }),
                h(PillBadge, { label: `${item.position} · #${item.order}`, tone: 'neutral' }),
              ),
            ),
            h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, item.content),
          ),
        ),
      ),
  )
}

function LorebookTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  const [books, setBooks] = useState([])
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
      ctx.toast(getErrorMessage(err), 'error')
    }
  }

  const handleImport = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      const content = await readFile(file, false)
      const res = await ctx.api('/api/luckygemini/lorebooks/import', {
        method: 'POST',
        body: { filename: file.name.replace(/\.json$/i, ''), content },
      })
      setBooks(res?.books ?? [])
      reloadStatus()
      ctx.toast(`已挂载世界书「${res.name}」(${res.entries} 条词条)`, 'success')
    } catch (err) {
      ctx.toast(getErrorMessage(err), 'error')
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, `已挂载的世界书 (${books.length})`),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '完全兼容 SillyTavern V2/V3 导出的 World Info JSON（含递归、正则、选择性逻辑与深度注入）。',
          ),
        ),
        h(
          'div',
          { style: ROW_STYLE },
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
        ? h(
            'div',
            { className: 'rounded-xl bg-theme-item text-theme-muted text-sm', style: { padding: 20, textAlign: 'center' } },
            '暂未加载世界书，点击右上角「导入 SillyTavern JSON」或在下方配置内联词条。',
          )
        : h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 } },
            ...books.map((book) =>
              h(
                'div',
                {
                  key: book.id,
                  className: 'rounded-xl bg-theme-item border border-theme-divider',
                  style: { padding: 12, display: 'grid', gap: 6 },
                },
                h(
                  'div',
                  { style: ROW_BETWEEN_STYLE },
                  h('span', { className: 'font-medium text-sm text-theme' }, book.name),
                  h(PillBadge, { label: `${book.entries} 词条`, tone: 'blue' }),
                ),
                h(
                  'div',
                  { className: 'text-xs text-theme-muted' },
                  `ID: ${book.id} · ${book.mountedGlobally ? '全局挂载' : '按群挂载'}`,
                ),
              ),
            ),
          ),
    ),

    h(LorebookSimulatorSection, { ctx }),

    h(CollapsibleSchemaSection, {
      title: '扫描深度 / 预算与 WebUI 内联世界书编辑',
      schema,
      value: draft,
      onChange: (next) => patchDraft(() => next),
      errors,
      fields: ['lorebook'],
    }),
  )
}

// ── Tab 4: Dynamic Memory & Character Profile Workbench ────────────────────────

const MEMORY_TYPE_OPTIONS = [
  { value: 'fact', label: '事实 (fact)' },
  { value: 'episode', label: '片段 (episode)' },
  { value: 'preference', label: '偏好 (preference)' },
  { value: 'inside_joke', label: '群梗 (inside_joke)' },
  { value: 'relationship', label: '关系 (relationship)' },
  { value: 'event', label: '事件 (event)' },
  { value: 'commitment', label: '约定 (commitment)' },
  { value: 'reflection', label: '感悟 (reflection)' },
]

const MEMORY_TYPE_LABEL = Object.fromEntries(
  MEMORY_TYPE_OPTIONS.map((option) => [option.value, option.label.split(' ')[0]]),
)

const CLARITY_FILTER_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'vivid', label: '清晰' },
  { id: 'hazy', label: '模糊' },
  { id: 'dormant', label: '沉睡' },
  { id: 'pinned', label: '📌 仅固定' },
]

const getClarityTone = (clarity) =>
  clarity === 'vivid' ? 'green' : clarity === 'hazy' ? 'amber' : 'purple'

const getClarityLabel = (clarity) =>
  clarity === 'vivid' ? '清晰' : clarity === 'hazy' ? '模糊' : '沉睡'

function formatWarmthBadge(warmth) {
  const numeric = Number(warmth ?? 0)
  const signed = numeric > 0 ? `+${numeric.toFixed(2)}` : numeric.toFixed(2)
  if (numeric >= WARMTH_THRESHOLDS.close) return { label: `亲近 ${signed}`, tone: 'green' }
  if (numeric >= WARMTH_THRESHOLDS.friendly) return { label: `友好 ${signed}`, tone: 'blue' }
  if (numeric <= WARMTH_THRESHOLDS.distant) return { label: `疏离 ${signed}`, tone: 'red' }
  return { label: `中性 ${signed}`, tone: 'neutral' }
}

function formatShortTime(ts) {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

function MemoryEditorForm({ draft, setDraft, isBusy, onSave, onCancel }) {
  return h(
    'div',
    {
      className: 'rounded-xl border border-theme-divider bg-theme-item',
      style: { padding: 14, display: 'grid', gap: 10 },
    },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h('span', { className: 'text-sm font-semibold text-theme' }, '编辑记忆条目'),
      h(
        'div',
        { style: ROW_STYLE },
        h('button', { type: 'button', className: 'btn-glass text-xs', disabled: isBusy, onClick: onCancel }, '取消'),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-xs',
            disabled: isBusy || !draft.summary.trim(),
            onClick: onSave,
          },
          isBusy ? '保存中…' : '保存修改',
        ),
      ),
    ),
    h(
      FormField,
      { label: '清晰记忆内容 *' },
      h('textarea', {
        value: draft.summary,
        onChange: (event) => setDraft((cur) => ({ ...cur, summary: event.target.value })),
        placeholder: '输入完整的记忆内容…',
        style: TEXTAREA_STYLE,
      }),
    ),
    h(
      FormField,
      { label: '模糊印象（衰减后浮现的概括，留空将自动生成）' },
      h('input', {
        type: 'text',
        value: draft.gist,
        onChange: (event) => setDraft((cur) => ({ ...cur, gist: event.target.value })),
        placeholder: '如：隐约记得小明周末打算去爬山…',
        style: INPUT_STYLE,
      }),
    ),
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },
      h(
        FormField,
        { label: '记忆类型', asLabel: false },
        h(SelectInput, {
          value: draft.type,
          options: MEMORY_TYPE_OPTIONS,
          onChange: (type) => setDraft((cur) => ({ ...cur, type })),
        }),
      ),
      h(
        FormField,
        { label: '重要度 (1–10)' },
        h('input', {
          type: 'number',
          min: 1,
          max: 10,
          value: draft.importance,
          onChange: (event) => setDraft((cur) => ({ ...cur, importance: event.target.value })),
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '记忆稳定度 (小时)' },
        h('input', {
          type: 'number',
          min: 6,
          max: 8760,
          step: 1,
          value: draft.stabilityHours,
          onChange: (event) => setDraft((cur) => ({ ...cur, stabilityHours: event.target.value })),
          style: INPUT_STYLE,
        }),
      ),
    ),
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 8 } },
      h(
        FormField,
        { label: '关键词 / 实体（逗号分隔）' },
        h('input', {
          type: 'text',
          value: draft.entities,
          onChange: (event) => setDraft((cur) => ({ ...cur, entities: event.target.value })),
          placeholder: '如：咖啡, 黑神话悟空',
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '关联 QQ 号（唯一标识，逗号分隔）' },
        h('input', {
          type: 'text',
          value: draft.participants,
          onChange: (event) => setDraft((cur) => ({ ...cur, participants: event.target.value })),
          placeholder: '如：10001, 10002',
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '附注昵称（仅参考，非标识）' },
        h('input', {
          type: 'text',
          value: draft.participantNames,
          onChange: (event) => setDraft((cur) => ({ ...cur, participantNames: event.target.value })),
          placeholder: '如：阿明, 小雪',
          style: INPUT_STYLE,
        }),
      ),
    ),
    h(
      'div',
      { style: { ...ROW_STYLE, gap: 16 } },
      h(
        'label',
        {
          className: 'text-xs text-theme-secondary',
          style: { display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
        },
        h('input', {
          type: 'checkbox',
          checked: draft.isPinned,
          onChange: (event) => setDraft((cur) => ({ ...cur, isPinned: event.target.checked })),
        }),
        '永久固定（不会自然遗忘）',
      ),
      h(
        'label',
        {
          className: 'text-xs text-theme-secondary',
          style: { display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
        },
        h('input', {
          type: 'checkbox',
          checked: draft.refreshRecall,
          onChange: (event) => setDraft((cur) => ({ ...cur, refreshRecall: event.target.checked })),
        }),
        '刷新记忆热度（重置遗忘计时，立即恢复清晰）',
      ),
    ),
  )
}

function ProfileEditorCard({ isNew, draft, setDraft, isBusy, onSave, onCancel }) {
  const warmthInfo = formatWarmthBadge(draft.warmth)
  const canSave = Boolean(draft.userId.trim())
  return h(
    'div',
    {
      className: 'rounded-xl border border-theme-divider bg-theme-item',
      style: { padding: 16, display: 'grid', gap: 12, gridColumn: '1 / -1' },
    },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'span',
        { className: 'text-sm font-semibold text-theme' },
        isNew ? '新增角色画像' : `编辑角色画像 · QQ:${draft.userId}`,
      ),
      h(
        'div',
        { style: ROW_STYLE },
        h('button', { type: 'button', className: 'btn-glass text-xs', disabled: isBusy, onClick: onCancel }, '取消'),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-xs',
            disabled: isBusy || !canSave,
            onClick: onSave,
          },
          isBusy ? '保存中…' : isNew ? '创建画像' : '保存画像',
        ),
      ),
    ),
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 } },
      isNew &&
        h(
          FormField,
          { label: 'QQ 号 / 唯一标识 *' },
          h('input', {
            type: 'text',
            value: draft.userId,
            onChange: (event) => setDraft((cur) => ({ ...cur, userId: event.target.value })),
            placeholder: '如：10001',
            style: INPUT_STYLE,
          }),
        ),
      h(
        FormField,
        { label: '用户昵称（QQ 昵称，正文参考）' },
        h('input', {
          type: 'text',
          value: draft.userNick,
          onChange: (event) => setDraft((cur) => ({ ...cur, userNick: event.target.value })),
          placeholder: '如：星辰',
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '群昵称 / 群名片（正文参考）' },
        h('input', {
          type: 'text',
          value: draft.groupNick,
          onChange: (event) => setDraft((cur) => ({ ...cur, groupNick: event.target.value })),
          placeholder: '如：摸鱼大王',
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '展示称呼（可选）' },
        h('input', {
          type: 'text',
          value: draft.displayName,
          onChange: (event) => setDraft((cur) => ({ ...cur, displayName: event.target.value })),
          placeholder: '留空自动使用群昵称/用户昵称',
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '曾用名 / 别名（逗号分隔）' },
        h('input', {
          type: 'text',
          value: draft.aliases,
          onChange: (event) => setDraft((cur) => ({ ...cur, aliases: event.target.value })),
          placeholder: '如：明明, 老明',
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '互动次数' },
        h('input', {
          type: 'number',
          min: 0,
          step: 1,
          value: draft.interactionCount,
          onChange: (event) => setDraft((cur) => ({ ...cur, interactionCount: event.target.value })),
          style: INPUT_STYLE,
        }),
      ),
    ),
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 } },
      h(
        'label',
        { style: STACK_SM_STYLE },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h('span', { className: 'text-xs text-theme-muted' }, '熟悉度 (0–100)'),
          h(PillBadge, { label: `${Math.round(Number(draft.familiarity) || 0)}/100`, tone: 'blue' }),
        ),
        h('input', {
          type: 'range',
          min: 0,
          max: 100,
          step: 1,
          value: Number(draft.familiarity) || 0,
          onChange: (event) => setDraft((cur) => ({ ...cur, familiarity: Number(event.target.value) })),
          style: { width: '100%' },
        }),
      ),
      h(
        'label',
        { style: STACK_SM_STYLE },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h('span', { className: 'text-xs text-theme-muted' }, '关系亲密度 (-1.0 ~ +1.0)'),
          h(PillBadge, { label: warmthInfo.label, tone: warmthInfo.tone }),
        ),
        h('input', {
          type: 'range',
          min: -1,
          max: 1,
          step: 0.05,
          value: Number(draft.warmth) || 0,
          onChange: (event) => setDraft((cur) => ({ ...cur, warmth: Number(event.target.value) })),
          style: { width: '100%' },
        }),
      ),
    ),
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 } },
      h(
        FormField,
        { label: '性格特点（逗号分隔）' },
        h('input', {
          type: 'text',
          value: draft.traits,
          onChange: (event) => setDraft((cur) => ({ ...cur, traits: event.target.value })),
          placeholder: '如：幽默, 夜猫子, 嘴硬心软',
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '兴趣偏好（逗号分隔）' },
        h('input', {
          type: 'text',
          value: draft.interests,
          onChange: (event) => setDraft((cur) => ({ ...cur, interests: event.target.value })),
          placeholder: '如：胶片摄影, 乌龙茶, 独立游戏',
          style: INPUT_STYLE,
        }),
      ),
    ),
    h(
      FormField,
      { label: '已知信息 / 关键事实（每行一条）' },
      h('textarea', {
        value: draft.notableFacts,
        onChange: (event) => setDraft((cur) => ({ ...cur, notableFacts: event.target.value })),
        placeholder: '每行写一条关于该成员的重要事实或背景…',
        style: { ...TEXTAREA_STYLE, minHeight: 86 },
      }),
    ),
  )
}

function useMemoryWorkspace(ctx, reloadStatus) {
  const [groupDetails, setGroupDetails] = useState([])
  const [groupId, setGroupId] = useState('')
  const [groupMemoryData, setGroupMemoryData] = useState(null)
  const [confirmKey, setConfirmKey] = useState(null)
  const [isBusy, setIsBusy] = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')
  const [isMergeBoxOpen, setIsMergeBoxOpen] = useState(false)

  const loadGroups = useCallback(async () => {
    try {
      const res = await ctx.api('/api/luckygemini/groups')
      const details = Array.isArray(res?.groupDetails) ? res.groupDetails : []
      setGroupDetails(details)
      setGroupId((prev) => prev || details[0]?.groupId || '')
    } catch {
      // keep previous list if background refresh fails
    }
  }, [ctx])

  const loadGroupData = useCallback(
    async (targetGroupId) => {
      if (!targetGroupId) {
        setGroupMemoryData(null)
        return
      }
      try {
        const res = await ctx.api(
          `/api/luckygemini/memories?groupId=${encodeURIComponent(targetGroupId)}`,
        )
        setGroupMemoryData(res)
      } catch (err) {
        ctx.toast(getErrorMessage(err), 'error')
      }
    },
    [ctx],
  )

  useEffect(() => {
    loadGroups()
  }, [loadGroups])

  useEffect(() => {
    setConfirmKey(null)
    setIsMergeBoxOpen(false)
    setMergeTarget('')
    if (groupId) loadGroupData(groupId)
  }, [groupId, loadGroupData])

  const submitGroupAction = useCallback(
    async (path, body, okMessage, afterOk) => {
      if (!groupId) return false
      setIsBusy(true)
      try {
        await ctx.api(path, { method: 'POST', body: { groupId, ...body } })
        setConfirmKey(null)
        if (okMessage) ctx.toast(okMessage, 'success')
        afterOk?.()
        await Promise.all([loadGroupData(groupId), loadGroups()])
        reloadStatus?.()
        return true
      } catch (err) {
        ctx.toast(getErrorMessage(err), 'error')
        return false
      } finally {
        setIsBusy(false)
      }
    },
    [ctx, groupId, loadGroupData, loadGroups, reloadStatus],
  )

  const handleMergeWorkspace = async () => {
    if (!groupId || !mergeTarget || groupId === mergeTarget || groupId === GLOBAL_SCOPE_ID) return
    setIsBusy(true)
    try {
      await ctx.api('/api/luckygemini/groups/merge', {
        method: 'POST',
        body: { sourceGroupId: groupId, targetGroupId: mergeTarget, createAlias: true },
      })
      ctx.toast('工作区已合并，并已自动绑定跨平台别名防止再次分裂', 'success')
      setIsMergeBoxOpen(false)
      const nextTarget = mergeTarget
      setMergeTarget('')
      setGroupId(nextTarget)
      await Promise.all([loadGroups(), loadGroupData(nextTarget)])
      reloadStatus?.()
    } catch (err) {
      ctx.toast(getErrorMessage(err), 'error')
    } finally {
      setIsBusy(false)
    }
  }

  const handleDeleteWorkspace = async () => {
    if (!groupId || groupId === GLOBAL_SCOPE_ID) return
    setIsBusy(true)
    try {
      await ctx.api('/api/luckygemini/groups/delete', {
        method: 'POST',
        body: { groupId },
      })
      ctx.toast(`已删除重复工作区 ${groupId}`, 'success')
      setConfirmKey(null)
      setGroupId(GLOBAL_SCOPE_ID)
      await Promise.all([loadGroups(), loadGroupData(GLOBAL_SCOPE_ID)])
      reloadStatus?.()
    } catch (err) {
      ctx.toast(getErrorMessage(err), 'error')
    } finally {
      setIsBusy(false)
    }
  }

  return {
    groupDetails,
    groupId,
    setGroupId,
    groupMemoryData,
    confirmKey,
    setConfirmKey,
    isBusy,
    mergeTarget,
    setMergeTarget,
    isMergeBoxOpen,
    setIsMergeBoxOpen,
    loadGroups,
    loadGroupData,
    submitGroupAction,
    handleMergeWorkspace,
    handleDeleteWorkspace,
  }
}

function WorkspaceHeaderBar({
  groupDetails,
  groupId,
  setGroupId,
  stats,
  isBusy,
  confirmKey,
  setConfirmKey,
  mergeTarget,
  setMergeTarget,
  isMergeBoxOpen,
  setIsMergeBoxOpen,
  onRefresh,
  submitGroupAction,
  onMergeWorkspace,
  onDeleteWorkspace,
}) {
  const [newSummary, setNewSummary] = useState('')
  const [newType, setNewType] = useState('fact')
  const [newImportance, setNewImportance] = useState(8)
  const [newIsPinned, setNewIsPinned] = useState(false)

  const groupOptions = useMemo(() => {
    if (groupDetails.length === 0) return [{ value: '', label: '暂无已记录群聊' }]
    return groupDetails.map((group) => {
      const rawId = String(group.groupId ?? '')
      const openIdHint = HEX_SCOPE_PATTERN.test(rawId) ? ' [QQ官方OpenID]' : ''
      const baseName = group.groupName ? `${group.groupName} (${rawId})` : rawId
      return {
        value: rawId,
        label: `${baseName}${openIdHint} · ${group.memories}记 / ${group.profiles}画像`,
      }
    })
  }, [groupDetails])

  const mergeTargetOptions = useMemo(() => {
    const others = groupDetails.filter(
      (group) => group.groupId && group.groupId !== GLOBAL_SCOPE_ID && group.groupId !== groupId,
    )
    return [
      { value: '', label: '选择要归并到的主工作区…' },
      ...others.map((group) => ({
        value: group.groupId,
        label: group.groupName ? `${group.groupName} (${group.groupId})` : group.groupId,
      })),
    ]
  }, [groupDetails, groupId])

  const addManualMemory = async () => {
    if (!groupId || !newSummary.trim()) return
    const ok = await submitGroupAction(
      '/api/luckygemini/memories/add',
      {
        summary: newSummary.trim(),
        type: newType,
        isPinned: newIsPinned,
        importance: Number(newImportance) || (newIsPinned ? 10 : 8),
      },
      '已写入长期记忆',
    )
    if (ok) setNewSummary('')
  }

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'div',
        { style: { ...ROW_STYLE, flex: '1 1 260px' } },
        h(SelectInput, { value: groupId, options: groupOptions, onChange: setGroupId }),
        h(
          'button',
          { type: 'button', className: 'btn-glass text-xs', onClick: onRefresh },
          h(Icon, { name: 'refresh-cw', size: 13 }),
          '刷新',
        ),
      ),
      h(
        'div',
        { style: ROW_STYLE },
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-xs',
            disabled: isBusy || !groupId,
            onClick: () => submitGroupAction('/api/luckygemini/memories/consolidate', {}, '记忆提炼已完成'),
          },
          h(Icon, { name: 'sparkles', size: 13 }),
          '立即提炼',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-xs',
            disabled: isBusy || !groupId,
            onClick: () => submitGroupAction('/api/luckygemini/memories/sweep', {}, '遗忘曲线维护已完成'),
          },
          h(Icon, { name: 'wind', size: 13 }),
          '执行遗忘维护',
        ),
        groupId &&
          groupId !== GLOBAL_SCOPE_ID &&
          mergeTargetOptions.length > 1 &&
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: isBusy,
              onClick: () => setIsMergeBoxOpen((open) => !open),
            },
            h(Icon, { name: 'git-merge', size: 13 }),
            '归并去重',
          ),
        groupId &&
          groupId !== GLOBAL_SCOPE_ID &&
          h(ConfirmActionButton, {
            actionKey: 'ws:delete',
            confirmKey,
            setConfirmKey,
            label: '删除工作区',
            isBusy,
            onConfirm: onDeleteWorkspace,
          }),
        stats &&
          stats.workingMessages > 0 &&
          h(ConfirmActionButton, {
            actionKey: 'working:clear',
            confirmKey,
            setConfirmKey,
            label: '清空短期缓冲',
            confirmLabel: '确认清空缓冲',
            icon: 'trash-2',
            isBusy,
            isDanger: false,
            onConfirm: () =>
              submitGroupAction('/api/luckygemini/memories/working/clear', {}, '已清空短期工作缓冲'),
          }),
      ),
    ),

    isMergeBoxOpen &&
      groupId &&
      groupId !== GLOBAL_SCOPE_ID &&
      h(
        'div',
        {
          className: 'rounded-xl bg-theme-item border border-theme-divider',
          style: { padding: 12, display: 'grid', gap: 8 },
        },
        h(
          'div',
          { className: 'text-xs text-theme-secondary' },
          `将重复工作区「${groupId}」的记忆与画像合并至主工作区，并自动绑定跨平台别名（防止 NTQQ 与 QQ 官方机器人再次拆成两份）：`,
        ),
        h(
          'div',
          { style: ROW_STYLE },
          h(
            'div',
            { style: { flex: '1 1 240px' } },
            h(SelectInput, {
              value: mergeTarget,
              options: mergeTargetOptions,
              onChange: setMergeTarget,
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-primary text-xs',
              disabled: isBusy || !mergeTarget,
              onClick: onMergeWorkspace,
            },
            '确认合并并绑定别名',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: isBusy,
              onClick: () => setIsMergeBoxOpen(false),
            },
            '取消',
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
        h(PillBadge, { label: `角色画像 ${stats.profiles}`, tone: 'blue' }),
        h(PillBadge, { label: `群内氛围 ${stats.cultureNotes}`, tone: 'purple' }),
      ),

    groupId &&
      h(
        'div',
        { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
        h('input', {
          type: 'text',
          value: newSummary,
          onChange: (event) => setNewSummary(event.target.value),
          onKeyDown: (event) => event.key === 'Enter' && addManualMemory(),
          placeholder: '手动写入一条长期记忆…',
          style: { ...INPUT_STYLE, flex: '1 1 220px' },
        }),
        h(
          'div',
          { style: { width: 140 } },
          h(SelectInput, { value: newType, options: MEMORY_TYPE_OPTIONS, onChange: setNewType }),
        ),
        h(
          'label',
          {
            className: 'text-xs text-theme-secondary',
            style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
          },
          '重要度',
          h('input', {
            type: 'number',
            min: 1,
            max: 10,
            value: newImportance,
            onChange: (event) => setNewImportance(event.target.value),
            style: { ...INPUT_STYLE, width: 58, padding: '6px 8px' },
          }),
        ),
        h(
          'label',
          {
            className: 'text-xs text-theme-secondary',
            style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' },
          },
          h('input', {
            type: 'checkbox',
            checked: newIsPinned,
            onChange: (event) => setNewIsPinned(event.target.checked),
          }),
          '永久固定',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-xs',
            disabled: isBusy || !newSummary.trim(),
            onClick: addManualMemory,
          },
          '写入记忆',
        ),
      ),
  )
}

function ActiveMemoriesSubTab({
  groupId,
  memories,
  filter,
  clarityFilter,
  setClarityFilter,
  isBusy,
  confirmKey,
  setConfirmKey,
  submitGroupAction,
}) {
  const [editingMemId, setEditingMemId] = useState(null)
  const [memDraft, setMemDraft] = useState(null)

  useEffect(() => {
    setEditingMemId(null)
    setMemDraft(null)
  }, [groupId])

  const filteredMemories = useMemo(() => {
    const query = filter.trim().toLowerCase()
    return memories.filter((memory) => {
      if (clarityFilter === 'pinned' && !memory.isPinned) return false
      if (clarityFilter !== 'all' && clarityFilter !== 'pinned' && memory.clarity !== clarityFilter) {
        return false
      }
      if (!query) return true
      return (
        memory.summary.toLowerCase().includes(query) ||
        (memory.gist ?? '').toLowerCase().includes(query) ||
        (memory.type ?? '').toLowerCase().includes(query) ||
        (memory.id ?? '').toLowerCase().includes(query) ||
        (memory.entities ?? []).some((entity) => entity.toLowerCase().includes(query)) ||
        (memory.participants ?? []).some((uid) => uid.toLowerCase().includes(query)) ||
        (memory.participantNames ?? []).some((name) => name.toLowerCase().includes(query))
      )
    })
  }, [memories, filter, clarityFilter])

  const startEditMemory = (memory) => {
    setConfirmKey(null)
    setEditingMemId(memory.id)
    setMemDraft({
      summary: memory.summary ?? '',
      gist: memory.gist ?? '',
      type: memory.type ?? 'fact',
      importance: String(memory.importance ?? 7),
      stabilityHours: String(memory.stabilityHours ?? 72),
      entities: (memory.entities ?? []).join(', '),
      participants: (memory.participants ?? []).join(', '),
      participantNames: (memory.participantNames ?? []).join(', '),
      isPinned: Boolean(memory.isPinned),
      refreshRecall: false,
    })
  }

  const saveEditMemory = async () => {
    if (!editingMemId || !memDraft || !memDraft.summary.trim()) return
    await submitGroupAction(
      '/api/luckygemini/memories/update',
      {
        memoryId: editingMemId,
        summary: memDraft.summary.trim(),
        gist: memDraft.gist,
        type: memDraft.type,
        importance: Number(memDraft.importance),
        stabilityHours: Number(memDraft.stabilityHours),
        entities: memDraft.entities,
        participants: memDraft.participants,
        participantNames: memDraft.participantNames,
        isPinned: Boolean(memDraft.isPinned),
        refreshRecall: Boolean(memDraft.refreshRecall),
      },
      '记忆已更新',
      () => {
        setEditingMemId(null)
        setMemDraft(null)
      },
    )
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 10 } },
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      ...CLARITY_FILTER_OPTIONS.map((option) =>
        h(
          'button',
          {
            key: option.id,
            type: 'button',
            className: clarityFilter === option.id ? 'btn-primary text-xs' : 'btn-glass text-xs',
            style: { padding: '4px 10px', borderRadius: 999 },
            onClick: () => setClarityFilter(option.id),
          },
          option.label,
        ),
      ),
    ),
    filteredMemories.length === 0
      ? h(
          'div',
          { className: 'rounded-xl bg-theme-item text-theme-muted text-sm', style: { padding: 24, textAlign: 'center' } },
          '当前没有符合条件的活跃记忆。',
        )
      : h(
          'div',
          { style: { display: 'grid', gap: 10 } },
          ...filteredMemories.map((memory) => {
            if (editingMemId === memory.id && memDraft) {
              return h(MemoryEditorForm, {
                key: memory.id,
                draft: memDraft,
                setDraft: setMemDraft,
                isBusy,
                onSave: saveEditMemory,
                onCancel: () => {
                  setEditingMemId(null)
                  setMemDraft(null)
                },
              })
            }
            const percent = Math.round((memory.retrievability ?? 0) * 100)
            const barColor =
              memory.clarity === 'vivid'
                ? COLORS.green
                : memory.clarity === 'hazy'
                  ? COLORS.amber
                  : COLORS.purple
            return h(
              'div',
              {
                key: memory.id,
                className: 'rounded-xl border border-theme-divider',
                style: { padding: 14, display: 'grid', gap: 8 },
              },
              h(
                'div',
                { style: ROW_BETWEEN_STYLE },
                h(
                  'div',
                  { style: ROW_STYLE },
                  memory.isPinned && h(PillBadge, { label: '📌 固定', tone: 'blue' }),
                  memory.scope === 'global' && h(PillBadge, { label: '🌐 全局', tone: 'purple' }),
                  memory.promotedToGlobalId &&
                    memory.scope !== 'global' &&
                    h(PillBadge, { label: '已升至全局', tone: 'purple' }),
                  h(PillBadge, {
                    label: `${getClarityLabel(memory.clarity)} ${percent}%`,
                    tone: getClarityTone(memory.clarity),
                  }),
                  h(PillBadge, {
                    label: MEMORY_TYPE_LABEL[memory.type] ?? memory.type,
                    tone: 'neutral',
                  }),
                  h(
                    'span',
                    { className: 'text-xs text-theme-muted' },
                    `稳定度 ${memory.stabilityHours}h · 召回 ${memory.recallCount} 次 · 重要度 ${memory.importance}/10${
                      memory.createdAt ? ` · ${formatShortTime(memory.createdAt)}` : ''
                    }`,
                  ),
                ),
                h(
                  'div',
                  { style: ROW_STYLE },
                  groupId !== GLOBAL_SCOPE_ID &&
                    !memory.promotedToGlobalId &&
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'btn-glass text-xs',
                        disabled: isBusy,
                        onClick: () =>
                          submitGroupAction(
                            '/api/luckygemini/memories/promote',
                            { memoryId: memory.id },
                            '已上升至全局记忆工作区',
                          ),
                      },
                      '升至全局',
                    ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass text-xs',
                      disabled: isBusy,
                      onClick: () => startEditMemory(memory),
                    },
                    '编辑',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass text-xs',
                      disabled: isBusy,
                      onClick: () =>
                        submitGroupAction(
                          '/api/luckygemini/memories/pin',
                          { memoryId: memory.id, isPinned: !memory.isPinned },
                          memory.isPinned ? '已取消固定' : '已永久固定',
                        ),
                    },
                    memory.isPinned ? '取消固定' : '固定',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass text-xs',
                      disabled: isBusy,
                      onClick: () =>
                        submitGroupAction(
                          '/api/luckygemini/memories/forget',
                          { memoryId: memory.id },
                          '已手动遗忘并归档',
                        ),
                    },
                    '遗忘归档',
                  ),
                  h(ConfirmActionButton, {
                    actionKey: `mem:${memory.id}`,
                    confirmKey,
                    setConfirmKey,
                    label: '删除',
                    isBusy,
                    onConfirm: () =>
                      submitGroupAction(
                        '/api/luckygemini/memories/delete',
                        { memoryId: memory.id },
                        '已彻底删除该条记忆',
                      ),
                  }),
                ),
              ),
              h('div', { className: 'text-sm text-theme', style: { lineHeight: 1.55 } }, memory.summary),
              memory.gist &&
                h('div', { className: 'text-xs text-theme-muted' }, `模糊印象：${memory.gist}`),
              ((memory.entities?.length ?? 0) > 0 ||
                (memory.participants?.length ?? 0) > 0 ||
                (memory.participantNames?.length ?? 0) > 0) &&
                h(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                  ...(memory.participants ?? []).map((uid) =>
                    h(PillBadge, { key: `qq:${uid}`, label: `QQ:${uid}`, tone: 'blue' }),
                  ),
                  ...(memory.participantNames ?? []).map((name) =>
                    h(PillBadge, { key: `p:${name}`, label: `@${name}`, tone: 'neutral' }),
                  ),
                  ...(memory.entities ?? []).map((entity) =>
                    h(PillBadge, { key: `e:${entity}`, label: `#${entity}`, tone: 'neutral' }),
                  ),
                ),
              h(
                'div',
                { style: { height: 5, borderRadius: 999, background: COLORS.trackBg, overflow: 'hidden' } },
                h('div', {
                  style: {
                    width: `${percent}%`,
                    height: '100%',
                    background: barColor,
                    transition: 'width 0.3s ease',
                  },
                }),
              ),
            )
          }),
        ),
  )
}

function MemberProfilesSubTab({
  profiles,
  profileFilter,
  editingProfileId,
  setEditingProfileId,
  profileDraft,
  setProfileDraft,
  isBusy,
  confirmKey,
  setConfirmKey,
  submitGroupAction,
}) {
  const filteredProfiles = useMemo(() => {
    const query = profileFilter.trim().toLowerCase()
    if (!query) return profiles
    return profiles.filter(
      (profile) =>
        (profile.userId ?? '').toLowerCase().includes(query) ||
        (profile.userNick ?? '').toLowerCase().includes(query) ||
        (profile.groupNick ?? '').toLowerCase().includes(query) ||
        (profile.displayName ?? '').toLowerCase().includes(query) ||
        (profile.aliases ?? []).some((alias) => alias.toLowerCase().includes(query)) ||
        (profile.traits ?? []).some((trait) => trait.toLowerCase().includes(query)) ||
        (profile.interests ?? []).some((interest) => interest.toLowerCase().includes(query)) ||
        (profile.notableFacts ?? []).some((fact) => fact.toLowerCase().includes(query)),
    )
  }, [profiles, profileFilter])

  const startEditProfile = (profile) => {
    setConfirmKey(null)
    setEditingProfileId(profile.userId)
    setProfileDraft({
      userId: profile.userId ?? '',
      userNick: profile.userNick ?? '',
      groupNick: profile.groupNick ?? '',
      displayName: profile.displayName ?? '',
      aliases: (profile.aliases ?? []).join(', '),
      traits: (profile.traits ?? []).join(', '),
      interests: (profile.interests ?? []).join(', '),
      notableFacts: (profile.notableFacts ?? []).join('\n'),
      familiarity: Number(profile.familiarity ?? 10),
      warmth: Number(profile.warmth ?? 0.1),
      interactionCount: String(profile.interactionCount ?? 0),
    })
  }

  const saveProfile = async () => {
    if (!profileDraft || !profileDraft.userId.trim()) return
    const isNew = editingProfileId === NEW_PROFILE_SENTINEL
    await submitGroupAction(
      '/api/luckygemini/profiles/save',
      {
        userId: profileDraft.userId.trim(),
        userNick: profileDraft.userNick.trim(),
        groupNick: profileDraft.groupNick.trim(),
        displayName: profileDraft.displayName.trim(),
        aliases: profileDraft.aliases,
        traits: profileDraft.traits,
        interests: profileDraft.interests,
        notableFacts: profileDraft.notableFacts,
        familiarity: Number(profileDraft.familiarity),
        warmth: Number(profileDraft.warmth),
        interactionCount: Number(profileDraft.interactionCount),
      },
      isNew ? '角色画像已创建' : '角色画像已更新',
      () => {
        setEditingProfileId(null)
        setProfileDraft(null)
      },
    )
  }

  return h(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 12 } },
    editingProfileId === NEW_PROFILE_SENTINEL &&
      profileDraft &&
      h(ProfileEditorCard, {
        key: NEW_PROFILE_SENTINEL,
        isNew: true,
        draft: profileDraft,
        setDraft: setProfileDraft,
        isBusy,
        onSave: saveProfile,
        onCancel: () => {
          setEditingProfileId(null)
          setProfileDraft(null)
        },
      }),
    filteredProfiles.length === 0 && editingProfileId !== NEW_PROFILE_SENTINEL
      ? h(
          'div',
          {
            className: 'rounded-xl bg-theme-item text-theme-muted text-sm',
            style: { padding: 24, textAlign: 'center', gridColumn: '1 / -1' },
          },
          profiles.length === 0
            ? '当前群暂无角色画像，群聊互动后会自动建立，也可以点击右上角「新增画像」手动创建。'
            : '没有匹配筛选条件的角色画像。',
        )
      : null,
    ...filteredProfiles.map((profile) => {
      if (editingProfileId === profile.userId && profileDraft) {
        return h(ProfileEditorCard, {
          key: profile.userId,
          isNew: false,
          draft: profileDraft,
          setDraft: setProfileDraft,
          isBusy,
          onSave: saveProfile,
          onCancel: () => {
            setEditingProfileId(null)
            setProfileDraft(null)
          },
        })
      }
      const warmth = formatWarmthBadge(profile.warmth)
      const profileLabel =
        profile.displayName || profile.groupNick || profile.userNick || profile.userId
      return h(
        'div',
        {
          key: profile.userId,
          className: 'rounded-xl border border-theme-divider',
          style: { padding: 14, display: 'grid', gap: 8, alignContent: 'start' },
        },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap', minWidth: 0 } },
            h('span', { className: 'font-semibold text-sm text-theme' }, `QQ:${profile.userId}`),
            profile.displayName &&
              profile.displayName !== profile.userId &&
              h('span', { className: 'text-xs text-theme-secondary' }, profile.displayName),
            profile.aliases?.length > 0 &&
              h('span', { className: 'text-xs text-theme-muted' }, `(曾用名: ${profile.aliases.join(' / ')})`),
          ),
          h(
            'div',
            { style: ROW_STYLE },
            h(PillBadge, { label: `熟悉度 ${Math.round(profile.familiarity)}/100`, tone: 'blue' }),
            h(PillBadge, { label: warmth.label, tone: warmth.tone }),
          ),
        ),
        h(
          'div',
          { className: 'text-xs text-theme-muted' },
          `用户昵称: ${profile.userNick || '（空）'} · 群昵称: ${profile.groupNick || '（空）'} · 互动 ${profile.interactionCount} 次${profile.updatedAt ? ` · 更新于 ${formatShortTime(profile.updatedAt)}` : ''}`,
        ),
        profile.traits?.length > 0 &&
          h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, `性格：${profile.traits.join('、')}`),
        profile.interests?.length > 0 &&
          h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, `兴趣：${profile.interests.join('、')}`),
        profile.notableFacts?.length > 0 &&
          h(
            'div',
            { className: 'text-xs text-theme-muted', style: { display: 'grid', gap: 3, lineHeight: 1.5 } },
            h('span', null, '关键记录：'),
            ...profile.notableFacts.map((fact, idx) =>
              h('div', { key: `${profile.userId}-f-${idx}` }, `• ${fact}`),
            ),
          ),
        !profile.traits?.length &&
          !profile.interests?.length &&
          !profile.notableFacts?.length &&
          h('div', { className: 'text-xs text-theme-muted' }, '暂无性格/兴趣/事实印象，点击下方「编辑画像」补充。'),
        h(
          'div',
          {
            style: {
              ...ROW_STYLE,
              justifyContent: 'flex-end',
              paddingTop: 6,
              borderTop: `1px solid ${COLORS.borderSubtle}`,
            },
          },
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: isBusy,
              onClick: () => startEditProfile(profile),
            },
            '编辑画像',
          ),
          h(ConfirmActionButton, {
            actionKey: `prof:${profile.userId}`,
            confirmKey,
            setConfirmKey,
            label: '删除画像',
            isBusy,
            onConfirm: () =>
              submitGroupAction(
                '/api/luckygemini/profiles/delete',
                { userId: profile.userId },
                `已删除「${profileLabel}」的角色画像`,
              ),
          }),
        ),
      )
    }),
  )
}

function CultureAndArchiveSubTab({
  groupId,
  cultureList,
  archivedList,
  isBusy,
  confirmKey,
  setConfirmKey,
  submitGroupAction,
}) {
  const [newCultureNote, setNewCultureNote] = useState('')
  const [editingCultureIdx, setEditingCultureIdx] = useState(-1)
  const [editingCultureText, setEditingCultureText] = useState('')

  useEffect(() => {
    setEditingCultureIdx(-1)
    setEditingCultureText('')
  }, [groupId])

  const saveCultureList = async (items, okMessage) => {
    await submitGroupAction('/api/luckygemini/culture/update', { items }, okMessage, () => {
      setEditingCultureIdx(-1)
      setEditingCultureText('')
    })
  }

  const addCultureNote = async () => {
    const trimmed = newCultureNote.trim()
    if (!trimmed) return
    const ok = await submitGroupAction(
      '/api/luckygemini/culture/update',
      { items: [...cultureList, trimmed] },
      '已添加群内氛围记录',
    )
    if (ok) setNewCultureNote('')
  }

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14, display: 'grid', gap: 10 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-sm text-theme', style: { margin: 0 } }, `群内氛围与梗 (${cultureList.length})`),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '这些氛围与常用梗会随动态记忆一起注入对话上下文。',
          ),
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 8 } },
        h('input', {
          type: 'text',
          value: newCultureNote,
          onChange: (event) => setNewCultureNote(event.target.value),
          onKeyDown: (event) => event.key === 'Enter' && addCultureNote(),
          placeholder: '添加一条群内文化 / 常用梗…',
          style: INPUT_STYLE,
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-xs',
            disabled: isBusy || !newCultureNote.trim(),
            onClick: addCultureNote,
            style: { flexShrink: 0 },
          },
          '添加',
        ),
      ),
      cultureList.length === 0
        ? h('div', { className: 'text-xs text-theme-muted', style: { padding: '8px 0' } }, '暂无记录的群内文化与梗。')
        : h(
            'div',
            { style: { display: 'grid', gap: 6 } },
            ...cultureList.map((note, idx) =>
              editingCultureIdx === idx
                ? h(
                    'div',
                    { key: `c-edit-${idx}`, style: { display: 'flex', gap: 6, alignItems: 'center' } },
                    h('input', {
                      type: 'text',
                      value: editingCultureText,
                      onChange: (event) => setEditingCultureText(event.target.value),
                      onKeyDown: (event) => {
                        if (event.key === 'Enter' && editingCultureText.trim()) {
                          const next = [...cultureList]
                          next[idx] = editingCultureText.trim()
                          saveCultureList(next, '已更新群内氛围记录')
                        }
                      },
                      style: INPUT_STYLE,
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'btn-primary text-xs',
                        disabled: isBusy || !editingCultureText.trim(),
                        onClick: () => {
                          const next = [...cultureList]
                          next[idx] = editingCultureText.trim()
                          saveCultureList(next, '已更新群内氛围记录')
                        },
                      },
                      '保存',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'btn-glass text-xs',
                        onClick: () => {
                          setEditingCultureIdx(-1)
                          setEditingCultureText('')
                        },
                      },
                      '取消',
                    ),
                  )
                : h(
                    'div',
                    {
                      key: `c-${idx}`,
                      className: 'rounded-lg bg-theme-item border border-theme-divider',
                      style: { padding: '8px 12px', ...ROW_BETWEEN_STYLE },
                    },
                    h('span', { className: 'text-xs text-theme', style: { flex: 1, lineHeight: 1.5 } }, note),
                    h(
                      'div',
                      { style: ROW_STYLE },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'btn-glass text-xs',
                          disabled: isBusy,
                          onClick: () => {
                            setEditingCultureIdx(idx)
                            setEditingCultureText(note)
                          },
                        },
                        '编辑',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'btn-glass text-xs text-red-500',
                          disabled: isBusy,
                          onClick: () => {
                            const next = cultureList.filter((_, index) => index !== idx)
                            saveCultureList(next, '已删除群内氛围记录')
                          },
                        },
                        '删除',
                      ),
                    ),
                  ),
            ),
          ),
    ),

    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14, display: 'grid', gap: 10 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-sm text-theme', style: { margin: 0 } }, `已遗忘归档 (${archivedList.length})`),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '自然衰减遗忘或手动归档的旧记忆可在此恢复为活跃记忆或彻底清除。',
          ),
        ),
        archivedList.length > 0 &&
          h(ConfirmActionButton, {
            actionKey: 'arch:all',
            confirmKey,
            setConfirmKey,
            label: '清空归档',
            isBusy,
            onConfirm: () =>
              submitGroupAction(
                '/api/luckygemini/memories/archive/delete',
                { clearAll: true },
                '已清空全部归档记忆',
              ),
          }),
      ),
      archivedList.length === 0
        ? h('div', { className: 'text-xs text-theme-muted', style: { padding: '8px 0' } }, '归档区为空。')
        : h(
            'div',
            { style: { display: 'grid', gap: 8 } },
            ...archivedList.map((archived) =>
              h(
                'div',
                {
                  key: `${archived.id}-${archived.forgottenAt}`,
                  className: 'rounded-lg bg-theme-item border border-theme-divider',
                  style: { padding: 10, display: 'grid', gap: 6 },
                },
                h(
                  'div',
                  { style: ROW_BETWEEN_STYLE },
                  h(
                    'div',
                    { style: ROW_STYLE },
                    h(PillBadge, {
                      label: MEMORY_TYPE_LABEL[archived.type] ?? archived.type,
                      tone: 'neutral',
                    }),
                    h(
                      'span',
                      { className: 'text-xs text-theme-muted' },
                      `归档于 ${formatShortTime(archived.forgottenAt)} · 曾召回 ${archived.recallCount} 次`,
                    ),
                  ),
                  h(
                    'div',
                    { style: ROW_STYLE },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'btn-glass text-xs',
                        disabled: isBusy,
                        onClick: () =>
                          submitGroupAction(
                            '/api/luckygemini/memories/archive/restore',
                            { memoryId: archived.id },
                            '已恢复为活跃记忆',
                          ),
                      },
                      '恢复记忆',
                    ),
                    h(ConfirmActionButton, {
                      actionKey: `arch:${archived.id}`,
                      confirmKey,
                      setConfirmKey,
                      label: '彻底删除',
                      isBusy,
                      onConfirm: () =>
                        submitGroupAction(
                          '/api/luckygemini/memories/archive/delete',
                          { memoryId: archived.id },
                          '已彻底删除归档记忆',
                        ),
                    }),
                  ),
                ),
                h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, archived.summary),
              ),
            ),
          ),
    ),
  )
}

function MemoryTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  const workspace = useMemoryWorkspace(ctx, reloadStatus)
  const [subTab, setSubTab] = useState('memories')
  const [filter, setFilter] = useState('')
  const [clarityFilter, setClarityFilter] = useState('all')
  const [profileFilter, setProfileFilter] = useState('')
  const [editingProfileId, setEditingProfileId] = useState(null)
  const [profileDraft, setProfileDraft] = useState(null)

  useEffect(() => {
    setEditingProfileId(null)
    setProfileDraft(null)
  }, [workspace.groupId])

  const startCreateProfile = () => {
    workspace.setConfirmKey(null)
    setSubTab('profiles')
    setEditingProfileId(NEW_PROFILE_SENTINEL)
    setProfileDraft({
      userId: '',
      userNick: '',
      groupNick: '',
      displayName: '',
      aliases: '',
      traits: '',
      interests: '',
      notableFacts: '',
      familiarity: 20,
      warmth: 0.1,
      interactionCount: '0',
    })
  }

  const memories = workspace.groupMemoryData?.memories ?? []
  const profiles = workspace.groupMemoryData?.profiles ?? []
  const archivedList = workspace.groupMemoryData?.archivedMemories ?? []
  const cultureList = workspace.groupMemoryData?.groupCulture ?? []

  return h(
    'div',
    { style: STACK_STYLE },
    h(WorkspaceHeaderBar, {
      groupDetails: workspace.groupDetails,
      groupId: workspace.groupId,
      setGroupId: workspace.setGroupId,
      stats: workspace.groupMemoryData?.stats,
      isBusy: workspace.isBusy,
      confirmKey: workspace.confirmKey,
      setConfirmKey: workspace.setConfirmKey,
      mergeTarget: workspace.mergeTarget,
      setMergeTarget: workspace.setMergeTarget,
      isMergeBoxOpen: workspace.isMergeBoxOpen,
      setIsMergeBoxOpen: workspace.setIsMergeBoxOpen,
      onRefresh: () =>
        workspace.loadGroups().then(() => workspace.groupId && workspace.loadGroupData(workspace.groupId)),
      submitGroupAction: workspace.submitGroupAction,
      onMergeWorkspace: workspace.handleMergeWorkspace,
      onDeleteWorkspace: workspace.handleDeleteWorkspace,
    }),

    workspace.groupId &&
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h(
            'div',
            { style: ROW_STYLE },
            h(
              'button',
              {
                type: 'button',
                className: subTab === 'memories' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => setSubTab('memories'),
              },
              `长期记忆 (${memories.length})`,
            ),
            h(
              'button',
              {
                type: 'button',
                className: subTab === 'profiles' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => setSubTab('profiles'),
              },
              `角色画像 (${profiles.length})`,
            ),
            h(
              'button',
              {
                type: 'button',
                className: subTab === 'archive' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => setSubTab('archive'),
              },
              `群氛围与归档 (${cultureList.length + archivedList.length})`,
            ),
          ),
          subTab === 'memories' &&
            h('input', {
              type: 'text',
              value: filter,
              onChange: (event) => setFilter(event.target.value),
              placeholder: '筛选记忆内容 / 实体 / 成员…',
              style: { ...INPUT_STYLE, width: 220 },
            }),
          subTab === 'profiles' &&
            h(
              'div',
              { style: ROW_STYLE },
              h('input', {
                type: 'text',
                value: profileFilter,
                onChange: (event) => setProfileFilter(event.target.value),
                placeholder: '筛选昵称 / QQ / 性格 / 兴趣…',
                style: { ...INPUT_STYLE, width: 210 },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'btn-primary text-xs',
                  disabled: workspace.isBusy,
                  onClick: startCreateProfile,
                },
                h(Icon, { name: 'plus', size: 13 }),
                '新增画像',
              ),
            ),
        ),

        subTab === 'memories' &&
          h(ActiveMemoriesSubTab, {
            groupId: workspace.groupId,
            memories,
            filter,
            clarityFilter,
            setClarityFilter,
            isBusy: workspace.isBusy,
            confirmKey: workspace.confirmKey,
            setConfirmKey: workspace.setConfirmKey,
            submitGroupAction: workspace.submitGroupAction,
          }),

        subTab === 'profiles' &&
          h(MemberProfilesSubTab, {
            profiles,
            profileFilter,
            editingProfileId,
            setEditingProfileId,
            profileDraft,
            setProfileDraft,
            isBusy: workspace.isBusy,
            confirmKey: workspace.confirmKey,
            setConfirmKey: workspace.setConfirmKey,
            submitGroupAction: workspace.submitGroupAction,
          }),

        subTab === 'archive' &&
          h(CultureAndArchiveSubTab, {
            groupId: workspace.groupId,
            cultureList,
            archivedList,
            isBusy: workspace.isBusy,
            confirmKey: workspace.confirmKey,
            setConfirmKey: workspace.setConfirmKey,
            submitGroupAction: workspace.submitGroupAction,
          }),
      ),

    h(CollapsibleSchemaSection, {
      title: '遗忘曲线阈值、提炼模式与记忆容量参数',
      schema,
      value: draft,
      onChange: (next) => patchDraft(() => next),
      errors,
      fields: ['memory'],
    }),
  )
}

// ── Tab 5: Sticker Library & Interactive Chat Settings ───────────────────────

function StickerLibrarySection({ ctx, reloadStatus }) {
  const [stickers, setStickers] = useState([])
  const [uploadName, setUploadName] = useState('')
  const [uploadEmotion, setUploadEmotion] = useState('开心')
  const [uploadTags, setUploadTags] = useState('')
  const [isUploading, setIsUploading] = useState(false)
  const [lightboxIdx, setLightboxIdx] = useState(-1)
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
    setIsUploading(true)
    try {
      const dataUrl = await readFile(file, true)
      const res = await ctx.api('/api/luckygemini/stickers/upload', {
        method: 'POST',
        body: {
          dataUrl,
          name: uploadName.trim() || file.name.replace(/\.[^.]+$/, ''),
          emotion: uploadEmotion.trim() || '通用',
          tags: uploadTags,
        },
      })
      ctx.toast(
        res.deduplicated ? '表情包已存在，已自动合并标签' : `已上传表情包「${res.entry.name}」`,
        'success',
      )
      setUploadName('')
      setUploadTags('')
      loadStickers()
      reloadStatus()
    } catch (err) {
      ctx.toast(getErrorMessage(err), 'error')
    } finally {
      setIsUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const removeSticker = async (stickerId) => {
    try {
      await ctx.api(`/api/luckygemini/stickers/${encodeURIComponent(stickerId)}`, { method: 'DELETE' })
      ctx.toast('已删除表情包', 'success')
      loadStickers()
      reloadStatus()
    } catch (err) {
      ctx.toast(getErrorMessage(err), 'error')
    }
  }

  const lightboxImages = useMemo(
    () =>
      stickers.map((sticker) => ({
        url: ctx.authUrl(`/api/luckygemini/stickers/file/${encodeURIComponent(sticker.id)}`),
        caption: `${sticker.name} [${sticker.emotion}] · ${sticker.tags.join(' / ')}`,
      })),
    [stickers, ctx],
  )

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'div',
        null,
        h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, `表情包库 (${stickers.length})`),
        h(
          'p',
          { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
          '模型会在觉得合适时按情绪与标签自动挑选表情包回复群友，也可在下方开启自动收录群友表情包。',
        ),
      ),
    ),
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, alignItems: 'center' } },
      h('input', {
        type: 'text',
        value: uploadName,
        onChange: (event) => setUploadName(event.target.value),
        placeholder: '表情包名称（可选）',
        style: INPUT_STYLE,
      }),
      h('input', {
        type: 'text',
        value: uploadEmotion,
        onChange: (event) => setUploadEmotion(event.target.value),
        placeholder: '情绪（如 开心/震惊/无语）',
        style: INPUT_STYLE,
      }),
      h('input', {
        type: 'text',
        value: uploadTags,
        onChange: (event) => setUploadTags(event.target.value),
        placeholder: '标签（逗号分隔，如 猫猫,摸鱼）',
        style: INPUT_STYLE,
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
        {
          type: 'button',
          className: 'btn-primary text-sm',
          disabled: isUploading,
          onClick: () => fileRef.current?.click(),
        },
        h(Icon, { name: 'upload', size: 14 }),
        isUploading ? '上传中…' : '选择图片上传',
      ),
    ),
    stickers.length === 0
      ? h(
          'div',
          { className: 'rounded-xl bg-theme-item text-theme-muted text-sm', style: { padding: 24, textAlign: 'center' } },
          '表情包库还是空的，上传几张常用梗图或开启「自动收录群友表情包」试试吧！',
        )
      : h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(135px, 1fr))', gap: 10 } },
          ...stickers.map((sticker, idx) =>
            h(
              'div',
              {
                key: sticker.id,
                className: 'rounded-xl bg-theme-item border border-theme-divider',
                style: { padding: 8, display: 'grid', gap: 6 },
              },
              h('img', {
                src: ctx.authUrl(`/api/luckygemini/stickers/file/${encodeURIComponent(sticker.id)}`),
                alt: sticker.name,
                onClick: () => setLightboxIdx(idx),
                style: {
                  width: '100%',
                  height: 96,
                  objectFit: 'contain',
                  borderRadius: 8,
                  cursor: 'zoom-in',
                  background: COLORS.surfaceSubtle,
                },
              }),
              h(
                'div',
                {
                  className: 'text-xs font-medium text-theme',
                  style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                },
                sticker.name,
              ),
              h(
                'div',
                { style: ROW_BETWEEN_STYLE },
                h(PillBadge, {
                  label: sticker.emotion || '通用',
                  tone: sticker.source === 'manual' ? 'blue' : 'neutral',
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'btn-glass text-xs text-red-500',
                    style: { padding: '2px 6px' },
                    onClick: () => removeSticker(sticker.id),
                  },
                  '删',
                ),
              ),
            ),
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

function InteractionTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  return h(
    'div',
    { style: STACK_STYLE },
    h(StickerLibrarySection, { ctx, reloadStatus }),
    h(CollapsibleSchemaSection, {
      title: '拟真水群双态（潜水/活跃）、动态心情与兴趣、分群工作区覆写与互动设置',
      defaultOpen: true,
      schema,
      value: draft,
      onChange: (next) => patchDraft(() => next),
      errors,
      fields: ['presence', 'affect', 'workspaces', 'chat'],
    }),
  )
}

// ── Tab 6: One-Click Migration & Backup ──────────────────────────────────────

const MIGRATION_SECTION_META = [
  { key: 'config', label: '主配置', desc: '人设、风格、水群、心境、记忆参数等' },
  { key: 'workspaces', label: '分群覆写与别名', desc: '各群独立配置及跨平台会话归并' },
  { key: 'memories', label: '动态记忆库', desc: '全局记忆、分群记忆、群友画像与归档' },
  { key: 'affect', label: '心情与兴趣状态', desc: '当前心情、群氛围与记忆回顾独白' },
  { key: 'personas', label: '人设预设文件', desc: 'personas/ 目录中的自定义 JSON 人设' },
  { key: 'lorebooks', label: '世界书文件', desc: 'lorebooks/ 目录中的 SillyTavern 世界书' },
  { key: 'stickers', label: '表情包库', desc: '表情包索引及所有图片文件' },
]

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDateTime(ts) {
  if (!ts) return '—'
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return String(ts)
  }
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function MigrationTab({ reloadStatus, isDirty, applyImportedConfig }) {
  const ctx = usePluginContext()
  const [summary, setSummary] = useState(null)
  const [loadingSummary, setLoadingSummary] = useState(false)

  // Export state
  const [exportSections, setExportSections] = useState(() =>
    MIGRATION_SECTION_META.map((item) => item.key),
  )
  const [compressExport, setCompressExport] = useState(true)
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [isSnapshotting, setIsSnapshotting] = useState(false)

  // Import state
  const fileInputRef = useRef(null)
  const [selectedFile, setSelectedFile] = useState(null)
  const [inspection, setInspection] = useState(null)
  const [inspectError, setInspectError] = useState('')
  const [isInspecting, setIsInspecting] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [importMode, setImportMode] = useState('replace')
  const [importSections, setImportSections] = useState([])
  const [preserveLocalPaths, setPreserveLocalPaths] = useState(true)
  const [isImporting, setIsImporting] = useState(false)
  const [importResult, setImportResult] = useState(null)

  // Local backup confirm state
  const [confirmKey, setConfirmKey] = useState(null)
  const [restoringFile, setRestoringFile] = useState('')

  const loadSummary = useCallback(async () => {
    setLoadingSummary(true)
    try {
      const data = await ctx.api('/api/luckygemini/migration/summary')
      setSummary(data)
    } catch (err) {
      ctx.toast(`读取迁移摘要失败：${getErrorMessage(err)}`, 'error')
    } finally {
      setLoadingSummary(false)
    }
  }, [ctx])

  useEffect(() => {
    loadSummary()
  }, [loadSummary])

  const toggleExportSection = (key) => {
    setExportSections((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    )
  }

  const toggleImportSection = (key) => {
    setImportSections((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    )
  }

  const handleExportDownload = async () => {
    if (exportSections.length === 0) {
      ctx.toast('请至少勾选一项要导出的内容', 'warning')
      return
    }
    setIsExporting(true)
    try {
      const res = await ctx.fetch('/api/luckygemini/migration/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sections: exportSections,
          includeSecrets,
          includeStickers: exportSections.includes('stickers'),
          compress: compressExport,
        }),
      })
      if (!res.ok) {
        let message = `HTTP ${res.status}`
        try {
          const payload = await res.json()
          if (payload?.message) message = payload.message
        } catch {
          // ignore non-json error body
        }
        throw new Error(message)
      }
      const blob = await res.blob()
      const headerFilename = res.headers.get('x-luckygemini-filename')
      const fallbackName = `luckygemini-backup.${compressExport ? 'lgbackup.json.gz' : 'lgbackup.json'}`
      triggerBlobDownload(blob, headerFilename || fallbackName)
      ctx.toast(
        `迁移包已导出下载（${formatFileSize(blob.size)}），可直接复制到其他设备导入`,
        'success',
      )
    } catch (err) {
      ctx.toast(`导出失败：${getErrorMessage(err)}`, 'error')
    } finally {
      setIsExporting(false)
    }
  }

  const handleCreateLocalSnapshot = async () => {
    setIsSnapshotting(true)
    try {
      const res = await ctx.api('/api/luckygemini/migration/backups/create', {
        method: 'POST',
        body: {
          includeSecrets: false,
          includeStickers: true,
          compress: true,
        },
      })
      ctx.toast(`已创建本地快照：${res.filename} (${formatFileSize(res.sizeBytes)})`, 'success')
      loadSummary()
    } catch (err) {
      ctx.toast(`创建本地快照失败：${getErrorMessage(err)}`, 'error')
    } finally {
      setIsSnapshotting(false)
    }
  }

  const inspectFile = async (file) => {
    if (!file) return
    setSelectedFile(file)
    setInspection(null)
    setInspectError('')
    setImportResult(null)
    setConfirmKey(null)
    setIsInspecting(true)
    try {
      const form = new FormData()
      form.append('file', file)
      const data = await ctx.api('/api/luckygemini/migration/inspect', {
        method: 'POST',
        body: form,
      })
      setInspection(data)
      setImportSections(Array.isArray(data.availableSections) ? data.availableSections : [])
    } catch (err) {
      setInspectError(getErrorMessage(err))
    } finally {
      setIsInspecting(false)
    }
  }

  const handleFileChange = (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) void inspectFile(file)
  }

  const handleDropFile = (event) => {
    event.preventDefault()
    setIsDragging(false)
    const file = event.dataTransfer?.files?.[0]
    if (file) void inspectFile(file)
  }

  const finishImportRefresh = async (res, label) => {
    if (res?.appliedConfig && applyImportedConfig) {
      const saved = await applyImportedConfig(res.appliedConfig)
      if (!saved) {
        ctx.toast('数据文件已导入，但主配置持久化未完成，请手动点击顶部「保存配置」', 'warning')
      }
    }
    setImportResult(res)
    reloadStatus()
    await loadSummary()
    ctx.toast(label, 'success')
  }

  const handleExecuteImport = async () => {
    if (!selectedFile || !inspection) return
    if (importSections.length === 0) {
      ctx.toast('请至少勾选一项要恢复的内容', 'warning')
      return
    }
    setIsImporting(true)
    setConfirmKey(null)
    try {
      const form = new FormData()
      form.append('file', selectedFile)
      form.append(
        'options',
        JSON.stringify({
          mode: importMode,
          sections: importSections,
          preserveLocalPaths,
          createAutoBackup: true,
        }),
      )
      const res = await ctx.api('/api/luckygemini/migration/import', {
        method: 'POST',
        body: form,
      })
      await finishImportRefresh(
        res,
        `迁移导入成功（${importMode === 'replace' ? '覆盖模式' : '合并模式'}）`,
      )
    } catch (err) {
      ctx.toast(`导入失败：${getErrorMessage(err)}`, 'error')
    } finally {
      setIsImporting(false)
    }
  }

  const handleRestoreLocalBackup = async (filename) => {
    setRestoringFile(filename)
    setConfirmKey(null)
    try {
      const res = await ctx.api('/api/luckygemini/migration/backups/restore', {
        method: 'POST',
        body: {
          filename,
          mode: 'replace',
          preserveLocalPaths: true,
          createAutoBackup: true,
        },
      })
      await finishImportRefresh(res, `已从本地快照 ${filename} 回滚恢复`)
    } catch (err) {
      ctx.toast(`回滚恢复失败：${getErrorMessage(err)}`, 'error')
    } finally {
      setRestoringFile('')
    }
  }

  const counts = summary?.counts ?? {
    groupMemories: 0,
    globalMemories: 0,
    totalActiveMemories: 0,
    totalProfiles: 0,
    workspaceOverrides: 0,
    scopeAliases: 0,
    personaFiles: 0,
    lorebookFiles: 0,
    stickers: 0,
  }
  const localBackups = summary?.localBackups ?? []

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 } },
      h(KpiCard, {
        icon: 'brain',
        label: '动态记忆与群友档案',
        value: `${counts.totalActiveMemories} 条`,
        sub: `全局 ${counts.globalMemories} · ${counts.groupMemories} 个群 · ${counts.totalProfiles} 份画像`,
      }),
      h(KpiCard, {
        icon: 'layers',
        label: '分群工作区覆写',
        value: `${counts.workspaceOverrides} 个群`,
        sub: `跨平台会话别名 ${counts.scopeAliases} 条`,
      }),
      h(KpiCard, {
        icon: 'book-open',
        label: '人设与世界书文件',
        value: `${counts.personaFiles + counts.lorebookFiles} 份`,
        sub: `人设 ${counts.personaFiles} · 世界书 ${counts.lorebookFiles}`,
      }),
      h(KpiCard, {
        icon: 'hard-drive',
        label: '表情包与本地快照',
        value: `${counts.stickers} 张`,
        sub: `本机自动快照 ${localBackups.length} 份`,
      }),
    ),

    // ── Section 1: One-Click Export ──
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 14 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '一键导出到其他设备'),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '将当前设备的全部配置、分群工作区、全局/群聊记忆、心境、人设、世界书与表情包打包为单个带 SHA-256 校验的迁移包文件。',
          ),
        ),
        h(
          'div',
          { style: ROW_STYLE },
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-sm',
              disabled: isSnapshotting || loadingSummary,
              onClick: handleCreateLocalSnapshot,
            },
            h(Icon, { name: 'save', size: 14 }),
            isSnapshotting ? '保存中…' : '存为本机快照',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-primary text-sm',
              disabled: isExporting || exportSections.length === 0,
              onClick: handleExportDownload,
            },
            h(Icon, { name: 'download', size: 14 }),
            isExporting ? '正在打包…' : '一键导出迁移包',
          ),
        ),
      ),

      isDirty &&
        h(
          'div',
          {
            className: 'rounded-lg bg-theme-item text-xs',
            style: { padding: '8px 12px', borderLeft: `3px solid ${COLORS.amber}` },
          },
          '提示：顶部存在尚未保存的配置修改；导出将基于当前已生效的配置，如需包含最新修改请先点击右上角「保存配置」。',
        ),

      h(
        'div',
        { style: STACK_SM_STYLE },
        h('span', { className: 'text-xs text-theme-muted' }, '导出包含模块（默认全选）'),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          ...MIGRATION_SECTION_META.map((item) => {
            const active = exportSections.includes(item.key)
            return h(
              'button',
              {
                key: item.key,
                type: 'button',
                className: active ? 'btn-primary text-xs' : 'btn-glass text-xs',
                style: { padding: '5px 11px', borderRadius: 999 },
                title: item.desc,
                onClick: () => toggleExportSection(item.key),
              },
              `${active ? '✓ ' : ''}${item.label}`,
            )
          }),
        ),
      ),

      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' } },
        h(
          'label',
          { className: 'text-xs text-theme-secondary', style: { display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: compressExport,
            onChange: (e) => setCompressExport(e.target.checked),
          }),
          '使用 Gzip 压缩 (.lgbackup.json.gz，体积更小，推荐)',
        ),
        h(
          'label',
          { className: 'text-xs text-theme-secondary', style: { display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: includeSecrets,
            onChange: (e) => setIncludeSecrets(e.target.checked),
          }),
          '包含敏感凭据（OpenAI 桥接 API Key、B 站 SESSDATA，默认脱敏排除）',
        ),
      ),
    ),

    // ── Section 2: One-Click Import ──
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 14 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '一键导入迁移包'),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '上传其他设备导出的 .lgbackup.json.gz 或 .lgbackup.json 文件，校验预览后一键恢复配置与记忆；导入前会自动为本机创建一份回滚快照。',
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-sm',
            disabled: isInspecting || isImporting,
            onClick: () => fileInputRef.current?.click(),
          },
          h(Icon, { name: 'upload', size: 14 }),
          selectedFile ? '重新选择文件' : '选择迁移包文件',
        ),
        h('input', {
          ref: fileInputRef,
          type: 'file',
          accept: '.gz,.json,.lgbackup.json,.lgbackup.json.gz,application/gzip,application/json',
          style: { display: 'none' },
          onChange: handleFileChange,
        }),
      ),

      h(
        'div',
        {
          onDragOver: (e) => {
            e.preventDefault()
            setIsDragging(true)
          },
          onDragLeave: () => setIsDragging(false),
          onDrop: handleDropFile,
          onClick: () => fileInputRef.current?.click(),
          className: 'rounded-xl bg-theme-item',
          style: {
            padding: '18px 16px',
            border: `1.5px dashed ${isDragging ? COLORS.green : COLORS.borderInput}`,
            background: isDragging ? COLORS.greenSoft : undefined,
            textAlign: 'center',
            cursor: 'pointer',
            display: 'grid',
            gap: 6,
          },
        },
        h(
          'div',
          { className: 'text-sm font-medium text-theme' },
          isInspecting
            ? '正在校验迁移包完整性…'
            : selectedFile
              ? `已选择：${selectedFile.name} (${formatFileSize(selectedFile.size)})`
              : '拖拽迁移包文件到这里，或点击选择文件',
        ),
        h(
          'div',
          { className: 'text-xs text-theme-muted' },
          '支持 .lgbackup.json.gz 与 .lgbackup.json（上限 64 MB），选择后先预览校验，不会立即覆盖本机数据',
        ),
      ),

      inspectError &&
        h(
          'div',
          {
            className: 'rounded-lg bg-theme-item text-xs',
            style: { padding: '10px 12px', borderLeft: `3px solid ${COLORS.red}`, color: COLORS.red },
          },
          `❌ 迁移包校验失败：${inspectError}`,
        ),

      inspection &&
        h(
          'div',
          {
            className: 'rounded-xl bg-theme-item border border-theme-divider',
            style: { padding: 14, display: 'grid', gap: 12 },
          },
          h(
            'div',
            { style: ROW_BETWEEN_STYLE },
            h(
              'div',
              { style: ROW_STYLE },
              h('strong', { className: 'text-sm text-theme' }, '迁移包校验通过'),
              h(PillBadge, { label: `v${inspection.pluginVersion}`, tone: 'blue' }),
              h(PillBadge, {
                label: inspection.checksumValid ? 'SHA-256 完整' : '无校验和',
                tone: 'green',
              }),
              h(PillBadge, {
                label: `${inspection.compressed ? 'Gzip' : 'JSON'} · ${formatFileSize(inspection.sizeBytes)}`,
                tone: 'neutral',
              }),
            ),
            h(
              'span',
              { className: 'text-xs text-theme-muted' },
              `导出时间：${formatDateTime(inspection.exportedAt)}`,
            ),
          ),

          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
            h(PillBadge, {
              label: `记忆 ${inspection.counts.totalActiveMemories} 条（全局 ${inspection.counts.globalMemories} / ${inspection.counts.groupMemories} 群）`,
              tone: 'purple',
            }),
            h(PillBadge, { label: `群友画像 ${inspection.counts.totalProfiles} 份`, tone: 'blue' }),
            h(PillBadge, {
              label: `群覆写 ${inspection.counts.workspaceOverrides} · 别名 ${inspection.counts.scopeAliases}`,
              tone: 'neutral',
            }),
            h(PillBadge, {
              label: `人设 ${inspection.counts.personaFiles} · 世界书 ${inspection.counts.lorebookFiles} · 表情包 ${inspection.counts.stickers}`,
              tone: 'neutral',
            }),
          ),

          inspection.warnings?.length > 0 &&
            h(
              'div',
              {
                className: 'rounded-lg text-xs',
                style: {
                  padding: '8px 10px',
                  background: COLORS.amberTint,
                  color: COLORS.amberDark,
                  display: 'grid',
                  gap: 4,
                },
              },
              ...inspection.warnings.map((msg, idx) => h('div', { key: idx }, `⚠ ${msg}`)),
            ),

          h(
            'div',
            { style: STACK_SM_STYLE },
            h('span', { className: 'text-xs text-theme-muted' }, '导入模式'),
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
              h(
                'button',
                {
                  type: 'button',
                  className: importMode === 'replace' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                  onClick: () => setImportMode('replace'),
                },
                '覆盖迁移（推荐用于新设备一键还原）',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: importMode === 'merge' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                  onClick: () => setImportMode('merge'),
                },
                '智能合并（保留本机记忆并去重合并）',
              ),
            ),
          ),

          h(
            'div',
            { style: STACK_SM_STYLE },
            h('span', { className: 'text-xs text-theme-muted' }, '选择要恢复的数据项'),
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
              ...MIGRATION_SECTION_META.filter((item) =>
                inspection.availableSections.includes(item.key),
              ).map((item) => {
                const active = importSections.includes(item.key)
                return h(
                  'button',
                  {
                    key: item.key,
                    type: 'button',
                    className: active ? 'btn-primary text-xs' : 'btn-glass text-xs',
                    style: { padding: '5px 11px', borderRadius: 999 },
                    onClick: () => toggleImportSection(item.key),
                  },
                  `${active ? '✓ ' : ''}${item.label}`,
                )
              }),
            ),
          ),

          h(
            'label',
            { className: 'text-xs text-theme-secondary', style: { display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: preserveLocalPaths,
              onChange: (e) => setPreserveLocalPaths(e.target.checked),
            }),
            '保留本机路径字段（agy.binaryPath、自定义人设/世界书目录；跨 Windows/Linux/macOS 迁移建议勾选）',
          ),

          h(
            'div',
            { style: ROW_BETWEEN_STYLE },
            h(
              'span',
              { className: 'text-xs text-theme-muted' },
              '导入前会自动在 backups/ 创建本机当前数据的回滚快照',
            ),
            h(ConfirmActionButton, {
              actionKey: 'execute-import',
              confirmKey,
              setConfirmKey,
              label: isImporting ? '正在导入…' : '一键导入并生效',
              confirmLabel: importMode === 'replace' ? '确认覆盖并导入' : '确认合并导入',
              icon: 'upload',
              isBusy: isImporting || importSections.length === 0,
              isDanger: importMode === 'replace',
              onConfirm: handleExecuteImport,
            }),
          ),
        ),

      importResult &&
        h(
          'div',
          {
            className: 'rounded-lg bg-theme-item text-xs',
            style: {
              padding: '10px 12px',
              borderLeft: `3px solid ${COLORS.green}`,
              display: 'grid',
              gap: 4,
            },
          },
          h(
            'strong',
            { style: { color: COLORS.green } },
            `✅ 迁移导入完成（${importResult.mode === 'replace' ? '覆盖模式' : '合并模式'}）`,
          ),
          h(
            'div',
            { className: 'text-theme-secondary' },
            `主配置：${importResult.summary.configUpdated ? '已更新并热生效' : '未修改'} · 记忆：${importResult.summary.totalMemories} 条 / ${importResult.summary.totalProfiles} 份画像（${importResult.summary.memoryGroups} 个群） · 群覆写：${importResult.summary.workspaceGroups} · 人设：${importResult.summary.personaFiles} · 世界书：${importResult.summary.lorebookFiles} · 表情包：+${importResult.summary.stickersImported}${importResult.summary.stickersDeduplicated > 0 ? `（去重 ${importResult.summary.stickersDeduplicated}）` : ''}`,
          ),
          importResult.autoBackupFilename &&
            h(
              'div',
              { className: 'text-theme-muted' },
              `已自动保留导入前回滚快照：${importResult.autoBackupFilename}`,
            ),
        ),
    ),

    // ── Section 3: Local Auto-Backups & Rollback ──
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 12 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '本机备份快照与一键回滚'),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '每次执行导入前会自动保存快照（自动保留最近 8 份）；也可通过聊天指令 /lg backup 快速生成。',
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-xs',
            disabled: loadingSummary,
            onClick: loadSummary,
          },
          h(Icon, { name: 'refresh-cw', size: 13 }),
          '刷新列表',
        ),
      ),

      localBackups.length === 0
        ? h(
            'div',
            { className: 'text-xs text-theme-muted', style: { padding: '8px 0' } },
            '暂无本地快照文件。点击上方「存为本机快照」或执行一次导入后会自动出现在此处。',
          )
        : h(
            'div',
            { style: STACK_SM_STYLE },
            ...localBackups.map((item) =>
              h(
                'div',
                {
                  key: item.filename,
                  className: 'rounded-lg bg-theme-item border border-theme-divider',
                  style: { padding: '10px 12px', ...ROW_BETWEEN_STYLE },
                },
                h(
                  'div',
                  { style: { display: 'grid', gap: 3, minWidth: 0 } },
                  h(
                    'div',
                    { style: ROW_STYLE },
                    h('span', { className: 'text-xs font-medium text-theme', style: { wordBreak: 'break-all' } }, item.filename),
                    h(PillBadge, { label: formatFileSize(item.sizeBytes), tone: 'neutral' }),
                    item.filename.startsWith('pre-import-') &&
                      h(PillBadge, { label: '导入前自动保护', tone: 'amber' }),
                  ),
                  h('span', { className: 'text-xs text-theme-muted' }, formatDateTime(item.modifiedAt)),
                ),
                h(
                  'div',
                  { style: ROW_STYLE },
                  h(
                    'a',
                    {
                      href: ctx.authUrl(
                        `/api/luckygemini/migration/backups/download/${encodeURIComponent(item.filename)}`,
                      ),
                      download: item.filename,
                      className: 'btn-glass text-xs',
                      style: { textDecoration: 'none' },
                    },
                    h(Icon, { name: 'download', size: 13 }),
                    '下载',
                  ),
                  h(ConfirmActionButton, {
                    actionKey: `restore:${item.filename}`,
                    confirmKey,
                    setConfirmKey,
                    label: restoringFile === item.filename ? '恢复中…' : '回滚恢复',
                    confirmLabel: '确认回滚',
                    icon: 'rotate-ccw',
                    isBusy: Boolean(restoringFile),
                    isDanger: true,
                    onConfirm: () => handleRestoreLocalBackup(item.filename),
                  }),
                ),
              ),
            ),
          ),
    ),
  )
}

// ── Main Sidebar Page: LuckyGemini Workbench ─────────────────────────────────

const WORKBENCH_TABS = [
  { id: 'overview', label: '服务与能力', icon: 'sparkles' },
  { id: 'persona', label: '人设与风格', icon: 'user-round' },
  { id: 'lorebook', label: '世界书', icon: 'book-open' },
  { id: 'memory', label: '动态记忆库', icon: 'brain' },
  { id: 'interaction', label: '互动与表情包', icon: 'smile' },
  { id: 'migration', label: '迁移与备份', icon: 'hard-drive' },
]

const TAB_COMPONENTS = {
  overview: OverviewTab,
  persona: PersonaTab,
  lorebook: LorebookTab,
  memory: MemoryTab,
  interaction: InteractionTab,
  migration: MigrationTab,
}

function LuckyGeminiWorkbench() {
  const ctx = usePluginContext()
  const config = usePluginConfig()
  const [tab, setTab] = useState('overview')
  const [draft, setDraft] = useState(null)
  const [isDirty, setIsDirty] = useState(false)
  const [status, setStatus] = useState(null)

  useEffect(() => {
    if (config.value) {
      setDraft(config.value)
      setIsDirty(false)
    }
  }, [config.value])

  const reloadStatus = useCallback(() => {
    ctx.api('/api/luckygemini/status').then(setStatus, () => {})
  }, [ctx])

  useEffect(() => {
    reloadStatus()
  }, [reloadStatus])

  const patchDraft = useCallback((updater) => {
    setDraft((prev) => {
      if (!prev) return prev
      setIsDirty(true)
      return updater(prev)
    })
  }, [])

  const handleSave = async () => {
    if (!draft) return
    const ok = await config.save(draft, { message: 'LuckyGemini 配置已保存并热生效' })
    if (ok) {
      setIsDirty(false)
      cachedAis = { at: 0, promise: undefined }
      reloadStatus()
    }
  }

  const applyImportedConfig = useCallback(
    async (nextConfig) => {
      if (!nextConfig) return false
      setDraft(nextConfig)
      const ok = await config.save(nextConfig, { message: '迁移配置已同步保存并热生效' })
      if (ok) {
        setIsDirty(false)
        cachedAis = { at: 0, promise: undefined }
        reloadStatus()
      }
      return ok
    },
    [config, reloadStatus],
  )

  const ActiveTabComponent = TAB_COMPONENTS[tab] ?? InteractionTab

  return h(
    'div',
    { className: 'card', style: { padding: 22, display: 'grid', gap: 18 } },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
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
            { style: ROW_STYLE },
            h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0 } }, 'LuckyGemini 工作台'),
            isDirty && h(PillBadge, { label: '有未保存修改', tone: 'amber' }),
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
        { style: ROW_STYLE },
        isDirty &&
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-sm',
              onClick: () => {
                setDraft(config.value)
                setIsDirty(false)
              },
            },
            '撤销修改',
          ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-sm',
            disabled: config.saving || !isDirty,
            onClick: handleSave,
          },
          config.saving ? '保存中…' : '保存配置',
        ),
      ),
    ),

    h(TabBar, { tabs: WORKBENCH_TABS, active: tab, onSelect: setTab }),

    config.error
      ? h('p', { style: ERROR_TEXT_STYLE }, config.error)
      : !draft
        ? h(
            'div',
            { className: 'text-theme-muted text-sm', style: { padding: 24, textAlign: 'center' } },
            '正在载入配置…',
          )
        : h(ActiveTabComponent, {
            draft,
            patchDraft,
            schema: config.schema,
            errors: config.errors,
            status,
            reloadStatus,
            isDirty,
            applyImportedConfig,
          }),
  )
}

// ── Custom Config Dialog (replaces giant ungrouped modal in Plugin Manager) ──

const MODAL_TABS = [
  { id: 'agy', label: 'AGY 与能力', icon: 'cpu', fields: ['agy', 'bilibili'] },
  {
    id: 'chat',
    label: '群聊与分群活跃度',
    icon: 'messages-square',
    fields: ['presence', 'affect', 'workspaces', 'chat'],
  },
  { id: 'persona', label: '人设与风格', icon: 'user-round', fields: ['persona', 'style'] },
  { id: 'lorebook', label: '世界书', icon: 'book-open', fields: ['lorebook'] },
  { id: 'memory', label: '动态记忆', icon: 'brain', fields: ['memory'] },
  { id: 'bridge', label: 'OpenAI 桥接', icon: 'plug', fields: ['openaiBridge'] },
]

function TabbedConfigEditor({ value, onChange, schema, errors }) {
  const ctx = usePluginContext()
  const [tab, setTab] = useState('agy')
  const active = MODAL_TABS.find((item) => item.id === tab) ?? MODAL_TABS[0]
  const patchValue = useCallback(
    (updater) => {
      if (value) onChange(updater(value))
    },
    [value, onChange],
  )

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'div',
      {
        className: 'rounded-xl bg-theme-item border border-theme-divider',
        style: { padding: '10px 14px', ...ROW_BETWEEN_STYLE },
      },
      h('span', { className: 'text-xs text-theme-secondary' }, '想要可视化管理记忆库、测试世界书触发或上传表情包？'),
      h(
        'a',
        { href: ctx.pageHref('workbench'), className: 'btn-glass text-xs', style: { textDecoration: 'none' } },
        '打开 LuckyGemini 工作台 →',
      ),
    ),
    h(TabBar, { tabs: MODAL_TABS, active: tab, onSelect: setTab }),
    tab === 'persona'
      ? h(PersonaTab, { draft: value, patchDraft: patchValue, schema, errors })
      : tab === 'memory'
        ? h(MemoryTab, { draft: value, patchDraft: patchValue, schema, errors })
        : h(SchemaForm, { schema, value, onChange, errors, fields: active.fields }),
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
      { style: ROW_BETWEEN_STYLE },
      h('span', { className: 'text-sm font-medium text-theme' }, status.service?.model || 'agy 默认模型'),
      h(PillBadge, { label: `${status.stats?.calls ?? 0} 次调用`, tone: 'blue' }),
    ),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      caps.webSearch && h(PillBadge, { label: '联网搜索', tone: 'green' }),
      caps.multimodal && h(PillBadge, { label: '原生多模态', tone: 'green' }),
      caps.bilibiliParse && h(PillBadge, { label: 'B站视频解析', tone: 'blue' }),
      caps.presenceMode && h(PillBadge, { label: '拟真双态水群', tone: 'blue' }),
      caps.affectMode && h(PillBadge, { label: '动态心情兴趣', tone: 'purple' }),
      caps.forwardMessages && h(PillBadge, { label: '合并转发', tone: 'purple' }),
      h(PillBadge, { label: `世界书 ${status.lorebooks?.length ?? 0}`, tone: 'neutral' }),
      h(PillBadge, { label: `表情包 ${status.stickersCount ?? 0}`, tone: 'neutral' }),
    ),
    h(
      'a',
      {
        href: ctx.pageHref('workbench'),
        className: 'btn-glass text-xs',
        style: { textAlign: 'center', textDecoration: 'none' },
      },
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
