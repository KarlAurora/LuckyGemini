import { h, type Bot } from '@luckylillia/plugin-sdk'
import type { Config } from '../config.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import type { MemberProfile, WorkingMessage } from '../memory/types.js'
import type { PersonaConfig } from '../persona/types.js'
import type { PromptMessageRef } from '../prompt/assembler.js'
import {
  cleanModelReply,
  executeBotPoke,
  executeBotReaction,
  renderBubbleElements,
  type ParsedModelActions,
  type ResolvedAtTarget,
} from './actions.js'
import { extractWorkingMessageIdentity, stripUserIdPrefix } from './identity.js'
import type { GroupPresenceRecord } from './presence.js'
import type { StickerManager } from './stickers.js'

const MAX_PARTICIPANT_ROSTER_SIZE = 16
const MAX_STICKER_BUBBLE_DELAY_MS = 500
const MIN_SUMMARY_NAME_MATCH_LENGTH = 2
const LEADING_HASH_REGEX = /^#/
const LEADING_AT_REGEX = /^@/
const SUMMARY_USER_ID_PATTERN = /(?:QQ|qq|uid)\s*[:：]\s*([A-Za-z0-9_-]+)/g

/**
 * Participant entry in a turn's mention/poke/memory-attribution roster.
 */
export interface ParticipantRosterEntry {
  userId: string
  userName: string
  userNick?: string
  groupNick?: string
  aliases?: string[]
}

/**
 * Outcome of delivering autonomous actions (reactions, pokes, text bubbles, and stickers).
 */
export interface AutonomousDeliveryResult {
  hasSpoken: boolean
  sentMessageIds: string[]
  executedReactions: string[]
}

/**
 * Sleeps for `ms` milliseconds (resolves immediately when `ms <= 0`).
 */
export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Checks whether a group ID is permitted by `allowGroups` / `blockGroups`.
 */
export function isGroupAllowedByConfig(
  groupId: string | undefined,
  chatConfig: Pick<Config['chat'], 'allowGroups' | 'blockGroups'>,
): boolean {
  if (!groupId) return true
  if (chatConfig.blockGroups.includes(groupId)) return false
  if (chatConfig.allowGroups.length > 0 && !chatConfig.allowGroups.includes(groupId)) return false
  return true
}

/**
 * Builds a bounded participant roster combining recalled member profiles and recent working messages.
 */
export function buildParticipantRoster(
  messages: WorkingMessage[],
  profiles: MemberProfile[],
): ParticipantRosterEntry[] {
  const rosterByUserId = new Map<string, ParticipantRosterEntry>()

  for (const profile of profiles) {
    if (!profile.userId) continue
    rosterByUserId.set(profile.userId, {
      userId: profile.userId,
      userName: profile.displayName || profile.userId,
      ...(profile.userNick ? { userNick: profile.userNick } : {}),
      ...(profile.groupNick ? { groupNick: profile.groupNick } : {}),
      ...(profile.aliases.length > 0 ? { aliases: [...profile.aliases] } : {}),
    })
  }

  for (const message of messages) {
    if (message.isBot || !message.userId) continue
    const senderIdentity = extractWorkingMessageIdentity(message)
    const previous = rosterByUserId.get(message.userId)
    rosterByUserId.set(message.userId, {
      userId: message.userId,
      userName: message.userName || previous?.userName || message.userId,
      userNick: senderIdentity.userNick || previous?.userNick || '',
      groupNick: senderIdentity.groupNick || previous?.groupNick || '',
      ...(previous?.aliases ? { aliases: previous.aliases } : {}),
    })
  }

  return [...rosterByUserId.values()].slice(-MAX_PARTICIPANT_ROSTER_SIZE)
}

/**
 * Resolves a model-emitted user query (ID, `@mention`, nickname, group card, or alias)
 * against a participant roster.
 */
