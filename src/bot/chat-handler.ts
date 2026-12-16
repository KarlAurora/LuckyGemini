import { readFile } from 'node:fs/promises'
import { h, type Context, type Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../agy/types.js'
import type { Config } from '../config.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import {
  DEFAULT_BILIBILI_CONFIG,
  extractBilibiliLinks,
  type BilibiliVideoCache,
} from '../media/bilibili.js'
import type { IncomingMediaRef, MediaStager } from '../media/staging.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import type { UserIdentity, WorkingMessage } from '../memory/types.js'
import { resolvePersonaAndStyleLayers } from '../persona/presets.js'
import type {
  LanguageStyleConfig,
  PersonaConfig,
  PersonaPreset,
} from '../persona/types.js'
import { neutralizeActionTags } from '../utils/fs.js'
import type { ResolvedWorkspaceConfig, WorkspaceConfigManager } from '../workspace/config.js'
import type { AffectManager, MemoryReflectionResult } from './affect.js'
import { isGroupAllowedByConfig } from './chat-delivery.js'
import {
  buildMediaResolveFileId,
  createSkippedScanOutcome,
  executeActiveScanTurn,
  executeDirectReplyTurn,
  executeLurkScanTurn,
  type ChatScanPipelineDeps,
  type PendingUnreadActiveTurn,
  type ScanOutcome,
} from './chat-scan-pipeline.js'
import { extractRichMessageContent, type ExtractedMessageContent } from './forward.js'
import { getPreferredDisplayName, resolveSessionIdentity } from './identity.js'
import { GroupPresenceManager, type GroupPresenceRecord } from './presence.js'
import type { StickerManager } from './stickers.js'

export type { ScanOutcome }

const DEFAULT_SPEAKER_NAME = '群友'
const QQ_OPENID_HEX_REGEX = /^[0-9A-F]{32}$/i
const LG_COMMAND_PREFIX_REGEX = /^[!/／]?\s*lg(?:[\s.]|$)/i
const IMAGE_REF_PATTERN =
  /这张图|那张图|上图|配图|原图|看图|发图|截图|照片|表情包|画的|转发的|聊天记录|看看这|看看那|怎么看这|什么意思|评价一下/
const COLLAPSE_WHITESPACE_REGEX = /\s+/g
const BRACKET_WRAPPER_REGEX = /^\[|\]$/g
const INLINE_BRACKET_TAG_REGEX = /\[[^\]]+\]/g

const MEDIA_RECOVERY_WINDOW_MS = 5 * 60_000
const MAX_RECENT_MEDIA_PER_SCOPE = 12
const MAX_RECENT_FORWARDS_PER_SCOPE = 6
const MAX_COLLECTED_FORWARDS_PER_SCAN = 2
const MAX_CACHED_SCOPES = 200
const QUOTE_PREVIEW_MAX_CHARS = 80
const FORWARD_SUMMARY_MAX_CHARS = 400
const MIN_PASSIVE_REPLY_CHARS = 4
const MIN_ACTIVE_DEBOUNCE_MS = 50
const CROSS_BOT_DEDUPE_TTL_MS = 8_000
const CROSS_BOT_DEDUPE_PRUNE_THRESHOLD = 120
const MAX_CROSS_BOT_FINGERPRINTS = 512
const FINGERPRINT_TEXT_MAX_CHARS = 120
const FINGERPRINT_FORWARD_MAX_CHARS = 60
const STICKER_MAX_COLLECT_BYTES = 4 * 1024 * 1024
const STICKER_CONTEXT_TAG_MAX_CHARS = 10
const ERROR_PREVIEW_MAX_CHARS = 140

/**
 * Shared mutable plugin runtime state referenced by chat, event, and command handlers.
 */
export interface ChatRuntimeState {
  config: Config
  filePresets: Map<string, PersonaPreset>
  workspaces?: WorkspaceConfigManager
}

interface RecentGroupMedia {
  messageId?: string
  timestamp: number
  media: IncomingMediaRef[]
}

interface RecentGroupForward {
  messageId?: string
  timestamp: number
  transcript: string
}

interface PendingActiveBatch {
  timer: ReturnType<typeof setTimeout>
  firstQueuedAt: number
  latestMessageId?: string
  latestUserId?: string
}

interface ExplicitTriggerMatch {
  isMatched: boolean
  reason?: string
  cleanInput: string
  note?: string
}

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value
    if (oldestKey !== undefined) map.delete(oldestKey)
  }
  map.set(key, value)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const ASCII_WORD_NAME_RE = /^[a-z0-9_-]+$/i

function matchesPersonaNameMention(rawText: string, personaName: string): boolean {
  const name = personaName.trim()
  if (!name) return false
  const lowerText = rawText.toLowerCase()
  const lowerName = name.toLowerCase()

  if (ASCII_WORD_NAME_RE.test(name)) {
    const pattern = new RegExp(`(?<![a-z0-9_])${escapeRegExp(lowerName)}(?![a-z0-9_])`, 'i')
    return pattern.test(rawText)
  }

  // Single-character CJK names/aliases must be addressed explicitly (exact or delimited),
  // rather than matching every message containing that character as a substring.
  if ([...name].length < 2) {
    const trimmed = rawText.trim()
    if (trimmed === name) return true
    const delimited = new RegExp(`(?:^|[\\s,，。！？!?@、:：])${escapeRegExp(name)}(?:$|[\\s,，。！？!?、:：])`)
    return delimited.test(trimmed)
  }

  return lowerText.includes(lowerName)
}

function getPersonaNames(persona: Pick<PersonaConfig, 'name' | 'aliases'>): string[] {
  return [persona.name, ...persona.aliases].map((name) => name.trim()).filter(Boolean)
}

function extractReadableText(elements: h[], selfId?: string): string {
  const parts: string[] = []
  const visitNodes = (nodes: h[]) => {
    for (const node of nodes) {
      if (node.type === 'text') {
        parts.push(String(node.attrs?.content ?? ''))
      } else if (node.type === 'at') {
        const mentionId = String(node.attrs?.id ?? '')
        if (mentionId && mentionId === selfId) continue
        const mentionName = node.attrs?.name ? String(node.attrs.name) : mentionId
        if (mentionName) parts.push(`@${mentionName}`)
      } else if (node.type === 'img' || node.type === 'image') {
        parts.push('[图片]')
      } else if (node.type === 'mface' || node.type === 'marketface') {
        parts.push('[表情包]')
      } else if (node.type === 'face') {
        const faceName = node.attrs?.name ? String(node.attrs.name) : ''
        parts.push(faceName ? `[表情:${faceName}]` : '[表情]')
      } else if (node.type === 'audio' || node.type === 'voice') {
        parts.push('[语音]')
      } else if (node.type === 'video') {
        parts.push('[视频]')
      } else if (node.type === 'file') {
        parts.push('[文件]')
      } else if (node.type === 'forward') {
        parts.push('[合并转发聊天记录]')
      } else if (node.children?.length) {
        visitNodes(node.children)
      }
    }
  }
  visitNodes(elements)
  return parts.join('').replace(COLLAPSE_WHITESPACE_REGEX, ' ').trim()
}

