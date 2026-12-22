import type { Bot, Context, Session } from '@luckylillia/plugin-sdk'
import { assertNonClaudeModel } from '../agy/claude-guard.js'
import type { AgyExecutor } from '../agy/types.js'
import type { Config } from '../config.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import type { UserIdentity, WorkingMessage } from '../memory/types.js'
import { assembleChatPrompt, type PromptCapabilities } from '../prompt/assembler.js'
import { setBoundedMapEntry, unwrapOneBotPayload } from '../utils/collections.js'
import { MS_PER_SECOND } from '../utils/math.js'
import {
  executeBotPoke,
  executeBotReaction,
  parseModelActions,
  type ParsedModelActions,
} from './actions.js'
import type { AffectConfig, AffectManager, EffectiveAffectView } from './affect.js'
import {
  deliverReplyBubblesAndStickers,
  observeBotSelfMessage,
  type ParticipantRosterEntry,
} from './chat-delivery.js'
import { applyModelAffinityFeedback } from './chat-scan-pipeline.js'
import { describeEmojiId, formatReactionCatalogHint } from './emoji-catalog.js'
import {
  cleanIdentityString,
  extractWorkingMessageIdentity,
  formatMessageForLoreScan,
  getPreferredDisplayName,
  resolveBotUserIdentity,
} from './identity.js'
import { getQQInternal, isNTQQPlatform } from './platform.js'
import type { GroupPresenceManager, PresenceConfig } from './presence.js'
import {
  extractCanonicalGroupId,
  isBotAllowedByConfig,
  isGroupAllowedForScope,
  resolveEffectivePersonaAndStyle,
  resolveSessionUserId,
  type ChatRuntimeState,
} from './session-scope.js'
import type { StickerManager } from './stickers.js'

const NEGATIVE_REACTION_REGEX = /怒|愤怒|鄙视|敲打|衰|踩|裂开|无语|翻白眼/
const CQ_TAG_STRIP_REGEX = /\[CQ:[^\]]+\]/g
const DEFAULT_POKE_ACTION_VERB = '戳了戳'
const MAX_POKE_ACTION_TEXT_CHARS = 24
const MAX_REACTION_EMOJI_ID_CHARS = 32
const POKE_RECENT_MESSAGES_LIMIT = 10
const REACTION_RECENT_MESSAGES_LIMIT = 16
const EVENT_STICKER_CATALOG_LIMIT = 12
const MAX_EVENT_STICKERS_PER_TURN = 2
const MIN_REACTION_COOLDOWN_MS = 5 * MS_PER_SECOND
const BOT_REACTION_MIN_REPLY_PROBABILITY = 0.5
const TARGET_SUMMARY_MAX_CHARS = 40
const CROSS_SOURCE_POKE_DEDUPE_MS = 2 * MS_PER_SECOND
const MAX_EVENT_COOLDOWN_SCOPES = 200

/**
 * Payload emitted on Cordis by `@luckylillia-dev/plugin-nt-protocol` for group pokes (`nt/group-nudge`).
 */
export interface NTGroupNudgePayload {
  groupCode: number | string
  senderUin: number | string
  senderUid?: string
  receiverUin: number | string
  receiverUid?: string
  displayAction?: string
  displaySuffix?: string
  displayActionImgUrl?: string
}

/**
 * Payload emitted on Cordis by `@luckylillia-dev/plugin-nt-protocol` for private pokes (`nt/friend-nudge`).
 */
export interface NTFriendNudgePayload {
  uin: number | string
  uid?: string
  isSelfSend?: boolean
  isSelfReceive?: boolean
  displayAction?: string
  displaySuffix?: string
  displayActionImgUrl?: string
}

type PokeEventSource = 'bot/event' | 'nt/group-nudge' | 'nt/friend-nudge'

interface EventBotContext {
  bot: Bot
  selfId: string
}

/**
 * Normalized QQ poke event payload extracted from a Satori/OneBot `bot/event` session.
 */
export interface ParsedPokeEvent {
  actorId: string
  actorName: string
  actorUserNick: string
  actorGroupNick: string
  guildId?: string
  channelId?: string
  isDirect: boolean
  actionText: string
}

/**
 * Normalized emoji reaction event payload extracted from a Satori/OneBot `bot/event` session.
 */
export interface ParsedReactionEvent {
  actorId: string
  actorName: string
  actorUserNick: string
  actorGroupNick: string
  guildId?: string
  channelId?: string
  messageId?: string
  emojiId: string
  emojiLabel: string
  isDirect: boolean
}

interface ResolvedEventScope {
  scopeId: string
  canonicalGroupId?: string
  canonicalActorId: string
  scopeChat: Config['chat']
  scopePresence: PresenceConfig
  scopeAffect: AffectConfig
}

function formatPokeActionText(displayAction: unknown, displaySuffix: unknown): string {
  const actionVerb =
    cleanIdentityString(displayAction).slice(0, MAX_POKE_ACTION_TEXT_CHARS) ||
    DEFAULT_POKE_ACTION_VERB
  const actionSuffix = cleanIdentityString(displaySuffix).slice(0, MAX_POKE_ACTION_TEXT_CHARS)
  return `${actionVerb}你${actionSuffix ? ` ${actionSuffix}` : ''}`.trim()
}

