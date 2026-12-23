import { randomUUID } from 'node:crypto'
import { dedupeByKey } from '../utils/collections.js'
import { neutralizeActionTags } from '../utils/fs.js'
import { MS_PER_HOUR, roundTo } from '../utils/math.js'
import {
  affinityToWarmth,
  MAX_RECENT_AFFINITY_EVENTS,
  resolveProfileAffinity,
} from './affinity.js'
import {
  assessMemoryNodeForGlobal,
  AUTO_GLOBAL_PROMOTABLE_TYPES,
  isProfileSnippetSafeForGlobal,
  type GlobalPrivacyAssessment,
} from './privacy-guard.js'
import { computeTokenOverlapSimilarity } from './retriever.js'
import {
  GLOBAL_MEMORY_SCOPE,
  MEMORY_LIMITS,
  type GroupMemoryState,
  type MemberProfile,
  type MemoryNode,
  type MemorySystemConfig,
  type PromotionReason,
} from './types.js'

const LONG_AGE_STABILITY_MULTIPLIER = 1.5
const LONG_AGE_FALLBACK_MULTIPLIER = 2.0
const PROFILE_PROMOTION_MIN_DETAILS = 2
const PROFILE_PROMOTION_AFFINITY_DEVIATION = 22
const PROFILE_SYNC_FAMILIARITY_DELTA = 5
const PROFILE_SYNC_AFFINITY_DELTA = 4
const EXISTING_GLOBAL_STABILITY_BOOST = 1.2
const NEW_GLOBAL_STABILITY_BOOST = 1.35
const SUMMARY_REPLACE_LENGTH_RATIO = 0.85
const DIRECT_SCOPE_PREFIX = 'direct:'

/** Sanitized view of a member profile safe to persist into the cross-group Global Memory Workspace. */
export interface SanitizedGlobalProfileData {
  displayName: string
  userNick?: string
  aliases: string[]
  traits: string[]
  interests: string[]
  notableFacts: string[]
  relationshipNote?: string
  recentAffinityEvents?: MemberProfile['recentAffinityEvents']
}

/** Single flagged finding returned by `auditGlobalWorkspaceState`. */
export interface GlobalMemoryAuditItem {
  memoryId: string
  summary: string
  type: MemoryNode['type']
  sourceGroupId?: string
  promotionReason?: PromotionReason
  isPinned: boolean
  assessment: GlobalPrivacyAssessment
}

/** Single profile issue returned by `auditGlobalWorkspaceState`. */
export interface GlobalProfileAuditItem {
  userId: string
  displayName: string
  hasGroupNick: boolean
  unsafeFacts: string[]
  unsafeTraits: string[]
  unsafeInterests: string[]
  unsafeRelationshipNote: boolean
}

/** Comprehensive privacy & workspace-boundary audit report for `__global__`. */
export interface GlobalWorkspaceAuditReport {
  totalMemories: number
  totalProfiles: number
  privacyRiskMemories: GlobalMemoryAuditItem[]
  scopeRiskMemories: GlobalMemoryAuditItem[]
  profileIssues: GlobalProfileAuditItem[]
}

/**
 * Strips group-specific card names (`groupNick`) and privacy/group-scoped snippets
 * before copying or exposing a member profile inside the Global Memory Workspace.
 */