/**
 * Resolves the effective persona and language style for `scopeId`, delegating to
 * `WorkspaceConfigManager` when present or `resolvePersonaAndStyleLayers` otherwise.
 */
export function resolveEffectivePersonaAndStyle(
  runtime: ChatRuntimeState,
  scopeId?: string,
): { persona: PersonaConfig; style: LanguageStyleConfig } {
  if (runtime.workspaces) {
    return runtime.workspaces.resolvePersonaAndStyle(scopeId)
  }
  return resolvePersonaAndStyleLayers({
    basePersona: runtime.config.persona,
    baseStyle: runtime.config.style,
    globalPersonaPresetId: runtime.config.persona.preset,
    globalStylePresetId: runtime.config.style.preset,
    filePresets: runtime.filePresets,
  })
}

/**
 * Checks whether the current bot platform and bot account ID are permitted by chat allow/block lists.
 */
export function isBotAllowedByConfig(
  session: Pick<Session, 'platform' | 'selfId' | 'bot'>,
  chatConfig: Pick<Config['chat'], 'allowPlatforms' | 'blockPlatforms' | 'allowBots' | 'blockBots'>,
): boolean {
  const platform = String(session.platform || session.bot?.platform || '').trim().toLowerCase()
  const selfId = String(session.selfId || session.bot?.selfId || '').trim()
  const sid = String(session.bot?.sid || (platform && selfId ? `${platform}:${selfId}` : '')).trim()

  const blockPlatforms = chatConfig.blockPlatforms
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  if (platform && blockPlatforms.includes(platform)) return false

  const allowPlatforms = chatConfig.allowPlatforms
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  if (allowPlatforms.length > 0 && (!platform || !allowPlatforms.includes(platform))) return false

  const blockBots = chatConfig.blockBots.map((entry) => entry.trim()).filter(Boolean)
  if (blockBots.length > 0 && (blockBots.includes(sid) || blockBots.includes(selfId))) return false

  const allowBots = chatConfig.allowBots.map((entry) => entry.trim()).filter(Boolean)
  if (allowBots.length > 0 && !allowBots.includes(sid) && !allowBots.includes(selfId)) return false

  return true
}

/**
 * Resolves the canonical workspace scope ID (`group:...`, `channel:...`, or `direct:...`) for a session.
 */
export function resolveSessionScopeId(
  session: Pick<Session, 'isDirect' | 'guildId' | 'channelId' | 'userId'>,
  runtime?: ChatRuntimeState,
): string {
  const rawScopeId =
    !session.isDirect && session.guildId
      ? `group:${session.guildId}`
      : !session.isDirect && session.channelId
        ? `channel:${session.channelId}`
        : `direct:${session.userId ?? session.channelId ?? 'unknown'}`
  return runtime?.workspaces ? runtime.workspaces.resolveCanonicalScopeId(rawScopeId) : rawScopeId
}

/**
 * Resolves a raw user ID (such as a QQ Official OpenID) to its canonical user ID via workspace aliases.
 */
export function resolveSessionUserId(userId: string, runtime?: ChatRuntimeState): string {
  return runtime?.workspaces ? runtime.workspaces.resolveCanonicalUserId(userId) : userId
}

function getFallbackSpeakerName(session: Session): string {
  return (
    session.event.member?.nick?.trim() ||
    session.event.user?.nick?.trim() ||
    session.event.user?.name?.trim() ||
    session.userId ||
    DEFAULT_SPEAKER_NAME
  )
}

function resolveDisplayGroupName(
  session: Session,
  canonicalGroupId?: string,
): string | undefined {
  if (session.event.guild?.name) return session.event.guild.name
  // Suppress raw 32-character hex QQ Official OpenIDs from display names so prompts stay readable.
  if (canonicalGroupId && !QQ_OPENID_HEX_REGEX.test(canonicalGroupId)) {
    return `群 ${canonicalGroupId}`
  }
  const rawGroupId = session.guildId
  if (rawGroupId && !QQ_OPENID_HEX_REGEX.test(rawGroupId)) {
    return `群 ${rawGroupId}`
  }
  return undefined
}

function buildObservedMessageContent(
  richContent: ExtractedMessageContent,
  quoteAuthor?: string,
): string {
  const observedParts: string[] = []
  if (richContent.quoteText) {
    const authorPrefix = quoteAuthor ? `${quoteAuthor}：` : ''
    observedParts.push(
      `[引用 ${authorPrefix}${richContent.quoteText.slice(0, QUOTE_PREVIEW_MAX_CHARS)}]`,
    )
  }
  if (richContent.text) {
    observedParts.push(richContent.text)
  } else if (richContent.media.length > 0) {
    observedParts.push('[媒体消息]')
  }
  if (richContent.forwardTranscript) {
    observedParts.push(
      `[合并转发摘要(${richContent.forwardMessageCount}条)]\n${richContent.forwardTranscript.slice(0, FORWARD_SUMMARY_MAX_CHARS)}`,
    )
  }
  return neutralizeActionTags(observedParts.join(' ').trim() || '[媒体消息]')
}

function buildCrossBotFingerprint(
  rawText: string,
  media: IncomingMediaRef[],
  forwardTranscript?: string,
): string {
  const normalizedText = rawText
    .replace(COLLAPSE_WHITESPACE_REGEX, ' ')
    .trim()
    .slice(0, FINGERPRINT_TEXT_MAX_CHARS)
  if (normalizedText) return `text:${normalizedText}`

  // When a message has no text (e.g. image-only or merged-forward-only), fingerprint its media/forward
  // so two bots sharing the same canonical workspace do not double-process the same attachment.
  if (forwardTranscript) {
    return `fwd:${forwardTranscript.length}:${forwardTranscript.slice(0, FINGERPRINT_FORWARD_MAX_CHARS)}`
  }
  if (media.length > 0) {
    const mediaKey = media
      .slice(0, 3)
      .map((item) => `${item.kind}:${item.fileId ?? item.url ?? item.label ?? ''}`)
      .join(',')
    return `media:${mediaKey}`
  }
  return ''
}

function collectCachedEntriesForMessages<T extends { messageId?: string; timestamp: number }>(
  cached: T[] | undefined,
  messages: WorkingMessage[],
): T[] {
  if (!cached || cached.length === 0 || messages.length === 0) return []
  const messageIdSet = new Set(messages.map((message) => message.id).filter(Boolean))
  const earliestTimestamp = messages.reduce(
    (minTimestamp, message) => Math.min(minTimestamp, message.timestamp),
    Infinity,
  )
  return cached.filter(
    (entry) =>
      (entry.messageId && messageIdSet.has(entry.messageId)) ||
      entry.timestamp >= earliestTimestamp,
  )
}

/**
 * Coordinates incoming chat messages, working-memory observation, media/forward caching,
 * presence state transitions (Lurking <-> Active), and delegated LLM scan/reply turns.
 */
export class GroupChatHandler {
  readonly presence: GroupPresenceManager

