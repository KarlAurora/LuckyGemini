import { h, type Context, type Session } from '@luckylillia/plugin-sdk'
import { assertNonClaudeModel } from '../agy/claude-guard.js'
import type { AgyExecutor } from '../agy/types.js'
import type { Config } from '../config.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import type { LoreScanOutput } from '../lorebook/types.js'
import {
  formatBilibiliVideoSummary,
  type BilibiliConfig,
  type BilibiliSelectedVideo,
  type BilibiliVideoCache,
} from '../media/bilibili.js'
import type {
  IncomingMediaRef,
  MediaKind,
  MediaStager,
  ResolvedFileResult,
  StagedMediaBundle,
  TrustedLocalMediaFile,
} from '../media/staging.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { assessGlobalPromotionSafety } from '../memory/privacy-guard.js'
import type {
  MemoryRecallResult,
  MemorySystemConfig,
  UserIdentity,
  WorkingMessage,
} from '../memory/types.js'
import type { LanguageStyleConfig, PersonaConfig } from '../persona/types.js'
import {
  assembleChatPrompt,
  type PromptCapabilities,
  type PromptMessageRef,
  type PromptVoiceTranscript,
} from '../prompt/assembler.js'
import { unwrapOneBotPayload } from '../utils/collections.js'
import { BYTES_PER_MB, MS_PER_MINUTE } from '../utils/math.js'
import { formatErrorMessage } from '../utils/text.js'
import type { ResolvedWorkspaceConfig } from '../workspace/config.js'
import {
  cleanModelReply,
  executeBotReaction,
  parseModelActions,
  renderBubbleElements,
  type ParsedModelActions,
} from './actions.js'
import type { AffectConfig, AffectManager, EffectiveAffectView, ModelAffinityFeedback } from './affect.js'
import {
  buildParticipantRoster,
  deliverAutonomousActions,
  formatSpokenSummaryForMemory,
  inferParticipantIdsForSummary,
  MAX_CHAT_STICKERS_PER_TURN,
  observeBotSelfMessage,
  resolveParticipantFromRoster,
  splitBubbleTextForDelivery,
  type AutonomousDeliveryResult,
  type ParticipantRosterEntry,
} from './chat-delivery.js'
import { formatReactionCatalogHint } from './emoji-catalog.js'
import { formatMessageForLoreScan } from './identity.js'
import type { OwnOutboundTracker } from './outbound-observer.js'
import { getQQInternal } from './platform.js'
import {
  computeLurkScanProbability,
  selectLurkShortContext,
  type GroupPresenceManager,
  type GroupPresenceRecord,
} from './presence.js'
import type { ChatRuntimeState } from './session-scope.js'
import type { StickerManager } from './stickers.js'

