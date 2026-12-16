import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { sleep } from './text.js'

const WINDOWS_RENAME_FALLBACK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [20, 60, 150]
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_ENSURED_DIRS_CACHE = 512
const DEFAULT_PERSIST_DEBOUNCE_MS = 1_500
const ensuredDirs = new Set<string>()

let atomicWriteSequence = 0

/** Returns `false` for prototype-polluting keys (`__proto__`, `constructor`, `prototype`). */
export function isSafeObjectKey(key: string): boolean {
  return Boolean(key) && !UNSAFE_OBJECT_KEYS.has(key)
}

/** Neutralizes literal `[[` / `]]` control-tag delimiters in untrusted external text. */
export function neutralizeActionTags(text: string): string {
  if (!text || (!text.includes('[[') && !text.includes(']]'))) return text
  return text.replace(/\[\[/g, '［［').replace(/\]\]/g, '］］')
}

/** Discriminated outcome of reading a persisted JSON file safely. */
export type SafeJsonReadResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'missing' }
  | { status: 'corrupt'; error: unknown; backupPath?: string }
  | { status: 'error'; error: unknown }

/**
 * Reads and parses a persisted JSON file while distinguishing missing files (`ENOENT`)
 * from corrupted JSON (preserving a `.corrupt-<ts>.bak` copy) and transient I/O errors.
 */
export async function readJsonFileSafely<T>(
  filePath: string,
  loggerLabel: string,
  options: { backupMode?: 'copy' | 'move' } = {},
): Promise<SafeJsonReadResult<T>> {
  let rawText: string
  try {
    rawText = await readFile(filePath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      return { status: 'missing' }
    }
    console.error(`[LuckyGemini/${loggerLabel}] Failed reading ${filePath}:`, error)
    return { status: 'error', error }
  }

  try {
    return { status: 'ok', data: JSON.parse(rawText) as T }
  } catch (error) {
    const backupPath = `${filePath}.corrupt-${Date.now()}.bak`
    if (options.backupMode === 'move') {
      await rename(filePath, backupPath).catch(() => {})
    } else {
      await copyFile(filePath, backupPath).catch(() => {})
    }
    console.error(
      `[LuckyGemini/${loggerLabel}] Corrupted JSON at ${filePath}; preserved backup at ${backupPath} and switched to read-only protection:`,
      error,
    )
    return { status: 'corrupt', error, backupPath }
  }
}

