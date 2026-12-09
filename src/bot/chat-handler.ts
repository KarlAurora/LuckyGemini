import { readFile } from 'node:fs/promises'
import { h, internalOf, type Context, type Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../agy/types.js'
import type { Config } from '../config.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import type { IncomingMediaRef, MediaStager } from '../media/staging.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { BUILTIN_PERSONA_PRESETS, BUILTIN_STYLE_PRESETS } from '../persona/presets.js'
import type { GroupPersonaOverride, LanguageStyleConfig, PersonaConfig, PersonaPreset } from '../persona/types.js'
import { assembleChatPrompt } from '../prompt/assembler.js'
import { executeBotReaction, parseModelActions, renderTextWithFaces } from './actions.js'
import { formatReactionCatalogHint } from './emoji-catalog.js'
import { extractRichMessageContent } from './forward.js'
import type { StickerManager } from './stickers.js'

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
      } else if (node.type === 'mface' || node.type === 'marketface') {
        parts.push('[表情包]')
      } else if (node.type === 'face') {
        const name = node.attrs?.name ? String(node.attrs.name) : ''
        parts.push(name ? `[表情:${name}]` : '[表情]')
      } else if (node.type === 'audio' || node.type === 'voice') {
        parts.push('[语音]')
      } else if (node.type === 'video') {
        parts.push('[视频]')
      } else if (node.type === 'file') {
        parts.push('[文件]')
      } else if (node.type === 'forward') {
        parts.push('[合并转发聊天记录]')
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
  const escaped = charName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  text = text.replace(new RegExp(`^${escaped}(?:\\(你\\))?\\s*[:：]\\s*`), '')
  // Strip accidental local file markdown links like `[image_1.png](file:///C:/...)`
  text = text.replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/gi, '$1')
  return text.trim()
}

interface RecentGroupMedia {
  messageId?: string
  userId: string
  userName: string
  timestamp: number
  media: IncomingMediaRef[]
}

const IMAGE_REF_PATTERN = /图|截图|照片|表情包|画|看.{0,4}(?:这|那|上|刚)|评价|什么意思|怎么看/

export class GroupChatHandler {
  private readonly lastReplyAt = new Map<string, number>()
  private readonly busyScopes = new Set<string>()
  private readonly recentMediaCache = new Map<string, RecentGroupMedia[]>()

