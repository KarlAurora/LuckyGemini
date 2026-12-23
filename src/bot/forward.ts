import { h, type Bot, type NeutralResource } from '@luckylillia/plugin-sdk'
import type { ExtractedCardLink } from '../media/bilibili.js'
import type { IncomingMediaRef } from '../media/staging.js'
import type { UserIdentity } from '../memory/types.js'
import { dedupeByKey, unwrapOneBotPayload } from '../utils/collections.js'
import { neutralizeActionTags } from '../utils/fs.js'
import { MS_PER_SECOND } from '../utils/math.js'
import { describeEmojiId } from './emoji-catalog.js'
import {
  decodeHtmlEntities,
  extractJsonCardInfo,
  extractMultimsgForwardCard,
  extractNodeRawText,
  extractXmlCardInfo,
  extractXmlMultimsgForward,
} from './forward-card-parser.js'
import { parseOneBotSegmentsToElements } from './forward-onebot.js'
import {
  cleanIdentityString,
  formatTripleIdentityTag,
  getPreferredDisplayName,
  hasAnyIdentityField,
} from './identity.js'
import {
  extractNTMultiForwardNodes,
  type NTRawMessage,
  type NTRawMessageElement,
} from './nt-forward.js'
import { getQQInternal } from './platform.js'

const QQ_STICKER_SUBTYPES = new Set([1, 2, 11])
const EPOCH_MS_THRESHOLD = 1e12
const DEFAULT_MAX_FORWARD_DEPTH = 3
const DEFAULT_MAX_FORWARD_MESSAGES = 30
const MIN_MAX_FORWARD_MESSAGES = 5
const MAX_FORWARD_RPC_CALLS = 8
const MAX_FORWARDS_PER_LEVEL = 6
const MAX_SHARE_TITLE_CHARS = 120
const DEFAULT_FORWARD_SENDER = '群友'

const STICKER_SUMMARY_REGEX = /表情|动画|贴纸|sticker|meme/
const PLACEHOLDER_MEDIA_REGEX = /\[(?:图片|动画表情|表情|聊天记录|合并转发|视频|语音)\]/
const PLACEHOLDER_CARD_REGEX = /\[(?:卡片|QQ小程序|分享|分享卡片)/
const SATORI_TAG_REGEX = /<[a-z][a-z0-9:_-]*(?:\s|>|\/)/i
const COLLAPSE_WHITESPACE_REGEX = /\s+/g

interface ForwardUnpackBudget {
  visitedIds: Set<string>
  remainingRpcCalls: number
}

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
  /** Structured links extracted from QQ mini-program/JSON/XML/share/anchor cards */
  cardLinks: ExtractedCardLink[]
}

interface PendingForwardTarget {
  node: h
  fallbackMessageId?: string
}

interface InlineExtractionResult {
  text: string
  media: IncomingMediaRef[]
  cardLinks: ExtractedCardLink[]
  forwardNodes: h[]
  quoteNodes: h[]
  mentionedIdentities: UserIdentity[]
  hasSticker: boolean
}

interface InlineVisitState {
  textParts: string[]
  media: IncomingMediaRef[]
  cardLinks: ExtractedCardLink[]
  forwardNodes: h[]
  quoteNodes: h[]
  mentionedIdentities: UserIdentity[]
  hasSticker: boolean
  options: { selfId?: string; source?: string; messageId?: string }
}

type InlineNodeHandler = (node: h, state: InlineVisitState) => void

function isLikelyStickerAttrs(attrs: Record<string, any> | undefined): boolean {
  if (!attrs) return false
  const subType = Number(attrs.subType ?? attrs.sub_type ?? attrs.subtype ?? -1)
  if (QQ_STICKER_SUBTYPES.has(subType)) return true
  const summary = String(attrs.summary ?? attrs.alt ?? '').toLowerCase()
  if (STICKER_SUMMARY_REGEX.test(summary)) return true
  return Boolean(attrs.emojiId ?? attrs.emoji_id ?? attrs.packageId ?? attrs.package_id)
}

