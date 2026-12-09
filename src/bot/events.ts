import { h, internalOf, type Context, type Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../agy/types.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { assembleChatPrompt } from '../prompt/assembler.js'
import { executeBotPoke, executeBotReaction, parseModelActions, renderTextWithFaces } from './actions.js'
import { resolveEffectivePersonaAndStyle, type ChatRuntimeState } from './chat-handler.js'
import { describeEmojiId, formatReactionCatalogHint } from './emoji-catalog.js'
import type { StickerManager } from './stickers.js'

interface ParsedPokeEvent {
  actorId: string
  actorName: string
  targetId: string
  guildId?: string
  channelId?: string
  isDirect: boolean
  actionText: string
}

interface ParsedReactionEvent {
  actorId: string
  actorName: string
  guildId?: string
  channelId?: string
  messageId?: string
  emojiId: string
  emojiLabel: string
  isDirect: boolean
}

export function detectPokeEvent(session: Session): ParsedPokeEvent | undefined {
  const ev = session.event
  const rawType = String(ev._type ?? ev.type ?? '').toLowerCase()
  const data = (ev._data && typeof ev._data === 'object' ? ev._data : ev) as Record<string, any>

  const isPoke =
    rawType.includes('poke') ||
    (String(data.notice_type ?? '').toLowerCase() === 'notify' &&
      String(data.sub_type ?? '').toLowerCase() === 'poke') ||
    String(data.sub_type ?? '').toLowerCase() === 'poke'

  if (!isPoke) return undefined

  const targetId = String(data.target_id ?? data.targetId ?? ev.user?.id ?? '').trim()
  const actorId = String(
    data.user_id ?? data.sender_id ?? data.operator_id ?? ev.operator?.id ?? session.userId ?? '',
  ).trim()

  if (!actorId || actorId === session.selfId) return undefined
  if (targetId && targetId !== session.selfId) return undefined

  const guildId = String(data.group_id ?? session.guildId ?? '').trim() || undefined
  const isDirect = !guildId && (session.isDirect || Boolean(data.sender_id || !data.group_id))
  const channelId = session.channelId ?? guildId ?? (isDirect ? `private:${actorId}` : undefined)
  const actorName =
    String(
      data.raw_info?.[0]?.txt ??
        ev.operator?.nick ??
        ev.operator?.name ??
        ev.member?.nick ??
        ev.user?.nick ??
        ev.user?.name ??
        actorId,
    ).trim() || actorId

  const action = String(data.action ?? data.raw_info?.[1]?.txt ?? '戳了戳').trim()
  const suffix = String(data.suffix ?? data.raw_info?.[3]?.txt ?? '').trim()

  return {
    actorId,
    actorName,
    targetId: targetId || session.selfId,
    guildId,
    channelId,
    isDirect,
    actionText: `${action}你${suffix ? ` ${suffix}` : ''}`.trim(),
  }
}

export function detectReactionEvent(session: Session): ParsedReactionEvent | undefined {
  const ev = session.event
  const rawType = String(ev._type ?? ev.type ?? '').toLowerCase()
  const data = (ev._data && typeof ev._data === 'object' ? ev._data : ev) as Record<string, any>

  // Standard Satori `reaction-added`
  if (session.type === 'reaction-added') {
    const actorId = String(session.userId ?? ev.operator?.id ?? '').trim()
    if (!actorId || actorId === session.selfId) return undefined
    const emojiId = String(
      ev.emoji?.id ?? ev.emoji?.name ?? (ev as any).reaction?.emoji ?? ev.message?.content ?? '',
    ).trim()
    if (!emojiId) return undefined
    return {
      actorId,
      actorName: ev.member?.nick ?? ev.user?.nick ?? ev.user?.name ?? actorId,
      guildId: session.guildId,
      channelId: session.channelId ?? session.guildId,
      messageId: session.messageId ?? ev.message?.id,
      emojiId,
      emojiLabel: describeEmojiId(emojiId),
      isDirect: session.isDirect,
    }
  }

  // QQ / OneBot11 internal `group_msg_emoji_like`
  if (rawType.includes('emoji_like') || String(data.notice_type ?? '') === 'group_msg_emoji_like') {
    if (data.is_add === false) return undefined
    const actorId = String(data.user_id ?? session.userId ?? '').trim()
    if (!actorId || actorId === session.selfId) return undefined
    const likes = Array.isArray(data.likes) ? data.likes : []
    const first = likes[0]
    const emojiId = String(first?.emoji_id ?? data.emoji_id ?? '').trim()
    if (!emojiId) return undefined
    const guildId = String(data.group_id ?? session.guildId ?? '').trim() || undefined
    return {
      actorId,
      actorName: ev.member?.nick ?? ev.user?.name ?? actorId,
      guildId,
      channelId: session.channelId ?? guildId,
      messageId: String(data.message_id ?? session.messageId ?? '').trim() || undefined,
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

  constructor(
    private readonly ctx: Context,
    private readonly runtime: ChatRuntimeState,
    private readonly driver: AgyExecutor,
    private readonly lorebook: LorebookEngine,
    private readonly memory: GroupMemoryManager,
    private readonly stickers: StickerManager,
    private readonly rng: () => number = Math.random,
  ) {}

  register() {
    this.ctx.on('bot/event', async (session) => {
      if (!this.runtime.config.chat.enabled) return

      const poke = detectPokeEvent(session)
      if (poke && this.runtime.config.chat.respondToPoke) {
        await this.handlePoke(session, poke)
        return
      }

      const reaction = detectReactionEvent(session)
      if (reaction) {
        await this.handleReaction(session, reaction)
      }
    })
  }

  private isGroupAllowed(groupId?: string): boolean {
    if (!groupId) return true
    const { allowGroups, blockGroups } = this.runtime.config.chat
    if (blockGroups.includes(groupId)) return false
    if (allowGroups.length > 0 && !allowGroups.includes(groupId)) return false
    return true
  }

  private async handlePoke(session: Session, poke: ParsedPokeEvent) {
    if (!this.isGroupAllowed(poke.guildId)) return

    const scopeId = !poke.isDirect && poke.guildId ? `group:${poke.guildId}` : `direct:${poke.actorId}`
    const now = Date.now()
    const cooldown = this.runtime.config.chat.pokeCooldownMs
    const last = this.lastPokeAt.get(scopeId) ?? 0
    if (now - last < cooldown) return
    this.lastPokeAt.set(scopeId, now)

    const eventLine = `[系统互动] ${poke.actorName} ${poke.actionText}`
    await this.memory.observeMessage(
      scopeId,
      { userId: poke.actorId, userName: poke.actorName, content: eventLine, timestamp: now },
      { autoConsolidate: false, nowMs: now },
    )

    try {
      const { persona, style } = resolveEffectivePersonaAndStyle(this.runtime, scopeId)
      const recent = await this.memory.getRecentWorkingMessages(scopeId, 10)
      const recalled = await this.memory.recallForContext({
        groupId: scopeId,
        queryText: `${poke.actorName} 戳一戳`,
        activeUserIds: [poke.actorId],
        nowMs: now,
      })
      const stickerCatalog = this.runtime.config.chat.allowModelStickers
        ? await this.stickers.buildCatalogPrompt(12)
        : ''

      const assembled = assembleChatPrompt({
        persona,
        style,
        memory: recalled,
        workingMessages: recent,
        triggerMessage: {
          userId: poke.actorId,
          userName: poke.actorName,
          content: `（${poke.actorName}刚刚在聊天里${poke.actionText}。请用符合人设的自然方式回应这次戳一戳，如果想反戳回去可以在回复里加上 [[poke]]。）`,
          timestamp: now,
        },
        capabilities: {
          allowPoke: true,
          allowStickers: this.runtime.config.chat.allowModelStickers,
          stickerCatalog,
          supportsNativeFace: Boolean(session.bot.features?.includes('message.face')),
        },
        isDirect: poke.isDirect,
        nowMs: now,
      })

      const result = await this.driver.run({
        prompt: assembled.prompt,
        model: this.runtime.config.agy.defaultModel || undefined,
        enableWebSearch: false,
      })

      const actions = parseModelActions(result.text)
      if (actions.pokeBack) {
        await executeBotPoke({
          bot: session.bot,
          userId: poke.actorId,
          guildId: poke.guildId,
          isDirect: poke.isDirect,
        })
      }

      if (actions.cleanText && poke.channelId) {
        const supportsFace = Boolean(session.bot.features?.includes('message.face'))
        await session.bot.sendMessage(poke.channelId, renderTextWithFaces(actions.cleanText, supportsFace))
        await this.memory.observeMessage(
          scopeId,
          { userId: session.selfId, userName: persona.name, content: actions.cleanText, timestamp: Date.now(), isBot: true },
          { autoConsolidate: false },
        )
      }

      if (this.runtime.config.chat.allowModelStickers && actions.stickers.length > 0 && poke.channelId) {
        const match = await this.stickers.findBestMatch(actions.stickers[0])
        if (match) {
          const dataUrl = await this.stickers.readStickerDataUrl(match.id)
          if (dataUrl) {
            await session.bot.sendMessage(poke.channelId, h.image(dataUrl))
            await this.stickers.recordUsage(match.id)
          }
        }
      }
    } catch (error) {
      this.ctx.logger('lucky-gemini').warn('Failed to respond to poke event:', error)
    }
  }

  private async handleReaction(session: Session, reaction: ParsedReactionEvent) {
    if (!this.isGroupAllowed(reaction.guildId)) return
    const scopeId = !reaction.isDirect && reaction.guildId
      ? `group:${reaction.guildId}`
      : `direct:${reaction.actorId}`

    const now = Date.now()
    const recent = await this.memory.getRecentWorkingMessages(scopeId, 16)
    const targetMsg = reaction.messageId ? recent.find((m) => m.id === reaction.messageId) : undefined
    let targetSummary = targetMsg
      ? `${targetMsg.isBot ? '你' : targetMsg.userName}的消息「${targetMsg.content.slice(0, 40)}」`
      : '一条消息'
    let reactedToBot = Boolean(targetMsg?.isBot)

    // Try fetching target message via internal API if not found in working buffer
    if (!targetMsg && reaction.messageId) {
      const internal = internalOf(session.bot, 'luckylillia')
      if (internal?.getMsg) {
        const fetched = await internal.getMsg({ message_id: reaction.messageId }).catch(() => undefined)
        if (fetched) {
          const senderId = String(fetched.sender?.user_id ?? fetched.user_id ?? '')
          reactedToBot = senderId === session.selfId
          const rawText = String(fetched.raw_message ?? '').replace(/\[CQ:[^\]]+\]/g, '').trim()
          if (rawText) {
            targetSummary = `${reactedToBot ? '你' : (fetched.sender?.nickname ?? '群友')}的消息「${rawText.slice(0, 40)}」`
          }
        }
      }
    }

    await this.memory.observeMessage(
      scopeId,
      {
        userId: reaction.actorId,
        userName: reaction.actorName,
        content: `[贴表情] 给${targetSummary}贴了 ${reaction.emojiLabel}`,
        timestamp: now,
      },
      { autoConsolidate: false, nowMs: now },
    )

    if (!this.runtime.config.chat.respondToReaction) return

    const cooldown = Math.max(this.runtime.config.chat.cooldownMs, 5000)
    const last = this.lastReactionAt.get(scopeId) ?? 0
    if (now - last < cooldown) return

    // Always consider responding when someone reacts to the bot's own message;
    // otherwise gate by reactionReplyProbability
    const prob = reactedToBot
      ? Math.max(0.5, this.runtime.config.chat.reactionReplyProbability)
      : this.runtime.config.chat.reactionReplyProbability
    if (prob <= 0 || this.rng() > prob) return

    this.lastReactionAt.set(scopeId, now)

    try {
      const { persona, style } = resolveEffectivePersonaAndStyle(this.runtime, scopeId)
      const recalled = await this.memory.recallForContext({
        groupId: scopeId,
        queryText: `${reaction.actorName} ${reaction.emojiLabel}`,
        activeUserIds: [reaction.actorId],
        nowMs: now,
      })
      const stickerCatalog = this.runtime.config.chat.allowModelStickers
        ? await this.stickers.buildCatalogPrompt(12)
        : ''

      const assembled = assembleChatPrompt({
        persona,
        style,
        memory: recalled,
        workingMessages: recent,
        triggerMessage: {
          userId: reaction.actorId,
          userName: reaction.actorName,
          content: `（${reaction.actorName}刚刚给${targetSummary}贴了一个「${reaction.emojiLabel}」表情。如果你觉得值得自然接一句，可以简短回应、发表情包或回贴表情 [[react:...]]；如果觉得不需要说话，只需输出 [[react:...]] 或留空。）`,
          timestamp: now,
        },
        capabilities: {
          allowReactions: this.runtime.config.chat.allowModelReactions,
          reactionCatalogHint: formatReactionCatalogHint(),
          allowStickers: this.runtime.config.chat.allowModelStickers,
          stickerCatalog,
          supportsNativeFace: Boolean(session.bot.features?.includes('message.face')),
        },
        isDirect: reaction.isDirect,
        nowMs: now,
      })

      const result = await this.driver.run({
        prompt: assembled.prompt,
        model: this.runtime.config.agy.defaultModel || undefined,
        enableWebSearch: false,
      })

      const actions = parseModelActions(result.text)
      if (this.runtime.config.chat.allowModelReactions && reaction.messageId) {
        for (const r of actions.reactions) {
          await executeBotReaction({
            bot: session.bot,
            channelId: reaction.channelId,
            messageId: reaction.messageId,
            emojiInput: r,
          })
        }
      }

      if (actions.cleanText && reaction.channelId) {
        const supportsFace = Boolean(session.bot.features?.includes('message.face'))
        await session.bot.sendMessage(reaction.channelId, renderTextWithFaces(actions.cleanText, supportsFace))
        await this.memory.observeMessage(
          scopeId,
          { userId: session.selfId, userName: persona.name, content: actions.cleanText, timestamp: Date.now(), isBot: true },
          { autoConsolidate: false },
        )
      }

      if (this.runtime.config.chat.allowModelStickers && actions.stickers.length > 0 && reaction.channelId) {
        const match = await this.stickers.findBestMatch(actions.stickers[0])
        if (match) {
          const dataUrl = await this.stickers.readStickerDataUrl(match.id)
          if (dataUrl) {
            await session.bot.sendMessage(reaction.channelId, h.image(dataUrl))
            await this.stickers.recordUsage(match.id)
          }
        }
      }
    } catch (error) {
      this.ctx.logger('lucky-gemini').warn('Failed to respond to reaction event:', error)
    }
  }
}