function buildEventParticipantRoster(
  actorIdentity: UserIdentity,
  actorDisplay: string,
  recentMessages: WorkingMessage[],
): ParticipantRosterEntry[] {
  const roster: ParticipantRosterEntry[] = [
    {
      userId: actorIdentity.userId,
      userName: actorDisplay,
      userNick: actorIdentity.userNick,
      groupNick: actorIdentity.groupNick,
    },
  ]
  const seenUserIds = new Set<string>([actorIdentity.userId])

  for (let index = recentMessages.length - 1; index >= 0; index--) {
    const message = recentMessages[index]
    if (message.isBot || !message.userId || seenUserIds.has(message.userId)) continue
    seenUserIds.add(message.userId)
    const senderIdentity = extractWorkingMessageIdentity(message)
    roster.push({
      userId: message.userId,
      userName: message.userName,
      userNick: senderIdentity.userNick,
      groupNick: senderIdentity.groupNick,
    })
  }
  return roster
}

/**
 * Detects whether an incoming `bot/event` session represents a QQ poke targeting the bot.
 */
export function detectPokeEvent(session: Session): ParsedPokeEvent | undefined {
  const sessionEvent = session.event
  const rawType = String(sessionEvent._type ?? sessionEvent.type ?? '').toLowerCase()
  const rawPayload = (
    sessionEvent._data && typeof sessionEvent._data === 'object'
      ? sessionEvent._data
      : sessionEvent
  ) as Record<string, any>

  const isPokeEvent =
    rawType.includes('poke') || String(rawPayload.sub_type ?? '').toLowerCase() === 'poke'
  if (!isPokeEvent) return undefined

  const targetId = String(rawPayload.target_id ?? rawPayload.targetId ?? sessionEvent.user?.id ?? '').trim()
  const actorId = String(
    rawPayload.user_id ??
      rawPayload.sender_id ??
      rawPayload.operator_id ??
      sessionEvent.operator?.id ??
      session.userId ??
      '',
  ).trim()

  if (!actorId || actorId === session.selfId || (targetId && targetId !== session.selfId)) {
    return undefined
  }

  const guildId = String(rawPayload.group_id ?? session.guildId ?? '').trim() || undefined
  const isDirect = !guildId
  const channelId = session.channelId ?? guildId ?? `private:${actorId}`
  const actorUserNick = cleanIdentityString(
    rawPayload.sender?.nickname ??
      sessionEvent.operator?.name ??
      sessionEvent.operator?.nick ??
      sessionEvent.user?.name ??
      sessionEvent.user?.nick ??
      rawPayload.raw_info?.[0]?.txt,
  )
  const actorGroupNick = isDirect
    ? ''
    : cleanIdentityString(rawPayload.sender?.card ?? sessionEvent.member?.nick)
  const actorName = getPreferredDisplayName(
    { userId: actorId, userNick: actorUserNick, groupNick: actorGroupNick },
    actorId,
  )

  return {
    actorId,
    actorName,
    actorUserNick,
    actorGroupNick,
    guildId,
    channelId,
    isDirect,
    actionText: formatPokeActionText(
      rawPayload.action ?? rawPayload.raw_info?.[1]?.txt,
      rawPayload.suffix ?? rawPayload.raw_info?.[3]?.txt,
    ),
  }
}

/**
 * Normalizes a native NTQQ `nt/group-nudge` Cordis event into a `ParsedPokeEvent` when it targets `bot`.
 */
export function parseNTGroupNudge(
  data: NTGroupNudgePayload,
  bot: Pick<Bot, 'selfId'>,
): ParsedPokeEvent | undefined {
  const guildId = String(data.groupCode ?? '').trim()
  const actorId = String(data.senderUin ?? '').trim()
  const targetId = String(data.receiverUin ?? '').trim()
  if (!guildId || !actorId || !targetId || actorId === bot.selfId || targetId !== bot.selfId) {
    return undefined
  }

  return {
    actorId,
    actorName: actorId,
    actorUserNick: '',
    actorGroupNick: '',
    guildId,
    channelId: guildId,
    isDirect: false,
    actionText: formatPokeActionText(data.displayAction, data.displaySuffix),
  }
}

/**
 * Normalizes a native NTQQ `nt/friend-nudge` Cordis event into a `ParsedPokeEvent` when it targets `bot`.
 */
export function parseNTFriendNudge(
  data: NTFriendNudgePayload,
  bot: Pick<Bot, 'selfId'>,
): ParsedPokeEvent | undefined {
  const actorId = String(data.uin ?? '').trim()
  if (!actorId || actorId === bot.selfId || data.isSelfSend || !data.isSelfReceive) {
    return undefined
  }

  return {
    actorId,
    actorName: actorId,
    actorUserNick: '',
    actorGroupNick: '',
    guildId: undefined,
    channelId: `private:${actorId}`,
    isDirect: true,
    actionText: formatPokeActionText(data.displayAction, data.displaySuffix),
  }
}

/**
 * Detects whether an incoming `bot/event` session represents a Satori `reaction-added`
 * or OneBot `group_msg_emoji_like` event from another user.
 */