  constructor(
    private readonly ctx: Context,
    private readonly runtime: ChatRuntimeState,
    private readonly driver: AgyExecutor,
    private readonly lorebook: LorebookEngine,
    private readonly memory: GroupMemoryManager,
    private readonly mediaStager?: MediaStager,
    private readonly stickers?: StickerManager,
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

      const rich = await extractRichMessageContent({
        elements: session.elements,
        bot: session.bot,
        selfId: session.selfId,
        channelId: session.channelId ?? session.guildId,
        quote: session.event.message?.quote,
        readForwardMessages: this.runtime.config.chat.readForwardMessages,
        maxForwardDepth: this.runtime.config.chat.maxForwardDepth,
        maxForwardMessages: this.runtime.config.chat.maxForwardMessages,
      })

      const rawText = rich.text
      if (!rawText && rich.media.length === 0 && !rich.forwardTranscript && !rich.quoteText) return next()

      const scopeId = getScopeId(session)
      const speakerName = getSpeakerName(session)
      const groupName = session.event.guild?.name ?? (groupId ? `群 ${groupId}` : undefined)
      const quoteAuthor = rich.quoteAuthor

      // Cache incoming media references per group so follow-up replies ("评价上面那张图") can also see them!
      const msgTimestamp = session.timestamp || Date.now()
      if (rich.media.length > 0) {
        const list = this.recentMediaCache.get(scopeId) ?? []
        list.push({
          messageId: session.messageId,
          userId,
          userName: speakerName,
          timestamp: msgTimestamp,
          media: rich.media.map((m) => ({
            ...m,
            source: m.source ?? `近期群聊·${speakerName}`,
          })),
        })
        this.recentMediaCache.set(scopeId, list.slice(-8))
      }

      // If user quoted a message whose ID is in our recentMediaCache and quote didn't include inline URLs, recover its media!
      const quoteId =
        typeof session.event.message?.quote?.id === 'string'
          ? session.event.message.quote.id
          : session.elements.find((e) => e.type === 'quote')?.attrs?.id
            ? String(session.elements.find((e) => e.type === 'quote')!.attrs!.id)
            : undefined

      const effectiveMedia: IncomingMediaRef[] = [...rich.media]
      if (effectiveMedia.length === 0) {
        const cached = this.recentMediaCache.get(scopeId) ?? []
        const now = Date.now()
        const matchedQuoted = quoteId ? cached.find((c) => c.messageId === quoteId) : undefined
        if (matchedQuoted) {
          effectiveMedia.push(...matchedQuoted.media)
        } else if (IMAGE_REF_PATTERN.test(rawText)) {
          // Recover the most recent image posted in the last 3 minutes when the user refers to it
          const recent = [...cached].reverse().find((c) => now - c.timestamp <= 3 * 60_000)
          if (recent) {
            effectiveMedia.push(...recent.media.slice(0, 2))
          }
        }
      }

      const observedContent = rich.forwardTranscript
        ? `${rawText}\n[合并转发摘要(${rich.forwardMessageCount}条)]\n${rich.forwardTranscript.slice(0, 400)}`
        : rawText || '[媒体消息]'

      // Observe every message into working memory so the bot tracks group context even when silent
      await this.memory.observeMessage(
        scopeId,
        {
          id: session.messageId,
          userId,
          userName: speakerName,
          content: observedContent,
          timestamp: session.timestamp || Date.now(),
          replyToUser: quoteAuthor,
        },
        { groupName },
      )

      // Optional auto-collection of incoming group stickers into the local sticker library
      if (this.runtime.config.chat.autoCollectStickers && rich.hasSticker && this.mediaStager && this.stickers) {
        const incomingStickers = rich.media.filter((m) => m.kind === 'sticker').slice(0, 1)
        if (incomingStickers.length > 0) {
          void this.collectIncomingSticker(session, incomingStickers[0], rawText).catch(() => {})
        }
      }

      // Let slash commands pass through untouched to the commands service
      const stripped = session.stripped.content.trim()
      if (/^[!/／]?\s*lg(?:\s|$)/i.test(stripped)) {
        return next()
      }

      const { persona, style } = resolveEffectivePersonaAndStyle(this.runtime, scopeId)
      const trigger = this.shouldReply(session, rawText, persona, rich.forwardMessageCount > 0)
      if (!trigger.shouldReply) {
        return next()
      }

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
          cleanInput: trigger.cleanInput || rawText || '[发送了媒体/表情包]',
          replyToUser: quoteAuthor,
          quoteText: rich.quoteText,
          persona,
          style,
          media: effectiveMedia,
          forwardTranscript: rich.forwardTranscript,
        })
        this.lastReplyAt.set(scopeId, Date.now())
      } catch (error) {
        this.ctx.logger('lucky-gemini').error('Failed to generate reply:', error)
        if (trigger.explicit) {
          const msg = error instanceof Error ? error.message : String(error)
          await session.reply(h.text(`（agy-cli 暂时开小差了：${msg.slice(0, 140)}）`))
        }
      } finally {
        this.busyScopes.delete(scopeId)
      }
    })
  }

  private async collectIncomingSticker(
    session: Session,
    ref: IncomingMediaRef,
    contextText: string,
  ) {
    if (!this.mediaStager || !this.stickers) return
    const internal = internalOf(session.bot, 'luckylillia')
    const staged = await this.mediaStager.stage([ref], {
      maxFiles: 1,
      maxBytesPerFile: 4 * 1024 * 1024,
      resolveFileId: internal?.getImage
        ? async (fileId) => (await internal.getImage({ file: fileId }).catch(() => undefined))
        : undefined,
    })
    try {
      const first = staged.files[0]
      if (!first) return
      const bytes = new Uint8Array(await readFile(first.localPath))
      const label = ref.label && ref.label !== '表情包' ? ref.label.replace(/^\[|\]$/g, '') : ''
      const tags = [label, contextText.replace(/\[[^\]]+\]/g, '').trim().slice(0, 10)].filter(Boolean)
      await this.stickers.addFromBytes({
        bytes,
        name: label || '群友表情包',
        tags: tags.length > 0 ? tags : ['群聊收录'],
        emotion: '通用',
        description: label ? `从群聊收录：${label}` : '从群聊自动收录的表情包',
        mime: first.mime,
        source: 'collected',
        maxStickers: this.runtime.config.chat.maxCollectedStickers,
      })
    } finally {
      await staged.cleanup()
    }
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
    hasForward: boolean,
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

    if (
      cfg.passiveReplyProbability > 0 &&
      (rawText.length >= 4 || hasForward) &&
      this.rng() < cfg.passiveReplyProbability
    ) {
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
    quoteText?: string
    persona: PersonaConfig
    style: LanguageStyleConfig
    media: IncomingMediaRef[]
    forwardTranscript?: string
  }) {
    const nowMs = Date.now()
    const recentMessages = await this.memory.getRecentWorkingMessages(params.scopeId)
    const historyWithoutLast =
      recentMessages.length > 0 && recentMessages[recentMessages.length - 1].userId === params.userId
        ? recentMessages.slice(0, -1)
        : recentMessages

    // 1. Scan SillyTavern World Info / Lorebooks (including forward transcript text!)
    const scanTexts = [
      ...recentMessages.map((m) => m.content),
      params.cleanInput,
      ...(params.forwardTranscript ? [params.forwardTranscript] : []),
    ]
    const lore = this.runtime.config.lorebook.enabled
      ? this.lorebook.scan({
          messages: scanTexts,
          scopeId: params.scopeId,
          conversationLength: recentMessages.length,
        })
      : undefined

    // 2. Recall dynamic group memories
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
      ...(params.forwardTranscript ? [params.forwardTranscript.slice(0, 300)] : []),
    ].join(' ')
    const recalled = await this.memory.recallForContext({
      groupId: params.scopeId,
      queryText,
      activeUserIds,
      nowMs,
    })

    // 3. Stage multimodal attachments for native agy-cli `--add-dir` + `view_file`
    const internal = internalOf(params.session.bot, 'luckylillia')
    const staged =
      this.runtime.config.agy.enableMultimodal && params.media.length > 0 && this.mediaStager
        ? await this.mediaStager.stage(params.media, {
            maxFiles: this.runtime.config.agy.maxMediaPerTurn,
            maxBytesPerFile: this.runtime.config.agy.maxMediaSizeMb * 1024 * 1024,
            resolveFileId: internal?.getImage
              ? async (fileId) => (await internal.getImage({ file: fileId }).catch(() => undefined))
              : undefined,
          })
        : undefined

    if (params.media.length > 0) {
      this.ctx
        .logger('lucky-gemini')
        .info(
          `Multimodal media detected: ${params.media.length}, staged for agy-cli: ${staged?.files.length ?? 0}`,
        )
    }

    const supportsNativeFace = Boolean(params.session.bot.features?.includes('message.face'))
    const stickerCatalog =
      this.runtime.config.chat.allowModelStickers && this.stickers
        ? await this.stickers.buildCatalogPrompt(20)
        : ''

    try {
      // 4. Assemble layered prompt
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
          quoteText: params.quoteText,
        },
        stagedMedia: staged?.files,
        forwardTranscript: params.forwardTranscript,
        capabilities: {
          webSearch: this.runtime.config.agy.enableWebSearch,
          allowReactions: this.runtime.config.chat.allowModelReactions,
          reactionCatalogHint: formatReactionCatalogHint(),
          allowStickers: this.runtime.config.chat.allowModelStickers,
          stickerCatalog,
          supportsNativeFace,
        },
        groupName: params.groupName,
        isDirect: params.session.isDirect,
        nowMs,
      })

      // 5. Invoke native agy-cli
      const result = await this.driver.run({
        prompt: assembled.prompt,
        model: this.runtime.config.agy.defaultModel || undefined,
        enableWebSearch: this.runtime.config.agy.enableWebSearch,
        ...(staged?.dir ? { addDirs: [staged.dir] } : {}),
      })

      // 6. Parse & execute model-driven reactions, inline QQ faces, text bubbles, and stickers
      const actions = parseModelActions(result.text)

      if (this.runtime.config.chat.allowModelReactions && actions.reactions.length > 0) {
        for (const emojiInput of actions.reactions) {
          await executeBotReaction({
            bot: params.session.bot,
            channelId: params.session.channelId ?? params.session.guildId,
            messageId: params.session.messageId,
            emojiInput,
          })
        }
      }

      const replyText = cleanModelReply(actions.cleanText, params.persona.name)
      let sentMsgId: string | undefined

      if (replyText) {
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
          const fragment = renderTextWithFaces(bubbles[0], supportsNativeFace)
          const sent = this.runtime.config.chat.quoteReply
            ? await params.session.reply(fragment)
            : await params.session.send(fragment)
          sentMsgId = sent?.[0]?.id ? String(sent[0].id) : undefined
        } else {
          const delay = this.runtime.config.chat.multiBubbleDelayMs
          for (let i = 0; i < bubbles.length; i++) {
            const fragment = renderTextWithFaces(bubbles[i], supportsNativeFace)
            const sent =
              i === 0 && this.runtime.config.chat.quoteReply
                ? await params.session.reply(fragment)
                : await params.session.sendQueued(fragment, delay)
            if (!sentMsgId && sent?.[0]?.id) sentMsgId = String(sent[0].id)
          }
        }
      }

      if (this.runtime.config.chat.allowModelStickers && actions.stickers.length > 0 && this.stickers) {
        for (const stickerQuery of actions.stickers) {
          const match = await this.stickers.findBestMatch(stickerQuery)
          if (!match) continue
          const dataUrl = await this.stickers.readStickerDataUrl(match.id)
          if (!dataUrl) continue
          const sent = replyText
            ? await params.session.sendQueued(h.image(dataUrl), 500)
            : await params.session.send(h.image(dataUrl))
          if (!sentMsgId && sent?.[0]?.id) sentMsgId = String(sent[0].id)
          await this.stickers.recordUsage(match.id)
        }
      }

      // 7. Record bot's own reply into working memory (with messageId for reaction tracking!)
      const memorySummary = [
        replyText,
        ...actions.stickers.map((s) => `[发表情包:${s}]`),
        ...actions.reactions.map((r) => `[贴表情:${r}]`),
      ]
        .filter(Boolean)
        .join(' ')

      if (memorySummary) {
        await this.memory.observeMessage(
          params.scopeId,
          {
            id: sentMsgId,
            userId: params.session.selfId,
            userName: params.persona.name,
            content: memorySummary,
            timestamp: Date.now(),
            isBot: true,
          },
          { groupName: params.groupName, autoConsolidate: false },
        )
      }
    } finally {
      await staged?.cleanup()
    }
  }
}
