import { dedupeByKey } from '../utils/collections.js'
import { roundTo } from '../utils/math.js'
import {
  affinityToWarmth,
  MAX_RECENT_AFFINITY_EVENTS,
  resolveProfileAffinity,
} from './affinity.js'
import {
  mergeMemberProfileCollections,
  mergeMemoryMetadata,
  mergeUniqueCaseInsensitive,
} from './promotion.js'
import { computeTokenSetOverlap, getMemorySummaryTokenSet } from './retriever.js'
import { MEMORY_LIMITS, type GroupMemoryState } from './types.js'

const WORKING_KEY_CONTENT_PREVIEW_LEN = 40
const OPENID_GROUP_NAME_REGEX = /^群\s+[0-9A-F]{16,}$/i

function buildWorkingMessageKey(id: string, timestamp: number, content: string): string {
  return `${id || ''}|${timestamp}|${content.slice(0, WORKING_KEY_CONTENT_PREVIEW_LEN)}`
}

function mergeWorkingBuffers(
  sourceState: GroupMemoryState,
  targetState: GroupMemoryState,
  maxWorkingSize: number,
): number {
  const seenKeys = new Set(
    targetState.workingBuffer.map((message) =>
      buildWorkingMessageKey(message.id, message.timestamp, message.content),
    ),
  )

  let mergedCount = 0
  for (const message of sourceState.workingBuffer) {
    const key = buildWorkingMessageKey(message.id, message.timestamp, message.content)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    targetState.workingBuffer.push(message)
    mergedCount++
  }

  targetState.workingBuffer.sort((a, b) => a.timestamp - b.timestamp)
  if (targetState.workingBuffer.length > maxWorkingSize) {
    targetState.workingBuffer = targetState.workingBuffer.slice(-maxWorkingSize)
  }

  return mergedCount
}

function mergeActiveMemories(
  sourceState: GroupMemoryState,
  targetState: GroupMemoryState,
  targetGroupId: string,
): number {
  let mergedCount = 0
  for (const sourceMemory of sourceState.memories) {
    const sourceTokens = getMemorySummaryTokenSet(sourceMemory)
    const duplicate = targetState.memories.find(
      (existing) =>
        !existing.supersededBy &&
        computeTokenSetOverlap(getMemorySummaryTokenSet(existing), sourceTokens) >=
          MEMORY_LIMITS.globalDuplicateSimilarity,
    )

    if (duplicate) {
      duplicate.importance = Math.max(duplicate.importance, sourceMemory.importance)
      duplicate.stabilityHours = Math.max(duplicate.stabilityHours, sourceMemory.stabilityHours)
      duplicate.recallCount = Math.max(duplicate.recallCount, sourceMemory.recallCount)
      duplicate.isPinned = duplicate.isPinned || sourceMemory.isPinned
      mergeMemoryMetadata(duplicate, sourceMemory)
      continue
    }

    targetState.memories.push({
      ...sourceMemory,
      groupId: targetGroupId,
      entities: [...sourceMemory.entities],
      participants: [...sourceMemory.participants],
      participantNames: [...sourceMemory.participantNames],
      relatedIds: [...sourceMemory.relatedIds],
    })
    mergedCount++
  }

  return mergedCount
}

function mergeArchivedMemories(
  sourceState: GroupMemoryState,
  targetState: GroupMemoryState,
): void {
  const existingIds = new Set(targetState.archivedMemories.map((archived) => archived.id))
  for (const archived of sourceState.archivedMemories) {
    if (existingIds.has(archived.id)) continue
    targetState.archivedMemories.push({ ...archived })
    existingIds.add(archived.id)
  }
  targetState.archivedMemories = targetState.archivedMemories.slice(-MEMORY_LIMITS.maxArchivedMemories)
}