export function detectReactionEvent(session: Session): ParsedReactionEvent | undefined {
  const sessionEvent = session.event
  const rawType = String(sessionEvent._type ?? sessionEvent.type ?? '').toLowerCase()
  const rawPayload = (
    sessionEvent._data && typeof sessionEvent._data === 'object'
      ? sessionEvent._data
      : sessionEvent
  ) as Record<string, any>

  if (session.type === 'reaction-added') {
    const actorId = String(session.userId ?? sessionEvent.operator?.id ?? '').trim()
    if (!actorId || actorId === session.selfId) return undefined
    const emojiId = cleanIdentityString(
      String(
        sessionEvent.emoji?.id ??
          sessionEvent.emoji?.name ??
          (sessionEvent as Record<string, any>).reaction?.emoji ??
          '',
      ),
    ).slice(0, MAX_REACTION_EMOJI_ID_CHARS)
    if (!emojiId) return undefined
    const actorUserNick = cleanIdentityString(
      sessionEvent.user?.name ??
        sessionEvent.user?.nick ??
        sessionEvent.operator?.name ??
        sessionEvent.operator?.nick,
    )
    const actorGroupNick = session.isDirect ? '' : cleanIdentityString(sessionEvent.member?.nick)
    return {
      actorId,
      actorName: getPreferredDisplayName(
        { userId: actorId, userNick: actorUserNick, groupNick: actorGroupNick },
        actorId,
      ),
      actorUserNick,
      actorGroupNick,
      guildId: session.guildId,
      channelId: session.channelId ?? session.guildId,
      messageId: session.messageId ?? sessionEvent.message?.id,
      emojiId,
      emojiLabel: describeEmojiId(emojiId),
      isDirect: session.isDirect,
    }
  }

  if (rawType.includes('emoji_like') || String(rawPayload.notice_type ?? '') === 'group_msg_emoji_like') {
    if (rawPayload.is_add === false) return undefined
    const actorId = String(rawPayload.user_id ?? session.userId ?? '').trim()
    if (!actorId || actorId === session.selfId) return undefined
    const likes = Array.isArray(rawPayload.likes) ? rawPayload.likes : []
    const emojiId = String(likes[0]?.emoji_id ?? rawPayload.emoji_id ?? '').trim()
    if (!emojiId) return undefined
    const guildId = String(rawPayload.group_id ?? session.guildId ?? '').trim() || undefined
    const actorUserNick = cleanIdentityString(
      rawPayload.sender?.nickname ?? sessionEvent.user?.name ?? sessionEvent.user?.nick,
    )
    const actorGroupNick = guildId
      ? cleanIdentityString(rawPayload.sender?.card ?? sessionEvent.member?.nick)
      : ''
    return {
      actorId,
      actorName: getPreferredDisplayName(
        { userId: actorId, userNick: actorUserNick, groupNick: actorGroupNick },
        actorId,
      ),
      actorUserNick,
      actorGroupNick,
      guildId,
      channelId: session.channelId ?? guildId,
      messageId: String(rawPayload.message_id ?? session.messageId ?? '').trim() || undefined,
      emojiId,
      emojiLabel: describeEmojiId(emojiId),
      isDirect: !guildId,
    }
  }

  return undefined
}

/**
 * Handles non-message interactive events: QQ Poke (戳一戳) and Emoji Reactions (贴表情).
 */
export class BotEventHandler {
  private readonly lastPokeAt = new Map<string, number>()
  private readonly lastReactionAt = new Map<string, number>()
  private readonly recentPokeBySource = new Map<
    string,
    { source: 'nt' | 'bot/event'; timestamp: number }
  >()
  private readonly disposeAbortController = new AbortController()
  private isDisposed = false

  constructor(
    private readonly ctx: Context,
    private readonly runtime: ChatRuntimeState,
    private readonly driver: AgyExecutor,
    private readonly lorebook: LorebookEngine,
    private readonly memory: GroupMemoryManager,
    private readonly stickers: StickerManager,
    private readonly nextRandom: () => number = Math.random,
    private readonly presence?: GroupPresenceManager,
    private readonly affect?: AffectManager,
    private readonly tryAcquireScopeLock?: (scopeId: string) => (() => void) | undefined,
  ) {}

  /** Clears per-scope cooldown and cross-source dedupe entries when a workspace is deleted or merged. */
  clearScopeCaches(scopeId: string): void {
    this.lastPokeAt.delete(scopeId)
    this.lastReactionAt.delete(scopeId)
    const prefix = `${scopeId}|`
    for (const key of this.recentPokeBySource.keys()) {
      if (key.startsWith(prefix)) {
        this.recentPokeBySource.delete(key)
      }
    }
  }

  /** Clears event cooldown and dedupe caches across every scope (used after full backup replacement). */
  clearAllScopeCaches(): void {
    this.lastPokeAt.clear()
    this.lastReactionAt.clear()
    this.recentPokeBySource.clear()
  }

