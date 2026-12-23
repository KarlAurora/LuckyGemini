import { h, type Bot, type NeutralEvent, type NeutralUser, type Session } from '@luckylillia/plugin-sdk'
import { MS_PER_SECOND } from '../utils/math.js'
import { decodeHtmlEntities } from './forward-card-parser.js'

const NTQQ_ELEMENT_TYPE_MULTI_FORWARD = 16
const NTQQ_CHAT_TYPE_GROUP = 2
const NTQQ_AT_TYPE_ALL = 1
const NTQQ_AT_TYPE_ONE = 2
const SATORI_CHANNEL_TYPE_TEXT = 0
const SATORI_CHANNEL_TYPE_DIRECT = 1
const EPOCH_MS_THRESHOLD = 1e12
const MAX_PREVIEW_LINES = 6
const MAX_PREVIEW_CHARS = 320

const XML_RESID_REGEX = /\b(?:m_resid|resid)\s*=\s*["']([^"']+)["']/i
const XML_FILENAME_REGEX = /\b(?:m_fileName|fileName)\s*=\s*["']([^"']+)["']/i
const XML_BRIEF_REGEX = /\bbrief\s*=\s*["']([^"']+)["']/i
const XML_TITLE_TAG_REGEX = /<title\b[^>]*>([^<]+)<\/title>/gi
const XML_SUMMARY_TAG_REGEX = /<summary\b[^>]*>([^<]+)<\/summary>/i

/**
 * Multi-forward element attached to `NTRawMessage.elements` by `@luckylillia-dev/plugin-nt-protocol`.
 */
export interface NTMultiForwardMsgElement {
  xmlContent?: string
  resId?: string
  fileName?: string
  title?: string | null
  preview?: string[] | null
  summary?: string | null
  prompt?: string | null
}

/**
 * Voice/PTT element attached to `NTRawMessage.elements` by `@luckylillia-dev/plugin-nt-protocol`.
 */
export interface NTPttElement {
  duration?: number | string
  fileName?: string
  filePath?: string
  fileSize?: number | string
  fileUuid?: string
  formatType?: number
  md5HexStr?: string
  text?: string
}

/** Normalized voice metadata extracted from an NTQQ `pttElement` for Satori enrichment. */
export interface NTPttMetadata {
  fileName?: string
  fileUuid?: string
  durationSec?: number
  transcript?: string
}

/**
 * Minimal subset of an NTQQ raw message element inspected when bridging dropped merged forwards
 * or enriching voice (`pttElement`) metadata.
 */
export interface NTRawMessageElement {
  elementType?: number
  textElement?: {
    atType?: number
    atUin?: number | string
    content?: string
  }
  replyElement?: Record<string, unknown>
  picElement?: {
    originImageUrl?: string
    fileName?: string
    fileUuid?: string
    summary?: string
  }
  pttElement?: NTPttElement
  videoElement?: Record<string, unknown>
  fileElement?: {
    fileName?: string
    fileUuid?: string
  }
  marketFaceElement?: {
    faceName?: string
    emojiId?: string
  }
  faceElement?: {
    faceIndex?: number
    faceText?: string
  }
  arkElement?: {
    bytesData?: string
  }
  markdownElement?: {
    content?: string
  }
  inlineKeyboardElement?: {
    rows?: unknown[]
  }
  multiForwardMsgElement?: NTMultiForwardMsgElement
}

/**
 * Minimal subset of `RawMessage` emitted in `@luckylillia-dev/plugin-nt-protocol`'s `nt/message-created`.
 */
export interface NTRawMessage {
  msgId?: string
  msgTime?: number | string
  msgSeq?: number | string
  senderUid?: string
  senderUin?: number | string
  peerUid?: string
  peerUin?: number | string
  sendNickName?: string
  sendMemberName?: string
  chatType?: number
  elements?: NTRawMessageElement[]
  peerName?: string
}

/**
 * Payload emitted on the shared Cordis bus as `nt/message-created` by `@luckylillia-dev/plugin-nt-protocol`.
 */
export interface NTMessageCreatedPayload {
  message?: NTRawMessage
}

