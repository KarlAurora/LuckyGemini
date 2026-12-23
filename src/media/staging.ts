import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { copyFile, link, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FFmpegAPI, Http } from '@luckylillia/plugin-sdk'
import { BYTES_PER_KB, BYTES_PER_MB, MS_PER_MINUTE } from '../utils/math.js'
import { formatErrorMessage, readStreamBytesBounded } from '../utils/text.js'
import {
  DEFAULT_ANIMATED_MAX_FRAMES,
  DEFAULT_LONG_ANIMATION_THRESHOLD_MS,
  defaultAnimatedImageProcessor,
  inspectAnimatedImage,
  resetAnimatedFfmpegProbeCache,
  type AnimatedImageProcessor,
} from './animated-image.js'
import {
  defaultAudioProcessor,
  formatAudioMetadataSummary,
  inspectAudioBytes,
  sniffAudioMagic,
  type AudioProcessor,
} from './audio.js'

const MEDIA_CACHE_SUBDIR = 'media-cache'
const DEFAULT_MAX_STAGED_FILES = 6
const STAGE_FETCH_CONCURRENCY = 3
const MIN_MAX_BYTES_PER_FILE = 256 * BYTES_PER_KB
const DEFAULT_MAX_BYTES_PER_FILE = 10 * BYTES_PER_MB
const HTTP_DOWNLOAD_TIMEOUT_MS = 15_000
const MAX_HTTP_REDIRECTS = 3
const DEFAULT_PRUNE_MAX_AGE_MS = 30 * MS_PER_MINUTE
const UNC_PATH_REGEX = /^(?:\\\\|\/\/)/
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
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/x-aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/silk': '.silk',
  'audio/x-silk': '.silk',
  'audio/amr': '.amr',
  'audio/amr-wb': '.amr',
  'audio/webm': '.webm',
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

/** Supported incoming multimodal media categories. */
export type MediaKind = 'image' | 'sticker' | 'audio' | 'video' | 'file'

/** Reference to a media attachment extracted from an incoming chat message or `ctx.ai` call. */
export interface IncomingMediaRef {
  kind: MediaKind
  /** Remote URL, data: URI, base64:// URI, or local file path */
  url?: string
  /** Raw bytes (e.g. from ctx.ai ChatPart) */
  data?: Uint8Array | ArrayBuffer
  mime?: string
  /** Optional QQ file identifier for `bot.internal.getImage` / `getRecord` / `getFile` fallback */
  fileId?: string
  /** Human label / sticker summary / original filename */
  label?: string
  /** Optional source context (e.g. sender inside merged forward) */
  source?: string
  /** Optional audio/video duration in seconds */
  durationSec?: number
  /** Optional originating message ID (used for QQ native `voiceMsgToText` fallback) */
  sourceMessageId?: string
  /** Optional pre-populated speech-to-text transcript */
  transcript?: string
}

/** Locally staged media file exposed to `agy-cli` inside a per-turn directory. */
export interface StagedMediaFile {
  kind: MediaKind
  localPath: string
  mime: string
  sizeBytes: number
  label?: string
  source?: string
  /** Whether the model should inspect this media directly or only on demand */
  inspectionMode?: 'required' | 'on_demand'
  /** Optional structured metadata (e.g. cached Bilibili video title/UP主/duration/quality) */
  metadataSummary?: string
}

/** Pre-cached trusted local media file (e.g. Bilibili cache MP4) linked into a turn directory. */
export type TrustedLocalMediaFile = StagedMediaFile

/** Bundle returned by `MediaStager.stage()` along with its cleanup callback. */
export interface StagedMediaBundle {
  dir?: string
  files: StagedMediaFile[]
  /** Audio refs that could not be downloaded or decoded into an `agy-cli`-readable format */
  unplayableAudioRefs?: IncomingMediaRef[]
  cleanup: () => Promise<void>
}

/** Platform file lookup result returned by `bot.internal.getImage` / `getRecord` / `getFile`. */
export interface ResolvedFileResult {
  url?: string
  file?: string
  path?: string
  base64?: string
}