  /**
   * Registers both standard Satori `bot/event` listeners and NTQQ native Cordis
   * `nt/group-nudge` / `nt/friend-nudge` listeners (since LLBot's NTQQ universal adapter
   * does not forward nudge events onto `bot/event`).
   */
  register(): void {
    this.ctx.effect(() => () => {
      this.isDisposed = true
      this.disposeAbortController.abort()
    })

    this.ctx.on('bot/event', async (session) => {
      if (!isBotAllowedByConfig(session, this.runtime.config.chat)) return

      const pokeEvent = detectPokeEvent(session)
      if (pokeEvent) {
        await this.dispatchPokeEvent(
          { bot: session.bot, selfId: session.selfId },
          pokeEvent,
          'bot/event',
        )
        return
      }

      const reactionEvent = detectReactionEvent(session)
      if (!reactionEvent) return
      const resolvedScope = this.resolveEventScope(reactionEvent)
      if (
        !reactionEvent.isDirect &&
        !isGroupAllowedForScope(
          resolvedScope.canonicalGroupId,
          reactionEvent.guildId,
          this.runtime.config.chat,
        )
      ) {
        return
      }
      if (resolvedScope.scopeChat.enabled) {
        await this.handleReaction(
          { bot: session.bot, selfId: session.selfId },
          reactionEvent,
          resolvedScope,
        )
      }
    })

    // LLBot >= 9.x `@luckylillia-dev/plugin-nt-protocol` emits QQ poke events directly on the
    // shared Cordis event bus as `nt/group-nudge` and `nt/friend-nudge` without bridging them
    // to `bot/event`. Subscribe directly so group/private pokes are received and logged.
    const ntEventBus = this.ctx as unknown as {
      on(
        event: 'nt/group-nudge',
        listener: (data: NTGroupNudgePayload) => void | Promise<void>,
      ): () => void
      on(
        event: 'nt/friend-nudge',
        listener: (data: NTFriendNudgePayload) => void | Promise<void>,
      ): () => void
    }

    ntEventBus.on('nt/group-nudge', async (data) => {
      if (!data) return
      const targetId = String(data.receiverUin ?? '').trim()
      if (!targetId) return
      const bot = this.findBotForGroupNudge(targetId)
      if (!bot) {
        this.ctx
          .logger('lucky-gemini')
          .debug(
            `Ignored nt/group-nudge in group(${data.groupCode}): ${data.senderUin} -> ${targetId} (no matching bot)`,
          )
        return
      }
      const pokeEvent = parseNTGroupNudge(data, bot)
      if (
        !pokeEvent ||
        !isBotAllowedByConfig({ platform: bot.platform, selfId: bot.selfId, bot }, this.runtime.config.chat)
      ) {
        return
      }
      await this.dispatchPokeEvent({ bot, selfId: bot.selfId }, pokeEvent, 'nt/group-nudge')
    })

    ntEventBus.on('nt/friend-nudge', async (data) => {
      if (!data) return
      const bot = this.findBotForFriendNudge(String(data.uin ?? '').trim())
      if (!bot) return
      const pokeEvent = parseNTFriendNudge(data, bot)
      if (
        !pokeEvent ||
        !isBotAllowedByConfig({ platform: bot.platform, selfId: bot.selfId, bot }, this.runtime.config.chat)
      ) {
        return
      }
      await this.dispatchPokeEvent({ bot, selfId: bot.selfId }, pokeEvent, 'nt/friend-nudge')
    })
  }

  private findBotForGroupNudge(targetId: string): Bot | undefined {
    if (!this.ctx.bots) return undefined
    let fallback: Bot | undefined
    for (const bot of this.ctx.bots) {
      if (bot.selfId !== targetId) continue
      if (isNTQQPlatform(bot.platform)) return bot
      fallback ??= bot
    }
    return fallback
  }

  private findBotForFriendNudge(actorId: string): Bot | undefined {
    if (!actorId || !this.ctx.bots) return undefined
    for (const bot of this.ctx.bots) {
      if (isNTQQPlatform(bot.platform) && bot.selfId !== actorId) {
        return bot
      }
    }
    return undefined
  }

  private isCrossSourceDuplicatePoke(
    scopeId: string,
    actorId: string,
    source: PokeEventSource,
    nowMs: number,
  ): boolean {
    const channel: 'nt' | 'bot/event' = source === 'bot/event' ? 'bot/event' : 'nt'
    const key = `${scopeId}|${actorId}`
    const previous = this.recentPokeBySource.get(key)
    if (
      previous &&
      previous.source !== channel &&
      nowMs - previous.timestamp < CROSS_SOURCE_POKE_DEDUPE_MS
    ) {
      return true
    }
    setBoundedMapEntry(
      this.recentPokeBySource,
      key,
      { source: channel, timestamp: nowMs },
      MAX_EVENT_COOLDOWN_SCOPES,
    )
    return false
  }

  private async dispatchPokeEvent(
    eventBot: EventBotContext,
    poke: ParsedPokeEvent,
    source: PokeEventSource,
  ): Promise<void> {
    const logger = this.ctx.logger('lucky-gemini')
    const resolvedScope = this.resolveEventScope(poke)
    if (
      !poke.isDirect &&
      !isGroupAllowedForScope(
        resolvedScope.canonicalGroupId,
        poke.guildId,
        this.runtime.config.chat,
      )
    ) {
      logger.info(
        `[收-戳一戳] 已忽略（群不在允许列表）: 群(${poke.guildId}) ${poke.actorId} ${poke.actionText} [${source}]`,
      )
      return
    }
    const nowMs = Date.now()
    if (this.isCrossSourceDuplicatePoke(resolvedScope.scopeId, poke.actorId, source, nowMs)) {
      logger.debug(
        `Deduplicated poke from ${poke.actorId} in ${resolvedScope.scopeId} via ${source}`,
      )
      return
    }
    if (!resolvedScope.scopeChat.enabled || !resolvedScope.scopeChat.respondToPoke) {
      logger.info(
        `[收-戳一戳] 已忽略（respondToPoke 或对话未开启）: ${poke.isDirect ? '私聊' : `群(${poke.guildId})`} ${poke.actorId} ${poke.actionText} [${source}]`,
      )
      return
    }
    await this.handlePoke(eventBot, poke, resolvedScope, source, nowMs)
  }

