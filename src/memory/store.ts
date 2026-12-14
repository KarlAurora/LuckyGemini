import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteFile } from '../utils/fs.js'
import { GLOBAL_MEMORY_SCOPE, type GroupMemoryState, type MemoryNode } from './types.js'

const DEFAULT_STORE_DEBOUNCE_MS = 1500
const JSON_FILE_EXT = '.json'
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
 * Migrates legacy persisted memory nodes (`pinned` -> `isPinned`) transparently on load.
 */
function migrateMemoryNodes(memories: MemoryNode[]): boolean {
  let hasMigrated = false
  for (const node of memories as Array<MemoryNode & { pinned?: boolean }>) {
    if ('pinned' in node) {
      if (typeof node.isPinned !== 'boolean') {
        node.isPinned = Boolean(node.pinned)
      }
      delete node.pinned
      hasMigrated = true
    } else if (typeof node.isPinned !== 'boolean') {
      node.isPinned = false
    }
  }
  return hasMigrated
}

/**
 * Zero-native-dependency atomic JSON store for per-group memories.
 * Serializes per-group writes and uses temp-file + atomic rename (with Windows EPERM fallback)
 * plus debounced flushes for crash safety & low I/O.
 */
export class MemoryStore {
  private resolvedMemoryRoot?: string
  private resolvedGroupsDir?: string
  private readonly dirResolver: () => Promise<string>
  private readonly cache = new Map<string, GroupMemoryState>()
  private readonly loadingPromises = new Map<string, Promise<GroupMemoryState>>()
  private readonly dirtyGroups = new Set<string>()
  private readonly writeChains = new Map<string, Promise<void>>()
  private flushTimer?: ReturnType<typeof setTimeout>
  private hasEnsuredDir = false

  constructor(
    baseDir: string | (() => Promise<string>),
    private readonly debounceMs = DEFAULT_STORE_DEBOUNCE_MS,
  ) {
    this.dirResolver = typeof baseDir === 'function' ? baseDir : async () => baseDir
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
    const filePath = await this.resolveFilePath(groupId)
    try {
      const rawContent = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(rawContent) as GroupMemoryState
      if (parsed && parsed.version === 1 && typeof parsed.groupId === 'string') {
        parsed.workingBuffer ??= []
        parsed.memories ??= []
        parsed.archivedMemories ??= []
        parsed.profiles ??= {}
        parsed.groupCulture ??= []
        if (groupName) parsed.groupName = groupName
        const wasMigrated = migrateMemoryNodes(parsed.memories)
        this.cache.set(groupId, parsed)
        if (wasMigrated) {
          this.markDirty(groupId)
        }
        return parsed
      }
    } catch {
      // Missing or corrupted file falls back to a fresh group state
    }

    const freshState = createEmptyGroupState(groupId, groupName)
    this.cache.set(groupId, freshState)
    return freshState
  }

  /** Marks a group state as modified and schedules a debounced atomic flush. */
  markDirty(groupId: string): void {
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
    const previousWrite = this.writeChains.get(groupId) ?? Promise.resolve()
    const nextWrite = previousWrite
      .catch(() => {})
      .then(async () => {
        const state = this.cache.get(groupId)
        if (!state) return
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

    this.writeChains.set(groupId, nextWrite)
    await nextWrite
  }

  /** Flushes every dirty group and awaits all in-flight write chains. */
  async flushAll(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    const groupIds = new Set<string>([...this.dirtyGroups, ...this.writeChains.keys()])
    for (const groupId of groupIds) {
      if (this.dirtyGroups.has(groupId)) {
        await this.flushGroup(groupId)
      } else {
        await this.writeChains.get(groupId)?.catch(() => {})
      }
    }
  }

  /** Removes a group workspace from memory cache and deletes its JSON file (protects global scope). */
  async deleteGroup(groupId: string): Promise<boolean> {
    if (!groupId || groupId === GLOBAL_MEMORY_SCOPE) return false
    this.dirtyGroups.delete(groupId)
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
        if (!file.endsWith(JSON_FILE_EXT)) continue
        const encoded = file.slice(0, -JSON_FILE_EXT.length)
        const decoded = Buffer.from(encoded, 'base64url').toString('utf8')
        if (decoded && decoded !== GLOBAL_MEMORY_SCOPE) groupIds.add(decoded)
      }
    } catch {
      // Directory scan failure leaves cached group IDs intact
    }
    return [...groupIds]
  }
}
