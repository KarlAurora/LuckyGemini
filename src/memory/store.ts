import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteFile, isSafeObjectKey, readJsonFileSafely } from '../utils/fs.js'
import { clamp, roundTo } from '../utils/math.js'
import {
  affinityToWarmth,
  DEFAULT_PROFILE_AFFINITY,
  MAX_AFFINITY_REASON_CHARS,
  MAX_RECENT_AFFINITY_EVENTS,
  MAX_RELATIONSHIP_NOTE_CHARS,
  warmthToAffinity,
} from './affinity.js'
import {
  GLOBAL_MEMORY_SCOPE,
  type AffinityEventEntry,
  type GroupMemoryState,
  type MemberProfile,
  type MemoryNode,
} from './types.js'

const DEFAULT_STORE_DEBOUNCE_MS = 1500
const PASSIVE_STORE_DEBOUNCE_MS = 10_000
const DEFAULT_MAX_CACHED_GROUPS = 128
const MIN_CACHED_GROUPS = 8
const SUMMARY_READ_CONCURRENCY = 16
const DEFAULT_FALLBACK_STABILITY_HOURS = 48
const DEFAULT_FALLBACK_IMPORTANCE = 5
const DEFAULT_FALLBACK_AROUSAL = 0.25
const JSON_FILE_EXT = '.json'
const CORRUPT_BACKUP_MARKER = '.corrupt-'
const GLOBAL_WORKSPACE_LABEL = '全局工作区'

/** Lightweight per-group summary returned without thrashing the hot in-memory LRU cache. */
export interface GroupMemorySummary {
  groupId: string
  groupName?: string
  memories: number
  profiles: number
}

function encodeGroupFileName(groupId: string): string {
  const encoded = Buffer.from(groupId, 'utf8').toString('base64url')
  return `${encoded}${JSON_FILE_EXT}`
}

function createEmptyGroupState(groupId: string, groupName?: string): GroupMemoryState {
  return {
    version: 1,
    groupId,
    ...(groupName ? { groupName } : {}),
    workingBuffer: [],
    unconsolidatedCount: 0,
    lastConsolidatedAt: 0,
    memories: [],
    archivedMemories: [],
    profiles: {},
    groupCulture: [],
  }
}

/**
 * Validates and migrates legacy persisted memory nodes (`pinned` -> `isPinned`) and repairs
 * missing/non-finite numeric fields (`stabilityHours`, `lastRecalledAt`, `importance`, etc.)
 * so forgetting curves never degenerate to `NaN`.
 */
function migrateAndSanitizeMemoryNodes(memories: unknown[], nowMs = Date.now()): {
  sanitized: MemoryNode[]
  wasMigrated: boolean
} {
  let wasMigrated = false
  const sanitized: MemoryNode[] = []

  for (const rawNode of memories) {
    if (!rawNode || typeof rawNode !== 'object') {
      wasMigrated = true
      continue
    }
    const node = rawNode as MemoryNode & { pinned?: boolean }
    if (typeof node.id !== 'string' || typeof node.summary !== 'string') {
      wasMigrated = true
      continue
    }

    if ('pinned' in node) {
      if (typeof node.isPinned !== 'boolean') {
        node.isPinned = Boolean(node.pinned)
      }
      delete node.pinned
      wasMigrated = true
    } else if (typeof node.isPinned !== 'boolean') {
      node.isPinned = false
      wasMigrated = true
    }

    if (!Number.isFinite(node.stabilityHours) || node.stabilityHours <= 0) {
      node.stabilityHours = DEFAULT_FALLBACK_STABILITY_HOURS
      wasMigrated = true
    }
    if (!Number.isFinite(node.createdAt)) {
      node.createdAt = nowMs
      wasMigrated = true
    }
    if (!Number.isFinite(node.lastRecalledAt)) {
      node.lastRecalledAt = node.createdAt
      wasMigrated = true
    }
    if (!Number.isFinite(node.importance)) {
      node.importance = DEFAULT_FALLBACK_IMPORTANCE
      wasMigrated = true
    } else {
      const clampedImportance = clamp(Math.round(node.importance), 1, 10)
      if (clampedImportance !== node.importance) {
        node.importance = clampedImportance
        wasMigrated = true
      }
    }
    if (!Number.isFinite(node.recallCount) || node.recallCount < 0) {
      node.recallCount = 0
      wasMigrated = true
    }
    if (!Number.isFinite(node.emotionalValence)) {
      node.emotionalValence = 0
      wasMigrated = true
    }
    if (!Number.isFinite(node.emotionalArousal)) {
      node.emotionalArousal = DEFAULT_FALLBACK_AROUSAL
      wasMigrated = true
    }
    if (typeof node.gist !== 'string') {
      node.gist = node.summary
      wasMigrated = true
    }
    if (!Array.isArray(node.participants)) {
      node.participants = []
      wasMigrated = true
    }
    if (!Array.isArray(node.participantNames)) {
      node.participantNames = []
      wasMigrated = true
    }
    if (!Array.isArray(node.entities)) {
      node.entities = []
      wasMigrated = true
    }
    if (!Array.isArray(node.relatedIds)) {
      node.relatedIds = []
      wasMigrated = true
    }
    sanitized.push(node)
  }

  return { sanitized, wasMigrated }
}

