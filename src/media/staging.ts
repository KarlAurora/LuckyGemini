import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Http } from '@luckylillia/plugin-sdk'

const MEDIA_CACHE_SUBDIR = 'media-cache'
const DEFAULT_MAX_STAGED_FILES = 6
const MIN_MAX_BYTES_PER_FILE = 256 * 1024
const DEFAULT_MAX_BYTES_PER_FILE = 10 * 1024 * 1024
const HTTP_DOWNLOAD_TIMEOUT_MS = 15_000
const DEFAULT_PRUNE_MAX_AGE_MS = 30 * 60_000
const ERROR_SNIFF_HEAD_BYTES = 64
const TURN_ID_RANDOM_CHARS = 6
const HTTP_USER_AGENT = 'Mozilla/5.0'
const BASE64_URI_PREFIX = 'base64://'
const DEFAULT_FALLBACK_MIME = 'application/octet-stream'
const DEFAULT_FALLBACK_EXT = '.bin'

const DATA_URL_REGEX = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i
const HTTP_URL_REGEX = /^https?:\/\//i
const BASE64_PREFIX_REGEX = /^base64:\/\//i
const VALID_EXT_REGEX = /^\.[a-z0-9]{2,5}$/
const AMP_ENTITY_REGEX = /&amp;/g

const MIME_TO_EXT: Record<string, string> = {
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

const ERROR_TEXT_MIMES = new Set([
  'text/html',
  'application/json',
  'text/plain',
  'application/xml',
])

const ERROR_TEXT_HEAD_PREFIXES = ['<!doctype html', '<html', '{"retcode"', '{"error"']

export type MediaKind = 'image' | 'sticker' | 'audio' | 'video' | 'file'

export interface IncomingMediaRef {
  kind: MediaKind
  /** Remote URL, data: URI, base64:// URI, or local file path */
  url?: string
  /** Raw bytes (e.g. from ctx.ai ChatPart) */
  data?: Uint8Array | ArrayBuffer
  mime?: string
  /** Optional QQ file identifier for `bot.internal.getImage` / `getFile` fallback */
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

export interface ResolvedFileResult {
  url?: string
  file?: string
  path?: string
  base64?: string
}

interface FetchedMediaBytes {
  bytes: Uint8Array
  mime?: string
}

function matchesMagicBytes(bytes: Uint8Array, ...signature: number[]): boolean {
  return bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte)
}

/**
 * Infers MIME type and file extension from leading magic bytes, falling back to
 * `hintMime`, `hintName` extension, or `application/octet-stream` (`.bin`).
 */
export function sniffMimeAndExt(
  bytes: Uint8Array,
  hintMime?: string,
  hintName?: string,
): { mime: string; ext: string } {
  if (matchesMagicBytes(bytes, 0x89, 0x50, 0x4e, 0x47)) return { mime: 'image/png', ext: '.png' }
  if (matchesMagicBytes(bytes, 0xff, 0xd8, 0xff)) return { mime: 'image/jpeg', ext: '.jpg' }
  if (matchesMagicBytes(bytes, 0x47, 0x49, 0x46, 0x38)) return { mime: 'image/gif', ext: '.gif' }
  if (
    bytes.length >= 12 &&
    matchesMagicBytes(bytes, 0x52, 0x49, 0x46, 0x46) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: '.webp' }
  }
  if (matchesMagicBytes(bytes, 0x42, 0x4d)) return { mime: 'image/bmp', ext: '.bmp' }
  if (matchesMagicBytes(bytes, 0x25, 0x50, 0x44, 0x46)) return { mime: 'application/pdf', ext: '.pdf' }
  if (matchesMagicBytes(bytes, 0x49, 0x44, 0x33) || matchesMagicBytes(bytes, 0xff, 0xfb)) {
    return { mime: 'audio/mpeg', ext: '.mp3' }
  }
  if (
    bytes.length >= 12 &&
    matchesMagicBytes(bytes, 0x52, 0x49, 0x46, 0x46) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return { mime: 'audio/wav', ext: '.wav' }
  }
  if (matchesMagicBytes(bytes, 0x4f, 0x67, 0x67, 0x53)) return { mime: 'audio/ogg', ext: '.ogg' }
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { mime: 'video/mp4', ext: '.mp4' }
  }

  if (hintMime) {
    const cleanMime = hintMime.split(';')[0].trim().toLowerCase()
    if (cleanMime in MIME_TO_EXT) {
      return { mime: cleanMime, ext: MIME_TO_EXT[cleanMime] }
    }
  }

  if (hintName) {
    const extension = extname(hintName.split('?')[0]).toLowerCase()
    if (extension && VALID_EXT_REGEX.test(extension)) {
      return { mime: hintMime || DEFAULT_FALLBACK_MIME, ext: extension }
    }
  }

  return { mime: hintMime || DEFAULT_FALLBACK_MIME, ext: DEFAULT_FALLBACK_EXT }
}

