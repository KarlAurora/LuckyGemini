import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

const WINDOWS_RENAME_FALLBACK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

let atomicWriteSeq = 0

/**
 * Atomically writes UTF-8 text content to `filePath` using a unique temp file
 * plus rename, with a Windows EPERM/EBUSY/EACCES direct-overwrite fallback.
 */
export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.tmp`
  await writeFile(tmpPath, content, 'utf8')
  try {
    await rename(tmpPath, filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code && WINDOWS_RENAME_FALLBACK_CODES.has(code)) {
      await writeFile(filePath, content, 'utf8')
      await rm(tmpPath, { force: true }).catch(() => {})
      return
    }
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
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
