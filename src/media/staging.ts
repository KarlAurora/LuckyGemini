import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { Http } from '@luckylillia/plugin-sdk'

export type MediaKind = 'image' | 'sticker' | 'audio' | 'video' | 'file'

export interface IncomingMediaRef {
  kind: MediaKind
  /** Remote URL, data: URI, or local file path */
  url?: string
  /** Raw bytes (e.g. from ctx.ai ChatPart) */
  data?: Uint8Array | ArrayBuffer
  mime?: string
  /** Optional QQ file identifier for `bot.internal.getImage` fallback */
  fileId?: string
  /** Human label / sticker summary / original filename */
  label?: string
  /** Optional source context (e.g. sender inside merged forward) */
  source?: string
}

export interface StagedMediaFile {
  kind: MediaKind
  localPath: string
  mime: string
  sizeBytes: number
  label?: string
  source?: string
}

export interface StagedMediaBundle {
  dir?: string
  files: StagedMediaFile[]
  cleanup: () => Promise<void>
}

export function sniffMimeAndExt(bytes: Uint8Array, hintMime?: string, hintName?: string): { mime: string; ext: string } {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b)
  if (starts(0x89, 0x50, 0x4e, 0x47)) return { mime: 'image/png', ext: '.png' }
  if (starts(0xff, 0xd8, 0xff)) return { mime: 'image/jpeg', ext: '.jpg' }
  if (starts(0x47, 0x49, 0x46, 0x38)) return { mime: 'image/gif', ext: '.gif' }
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { mime: 'image/webp', ext: '.webp' }
  }
  if (starts(0x42, 0x4d)) return { mime: 'image/bmp', ext: '.bmp' }
  if (starts(0x25, 0x50, 0x44, 0x46)) return { mime: 'application/pdf', ext: '.pdf' }
  if (starts(0x49, 0x44, 0x33) || starts(0xff, 0xfb)) return { mime: 'audio/mpeg', ext: '.mp3' }
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) {
    return { mime: 'audio/wav', ext: '.wav' }
  }
  if (starts(0x4f, 0x67, 0x67, 0x53)) return { mime: 'audio/ogg', ext: '.ogg' }
  if (bytes.length > 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { mime: 'video/mp4', ext: '.mp4' }
  }

  if (hintMime) {
    const clean = hintMime.split(';')[0].trim().toLowerCase()
    const map: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'audio/mpeg': '.mp3',
      'audio/wav': '.wav',
      'audio/ogg': '.ogg',
      'video/mp4': '.mp4',
      'application/pdf': '.pdf',
    }
    if (clean in map) return { mime: clean, ext: map[clean] }
  }

  if (hintName) {
    const ext = extname(hintName.split('?')[0]).toLowerCase()
    if (ext && /^\.[a-z0-9]{2,5}$/.test(ext)) {
      return { mime: hintMime || 'application/octet-stream', ext }
    }
  }

  return { mime: hintMime || 'image/png', ext: '.png' }
}

function decodeDataUrl(url: string): { bytes: Uint8Array; mime?: string } | undefined {
  const match = url.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/i)
  if (!match) return undefined
  const mime = match[1]?.trim()
  const isBase64 = /;base64,/i.test(url)
  const raw = match[2] ?? ''
  const buf = isBase64 ? Buffer.from(raw, 'base64') : Buffer.from(decodeURIComponent(raw), 'utf8')
  return { bytes: new Uint8Array(buf), mime }
}

/**
 * Downloads and stages incoming QQ images, stickers, audio, and videos into an isolated
 * per-turn directory so native `agy-cli` can read them with `--add-dir` + `view_file`.
 */
export class MediaStager {
  private readonly cacheDirResolver: () => Promise<string>
  private http?: Http

  constructor(
    baseDir: string | (() => Promise<string>),
    http?: Http,
  ) {
    this.http = http
    this.cacheDirResolver =
      typeof baseDir === 'function'
        ? async () => join(await baseDir(), 'media-cache')
        : async () => join(baseDir, 'media-cache')
  }

  setHttp(http?: Http) {
    this.http = http
  }