interface FetchedMediaBytes {
  bytes: Uint8Array
  mime?: string
  fromFileId?: boolean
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
  kind?: MediaKind,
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

  const preferAudioForAmbiguousContainers =
    kind === 'audio' ||
    Boolean(hintMime?.split(';')[0].trim().toLowerCase().startsWith('audio/')) ||
    Boolean(hintName?.split('?')[0].toLowerCase().endsWith('.m4a'))
  const audioMagic = sniffAudioMagic(bytes, { preferAudioForAmbiguousContainers })
  if (audioMagic) {
    return { mime: audioMagic.mime, ext: audioMagic.ext }
  }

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

function decodeBase64Payload(
  rawBase64: string,
  maxBytes: number,
  hintMime?: string,
): FetchedMediaBytes | undefined {
  const cleaned = rawBase64.replace(BASE64_PREFIX_REGEX, '').trim()
  if (!cleaned) return undefined
  // Reject oversized base64 strings BEFORE decoding into a huge temporary Buffer.
  if (cleaned.length > Math.ceil((maxBytes * 4) / 3) + 16) return undefined
  const bytes = new Uint8Array(Buffer.from(cleaned, 'base64'))
  return bytes.byteLength > 0 && bytes.byteLength <= maxBytes ? { bytes, mime: hintMime } : undefined
}

function decodeDataUrl(url: string, maxBytes: number): FetchedMediaBytes | undefined {
  const match = url.match(DATA_URL_REGEX)
  if (!match) return undefined
  const mime = match[1]?.trim()
  const isBase64 = Boolean(match[2])
  const encodedPayload = match[3] ?? ''
  if (isBase64) {
    if (encodedPayload.length > Math.ceil((maxBytes * 4) / 3) + 16) return undefined
    const bytes = new Uint8Array(Buffer.from(encodedPayload, 'base64'))
    return bytes.byteLength > 0 && bytes.byteLength <= maxBytes ? { bytes, mime } : undefined
  }
  if (encodedPayload.length > maxBytes * 3) return undefined
  try {
    const bytes = new Uint8Array(Buffer.from(decodeURIComponent(encodedPayload), 'utf8'))
    return bytes.byteLength > 0 && bytes.byteLength <= maxBytes ? { bytes, mime } : undefined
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

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return true
  }
  const [a, b, c] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

/** Error raised when a remote media URL is blocked by SSRF protections. */
export class SsrfBlockedError extends Error {
  readonly name = 'SsrfBlockedError'
}

function ipv4FromHexPair(hi: number, lo: number): string {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

function expandIpv6Groups(rawIp: string): number[] | undefined {
  let addr = rawIp.split('%')[0]
  const lastColon = addr.lastIndexOf(':')
  if (addr.includes('.')) {
    if (lastColon < 0) return undefined
    const ipv4Tail = addr.slice(lastColon + 1)
    if (isIP(ipv4Tail) !== 4) return undefined
    const parts = ipv4Tail.split('.').map((part) => Number(part))
    if (parts.length !== 4 || parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return undefined
    }
    const hi = ((parts[0] << 8) | parts[1]).toString(16)
    const lo = ((parts[2] << 8) | parts[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return undefined

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  let fullHex: string[]
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length)
    if (missing < 0) return undefined
    fullHex = [...left, ...new Array<string>(missing).fill('0'), ...right]
  } else {
    if (left.length !== 8) return undefined
    fullHex = left
  }

  const groups: number[] = []
  for (const hex of fullHex) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return undefined
    groups.push(Number.parseInt(hex, 16))
  }
  return groups
}

/** Returns `true` when an IPv4/IPv6 address belongs to loopback, link-local, or private ranges. */
export function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const family = isIP(ip)
  if (family === 4) return isPrivateIpv4(ip)
  if (family !== 6) return true

  const groups = expandIpv6Groups(ip)
  if (!groups) return true
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups

  // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true
  // IPv4-mapped IPv6 (::ffff:0:0/96, compressed or uncompressed)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4(ipv4FromHexPair(g6, g7))
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true
  // NAT64 well-known prefix (64:ff9b::/96) -> check embedded IPv4
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4(ipv4FromHexPair(g6, g7))
  }
  // NAT64 local-use prefix (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true
  // Discard-only (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
  // Teredo (2001:0000::/32) & Documentation (2001:0db8::/32) & Benchmarking (2001:0002::/48)
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0x0000))) {
    return true
  }
  // 6to4 (2002::/16) -> check embedded IPv4
  if (g0 === 0x2002) {
    return isPrivateIpv4(ipv4FromHexPair(g1, g2))
  }
  // Unique Local (fc00::/7), Link-Local (fe80::/10), deprecated Site-Local (fec0::/10), Multicast (ff00::/8)
  return (
    (g0 & 0xfe00) === 0xfc00 ||
    (g0 & 0xffc0) === 0xfe80 ||
    (g0 & 0xffc0) === 0xfec0 ||
    (g0 & 0xff00) === 0xff00
  )
}