  private resolveEventScope(event: {
    isDirect: boolean
    guildId?: string
    actorId: string
  }): ResolvedEventScope {
    const rawScopeId =
      !event.isDirect && event.guildId ? `group:${event.guildId}` : `direct:${event.actorId}`
    const scopeId = this.runtime.workspaces?.resolveCanonicalScopeId(rawScopeId) ?? rawScopeId
    const canonicalGroupId = extractCanonicalGroupId(scopeId, event.guildId)
    const canonicalActorId = resolveSessionUserId(event.actorId, this.runtime)
    return {
      scopeId,
      canonicalGroupId,
      canonicalActorId,
      scopeChat: this.runtime.workspaces?.resolveChat(scopeId) ?? this.runtime.config.chat,
      scopePresence:
        this.runtime.workspaces?.resolvePresence(scopeId) ?? this.runtime.config.presence,
      scopeAffect: this.runtime.workspaces?.resolveAffect(scopeId) ?? this.runtime.config.affect,
    }
  }

  private async enrichActorIdentity(
    bot: Bot,
    event: {
      isDirect: boolean
      guildId?: string
      actorId: string
      actorName: string
      actorUserNick: string
      actorGroupNick: string
    },
    canonicalActorId: string,
    nowMs: number,
  ): Promise<{ actorIdentity: UserIdentity; actorDisplay: string }> {
    const actorIdentity = await resolveBotUserIdentity({
      bot,
      guildId: event.isDirect ? undefined : event.guildId,
      rawUserId: event.actorId,
      canonicalUserId: canonicalActorId,
      userNick: event.actorUserNick,
      groupNick: event.isDirect ? '' : event.actorGroupNick,
      nowMs,
    })
    return {
      actorIdentity,
      actorDisplay: getPreferredDisplayName(actorIdentity, event.actorName),
    }
  }

  private async resolveReactionTarget(
    eventBot: EventBotContext,
    reaction: ParsedReactionEvent,
    recentMessages: WorkingMessage[],
  ): Promise<{ targetSummary: string; isBotMessageReacted: boolean }> {
    const matchedMessage = reaction.messageId
      ? recentMessages.find((message) => message.id === reaction.messageId)
      : undefined
    if (matchedMessage) {
      return {
        targetSummary: `${matchedMessage.isBot ? '你' : matchedMessage.userName}的消息「${matchedMessage.content.slice(0, TARGET_SUMMARY_MAX_CHARS)}」`,
        isBotMessageReacted: Boolean(matchedMessage.isBot),
      }
    }

    const internal = reaction.messageId ? getQQInternal(eventBot.bot) : undefined
    if (reaction.messageId && internal?.getMsg) {
      const response = await internal
        .getMsg({ message_id: reaction.messageId })
        .catch(() => undefined)
      const payload = unwrapOneBotPayload(response) as Record<string, any> | undefined
      if (payload) {
        const senderId = String(payload.sender?.user_id ?? payload.user_id ?? '')
        const isBotMessageReacted = senderId === eventBot.selfId
        const rawText = String(payload.raw_message ?? '')
          .replace(CQ_TAG_STRIP_REGEX, '')
          .trim()
        const targetSummary = rawText
          ? `${isBotMessageReacted ? '你' : payload.sender?.nickname ?? '群友'}的消息「${rawText.slice(0, TARGET_SUMMARY_MAX_CHARS)}」`
          : '一条消息'
        return { targetSummary, isBotMessageReacted }
      }
    }

    return { targetSummary: '一条消息', isBotMessageReacted: false }
  }

  private shouldRespondToReaction(params: {
    reaction: ParsedReactionEvent
    resolvedScope: ResolvedEventScope
    isBotMessageReacted: boolean
    nowMs: number
  }): boolean {
    const { reaction, resolvedScope, isBotMessageReacted, nowMs } = params
    if (!resolvedScope.scopeChat.respondToReaction) return false

    // While lurking, do not interrupt the group over reactions on other members' messages.
    if (!reaction.isDirect && this.presence && resolvedScope.scopePresence.enabled) {
      const presenceRecord = this.presence.get(resolvedScope.scopeId)
      if (!isBotMessageReacted && presenceRecord?.mode === 'lurking') {
        return false
      }
    }

    const cooldownMs = Math.max(resolvedScope.scopeChat.cooldownMs, MIN_REACTION_COOLDOWN_MS)
    const lastRepliedAt = this.lastReactionAt.get(resolvedScope.scopeId) ?? 0
    if (nowMs - lastRepliedAt < cooldownMs) return false

    const replyProbability = isBotMessageReacted
      ? Math.max(BOT_REACTION_MIN_REPLY_PROBABILITY, resolvedScope.scopeChat.reactionReplyProbability)
      : resolvedScope.scopeChat.reactionReplyProbability
    return replyProbability > 0 && this.nextRandom() <= replyProbability
  }