  private readonly lastReplyAt = new Map<string, number>()
  private readonly busyScopes = new Set<string>()
  private readonly scopeLockTokens = new Map<string, symbol>()
  private readonly hasUnreadInActive = new Set<string>()
  private readonly pendingUnreadTurns = new Map<string, PendingUnreadActiveTurn>()
  private readonly pendingActiveBatches = new Map<string, PendingActiveBatch>()
  private readonly recentMediaCache = new Map<string, RecentGroupMedia[]>()
  private readonly recentForwardCache = new Map<string, RecentGroupForward[]>()
  private readonly recentIngressFingerprints = new Map<string, { at: number; botSid: string }>()
  private readonly pipelineDeps: ChatScanPipelineDeps
  private isDisposed = false
  private disposeAbortController = new AbortController()

  constructor(
    private readonly ctx: Context,
    private readonly runtime: ChatRuntimeState,
    private readonly driver: AgyExecutor,
    private readonly lorebook: LorebookEngine,
    private readonly memory: GroupMemoryManager,
    private readonly mediaStager?: MediaStager,
    private readonly stickers?: StickerManager,
    private readonly rng: () => number = Math.random,
    presenceManager?: GroupPresenceManager,
    private readonly affect?: AffectManager,
    private readonly bilibiliCache?: BilibiliVideoCache,
  ) {
    this.presence =
      presenceManager ??
      new GroupPresenceManager(
        runtime.config.presence,
        runtime.workspaces ? (scopeId) => runtime.workspaces!.resolvePresence(scopeId) : undefined,
      )

    this.pipelineDeps = {
      ctx: this.ctx,
      runtime: this.runtime,
      driver: this.driver,
      lorebook: this.lorebook,
      memory: this.memory,
      presence: this.presence,
      mediaStager: this.mediaStager,
      bilibiliCache: this.bilibiliCache,
      stickers: this.stickers,
      affect: this.affect,
      busyScopes: this.busyScopes,
      tryAcquireScopeLock: (scopeId) => this.tryAcquireScopeLock(scopeId),
      isDisposed: () => this.isDisposed,
      getAbortSignal: () => this.disposeAbortController.signal,
      hasUnreadInActive: this.hasUnreadInActive,
      recordPendingUnreadTurn: (scopeId, pending) => this.recordPendingUnreadTurn(scopeId, pending),
      resolveScopeConfig: (scopeId) => this.resolveScopeConfig(scopeId),
      collectMediaForMessages: (scopeId, messages) => this.collectMediaForMessages(scopeId, messages),
      collectForwardForMessages: (scopeId, messages) =>
        this.collectForwardForMessages(scopeId, messages),
      mergeMediaRefs: (primary, secondary) => this.mergeMediaRefs(primary, secondary),
      recordLastReplyAt: (scopeId, nowMs) => this.recordLastReplyAt(scopeId, nowMs),
      cancelPendingActiveBatch: (scopeId) => this.cancelPendingActiveBatch(scopeId),
      drainUnreadActiveScan: (scopeId) => this.drainUnreadActiveScan(scopeId),
    }
  }

  private resolveScopeConfig(scopeId?: string): ResolvedWorkspaceConfig {
    if (this.runtime.workspaces) {
      return this.runtime.workspaces.resolve(scopeId)
    }
    const { persona, style } = resolveEffectivePersonaAndStyle(this.runtime, scopeId)
    return {
      scopeId,
      hasOverride: false,
      overrideKeys: [],
      chat: this.runtime.config.chat,
      bilibili: { ...DEFAULT_BILIBILI_CONFIG, ...(this.runtime.config.bilibili ?? {}) },
      presence: this.runtime.config.presence,
      affect: this.runtime.config.affect,
      memory: this.runtime.config.memory,
      persona,
      style,
    }
  }

  /**
   * Registers the `bot/message` middleware and lifecycle disposal hook on the Cordis context.
   */
  register(): void {
    this.ctx.effect(() => () => {
      this.dispose()
    })

    this.ctx.on('bot/message', async (session, next) => {
      const wasHandled = await this.handleIncomingMessage(session)
      if (!wasHandled) return next()
    })
  }

  /**
   * Synchronously acquires a token-guarded per-scope lock shared across scans and events.
   * Returns a release callback when acquired, or `undefined` if the scope is already busy.
   */
  tryAcquireScopeLock(scopeId: string): (() => void) | undefined {
    if (this.scopeLockTokens.has(scopeId)) return undefined
    const token = Symbol(scopeId)
    this.scopeLockTokens.set(scopeId, token)
    this.busyScopes.add(scopeId)
    return () => {
      if (this.scopeLockTokens.get(scopeId) === token) {
        this.scopeLockTokens.delete(scopeId)
        this.busyScopes.delete(scopeId)
      }
    }
  }

  /**
   * Cancels all pending active batch timers, aborts in-flight scans, and clears transient unread flags.
   */
  dispose(): void {
    this.isDisposed = true
    this.disposeAbortController.abort(new Error('GroupChatHandler disposed'))
    for (const batch of this.pendingActiveBatches.values()) {
      clearTimeout(batch.timer)
    }
    this.pendingActiveBatches.clear()
    this.hasUnreadInActive.clear()
    this.pendingUnreadTurns.clear()
  }

  /**
   * Evicts all per-scope transient caches (media, forward, cooldown, pending batch) for `scopeId`.
   */
  clearScopeCaches(scopeId: string): void {
    this.cancelPendingActiveBatch(scopeId)
    this.hasUnreadInActive.delete(scopeId)
    this.lastReplyAt.delete(scopeId)
    this.recentMediaCache.delete(scopeId)
    this.recentForwardCache.delete(scopeId)
    void this.bilibiliCache?.clearScopeSightings(scopeId).catch(() => {})
  }

  /**
   * Evicts transient caches across every scope (used after full backup replacement).
   */
  clearAllScopeCaches(): void {
    for (const batch of this.pendingActiveBatches.values()) {
      clearTimeout(batch.timer)
    }
    this.pendingActiveBatches.clear()
    this.hasUnreadInActive.clear()
    this.pendingUnreadTurns.clear()
    this.lastReplyAt.clear()
    this.recentMediaCache.clear()
    this.recentForwardCache.clear()
  }