function extractMediaSourceAttrs(attrs: Record<string, any> | undefined): {
  url?: string
  fileId?: string
} {
  const rawUrl = String(attrs?.src ?? attrs?.url ?? attrs?.path ?? '').trim()
  const url = rawUrl ? decodeHtmlEntities(rawUrl) : undefined
  const fileId =
    String(
      attrs?.file ??
        attrs?.file_id ??
        attrs?.fileId ??
        attrs?.fileUuid ??
        attrs?.file_uuid ??
        attrs?.id ??
        '',
    ).trim() || undefined
  return { url, fileId }
}

function parsePositiveDurationSec(attrs: Record<string, any> | undefined): number | undefined {
  if (!attrs) return undefined
  const raw = Number(attrs.duration ?? attrs.time ?? attrs.length)
  if (!Number.isFinite(raw) || raw <= 0 || raw > 3600) return undefined
  return Math.round(raw)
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
  let uniqueFallbackIndex = 0
  return dedupeByKey(refs, (mediaRef) => {
    const key =
      mediaRef.url ||
      mediaRef.fileId ||
      (mediaRef.data ? `bytes:${mediaRef.data.byteLength}:${mediaRef.label ?? ''}` : '') ||
      (mediaRef.sourceMessageId ? `msg:${mediaRef.kind}:${mediaRef.sourceMessageId}` : '')
    return key || `unkeyed:${uniqueFallbackIndex++}`
  })
}

function dedupeIdentities(identities: UserIdentity[]): UserIdentity[] {
  return dedupeByKey(
    identities.filter(hasAnyIdentityField),
    (identity) => `${identity.userId}|${identity.userNick}|${identity.groupNick}`,
  )
}

function dedupeCardLinks(links: ExtractedCardLink[]): ExtractedCardLink[] {
  const normalized = links
    .map((link) => ({ ...link, url: link.url.trim(), title: link.title?.trim() || undefined }))
    .filter((link) => link.url.length > 0 || (link.isBilibiliTitleFallback && Boolean(link.title)))
  return dedupeByKey(normalized, (link) =>
    link.url ? `url:${link.url}` : `bili-title:${link.title ?? ''}`,
  )
}

function handleImageOrStickerNode(node: h, state: InlineVisitState): void {
  const attrs = node.attrs ?? {}
  const isSticker =
    node.type === 'mface' || node.type === 'marketface' || isLikelyStickerAttrs(attrs)
  if (isSticker) state.hasSticker = true
  const summary = String(attrs.summary ?? attrs.alt ?? attrs.title ?? '').trim()
  const { url, fileId } = extractMediaSourceAttrs(attrs)
  const label = summary || (isSticker ? '表情包' : '图片')
  state.textParts.push(isSticker ? `[表情包:${label}]` : `[图片${summary ? `:${summary}` : ''}]`)
  if (url || fileId) {
    state.media.push({
      kind: isSticker ? 'sticker' : 'image',
      url,
      fileId,
      mime: typeof attrs.type === 'string' && attrs.type.includes('/') ? attrs.type : undefined,
      label,
      source: state.options.source,
    })
  }
}

function handleAudioNode(node: h, state: InlineVisitState): void {
  const attrs = node.attrs ?? {}
  const { url, fileId } = extractMediaSourceAttrs(attrs)
  const durationSec = parsePositiveDurationSec(attrs)
  const transcript = String(attrs.transcript ?? attrs.text ?? '').trim() || undefined
  const mime = typeof attrs.type === 'string' && attrs.type.includes('/') ? attrs.type : undefined
  const label = durationSec ? `语音消息(${durationSec}秒)` : '语音消息'
  const baseTag = durationSec ? `[语音 ${durationSec}秒]` : '[语音]'
  state.textParts.push(transcript ? `${baseTag}(${transcript})` : baseTag)
  if (url || fileId || transcript || state.options.messageId) {
    state.media.push({
      kind: 'audio',
      url,
      fileId,
      mime,
      label,
      durationSec,
      transcript,
      source: state.options.source,
      sourceMessageId: state.options.messageId,
    })
  }
}

function handleSimpleMediaNode(
  kind: 'video',
  tag: string,
  label: string,
): InlineNodeHandler {
  return (node, state) => {
    const { url, fileId } = extractMediaSourceAttrs(node.attrs)
    state.textParts.push(tag)
    if (url || fileId) {
      state.media.push({ kind, url, fileId, label, source: state.options.source })
    }
  }
}

