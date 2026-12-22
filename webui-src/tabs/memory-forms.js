import { createElement as h } from 'react'
import { SelectInput } from '@luckylillia/plugin-sdk/webui'
import { FormField, PillBadge } from '../components.js'
import {
  CHECKBOX_LABEL_STYLE,
  INPUT_STYLE,
  ROW_BETWEEN_STYLE,
  ROW_STYLE,
  STACK_SM_STYLE,
  TEXTAREA_STYLE,
} from '../styles.js'

export const GLOBAL_SCOPE_ID = '__global__'
export const NEW_PROFILE_SENTINEL = '__new__'
export const HEX_SCOPE_REGEX = /^(?:group|direct|channel):[0-9A-F]{32}$/i

export const MEMORY_IMPORTANCE_MIN = 1
export const MEMORY_IMPORTANCE_MAX = 10
export const MEMORY_DEFAULT_IMPORTANCE = 8
export const MEMORY_PINNED_DEFAULT_IMPORTANCE = 10
export const MEMORY_EDIT_DEFAULT_IMPORTANCE = 7
export const MEMORY_STABILITY_MIN_HOURS = 6
export const MEMORY_STABILITY_MAX_HOURS = 8760
export const MEMORY_DEFAULT_STABILITY_HOURS = 72

export const PROFILE_FAMILIARITY_MIN = 0
export const PROFILE_FAMILIARITY_MAX = 100
export const PROFILE_NEW_DEFAULT_FAMILIARITY = 20
export const PROFILE_EDIT_DEFAULT_FAMILIARITY = 10
export const PROFILE_AFFINITY_MIN = 0
export const PROFILE_AFFINITY_MAX = 100
export const PROFILE_DEFAULT_AFFINITY = 50
export const PROFILE_WARMTH_MIN = -1
export const PROFILE_WARMTH_MAX = 1
export const PROFILE_WARMTH_STEP = 0.05
export const PROFILE_DEFAULT_WARMTH = 0

const WARMTH_THRESHOLDS = {
  close: 0.45,
  friendly: 0.1,
  distant: -0.3,
}

const AFFINITY_BADGE_TIERS = [
  { min: 95, label: '灵魂羁绊', tone: 'purple' },
  { min: 85, label: '挚友·偏爱', tone: 'purple' },
  { min: 70, label: '亲近·熟络', tone: 'green' },
  { min: 55, label: '友善', tone: 'blue' },
  { min: 45, label: '中性', tone: 'neutral' },
  { min: 30, label: '微冷', tone: 'amber' },
  { min: 15, label: '戒备', tone: 'red' },
  { min: 0, label: '排斥', tone: 'red' },
]

export const MEMORY_TYPE_OPTIONS = [
  { value: 'fact', label: '事实 (fact)' },
  { value: 'episode', label: '片段 (episode)' },
  { value: 'preference', label: '偏好 (preference)' },
  { value: 'inside_joke', label: '群梗 (inside_joke)' },
  { value: 'relationship', label: '关系 (relationship)' },
  { value: 'event', label: '事件 (event)' },
  { value: 'commitment', label: '约定 (commitment)' },
  { value: 'reflection', label: '感悟 (reflection)' },
]

export const MEMORY_TYPE_LABEL = Object.fromEntries(
  MEMORY_TYPE_OPTIONS.map((option) => [option.value, option.label.split(' ')[0]]),
)

export const CLARITY_FILTER_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'vivid', label: '清晰' },
  { id: 'hazy', label: '模糊' },
  { id: 'dormant', label: '沉睡' },
  { id: 'pinned', label: '📌 仅固定' },
]

export function getClarityTone(clarity) {
  return clarity === 'vivid' ? 'green' : clarity === 'hazy' ? 'amber' : 'purple'
}

export function getClarityLabel(clarity) {
  return clarity === 'vivid' ? '清晰' : clarity === 'hazy' ? '模糊' : '沉睡'
}

/** Resolves a profile's unified 0..100 affinity score from `affinity` or legacy `warmth`. */
export function resolveUiProfileAffinity(profile) {
  if (typeof profile?.effectiveAffinity === 'number' && Number.isFinite(profile.effectiveAffinity)) {
    return Math.round(profile.effectiveAffinity * 10) / 10
  }
  if (typeof profile?.affinity === 'number' && Number.isFinite(profile.affinity)) {
    return Math.round(profile.affinity * 10) / 10
  }
  const warmth = Number(profile?.warmth ?? 0)
  return Math.max(0, Math.min(100, Math.round((50 + warmth * 50) * 10) / 10))
}

/** Maps a unified 0..100 affinity score to its display badge label and tone. */
export function formatAffinityBadge(affinity) {
  const numeric = Math.max(0, Math.min(100, Number.isFinite(Number(affinity)) ? Number(affinity) : 50))
  const tier = AFFINITY_BADGE_TIERS.find((item) => numeric >= item.min) ?? AFFINITY_BADGE_TIERS[AFFINITY_BADGE_TIERS.length - 1]
  return {
    label: `好感 ${Math.round(numeric * 10) / 10}/${PROFILE_AFFINITY_MAX} · ${tier.label}`,
    shortTier: tier.label,
    tone: tier.tone,
  }
}

/** Maps a member warmth score (`-1..+1`) to its display badge label and color tone. */
export function formatWarmthBadge(warmth) {
  const numeric = Number(warmth ?? 0)
  const signed = numeric > 0 ? `+${numeric.toFixed(2)}` : numeric.toFixed(2)
  if (numeric >= WARMTH_THRESHOLDS.close) return { label: `亲近 ${signed}`, tone: 'green' }
  if (numeric >= WARMTH_THRESHOLDS.friendly) return { label: `友好 ${signed}`, tone: 'blue' }
  if (numeric <= WARMTH_THRESHOLDS.distant) return { label: `疏离 ${signed}`, tone: 'red' }
  return { label: `中性 ${signed}`, tone: 'neutral' }
}

