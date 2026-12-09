import { h, internalOf, type Bot, type NeutralResource } from '@luckylillia/plugin-sdk'
import type { IncomingMediaRef } from '../media/staging.js'
import { describeEmojiId } from './emoji-catalog.js'

export interface ExtractedMessageContent {
  /** Human-readable text summary of the message */
  text: string
  /** Multimodal attachments (images, stickers, audio, video, files) including quoted & forwarded ones */
  media: IncomingMediaRef[]
  /** Unpacked quoted message text, if the user replied to a previous message */
  quoteText?: string
  /** Author name of the quoted message, if known */
  quoteAuthor?: string
  /** Unpacked merged forward chat transcript, if any */
  forwardTranscript?: string
  /** Number of messages unpacked from merged forwards */
  forwardMessageCount: number
  /** Whether the message contained stickers/memes */
  hasSticker: boolean
}

function isLikelyStickerAttrs(attrs: Record<string, any> | undefined): boolean {
  if (!attrs) return false
  const subType = Number(attrs.subType ?? attrs.sub_type ?? attrs.subtype ?? -1)
  if (subType === 1 || subType === 2 || subType === 11) return true
  const summary = String(attrs.summary ?? attrs.alt ?? '').toLowerCase()
  if (/表情|动画|贴纸|sticker|meme/.test(summary)) return true
  const emojiId = attrs.emojiId ?? attrs.emoji_id ?? attrs.packageId ?? attrs.package_id
  if (emojiId) return true
  return false
}

function extractInlineElementTextAndMedia(
  elements: h[],
  options: { selfId?: string; source?: string },
): { text: string; media: IncomingMediaRef[]; forwardNodes: h[]; quoteNodes: h[]; hasSticker: boolean } {
  const parts: string[] = []
  const media: IncomingMediaRef[] = []
  const forwardNodes: h[] = []
  const quoteNodes: h[] = []
  let hasSticker = false

  const visit = (nodes: h[]) => {
    for (const node of nodes) {
      if (node.type === 'text') {
        parts.push(String(node.attrs?.content ?? ''))
      } else if (node.type === 'at') {
        const id = String(node.attrs?.id ?? '')
        if (id && id === options.selfId) continue
        const name = node.attrs?.name ? String(node.attrs.name) : id
        if (name) parts.push(`@${name}`)
      } else if (node.type === 'img' || node.type === 'image' || node.type === 'mface' || node.type === 'marketface') {
        const attrs = node.attrs ?? {}
        const isSticker = node.type === 'mface' || node.type === 'marketface' || isLikelyStickerAttrs(attrs)
        if (isSticker) hasSticker = true
        const summary = String(attrs.summary ?? attrs.alt ?? attrs.title ?? '').trim()
        const url = String(attrs.src ?? attrs.url ?? attrs.path ?? '').trim() || undefined
        const fileId = String(attrs.file ?? attrs.file_id ?? attrs.id ?? '').trim() || undefined
        const label = summary || (isSticker ? '表情包' : '图片')
        parts.push(isSticker ? `[表情包:${label}]` : `[图片${summary ? `:${summary}` : ''}]`)
        if (url || fileId) {
          media.push({
            kind: isSticker ? 'sticker' : 'image',
            url,
            fileId,
            mime: typeof attrs.type === 'string' && attrs.type.includes('/') ? attrs.type : undefined,
            label,
            source: options.source,
          })
        }
      } else if (node.type === 'face') {
        const id = String(node.attrs?.id ?? '')
        const name = node.attrs?.name ? String(node.attrs.name) : id ? describeEmojiId(id) : '表情'
        parts.push(`[QQ表情:${name}]`)
      } else if (node.type === 'audio' || node.type === 'voice' || node.type === 'record') {
        const url = String(node.attrs?.src ?? node.attrs?.url ?? node.attrs?.path ?? '').trim() || undefined
        const fileId = String(node.attrs?.file ?? node.attrs?.id ?? '').trim() || undefined
        parts.push('[语音]')
        if (url || fileId) {
          media.push({ kind: 'audio', url, fileId, label: '语音消息', source: options.source })
        }
      } else if (node.type === 'video') {
        const url = String(node.attrs?.src ?? node.attrs?.url ?? node.attrs?.path ?? '').trim() || undefined
        const fileId = String(node.attrs?.file ?? node.attrs?.id ?? '').trim() || undefined
        parts.push('[视频]')
        if (url || fileId) {
          media.push({ kind: 'video', url, fileId, label: '视频消息', source: options.source })
        }
      } else if (node.type === 'file') {
        const name = String(node.attrs?.title ?? node.attrs?.name ?? '文件').trim()
        const url = String(node.attrs?.src ?? node.attrs?.url ?? node.attrs?.path ?? '').trim() || undefined
        const fileId = String(node.attrs?.file ?? node.attrs?.file_id ?? node.attrs?.id ?? '').trim() || undefined
        parts.push(`[文件:${name}]`)
        if (url || fileId) {
          media.push({ kind: 'file', url, fileId, label: name, source: options.source })
        }
      } else if (
        node.type === 'forward' ||
        (node.type === 'message' && (node.attrs?.forward !== undefined || Boolean(node.children?.some((c) => c.type === 'message'))))
      ) {
        forwardNodes.push(node)
        parts.push('[合并转发聊天记录]')
      } else if (node.type === 'quote') {
        quoteNodes.push(node)
      } else if (node.children?.length) {
        visit(node.children)
      }
    }
  }

  visit(elements)
  return {
    text: parts.join('').replace(/\s+/g, ' ').trim(),
    media,
    forwardNodes,
    quoteNodes,
    hasSticker,
  }
}