function serializeJsonCardAttr(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return ''
    }
  }
  return ''
}

function handleJsonCardNode(node: h, state: InlineVisitState): void {
  const attrs = node.attrs as Record<string, unknown> | undefined
  const rawJson =
    serializeJsonCardAttr(attrs?.data) ||
    serializeJsonCardAttr(attrs?.content) ||
    (attrs && ('meta' in attrs || 'fields' in attrs) ? serializeJsonCardAttr(attrs) : '') ||
    extractNodeRawText(node).trim()
  const multimsg = extractMultimsgForwardCard(rawJson)
  if (multimsg) {
    const forwardAttrs: Record<string, string> = { id: multimsg.resId }
    if (multimsg.fileName) forwardAttrs.fileName = multimsg.fileName
    if (multimsg.preview) forwardAttrs.preview = multimsg.preview
    state.forwardNodes.push(h('forward', forwardAttrs))
    state.textParts.push('[合并转发聊天记录]')
    return
  }
  const parsedCard = extractJsonCardInfo(rawJson, state.options.source)
  if (parsedCard.summary) state.textParts.push(parsedCard.summary)
  if (parsedCard.links.length > 0) state.cardLinks.push(...parsedCard.links)
}

function handleForwardNode(node: h, state: InlineVisitState): void {
  state.forwardNodes.push(node)
  state.textParts.push('[合并转发聊天记录]')
}

const INLINE_NODE_HANDLERS: Record<string, InlineNodeHandler> = {
  text: (node, state) => {
    state.textParts.push(String(node.attrs?.content ?? ''))
  },
  at: (node, state) => {
    const userId = cleanIdentityString(node.attrs?.id ?? node.attrs?.qq)
    if (userId && userId === state.options.selfId) return
    const userNick = cleanIdentityString(node.attrs?.name)
    const groupNick = cleanIdentityString(node.attrs?.card ?? node.attrs?.nick)
    const displayName = groupNick || userNick || userId
    if (displayName) state.textParts.push(`@${displayName}`)
    if (userId || userNick || groupNick) {
      state.mentionedIdentities.push({ userId, userNick, groupNick })
    }
  },
  img: handleImageOrStickerNode,
  image: handleImageOrStickerNode,
  mface: handleImageOrStickerNode,
  marketface: handleImageOrStickerNode,
  face: (node, state) => {
    const faceId = String(node.attrs?.id ?? '')
    const faceName = node.attrs?.name
      ? String(node.attrs.name)
      : faceId
        ? describeEmojiId(faceId)
        : '表情'
    state.textParts.push(`[QQ表情:${faceName}]`)
  },
  audio: handleAudioNode,
  voice: handleAudioNode,
  record: handleAudioNode,
  video: handleSimpleMediaNode('video', '[视频]', '视频消息'),
  file: (node, state) => {
    const fileName = String(node.attrs?.title ?? node.attrs?.name ?? '文件').trim()
    const { url, fileId } = extractMediaSourceAttrs(node.attrs)
    state.textParts.push(`[文件:${fileName}]`)
    if (url || fileId) {
      state.media.push({ kind: 'file', url, fileId, label: fileName, source: state.options.source })
    }
  },
  json: handleJsonCardNode,
  ark: handleJsonCardNode,
  lightapp: handleJsonCardNode,
  'ntqq:ark': handleJsonCardNode,
  'qq:ark': handleJsonCardNode,
  'luckylillia:ark': handleJsonCardNode,
  xml: (node, state) => {
    const rawXml = String(node.attrs?.data ?? node.attrs?.content ?? extractNodeRawText(node)).trim()
    const multimsg = extractXmlMultimsgForward(rawXml)
    if (multimsg) {
      const forwardAttrs: Record<string, string> = { id: multimsg.resId }
      if (multimsg.fileName) forwardAttrs.fileName = multimsg.fileName
      if (multimsg.preview) forwardAttrs.preview = multimsg.preview
      state.forwardNodes.push(h('forward', forwardAttrs))
      state.textParts.push('[合并转发聊天记录]')
      return
    }
    const parsedCard = extractXmlCardInfo(rawXml, state.options.source)
    if (parsedCard.summary) state.textParts.push(parsedCard.summary)
    if (parsedCard.links.length > 0) state.cardLinks.push(...parsedCard.links)
  },
  share: (node, state) => {
    const shareUrl = decodeHtmlEntities(String(node.attrs?.url ?? node.attrs?.href ?? '').trim())
    const shareTitle = String(node.attrs?.title ?? node.attrs?.content ?? '').trim()
    if (shareUrl) {
      state.cardLinks.push({
        url: shareUrl,
        title: shareTitle || undefined,
        source: state.options.source ?? '链接分享',
      })
    }
    state.textParts.push(
      `[分享${shareTitle ? `:${shareTitle.slice(0, MAX_SHARE_TITLE_CHARS)}` : ''}${shareUrl ? ` (${shareUrl})` : ''}]`,
    )
  },
  a: (node, state) => {
    const href = decodeHtmlEntities(String(node.attrs?.href ?? '').trim())
    const label = extractNodeRawText(node).trim()
    if (href) {
      state.cardLinks.push({ url: href, title: label || undefined, source: state.options.source })
    }
    state.textParts.push(label && href && !label.includes(href) ? `${label} (${href})` : label || href)
  },
  forward: handleForwardNode,
  'ntqq:forward': handleForwardNode,
  'qq:forward': handleForwardNode,
  'luckylillia:forward': handleForwardNode,
  'onebot:forward': handleForwardNode,
  multiforward: handleForwardNode,
  quote: (node, state) => {
    state.quoteNodes.push(node)
  },
}

