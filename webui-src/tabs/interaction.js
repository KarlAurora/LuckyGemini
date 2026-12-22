import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon, Lightbox, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { formatShortTime, getErrorMessage, readBrowserFileAsDataUrl } from '../api.js'
import { CollapsibleSchemaSection, PillBadge } from '../components.js'
import {
  CARD_SECTION_STYLE,
  COLORS,
  INPUT_STYLE,
  ROW_BETWEEN_STYLE,
  ROW_STYLE,
  STACK_STYLE,
} from '../styles.js'

const FILE_EXT_REGEX = /\.[^.]+$/
const DEFAULT_UPLOAD_EMOTION = '开心'
const FALLBACK_STICKER_EMOTION = '通用'

function StickerLibrarySection({ ctx, reloadStatus }) {
  const [stickers, setStickers] = useState([])
  const [uploadName, setUploadName] = useState('')
  const [uploadEmotion, setUploadEmotion] = useState(DEFAULT_UPLOAD_EMOTION)
  const [uploadTags, setUploadTags] = useState('')
  const [isUploading, setIsUploading] = useState(false)
  const [lightboxIndex, setLightboxIndex] = useState(-1)
  const fileInputRef = useRef(null)

  const loadStickers = useCallback(() => {
    ctx.api('/api/luckygemini/stickers').then((response) => setStickers(response?.stickers ?? []), () => {})
  }, [ctx])

  useEffect(() => {
    loadStickers()
  }, [loadStickers])

  const handleUpload = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    setIsUploading(true)
    try {
      const dataUrl = await readBrowserFileAsDataUrl(file)
      const response = await ctx.api('/api/luckygemini/stickers/upload', {
        method: 'POST',
        body: {
          dataUrl,
          name: uploadName.trim() || file.name.replace(FILE_EXT_REGEX, ''),
          emotion: uploadEmotion.trim() || FALLBACK_STICKER_EMOTION,
          tags: uploadTags,
        },
      })
      ctx.toast(
        response.deduplicated
          ? '表情包已存在，已自动合并标签'
          : `已上传表情包「${response.entry.name}」`,
        'success',
      )
      setUploadName('')
      setUploadTags('')
      loadStickers()
      reloadStatus()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const removeSticker = async (stickerId) => {
    try {
      await ctx.api(`/api/luckygemini/stickers/${encodeURIComponent(stickerId)}`, { method: 'DELETE' })
      ctx.toast('已删除表情包', 'success')
      loadStickers()
      reloadStatus()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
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
    { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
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
        ref: fileInputRef,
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
          onClick: () => fileInputRef.current?.click(),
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
          ...stickers.map((sticker, index) =>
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
                onClick: () => setLightboxIndex(index),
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
                  label: sticker.emotion || FALLBACK_STICKER_EMOTION,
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
    lightboxIndex >= 0 &&
      h(Lightbox, {
        images: lightboxImages,
        index: lightboxIndex,
        onIndex: setLightboxIndex,
        onClose: () => setLightboxIndex(-1),
      }),
  )
}

function MetricProgressBar({ label, value, color, badgeText, badgeTone = 'neutral' }) {
  const clamped = Math.max(0, Math.min(100, Number(value ?? 0)))
  return h(
    'div',
    { style: { display: 'grid', gap: 4 } },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h('span', { className: 'text-xs text-theme-secondary' }, label),
      h(PillBadge, { label: badgeText ?? `${Math.round(clamped * 10) / 10}/100`, tone: badgeTone }),
    ),
    h(
      'div',
      { style: { height: 6, borderRadius: 999, background: COLORS.trackBg, overflow: 'hidden' } },
      h('div', {
        style: {
          width: `${clamped}%`,
          height: '100%',
          background: color,
          transition: 'width 0.25s ease',
        },
      }),
    ),
  )
}

function LiveAffectSection({ ctx, status, reloadStatus }) {
  const affect = status?.affect
  const [isBusy, setIsBusy] = useState(false)
  const [globalMoodInput, setGlobalMoodInput] = useState('')
  const [globalInterestInput, setGlobalInterestInput] = useState('')

  useEffect(() => {
    if (affect?.global) {
      setGlobalMoodInput(String(Math.round(affect.global.mood ?? 55)))
      setGlobalInterestInput(String(Math.round(affect.global.interest ?? 50)))
    }
  }, [affect?.global?.mood, affect?.global?.interest])

  if (!affect) return null

  const applyGlobalAffect = async () => {
    const mood = Number(globalMoodInput)
    const interest = Number(globalInterestInput)
    if (!Number.isFinite(mood) && !Number.isFinite(interest)) return
    setIsBusy(true)
    try {
      await ctx.api('/api/luckygemini/affect/set', {
        method: 'POST',
        body: {
          targetGlobal: true,
          ...(Number.isFinite(mood) ? { mood } : {}),
          ...(Number.isFinite(interest) ? { interest } : {}),
        },
      })
      ctx.toast('已更新全局心情与发言兴致', 'success')
      reloadStatus?.()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsBusy(false)
    }
  }

  const triggerReflect = async (scopeId) => {
    setIsBusy(true)
    try {
      const response = await ctx.api('/api/luckygemini/affect/reflect', {
        method: 'POST',
        body: scopeId ? { scopeId } : {},
      })
      const thought = response?.result?.thought
      ctx.toast(thought ? `记忆回顾：${thought}` : '当前暂无可供回顾的长期记忆', thought ? 'success' : 'info')
      reloadStatus?.()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsBusy(false)
    }
  }

  const resetAffect = async (scopeId) => {
    setIsBusy(true)
    try {
      await ctx.api('/api/luckygemini/affect/reset', {
        method: 'POST',
        body: scopeId ? { scopeId } : {},
      })
      ctx.toast(scopeId ? `已重置 ${scopeId} 的心境为基准值` : '已重置全局及全部群聊心境为基准值', 'success')
      reloadStatus?.()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsBusy(false)
    }
  }

  const groups = Array.isArray(affect.groups) ? affect.groups : []
  const reflections = Array.isArray(affect.recentReflections) ? affect.recentReflections.slice(0, 4) : []

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'div',
        null,
        h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '实时心境、发言兴致与情绪刻度'),
        h(
          'p',
          { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
          '统一 0–100 刻度（50 基准，带边缘阻尼防止打满；成员好感度可在「动态记忆库 -> 角色画像」查看与微调）。',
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
            onClick: () => triggerReflect(),
          },
          h(Icon, { name: 'sparkles', size: 13 }),
          '触发记忆回顾',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-xs',
            disabled: isBusy,
            onClick: () => resetAffect(),
          },
          h(Icon, { name: 'rotate-ccw', size: 13 }),
          '重置全局基准',
        ),
      ),
    ),
    h(
      'div',
      {
        className: 'rounded-xl bg-theme-item border border-theme-divider',
        style: { padding: 12, display: 'grid', gap: 10 },
      },
      h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 } },
        h(MetricProgressBar, {
          label: '全局心情 (Global Mood)',
          value: affect.global?.mood ?? 55,
          color: COLORS.green,
          badgeText: `${affect.global?.mood ?? 55}/100 · ${affect.global?.vibe ?? '舒畅平和'}`,
          badgeTone: 'green',
        }),
        h(MetricProgressBar, {
          label: '全局发言兴致 (Global Interest)',
          value: affect.global?.interest ?? 50,
          color: COLORS.purple,
          badgeText: `${affect.global?.interest ?? 50}/100`,
          badgeTone: 'purple',
        }),
      ),
      h(
        'div',
        { style: { ...ROW_STYLE, flexWrap: 'wrap' } },
        h(
          'label',
          { className: 'text-xs text-theme-secondary', style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          '全局心情',
          h('input', {
            type: 'number',
            min: 0,
            max: 100,
            value: globalMoodInput,
            onChange: (event) => setGlobalMoodInput(event.target.value),
            style: { ...INPUT_STYLE, width: 68, padding: '4px 8px' },
          }),
        ),
        h(
          'label',
          { className: 'text-xs text-theme-secondary', style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          '全局兴致',
          h('input', {
            type: 'number',
            min: 0,
            max: 100,
            value: globalInterestInput,
            onChange: (event) => setGlobalInterestInput(event.target.value),
            style: { ...INPUT_STYLE, width: 68, padding: '4px 8px' },
          }),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-xs',
            disabled: isBusy,
            onClick: applyGlobalAffect,
          },
          '应用全局数值',
        ),
      ),
    ),
    groups.length > 0 &&
      h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10 } },
        ...groups.slice(0, 8).map((group) =>
          h(
            'div',
            {
              key: group.scopeId,
              className: 'rounded-xl border border-theme-divider',
              style: { padding: 12, display: 'grid', gap: 8 },
            },
            h(
              'div',
              { style: ROW_BETWEEN_STYLE },
              h(
                'span',
                { className: 'text-xs font-semibold text-theme' },
                group.groupName ? `${group.groupName} (${group.scopeId})` : group.scopeId,
              ),
              h(
                'div',
                { style: ROW_STYLE },
                h(PillBadge, { label: `倍率 ×${group.frequencyMultiplier}`, tone: 'blue' }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'btn-glass text-xs',
                    style: { padding: '2px 6px' },
                    disabled: isBusy,
                    onClick: () => resetAffect(group.scopeId),
                  },
                  '重置',
                ),
              ),
            ),
            h(MetricProgressBar, {
              label: `综合心情（本群 ${group.groupMood} · 氛围 ${group.atmosphere}）`,
              value: group.effectiveMood,
              color: COLORS.green,
              badgeText: `${group.effectiveMood} · ${group.moodLabel}`,
              badgeTone: group.effectiveMood >= 65 ? 'green' : group.effectiveMood < 35 ? 'red' : 'neutral',
            }),
            h(MetricProgressBar, {
              label: `综合兴致（本群 ${group.groupInterest}）`,
              value: group.effectiveInterest,
              color: COLORS.purple,
              badgeText: `${group.effectiveInterest} · ${group.interestLabel}`,
              badgeTone: group.effectiveInterest >= 65 ? 'purple' : group.effectiveInterest < 35 ? 'amber' : 'neutral',
            }),
          ),
        ),
      ),
    reflections.length > 0 &&
      h(
        'div',
        { className: 'text-xs text-theme-muted', style: { display: 'grid', gap: 3 } },
        h('span', { className: 'font-medium text-theme-secondary' }, '近期情绪波动与回忆日志：'),
        ...reflections.map((entry, idx) =>
          h(
            'div',
            { key: `ref-${entry.timestamp}-${idx}` },
            `• [${formatShortTime(entry.timestamp)} · ${entry.source}] ${entry.thought}`,
          ),
        ),
      ),
  )
}

/** Tab 5: Live affect monitor, sticker library gallery/uploader and interactive chat/presence/affect/workspace settings. */
export function InteractionTab({ draft, patchDraft, schema, errors, status, reloadStatus }) {
  const ctx = usePluginContext()
  return h(
    'div',
    { style: STACK_STYLE },
    h(LiveAffectSection, { ctx, status, reloadStatus }),
    h(StickerLibrarySection, { ctx, reloadStatus }),
    h(CollapsibleSchemaSection, {
      title: '拟真水群双态（潜水/活跃）、动态心情/兴致/好感、分群工作区覆写与互动设置',
      isDefaultOpen: true,
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ['presence', 'affect', 'workspaces', 'chat'],
    }),
  )
}
