import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon, Lightbox, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { getErrorMessage, readBrowserFileAsDataUrl } from '../api.js'
import { CollapsibleSchemaSection, PillBadge } from '../components.js'
import {
  CARD_SECTION_STYLE,
  COLORS,
  INPUT_STYLE,
  ROW_BETWEEN_STYLE,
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

/** Tab 5: Sticker library gallery/uploader and interactive chat/presence/affect/workspace settings. */
export function InteractionTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  return h(
    'div',
    { style: STACK_STYLE },
    h(StickerLibrarySection, { ctx, reloadStatus }),
    h(CollapsibleSchemaSection, {
      title: '拟真水群双态（潜水/活跃）、动态心情与兴趣、分群工作区覆写与互动设置',
      isDefaultOpen: true,
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ['presence', 'affect', 'workspaces', 'chat'],
    }),
  )
}
