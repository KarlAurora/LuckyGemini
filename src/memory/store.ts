import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteFile } from '../utils/fs.js'
import { clamp } from '../utils/math.js'
import { GLOBAL_MEMORY_SCOPE, type GroupMemoryState, type MemoryNode } from './types.js'

const DEFAULT_STORE_DEBOUNCE_MS = 1500
const DEFAULT_MAX_CACHED_GROUPS = 128
const DEFAULT_FALLBACK_STABILITY_HOURS = 48
const DEFAULT_FALLBACK_IMPORTANCE = 5
const JSON_FILE_EXT = '.json'
const CORRUPT_BACKUP_MARKER = '.corrupt-'
const GLOBAL_WORKSPACE_LABEL = '全局工作区'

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
      node.emotionalArousal = 0.25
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

/**
 * Validates and normalizes an untrusted/persisted `GroupMemoryState` object (e.g. from disk or a backup bundle),
 * ensuring required containers exist and numeric forgetting fields are finite.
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
  private readonly loadingPromises = new Map<string, Promise<GroupMemoryState>>()
  private readonly dirtyGroups = new Set<string>()
  private readonly readOnlyGroups = new Set<string>()
  private readonly writeChains = new Map<string, Promise<void>>()
  private flushTimer?: ReturnType<typeof setTimeout>
  private hasEnsuredDir = false

  constructor(
    baseDir: string | (() => Promise<string>),
    private readonly debounceMs = DEFAULT_STORE_DEBOUNCE_MS,
    private readonly maxCachedGroups = DEFAULT_MAX_CACHED_GROUPS,
  ) {
    this.dirResolver = typeof baseDir === 'function' ? baseDir : async () => baseDir
  }

  /** Returns true if `groupId` was switched to read-only protection due to a corrupted/unreadable file. */
  isReadOnly(groupId: string): boolean {
    return this.readOnlyGroups.has(groupId)
  }

  private setCacheEntry(groupId: string, state: GroupMemoryState): void {
    if (this.cache.has(groupId)) {
      this.cache.delete(groupId)
    }
    this.cache.set(groupId, state)
    this.evictColdCacheEntries()
  }

  private evictColdCacheEntries(): void {
    const limit = Math.max(8, this.maxCachedGroups)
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
      // Refresh LRU order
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

  private async backupCorruptedFile(filePath: string): Promise<string | undefined> {
    const backupPath = `${filePath}${CORRUPT_BACKUP_MARKER}${Date.now()}.bak`
    try {
      await rename(filePath, backupPath)
      return backupPath
    } catch {
      return undefined
    }
  }

  private async loadFromDisk(groupId: string, groupName?: string): Promise<GroupMemoryState> {
    const filePath = await this.resolveFilePath(groupId)
    let rawContent: string
    try {
      rawContent = await readFile(filePath, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        const freshState = createEmptyGroupState(groupId, groupName)
        this.setCacheEntry(groupId, freshState)
        return freshState
      }
      // Transient/permission I/O failure (EACCES/EBUSY/EMFILE): never overwrite disk with empty state
      console.warn(
        `[LuckyGemini/MemoryStore] Failed reading memory file for ${groupId} (${code ?? 'IO_ERROR'}); entering read-only fallback:`,
        err,
      )
      this.readOnlyGroups.add(groupId)
      const safeFallback = createEmptyGroupState(groupId, groupName)
      this.setCacheEntry(groupId, safeFallback)
      return safeFallback
    }

    try {
      const parsed = JSON.parse(rawContent) as unknown
      const sanitizedResult = sanitizeGroupMemoryState(parsed, groupId, groupName)
      if (sanitizedResult) {
        this.readOnlyGroups.delete(groupId)
        this.setCacheEntry(groupId, sanitizedResult.state)
        if (sanitizedResult.wasMigrated) {
          this.markDirty(groupId)
        }
        return sanitizedResult.state
      }
      throw new Error(`Invalid memory schema version or groupId for "${groupId}"`)
    } catch (err) {
      const backupPath = await this.backupCorruptedFile(filePath)
      this.readOnlyGroups.add(groupId)
      console.warn(
        `[LuckyGemini/MemoryStore] Corrupted memory file for ${groupId}; preserved backup at ${backupPath ?? 'in-place (rename failed)'} and switched group to read-only protection:`,
        err,
      )
      const protectedState = createEmptyGroupState(groupId, groupName)
      this.setCacheEntry(groupId, protectedState)
      return protectedState
    }
  }

  /** Marks a group state as modified and schedules a debounced atomic flush. */
  markDirty(groupId: string): void {
    if (this.readOnlyGroups.has(groupId)) return
    this.dirtyGroups.add(groupId)
    if (this.debounceMs <= 0) {
      void this.flushGroup(groupId).catch(() => {})
      return
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        void this.flushAll().catch(() => {})
      }, this.debounceMs)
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
        this.dirtyGroups.delete(groupId)
        const filePath = await this.resolveFilePath(groupId)
        const payload = JSON.stringify(state, null, 2)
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
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined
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
    this.dirtyGroups.delete(groupId)
    this.readOnlyGroups.delete(groupId)
    const existedInCache = this.cache.delete(groupId)
    const pendingWrite = this.writeChains.get(groupId)
    if (pendingWrite) {
      await pendingWrite.catch(() => {})
      this.writeChains.delete(groupId)
    }
    const filePath = await this.resolveFilePath(groupId)
    try {
      await rm(filePath, { force: false })
      return true
    } catch {
      return existedInCache
    }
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
  async replaceState(groupId: string, rawState: unknown, nowMs = Date.now()): Promise<GroupMemoryState> {
    const sanitizedResult = sanitizeGroupMemoryState(
      rawState,
      groupId,
      groupId === GLOBAL_MEMORY_SCOPE ? GLOBAL_WORKSPACE_LABEL : undefined,
      nowMs,
    )
    if (!sanitizedResult) {
      throw new Error(`Invalid memory state payload for "${groupId}"`)
    }
    const pendingWrite = this.writeChains.get(groupId)
    if (pendingWrite) {
      await pendingWrite.catch(() => {})
    }
    this.readOnlyGroups.delete(groupId)
    this.setCacheEntry(groupId, sanitizedResult.state)
    this.dirtyGroups.add(groupId)
    await this.flushGroup(groupId)
    return sanitizedResult.state
  }
}