/**
 * Encodes an NTQQ message ID using the exact `${chatType}|${peerUid}|${msgSeq}` convention
 * used by `@luckylillia-dev/plugin-nt-protocol`'s universal Satori adapter.
 */
export function encodeNTQQMessageId(
  chatType: number | undefined,
  peerUid: string | undefined,
  msgSeq: number | string | undefined,
): string | undefined {
  const normalizedChatType = Number(chatType)
  const normalizedPeerUid = String(peerUid ?? '').trim()
  const normalizedSeq = String(msgSeq ?? '').trim()
  if (!Number.isFinite(normalizedChatType) || !normalizedPeerUid || !normalizedSeq) {
    return undefined
  }
  return `${normalizedChatType}|${normalizedPeerUid}|${normalizedSeq}`
}

/**
 * Resolves guild/channel/direct routing from an NTQQ `RawMessage`, matching `decodeGuildChannelId`.
 */
export function resolveNTQQChannelRouting(message: NTRawMessage): {
  guildId?: string
  channelId?: string
  isDirect: boolean
} {
  if (message.chatType === NTQQ_CHAT_TYPE_GROUP) {
    const groupId = String(message.peerUid || message.peerUin || '').trim()
    return groupId
      ? { guildId: groupId, channelId: groupId, isDirect: false }
      : { isDirect: false }
  }
  const peerUin = String(message.peerUin ?? message.senderUin ?? '').trim()
  return peerUin
    ? { guildId: undefined, channelId: `private:${peerUin}`, isDirect: true }
    : { isDirect: true }
}

/**
 * Extracts a compact human-readable preview from a QQ MultiMsg XML payload (`serviceID="35"`).
 */
export function extractMultiForwardXmlPreview(rawXml: string): {
  resId: string
  fileName: string
  preview: string
} {
  const trimmed = rawXml.trim()
  if (!trimmed) return { resId: '', fileName: '', preview: '' }

  const resId = decodeHtmlEntities(trimmed.match(XML_RESID_REGEX)?.[1] ?? '').trim()
  const fileName = decodeHtmlEntities(trimmed.match(XML_FILENAME_REGEX)?.[1] ?? '').trim()

  const parts: string[] = []
  const seen = new Set<string>()
  const pushPart = (raw?: string | null) => {
    if (!raw) return
    const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim()
    if (!cleaned || seen.has(cleaned)) return
    seen.add(cleaned)
    parts.push(cleaned)
  }

  for (const match of trimmed.matchAll(XML_TITLE_TAG_REGEX)) {
    if (parts.length >= MAX_PREVIEW_LINES) break
    pushPart(match[1])
  }
  pushPart(trimmed.match(XML_SUMMARY_TAG_REGEX)?.[1])
  if (parts.length === 0) {
    pushPart(trimmed.match(XML_BRIEF_REGEX)?.[1])
  }

  return {
    resId,
    fileName,
    preview: parts.join(' | ').slice(0, MAX_PREVIEW_CHARS),
  }
}

/**
 * Extracts `<forward .../>` Satori elements from an NTQQ `RawMessage`'s `multiForwardMsgElement` entries.
 */
export function extractNTMultiForwardNodes(elements: readonly NTRawMessageElement[] | undefined): h[] {
  if (!Array.isArray(elements) || elements.length === 0) return []
  const forwardNodes: h[] = []

  for (const element of elements) {
    const multiForward = element?.multiForwardMsgElement
    if (!multiForward && element?.elementType !== NTQQ_ELEMENT_TYPE_MULTI_FORWARD) {
      continue
    }

    const xmlInfo = extractMultiForwardXmlPreview(String(multiForward?.xmlContent ?? ''))
    const resId = String(multiForward?.resId ?? '').trim() || xmlInfo.resId
    const fileName = String(multiForward?.fileName ?? '').trim() || xmlInfo.fileName

    const previewParts: string[] = []
    if (multiForward?.title?.trim()) previewParts.push(multiForward.title.trim())
    if (Array.isArray(multiForward?.preview)) {
      for (const line of multiForward.preview.slice(0, MAX_PREVIEW_LINES)) {
        const cleaned = String(line ?? '').trim()
        if (cleaned && !previewParts.includes(cleaned)) previewParts.push(cleaned)
      }
    }
    if (multiForward?.summary?.trim()) previewParts.push(multiForward.summary.trim())
    const preview =
      (previewParts.length > 0 ? previewParts.join(' | ') : xmlInfo.preview)
        .slice(0, MAX_PREVIEW_CHARS)
        .trim()

    if (!resId && !preview) continue

    const attrs: Record<string, string> = { id: resId }
    if (fileName) attrs.fileName = fileName
    if (preview) attrs.preview = preview
    forwardNodes.push(h('forward', attrs))
  }

  return forwardNodes
}

