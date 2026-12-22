import { randomUUID } from 'node:crypto'
import { dedupeByKey } from '../utils/collections.js'
import { neutralizeActionTags } from '../utils/fs.js'
import { MS_PER_HOUR, roundTo } from '../utils/math.js'
import {
  affinityToWarmth,
  MAX_RECENT_AFFINITY_EVENTS,
  resolveProfileAffinity,
} from './affinity.js'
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
const PROFILE_PROMOTION_MIN_DETAILS = 2
const PROFILE_PROMOTION_AFFINITY_DEVIATION = 22
const PROFILE_SYNC_FAMILIARITY_DELTA = 5
const PROFILE_SYNC_AFFINITY_DELTA = 4
const EXISTING_GLOBAL_STABILITY_BOOST = 1.2
const NEW_GLOBAL_STABILITY_BOOST = 1.35
const SUMMARY_REPLACE_LENGTH_RATIO = 0.85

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
 * worthy of ascending into the global memory workspace.
 */
export function isEligibleForLongTermPromotion(
  node: MemoryNode,
  nowMs: number,
  config: MemorySystemConfig,
): boolean {
  if (
    !config.globalPromotionEnabled ||
    node.supersededBy ||
    node.promotedToGlobalId ||
    node.scope === 'global' ||
    node.allowGlobalPromotion === false ||
    (node.type === 'inside_joke' && node.allowGlobalPromotion !== true) ||
    node.importance < config.promotionMinImportance
  ) {
    return false
  }

  const intensity = Math.max(node.emotionalArousal, Math.abs(node.emotionalValence))
  if (intensity < config.promotionMinEmotionalIntensity) return false

  const ageHours = Math.max(0, (nowMs - node.createdAt) / MS_PER_HOUR)
  const hasLongRecalls = node.recallCount >= config.promotionMinRecalls
  const hasLongAge = ageHours >= config.promotionMinAgeHours
  const hasStrongStability = node.stabilityHours >= config.promotionMinStabilityHours

  return (
    (hasLongRecalls && (hasLongAge || hasStrongStability)) ||
    (hasLongAge && node.stabilityHours >= config.promotionMinStabilityHours * LONG_AGE_STABILITY_MULTIPLIER)
  )
}

/**
 * Evaluates whether a group member profile represents a strong, long-term relationship
 * worthy of ascending into the global member impression store.
 */
export function isProfileEligibleForGlobalPromotion(
  profile: MemberProfile,
  config: MemorySystemConfig,
): boolean {
  if (
    !config.globalPromotionEnabled ||
    profile.familiarity < config.promotionMinFamiliarity ||
    profile.interactionCount < config.promotionMinInteractions
  ) {
    return false
  }
  const detailCount = profile.traits.length + profile.interests.length + profile.notableFacts.length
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
 * Promotes or merges a group `MemberProfile` into `globalState`, archiving any replaced
 * nicknames into `aliases` before updating active identity fields.
 */
export function promoteProfileToGlobalState(
  sourceProfile: MemberProfile,
  globalState: GroupMemoryState,
  nowMs: number,
): MemberProfile {
  const sourceAffinity = resolveProfileAffinity(sourceProfile)
  const existing = globalState.profiles[sourceProfile.userId]
  if (!existing) {
    const clonedProfile: MemberProfile = {
      ...sourceProfile,
      affinity: sourceAffinity,
      warmth: affinityToWarmth(sourceAffinity),
      aliases: [...sourceProfile.aliases],
      traits: [...sourceProfile.traits],
      interests: [...sourceProfile.interests],
      notableFacts: [...sourceProfile.notableFacts],
      ...(sourceProfile.recentAffinityEvents
        ? { recentAffinityEvents: sourceProfile.recentAffinityEvents.map((e) => ({ ...e })) }
        : {}),
      updatedAt: nowMs,
    }
    globalState.profiles[sourceProfile.userId] = clonedProfile
    return clonedProfile
  }

  const previousGroupNick = existing.groupNick
  const previousUserNick = existing.userNick
  existing.displayName = sourceProfile.displayName || existing.displayName
  if (sourceProfile.userNick) existing.userNick = sourceProfile.userNick
  if (sourceProfile.groupNick) existing.groupNick = sourceProfile.groupNick

  const candidateAliases = [
    ...sourceProfile.aliases,
    ...(previousGroupNick && sourceProfile.groupNick && previousGroupNick !== sourceProfile.groupNick
      ? [previousGroupNick]
      : []),
    ...(previousUserNick && sourceProfile.userNick && previousUserNick !== sourceProfile.userNick
      ? [previousUserNick]
      : []),
  ]
  mergeMemberProfileCollections(existing, {
    candidateAliases,
    traits: sourceProfile.traits,
    interests: sourceProfile.interests,
    notableFacts: sourceProfile.notableFacts,
  })
  existing.familiarity = Math.max(existing.familiarity, sourceProfile.familiarity)
  const blendedAffinity = roundTo((resolveProfileAffinity(existing) + sourceAffinity) / 2, 1)
  existing.affinity = blendedAffinity
  existing.warmth = affinityToWarmth(blendedAffinity)
  if (sourceProfile.relationshipNote && (!existing.relationshipNote || sourceProfile.updatedAt >= existing.updatedAt)) {
    existing.relationshipNote = sourceProfile.relationshipNote
  }
  if (sourceProfile.recentAffinityEvents?.length) {
    const combined = [
      ...(existing.recentAffinityEvents ?? []),
      ...sourceProfile.recentAffinityEvents,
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
  let memoriesPromoted = 0
  let profilesPromoted = 0
  let hasCreatedGlobalMemory = false

  for (const node of sourceState.memories) {
    if (!isEligibleForLongTermPromotion(node, nowMs, config)) continue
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
    if (!isProfileEligibleForGlobalPromotion(profile, config)) continue
    const existingGlobal = globalState.profiles[profile.userId]
    const needsSync =
      !existingGlobal ||
      profile.updatedAt > existingGlobal.updatedAt ||
      profile.familiarity > existingGlobal.familiarity + PROFILE_SYNC_FAMILIARITY_DELTA ||
      Math.abs(resolveProfileAffinity(profile) - resolveProfileAffinity(existingGlobal)) >=
        PROFILE_SYNC_AFFINITY_DELTA
    if (!needsSync) continue

    promoteProfileToGlobalState(profile, globalState, nowMs)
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
