import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sniffMimeAndExt } from '../media/staging.js'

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

let tmpSeq = 0

/**
 * Persistent sticker (表情包) library stored under `<dataDir>/stickers/`.
 * Supports manual WebUI uploads, optional auto-collection from group chats,
 * SHA-256 deduplication, and tag/emotion matching for model-driven sticker replies.
 */
export class StickerManager {
  private readonly dirResolver: () => Promise<string>
  private resolvedDir?: string
  private loaded = false
  private stickers: StickerEntry[] = []
  private writeChain: Promise<void> = Promise.resolve()

  constructor(baseDir: string | (() => Promise<string>)) {
    this.dirResolver =
      typeof baseDir === 'function'
        ? async () => join(await baseDir(), 'stickers')
        : async () => join(baseDir, 'stickers')
  }

  private async ensureDir(): Promise<string> {
    if (!this.resolvedDir) {
      this.resolvedDir = await this.dirResolver()
    }
    await mkdir(this.resolvedDir, { recursive: true })
    return this.resolvedDir
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    const dir = await this.ensureDir()
    const indexPath = join(dir, 'index.json')
    try {
      const raw = JSON.parse(await readFile(indexPath, 'utf8')) as StickerIndexFile
      if (raw && Array.isArray(raw.stickers)) {
        this.stickers = raw.stickers
      }
    } catch {
      this.stickers = []
    }
    this.loaded = true
  }