interface UnpackedForwardLine {
  sender: string
  time?: string
  content: string
  depth: number
}

export function parseOneBotSegmentsToElements(rawContent: unknown): h[] {
  if (typeof rawContent === 'string') {
    const converted = rawContent
      .replace(/\[CQ:image,([^\]]+)\]/g, (_, kv: string) => {
        const url = kv.match(/url=([^,\]]+)/)?.[1] ?? ''
        const file = kv.match(/file=([^,\]]+)/)?.[1] ?? ''
        const summary = kv.match(/summary=([^,\]]+)/)?.[1] ?? ''
        const subType = kv.match(/subType=([^,\]]+)/)?.[1] ?? ''
        return `<img src="${url}" file="${file}" summary="${summary}" subType="${subType}"/>`
      })
      .replace(/\[CQ:face,id=(\d+)[^\]]*\]/g, '<face id="$1"/>')
      .replace(/\[CQ:forward,id=([^,\]]+)[^\]]*\]/g, '<forward id="$1"/>')
    return h.parse(converted)
  }

  if (Array.isArray(rawContent)) {
    const out: h[] = []
    for (const seg of rawContent) {
      if (!seg || typeof seg !== 'object') continue
      const type = String((seg as any).type ?? '')
      const data = ((seg as any).data ?? {}) as Record<string, any>
      if (type === 'text') {
        out.push(h.text(String(data.text ?? '')))
      } else if (type === 'image') {
        out.push(
          h('img', {
            src: data.url ?? data.src ?? '',
            file: data.file ?? '',
            summary: data.summary ?? '',
            subType: data.subType ?? data.sub_type ?? '',
          }),
        )
      } else if (type === 'mface') {
        out.push(h('mface', { src: data.url ?? '', summary: data.summary ?? '商城表情', emojiId: data.emoji_id ?? '' }))
      } else if (type === 'face') {
        out.push(h('face', { id: String(data.id ?? '') }))
      } else if (type === 'at') {
        out.push(h('at', { id: String(data.qq ?? data.id ?? ''), name: data.name ?? '' }))
      } else if (type === 'forward') {
        out.push(h('forward', { id: String(data.id ?? data.resid ?? '') }))
      } else if (type === 'video') {
        out.push(h('video', { src: data.url ?? data.file ?? '' }))
      } else if (type === 'record') {
        out.push(h('audio', { src: data.url ?? data.file ?? '' }))
      }
    }
    return out
  }

  return []
}