const VALID_AFFINITY_EVENT_SOURCES = new Set<AffinityEventEntry['source']>([
  'chat',
  'model',
  'consolidation',
  'event',
  'manual',
])

function sanitizeMemberProfile(
  key: string,
  rawProfile: Record<string, unknown>,
  nowMs: number,
): { profile: MemberProfile; wasMigrated: boolean } {
  let wasMigrated = false
  const profile = rawProfile as unknown as MemberProfile

  if (typeof profile.userId !== 'string' || !profile.userId.trim()) {
    profile.userId = key
    wasMigrated = true
  }
  if (typeof profile.displayName !== 'string' || !profile.displayName.trim()) {
    profile.displayName = profile.groupNick || profile.userNick || profile.userId
    wasMigrated = true
  }
  if (!Array.isArray(profile.aliases)) {
    profile.aliases = []
    wasMigrated = true
  }
  if (!Array.isArray(profile.traits)) {
    profile.traits = []
    wasMigrated = true
  }
  if (!Array.isArray(profile.interests)) {
    profile.interests = []
    wasMigrated = true
  }
  if (!Array.isArray(profile.notableFacts)) {
    profile.notableFacts = []
    wasMigrated = true
  }
  if (!Number.isFinite(profile.familiarity)) {
    profile.familiarity = 0
    wasMigrated = true
  } else {
    const clampedFam = roundTo(clamp(profile.familiarity, 0, 100), 1)
    if (clampedFam !== profile.familiarity) {
      profile.familiarity = clampedFam
      wasMigrated = true
    }
  }

  const hasValidAffinity = typeof profile.affinity === 'number' && Number.isFinite(profile.affinity)
  const hasValidWarmth = typeof profile.warmth === 'number' && Number.isFinite(profile.warmth)
  if (hasValidAffinity) {
    const clampedAff = roundTo(clamp(profile.affinity!, 0, 100), 1)
    const syncedWarmth = affinityToWarmth(clampedAff)
    if (clampedAff !== profile.affinity || !hasValidWarmth || Math.abs(profile.warmth - syncedWarmth) > 0.02) {
      profile.affinity = clampedAff
      profile.warmth = syncedWarmth
      wasMigrated = true
    }
  } else if (hasValidWarmth) {
    const clampedWarmth = roundTo(clamp(profile.warmth, -1, 1), 2)
    profile.warmth = clampedWarmth
    profile.affinity = warmthToAffinity(clampedWarmth)
    wasMigrated = true
  } else {
    profile.affinity = DEFAULT_PROFILE_AFFINITY
    profile.warmth = affinityToWarmth(DEFAULT_PROFILE_AFFINITY)
    wasMigrated = true
  }

  if (typeof profile.relationshipNote === 'string') {
    const trimmed = profile.relationshipNote.trim().slice(0, MAX_RELATIONSHIP_NOTE_CHARS)
    if (!trimmed) {
      delete profile.relationshipNote
      wasMigrated = true
    } else if (trimmed !== profile.relationshipNote) {
      profile.relationshipNote = trimmed
      wasMigrated = true
    }
  } else if (profile.relationshipNote !== undefined) {
    delete profile.relationshipNote
    wasMigrated = true
  }

  if (Array.isArray(profile.recentAffinityEvents)) {
    const cleanedEvents: AffinityEventEntry[] = []
    for (const rawEvent of profile.recentAffinityEvents) {
      if (!rawEvent || typeof rawEvent !== 'object') {
        wasMigrated = true
        continue
      }
      const ev = rawEvent as unknown as Record<string, unknown>
      if (
        typeof ev.timestamp !== 'number' ||
        !Number.isFinite(ev.timestamp) ||
        typeof ev.delta !== 'number' ||
        !Number.isFinite(ev.delta) ||
        typeof ev.resultingAffinity !== 'number' ||
        !Number.isFinite(ev.resultingAffinity)
      ) {
        wasMigrated = true
        continue
      }
      const source = VALID_AFFINITY_EVENT_SOURCES.has(ev.source as AffinityEventEntry['source'])
        ? (ev.source as AffinityEventEntry['source'])
        : 'chat'
      cleanedEvents.push({
        timestamp: ev.timestamp,
        delta: roundTo(ev.delta, 1),
        resultingAffinity: roundTo(clamp(ev.resultingAffinity, 0, 100), 1),
        source,
        ...(typeof ev.reason === 'string' && ev.reason.trim()
          ? { reason: ev.reason.trim().slice(0, MAX_AFFINITY_REASON_CHARS) }
          : {}),
      })
    }
    const capped = cleanedEvents.slice(-MAX_RECENT_AFFINITY_EVENTS)
    if (capped.length !== profile.recentAffinityEvents.length) wasMigrated = true
    profile.recentAffinityEvents = capped
  } else if (profile.recentAffinityEvents !== undefined) {
    delete profile.recentAffinityEvents
    wasMigrated = true
  }

  if (!Number.isFinite(profile.interactionCount) || profile.interactionCount < 0) {
    profile.interactionCount = 0
    wasMigrated = true
  }
  if (!Number.isFinite(profile.lastSeenAt)) {
    profile.lastSeenAt = nowMs
    wasMigrated = true
  }
  if (!Number.isFinite(profile.updatedAt)) {
    profile.updatedAt = profile.lastSeenAt
    wasMigrated = true
  }

  return { profile, wasMigrated }
}