  /**
   * Checks all active groups for idle timeout and transitions expired ones back to lurking.
   */
  checkActiveIdleTimeouts(nowMs = Date.now()): string[] {
    // Capture which active groups had unanswered cold revives before transitioning them.
    const pendingColdReviveScopes = new Set<string>()
    for (const record of this.presence.listRecords()) {
      if (
        record.mode === 'active' &&
        record.consecutiveColdRevives > 0 &&
        record.lastBotReplyAt >= record.lastHumanMessageAt
      ) {
        pendingColdReviveScopes.add(record.scopeId)
      }
    }

    const expiredScopes = this.presence.checkActiveIdleTimeouts(nowMs)
    for (const scopeId of expiredScopes) {
      this.cancelPendingActiveBatch(scopeId)
      this.hasUnreadInActive.delete(scopeId)
      const scopeAffectConfig = this.resolveScopeConfig(scopeId).affect
      if (pendingColdReviveScopes.has(scopeId) && this.affect && scopeAffectConfig.enabled) {
        const record = this.presence.get(scopeId)
        void this.affect
          .recordInteractionEvent({
            scopeId,
            groupName: record?.groupName,
            kind: 'ignored_cold_revive',
            thought: '刚才主动出来开了个话题但好像没人搭理，稍微有点小尴尬',
            nowMs,
          })
          .catch(() => {})
      }
      this.ctx
        .logger('lucky-gemini')
        .info(`Group ${scopeId} idle timeout reached -> transitioned active -> lurking`)
    }
    return expiredScopes
  }