function decodeBase64Payload(rawBase64: string, hintMime?: string): FetchedMediaBytes | undefined {
  const cleaned = rawBase64.replace(BASE64_PREFIX_REGEX, '').trim()
  if (!cleaned) return undefined
  return { bytes: new Uint8Array(Buffer.from(cleaned, 'base64')), mime: hintMime }
}

function decodeDataUrl(url: string): FetchedMediaBytes | undefined {
  const match = url.match(DATA_URL_REGEX)
  if (!match) return undefined
  const mime = match[1]?.trim()
  const isBase64 = Boolean(match[2])
  const encodedPayload = match[3] ?? ''
  if (isBase64) {
    return { bytes: new Uint8Array(Buffer.from(encodedPayload, 'base64')), mime }
  }
  try {
    return { bytes: new Uint8Array(Buffer.from(decodeURIComponent(encodedPayload), 'utf8')), mime }
  } catch {
    return undefined
  }
}

function isErrorTextPayload(bytes: Uint8Array, mime?: string, kind?: MediaKind): boolean {
  if (kind === 'file') return false
  const cleanMime = (mime ?? '').split(';')[0].trim().toLowerCase()
  if (ERROR_TEXT_MIMES.has(cleanMime)) return true
  const headText = Buffer.from(bytes.subarray(0, ERROR_SNIFF_HEAD_BYTES))
    .toString('utf8')
    .trimStart()
    .toLowerCase()
  return ERROR_TEXT_HEAD_PREFIXES.some((prefix) => headText.startsWith(prefix))
}

function sanitizeMediaUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined
  const trimmed = rawUrl.trim().replace(AMP_ENTITY_REGEX, '&')
  return trimmed || undefined
}

async function readLocalFileBytes(
  filePath: string,
  maxBytes: number,
  hintMime?: string,
): Promise<FetchedMediaBytes | undefined> {
  try {
    const fileStats = await stat(filePath)
    if (fileStats.size <= 0 || fileStats.size > maxBytes) return undefined
    return { bytes: new Uint8Array(await readFile(filePath)), mime: hintMime }
  } catch {
    return undefined
  }
}

/**
 * Downloads and stages incoming QQ images, stickers, audio, and videos into an isolated
 * per-turn directory so native `agy-cli` can read them with `--add-dir` + `view_file`.
 */
export class MediaStager {
  private readonly cacheDirResolver: () => Promise<string>
  private http?: Http

  constructor(baseDir: string | (() => Promise<string>), http?: Http) {
    this.http = http
    this.cacheDirResolver =
      typeof baseDir === 'function'
        ? async () => join(await baseDir(), MEDIA_CACHE_SUBDIR)
        : async () => join(baseDir, MEDIA_CACHE_SUBDIR)
  }

  /**
   * Attaches or detaches the Cordis `ctx.http` client used as the primary HTTP downloader.
   */
  setHttp(http?: Http) {
    this.http = http
  }