export function resolveParticipantFromRoster(
  query: string | undefined,
  roster: ParticipantRosterEntry[],
  options: { fallbackUserId?: string; allowPartialMatch?: boolean } = {},
): ResolvedAtTarget | undefined {
  if (!query) {
    if (!options.fallbackUserId) return undefined
    const matched = roster.find((participant) => participant.userId === options.fallbackUserId)
    return matched ? { userId: matched.userId, name: matched.userName } : { userId: options.fallbackUserId }
  }

  const cleaned = query.trim().replace(LEADING_AT_REGEX, '')
  if (!cleaned) return undefined

  const strippedUserId = stripUserIdPrefix(cleaned)
  const lowerQuery = cleaned.toLowerCase()

  const byId = roster.find(
    (participant) => participant.userId === cleaned || participant.userId === strippedUserId,
  )
  if (byId) return { userId: byId.userId, name: byId.userName }

  const exactNameMatch = roster.find(
    (participant) =>
      participant.userName.toLowerCase() === lowerQuery ||
      (participant.userNick && participant.userNick.toLowerCase() === lowerQuery) ||
      (participant.groupNick && participant.groupNick.toLowerCase() === lowerQuery) ||
      (participant.aliases ?? []).some((alias) => alias.toLowerCase() === lowerQuery),
  )
  if (exactNameMatch) return { userId: exactNameMatch.userId, name: exactNameMatch.userName }

  if (options.allowPartialMatch !== false) {
    const partialNameMatch = roster.find(
      (participant) =>
        participant.userName.toLowerCase().includes(lowerQuery) ||
        (participant.userNick && participant.userNick.toLowerCase().includes(lowerQuery)) ||
        (participant.groupNick && participant.groupNick.toLowerCase().includes(lowerQuery)) ||
        (participant.aliases ?? []).some((alias) => alias.toLowerCase().includes(lowerQuery)),
    )
    if (partialNameMatch) {
      return { userId: partialNameMatch.userId, name: partialNameMatch.userName }
    }
  }

  return undefined
}

/**
 * Infers participant `userId`s referenced in a promoted global memory summary.
 */
export function inferParticipantIdsForSummary(
  summary: string,
  roster: ParticipantRosterEntry[],
): string[] {
  const matchedIds = new Set<string>()
  for (const match of summary.matchAll(SUMMARY_USER_ID_PATTERN)) {
    if (match[1]) matchedIds.add(match[1].trim())
  }

  const lowerSummary = summary.toLowerCase()
  for (const participant of roster) {
    if (participant.userId && lowerSummary.includes(participant.userId.toLowerCase())) {
      matchedIds.add(participant.userId)
      continue
    }
    const candidateNames = [
      participant.userName,
      participant.userNick,
      participant.groupNick,
      ...(participant.aliases ?? []),
    ].filter((name): name is string => Boolean(name && name.trim().length >= MIN_SUMMARY_NAME_MATCH_LENGTH))

    if (candidateNames.some((name) => lowerSummary.includes(name.toLowerCase()))) {
      matchedIds.add(participant.userId)
    }
  }

  return [...matchedIds]
}

/**
 * Resolves a message reference (`m12`, `#m12`, raw message ID, or speaker query)
 * against the turn's indexed messages.
 *
 * When `shouldFallbackToDefault` is `false` (used for explicit `[[reply:ref]]`), an unrecognized
 * reference returns `undefined` so the bubble is sent without quoting an unrelated message.
 */
export function resolveMessageId(
  ref: string | undefined,
  indexedMessages: PromptMessageRef[],
  options: { fallbackMessageId?: string; shouldFallbackToDefault?: boolean } = {},
): string | undefined {
  const shouldFallback = options.shouldFallbackToDefault ?? true
  const defaultId = shouldFallback ? options.fallbackMessageId : undefined

  if (!ref) return defaultId
  const cleaned = ref.trim().replace(LEADING_HASH_REGEX, '')
  if (!cleaned) return defaultId

  const lowerRef = cleaned.toLowerCase()
  const byRef = indexedMessages.find((entry) => entry.ref.toLowerCase() === lowerRef)
  if (byRef) return byRef.message.id

  const byId = indexedMessages.find((entry) => entry.message.id === cleaned)
  if (byId) return byId.message.id

  const strippedUserId = stripUserIdPrefix(cleaned)
  const bySpeaker = [...indexedMessages].reverse().find((entry) => {
    if (entry.message.isBot) return false
    const senderIdentity = extractWorkingMessageIdentity(entry.message)
    return (
      entry.message.userId === cleaned ||
      entry.message.userId === strippedUserId ||
      entry.message.userName.toLowerCase() === lowerRef ||
      senderIdentity.userNick.toLowerCase() === lowerRef ||
      senderIdentity.groupNick.toLowerCase() === lowerRef ||
      entry.message.userName.toLowerCase().includes(lowerRef) ||
      (senderIdentity.userNick && senderIdentity.userNick.toLowerCase().includes(lowerRef)) ||
      (senderIdentity.groupNick && senderIdentity.groupNick.toLowerCase().includes(lowerRef))
    )
  })

  return bySpeaker?.message.id ?? defaultId
}

