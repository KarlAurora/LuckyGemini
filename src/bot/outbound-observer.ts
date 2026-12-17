import type { Bot, h } from '@luckylillia/plugin-sdk'
import { neutralizeActionTags } from '../utils/fs.js'
import type { GroupPresenceRecord } from './presence.js'
import {
  extractCanonicalGroupId,
  type ChatRuntimeState,
} from './session-scope.js'

const DIRECT_CHANNEL_PREFIX = 'private:'
const GROUP_SCOPE_PREFIX = 'group:'
const DIRECT_SCOPE_PREFIX = 'direct:'
const DEFAULT_MAX_OUTBOUND_MEMORY_CHARS = 800
const MAX_FORWARD_PREVIEW_NODES = 6
const CRLF_REGEX = /\r\n?/g
const EXCESS_NEWLINES_REGEX = /\n{3,}/g

/** Cached mapping from an observed `(bot.sid, channelId)` pair to its canonical workspace scope. */
export interface ChannelScopeInfo {
  scopeId: string
  isDirect: boolean
  rawGroupId?: string
  groupName?: string
}

/** Resolved target scope for an outbound `bot/before-send` call. */
export interface ResolvedOutboundScope {
  scopeId: string
  isDirect: boolean
  rawGroupId?: string
  canonicalGroupId?: string
  groupName?: string
}

/**
 * Tracks Satori `h` elements constructed by LuckyGemini itself so the `bot/before-send`
 * cross-plugin observer skips LuckyGemini's own replies (which are already recorded via
 * `observeBotSelfMessage`) and `/lg` administrative outputs.
 *
 * Uses a `WeakSet` on element references (preserved across `h.normalize()` and `sendQueued()`),
 * so entries are automatically garbage-collected without timers or leaks.
 */
export class OwnOutboundTracker {
  private readonly ownedElements = new WeakSet<h>()

  /** Marks one or more Satori elements as originating from LuckyGemini and returns them unchanged. */
  mark<T extends h | h[]>(fragment: T): T {
    if (Array.isArray(fragment)) {
      for (const element of fragment) {
        this.ownedElements.add(element)
      }
    } else {
      this.ownedElements.add(fragment)
    }
    return fragment
  }

  /** Returns true if any element in `elements` was marked as originating from LuckyGemini. */
  isOwn(elements: readonly h[]): boolean {
    return elements.some((element) => this.ownedElements.has(element))
  }
}

function readAttrString(element: h, key: string): string {
  const value = element.attrs?.[key]
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return String(value)
  return ''
}

function formatForwardChildrenPreview(children: readonly h[]): string {
  const lines: string[] = []
  for (const child of children) {
    if (lines.length >= MAX_FORWARD_PREVIEW_NODES) break
    if (child.type !== 'message') {
      const text = formatElementsRecursive([child]).trim()
      if (text) lines.push(text)
      continue
    }
    let authorName = ''
    const bodyChildren: h[] = []
    for (const part of child.children ?? []) {
      if (part.type === 'author') {
        authorName = readAttrString(part, 'name') || readAttrString(part, 'id')
      } else {
        bodyChildren.push(part)
      }
    }
    const bodyText = formatElementsRecursive(bodyChildren).trim()
    if (!bodyText) continue
    lines.push(authorName ? `${authorName}: ${bodyText}` : bodyText)
  }
  return lines.join('\n')
}

function formatElementsRecursive(elements: readonly h[]): string {
  const parts: string[] = []

  for (const element of elements) {
    switch (element.type) {
      case 'text': {
        const content = element.attrs?.content
        if (content !== undefined && content !== null) {
          parts.push(String(content))
        }
        break
      }
      case 'br': {
        parts.push('\n')
        break
      }
      case 'p': {
        const inner = formatElementsRecursive(element.children ?? []).trim()
        if (inner) {
          if (parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
            parts.push('\n')
          }
          parts.push(inner, '\n')
        }
        break
      }
      case 'quote': {
        // Skip raw quote element IDs; quoted context is already adjacent in workingBuffer.
        break
      }
      case 'at': {
        if (readAttrString(element, 'type') === 'all') {
          parts.push('@全体成员')
        } else {
          const target = readAttrString(element, 'name') || readAttrString(element, 'id')
          if (target) parts.push(`@${target}`)
        }
        break
      }
      case 'face': {
        const label = readAttrString(element, 'name') || readAttrString(element, 'id')
        parts.push(label ? `[QQ表情:${label}]` : '[QQ表情]')
        break
      }
      case 'image':
      case 'img': {
        parts.push('[图片]')
        break
      }
      case 'audio':
      case 'voice':
      case 'record': {
        parts.push('[语音]')
        break
      }
      case 'video': {
        parts.push('[视频]')
        break
      }
      case 'file': {
        const title = readAttrString(element, 'title') || readAttrString(element, 'name')
        parts.push(title ? `[文件:${title}]` : '[文件]')
        break
      }
      case 'card': {
        const title = readAttrString(element, 'title')
        const desc = readAttrString(element, 'desc')
        const url = readAttrString(element, 'url')
        const detail = [title, desc].filter(Boolean).join(' - ') || url
        parts.push(detail ? `[卡片:${detail}]` : '[卡片]')
        break
      }
      case 'markdown': {
        const raw =
          typeof element.attrs?.content === 'string'
            ? element.attrs.content
            : formatElementsRecursive(element.children ?? [])
        if (raw.trim()) parts.push(raw)
        break
      }
      case 'message': {
        if (element.attrs?.forward) {
          const preview = formatForwardChildrenPreview(element.children ?? [])
          parts.push(preview ? `[合并转发消息]\n${preview}` : '[合并转发消息]')
        } else {
          const inner = formatElementsRecursive(element.children ?? [])
          if (inner) parts.push(inner)
        }
        break
      }
      default: {
        if (element.children?.length) {
          const inner = formatElementsRecursive(element.children)
          if (inner) parts.push(inner)
        }
        break
      }
    }
  }

  return parts.join('')
}

