import { h, type Bot, type NeutralResource } from '@luckylillia/plugin-sdk'
import type { IncomingMediaRef } from '../media/staging.js'
import type { UserIdentity } from '../memory/types.js'
import { unwrapOneBotPayload } from '../utils/collections.js'
import { describeEmojiId } from './emoji-catalog.js'
import {
  cleanIdentityString,
  formatTripleIdentityTag,
  getPreferredDisplayName,
  hasAnyIdentityField,
} from './identity.js'
import { getQQInternal } from './platform.js'

const QQ_STICKER_SUBTYPES = new Set([1, 2, 11])
const EPOCH_MS_THRESHOLD = 1e12
const DEFAULT_MAX_FORWARD_DEPTH = 3
const DEFAULT_MAX_FORWARD_MESSAGES = 30
const MIN_MAX_FORWARD_MESSAGES = 5
const DEFAULT_FORWARD_SENDER = '群友'
const STICKER_SUMMARY_REGEX = /表情|动画|贴纸|sticker|meme/
const PLACEHOLDER_MEDIA_REGEX = /\[(?:图片|动画表情|表情|聊天记录|合并转发|视频|语音)\]/
const COLLAPSE_WHITESPACE_REGEX = /\s+/g

/**
 * Single unpacked message line extracted from a QQ merged forward chat record.
 */
export interface UnpackedForwardMessage {
  /** Triple identity (QQ号 - 用户昵称 - 群昵称); unobtainable fields are left empty `""` */
  identity: UserIdentity
  /** Human-readable speaker label (groupNick || userNick || userId || '群友') */
  sender: string
  time?: string
  content: string
  depth: number
}

/**
 * Rich content extracted from an incoming Satori message (text, media, quote, and merged forwards).
 */
export interface ExtractedMessageContent {
  /** Human-readable text summary of the message */
  text: string
  /** Multimodal attachments (images, stickers, audio, video, files) including quoted & forwarded ones */
  media: IncomingMediaRef[]
  /** Unpacked quoted message text, if the user replied to a previous message */
  quoteText?: string
  /** Author name of the quoted message, if known */
  quoteAuthor?: string
  /** Triple identity of the quoted message author, if known (missing fields left empty) */
  quoteIdentity?: UserIdentity
  /** Unpacked merged forward chat transcript, if any */
  forwardTranscript?: string
  /** Structured unpacked merged forward lines with triple identities */
  forwardMessages: UnpackedForwardMessage[]
  /** Deduplicated triple identities parsed from merged forward chat records */
  forwardIdentities: UserIdentity[]
  /** Triple identities of `@`-mentioned users (excluding the bot itself) */
  mentionedIdentities: UserIdentity[]
  /** Number of messages unpacked from merged forwards */
  forwardMessageCount: number
  /** Whether the message contained stickers/memes */
  hasSticker: boolean
}

interface PendingForwardTarget {
  node: h
  fallbackMessageId?: string
}

interface InlineExtractionResult {
  text: string
  media: IncomingMediaRef[]
  forwardNodes: h[]
  quoteNodes: h[]
  mentionedIdentities: UserIdentity[]
  hasSticker: boolean
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
}

function isLikelyStickerAttrs(attrs: Record<string, any> | undefined): boolean {
  if (!attrs) return false
  const subType = Number(attrs.subType ?? attrs.sub_type ?? attrs.subtype ?? -1)
  if (QQ_STICKER_SUBTYPES.has(subType)) return true
  const summary = String(attrs.summary ?? attrs.alt ?? '').toLowerCase()
  if (STICKER_SUMMARY_REGEX.test(summary)) return true
  const emojiId = attrs.emojiId ?? attrs.emoji_id ?? attrs.packageId ?? attrs.package_id
  return Boolean(emojiId)
}