function isForwardContainerMessage(node: h): boolean {
  return (
    node.type === 'message' &&
    (node.attrs?.forward !== undefined ||
      Boolean(node.children?.some((child) => child.type === 'message')))
  )
}

function extractInlineElementTextAndMedia(
  elements: h[],
  options: { selfId?: string; source?: string; messageId?: string },
): InlineExtractionResult {
  const state: InlineVisitState = {
    textParts: [],
    media: [],
    cardLinks: [],
    forwardNodes: [],
    quoteNodes: [],
    mentionedIdentities: [],
    hasSticker: false,
    options,
  }

  const visitNodes = (nodes: h[]) => {
    for (const node of nodes) {
      const handler = INLINE_NODE_HANDLERS[node.type]
      if (handler) {
        handler(node, state)
      } else if (isForwardContainerMessage(node)) {
        state.forwardNodes.push(node)
        state.textParts.push('[合并转发聊天记录]')
      } else if (node.children?.length) {
        visitNodes(node.children)
      }
    }
  }

  visitNodes(elements)
  return {
    text: state.textParts.join('').replace(COLLAPSE_WHITESPACE_REGEX, ' ').trim(),
    media: state.media,
    cardLinks: dedupeCardLinks(state.cardLinks),
    forwardNodes: state.forwardNodes,
    quoteNodes: state.quoteNodes,
    mentionedIdentities: dedupeIdentities(state.mentionedIdentities),
    hasSticker: state.hasSticker,
  }
}

interface ForwardUnpackContext {
  bot: Bot
  depth: number
  maxDepth: number
  maxMessages: number
  budget: ForwardUnpackBudget
  lines: UnpackedForwardMessage[]
  media: IncomingMediaRef[]
  cardLinks: ExtractedCardLink[]
}

