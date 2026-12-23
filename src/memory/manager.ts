import { randomUUID } from 'node:crypto'
import type { AgyExecutor } from '../agy/types.js'
import {
  cleanIdentityString,
  extractWorkingMessageIdentity,
  getPreferredDisplayName,
} from '../bot/identity.js'
import { isSafeObjectKey, neutralizeActionTags } from '../utils/fs.js'
import { clamp, MS_PER_HOUR, MS_PER_MINUTE, roundTo } from '../utils/math.js'
import {
  affinityToWarmth,
  applyAffinityDeltaToProfile,
  buildMemberRelationshipView,
  computeEffectiveAffinity,
  computeFamiliarityIncrement,
  DEFAULT_PROFILE_AFFINITY,
  MAX_AFFINITY,
  MAX_RELATIONSHIP_NOTE_CHARS,
  MIN_AFFINITY,
  resolveProfileAffinity,
  warmthToAffinity,
  type MemberRelationshipView,
} from './affinity.js'
import {
  extractMemoriesFromConversation,
  type ExtractedMemoryDraft,
  type ExtractedProfileUpdate,
} from './extractor.js'
import {
  classifyClarity,
  computeEffectiveFamiliarity,
  computeInitialStabilityHours,
  computeRetrievability,
  createHazyGist,
  reinforceMemoryOnRecall,
} from './forgetting.js'
import {
  assessGlobalPromotionSafety,
  assessMemoryNodeForGlobal,
  AUTO_GLOBAL_PROMOTABLE_TYPES,
  type GlobalPrivacyAssessment,
} from './privacy-guard.js'
import {
  auditGlobalWorkspaceState,
  cleanStringList,
  evaluateGroupPromotionsOnState,
  isEligibleForLongTermPromotion,
  isProfileEligibleForGlobalPromotion,
  mergeMemberProfileCollections,
  mergeMemoryMetadata,
  mergeUniqueCaseInsensitive,
  promoteNodeToGlobalState,
  promoteProfileToGlobalState,
  sanitizeProfileForGlobalWorkspace,
  type GlobalWorkspaceAuditReport,
} from './promotion.js'
import {
  computeTokenSetOverlap,
  getMemorySummaryTokenSet,
  retrieveGroupMemories,
  tokenizeTextToSet,
} from './retriever.js'
import { MemoryStore, type GroupMemorySummary } from './store.js'
import {
  archiveMemoryNodes,
  clampMemoryText,
  createDefaultMemberProfile,
  enforceGroupMemoryCapacity,
  exportMemorySnapshot,
  importMemorySnapshot,
} from './snapshot.js'
import {
  GLOBAL_MEMORY_SCOPE,
  MEMORY_LIMITS,
  VALID_MEMORY_TYPES,
  type AffinityEventEntry,
  type ForgettingSweepReport,
  type GroupMemoryState,
  type MemberProfile,
  type MemoryClarity,
  type MemoryNode,
  type MemoryRecallResult,
  type MemorySystemConfig,
  type MemoryType,
  type PromotionReason,
  type RecalledMemoryItem,
  type WorkingMessage,
} from './types.js'
import { mergeGroupWorkspaceStates } from './workspace-merge.js'

export {
  assessGlobalPromotionSafety,
  assessMemoryNodeForGlobal,
  auditGlobalWorkspaceState,
  isEligibleForLongTermPromotion,
  isProfileEligibleForGlobalPromotion,
}
export type { GlobalPrivacyAssessment, GlobalWorkspaceAuditReport }

const DEFAULT_FLUSH_DEBOUNCE_MS = 1500
const CONSOLIDATE_DUPLICATE_SIMILARITY = 0.62
const CONSOLIDATE_MERGE_STABILITY_BOOST = 1.25
const DEFAULT_AI_PROMOTE_MIN_IMPORTANCE = 9
const MAX_AI_PROMOTIONS_PER_CONSOLIDATION = 1
const MIN_EXPLICIT_PARTICIPANT_MENTION_CHARS = 2
const DIRECT_SCOPE_PREFIX = 'direct:'
const MAX_ENTITY_RELATED_LINKS = 4
const GLOBAL_RECALL_BUDGET_RATIO = 0.45
const MIN_GLOBAL_RECALL_BUDGET = 200
const MAX_STABILITY_HOURS = 24 * 365
const MIN_STABILITY_HOURS = 6
const DEFAULT_TOUCH_FAMILIARITY = 5
const DEFAULT_PROFILE_FAMILIARITY = 10
const FLEDGLING_LOCAL_INTERACTION_THRESHOLD = 3
const DEFAULT_MANUAL_IMPORTANCE = 8
const DEFAULT_GLOBAL_IMPORTANCE = 9
const DEFAULT_RESTORED_IMPORTANCE = 7
const DEFAULT_MANUAL_VALENCE = 0.1
const DEFAULT_MANUAL_AROUSAL = 0.4
const CONSOLIDATE_REINFORCE_COOLDOWN_MS = 6 * MS_PER_HOUR

function selectUnconsolidatedMessages(state: GroupMemoryState): WorkingMessage[] {
  const buffer = state.workingBuffer
  if (buffer.length === 0) return []

  const lastId = state.lastConsolidatedMessageId
  if (lastId) {
    const idx = buffer.findIndex((msg) => msg.id === lastId)
    if (idx >= 0) {
      return buffer.slice(idx + 1)
    }
  }

  const lastTs = state.lastConsolidatedMessageTs
  if (typeof lastTs === 'number' && lastTs > 0) {
    return buffer.filter((msg) => msg.timestamp > lastTs)
  }

  return buffer
}

/** Default configuration for `GroupMemoryManager`. */
export const DEFAULT_MEMORY_CONFIG: MemorySystemConfig = {
  enabled: true,
  workingBufferSize: 24,
  consolidateThreshold: 12,
  consolidateCooldownMs: 3 * MS_PER_MINUTE,
  extractionMode: 'llm',
  vividThreshold: 0.6,
  hazyThreshold: 0.25,
  forgetThreshold: 0.08,
  forgettingRateMultiplier: 1.0,
  maxActiveMemoriesPerGroup: 180,
  maxRecalledMemories: 8,
  memoryPromptCharBudget: 1200,
  sweepIntervalMinutes: 30,
  globalPromotionEnabled: true,
  globalRecallEnabled: true,
  globalPrivacyGuardEnabled: true,
  allowDirectAutoPromotion: false,
  strictGlobalParticipantIsolation: true,
  aiPromotionMinImportance: DEFAULT_AI_PROMOTE_MIN_IMPORTANCE,
  allowInstantModelGlobalWrite: false,
  maxGlobalMemories: 120,
  maxRecalledGlobalMemories: 3,
  promotionMinImportance: 9,
  promotionMinEmotionalIntensity: 0.75,
  promotionMinRecalls: 4,
  promotionMinAgeHours: 96,
  promotionMinStabilityHours: 300,
  promotionMinFamiliarity: 80,
  promotionMinInteractions: 35,
}

function findRelatedMemoryIds(
  memories: MemoryNode[],
  draftEntities: string[],
  newMemoryId: string,
): string[] {
  const draftEntitySet = new Set(draftEntities.map((entity) => entity.toLowerCase()))
  if (draftEntitySet.size === 0) return []

  const relatedIds: string[] = []
  for (const existing of memories) {
    if (existing.supersededBy) continue
    const hasSharedEntity = existing.entities.some((entity) => draftEntitySet.has(entity.toLowerCase()))
    if (!hasSharedEntity) continue

    relatedIds.push(existing.id)
    existing.relatedIds = mergeUniqueCaseInsensitive(
      existing.relatedIds,
      [newMemoryId],
      MEMORY_LIMITS.maxMemoryRelatedIds,
    )
    if (relatedIds.length >= MAX_ENTITY_RELATED_LINKS) break
  }
  return relatedIds
}

/**
 * Coordinates isolated per-group working buffers, Ebbinghaus long-term memory consolidation,
 * member profile tracking, forgetting sweeps, workspace merging, and selective global promotion.
 */
export class GroupMemoryManager {
  private readonly store: MemoryStore
  private config: MemorySystemConfig
  private readonly consolidating = new Set<string>()
  private readonly executor?: AgyExecutor
  private readonly groupConfigResolver?: (scopeId: string) => MemorySystemConfig

  constructor(params: {
    dataDir: string | (() => Promise<string>)
    config?: Partial<MemorySystemConfig>
    executor?: AgyExecutor
    flushDebounceMs?: number
    resolveGroupConfig?: (scopeId: string) => MemorySystemConfig
  }) {
    this.config = { ...DEFAULT_MEMORY_CONFIG, ...params.config }
    this.store = new MemoryStore(params.dataDir, params.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS)
    this.executor = params.executor
    this.groupConfigResolver = params.resolveGroupConfig
  }

  /** Merges updated global defaults into the memory manager configuration. */
  updateConfig(next: Partial<MemorySystemConfig>): void {
    this.config = { ...this.config, ...next }
  }

  /** Resolves effective memory configuration for `scopeId` (respecting per-group overrides). */
  getConfig(scopeId?: string): Readonly<MemorySystemConfig> {
    if (scopeId && scopeId !== GLOBAL_MEMORY_SCOPE && this.groupConfigResolver) {
      return this.groupConfigResolver(scopeId)
    }
    return this.config
  }

  /** Loads and returns the persisted memory state for `groupId`. */
  async getState(groupId: string, groupName?: string): Promise<GroupMemoryState> {
    return this.store.load(groupId, groupName)
  }

  /** Loads and returns the cross-group Global Memory Workspace state. */
  async getGlobalState(): Promise<GroupMemoryState> {
    return this.store.loadGlobal()
  }