function extractMediaSourceAttrs(attrs: Record<string, any> | undefined): {
  url?: string
  fileId?: string
} {
  const rawUrl = String(attrs?.src ?? attrs?.url ?? attrs?.path ?? '').trim()
  const url = rawUrl ? decodeHtmlEntities(rawUrl) : undefined
  const fileId =
    String(attrs?.file ?? attrs?.file_id ?? attrs?.fileId ?? attrs?.id ?? '').trim() || undefined
  return { url, fileId }
}

function fillMissingIdentity(
  target: UserIdentity,
  candidate: Partial<Record<keyof UserIdentity, unknown>>,
): void {
  if (!target.userId) target.userId = cleanIdentityString(candidate.userId)
  if (!target.userNick) target.userNick = cleanIdentityString(candidate.userNick)
  if (!target.groupNick) target.groupNick = cleanIdentityString(candidate.groupNick)
}

function dedupeMediaRefs(refs: IncomingMediaRef[]): IncomingMediaRef[] {
  const seenKeys = new Set<string>()
  const deduped: IncomingMediaRef[] = []
  for (const mediaRef of refs) {
    const key =
      mediaRef.url ||
      mediaRef.fileId ||
      (mediaRef.data ? `bytes:${mediaRef.data.byteLength}:${mediaRef.label ?? ''}` : '')
    if (key && seenKeys.has(key)) continue
    if (key) seenKeys.add(key)
    deduped.push(mediaRef)
  }
  return deduped
}

