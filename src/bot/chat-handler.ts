import { readFile } from 'node:fs/promises'
import { h, type Bot, type Context, type Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../agy/types.js'
import type { Config } from '../config.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import {
  DEFAULT_BILIBILI_CONFIG,
  extractBilibiliLinks,
  type BilibiliVideoCache,
} from '../media/bilibili.js'
import type { IncomingMediaRef, MediaStager } from '../media/staging.js'
import { computeAffinitySocialWeights } from '../memory/affinity.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import type { UserIdentity, WorkingMessage } from '../memory/types.js'
import type { PersonaConfig } from '../persona/types.js'
import { dedupeByKey, setBoundedMapEntry } from '../utils/collections.js'
import { neutralizeActionTags } from '../utils/fs.js'
import { BYTES_PER_MB, MS_PER_MINUTE } from '../utils/math.js'
import { escapeRegExp, formatErrorMessage } from '../utils/text.js'
import type { ResolvedWorkspaceConfig } from '../workspace/config.js'
import {
  analyzeMessageAtmosphere,
  type AffectManager,
  type MemoryReflectionResult,
} from './affect.js'
import { observeBotSelfMessage } from './chat-delivery.js'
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
import {
  createSyntheticNTForwardSession,
  encodeNTQQMessageId,
  enrichSatoriAudioElements,
  extractNTMultiForwardNodes,
  extractNTPttMetadata,
  hasSatoriDecodableElements,
  resolveNTQQChannelRouting,
  type NTMessageCreatedPayload,
  type NTPttMetadata,
  type NTRawMessage,
} from './nt-forward.js'
import {
  formatOutboundElementsForMemory,
  OwnOutboundTracker,
  resolveOutboundChannelScope,
  type ChannelScopeInfo,
} from './outbound-observer.js'
import { isNTQQPlatform } from './platform.js'
import { GroupPresenceManager, type GroupPresenceRecord } from './presence.js'
import {
  extractCanonicalGroupId,
  isBotAllowedByConfig,
  isGroupAllowedForScope,
  resolveEffectivePersonaAndStyle,
  resolveSessionScopeId,
  resolveSessionUserId,
  type ChatRuntimeState,
} from './session-scope.js'
import type { StickerManager } from './stickers.js'

export type { ChatRuntimeState, ScanOutcome }
export {
  isBotAllowedByConfig,
  resolveEffectivePersonaAndStyle,
  resolveSessionScopeId,
  resolveSessionUserId,
}

const DEFAULT_SPEAKER_NAME = '群友'
const QQ_OPENID_HEX_REGEX = /^[0-9A-F]{32}$/i
const LG_COMMAND_PREFIX_REGEX = /^[!/／]?\s*lg(?:[\s.]|$)/i
const ASCII_WORD_NAME_REGEX = /^[a-z0-9_-]+$/i
const IMAGE_REF_REGEX =
  /这张图|那张图|上图|配图|原图|看图|发图|动图|gif|截图|照片|表情包|画的|转发的|聊天记录|看看这|看看那|怎么看这|什么意思|评价一下/i
const AUDIO_REF_REGEX =
  /语音|音频|录音|听一下|听听|听一听|听得见|听得到|听不清|听到吗|听到的吗|听了没|听了吗|听懂|听明白|听出来|说的啥|说什么|说了啥|说了什么|唱的啥|唱了啥|声儿|声音|那条语音|这条语音|这段语音|上条语音|刚发的语音/i
const FORWARD_REF_REGEX =
  /转发|聊天记录|记录|总结|概括|发了什|发了啥|刚才发|上面发|那条|这段|看得见|看得到|看到吗|看到的吗|读得到|读到吗|怎么看这|什么意思|评价一下/i
const COLLAPSE_WHITESPACE_REGEX = /\s+/g
const BRACKET_WRAPPER_REGEX = /^\[|\]$/g
const INLINE_BRACKET_TAG_REGEX = /\[[^\]]+\]/g

const MEDIA_RECOVERY_WINDOW_MS = 5 * MS_PER_MINUTE
const MAX_RECENT_MEDIA_PER_SCOPE = 12
const MAX_RECENT_FORWARDS_PER_SCOPE = 6
const MAX_COLLECTED_FORWARDS_PER_SCAN = 2
const MAX_CACHED_SCOPES = 200
const QUOTE_PREVIEW_MAX_CHARS = 80
const FORWARD_SUMMARY_MAX_CHARS = 800
const MIN_PASSIVE_REPLY_CHARS = 4
const MIN_ACTIVE_DEBOUNCE_MS = 50
const CROSS_BOT_DEDUPE_TTL_MS = 8_000
const CROSS_BOT_DEDUPE_PRUNE_THRESHOLD = 120
const MAX_CROSS_BOT_FINGERPRINTS = 512
const FINGERPRINT_TEXT_MAX_CHARS = 120
const FINGERPRINT_FORWARD_MAX_CHARS = 60
const FINGERPRINT_MEDIA_SLICE = 3
const STICKER_MAX_COLLECT_BYTES = 4 * BYTES_PER_MB
const STICKER_CONTEXT_TAG_MAX_CHARS = 10
const ERROR_PREVIEW_MAX_CHARS = 140
const PENDING_SESSION_SYNC_TIMEOUT_MS = 1_000
const PENDING_NT_FORWARD_SYNC_TIMEOUT_MS = 3_000
const PENDING_NT_FORWARD_TTL_MS = 30_000
const OBSERVED_MESSAGE_ID_TTL_MS = 60_000
const MAX_TRACKED_NT_FORWARD_IDS = 256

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