/** Validates that a remote media URL uses HTTP(S) and resolves strictly to public IP addresses. */
export async function assertSafeRemoteUrl(rawUrl: string): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new SsrfBlockedError(`Malformed remote URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`Unsupported remote protocol: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('Credentials in remote media URL are not allowed')
  }
  const hostname = parsed.hostname.trim().toLowerCase()
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new SsrfBlockedError(`Blocked loopback hostname: ${hostname}`)
  }

  const strippedHost = hostname.replace(/^\[|\]$/g, '')
  if (isIP(strippedHost)) {
    if (isPrivateOrLoopbackIp(strippedHost)) {
      throw new SsrfBlockedError(`Blocked private or loopback IP: ${strippedHost}`)
    }
    return parsed
  }

  const addresses = await lookup(strippedHost, { all: true })
  if (!addresses.length) {
    throw new SsrfBlockedError(`Unable to resolve hostname: ${strippedHost}`)
  }
  for (const record of addresses) {
    if (isPrivateOrLoopbackIp(record.address)) {
      throw new SsrfBlockedError(
        `Blocked private or loopback resolution for ${strippedHost}: ${record.address}`,
      )
    }
  }
  return parsed
}

function isPathInsideAnyRoot(targetPath: string, allowedRoots: string[]): boolean {
  const resolvedTarget = resolve(targetPath)
  return allowedRoots.some((root) => {
    const resolvedRoot = resolve(root)
    const rel = relative(resolvedRoot, resolvedTarget)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })
}

async function readLocalFileBytes(
  filePath: string,
  maxBytes: number,
  kind: MediaKind,
  hintMime?: string,
  allowedLocalRoots?: string[],
): Promise<FetchedMediaBytes | undefined> {
  if (!filePath || UNC_PATH_REGEX.test(filePath)) return undefined
  try {
    const real = await realpath(filePath)
    if (UNC_PATH_REGEX.test(real)) return undefined
    if (allowedLocalRoots && allowedLocalRoots.length > 0 && !isPathInsideAnyRoot(real, allowedLocalRoots)) {
      return undefined
    }
    const fileStats = await stat(real)
    if (!fileStats.isFile() || fileStats.size <= 0 || fileStats.size > maxBytes) return undefined
    const bytes = new Uint8Array(await readFile(real))
    if (isErrorTextPayload(bytes, hintMime, kind)) return undefined
    return { bytes, mime: hintMime }
  } catch {
    return undefined
  }
}

async function readResponseBytesBounded(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.byteLength > 0 && bytes.byteLength <= maxBytes ? bytes : undefined
  }
  const readResult = await readStreamBytesBounded(response.body, maxBytes)
  if (readResult.isTooLarge || readResult.bytes.byteLength === 0) return undefined
  return readResult.bytes
}

const ANIMATED_CANDIDATE_MIMES = new Set(['image/gif', 'image/webp', 'image/png'])

/**
 * Downloads and stages incoming QQ images, stickers, audio, and videos into an isolated
 * per-turn directory so native `agy-cli` can read them with `--add-dir` + `view_file`.
 * Multi-frame animated images (GIF / APNG / animated WebP) are automatically converted
 * via the Option C hybrid strategy (keyframe contact sheet or 1 FPS paced MP4) so Gemini
 * can see the full animation instead of only frame 1.
 */