  private async persistIndex(): Promise<void> {
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        const dir = await this.ensureDir()
        const indexPath = join(dir, 'index.json')
        const payload = JSON.stringify({ version: 1, stickers: this.stickers } satisfies StickerIndexFile, null, 2)
        const tmpPath = `${indexPath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`
        await writeFile(tmpPath, payload, 'utf8')
        try {
          await rename(tmpPath, indexPath)
        } catch {
          await writeFile(indexPath, payload, 'utf8')
          await rm(tmpPath, { force: true }).catch(() => {})
        }
      })
    await this.writeChain
  }

  async list(): Promise<StickerEntry[]> {
    await this.ensureLoaded()
    return [...this.stickers]
  }

  async get(id: string): Promise<StickerEntry | undefined> {
    await this.ensureLoaded()
    return this.stickers.find((s) => s.id === id)
  }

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
    await this.ensureLoaded()
    const sha256 = createHash('sha256').update(params.bytes).digest('hex')
    const existing = this.stickers.find((s) => s.sha256 === sha256)
    if (existing) {
      if (params.tags?.length) {
        existing.tags = [...new Set([...existing.tags, ...params.tags.map((t) => t.trim()).filter(Boolean)])].slice(0, 12)
        await this.persistIndex()
      }
      return { entry: existing, deduplicated: true }
    }

    const dir = await this.ensureDir()
    const { mime, ext } = sniffMimeAndExt(params.bytes, params.mime, params.name)
    const id = `stk_${randomUUID().slice(0, 8)}`
    const filename = `${id}${ext}`
    await writeFile(join(dir, filename), params.bytes)

    const cleanTags = (params.tags ?? []).map((t) => t.trim()).filter(Boolean)
    const entry: StickerEntry = {
      id,
      filename,
      mime,
      sha256,
      name: (params.name?.trim() || cleanTags[0] || id).slice(0, 40),
      tags: [...new Set(cleanTags)].slice(0, 12),
      emotion: (params.emotion?.trim() || '通用').slice(0, 20),
      description: (params.description?.trim() || '').slice(0, 120),
      source: params.source ?? 'manual',
      usageCount: 0,
      createdAt: Date.now(),
    }

    this.stickers.push(entry)

    // Enforce max collected sticker cap (never evict manual stickers)
    const cap = params.maxStickers ?? 80
    if (params.source === 'collected') {
      const collected = this.stickers.filter((s) => s.source === 'collected')
      if (collected.length > cap) {
        collected.sort((a, b) => a.usageCount - b.usageCount || a.createdAt - b.createdAt)
        const toDrop = collected.slice(0, collected.length - cap)
        for (const old of toDrop) {
          await this.remove(old.id)
        }
      }
    }

    await this.persistIndex()
    return { entry, deduplicated: false }
  }

  async updateMetadata(
    id: string,
    patch: Partial<Pick<StickerEntry, 'name' | 'tags' | 'emotion' | 'description'>>,
  ): Promise<StickerEntry | undefined> {
    await this.ensureLoaded()
    const entry = this.stickers.find((s) => s.id === id)
    if (!entry) return undefined
    if (typeof patch.name === 'string' && patch.name.trim()) entry.name = patch.name.trim().slice(0, 40)
    if (Array.isArray(patch.tags)) {
      entry.tags = [...new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 12)
    }
    if (typeof patch.emotion === 'string') entry.emotion = patch.emotion.trim().slice(0, 20) || '通用'
    if (typeof patch.description === 'string') entry.description = patch.description.trim().slice(0, 120)
    await this.persistIndex()
    return entry
  }

  async remove(id: string): Promise<boolean> {
    await this.ensureLoaded()
    const idx = this.stickers.findIndex((s) => s.id === id)
    if (idx < 0) return false
    const [removed] = this.stickers.splice(idx, 1)
    const dir = await this.ensureDir()
    await rm(join(dir, removed.filename), { force: true }).catch(() => {})
    await this.persistIndex()
    return true
  }

  async readStickerFile(id: string): Promise<{ bytes: Buffer; mime: string; entry: StickerEntry } | undefined> {
    await this.ensureLoaded()
    const entry = this.stickers.find((s) => s.id === id)
    if (!entry) return undefined
    const dir = await this.ensureDir()
    try {
      const bytes = await readFile(join(dir, entry.filename))
      return { bytes, mime: entry.mime, entry }
    } catch {
      return undefined
    }
  }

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
    const q = query.trim().toLowerCase()
    if (!q) return undefined

    const exactId = this.stickers.find((s) => s.id.toLowerCase() === q)
    if (exactId) return exactId

    let best: StickerEntry | undefined
    let bestScore = 0
    for (const s of this.stickers) {
      let score = 0
      if (s.name.toLowerCase() === q) score += 10
      else if (s.name.toLowerCase().includes(q) || q.includes(s.name.toLowerCase())) score += 6
      if (s.emotion.toLowerCase() === q) score += 8
      else if (s.emotion.toLowerCase().includes(q)) score += 4
      for (const tag of s.tags) {
        const tl = tag.toLowerCase()
        if (tl === q) score += 9
        else if (tl.includes(q) || q.includes(tl)) score += 5
      }
      if (s.description.toLowerCase().includes(q)) score += 3
      if (score > bestScore) {
        bestScore = score
        best = s
      }
    }
    return bestScore > 0 ? best : undefined
  }

  async recordUsage(id: string): Promise<void> {
    await this.ensureLoaded()
    const entry = this.stickers.find((s) => s.id === id)
    if (!entry) return
    entry.usageCount++
    await this.persistIndex()
  }

  async buildCatalogPrompt(maxItems = 24): Promise<string> {
    await this.ensureLoaded()
    if (this.stickers.length === 0) return ''
    const sorted = [...this.stickers]
      .sort((a, b) => (a.source === 'manual' ? -1 : 1) - (b.source === 'manual' ? -1 : 1) || b.usageCount - a.usageCount)
      .slice(0, maxItems)
    const lines = sorted.map((s) => {
      const tags = s.tags.length > 0 ? s.tags.join('/') : s.name
      const desc = s.description ? ` - ${s.description}` : ''
      return `- \`${s.id}\` [${s.emotion}] ${s.name}（标签：${tags}）${desc}`
    })
    return lines.join('\n')
  }
}