/**
 * Sends matched stickers attached to a reply bubble, updating usage stats and counters.
 */
export async function sendBubbleStickers(params: {
  bot: Bot
  channelId: string
  stickers: StickerManager
  stickerQueries: string[]
  maxTotalStickers?: number
  sentStickersCount: number
  bubbleIndex: number
  delayMs: number
}): Promise<{
  sentMessageIds: string[]
  spokenSummaries: string[]
  sentStickersCount: number
  bubbleIndex: number
}> {
  const sentMessageIds: string[] = []
  const spokenSummaries: string[] = []
  let { sentStickersCount, bubbleIndex } = params
  const cap = params.maxTotalStickers

  for (const stickerQuery of params.stickerQueries) {
    if (cap !== undefined && sentStickersCount >= cap) break
    const matchedSticker = await params.stickers.findBestMatch(stickerQuery)
    if (!matchedSticker) continue
    const dataUrl = await params.stickers.readStickerDataUrl(matchedSticker.id)
    if (!dataUrl) continue
    if (bubbleIndex > 0) {
      await sleep(Math.min(MAX_STICKER_BUBBLE_DELAY_MS, Math.max(0, params.delayMs)))
    }
    const sentMessages = await params.bot.sendMessage(params.channelId, h.image(dataUrl))
    const sentId = sentMessages?.[0]?.id ? String(sentMessages[0].id) : undefined
    if (sentId) sentMessageIds.push(sentId)
    spokenSummaries.push(`[发表情包:${stickerQuery}]`)
    await params.stickers.recordUsage(matchedSticker.id)
    sentStickersCount++
    bubbleIndex++
  }

  return { sentMessageIds, spokenSummaries, sentStickersCount, bubbleIndex }
}

/**
 * Records the bot's own delivered reply/action summary into per-scope working memory.
 */
export async function observeBotSelfMessage(params: {
  memory: GroupMemoryManager
  scopeId: string
  groupName?: string
  selfId: string
  personaName: string
  messageId?: string
  content: string
}): Promise<void> {
  if (!params.content.trim()) return
  await params.memory.observeMessage(
    params.scopeId,
    {
      id: params.messageId,
      userId: params.selfId,
      userName: params.personaName,
      content: params.content,
      timestamp: Date.now(),
      isBot: true,
    },
    { groupName: params.groupName, autoConsolidate: false },
  )
}

/**
 * Executes autonomous model actions (targeted reactions, pokes, multi-bubble text & stickers)
 * and records only actually executed actions into working memory.
 */