  /**
   * Downloads and writes up to `maxFiles` media references into a fresh per-turn staging directory.
   */
  async stage(
    refs: IncomingMediaRef[],
    options: {
      maxFiles?: number
      maxBytesPerFile?: number
      resolveFileId?: (fileId: string) => Promise<ResolvedFileResult | undefined>
      onWarn?: (message: string) => void
    } = {},
  ): Promise<StagedMediaBundle> {
    const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_STAGED_FILES)
    const maxBytes = Math.max(MIN_MAX_BYTES_PER_FILE, options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE)
    const candidates = refs.slice(0, maxFiles)

    if (candidates.length === 0) {
      return { files: [], cleanup: async () => {} }
    }

    const cacheRoot = await this.cacheDirResolver()
    const turnDir = join(cacheRoot, `turn-${Date.now()}-${randomUUID().slice(0, TURN_ID_RANDOM_CHARS)}`)
    await mkdir(turnDir, { recursive: true })

    const files: StagedMediaFile[] = []

    for (let index = 0; index < candidates.length; index++) {
      const mediaRef = candidates[index]
      try {
        const fetched = await this.fetchBytes(mediaRef, maxBytes, options.resolveFileId)
        if (!fetched || fetched.bytes.byteLength === 0 || fetched.bytes.byteLength > maxBytes) {
          options.onWarn?.(
            `Skipped media [${mediaRef.kind}] (${mediaRef.source ?? mediaRef.label ?? 'unknown'}): unable to download or exceeds size limit`,
          )
          continue
        }
        const { mime, ext } = sniffMimeAndExt(
          fetched.bytes,
          fetched.mime ?? mediaRef.mime,
          mediaRef.url ?? mediaRef.label,
        )
        const filename = `${mediaRef.kind}_${index + 1}${ext}`
        const localPath = join(turnDir, filename)
        await writeFile(localPath, fetched.bytes)
        files.push({
          kind: mediaRef.kind,
          localPath,
          mime,
          sizeBytes: fetched.bytes.byteLength,
          label: mediaRef.label,
          source: mediaRef.source,
        })
      } catch (err) {
        options.onWarn?.(
          `Failed staging media [${mediaRef.kind}] (${mediaRef.source ?? mediaRef.label ?? 'unknown'}): ${err instanceof Error ? err.message : String(err)}`,
        )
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

  private async fetchHttpBytes(
    url: string,
    maxBytes: number,
    kind: MediaKind,
  ): Promise<FetchedMediaBytes | undefined> {
    if (this.http) {
      try {
        const downloaded = await this.http.file(url, { timeout: HTTP_DOWNLOAD_TIMEOUT_MS })
        const bytes = new Uint8Array(downloaded.data)
        if (
          bytes.byteLength > 0 &&
          bytes.byteLength <= maxBytes &&
          !isErrorTextPayload(bytes, downloaded.type, kind)
        ) {
          return { bytes, mime: downloaded.type }
        }
      } catch {
        // Fallback to native fetch below
      }
    }

    try {
      const response = await fetch(url, {
        headers: { 'user-agent': HTTP_USER_AGENT },
        signal: AbortSignal.timeout(HTTP_DOWNLOAD_TIMEOUT_MS),
      })
      if (!response.ok) return undefined

      const contentLengthHeader = response.headers.get('content-length')
      if (contentLengthHeader) {
        const declaredLength = Number(contentLengthHeader)
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          return undefined
        }
      }

      const bytes = new Uint8Array(await response.arrayBuffer())
      const mime = response.headers.get('content-type') ?? undefined
      if (
        bytes.byteLength > 0 &&
        bytes.byteLength <= maxBytes &&
        !isErrorTextPayload(bytes, mime, kind)
      ) {
        return { bytes, mime }
      }
    } catch {
      // Fall through so caller can try resolveFileId fallback
    }
    return undefined
  }

  private async tryFetchFromLocation(
    location: string,
    maxBytes: number,
    kind: MediaKind,
    hintMime?: string,
  ): Promise<FetchedMediaBytes | undefined> {
    const cleanLocation = sanitizeMediaUrl(location)
    if (!cleanLocation) return undefined

    if (cleanLocation.startsWith('data:')) {
      return decodeDataUrl(cleanLocation)
    }

    if (cleanLocation.startsWith(BASE64_URI_PREFIX)) {
      return decodeBase64Payload(cleanLocation, hintMime)
    }

    if (cleanLocation.startsWith('file://')) {
      try {
        const localFilePath = fileURLToPath(cleanLocation)
        return await readLocalFileBytes(localFilePath, maxBytes, hintMime)
      } catch {
        return undefined
      }
    }

    if (HTTP_URL_REGEX.test(cleanLocation)) {
      return this.fetchHttpBytes(cleanLocation, maxBytes, kind)
    }

    // Direct local filesystem path (e.g. NTQQ cached file path)
    if (!cleanLocation.includes('://')) {
      return readLocalFileBytes(cleanLocation, maxBytes, hintMime)
    }

    return undefined
  }

  private async fetchBytes(
    mediaRef: IncomingMediaRef,
    maxBytes: number,
    resolveFileId?: (fileId: string) => Promise<ResolvedFileResult | undefined>,
  ): Promise<FetchedMediaBytes | undefined> {
    if (mediaRef.data) {
      const bytes = mediaRef.data instanceof Uint8Array ? mediaRef.data : new Uint8Array(mediaRef.data)
      return { bytes, mime: mediaRef.mime }
    }

    if (mediaRef.url) {
      const directResult = await this.tryFetchFromLocation(mediaRef.url, maxBytes, mediaRef.kind, mediaRef.mime)
      if (directResult) return directResult
    }

    // Some adapters pass a local file path or base64 URI directly inside fileId.
    if (
      mediaRef.fileId &&
      (mediaRef.fileId.startsWith(BASE64_URI_PREFIX) ||
        mediaRef.fileId.includes('/') ||
        mediaRef.fileId.includes('\\'))
    ) {
      const directFileResult = await this.tryFetchFromLocation(
        mediaRef.fileId,
        maxBytes,
        mediaRef.kind,
        mediaRef.mime,
      )
      if (directFileResult) return directFileResult
    }

    // Fallback: resolve via `bot.internal.getImage` / `getFile` even when `mediaRef.url` existed
    // but expired — common for NTQQ merged-forward images whose URL lacks a fresh `rkey`.
    if (mediaRef.fileId && resolveFileId) {
      const resolved = await resolveFileId(mediaRef.fileId).catch(() => undefined)
      if (resolved) {
        if (resolved.base64) {
          const decoded = decodeBase64Payload(resolved.base64, mediaRef.mime)
          if (decoded) return decoded
        }
        const candidateLocations = [resolved.path, resolved.file, resolved.url].filter(
          (location): location is string => typeof location === 'string' && location.trim().length > 0,
        )
        for (const candidateLocation of candidateLocations) {
          const fetched = await this.tryFetchFromLocation(
            candidateLocation,
            maxBytes,
            mediaRef.kind,
            mediaRef.mime,
          )
          if (fetched) return fetched
        }
      }
    }

    return undefined
  }

  /**
   * Removes stale per-turn staging directories older than `maxAgeMs`.
   */
  async pruneExpired(maxAgeMs = DEFAULT_PRUNE_MAX_AGE_MS): Promise<number> {
    let removedCount = 0
    try {
      const cacheRoot = await this.cacheDirResolver()
      const entries = await readdir(cacheRoot)
      const nowMs = Date.now()
      for (const entryName of entries) {
        const entryPath = join(cacheRoot, entryName)
        const entryStats = await stat(entryPath).catch(() => undefined)
        if (entryStats && nowMs - entryStats.mtimeMs > maxAgeMs) {
          await rm(entryPath, { recursive: true, force: true }).catch(() => {})
          removedCount++
        }
      }
    } catch {
      // Cache directory has not been created yet
    }
    return removedCount
  }
}