async function unpackRawOneBotForwardItems(
  rawItems: unknown[],
  context: ForwardUnpackContext,
): Promise<void> {
  for (const rawItem of rawItems) {
    if (context.lines.length >= context.maxMessages) break
    const payload = unwrapOneBotPayload(rawItem) as Record<string, any> | undefined
    const identity: UserIdentity = {
      userId: cleanIdentityString(
        payload?.sender?.user_id ??
          payload?.sender?.uin ??
          payload?.user_id ??
          payload?.uin ??
          payload?.qq,
      ),
      userNick: cleanIdentityString(payload?.sender?.nickname ?? payload?.nickname ?? payload?.name),
      groupNick: cleanIdentityString(
        payload?.sender?.card ?? payload?.card ?? payload?.sender?.group_nick,
      ),
    }
    const sender = getPreferredDisplayName(identity, DEFAULT_FORWARD_SENDER)
    const rawTime = Number(payload?.time ?? payload?.timestamp ?? 0)
    const formattedTime =
      rawTime > 0
        ? new Date(rawTime < EPOCH_MS_THRESHOLD ? rawTime * MS_PER_SECOND : rawTime).toLocaleTimeString(
            'zh-CN',
            { hour: '2-digit', minute: '2-digit', hour12: false },
          )
        : undefined

    const rawMessageContent = payload?.content ?? payload?.message ?? payload?.raw_message
    const extracted = extractInlineElementTextAndMedia(
      parseOneBotSegmentsToElements(rawMessageContent),
      { source: `合并转发·${sender}` },
    )
    context.media.push(...extracted.media)
    context.cardLinks.push(...extracted.cardLinks)

    if (extracted.text) {
      context.lines.push({
        identity,
        sender,
        time: formattedTime,
        content: extracted.text,
        depth: context.depth,
      })
    }

    for (const nestedNode of extracted.forwardNodes.slice(0, MAX_FORWARDS_PER_LEVEL)) {
      if (context.lines.length >= context.maxMessages) break
      await unpackForwardNode(nestedNode, { ...context, depth: context.depth + 1 })
    }
  }
}

async function unpackPreExpandedSatoriForward(
  childMessages: h[],
  forwardId: string,
  context: ForwardUnpackContext,
): Promise<void> {
  const previewLines: UnpackedForwardMessage[] = []
  const previewMedia: IncomingMediaRef[] = []
  const previewCardLinks: ExtractedCardLink[] = []
  const nestedNodes: h[] = []

  for (const messageNode of childMessages) {
    if (context.lines.length + previewLines.length >= context.maxMessages) break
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
    previewCardLinks.push(...extracted.cardLinks)
    if (extracted.text) {
      previewLines.push({ identity, sender, content: extracted.text, depth: context.depth })
    }
    nestedNodes.push(...extracted.forwardNodes)
  }

  // If Satori only delivered text placeholders like `[图片]` without real media refs,
  // try fetching the full forward payload via `getForwardMsg` before falling back to previews.
  const isPlaceholderOnly =
    previewMedia.length === 0 &&
    previewLines.some((line) => PLACEHOLDER_MEDIA_REGEX.test(line.content))

  if (isPlaceholderOnly && forwardId && (await fetchAndUnpackForwardViaInternal(forwardId, context))) {
    return
  }

  context.lines.push(...previewLines)
  context.media.push(...previewMedia)
  context.cardLinks.push(...previewCardLinks)
  for (const nestedNode of nestedNodes.slice(0, MAX_FORWARDS_PER_LEVEL)) {
    if (context.lines.length >= context.maxMessages) break
    await unpackForwardNode(nestedNode, { ...context, depth: context.depth + 1 })
  }
}

async function unpackForwardNode(
  node: h,
  context: ForwardUnpackContext,
  fallbackMessageId?: string,
): Promise<void> {
  if (context.depth > context.maxDepth || context.lines.length >= context.maxMessages) return

  const inlineItems = (node.attrs as Record<string, unknown> | undefined)?._inlineMessages
  if (Array.isArray(inlineItems) && inlineItems.length > 0) {
    await unpackRawOneBotForwardItems(inlineItems, context)
    return
  }

  const forwardId = String(
    node.attrs?.id ??
      node.attrs?.resid ??
      node.attrs?.resId ??
      node.attrs?.messageId ??
      (context.depth === 1 ? fallbackMessageId ?? '' : ''),
  ).trim()

  const childMessages = (node.children ?? []).filter((child) => child.type === 'message')
  if (childMessages.length > 0) {
    await unpackPreExpandedSatoriForward(childMessages, forwardId, context)
    return
  }

  if (forwardId) {
    await fetchAndUnpackForwardViaInternal(forwardId, context)
  }
}