export async function deliverAutonomousActions(params: {
  record: GroupPresenceRecord
  persona: PersonaConfig
  chatCfg: Config['chat']
  actions: ParsedModelActions
  indexedMessages: PromptMessageRef[]
  profiles: MemberProfile[]
  supportsNativeFace: boolean
  memory: GroupMemoryManager
  stickers?: StickerManager
  defaultMessageId?: string
  defaultUserId?: string
}): Promise<AutonomousDeliveryResult> {
  const { record, persona, chatCfg, actions, indexedMessages, profiles, supportsNativeFace } = params

  const latestHumanMessage = [...indexedMessages].reverse().find((entry) => !entry.message.isBot)?.message
  const fallbackMessageId = params.defaultMessageId ?? latestHumanMessage?.id
  const fallbackUserId = params.defaultUserId ?? latestHumanMessage?.userId
  const roster = buildParticipantRoster(
    indexedMessages.map((entry) => entry.message),
    profiles,
  )

  // 1. Execute targeted emoji reactions and record only those that succeeded.
  const executedReactions: string[] = []
  if (chatCfg.allowModelReactions && actions.targetedReactions.length > 0) {
    for (const reaction of actions.targetedReactions) {
      const targetMessageId = resolveMessageId(reaction.targetRef, indexedMessages, {
        fallbackMessageId,
        shouldFallbackToDefault: true,
      })
      if (!targetMessageId) continue
      const result = await executeBotReaction({
        bot: record.bot,
        channelId: record.channelId,
        messageId: targetMessageId,
        emojiInput: reaction.emoji,
      })
      if (result.ok) {
        executedReactions.push(result.emojiName ?? reaction.emoji)
      }
    }
  }

  // 2. Execute targeted pokes.
  if (chatCfg.respondToPoke && actions.pokes.length > 0) {
    for (const poke of actions.pokes) {
      const target = resolveParticipantFromRoster(poke.target, roster, { fallbackUserId })
      if (!target?.userId || target.userId === record.selfId) continue
      await executeBotPoke({
        bot: record.bot,
        userId: target.userId,
        guildId: record.groupId,
        isDirect: false,
      })
    }
  }

  // 3. Send spoken bubbles & stickers unless the model explicitly requested `[[silent]]`.
  const sentMessageIds: string[] = []
  const spokenSummaries: string[] = []
  const delayMs = Math.max(0, chatCfg.multiBubbleDelayMs)
  let bubbleIndex = 0
  let sentStickersCount = 0

  if (!actions.isSilent) {
    for (const bubble of actions.bubbles) {
      const cleanedText = cleanModelReply(bubble.text, persona.name)
      // Do not fall back to quoting an unrelated latest message when `[[reply:ref]]` fails to match.
      const quoteMessageId = bubble.replyToRef
        ? resolveMessageId(bubble.replyToRef, indexedMessages, { shouldFallbackToDefault: false })
        : undefined

      if (cleanedText) {
        if (bubbleIndex > 0 && delayMs > 0) {
          await sleep(delayMs)
        }
        const elements = renderBubbleElements(cleanedText, {
          supportsFace: supportsNativeFace,
          quoteMessageId,
          resolveAtTarget: (query) => resolveParticipantFromRoster(query, roster),
        })
        if (elements.length > 0) {
          const sentMessages = await record.bot.sendMessage(record.channelId, elements)
          const sentId = sentMessages?.[0]?.id ? String(sentMessages[0].id) : undefined
          if (sentId) sentMessageIds.push(sentId)
          spokenSummaries.push(cleanedText)
          bubbleIndex++
        }
      }

      if (chatCfg.allowModelStickers && bubble.stickers.length > 0 && params.stickers) {
        const stickerResult = await sendBubbleStickers({
          bot: record.bot,
          channelId: record.channelId,
          stickers: params.stickers,
          stickerQueries: bubble.stickers,
          sentStickersCount,
          bubbleIndex,
          delayMs,
        })
        sentMessageIds.push(...stickerResult.sentMessageIds)
        spokenSummaries.push(...stickerResult.spokenSummaries)
        sentStickersCount = stickerResult.sentStickersCount
        bubbleIndex = stickerResult.bubbleIndex
      }
    }
  }

  const hasSpoken = spokenSummaries.length > 0

  // 4. Record only actually delivered bubbles, stickers, and reactions into working memory.
  const memorySummary = [
    ...spokenSummaries,
    ...executedReactions.map((emoji) => `[贴表情:${emoji}]`),
  ]
    .filter(Boolean)
    .join(' ')

  if (memorySummary) {
    await observeBotSelfMessage({
      memory: params.memory,
      scopeId: record.scopeId,
      groupName: record.groupName,
      selfId: record.selfId,
      personaName: persona.name,
      messageId: sentMessageIds[0],
      content: memorySummary,
    })
  }

  return { hasSpoken, sentMessageIds, executedReactions }
}
