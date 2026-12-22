import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { Icon, SchemaForm, usePluginConfig, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { AiField, AiModelField } from './ai-fields.js'
import { invalidateAisCache } from './api.js'
import { PillBadge, TabBar } from './components.js'
import { ERROR_TEXT_STYLE, ROW_BETWEEN_STYLE, ROW_STYLE, STACK_STYLE } from './styles.js'
import { InteractionTab } from './tabs/interaction.js'
import { LorebookTab } from './tabs/lorebook.js'
import { MemoryTab } from './tabs/memory.js'
import { MigrationTab } from './tabs/migration.js'
import { OverviewTab } from './tabs/overview.js'
import { PersonaTab } from './tabs/persona.js'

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

function LuckyGeminiWorkbench() {
  const ctx = usePluginContext()
  const config = usePluginConfig()
  const [tab, setTab] = useState('overview')
  const [draft, setDraft] = useState(null)
  const [isDirty, setIsDirty] = useState(false)
  const [status, setStatus] = useState(null)
  const hasDraftRef = useRef(false)
  hasDraftRef.current = Boolean(draft)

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
    if (!hasDraftRef.current) return
    setDraft((previousDraft) => (previousDraft ? updater(previousDraft) : previousDraft))
    setIsDirty(true)
  }, [])

  const handleSave = async () => {
    if (!draft) return
    const isSaved = await config.save(draft, { message: 'LuckyGemini 配置已保存并热生效' })
    if (isSaved) {
      setIsDirty(false)
      invalidateAisCache()
      reloadStatus()
    }
  }

  const applyImportedConfig = useCallback(
    async (nextConfig) => {
      if (!nextConfig) return false
      setDraft(nextConfig)
      const isSaved = await config.save(nextConfig, { message: '迁移配置已同步保存并热生效' })
      if (isSaved) {
        setIsDirty(false)
        invalidateAisCache()
        reloadStatus()
      }
      return isSaved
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

function TabbedConfigEditor({ value, onChange, schema, errors }) {
  const ctx = usePluginContext()
  const [tab, setTab] = useState('agy')
  const activeTab = MODAL_TABS.find((item) => item.id === tab) ?? MODAL_TABS[0]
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
        : h(SchemaForm, { schema, value, onChange, errors, fields: activeTab.fields }),
  )
}

function DashboardOverviewCard() {
  const ctx = usePluginContext()
  const [status, setStatus] = useState(null)

  useEffect(() => {
    ctx.api('/api/luckygemini/status').then(setStatus, () => {})
  }, [ctx])

  if (!status) {
    return h('div', { className: 'text-xs text-theme-muted' }, '正在读取 LuckyGemini 状态…')
  }

  const capabilities = status.capabilities ?? {}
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
      capabilities.webSearch && h(PillBadge, { label: '联网搜索', tone: 'green' }),
      capabilities.multimodal && h(PillBadge, { label: '原生多模态', tone: 'green' }),
      capabilities.bilibiliParse && h(PillBadge, { label: 'B站视频解析', tone: 'blue' }),
      capabilities.presenceMode && h(PillBadge, { label: '拟真双态水群', tone: 'blue' }),
      capabilities.affectMode && h(PillBadge, { label: '动态心情兴趣', tone: 'purple' }),
      capabilities.affinityMode && h(PillBadge, { label: '人际好感系统', tone: 'green' }),
      capabilities.forwardMessages && h(PillBadge, { label: '合并转发', tone: 'purple' }),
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

/** Registers LuckyGemini's WebUI config dialog, workbench page, dashboard card, and AI schema fields. */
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