export function sanitizeProfileForGlobalWorkspace(
  sourceProfile: MemberProfile,
  enforcePrivacyGuard = true,
): SanitizedGlobalProfileData {
  const groupNickLower = sourceProfile.groupNick?.trim().toLowerCase()
  const filterSnippet = (text: string): boolean => {
    const trimmed = text.trim()
    if (!trimmed) return false
    if (!enforcePrivacyGuard) return true
    return isProfileSnippetSafeForGlobal(trimmed)
  }

  // Prefer cross-group QQ userNick over group-local groupNick when choosing global displayName
  let safeDisplayName = sourceProfile.displayName
  if (
    groupNickLower &&
    safeDisplayName.trim().toLowerCase() === groupNickLower &&
    sourceProfile.userNick?.trim()
  ) {
    safeDisplayName = sourceProfile.userNick.trim()
  }
  if (!safeDisplayName.trim() || (enforcePrivacyGuard && !isProfileSnippetSafeForGlobal(safeDisplayName))) {
    safeDisplayName = sourceProfile.userNick?.trim() || sourceProfile.userId
  }

  const aliases = sourceProfile.aliases.filter((alias) => {
    const trimmed = alias.trim()
    if (!trimmed) return false
    if (groupNickLower && trimmed.toLowerCase() === groupNickLower) return false
    return filterSnippet(trimmed)
  })
  const traits = sourceProfile.traits.filter(filterSnippet)
  const interests = sourceProfile.interests.filter(filterSnippet)
  const notableFacts = sourceProfile.notableFacts.filter(filterSnippet)
  const relationshipNote =
    sourceProfile.relationshipNote && filterSnippet(sourceProfile.relationshipNote)
      ? sourceProfile.relationshipNote.trim()
      : undefined
  const recentAffinityEvents = sourceProfile.recentAffinityEvents
    ?.filter((event) => !event.reason || filterSnippet(event.reason))
    .map((event) => ({ ...event }))

  return {
    displayName: safeDisplayName,
    ...(sourceProfile.userNick?.trim() ? { userNick: sourceProfile.userNick.trim() } : {}),
    aliases,
    traits,
    interests,
    notableFacts,
    ...(relationshipNote ? { relationshipNote } : {}),
    ...(recentAffinityEvents && recentAffinityEvents.length > 0 ? { recentAffinityEvents } : {}),
  }
}

/**
 * Trims, neutralizes action tags, case-insensitively deduplicates, and caps a list of strings.
 */
export function cleanStringList(items: string[], maxLen = 20): string[] {
  return dedupeByKey(
    items.map((item) => neutralizeActionTags(item.trim())),
    (trimmed) => trimmed.toLowerCase(),
    maxLen,
  )
}

/**
 * Appends unique (case-insensitive) strings onto `target` and keeps the most recent `maxLen` items.
 */
export function mergeUniqueCaseInsensitive(
  target: string[],
  additions: string[],
  maxLen: number = MEMORY_LIMITS.maxProfileTraits,
): string[] {
  const seen = new Set(target.map((item) => item.toLowerCase()))
  const merged = [...target]
  for (const item of additions) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(trimmed)
  }
  return merged.slice(-maxLen)
}

/**
 * Archives superseded nicknames into `profile.aliases` (excluding currently active names)
 * and merges trait/interest/fact lists onto `profile` within `MEMORY_LIMITS`.
 */
export function mergeMemberProfileCollections(
  profile: MemberProfile,
  additions: {
    candidateAliases?: string[]
    traits?: string[]
    interests?: string[]
    notableFacts?: string[]
  },
): void {
  if (additions.candidateAliases && additions.candidateAliases.length > 0) {
    const activeNames = new Set(
      [profile.userId, profile.displayName, profile.userNick, profile.groupNick]
        .filter((name): name is string => Boolean(name))
        .map((name) => name.toLowerCase()),
    )
    const filteredAliases = additions.candidateAliases.filter(
      (name) => name && !activeNames.has(name.toLowerCase()),
    )
    profile.aliases = mergeUniqueCaseInsensitive(
      profile.aliases,
      filteredAliases,
      MEMORY_LIMITS.maxProfileAliases,
    )
  }
  if (additions.traits && additions.traits.length > 0) {
    profile.traits = mergeUniqueCaseInsensitive(
      profile.traits,
      additions.traits,
      MEMORY_LIMITS.maxProfileTraits,
    )
  }
  if (additions.interests && additions.interests.length > 0) {
    profile.interests = mergeUniqueCaseInsensitive(
      profile.interests,
      additions.interests,
      MEMORY_LIMITS.maxProfileInterests,
    )
  }
  if (additions.notableFacts && additions.notableFacts.length > 0) {
    profile.notableFacts = mergeUniqueCaseInsensitive(
      profile.notableFacts,
      additions.notableFacts,
      MEMORY_LIMITS.maxProfileFacts,
    )
  }
}

/**
 * Merges entity and participant metadata from a duplicate or source memory onto `target`.
 */