/**
 * Validates and normalizes an untrusted/persisted `GroupMemoryState` object (e.g. from disk or a backup bundle),
 * ensuring required containers exist and numeric forgetting/affinity fields are finite.
 */
export function sanitizeGroupMemoryState(
  raw: unknown,
  expectedGroupId: string,
  groupNameOverride?: string,
  nowMs = Date.now(),
): { state: GroupMemoryState; wasMigrated: boolean } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const parsed = raw as Record<string, unknown>
  if (parsed.version !== 1 || typeof parsed.groupId !== 'string') return undefined

  const cloned = structuredClone(parsed) as unknown as GroupMemoryState
  let wasMigrated = cloned.groupId !== expectedGroupId
  cloned.groupId = expectedGroupId

  if (!Array.isArray(cloned.workingBuffer)) {
    cloned.workingBuffer = []
    wasMigrated = true
  }
  if (!Array.isArray(cloned.memories)) {
    cloned.memories = []
    wasMigrated = true
  }
  if (!Array.isArray(cloned.archivedMemories)) {
    cloned.archivedMemories = []
    wasMigrated = true
  }
  if (!cloned.profiles || typeof cloned.profiles !== 'object' || Array.isArray(cloned.profiles)) {
    cloned.profiles = {}
    wasMigrated = true
  } else {
    const cleanProfiles: Record<string, MemberProfile> = {}
    for (const [key, value] of Object.entries(cloned.profiles)) {
      if (!isSafeObjectKey(key) || !value || typeof value !== 'object' || Array.isArray(value)) {
        wasMigrated = true
        continue
      }
      const sanitizedProfile = sanitizeMemberProfile(
        key,
        value as unknown as Record<string, unknown>,
        nowMs,
      )
      cleanProfiles[key] = sanitizedProfile.profile
      if (sanitizedProfile.wasMigrated) wasMigrated = true
    }
    cloned.profiles = cleanProfiles
  }
  if (!Array.isArray(cloned.groupCulture)) {
    cloned.groupCulture = []
    wasMigrated = true
  }
  if (!Number.isFinite(cloned.unconsolidatedCount)) {
    cloned.unconsolidatedCount = 0
    wasMigrated = true
  }
  if (!Number.isFinite(cloned.lastConsolidatedAt)) {
    cloned.lastConsolidatedAt = 0
    wasMigrated = true
  }
  if (groupNameOverride) {
    cloned.groupName = groupNameOverride
  }

  const { sanitized, wasMigrated: nodesMigrated } = migrateAndSanitizeMemoryNodes(
    cloned.memories,
    nowMs,
  )
  cloned.memories = sanitized
  return { state: cloned, wasMigrated: wasMigrated || nodesMigrated }
}