  /**
   * Passively observes every message in a group chat:
   * - Appends to short-term working memory ring buffer
   * - Updates member presence & familiarity
   * - Optionally triggers background consolidation when enough new messages have accumulated
   */
  async observeMessage(
    groupId: string,
    message: Omit<WorkingMessage, 'id'> & { id?: string },
    options: {
      groupName?: string
      autoConsolidate?: boolean
      isDirectInteraction?: boolean
      nowMs?: number
    } = {},
  ): Promise<{ triggeredConsolidation: boolean }> {
    const trimmedContent = message.content.trim()
    if (!trimmedContent) return { triggeredConsolidation: false }

    const cfg = this.getConfig(groupId)
    const nowMs = options.nowMs ?? message.timestamp ?? Date.now()
    const state = await this.store.load(groupId, options.groupName)
    const identity = extractWorkingMessageIdentity(message)

    const entry: WorkingMessage = {
      id: message.id ?? randomUUID().slice(0, 8),
      userId: identity.userId,
      userName: message.userName || getPreferredDisplayName(identity, identity.userId),
      ...(message.userNick !== undefined ? { userNick: cleanIdentityString(message.userNick) } : {}),
      ...(message.groupNick !== undefined ? { groupNick: cleanIdentityString(message.groupNick) } : {}),
      content: trimmedContent,
      timestamp: message.timestamp ?? nowMs,
      ...(message.isBot ? { isBot: true } : {}),
      ...(message.replyToUser ? { replyToUser: message.replyToUser } : {}),
      ...(message.replyToIdentity ? { replyToIdentity: message.replyToIdentity } : {}),
      ...(message.forwardIdentities?.length ? { forwardIdentities: message.forwardIdentities } : {}),
      ...(message.mentionedIdentities?.length ? { mentionedIdentities: message.mentionedIdentities } : {}),
    }

    state.workingBuffer.push(entry)
    if (state.workingBuffer.length > cfg.workingBufferSize) {
      state.workingBuffer = state.workingBuffer.slice(-cfg.workingBufferSize)
    }

    if (!entry.isBot && identity.userId) {
      state.unconsolidatedCount++
      this.touchMemberProfile(state, identity, entry.userName, nowMs, {
        contentLength: trimmedContent.length,
        isDirectInteraction: Boolean(options.isDirectInteraction || groupId.startsWith('direct:')),
      })
    }

    this.store.markDirty(groupId, 'passive')

    const shouldConsolidate =
      cfg.enabled &&
      options.autoConsolidate !== false &&
      state.unconsolidatedCount >= cfg.consolidateThreshold &&
      nowMs - state.lastConsolidatedAt >= cfg.consolidateCooldownMs &&
      !this.consolidating.has(groupId)

    if (shouldConsolidate) {
      void this.consolidate(groupId, { nowMs }).catch(() => {})
      return { triggeredConsolidation: true }
    }

    return { triggeredConsolidation: false }
  }

  private touchMemberProfile(
    state: GroupMemoryState,
    identity: { userId: string; userNick: string; groupNick: string },
    fallbackDisplayName: string,
    nowMs: number,
    options: { contentLength?: number; isDirectInteraction?: boolean } = {},
  ): void {
    const userId = identity.userId
    if (!isSafeObjectKey(userId)) return
    const displayName = getPreferredDisplayName(identity, fallbackDisplayName || userId)
    const profile = Object.hasOwn(state.profiles, userId) ? state.profiles[userId] : undefined
    if (!profile) {
      state.profiles[userId] = createDefaultMemberProfile({
        userId,
        displayName,
        userNick: identity.userNick || undefined,
        groupNick: identity.groupNick || undefined,
        familiarity: DEFAULT_TOUCH_FAMILIARITY,
        interactionCount: 1,
        nowMs,
      })
      return
    }

    const retiredNames: string[] = []
    if (identity.userNick && profile.userNick && identity.userNick !== profile.userNick) {
      retiredNames.push(profile.userNick)
    }
    if (identity.groupNick && profile.groupNick && identity.groupNick !== profile.groupNick) {
      retiredNames.push(profile.groupNick)
    }
    if (
      displayName &&
      profile.displayName &&
      displayName !== profile.displayName &&
      profile.displayName !== userId
    ) {
      retiredNames.push(profile.displayName)
    }

    if (identity.userNick) profile.userNick = identity.userNick
    if (identity.groupNick) profile.groupNick = identity.groupNick
    if (displayName) profile.displayName = displayName

    if (retiredNames.length > 0) {
      const activeNames = new Set(
        [profile.userId, profile.displayName, profile.userNick, profile.groupNick]
          .filter((name): name is string => Boolean(name))
          .map((name) => name.toLowerCase()),
      )
      const toArchive = retiredNames.filter((name) => !activeNames.has(name.toLowerCase()))
      if (toArchive.length > 0) {
        profile.aliases = mergeUniqueCaseInsensitive(
          profile.aliases,
          toArchive,
          MEMORY_LIMITS.maxProfileAliases,
        )
      }
    }

    const effective = computeEffectiveFamiliarity(profile.familiarity, profile.lastSeenAt, nowMs)
    const gain = computeFamiliarityIncrement({
      effectiveFamiliarity: effective,
      lastTouchAt: profile.lastFamiliarityTouchAt ?? profile.lastSeenAt,
      nowMs,
      contentLength: options.contentLength ?? 12,
      isDirectInteraction: options.isDirectInteraction,
    })
    profile.familiarity = Math.min(100, roundTo(effective + gain, 1))
    profile.lastFamiliarityTouchAt = nowMs
    profile.interactionCount++
    profile.lastSeenAt = nowMs
    profile.updatedAt = nowMs
  }

  private reinforceMemoriesById(
    state: GroupMemoryState,
    groupId: string,
    recalledIds: Set<string>,
    nowMs: number,
    rateMultiplier: number,
  ): boolean {
    if (recalledIds.size === 0) return false
    state.memories = state.memories.map((memory) =>
      recalledIds.has(memory.id) ? reinforceMemoryOnRecall(memory, nowMs, rateMultiplier) : memory,
    )
    this.store.markDirty(groupId)
    return true
  }

  private isGlobalMemoryAllowedInWorkspace(params: {
    memory: MemoryNode
    targetGroupId: string
    activeUserSet: ReadonlySet<string>
    localMemberSet: ReadonlySet<string>
    normalizedQuery: string
    globalProfiles: Record<string, MemberProfile>
    cfg: Readonly<MemorySystemConfig>
  }): boolean {
    const { memory, targetGroupId, activeUserSet, localMemberSet, normalizedQuery, globalProfiles, cfg } = params
    const isFromOtherWorkspace = Boolean(memory.sourceGroupId && memory.sourceGroupId !== targetGroupId)

    // Defense-in-depth privacy check: even if legacy global.json contains sensitive/DM data from another scope,
    // never leak it across workspaces when privacy guard is enabled.
    if (cfg.globalPrivacyGuardEnabled !== false && isFromOtherWorkspace) {
      const assessment = assessMemoryNodeForGlobal(memory, {
        allowDirectSource: Boolean(cfg.allowDirectAutoPromotion),
        isManual: memory.promotionReason === 'manual',
      })
      if (assessment.severity === 'block_privacy') {
        return false
      }
    }

    // Participant-scoped isolation: memories about specific people from another workspace should only
    // surface when at least one participant is speaking, belongs to this workspace, or is explicitly asked about.
    if (
      cfg.strictGlobalParticipantIsolation !== false &&
      memory.participants.length > 0 &&
      memory.sourceGroupId !== targetGroupId
    ) {
      for (const userId of memory.participants) {
        if (activeUserSet.has(userId) || localMemberSet.has(userId)) {
          return true
        }
        if (
          userId.length >= MIN_EXPLICIT_PARTICIPANT_MENTION_CHARS &&
          normalizedQuery.includes(userId.toLowerCase())
        ) {
          return true
        }
        const globalProfile = globalProfiles[userId]
        const candidateNames = [
          globalProfile?.displayName,
          globalProfile?.userNick,
          ...(globalProfile?.aliases ?? []),
        ]
        if (
          candidateNames.some(
            (name) =>
              Boolean(name) &&
              name!.trim().length >= MIN_EXPLICIT_PARTICIPANT_MENTION_CHARS &&
              normalizedQuery.includes(name!.trim().toLowerCase()),
          )
        ) {
          return true
        }
      }
      for (const name of memory.participantNames) {
        const trimmed = name.trim().toLowerCase()
        if (trimmed.length >= MIN_EXPLICIT_PARTICIPANT_MENTION_CHARS && normalizedQuery.includes(trimmed)) {
          return true
        }
      }
      return false
    }

    return true
  }