function dedupeIdentities(identities: UserIdentity[]): UserIdentity[] {
  const seenKeys = new Set<string>()
  const deduped: UserIdentity[] = []
  for (const identity of identities) {
    if (!hasAnyIdentityField(identity)) continue
    const key = `${identity.userId}|${identity.userNick}|${identity.groupNick}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    deduped.push(identity)
  }
  return deduped
}

function extractInlineElementTextAndMedia(
  elements: h[],
  options: { selfId?: string; source?: string },
): InlineExtractionResult {
  const textParts: string[] = []
  const media: IncomingMediaRef[] = []
  const forwardNodes: h[] = []
  const quoteNodes: h[] = []
  const mentionedIdentities: UserIdentity[] = []
  let hasSticker = false

  const visitNodes = (nodes: h[]) => {
    for (const node of nodes) {
      if (node.type === 'text') {
        textParts.push(String(node.attrs?.content ?? ''))
      } else if (node.type === 'at') {
        const userId = cleanIdentityString(node.attrs?.id ?? node.attrs?.qq)
        if (userId && userId === options.selfId) continue
        const userNick = cleanIdentityString(node.attrs?.name)
        const groupNick = cleanIdentityString(node.attrs?.card ?? node.attrs?.nick)
        const displayName = groupNick || userNick || userId
        if (displayName) textParts.push(`@${displayName}`)
        if (userId || userNick || groupNick) {
          mentionedIdentities.push({ userId, userNick, groupNick })
        }
      } else if (
        node.type === 'img' ||
        node.type === 'image' ||
        node.type === 'mface' ||
        node.type === 'marketface'
      ) {
        const attrs = node.attrs ?? {}
        const isSticker =
          node.type === 'mface' || node.type === 'marketface' || isLikelyStickerAttrs(attrs)
        if (isSticker) hasSticker = true
        const summary = String(attrs.summary ?? attrs.alt ?? attrs.title ?? '').trim()
        const { url, fileId } = extractMediaSourceAttrs(attrs)
        const label = summary || (isSticker ? '表情包' : '图片')
        textParts.push(isSticker ? `[表情包:${label}]` : `[图片${summary ? `:${summary}` : ''}]`)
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
        const faceId = String(node.attrs?.id ?? '')
        const faceName = node.attrs?.name
          ? String(node.attrs.name)
          : faceId
            ? describeEmojiId(faceId)
            : '表情'
        textParts.push(`[QQ表情:${faceName}]`)
      } else if (node.type === 'audio' || node.type === 'voice' || node.type === 'record') {
        const { url, fileId } = extractMediaSourceAttrs(node.attrs)
        textParts.push('[语音]')
        if (url || fileId) {
          media.push({ kind: 'audio', url, fileId, label: '语音消息', source: options.source })
        }
      } else if (node.type === 'video') {
        const { url, fileId } = extractMediaSourceAttrs(node.attrs)
        textParts.push('[视频]')
        if (url || fileId) {
          media.push({ kind: 'video', url, fileId, label: '视频消息', source: options.source })
        }
      } else if (node.type === 'file') {
        const fileName = String(node.attrs?.title ?? node.attrs?.name ?? '文件').trim()
        const { url, fileId } = extractMediaSourceAttrs(node.attrs)
        textParts.push(`[文件:${fileName}]`)
        if (url || fileId) {
          media.push({ kind: 'file', url, fileId, label: fileName, source: options.source })
        }
      } else if (
        node.type === 'forward' ||
        (node.type === 'message' &&
          (node.attrs?.forward !== undefined ||
            Boolean(node.children?.some((child) => child.type === 'message'))))
      ) {
        forwardNodes.push(node)
        textParts.push('[合并转发聊天记录]')
      } else if (node.type === 'quote') {
        quoteNodes.push(node)
      } else if (node.children?.length) {
        visitNodes(node.children)
      }
    }
  }

  visitNodes(elements)
  return {
    text: textParts.join('').replace(COLLAPSE_WHITESPACE_REGEX, ' ').trim(),
    media,
    forwardNodes,
    quoteNodes,
    mentionedIdentities: dedupeIdentities(mentionedIdentities),
    hasSticker,
  }
}

function parseCqParams(paramString: string): Record<string, string> {
  const parsed: Record<string, string> = {}
  for (const pair of paramString.split(',')) {
    const separatorIndex = pair.indexOf('=')
    if (separatorIndex < 0) continue
    const key = pair.slice(0, separatorIndex).trim()
    const value = decodeHtmlEntities(pair.slice(separatorIndex + 1).trim())
    if (key) parsed[key] = value
  }
  return parsed
}

function parseOneBotSegmentsToElements(rawContent: unknown): h[] {
  if (typeof rawContent === 'string') {
    // Parse supported CQ codes directly into Satori elements without running raw user text through
    // `h.parse`, preventing crafted `<forward id="..."/>` or `<img src="..."/>` XML tag injection.
    const cqTokenRegex = /\[CQ:(image|mface|face|forward),([^\]]+)\]/gi
    const elements: h[] = []
    let cursor = 0

    for (const match of rawContent.matchAll(cqTokenRegex)) {
      const index = match.index ?? 0
      if (index > cursor) {
        elements.push(h.text(rawContent.slice(cursor, index)))
      }
      const cqType = match[1].toLowerCase()
      const params = parseCqParams(match[2] ?? '')

      if (cqType === 'image') {
        elements.push(
          h('img', {
            src: params.url ?? params.src ?? params.path ?? '',
            file: params.file ?? params.file_id ?? '',
            summary: params.summary ?? '',
            subType: params.subType ?? params.sub_type ?? '',
          }),
        )
      } else if (cqType === 'mface') {
        elements.push(
          h('mface', {
            src: params.url ?? '',
            summary: params.summary ?? '商城表情',
            emojiId: params.emoji_id ?? '',
          }),
        )
      } else if (cqType === 'face') {
        if (params.id && /^\d+$/.test(params.id)) {
          elements.push(h('face', { id: params.id }))
        } else {
          elements.push(h.text(match[0]))
        }
      } else if (cqType === 'forward') {
        elements.push(
          h('forward', {
            id: params.id ?? params.resid ?? '',
          }),
        )
      }

      cursor = index + match[0].length
    }

    if (cursor < rawContent.length) {
      elements.push(h.text(rawContent.slice(cursor)))
    }
    return elements
  }

  if (!Array.isArray(rawContent)) return []

  const elements: h[] = []
  for (const segment of rawContent) {
    if (!segment || typeof segment !== 'object') continue
    const type = String((segment as Record<string, unknown>).type ?? '')
    const data = ((segment as Record<string, unknown>).data ?? {}) as Record<string, any>

    if (type === 'text') {
      elements.push(h.text(String(data.text ?? '')))
    } else if (type === 'image') {
      const rawUrl = data.url ?? data.src ?? data.path ?? ''
      const resolvedUrl =
        !rawUrl && typeof data.base64 === 'string' && data.base64.trim()
          ? `base64://${data.base64.trim()}`
          : rawUrl
      elements.push(
        h('img', {
          src: typeof resolvedUrl === 'string' ? decodeHtmlEntities(resolvedUrl) : '',
          file: String(data.file ?? data.file_id ?? ''),
          file_id: String(data.file_id ?? ''),
          summary: String(data.summary ?? ''),
          subType: String(data.subType ?? data.sub_type ?? ''),
        }),
      )
    } else if (type === 'mface') {
      elements.push(
        h('mface', {
          src: typeof data.url === 'string' ? decodeHtmlEntities(data.url) : '',
          summary: String(data.summary ?? '商城表情'),
          emojiId: String(data.emoji_id ?? ''),
        }),
      )
    } else if (type === 'face') {
      elements.push(h('face', { id: String(data.id ?? '') }))
    } else if (type === 'at') {
      elements.push(h('at', { id: String(data.qq ?? data.id ?? ''), name: String(data.name ?? '') }))
    } else if (type === 'forward') {
      const forwardNode = h('forward', { id: String(data.id ?? data.resid ?? '') })
      // Preserve inline nested forward messages when OneBot/LLOneBot already expanded `data.content`.
      if (Array.isArray(data.content) && data.content.length > 0) {
        ;(forwardNode.attrs as Record<string, unknown>)._inlineMessages = data.content
      }
      elements.push(forwardNode)
    } else if (type === 'node') {
      const forwardNode = h('forward', { id: String(data.id ?? '') })
      ;(forwardNode.attrs as Record<string, unknown>)._inlineMessages = [segment]
      elements.push(forwardNode)
    } else if (type === 'video') {
      elements.push(
        h('video', { src: String(data.url ?? data.path ?? ''), file: String(data.file ?? data.file_id ?? '') }),
      )
    } else if (type === 'record') {
      elements.push(
        h('audio', { src: String(data.url ?? data.path ?? ''), file: String(data.file ?? data.file_id ?? '') }),
      )
    } else if (type === 'file') {
      elements.push(
        h('file', {
          src: String(data.url ?? data.path ?? ''),
          file: String(data.file ?? data.file_id ?? ''),
          name: String(data.name ?? '文件'),
        }),
      )
    }
  }
  return elements
}

