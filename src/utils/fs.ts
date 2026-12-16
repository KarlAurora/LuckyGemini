import { copyFile, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

const WINDOWS_RENAME_FALLBACK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [20, 60, 150]
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ensuredDirs = new Set<string>()

let atomicWriteSeq = 0

/** Returns `false` for prototype-polluting keys (`__proto__`, `constructor`, `prototype`). */
export function isSafeObjectKey(key: string): boolean {
  return Boolean(key) && !UNSAFE_OBJECT_KEYS.has(key)
}

/** Neutralizes literal `[[` / `]]` control-tag delimiters in untrusted external text. */
export function neutralizeActionTags(text: string): string {
  if (!text || (!text.includes('[[') && !text.includes(']]'))) return text
  return text.replace(/\[\[/g, '［［').replace(/\]\]/g, '］］')
}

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
    await copyFile(filePath, backupPath).catch(() => {})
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

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/**
 * Atomically writes UTF-8 text or binary bytes to `filePath` using a synced unique temp file
 * plus rename, retrying transient Windows file locks before falling back safely.
 */
export async function atomicWriteFile(filePath: string, content: string | Uint8Array): Promise<void> {
  const parentDir = dirname(filePath)
  if (!ensuredDirs.has(parentDir)) {
    await mkdir(parentDir, { recursive: true })
    if (ensuredDirs.size >= 512) ensuredDirs.clear()
    ensuredDirs.add(parentDir)
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.tmp`
  try {
    await writeAndSyncFile(tmpPath, content)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      ensuredDirs.delete(parentDir)
      await mkdir(parentDir, { recursive: true })
      ensuredDirs.add(parentDir)
      await writeAndSyncFile(tmpPath, content)
    } else {
      throw err
    }
  }

  let lastErr: unknown
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await rename(tmpPath, filePath)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code
      if (!code || !WINDOWS_RENAME_FALLBACK_CODES.has(code)) {
        await rm(tmpPath, { force: true }).catch(() => {})
        throw err
      }
      if (attempt < RENAME_RETRY_DELAYS_MS.length) {
        await sleepMs(RENAME_RETRY_DELAYS_MS[attempt])
      }
    }
  }

  // Fallback after retries exhausted on Windows lock errors: preserve a `.bak` copy first.
  const bakPath = `${filePath}.bak`
  await copyFile(filePath, bakPath).catch(() => {})
  try {
    await writeAndSyncFile(filePath, content)
  } catch {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw lastErr
  }
  await rm(tmpPath, { force: true }).catch(() => {})
}

/**
 * Deterministically loads and parses all `.json` files in `dir`.
 * Missing directories return an empty array; malformed JSON files are skipped.
 */
export async function loadJsonFilesFromDir<T>(
  dir: string,
  parse: (raw: unknown, fallbackId: string, filePath: string) => T | undefined,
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
      const content = await readFile(filePath, 'utf8')
      const raw = JSON.parse(content)
      const fallbackId = basename(file, extname(file))
      const parsed = parse(raw, fallbackId, filePath)
      if (parsed !== undefined) {
        results.push(parsed)
      }
    } catch {
      // Skip malformed JSON asset files
    }
  }
  return results
}