  /**
   * Runs one periodic lurking tick:
   * 1. Transitions any idle active groups back to lurking.
   * 2. Rolls circadian + weekly + boredom + mood/interest scan probability for every lurking group.
   * 3. Executes short-context lurking scans for selected groups.
   */
  async runLurkTick(
    nowMs = Date.now(),
    options: { shouldRespectGroupInterval?: boolean } = {},
  ): Promise<Array<{ scopeId: string; outcome: ScanOutcome }>> {
    this.checkActiveIdleTimeouts(nowMs)

    // Warm up per-group affect frequency multipliers for lurking groups whose chat + presence are enabled.
    const affectMultipliers = new Map<string, number>()
    for (const record of this.presence.listRecords()) {
      if (record.mode !== 'lurking') continue
      const scopeCfg = this.resolveScopeConfig(record.scopeId)
      if (!scopeCfg.chat.enabled || !scopeCfg.presence.enabled) continue
      if (this.affect && scopeCfg.affect.enabled) {
        const view = await this.affect.getEffectiveView(record.scopeId, nowMs)
        affectMultipliers.set(record.scopeId, view.frequencyMultiplier)
      }
    }

    const candidates = this.presence.evaluateLurkTick(
      nowMs,
      this.rng,
      (scopeId) => this.busyScopes.has(scopeId) || !this.resolveScopeConfig(scopeId).chat.enabled,
      (scopeId) => affectMultipliers.get(scopeId) ?? 1.0,
      { shouldRespectGroupInterval: options.shouldRespectGroupInterval },
    )

    const settled = await Promise.allSettled(
      candidates.map(async ({ record }) => {
        if (this.isDisposed) {
          return { scopeId: record.scopeId, outcome: createSkippedScanOutcome(record.mode, 'disposed') }
        }
        const outcome = await executeLurkScanTurn(this.pipelineDeps, record, nowMs)
        return { scopeId: record.scopeId, outcome }
      }),
    )
    const results: Array<{ scopeId: string; outcome: ScanOutcome }> = []
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        results.push(item.value)
      }
    }
    return results
  }

  /**
   * Triggers an out-of-chat memory reminiscence cycle that naturally evolves mood & interest over time.
   */
  async runMemoryReflection(scopeId?: string, nowMs = Date.now()): Promise<MemoryReflectionResult> {
    if (!this.affect) {
      return {
        hasReflected: false,
        memoryIds: [],
        groupMoodDelta: 0,
        groupInterestDelta: 0,
        globalMoodDelta: 0,
        globalInterestDelta: 0,
        modeUsed: 'heuristic',
      }
    }
    const { persona } = resolveEffectivePersonaAndStyle(this.runtime, scopeId)
    return this.affect.runMemoryReflectionCycle({
      memory: this.memory,
      scopeId,
      persona,
      nowMs,
      rng: this.rng,
    })
  }

  /**
   * Manually triggers a lurking short-context scan for a specific group (used by `/lg mode scan` & tests).
   */
  async triggerLurkScanForGroup(scopeId: string, nowMs = Date.now()): Promise<ScanOutcome> {
    const record = this.presence.get(scopeId)
    if (!record) {
      return createSkippedScanOutcome('lurking', 'group_not_observed')
    }
    return executeLurkScanTurn(this.pipelineDeps, record, nowMs)
  }

  private async handleIncomingMessage(session: Session): Promise<boolean> {
    if (!this.shouldAcceptSessionMessage(session)) return false

    const scopeId = resolveSessionScopeId(session, this.runtime)
    const canonicalUserId = resolveSessionUserId(session.userId!, this.runtime)
    const canonicalGroupId = scopeId.startsWith('group:')
      ? scopeId.slice('group:'.length)
      : session.guildId

    if (!session.isDirect && !this.isGroupAllowedForSession(canonicalGroupId, session.guildId)) {
      return false
    }

    const scopeCfg = this.resolveScopeConfig(scopeId)
    if (!scopeCfg.chat.enabled || (session.isDirect && !scopeCfg.chat.replyInPrivate)) {
      return false
    }

    const richContent = await extractRichMessageContent({
      elements: session.elements,
      bot: session.bot,
      selfId: session.selfId,
      channelId: session.channelId ?? session.guildId,
      messageId: session.messageId,
      quote: session.event.message?.quote,
      readForwardMessages: this.runtime.config.chat.readForwardMessages,
      maxForwardDepth: this.runtime.config.chat.maxForwardDepth,
      maxForwardMessages: this.runtime.config.chat.maxForwardMessages,
    })

    if (
      !richContent.text &&
      richContent.media.length === 0 &&
      richContent.cardLinks.length === 0 &&
      !richContent.forwardTranscript &&
      !richContent.quoteText
    ) {
      return false
    }

    const senderIdentity = await resolveSessionIdentity(session, canonicalUserId)
    const speakerName = getPreferredDisplayName(senderIdentity, getFallbackSpeakerName(session))
    const groupName = resolveDisplayGroupName(session, canonicalGroupId)
    const messageTimestamp = session.timestamp || Date.now()

    // Deduplicate identical messages delivered concurrently by two bots mapped to the same canonical scope.
    if (
      this.isCrossBotDuplicate(
        scopeId,
        canonicalUserId,
        richContent,
        session.bot.sid,
        messageTimestamp,
      )
    ) {
      return false
    }

    const quoteElement = session.elements.find((element) => element.type === 'quote')
    const quoteId =
      typeof session.event.message?.quote?.id === 'string'
        ? session.event.message.quote.id
        : quoteElement?.attrs?.id
          ? String(quoteElement.attrs.id)
          : undefined

    const { effectiveMedia, effectiveForwardTranscript } = this.cacheAndRecoverRichContext({
      scopeId,
      messageId: session.messageId,
      speakerName,
      messageTimestamp,
      richContent,
      quoteId,
    })

    const observedContent = buildObservedMessageContent(richContent, richContent.quoteAuthor)
    await this.observeIncomingMessage({
      session,
      scopeId,
      groupName,
      senderIdentity,
      speakerName,
      observedContent,
      messageTimestamp,
      richContent,
      scopeCfg,
    })

    // Background parse & cache any Bilibili video links / QQ mini-program cards for on-demand multimodal recall.
    if (scopeCfg.bilibili.enabled && this.bilibiliCache) {
      const bilibiliLinks = extractBilibiliLinks({
        text: richContent.text,
        quoteText: richContent.quoteText,
        forwardTranscript: richContent.forwardTranscript,
        cardLinks: richContent.cardLinks,
      })
      if (bilibiliLinks.length > 0) {
        this.bilibiliCache.enqueueBackgroundResolve(bilibiliLinks, {
          scopeId,
          messageId: session.messageId,
          sharedBy: speakerName,
          nowMs: messageTimestamp,
        })
      }
    }

    // Branch A: Private / Direct Chat OR Legacy Mode (`presence.enabled === false`)
    if (session.isDirect || !scopeCfg.presence.enabled) {
      return this.handleDirectOrLegacyMessage({
        session,
        scopeId,
        groupName,
        canonicalUserId,
        senderIdentity,
        speakerName,
        richContent,
        quoteId,
        effectiveMedia,
        effectiveForwardTranscript,
        scopeCfg,
      })
    }

    // Branch B: Human-Like Dual-State Group Chat (Lurking <-> Active)
    return this.handleDualStateGroupMessage({
      session,
      scopeId,
      groupName,
      canonicalUserId,
      speakerName,
      richContent,
      quoteId,
      messageTimestamp,
      effectiveMedia,
      effectiveForwardTranscript,
      scopeCfg,
    })
  }

  private shouldAcceptSessionMessage(session: Session): boolean {
    if (!this.runtime.config.chat.enabled || !isBotAllowedByConfig(session, this.runtime.config.chat)) {
      return false
    }
    const rawUserId = session.userId
    if (!rawUserId || rawUserId === session.selfId || session.event.user?.is_bot) {
      return false
    }
    // Ignore messages sent by ANY other bot account on this LLBot instance to prevent cross-bot echo loops.
    if (this.ctx.bots) {
      for (const registeredBot of this.ctx.bots) {
        if (registeredBot.selfId && registeredBot.selfId === rawUserId) return false
      }
    }
    // Let `/lg` commands pass through BEFORE observing into memory so commands never create ghost workspaces.
    if (LG_COMMAND_PREFIX_REGEX.test(session.stripped.content.trim())) {
      return false
    }
    return true
  }

  private isGroupAllowedForSession(canonicalGroupId?: string, rawGroupId?: string): boolean {
    const primaryGroupId = canonicalGroupId ?? rawGroupId
    if (!primaryGroupId) return true
    if (isGroupAllowedByConfig(primaryGroupId, this.runtime.config.chat)) return true
    return Boolean(rawGroupId && isGroupAllowedByConfig(rawGroupId, this.runtime.config.chat))
  }

  private cacheAndRecoverRichContext(params: {
    scopeId: string
    messageId?: string
    speakerName: string
    messageTimestamp: number
    richContent: ExtractedMessageContent
    quoteId?: string
  }): { effectiveMedia: IncomingMediaRef[]; effectiveForwardTranscript?: string } {
    const { scopeId, messageId, speakerName, messageTimestamp, richContent, quoteId } = params

    if (richContent.media.length > 0) {
      const existingMedia = this.recentMediaCache.get(scopeId) ?? []
      const nextMedia = [
        ...existingMedia,
        {
          messageId,
          timestamp: messageTimestamp,
          media: richContent.media.map((mediaRef) => ({
            ...mediaRef,
            source: mediaRef.source ?? `近期群聊·${speakerName}`,
          })),
        },
      ].slice(-MAX_RECENT_MEDIA_PER_SCOPE)
      setBoundedMapEntry(this.recentMediaCache, scopeId, nextMedia, MAX_CACHED_SCOPES)
    }

    if (richContent.forwardTranscript) {
      const existingForwards = this.recentForwardCache.get(scopeId) ?? []
      const nextForwards = [
        ...existingForwards,
        {
          messageId,
          timestamp: messageTimestamp,
          transcript: richContent.forwardTranscript,
        },
      ].slice(-MAX_RECENT_FORWARDS_PER_SCOPE)
      setBoundedMapEntry(this.recentForwardCache, scopeId, nextForwards, MAX_CACHED_SCOPES)
    }

    const effectiveMedia: IncomingMediaRef[] = [...richContent.media]
    let effectiveForwardTranscript = richContent.forwardTranscript
    const recoveryNowMs = Date.now()
    const isReferencingRecentMedia = IMAGE_REF_PATTERN.test(richContent.text)

    if (effectiveMedia.length === 0) {
      const cachedMedia = this.recentMediaCache.get(scopeId) ?? []
      const quotedMedia = quoteId
        ? cachedMedia.find((entry) => entry.messageId === quoteId)
        : undefined
      if (quotedMedia) {
        effectiveMedia.push(...quotedMedia.media)
      } else if (isReferencingRecentMedia) {
        const recentEntry = [...cachedMedia]
          .reverse()
          .find((entry) => recoveryNowMs - entry.timestamp <= MEDIA_RECOVERY_WINDOW_MS)
        if (recentEntry) {
          effectiveMedia.push(...recentEntry.media.slice(0, this.runtime.config.agy.maxMediaPerTurn))
        }
      }
    }

    if (!effectiveForwardTranscript) {
      const cachedForwards = this.recentForwardCache.get(scopeId) ?? []
      const quotedForward = quoteId
        ? cachedForwards.find((entry) => entry.messageId === quoteId)
        : undefined
      if (quotedForward) {
        effectiveForwardTranscript = quotedForward.transcript
      } else if (isReferencingRecentMedia) {
        const recentForward = [...cachedForwards]
          .reverse()
          .find((entry) => recoveryNowMs - entry.timestamp <= MEDIA_RECOVERY_WINDOW_MS)
        if (recentForward) {
          effectiveForwardTranscript = recentForward.transcript
        }
      }
    }

    return { effectiveMedia, effectiveForwardTranscript }
  }

  private async observeIncomingMessage(params: {
    session: Session
    scopeId: string
    groupName?: string
    senderIdentity: UserIdentity
    speakerName: string
    observedContent: string
    messageTimestamp: number
    richContent: ExtractedMessageContent
    scopeCfg: ResolvedWorkspaceConfig
  }): Promise<void> {
    const {
      session,
      scopeId,
      groupName,
      senderIdentity,
      speakerName,
      observedContent,
      messageTimestamp,
      richContent,
      scopeCfg,
    } = params

    // Observe every message into working memory so the bot tracks group context even when lurking.
    await this.memory.observeMessage(
      scopeId,
      {
        id: session.messageId,
        userId: senderIdentity.userId,
        userName: speakerName,
        userNick: senderIdentity.userNick,
        groupNick: senderIdentity.groupNick,
        content: observedContent,
        timestamp: messageTimestamp,
        replyToUser: richContent.quoteAuthor,
        ...(richContent.quoteIdentity ? { replyToIdentity: richContent.quoteIdentity } : {}),
        ...(richContent.forwardIdentities.length > 0
          ? { forwardIdentities: richContent.forwardIdentities }
          : {}),
        ...(richContent.mentionedIdentities.length > 0
          ? { mentionedIdentities: richContent.mentionedIdentities }
          : {}),
      },
      { groupName },
    )

    // Optional auto-collection of incoming group stickers into the local sticker library.
    if (
      this.runtime.config.chat.autoCollectStickers &&
      richContent.hasSticker &&
      this.mediaStager &&
      this.stickers
    ) {
      const incomingSticker = richContent.media.find((mediaRef) => mediaRef.kind === 'sticker')
      if (incomingSticker) {
        void this.collectIncomingSticker(
          session,
          incomingSticker,
          richContent.text,
          this.mediaStager,
          this.stickers,
        ).catch(() => {})
      }
    }

    // Passively sense group atmosphere & update per-group + global mood/interest.
    if (!session.isDirect && this.affect && scopeCfg.affect.enabled) {
      const personaNames = getPersonaNames(scopeCfg.persona)
      const hasPersonaMention =
        Boolean(session.stripped.atSelf) ||
        personaNames.some((name) => matchesPersonaNameMention(observedContent, name))
      try {
        await this.affect.observeGroupMessage({
          scopeId,
          groupName,
          content: observedContent,
          mentionsPersona: hasPersonaMention,
          personaKeywords: personaNames,
          nowMs: messageTimestamp,
        })
      } catch (error) {
        this.ctx.logger('lucky-gemini').warn(`Failed updating affect state for ${scopeId}:`, error)
      }
    }
  }

  private async handleDirectOrLegacyMessage(params: {
    session: Session
    scopeId: string
    groupName?: string
    canonicalUserId: string
    senderIdentity: UserIdentity
    speakerName: string
    richContent: ExtractedMessageContent
    quoteId?: string
    effectiveMedia: IncomingMediaRef[]
    effectiveForwardTranscript?: string
    scopeCfg: ResolvedWorkspaceConfig
  }): Promise<boolean> {
    const {
      session,
      scopeId,
      groupName,
      canonicalUserId,
      senderIdentity,
      speakerName,
      richContent,
      quoteId,
      effectiveMedia,
      effectiveForwardTranscript,
      scopeCfg,
    } = params

    const trigger = this.evaluateLegacyReplyTrigger(
      session,
      richContent.text,
      scopeCfg.persona,
      richContent.forwardMessageCount > 0,
      scopeCfg.chat,
    )
    if (!trigger.shouldReply) return false

    const nowMs = Date.now()
    const lastRepliedAt = this.lastReplyAt.get(scopeId) ?? 0
    const isCooldownBlocked =
      !session.isDirect && !trigger.isExplicit && nowMs - lastRepliedAt < scopeCfg.chat.cooldownMs
    if (isCooldownBlocked) return false

    const releaseLock = this.tryAcquireScopeLock(scopeId)
    if (!releaseLock) return false

    try {
      await executeDirectReplyTurn(this.pipelineDeps, {
        session,
        scopeId,
        groupName,
        userId: canonicalUserId,
        identity: senderIdentity,
        speakerName,
        cleanInput: trigger.cleanInput || richContent.text || '[发送了媒体/表情包]',
        replyToUser: richContent.quoteAuthor,
        replyToIdentity: richContent.quoteIdentity,
        quoteId,
        quoteText: richContent.quoteText,
        persona: scopeCfg.persona,
        style: scopeCfg.style,
        media: effectiveMedia,
        forwardTranscript: effectiveForwardTranscript,
        forwardIdentities: richContent.forwardIdentities,
        mentionedIdentities: richContent.mentionedIdentities,
      })
      this.recordLastReplyAt(scopeId, Date.now())
    } catch (error) {
      this.ctx.logger('lucky-gemini').error('Failed to generate reply:', error)
      if (trigger.isExplicit) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        await session.reply(
          h.text(`（agy-cli 暂时开小差了：${errorMessage.slice(0, ERROR_PREVIEW_MAX_CHARS)}）`),
        )
      }
    } finally {
      releaseLock()
    }
    return true
  }

  private async handleDualStateGroupMessage(params: {
    session: Session
    scopeId: string
    groupName?: string
    canonicalUserId: string
    speakerName: string
    richContent: ExtractedMessageContent
    quoteId?: string
    messageTimestamp: number
    effectiveMedia: IncomingMediaRef[]
    effectiveForwardTranscript?: string
    scopeCfg: ResolvedWorkspaceConfig
  }): Promise<boolean> {
    const {
      session,
      scopeId,
      groupName,
      canonicalUserId,
      speakerName,
      richContent,
      quoteId,
      messageTimestamp,
      effectiveMedia,
      effectiveForwardTranscript,
      scopeCfg,
    } = params

    const channelId = session.channelId ?? session.guildId ?? ''
    if (!channelId) return false

    const nowMs = Date.now()
    // Expire an idle active session BEFORE observing this brand-new message.
    if (this.presence.expireIfIdle(scopeId, nowMs)) {
      this.cancelPendingActiveBatch(scopeId)
    }

    const record = this.presence.observeGroupMessage({
      scopeId,
      groupId: session.guildId,
      channelId,
      groupName,
      selfId: session.selfId,
      bot: session.bot,
      timestamp: messageTimestamp,
    })

    const explicitMatch = await this.detectExplicitWakeup({
      session,
      scopeId,
      rawText: richContent.text,
      speakerName,
      persona: scopeCfg.persona,
      chatCfg: scopeCfg.chat,
      quoteId,
      quoteAuthor: richContent.quoteAuthor,
    })

    if (record.mode === 'lurking') {
      if (!explicitMatch.isMatched) return false
      // Explicitly @-mentioned / called / quoted -> enter active immediately and run full-context scan.
      this.presence.enterActive(scopeId, explicitMatch.reason ?? 'mention', nowMs)
      await executeActiveScanTurn(this.pipelineDeps, record, {
        nowMs,
        explicitTriggerNote: explicitMatch.note,
        triggerMessageId: session.messageId,
        triggerUserId: canonicalUserId,
        quoteId,
        extraMedia: effectiveMedia,
        extraForwardTranscript: effectiveForwardTranscript,
        notifyErrorOnExplicit: true,
      })
      return true
    }

    // Already in `active` mode.
    if (explicitMatch.isMatched) {
      this.cancelPendingActiveBatch(scopeId)
      await executeActiveScanTurn(this.pipelineDeps, record, {
        nowMs,
        explicitTriggerNote: explicitMatch.note,
        triggerMessageId: session.messageId,
        triggerUserId: canonicalUserId,
        quoteId,
        extraMedia: effectiveMedia,
        extraForwardTranscript: effectiveForwardTranscript,
        notifyErrorOnExplicit: true,
      })
      return true
    }

    const debounceMs = Math.max(0, scopeCfg.presence.activeDebounceMs)
    if (debounceMs === 0) {
      await executeActiveScanTurn(this.pipelineDeps, record, {
        nowMs,
        triggerMessageId: session.messageId,
        triggerUserId: canonicalUserId,
        quoteId,
        extraMedia: effectiveMedia,
        extraForwardTranscript: effectiveForwardTranscript,
      })
      return true
    }

    if (this.busyScopes.has(scopeId)) {
      this.hasUnreadInActive.add(scopeId)
      return true
    }

    this.scheduleActiveBatchScan(record, {
      messageId: session.messageId,
      userId: canonicalUserId,
    })
    return true
  }

  private recordLastReplyAt(scopeId: string, nowMs: number): void {
    setBoundedMapEntry(this.lastReplyAt, scopeId, nowMs, MAX_CACHED_SCOPES)
  }

  private cancelPendingActiveBatch(scopeId: string): void {
    const batch = this.pendingActiveBatches.get(scopeId)
    if (batch) {
      clearTimeout(batch.timer)
      this.pendingActiveBatches.delete(scopeId)
    }
  }

  private recordPendingUnreadTurn(scopeId: string, incoming: PendingUnreadActiveTurn): void {
    const existing = this.pendingUnreadTurns.get(scopeId)
    if (!existing) {
      this.pendingUnreadTurns.set(scopeId, { ...incoming })
      return
    }
    this.pendingUnreadTurns.set(scopeId, {
      hasExplicitWakeup: existing.hasExplicitWakeup || incoming.hasExplicitWakeup,
      explicitTriggerNote: incoming.explicitTriggerNote ?? existing.explicitTriggerNote,
      triggerMessageId: incoming.triggerMessageId ?? existing.triggerMessageId,
      triggerUserId: incoming.triggerUserId ?? existing.triggerUserId,
      quoteId: incoming.quoteId ?? existing.quoteId,
      extraMedia: this.mergeMediaRefs(existing.extraMedia ?? [], incoming.extraMedia ?? []),
      extraForwardTranscript: incoming.extraForwardTranscript ?? existing.extraForwardTranscript,
      notifyErrorOnExplicit: Boolean(existing.notifyErrorOnExplicit || incoming.notifyErrorOnExplicit),
    })
  }

  /**
   * Schedules or immediately executes a follow-up active scan whenever unread messages
   * (especially explicit `@` wakeups) arrived while another scan held the per-scope lock.
   */
  private drainUnreadActiveScan(scopeId: string): void {
    const hadFlag = this.hasUnreadInActive.delete(scopeId)
    const pending = this.pendingUnreadTurns.get(scopeId)
    this.pendingUnreadTurns.delete(scopeId)
    if (!hadFlag && !pending) return

    let latestRecord = this.presence.get(scopeId)
    if (!latestRecord) return

    if (pending?.hasExplicitWakeup) {
      if (latestRecord.mode !== 'active') {
        latestRecord =
          this.presence.enterActive(scopeId, 'queued_explicit_wakeup', Date.now()) ?? latestRecord
      }
      this.cancelPendingActiveBatch(scopeId)
      void executeActiveScanTurn(this.pipelineDeps, latestRecord, {
        nowMs: Date.now(),
        explicitTriggerNote: pending.explicitTriggerNote,
        triggerMessageId: pending.triggerMessageId,
        triggerUserId: pending.triggerUserId,
        quoteId: pending.quoteId,
        extraMedia: pending.extraMedia,
        extraForwardTranscript: pending.extraForwardTranscript,
        notifyErrorOnExplicit: pending.notifyErrorOnExplicit,
      }).catch((err) => {
        this.ctx.logger('lucky-gemini').error('Failed during drained explicit active scan:', err)
      })
      return
    }

    if (latestRecord.mode === 'active') {
      this.scheduleActiveBatchScan(latestRecord, {
        messageId: pending?.triggerMessageId,
        userId: pending?.triggerUserId,
      })
    }
  }

  private scheduleActiveBatchScan(
    record: GroupPresenceRecord,
    hint: { messageId?: string; userId?: string } = {},
  ): void {
    const nowMs = Date.now()
    const presenceConfig = this.resolveScopeConfig(record.scopeId).presence
    const debounceMs = Math.max(MIN_ACTIVE_DEBOUNCE_MS, presenceConfig.activeDebounceMs)
    const maxBatchWaitMs = Math.max(debounceMs, presenceConfig.activeMaxBatchWaitMs)

    const existing = this.pendingActiveBatches.get(record.scopeId)
    const firstQueuedAt = existing?.firstQueuedAt ?? nowMs
    if (existing) {
      clearTimeout(existing.timer)
    }

    const remainingCapMs = Math.max(0, maxBatchWaitMs - (nowMs - firstQueuedAt))
    const waitMs = Math.min(debounceMs, remainingCapMs)

    const timer = setTimeout(() => {
      const pending = this.pendingActiveBatches.get(record.scopeId)
      this.pendingActiveBatches.delete(record.scopeId)
      const latestRecord = this.presence.get(record.scopeId)
      if (!latestRecord || latestRecord.mode !== 'active') return
      void executeActiveScanTurn(this.pipelineDeps, latestRecord, {
        nowMs: Date.now(),
        triggerMessageId: pending?.latestMessageId,
        triggerUserId: pending?.latestUserId,
      }).catch((err) => {
        this.ctx.logger('lucky-gemini').error('Failed during active batch scan:', err)
      })
    }, waitMs)

    this.pendingActiveBatches.set(record.scopeId, {
      timer,
      firstQueuedAt,
      latestMessageId: hint.messageId ?? existing?.latestMessageId,
      latestUserId: hint.userId ?? existing?.latestUserId,
    })
  }

  private async detectExplicitWakeup(params: {
    session: Session
    scopeId: string
    rawText: string
    speakerName: string
    persona: PersonaConfig
    chatCfg: Config['chat']
    quoteId?: string
    quoteAuthor?: string
  }): Promise<ExplicitTriggerMatch> {
    const { chatCfg, persona, rawText } = params

    if (chatCfg.replyOnMention && params.session.stripped.atSelf) {
      const cleaned =
        extractReadableText(h.parse(params.session.stripped.content), params.session.selfId) ||
        rawText
      return {
        isMatched: true,
        reason: 'mention',
        cleanInput: cleaned,
        note: `${params.speakerName} 刚刚直接 @了你`,
      }
    }

    if (chatCfg.replyOnQuoteSelf) {
      const quoteUserId = String(params.session.event.message?.quote?.user?.id ?? '').trim()
      let isQuotingBot = Boolean(quoteUserId && quoteUserId === params.session.selfId)
      if (!isQuotingBot && params.quoteId) {
        const recentMessages = await this.memory.getRecentWorkingMessages(params.scopeId)
        isQuotingBot = Boolean(recentMessages.find((message) => message.id === params.quoteId)?.isBot)
      }
      if (!isQuotingBot && params.quoteAuthor) {
        const lowerNames = getPersonaNames(persona).map((name) => name.toLowerCase())
        isQuotingBot = lowerNames.includes(params.quoteAuthor.trim().toLowerCase())
      }
      if (isQuotingBot) {
        return {
          isMatched: true,
          reason: 'quote_self',
          cleanInput: rawText,
          note: `${params.speakerName} 刚刚引用回复了你的消息`,
        }
      }
    }

    for (const prefix of chatCfg.triggerPrefixes) {
      if (prefix && rawText.startsWith(prefix)) {
        return {
          isMatched: true,
          reason: 'prefix',
          cleanInput: rawText.slice(prefix.length).trim() || rawText,
          note: `${params.speakerName} 使用触发前缀向你发言`,
        }
      }
    }

    if (chatCfg.replyOnNameMention) {
      for (const name of getPersonaNames(persona)) {
        if (matchesPersonaNameMention(rawText, name)) {
          return {
            isMatched: true,
            reason: 'name_mention',
            cleanInput: rawText,
            note: `${params.speakerName} 在消息中提到了你的名字「${name}」`,
          }
        }
      }
    }

    return { isMatched: false, cleanInput: rawText }
  }

  private evaluateLegacyReplyTrigger(
    session: Session,
    rawText: string,
    persona: PersonaConfig,
    hasForward: boolean,
    chatCfg: Config['chat'],
  ): { shouldReply: boolean; isExplicit: boolean; cleanInput: string } {
    if (session.isDirect) {
      return { shouldReply: chatCfg.replyInPrivate, isExplicit: true, cleanInput: rawText }
    }

    if (chatCfg.replyOnMention && session.stripped.atSelf) {
      const cleaned = extractReadableText(h.parse(session.stripped.content), session.selfId) || rawText
      return { shouldReply: true, isExplicit: true, cleanInput: cleaned }
    }

    for (const prefix of chatCfg.triggerPrefixes) {
      if (prefix && rawText.startsWith(prefix)) {
        return {
          shouldReply: true,
          isExplicit: true,
          cleanInput: rawText.slice(prefix.length).trim() || rawText,
        }
      }
    }

    const lowerText = rawText.toLowerCase()
    if (chatCfg.replyOnNameMention) {
      for (const name of getPersonaNames(persona)) {
        if (matchesPersonaNameMention(rawText, name)) {
          return { shouldReply: true, isExplicit: true, cleanInput: rawText }
        }
      }
    }

    for (const keyword of chatCfg.triggerKeywords) {
      if (keyword && lowerText.includes(keyword.toLowerCase())) {
        return { shouldReply: true, isExplicit: false, cleanInput: rawText }
      }
    }

    if (
      chatCfg.passiveReplyProbability > 0 &&
      (rawText.length >= MIN_PASSIVE_REPLY_CHARS || hasForward) &&
      this.rng() < chatCfg.passiveReplyProbability
    ) {
      return { shouldReply: true, isExplicit: false, cleanInput: rawText }
    }

    return { shouldReply: false, isExplicit: false, cleanInput: rawText }
  }

  private collectMediaForMessages(scopeId: string, messages: WorkingMessage[]): IncomingMediaRef[] {
    const matchedEntries = collectCachedEntriesForMessages(this.recentMediaCache.get(scopeId), messages)
    const collected: IncomingMediaRef[] = []
    for (const entry of matchedEntries) {
      collected.push(...entry.media)
    }
    return collected.slice(-this.runtime.config.agy.maxMediaPerTurn)
  }

  private collectForwardForMessages(scopeId: string, messages: WorkingMessage[]): string | undefined {
    const matchedEntries = collectCachedEntriesForMessages(
      this.recentForwardCache.get(scopeId),
      messages,
    )
    if (matchedEntries.length === 0) return undefined
    return matchedEntries
      .slice(-MAX_COLLECTED_FORWARDS_PER_SCAN)
      .map((entry) => entry.transcript)
      .join('\n\n')
  }

  private mergeMediaRefs(
    primary: IncomingMediaRef[],
    secondary: IncomingMediaRef[],
  ): IncomingMediaRef[] {
    const merged: IncomingMediaRef[] = []
    const seenKeys = new Set<string>()
    for (const mediaRef of [...primary, ...secondary]) {
      const key = `${mediaRef.kind}|${mediaRef.url ?? ''}|${mediaRef.fileId ?? ''}|${mediaRef.label ?? ''}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      merged.push(mediaRef)
    }
    return merged.slice(0, this.runtime.config.agy.maxMediaPerTurn)
  }

  private async collectIncomingSticker(
    session: Session,
    mediaRef: IncomingMediaRef,
    contextText: string,
    mediaStager: MediaStager,
    stickers: StickerManager,
  ): Promise<void> {
    const stagedMedia = await mediaStager.stage([mediaRef], {
      maxFiles: 1,
      maxBytesPerFile: STICKER_MAX_COLLECT_BYTES,
      resolveFileId: buildMediaResolveFileId(session.bot),
    })
    try {
      const firstFile = stagedMedia.files[0]
      if (!firstFile) return
      const bytes = new Uint8Array(await readFile(firstFile.localPath))
      const label =
        mediaRef.label && mediaRef.label !== '表情包'
          ? mediaRef.label.replace(BRACKET_WRAPPER_REGEX, '')
          : ''
      const tags = [
        label,
        contextText.replace(INLINE_BRACKET_TAG_REGEX, '').trim().slice(0, STICKER_CONTEXT_TAG_MAX_CHARS),
      ].filter(Boolean)
      await stickers.addFromBytes({
        bytes,
        name: label || '群友表情包',
        tags: tags.length > 0 ? tags : ['群聊收录'],
        emotion: '通用',
        description: label ? `从群聊收录：${label}` : '从群聊自动收录的表情包',
        mime: firstFile.mime,
        source: 'collected',
        maxStickers: this.runtime.config.chat.maxCollectedStickers,
      })
    } finally {
      await stagedMedia.cleanup()
    }
  }

  private isCrossBotDuplicate(
    scopeId: string,
    userId: string,
    richContent: ExtractedMessageContent,
    botSid: string,
    nowMs: number,
  ): boolean {
    const fingerprint = buildCrossBotFingerprint(
      richContent.text,
      richContent.media,
      richContent.forwardTranscript,
    )
    if (!fingerprint) return false

    const key = `${scopeId}|${userId}|${fingerprint}`
    if (this.recentIngressFingerprints.size > CROSS_BOT_DEDUPE_PRUNE_THRESHOLD) {
      for (const [entryKey, entry] of this.recentIngressFingerprints) {
        if (nowMs - entry.at > CROSS_BOT_DEDUPE_TTL_MS) {
          this.recentIngressFingerprints.delete(entryKey)
        }
      }
    }

    const previous = this.recentIngressFingerprints.get(key)
    if (previous && previous.botSid !== botSid && Math.abs(nowMs - previous.at) <= CROSS_BOT_DEDUPE_TTL_MS) {
      return true
    }
    this.recentIngressFingerprints.set(key, { at: nowMs, botSid })
    if (this.recentIngressFingerprints.size > MAX_CROSS_BOT_FINGERPRINTS) {
      const oldestKey = this.recentIngressFingerprints.keys().next().value
      if (oldestKey !== undefined) {
        this.recentIngressFingerprints.delete(oldestKey)
      }
    }
    return false
  }
}