/**
 * Converts outbound Satori `h[]` elements sent by another plugin (e.g., LuckySealDice roll
 * results, LuckyMusicVoice replies, or SubX pushes) into a safe, bounded plain-text summary
 * suitable for LuckyGemini's `workingBuffer`.
 */
export function formatOutboundElementsForMemory(
  elements: readonly h[],
  maxChars = DEFAULT_MAX_OUTBOUND_MEMORY_CHARS,
): string {
  if (!elements.length) return ''
  const normalized = formatElementsRecursive(elements)
    .replace(CRLF_REGEX, '\n')
    .replace(EXCESS_NEWLINES_REGEX, '\n\n')
    .trim()
  if (!normalized) return ''

  const neutralized = neutralizeActionTags(normalized)
  if (neutralized.length <= maxChars) return neutralized
  return `${neutralized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Resolves the canonical workspace scope for an outbound `bot.sendMessage(channelId, ...)` call.
 * Prefers previously observed channel-to-scope mappings so guild subchannels and aliased
 * workspaces resolve identically to inbound `Session` events.
 */
export function resolveOutboundChannelScope(params: {
  bot: Pick<Bot, 'sid' | 'selfId'>
  channelId: string
  cachedChannel?: ChannelScopeInfo
  presenceRecords?: readonly GroupPresenceRecord[]
  runtime?: ChatRuntimeState
}): ResolvedOutboundScope {
  const { bot, channelId, cachedChannel, presenceRecords, runtime } = params

  if (cachedChannel) {
    return {
      scopeId: cachedChannel.scopeId,
      isDirect: cachedChannel.isDirect,
      rawGroupId: cachedChannel.rawGroupId,
      canonicalGroupId: cachedChannel.isDirect
        ? undefined
        : extractCanonicalGroupId(cachedChannel.scopeId, cachedChannel.rawGroupId),
      groupName: cachedChannel.groupName,
    }
  }

  if (channelId.startsWith(DIRECT_CHANNEL_PREFIX)) {
    const rawUserId = channelId.slice(DIRECT_CHANNEL_PREFIX.length).trim()
    const rawScopeId = `${DIRECT_SCOPE_PREFIX}${rawUserId || 'unknown'}`
    const scopeId = runtime?.workspaces
      ? runtime.workspaces.resolveCanonicalScopeId(rawScopeId)
      : rawScopeId
    return {
      scopeId,
      isDirect: true,
    }
  }

  const matchedPresence = presenceRecords?.find(
    (record) =>
      record.channelId === channelId &&
      (record.bot === bot || record.bot.sid === bot.sid || record.selfId === bot.selfId),
  )
  if (matchedPresence) {
    return {
      scopeId: matchedPresence.scopeId,
      isDirect: false,
      rawGroupId: matchedPresence.groupId,
      canonicalGroupId: extractCanonicalGroupId(matchedPresence.scopeId, matchedPresence.groupId),
      groupName: matchedPresence.groupName,
    }
  }

  const rawGroupId = channelId
  const rawScopeId = `${GROUP_SCOPE_PREFIX}${channelId}`
  const scopeId = runtime?.workspaces
    ? runtime.workspaces.resolveCanonicalScopeId(rawScopeId)
    : rawScopeId
  return {
    scopeId,
    isDirect: false,
    rawGroupId,
    canonicalGroupId: extractCanonicalGroupId(scopeId, rawGroupId),
  }
}