export function mergeMemoryMetadata(
  target: MemoryNode,
  source: {
    entities: string[]
    participants: string[]
    participantNames: string[]
  },
): void {
  target.entities = mergeUniqueCaseInsensitive(
    target.entities,
    source.entities,
    MEMORY_LIMITS.maxMemoryEntities,
  )
  target.participants = mergeUniqueCaseInsensitive(
    target.participants,
    source.participants,
    MEMORY_LIMITS.maxMemoryParticipants,
  )
  target.participantNames = mergeUniqueCaseInsensitive(
    target.participantNames,
    source.participantNames,
    MEMORY_LIMITS.maxMemoryParticipants,
  )
}

/**
 * Evaluates whether a group-scoped memory has proven to be a long-term, deeply intense impression
 * worthy of ascending into the global memory workspace — strictly enforcing age, durability,
 * memory-type eligibility, private-DM isolation, and privacy/scope leakage checks.
 */
export function isEligibleForLongTermPromotion(
  node: MemoryNode,
  nowMs: number,
  config: MemorySystemConfig,
  sourceGroupId?: string,
): boolean {
  const effectiveSourceGroup = sourceGroupId ?? node.sourceGroupId ?? node.groupId
  if (
    !config.globalPromotionEnabled ||
    node.supersededBy ||
    node.promotedToGlobalId ||
    node.scope === 'global' ||
    node.allowGlobalPromotion === false ||
    node.type === 'inside_joke' ||
    node.type === 'reflection' ||
    (!AUTO_GLOBAL_PROMOTABLE_TYPES.has(node.type) && node.allowGlobalPromotion !== true) ||
    node.importance < config.promotionMinImportance
  ) {
    return false
  }

  if (
    !config.allowDirectAutoPromotion &&
    effectiveSourceGroup &&
    effectiveSourceGroup.startsWith(DIRECT_SCOPE_PREFIX)
  ) {
    return false
  }

  const intensity = Math.max(node.emotionalArousal, Math.abs(node.emotionalValence))
  if (intensity < config.promotionMinEmotionalIntensity) return false

  // Age gate is strictly mandatory so hot single-evening bursts can never bypass沉淀时长
  const ageHours = Math.max(0, (nowMs - node.createdAt) / MS_PER_HOUR)
  if (ageHours < config.promotionMinAgeHours) return false

  const hasLongRecalls = node.recallCount >= config.promotionMinRecalls
  const hasStrongStability = node.stabilityHours >= config.promotionMinStabilityHours
  const meetsLongTermProof =
    (hasLongRecalls && hasStrongStability) ||
    (ageHours >= config.promotionMinAgeHours * LONG_AGE_FALLBACK_MULTIPLIER &&
      node.stabilityHours >= config.promotionMinStabilityHours * LONG_AGE_STABILITY_MULTIPLIER &&
      node.recallCount >= Math.max(2, config.promotionMinRecalls - 1))

  if (!meetsLongTermProof) return false

  if (config.globalPrivacyGuardEnabled !== false) {
    const assessment = assessMemoryNodeForGlobal(node, {
      sourceGroupIdOverride: effectiveSourceGroup,
      allowDirectSource: Boolean(config.allowDirectAutoPromotion),
      isManual: false,
    })
    if (!assessment.allowedForAuto) return false
  }

  return true
}

/**
 * Evaluates whether a group member profile represents a strong, long-term relationship
 * worthy of ascending into the global member impression store.
 */
export function isProfileEligibleForGlobalPromotion(
  profile: MemberProfile,
  config: MemorySystemConfig,
  sourceGroupId?: string,
): boolean {
  if (
    !config.globalPromotionEnabled ||
    profile.familiarity < config.promotionMinFamiliarity ||
    profile.interactionCount < config.promotionMinInteractions
  ) {
    return false
  }
  if (
    !config.allowDirectAutoPromotion &&
    sourceGroupId &&
    sourceGroupId.startsWith(DIRECT_SCOPE_PREFIX)
  ) {
    return false
  }
  const sanitized = sanitizeProfileForGlobalWorkspace(
    profile,
    config.globalPrivacyGuardEnabled !== false,
  )
  const detailCount =
    sanitized.traits.length + sanitized.interests.length + sanitized.notableFacts.length
  const affinityDeviation = Math.abs(resolveProfileAffinity(profile) - 50)
  return (
    detailCount >= PROFILE_PROMOTION_MIN_DETAILS ||
    affinityDeviation >= PROFILE_PROMOTION_AFFINITY_DEVIATION
  )
}

