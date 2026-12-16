import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { Icon, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { getErrorMessage, readBrowserFileAsText } from '../api.js'
import { CollapsibleSchemaSection, PillBadge } from '../components.js'
import {
  CARD_SECTION_STYLE,
  INPUT_STYLE,
  ROW_BETWEEN_STYLE,
  ROW_STYLE,
  STACK_SM_STYLE,
  STACK_STYLE,
} from '../styles.js'

const JSON_EXT_REGEX = /\.json$/i

function LorebookSimulatorSection({ ctx }) {
  const [testInput, setTestInput] = useState('')
  const [testOutput, setTestOutput] = useState(null)
  const [isTesting, setIsTesting] = useState(false)

  const runSimulator = async () => {
    if (!testInput.trim()) return
    setIsTesting(true)
    try {
      const response = await ctx.api('/api/luckygemini/lorebooks/test', {
        method: 'POST',
        body: { text: testInput },
      })
      setTestOutput(response)
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsTesting(false)
    }
  }

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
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

/** Tab 3: Mounted SillyTavern lorebooks, JSON importer, trigger simulator, and inline schema editor. */
export function LorebookTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  const [books, setBooks] = useState([])
  const fileInputRef = useRef(null)

  const loadBooks = useCallback(() => {
    ctx.api('/api/luckygemini/lorebooks').then((response) => setBooks(response?.books ?? []), () => {})
  }, [ctx])

  useEffect(() => {
    loadBooks()
  }, [loadBooks])

  const reloadBooks = async () => {
    try {
      const response = await ctx.api('/api/luckygemini/lorebooks/reload', { method: 'POST' })
      setBooks(response?.books ?? [])
      reloadStatus()
      ctx.toast(`热重载完成：${response.lorebooks} 本世界书`, 'success')
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    }
  }

  const handleImport = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      const content = await readBrowserFileAsText(file)
      const response = await ctx.api('/api/luckygemini/lorebooks/import', {
        method: 'POST',
        body: { filename: file.name.replace(JSON_EXT_REGEX, ''), content },
      })
      setBooks(response?.books ?? [])
      reloadStatus()
      ctx.toast(`已挂载世界书「${response.name}」(${response.entries} 条词条)`, 'success')
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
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
            ref: fileInputRef,
            type: 'file',
            accept: '.json,application/json',
            style: { display: 'none' },
            onChange: handleImport,
          }),
          h(
            'button',
            { type: 'button', className: 'btn-glass text-sm', onClick: () => fileInputRef.current?.click() },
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
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ['lorebook'],
    }),
  )
}