/**
 * Extracts normalized PTT voice metadata (`fileName`, `fileUuid`, `durationSec`, `transcript`)
 * from an NTQQ `RawMessage`'s elements so Satori `<audio>` nodes (which only carry `src`/`duration`)
 * can still fall back to `getRecord` if local SILK decoding is unavailable.
 */
export function extractNTPttMetadata(
  elements: readonly NTRawMessageElement[] | undefined,
): NTPttMetadata[] {
  if (!Array.isArray(elements) || elements.length === 0) return []
  const items: NTPttMetadata[] = []
  for (const element of elements) {
    const ptt = element?.pttElement
    if (!ptt) continue
    const fileName = String(ptt.fileName ?? '').trim() || undefined
    const fileUuid = String(ptt.fileUuid ?? '').trim() || undefined
    const rawDuration = Number(ptt.duration)
    const durationSec =
      Number.isFinite(rawDuration) && rawDuration > 0 && rawDuration <= 3600
        ? Math.round(rawDuration)
        : undefined
    const transcript = typeof ptt.text === 'string' && ptt.text.trim() ? ptt.text.trim() : undefined
    if (fileName || fileUuid || durationSec !== undefined || transcript) {
      items.push({ fileName, fileUuid, durationSec, transcript })
    }
  }
  return items
}

/**
 * Enriches Satori `<audio>` / `<voice>` / `<record>` elements with missing `file`, `fileUuid`,
 * `duration`, and `transcript` attributes captured from NTQQ `nt/message-created` `pttElement`s.
 */
export function enrichSatoriAudioElements(
  elements: readonly h[],
  pttList: readonly NTPttMetadata[],
): h[] {
  if (pttList.length === 0 || elements.length === 0) return [...elements]
  let pttCursor = 0

  const visit = (nodes: readonly h[]): h[] =>
    nodes.map((node) => {
      if (
        (node.type === 'audio' || node.type === 'voice' || node.type === 'record') &&
        pttCursor < pttList.length
      ) {
        const meta = pttList[pttCursor++]
        const attrs = { ...(node.attrs ?? {}) }
        if (!attrs.file && !attrs.file_id && !attrs.fileId) {
          const fallbackFile = meta.fileName || meta.fileUuid
          if (fallbackFile) attrs.file = fallbackFile
        }
        if (!attrs.fileUuid && meta.fileUuid) {
          attrs.fileUuid = meta.fileUuid
        }
        if (attrs.duration === undefined && meta.durationSec !== undefined) {
          attrs.duration = meta.durationSec
        }
        if (!attrs.transcript && meta.transcript) {
          attrs.transcript = meta.transcript
        }
        return h(node.type, attrs, node.children)
      }
      if (node.children?.length && node.type !== 'quote') {
        return h(node.type, node.attrs, visit(node.children))
      }
      return node
    })

  return visit(elements)
}

/**
 * Mirrors `@luckylillia-dev/plugin-nt-protocol`'s `decodeElement()` branches.
 * Returns `true` when the NTQQ universal adapter will decode at least one non-forward Satori element
 * and therefore dispatch `bot/session` + `bot/message` on its own.
 */