function convertNativeNTElementsToSatori(elements: readonly NTRawMessageElement[] | undefined): h[] {
  if (!Array.isArray(elements) || elements.length === 0) return []
  const result: h[] = []
  for (const element of elements) {
    if (!element) continue
    if (element.textElement) {
      const atType = Number(element.textElement.atType ?? 0)
      if (atType === 2 && element.textElement.atUin) {
        result.push(
          h('at', {
            id: String(element.textElement.atUin),
            name: String(element.textElement.content ?? '').replace(/^@/, ''),
          }),
        )
      } else if (element.textElement.content) {
        result.push(h.text(element.textElement.content))
      }
    } else if (element.picElement) {
      const originUrl = String(element.picElement.originImageUrl ?? '').trim()
      const url = /^https?:\/\//i.test(originUrl) ? originUrl : ''
      result.push(
        h('img', {
          src: url,
          file: String(element.picElement.fileUuid ?? element.picElement.fileName ?? ''),
          summary: String(element.picElement.summary ?? ''),
        }),
      )
    } else if (element.faceElement) {
      result.push(
        h('face', {
          id: String(element.faceElement.faceIndex ?? ''),
          ...(element.faceElement.faceText ? { name: element.faceElement.faceText } : {}),
        }),
      )
    } else if (element.marketFaceElement) {
      result.push(
        h('mface', {
          summary: String(element.marketFaceElement.faceName ?? '商城表情'),
          emojiId: String(element.marketFaceElement.emojiId ?? ''),
        }),
      )
    } else if (element.arkElement?.bytesData) {
      result.push(h('ntqq:ark', { data: element.arkElement.bytesData }))
    } else if (element.markdownElement?.content) {
      result.push(h.text(element.markdownElement.content))
    } else if (element.fileElement) {
      result.push(
        h('file', {
          id: String(element.fileElement.fileUuid ?? ''),
          name: String(element.fileElement.fileName ?? '文件'),
        }),
      )
    } else if (element.videoElement) {
      result.push(h('video', {}))
    } else if (element.pttElement) {
      const ptt = element.pttElement
      const attrs: Record<string, string> = {}
      const fileId = String(ptt.fileName ?? ptt.fileUuid ?? '').trim()
      if (fileId) attrs.file = fileId
      if (ptt.fileUuid) attrs.fileUuid = String(ptt.fileUuid).trim()
      const duration = Number(ptt.duration)
      if (Number.isFinite(duration) && duration > 0 && duration <= 3600) {
        attrs.duration = String(Math.round(duration))
      }
      if (typeof ptt.text === 'string' && ptt.text.trim()) {
        attrs.transcript = ptt.text.trim()
      }
      result.push(h('audio', attrs))
    } else if (element.multiForwardMsgElement || element.elementType === 16) {
      result.push(...extractNTMultiForwardNodes([element]))
    }
  }
  return result
}

async function unpackNativeNTForwardMessages(
  rawMessages: readonly NTRawMessage[],
  context: ForwardUnpackContext,
): Promise<void> {
  for (const rawMsg of rawMessages) {
    if (context.lines.length >= context.maxMessages) break
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const identity: UserIdentity = {
      userId: cleanIdentityString(rawMsg.senderUin),
      userNick: cleanIdentityString(rawMsg.sendNickName),
      groupNick: cleanIdentityString(rawMsg.sendMemberName),
    }
    const sender = getPreferredDisplayName(identity, DEFAULT_FORWARD_SENDER)
    const rawTime = Number(rawMsg.msgTime ?? 0)
    const formattedTime =
      rawTime > 0
        ? new Date(rawTime < EPOCH_MS_THRESHOLD ? rawTime * MS_PER_SECOND : rawTime).toLocaleTimeString(
            'zh-CN',
            { hour: '2-digit', minute: '2-digit', hour12: false },
          )
        : undefined

    const extracted = extractInlineElementTextAndMedia(
      convertNativeNTElementsToSatori(rawMsg.elements),
      { source: `合并转发·${sender}` },
    )
    context.media.push(...extracted.media)
    context.cardLinks.push(...extracted.cardLinks)

    if (extracted.text) {
      context.lines.push({
        identity,
        sender,
        time: formattedTime,
        content: extracted.text,
        depth: context.depth,
      })
    }

    for (const nestedNode of extracted.forwardNodes.slice(0, MAX_FORWARDS_PER_LEVEL)) {
      if (context.lines.length >= context.maxMessages) break
      await unpackForwardNode(nestedNode, { ...context, depth: context.depth + 1 })
    }
  }
}