  async stage(
    refs: IncomingMediaRef[],
    options: {
      maxFiles?: number
      maxBytesPerFile?: number
      resolveFileId?: (fileId: string) => Promise<{ url?: string; file?: string } | undefined>
    } = {},
  ): Promise<StagedMediaBundle> {
    const maxFiles = Math.max(1, options.maxFiles ?? 4)
    const maxBytes = Math.max(256 * 1024, options.maxBytesPerFile ?? 10 * 1024 * 1024)
    const candidates = refs.slice(0, maxFiles)

    if (candidates.length === 0) {
      return { files: [], cleanup: async () => {} }
    }

    const cacheRoot = await this.cacheDirResolver()
    const turnDir = join(cacheRoot, `turn-${Date.now()}-${randomUUID().slice(0, 6)}`)
    await mkdir(turnDir, { recursive: true })

    const files: StagedMediaFile[] = []

    for (let i = 0; i < candidates.length; i++) {
      const ref = candidates[i]
      try {
        const fetched = await this.fetchBytes(ref, maxBytes, options.resolveFileId)
        if (!fetched || fetched.bytes.byteLength === 0 || fetched.bytes.byteLength > maxBytes) {
          continue
        }
        const { mime, ext } = sniffMimeAndExt(fetched.bytes, fetched.mime ?? ref.mime, ref.url ?? ref.label)
        const filename = `${ref.kind}_${i + 1}${ext}`
        const localPath = join(turnDir, filename)
        await writeFile(localPath, fetched.bytes)
        files.push({
          kind: ref.kind,
          localPath,
          mime,
          sizeBytes: fetched.bytes.byteLength,
          label: ref.label,
          source: ref.source,
        })
      } catch {
        // Ignore single broken media attachment so text conversation still succeeds
      }
    }

    if (files.length === 0) {
      await rm(turnDir, { recursive: true, force: true }).catch(() => {})
      return { files: [], cleanup: async () => {} }
    }

    return {
      dir: turnDir,
      files,
      cleanup: async () => {
        await rm(turnDir, { recursive: true, force: true }).catch(() => {})
      },
    }
  }

  private async fetchBytes(
    ref: IncomingMediaRef,
    maxBytes: number,
    resolveFileId?: (fileId: string) => Promise<{ url?: string; file?: string } | undefined>,
  ): Promise<{ bytes: Uint8Array; mime?: string } | undefined> {
    if (ref.data) {
      const bytes = ref.data instanceof Uint8Array ? ref.data : new Uint8Array(ref.data)
      return { bytes, mime: ref.mime }
    }

    let url = ref.url?.trim()
    let localFile: string | undefined

    if (!url && ref.fileId && resolveFileId) {
      const resolved = await resolveFileId(ref.fileId).catch(() => undefined)
      url = resolved?.url?.trim()
      localFile = resolved?.file?.trim()
    }

    if (url?.startsWith('data:')) {
      return decodeDataUrl(url)
    }

    if (url?.startsWith('file://')) {
      const filePath = decodeURIComponent(url.replace(/^file:\/\/\/?/i, process.platform === 'win32' ? '' : '/'))
      const info = await stat(filePath)
      if (info.size > maxBytes) return undefined
      return { bytes: new Uint8Array(await readFile(filePath)), mime: ref.mime }
    }

    if (localFile) {
      try {
        const info = await stat(localFile)
        if (info.size <= maxBytes) {
          return { bytes: new Uint8Array(await readFile(localFile)), mime: ref.mime }
        }
      } catch {
        // fall through to URL fetch
      }
    }

    if (url && /^https?:\/\//i.test(url)) {
      if (this.http) {
        try {
          const downloaded = await this.http.file(url, { timeout: 15_000 })
          if (downloaded.data.byteLength > 0) {
            return { bytes: new Uint8Array(downloaded.data), mime: downloaded.type }
          }
        } catch {
          // Fallback to direct fetch below
        }
      }
      const res = await fetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) return undefined
      const buf = new Uint8Array(await res.arrayBuffer())
      return { bytes: buf, mime: res.headers.get('content-type') ?? undefined }
    }

    // Direct local path (e.g. NTQQ local cached file path)
    if (url && !url.includes('://')) {
      try {
        const info = await stat(url)
        if (info.size <= maxBytes) {
          return { bytes: new Uint8Array(await readFile(url)), mime: ref.mime }
        }
      } catch {
        return undefined
      }
    }

    return undefined
  }

  async copyToPersistent(localPath: string, targetPath: string): Promise<void> {
    await copyFile(localPath, targetPath)
  }

  async pruneExpired(maxAgeMs = 30 * 60_000): Promise<number> {
    let removed = 0
    try {
      const cacheRoot = await this.cacheDirResolver()
      const entries = await readdir(cacheRoot)
      const now = Date.now()
      for (const entry of entries) {
        const full = join(cacheRoot, entry)
        const info = await stat(full).catch(() => undefined)
        if (info && now - info.mtimeMs > maxAgeMs) {
          await rm(full, { recursive: true, force: true }).catch(() => {})
          removed++
        }
      }
    } catch {
      // ignore if dir doesn't exist yet
    }
    return removed
  }
}