async function unpackRawOneBotForwardItems(params: {
  rawItems: unknown[]
  bot: Bot
  depth: number
  maxDepth: number
  maxMessages: number
  lines: UnpackedForwardMessage[]
  media: IncomingMediaRef[]
}): Promise<void> {
  for (const rawItem of params.rawItems) {
    if (params.lines.length >= params.maxMessages) break
    const payload = unwrapOneBotPayload(rawItem) as Record<string, any> | undefined
    const identity: UserIdentity = {
      userId: cleanIdentityString(
        payload?.sender?.user_id ??
          payload?.sender?.uin ??
          payload?.user_id ??
          payload?.uin ??
          payload?.qq,
      ),
      userNick: cleanIdentityString(
        payload?.sender?.nickname ?? payload?.nickname ?? payload?.name,
      ),
      groupNick: cleanIdentityString(
        payload?.sender?.card ?? payload?.card ?? payload?.sender?.group_nick,
      ),
    }
    const sender = getPreferredDisplayName(identity, DEFAULT_FORWARD_SENDER)
    const rawTime = Number(payload?.time ?? payload?.timestamp ?? 0)
    const formattedTime =
      rawTime > 0
        ? new Date(rawTime < EPOCH_MS_THRESHOLD ? rawTime * 1000 : rawTime).toLocaleTimeString(
            'zh-CN',
            { hour: '2-digit', minute: '2-digit', hour12: false },
          )
        : undefined

    const rawMessageContent = payload?.content ?? payload?.message ?? payload?.raw_message
    const elements = parseOneBotSegmentsToElements(rawMessageContent)
    const extracted = extractInlineElementTextAndMedia(elements, {
      source: `合并转发·${sender}`,
    })
    params.media.push(...extracted.media)

    if (extracted.text) {
      params.lines.push({
        identity,
        sender,
        time: formattedTime,
        content: extracted.text,
        depth: params.depth,
      })
    }

    for (const nestedNode of extracted.forwardNodes) {
      await unpackForwardNode({
        node: nestedNode,
        bot: params.bot,
        depth: params.depth + 1,
        maxDepth: params.maxDepth,
        maxMessages: params.maxMessages,
        lines: params.lines,
        media: params.media,
      })
    }
  }
}