interface PreparedIncomingSession {
  scopeId: string
  canonicalUserId: string
  canonicalGroupId?: string
  groupName?: string
  senderIdentity: UserIdentity
  speakerName: string
  observedContent: string
  messageTimestamp: number
  richContent: ExtractedMessageContent
  quoteId?: string
  scopeCfg: ResolvedWorkspaceConfig
}

async function awaitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

function matchesPersonaNameMention(rawText: string, personaName: string): boolean {
  const name = personaName.trim()
  if (!name) return false
  const lowerText = rawText.toLowerCase()
  const lowerName = name.toLowerCase()

  if (ASCII_WORD_NAME_REGEX.test(name)) {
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

  // Prefer transcript fingerprinting for standalone merged forwards whose text is a generic placeholder.
  if (forwardTranscript && (!normalizedText || normalizedText === '[合并转发聊天记录]')) {
    return `fwd:${forwardTranscript.length}:${forwardTranscript.slice(0, FINGERPRINT_FORWARD_MAX_CHARS)}`
  }
  if (normalizedText) return `text:${normalizedText}`

  // When a message has no text (e.g. image-only or merged-forward-only), fingerprint its media/forward
  // so two bots sharing the same canonical workspace do not double-process the same attachment.
  if (forwardTranscript) {
    return `fwd:${forwardTranscript.length}:${forwardTranscript.slice(0, FINGERPRINT_FORWARD_MAX_CHARS)}`
  }
  if (media.length > 0) {
    const mediaKey = media
      .slice(0, FINGERPRINT_MEDIA_SLICE)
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
  private readonly pendingUnreadTurns = new Map<string, PendingUnreadActiveTurn>()
  private readonly pendingActiveBatches = new Map<string, PendingActiveBatch>()
  private readonly recentMediaCache = new Map<string, RecentGroupMedia[]>()
  private readonly recentForwardCache = new Map<string, RecentGroupForward[]>()
  private readonly recentIngressFingerprints = new Map<string, { at: number; botSid: string }>()
  private readonly channelScopeCache = new Map<string, ChannelScopeInfo>()
  private readonly observedSessionPromises = new WeakMap<
    Session,
    Promise<PreparedIncomingSession | undefined>
  >()
  private readonly syntheticNTForwardSessions = new WeakSet<Session>()
  private readonly pendingSessionByChannel = new Map<string, Set<Promise<unknown>>>()
  private readonly pendingNtForwardTasksByChannel = new Map<string, Set<Promise<unknown>>>()
  private readonly pendingNtForwardsByMsgId = new Map<string, { elements: h[]; at: number }>()
  private readonly pendingNtPttByMsgId = new Map<string, { items: NTPttMetadata[]; at: number }>()
  private readonly ntHandledMessageIds = new Map<string, number>()
  private readonly satoriObservedMessageIds = new Map<string, number>()
  private readonly ownOutbound: OwnOutboundTracker
  private readonly pipelineDeps: ChatScanPipelineDeps
  private isDisposed = false
  private readonly disposeAbortController = new AbortController()

  constructor(
    private readonly ctx: Context,
    private readonly runtime: ChatRuntimeState,
    private readonly driver: AgyExecutor,
    private readonly lorebook: LorebookEngine,
    private readonly memory: GroupMemoryManager,
    private readonly mediaStager?: MediaStager,
    private readonly stickers?: StickerManager,
    private readonly nextRandom: () => number = Math.random,
    presenceManager?: GroupPresenceManager,
    private readonly affect?: AffectManager,
    private readonly bilibiliCache?: BilibiliVideoCache,
  ) {
    this.ownOutbound = runtime.ownOutbound ?? new OwnOutboundTracker()
    runtime.ownOutbound = this.ownOutbound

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
      tryAcquireScopeLock: (scopeId) => this.tryAcquireScopeLock(scopeId),
      isDisposed: () => this.isDisposed,
      getAbortSignal: () => this.disposeAbortController.signal,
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
   * Registers the `bot/session` passive observer, `bot/message` middleware,
   * `bot/before-send` cross-plugin outbound observer, and lifecycle disposal hook.
   */
  register(): void {
    this.ctx.effect(() => () => {
      this.dispose()
    })

    // Passive tap before middleware routing so commands consumed by upstream plugins
    // (e.g., LuckySealDice `.rd6` or LuckyMusicVoice `/music`) still enter working memory
    // without triggering LuckyGemini reply pipelines.
    this.ctx.on('bot/session', async (session) => {
      if (this.isDisposed || session.type !== 'message-created') return
      try {
        await this.ensureSessionObserved(session)
      } catch (error) {
        this.ctx.logger('lucky-gemini').warn('Failed passive session observation:', error)
      }
    })

    this.ctx.on('bot/message', async (session, next) => {
      const wasHandled = await this.handleIncomingMessage(session)
      if (!wasHandled) return next()
    })

    // LLBot 9.x `@luckylillia-dev/plugin-nt-protocol`'s universal `decodeElement()` omits
    // `multiForwardMsgElement`, causing standalone merged forwards to return `elements=[]` and
    // get dropped before `ctx.bots.dispatch()`. Subscribe directly to `nt/message-created`
    // (same Cordis bus as `nt/group-nudge`) so standalone and mixed merged forwards are never lost.
    const ntEventBus = this.ctx as unknown as {
      on(
        event: 'nt/message-created',
        listener: (data: NTMessageCreatedPayload) => void | Promise<void>,
      ): () => void
    }
    ntEventBus.on('nt/message-created', async (data) => {
      if (this.isDisposed || !data?.message) return
      try {
        await this.handleNTMessageCreated(data.message)
      } catch (error) {
        this.ctx.logger('lucky-gemini').warn('Failed handling nt/message-created forward bridge:', error)
      }
    })

    // Cross-plugin outbound observer: captures replies sent by other plugins under the same
    // bot account (e.g., LuckySealDice roll results) into working memory while skipping
    // LuckyGemini's own replies and `/lg` command outputs.
    this.ctx.on('bot/before-send', async (bot, channelId, content, next) => {
      const isOwnSend = this.ownOutbound.isOwn(content)
      const outgoing = await next()
      if (!this.isDisposed && !isOwnSend && Array.isArray(outgoing) && outgoing.length > 0) {
        await this.observeExternalBotSend(bot, channelId, outgoing).catch((error) => {
          this.ctx.logger('lucky-gemini').warn('Failed observing external bot send:', error)
        })
      }
      return outgoing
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
   * Cancels all pending active batch timers, aborts in-flight scans, and clears transient unread queues.
   */
  dispose(): void {
    this.isDisposed = true
    this.disposeAbortController.abort(new Error('GroupChatHandler disposed'))
    for (const batch of this.pendingActiveBatches.values()) {
      clearTimeout(batch.timer)
    }
    this.pendingActiveBatches.clear()
    this.pendingUnreadTurns.clear()
    this.pendingSessionByChannel.clear()
    this.pendingNtForwardTasksByChannel.clear()
    this.pendingNtForwardsByMsgId.clear()
    this.pendingNtPttByMsgId.clear()
    this.ntHandledMessageIds.clear()
    this.satoriObservedMessageIds.clear()
  }

  /**
   * Evicts all per-scope transient caches (media, forward, cooldown, pending batch/unread,
   * cross-bot fingerprints, channel scope mappings, and Bilibili sightings) for `scopeId`.
   */
  clearScopeCaches(scopeId: string): void {
    this.cancelPendingActiveBatch(scopeId)
    this.pendingUnreadTurns.delete(scopeId)
    this.lastReplyAt.delete(scopeId)
    this.recentMediaCache.delete(scopeId)
    this.recentForwardCache.delete(scopeId)
    const fingerprintPrefix = `${scopeId}|`
    for (const key of this.recentIngressFingerprints.keys()) {
      if (key.startsWith(fingerprintPrefix)) {
        this.recentIngressFingerprints.delete(key)
      }
    }
    for (const [channelKey, info] of this.channelScopeCache.entries()) {
      if (info.scopeId === scopeId) {
        this.channelScopeCache.delete(channelKey)
      }
    }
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
    this.pendingUnreadTurns.clear()
    this.lastReplyAt.clear()
    this.recentMediaCache.clear()
    this.recentForwardCache.clear()
    this.recentIngressFingerprints.clear()
    this.channelScopeCache.clear()
    this.pendingNtForwardsByMsgId.clear()
    this.pendingNtPttByMsgId.clear()
    this.ntHandledMessageIds.clear()
    this.satoriObservedMessageIds.clear()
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
      this.pendingUnreadTurns.delete(scopeId)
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

    const affectMultipliers = new Map<string, number>()
    for (const record of this.presence.listRecords()) {
      if (record.mode !== 'lurking') continue
      const scopeCfg = this.resolveScopeConfig(record.scopeId)
      if (!scopeCfg.chat.enabled || !scopeCfg.presence.enabled) continue
      if (this.affect && scopeCfg.affect.enabled) {
        const view = await this.affect.getEffectiveView(record.scopeId, nowMs)
        let effectiveMultiplier = view.frequencyMultiplier
        if (scopeCfg.affect.affinityEnabled !== false && (scopeCfg.affect.affinityMoodCoupling ?? 0.65) > 0) {
          const recentMessages = await this.memory.getRecentWorkingMessages(record.scopeId, 4)
          const recentHuman = [...recentMessages].reverse().find(
            (msg) => !msg.isBot && nowMs - msg.timestamp <= scopeCfg.presence.lurkShortContextWindowMinutes * MS_PER_MINUTE,
          )
          if (recentHuman?.userId) {
            const speakerAffinity = await this.memory.getEffectiveMemberAffinity(
              record.scopeId,
              recentHuman.userId,
              nowMs,
            )
            const weights = computeAffinitySocialWeights(
              speakerAffinity,
              scopeCfg.affect.affinityMoodCoupling ?? 0.65,
            )
            effectiveMultiplier *= weights.lurkEagernessMultiplier
          }
        }
        affectMultipliers.set(record.scopeId, effectiveMultiplier)
      }
    }

    const candidates = this.presence.evaluateLurkTick(
      nowMs,
      this.nextRandom,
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
      rng: this.nextRandom,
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

  private buildChannelKey(botSid: string, channelId: string): string {
    return `${botSid}|${channelId}`
  }

  private rememberChannelScope(
    botSid: string,
    channelId: string | undefined,
    info: ChannelScopeInfo,
  ): void {
    if (!channelId) return
    setBoundedMapEntry(
      this.channelScopeCache,
      this.buildChannelKey(botSid, channelId),
      info,
      MAX_CACHED_SCOPES,
    )
  }

  /**
   * Idempotently extracts, validates, and records an incoming `Session` into `workingBuffer`.
   * Shared via `WeakMap<Session, Promise>` between `bot/session` (passive pre-middleware tap)
   * and `bot/message` (active chat pipeline) so normal messages are never double-recorded and
   * swallowed commands (e.g., `.rd6`) are observed without triggering LuckyGemini replies.
   */
  private ensureSessionObserved(session: Session): Promise<PreparedIncomingSession | undefined> {
    const existing = this.observedSessionPromises.get(session)
    if (existing) return existing

    const channelId = session.channelId ?? session.guildId ?? ''
    const channelKey = channelId ? this.buildChannelKey(session.bot.sid, channelId) : ''

    const observationPromise = this.runObserveIncomingSession(session)
    this.observedSessionPromises.set(session, observationPromise)

    if (channelKey) {
      let pendingSet = this.pendingSessionByChannel.get(channelKey)
      if (!pendingSet) {
        pendingSet = new Set()
        this.pendingSessionByChannel.set(channelKey, pendingSet)
      }
      pendingSet.add(observationPromise)
      void observationPromise
        .catch(() => {})
        .finally(() => {
          const currentSet = this.pendingSessionByChannel.get(channelKey)
          if (!currentSet) return
          currentSet.delete(observationPromise)
          if (currentSet.size === 0) {
            this.pendingSessionByChannel.delete(channelKey)
          }
        })
    }

    return observationPromise
  }

  private async runObserveIncomingSession(
    session: Session,
  ): Promise<PreparedIncomingSession | undefined> {
    if (this.isDisposed || !this.shouldAcceptSessionMessage(session)) return undefined

    const isSynthetic = this.syntheticNTForwardSessions.has(session)
    const sessionMsgKey = session.messageId ? `${session.bot.sid}|${session.messageId}` : undefined
    const nowMs = Date.now()

    if (!isSynthetic) {
      // Prevent duplicate observation if a future LLBot release also dispatches `bot/session`
      // for a standalone merged forward already handled via `nt/message-created`.
      if (sessionMsgKey && this.isRecentTrackedId(this.ntHandledMessageIds, sessionMsgKey, nowMs)) {
        return undefined
      }
      if (sessionMsgKey) {
        setBoundedMapEntry(
          this.satoriObservedMessageIds,
          sessionMsgKey,
          nowMs,
          MAX_TRACKED_NT_FORWARD_IDS,
        )
      }

      // Wait briefly for any in-flight standalone NTQQ merged forward unpack on the same channel
      // so a rapid follow-up message (e.g. `@bot 我发了什么`) always sees it in chronological order.
      const channelId = session.channelId ?? session.guildId ?? ''
      if (channelId) {
        const channelKey = this.buildChannelKey(session.bot.sid, channelId)
        const pendingNtForwards = this.pendingNtForwardTasksByChannel.get(channelKey)
        if (pendingNtForwards && pendingNtForwards.size > 0) {
          await awaitWithTimeout(
            Promise.allSettled([...pendingNtForwards]),
            PENDING_NT_FORWARD_SYNC_TIMEOUT_MS,
          )
          if (this.isDisposed) return undefined
        }
      }
    }

    const scopeId = resolveSessionScopeId(session, this.runtime)
    const canonicalUserId = resolveSessionUserId(session.userId!, this.runtime)
    const canonicalGroupId = extractCanonicalGroupId(scopeId, session.guildId)

    if (
      !session.isDirect &&
      !isGroupAllowedForScope(canonicalGroupId, session.guildId, this.runtime.config.chat)
    ) {
      return undefined
    }

    const scopeCfg = this.resolveScopeConfig(scopeId)
    if (!scopeCfg.chat.enabled || (session.isDirect && !scopeCfg.chat.replyInPrivate)) {
      return undefined
    }

    let elementsForExtraction = session.elements
    if (!isSynthetic && sessionMsgKey) {
      const stashedPtt = this.consumePendingNtPtt(sessionMsgKey, nowMs)
      if (stashedPtt.length > 0) {
        elementsForExtraction = enrichSatoriAudioElements(elementsForExtraction, stashedPtt)
      }
      const stashedForwards = this.consumePendingNtForwards(sessionMsgKey, nowMs)
      if (
        stashedForwards.length > 0 &&
        !elementsForExtraction.some(
          (element) =>
            element.type === 'forward' ||
            element.type.endsWith(':forward') ||
            (element.type === 'message' && element.attrs?.forward !== undefined),
        )
      ) {
        elementsForExtraction = [...elementsForExtraction, ...stashedForwards]
      }
    }

    const richContent = await extractRichMessageContent({
      elements: elementsForExtraction,
      bot: session.bot,
      selfId: session.selfId,
      channelId: session.channelId ?? session.guildId,
      messageId: session.messageId,
      quote: session.event.message?.quote,
      rawEventData: session.event._data,
      readForwardMessages: scopeCfg.chat.readForwardMessages,
      maxForwardDepth: scopeCfg.chat.maxForwardDepth,
      maxForwardMessages: scopeCfg.chat.maxForwardMessages,
    })

    if (
      !richContent.text &&
      richContent.media.length === 0 &&
      richContent.cardLinks.length === 0 &&
      !richContent.forwardTranscript &&
      !richContent.quoteText
    ) {
      return undefined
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
      return undefined
    }

    this.rememberChannelScope(session.bot.sid, session.channelId ?? session.guildId, {
      scopeId,
      isDirect: Boolean(session.isDirect),
      rawGroupId: session.guildId,
      groupName,
    })

    const quoteElement = session.elements.find((element) => element.type === 'quote')
    const quoteId =
      typeof session.event.message?.quote?.id === 'string'
        ? session.event.message.quote.id
        : quoteElement?.attrs?.id
          ? String(quoteElement.attrs.id)
          : undefined

    const observedContent = buildObservedMessageContent(richContent, richContent.quoteAuthor)
    const personaNames = getPersonaNames(scopeCfg.persona)
    const quoteUserId = String(session.event.message?.quote?.user?.id ?? '').trim()
    const isDirectInteraction =
      Boolean(session.isDirect) ||
      Boolean(session.stripped.atSelf) ||
      Boolean(quoteUserId && quoteUserId === session.selfId) ||
      personaNames.some((name) => matchesPersonaNameMention(observedContent, name))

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
      { groupName, isDirectInteraction },
    )

    return {
      scopeId,
      canonicalUserId,
      canonicalGroupId,
      groupName,
      senderIdentity,
      speakerName,
      observedContent,
      messageTimestamp,
      richContent,
      quoteId,
      scopeCfg,
    }
  }

  private async observeExternalBotSend(
    bot: Bot,
    channelId: string,
    elements: readonly h[],
  ): Promise<void> {
    if (this.isDisposed || !this.runtime.config.chat.enabled) return
    if (
      !isBotAllowedByConfig(
        { platform: bot.platform, selfId: bot.selfId, bot },
        this.runtime.config.chat,
      )
    ) {
      return
    }

    const formattedContent = formatOutboundElementsForMemory(elements)
    if (!formattedContent) return

    // Wait briefly for any in-flight `bot/session` observation on the same channel so a user's
    // triggering command (e.g., `.rd6`) is recorded before the plugin's reply in `workingBuffer`.
    const channelKey = this.buildChannelKey(bot.sid, channelId)
    const pendingObservations = this.pendingSessionByChannel.get(channelKey)
    if (pendingObservations && pendingObservations.size > 0) {
      await awaitWithTimeout(
        Promise.allSettled([...pendingObservations]),
        PENDING_SESSION_SYNC_TIMEOUT_MS,
      )
      if (this.isDisposed) return
    }

    const resolvedScope = resolveOutboundChannelScope({
      bot,
      channelId,
      cachedChannel: this.channelScopeCache.get(channelKey),
      presenceRecords: this.presence.listRecords(),
      runtime: this.runtime,
    })

    if (
      !resolvedScope.isDirect &&
      !isGroupAllowedForScope(
        resolvedScope.canonicalGroupId,
        resolvedScope.rawGroupId,
        this.runtime.config.chat,
      )
    ) {
      return
    }

    const scopeCfg = this.resolveScopeConfig(resolvedScope.scopeId)
    if (!scopeCfg.chat.enabled || (resolvedScope.isDirect && !scopeCfg.chat.replyInPrivate)) {
      return
    }

    await observeBotSelfMessage({
      memory: this.memory,
      scopeId: resolvedScope.scopeId,
      groupName: resolvedScope.groupName,
      selfId: bot.selfId,
      personaName: scopeCfg.persona.name,
      content: formattedContent,
    })
  }

  private async handleIncomingMessage(
    session: Session,
    onPreparedAndCached?: (prepared: PreparedIncomingSession) => void,
  ): Promise<boolean> {
    const prepared = await this.ensureSessionObserved(session)
    if (!prepared) return false

    const {
      scopeId,
      canonicalUserId,
      groupName,
      senderIdentity,
      speakerName,
      observedContent,
      messageTimestamp,
      richContent,
      quoteId,
      scopeCfg,
    } = prepared

    const { effectiveMedia, effectiveForwardTranscript } = this.cacheAndRecoverRichContext({
      scopeId,
      messageId: session.messageId,
      speakerName,
      messageTimestamp,
      richContent,
      quoteId,
    })

    await this.applyChatPipelineSideEffects({
      session,
      scopeId,
      groupName,
      canonicalUserId,
      senderIdentity,
      speakerName,
      observedContent,
      messageTimestamp,
      richContent,
      quoteId,
      scopeCfg,
    })

    onPreparedAndCached?.(prepared)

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
    return !LG_COMMAND_PREFIX_REGEX.test(session.stripped.content.trim())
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

    let effectiveMedia: IncomingMediaRef[] = [...richContent.media]
    let effectiveForwardTranscript = richContent.forwardTranscript
    const recoveryNowMs = Date.now()
    const isReferencingRecentAudio = AUDIO_REF_REGEX.test(richContent.text)
    const isReferencingRecentMedia =
      IMAGE_REF_REGEX.test(richContent.text) || isReferencingRecentAudio
    const isReferencingRecentForward = FORWARD_REF_REGEX.test(richContent.text)
    let recoveredForwardMessageId: string | undefined

    if (!effectiveForwardTranscript) {
      const cachedForwards = this.recentForwardCache.get(scopeId) ?? []
      const quotedForward = quoteId
        ? cachedForwards.find((entry) => entry.messageId === quoteId)
        : undefined
      if (quotedForward) {
        effectiveForwardTranscript = quotedForward.transcript
        recoveredForwardMessageId = quotedForward.messageId
      } else if (isReferencingRecentForward || isReferencingRecentMedia) {
        const recentForward = [...cachedForwards]
          .reverse()
          .find((entry) => recoveryNowMs - entry.timestamp <= MEDIA_RECOVERY_WINDOW_MS)
        if (recentForward) {
          effectiveForwardTranscript = recentForward.transcript
          recoveredForwardMessageId = recentForward.messageId
        }
      }
    }

    const cachedMedia = this.recentMediaCache.get(scopeId) ?? []
    const quotedMedia = quoteId
      ? cachedMedia.find((entry) => entry.messageId === quoteId)
      : undefined
    if (quotedMedia) {
      effectiveMedia = this.mergeMediaRefs(effectiveMedia, quotedMedia.media)
    }

    if (effectiveMedia.length === 0) {
      const recoveredForwardMedia =
        !quotedMedia && recoveredForwardMessageId
          ? cachedMedia.find((entry) => entry.messageId === recoveredForwardMessageId)
          : undefined
      if (recoveredForwardMedia) {
        effectiveMedia.push(
          ...recoveredForwardMedia.media.slice(0, this.runtime.config.agy.maxMediaPerTurn),
        )
      } else if (isReferencingRecentAudio) {
        // When the user explicitly asks about a recent voice message, prefer the latest cached
        // audio entry so intervening images/stickers do not shadow the voice message.
        const recentAudioEntry = [...cachedMedia]
          .reverse()
          .find(
            (entry) =>
              recoveryNowMs - entry.timestamp <= MEDIA_RECOVERY_WINDOW_MS &&
              entry.media.some((item) => item.kind === 'audio'),
          )
        const fallbackEntry =
          recentAudioEntry ??
          [...cachedMedia]
            .reverse()
            .find((entry) => recoveryNowMs - entry.timestamp <= MEDIA_RECOVERY_WINDOW_MS)
        if (fallbackEntry) {
          effectiveMedia.push(...fallbackEntry.media.slice(0, this.runtime.config.agy.maxMediaPerTurn))
        }
      } else if (isReferencingRecentMedia) {
        const recentEntry = [...cachedMedia]
          .reverse()
          .find((entry) => recoveryNowMs - entry.timestamp <= MEDIA_RECOVERY_WINDOW_MS)
        if (recentEntry) {
          effectiveMedia.push(...recentEntry.media.slice(0, this.runtime.config.agy.maxMediaPerTurn))
        }
      }
    } else if (isReferencingRecentAudio && !effectiveMedia.some((item) => item.kind === 'audio')) {
      const recentAudioEntry = [...cachedMedia]
        .reverse()
        .find(
          (entry) =>
            recoveryNowMs - entry.timestamp <= MEDIA_RECOVERY_WINDOW_MS &&
            entry.media.some((item) => item.kind === 'audio'),
        )
      if (recentAudioEntry) {
        const audioOnly = recentAudioEntry.media.filter((item) => item.kind === 'audio')
        effectiveMedia = this.mergeMediaRefs(effectiveMedia, audioOnly)
      }
    }

    return { effectiveMedia, effectiveForwardTranscript }
  }

  private async applyChatPipelineSideEffects(params: {
    session: Session
    scopeId: string
    groupName?: string
    canonicalUserId: string
    senderIdentity: UserIdentity
    speakerName: string
    observedContent: string
    messageTimestamp: number
    richContent: ExtractedMessageContent
    quoteId?: string
    scopeCfg: ResolvedWorkspaceConfig
  }): Promise<void> {
    const {
      session,
      scopeId,
      groupName,
      canonicalUserId,
      senderIdentity,
      speakerName,
      observedContent,
      messageTimestamp,
      richContent,
      quoteId,
      scopeCfg,
    } = params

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

    const isAffectActive = Boolean(this.affect && scopeCfg.affect.enabled)
    const isAffinityActive = scopeCfg.affect.affinityEnabled !== false
    if (isAffectActive || isAffinityActive) {
      const personaNames = getPersonaNames(scopeCfg.persona)
      const quoteUserId = String(session.event.message?.quote?.user?.id ?? '').trim()
      const hasPersonaMention =
        Boolean(session.isDirect) ||
        Boolean(session.stripped.atSelf) ||
        Boolean(quoteUserId && quoteUserId === session.selfId) ||
        personaNames.some((name) => matchesPersonaNameMention(observedContent, name))
      try {
        const speakerAffinity = isAffinityActive
          ? await this.memory.getEffectiveMemberAffinity(scopeId, canonicalUserId, messageTimestamp)
          : undefined
        const analysis = analyzeMessageAtmosphere(observedContent, {
          mentionsPersona: hasPersonaMention,
          personaKeywords: personaNames,
          isDirect: Boolean(session.isDirect),
          speakerAffinity,
          affinityMoodCoupling: scopeCfg.affect.affinityMoodCoupling ?? 0.65,
        })
        if (isAffectActive && this.affect) {
          await this.affect.observeGroupMessage({
            scopeId,
            groupName,
            content: observedContent,
            mentionsPersona: hasPersonaMention,
            personaKeywords: personaNames,
            isDirect: Boolean(session.isDirect),
            speakerAffinity,
            precomputedAnalysis: analysis,
            nowMs: messageTimestamp,
          })
        }
        if (isAffinityActive && analysis.passiveAffinityDelta !== 0) {
          await this.memory.adjustMemberAffinity({
            groupId: scopeId,
            userId: canonicalUserId,
            displayName: speakerName,
            userNick: senderIdentity.userNick,
            groupNick: senderIdentity.groupNick,
            delta: analysis.passiveAffinityDelta,
            source: 'chat',
            reason: analysis.passiveAffinityReason,
            gainMultiplier: scopeCfg.affect.affinityGainMultiplier,
            lossMultiplier: scopeCfg.affect.affinityLossMultiplier,
            nowMs: messageTimestamp,
          })
        }
      } catch (error) {
        this.ctx.logger('lucky-gemini').warn(`Failed updating affect/affinity state for ${scopeId}:`, error)
      }
    }

    // Background parse & cache any Bilibili video links / QQ mini-program cards for on-demand multimodal recall.
    if (scopeCfg.bilibili.enabled && this.bilibiliCache) {
      const bilibiliLinks = extractBilibiliLinks({
        text: richContent.text,
        quoteText: richContent.quoteText,
        forwardTranscript: richContent.forwardTranscript,
        cardLinks: richContent.cardLinks,
      })
      if (bilibiliLinks.length > 0) {
        this.ctx
          .logger('lucky-gemini')
          .info(
            `Detected ${bilibiliLinks.length} Bilibili candidate(s) in ${scopeId}: ${bilibiliLinks.map((item) => item.dedupeKey).join(', ')}`,
          )
        const quoteLinks = quoteId
          ? bilibiliLinks.filter((item) => item.source?.startsWith('引用消息'))
          : []
        const otherLinks = quoteId
          ? bilibiliLinks.filter((item) => !item.source?.startsWith('引用消息'))
          : bilibiliLinks
        if (otherLinks.length > 0) {
          this.bilibiliCache.enqueueBackgroundResolve(otherLinks, {
            scopeId,
            messageId: session.messageId,
            sharedBy: speakerName,
            nowMs: messageTimestamp,
          })
        }
        if (quoteLinks.length > 0) {
          this.bilibiliCache.enqueueBackgroundResolve(quoteLinks, {
            scopeId,
            messageId: session.messageId,
            extraMessageIds: quoteId ? [quoteId] : undefined,
            sharedBy: richContent.quoteAuthor || speakerName,
            nowMs: messageTimestamp,
          })
        }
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

    const trigger = await this.evaluateLegacyReplyTrigger({
      session,
      scopeId,
      rawText: richContent.text,
      speakerName,
      persona: scopeCfg.persona,
      hasForward: richContent.forwardMessageCount > 0,
      chatCfg: scopeCfg.chat,
      quoteId,
      quoteAuthor: richContent.quoteAuthor,
    })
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
        const errorMessage = formatErrorMessage(error)
        const errorElement = this.ownOutbound.mark(
          h.text(`（agy-cli 暂时开小差了：${errorMessage.slice(0, ERROR_PREVIEW_MAX_CHARS)}）`),
        )
        await session.reply(errorElement)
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
      this.presence.enterActive(scopeId, explicitMatch.reason ?? 'mention', nowMs)
      await executeActiveScanTurn(this.pipelineDeps, record, {
        nowMs,
        explicitTriggerNote: explicitMatch.note,
        triggerMessageId: session.messageId,
        triggerUserId: canonicalUserId,
        quoteId,
        extraMedia: effectiveMedia,
        extraForwardTranscript: effectiveForwardTranscript,
        shouldNotifyErrorOnExplicit: true,
      })
      return true
    }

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
        shouldNotifyErrorOnExplicit: true,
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
      this.recordPendingUnreadTurn(scopeId, {
        hasExplicitWakeup: false,
        triggerMessageId: session.messageId,
        triggerUserId: canonicalUserId,
        quoteId,
        extraMedia: effectiveMedia,
        extraForwardTranscript: effectiveForwardTranscript,
      })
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
      shouldNotifyErrorOnExplicit: Boolean(
        existing.shouldNotifyErrorOnExplicit || incoming.shouldNotifyErrorOnExplicit,
      ),
    })
  }

  /**
   * Schedules or immediately executes a follow-up active scan whenever unread messages
   * (especially explicit `@` wakeups) arrived while another scan held the per-scope lock.
   */
  private drainUnreadActiveScan(scopeId: string): void {
    const pending = this.pendingUnreadTurns.get(scopeId)
    if (!pending) return
    this.pendingUnreadTurns.delete(scopeId)

    let latestRecord = this.presence.get(scopeId)
    if (!latestRecord) return

    if (pending.hasExplicitWakeup) {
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
        shouldNotifyErrorOnExplicit: pending.shouldNotifyErrorOnExplicit,
      }).catch((err) => {
        this.ctx.logger('lucky-gemini').error('Failed during drained explicit active scan:', err)
      })
      return
    }

    if (latestRecord.mode === 'active') {
      this.scheduleActiveBatchScan(latestRecord, {
        messageId: pending.triggerMessageId,
        userId: pending.triggerUserId,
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
      // `rawText` comes from `extractRichMessageContent`, which already stripped self `@` mentions
      // without re-parsing literal `<`/`>` characters through `h.parse`.
      return {
        isMatched: true,
        reason: 'mention',
        cleanInput: rawText,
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

  private async evaluateLegacyReplyTrigger(params: {
    session: Session
    scopeId: string
    rawText: string
    speakerName: string
    persona: PersonaConfig
    hasForward: boolean
    chatCfg: Config['chat']
    quoteId?: string
    quoteAuthor?: string
  }): Promise<{ shouldReply: boolean; isExplicit: boolean; cleanInput: string }> {
    const { session, rawText, chatCfg } = params
    if (session.isDirect) {
      return { shouldReply: chatCfg.replyInPrivate, isExplicit: true, cleanInput: rawText }
    }

    const explicitMatch = await this.detectExplicitWakeup(params)
    if (explicitMatch.isMatched) {
      return { shouldReply: true, isExplicit: true, cleanInput: explicitMatch.cleanInput }
    }

    const lowerText = rawText.toLowerCase()
    for (const keyword of chatCfg.triggerKeywords) {
      if (keyword && lowerText.includes(keyword.toLowerCase())) {
        return { shouldReply: true, isExplicit: false, cleanInput: rawText }
      }
    }

    if (
      chatCfg.passiveReplyProbability > 0 &&
      (rawText.length >= MIN_PASSIVE_REPLY_CHARS || params.hasForward) &&
      this.nextRandom() < chatCfg.passiveReplyProbability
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
    return dedupeByKey(
      [...primary, ...secondary],
      (mediaRef) =>
        `${mediaRef.kind}|${mediaRef.url ?? ''}|${mediaRef.fileId ?? ''}|${mediaRef.sourceMessageId ?? ''}|${mediaRef.label ?? ''}`,
    ).slice(0, this.runtime.config.agy.maxMediaPerTurn)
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
      expandAnimatedImages: false,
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
    setBoundedMapEntry(
      this.recentIngressFingerprints,
      key,
      { at: nowMs, botSid },
      MAX_CROSS_BOT_FINGERPRINTS,
    )
    return false
  }

  private isRecentTrackedId(
    map: Map<string, number>,
    key: string,
    nowMs = Date.now(),
  ): boolean {
    const trackedAt = map.get(key)
    if (trackedAt === undefined) return false
    if (nowMs - trackedAt > OBSERVED_MESSAGE_ID_TTL_MS) {
      map.delete(key)
      return false
    }
    return true
  }

  private consumePendingNtForwards(key: string, nowMs = Date.now()): h[] {
    const entry = this.pendingNtForwardsByMsgId.get(key)
    if (!entry) return []
    this.pendingNtForwardsByMsgId.delete(key)
    if (nowMs - entry.at > PENDING_NT_FORWARD_TTL_MS) return []
    return entry.elements
  }

  private consumePendingNtPtt(key: string, nowMs = Date.now()): NTPttMetadata[] {
    const entry = this.pendingNtPttByMsgId.get(key)
    if (!entry) return []
    this.pendingNtPttByMsgId.delete(key)
    if (nowMs - entry.at > PENDING_NT_FORWARD_TTL_MS) return []
    return entry.items
  }

  private findBotForNTQQChannel(channelId: string, senderUin: string): Bot | undefined {
    if (!this.ctx.bots) return undefined
    let bestCandidate: Bot | undefined
    let bestScore = -1
    for (const bot of this.ctx.bots) {
      if (!isNTQQPlatform(bot.platform)) continue
      if (bot.selfId === senderUin) continue
      if (
        !isBotAllowedByConfig(
          { platform: bot.platform, selfId: bot.selfId, bot },
          this.runtime.config.chat,
        )
      ) {
        continue
      }
      let score = 0
      if (this.channelScopeCache.has(this.buildChannelKey(bot.sid, channelId))) {
        score += 4
      } else if (
        this.presence
          .listRecords()
          .some((record) => record.bot.sid === bot.sid && record.channelId === channelId)
      ) {
        score += 2
      }
      if (bot.internal && typeof bot.internal.getForwardMsg === 'function') {
        score += 1
      }
      if (score > bestScore) {
        bestScore = score
        bestCandidate = bot
      }
    }
    return bestCandidate
  }

  private trackPendingChannelTask(
    registry: Map<string, Set<Promise<unknown>>>,
    channelKey: string,
    task: Promise<unknown>,
  ): void {
    let pendingSet = registry.get(channelKey)
    if (!pendingSet) {
      pendingSet = new Set()
      registry.set(channelKey, pendingSet)
    }
    pendingSet.add(task)
    void task
      .catch(() => {})
      .finally(() => {
        const currentSet = registry.get(channelKey)
        if (!currentSet) return
        currentSet.delete(task)
        if (currentSet.size === 0) {
          registry.delete(channelKey)
        }
      })
  }

  private async handleNTMessageCreated(rawMessage: NTRawMessage): Promise<void> {
    if (this.isDisposed || !this.runtime.config.chat.enabled) return

    const forwardElements = extractNTMultiForwardNodes(rawMessage.elements)
    const pttMetadata = extractNTPttMetadata(rawMessage.elements)
    if (forwardElements.length === 0 && pttMetadata.length === 0) return

    const senderUin = String(rawMessage.senderUin ?? '').trim()
    if (!senderUin) return
    if (this.ctx.bots) {
      for (const registeredBot of this.ctx.bots) {
        if (registeredBot.selfId && registeredBot.selfId === senderUin) return
      }
    }

    const routing = resolveNTQQChannelRouting(rawMessage)
    if (!routing.channelId) return

    const bot = this.findBotForNTQQChannel(routing.channelId, senderUin)
    if (!bot) return

    const messageId =
      encodeNTQQMessageId(rawMessage.chatType, rawMessage.peerUid || routing.guildId, rawMessage.msgSeq) ??
      (String(rawMessage.msgId ?? '').trim() || undefined)
    const msgKey = messageId ? `${bot.sid}|${messageId}` : undefined
    const nowMs = Date.now()

    if (pttMetadata.length > 0 && msgKey) {
      setBoundedMapEntry(
        this.pendingNtPttByMsgId,
        msgKey,
        { items: pttMetadata, at: nowMs },
        MAX_TRACKED_NT_FORWARD_IDS,
      )
    }

    if (forwardElements.length === 0) return

    // Mixed message (contains text/reply/image/ark alongside multiForwardMsgElement):
    // `plugin-nt-protocol` WILL dispatch `bot/session` + `bot/message`, just missing the forward node.
    // Stash the forward elements so `runObserveIncomingSession` attaches them without duplicating the message.
    if (hasSatoriDecodableElements(rawMessage.elements)) {
      if (msgKey) {
        setBoundedMapEntry(
          this.pendingNtForwardsByMsgId,
          msgKey,
          { elements: forwardElements, at: nowMs },
          MAX_TRACKED_NT_FORWARD_IDS,
        )
      }
      return
    }

    // Standalone merged forward dropped by `plugin-nt-protocol`'s `decodeElement()`.
    if (
      msgKey &&
      (this.isRecentTrackedId(this.satoriObservedMessageIds, msgKey, nowMs) ||
        this.isRecentTrackedId(this.ntHandledMessageIds, msgKey, nowMs))
    ) {
      return
    }
    if (msgKey) {
      setBoundedMapEntry(this.ntHandledMessageIds, msgKey, nowMs, MAX_TRACKED_NT_FORWARD_IDS)
    }

    const syntheticSession = createSyntheticNTForwardSession({
      bot,
      rawMessage,
      forwardElements,
      nowMs,
    })
    if (!syntheticSession) return

    this.syntheticNTForwardSessions.add(syntheticSession)
    const channelKey = this.buildChannelKey(bot.sid, routing.channelId)

    let resolveReady!: () => void
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    this.trackPendingChannelTask(this.pendingNtForwardTasksByChannel, channelKey, readyPromise)
    this.trackPendingChannelTask(this.pendingSessionByChannel, channelKey, readyPromise)

    try {
      await this.handleIncomingMessage(syntheticSession, (prepared) => {
        this.ctx
          .logger('lucky-gemini')
          .info(
            `Bridged NTQQ merged forward in ${prepared.scopeId} (msgId=${messageId ?? 'unknown'}, lines=${prepared.richContent.forwardMessageCount}, media=${prepared.richContent.media.length})`,
          )
        resolveReady()
      })
    } finally {
      resolveReady()
    }
  }
}
