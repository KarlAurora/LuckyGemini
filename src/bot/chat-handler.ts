import { h, type Context, type Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../agy/types.js'
import type { Config } from '../config.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import type { GroupPersonaOverride, LanguageStyleConfig, PersonaConfig, PersonaPreset } from '../persona/types.js'
import { BUILTIN_PERSONA_PRESETS, BUILTIN_STYLE_PRESETS } from '../persona/presets.js'
import { assembleChatPrompt } from '../prompt/assembler.js'

export interface ChatRuntimeState {
  config: Config
  filePresets: Map<string, PersonaPreset>
  groupOverrides: Map<string, GroupPersonaOverride>
}

export function extractReadableText(elements: h[], selfId?: string): string {
  const parts: string[] = []
  const visit = (nodes: h[]) => {
    for (const node of nodes) {
      if (node.type === 'text') {
        parts.push(String(node.attrs?.content ?? ''))
      } else if (node.type === 'at') {
        const id = String(node.attrs?.id ?? '')
        if (id && id === selfId) continue
        const name = node.attrs?.name ? String(node.attrs.name) : id
        if (name) parts.push(`@${name}`)
      } else if (node.type === 'img' || node.type === 'image') {
        parts.push('[图片]')
      } else if (node.type === 'face') {
        const name = node.attrs?.name ? String(node.attrs.name) : ''
        parts.push(name ? `[表情:${name}]` : '[表情]')
      } else if (node.type === 'audio' || node.type === 'voice') {
        parts.push('[语音]')
      } else if (node.type === 'video') {
        parts.push('[视频]')
      } else if (node.type === 'file') {
        parts.push('[文件]')
      } else if (node.children?.length) {
        visit(node.children)
      }
    }
  }
  visit(elements)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

export function resolveEffectivePersonaAndStyle(
  runtime: ChatRuntimeState,
  scopeId?: string,
): { persona: PersonaConfig; style: LanguageStyleConfig } {
  const { config, filePresets, groupOverrides } = runtime

  let persona: PersonaConfig = {
    name: config.persona.name,
    aliases: [...config.persona.aliases],
    description: config.persona.description,
    personality: config.persona.personality,
    scenario: config.persona.scenario,
    systemPrompt: config.persona.systemPrompt,
    postHistoryInstructions: config.persona.postHistoryInstructions,
    exampleDialogues: [...config.persona.exampleDialogues],
  }

  let style: LanguageStyleConfig = {
    name: config.style.name,
    tone: config.style.tone,
    verbosity: config.style.verbosity,
    maxCharsHint: config.style.maxCharsHint,
    catchphrases: [...config.style.catchphrases],
    avoidPhrases: [...config.style.avoidPhrases],
    formattingRules: config.style.formattingRules,
    antiAiCliché: config.style.antiAiCliché,
    multiBubbleDelimiter: config.style.multiBubbleDelimiter || undefined,
  }

  const applyPresetById = (presetId?: string) => {
    if (!presetId || presetId === 'custom') return
    const preset = filePresets.get(presetId) ?? BUILTIN_PERSONA_PRESETS[presetId]
    if (!preset) return
    persona = { ...persona, ...preset.persona }
    if (preset.style) style = { ...style, ...preset.style }
  }

  const applyStylePresetById = (stylePresetId?: string) => {
    if (!stylePresetId || stylePresetId === 'custom') return
    const preset = BUILTIN_STYLE_PRESETS[stylePresetId]
    if (preset) style = { ...style, ...preset }
  }

  applyPresetById(config.persona.preset)
  applyStylePresetById(config.style.preset)

  const override = scopeId ? groupOverrides.get(scopeId) : undefined
  if (override) {
    applyPresetById(override.presetId)
    if (override.persona) persona = { ...persona, ...override.persona }
    if (override.style) style = { ...style, ...override.style }
  }

  return { persona, style }
}

function getScopeId(session: Session): string {
  if (!session.isDirect && session.guildId) return `group:${session.guildId}`
  if (!session.isDirect && session.channelId) return `channel:${session.channelId}`
  return `direct:${session.userId ?? session.channelId ?? 'unknown'}`
}

function getSpeakerName(session: Session): string {
  return (
    session.event.member?.nick?.trim() ||
    session.event.user?.nick?.trim() ||
    session.event.user?.name?.trim() ||
    session.userId ||
    '群友'
  )
}

function cleanModelReply(rawText: string, charName: string): string {
  let text = rawText.trim()
  // Strip accidental "CharacterName: " prefix if model mimics transcript format
  const escaped = charName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  text = text.replace(new RegExp(`^${escaped}(?:\\(你\\))?\\s*[:：]\\s*`), '')
  return text.trim()
}

export class GroupChatHandler {
  private readonly lastReplyAt = new Map<string, number>()
  private readonly busyScopes = new Set<string>()

  constructor(
    private readonly ctx: Context,
    private readonly runtime: ChatRuntimeState,
    private readonly driver: AgyExecutor,
    private readonly lorebook: LorebookEngine,
    private readonly memory: GroupMemoryManager,
    private readonly rng: () => number = Math.random,
  ) {}

  register() {
    this.ctx.on('bot/message', async (session, next) => {
      if (!this.runtime.config.chat.enabled) return next()
      const userId = session.userId
      if (!userId || userId === session.selfId) return next()

      const groupId = session.guildId
      if (!session.isDirect && groupId && !this.isGroupAllowed(groupId)) {
        return next()
      }

      const rawText = extractReadableText(session.elements, session.selfId)
      if (!rawText) return next()

      const scopeId = getScopeId(session)
      const speakerName = getSpeakerName(session)
      const groupName = session.event.guild?.name ?? (groupId ? `群 ${groupId}` : undefined)
      const quoteAuthor =
        typeof session.event.message?.quote?.user?.name === 'string'
          ? session.event.message.quote.user.name
          : undefined

      // Always observe messages into working memory so the bot knows group context even when silent
      await this.memory.observeMessage(
        scopeId,
        {
          id: session.messageId,
          userId,
          userName: speakerName,
          content: rawText,
          timestamp: session.timestamp || Date.now(),
          replyToUser: quoteAuthor,
        },
        { groupName },
      )

      // Let slash commands pass through untouched to the commands service
      const stripped = session.stripped.content.trim()
      if (/^[!/／]?\s*lg(?:\s|$)/i.test(stripped)) {
        return next()
      }

      const { persona, style } = resolveEffectivePersonaAndStyle(this.runtime, scopeId)
      const trigger = this.shouldReply(session, rawText, persona)
      if (!trigger.shouldReply) {
        return next()
      }

      // Enforce per-group cooldown & single-flight lock
      const now = Date.now()
      const last = this.lastReplyAt.get(scopeId) ?? 0
      if (
        !session.isDirect &&
        !trigger.explicit &&
        now - last < this.runtime.config.chat.cooldownMs
      ) {
        return next()
      }
      if (this.busyScopes.has(scopeId)) {
        return next()
      }

      this.busyScopes.add(scopeId)
      try {
        await this.generateAndSendReply({
          session,
          scopeId,
          groupName,
          userId,
          speakerName,
          cleanInput: trigger.cleanInput || rawText,
          replyToUser: quoteAuthor,
          persona,
          style,
        })
        this.lastReplyAt.set(scopeId, Date.now())
      } catch (error) {
        this.ctx.logger('lucky-gemini').error('Failed to generate reply:', error)
        if (trigger.explicit) {
          const msg = error instanceof Error ? error.message : String(error)
          await session.reply(h.text(`（agy-cli 暂时开小差了：${msg.slice(0, 120)}）`))
        }
      } finally {
        this.busyScopes.delete(scopeId)
      }
    })
  }

  private isGroupAllowed(groupId: string): boolean {
    const { allowGroups, blockGroups } = this.runtime.config.chat
    if (blockGroups.includes(groupId)) return false
    if (allowGroups.length > 0 && !allowGroups.includes(groupId)) return false
    return true
  }

  private shouldReply(
    session: Session,
    rawText: string,
    persona: PersonaConfig,
  ): { shouldReply: boolean; explicit: boolean; cleanInput: string } {
    const cfg = this.runtime.config.chat

    if (session.isDirect) {
      return { shouldReply: cfg.replyInPrivate, explicit: true, cleanInput: rawText }
    }

    if (cfg.replyOnMention && session.stripped.atSelf) {
      const cleaned = extractReadableText(h.parse(session.stripped.content), session.selfId) || rawText
      return { shouldReply: true, explicit: true, cleanInput: cleaned }
    }

    for (const prefix of cfg.triggerPrefixes) {
      if (prefix && rawText.startsWith(prefix)) {
        return {
          shouldReply: true,
          explicit: true,
          cleanInput: rawText.slice(prefix.length).trim() || rawText,
        }
      }
    }

    if (cfg.replyOnNameMention) {
      const names = [persona.name, ...persona.aliases].map((n) => n.trim()).filter(Boolean)
      const lower = rawText.toLowerCase()
      for (const name of names) {
        if (lower.includes(name.toLowerCase())) {
          return { shouldReply: true, explicit: true, cleanInput: rawText }
        }
      }
    }

    for (const kw of cfg.triggerKeywords) {
      if (kw && rawText.toLowerCase().includes(kw.toLowerCase())) {
        return { shouldReply: true, explicit: false, cleanInput: rawText }
      }
    }

    if (cfg.passiveReplyProbability > 0 && rawText.length >= 4 && this.rng() < cfg.passiveReplyProbability) {
      return { shouldReply: true, explicit: false, cleanInput: rawText }
    }

    return { shouldReply: false, explicit: false, cleanInput: rawText }
  }

  private async generateAndSendReply(params: {
    session: Session
    scopeId: string
    groupName?: string
    userId: string
    speakerName: string
    cleanInput: string
    replyToUser?: string
    persona: PersonaConfig
    style: LanguageStyleConfig
  }) {
    const nowMs = Date.now()
    const recentMessages = await this.memory.getRecentWorkingMessages(params.scopeId)
    // Exclude the trigger message itself from history so it appears cleanly in the trigger block
    const historyWithoutLast =
      recentMessages.length > 0 && recentMessages[recentMessages.length - 1].userId === params.userId
        ? recentMessages.slice(0, -1)
        : recentMessages

    // 1. Scan SillyTavern World Info / Lorebooks
    const scanTexts = [...recentMessages.map((m) => m.content), params.cleanInput]
    const lore = this.runtime.config.lorebook.enabled
      ? this.lorebook.scan({
          messages: scanTexts,
          scopeId: params.scopeId,
          conversationLength: recentMessages.length,
        })
      : undefined

    // 2. Recall dynamic group memories (vivid, hazy, cue-reactivated dormant, member profiles)
    const activeUserIds = [
      params.userId,
      ...recentMessages
        .slice(-6)
        .filter((m) => !m.isBot)
        .map((m) => m.userId),
    ]
    const queryText = [
      ...recentMessages.slice(-4).map((m) => m.content),
      params.cleanInput,
    ].join(' ')
    const recalled = await this.memory.recallForContext({
      groupId: params.scopeId,
      queryText,
      activeUserIds,
      nowMs,
    })

    // 3. Assemble layered prompt
    const assembled = assembleChatPrompt({
      persona: params.persona,
      style: params.style,
      lore,
      memory: recalled,
      workingMessages: historyWithoutLast,
      triggerMessage: {
        userId: params.userId,
        userName: params.speakerName,
        content: params.cleanInput,
        timestamp: nowMs,
        replyToUser: params.replyToUser,
      },
      groupName: params.groupName,
      isDirect: params.session.isDirect,
      nowMs,
    })

    // 4. Invoke native agy-cli
    const result = await this.driver.run({
      prompt: assembled.prompt,
      model: this.runtime.config.agy.defaultModel || undefined,
    })

    const replyText = cleanModelReply(result.text, params.persona.name)
    if (!replyText) return

    // 5. Send reply (supports optional natural multi-bubble splitting)
    const delimiter = params.style.multiBubbleDelimiter?.trim()
    const bubbles =
      delimiter && replyText.includes(delimiter)
        ? replyText
            .split(delimiter)
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 4)
        : [replyText]

    if (bubbles.length === 1) {
      if (this.runtime.config.chat.quoteReply) {
        await params.session.reply(h.text(bubbles[0]))
      } else {
        await params.session.send(h.text(bubbles[0]))
      }
    } else {
      const delay = this.runtime.config.chat.multiBubbleDelayMs
      for (let i = 0; i < bubbles.length; i++) {
        if (i === 0 && this.runtime.config.chat.quoteReply) {
          await params.session.reply(h.text(bubbles[i]))
        } else {
          await params.session.sendQueued(h.text(bubbles[i]), delay)
        }
      }
    }

    // 6. Record bot's own reply into working memory
    await this.memory.observeMessage(
      params.scopeId,
      {
        userId: params.session.selfId,
        userName: params.persona.name,
        content: bubbles.join(' '),
        timestamp: Date.now(),
        isBot: true,
      },
      { groupName: params.groupName, autoConsolidate: false },
    )
  }
}
