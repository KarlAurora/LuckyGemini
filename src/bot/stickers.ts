import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sniffMimeAndExt } from '../media/staging.js'
import { mergeUniqueStrings, normalizeStringList } from '../utils/collections.js'
import { atomicWriteFile, readJsonFileSafely } from '../utils/fs.js'

const STICKERS_SUBDIR = 'stickers'
const STICKER_INDEX_FILENAME = 'index.json'
const STICKER_ID_PREFIX = 'stk_'
const STICKER_ID_RANDOM_CHARS = 8
const MAX_STICKER_TAGS = 12
const MAX_STICKER_NAME_CHARS = 40
const MAX_STICKER_EMOTION_CHARS = 20
const MAX_STICKER_DESCRIPTION_CHARS = 120
const DEFAULT_MAX_COLLECTED_STICKERS = 80
const DEFAULT_CATALOG_MAX_ITEMS = 24
const DEFAULT_STICKER_EMOTION = '通用'
const SAFE_STICKER_FILENAME_RE = /^[a-zA-Z0-9_-]+\.(?:png|jpg|gif|webp|bmp)$/

/** Strict raster image MIME types permitted for stored stickers (prevents SVG/HTML XSS on WebUI origin). */
export const ALLOWED_STICKER_MIMES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
])

/** Sniffs raster image MIME/extension strictly from binary magic bytes (ignores untrusted hints). */
export function sniffStrictStickerRaster(
  bytes: Uint8Array,
): { mime: string; ext: string } | undefined {
  const detected = sniffMimeAndExt(bytes)
  if (!ALLOWED_STICKER_MIMES.has(detected.mime)) return undefined
  return detected
}

function isSafeStickerFilename(filename: unknown): filename is string {
  return typeof filename === 'string' && SAFE_STICKER_FILENAME_RE.test(filename)
}

const STICKER_MATCH_WEIGHTS = {
  exactName: 10,
  partialName: 6,
  exactEmotion: 8,
  partialEmotion: 4,
  exactTag: 9,
  partialTag: 5,
  descriptionMatch: 3,
} as const

export interface StickerEntry {
  id: string
  filename: string
  mime: string
  sha256: string
  name: string
  tags: string[]
  emotion: string
  description: string
  source: 'manual' | 'collected'
  usageCount: number
  createdAt: number
}

interface StickerIndexFile {
  version: 1
  stickers: StickerEntry[]
}

function normalizeStickerTags(tags: unknown): string[] {
  return normalizeStringList(tags, MAX_STICKER_TAGS)
}

function scoreStickerMatch(sticker: StickerEntry, normalizedQuery: string): number {
  let score = 0

  const normalizedName = sticker.name.toLowerCase()
  if (normalizedName.length > 0) {
    if (normalizedName === normalizedQuery) {
      score += STICKER_MATCH_WEIGHTS.exactName
    } else if (normalizedName.includes(normalizedQuery) || normalizedQuery.includes(normalizedName)) {
      score += STICKER_MATCH_WEIGHTS.partialName
    }
  }

  const normalizedEmotion = sticker.emotion.toLowerCase()
  if (normalizedEmotion.length > 0) {
    if (normalizedEmotion === normalizedQuery) {
      score += STICKER_MATCH_WEIGHTS.exactEmotion
    } else if (normalizedEmotion.includes(normalizedQuery)) {
      score += STICKER_MATCH_WEIGHTS.partialEmotion
    }
  }

  for (const tag of sticker.tags) {
    const normalizedTag = tag.toLowerCase()
    if (!normalizedTag) continue
    if (normalizedTag === normalizedQuery) {
      score += STICKER_MATCH_WEIGHTS.exactTag
    } else if (normalizedTag.includes(normalizedQuery) || normalizedQuery.includes(normalizedTag)) {
      score += STICKER_MATCH_WEIGHTS.partialTag
    }
  }

  if (sticker.description.toLowerCase().includes(normalizedQuery)) {
    score += STICKER_MATCH_WEIGHTS.descriptionMatch
  }

  return score
}

/**
 * Persistent sticker (表情包) library stored under `<dataDir>/stickers/`.
 * Supports manual WebUI uploads, optional auto-collection from group chats,
 * SHA-256 deduplication, and tag/emotion matching for model-driven sticker replies.
 */