function mergeProfiles(
  sourceState: GroupMemoryState,
  targetState: GroupMemoryState,
  nowMs: number,
): number {
  let mergedCount = 0
  for (const [userId, sourceProfile] of Object.entries(sourceState.profiles)) {
    const existing = targetState.profiles[userId]
    if (!existing) {
      const resolvedAffinity = resolveProfileAffinity(sourceProfile)
      targetState.profiles[userId] = {
        ...sourceProfile,
        affinity: resolvedAffinity,
        warmth: affinityToWarmth(resolvedAffinity),
        aliases: [...sourceProfile.aliases],
        traits: [...sourceProfile.traits],
        interests: [...sourceProfile.interests],
        notableFacts: [...sourceProfile.notableFacts],
        ...(sourceProfile.recentAffinityEvents
          ? { recentAffinityEvents: sourceProfile.recentAffinityEvents.map((e) => ({ ...e })) }
          : {}),
      }
      mergedCount++
      continue
    }

    if (sourceProfile.userNick && !existing.userNick) existing.userNick = sourceProfile.userNick
    if (sourceProfile.groupNick && !existing.groupNick) existing.groupNick = sourceProfile.groupNick

    mergeMemberProfileCollections(existing, {
      candidateAliases: [
        sourceProfile.displayName,
        sourceProfile.userNick ?? '',
        sourceProfile.groupNick ?? '',
        ...sourceProfile.aliases,
      ],
      traits: sourceProfile.traits,
      interests: sourceProfile.interests,
      notableFacts: sourceProfile.notableFacts,
    })

    const existingWeight = Math.max(1, existing.interactionCount)
    const sourceWeight = Math.max(1, sourceProfile.interactionCount)
    const mergedAffinity = roundTo(
      (resolveProfileAffinity(existing) * existingWeight +
        resolveProfileAffinity(sourceProfile) * sourceWeight) /
        (existingWeight + sourceWeight),
      1,
    )
    existing.affinity = mergedAffinity
    existing.warmth = affinityToWarmth(mergedAffinity)
    if (sourceProfile.relationshipNote && (!existing.relationshipNote || sourceProfile.updatedAt > existing.updatedAt)) {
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
    if (sourceProfile.lastAffinityChangeAt) {
      existing.lastAffinityChangeAt = Math.max(
        existing.lastAffinityChangeAt ?? 0,
        sourceProfile.lastAffinityChangeAt,
      )
    }

    existing.familiarity = Math.max(existing.familiarity, sourceProfile.familiarity)
    existing.interactionCount += sourceProfile.interactionCount
    existing.lastSeenAt = Math.max(existing.lastSeenAt, sourceProfile.lastSeenAt)
    existing.updatedAt = nowMs
  }

  return mergedCount
}

/**
 * Merges working messages, active/archived memories, member profiles, and group culture
 * from `sourceState` into `targetState` in place with deduplication.
 */
export function mergeGroupWorkspaceStates(
  sourceState: GroupMemoryState,
  targetState: GroupMemoryState,
  options: { targetGroupId: string; maxWorkingSize: number; nowMs: number },
): {
  mergedMemories: number
  mergedProfiles: number
  mergedWorkingMessages: number
} {
  if (
    (!targetState.groupName || OPENID_GROUP_NAME_REGEX.test(targetState.groupName)) &&
    sourceState.groupName &&
    !OPENID_GROUP_NAME_REGEX.test(sourceState.groupName)
  ) {
    targetState.groupName = sourceState.groupName
  }

  const mergedWorkingMessages = mergeWorkingBuffers(sourceState, targetState, options.maxWorkingSize)
  const mergedMemories = mergeActiveMemories(sourceState, targetState, options.targetGroupId)
  mergeArchivedMemories(sourceState, targetState)
  const mergedProfiles = mergeProfiles(sourceState, targetState, options.nowMs)

  if (sourceState.groupCulture.length > 0) {
    targetState.groupCulture = mergeUniqueCaseInsensitive(
      targetState.groupCulture,
      sourceState.groupCulture,
      MEMORY_LIMITS.maxGroupCultureNotes,
    )
  }

  return { mergedMemories, mergedProfiles, mergedWorkingMessages }
}