/**
 * Promotes an already-loaded group `MemoryNode` into `globalState` (deduplicating against
 * existing global memories and recording provenance on the source node).
 */
export function promoteNodeToGlobalState(params: {
  sourceGroupId: string
  sourceNode: MemoryNode
  globalState: GroupMemoryState
  reason: PromotionReason
  nowMs: number
}): { promotedNode: MemoryNode; wasCreated: boolean } {
  const { sourceGroupId, sourceNode, globalState, reason, nowMs } = params

  const existing = globalState.memories.find(
    (memory) =>
      !memory.supersededBy &&
      ((memory.sourceGroupId === sourceGroupId && memory.sourceMemoryId === sourceNode.id) ||
        computeTokenOverlapSimilarity(memory.summary, sourceNode.summary) >=
          MEMORY_LIMITS.globalDuplicateSimilarity),
  )

  if (existing) {
    existing.importance = Math.max(existing.importance, sourceNode.importance)
    existing.stabilityHours = Math.max(
      existing.stabilityHours,
      sourceNode.stabilityHours * EXISTING_GLOBAL_STABILITY_BOOST,
    )
    if (
      sourceNode.summary.length > existing.summary.length ||
      (sourceNode.createdAt > existing.createdAt &&
        sourceNode.summary.length >= Math.floor(existing.summary.length * SUMMARY_REPLACE_LENGTH_RATIO))
    ) {
      existing.summary = sourceNode.summary
      if (sourceNode.gist) existing.gist = sourceNode.gist
    }
    if (Number.isFinite(sourceNode.lastRecalledAt)) {
      existing.lastRecalledAt = Math.max(existing.lastRecalledAt, sourceNode.lastRecalledAt)
    }
    mergeMemoryMetadata(existing, sourceNode)
    sourceNode.promotedToGlobalId = existing.id
    return { promotedNode: existing, wasCreated: false }
  }

  const globalId = `gmem_${randomUUID().slice(0, 8)}`
  const promotedNode: MemoryNode = {
    ...sourceNode,
    id: globalId,
    groupId: GLOBAL_MEMORY_SCOPE,
    scope: 'global',
    sourceGroupId,
    sourceMemoryId: sourceNode.id,
    promotionReason: reason,
    promotedAt: nowMs,
    promotedToGlobalId: undefined,
    stabilityHours: Math.max(
      sourceNode.stabilityHours * NEW_GLOBAL_STABILITY_BOOST,
      MEMORY_LIMITS.globalPromotionMinStabilityHours,
    ),
    lastRecalledAt: nowMs,
    entities: [...sourceNode.entities],
    participants: [...sourceNode.participants],
    participantNames: [...sourceNode.participantNames],
    relatedIds: [],
  }
  globalState.memories.push(promotedNode)
  sourceNode.promotedToGlobalId = globalId
  return { promotedNode, wasCreated: true }
}

/**
 * Promotes or merges a group `MemberProfile` into `globalState`, stripping group-local
 * `groupNick` cards and privacy/group-scoped snippets to prevent cross-group leakage.
 */