  private async runEventReplyPipeline(params: {
    eventBot: EventBotContext
    resolvedScope: ResolvedEventScope
    eventKind: 'poke' | 'reaction'
    guildId?: string
    channelId?: string
    isDirect: boolean
    actorIdentity: UserIdentity
    actorDisplay: string
    recentMessagesLimit: number
    recallQueryText: string
    triggerContent: string
    effectiveAffect?: EffectiveAffectView
    buildCapabilities: (stickerCatalog: string, supportsNativeFace: boolean) => PromptCapabilities
    executeEventActions: (actions: ParsedModelActions) => Promise<string[]>
    nowMs: number
  }): Promise<void> {
    const { eventBot, resolvedScope, actorIdentity, actorDisplay, nowMs } = params
    const { scopeId, canonicalActorId, scopeChat, scopePresence, scopeAffect } = resolvedScope

    // Participate in the shared per-scope lock so event replies never race with group chat scans.
    const releaseLock = this.tryAcquireScopeLock ? this.tryAcquireScopeLock(scopeId) : undefined
    if (this.tryAcquireScopeLock && !releaseLock) {
      this.ctx
        .logger('lucky-gemini')
        .info(`Skipping ${params.eventKind} reply in ${scopeId}: scope lock busy`)
      return
    }

    try {
      const { persona, style } = resolveEffectivePersonaAndStyle(this.runtime, scopeId)
      const latestRecentMessages = await this.memory.getRecentWorkingMessages(
        scopeId,
        params.recentMessagesLimit,
      )
      const lore = this.runtime.config.lorebook.enabled
        ? this.lorebook.scan({
            messages: latestRecentMessages.map((message) => formatMessageForLoreScan(message)),
            scopeId,
            conversationLength: latestRecentMessages.length,
            dryRun: true,
          })
        : undefined
      const recalledMemories = await this.memory.recallForContext({
        groupId: scopeId,
        queryText: params.recallQueryText,
        activeUserIds: [canonicalActorId],
        nowMs,
      })
      const stickerCatalog = scopeChat.allowModelStickers
        ? await this.stickers.buildCatalogPrompt(EVENT_STICKER_CATALOG_LIMIT).catch((err) => {
            this.ctx.logger('lucky-gemini').warn('Sticker catalog unavailable in event reply:', err)
            return ''
          })
        : ''
      const supportsNativeFace = Boolean(eventBot.bot.features?.includes('message.face'))
      const effectiveAffect =
        params.effectiveAffect ??
        (this.affect && scopeAffect.enabled
          ? await this.affect.getEffectiveView(scopeId, nowMs)
          : undefined)

      const assembledPrompt = assembleChatPrompt({
        persona,
        style,
        lore,
        memory: recalledMemories,
        affect: effectiveAffect,
        workingMessages: latestRecentMessages,
        triggerMessage: {
          userId: actorIdentity.userId,
          userName: actorDisplay,
          userNick: actorIdentity.userNick,
          groupNick: actorIdentity.groupNick,
          content: params.triggerContent,
          timestamp: nowMs,
        },
        capabilities: params.buildCapabilities(stickerCatalog, supportsNativeFace),
        isDirect: params.isDirect,
        nowMs,
      })

      if (this.isDisposed) return
      assertNonClaudeModel(this.runtime.config.agy.defaultModel, '互动事件模型')
      const llmResult = await this.driver.run({
        prompt: assembledPrompt.prompt,
        model: this.runtime.config.agy.defaultModel || undefined,
        enableWebSearch: false,
        signal: this.disposeAbortController.signal,
      })
      assertNonClaudeModel(llmResult.model, '互动事件实际返回模型')
      if (this.isDisposed) return

      const actions = parseModelActions(llmResult.text, {
        multiBubbleDelimiter: style.multiBubbleDelimiter,
      })
      const feedbackNowMs = Date.now()
      if (actions.affect && this.affect && scopeAffect.enabled) {
        await this.affect.applyModelFeedback({
          scopeId,
          feedback: actions.affect,
          nowMs: feedbackNowMs,
        })
      }

      const roster = buildEventParticipantRoster(actorIdentity, actorDisplay, latestRecentMessages)
      if (actions.affinityUpdates.length > 0 && scopeAffect.affinityEnabled !== false) {
        await applyModelAffinityFeedback({
          memory: this.memory,
          scopeId,
          updates: actions.affinityUpdates,
          roster,
          fallbackUserId: actorIdentity.userId,
          affectConfig: scopeAffect,
          nowMs: feedbackNowMs,
        })
      }

      const executedReactions = await params.executeEventActions(actions)
      const delivered = await deliverReplyBubblesAndStickers({
        bot: eventBot.bot,
        channelId: params.channelId,
        personaName: persona.name,
        actions,
        roster,
        supportsNativeFace,
        allowModelStickers: scopeChat.allowModelStickers,
        multiBubbleDelayMs: scopeChat.multiBubbleDelayMs,
        stickers: this.stickers,
        maxStickersPerTurn: MAX_EVENT_STICKERS_PER_TURN,
        ownOutbound: this.runtime.ownOutbound,
      })

      if (delivered.hasSpoken && lore) {
        this.lorebook.commitScanResult(scopeId, lore.activated)
      }

      const memorySummary = [
        ...delivered.spokenSummaries,
        ...executedReactions.map((emoji) => `[贴表情:${emoji}]`),
      ]
        .filter(Boolean)
        .join(' ')

      if (memorySummary) {
        await observeBotSelfMessage({
          memory: this.memory,
          scopeId,
          selfId: eventBot.selfId,
          personaName: persona.name,
          messageId: delivered.sentMessageIds[0],
          content: memorySummary,
        })
      }

      if (
        delivered.hasSpoken &&
        !params.isDirect &&
        params.channelId &&
        this.presence &&
        scopePresence.enabled
      ) {
        this.presence.observeGroupMessage({
          scopeId,
          groupId: params.guildId,
          channelId: params.channelId,
          selfId: eventBot.selfId,
          bot: eventBot.bot,
          timestamp: nowMs,
        })
        const activeNowMs = Date.now()
        this.presence.enterActive(scopeId, params.eventKind, activeNowMs)
        this.presence.recordBotMessage(scopeId, activeNowMs)
      }
    } catch (error) {
      this.ctx
        .logger('lucky-gemini')
        .warn(`Failed to respond to ${params.eventKind} event:`, error)
    } finally {
      releaseLock?.()
    }
  }