const LOW_AFFECT_COLD_REVIVE_THRESHOLD = 28
const LURK_STICKER_CATALOG_LIMIT = 16
const ACTIVE_STICKER_CATALOG_LIMIT = 20
const DIRECT_STICKER_CATALOG_LIMIT = 20
const COLD_GROUP_ROSTER_SLICE = 8
const ACTIVE_RECALL_USERS_SLICE = 10
const ACTIVE_RECALL_QUERY_SLICE = 8
const DIRECT_RECALL_USERS_SLICE = 6
const DIRECT_RECALL_QUERY_SLICE = 4
const RECENT_BILIBILI_CUE_MESSAGES = 4
const FORWARD_QUERY_PREVIEW_CHARS = 300
const GLOBAL_PROMOTION_IMPORTANCE = 9
const LOCAL_STAGED_PROMOTION_IMPORTANCE = 8
const ERROR_PREVIEW_MAX_CHARS = 140
const DIRECT_STICKER_QUEUE_DELAY_MS = 500
const VOICE_TO_TEXT_TIMEOUT_MS = 8_000
const MAX_FALLBACK_VOICE_TRANSCRIPTS = 3
const BILIBILI_OR_VIDEO_CUE_REGEX =
  /bilibili\.com|b23\.tv|bili2233\.cn|b22\.top|\bBV[0-9A-Za-z]{10}\b|\bav\d{4,}\b|b站|哔哩|视频|up主|番剧|分p|小程序|QQ小程序|分享卡片|\[卡片:|链接|刚才那个|上面那个|这个片/i

/** Preserves unread/explicit-wakeup metadata when an incoming turn queues behind an in-flight scope lock. */
export interface PendingUnreadActiveTurn {
  hasExplicitWakeup: boolean
  explicitTriggerNote?: string
  triggerMessageId?: string
  triggerUserId?: string
  quoteId?: string
  extraMedia?: IncomingMediaRef[]
  extraForwardTranscript?: string
  shouldNotifyErrorOnExplicit?: boolean
}

/**
 * Structured outcome returned by lurking and active group chat scans.
 */
export interface ScanOutcome {
  hasExecuted: boolean
  mode: 'lurking' | 'active'
  hasSpoken: boolean
  hasLeftActive: boolean
  hasEnteredActive: boolean
  reason?: string
}

/**
 * Shared runtime dependencies provided by `GroupChatHandler` to the scan pipeline functions.
 */
export interface ChatScanPipelineDeps {
  ctx: Context
  runtime: ChatRuntimeState
  driver: AgyExecutor
  lorebook: LorebookEngine
  memory: GroupMemoryManager
  presence: GroupPresenceManager
  mediaStager?: MediaStager
  bilibiliCache?: BilibiliVideoCache
  stickers?: StickerManager
  affect?: AffectManager
  tryAcquireScopeLock: (scopeId: string) => (() => void) | undefined
  isDisposed: () => boolean
  getAbortSignal: () => AbortSignal
  recordPendingUnreadTurn: (scopeId: string, pending: PendingUnreadActiveTurn) => void
  resolveScopeConfig: (scopeId?: string) => ResolvedWorkspaceConfig
  collectMediaForMessages: (scopeId: string, messages: WorkingMessage[]) => IncomingMediaRef[]
  collectForwardForMessages: (scopeId: string, messages: WorkingMessage[]) => string | undefined
  mergeMediaRefs: (primary: IncomingMediaRef[], secondary: IncomingMediaRef[]) => IncomingMediaRef[]
  recordLastReplyAt: (scopeId: string, nowMs: number) => void
  cancelPendingActiveBatch: (scopeId: string) => void
  drainUnreadActiveScan: (scopeId: string) => void
}

/**
 * Input parameters for executing a direct (private or legacy-mode) reply turn.
 */
export interface DirectReplyTurnParams {
  session: Session
  scopeId: string
  groupName?: string
  userId: string
  identity: UserIdentity
  speakerName: string
  cleanInput: string
  replyToUser?: string
  replyToIdentity?: UserIdentity
  quoteId?: string
  quoteText?: string
  persona: PersonaConfig
  style: LanguageStyleConfig
  media: IncomingMediaRef[]
  forwardTranscript?: string
  forwardIdentities?: UserIdentity[]
  mentionedIdentities?: UserIdentity[]
}

/**
 * Creates a standardized non-executed `ScanOutcome` for skipped or failed scans.
 */
export function createSkippedScanOutcome(
  mode: 'lurking' | 'active',
  reason: string,
): ScanOutcome {
  return {
    hasExecuted: false,
    mode,
    hasSpoken: false,
    hasLeftActive: false,
    hasEnteredActive: false,
    reason,
  }
}

function normalizeResolvedFilePayload(raw: unknown): ResolvedFileResult | undefined {
  const payload = unwrapOneBotPayload(raw)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const url = typeof record.url === 'string' && record.url.trim() ? record.url.trim() : undefined
  const file = typeof record.file === 'string' && record.file.trim() ? record.file.trim() : undefined
  const path = typeof record.path === 'string' && record.path.trim() ? record.path.trim() : undefined
  const base64 =
    typeof record.base64 === 'string' && record.base64.trim() ? record.base64.trim() : undefined
  if (!url && !file && !path && !base64) return undefined
  return { url, file, path, base64 }
}

/**
 * Builds an internal OneBot file-ID resolver (`getRecord` for audio, `getImage` for images,
 * falling back to `getFile`) for `MediaStager`.
 */
export function buildMediaResolveFileId(
  bot: Session['bot'],
): ((fileId: string, kind?: MediaKind) => Promise<ResolvedFileResult | undefined>) | undefined {
  const internal = getQQInternal(bot)
  if (!internal || (!internal.getImage && !internal.getFile && !internal.getRecord)) return undefined

  return async (fileId: string, kind?: MediaKind) => {
    if (kind === 'audio' && internal.getRecord) {
      for (const outFormat of ['mp3', 'wav'] as const) {
        const recordResult = normalizeResolvedFilePayload(
          await internal.getRecord({ file: fileId, out_format: outFormat }).catch(() => undefined),
        )
        if (recordResult) return recordResult
      }
    }
    if (kind !== 'audio' && internal.getImage) {
      const imageResult = normalizeResolvedFilePayload(
        await internal.getImage({ file: fileId }).catch(() => undefined),
      )
      if (imageResult) return imageResult
    }
    if (internal.getFile) {
      const fileResult = normalizeResolvedFilePayload(
        await internal.getFile({ file_id: fileId, file: fileId }).catch(() => undefined),
      )
      if (fileResult) return fileResult
    }
    return undefined
  }
}

async function resolveVoiceMsgToTextWithTimeout(
  voiceMsgToText: (params?: Record<string, unknown>) => Promise<unknown>,
  messageId: string,
  timeoutMs = VOICE_TO_TEXT_TIMEOUT_MS,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const raw = await Promise.race([
      voiceMsgToText({ message_id: messageId }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
    const payload = unwrapOneBotPayload(raw)
    if (typeof payload === 'string') return payload.trim() || undefined
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const text = (payload as Record<string, unknown>).text
      if (typeof text === 'string' && text.trim()) return text.trim()
    }
    return undefined
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function resolveFallbackVoiceTranscripts(params: {
  bot: Session['bot']
  audioRefs: IncomingMediaRef[]
  onWarn?: (message: string) => void
}): Promise<PromptVoiceTranscript[]> {
  if (params.audioRefs.length === 0) return []
  const internal = getQQInternal(params.bot)
  const voiceMsgToText =
    typeof internal?.voiceMsgToText === 'function'
      ? internal.voiceMsgToText.bind(internal)
      : undefined
  const transcripts: PromptVoiceTranscript[] = []
  const seenMessageIds = new Set<string>()

  for (const audioRef of params.audioRefs) {
    if (transcripts.length >= MAX_FALLBACK_VOICE_TRANSCRIPTS) break
    if (audioRef.transcript?.trim()) {
      transcripts.push({
        source: audioRef.source,
        label: audioRef.label,
        text: audioRef.transcript.trim(),
      })
      continue
    }
    if (!voiceMsgToText || !audioRef.sourceMessageId) continue
    if (seenMessageIds.has(audioRef.sourceMessageId)) continue
    seenMessageIds.add(audioRef.sourceMessageId)

    const text = await resolveVoiceMsgToTextWithTimeout(voiceMsgToText, audioRef.sourceMessageId)
    if (text) {
      transcripts.push({
        source: audioRef.source,
        label: audioRef.label,
        text,
      })
    } else {
      params.onWarn?.(
        `Fallback voiceMsgToText returned no transcript for message ${audioRef.sourceMessageId}`,
      )
    }
  }

  return transcripts
}

function hasBilibiliOrVideoCue(params: {
  texts: Array<string | undefined>
  quoteId?: string
}): boolean {
  if (params.quoteId) return true
  return params.texts.some((text) => Boolean(text && BILIBILI_OR_VIDEO_CUE_REGEX.test(text)))
}

/**
 * Conditionally waits for in-flight Bilibili downloads BEFORE snapshotting working messages,
 * ONLY when `scopeId` has an active download AND the current turn references a video/link/quote.
 */
async function maybeWaitForInflightBilibiliBeforeSnapshot(params: {
  deps: ChatScanPipelineDeps
  scopeId: string
  scopeBilibili: BilibiliConfig
  cueTexts: Array<string | undefined>
  quoteId?: string
}): Promise<void> {
  if (
    !params.deps.runtime.config.agy.enableMultimodal ||
    !params.scopeBilibili.enabled ||
    !params.deps.bilibiliCache?.hasScopeInflight(params.scopeId)
  ) {
    return
  }

  let shouldWait = hasBilibiliOrVideoCue({ texts: params.cueTexts, quoteId: params.quoteId })
  if (!shouldWait) {
    const recentTail = await params.deps.memory.getRecentWorkingMessages(
      params.scopeId,
      RECENT_BILIBILI_CUE_MESSAGES,
    )
    shouldWait = hasBilibiliOrVideoCue({
      texts: recentTail.map((message) => message.content),
    })
  }
  if (!shouldWait) return

  await params.deps.bilibiliCache.waitForScopeInflight(
    params.scopeId,
    params.scopeBilibili.parseWaitTimeoutMs,
    params.deps.getAbortSignal(),
  )
}

async function resolveBilibiliVideosForTurn(params: {
  deps: ChatScanPipelineDeps
  scopeId: string
  scopeBilibili: BilibiliConfig
  messages: WorkingMessage[]
  unreadMessages?: WorkingMessage[]
  currentText?: string
  quoteId?: string
  quoteText?: string
  triggerMessageId?: string
  nowMs: number
}): Promise<BilibiliSelectedVideo[]> {
  if (
    !params.deps.runtime.config.agy.enableMultimodal ||
    !params.scopeBilibili.enabled ||
    !params.deps.bilibiliCache
  ) {
    return []
  }

  try {
    return await params.deps.bilibiliCache.selectVideosForContext({
      scopeId: params.scopeId,
      messages: params.messages,
      unreadMessages: params.unreadMessages,
      currentText: params.currentText,
      quoteId: params.quoteId,
      quoteText: params.quoteText,
      triggerMessageId: params.triggerMessageId,
      maxVideos: params.scopeBilibili.maxVideosPerTurn,
      nowMs: params.nowMs,
    })
  } catch (error) {
    params.deps.ctx
      .logger('lucky-gemini')
      .warn(`Failed selecting cached Bilibili videos for ${params.scopeId}:`, error)
    return []
  }
}

function toTrustedVideoMediaFiles(videos: BilibiliSelectedVideo[]): TrustedLocalMediaFile[] {
  return videos.map((item) => {
    const latestSighting = item.entry.sightings[item.entry.sightings.length - 1]
    const sharedByTag = latestSighting?.sharedBy ? `·${latestSighting.sharedBy}分享` : ''
    return {
      kind: 'video',
      localPath: item.filePath,
      mime: item.entry.mime,
      sizeBytes: item.entry.sizeBytes,
      label: item.entry.title,
      source: `B站视频${sharedByTag}`,
      inspectionMode: item.inspectionMode,
      metadataSummary: formatBilibiliVideoSummary(item.entry),
    }
  })
}

/**
 * Stages multimodal attachments (and zero-copy hardlinked cached Bilibili videos) into a
 * temporary turn directory when multimodal support is enabled.
 */
export async function stageMediaForTurn(params: {
  config: Config
  mediaRefs: IncomingMediaRef[]
  bilibiliVideos?: BilibiliSelectedVideo[]
  mediaStager?: MediaStager
  bot: Session['bot']
  onWarn: (message: string) => void
}): Promise<StagedMediaBundle | undefined> {
  const trustedLocalFiles = params.bilibiliVideos?.length
    ? toTrustedVideoMediaFiles(params.bilibiliVideos)
    : []
  if (
    !params.config.agy.enableMultimodal ||
    (params.mediaRefs.length === 0 && trustedLocalFiles.length === 0) ||
    !params.mediaStager
  ) {
    return undefined
  }
  return params.mediaStager.stage(params.mediaRefs, {
    maxFiles: params.config.agy.maxMediaPerTurn,
    maxBytesPerFile: params.config.agy.maxMediaSizeMb * BYTES_PER_MB,
    trustedLocalFiles,
    resolveFileId: buildMediaResolveFileId(params.bot),
    onWarn: params.onWarn,
  })
}

/**
 * Constructs `PromptCapabilities` consistently across lurking, active, and direct reply turns.
 */
export function buildPromptCapabilities(params: {
  agyConfig: Config['agy']
  chatConfig: Config['chat']
  stickerCatalog: string
  hasEffectiveAffect: boolean
  allowAffinityFeedback?: boolean
  supportsNativeFace: boolean
  allowPoke?: boolean
  allowAutonomousControls?: boolean
  allowGlobalMemoryPromotion?: boolean
}): PromptCapabilities {
  return {
    allowWebSearch: params.agyConfig.enableWebSearch,
    allowReactions: params.chatConfig.allowModelReactions,
    reactionCatalogHint: formatReactionCatalogHint(),
    allowStickers: params.chatConfig.allowModelStickers,
    stickerCatalog: params.stickerCatalog,
    ...(params.allowPoke !== undefined ? { allowPoke: params.allowPoke } : {}),
    ...(params.allowAutonomousControls !== undefined
      ? { allowAutonomousControls: params.allowAutonomousControls }
      : {}),
    allowAffectFeedback: params.hasEffectiveAffect,
    ...(params.allowAffinityFeedback !== undefined
      ? { allowAffinityFeedback: params.allowAffinityFeedback }
      : {}),
    ...(params.allowGlobalMemoryPromotion !== undefined
      ? { allowGlobalMemoryPromotion: params.allowGlobalMemoryPromotion }
      : {}),
    supportsNativeFace: params.supportsNativeFace,
  }
}

function buildScanTextsWithForward(
  messages: WorkingMessage[],
  forwardTranscript?: string,
): string[] {
  const scanTexts = messages.map((message, index) => {
    const baseText = formatMessageForLoreScan(message)
    return index === messages.length - 1 && forwardTranscript
      ? `${baseText}\n${forwardTranscript}`
      : baseText
  })
  if (scanTexts.length === 0 && forwardTranscript) {
    scanTexts.push(forwardTranscript)
  }
  return scanTexts
}

async function safeBuildStickerCatalogPrompt(
  stickers: StickerManager | undefined,
  isEnabled: boolean,
  limit: number,
  onWarn: (message: string, error: unknown) => void,
): Promise<string> {
  if (!isEnabled || !stickers) return ''
  try {
    return await stickers.buildCatalogPrompt(limit)
  } catch (error) {
    onWarn('Sticker catalog unavailable, continuing without stickers:', error)
    return ''
  }
}

async function stageRichTurnMedia(params: {
  deps: ChatScanPipelineDeps
  scopeId: string
  scopeBilibili: BilibiliConfig
  bot: Session['bot']
  mediaRefs: IncomingMediaRef[]
  messages: WorkingMessage[]
  unreadMessages?: WorkingMessage[]
  currentText?: string
  quoteId?: string
  quoteText?: string
  triggerMessageId?: string
  forwardTranscript?: string
  nowMs: number
  shouldSelectBilibili?: boolean
  richLogLabel?: string
}): Promise<{ stagedMedia?: StagedMediaBundle; voiceTranscripts: PromptVoiceTranscript[] }> {
  const bilibiliVideos =
    params.shouldSelectBilibili === false
      ? []
      : await resolveBilibiliVideosForTurn({
          deps: params.deps,
          scopeId: params.scopeId,
          scopeBilibili: params.scopeBilibili,
          messages: params.messages,
          unreadMessages: params.unreadMessages,
          currentText: params.currentText,
          quoteId: params.quoteId,
          quoteText: params.quoteText,
          triggerMessageId: params.triggerMessageId,
          nowMs: params.nowMs,
        })

  const stagedMedia = await stageMediaForTurn({
    config: params.deps.runtime.config,
    mediaRefs: params.mediaRefs,
    bilibiliVideos,
    mediaStager: params.deps.mediaStager,
    bot: params.bot,
    onWarn: (message) => params.deps.ctx.logger('lucky-gemini').warn(message),
  })

  // Fall back to QQ native `voiceMsgToText` (or inline transcript) ONLY for voice messages that
  // could not be staged as playable audio (e.g. multimodal disabled or SILK without ffmpeg plugin).
  const fallbackAudioRefs =
    !params.deps.runtime.config.agy.enableMultimodal || !params.deps.mediaStager
      ? params.mediaRefs.filter((mediaRef) => mediaRef.kind === 'audio')
      : (stagedMedia?.unplayableAudioRefs ?? [])
  const voiceTranscripts = await resolveFallbackVoiceTranscripts({
    bot: params.bot,
    audioRefs: fallbackAudioRefs,
    onWarn: (message) => params.deps.ctx.logger('lucky-gemini').warn(message),
  })

  if (
    params.richLogLabel &&
    (params.mediaRefs.length > 0 ||
      bilibiliVideos.length > 0 ||
      voiceTranscripts.length > 0 ||
      params.forwardTranscript)
  ) {
    params.deps.ctx
      .logger('lucky-gemini')
      .info(
        `Rich input (${params.richLogLabel}) -> forward=${params.forwardTranscript ? 'yes' : 'no'}, mediaDetected=${params.mediaRefs.length}, biliVideos=${bilibiliVideos.length}, stagedForAgy=${stagedMedia?.files.length ?? 0}, voiceTranscripts=${voiceTranscripts.length}`,
      )
  }

  return { stagedMedia, voiceTranscripts }
}

/**
 * Applies model-emitted `[[affinity:...]]` updates strictly to verified participants
 * in the current turn's roster, respecting per-scope multipliers and non-linear damping.
 */
export async function applyModelAffinityFeedback(params: {
  memory: GroupMemoryManager
  scopeId: string
  updates: ModelAffinityFeedback[]
  roster: ParticipantRosterEntry[]
  fallbackUserId?: string
  affectConfig: Readonly<AffectConfig>
  nowMs?: number
}): Promise<void> {
  if (params.affectConfig.affinityEnabled === false || params.updates.length === 0) return
  const nowMs = params.nowMs ?? Date.now()
  for (const update of params.updates) {
    if (!Number.isFinite(update.delta) || update.delta === 0) continue
    const resolved = resolveParticipantFromRoster(update.target, params.roster, {
      fallbackUserId: params.fallbackUserId,
    })
    if (!resolved?.userId) continue
    const rosterEntry = params.roster.find((entry) => entry.userId === resolved.userId)
    await params.memory
      .adjustMemberAffinity({
        groupId: params.scopeId,
        userId: resolved.userId,
        displayName: rosterEntry?.userName ?? resolved.name,
        userNick: rosterEntry?.userNick,
        groupNick: rosterEntry?.groupNick,
        delta: update.delta,
        source: 'model',
        reason: update.reason,
        gainMultiplier: params.affectConfig.affinityGainMultiplier,
        lossMultiplier: params.affectConfig.affinityLossMultiplier,
        nowMs,
      })
      .catch(() => {})
  }
}

/**
 * Executes the LLM turn, parses structured action tags, and applies any `[[affect:...]]`
 * and `[[affinity:...]]` self-feedback.
 */
export async function runLlmAndApplyMetaActions(params: {
  driver: AgyExecutor
  model?: string
  enableWebSearch: boolean
  prompt: string
  stagedDir?: string
  signal?: AbortSignal
  multiBubbleDelimiter?: string
  affect?: AffectManager
  affectConfig?: Readonly<AffectConfig>
  isAffectEnabled: boolean
  memory?: GroupMemoryManager
  roster?: ParticipantRosterEntry[]
  fallbackUserId?: string
  scopeId: string
  groupName?: string
}): Promise<ParsedModelActions> {
  assertNonClaudeModel(params.model, '群聊对话模型')
  const llmResult = await params.driver.run({
    prompt: params.prompt,
    model: params.model || undefined,
    enableWebSearch: params.enableWebSearch,
    ...(params.stagedDir ? { addDirs: [params.stagedDir] } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  })
  assertNonClaudeModel(llmResult.model, '群聊对话实际返回模型')

  const actions = parseModelActions(llmResult.text, {
    multiBubbleDelimiter: params.multiBubbleDelimiter,
  })
  const nowMs = Date.now()

  if (actions.affect && params.affect && params.isAffectEnabled) {
    await params.affect.applyModelFeedback({
      scopeId: params.scopeId,
      groupName: params.groupName,
      feedback: actions.affect,
      nowMs,
    })
  }

  if (actions.affinityUpdates.length > 0 && params.memory && params.roster && params.affectConfig) {
    await applyModelAffinityFeedback({
      memory: params.memory,
      scopeId: params.scopeId,
      updates: actions.affinityUpdates,
      roster: params.roster,
      fallbackUserId: params.fallbackUserId,
      affectConfig: params.affectConfig,
      nowMs,
    })
  }

  return actions
}

/**
 * Persists AI-selected `[[remember_global:...]]` summaries.
 * - Always screens against privacy, secrets, private-DM origin, and single-group context.
 * - When `allowInstantGlobalWrite` is `false` (default) OR when the privacy/scope guard rejects
 *   global promotion, stages entries safely inside the local workspace instead of leaking globally.
 */
export async function promoteGlobalMemories(params: {
  memory: GroupMemoryManager
  scopeId: string
  summaries: string[]
  roster: ParticipantRosterEntry[]
  isEnabled: boolean
  allowInstantGlobalWrite?: boolean
  memoryConfig?: Readonly<MemorySystemConfig>
}): Promise<void> {
  if (!params.isEnabled || params.summaries.length === 0) return
  const memCfg = params.memoryConfig ?? params.memory.getConfig(params.scopeId)
  const enforcePrivacy = memCfg.globalPrivacyGuardEnabled !== false

  const rosterNameById = new Map(
    params.roster.map((entry) => [
      entry.userId,
      entry.userNick || entry.userName || entry.groupNick || entry.userId,
    ]),
  )

  for (const summary of params.summaries) {
    const linkedParticipants = inferParticipantIdsForSummary(summary, params.roster)
    const linkedParticipantNames = linkedParticipants
      .map((userId) => rosterNameById.get(userId))
      .filter((name): name is string => Boolean(name && name.trim()))
    const safety = enforcePrivacy
      ? assessGlobalPromotionSafety({
          summary,
          sourceGroupId: params.scopeId,
          allowDirectSource: Boolean(memCfg.allowDirectAutoPromotion),
          isManual: false,
        })
      : undefined
    const isSafeForGlobal = !safety || safety.allowedForAuto

    if (params.allowInstantGlobalWrite && isSafeForGlobal) {
      await params.memory.addGlobalMemory({
        summary,
        participants: linkedParticipants,
        participantNames: linkedParticipantNames,
        sourceGroupId: params.scopeId,
        promotionReason: 'ai_essential',
        importance: GLOBAL_PROMOTION_IMPORTANCE,
        nowMs: Date.now(),
      })
    } else {
      await params.memory.addManualMemory({
        groupId: params.scopeId,
        summary,
        type: 'fact',
        importance: LOCAL_STAGED_PROMOTION_IMPORTANCE,
        isPinned: false,
        ...(isSafeForGlobal ? {} : { allowGlobalPromotion: false }),
        participants: linkedParticipants,
        participantNames: linkedParticipantNames,
        nowMs: Date.now(),
      })
    }
  }
}

interface PreparedTurnContext {
  lore?: LoreScanOutput
  recalledMemories: MemoryRecallResult
  stagedMedia?: StagedMediaBundle
  voiceTranscripts: PromptVoiceTranscript[]
  supportsNativeFace: boolean
  stickerCatalog: string
  effectiveAffect?: EffectiveAffectView
}

/**
 * Shared context-preparation pipeline for lurking scans, active scans, and direct replies:
 * dry-run lorebook scan, memory recall, multimodal + Bilibili staging, sticker catalog, and affect view.
 */
async function prepareTurnContext(params: {
  deps: ChatScanPipelineDeps
  scopeId: string
  scopeCfg: ResolvedWorkspaceConfig
  bot: Session['bot']
  scanTexts: string[]
  conversationLength: number
  queryText: string
  activeUserIds: string[]
  mediaRefs: IncomingMediaRef[]
  messages: WorkingMessage[]
  unreadMessages?: WorkingMessage[]
  currentText?: string
  quoteId?: string
  quoteText?: string
  triggerMessageId?: string
  forwardTranscript?: string
  shouldSelectBilibili?: boolean
  richLogLabel?: string
  stickerCatalogLimit: number
  precomputedAffect?: EffectiveAffectView
  nowMs: number
}): Promise<PreparedTurnContext> {
  const lore =
    params.deps.runtime.config.lorebook.enabled && params.scanTexts.length > 0
      ? params.deps.lorebook.scan({
          messages: params.scanTexts,
          scopeId: params.scopeId,
          conversationLength: params.conversationLength,
          dryRun: true,
        })
      : undefined

  const recalledMemories = await params.deps.memory.recallForContext({
    groupId: params.scopeId,
    queryText: params.queryText,
    activeUserIds: [...new Set(params.activeUserIds)],
    nowMs: params.nowMs,
  })

  const { stagedMedia, voiceTranscripts } = await stageRichTurnMedia({
    deps: params.deps,
    scopeId: params.scopeId,
    scopeBilibili: params.scopeCfg.bilibili,
    bot: params.bot,
    mediaRefs: params.mediaRefs,
    messages: params.messages,
    unreadMessages: params.unreadMessages,
    currentText: params.currentText,
    quoteId: params.quoteId,
    quoteText: params.quoteText,
    triggerMessageId: params.triggerMessageId,
    forwardTranscript: params.forwardTranscript,
    nowMs: params.nowMs,
    shouldSelectBilibili: params.shouldSelectBilibili,
    richLogLabel: params.richLogLabel,
  })

  try {
    const supportsNativeFace = Boolean(params.bot.features?.includes('message.face'))
    const stickerCatalog = await safeBuildStickerCatalogPrompt(
      params.deps.stickers,
      params.scopeCfg.chat.allowModelStickers,
      params.stickerCatalogLimit,
      (msg, err) => params.deps.ctx.logger('lucky-gemini').warn(msg, err),
    )
    const effectiveAffect =
      params.precomputedAffect !== undefined
        ? params.precomputedAffect
        : params.deps.affect && params.scopeCfg.affect.enabled
          ? await params.deps.affect.getEffectiveView(params.scopeId, params.nowMs)
          : undefined

    return {
      lore,
      recalledMemories,
      stagedMedia,
      voiceTranscripts,
      supportsNativeFace,
      stickerCatalog,
      effectiveAffect,
    }
  } catch (error) {
    await stagedMedia?.cleanup()
    throw error
  }
}

/**
 * Shared post-LLM delivery pipeline for autonomous lurking and active group scans:
 * promotes `[[remember_global:...]]`, delivers bubbles/reactions/pokes/stickers, updates the
 * scan watermark, and commits lorebook sticky/cooldown state only after an actual reply.
 */
async function finalizeAutonomousScanDelivery(params: {
  deps: ChatScanPipelineDeps
  record: GroupPresenceRecord
  scopeCfg: ResolvedWorkspaceConfig
  actions: ParsedModelActions
  indexedMessages: PromptMessageRef[]
  participants: ParticipantRosterEntry[]
  recalledMemories: MemoryRecallResult
  lore?: LoreScanOutput
  supportsNativeFace: boolean
  snapshottedMessages: WorkingMessage[]
  nowMs: number
  defaultMessageId?: string
  defaultUserId?: string
}): Promise<{ delivered: AutonomousDeliveryResult; latestMessageTimestamp: number }> {
  const latestMessageTimestamp = params.snapshottedMessages.reduce(
    (maxTimestamp, message) => Math.max(maxTimestamp, message.timestamp),
    0,
  )

  await promoteGlobalMemories({
    memory: params.deps.memory,
    scopeId: params.record.scopeId,
    summaries: params.actions.globalMemories,
    roster: params.participants,
    isEnabled: params.scopeCfg.memory.enabled && params.scopeCfg.memory.globalPromotionEnabled,
    allowInstantGlobalWrite: Boolean(params.scopeCfg.memory.allowInstantModelGlobalWrite),
    memoryConfig: params.scopeCfg.memory,
  })

  const delivered = await deliverAutonomousActions({
    record: params.record,
    persona: params.scopeCfg.persona,
    chatCfg: params.scopeCfg.chat,
    actions: params.actions,
    indexedMessages: params.indexedMessages,
    profiles: params.recalledMemories.profiles,
    supportsNativeFace: params.supportsNativeFace,
    memory: params.deps.memory,
    stickers: params.deps.stickers,
    defaultMessageId: params.defaultMessageId,
    defaultUserId: params.defaultUserId,
    ownOutbound: params.deps.runtime.ownOutbound,
  })

  if (params.actions.isSilent || delivered.hasSpoken || !delivered.hasDeliveryFailure) {
    params.deps.presence.markScanned(
      params.record.scopeId,
      Math.max(params.nowMs, latestMessageTimestamp),
    )
  }

  if (delivered.hasSpoken && params.lore) {
    params.deps.lorebook.commitScanResult(params.record.scopeId, params.lore.activated)
  }

  return { delivered, latestMessageTimestamp }
}

/**
 * Executes a **Lurking Short-Context Scan**:
 * - Inspects only recent messages that arrived after `lastScanAt` within `lurkShortContextWindowMinutes`.
 * - If no recent messages exist, checks whether the group has been cold long enough to consider reviving.
 * - If AI decides to speak, sends the reply and transitions `lurking -> active`.
 * - Drains pending unread turns in `finally` so explicit `@` wakeups arriving mid-scan are never swallowed.
 */
export async function executeLurkScanTurn(
  deps: ChatScanPipelineDeps,
  record: GroupPresenceRecord,
  nowMs: number,
): Promise<ScanOutcome> {
  if (deps.isDisposed()) {
    return createSkippedScanOutcome(record.mode, 'disposed')
  }
  // Acquire the per-scope lock synchronously BEFORE any await to eliminate TOCTOU races.
  const releaseLock = deps.tryAcquireScopeLock(record.scopeId)
  if (!releaseLock) {
    return createSkippedScanOutcome(record.mode, 'busy')
  }

  try {
    const scopeCfg = deps.resolveScopeConfig(record.scopeId)
    await maybeWaitForInflightBilibiliBeforeSnapshot({
      deps,
      scopeId: record.scopeId,
      scopeBilibili: scopeCfg.bilibili,
      cueTexts: [],
    })
    const workingMessages = await deps.memory.getRecentWorkingMessages(record.scopeId)
    const shortContext = selectLurkShortContext(
      workingMessages,
      record.lastScanAt,
      nowMs,
      scopeCfg.presence,
    )
    const hasRecentHumanMessages = shortContext.some((message) => !message.isBot)
    const precomputedAffect =
      deps.affect && scopeCfg.affect.enabled
        ? await deps.affect.getEffectiveView(record.scopeId, nowMs)
        : undefined
    const isTooDownToRevive = Boolean(
      precomputedAffect &&
        precomputedAffect.effectiveMood < LOW_AFFECT_COLD_REVIVE_THRESHOLD &&
        precomputedAffect.effectiveInterest < LOW_AFFECT_COLD_REVIVE_THRESHOLD,
    )
    const canColdRevive =
      !hasRecentHumanMessages &&
      !isTooDownToRevive &&
      deps.presence.canColdRevive(record.scopeId, nowMs)

    if (!hasRecentHumanMessages && !canColdRevive) {
      deps.presence.markScanned(record.scopeId, nowMs)
      return createSkippedScanOutcome(
        'lurking',
        isTooDownToRevive ? 'low_mood_skip_cold_revive' : 'no_new_messages_and_not_cold',
      )
    }

    const isColdGroup = !hasRecentHumanMessages && canColdRevive
    const indexedMessages: PromptMessageRef[] = isColdGroup
      ? []
      : shortContext.map((message, index) => ({
          ref: `m${index + 1}`,
          message,
          isNew: true,
        }))
    const mediaRefs = isColdGroup ? [] : deps.collectMediaForMessages(record.scopeId, shortContext)
    const forwardTranscript = isColdGroup
      ? undefined
      : deps.collectForwardForMessages(record.scopeId, shortContext)
    const queryText = isColdGroup
      ? `${record.groupName ?? '群聊'} 日常 话题 兴趣 氛围`
      : [
          ...indexedMessages.map((entry) => entry.message.content),
          ...(forwardTranscript ? [forwardTranscript.slice(0, FORWARD_QUERY_PREVIEW_CHARS)] : []),
        ].join(' ')

    const turnContext = await prepareTurnContext({
      deps,
      scopeId: record.scopeId,
      scopeCfg,
      bot: record.bot,
      scanTexts: buildScanTextsWithForward(
        indexedMessages.map((entry) => entry.message),
        forwardTranscript,
      ),
      conversationLength: workingMessages.length,
      queryText,
      activeUserIds: indexedMessages
        .filter((entry) => !entry.message.isBot)
        .map((entry) => entry.message.userId),
      mediaRefs,
      messages: shortContext,
      unreadMessages: shortContext,
      forwardTranscript,
      shouldSelectBilibili: !isColdGroup,
      stickerCatalogLimit: LURK_STICKER_CATALOG_LIMIT,
      precomputedAffect,
      nowMs,
    })

    try {
      const participants = buildParticipantRoster(
        isColdGroup ? workingMessages.slice(-COLD_GROUP_ROSTER_SLICE) : shortContext,
        turnContext.recalledMemories.profiles,
      )
      const probabilityBreakdown = computeLurkScanProbability(
        record.lastActiveAt,
        nowMs,
        scopeCfg.presence,
        turnContext.effectiveAffect?.frequencyMultiplier ?? 1.0,
      )
      const silenceMinutes = Math.max(0, (nowMs - record.lastGroupMessageAt) / MS_PER_MINUTE)

      const assembledPrompt = assembleChatPrompt({
        persona: scopeCfg.persona,
        style: scopeCfg.style,
        lore: turnContext.lore,
        memory: turnContext.recalledMemories,
        workingMessages: shortContext,
        presence: {
          mode: 'lurking_scan',
          lurkKind: isColdGroup ? 'cold_group' : 'recent_messages',
          silenceMinutes,
          hoursSinceActive: probabilityBreakdown.hoursSinceActive,
          indexedMessages,
          participants,
        },
        affect: turnContext.effectiveAffect,
        stagedMedia: turnContext.stagedMedia?.files,
        voiceTranscripts: turnContext.voiceTranscripts,
        forwardTranscript,
        capabilities: buildPromptCapabilities({
          agyConfig: deps.runtime.config.agy,
          chatConfig: scopeCfg.chat,
          stickerCatalog: turnContext.stickerCatalog,
          hasEffectiveAffect: Boolean(turnContext.effectiveAffect),
          allowAffinityFeedback: scopeCfg.affect.affinityEnabled !== false,
          supportsNativeFace: turnContext.supportsNativeFace,
          allowPoke: scopeCfg.chat.respondToPoke,
          allowAutonomousControls: true,
          allowGlobalMemoryPromotion:
            scopeCfg.memory.enabled &&
            scopeCfg.memory.globalPromotionEnabled &&
            Boolean(scopeCfg.memory.allowInstantModelGlobalWrite),
        }),
        groupName: record.groupName,
        isDirect: false,
        nowMs,
      })

      const latestLurkHuman = [...indexedMessages].reverse().find((entry) => !entry.message.isBot)?.message
      const actions = await runLlmAndApplyMetaActions({
        driver: deps.driver,
        model: deps.runtime.config.agy.defaultModel,
        enableWebSearch: deps.runtime.config.agy.enableWebSearch,
        prompt: assembledPrompt.prompt,
        stagedDir: turnContext.stagedMedia?.dir,
        signal: deps.getAbortSignal(),
        multiBubbleDelimiter: scopeCfg.style.multiBubbleDelimiter,
        affect: deps.affect,
        affectConfig: scopeCfg.affect,
        isAffectEnabled: scopeCfg.affect.enabled,
        memory: deps.memory,
        roster: participants,
        fallbackUserId: latestLurkHuman?.userId,
        scopeId: record.scopeId,
        groupName: record.groupName,
      })

      if (deps.isDisposed()) {
        return createSkippedScanOutcome(record.mode, 'disposed')
      }

      const { delivered } = await finalizeAutonomousScanDelivery({
        deps,
        record,
        scopeCfg,
        actions,
        indexedMessages,
        participants,
        recalledMemories: turnContext.recalledMemories,
        lore: turnContext.lore,
        supportsNativeFace: turnContext.supportsNativeFace,
        snapshottedMessages: shortContext,
        nowMs,
      })

      if (!delivered.hasSpoken) {
        return {
          hasExecuted: true,
          mode: 'lurking',
          hasSpoken: false,
          hasLeftActive: false,
          hasEnteredActive: false,
          reason: actions.isSilent ? 'model_silent' : 'empty_lurk_output',
        }
      }

      const hasEnteredActive = !actions.shouldLeaveActive
      if (hasEnteredActive) {
        deps.presence.enterActive(
          record.scopeId,
          isColdGroup ? 'lurk_cold_revive' : 'lurk_join',
          Date.now(),
        )
      }
      deps.presence.recordBotMessage(record.scopeId, Date.now(), { isColdRevive: isColdGroup })
      deps.recordLastReplyAt(record.scopeId, Date.now())
      return {
        hasExecuted: true,
        mode: hasEnteredActive ? 'active' : 'lurking',
        hasSpoken: true,
        hasLeftActive: actions.shouldLeaveActive,
        hasEnteredActive,
        reason: isColdGroup ? 'lurk_cold_revive' : 'lurk_join',
      }
    } finally {
      await turnContext.stagedMedia?.cleanup()
    }
  } catch (error) {
    deps.ctx.logger('lucky-gemini').warn(`Lurking scan failed for ${record.scopeId}:`, error)
    return createSkippedScanOutcome(record.mode, 'error')
  } finally {
    releaseLock()
    if (!deps.isDisposed()) {
      deps.drainUnreadActiveScan(record.scopeId)
    }
  }
}

/**
 * Executes an **Active Full-Context Scan** with compact message refs, `[新]` unread markers,
 * full autonomous capabilities, and automatic `[[leave]]` / `consecutive_silent` handling.
 */
export async function executeActiveScanTurn(
  deps: ChatScanPipelineDeps,
  record: GroupPresenceRecord,
  options: {
    nowMs: number
    explicitTriggerNote?: string
    triggerMessageId?: string
    triggerUserId?: string
    quoteId?: string
    extraMedia?: IncomingMediaRef[]
    extraForwardTranscript?: string
    shouldNotifyErrorOnExplicit?: boolean
  },
): Promise<ScanOutcome> {
  if (deps.isDisposed()) {
    return createSkippedScanOutcome(record.mode, 'disposed')
  }
  const releaseLock = deps.tryAcquireScopeLock(record.scopeId)
  if (!releaseLock) {
    deps.recordPendingUnreadTurn(record.scopeId, {
      hasExplicitWakeup: Boolean(options.explicitTriggerNote || options.shouldNotifyErrorOnExplicit),
      explicitTriggerNote: options.explicitTriggerNote,
      triggerMessageId: options.triggerMessageId,
      triggerUserId: options.triggerUserId,
      quoteId: options.quoteId,
      extraMedia: options.extraMedia,
      extraForwardTranscript: options.extraForwardTranscript,
      shouldNotifyErrorOnExplicit: options.shouldNotifyErrorOnExplicit,
    })
    return createSkippedScanOutcome(record.mode, 'busy')
  }

  const nowMs = options.nowMs

  try {
    const scopeCfg = deps.resolveScopeConfig(record.scopeId)
    await maybeWaitForInflightBilibiliBeforeSnapshot({
      deps,
      scopeId: record.scopeId,
      scopeBilibili: scopeCfg.bilibili,
      cueTexts: [options.explicitTriggerNote, options.extraForwardTranscript],
      quoteId: options.quoteId,
    })
    const fullHistory = await deps.memory.getRecentWorkingMessages(record.scopeId)
    const previousScanAt = record.lastScanAt

    const indexedMessages: PromptMessageRef[] = fullHistory.map((message, index) => ({
      ref: `m${index + 1}`,
      message,
      isNew:
        !message.isBot &&
        (message.timestamp > previousScanAt ||
          (Boolean(options.triggerMessageId) && message.id === options.triggerMessageId)),
    }))
    const unreadMessages = indexedMessages
      .filter((entry) => entry.isNew)
      .map((entry) => entry.message)
    const mediaRefs = deps.mergeMediaRefs(
      options.extraMedia ?? [],
      deps.collectMediaForMessages(record.scopeId, unreadMessages),
    )
    const forwardTranscript =
      options.extraForwardTranscript ?? deps.collectForwardForMessages(record.scopeId, unreadMessages)
    const activeUserIds = [
      ...(options.triggerUserId ? [options.triggerUserId] : []),
      ...fullHistory
        .slice(-ACTIVE_RECALL_USERS_SLICE)
        .filter((message) => !message.isBot)
        .map((message) => message.userId),
    ]
    const queryText = [
      ...fullHistory.slice(-ACTIVE_RECALL_QUERY_SLICE).map((message) => message.content),
      ...(forwardTranscript ? [forwardTranscript.slice(0, FORWARD_QUERY_PREVIEW_CHARS)] : []),
    ].join(' ')

    const turnContext = await prepareTurnContext({
      deps,
      scopeId: record.scopeId,
      scopeCfg,
      bot: record.bot,
      scanTexts: buildScanTextsWithForward(fullHistory, forwardTranscript),
      conversationLength: fullHistory.length,
      queryText,
      activeUserIds,
      mediaRefs,
      messages: fullHistory,
      unreadMessages,
      quoteId: options.quoteId,
      triggerMessageId: options.triggerMessageId,
      forwardTranscript,
      richLogLabel: 'active',
      stickerCatalogLimit: ACTIVE_STICKER_CATALOG_LIMIT,
      nowMs,
    })

    try {
      const participants = buildParticipantRoster(fullHistory, turnContext.recalledMemories.profiles)
      const silenceMinutes = Math.max(0, (nowMs - record.lastGroupMessageAt) / MS_PER_MINUTE)

      const assembledPrompt = assembleChatPrompt({
        persona: scopeCfg.persona,
        style: scopeCfg.style,
        lore: turnContext.lore,
        memory: turnContext.recalledMemories,
        workingMessages: fullHistory,
        presence: {
          mode: 'active_scan',
          silenceMinutes,
          explicitTriggerNote: options.explicitTriggerNote,
          indexedMessages,
          participants,
        },
        affect: turnContext.effectiveAffect,
        stagedMedia: turnContext.stagedMedia?.files,
        voiceTranscripts: turnContext.voiceTranscripts,
        forwardTranscript,
        capabilities: buildPromptCapabilities({
          agyConfig: deps.runtime.config.agy,
          chatConfig: scopeCfg.chat,
          stickerCatalog: turnContext.stickerCatalog,
          hasEffectiveAffect: Boolean(turnContext.effectiveAffect),
          allowAffinityFeedback: scopeCfg.affect.affinityEnabled !== false,
          supportsNativeFace: turnContext.supportsNativeFace,
          allowPoke: scopeCfg.chat.respondToPoke,
          allowAutonomousControls: true,
          allowGlobalMemoryPromotion:
            scopeCfg.memory.enabled &&
            scopeCfg.memory.globalPromotionEnabled &&
            Boolean(scopeCfg.memory.allowInstantModelGlobalWrite),
        }),
        groupName: record.groupName,
        isDirect: false,
        nowMs,
      })

      const latestActiveHuman = [...indexedMessages].reverse().find((entry) => !entry.message.isBot)?.message
      const actions = await runLlmAndApplyMetaActions({
        driver: deps.driver,
        model: deps.runtime.config.agy.defaultModel,
        enableWebSearch: deps.runtime.config.agy.enableWebSearch,
        prompt: assembledPrompt.prompt,
        stagedDir: turnContext.stagedMedia?.dir,
        signal: deps.getAbortSignal(),
        multiBubbleDelimiter: scopeCfg.style.multiBubbleDelimiter,
        affect: deps.affect,
        affectConfig: scopeCfg.affect,
        isAffectEnabled: scopeCfg.affect.enabled,
        memory: deps.memory,
        roster: participants,
        fallbackUserId: options.triggerUserId ?? latestActiveHuman?.userId,
        scopeId: record.scopeId,
        groupName: record.groupName,
      })

      if (deps.isDisposed()) {
        return createSkippedScanOutcome(record.mode, 'disposed')
      }

      const { delivered, latestMessageTimestamp } = await finalizeAutonomousScanDelivery({
        deps,
        record,
        scopeCfg,
        actions,
        indexedMessages,
        participants,
        recalledMemories: turnContext.recalledMemories,
        lore: turnContext.lore,
        supportsNativeFace: turnContext.supportsNativeFace,
        snapshottedMessages: fullHistory,
        nowMs,
        defaultMessageId: options.triggerMessageId,
        defaultUserId: options.triggerUserId,
      })

      if (delivered.hasSpoken) {
        deps.presence.recordBotMessage(record.scopeId, Date.now())
        deps.recordLastReplyAt(record.scopeId, Date.now())
        // Gentle social satiation when interest is already very high and model didn't self-adjust
        if (
          !actions.affect &&
          deps.affect &&
          scopeCfg.affect.enabled &&
          turnContext.effectiveAffect &&
          turnContext.effectiveAffect.groupInterest > 78
        ) {
          await deps.affect.recordInteractionEvent({
            scopeId: record.scopeId,
            groupName: record.groupName,
            kind: 'bot_spoken_satiation',
            nowMs: Date.now(),
          })
        }
      }

      const transitionWatermark = latestMessageTimestamp > 0 ? latestMessageTimestamp : nowMs
      if (actions.shouldLeaveActive) {
        deps.cancelPendingActiveBatch(record.scopeId)
        // Use snapshotted watermark (not Date.now()) so messages arriving mid-scan remain visible.
        deps.presence.enterLurking(record.scopeId, 'model_leave', transitionWatermark)
        deps.ctx.logger('lucky-gemini').info(`Group ${record.scopeId} model chose [[leave]] -> lurking`)
        return {
          hasExecuted: true,
          mode: 'lurking',
          hasSpoken: delivered.hasSpoken,
          hasLeftActive: true,
          hasEnteredActive: false,
          reason: 'model_leave',
        }
      }

      if (!delivered.hasSpoken) {
        if (!actions.affect && deps.affect && scopeCfg.affect.enabled) {
          await deps.affect.recordInteractionEvent({
            scopeId: record.scopeId,
            groupName: record.groupName,
            kind: 'active_silent',
            nowMs: Date.now(),
          })
        }
        if (deps.presence.recordSilentScan(record.scopeId, transitionWatermark)) {
          deps.cancelPendingActiveBatch(record.scopeId)
          return {
            hasExecuted: true,
            mode: 'lurking',
            hasSpoken: false,
            hasLeftActive: true,
            hasEnteredActive: false,
            reason: 'consecutive_silent',
          }
        }
      }

      return {
        hasExecuted: true,
        mode: 'active',
        hasSpoken: delivered.hasSpoken,
        hasLeftActive: false,
        hasEnteredActive: false,
        reason: delivered.hasSpoken ? 'active_reply' : 'active_silent',
      }
    } finally {
      await turnContext.stagedMedia?.cleanup()
    }
  } catch (error) {
    deps.ctx.logger('lucky-gemini').error('Failed during active scan:', error)
    if (options.shouldNotifyErrorOnExplicit) {
      const errorMessage = formatErrorMessage(error)
      const errorText = h.text(`（agy-cli 暂时开小差了：${errorMessage.slice(0, ERROR_PREVIEW_MAX_CHARS)}）`)
      const elements = options.triggerMessageId
        ? [h.quote(options.triggerMessageId), errorText]
        : [errorText]
      deps.runtime.ownOutbound?.mark(elements)
      await record.bot.sendMessage(record.channelId, elements).catch(() => {})
    }
    return createSkippedScanOutcome(record.mode, 'error')
  } finally {
    releaseLock()
    if (!deps.isDisposed()) {
      deps.drainUnreadActiveScan(record.scopeId)
    }
  }
}

async function deliverDirectReplyBubbles(params: {
  session: Session
  bubbles: string[]
  quoteReply: boolean
  multiBubbleDelayMs: number
  supportsNativeFace: boolean
  roster: ParticipantRosterEntry[]
  ownOutbound?: OwnOutboundTracker
}): Promise<{ firstSentMessageId?: string; spokenMemoryChunks: string[] }> {
  let firstSentMessageId: string | undefined
  const spokenMemoryChunks: string[] = []
  const resolveDirectAtTarget = (query: string) =>
    resolveParticipantFromRoster(query, params.roster, { shouldAllowPartialMatch: false })

  for (let index = 0; index < params.bubbles.length; index++) {
    const bubbleText = params.bubbles[index]
    const fragment = renderBubbleElements(bubbleText, {
      supportsFace: params.supportsNativeFace,
      resolveAtTarget: resolveDirectAtTarget,
    })
    params.ownOutbound?.mark(fragment)
    try {
      let sentMessages
      if (index === 0 && params.quoteReply) {
        sentMessages = await params.session.reply(fragment)
      } else if (params.bubbles.length === 1) {
        sentMessages = await params.session.send(fragment)
      } else {
        sentMessages = await params.session.sendQueued(fragment, params.multiBubbleDelayMs)
      }
      if (!firstSentMessageId && sentMessages?.[0]?.id) {
        firstSentMessageId = String(sentMessages[0].id)
      }
      spokenMemoryChunks.push(formatSpokenSummaryForMemory(bubbleText, params.roster))
    } catch {
      // Continue delivering remaining bubbles even if one fails.
    }
  }

  return { firstSentMessageId, spokenMemoryChunks }
}

async function deliverDirectReplyStickers(params: {
  session: Session
  stickers: StickerManager
  stickerQueries: string[]
  hasSpokenText: boolean
  initialMessageId?: string
  ownOutbound?: OwnOutboundTracker
}): Promise<{ firstSentMessageId?: string; sentStickers: string[] }> {
  let firstSentMessageId = params.initialMessageId
  const sentStickers: string[] = []
  const usedStickerIds: string[] = []

  for (const stickerQuery of params.stickerQueries) {
    if (sentStickers.length >= MAX_CHAT_STICKERS_PER_TURN) break
    const matchedSticker = await params.stickers.findBestMatch(stickerQuery)
    if (!matchedSticker) continue
    const dataUrl = await params.stickers.readStickerDataUrl(matchedSticker.id)
    if (!dataUrl) continue
    try {
      const imageElement = h.image(dataUrl)
      params.ownOutbound?.mark(imageElement)
      const sentMessages = params.hasSpokenText
        ? await params.session.sendQueued(imageElement, DIRECT_STICKER_QUEUE_DELAY_MS)
        : await params.session.send(imageElement)
      if (!firstSentMessageId && sentMessages?.[0]?.id) {
        firstSentMessageId = String(sentMessages[0].id)
      }
      sentStickers.push(stickerQuery)
      usedStickerIds.push(matchedSticker.id)
    } catch {
      // Continue on single sticker send error.
    }
  }

  if (usedStickerIds.length > 0) {
    await params.stickers.recordUsageBatch(usedStickerIds).catch(() => {})
  }

  return { firstSentMessageId, sentStickers }
}

/**
 * Generates and delivers a single-trigger reply for private chats or legacy group mode (`presence.enabled === false`).
 */
export async function executeDirectReplyTurn(
  deps: ChatScanPipelineDeps,
  params: DirectReplyTurnParams,
): Promise<void> {
  const scopeCfg = deps.resolveScopeConfig(params.scopeId)
  await maybeWaitForInflightBilibiliBeforeSnapshot({
    deps,
    scopeId: params.scopeId,
    scopeBilibili: scopeCfg.bilibili,
    cueTexts: [params.cleanInput, params.quoteText, params.forwardTranscript],
    quoteId: params.quoteId,
  })
  const nowMs = Date.now()
  const recentMessages = await deps.memory.getRecentWorkingMessages(params.scopeId)
  const lastWorkingMessage = recentMessages[recentMessages.length - 1]
  // Prefer matching by exact messageId so concurrent messages from the same user are not dropped.
  const isLastMessageCurrentTrigger = Boolean(
    lastWorkingMessage &&
      (params.session.messageId
        ? lastWorkingMessage.id === params.session.messageId
        : lastWorkingMessage.userId === params.userId),
  )
  const historyWithoutLast = isLastMessageCurrentTrigger
    ? recentMessages.slice(0, -1)
    : recentMessages

  const triggerScanMessage: WorkingMessage = {
    id: params.session.messageId ?? 'trigger',
    userId: params.identity.userId,
    userName: params.speakerName,
    userNick: params.identity.userNick,
    groupNick: params.identity.groupNick,
    content: [params.cleanInput, params.quoteText, params.forwardTranscript]
      .filter(Boolean)
      .join('\n'),
    timestamp: nowMs,
    replyToUser: params.replyToUser,
    replyToIdentity: params.replyToIdentity,
    forwardIdentities: params.forwardIdentities,
    mentionedIdentities: params.mentionedIdentities,
  }
  const scanTexts = [
    ...historyWithoutLast.map((message) => formatMessageForLoreScan(message)),
    formatMessageForLoreScan(triggerScanMessage),
  ]
  const activeUserIds = [
    params.userId,
    ...recentMessages
      .slice(-DIRECT_RECALL_USERS_SLICE)
      .filter((message) => !message.isBot)
      .map((message) => message.userId),
  ]
  const queryText = [
    ...recentMessages.slice(-DIRECT_RECALL_QUERY_SLICE).map((message) => message.content),
    params.cleanInput,
    ...(params.forwardTranscript ? [params.forwardTranscript.slice(0, FORWARD_QUERY_PREVIEW_CHARS)] : []),
  ].join(' ')

  const turnContext = await prepareTurnContext({
    deps,
    scopeId: params.scopeId,
    scopeCfg,
    bot: params.session.bot,
    scanTexts,
    conversationLength: recentMessages.length,
    queryText,
    activeUserIds,
    mediaRefs: params.media,
    messages: recentMessages,
    currentText: params.cleanInput,
    quoteId: params.quoteId,
    quoteText: params.quoteText,
    triggerMessageId: params.session.messageId,
    forwardTranscript: params.forwardTranscript,
    richLogLabel: 'direct',
    stickerCatalogLimit: DIRECT_STICKER_CATALOG_LIMIT,
    nowMs,
  })

  try {
    const assembledPrompt = assembleChatPrompt({
      persona: params.persona,
      style: params.style,
      lore: turnContext.lore,
      memory: turnContext.recalledMemories,
      workingMessages: historyWithoutLast,
      triggerMessage: {
        userId: params.identity.userId,
        userName: params.speakerName,
        userNick: params.identity.userNick,
        groupNick: params.identity.groupNick,
        content: params.cleanInput,
        timestamp: nowMs,
        replyToUser: params.replyToUser,
        replyToIdentity: params.replyToIdentity,
        quoteText: params.quoteText,
      },
      affect: turnContext.effectiveAffect,
      stagedMedia: turnContext.stagedMedia?.files,
      voiceTranscripts: turnContext.voiceTranscripts,
      forwardTranscript: params.forwardTranscript,
      capabilities: buildPromptCapabilities({
        agyConfig: deps.runtime.config.agy,
        chatConfig: scopeCfg.chat,
        stickerCatalog: turnContext.stickerCatalog,
        hasEffectiveAffect: Boolean(turnContext.effectiveAffect),
        allowAffinityFeedback: scopeCfg.affect.affinityEnabled !== false,
        supportsNativeFace: turnContext.supportsNativeFace,
      }),
      groupName: params.groupName,
      isDirect: params.session.isDirect,
      nowMs,
    })

    const roster = buildParticipantRoster(recentMessages, turnContext.recalledMemories.profiles)
    if (!roster.some((entry) => entry.userId === params.identity.userId)) {
      roster.push({
        userId: params.identity.userId,
        userName: params.speakerName,
        userNick: params.identity.userNick,
        groupNick: params.identity.groupNick,
      })
    }

    const actions = await runLlmAndApplyMetaActions({
      driver: deps.driver,
      model: deps.runtime.config.agy.defaultModel,
      enableWebSearch: deps.runtime.config.agy.enableWebSearch,
      prompt: assembledPrompt.prompt,
      stagedDir: turnContext.stagedMedia?.dir,
      signal: deps.getAbortSignal(),
      multiBubbleDelimiter: params.style.multiBubbleDelimiter,
      affect: deps.affect,
      affectConfig: scopeCfg.affect,
      isAffectEnabled: scopeCfg.affect.enabled,
      memory: deps.memory,
      roster,
      fallbackUserId: params.identity.userId,
      scopeId: params.scopeId,
      groupName: params.groupName,
    })

    if (deps.isDisposed()) return

    const executedReactions: string[] = []
    if (scopeCfg.chat.allowModelReactions && actions.reactions.length > 0) {
      for (const emojiInput of actions.reactions) {
        const result = await executeBotReaction({
          bot: params.session.bot,
          channelId: params.session.channelId ?? params.session.guildId,
          messageId: params.session.messageId,
          emojiInput,
        })
        if (result.isOk) {
          executedReactions.push(result.emojiName ?? emojiInput)
        }
      }
    }

    const cleanedBubbles = actions.isSilent
      ? []
      : actions.bubbles
          .map((bubble) => cleanModelReply(bubble.text, params.persona.name))
          .filter(Boolean)
          .flatMap((bubbleText) => splitBubbleTextForDelivery(bubbleText))

    const textDelivery = await deliverDirectReplyBubbles({
      session: params.session,
      bubbles: cleanedBubbles,
      quoteReply: scopeCfg.chat.quoteReply,
      multiBubbleDelayMs: scopeCfg.chat.multiBubbleDelayMs,
      supportsNativeFace: turnContext.supportsNativeFace,
      roster,
      ownOutbound: deps.runtime.ownOutbound,
    })

    let firstSentMessageId = textDelivery.firstSentMessageId
    let sentStickers: string[] = []
    if (!actions.isSilent && scopeCfg.chat.allowModelStickers && actions.stickers.length > 0 && deps.stickers) {
      const stickerDelivery = await deliverDirectReplyStickers({
        session: params.session,
        stickers: deps.stickers,
        stickerQueries: actions.stickers,
        hasSpokenText: cleanedBubbles.length > 0,
        initialMessageId: firstSentMessageId,
        ownOutbound: deps.runtime.ownOutbound,
      })
      firstSentMessageId = stickerDelivery.firstSentMessageId
      sentStickers = stickerDelivery.sentStickers
    }

    const hasSpoken = textDelivery.spokenMemoryChunks.length > 0 || sentStickers.length > 0
    if (hasSpoken && turnContext.lore) {
      deps.lorebook.commitScanResult(params.scopeId, turnContext.lore.activated)
    }

    const memorySummary = [
      ...textDelivery.spokenMemoryChunks,
      ...sentStickers.map((sticker) => `[发表情包:${sticker}]`),
      ...executedReactions.map((emoji) => `[贴表情:${emoji}]`),
    ]
      .filter(Boolean)
      .join(' ')

    if (memorySummary) {
      await observeBotSelfMessage({
        memory: deps.memory,
        scopeId: params.scopeId,
        groupName: params.groupName,
        selfId: params.session.selfId,
        personaName: params.persona.name,
        messageId: firstSentMessageId,
        content: memorySummary,
      })
    }
  } finally {
    await turnContext.stagedMedia?.cleanup()
  }
}