export function promoteProfileToGlobalState(
  sourceProfile: MemberProfile,
  globalState: GroupMemoryState,
  nowMs: number,
  enforcePrivacyGuard = true,
): MemberProfile {
  const sourceAffinity = resolveProfileAffinity(sourceProfile)
  const safe = sanitizeProfileForGlobalWorkspace(sourceProfile, enforcePrivacyGuard)
  const existing = globalState.profiles[sourceProfile.userId]
  if (!existing) {
    const clonedProfile: MemberProfile = {
      userId: sourceProfile.userId,
      displayName: safe.displayName,
      ...(safe.userNick ? { userNick: safe.userNick } : {}),
      // Omit `groupNick` when privacy guard is enabled so Group A's card never leaks to Group B.
      ...(!enforcePrivacyGuard && sourceProfile.groupNick ? { groupNick: sourceProfile.groupNick } : {}),
      aliases: [...safe.aliases],
      traits: [...safe.traits],
      interests: [...safe.interests],
      notableFacts: [...safe.notableFacts],
      familiarity: sourceProfile.familiarity,
      affinity: sourceAffinity,
      warmth: affinityToWarmth(sourceAffinity),
      ...(safe.relationshipNote ? { relationshipNote: safe.relationshipNote } : {}),
      ...(safe.recentAffinityEvents ? { recentAffinityEvents: safe.recentAffinityEvents } : {}),
      lastSeenAt: sourceProfile.lastSeenAt,
      interactionCount: sourceProfile.interactionCount,
      updatedAt: nowMs,
    }
    globalState.profiles[sourceProfile.userId] = clonedProfile
    return clonedProfile
  }

  const previousGroupNick = existing.groupNick
  const previousUserNick = existing.userNick
  existing.displayName = safe.displayName || existing.displayName
  if (safe.userNick) existing.userNick = safe.userNick
  if (enforcePrivacyGuard) {
    // Clear any legacy groupNick that may have been copied into __global__ by older versions
    if (existing.groupNick) delete existing.groupNick
  } else if (sourceProfile.groupNick) {
    existing.groupNick = sourceProfile.groupNick
  }

  const candidateAliases = [
    ...safe.aliases,
    ...(!enforcePrivacyGuard &&
    previousGroupNick &&
    sourceProfile.groupNick &&
    previousGroupNick !== sourceProfile.groupNick
      ? [previousGroupNick]
      : []),
    ...(previousUserNick && safe.userNick && previousUserNick !== safe.userNick
      ? [previousUserNick]
      : []),
  ]
  mergeMemberProfileCollections(existing, {
    candidateAliases,
    traits: safe.traits,
    interests: safe.interests,
    notableFacts: safe.notableFacts,
  })
  existing.familiarity = Math.max(existing.familiarity, sourceProfile.familiarity)
  const blendedAffinity = roundTo((resolveProfileAffinity(existing) + sourceAffinity) / 2, 1)
  existing.affinity = blendedAffinity
  existing.warmth = affinityToWarmth(blendedAffinity)
  if (safe.relationshipNote && (!existing.relationshipNote || sourceProfile.updatedAt >= existing.updatedAt)) {
    existing.relationshipNote = safe.relationshipNote
  }
  if (safe.recentAffinityEvents?.length) {
    const combined = [
      ...(existing.recentAffinityEvents ?? []),
      ...safe.recentAffinityEvents,
    ].sort((a, b) => a.timestamp - b.timestamp)
    existing.recentAffinityEvents = dedupeByKey(
      combined,
      (event) => `${event.timestamp}|${event.delta}|${event.reason ?? ''}`,
    ).slice(-MAX_RECENT_AFFINITY_EVENTS)
  }
  existing.interactionCount = Math.max(existing.interactionCount, sourceProfile.interactionCount)
  existing.lastSeenAt = Math.max(existing.lastSeenAt, sourceProfile.lastSeenAt)
  existing.updatedAt = nowMs
  return existing
}

/**
 * Evaluates all long-term promotion candidates in a loaded group workspace directly
 * against the loaded `globalState` without repeated store loads or linear lookups.
 */