export class MediaStager {
  private readonly cacheDirResolver: () => Promise<string>
  private readonly allowedLocalRoots?: string[]
  private readonly maxAnimatedFrames: number
  private readonly longAnimationThresholdMs: number
  private readonly animatedImageProcessor: AnimatedImageProcessor
  private readonly audioProcessor: AudioProcessor
  private ffmpegPath: string
  private ffmpegPlugin?: FFmpegAPI
  private http?: Http

  constructor(
    baseDir: string | (() => Promise<string>),
    http?: Http,
    options: {
      allowedLocalRoots?: string[]
      ffmpegPath?: string
      ffmpegPlugin?: FFmpegAPI
      maxAnimatedFrames?: number
      longAnimationThresholdMs?: number
      animatedImageProcessor?: AnimatedImageProcessor
      audioProcessor?: AudioProcessor
    } = {},
  ) {
    this.http = http
    this.allowedLocalRoots = options.allowedLocalRoots
    this.ffmpegPath = options.ffmpegPath?.trim() || 'ffmpeg'
    this.ffmpegPlugin = options.ffmpegPlugin
    this.maxAnimatedFrames = options.maxAnimatedFrames ?? DEFAULT_ANIMATED_MAX_FRAMES
    this.longAnimationThresholdMs =
      options.longAnimationThresholdMs ?? DEFAULT_LONG_ANIMATION_THRESHOLD_MS
    this.animatedImageProcessor = options.animatedImageProcessor ?? defaultAnimatedImageProcessor
    this.audioProcessor = options.audioProcessor ?? defaultAudioProcessor
    this.cacheDirResolver =
      typeof baseDir === 'function'
        ? async () => join(await baseDir(), MEDIA_CACHE_SUBDIR)
        : async () => join(baseDir, MEDIA_CACHE_SUBDIR)
  }

  /**
   * Updates the `ffmpeg` binary path used for animated image keyframe extraction and audio transcoding.
   */
  setFfmpegPath(ffmpegPath?: string): void {
    const normalized = ffmpegPath?.trim() || 'ffmpeg'
    if (normalized !== this.ffmpegPath) {
      this.ffmpegPath = normalized
      resetAnimatedFfmpegProbeCache()
    }
  }