async function fetchAndUnpackForwardViaInternal(
  forwardId: string,
  context: ForwardUnpackContext,
): Promise<boolean> {
  if (context.budget.visitedIds.has(forwardId) || context.budget.remainingRpcCalls <= 0) {
    return false
  }
  const internal = getQQInternal(context.bot)
  const hasOneBotForward = typeof internal?.getForwardMsg === 'function'
  const hasNativeForward = typeof internal?.messages?.getForwardedMsgs === 'function'
  if (!hasOneBotForward && !hasNativeForward) return false

  context.budget.visitedIds.add(forwardId)

  if (hasOneBotForward && internal?.getForwardMsg && context.budget.remainingRpcCalls > 0) {
    context.budget.remainingRpcCalls--
    try {
      const response = await internal.getForwardMsg({ id: forwardId, message_id: forwardId })
      const root = unwrapOneBotPayload(response) as Record<string, unknown> | unknown[] | undefined
      const rawItems: unknown[] = Array.isArray((root as Record<string, unknown> | undefined)?.messages)
        ? ((root as Record<string, unknown>).messages as unknown[])
        : Array.isArray((root as Record<string, unknown> | undefined)?.message)
          ? ((root as Record<string, unknown>).message as unknown[])
          : Array.isArray(root)
            ? root
            : []

      if (rawItems.length > 0) {
        await unpackRawOneBotForwardItems(rawItems, context)
        return true
      }
    } catch {
      // Fall through to native NTQQ `getForwardedMsgs` when available
    }
  }

  if (
    hasNativeForward &&
    internal?.messages?.getForwardedMsgs &&
    context.budget.remainingRpcCalls > 0
  ) {
    context.budget.remainingRpcCalls--
    try {
      const response = await internal.messages.getForwardedMsgs(forwardId)
      const msgList = Array.isArray(response?.msgList) ? (response.msgList as NTRawMessage[]) : []
      if (msgList.length > 0) {
        await unpackNativeNTForwardMessages(msgList, context)
        return true
      }
    } catch {
      return false
    }
  }

  return false
}

/**
 * Parses trusted Satori XML returned by `bot.getMessage()` / `session.event.message.quote.content`
 * (where adapter serialization already XML-escaped user text) while keeping OneBot `[CQ:...]` support.
 */