async function unpackForwardNode(params: {
  node: h
  bot: Bot
  depth: number
  maxDepth: number
  maxMessages: number
  lines: UnpackedForwardLine[]
  media: IncomingMediaRef[]
}): Promise<void> {
  if (params.depth > params.maxDepth || params.lines.length >= params.maxMessages) return

  const childMessages = (params.node.children ?? []).filter((c) => c.type === 'message')
  if (childMessages.length > 0) {
    for (const msgNode of childMessages) {
      if (params.lines.length >= params.maxMessages) break
      const authorEl = msgNode.children?.find((c) => c.type === 'author')
      const sender =
        String(authorEl?.attrs?.name ?? authorEl?.attrs?.nickname ?? msgNode.attrs?.nickname ?? msgNode.attrs?.userId ?? '群友').trim()
      const contentChildren = (msgNode.children ?? []).filter((c) => c.type !== 'author')
      const extracted = extractInlineElementTextAndMedia(contentChildren, {
        source: `合并转发·${sender}`,
      })
      params.media.push(...extracted.media)
      if (extracted.text) {
        params.lines.push({ sender, content: extracted.text, depth: params.depth })
      }
      for (const nested of extracted.forwardNodes) {
        await unpackForwardNode({ ...params, node: nested, depth: params.depth + 1 })
      }
    }
    return
  }

  const forwardId = String(
    params.node.attrs?.id ?? params.node.attrs?.resid ?? params.node.attrs?.messageId ?? '',
  ).trim()
  if (!forwardId) return

  const internal = internalOf(params.bot, 'luckylillia')
  if (!internal?.getForwardMsg) return

  let res: any
  try {
    res = await internal.getForwardMsg({ id: forwardId, message_id: forwardId })
  } catch {
    return
  }

  const rawList: any[] = Array.isArray(res?.messages)
    ? res.messages
    : Array.isArray(res?.message)
      ? res.message
      : Array.isArray(res)
        ? res
        : []

  for (const item of rawList) {
    if (params.lines.length >= params.maxMessages) break
    const payload = item?.data && typeof item.data === 'object' ? item.data : item
    const sender = String(
      payload?.sender?.card ||
        payload?.sender?.nickname ||
        payload?.nickname ||
        payload?.name ||
        payload?.sender?.user_id ||
        payload?.user_id ||
        '群友',
    ).trim()
    const rawTime = Number(payload?.time ?? payload?.timestamp ?? 0)
    const timeStr =
      rawTime > 0
        ? new Date(rawTime < 1e12 ? rawTime * 1000 : rawTime).toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          })
        : undefined

    const rawMsgContent = payload?.content ?? payload?.message ?? payload?.raw_message
    const elements = parseOneBotSegmentsToElements(rawMsgContent)
    const extracted = extractInlineElementTextAndMedia(elements, {
      source: `合并转发·${sender}`,
    })
    params.media.push(...extracted.media)

    if (extracted.text) {
      params.lines.push({ sender, time: timeStr, content: extracted.text, depth: params.depth })
    }

    for (const nested of extracted.forwardNodes) {
      await unpackForwardNode({ ...params, node: nested, depth: params.depth + 1 })
    }
  }
}

/**
 * Extracts readable text, multimodal attachments (images/stickers/audio/video),
 * quoted message content/media, and recursively unpacked merged forward chat logs.
 */