async function writeAndSyncFile(filePath: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(filePath, 'w')
  try {
    if (typeof content === 'string') {
      await handle.writeFile(content, 'utf8')
    } else {
      await handle.writeFile(content)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Atomically writes UTF-8 text or binary bytes to `filePath` using a synced unique temp file
 * plus rename, retrying transient Windows file locks before falling back safely.
 */
export async function atomicWriteFile(filePath: string, content: string | Uint8Array): Promise<void> {
  const parentDir = dirname(filePath)
  if (!ensuredDirs.has(parentDir)) {
    await mkdir(parentDir, { recursive: true })
    if (ensuredDirs.size >= MAX_ENSURED_DIRS_CACHE) ensuredDirs.clear()
    ensuredDirs.add(parentDir)
  }
  const tempFilePath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSequence}.tmp`
  try {
    await writeAndSyncFile(tempFilePath, content)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      ensuredDirs.delete(parentDir)
      await mkdir(parentDir, { recursive: true })
      ensuredDirs.add(parentDir)
      await writeAndSyncFile(tempFilePath, content)
    } else {
      throw error
    }
  }

  let lastError: unknown
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await rename(tempFilePath, filePath)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException)?.code
      if (!code || !WINDOWS_RENAME_FALLBACK_CODES.has(code)) {
        await rm(tempFilePath, { force: true }).catch(() => {})
        throw error
      }
      if (attempt < RENAME_RETRY_DELAYS_MS.length) {
        await sleep(RENAME_RETRY_DELAYS_MS[attempt])
      }
    }
  }

  // Fallback after retries exhausted on Windows lock errors: preserve a `.bak` copy first,
  // then clean it up once the direct write succeeds.
  const backupFilePath = `${filePath}.bak`
  await copyFile(filePath, backupFilePath).catch(() => {})
  try {
    await writeAndSyncFile(filePath, content)
    await rm(backupFilePath, { force: true }).catch(() => {})
  } catch {
    await rm(tempFilePath, { force: true }).catch(() => {})
    throw lastError
  }
  await rm(tempFilePath, { force: true }).catch(() => {})
}

/**
 * Deterministically loads and parses all `.json` files in `dir`.
 * Missing directories return an empty array; oversized or malformed JSON files are skipped.
 */
export async function loadJsonFilesFromDir<T>(
  dir: string,
  parse: (parsedJson: unknown, fallbackId: string, filePath: string) => T | undefined,
  options: { maxBytes?: number } = {},
): Promise<T[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }

  const results: T[] = []
  for (const file of entries.sort()) {
    if (extname(file).toLowerCase() !== '.json') continue
    const filePath = join(dir, file)
    try {
      if (options.maxBytes !== undefined) {
        const fileStats = await stat(filePath)
        if (!fileStats.isFile() || fileStats.size > options.maxBytes) continue
      }
      const content = await readFile(filePath, 'utf8')
      const parsedJson: unknown = JSON.parse(content)
      const fallbackId = basename(file, extname(file))
      const parsed = parse(parsedJson, fallbackId, filePath)
      if (parsed !== undefined) {
        results.push(parsed)
      }
    } catch {
      // Skip malformed JSON asset files
    }
  }
  return results
}

/** Configuration for `PersistedJsonStore`. */
export interface PersistedJsonStoreOptions<T> {
  loggerLabel: string
  resolveFilePath: () => Promise<string | undefined>
  serialize: () => T
  debounceMs?: number
}

/**
 * Reusable single-file JSON persistence coordinator providing idempotent lazy loading,
 * read-only corruption protection, debounced writes, and serialized atomic flushes.
 */
export class PersistedJsonStore<T> {
  private loadPromise?: Promise<SafeJsonReadResult<T> | undefined>
  private flushTimer?: ReturnType<typeof setTimeout>
  private writeChain: Promise<void> = Promise.resolve()
  private isDirty = false
  private isReadOnlyFlag = false
  private readonly debounceMs: number

  constructor(private readonly options: PersistedJsonStoreOptions<T>) {
    this.debounceMs = options.debounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS
  }

  /** Whether the store entered read-only protection due to corrupt/unreadable disk state. */
  get isReadOnly(): boolean {
    return this.isReadOnlyFlag
  }

  /** Explicitly clears or sets read-only protection (e.g. after full replacement). */
  setReadOnly(isReadOnly: boolean): void {
    this.isReadOnlyFlag = isReadOnly
  }

  /** Loads the backing file once (coalescing concurrent calls) and invokes `onRead` with the result. */
  async ensureLoaded(
    onRead: (readResult: SafeJsonReadResult<T> | undefined) => void,
  ): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        const filePath = await this.options.resolveFilePath()
        if (!filePath) {
          onRead(undefined)
          return undefined
        }
        const readResult = await readJsonFileSafely<T>(filePath, this.options.loggerLabel)
        if (readResult.status === 'corrupt' || readResult.status === 'error') {
          this.isReadOnlyFlag = true
        }
        onRead(readResult)
        return readResult
      })()
    }
    await this.loadPromise
  }

  /** Marks the store as already loaded without reading from disk (e.g. after bulk import). */
  markLoaded(): void {
    this.loadPromise = Promise.resolve(undefined)
  }

  /** Marks pending changes and schedules a debounced atomic write. */
  scheduleSave(): void {
    if (this.isReadOnlyFlag) return
    this.isDirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flush().catch((error) => {
        console.error(`[LuckyGemini/${this.options.loggerLabel}] Failed persisting state:`, error)
      })
    }, this.debounceMs)
    this.flushTimer.unref?.()
  }

  /** Cancels any pending debounce timer without writing to disk. */
  clearPendingTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
  }

  /** Immediately persists the serialized state atomically on the serialized write chain. */
  async flush(options: { force?: boolean } = {}): Promise<void> {
    this.clearPendingTimer()
    if (this.isReadOnlyFlag) return
    if (!options.force && !this.isDirty) {
      await this.writeChain
      return
    }
    this.isDirty = false

    const nextWrite = this.writeChain
      .catch(() => {})
      .then(async () => {
        const filePath = await this.options.resolveFilePath()
        if (!filePath || this.isReadOnlyFlag) return
        const payload = JSON.stringify(this.options.serialize(), null, 2)
        await atomicWriteFile(filePath, payload)
      })
    this.writeChain = nextWrite
    await nextWrite
  }
}