async function unpackPreExpandedSatoriForward(params: {
  childMessages: h[]
  forwardId: string
  bot: Bot
  depth: number
  maxDepth: number
  maxMessages: number
  lines: UnpackedForwardMessage[]
  media: IncomingMediaRef[]
}): Promise<void> {
  const previewLines: UnpackedForwardMessage[] = []
  const previewMedia: IncomingMediaRef[] = []
  const nestedNodes: h[] = []

  for (const messageNode of params.childMessages) {
    if (params.lines.length + previewLines.length >= params.maxMessages) break
    const authorEl = messageNode.children?.find((child) => child.type === 'author')
    const identity: UserIdentity = {
      userId: cleanIdentityString(
        authorEl?.attrs?.id ??
          authorEl?.attrs?.userId ??
          authorEl?.attrs?.user_id ??
          messageNode.attrs?.userId ??
          messageNode.attrs?.user_id,
      ),
      userNick: cleanIdentityString(
        authorEl?.attrs?.name ??
          authorEl?.attrs?.nickname ??
          messageNode.attrs?.nickname ??
          messageNode.attrs?.name,
      ),
      groupNick: cleanIdentityString(
        authorEl?.attrs?.card ??
          authorEl?.attrs?.nick ??
          messageNode.attrs?.card ??
          messageNode.attrs?.nick,
      ),
    }
    const sender = getPreferredDisplayName(identity, DEFAULT_FORWARD_SENDER)
    const contentChildren = (messageNode.children ?? []).filter((child) => child.type !== 'author')
    const extracted = extractInlineElementTextAndMedia(contentChildren, {
      source: `合并转发·${sender}`,
    })
    previewMedia.push(...extracted.media)
    if (extracted.text) {
      previewLines.push({ identity, sender, content: extracted.text, depth: params.depth })
    }
    nestedNodes.push(...extracted.forwardNodes)
  }

  // If Satori only delivered text placeholders like `[图片]` without real media refs,
  // try fetching the full forward payload via `getForwardMsg` before falling back to previews.
  const isPlaceholderOnly =
    previewMedia.length === 0 &&
    previewLines.some((line) => PLACEHOLDER_MEDIA_REGEX.test(line.content))

  if (isPlaceholderOnly && params.forwardId) {
    const didFetchFull = await fetchAndUnpackForwardViaInternal({
      forwardId: params.forwardId,
      bot: params.bot,
      depth: params.depth,
      maxDepth: params.maxDepth,
      maxMessages: params.maxMessages,
      lines: params.lines,
      media: params.media,
    })
    if (didFetchFull) return
  }

  params.lines.push(...previewLines)
  params.media.push(...previewMedia)
  for (const nestedNode of nestedNodes) {
    await unpackForwardNode({
      node: nestedNode,
      bot: params.bot,
      depth: params.depth + 1,
      maxDepth: params.maxDepth,
      maxMessages: params.maxMessages,
      lines: params.lines,
      media: params.media,
    })
  }
}