  private async handlePoke(
    eventBot: EventBotContext,
    poke: ParsedPokeEvent,
    resolvedScope: ResolvedEventScope,
    source: PokeEventSource,
    nowMs: number,
  ): Promise<void> {
    const logger = this.ctx.logger('lucky-gemini')
    const lastPokedAt = this.lastPokeAt.get(resolvedScope.scopeId) ?? 0
    const elapsedMs = nowMs - lastPokedAt
    if (elapsedMs < resolvedScope.scopeChat.pokeCooldownMs) {
      logger.info(
        `[收-戳一戳] 冷却中已跳过（剩余 ${Math.ceil((resolvedScope.scopeChat.pokeCooldownMs - elapsedMs) / MS_PER_SECOND)}s）: ${poke.isDirect ? '私聊' : `群(${poke.guildId})`} ${poke.actorId} ${poke.actionText} [${source}]`,
      )
      return
    }
    setBoundedMapEntry(this.lastPokeAt, resolvedScope.scopeId, nowMs, MAX_EVENT_COOLDOWN_SCOPES)

    const { actorIdentity, actorDisplay } = await this.enrichActorIdentity(
      eventBot.bot,
      poke,
      resolvedScope.canonicalActorId,
      nowMs,
    )

    logger.info(
      `[收-戳一戳] ${poke.isDirect ? '私聊' : `群(${poke.guildId})`} ${actorDisplay}(${poke.actorId}) ${poke.actionText} [${source}]`,
    )

    await this.memory.observeMessage(
      resolvedScope.scopeId,
      {
        userId: actorIdentity.userId,
        userName: actorDisplay,
        userNick: actorIdentity.userNick,
        groupNick: actorIdentity.groupNick,
        content: `[系统互动] ${actorDisplay} ${poke.actionText}`,
        timestamp: nowMs,
      },
      { autoConsolidate: false, isDirectInteraction: true, nowMs },
    )

    const isAffinityEnabled = resolvedScope.scopeAffect.affinityEnabled !== false
    const actorAffinity = isAffinityEnabled
      ? await this.memory.getEffectiveMemberAffinity(
          resolvedScope.scopeId,
          actorIdentity.userId,
          nowMs,
        )
      : undefined

    const pokeThought =
      actorAffinity !== undefined && actorAffinity < 40
        ? `${actorDisplay} 戳了戳我，因为关系不算亲近所以稍微有点不太耐烦`
        : actorAffinity !== undefined && actorAffinity >= 55
          ? `${actorDisplay} 戳了戳我，感觉挺逗的`
          : `${actorDisplay} 戳了戳我打招呼`

    if (isAffinityEnabled) {
      const pokeAffinityDelta =
        actorAffinity !== undefined && actorAffinity < 40
          ? -1.2
          : actorAffinity !== undefined && actorAffinity >= 55
            ? 1.0
            : 0.5
      const pokeAffinityReason =
        pokeAffinityDelta < 0 ? '关系疏离时戳一戳打扰' : '轻松调皮的戳一戳互动'
      await this.memory
        .adjustMemberAffinity({
          groupId: resolvedScope.scopeId,
          userId: actorIdentity.userId,
          displayName: actorDisplay,
          userNick: actorIdentity.userNick,
          groupNick: actorIdentity.groupNick,
          delta: pokeAffinityDelta,
          source: 'event',
          reason: pokeAffinityReason,
          gainMultiplier: resolvedScope.scopeAffect.affinityGainMultiplier,
          lossMultiplier: resolvedScope.scopeAffect.affinityLossMultiplier,
          nowMs,
        })
        .catch(() => {})
    }

    const effectiveAffect =
      this.affect && resolvedScope.scopeAffect.enabled
        ? await this.affect.recordInteractionEvent({
            scopeId: resolvedScope.scopeId,
            kind: 'poke',
            speakerAffinity: actorAffinity,
            thought: pokeThought,
            nowMs,
          })
        : undefined

    await this.runEventReplyPipeline({
      eventBot,
      resolvedScope,
      eventKind: 'poke',
      guildId: poke.guildId,
      channelId: poke.channelId,
      isDirect: poke.isDirect,
      actorIdentity,
      actorDisplay,
      recentMessagesLimit: POKE_RECENT_MESSAGES_LIMIT,
      recallQueryText: `${actorDisplay} 戳一戳`,
      triggerContent: `（${actorDisplay}刚刚在聊天里${poke.actionText}。请结合你与对方的关系好感度和当前心境，用符合人设的自然方式回应这次戳一戳；如果愿意反戳回去可以在回复里加上 [[poke]]。）`,
      effectiveAffect,
      buildCapabilities: (stickerCatalog, supportsNativeFace) => ({
        allowWebSearch: false,
        allowPoke: true,
        allowStickers: resolvedScope.scopeChat.allowModelStickers,
        stickerCatalog,
        allowAffectFeedback: Boolean(effectiveAffect),
        allowAffinityFeedback: isAffinityEnabled,
        supportsNativeFace,
      }),
      executeEventActions: async (actions) => {
        if (actions.shouldPokeBack) {
          const hasPokedBack = await executeBotPoke({
            bot: eventBot.bot,
            userId: poke.actorId,
            guildId: poke.guildId,
            isDirect: poke.isDirect,
          })
          if (!hasPokedBack) {
            logger.warn(
              `Failed to send poke back to ${poke.actorId} in ${resolvedScope.scopeId} (platform=${eventBot.bot.platform})`,
            )
          }
        }
        return []
      },
      nowMs,
    })
  }