export function evaluateGroupPromotionsOnState(params: {
  sourceGroupId: string
  sourceState: GroupMemoryState
  globalState: GroupMemoryState
  config: MemorySystemConfig
  nowMs: number
}): {
  memoriesPromoted: number
  profilesPromoted: number
  hasCreatedGlobalMemory: boolean
  didTouchSource: boolean
  didTouchGlobal: boolean
} {
  const { sourceGroupId, sourceState, globalState, config, nowMs } = params
  if (
    !config.globalPromotionEnabled ||
    (!config.allowDirectAutoPromotion && sourceGroupId.startsWith(DIRECT_SCOPE_PREFIX))
  ) {
    return {
      memoriesPromoted: 0,
      profilesPromoted: 0,
      hasCreatedGlobalMemory: false,
      didTouchSource: false,
      didTouchGlobal: false,
    }
  }

  const enforcePrivacy = config.globalPrivacyGuardEnabled !== false
  let memoriesPromoted = 0
  let profilesPromoted = 0
  let hasCreatedGlobalMemory = false

  for (const node of sourceState.memories) {
    if (!isEligibleForLongTermPromotion(node, nowMs, config, sourceGroupId)) continue
    const outcome = promoteNodeToGlobalState({
      sourceGroupId,
      sourceNode: node,
      globalState,
      reason: 'long_term_strong',
      nowMs,
    })
    memoriesPromoted++
    if (outcome.wasCreated) hasCreatedGlobalMemory = true
  }

  for (const profile of Object.values(sourceState.profiles)) {
    if (!isProfileEligibleForGlobalPromotion(profile, config, sourceGroupId)) continue
    const existingGlobal = globalState.profiles[profile.userId]
    const needsSync =
      !existingGlobal ||
      profile.updatedAt > existingGlobal.updatedAt ||
      profile.familiarity > existingGlobal.familiarity + PROFILE_SYNC_FAMILIARITY_DELTA ||
      Math.abs(resolveProfileAffinity(profile) - resolveProfileAffinity(existingGlobal)) >=
        PROFILE_SYNC_AFFINITY_DELTA
    if (!needsSync) continue

    promoteProfileToGlobalState(profile, globalState, nowMs, enforcePrivacy)
    profilesPromoted++
  }

  return {
    memoriesPromoted,
    profilesPromoted,
    hasCreatedGlobalMemory,
    didTouchSource: memoriesPromoted > 0,
    didTouchGlobal: memoriesPromoted > 0 || profilesPromoted > 0,
  }
}

/**
 * Audits all active memories and member profiles inside `__global__` to uncover
 * privacy risks, DM leaks, group-bound chatter, or un-sanitized group cards.
 */
export function auditGlobalWorkspaceState(
  globalState: GroupMemoryState,
  config: Readonly<MemorySystemConfig>,
): GlobalWorkspaceAuditReport {
  const privacyRiskMemories: GlobalMemoryAuditItem[] = []
  const scopeRiskMemories: GlobalMemoryAuditItem[] = []
  const profileIssues: GlobalProfileAuditItem[] = []

  for (const node of globalState.memories) {
    if (node.supersededBy) continue
    const assessment = assessMemoryNodeForGlobal(node, {
      allowDirectSource: Boolean(config.allowDirectAutoPromotion),
      isManual: node.promotionReason === 'manual',
    })
    if (assessment.severity === 'block_privacy') {
      privacyRiskMemories.push({
        memoryId: node.id,
        summary: node.summary,
        type: node.type,
        sourceGroupId: node.sourceGroupId,
        promotionReason: node.promotionReason,
        isPinned: node.isPinned,
        assessment,
      })
    } else if (assessment.severity === 'block_scope') {
      scopeRiskMemories.push({
        memoryId: node.id,
        summary: node.summary,
        type: node.type,
        sourceGroupId: node.sourceGroupId,
        promotionReason: node.promotionReason,
        isPinned: node.isPinned,
        assessment,
      })
    }
  }

  for (const profile of Object.values(globalState.profiles)) {
    const hasGroupNick = Boolean(profile.groupNick?.trim())
    const unsafeFacts = profile.notableFacts.filter((fact) => !isProfileSnippetSafeForGlobal(fact))
    const unsafeTraits = profile.traits.filter((trait) => !isProfileSnippetSafeForGlobal(trait))
    const unsafeInterests = profile.interests.filter((interest) => !isProfileSnippetSafeForGlobal(interest))
    const unsafeRelationshipNote = Boolean(
      profile.relationshipNote && !isProfileSnippetSafeForGlobal(profile.relationshipNote),
    )
    if (
      hasGroupNick ||
      unsafeFacts.length > 0 ||
      unsafeTraits.length > 0 ||
      unsafeInterests.length > 0 ||
      unsafeRelationshipNote
    ) {
      profileIssues.push({
        userId: profile.userId,
        displayName: profile.displayName,
        hasGroupNick,
        unsafeFacts,
        unsafeTraits,
        unsafeInterests,
        unsafeRelationshipNote,
      })
    }
  }

  return {
    totalMemories: globalState.memories.filter((memory) => !memory.supersededBy).length,
    totalProfiles: Object.keys(globalState.profiles).length,
    privacyRiskMemories,
    scopeRiskMemories,
    profileIssues,
  }
}