async function unpackForwardNode(params: {
  node: h
  bot: Bot
  fallbackMessageId?: string
  depth: number
  maxDepth: number
  maxMessages: number
  lines: UnpackedForwardMessage[]
  media: IncomingMediaRef[]
}): Promise<void> {
  if (params.depth > params.maxDepth || params.lines.length >= params.maxMessages) return

  // Case 0: Inline OneBot nested forward items preserved on `_inlineMessages`
  const inlineItems = (params.node.attrs as Record<string, unknown> | undefined)?._inlineMessages
  if (Array.isArray(inlineItems) && inlineItems.length > 0) {
    await unpackRawOneBotForwardItems({
      rawItems: inlineItems,
      bot: params.bot,
      depth: params.depth,
      maxDepth: params.maxDepth,
      maxMessages: params.maxMessages,
      lines: params.lines,
      media: params.media,
    })
    return
  }

  const forwardId = String(
    params.node.attrs?.id ??
      params.node.attrs?.resid ??
      params.node.attrs?.resId ??
      params.node.attrs?.messageId ??
      (params.depth === 1 ? params.fallbackMessageId ?? '' : ''),
  ).trim()

  // Case 1: Pre-expanded Satori `<message forward><message><author .../>...</message></message>`
  const childMessages = (params.node.children ?? []).filter((child) => child.type === 'message')
  if (childMessages.length > 0) {
    await unpackPreExpandedSatoriForward({
      childMessages,
      forwardId,
      bot: params.bot,
      depth: params.depth,
      maxDepth: params.maxDepth,
      maxMessages: params.maxMessages,
      lines: params.lines,
      media: params.media,
    })
    return
  }

  // Case 2: Lazy forward ID -> fetch via LuckyLillia OneBot internal `getForwardMsg`
  if (!forwardId) return
  await fetchAndUnpackForwardViaInternal({
    forwardId,
    bot: params.bot,
    depth: params.depth,
    maxDepth: params.maxDepth,
    maxMessages: params.maxMessages,
    lines: params.lines,
    media: params.media,
  })
}

async function fetchAndUnpackForwardViaInternal(params: {
  forwardId: string
  bot: Bot
  depth: number
  maxDepth: number
  maxMessages: number
  lines: UnpackedForwardMessage[]
  media: IncomingMediaRef[]
}): Promise<boolean> {
  const internal = getQQInternal(params.bot)
  if (!internal?.getForwardMsg) return false

  let response: unknown
  try {
    response = await internal.getForwardMsg({ id: params.forwardId, message_id: params.forwardId })
  } catch {
    return false
  }

  const root = unwrapOneBotPayload(response) as Record<string, unknown> | unknown[] | undefined
  const rawItems: unknown[] = Array.isArray((root as Record<string, unknown> | undefined)?.messages)
    ? ((root as Record<string, unknown>).messages as unknown[])
    : Array.isArray((root as Record<string, unknown> | undefined)?.message)
      ? ((root as Record<string, unknown>).message as unknown[])
      : Array.isArray(root)
        ? root
        : []

  if (rawItems.length === 0) return false

  await unpackRawOneBotForwardItems({
    rawItems,
    bot: params.bot,
    depth: params.depth,
    maxDepth: params.maxDepth,
    maxMessages: params.maxMessages,
    lines: params.lines,
    media: params.media,
  })
  return true
}

async function fetchRemoteQuote(params: {
  bot: Bot
  channelId?: string
  quoteId: string
  quoteIdentity: UserIdentity
}): Promise<h[]> {
  let fetchedElements: h[] = []

  if (params.bot.getMessage && params.channelId) {
    try {
      const fetched = await params.bot.getMessage(params.channelId, params.quoteId)
      if (fetched?.content) {
        fetchedElements = parseOneBotSegmentsToElements(fetched.content)
      }
      fillMissingIdentity(params.quoteIdentity, {
        userId: fetched?.user?.id ?? fetched?.member?.user?.id,
        userNick: fetched?.user?.name ?? fetched?.member?.user?.name ?? fetched?.user?.nick,
        groupNick: fetched?.member?.nick,
      })
    } catch {
      // Fall through to OneBot `getMsg`
    }
  }

  if (fetchedElements.length === 0) {
    const internal = getQQInternal(params.bot)
    if (internal?.getMsg) {
      try {
        const response = await internal.getMsg({ message_id: params.quoteId })
        const payload = unwrapOneBotPayload(response) as Record<string, any> | undefined
        const rawContent = payload?.message ?? payload?.raw_message
        if (rawContent) {
          fetchedElements = parseOneBotSegmentsToElements(rawContent)
        }
        fillMissingIdentity(params.quoteIdentity, {
          userId: payload?.sender?.user_id ?? payload?.user_id,
          userNick: payload?.sender?.nickname,
          groupNick: payload?.sender?.card,
        })
      } catch {
        // Remote quote lookup failed; retain inline quote fallback
      }
    }
  }

  return fetchedElements
}

