import { copyFile, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

const WINDOWS_RENAME_FALLBACK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [20, 60, 150]

let atomicWriteSeq = 0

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
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.tmp`
  await writeAndSyncFile(tmpPath, content)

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