  private async handleReaction(
    eventBot: EventBotContext,
    reaction: ParsedReactionEvent,
    resolvedScope: ResolvedEventScope,
  ): Promise<void> {
    const nowMs = Date.now()
    const recentMessages = await this.memory.getRecentWorkingMessages(
      resolvedScope.scopeId,
      REACTION_RECENT_MESSAGES_LIMIT,
    )
    const { targetSummary, isBotMessageReacted } = await this.resolveReactionTarget(
      eventBot,
      reaction,
      recentMessages,
    )

    const { actorIdentity, actorDisplay } = await this.enrichActorIdentity(
      eventBot.bot,
      reaction,
      resolvedScope.canonicalActorId,
      nowMs,
    )

    await this.memory.observeMessage(
      resolvedScope.scopeId,
      {
        userId: actorIdentity.userId,
        userName: actorDisplay,
        userNick: actorIdentity.userNick,
        groupNick: actorIdentity.groupNick,
        content: `[贴表情] 给${targetSummary}贴了 ${reaction.emojiLabel}`,
        timestamp: nowMs,
      },
      { autoConsolidate: false, isDirectInteraction: isBotMessageReacted, nowMs },
    )

    const isAffinityEnabled = resolvedScope.scopeAffect.affinityEnabled !== false
    if (isBotMessageReacted) {
      const isNegativeReaction = NEGATIVE_REACTION_REGEX.test(reaction.emojiLabel)
      const actorAffinity = isAffinityEnabled
        ? await this.memory.getEffectiveMemberAffinity(
            resolvedScope.scopeId,
            actorIdentity.userId,
            nowMs,
          )
        : undefined

      if (isAffinityEnabled) {
        await this.memory
          .adjustMemberAffinity({
            groupId: resolvedScope.scopeId,
            userId: actorIdentity.userId,
            displayName: actorDisplay,
            userNick: actorIdentity.userNick,
            groupNick: actorIdentity.groupNick,
            delta: isNegativeReaction ? -2.0 : 1.5,
            source: 'event',
            reason: `给我的消息贴了「${reaction.emojiLabel}」`,
            gainMultiplier: resolvedScope.scopeAffect.affinityGainMultiplier,
            lossMultiplier: resolvedScope.scopeAffect.affinityLossMultiplier,
            nowMs,
          })
          .catch(() => {})
      }

      if (this.affect && resolvedScope.scopeAffect.enabled) {
        await this.affect.recordInteractionEvent({
          scopeId: resolvedScope.scopeId,
          kind: isNegativeReaction ? 'negative_reaction' : 'positive_reaction',
          speakerAffinity: actorAffinity,
          thought: `${actorDisplay} 给我的消息贴了「${reaction.emojiLabel}」`,
          nowMs,
        })
      }
    }

    if (
      !this.shouldRespondToReaction({
        reaction,
        resolvedScope,
        isBotMessageReacted,
        nowMs,
      })
    ) {
      return
    }

    setBoundedMapEntry(
      this.lastReactionAt,
      resolvedScope.scopeId,
      nowMs,
      MAX_EVENT_COOLDOWN_SCOPES,
    )

    await this.runEventReplyPipeline({
      eventBot,
      resolvedScope,
      eventKind: 'reaction',
      guildId: reaction.guildId,
      channelId: reaction.channelId,
      isDirect: reaction.isDirect,
      actorIdentity,
      actorDisplay,
      recentMessagesLimit: REACTION_RECENT_MESSAGES_LIMIT,
      recallQueryText: `${actorDisplay} ${reaction.emojiLabel}`,
      triggerContent: `（${actorDisplay}刚刚给${targetSummary}贴了一个「${reaction.emojiLabel}」表情。如果你觉得值得自然接一句，可以简短回应、发表情包或回贴表情 [[react:...]]；如果觉得不需要说话，只需输出 [[react:...]] 或留空。）`,
      buildCapabilities: (stickerCatalog, supportsNativeFace) => ({
        allowWebSearch: false,
        allowReactions: resolvedScope.scopeChat.allowModelReactions,
        reactionCatalogHint: formatReactionCatalogHint(),
        allowStickers: resolvedScope.scopeChat.allowModelStickers,
        stickerCatalog,
        allowAffectFeedback: Boolean(this.affect && resolvedScope.scopeAffect.enabled),
        allowAffinityFeedback: isAffinityEnabled,
        supportsNativeFace,
      }),
      executeEventActions: async (actions) => {
        const executedReactions: string[] = []
        if (resolvedScope.scopeChat.allowModelReactions && reaction.messageId) {
          for (const emojiInput of actions.reactions) {
            const result = await executeBotReaction({
              bot: eventBot.bot,
              channelId: reaction.channelId,
              messageId: reaction.messageId,
              emojiInput,
            })
            if (result.isOk) {
              executedReactions.push(result.emojiName ?? emojiInput)
            }
          }
        }
        return executedReactions
      },
      nowMs,
    })
  }
}