async function resolveQuotedMessage(params: {
  quoteNodes: h[]
  quote?: NeutralResource
  bot: Bot
  channelId?: string
  selfId?: string
}): Promise<{
  quoteId?: string
  quoteAuthor?: string
  quoteIdentity?: UserIdentity
  extracted?: InlineExtractionResult
}> {
  const quoteIdentity: UserIdentity = {
    userId: cleanIdentityString(params.quote?.user?.id ?? params.quote?.member?.user?.id),
    userNick: cleanIdentityString(
      params.quote?.user?.name ?? params.quote?.member?.user?.name ?? params.quote?.user?.nick,
    ),
    groupNick: cleanIdentityString(params.quote?.member?.nick),
  }

  let quoteElements: h[] = []
  let quoteId: string | undefined =
    typeof params.quote?.id === 'string' && params.quote.id.trim()
      ? params.quote.id.trim()
      : undefined

  for (const quoteNode of params.quoteNodes) {
    if (!quoteId && quoteNode.attrs?.id) quoteId = String(quoteNode.attrs.id).trim()
    const authorEl = quoteNode.children?.find((child) => child.type === 'author')
    fillMissingIdentity(quoteIdentity, {
      userId: authorEl?.attrs?.id ?? authorEl?.attrs?.userId ?? quoteNode.attrs?.userId,
      userNick: authorEl?.attrs?.name ?? authorEl?.attrs?.nickname ?? quoteNode.attrs?.name,
      groupNick: authorEl?.attrs?.card ?? authorEl?.attrs?.nick ?? quoteNode.attrs?.nick,
    })
    const contentChildren = (quoteNode.children ?? []).filter((child) => child.type !== 'author')
    if (contentChildren.length > 0) {
      quoteElements.push(...contentChildren)
    }
  }

  if (quoteElements.length === 0 && params.quote?.content) {
    quoteElements = parseOneBotSegmentsToElements(params.quote.content)
  }

  let quoteAuthor = getPreferredDisplayName(quoteIdentity, '') || undefined
  const formatQuoteSource = () => (quoteAuthor ? `引用消息·${quoteAuthor}` : '引用消息')

  let extractedQuote =
    quoteElements.length > 0
      ? extractInlineElementTextAndMedia(quoteElements, {
          selfId: params.selfId,
          source: formatQuoteSource(),
        })
      : undefined

  const shouldFetchFullQuote =
    quoteElements.length === 0 ||
    (extractedQuote !== undefined &&
      extractedQuote.media.length === 0 &&
      extractedQuote.forwardNodes.length === 0 &&
      PLACEHOLDER_MEDIA_REGEX.test(extractedQuote.text))

  if (quoteId && shouldFetchFullQuote) {
    const fetchedElements = await fetchRemoteQuote({
      bot: params.bot,
      channelId: params.channelId,
      quoteId,
      quoteIdentity,
    })
    quoteAuthor = getPreferredDisplayName(quoteIdentity, '') || undefined
    if (fetchedElements.length > 0) {
      extractedQuote = extractInlineElementTextAndMedia(fetchedElements, {
        selfId: params.selfId,
        source: formatQuoteSource(),
      })
    } else if (extractedQuote && quoteAuthor) {
      // Refresh source labels on cached inline media when remote lookup populated the author name.
      const refreshedSource = formatQuoteSource()
      for (const mediaRef of extractedQuote.media) {
        mediaRef.source = refreshedSource
      }
    }
  }

  return {
    quoteId,
    quoteAuthor,
    quoteIdentity: hasAnyIdentityField(quoteIdentity) ? quoteIdentity : undefined,
    extracted: extractedQuote,
  }
}