/** Inline editor form for updating an active memory node. */
export function MemoryEditorForm({ draft, setDraft, isBusy, onSave, onCancel }) {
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
        onChange: (event) =>
          setDraft((currentDraft) => ({ ...currentDraft, summary: event.target.value })),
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
        onChange: (event) =>
          setDraft((currentDraft) => ({ ...currentDraft, gist: event.target.value })),
        placeholder: '如：隐约记得小明周末打算去爬山…',
        style: INPUT_STYLE,
      }),
    ),
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },
      h(
        FormField,
        { label: '记忆类型', isLabelElement: false },
        h(SelectInput, {
          value: draft.type,
          options: MEMORY_TYPE_OPTIONS,
          onChange: (type) => setDraft((currentDraft) => ({ ...currentDraft, type })),
        }),
      ),
      h(
        FormField,
        { label: `重要度 (${MEMORY_IMPORTANCE_MIN}–${MEMORY_IMPORTANCE_MAX})` },
        h('input', {
          type: 'number',
          min: MEMORY_IMPORTANCE_MIN,
          max: MEMORY_IMPORTANCE_MAX,
          value: draft.importance,
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, importance: event.target.value })),
          style: INPUT_STYLE,
        }),
      ),
      h(
        FormField,
        { label: '记忆稳定度 (小时)' },
        h('input', {
          type: 'number',
          min: MEMORY_STABILITY_MIN_HOURS,
          max: MEMORY_STABILITY_MAX_HOURS,
          step: 1,
          value: draft.stabilityHours,
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, stabilityHours: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, entities: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, participants: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, participantNames: event.target.value })),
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
        { className: 'text-xs text-theme-secondary', style: CHECKBOX_LABEL_STYLE },
        h('input', {
          type: 'checkbox',
          checked: draft.isPinned,
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, isPinned: event.target.checked })),
        }),
        '永久固定（不会自然遗忘）',
      ),
      h(
        'label',
        { className: 'text-xs text-theme-secondary', style: CHECKBOX_LABEL_STYLE },
        h('input', {
          type: 'checkbox',
          checked: draft.refreshRecall,
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, refreshRecall: event.target.checked })),
        }),
        '刷新记忆热度（重置遗忘计时，立即恢复清晰）',
      ),
    ),
  )
}

/** Inline card form for creating or editing a member character profile. */
export function ProfileEditorCard({ isNew, draft, setDraft, isBusy, onSave, onCancel }) {
  const affinityInfo = formatAffinityBadge(draft.affinity)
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
            onChange: (event) =>
              setDraft((currentDraft) => ({ ...currentDraft, userId: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, userNick: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, groupNick: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, displayName: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, aliases: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, interactionCount: event.target.value })),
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
          h('span', { className: 'text-xs text-theme-muted' }, `熟悉度 (${PROFILE_FAMILIARITY_MIN}–${PROFILE_FAMILIARITY_MAX})`),
          h(PillBadge, {
            label: `${Math.round(Number(draft.familiarity) || 0)}/${PROFILE_FAMILIARITY_MAX}`,
            tone: 'blue',
          }),
        ),
        h('input', {
          type: 'range',
          min: PROFILE_FAMILIARITY_MIN,
          max: PROFILE_FAMILIARITY_MAX,
          step: 1,
          value: Number(draft.familiarity) || 0,
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, familiarity: Number(event.target.value) })),
          style: { width: '100%' },
        }),
      ),
      h(
        'label',
        { style: STACK_SM_STYLE },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h('span', { className: 'text-xs text-theme-muted' }, `好感度 (${PROFILE_AFFINITY_MIN}–${PROFILE_AFFINITY_MAX}，50 为中性零点)`),
          h(PillBadge, { label: affinityInfo.label, tone: affinityInfo.tone }),
        ),
        h('input', {
          type: 'range',
          min: PROFILE_AFFINITY_MIN,
          max: PROFILE_AFFINITY_MAX,
          step: 1,
          value: Number(draft.affinity ?? PROFILE_DEFAULT_AFFINITY),
          onChange: (event) => {
            const nextAffinity = Number(event.target.value)
            const nextWarmth = Math.round(((nextAffinity - 50) / 50) * 100) / 100
            setDraft((currentDraft) => ({
              ...currentDraft,
              affinity: nextAffinity,
              warmth: nextWarmth,
            }))
          },
          style: { width: '100%' },
        }),
      ),
    ),
    h(
      FormField,
      { label: '关系定位 / 印象备注（可选，会随好感一起注入提示词）' },
      h('input', {
        type: 'text',
        value: draft.relationshipNote ?? '',
        onChange: (event) =>
          setDraft((currentDraft) => ({ ...currentDraft, relationshipNote: event.target.value })),
        placeholder: '如：经常一起吐槽新番和游戏的熟络好友',
        style: INPUT_STYLE,
      }),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, traits: event.target.value })),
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
          onChange: (event) =>
            setDraft((currentDraft) => ({ ...currentDraft, interests: event.target.value })),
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
        onChange: (event) =>
          setDraft((currentDraft) => ({ ...currentDraft, notableFacts: event.target.value })),
        placeholder: '每行写一条关于该成员的重要事实或背景…',
        style: { ...TEXTAREA_STYLE, minHeight: 86 },
      }),
    ),
  )
}
