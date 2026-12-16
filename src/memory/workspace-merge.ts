import { mergeMemoryMetadata, mergeUniqueCaseInsensitive } from './promotion.js'
import { computeTokenSetOverlap, getMemorySummaryTokenSet } from './retriever.js'
import { MEMORY_LIMITS, type GroupMemoryState } from './types.js'

const WORKING_KEY_CONTENT_PREVIEW_LEN = 40
const OPENID_GROUP_NAME_RE = /^群\s+[0-9A-F]{16,}$/i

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
      targetState.profiles[userId] = {
        ...sourceProfile,
        aliases: [...sourceProfile.aliases],
        traits: [...sourceProfile.traits],
        interests: [...sourceProfile.interests],
        notableFacts: [...sourceProfile.notableFacts],
      }
      mergedCount++
      continue
    }

    if (sourceProfile.userNick && !existing.userNick) existing.userNick = sourceProfile.userNick
    if (sourceProfile.groupNick && !existing.groupNick) existing.groupNick = sourceProfile.groupNick

    const activeNames = new Set(
      [existing.userId, existing.displayName, existing.userNick, existing.groupNick]
        .filter((name): name is string => Boolean(name))
        .map((name) => name.toLowerCase()),
    )

    const candidateAliases = [
      sourceProfile.displayName,
      sourceProfile.userNick ?? '',
      sourceProfile.groupNick ?? '',
      ...sourceProfile.aliases,
    ].filter((name) => name && !activeNames.has(name.toLowerCase()))

    existing.aliases = mergeUniqueCaseInsensitive(
      existing.aliases,
      candidateAliases,
      MEMORY_LIMITS.maxProfileAliases,
    )
    existing.traits = mergeUniqueCaseInsensitive(
      existing.traits,
      sourceProfile.traits,
      MEMORY_LIMITS.maxProfileTraits,
    )
    existing.interests = mergeUniqueCaseInsensitive(
      existing.interests,
      sourceProfile.interests,
      MEMORY_LIMITS.maxProfileInterests,
    )
    existing.notableFacts = mergeUniqueCaseInsensitive(
      existing.notableFacts,
      sourceProfile.notableFacts,
      MEMORY_LIMITS.maxProfileFacts,
    )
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
  // Preserve a readable groupName if target didn't have one (prefer non-placeholder name)
  if (
    (!targetState.groupName || OPENID_GROUP_NAME_RE.test(targetState.groupName)) &&
    sourceState.groupName &&
    !OPENID_GROUP_NAME_RE.test(sourceState.groupName)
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