function formatForwardTranscript(lines: UnpackedForwardMessage[]): string | undefined {
  if (lines.length === 0) return undefined
  return lines
    .map((line) => {
      const indent = '  '.repeat(line.depth - 1)
      const timePrefix = line.time ? `[${line.time}] ` : ''
      const identityTag = formatTripleIdentityTag(line.identity)
      return `${indent}${timePrefix}${identityTag} ${line.sender}：${line.content}`
    })
    .join('\n')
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
  messageId?: string
  quote?: NeutralResource
  readForwardMessages?: boolean
  maxForwardDepth?: number
  maxForwardMessages?: number
}): Promise<ExtractedMessageContent> {
  const baseExtraction = extractInlineElementTextAndMedia(params.elements, { selfId: params.selfId })
  const media: IncomingMediaRef[] = [...baseExtraction.media]
  const pendingForwardTargets: PendingForwardTarget[] = baseExtraction.forwardNodes.map((node) => ({
    node,
    fallbackMessageId: params.messageId,
  }))
  const allMentionedIdentities: UserIdentity[] = [...baseExtraction.mentionedIdentities]
  let hasSticker = baseExtraction.hasSticker

  const resolvedQuote = await resolveQuotedMessage({
    quoteNodes: baseExtraction.quoteNodes,
    quote: params.quote,
    bot: params.bot,
    channelId: params.channelId,
    selfId: params.selfId,
  })

  let quoteText: string | undefined
  if (resolvedQuote.extracted) {
    if (resolvedQuote.extracted.text) quoteText = resolvedQuote.extracted.text
    if (resolvedQuote.extracted.hasSticker) hasSticker = true
    media.push(...resolvedQuote.extracted.media)
    for (const forwardNode of resolvedQuote.extracted.forwardNodes) {
      pendingForwardTargets.push({
        node: forwardNode,
        fallbackMessageId: resolvedQuote.quoteId,
      })
    }
    allMentionedIdentities.push(...resolvedQuote.extracted.mentionedIdentities)
  }

  const forwardLines: UnpackedForwardMessage[] = []
  if (params.readForwardMessages !== false && pendingForwardTargets.length > 0) {
    const maxDepth = Math.max(1, params.maxForwardDepth ?? DEFAULT_MAX_FORWARD_DEPTH)
    const maxMessages = Math.max(
      MIN_MAX_FORWARD_MESSAGES,
      params.maxForwardMessages ?? DEFAULT_MAX_FORWARD_MESSAGES,
    )
    for (const target of pendingForwardTargets) {
      await unpackForwardNode({
        node: target.node,
        bot: params.bot,
        fallbackMessageId: target.fallbackMessageId,
        depth: 1,
        maxDepth,
        maxMessages,
        lines: forwardLines,
        media,
      })
    }
  }

  const dedupedMedia = dedupeMediaRefs(media)
  const forwardIdentities = dedupeIdentities(forwardLines.map((line) => line.identity))

  return {
    text: baseExtraction.text,
    media: dedupedMedia,
    quoteText,
    quoteAuthor: resolvedQuote.quoteAuthor,
    quoteIdentity: resolvedQuote.quoteIdentity,
    forwardTranscript: formatForwardTranscript(forwardLines),
    forwardMessages: forwardLines,
    forwardIdentities,
    mentionedIdentities: dedupeIdentities(allMentionedIdentities),
    forwardMessageCount: forwardLines.length,
    hasSticker: hasSticker || dedupedMedia.some((mediaRef) => mediaRef.kind === 'sticker'),
  }
}