export function hasSatoriDecodableElements(
  elements: readonly NTRawMessageElement[] | undefined,
): boolean {
  if (!Array.isArray(elements) || elements.length === 0) return false
  for (const element of elements) {
    if (!element) continue
    if (element.textElement) {
      const atType = Number(element.textElement.atType ?? 0)
      if (
        atType === NTQQ_AT_TYPE_ALL ||
        atType === NTQQ_AT_TYPE_ONE ||
        Boolean(element.textElement.content)
      ) {
        return true
      }
    }
    if (
      element.replyElement ||
      element.picElement ||
      element.pttElement ||
      element.videoElement ||
      element.fileElement ||
      element.marketFaceElement ||
      element.faceElement ||
      element.arkElement ||
      Boolean(element.markdownElement?.content) ||
      Boolean(element.inlineKeyboardElement?.rows)
    ) {
      return true
    }
  }
  return false
}

/**
 * Builds a Satori-compatible `Session` for a standalone NTQQ merged forward message that
 * `@luckylillia-dev/plugin-nt-protocol`'s universal `decodeElement()` dropped before dispatch.
 */
export function createSyntheticNTForwardSession(params: {
  bot: Bot
  rawMessage: NTRawMessage
  forwardElements: h[]
  nowMs?: number
}): Session | undefined {
  const { bot, rawMessage, forwardElements } = params
  if (forwardElements.length === 0) return undefined

  const userId = String(rawMessage.senderUin ?? '').trim()
  if (!userId) return undefined

  const { guildId, channelId, isDirect } = resolveNTQQChannelRouting(rawMessage)
  if (!channelId) return undefined

  const messageId =
    encodeNTQQMessageId(rawMessage.chatType, rawMessage.peerUid || guildId, rawMessage.msgSeq) ??
    (String(rawMessage.msgId ?? '').trim() || undefined)

  // Match `NTQQBot.event()` which stamps `event.timestamp = Date.now()` so watermarks (`lastScanAt`)
  // never misclassify a freshly received forward due to whole-second `msgTime` truncation or clock skew.
  const timestamp = params.nowMs ?? Date.now()
  const rawMsgTime = Number(rawMessage.msgTime ?? 0)
  const createdAt =
    Number.isFinite(rawMsgTime) && rawMsgTime > 0
      ? rawMsgTime < EPOCH_MS_THRESHOLD
        ? rawMsgTime * MS_PER_SECOND
        : rawMsgTime
      : timestamp

  const userNick = String(rawMessage.sendNickName ?? '').trim()
  const groupNick = isDirect ? '' : String(rawMessage.sendMemberName ?? '').trim()
  const groupName = !isDirect ? String(rawMessage.peerName ?? '').trim() || undefined : undefined
  const content = forwardElements.map((element) => element.toString()).join('')

  const user: NeutralUser = {
    id: userId,
    ...(userNick ? { name: userNick } : {}),
  }

  const event: NeutralEvent = {
    sn: 0,
    type: 'message-created',
    self_id: bot.selfId,
    platform: bot.platform,
    timestamp,
    user,
    ...(guildId
      ? {
          guild: {
            id: guildId,
            ...(groupName ? { name: groupName } : {}),
          },
          member: {
            user,
            ...(groupNick ? { nick: groupNick } : {}),
          },
        }
      : {}),
    channel: {
      id: channelId,
      ...(groupName ? { name: groupName } : {}),
      type: isDirect ? SATORI_CHANNEL_TYPE_DIRECT : SATORI_CHANNEL_TYPE_TEXT,
    },
    message: {
      ...(messageId ? { id: messageId } : {}),
      content,
      created_at: createdAt,
    },
  }

  return {
    bot,
    event,
    type: 'message-created',
    platform: bot.platform,
    selfId: bot.selfId,
    timestamp,
    userId,
    channelId,
    guildId,
    messageId,
    isDirect,
    content,
    elements: forwardElements,
    stripped: {
      content,
      atSelf: false,
    },
    send: (fragment) => bot.sendMessage(channelId, fragment),
    reply: (fragment) =>
      bot.sendMessage(channelId, fragment, messageId ? { quote: messageId } : undefined),
    sendQueued: async (fragment, delay) => {
      if (delay && delay > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
      }
      return bot.sendMessage(channelId, fragment)
    },
    prompt: async () => undefined,
  }
}