  private async recallGlobalForContext(
    params: {
      groupId: string
      queryText: string
      activeUserIds: string[]
      reinforce?: boolean
    },
    localState: GroupMemoryState,
    localResult: MemoryRecallResult,
    cfg: Readonly<MemorySystemConfig>,
    nowMs: number,
  ): Promise<{
    globalVivid: RecalledMemoryItem[]
    globalHazy: RecalledMemoryItem[]
    globalProfiles: MemberProfile[]
  }> {
    if (cfg.globalRecallEnabled === false || cfg.maxRecalledGlobalMemories <= 0) {
      return { globalVivid: [], globalHazy: [], globalProfiles: [] }
    }

    const globalState = await this.store.loadGlobal()
    if (globalState.memories.length === 0 && Object.keys(globalState.profiles).length === 0) {
      return { globalVivid: [], globalHazy: [], globalProfiles: [] }
    }

    const activeUserSet = new Set(params.activeUserIds)
    const localMemberSet = new Set(Object.keys(localState.profiles))
    const normalizedQuery = params.queryText.toLowerCase().trim()
    const eligibleGlobalMemories = globalState.memories.filter((memory) =>
      this.isGlobalMemoryAllowedInWorkspace({
        memory,
        targetGroupId: params.groupId,
        activeUserSet,
        localMemberSet,
        normalizedQuery,
        globalProfiles: globalState.profiles,
        cfg,
      }),
    )

    const globalCfg: MemorySystemConfig = {
      ...cfg,
      maxRecalledMemories: Math.max(1, cfg.maxRecalledGlobalMemories),
      memoryPromptCharBudget: Math.max(
        MIN_GLOBAL_RECALL_BUDGET,
        Math.round(cfg.memoryPromptCharBudget * GLOBAL_RECALL_BUDGET_RATIO),
      ),
    }

    const globalRecalled = retrieveGroupMemories({
      state: { ...globalState, memories: eligibleGlobalMemories },
      queryText: params.queryText,
      activeUserIds: params.activeUserIds,
      config: globalCfg,
      nowMs,
    })

    const localRecalledIds = new Set<string>([
      ...localResult.vivid.map((item) => item.memory.id),
      ...localResult.hazy.map((item) => item.memory.id),
      ...localResult.reactivated.map((item) => item.memory.id),
    ])
    const localSummaryTokenSets = [
      ...localResult.vivid.map((item) => getMemorySummaryTokenSet(item.memory)),
      ...localResult.hazy.map((item) => getMemorySummaryTokenSet(item.memory)),
    ]

    const isDuplicateOfLocal = (item: RecalledMemoryItem): boolean => {
      if (
        item.memory.sourceGroupId === params.groupId &&
        item.memory.sourceMemoryId &&
        localRecalledIds.has(item.memory.sourceMemoryId)
      ) {
        return true
      }
      const itemTokens = getMemorySummaryTokenSet(item.memory)
      return localSummaryTokenSets.some(
        (tokens) =>
          computeTokenSetOverlap(tokens, itemTokens) >= MEMORY_LIMITS.globalDuplicateSimilarity,
      )
    }

    const globalVivid = [...globalRecalled.vivid, ...globalRecalled.reactivated].filter(
      (item) => !isDuplicateOfLocal(item),
    )
    const globalHazy = globalRecalled.hazy.filter((item) => !isDuplicateOfLocal(item))
    const localProfileById = new Map(localResult.profiles.map((profile) => [profile.userId, profile]))
    const enforcePrivacy = cfg.globalPrivacyGuardEnabled !== false
    // Surface global acquaintance profiles both when absent locally AND when the local profile
    // is still fledgling (<= 3 interactions) so close friends are still recognized in new groups,
    // while stripping group-local cards and any legacy unsafe snippets on the fly.
    const globalProfiles = globalRecalled.profiles
      .filter((profile) => {
        const localProfile = localProfileById.get(profile.userId)
        return !localProfile || localProfile.interactionCount <= FLEDGLING_LOCAL_INTERACTION_THRESHOLD
      })
      .map((profile) => {
        if (!enforcePrivacy) return profile
        const safe = sanitizeProfileForGlobalWorkspace(profile, true)
        return {
          ...profile,
          displayName: safe.displayName,
          ...(safe.userNick ? { userNick: safe.userNick } : { userNick: undefined }),
          groupNick: undefined,
          aliases: safe.aliases,
          traits: safe.traits,
          interests: safe.interests,
          notableFacts: safe.notableFacts,
          relationshipNote: safe.relationshipNote,
          recentAffinityEvents: safe.recentAffinityEvents,
        }
      })

    if (params.reinforce !== false) {
      const globalRecalledIds = new Set<string>([
        ...globalVivid.map((item) => item.memory.id),
        ...globalHazy.map((item) => item.memory.id),
      ])
      this.reinforceMemoriesById(
        globalState,
        GLOBAL_MEMORY_SCOPE,
        globalRecalledIds,
        nowMs,
        cfg.forgettingRateMultiplier,
      )
    }

    return { globalVivid, globalHazy, globalProfiles }
  }

  /**
   * Retrieves relevant vivid, hazy, and cue-reactivated dormant memories for a group turn
   * STRICTLY from that group's isolated workspace, plus matching promoted memories from the
   * Global Memory Workspace (never leaking memories from other groups).
   */
  async recallForContext(params: {
    groupId: string
    queryText: string
    activeUserIds: string[]
    nowMs?: number
    reinforce?: boolean
    includeGlobal?: boolean
  }): Promise<MemoryRecallResult> {
    const cfg = this.getConfig(params.groupId)
    if (!cfg.enabled) {
      return {
        vivid: [],
        hazy: [],
        reactivated: [],
        profiles: [],
        groupCulture: [],
        globalVivid: [],
        globalHazy: [],
        globalProfiles: [],
      }
    }

    const nowMs = params.nowMs ?? Date.now()
    const state = await this.store.load(params.groupId)
    const localResult = retrieveGroupMemories({
      state,
      queryText: params.queryText,
      activeUserIds: params.activeUserIds,
      config: cfg,
      nowMs,
    })

    if (params.reinforce !== false) {
      const recalledIds = new Set<string>([
        ...localResult.vivid.map((item) => item.memory.id),
        ...localResult.hazy.map((item) => item.memory.id),
        ...localResult.reactivated.map((item) => item.memory.id),
      ])
      const didReinforce = this.reinforceMemoriesById(
        state,
        params.groupId,
        recalledIds,
        nowMs,
        cfg.forgettingRateMultiplier,
      )
      if (didReinforce && params.groupId !== GLOBAL_MEMORY_SCOPE && cfg.globalPromotionEnabled) {
        await this.evaluateGlobalPromotions(params.groupId, nowMs)
      }
    }

    if (
      params.includeGlobal === false ||
      cfg.globalRecallEnabled === false ||
      params.groupId === GLOBAL_MEMORY_SCOPE
    ) {
      return {
        ...localResult,
        globalVivid: [],
        globalHazy: [],
        globalProfiles: [],
      }
    }

    const globalSection = await this.recallGlobalForContext(params, state, localResult, cfg, nowMs)
    return { ...localResult, ...globalSection }
  }

  private applyExtractedMemories(
    state: GroupMemoryState,
    groupId: string,
    drafts: ExtractedMemoryDraft[],
    cfg: Readonly<MemorySystemConfig>,
    nowMs: number,
  ): {
    added: number
    merged: number
    superseded: number
    aiPromoteCandidateIds: string[]
  } {
    let added = 0
    let merged = 0
    let superseded = 0
    const newlyCreatedIds: string[] = []
    const aiPromoteCandidates: Array<{ id: string; score: number }> = []
    const aiMinImportance = cfg.aiPromotionMinImportance ?? DEFAULT_AI_PROMOTE_MIN_IMPORTANCE
    const isDirectBlocked = !cfg.allowDirectAutoPromotion && groupId.startsWith(DIRECT_SCOPE_PREFIX)
    const enforcePrivacy = cfg.globalPrivacyGuardEnabled !== false

    for (const draft of drafts) {
      const boundedSummary = clampMemoryText(draft.summary, MEMORY_LIMITS.maxSummaryChars)
      const boundedGist = draft.gist ? clampMemoryText(draft.gist, MEMORY_LIMITS.maxGistChars) : undefined

      // Check explicit contradiction superseding BEFORE fuzzy deduplication so high-similarity
      // updates (e.g. "switched from coffee to oolong tea") properly supersede the old memory.
      const supersededTarget = draft.supersedesMemoryId
        ? state.memories.find((memory) => memory.id === draft.supersedesMemoryId && !memory.supersededBy)
        : undefined

      const draftTokens = supersededTarget ? undefined : tokenizeTextToSet(boundedSummary)
      const existingMatch = supersededTarget
        ? undefined
        : state.memories.find(
            (memory) =>
              !memory.supersededBy &&
              computeTokenSetOverlap(getMemorySummaryTokenSet(memory), draftTokens!) >=
                CONSOLIDATE_DUPLICATE_SIMILARITY,
          )

      if (existingMatch) {
        // Avoid runaway stability inflation when consolidation encounters overlapping context
        // within a short window; only reinforce after a meaningful cooldown interval.
        if (nowMs - existingMatch.lastRecalledAt >= CONSOLIDATE_REINFORCE_COOLDOWN_MS) {
          const reinforced = reinforceMemoryOnRecall(existingMatch, nowMs, cfg.forgettingRateMultiplier)
          existingMatch.stabilityHours = Math.max(
            reinforced.stabilityHours,
            existingMatch.stabilityHours * CONSOLIDATE_MERGE_STABILITY_BOOST,
          )
          existingMatch.lastRecalledAt = nowMs
          existingMatch.recallCount = reinforced.recallCount
        }
        existingMatch.importance = Math.max(existingMatch.importance, draft.importance)
        mergeMemoryMetadata(existingMatch, {
          entities: draft.entities,
          participants: draft.participantIds,
          participantNames: draft.participantNames,
        })
        merged++
        continue
      }

      const id = `mem_${randomUUID().slice(0, 8)}`
      if (supersededTarget) {
        supersededTarget.supersededBy = id
        superseded++
      }

      const safetyAssessment =
        enforcePrivacy && groupId !== GLOBAL_MEMORY_SCOPE
          ? assessGlobalPromotionSafety({
              summary: boundedSummary,
              gist: boundedGist,
              entities: draft.entities,
              type: draft.type,
              sourceGroupId: groupId,
              allowDirectSource: Boolean(cfg.allowDirectAutoPromotion),
              isManual: false,
            })
          : undefined

      const isSafeForAutoGlobal = !safetyAssessment || safetyAssessment.allowedForAuto
      const effectiveAllowGlobal =
        !isSafeForAutoGlobal || isDirectBlocked
          ? false
          : draft.promoteToGlobal

      const relatedIds = findRelatedMemoryIds(state.memories, draft.entities, id)
      const node: MemoryNode = {
        id,
        groupId,
        scope: groupId === GLOBAL_MEMORY_SCOPE ? 'global' : 'group',
        ...(effectiveAllowGlobal !== undefined ? { allowGlobalPromotion: effectiveAllowGlobal } : {}),
        type: draft.type,
        summary: boundedSummary,
        gist: boundedGist ?? createHazyGist(boundedSummary, draft.entities, draft.participantNames),
        participants: draft.participantIds,
        participantNames: draft.participantNames,
        entities: draft.entities,
        importance: draft.importance,
        emotionalValence: draft.emotionalValence,
        emotionalArousal: draft.emotionalArousal,
        stabilityHours: computeInitialStabilityHours({
          type: draft.type,
          importance: draft.importance,
          emotionalArousal: draft.emotionalArousal,
          emotionalValence: draft.emotionalValence,
        }),
        createdAt: nowMs,
        lastRecalledAt: nowMs,
        recallCount: 0,
        isPinned: false,
        relatedIds,
      }
      state.memories.push(node)
      newlyCreatedIds.push(id)
      if (
        draft.promoteToGlobal &&
        !isDirectBlocked &&
        isSafeForAutoGlobal &&
        AUTO_GLOBAL_PROMOTABLE_TYPES.has(draft.type) &&
        draft.importance >= aiMinImportance
      ) {
        aiPromoteCandidates.push({
          id,
          score: draft.importance * 10 + draft.emotionalArousal + Math.abs(draft.emotionalValence),
        })
      }
      added++
    }

    if (newlyCreatedIds.length > 1) {
      const createdById = new Map(
        state.memories
          .filter((memory) => newlyCreatedIds.includes(memory.id))
          .map((memory) => [memory.id, memory]),
      )
      for (const id of newlyCreatedIds) {
        const node = createdById.get(id)
        if (!node) continue
        node.relatedIds = mergeUniqueCaseInsensitive(
          node.relatedIds,
          newlyCreatedIds.filter((otherId) => otherId !== id),
          MEMORY_LIMITS.maxMemoryRelatedIds,
        )
      }
    }

    const aiPromoteCandidateIds = aiPromoteCandidates
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_AI_PROMOTIONS_PER_CONSOLIDATION)
      .map((entry) => entry.id)