export async function extractRichMessageContent(params: {
  elements: h[]
  bot: Bot
  selfId?: string
  channelId?: string
  quote?: NeutralResource
  readForwardMessages?: boolean
  maxForwardDepth?: number
  maxForwardMessages?: number
}): Promise<ExtractedMessageContent> {
  const base = extractInlineElementTextAndMedia(params.elements, { selfId: params.selfId })
  const media: IncomingMediaRef[] = [...base.media]
  const allForwardNodes: h[] = [...base.forwardNodes]
  let hasSticker = base.hasSticker

  // Unpack quoted / replied-to message (handles `<quote>` elements, `event.message.quote`, and `getMessage`/`getMsg` lookup!)
  let quoteText: string | undefined
  let quoteAuthor: string | undefined =
    typeof params.quote?.user?.nick === 'string' && params.quote.user.nick.trim()
      ? params.quote.user.nick.trim()
      : typeof params.quote?.user?.name === 'string' && params.quote.user.name.trim()
        ? params.quote.user.name.trim()
        : typeof params.quote?.member?.nick === 'string' && params.quote.member.nick.trim()
          ? params.quote.member.nick.trim()
          : undefined

  let quoteElements: h[] = []
  let quoteId: string | undefined =
    typeof params.quote?.id === 'string' && params.quote.id.trim() ? params.quote.id.trim() : undefined

  for (const qNode of base.quoteNodes) {
    if (!quoteId && qNode.attrs?.id) quoteId = String(qNode.attrs.id).trim()
    if (!quoteAuthor) {
      const authorEl = qNode.children?.find((c) => c.type === 'author')
      const candidate = authorEl?.attrs?.name ?? authorEl?.attrs?.nickname ?? qNode.attrs?.name
      if (candidate) quoteAuthor = String(candidate).trim()
    }
    const contentChildren = (qNode.children ?? []).filter((c) => c.type !== 'author')
    if (contentChildren.length > 0) {
      quoteElements.push(...contentChildren)
    }
  }

  if (quoteElements.length === 0 && params.quote?.content) {
    quoteElements = parseOneBotSegmentsToElements(params.quote.content)
  }

  // If quote only carried an ID without inline content/media, fetch the original message from the bot
  if (quoteElements.length === 0 && quoteId) {
    try {
      if (params.bot.getMessage && params.channelId) {
        const fetched = await params.bot.getMessage(params.channelId, quoteId)
        if (fetched?.content) {
          quoteElements = parseOneBotSegmentsToElements(fetched.content)
        }
        if (!quoteAuthor && (fetched?.user?.nick || fetched?.user?.name)) {
          quoteAuthor = String(fetched.user.nick ?? fetched.user.name)
        }
      }
    } catch {
      // ignore
    }

    if (quoteElements.length === 0) {
      const internal = internalOf(params.bot, 'luckylillia')
      if (internal?.getMsg) {
        try {
          const fetched = await internal.getMsg({ message_id: quoteId })
          const rawContent = fetched?.message ?? fetched?.raw_message
          if (rawContent) {
            quoteElements = parseOneBotSegmentsToElements(rawContent)
          }
          if (!quoteAuthor && (fetched?.sender?.card || fetched?.sender?.nickname)) {
            quoteAuthor = String(fetched.sender.card || fetched.sender.nickname)
          }
        } catch {
          // ignore
        }
      }
    }
  }

  if (quoteElements.length > 0) {
    const qExtracted = extractInlineElementTextAndMedia(quoteElements, {
      selfId: params.selfId,
      source: quoteAuthor ? `引用消息·${quoteAuthor}` : '引用消息',
    })
    if (qExtracted.text) quoteText = qExtracted.text
    if (qExtracted.hasSticker) hasSticker = true
    media.push(...qExtracted.media)
    allForwardNodes.push(...qExtracted.forwardNodes)
  }

  const forwardLines: UnpackedForwardLine[] = []
  if (params.readForwardMessages !== false && allForwardNodes.length > 0) {
    const maxDepth = Math.max(1, params.maxForwardDepth ?? 3)
    const maxMessages = Math.max(5, params.maxForwardMessages ?? 30)
    for (const node of allForwardNodes) {
      await unpackForwardNode({
        node,
        bot: params.bot,
        depth: 1,
        maxDepth,
        maxMessages,
        lines: forwardLines,
        media,
      })
    }
  }

  let forwardTranscript: string | undefined
  if (forwardLines.length > 0) {
    forwardTranscript = forwardLines
      .map((line) => {
        const indent = '  '.repeat(Math.max(0, line.depth - 1))
        const timePart = line.time ? `[${line.time}] ` : ''
        return `${indent}${timePart}${line.sender}：${line.content}`
      })
      .join('\n')
  }

  return {
    text: base.text,
    media,
    quoteText,
    quoteAuthor,
    forwardTranscript,
    forwardMessageCount: forwardLines.length,
    hasSticker: hasSticker || media.some((m) => m.kind === 'sticker'),
  }
}
