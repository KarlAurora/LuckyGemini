import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GroupMemoryState } from './types.js'

function safeGroupFileName(groupId: string): string {
  const encoded = Buffer.from(groupId, 'utf8').toString('base64url')
  return `${encoded}.json`
}

export function createEmptyGroupState(groupId: string, groupName?: string): GroupMemoryState {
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

let tmpCounter = 0

/**
 * Zero-native-dependency atomic JSON store for per-group memories.
 * Serializes per-group writes and uses temp-file + atomic rename (with Windows EPERM fallback)
 * plus debounced flushes for crash safety & low I/O.
 */
export class MemoryStore {
  private resolvedGroupsDir?: string
  private readonly dirResolver: () => Promise<string>
  private readonly cache = new Map<string, GroupMemoryState>()
  private readonly dirty = new Set<string>()
  private readonly writeChains = new Map<string, Promise<void>>()
  private flushTimer?: ReturnType<typeof setTimeout>
  private ensuredDir = false

  constructor(baseDir: string | (() => Promise<string>), private readonly debounceMs = 1500) {
    this.dirResolver = typeof baseDir === 'function' ? baseDir : async () => baseDir
  }

  private async ensureDir(): Promise<string> {
    if (!this.resolvedGroupsDir) {
      const root = await this.dirResolver()
      this.resolvedGroupsDir = join(root, 'memory', 'groups')
    }
    if (!this.ensuredDir) {
      await mkdir(this.resolvedGroupsDir, { recursive: true })
      this.ensuredDir = true
    }
    return this.resolvedGroupsDir
  }

  async load(groupId: string, groupName?: string): Promise<GroupMemoryState> {
    const cached = this.cache.get(groupId)
    if (cached) {
      if (groupName && !cached.groupName) cached.groupName = groupName
      return cached
    }

    const groupsDir = await this.ensureDir()
    const filePath = join(groupsDir, safeGroupFileName(groupId))
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as GroupMemoryState
      if (parsed && parsed.version === 1 && typeof parsed.groupId === 'string') {
        parsed.workingBuffer ??= []
        parsed.memories ??= []
        parsed.archivedMemories ??= []
        parsed.profiles ??= {}
        parsed.groupCulture ??= []
        if (groupName) parsed.groupName = groupName
        this.cache.set(groupId, parsed)
        return parsed
      }
    } catch {
      // File doesn't exist yet or is invalid -> initialize clean state
    }

    const fresh = createEmptyGroupState(groupId, groupName)
    this.cache.set(groupId, fresh)
    return fresh
  }

  markDirty(groupId: string) {
    this.dirty.add(groupId)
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

  async flushGroup(groupId: string): Promise<void> {
    const prev = this.writeChains.get(groupId) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(async () => {
        const state = this.cache.get(groupId)
        if (!state) return
        this.dirty.delete(groupId)
        const groupsDir = await this.ensureDir()
        const filePath = join(groupsDir, safeGroupFileName(groupId))
        const payload = JSON.stringify(state, null, 2)
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++tmpCounter}.tmp`
        await writeFile(tmpPath, payload, 'utf8')
        try {
          await rename(tmpPath, filePath)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          // Windows antivirus / sandbox occasionally rejects rename over an existing file with EPERM/EBUSY
          if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
            await writeFile(filePath, payload, 'utf8')
            await rm(tmpPath, { force: true }).catch(() => {})
          } else {
            await rm(tmpPath, { force: true }).catch(() => {})
            throw err
          }
        }
      })

    this.writeChains.set(groupId, next)
    await next
  }

  async flushAll(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    const ids = new Set<string>([...this.dirty, ...this.writeChains.keys()])
    for (const groupId of ids) {
      if (this.dirty.has(groupId)) {
        await this.flushGroup(groupId)
      } else {
        await this.writeChains.get(groupId)?.catch(() => {})
      }
    }
  }

  async listStoredGroupIds(): Promise<string[]> {
    const ids = new Set<string>(this.cache.keys())
    try {
      const groupsDir = await this.ensureDir()
      const files = await readdir(groupsDir)
      for (const file of files) {
        if (!file.endsWith('.json')) continue
        const encoded = file.slice(0, -5)
        try {
          const decoded = Buffer.from(encoded, 'base64url').toString('utf8')
          if (decoded) ids.add(decoded)
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    return [...ids]
  }
}