    return { added, merged, superseded, aiPromoteCandidateIds }
  }

  private applyExtractedProfileUpdates(
    state: GroupMemoryState,
    updates: ExtractedProfileUpdate[],
    nowMs: number,
  ): number {
    let profilesUpdated = 0
    for (const update of updates) {
      const userId = cleanIdentityString(update.userId)
      if (!userId) continue

      let profile = state.profiles[userId]
      if (!profile) {
        profile = createDefaultMemberProfile({
          userId,
          displayName: update.groupNick || update.userNick || update.displayName || userId,
          userNick: update.userNick,
          groupNick: update.groupNick,
          familiarity: DEFAULT_PROFILE_FAMILIARITY,
          interactionCount: 1,
          nowMs,
        })
        state.profiles[userId] = profile
      } else {
        if (update.userNick && !profile.userNick) profile.userNick = update.userNick
        if (update.groupNick && !profile.groupNick) profile.groupNick = update.groupNick
      }

      mergeMemberProfileCollections(profile, {
        traits: update.addTraits,
        interests: update.addInterests,
        notableFacts: update.addFacts,
      })
      const rawAffinityDelta =
        typeof update.affinityDelta === 'number' && Number.isFinite(update.affinityDelta) && update.affinityDelta !== 0
          ? update.affinityDelta
          : typeof update.warmthDelta === 'number' && Number.isFinite(update.warmthDelta) && update.warmthDelta !== 0
            ? roundTo(update.warmthDelta * 50, 1)
            : 0
      if (rawAffinityDelta !== 0) {
        applyAffinityDeltaToProfile({
          profile,
          rawDelta: rawAffinityDelta,
          source: 'consolidation',
          reason: update.affinityReason || '近期互动印象更新',
          nowMs,
        })
      }
      if (update.relationshipNote?.trim()) {
        profile.relationshipNote = neutralizeActionTags(update.relationshipNote.trim()).slice(
          0,
          MAX_RELATIONSHIP_NOTE_CHARS,
        )
      }
      profile.updatedAt = nowMs
      profilesUpdated++
    }
    return profilesUpdated
  }

  private async runPostConsolidationPromotions(
    groupId: string,
    aiPromoteCandidateIds: string[],
    nowMs: number,
  ): Promise<number> {
    let promotedCount = 0
    for (const memoryId of aiPromoteCandidateIds) {
      const promoted = await this.promoteMemoryToGlobal(groupId, memoryId, 'ai_essential', nowMs)
      if (promoted) promotedCount++
    }
    const autoPromoted = await this.evaluateGlobalPromotions(groupId, nowMs)
    return promotedCount + autoPromoted.memoriesPromoted
  }

  /**
   * Consolidates recent working buffer messages into long-term episodic/semantic memories,
   * merges near-duplicates, resolves superseded contradictions, links associative edges,
   * and updates member impression profiles.
   */
  async consolidate(
    groupId: string,
    options: { nowMs?: number; forceMode?: 'llm' | 'heuristic' } = {},
  ): Promise<{
    added: number
    merged: number
    superseded: number
    profilesUpdated: number
    promotedToGlobal: number
  }> {
    if (this.consolidating.has(groupId)) {
      return { added: 0, merged: 0, superseded: 0, profilesUpdated: 0, promotedToGlobal: 0 }
    }
    this.consolidating.add(groupId)
    const nowMs = options.nowMs ?? Date.now()
    const cfg = this.getConfig(groupId)

    try {
      const startEpoch = this.store.getScopeEpoch(groupId)
      const state = await this.store.load(groupId)
      const freshMessages = selectUnconsolidatedMessages(state)
      if (freshMessages.length === 0) {
        return { added: 0, merged: 0, superseded: 0, profilesUpdated: 0, promotedToGlobal: 0 }
      }

      const extraction = await extractMemoriesFromConversation({
        mode: options.forceMode ?? cfg.extractionMode,
        executor: this.executor,
        model: cfg.extractionModel,
        scopeId: groupId,
        messages: freshMessages,
        existingMemories: state.memories.filter((memory) => !memory.supersededBy),
        profiles: state.profiles,
      })

      // Abort commit if this workspace was deleted, reset, or replaced while LLM extraction was in flight.
      if (this.store.getScopeEpoch(groupId) !== startEpoch) {
        return { added: 0, merged: 0, superseded: 0, profilesUpdated: 0, promotedToGlobal: 0 }
      }

      const { added, merged, superseded, aiPromoteCandidateIds } = this.applyExtractedMemories(
        state,
        groupId,
        extraction.memories,
        cfg,
        nowMs,
      )
      const profilesUpdated = this.applyExtractedProfileUpdates(state, extraction.profileUpdates, nowMs)

      if (extraction.groupCultureAdditions.length > 0) {
        state.groupCulture = mergeUniqueCaseInsensitive(
          state.groupCulture,
          extraction.groupCultureAdditions,
          MEMORY_LIMITS.maxGroupCultureNotes,
        )
      }

      const newestProcessed = freshMessages[freshMessages.length - 1]
      state.lastConsolidatedMessageTs = Math.max(
        state.lastConsolidatedMessageTs ?? 0,
        newestProcessed.timestamp,
      )
      if (newestProcessed.id) {
        state.lastConsolidatedMessageId = newestProcessed.id
      }
      state.unconsolidatedCount = 0
      state.lastConsolidatedAt = nowMs

      this.enforceCapacity(state, nowMs)
      this.store.markDirty(groupId)

      const promotedToGlobal =
        groupId !== GLOBAL_MEMORY_SCOPE && cfg.globalPromotionEnabled
          ? await this.runPostConsolidationPromotions(groupId, aiPromoteCandidateIds, nowMs)
          : 0

      return { added, merged, superseded, profilesUpdated, promotedToGlobal }
    } finally {
      this.consolidating.delete(groupId)
    }
  }

  private enforceCapacity(
    state: GroupMemoryState,
    nowMs: number,
    protectedIds?: ReadonlySet<string>,
  ): void {
    enforceGroupMemoryCapacity({
      state,
      globalConfig: this.config,
      groupConfig: this.getConfig(state.groupId),
      nowMs,
      protectedIds,
    })
  }

  /**
   * Executes a realistic forgetting curve sweep:
   * archives memories whose retrievability has decayed below `forgetThreshold`.
   */
  async runForgettingSweep(groupId: string, nowMs = Date.now()): Promise<ForgettingSweepReport> {
    const cfg = this.getConfig(groupId)
    const state = await this.store.load(groupId)
    let vivid = 0
    let hazy = 0
    let dormant = 0

    const remaining: MemoryNode[] = []
    const newlyForgottenNodes: MemoryNode[] = []

    for (const memory of state.memories) {
      const retrievability = computeRetrievability(memory, nowMs, cfg.forgettingRateMultiplier)
      const clarity = classifyClarity(retrievability, cfg)
      if (clarity === 'forgotten' && !memory.isPinned) {
        newlyForgottenNodes.push(memory)
        continue
      }
      remaining.push(memory)
      if (clarity === 'vivid') vivid++
      else if (clarity === 'hazy') hazy++
      else dormant++
    }

    if (newlyForgottenNodes.length > 0) {
      state.memories = remaining
      archiveMemoryNodes(state, newlyForgottenNodes, nowMs)
      this.store.markDirty(groupId)
    }

    return {
      groupId,
      vivid,
      hazy,
      dormant,
      newlyForgotten: newlyForgottenNodes.length,
      totalRemaining: remaining.length,
    }
  }

  /**
   * Promotes a specific memory node from a group workspace into the Global Memory Workspace
   * with full privacy & workspace-boundary screening, returning a structured outcome.
   */
  async promoteMemoryToGlobalChecked(
    sourceGroupId: string,
    memoryId: string,
    reason: PromotionReason = 'manual',
    nowMs = Date.now(),
    options: { force?: boolean } = {},
  ): Promise<
    | { ok: true; node: MemoryNode; assessment: GlobalPrivacyAssessment }
    | { ok: false; reason: 'not_found' | 'blocked_privacy' | 'blocked_scope'; assessment?: GlobalPrivacyAssessment }
  > {
    if (sourceGroupId === GLOBAL_MEMORY_SCOPE) {
      return { ok: false, reason: 'not_found' }
    }
    const sourceState = await this.store.load(sourceGroupId)
    const sourceNode = sourceState.memories.find(
      (memory) => memory.id === memoryId && !memory.supersededBy,
    )
    if (!sourceNode) return { ok: false, reason: 'not_found' }

    const cfg = this.getConfig(sourceGroupId)
    const isManual = reason === 'manual'
    const assessment = assessMemoryNodeForGlobal(sourceNode, {
      sourceGroupIdOverride: sourceGroupId,
      allowDirectSource: Boolean(cfg.allowDirectAutoPromotion),
      isManual,
    })

    if (cfg.globalPrivacyGuardEnabled !== false && !options.force) {
      if (isManual) {
        if (!assessment.allowedForManualWithoutForce) {
          return { ok: false, reason: 'blocked_privacy', assessment }
        }
      } else if (!assessment.allowedForAuto) {
        return {
          ok: false,
          reason: assessment.severity === 'block_privacy' ? 'blocked_privacy' : 'blocked_scope',
          assessment,
        }
      }
    }

    const globalState = await this.store.loadGlobal()
    const { promotedNode, wasCreated } = promoteNodeToGlobalState({
      sourceGroupId,
      sourceNode,
      globalState,
      reason,
      nowMs,
    })

    if (wasCreated) this.enforceCapacity(globalState, nowMs)
    this.store.markDirty(sourceGroupId)
    this.store.markDirty(GLOBAL_MEMORY_SCOPE)
    return { ok: true, node: promotedNode, assessment }
  }

  /**
   * Promotes a specific memory node from a group workspace into the Global Memory Workspace.
   * Deduplicates against existing global memories, applies privacy screening, and marks provenance cleanly.
   */
  async promoteMemoryToGlobal(
    sourceGroupId: string,
    memoryId: string,
    reason: PromotionReason = 'manual',
    nowMs = Date.now(),
    options: { force?: boolean } = {},
  ): Promise<MemoryNode | undefined> {
    const result = await this.promoteMemoryToGlobalChecked(sourceGroupId, memoryId, reason, nowMs, options)
    return result.ok ? result.node : undefined
  }

  /**
   * Promotes a deeply familiar group member's core impression into the Global Memory Workspace,
   * stripping group-local cards (`groupNick`) and privacy/group-bound facts.
   */
  async promoteProfileToGlobal(
    sourceGroupId: string,
    userId: string,
    nowMs = Date.now(),
  ): Promise<MemberProfile | undefined> {
    if (sourceGroupId === GLOBAL_MEMORY_SCOPE) return undefined
    const sourceState = await this.store.load(sourceGroupId)
    const sourceProfile = sourceState.profiles[userId]
    if (!sourceProfile) return undefined

    const cfg = this.getConfig(sourceGroupId)
    const globalState = await this.store.loadGlobal()
    const promoted = promoteProfileToGlobalState(
      sourceProfile,
      globalState,
      nowMs,
      cfg.globalPrivacyGuardEnabled !== false,
    )
    this.store.markDirty(GLOBAL_MEMORY_SCOPE)
    return promoted
  }

  /**
   * Audits all memories and profiles currently stored inside `__global__` for privacy risks,
   * DM leaks, single-group chatter, or un-sanitized group card names.
   */
  async auditGlobalMemories(): Promise<GlobalWorkspaceAuditReport> {
    const globalState = await this.store.loadGlobal()
    return auditGlobalWorkspaceState(globalState, this.config)
  }

  /**
   * Archives unsafe memories out of `__global__` and sanitizes global member profiles
   * (removing `groupNick` and privacy/group-scoped snippets) to remediate historical leakage.
   */
  async pruneUnsafeGlobalMemories(
    options: {
      includeScopeRisks?: boolean
      includePinned?: boolean
      sanitizeProfiles?: boolean
      nowMs?: number
    } = {},
  ): Promise<{
    archivedMemories: number
    sanitizedProfiles: number
    reportBefore: GlobalWorkspaceAuditReport
  }> {
    const nowMs = options.nowMs ?? Date.now()
    const globalState = await this.store.loadGlobal()
    const reportBefore = auditGlobalWorkspaceState(globalState, this.config)

    const idsToArchive = new Set<string>()
    for (const item of reportBefore.privacyRiskMemories) {
      if (!item.isPinned || options.includePinned) {
        idsToArchive.add(item.memoryId)
      }
    }
    if (options.includeScopeRisks) {
      for (const item of reportBefore.scopeRiskMemories) {
        if (!item.isPinned || options.includePinned) {
          idsToArchive.add(item.memoryId)
        }
      }
    }

    let archivedMemories = 0
    if (idsToArchive.size > 0) {
      const removedNodes: MemoryNode[] = []
      const keptNodes: MemoryNode[] = []
      for (const node of globalState.memories) {
        if (idsToArchive.has(node.id)) {
          removedNodes.push(node)
        } else {
          keptNodes.push(node)
        }
      }
      globalState.memories = keptNodes
      for (const removed of removedNodes) {
        this.removeDanglingMemoryLinks(globalState.memories, removed.id)
      }
      archiveMemoryNodes(globalState, removedNodes, nowMs)
      archivedMemories = removedNodes.length
    }

    let sanitizedProfiles = 0
    if (options.sanitizeProfiles !== false) {
      const issueUserIds = new Set(reportBefore.profileIssues.map((issue) => issue.userId))
      for (const userId of issueUserIds) {
        const profile = globalState.profiles[userId]
        if (!profile) continue
        const safe = sanitizeProfileForGlobalWorkspace(profile, true)
        profile.displayName = safe.displayName
        if (safe.userNick) profile.userNick = safe.userNick
        else delete profile.userNick
        delete profile.groupNick
        profile.aliases = safe.aliases
        profile.traits = safe.traits
        profile.interests = safe.interests
        profile.notableFacts = safe.notableFacts
        if (safe.relationshipNote) profile.relationshipNote = safe.relationshipNote
        else delete profile.relationshipNote
        if (safe.recentAffinityEvents) profile.recentAffinityEvents = safe.recentAffinityEvents
        else delete profile.recentAffinityEvents
        profile.updatedAt = nowMs
        sanitizedProfiles++
      }
    }

    if (archivedMemories > 0 || sanitizedProfiles > 0) {
      this.store.markDirty(GLOBAL_MEMORY_SCOPE)
    }

    return { archivedMemories, sanitizedProfiles, reportBefore }
  }

  /**
   * Scans a group workspace for long-term very strong memories & member impressions
   * that meet strict thresholds and automatically promotes them to the Global Memory Workspace.
   */
  async evaluateGlobalPromotions(
    groupId: string,
    nowMs = Date.now(),
  ): Promise<{ memoriesPromoted: number; profilesPromoted: number }> {
    const cfg = this.getConfig(groupId)
    if (groupId === GLOBAL_MEMORY_SCOPE || !cfg.globalPromotionEnabled) {
      return { memoriesPromoted: 0, profilesPromoted: 0 }
    }

    const [sourceState, globalState] = await Promise.all([
      this.store.load(groupId),
      this.store.loadGlobal(),
    ])

    const outcome = evaluateGroupPromotionsOnState({
      sourceGroupId: groupId,
      sourceState,
      globalState,
      config: cfg,
      nowMs,
    })

    if (outcome.hasCreatedGlobalMemory) this.enforceCapacity(globalState, nowMs)
    if (outcome.didTouchSource) this.store.markDirty(groupId)
    if (outcome.didTouchGlobal) this.store.markDirty(GLOBAL_MEMORY_SCOPE)

    return {
      memoriesPromoted: outcome.memoriesPromoted,
      profilesPromoted: outcome.profilesPromoted,
    }
  }

  /** Directly inserts a memory into the Global Memory Workspace with durable initial stability. */
  async addGlobalMemory(params: {
    summary: string
    type?: MemoryType
    importance?: number
    isPinned?: boolean
    participants?: string[]
    participantNames?: string[]
    entities?: string[]
    sourceGroupId?: string
    promotionReason?: PromotionReason
    nowMs?: number
  }): Promise<MemoryNode> {
    const node = await this.addManualMemory({
      groupId: GLOBAL_MEMORY_SCOPE,
      summary: params.summary,
      type: params.type ?? 'fact',
      importance: params.importance ?? DEFAULT_GLOBAL_IMPORTANCE,
      isPinned: params.isPinned ?? false,
      participants: params.participants,
      participantNames: params.participantNames,
      entities: params.entities,
      nowMs: params.nowMs,
    })
    node.scope = 'global'
    node.sourceGroupId = params.sourceGroupId
    node.promotionReason = params.promotionReason ?? 'manual'
    node.promotedAt = params.nowMs ?? Date.now()
    node.stabilityHours = Math.max(node.stabilityHours, MEMORY_LIMITS.globalPromotionMinStabilityHours)
    this.store.markDirty(GLOBAL_MEMORY_SCOPE)
    return node
  }

  /** Lists all active memories in the Global Memory Workspace ordered by retrievability. */
  async listGlobalMemories(nowMs = Date.now()) {
    return this.listMemories(GLOBAL_MEMORY_SCOPE, nowMs)
  }

  /** Lists all member profiles stored in the Global Memory Workspace. */
  async listGlobalProfiles(): Promise<MemberProfile[]> {
    return this.listMemberProfiles(GLOBAL_MEMORY_SCOPE)
  }

  /** Pins or unpins a memory inside the Global Memory Workspace. */
  async pinGlobalMemory(memoryId: string, isPinned = true): Promise<boolean> {
    return this.pinMemory(GLOBAL_MEMORY_SCOPE, memoryId, isPinned)
  }

  /** Archives (forgets) a memory inside the Global Memory Workspace. */
  async forgetGlobalMemory(memoryId: string, nowMs = Date.now()): Promise<boolean> {
    return this.forgetMemory(GLOBAL_MEMORY_SCOPE, memoryId, nowMs)
  }

  /** Computes clarity and retention statistics for the Global Memory Workspace. */
  async getGlobalStats(nowMs = Date.now()) {
    return this.getStats(GLOBAL_MEMORY_SCOPE, nowMs)
  }

  /** Evaluates global promotions and executes forgetting sweeps across every stored workspace. */
  async runGlobalForgettingSweep(nowMs = Date.now()): Promise<ForgettingSweepReport[]> {
    const groupIds = await this.store.listStoredGroupIds()
    const reports: ForgettingSweepReport[] = []
    for (const groupId of groupIds) {
      await this.evaluateGlobalPromotions(groupId, nowMs)
      reports.push(await this.runForgettingSweep(groupId, nowMs))
    }
    reports.push(await this.runForgettingSweep(GLOBAL_MEMORY_SCOPE, nowMs))
    return reports
  }

  /** Manually creates a memory node in `params.groupId` and enforces workspace capacity. */
  async addManualMemory(params: {
    groupId: string
    summary: string
    gist?: string
    type?: MemoryType
    importance?: number
    isPinned?: boolean
    allowGlobalPromotion?: boolean
    participants?: string[]
    participantNames?: string[]
    entities?: string[]
    nowMs?: number
  }): Promise<MemoryNode> {
    const summary = clampMemoryText(params.summary, MEMORY_LIMITS.maxSummaryChars)
    if (!summary) {
      throw new Error('summary is required')
    }
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.store.load(params.groupId)
    const type = params.type && VALID_MEMORY_TYPES.has(params.type) ? params.type : 'fact'
    const importance = clamp(Math.round(params.importance ?? DEFAULT_MANUAL_IMPORTANCE), 1, 10)
    const entities = cleanStringList(params.entities ?? [], MEMORY_LIMITS.maxMemoryEntities)
    const participants = cleanStringList(params.participants ?? [], MEMORY_LIMITS.maxMemoryParticipants)
    const participantNames = cleanStringList(
      params.participantNames ?? [],
      MEMORY_LIMITS.maxMemoryParticipants,
    )
    const customGist = params.gist?.trim()
      ? clampMemoryText(params.gist, MEMORY_LIMITS.maxGistChars)
      : ''
    const node: MemoryNode = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      groupId: params.groupId,
      scope: params.groupId === GLOBAL_MEMORY_SCOPE ? 'global' : 'group',
      ...(params.allowGlobalPromotion !== undefined
        ? { allowGlobalPromotion: params.allowGlobalPromotion }
        : {}),
      type,
      summary,
      gist: customGist || createHazyGist(summary, entities, participantNames),
      participants,
      participantNames,
      entities,
      importance,
      emotionalValence: DEFAULT_MANUAL_VALENCE,
      emotionalArousal: DEFAULT_MANUAL_AROUSAL,
      stabilityHours: computeInitialStabilityHours({
        type,
        importance,
        emotionalArousal: DEFAULT_MANUAL_AROUSAL,
        emotionalValence: DEFAULT_MANUAL_VALENCE,
      }),
      createdAt: nowMs,
      lastRecalledAt: nowMs,
      recallCount: 0,
      isPinned: Boolean(params.isPinned),
      relatedIds: [],
    }
    state.memories.push(node)
    this.enforceCapacity(state, nowMs, new Set([node.id]))
    this.store.markDirty(params.groupId)
    return node
  }

  /** Updates mutable fields of an existing active memory node. */
  async updateMemory(
    groupId: string,
    memoryId: string,
    patch: {
      type?: MemoryType
      summary?: string
      gist?: string
      entities?: string[]
      participants?: string[]
      participantNames?: string[]
      importance?: number
      stabilityHours?: number
      isPinned?: boolean
      refreshRecall?: boolean
    },
    nowMs = Date.now(),
  ): Promise<MemoryNode | undefined> {
    const state = await this.store.load(groupId)
    const memory = state.memories.find((item) => item.id === memoryId)
    if (!memory) return undefined

    if (patch.type !== undefined && VALID_MEMORY_TYPES.has(patch.type)) {
      memory.type = patch.type
    }
    if (patch.summary !== undefined) {
      const trimmed = clampMemoryText(patch.summary, MEMORY_LIMITS.maxSummaryChars)
      if (trimmed) memory.summary = trimmed
    }
    if (patch.entities !== undefined) {
      memory.entities = cleanStringList(patch.entities, MEMORY_LIMITS.maxMemoryEntities)
    }
    if (patch.participants !== undefined) {
      memory.participants = cleanStringList(patch.participants, MEMORY_LIMITS.maxMemoryParticipants)
    }
    if (patch.participantNames !== undefined) {
      memory.participantNames = cleanStringList(
        patch.participantNames,
        MEMORY_LIMITS.maxMemoryParticipants,
      )
    }
    if (patch.gist !== undefined) {
      const trimmedGist = patch.gist.trim()
        ? clampMemoryText(patch.gist, MEMORY_LIMITS.maxGistChars)
        : ''
      memory.gist = trimmedGist || createHazyGist(memory.summary, memory.entities, memory.participantNames)
    }
    if (typeof patch.importance === 'number' && Number.isFinite(patch.importance)) {
      memory.importance = clamp(Math.round(patch.importance), 1, 10)
    }
    if (typeof patch.stabilityHours === 'number' && Number.isFinite(patch.stabilityHours)) {
      memory.stabilityHours = clamp(roundTo(patch.stabilityHours, 1), MIN_STABILITY_HOURS, MAX_STABILITY_HOURS)
    }
    if (typeof patch.isPinned === 'boolean') {
      memory.isPinned = patch.isPinned
    }
    if (patch.refreshRecall) {
      memory.lastRecalledAt = nowMs
    }

    this.store.markDirty(groupId)
    return memory
  }

  private removeDanglingMemoryLinks(memories: MemoryNode[], removedMemoryId: string): void {
    for (const other of memories) {
      if (other.relatedIds.includes(removedMemoryId)) {
        other.relatedIds = other.relatedIds.filter((id) => id !== removedMemoryId)
      }
      if (other.supersededBy === removedMemoryId) {
        delete other.supersededBy
      }
    }
  }

  /** Permanently deletes an active memory node and clears dangling links to it. */
  async deleteMemory(groupId: string, memoryId: string): Promise<boolean> {
    const state = await this.store.load(groupId)
    const index = state.memories.findIndex((memory) => memory.id === memoryId)
    if (index < 0) return false
    state.memories.splice(index, 1)
    this.removeDanglingMemoryLinks(state.memories, memoryId)
    this.store.markDirty(groupId)
    return true
  }

  /** Restores an archived memory back into active memories with refreshed stability. */
  async restoreArchivedMemory(
    groupId: string,
    memoryId: string,
    nowMs = Date.now(),
  ): Promise<MemoryNode | undefined> {
    const state = await this.store.load(groupId)
    const index = state.archivedMemories.findIndex((archived) => archived.id === memoryId)
    if (index < 0) return undefined
    const [archived] = state.archivedMemories.splice(index, 1)
    const type = VALID_MEMORY_TYPES.has(archived.type) ? archived.type : 'fact'
    const node: MemoryNode = {
      id: archived.id,
      groupId,
      scope: groupId === GLOBAL_MEMORY_SCOPE ? 'global' : 'group',
      type,
      summary: archived.summary,
      gist: createHazyGist(archived.summary, [], []),
      participants: [],
      participantNames: [],
      entities: [],
      importance: DEFAULT_RESTORED_IMPORTANCE,
      emotionalValence: DEFAULT_MANUAL_VALENCE,
      emotionalArousal: DEFAULT_MANUAL_AROUSAL,
      stabilityHours: computeInitialStabilityHours({
        type,
        importance: DEFAULT_RESTORED_IMPORTANCE,
        emotionalArousal: DEFAULT_MANUAL_AROUSAL,
        emotionalValence: DEFAULT_MANUAL_VALENCE,
      }),
      createdAt: archived.createdAt,
      lastRecalledAt: nowMs,
      recallCount: archived.recallCount,
      isPinned: false,
      relatedIds: [],
    }
    state.memories.push(node)
    this.enforceCapacity(state, nowMs, new Set([node.id]))
    this.store.markDirty(groupId)
    return node
  }

  /** Permanently removes a single entry from `archivedMemories`. */
  async deleteArchivedMemory(groupId: string, memoryId: string): Promise<boolean> {
    const state = await this.store.load(groupId)
    const index = state.archivedMemories.findIndex((archived) => archived.id === memoryId)
    if (index < 0) return false
    state.archivedMemories.splice(index, 1)
    this.store.markDirty(groupId)
    return true
  }

  /** Clears all archived memories for `groupId` and returns the count removed. */
  async clearArchivedMemories(groupId: string): Promise<number> {
    const state = await this.store.load(groupId)
    const count = state.archivedMemories.length
    if (count === 0) return 0
    state.archivedMemories = []
    this.store.markDirty(groupId)
    return count
  }

  /** Pins or unpins an active memory so it never decays or gets pruned. */
  async pinMemory(groupId: string, memoryId: string, isPinned = true): Promise<boolean> {
    const state = await this.store.load(groupId)
    const memory = state.memories.find((item) => item.id === memoryId)
    if (!memory) return false
    memory.isPinned = isPinned
    this.store.markDirty(groupId)
    return true
  }

  /** Moves an active memory node into `archivedMemories` and removes dangling links. */
  async forgetMemory(groupId: string, memoryId: string, nowMs = Date.now()): Promise<boolean> {
    const state = await this.store.load(groupId)
    const index = state.memories.findIndex((memory) => memory.id === memoryId)
    if (index < 0) return false
    const [removed] = state.memories.splice(index, 1)
    this.removeDanglingMemoryLinks(state.memories, memoryId)
    archiveMemoryNodes(state, [removed], nowMs)
    this.store.markDirty(groupId)
    return true
  }

  /** Lists all active memories for `groupId` annotated with current retrievability and clarity. */
  async listMemories(
    groupId: string,
    nowMs = Date.now(),
  ): Promise<Array<{ memory: MemoryNode; retrievability: number; clarity: MemoryClarity }>> {
    const cfg = this.getConfig(groupId)
    const state = await this.store.load(groupId)
    return state.memories
      .map((memory) => {
        const retrievability = computeRetrievability(memory, nowMs, cfg.forgettingRateMultiplier)
        const clarity = classifyClarity(retrievability, cfg)
        return { memory, retrievability, clarity }
      })
      .sort((a, b) => b.retrievability - a.retrievability)
  }

  /** Returns up to `limit` most recent working buffer messages for `groupId`. */
  async getRecentWorkingMessages(groupId: string, limit?: number): Promise<WorkingMessage[]> {
    const state = await this.store.load(groupId)
    if (!limit || limit >= state.workingBuffer.length) return [...state.workingBuffer]
    return state.workingBuffer.slice(-limit)
  }

  /** Clears the short-term working buffer and unconsolidated counter for `groupId`. */
  async clearWorkingBuffer(groupId: string): Promise<void> {
    this.store.bumpScopeEpoch(groupId)
    const state = await this.store.load(groupId)
    state.workingBuffer = []
    state.unconsolidatedCount = 0
    this.store.markDirty(groupId)
  }

  /** Retrieves a single member profile by `userId` from `groupId`. */
  async getMemberProfile(groupId: string, userId: string): Promise<MemberProfile | undefined> {
    if (!isSafeObjectKey(userId)) return undefined
    const state = await this.store.load(groupId)
    return Object.hasOwn(state.profiles, userId) ? state.profiles[userId] : undefined
  }

  /**
   * Computes a read-only effective affinity score (`0..100`) for `userId` in `groupId`,
   * falling back to promoted global acquaintance impressions when the user is new to `groupId`.
   */
  async getEffectiveMemberAffinity(
    groupId: string,
    userId: string,
    nowMs = Date.now(),
  ): Promise<number> {
    if (!userId || !isSafeObjectKey(userId)) return DEFAULT_PROFILE_AFFINITY
    const cfg = this.getConfig(groupId)
    const state = await this.store.load(groupId)
    const localProfile = Object.hasOwn(state.profiles, userId) ? state.profiles[userId] : undefined
    if (
      (localProfile && localProfile.interactionCount > FLEDGLING_LOCAL_INTERACTION_THRESHOLD) ||
      cfg.globalRecallEnabled === false
    ) {
      return localProfile
        ? computeEffectiveAffinity(resolveProfileAffinity(localProfile), localProfile.lastSeenAt, nowMs)
        : DEFAULT_PROFILE_AFFINITY
    }

    const globalState = groupId !== GLOBAL_MEMORY_SCOPE ? await this.store.loadGlobal() : undefined
    const globalProfile =
      globalState && Object.hasOwn(globalState.profiles, userId)
        ? globalState.profiles[userId]
        : undefined

    if (localProfile && globalProfile) {
      const localAff = computeEffectiveAffinity(
        resolveProfileAffinity(localProfile),
        localProfile.lastSeenAt,
        nowMs,
      )
      const globalAff = computeEffectiveAffinity(
        resolveProfileAffinity(globalProfile),
        globalProfile.lastSeenAt,
        nowMs,
      )
      return roundTo(localAff * 0.4 + globalAff * 0.6, 1)
    }
    if (localProfile) {
      return computeEffectiveAffinity(resolveProfileAffinity(localProfile), localProfile.lastSeenAt, nowMs)
    }
    if (globalProfile) {
      return computeEffectiveAffinity(resolveProfileAffinity(globalProfile), globalProfile.lastSeenAt, nowMs)
    }
    return DEFAULT_PROFILE_AFFINITY
  }

  /** Builds a complete time-decayed relationship view for `userId` in `groupId`. */
  async getMemberRelationshipView(
    groupId: string,
    userId: string,
    nowMs = Date.now(),
  ): Promise<MemberRelationshipView | undefined> {
    const profile = await this.getMemberProfile(groupId, userId)
    if (!profile) return undefined
    return buildMemberRelationshipView(profile, nowMs)
  }

  /**
   * Adjusts a member's affinity in `groupId` using non-linear damping, anti-spam cooldowns,
   * synchronized legacy `warmth`, and bounded change history.
   */
  async adjustMemberAffinity(params: {
    groupId: string
    userId: string
    displayName?: string
    userNick?: string
    groupNick?: string
    delta: number
    source: AffinityEventEntry['source']
    reason?: string
    gainMultiplier?: number
    lossMultiplier?: number
    bypassDamping?: boolean
    nowMs?: number
  }): Promise<{
    profile: MemberProfile
    appliedDelta: number
    previousAffinity: number
    nextAffinity: number
    wasSuppressed: boolean
  }> {
    const trimmedUserId = params.userId.trim()
    if (!trimmedUserId || !isSafeObjectKey(trimmedUserId)) {
      throw new Error('Invalid userId')
    }
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.store.load(params.groupId)
    let profile = Object.hasOwn(state.profiles, trimmedUserId)
      ? state.profiles[trimmedUserId]
      : undefined
    if (!profile) {
      profile = createDefaultMemberProfile({
        userId: trimmedUserId,
        displayName: params.displayName?.trim() || params.groupNick?.trim() || params.userNick?.trim() || trimmedUserId,
        userNick: params.userNick?.trim() || undefined,
        groupNick: params.groupNick?.trim() || undefined,
        familiarity: DEFAULT_TOUCH_FAMILIARITY,
        interactionCount: 0,
        nowMs,
      })
      state.profiles[trimmedUserId] = profile
    }

    const result = applyAffinityDeltaToProfile({
      profile,
      rawDelta: params.delta,
      source: params.source,
      reason: params.reason,
      nowMs,
      gainMultiplier: params.gainMultiplier,
      lossMultiplier: params.lossMultiplier,
      bypassDamping: params.bypassDamping,
    })

    if (!result.wasSuppressed && result.appliedDelta !== 0) {
      this.store.markDirty(params.groupId, params.source === 'chat' ? 'passive' : 'immediate')
    }

    return { profile, ...result }
  }

  /** Directly sets a member's affinity (`0..100`) with synchronized `warmth` and manual audit trail. */
  async setMemberAffinity(params: {
    groupId: string
    userId: string
    affinity: number
    reason?: string
    displayName?: string
    nowMs?: number
  }): Promise<MemberProfile> {
    const trimmedUserId = params.userId.trim()
    if (!trimmedUserId || !isSafeObjectKey(trimmedUserId)) {
      throw new Error('Invalid userId')
    }
    const nowMs = params.nowMs ?? Date.now()
    const targetAffinity = roundTo(clamp(params.affinity, MIN_AFFINITY, MAX_AFFINITY), 1)
    const state = await this.store.load(params.groupId)
    let profile = Object.hasOwn(state.profiles, trimmedUserId)
      ? state.profiles[trimmedUserId]
      : undefined
    if (!profile) {
      profile = createDefaultMemberProfile({
        userId: trimmedUserId,
        displayName: params.displayName?.trim() || trimmedUserId,
        familiarity: DEFAULT_PROFILE_FAMILIARITY,
        affinity: DEFAULT_PROFILE_AFFINITY,
        interactionCount: 0,
        nowMs,
      })
      state.profiles[trimmedUserId] = profile
    }

    const previous = resolveProfileAffinity(profile)
    const delta = roundTo(targetAffinity - previous, 1)
    applyAffinityDeltaToProfile({
      profile,
      rawDelta: delta,
      source: 'manual',
      reason: params.reason || `手动调整至 ${targetAffinity}`,
      nowMs,
      bypassDamping: true,
    })
    profile.affinity = targetAffinity
    profile.warmth = affinityToWarmth(targetAffinity)
    profile.updatedAt = nowMs
    this.store.markDirty(params.groupId)
    return profile
  }

  /** Lists all member profiles in `groupId` sorted by affinity, familiarity, and recency. */
  async listMemberProfiles(groupId: string): Promise<MemberProfile[]> {
    const state = await this.store.load(groupId)
    return Object.values(state.profiles).sort(
      (a, b) =>
        resolveProfileAffinity(b) - resolveProfileAffinity(a) ||
        b.familiarity - a.familiarity ||
        b.lastSeenAt - a.lastSeenAt,
    )
  }

  /** Creates or updates a member profile inside `groupId`. */
  async upsertMemberProfile(
    groupId: string,
    userId: string,
    patch: {
      displayName?: string
      userNick?: string
      groupNick?: string
      aliases?: string[]
      traits?: string[]
      interests?: string[]
      notableFacts?: string[]
      familiarity?: number
      affinity?: number
      warmth?: number
      relationshipNote?: string
      interactionCount?: number
    },
    nowMs = Date.now(),
  ): Promise<MemberProfile> {
    const trimmedUserId = userId.trim()
    if (!trimmedUserId || !isSafeObjectKey(trimmedUserId)) {
      throw new Error('Invalid userId')
    }
    const state = await this.store.load(groupId)
    let profile = Object.hasOwn(state.profiles, trimmedUserId)
      ? state.profiles[trimmedUserId]
      : undefined
    if (!profile) {
      const initialUserNick = patch.userNick?.trim() || undefined
      const initialGroupNick = patch.groupNick?.trim() || undefined
      profile = createDefaultMemberProfile({
        userId: trimmedUserId,
        displayName: patch.displayName?.trim() || initialGroupNick || initialUserNick || trimmedUserId,
        userNick: initialUserNick,
        groupNick: initialGroupNick,
        familiarity: DEFAULT_PROFILE_FAMILIARITY,
        interactionCount: 0,
        nowMs,
      })
      state.profiles[trimmedUserId] = profile
    }

    if (patch.userNick !== undefined) {
      const trimmed = patch.userNick.trim()
      if (trimmed) profile.userNick = trimmed
      else delete profile.userNick
    }
    if (patch.groupNick !== undefined) {
      const trimmed = patch.groupNick.trim()
      if (trimmed) profile.groupNick = trimmed
      else delete profile.groupNick
    }
    if (patch.displayName !== undefined) {
      const trimmed = patch.displayName.trim()
      if (trimmed) profile.displayName = trimmed
      else profile.displayName = profile.groupNick || profile.userNick || trimmedUserId
    }
    if (patch.aliases !== undefined) {
      profile.aliases = cleanStringList(patch.aliases, MEMORY_LIMITS.maxProfileAliases)
    }
    if (patch.traits !== undefined) {
      profile.traits = cleanStringList(patch.traits, MEMORY_LIMITS.maxProfileTraits)
    }
    if (patch.interests !== undefined) {
      profile.interests = cleanStringList(patch.interests, MEMORY_LIMITS.maxProfileInterests)
    }
    if (patch.notableFacts !== undefined) {
      profile.notableFacts = cleanStringList(patch.notableFacts, MEMORY_LIMITS.maxProfileFacts)
    }
    if (typeof patch.familiarity === 'number' && Number.isFinite(patch.familiarity)) {
      profile.familiarity = clamp(roundTo(patch.familiarity, 1), 0, 100)
    }
    if (typeof patch.affinity === 'number' && Number.isFinite(patch.affinity)) {
      profile.affinity = clamp(roundTo(patch.affinity, 1), MIN_AFFINITY, MAX_AFFINITY)
      profile.warmth = affinityToWarmth(profile.affinity)
    } else if (typeof patch.warmth === 'number' && Number.isFinite(patch.warmth)) {
      profile.warmth = clamp(roundTo(patch.warmth, 2), -1, 1)
      profile.affinity = warmthToAffinity(profile.warmth)
    }
    if (patch.relationshipNote !== undefined) {
      const trimmed = neutralizeActionTags(patch.relationshipNote.trim()).slice(
        0,
        MAX_RELATIONSHIP_NOTE_CHARS,
      )
      if (trimmed) profile.relationshipNote = trimmed
      else delete profile.relationshipNote
    }
    if (typeof patch.interactionCount === 'number' && Number.isFinite(patch.interactionCount)) {
      profile.interactionCount = Math.max(0, Math.round(patch.interactionCount))
    }
    profile.updatedAt = nowMs
    this.store.markDirty(groupId)
    return profile
  }

  /** Deletes a member profile from `groupId`. */
  async deleteMemberProfile(groupId: string, userId: string): Promise<boolean> {
    const trimmedUserId = userId.trim()
    if (!trimmedUserId || !isSafeObjectKey(trimmedUserId)) return false
    const state = await this.store.load(groupId)
    if (!Object.hasOwn(state.profiles, trimmedUserId)) return false
    delete state.profiles[trimmedUserId]
    this.store.markDirty(groupId)
    return true
  }

  /** Replaces the group culture notes list with deduplicated entries. */
  async setGroupCulture(groupId: string, items: string[]): Promise<string[]> {
    const state = await this.store.load(groupId)
    state.groupCulture = cleanStringList(items, MEMORY_LIMITS.maxGroupCultureNotes)
    this.store.markDirty(groupId)
    return state.groupCulture
  }

  /** Lists all non-global stored group workspace IDs. */
  async listGroupIds(): Promise<string[]> {
    return this.store.listStoredGroupIds()
  }

  /** Lists lightweight metadata summaries for all stored groups without thrashing the hot LRU cache. */
  async listGroupSummaries(): Promise<GroupMemorySummary[]> {
    return this.store.listGroupSummaries()
  }

  /** Flushes a single group's persisted state to disk without flushing unrelated groups. */
  async flushGroup(groupId: string): Promise<void> {
    await this.store.flushGroup(groupId)
  }

  /**
   * Deletes an isolated group/direct workspace from memory cache and disk.
   * Refuses to delete the global memory workspace (`__global__`).
   */
  async deleteGroupWorkspace(groupId: string): Promise<boolean> {
    return this.store.deleteGroup(groupId)
  }

  /**
   * Merges all working messages, active memories, archived memories, member profiles,
   * and group culture from `sourceGroupId` into `targetGroupId` (with deduplication),
   * then deletes the duplicate `sourceGroupId` workspace file.
   */
  async mergeGroupWorkspaces(
    sourceGroupId: string,
    targetGroupId: string,
    nowMs = Date.now(),
  ): Promise<{
    ok: boolean
    mergedMemories: number
    mergedProfiles: number
    mergedWorkingMessages: number
  }> {
    if (
      !sourceGroupId ||
      !targetGroupId ||
      sourceGroupId === targetGroupId ||
      sourceGroupId === GLOBAL_MEMORY_SCOPE ||
      targetGroupId === GLOBAL_MEMORY_SCOPE
    ) {
      return { ok: false, mergedMemories: 0, mergedProfiles: 0, mergedWorkingMessages: 0 }
    }

    const [sourceState, targetState] = await Promise.all([
      this.store.load(sourceGroupId),
      this.store.load(targetGroupId),
    ])

    const counts = mergeGroupWorkspaceStates(sourceState, targetState, {
      targetGroupId,
      maxWorkingSize: this.getConfig(targetGroupId).workingBufferSize,
      nowMs,
    })

    this.enforceCapacity(targetState, nowMs)
    this.store.markDirty(targetGroupId)
    await this.store.flushGroup(targetGroupId)
    await this.store.deleteGroup(sourceGroupId)

    return { ok: true, ...counts }
  }

  /** Computes aggregate clarity and storage statistics for `groupId`. */
  async getStats(groupId: string, nowMs = Date.now()): Promise<{
    workingMessages: number
    unconsolidated: number
    totalActive: number
    vivid: number
    hazy: number
    dormant: number
    pinned: number
    archived: number
    profiles: number
    cultureNotes: number
  }> {
    const cfg = this.getConfig(groupId)
    const state = await this.store.load(groupId)
    let vivid = 0
    let hazy = 0
    let dormant = 0
    let pinned = 0

    for (const memory of state.memories) {
      if (memory.isPinned) pinned++
      const retrievability = computeRetrievability(memory, nowMs, cfg.forgettingRateMultiplier)
      const clarity = classifyClarity(retrievability, cfg)
      if (clarity === 'vivid') vivid++
      else if (clarity === 'hazy') hazy++
      else if (clarity === 'dormant') dormant++
    }

    return {
      workingMessages: state.workingBuffer.length,
      unconsolidated: state.unconsolidatedCount,
      totalActive: state.memories.length,
      vivid,
      hazy,
      dormant,
      pinned,
      archived: state.archivedMemories.length,
      profiles: Object.keys(state.profiles).length,
      cultureNotes: state.groupCulture.length,
    }
  }

  /** Flushes all pending memory store writes to disk. */
  async flushAll(): Promise<void> {
    await this.store.flushAll()
  }

  /** Exports a consistent deep-cloned snapshot of the global memory workspace and all stored group workspaces. */
  async exportSnapshot(): Promise<{
    global: GroupMemoryState
    groups: Record<string, GroupMemoryState>
  }> {
    return exportMemorySnapshot(this.store)
  }

  /**
   * Imports a memory snapshot (global + isolated group workspaces) using either full replacement (`replace`)
   * or deduplicated state merge (`merge`).
   */
  async importSnapshot(
    snapshot: {
      global?: unknown
      groups?: Record<string, unknown>
    },
    mode: 'replace' | 'merge',
    nowMs = Date.now(),
  ): Promise<{
    globalMemories: number
    globalProfiles: number
    groupsImported: number
    groupsRemoved: number
    totalMemories: number
    totalProfiles: number
  }> {
    return importMemorySnapshot({
      store: this.store,
      globalConfig: this.config,
      getGroupConfig: (scopeId) => this.getConfig(scopeId),
      snapshot,
      mode,
      nowMs,
    })
  }
}