function parseAdapterMessageContent(rawContent: unknown): h[] {
  if (typeof rawContent === 'string') {
    if (!rawContent.trim()) return []
    if (rawContent.includes('[CQ:')) {
      return parseOneBotSegmentsToElements(rawContent)
    }
    if (SATORI_TAG_REGEX.test(rawContent)) {
      try {
        return h.parse(rawContent)
      } catch {
        return [h.text(rawContent)]
      }
    }
    return [h.text(rawContent)]
  }
  return parseOneBotSegmentsToElements(rawContent)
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
        fetchedElements = parseAdapterMessageContent(fetched.content)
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
    if (contentChildren.length > 0) quoteElements.push(...contentChildren)
  }

  if (quoteElements.length === 0 && params.quote?.content) {
    quoteElements = parseAdapterMessageContent(params.quote.content)
  }

  let quoteAuthor = getPreferredDisplayName(quoteIdentity, '') || undefined
  const formatQuoteSource = () => (quoteAuthor ? `引用消息·${quoteAuthor}` : '引用消息')

  let extractedQuote =
    quoteElements.length > 0
      ? extractInlineElementTextAndMedia(quoteElements, {
          selfId: params.selfId,
          source: formatQuoteSource(),
          messageId: quoteId,
        })
      : undefined

  const shouldFetchFullQuote =
    quoteElements.length === 0 ||
    (extractedQuote !== undefined &&
      extractedQuote.media.length === 0 &&
      extractedQuote.forwardNodes.length === 0 &&
      (PLACEHOLDER_MEDIA_REGEX.test(extractedQuote.text) ||
        (extractedQuote.cardLinks.length === 0 && PLACEHOLDER_CARD_REGEX.test(extractedQuote.text))))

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
        messageId: quoteId,
      })
    } else if (extractedQuote && quoteAuthor) {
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
      return `${indent}${timePrefix}${identityTag} ${line.sender}：${neutralizeActionTags(line.content)}`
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
  rawEventData?: unknown
  readForwardMessages?: boolean
  maxForwardDepth?: number
  maxForwardMessages?: number
}): Promise<ExtractedMessageContent> {
  const baseExtraction = extractInlineElementTextAndMedia(params.elements, {
    selfId: params.selfId,
    messageId: params.messageId,
  })
  const media: IncomingMediaRef[] = [...baseExtraction.media]
  const cardLinks: ExtractedCardLink[] = [...baseExtraction.cardLinks]
  let baseText = baseExtraction.text

  // QQ Official adapters may attach `ark_data` on `session.event._data` rather than as an inline element.
  if (cardLinks.length === 0 && params.rawEventData && typeof params.rawEventData === 'object') {
    const rawRecord = params.rawEventData as Record<string, unknown>
    const inner =
      rawRecord.d && typeof rawRecord.d === 'object'
        ? (rawRecord.d as Record<string, unknown>)
        : rawRecord
    const arkData = serializeJsonCardAttr(inner.ark_data)
    if (arkData) {
      const parsedArk = extractJsonCardInfo(arkData)
      if (parsedArk.links.length > 0) cardLinks.push(...parsedArk.links)
      if (!baseText && parsedArk.summary) baseText = parsedArk.summary
    }
  }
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
    cardLinks.push(...resolvedQuote.extracted.cardLinks)
    for (const forwardNode of resolvedQuote.extracted.forwardNodes) {
      pendingForwardTargets.push({ node: forwardNode, fallbackMessageId: resolvedQuote.quoteId })
    }
    allMentionedIdentities.push(...resolvedQuote.extracted.mentionedIdentities)
  }

  const forwardLines: UnpackedForwardMessage[] = []
  if (params.readForwardMessages !== false && pendingForwardTargets.length > 0) {
    const unpackContext: ForwardUnpackContext = {
      bot: params.bot,
      depth: 1,
      maxDepth: Math.max(1, params.maxForwardDepth ?? DEFAULT_MAX_FORWARD_DEPTH),
      maxMessages: Math.max(
        MIN_MAX_FORWARD_MESSAGES,
        params.maxForwardMessages ?? DEFAULT_MAX_FORWARD_MESSAGES,
      ),
      budget: {
        visitedIds: new Set<string>(),
        remainingRpcCalls: MAX_FORWARD_RPC_CALLS,
      },
      lines: forwardLines,
      media,
      cardLinks,
    }
    for (const target of pendingForwardTargets.slice(0, MAX_FORWARDS_PER_LEVEL)) {
      await unpackForwardNode(target.node, unpackContext, target.fallbackMessageId)
    }
  }

  // If unpacking produced zero lines (e.g. expired resId, unavailable RPC, or readForwardMessages=false),
  // preserve any card/XML preview snippet so the bot still knows what the forwarded record summarized.
  if (forwardLines.length === 0 && pendingForwardTargets.length > 0) {
    const previewSnippets = pendingForwardTargets
      .map((target) => String(target.node.attrs?.preview ?? '').trim())
      .filter(Boolean)
    if (previewSnippets.length > 0) {
      const joinedPreview = previewSnippets.join(' ; ')
      baseText =
        baseText === '[合并转发聊天记录]'
          ? `[合并转发聊天记录: ${joinedPreview}]`
          : `${baseText ? `${baseText} ` : ''}[合并转发预览: ${joinedPreview}]`
    }
  }

  const dedupedMedia = dedupeMediaRefs(media)
  const dedupedCardLinks = dedupeCardLinks(cardLinks)
  const forwardIdentities = dedupeIdentities(forwardLines.map((line) => line.identity))

  return {
    text: baseText,
    media: dedupedMedia,
    cardLinks: dedupedCardLinks,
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