/**
 * Zero-native-dependency atomic JSON store for per-group memories.
 * Serializes per-group writes, preserves corrupted files as read-only backups instead of
 * silently overwriting them, and bounds in-memory group cache via LRU eviction.
 */
export class MemoryStore {
  private resolvedMemoryRoot?: string
  private resolvedGroupsDir?: string
  private readonly dirResolver: () => Promise<string>
  private readonly cache = new Map<string, GroupMemoryState>()
  private readonly summaryIndex = new Map<string, GroupMemorySummary>()
  private readonly scopeEpochs = new Map<string, number>()
  private readonly loadingPromises = new Map<string, Promise<GroupMemoryState>>()
  private readonly dirtyGroups = new Set<string>()
  private readonly readOnlyGroups = new Set<string>()
  private readonly writeChains = new Map<string, Promise<void>>()
  private flushTimer?: ReturnType<typeof setTimeout>
  private isFlushTimerPassive = false
  private hasEnsuredDir = false

  constructor(
    baseDir: string | (() => Promise<string>),
    private readonly debounceMs = DEFAULT_STORE_DEBOUNCE_MS,
    private readonly maxCachedGroups = DEFAULT_MAX_CACHED_GROUPS,
  ) {
    this.dirResolver = typeof baseDir === 'function' ? baseDir : async () => baseDir
  }

  /** Returns the current monotonic mutation epoch for `groupId` (incremented on delete/replace/clear). */
  getScopeEpoch(groupId: string): number {
    return this.scopeEpochs.get(groupId) ?? 0
  }

  /** Increments the mutation epoch for `groupId` to invalidate stale in-flight async commits. */
  bumpScopeEpoch(groupId: string): number {
    const next = (this.scopeEpochs.get(groupId) ?? 0) + 1
    this.scopeEpochs.set(groupId, next)
    return next
  }

  /** Returns true if `groupId` was switched to read-only protection due to a corrupted/unreadable file. */
  isReadOnly(groupId: string): boolean {
    return this.readOnlyGroups.has(groupId)
  }

  private updateSummaryIndex(state: GroupMemoryState): void {
    this.summaryIndex.set(state.groupId, {
      groupId: state.groupId,
      ...(state.groupName ? { groupName: state.groupName } : {}),
      memories: state.memories.length,
      profiles: Object.keys(state.profiles).length,
    })
  }

  private setCacheEntry(groupId: string, state: GroupMemoryState): void {
    if (this.cache.has(groupId)) {
      this.cache.delete(groupId)
    }
    this.cache.set(groupId, state)
    this.updateSummaryIndex(state)
    this.evictColdCacheEntries()
  }

  private evictColdCacheEntries(): void {
    const limit = Math.max(MIN_CACHED_GROUPS, this.maxCachedGroups)
    if (this.cache.size <= limit) return
    for (const key of this.cache.keys()) {
      if (this.cache.size <= limit) break
      if (
        key === GLOBAL_MEMORY_SCOPE ||
        this.dirtyGroups.has(key) ||
        this.writeChains.has(key) ||
        this.readOnlyGroups.has(key)
      ) {
        continue
      }
      this.cache.delete(key)
    }
  }