  /**
   * Attaches or detaches the optional LLBot native `ctx.ffmpeg` (`@luckylillia-dev/plugin-ffmpeg`)
   * service used for zero-CLI QQ SILK v3 & AMR audio transcoding.
   */
  setFfmpegPlugin(ffmpegPlugin?: FFmpegAPI): void {
    this.ffmpegPlugin = ffmpegPlugin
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
      trustedLocalFiles?: TrustedLocalMediaFile[]
      /** Expand multi-frame GIF/APNG/WebP into contact-sheet PNG or 1 FPS MP4 for LLM vision (default `true`). */
      expandAnimatedImages?: boolean
      /** Maximum adaptive keyframes extracted per animated image (default 16). */
      maxAnimatedFrames?: number
      resolveFileId?: (
        fileId: string,
        kind?: MediaKind,
      ) => Promise<ResolvedFileResult | undefined>
      onWarn?: (message: string) => void
    } = {},
  ): Promise<StagedMediaBundle> {
    const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_STAGED_FILES)
    const maxBytes = Math.max(MIN_MAX_BYTES_PER_FILE, options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE)
    const shouldExpandAnimated = options.expandAnimatedImages !== false
    const maxAnimatedFrames = options.maxAnimatedFrames ?? this.maxAnimatedFrames
    const candidates = refs.slice(0, maxFiles)
    const trustedLocalFiles = options.trustedLocalFiles ?? []

    if (candidates.length === 0 && trustedLocalFiles.length === 0) {
      return { files: [], cleanup: async () => {} }
    }

    const cacheRoot = await this.cacheDirResolver()
    const turnDir = join(cacheRoot, `turn-${Date.now()}-${randomUUID().slice(0, TURN_ID_RANDOM_CHARS)}`)
    await mkdir(turnDir, { recursive: true })

    const files: StagedMediaFile[] = []
    const stagedSlots: Array<StagedMediaFile | undefined> = new Array(candidates.length)
    const unplayableAudioSlots: Array<IncomingMediaRef | undefined> = new Array(candidates.length)
    let nextCandidateIndex = 0

    const worker = async () => {
      while (nextCandidateIndex < candidates.length) {
        const index = nextCandidateIndex++
        const mediaRef = candidates[index]
        try {
          const fetched = await this.fetchBytes(mediaRef, maxBytes, options.resolveFileId)
          if (!fetched || fetched.bytes.byteLength === 0 || fetched.bytes.byteLength > maxBytes) {
            if (mediaRef.kind === 'audio') {
              unplayableAudioSlots[index] = mediaRef
            }
            options.onWarn?.(
              `Skipped media [${mediaRef.kind}] (${mediaRef.source ?? mediaRef.label ?? 'unknown'}): unable to download or exceeds size limit`,
            )
            continue
          }
          const { mime, ext } = sniffMimeAndExt(
            fetched.bytes,
            fetched.mime ?? mediaRef.mime,
            mediaRef.url ?? mediaRef.label,
            mediaRef.kind,
          )
          const baseName = `${mediaRef.kind}_${index + 1}`
          const filename = `${baseName}${ext}`
          const localPath = join(turnDir, filename)
          await writeFile(localPath, fetched.bytes)

          let stagedFile: StagedMediaFile = {
            kind: mediaRef.kind,
            localPath,
            mime,
            sizeBytes: fetched.bytes.byteLength,
            label: mediaRef.label,
            source: mediaRef.source,
          }

          if (mediaRef.kind === 'audio') {
            const audioInfo = inspectAudioBytes(
              fetched.bytes,
              fetched.mime ?? mediaRef.mime,
              mediaRef.url ?? mediaRef.label,
            )
            if (audioInfo.agySupported) {
              stagedFile.metadataSummary = formatAudioMetadataSummary({
                sourceFormat: audioInfo.format,
                durationSec: mediaRef.durationSec,
                label: mediaRef.label,
                wasTranscoded: false,
              })
            } else {
              let resolvedPlayable = false
              const converted = await this.audioProcessor({
                sourcePath: localPath,
                turnDir,
                baseName,
                info: audioInfo,
                durationSec: mediaRef.durationSec,
                label: mediaRef.label,
                maxBytes,
                ffmpegPlugin: this.ffmpegPlugin,
                ffmpegPath: this.ffmpegPath,
                onWarn: options.onWarn,
              })
              if (converted) {
                await rm(localPath, { force: true }).catch(() => {})
                stagedFile = {
                  kind: mediaRef.kind,
                  localPath: converted.outputPath,
                  mime: converted.mime,
                  sizeBytes: converted.sizeBytes,
                  label: mediaRef.label,
                  source: mediaRef.source,
                  metadataSummary: converted.metadataSummary,
                }
                resolvedPlayable = true
              } else if (!fetched.fromFileId && mediaRef.fileId && options.resolveFileId) {
                // Retry via adapter `getRecord` (which can decode SILK/AMR on the LLBot side).
                const adapterFetched = await this.resolveFromFileId(
                  mediaRef,
                  maxBytes,
                  options.resolveFileId,
                )
                if (
                  adapterFetched &&
                  adapterFetched.bytes.byteLength > 0 &&
                  adapterFetched.bytes.byteLength <= maxBytes
                ) {
                  const adapterAudioInfo = inspectAudioBytes(
                    adapterFetched.bytes,
                    adapterFetched.mime ?? mediaRef.mime,
                    mediaRef.fileId,
                  )
                  if (adapterAudioInfo.agySupported) {
                    const adapterPath = join(turnDir, `${baseName}_record${adapterAudioInfo.ext}`)
                    await writeFile(adapterPath, adapterFetched.bytes)
                    await rm(localPath, { force: true }).catch(() => {})
                    stagedFile = {
                      kind: mediaRef.kind,
                      localPath: adapterPath,
                      mime: adapterAudioInfo.mime,
                      sizeBytes: adapterFetched.bytes.byteLength,
                      label: mediaRef.label,
                      source: mediaRef.source,
                      metadataSummary: formatAudioMetadataSummary({
                        sourceFormat: audioInfo.format,
                        targetFormat: adapterAudioInfo.format === 'wav' ? 'wav' : 'mp3',
                        durationSec: mediaRef.durationSec,
                        label: mediaRef.label,
                        wasTranscoded: true,
                      }),
                    }
                    resolvedPlayable = true
                  }
                }
              }

              if (!resolvedPlayable) {
                // Never hand unreadable `.silk` / `.amr` / `.bin` voice payloads to agy-cli.
                await rm(localPath, { force: true }).catch(() => {})
                unplayableAudioSlots[index] = mediaRef
                continue
              }
            }
          } else if (mediaRef.kind === 'file') {
            const audioMagic = sniffAudioMagic(fetched.bytes)
            if (audioMagic && !audioMagic.agySupported) {
              const converted = await this.audioProcessor({
                sourcePath: localPath,
                turnDir,
                baseName,
                info: audioMagic,
                durationSec: mediaRef.durationSec,
                label: mediaRef.label,
                maxBytes,
                ffmpegPlugin: this.ffmpegPlugin,
                ffmpegPath: this.ffmpegPath,
                onWarn: options.onWarn,
              })
              if (converted) {
                await rm(localPath, { force: true }).catch(() => {})
                stagedFile = {
                  kind: 'audio',
                  localPath: converted.outputPath,
                  mime: converted.mime,
                  sizeBytes: converted.sizeBytes,
                  label: mediaRef.label,
                  source: mediaRef.source,
                  metadataSummary: converted.metadataSummary,
                }
              }
            }
          }

          if (
            shouldExpandAnimated &&
            (mediaRef.kind === 'image' || mediaRef.kind === 'sticker') &&
            ANIMATED_CANDIDATE_MIMES.has(mime)
          ) {
            const animatedInfo = inspectAnimatedImage(fetched.bytes)
            if (animatedInfo?.isAnimated) {
              const converted = await this.animatedImageProcessor({
                sourcePath: localPath,
                turnDir,
                baseName,
                info: animatedInfo,
                label: mediaRef.label,
                maxBytes,
                maxFrames: maxAnimatedFrames,
                longDurationThresholdMs: this.longAnimationThresholdMs,
                ffmpegPath: this.ffmpegPath,
                onWarn: options.onWarn,
              })
              if (converted) {
                await rm(localPath, { force: true }).catch(() => {})
                stagedFile = {
                  kind: mediaRef.kind,
                  localPath: converted.outputPath,
                  mime: converted.mime,
                  sizeBytes: converted.sizeBytes,
                  label: mediaRef.label,
                  source: mediaRef.source,
                  metadataSummary: converted.metadataSummary,
                }
              } else {
                const labelNote =
                  mediaRef.label && mediaRef.label !== '图片' && mediaRef.label !== '表情包'
                    ? `；${mediaRef.label}`
                    : ''
                stagedFile.metadataSummary = `原动图（共${animatedInfo.frameCount}帧，未拆帧转换，直接查看可能仅见首帧${labelNote}）`
              }
            }
          }

          stagedSlots[index] = stagedFile
        } catch (error) {
          if (mediaRef.kind === 'audio') {
            unplayableAudioSlots[index] = mediaRef
          }
          options.onWarn?.(
            `Failed staging media [${mediaRef.kind}] (${mediaRef.source ?? mediaRef.label ?? 'unknown'}): ${formatErrorMessage(error)}`,
          )
        }
      }
    }

    if (candidates.length > 0) {
      await Promise.all(
        Array.from({ length: Math.min(STAGE_FETCH_CONCURRENCY, candidates.length) }, () => worker()),
      )
    }

    for (const stagedFile of stagedSlots) {
      if (stagedFile) files.push(stagedFile)
    }
    const unplayableAudioRefs = unplayableAudioSlots.filter(
      (item): item is IncomingMediaRef => item !== undefined,
    )

    // Zero-copy hardlink trusted local cached files (e.g. cached Bilibili videos) into turnDir
    // so agy-cli only receives sandboxed access to this turn's selected files.
    for (let index = 0; index < trustedLocalFiles.length; index++) {
      const trusted = trustedLocalFiles[index]
      try {
        const rawExt = extname(trusted.localPath).toLowerCase()
        const ext = VALID_EXT_REGEX.test(rawExt) ? rawExt : MIME_TO_EXT[trusted.mime] ?? '.mp4'
        const filename = `cached_${trusted.kind}_${index + 1}${ext}`
        const localPath = join(turnDir, filename)
        try {
          await link(trusted.localPath, localPath)
        } catch {
          await copyFile(trusted.localPath, localPath)
        }
        files.push({
          ...trusted,
          localPath,
        })
      } catch (error) {
        options.onWarn?.(
          `Failed linking cached media [${trusted.kind}] (${trusted.source ?? trusted.label ?? 'unknown'}): ${formatErrorMessage(error)}`,
        )
      }
    }

    if (files.length === 0) {
      await rm(turnDir, { recursive: true, force: true }).catch(() => {})
      return {
        files: [],
        ...(unplayableAudioRefs.length > 0 ? { unplayableAudioRefs } : {}),
        cleanup: async () => {},
      }
    }

    return {
      dir: turnDir,
      files,
      ...(unplayableAudioRefs.length > 0 ? { unplayableAudioRefs } : {}),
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
    let hasSeenRedirect = false
    try {
      let currentUrl = url
      for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop++) {
        await assertSafeRemoteUrl(currentUrl)
        const response = await fetch(currentUrl, {
          headers: { 'user-agent': HTTP_USER_AGENT },
          redirect: 'manual',
          signal: AbortSignal.timeout(HTTP_DOWNLOAD_TIMEOUT_MS),
        })

        if (response.status >= 300 && response.status < 400) {
          hasSeenRedirect = true
          const location = response.headers.get('location')
          await response.body?.cancel().catch(() => {})
          if (!location || hop === MAX_HTTP_REDIRECTS) return undefined
          currentUrl = new URL(location, currentUrl).toString()
          continue
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          return undefined
        }

        const contentLengthHeader = response.headers.get('content-length')
        if (contentLengthHeader) {
          const declaredLength = Number(contentLengthHeader)
          if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            await response.body?.cancel().catch(() => {})
            return undefined
          }
        }

        const bytes = await readResponseBytesBounded(response, maxBytes)
        const mime = response.headers.get('content-type') ?? undefined
        if (bytes && bytes.byteLength > 0 && !isErrorTextPayload(bytes, mime, kind)) {
          return { bytes, mime }
        }
        return undefined
      }
    } catch (error) {
      // Never fall through to `this.http.file(url)` (which auto-follows redirects) after an SSRF block or redirect hop.
      if (error instanceof SsrfBlockedError || hasSeenRedirect) {
        return undefined
      }
    }

    if (this.http) {
      try {
        await assertSafeRemoteUrl(url)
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
        // Ignore fallback download errors
      }
    }

    return undefined
  }

  private async tryFetchFromLocation(
    location: string,
    maxBytes: number,
    kind: MediaKind,
    hintMime?: string,
    options: { canReadLocalPath?: boolean } = {},
  ): Promise<FetchedMediaBytes | undefined> {
    const cleanLocation = sanitizeMediaUrl(location)
    if (!cleanLocation) return undefined

    if (cleanLocation.startsWith('data:')) {
      return decodeDataUrl(cleanLocation, maxBytes)
    }

    if (cleanLocation.startsWith(BASE64_URI_PREFIX)) {
      return decodeBase64Payload(cleanLocation, maxBytes, hintMime)
    }

    if (HTTP_URL_REGEX.test(cleanLocation)) {
      return this.fetchHttpBytes(cleanLocation, maxBytes, kind)
    }

    if (!options.canReadLocalPath) {
      return undefined
    }

    if (cleanLocation.startsWith('file://')) {
      try {
        const localFilePath = fileURLToPath(cleanLocation)
        return await readLocalFileBytes(
          localFilePath,
          maxBytes,
          kind,
          hintMime,
          this.allowedLocalRoots,
        )
      } catch {
        return undefined
      }
    }

    // Trusted local filesystem path returned by `bot.internal.getImage` / `getFile`
    if (!cleanLocation.includes('://')) {
      return readLocalFileBytes(cleanLocation, maxBytes, kind, hintMime, this.allowedLocalRoots)
    }

    return undefined
  }

  private async resolveFromFileId(
    mediaRef: IncomingMediaRef,
    maxBytes: number,
    resolveFileId: (
      fileId: string,
      kind?: MediaKind,
    ) => Promise<ResolvedFileResult | undefined>,
  ): Promise<FetchedMediaBytes | undefined> {
    const resolved = await resolveFileId(mediaRef.fileId!, mediaRef.kind).catch(() => undefined)
    if (!resolved) return undefined

    if (resolved.base64) {
      const decoded = decodeBase64Payload(resolved.base64, maxBytes, mediaRef.mime)
      if (decoded) return { ...decoded, fromFileId: true }
    }

    const localCandidates = [resolved.path, resolved.file].filter(
      (location): location is string => typeof location === 'string' && location.trim().length > 0,
    )
    for (const candidateLocation of localCandidates) {
      const fetched = await this.tryFetchFromLocation(
        candidateLocation,
        maxBytes,
        mediaRef.kind,
        mediaRef.mime,
        { canReadLocalPath: true },
      )
      if (fetched) return { ...fetched, fromFileId: true }
    }

    if (typeof resolved.url === 'string' && resolved.url.trim().length > 0) {
      const fetched = await this.tryFetchFromLocation(
        resolved.url,
        maxBytes,
        mediaRef.kind,
        mediaRef.mime,
        { canReadLocalPath: false },
      )
      if (fetched) return { ...fetched, fromFileId: true }
    }
    return undefined
  }

  private async fetchBytes(
    mediaRef: IncomingMediaRef,
    maxBytes: number,
    resolveFileId?: (
      fileId: string,
      kind?: MediaKind,
    ) => Promise<ResolvedFileResult | undefined>,
  ): Promise<FetchedMediaBytes | undefined> {
    if (mediaRef.data) {
      const bytes = mediaRef.data instanceof Uint8Array ? mediaRef.data : new Uint8Array(mediaRef.data)
      return { bytes, mime: mediaRef.mime }
    }

    if (mediaRef.url) {
      const directResult = await this.tryFetchFromLocation(
        mediaRef.url,
        maxBytes,
        mediaRef.kind,
        mediaRef.mime,
        { canReadLocalPath: false },
      )
      if (directResult) return directResult
    }

    // Allow inline `base64://` or `data:` payloads passed in `fileId`, but never raw local paths.
    if (
      mediaRef.fileId &&
      (mediaRef.fileId.startsWith(BASE64_URI_PREFIX) || mediaRef.fileId.startsWith('data:'))
    ) {
      const directFileResult = await this.tryFetchFromLocation(
        mediaRef.fileId,
        maxBytes,
        mediaRef.kind,
        mediaRef.mime,
        { canReadLocalPath: false },
      )
      if (directFileResult) return directFileResult
    }

    // Fallback: resolve via `bot.internal.getImage` / `getFile` even when `mediaRef.url` existed
    // but expired — common for NTQQ merged-forward images whose URL lacks a fresh `rkey`.
    if (mediaRef.fileId && resolveFileId) {
      return this.resolveFromFileId(mediaRef, maxBytes, resolveFileId)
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
        if (!entryStats || nowMs - entryStats.mtimeMs <= maxAgeMs) continue
        await rm(entryPath, { recursive: true, force: true }).catch(() => {})
        removedCount++
      }
    } catch {
      // Cache directory does not exist yet
    }
    return removedCount
  }
}