export class StickerManager {
  private readonly dirResolver: () => Promise<string>
  private resolvedDir?: string
  private isLoaded = false
  private isReadOnly = false
  private loadPromise?: Promise<void>
  private stickers: StickerEntry[] = []
  private readonly byId = new Map<string, StickerEntry>()
  private readonly bySha256 = new Map<string, StickerEntry>()
  private readonly catalogPromptCache = new Map<number, string>()
  private opChain: Promise<unknown> = Promise.resolve()
  private writeChain: Promise<void> = Promise.resolve()

  constructor(baseDir: string | (() => Promise<string>)) {
    this.dirResolver =
      typeof baseDir === 'function'
        ? async () => join(await baseDir(), STICKERS_SUBDIR)
        : async () => join(baseDir, STICKERS_SUBDIR)
  }

  private rebuildIndexes(): void {
    this.byId.clear()
    this.bySha256.clear()
    this.catalogPromptCache.clear()
    for (const sticker of this.stickers) {
      this.byId.set(sticker.id, sticker)
      this.bySha256.set(sticker.sha256, sticker)
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.catch(() => {}).then(fn)
    this.opChain = next.catch(() => {})
    return next
  }

  private async ensureDir(): Promise<string> {
    if (!this.resolvedDir) {
      this.resolvedDir = await this.dirResolver()
    }
    await mkdir(this.resolvedDir, { recursive: true })
    return this.resolvedDir
  }

  private async ensureLoaded(): Promise<void> {
    if (this.isLoaded) return
    // Memoize the cold-start load promise so concurrent callers do not clobber each other;
    // clear the memoized promise on failure so transient disk errors never permanently poison replies.
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const dir = await this.ensureDir()
          const indexPath = join(dir, STICKER_INDEX_FILENAME)
          const readResult = await readJsonFileSafely<StickerIndexFile>(indexPath, 'StickerManager')
          if (readResult.status === 'ok') {
            const parsed = readResult.data
            if (parsed && Array.isArray(parsed.stickers)) {
              this.stickers = parsed.stickers.filter(
                (entry) =>
                  entry &&
                  typeof entry.id === 'string' &&
                  isSafeStickerFilename(entry.filename) &&
                  ALLOWED_STICKER_MIMES.has(entry.mime),
              )
              this.isReadOnly = false
            } else {
              this.stickers = []
              this.isReadOnly = true
            }
          } else if (readResult.status === 'missing') {
            this.stickers = []
            this.isReadOnly = false
          } else {
            this.stickers = []
            this.isReadOnly = true
          }
          this.rebuildIndexes()
          this.isLoaded = true
        } catch (error) {
          this.loadPromise = undefined
          throw error
        }
      })()
    }
    await this.loadPromise
  }

  private async persistIndex(): Promise<void> {
    if (this.isReadOnly) return
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        if (this.isReadOnly) return
        const dir = await this.ensureDir()
        const indexPath = join(dir, STICKER_INDEX_FILENAME)
        const payload = JSON.stringify(
          { version: 1, stickers: this.stickers } satisfies StickerIndexFile,
        )
        await atomicWriteFile(indexPath, payload)
      })
    await this.writeChain
  }

  private async evictExcessCollectedStickers(dir: string, maxCollected: number): Promise<void> {
    const collectedStickers = this.stickers.filter((sticker) => sticker.source === 'collected')
    if (collectedStickers.length <= maxCollected) return

    collectedStickers.sort(
      (left, right) => left.usageCount - right.usageCount || left.createdAt - right.createdAt,
    )
    const evictedEntries = collectedStickers.slice(0, collectedStickers.length - maxCollected)
    const evictedIds = new Set(evictedEntries.map((entry) => entry.id))
    this.stickers = this.stickers.filter((sticker) => !evictedIds.has(sticker.id))
    this.rebuildIndexes()

    await Promise.all(
      evictedEntries.map((entry) => rm(join(dir, entry.filename), { force: true }).catch(() => {})),
    )
  }

  /**
   * Lists all stored stickers (shallow copy).
   */
  async list(): Promise<StickerEntry[]> {
    await this.ensureLoaded()
    return [...this.stickers]
  }

  /**
   * Adds a sticker from raw bytes with SHA-256 deduplication and auto-eviction for collected stickers.
   */
  async addFromBytes(params: {
    bytes: Uint8Array
    name?: string
    tags?: string[]
    emotion?: string
    description?: string
    mime?: string
    source?: 'manual' | 'collected'
    maxStickers?: number
  }): Promise<{ entry: StickerEntry; deduplicated: boolean }> {
    return this.runSerialized(async () => {
      await this.ensureLoaded()
      const sha256 = createHash('sha256').update(params.bytes).digest('hex')
      const existing = this.bySha256.get(sha256)
      if (existing) {
        if (params.tags?.length) {
          existing.tags = mergeUniqueStrings(existing.tags, params.tags, MAX_STICKER_TAGS)
          this.catalogPromptCache.clear()
          await this.persistIndex()
        }
        return { entry: existing, deduplicated: true }
      }

      const dir = await this.ensureDir()
      const detected = sniffStrictStickerRaster(params.bytes)
      if (!detected) {
        throw new Error('仅支持 PNG/JPG/GIF/WebP/BMP 格式的有效图片作为表情包')
      }
      const { mime, ext } = detected
      const id = `${STICKER_ID_PREFIX}${randomUUID().slice(0, STICKER_ID_RANDOM_CHARS)}`
      const filename = `${id}${ext}`
      await writeFile(join(dir, filename), params.bytes)

      const cleanTags = normalizeStickerTags(params.tags)
      const entry: StickerEntry = {
        id,
        filename,
        mime,
        sha256,
        name: (params.name?.trim() || cleanTags[0] || id).slice(0, MAX_STICKER_NAME_CHARS),
        tags: cleanTags,
        emotion: (params.emotion?.trim() || DEFAULT_STICKER_EMOTION).slice(0, MAX_STICKER_EMOTION_CHARS),
        description: (params.description?.trim() || '').slice(0, MAX_STICKER_DESCRIPTION_CHARS),
        source: params.source ?? 'manual',
        usageCount: 0,
        createdAt: Date.now(),
      }

      this.stickers.push(entry)
      this.byId.set(entry.id, entry)
      this.bySha256.set(entry.sha256, entry)
      this.catalogPromptCache.clear()

      // Enforce max collected sticker cap (never evict manual stickers) in a single batch + single index write.
      if (params.source === 'collected') {
        await this.evictExcessCollectedStickers(dir, params.maxStickers ?? DEFAULT_MAX_COLLECTED_STICKERS)
      }

      await this.persistIndex()
      return { entry, deduplicated: false }
    })
  }

  /**
   * Updates mutable metadata fields (`name`, `tags`, `emotion`, `description`) of an existing sticker.
   */
  async updateMetadata(
    id: string,
    patch: Partial<Pick<StickerEntry, 'name' | 'tags' | 'emotion' | 'description'>>,
  ): Promise<StickerEntry | undefined> {
    return this.runSerialized(async () => {
      await this.ensureLoaded()
      const entry = this.byId.get(id)
      if (!entry) return undefined

      if (typeof patch.name === 'string' && patch.name.trim()) {
        entry.name = patch.name.trim().slice(0, MAX_STICKER_NAME_CHARS)
      }
      if (Array.isArray(patch.tags)) {
        entry.tags = normalizeStickerTags(patch.tags)
      }
      if (typeof patch.emotion === 'string') {
        entry.emotion = patch.emotion.trim().slice(0, MAX_STICKER_EMOTION_CHARS) || DEFAULT_STICKER_EMOTION
      }
      if (typeof patch.description === 'string') {
        entry.description = patch.description.trim().slice(0, MAX_STICKER_DESCRIPTION_CHARS)
      }
      this.catalogPromptCache.clear()
      await this.persistIndex()
      return entry
    })
  }

  /**
   * Deletes a sticker by ID from both the index and disk.
   */
  async remove(id: string): Promise<boolean> {
    return this.runSerialized(async () => {
      await this.ensureLoaded()
      const stickerIndex = this.stickers.findIndex((sticker) => sticker.id === id)
      if (stickerIndex < 0) return false
      const [removed] = this.stickers.splice(stickerIndex, 1)
      this.rebuildIndexes()
      const dir = await this.ensureDir()
      if (isSafeStickerFilename(removed.filename)) {
        await rm(join(dir, removed.filename), { force: true }).catch(() => {})
      }
      await this.persistIndex()
      return true
    })
  }

  /**
   * Reads the raw bytes and metadata of a stored sticker file.
   */
  async readStickerFile(
    id: string,
  ): Promise<{ bytes: Buffer; mime: string; entry: StickerEntry } | undefined> {
    await this.ensureLoaded()
    const entry = this.byId.get(id)
    if (!entry || !isSafeStickerFilename(entry.filename)) return undefined
    const dir = await this.ensureDir()
    try {
      const bytes = await readFile(join(dir, entry.filename))
      const detected = sniffStrictStickerRaster(bytes)
      if (!detected) return undefined
      return { bytes, mime: detected.mime, entry }
    } catch {
      return undefined
    }
  }

  /**
   * Reads a stored sticker and encodes it as a `data:<mime>;base64,...` URI.
   */
  async readStickerDataUrl(id: string): Promise<string | undefined> {
    const file = await this.readStickerFile(id)
    if (!file) return undefined
    return `data:${file.mime};base64,${file.bytes.toString('base64')}`
  }

  /**
   * Finds the best matching sticker by exact ID, tag, emotion, name, or description.
   */
  async findBestMatch(query: string): Promise<StickerEntry | undefined> {
    await this.ensureLoaded()
    if (this.stickers.length === 0) return undefined
    const normalizedQuery = query.trim().toLowerCase()
    if (!normalizedQuery) return undefined

    const exactIdMatch = this.stickers.find((sticker) => sticker.id.toLowerCase() === normalizedQuery)
    if (exactIdMatch) return exactIdMatch

    let bestMatch: StickerEntry | undefined
    let bestScore = 0
    for (const sticker of this.stickers) {
      const score = scoreStickerMatch(sticker, normalizedQuery)
      if (score > bestScore) {
        bestScore = score
        bestMatch = sticker
      }
    }
    return bestScore > 0 ? bestMatch : undefined
  }

  /**
   * Increments usage count for a sticker and persists the updated index.
   */
  async recordUsage(id: string): Promise<void> {
    await this.recordUsageBatch([id])
  }

  /**
   * Increments usage counts for one or more stickers and persists the index once.
   */
  async recordUsageBatch(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    await this.runSerialized(async () => {
      await this.ensureLoaded()
      let updated = false
      for (const id of ids) {
        const entry = this.byId.get(id)
        if (!entry) continue
        entry.usageCount++
        updated = true
      }
      if (updated) {
        this.catalogPromptCache.clear()
        await this.persistIndex()
      }
    })
  }

  /**
   * Formats a prioritized sticker catalog prompt section (manual stickers first, then by usage count).
   */
  async buildCatalogPrompt(maxItems = DEFAULT_CATALOG_MAX_ITEMS): Promise<string> {
    await this.ensureLoaded()
    if (this.stickers.length === 0) return ''
    const cached = this.catalogPromptCache.get(maxItems)
    if (cached !== undefined) return cached

    const sorted = [...this.stickers]
      .sort(
        (left, right) =>
          (left.source === 'manual' ? -1 : 1) - (right.source === 'manual' ? -1 : 1) ||
          right.usageCount - left.usageCount,
      )
      .slice(0, maxItems)
    const lines = sorted.map((sticker) => {
      const tagsLabel = sticker.tags.length > 0 ? sticker.tags.join('/') : sticker.name
      const descriptionSuffix = sticker.description ? ` - ${sticker.description}` : ''
      return `- \`${sticker.id}\` [${sticker.emotion}] ${sticker.name}（标签：${tagsLabel}）${descriptionSuffix}`
    })
    const formatted = lines.join('\n')
    this.catalogPromptCache.set(maxItems, formatted)
    return formatted
  }

  /**
   * Exports all stored stickers along with their base64-encoded image payloads.
   */
  async exportSnapshot(): Promise<Array<{ entry: StickerEntry; dataBase64: string }>> {
    await this.ensureLoaded()
    await this.writeChain.catch(() => {})
    const dir = await this.ensureDir()
    const items: Array<{ entry: StickerEntry; dataBase64: string }> = []
    for (const sticker of this.stickers) {
      try {
        const bytes = await readFile(join(dir, sticker.filename))
        items.push({
          entry: structuredClone(sticker),
          dataBase64: bytes.toString('base64'),
        })
      } catch {
        // Skip entries whose backing image file is missing on disk
      }
    }
    return items
  }

  /**
   * Imports sticker metadata and image files in either `replace` (clean restore) or `merge` (SHA-256 deduplicated) mode.
   */
  async importSnapshot(
    items: Array<{ entry?: Partial<StickerEntry>; dataBase64?: string }>,
    mode: 'replace' | 'merge',
    maxBytesPerSticker = 8 * 1024 * 1024,
  ): Promise<{ imported: number; deduplicated: number; skipped: number }> {
    return this.runSerialized(async () => {
      await this.ensureLoaded()
      await this.writeChain.catch(() => {})
      const dir = await this.ensureDir()

      if (mode === 'replace') {
        this.isReadOnly = false
        const oldEntries = [...this.stickers]
        this.stickers = []
        this.rebuildIndexes()
        await Promise.all(
          oldEntries.map((entry) =>
            isSafeStickerFilename(entry.filename)
              ? rm(join(dir, entry.filename), { force: true }).catch(() => {})
              : Promise.resolve(),
          ),
        )
      }

      const usedIds = new Set(this.stickers.map((item) => item.id))
      let imported = 0
      let deduplicated = 0
      let skipped = 0

      for (const item of items) {
        if (!item || typeof item.dataBase64 !== 'string' || !item.dataBase64.trim()) {
          skipped++
          continue
        }
        const bytes = Buffer.from(item.dataBase64, 'base64')
        if (bytes.length === 0 || bytes.length > maxBytesPerSticker) {
          skipped++
          continue
        }

        const sha256 = createHash('sha256').update(bytes).digest('hex')
        const rawEntry = item.entry && typeof item.entry === 'object' ? item.entry : {}
        const cleanTags = normalizeStickerTags(rawEntry.tags)

        const existing = this.bySha256.get(sha256)
        if (existing) {
          if (cleanTags.length > 0) {
            existing.tags = mergeUniqueStrings(existing.tags, cleanTags, MAX_STICKER_TAGS)
          }
          deduplicated++
          continue
        }

        const detected = sniffStrictStickerRaster(bytes)
        if (!detected) {
          skipped++
          continue
        }
        const { mime, ext } = detected

        const candidateId =
          typeof rawEntry.id === 'string' && /^[a-zA-Z0-9_-]{3,40}$/.test(rawEntry.id)
            ? rawEntry.id
            : `${STICKER_ID_PREFIX}${randomUUID().slice(0, STICKER_ID_RANDOM_CHARS)}`
        const id = usedIds.has(candidateId)
          ? `${STICKER_ID_PREFIX}${randomUUID().slice(0, STICKER_ID_RANDOM_CHARS)}`
          : candidateId
        usedIds.add(id)

        const filename = `${id}${ext}`
        await writeFile(join(dir, filename), bytes)

        const entry: StickerEntry = {
          id,
          filename,
          mime,
          sha256,
          name: (
            (typeof rawEntry.name === 'string' ? rawEntry.name.trim() : '') ||
            cleanTags[0] ||
            id
          ).slice(0, MAX_STICKER_NAME_CHARS),
          tags: cleanTags,
          emotion: (
            (typeof rawEntry.emotion === 'string' ? rawEntry.emotion.trim() : '') ||
            DEFAULT_STICKER_EMOTION
          ).slice(0, MAX_STICKER_EMOTION_CHARS),
          description: (
            typeof rawEntry.description === 'string' ? rawEntry.description.trim() : ''
          ).slice(0, MAX_STICKER_DESCRIPTION_CHARS),
          source: rawEntry.source === 'collected' ? 'collected' : 'manual',
          usageCount:
            typeof rawEntry.usageCount === 'number' && Number.isFinite(rawEntry.usageCount) && rawEntry.usageCount >= 0
              ? Math.round(rawEntry.usageCount)
              : 0,
          createdAt:
            typeof rawEntry.createdAt === 'number' && Number.isFinite(rawEntry.createdAt)
              ? rawEntry.createdAt
              : Date.now(),
        }
        this.stickers.push(entry)
        this.byId.set(entry.id, entry)
        this.bySha256.set(entry.sha256, entry)
        imported++
      }

      this.catalogPromptCache.clear()
      await this.persistIndex()
      return { imported, deduplicated, skipped }
    })
  }
}