  private async ensureDir(): Promise<{ memoryRoot: string; groupsDir: string }> {
    if (!this.resolvedGroupsDir || !this.resolvedMemoryRoot) {
      const root = await this.dirResolver()
      this.resolvedMemoryRoot = join(root, 'memory')
      this.resolvedGroupsDir = join(this.resolvedMemoryRoot, 'groups')
    }
    if (!this.hasEnsuredDir) {
      await mkdir(this.resolvedGroupsDir, { recursive: true })
      this.hasEnsuredDir = true
    }
    return { memoryRoot: this.resolvedMemoryRoot, groupsDir: this.resolvedGroupsDir }
  }

  private async resolveFilePath(groupId: string): Promise<string> {
    const { memoryRoot, groupsDir } = await this.ensureDir()
    if (groupId === GLOBAL_MEMORY_SCOPE) {
      return join(memoryRoot, 'global.json')
    }
    return join(groupsDir, encodeGroupFileName(groupId))
  }

  /** Loads (or initializes) the cross-group Global Memory Workspace state. */
  async loadGlobal(): Promise<GroupMemoryState> {
    return this.load(GLOBAL_MEMORY_SCOPE, GLOBAL_WORKSPACE_LABEL)
  }

  /**
   * Loads a group's memory state from cache or disk, coalescing concurrent cold-start loads.
   */
  async load(groupId: string, groupName?: string): Promise<GroupMemoryState> {
    const cached = this.cache.get(groupId)
    if (cached) {
      this.cache.delete(groupId)
      this.cache.set(groupId, cached)
      if (groupName && !cached.groupName) cached.groupName = groupName
      return cached
    }

    const inFlight = this.loadingPromises.get(groupId)
    if (inFlight) {
      const state = await inFlight
      if (groupName && !state.groupName) state.groupName = groupName
      return state
    }

    const loadPromise = this.loadFromDisk(groupId, groupName).finally(() => {
      this.loadingPromises.delete(groupId)
    })
    this.loadingPromises.set(groupId, loadPromise)
    return loadPromise
  }

  private async loadFromDisk(groupId: string, groupName?: string): Promise<GroupMemoryState> {
    const startEpoch = this.getScopeEpoch(groupId)
    const filePath = await this.resolveFilePath(groupId)
    const readResult = await readJsonFileSafely<unknown>(filePath, 'MemoryStore', {
      backupMode: 'move',
    })

    if (readResult.status === 'missing') {
      const freshState = createEmptyGroupState(groupId, groupName)
      if (this.getScopeEpoch(groupId) === startEpoch) {
        this.setCacheEntry(groupId, freshState)
      }
      return this.cache.get(groupId) ?? freshState
    }

    if (readResult.status === 'ok') {
      const sanitizedResult = sanitizeGroupMemoryState(readResult.data, groupId, groupName)
      if (sanitizedResult) {
        if (this.getScopeEpoch(groupId) !== startEpoch) {
          return this.cache.get(groupId) ?? sanitizedResult.state
        }
        this.readOnlyGroups.delete(groupId)
        this.setCacheEntry(groupId, sanitizedResult.state)
        if (sanitizedResult.wasMigrated) {
          this.markDirty(groupId)
        }
        return sanitizedResult.state
      }
      // Valid JSON but wrong schema version / groupId: quarantine the file and enter read-only protection.
      const backupPath = `${filePath}${CORRUPT_BACKUP_MARKER}${Date.now()}.bak`
      await rename(filePath, backupPath).catch(() => {})
      console.warn(
        `[LuckyGemini/MemoryStore] Invalid memory schema for ${groupId}; moved to ${backupPath} and switched to read-only protection`,
      )
    }

    const protectedState = createEmptyGroupState(groupId, groupName)
    if (this.getScopeEpoch(groupId) === startEpoch) {
      this.readOnlyGroups.add(groupId)
      this.setCacheEntry(groupId, protectedState)
    }
    return this.cache.get(groupId) ?? protectedState
  }

  /** Marks a group state as modified and schedules a debounced atomic flush. */
  markDirty(groupId: string, urgency: 'immediate' | 'passive' = 'immediate'): void {
    if (this.readOnlyGroups.has(groupId)) return
    const cached = this.cache.get(groupId)
    if (cached) {
      this.updateSummaryIndex(cached)
    }
    this.dirtyGroups.add(groupId)
    if (this.debounceMs <= 0) {
      void this.flushGroup(groupId).catch(() => {})
      return
    }
    const targetDelay =
      urgency === 'passive'
        ? Math.max(this.debounceMs, PASSIVE_STORE_DEBOUNCE_MS)
        : this.debounceMs

    if (this.flushTimer && urgency === 'immediate' && this.isFlushTimerPassive) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
      this.isFlushTimerPassive = false
    }

