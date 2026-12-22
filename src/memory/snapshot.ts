import { neutralizeActionTags } from '../utils/fs.js'
import {
  affinityToWarmth,
  DEFAULT_PROFILE_AFFINITY,
  DEFAULT_PROFILE_WARMTH,
  warmthToAffinity,
} from './affinity.js'
import { computeRetrievability } from './forgetting.js'
import { MemoryStore, sanitizeGroupMemoryState } from './store.js'
import {
  GLOBAL_MEMORY_SCOPE,
  MEMORY_LIMITS,
  type GroupMemoryState,
  type MemberProfile,
  type MemoryNode,
  type MemorySystemConfig,
} from './types.js'
import { mergeGroupWorkspaceStates } from './workspace-merge.js'

const CAPACITY_RETRIEVABILITY_WEIGHT = 0.65
const CAPACITY_IMPORTANCE_WEIGHT = 0.35
const IMPORTANCE_SCALE = 10
const MIN_CAPACITY_FLOOR = 10

/** Neutralizes action tags and truncates memory text to `maxChars`. */
export function clampMemoryText(text: string, maxChars: number): string {
  const trimmed = neutralizeActionTags(text.trim())
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars - 3)}...`
}

/** Creates an initialized member profile record with synchronized familiarity, affinity, and warmth. */
export function createDefaultMemberProfile(params: {
  userId: string
  displayName: string
  userNick?: string
  groupNick?: string
  familiarity: number
  affinity?: number
  warmth?: number
  interactionCount: number
  nowMs: number
}): MemberProfile {
  const affinity =
    typeof params.affinity === 'number' && Number.isFinite(params.affinity)
      ? params.affinity
      : typeof params.warmth === 'number' && Number.isFinite(params.warmth)
        ? warmthToAffinity(params.warmth)
        : DEFAULT_PROFILE_AFFINITY
  const warmth =
    typeof params.warmth === 'number' && Number.isFinite(params.warmth) && params.affinity === undefined
      ? params.warmth
      : affinity === DEFAULT_PROFILE_AFFINITY
        ? DEFAULT_PROFILE_WARMTH
        : affinityToWarmth(affinity)

  return {
    userId: params.userId,
    displayName: params.displayName,
    ...(params.userNick ? { userNick: params.userNick } : {}),
    ...(params.groupNick ? { groupNick: params.groupNick } : {}),
    aliases: [],
    traits: [],
    interests: [],
    notableFacts: [],
    familiarity: params.familiarity,
    affinity,
    warmth,
    lastFamiliarityTouchAt: params.nowMs,
    lastSeenAt: params.nowMs,
    interactionCount: params.interactionCount,
    updatedAt: params.nowMs,
  }
}

/** Appends forgotten/evicted memory nodes into `state.archivedMemories` within the archive cap. */
export function archiveMemoryNodes(
  state: GroupMemoryState,
  nodes: MemoryNode[],
  nowMs: number,
): void {
  if (nodes.length === 0) return
  for (const node of nodes) {
    state.archivedMemories.push({
      id: node.id,
      type: node.type,
      summary: node.summary,
      createdAt: node.createdAt,
      forgottenAt: nowMs,
      recallCount: node.recallCount,
    })
  }
  state.archivedMemories = state.archivedMemories.slice(-MEMORY_LIMITS.maxArchivedMemories)
}

/** Enforces active memory count cap by archiving the lowest-retention unpinned nodes. */
export function enforceGroupMemoryCapacity(params: {
  state: GroupMemoryState
  globalConfig: Readonly<MemorySystemConfig>
  groupConfig: Readonly<MemorySystemConfig>
  nowMs: number
  protectedIds?: ReadonlySet<string>
}): void {
  const { state, globalConfig, groupConfig, nowMs, protectedIds } = params
  const cap =
    state.groupId === GLOBAL_MEMORY_SCOPE
      ? Math.max(MIN_CAPACITY_FLOOR, globalConfig.maxGlobalMemories)
      : Math.max(MIN_CAPACITY_FLOOR, groupConfig.maxActiveMemoriesPerGroup)
  if (state.memories.length <= cap) return

  const scored = state.memories.map((memory) => ({
    memory,
    keepScore:
      memory.isPinned || protectedIds?.has(memory.id)
        ? Infinity
        : computeRetrievability(memory, nowMs, groupConfig.forgettingRateMultiplier) *
            CAPACITY_RETRIEVABILITY_WEIGHT +
          (memory.importance / IMPORTANCE_SCALE) * CAPACITY_IMPORTANCE_WEIGHT,
  }))
  scored.sort((left, right) => right.keepScore - left.keepScore)

  const kept = scored.slice(0, cap).map((entry) => entry.memory)
  const dropped = scored.slice(cap).map((entry) => entry.memory)

  archiveMemoryNodes(state, dropped, nowMs)
  state.memories = kept
}

/** Exports a consistent deep-cloned snapshot of the global and all stored group memory workspaces. */
export async function exportMemorySnapshot(store: MemoryStore): Promise<{
  global: GroupMemoryState
  groups: Record<string, GroupMemoryState>
}> {
  await store.flushAll()
  const [globalState, groupIds] = await Promise.all([
    store.loadGlobal(),
    store.listStoredGroupIds(),
  ])
  const groups: Record<string, GroupMemoryState> = {}
  for (const groupId of [...groupIds].sort()) {
    const state = await store.load(groupId)
    groups[groupId] = structuredClone(state)
  }
  return {
    global: structuredClone(globalState),
    groups,
  }
}

/**
 * Imports a global + per-group memory snapshot in either `replace` or `merge` mode,
 * preserving capacity caps and atomic disk persistence.
 */
export async function importMemorySnapshot(params: {
  store: MemoryStore
  globalConfig: Readonly<MemorySystemConfig>
  getGroupConfig: (scopeId: string) => Readonly<MemorySystemConfig>
  snapshot: {
    global?: unknown
    groups?: Record<string, unknown>
  }
  mode: 'replace' | 'merge'
  nowMs: number
}): Promise<{
  globalMemories: number
  globalProfiles: number
  groupsImported: number
  groupsRemoved: number
  totalMemories: number
  totalProfiles: number
}> {
  const { store, globalConfig, getGroupConfig, snapshot, mode, nowMs } = params
  await store.flushAll()

  let globalMemories = 0
  let globalProfiles = 0
  if (snapshot.global !== undefined) {
    const sanitizedGlobal = sanitizeGroupMemoryState(
      snapshot.global,
      GLOBAL_MEMORY_SCOPE,
      '全局工作区',
      nowMs,
    )
    if (sanitizedGlobal) {
      if (mode === 'replace') {
        const saved = await store.replaceState(GLOBAL_MEMORY_SCOPE, sanitizedGlobal.state, nowMs, {
          isAlreadySanitized: true,
        })
        globalMemories = saved.memories.length
        globalProfiles = Object.keys(saved.profiles).length
      } else {
        const currentGlobal = await store.loadGlobal()
        mergeGroupWorkspaceStates(sanitizedGlobal.state, currentGlobal, {
          targetGroupId: GLOBAL_MEMORY_SCOPE,
          maxWorkingSize: globalConfig.workingBufferSize,
          nowMs,
        })
        enforceGroupMemoryCapacity({
          state: currentGlobal,
          globalConfig,
          groupConfig: globalConfig,
          nowMs,
        })
        store.markDirty(GLOBAL_MEMORY_SCOPE)
        await store.flushGroup(GLOBAL_MEMORY_SCOPE)
        globalMemories = currentGlobal.memories.length
        globalProfiles = Object.keys(currentGlobal.profiles).length
      }
    }
  }

  const incomingGroups =
    snapshot.groups && typeof snapshot.groups === 'object' && !Array.isArray(snapshot.groups)
      ? snapshot.groups
      : {}

  const incomingGroupIds = new Set<string>()
  for (const rawGroupId of Object.keys(incomingGroups)) {
    const groupId = rawGroupId.trim()
    if (groupId && groupId !== GLOBAL_MEMORY_SCOPE) {
      incomingGroupIds.add(groupId)
    }
  }

  let groupsRemoved = 0
  if (mode === 'replace') {
    const existingGroupIds = await store.listStoredGroupIds()
    for (const existingId of existingGroupIds) {
      if (!incomingGroupIds.has(existingId) && (await store.deleteGroup(existingId))) {
        groupsRemoved++
      }
    }
  }

  let groupsImported = 0
  let totalMemories = globalMemories
  let totalProfiles = globalProfiles

  for (const groupId of [...incomingGroupIds].sort()) {
    const sanitized = sanitizeGroupMemoryState(incomingGroups[groupId], groupId, undefined, nowMs)
    if (!sanitized) continue

    const groupConfig = getGroupConfig(groupId)
    if (mode === 'replace') {
      const saved = await store.replaceState(groupId, sanitized.state, nowMs, {
        isAlreadySanitized: true,
      })
      groupsImported++
      totalMemories += saved.memories.length
      totalProfiles += Object.keys(saved.profiles).length
      continue
    }

    const existing = await store.load(groupId, sanitized.state.groupName)
    const hasExistingData =
      existing.workingBuffer.length > 0 ||
      existing.memories.length > 0 ||
      existing.archivedMemories.length > 0 ||
      Object.keys(existing.profiles).length > 0 ||
      existing.groupCulture.length > 0

    if (!hasExistingData) {
      const saved = await store.replaceState(groupId, sanitized.state, nowMs, {
        isAlreadySanitized: true,
      })
      groupsImported++
      totalMemories += saved.memories.length
      totalProfiles += Object.keys(saved.profiles).length
    } else {
      mergeGroupWorkspaceStates(sanitized.state, existing, {
        targetGroupId: groupId,
        maxWorkingSize: groupConfig.workingBufferSize,
        nowMs,
      })
      enforceGroupMemoryCapacity({ state: existing, globalConfig, groupConfig, nowMs })
      store.markDirty(groupId)
      await store.flushGroup(groupId)
      groupsImported++
      totalMemories += existing.memories.length
      totalProfiles += Object.keys(existing.profiles).length
    }
  }

  await store.flushAll()
  return {
    globalMemories,
    globalProfiles,
    groupsImported,
    groupsRemoved,
    totalMemories,
    totalProfiles,
  }
}
