import { createElement as h, useMemo, useState } from 'react'
import { Icon, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { getErrorMessage, isBlockedClaudeModel } from '../api.js'
import { CollapsibleSchemaSection, KpiCard, ToggleCard } from '../components.js'
import { CARD_SECTION_STYLE, COLORS, ROW_BETWEEN_STYLE, ROW_STYLE, STACK_STYLE } from '../styles.js'

const DEFAULT_BILIBILI_MAX_QUALITY = 1080
const DEFAULT_BILIBILI_CACHE_TTL_DAYS = 3

/** Tab 1: AGY service health, model selector, capability toggles, and advanced service schema. */
export function OverviewTab({ draft, patchDraft, schema, errors, status, reloadStatus }) {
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
      const response = await ctx.api('/api/luckygemini/test', {
        method: 'POST',
        body: { model: agy.defaultModel || undefined },
      })
      setTestResult(response)
      ctx.toast(
        response.ok ? `连接正常 (${response.latency}ms)` : `测活失败：${response.error}`,
        response.ok ? 'success' : 'error',
      )
      reloadStatus()
    } catch (error) {
      ctx.toast(`测活请求失败：${getErrorMessage(error)}`, 'error')
    } finally {
      setIsTesting(false)
    }
  }

  const discoverModels = async () => {
    setIsDiscovering(true)
    try {
      const response = await ctx.api('/api/luckygemini/models', { method: 'POST' })
      const models = Array.isArray(response?.models) ? response.models : []
      setDiscoveredModels(models)
      if (models.length > 0) {
        patchDraft((currentDraft) => ({
          ...currentDraft,
          agy: {
            ...currentDraft.agy,
            models: [...new Set([...models, ...(currentDraft.agy.models ?? [])])],
          },
        }))
      }
      ctx.toast(`已从原生 agy-cli 获取 ${models.length} 个模型`, 'success')
    } catch (error) {
      ctx.toast(`拉取模型失败：${getErrorMessage(error)}`, 'error')
    } finally {
      setIsDiscovering(false)
    }
  }

  const modelChoices = useMemo(
    () =>
      [...new Set([...discoveredModels, ...(status?.service?.models ?? []), ...(agy.models ?? [])])].filter(
        (modelId) => Boolean(modelId) && !isBlockedClaudeModel(modelId),
      ),
    [discoveredModels, status, agy.models],
  )
  const isDefaultModelBlocked = isBlockedClaudeModel(agy.defaultModel)

  const isReactionBothEnabled = Boolean(chat.respondToReaction && chat.allowModelReactions)
  const isReactionPartiallyEnabled =
    Boolean(chat.respondToReaction) !== Boolean(chat.allowModelReactions)
  const reactionCardDesc = isReactionPartiallyEnabled
    ? `当前仅开启了${chat.respondToReaction ? '感知群友贴表情' : '模型主动贴表情'}；点击可一键同步开启双向互动`
    : '感知群友贴表情并在合适时让模型主动给消息贴表情'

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
      { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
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
      isDefaultModelBlocked &&
        h(
          'div',
          {
            className: 'rounded-lg bg-theme-item text-xs',
            style: {
              padding: '10px 12px',
              borderLeft: `3px solid ${COLORS.red}`,
            },
          },
          `🚫 当前配置的默认模型 "${agy.defaultModel}" 属于已阻断的 Claude / Anthropic 模型（MITNC-1.0 策略），请改选下方其他模型或留空。`,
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
            onClick: () =>
              patchDraft((currentDraft) => ({
                ...currentDraft,
                agy: { ...currentDraft.agy, defaultModel: '' },
              })),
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
              onClick: () =>
                patchDraft((currentDraft) => ({
                  ...currentDraft,
                  agy: { ...currentDraft.agy, defaultModel: modelId },
                })),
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
          isChecked: Boolean(agy.enableWebSearch),
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              agy: { ...currentDraft.agy, enableWebSearch: isEnabled },
            })),
        }),
        h(ToggleCard, {
          icon: 'image',
          title: '原生多模态识图与听语音',
          desc: '自动暂存 QQ 图片/表情包/语音(SILK/AMR 自动转码)/音视频并挂载给 agy-cli 直接理解',
          isChecked: Boolean(agy.enableMultimodal),
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              agy: { ...currentDraft.agy, enableMultimodal: isEnabled },
            })),
        }),
        h(ToggleCard, {
          icon: 'video',
          title: 'B 站视频解析缓存',
          desc: `解析聊天中的 B 站链接与小程序卡片，缓存最高 ${bilibili.maxQuality ?? DEFAULT_BILIBILI_MAX_QUALITY}P 视频（${bilibili.cacheTtlDays ?? DEFAULT_BILIBILI_CACHE_TTL_DAYS} 天）供 agy-cli 按需观看`,
          isChecked: bilibili.enabled !== false,
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              bilibili: { ...(currentDraft.bilibili ?? {}), enabled: isEnabled },
            })),
        }),
        h(ToggleCard, {
          icon: 'messages-square',
          title: '合并转发聊天记录读取',
          desc: '递归展开群聊合并转发卡片（含嵌套转发与附图）',
          isChecked: Boolean(chat.readForwardMessages),
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              chat: { ...currentDraft.chat, readForwardMessages: isEnabled },
            })),
        }),
        h(ToggleCard, {
          icon: 'hand',
          title: '戳一戳自然反馈',
          desc: '被群友或好友戳一戳时按人设回应，并可自然反戳回去',
          isChecked: Boolean(chat.respondToPoke),
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              chat: { ...currentDraft.chat, respondToPoke: isEnabled },
            })),
        }),
        h(ToggleCard, {
          icon: 'heart',
          title: '双向贴表情互动',
          desc: reactionCardDesc,
          isChecked: isReactionBothEnabled,
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              chat: {
                ...currentDraft.chat,
                respondToReaction: isEnabled,
                allowModelReactions: isEnabled,
              },
            })),
        }),
        h(ToggleCard, {
          icon: 'sticker',
          title: '主动表情包回复',
          desc: '允许模型在合适语境下从表情包库挑图回复群友',
          isChecked: Boolean(chat.allowModelStickers),
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              chat: { ...currentDraft.chat, allowModelStickers: isEnabled },
            })),
        }),
        h(ToggleCard, {
          icon: 'shield',
          title: '危险工具隔离锁',
          desc: '群聊对话期间禁止 agy-cli 执行主机命令与写文件',
          isChecked: agy.denyDangerousTools !== false,
          onToggle: (isEnabled) =>
            patchDraft((currentDraft) => ({
              ...currentDraft,
              agy: { ...currentDraft.agy, denyDangerousTools: isEnabled },
            })),
        }),
      ),
    ),

    h(CollapsibleSchemaSection, {
      title: '高级服务参数、B 站视频缓存 & 本地 OpenAI 桥接设置',
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ['agy', 'bilibili', 'openaiBridge'],
    }),
  )
}