    if (!this.flushTimer) {
      this.isFlushTimerPassive = urgency === 'passive'
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        this.isFlushTimerPassive = false
        void this.flushAll().catch(() => {})
      }, targetDelay)
      this.flushTimer.unref?.()
    }
  }

  /** Serializes and atomically writes a single group's cached memory state to disk. */
  async flushGroup(groupId: string): Promise<void> {
    if (this.readOnlyGroups.has(groupId)) {
      this.dirtyGroups.delete(groupId)
      return
    }
    const previousWrite = this.writeChains.get(groupId) ?? Promise.resolve()
    let currentWrite: Promise<void>
    currentWrite = previousWrite
      .catch(() => {})
      .then(async () => {
        const state = this.cache.get(groupId)
        if (!state || this.readOnlyGroups.has(groupId)) return
        this.updateSummaryIndex(state)
        this.dirtyGroups.delete(groupId)
        const filePath = await this.resolveFilePath(groupId)
        // Compact JSON eliminates pretty-print allocation and reduces disk write volume by ~30%.
        const payload = JSON.stringify(state)
        try {
          await atomicWriteFile(filePath, payload)
        } catch (error) {
          this.dirtyGroups.add(groupId)
          throw error
        }
      })
      .finally(() => {
        if (this.writeChains.get(groupId) === currentWrite) {
          this.writeChains.delete(groupId)
        }
      })

    this.writeChains.set(groupId, currentWrite)
    await currentWrite
  }

  /** Flushes every dirty group with per-group isolation and awaits all in-flight write chains. */
  async flushAll(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
      this.isFlushTimerPassive = false
    }
    const groupIds = new Set<string>([...this.dirtyGroups, ...this.writeChains.keys()])
    const failures: Array<{ groupId: string; error: unknown }> = []

    for (const groupId of groupIds) {
      try {
        if (this.dirtyGroups.has(groupId)) {
          await this.flushGroup(groupId)
        } else {
          await this.writeChains.get(groupId)?.catch(() => {})
        }
      } catch (error) {
        failures.push({ groupId, error })
      }
    }

    if (failures.length > 0) {
      if (this.dirtyGroups.size > 0 && this.debounceMs > 0 && !this.flushTimer) {
        this.isFlushTimerPassive = false
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined
          this.isFlushTimerPassive = false
          void this.flushAll().catch(() => {})
        }, this.debounceMs)
        this.flushTimer.unref?.()
      }
      throw new AggregateError(
        failures.map((item) => item.error),
        `Failed flushing ${failures.length} group memory store(s): ${failures.map((item) => item.groupId).join(', ')}`,
      )
    }
  }

  /** Removes a group workspace from memory cache and deletes its JSON file (protects global scope). */
  async deleteGroup(groupId: string): Promise<boolean> {
    if (!groupId || groupId === GLOBAL_MEMORY_SCOPE) return false
    this.bumpScopeEpoch(groupId)
    this.dirtyGroups.delete(groupId)
    this.readOnlyGroups.delete(groupId)
    this.summaryIndex.delete(groupId)
    const existedInCache = this.cache.delete(groupId)
    const pendingWrite = this.writeChains.get(groupId)
    if (pendingWrite) {
      await pendingWrite.catch(() => {})
      if (this.writeChains.get(groupId) === pendingWrite) {
        this.writeChains.delete(groupId)
      }
    }
    const filePath = await this.resolveFilePath(groupId)
    try {
      await rm(filePath, { force: false })
      return true
    } catch {
      return existedInCache
    }
  }

  /**
   * Returns lightweight metadata summaries for all non-global stored groups without evicting
   * hot active chat groups from the in-memory LRU cache.
   */
  async listGroupSummaries(): Promise<GroupMemorySummary[]> {
    const groupIds = await this.listStoredGroupIds()
    const results: GroupMemorySummary[] = new Array(groupIds.length)
    let cursor = 0

    const readOneSummary = async (groupId: string): Promise<GroupMemorySummary> => {
      const cachedState = this.cache.get(groupId)
      if (cachedState) {
        const summary: GroupMemorySummary = {
          groupId,
          ...(cachedState.groupName ? { groupName: cachedState.groupName } : {}),
          memories: cachedState.memories.length,
          profiles: Object.keys(cachedState.profiles).length,
        }
        this.summaryIndex.set(groupId, summary)
        return summary
      }
      const indexed = this.summaryIndex.get(groupId)
      if (indexed) return indexed

      try {
        const filePath = await this.resolveFilePath(groupId)
        const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Partial<GroupMemoryState>
        const summary: GroupMemorySummary = {
          groupId,
          ...(typeof parsed.groupName === 'string' && parsed.groupName
            ? { groupName: parsed.groupName }
            : {}),
          memories: Array.isArray(parsed.memories) ? parsed.memories.length : 0,
          profiles:
            parsed.profiles && typeof parsed.profiles === 'object' && !Array.isArray(parsed.profiles)
              ? Object.keys(parsed.profiles).length
              : 0,
        }
        this.summaryIndex.set(groupId, summary)
        return summary
      } catch {
        return { groupId, memories: 0, profiles: 0 }
      }
    }

    const workers = Array.from(
      { length: Math.min(SUMMARY_READ_CONCURRENCY, Math.max(1, groupIds.length)) },
      async () => {
        while (cursor < groupIds.length) {
          const index = cursor++
          results[index] = await readOneSummary(groupIds[index])
        }
      },
    )
    await Promise.all(workers)
    return results
  }

  /** Lists all stored non-global group IDs present in memory cache or on disk. */
  async listStoredGroupIds(): Promise<string[]> {
    const groupIds = new Set<string>()
    for (const [key, state] of this.cache.entries()) {
      if (key === GLOBAL_MEMORY_SCOPE) continue
      const hasData =
        this.dirtyGroups.has(key) ||
        state.workingBuffer.length > 0 ||
        state.memories.length > 0 ||
        state.archivedMemories.length > 0 ||
        Object.keys(state.profiles).length > 0 ||
        state.groupCulture.length > 0
      if (hasData) groupIds.add(key)
    }
    try {
      const { groupsDir } = await this.ensureDir()
      const files = await readdir(groupsDir)
      for (const file of files) {
        if (!file.endsWith(JSON_FILE_EXT) || file.includes(CORRUPT_BACKUP_MARKER)) continue
        const encoded = file.slice(0, -JSON_FILE_EXT.length)
        const decoded = Buffer.from(encoded, 'base64url').toString('utf8')
        if (decoded && decoded !== GLOBAL_MEMORY_SCOPE) groupIds.add(decoded)
      }
    } catch {
      // Directory scan failure leaves cached group IDs intact
    }
    return [...groupIds]
  }

  /**
   * Atomically replaces a group's (or global workspace's) state in cache and persists it to disk,
   * clearing any prior read-only protection flag on that scope.
   */
  async replaceState(
    groupId: string,
    rawState: unknown,
    nowMs = Date.now(),
    options: { isAlreadySanitized?: boolean } = {},
  ): Promise<GroupMemoryState> {
    let nextState: GroupMemoryState
    if (options.isAlreadySanitized) {
      nextState = rawState as GroupMemoryState
    } else {
      const sanitizedResult = sanitizeGroupMemoryState(
        rawState,
        groupId,
        groupId === GLOBAL_MEMORY_SCOPE ? GLOBAL_WORKSPACE_LABEL : undefined,
        nowMs,
      )
      if (!sanitizedResult) {
        throw new Error(`Invalid memory state payload for "${groupId}"`)
      }
      nextState = sanitizedResult.state
    }
    this.bumpScopeEpoch(groupId)
    const pendingWrite = this.writeChains.get(groupId)
    if (pendingWrite) {
      await pendingWrite.catch(() => {})
    }
    this.readOnlyGroups.delete(groupId)
    this.setCacheEntry(groupId, nextState)
    this.dirtyGroups.add(groupId)
    await this.flushGroup(groupId)
    return nextState
  }
}
