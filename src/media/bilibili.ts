import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkingMessage } from '../memory/types.js'
import { atomicWriteFile, readJsonFileSafely } from '../utils/fs.js'
import { assertSafeRemoteUrl } from './staging.js'

const BILIBILI_CACHE_SUBDIR = 'bilibili-cache'
const BILIBILI_TMP_SUBDIR = '.tmp'
const BILIBILI_INDEX_FILENAME = 'index.json'
const MS_PER_SECOND = 1_000
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * 60 * 60 * 1_000
const BYTES_PER_MEGABYTE = 1024 * 1024
const WBI_KEY_TTL_MS = 6 * 60 * 60 * 1_000
const API_TIMEOUT_MS = 15_000
const SHORT_LINK_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 120_000
const FFMPEG_TIMEOUT_MS = 90_000
const FFMPEG_PROBE_TIMEOUT_MS = 5_000
const MAX_SHORT_LINK_REDIRECTS = 5
const MAX_LINKS_PER_MESSAGE = 3
const MAX_CONCURRENT_DOWNLOADS = 2
const MAX_SIGHTINGS_PER_VIDEO = 80
const RECENT_CONTEXT_WINDOW_MS = 10 * MS_PER_MINUTE
const DEFAULT_FLUSH_DEBOUNCE_MS = 1_000
const BILIBILI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const BILIBILI_REFERER = 'https://www.bilibili.com/'

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
] as const

const QUALITY_TO_QN: Record<BilibiliMaxQuality, number> = {
  1080: 80,
  720: 64,
  480: 32,
  360: 16,
}

const QN_TO_LABEL: Record<number, string> = {
  80: '1080P',
  64: '720P',
  32: '480P',
  16: '360P',
}

const ALLOWED_SHORT_HOSTS = new Set(['b23.tv', 'bili2233.cn', 'b22.top'])
const SAFE_CACHE_FILE_RE = /^BV[0-9A-Za-z]{10}_p\d+\.mp4$/
const BVID_RE = /\b(BV[0-9A-Za-z]{10})\b/
const WBI_FILTER_CHARS_RE = /[!'()*]/g
const TRAILING_URL_PUNCT_RE = /[),.;!?'"\u3002\uff0c\uff1b\uff01\uff1f\u300b\u300d\u3011\u3015\])>]+$/
const VIDEO_REF_CUE_RE =
  /视频|b站|B站|bilibili|哔哩哔哩|小破站|up主|UP主|bv号|BV号|这个片|那个片|刚才那个|上面那个|前面那个|看下|看看|讲了啥|讲了什么|说了啥|说了什么|什么内容|总结|评价|画质|bgm|BGM|开头|结尾|弹幕|切片|第几秒|几分几秒|里面那个/i
const URL_SCAN_RE =
  /(?:https?:\/\/)?(?:(?:www|m)\.)?(?:bilibili\.com\/[^\s"'<>\]）)】]+|(?:b23\.tv|bili2233\.cn|b22\.top)\/[0-9A-Za-z/?=&_%#-]+)/gi
const MINIAPP_VIDEO_PATH_RE =
  /pages\/video\/video\?[^\s"'<>\]）)】]+/gi

/** Maximum video resolution cap supported by the Bilibili video cache. */
export type BilibiliMaxQuality = 1080 | 720 | 480 | 360

/** Configuration for Bilibili video link & mini-program parsing and local disk caching. */
export interface BilibiliConfig {
  enabled: boolean
  cacheTtlDays: number
  maxQuality: BilibiliMaxQuality
  maxVideoSizeMb: number
  maxVideoDurationMinutes: number
  maxCacheSizeMb: number
  maxVideosPerTurn: number
  parseWaitTimeoutMs: number
  sessdata: string
  ffmpegPath: string
}

/** Default Bilibili video cache configuration (up to 1080p, 3-day local retention). */
export const DEFAULT_BILIBILI_CONFIG: BilibiliConfig = {
  enabled: true,
  cacheTtlDays: 3,
  maxQuality: 1080,
  maxVideoSizeMb: 150,
  maxVideoDurationMinutes: 15,
  maxCacheSizeMb: 1024,
  maxVideosPerTurn: 2,
  parseWaitTimeoutMs: 15_000,
  sessdata: '',
  ffmpegPath: 'ffmpeg',
}

/** Lightweight card/link record extracted from Satori JSON/XML/share/anchor elements. */
export interface ExtractedCardLink {
  url: string
  title?: string
  source?: string
}

/** Candidate Bilibili video link parsed from chat text or QQ mini-program cards. */
export interface BilibiliLinkCandidate {
  kind: 'bvid' | 'aid' | 'short'
  bvid?: string
  aid?: number
  page: number
  rawUrl: string
  dedupeKey: string
  titleHint?: string
  source?: string
}

/** Per-scope sighting record used to isolate video recall strictly to each group/direct chat. */
export interface BilibiliScopeSighting {
  scopeId: string
  messageId?: string
  sharedBy?: string
  sharedAt: number
  rawUrl?: string
}

/** Persisted metadata entry for one locally cached Bilibili video file. */
export interface BilibiliCachedVideo {
  key: string
  bvid: string
  aid: number
  cid: number
  page: number
  pageTitle?: string
  title: string
  ownerName: string
  description?: string
  durationSec: number
  qualityQn: number
  qualityLabel: string
  fileName: string
  sizeBytes: number
  mime: 'video/mp4'
  canonicalUrl: string
  cachedAt: number
  expiresAt: number
  lastAccessedAt: number
  sightings: BilibiliScopeSighting[]
}

/** Video selected for a specific LLM turn along with how eagerly the model should inspect it. */
export interface BilibiliSelectedVideo {
  entry: BilibiliCachedVideo
  filePath: string
  inspectionMode: 'required' | 'on_demand'
  reason: 'direct' | 'quoted' | 'referenced' | 'recent_context'
}

/** Structured outcome returned when resolving and caching a Bilibili video link. */
export type BilibiliResolveResult =
  | { status: 'cached'; entry: BilibiliCachedVideo; filePath: string; cacheHit: boolean }
  | { status: 'ignored'; reason: string }
  | { status: 'skipped_too_long'; bvid: string; title: string; durationSec: number }
  | { status: 'skipped_too_large'; bvid: string; title: string; maxBytes: number }
  | { status: 'failed'; reason: string }

/** Bilibili DASH video/audio stream entry shape returned by `/x/player/wbi/playurl`. */
export interface BilibiliDashStream {
  id: number
  baseUrl?: string
  base_url?: string
  backupUrl?: string[]
  backup_url?: string[]
  bandwidth?: number
  width?: number
  height?: number
  codecid?: number
  mimeType?: string
  mime_type?: string
}

export interface BilibiliDashPayload {
  video?: BilibiliDashStream[]
  audio?: BilibiliDashStream[]
}

interface PersistedBilibiliIndex {
  version: 1
  entries: Record<string, BilibiliCachedVideo>
}

interface VideoMetadataInfo {
  bvid: string
  aid: number
  cid: number
  page: number
  pageTitle?: string
  title: string
  ownerName: string
  description?: string
  durationSec: number
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>
type MuxLike = (params: {
  ffmpegPath: string
  videoPath: string
  audioPath: string
  outputPath: string
}) => Promise<void>

export interface BilibiliVideoCacheOptions {
  dataDir: string | (() => Promise<string>)
  config?: Partial<BilibiliConfig>
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
  }
  /** Injectable fetch implementation for deterministic tests */
  fetchImpl?: FetchLike
  /** Injectable ffmpeg muxer for tests */
  muxImpl?: MuxLike
  /** Override ffmpeg availability check (for tests) */
  ffmpegAvailableOverride?: boolean
  /** Disable public-IP DNS SSRF assertion in offline mocked tests */
  skipSsrfCheckForTests?: boolean
  flushDebounceMs?: number
}

function normalizeHttpUrl(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(TRAILING_URL_PUNCT_RE, '')
  if (!cleaned) return ''
  if (/^https?:\/\//i.test(cleaned)) return cleaned
  return `https://${cleaned}`
}

function parsePageNumber(rawPage: string | null): number {
  if (!rawPage) return 1
  const numeric = Number.parseInt(rawPage, 10)
  return Number.isInteger(numeric) && numeric >= 1 && numeric <= 500 ? numeric : 1
}

function isAllowedBilibiliHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === 'bilibili.com' || lower.endsWith('.bilibili.com') || ALLOWED_SHORT_HOSTS.has(lower)
}

/**
 * Parses a single URL or mini-program path into a normalized `BilibiliLinkCandidate`.
 */
export function parseBilibiliUrl(
  rawInput: string,
  meta: { titleHint?: string; source?: string } = {},
): BilibiliLinkCandidate | undefined {
  const trimmed = rawInput.trim().replace(/\\\//g, '/').replace(/&amp;/g, '&')
  if (!trimmed) return undefined

  // Handle QQ mini-program internal paths like `pages/video/video?bvid=BV1xx411c7mD&p=2`
  if (/^pages\/video\/video\?/i.test(trimmed)) {
    const query = trimmed.slice(trimmed.indexOf('?') + 1)
    const params = new URLSearchParams(query)
    const bvid = params.get('bvid')?.trim()
    const aidRaw = params.get('avid') ?? params.get('aid')
    const page = parsePageNumber(params.get('p') ?? params.get('page'))
    if (bvid && /^BV[0-9A-Za-z]{10}$/.test(bvid)) {
      return {
        kind: 'bvid',
        bvid,
        page,
        rawUrl: `https://www.bilibili.com/video/${bvid}${page > 1 ? `?p=${page}` : ''}`,
        dedupeKey: `${bvid}:p${page}`,
        titleHint: meta.titleHint,
        source: meta.source,
      }
    }
    if (aidRaw && /^\d+$/.test(aidRaw)) {
      const aid = Number.parseInt(aidRaw, 10)
      if (Number.isSafeInteger(aid) && aid > 0) {
        return {
          kind: 'aid',
          aid,
          page,
          rawUrl: `https://www.bilibili.com/video/av${aid}${page > 1 ? `?p=${page}` : ''}`,
          dedupeKey: `av${aid}:p${page}`,
          titleHint: meta.titleHint,
          source: meta.source,
        }
      }
    }
    return undefined
  }

  const normalizedUrl = normalizeHttpUrl(trimmed)
  if (!normalizedUrl) return undefined

  let parsed: URL
  try {
    parsed = new URL(normalizedUrl)
  } catch {
    return undefined
  }

  const host = parsed.hostname.toLowerCase()
  if (!isAllowedBilibiliHost(host)) return undefined

  const page = parsePageNumber(parsed.searchParams.get('p'))

  // Query param `bvid=` on bilibili.com festival / list / watchlater pages
  const queryBvid = parsed.searchParams.get('bvid')?.trim()
  if (queryBvid && /^BV[0-9A-Za-z]{10}$/.test(queryBvid)) {
    return {
      kind: 'bvid',
      bvid: queryBvid,
      page,
      rawUrl: parsed.toString(),
      dedupeKey: `${queryBvid}:p${page}`,
      titleHint: meta.titleHint,
      source: meta.source,
    }
  }

  const pathname = parsed.pathname
  const bvPathMatch = pathname.match(/\/(?:s\/)?video\/(BV[0-9A-Za-z]{10})(?:\/|$)/)
  if (bvPathMatch) {
    const bvid = bvPathMatch[1]
    return {
      kind: 'bvid',
      bvid,
      page,
      rawUrl: parsed.toString(),
      dedupeKey: `${bvid}:p${page}`,
      titleHint: meta.titleHint,
      source: meta.source,
    }
  }

  const avPathMatch = pathname.match(/\/(?:s\/)?video\/av(\d+)(?:\/|$)/i)
  if (avPathMatch) {
    const aid = Number.parseInt(avPathMatch[1], 10)
    if (Number.isSafeInteger(aid) && aid > 0) {
      return {
        kind: 'aid',
        aid,
        page,
        rawUrl: parsed.toString(),
        dedupeKey: `av${aid}:p${page}`,
        titleHint: meta.titleHint,
        source: meta.source,
      }
    }
  }

  if (ALLOWED_SHORT_HOSTS.has(host)) {
    const shortBvMatch = pathname.match(/^\/(BV[0-9A-Za-z]{10})(?:\/|$)/)
    if (shortBvMatch) {
      const bvid = shortBvMatch[1]
      return {
        kind: 'bvid',
        bvid,
        page,
        rawUrl: parsed.toString(),
        dedupeKey: `${bvid}:p${page}`,
        titleHint: meta.titleHint,
        source: meta.source,
      }
    }
    const shortAvMatch = pathname.match(/^\/av(\d+)(?:\/|$)/i)
    if (shortAvMatch) {
      const aid = Number.parseInt(shortAvMatch[1], 10)
      if (Number.isSafeInteger(aid) && aid > 0) {
        return {
          kind: 'aid',
          aid,
          page,
          rawUrl: parsed.toString(),
          dedupeKey: `av${aid}:p${page}`,
          titleHint: meta.titleHint,
          source: meta.source,
        }
      }
    }
    const shortCodeMatch = pathname.match(/^\/([0-9A-Za-z]{4,24})(?:\/|$)/)
    if (shortCodeMatch) {
      const canonicalShort = `https://${host}/${shortCodeMatch[1]}`
      return {
        kind: 'short',
        page,
        rawUrl: canonicalShort,
        dedupeKey: `short:${host}/${shortCodeMatch[1]}`,
        titleHint: meta.titleHint,
        source: meta.source,
      }
    }
  }

  return undefined
}

/**
 * Extracts deduplicated Bilibili video links from message text, quotes, merged forwards,
 * and QQ mini-program/share card links.
 */
export function extractBilibiliLinks(sources: {
  text?: string
  quoteText?: string
  forwardTranscript?: string
  cardLinks?: ExtractedCardLink[]
  maxLinks?: number
}): BilibiliLinkCandidate[] {
  const limit = Math.max(1, sources.maxLinks ?? MAX_LINKS_PER_MESSAGE)
  const seen = new Set<string>()
  const results: BilibiliLinkCandidate[] = []

  const pushCandidate = (candidate: BilibiliLinkCandidate | undefined) => {
    if (!candidate || results.length >= limit) return
    if (seen.has(candidate.dedupeKey)) return
    seen.add(candidate.dedupeKey)
    results.push(candidate)
  }

  if (sources.cardLinks?.length) {
    for (const cardLink of sources.cardLinks) {
      pushCandidate(
        parseBilibiliUrl(cardLink.url, {
          titleHint: cardLink.title,
          source: cardLink.source,
        }),
      )
    }
  }

  const textBlocks = [
    { text: sources.text, source: undefined },
    { text: sources.quoteText, source: '引用消息' },
    { text: sources.forwardTranscript, source: '合并转发' },
  ]

  for (const block of textBlocks) {
    if (!block.text || results.length >= limit) continue
    for (const match of block.text.matchAll(URL_SCAN_RE)) {
      pushCandidate(parseBilibiliUrl(match[0], { source: block.source }))
      if (results.length >= limit) break
    }
    for (const match of block.text.matchAll(MINIAPP_VIDEO_PATH_RE)) {
      pushCandidate(parseBilibiliUrl(match[0], { source: block.source }))
      if (results.length >= limit) break
    }
  }

  return results
}

/** Computes Bilibili's 32-character WBI mixin key from `imgKey` and `subKey`. */
export function computeWbiMixinKey(imgKey: string, subKey: string): string {
  const raw = `${imgKey}${subKey}`
  let mixed = ''
  for (const idx of WBI_MIXIN_KEY_ENC_TAB) {
    if (idx < raw.length) mixed += raw[idx]
  }
  return mixed.slice(0, 32)
}

/** Signs Bilibili WBI query parameters with `wts` and MD5 `w_rid`. */
export function signWbiParams(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
  wtsSec = Math.floor(Date.now() / MS_PER_SECOND),
): URLSearchParams {
  const mixinKey = computeWbiMixinKey(imgKey, subKey)
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    merged[key] = String(value).replace(WBI_FILTER_CHARS_RE, '')
  }
  merged.wts = String(wtsSec)

  const sortedKeys = Object.keys(merged).sort()
  const encodedPairs = sortedKeys.map(
    (key) => `${encodeURIComponent(key)}=${encodeURIComponent(merged[key])}`,
  )
  const query = encodedPairs.join('&')
  const wRid = createHash('md5').update(`${query}${mixinKey}`).digest('hex')

  const searchParams = new URLSearchParams()
  for (const key of sortedKeys) {
    searchParams.set(key, merged[key])
  }
  searchParams.set('w_rid', wRid)
  return searchParams
}

function getStreamUrls(stream: BilibiliDashStream): string[] {
  const candidates: string[] = []
  const primary = stream.baseUrl ?? stream.base_url
  if (typeof primary === 'string' && primary.trim()) candidates.push(primary.trim())
  const backups = stream.backupUrl ?? stream.backup_url
  if (Array.isArray(backups)) {
    for (const url of backups) {
      if (typeof url === 'string' && url.trim() && !candidates.includes(url.trim())) {
        candidates.push(url.trim())
      }
    }
  }
  return candidates
}

function codecRank(codecid?: number): number {
  if (codecid === 7) return 3 // AVC / H.264 — best cross-platform & Gemini decode compatibility
  if (codecid === 12) return 2 // HEVC / H.265
  if (codecid === 13) return 1 // AV1
  return 0
}

/**
 * Picks the highest-quality DASH video stream up to `maxQuality` (capped at 1080p / `qn=80`)
 * plus a matching audio stream, preferring H.264 and stepping down resolution when estimated size
 * would exceed `maxBytes`.
 */
export function selectDashStreams(
  dash: BilibiliDashPayload,
  maxQuality: BilibiliMaxQuality,
  maxBytes: number,
  durationSec: number,
): { video: BilibiliDashStream; audio: BilibiliDashStream } | undefined {
  const maxQn = QUALITY_TO_QN[maxQuality] ?? 80
  const videoCandidates = (dash.video ?? []).filter(
    (stream) =>
      getStreamUrls(stream).length > 0 &&
      stream.id <= maxQn &&
      (stream.height === undefined || stream.height <= maxQuality),
  )
  const audioCandidates = (dash.audio ?? []).filter((stream) => getStreamUrls(stream).length > 0)

  if (videoCandidates.length === 0 || audioCandidates.length === 0) return undefined

  const sortedAudios = [...audioCandidates].sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))

  const sortedVideos = [...videoCandidates].sort((a, b) => {
    if (b.id !== a.id) return b.id - a.id
    const codecDiff = codecRank(b.codecid) - codecRank(a.codecid)
    if (codecDiff !== 0) return codecDiff
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  if (durationSec <= 0 || maxBytes <= 0) {
    return { video: sortedVideos[0], audio: sortedAudios[0] }
  }

  for (const video of sortedVideos) {
    const videoBps = video.bandwidth ?? 0
    for (const audio of sortedAudios) {
      const audioBps = audio.bandwidth ?? 0
      if (videoBps === 0 && audioBps === 0) return { video, audio }
      const estimatedBytes = ((videoBps + audioBps) / 8) * durationSec * 1.05
      if (estimatedBytes <= maxBytes) {
        return { video, audio }
      }
    }
  }

  // When every stream combination exceeds the size budget, fall back to the lowest-bitrate pair.
  return {
    video: sortedVideos[sortedVideos.length - 1],
    audio: sortedAudios[sortedAudios.length - 1],
  }
}

function formatDurationClock(durationSec: number): string {
  const totalSec = Math.max(0, Math.round(durationSec))
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

/** Formats a compact human-readable metadata summary for a cached Bilibili video. */
export function formatBilibiliVideoSummary(entry: BilibiliCachedVideo): string {
  const parts: string[] = [entry.bvid]
  if (entry.page > 1) parts.push(`P${entry.page}`)
  if (entry.title) parts.push(`《${entry.title}》`)
  if (entry.ownerName) parts.push(`UP主:${entry.ownerName}`)
  if (entry.durationSec > 0) parts.push(formatDurationClock(entry.durationSec))
  parts.push(entry.qualityLabel)
  return parts.join(' · ')
}

function extractMatchTokens(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  if (!cleaned) return []
  const tokens: string[] = []
  for (const piece of cleaned.split(/\s+/)) {
    if (piece.length >= 2) tokens.push(piece)
  }
  return [...new Set(tokens)]
}

function computeKeywordMatchScore(queryText: string, entry: BilibiliCachedVideo): number {
  const lowerQuery = queryText.toLowerCase()
  if (lowerQuery.includes(entry.bvid.toLowerCase())) return 100
  if (entry.aid > 0 && lowerQuery.includes(`av${entry.aid}`)) return 95

  let score = 0
  if (entry.ownerName && entry.ownerName.length >= 2 && lowerQuery.includes(entry.ownerName.toLowerCase())) {
    score += 35
  }

  const titleTokens = extractMatchTokens(entry.title)
  for (const token of titleTokens) {
    if (token.length >= 2 && lowerQuery.includes(token)) {
      score += Math.min(25, token.length * 4)
    }
  }

  // Also check 2-4 char CJK bigrams/chunks from the title when title has no spaces
  const cjkTitle = entry.title.replace(/[^\u4e00-\u9fff]/g, '')
  if (cjkTitle.length >= 4 && score < 20) {
    let matchedChunks = 0
    for (let i = 0; i <= cjkTitle.length - 3; i += 2) {
      const chunk = cjkTitle.slice(i, i + 3)
      if (queryText.includes(chunk)) {
        matchedChunks++
      }
    }
    if (matchedChunks > 0) {
      score += Math.min(40, matchedChunks * 18)
    }
  }

  return score
}

async function hasMp4MagicHeader(filePath: string): Promise<boolean> {
  try {
    const handle = await open(filePath, 'r')
    try {
      const buffer = Buffer.alloc(16)
      const { bytesRead } = await handle.read(buffer, 0, 16, 0)
      if (bytesRead < 8) return false
      return buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

async function defaultMuxDashWithFfmpeg(params: {
  ffmpegPath: string
  videoPath: string
  audioPath: string
  outputPath: string
}): Promise<void> {
  const args = [
    '-y',
    '-loglevel',
    'error',
    '-i',
    params.videoPath,
    '-i',
    params.audioPath,
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    params.outputPath,
  ]

  await new Promise<void>((resolve, reject) => {
    const child = spawn(params.ffmpegPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })

    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8')
    })

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      reject(new Error(`ffmpeg mux timed out after ${FFMPEG_TIMEOUT_MS}ms`))
    }, FFMPEG_TIMEOUT_MS)
    timer.unref?.()

    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })

    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`))
    })
  })
}

async function probeFfmpegAvailable(ffmpegPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(ffmpegPath, ['-version'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        resolve(false)
      }, FFMPEG_PROBE_TIMEOUT_MS)
      timer.unref?.()
      child.once('error', () => {
        clearTimeout(timer)
        resolve(false)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        resolve(code === 0)
      })
    } catch {
      resolve(false)
    }
  })
}

/**
 * Resolves Bilibili video URLs and QQ mini-program links, downloads up-to-1080p MP4 videos
 * into a persistent TTL-managed local cache (`<dataDir>/bilibili-cache/`), and selects relevant
 * cached videos on demand for `agy-cli` multimodal inspection.
 */
export class BilibiliVideoCache {
  private readonly cacheDirResolver: () => Promise<string>
  private config: BilibiliConfig
  private readonly logger?: BilibiliVideoCacheOptions['logger']
  private readonly fetchImpl: FetchLike
  private readonly muxImpl: MuxLike
  private readonly skipSsrfCheckForTests: boolean
  private readonly ffmpegAvailableOverride?: boolean
  private readonly debounceMs: number

  private readonly entries = new Map<string, BilibiliCachedVideo>()
  private readonly inflightByKey = new Map<string, Promise<BilibiliResolveResult>>()
  private readonly inflightByCacheKey = new Map<string, Promise<BilibiliResolveResult>>()
  private readonly activeDownloadFilenames = new Set<string>()
  private readonly inflightByScope = new Map<string, Set<Promise<unknown>>>()
  private activeDownloadSlots = 0
  private readonly downloadWaitQueue: Array<() => void> = []
  private wbiKeysCache?: { imgKey: string; subKey: string; fetchedAt: number }
  private ffmpegAvailableCache?: { path: string; ok: boolean }
  private isLoaded = false
  private isReadOnly = false
  private loadPromise?: Promise<void>
  private isDirty = false
  private flushTimer?: ReturnType<typeof setTimeout>
  private writeChain: Promise<void> = Promise.resolve()

  private async acquireDownloadSlot(): Promise<() => void> {
    if (this.activeDownloadSlots < MAX_CONCURRENT_DOWNLOADS) {
      this.activeDownloadSlots++
      return this.releaseDownloadSlot
    }
    await new Promise<void>((resolveSlot) => {
      this.downloadWaitQueue.push(resolveSlot)
    })
    this.activeDownloadSlots++
    return this.releaseDownloadSlot
  }

  private readonly releaseDownloadSlot = (): void => {
    this.activeDownloadSlots = Math.max(0, this.activeDownloadSlots - 1)
    const next = this.downloadWaitQueue.shift()
    if (next) next()
  }

  constructor(options: BilibiliVideoCacheOptions) {
    this.config = { ...DEFAULT_BILIBILI_CONFIG, ...(options.config ?? {}) }
    this.logger = options.logger
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.muxImpl = options.muxImpl ?? defaultMuxDashWithFfmpeg
    this.skipSsrfCheckForTests = Boolean(options.skipSsrfCheckForTests)
    this.ffmpegAvailableOverride = options.ffmpegAvailableOverride
    this.debounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
    const baseDir = options.dataDir
    this.cacheDirResolver =
      typeof baseDir === 'function'
        ? async () => join(await baseDir(), BILIBILI_CACHE_SUBDIR)
        : async () => join(baseDir, BILIBILI_CACHE_SUBDIR)
  }

  /** Updates live Bilibili configuration without losing cached index state. */
  updateConfig(next: Partial<BilibiliConfig>): void {
    const previousFfmpegPath = this.config.ffmpegPath
    this.config = { ...this.config, ...next }
    if (this.config.ffmpegPath !== previousFfmpegPath) {
      this.ffmpegAvailableCache = undefined
    }
  }

  /** Returns the current effective Bilibili cache configuration. */
  getConfig(): BilibiliConfig {
    return { ...this.config }
  }

  private getTtlMs(): number {
    const days = Number.isFinite(this.config.cacheTtlDays) ? Math.max(0.01, this.config.cacheTtlDays) : 3
    return Math.round(days * MS_PER_DAY)
  }

  private isEntryExpired(entry: BilibiliCachedVideo, nowMs: number): boolean {
    const ttlMs = this.getTtlMs()
    return nowMs > entry.expiresAt || nowMs - entry.cachedAt > ttlMs
  }

  private async ensureLoaded(): Promise<void> {
    if (this.isLoaded) return
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk()
        .then(() => {
          this.isLoaded = true
        })
        .catch((err) => {
          this.loadPromise = undefined
          throw err
        })
    }
    await this.loadPromise
  }

  /** Loads persisted Bilibili cache metadata from `<dataDir>/bilibili-cache/index.json`. */
  async load(): Promise<void> {
    await this.ensureLoaded()
  }

  private async loadFromDisk(): Promise<void> {
    const cacheDir = await this.cacheDirResolver()
    const indexPath = join(cacheDir, BILIBILI_INDEX_FILENAME)
    const readResult = await readJsonFileSafely<PersistedBilibiliIndex>(indexPath, 'BilibiliVideoCache')
    if (readResult.status === 'missing') {
      this.isReadOnly = false
      return
    }
    if (readResult.status !== 'ok') {
      this.isReadOnly = true
      this.logger?.warn?.(`Failed to load Bilibili video cache index (${readResult.status}); switched to read-only protection`)
      return
    }
    const parsed = readResult.data
    if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      for (const [key, item] of Object.entries(parsed.entries)) {
        if (!item || typeof item !== 'object') continue
        if (typeof item.fileName !== 'string' || !SAFE_CACHE_FILE_RE.test(item.fileName)) continue
        this.entries.set(key, item)
      }
      this.isReadOnly = false
    } else {
      this.isReadOnly = true
    }
  }

  private markDirty(): void {
    if (this.isReadOnly) return
    this.isDirty = true
    if (this.debounceMs <= 0) {
      void this.flush().catch(() => {})
      return
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        void this.flush().catch(() => {})
      }, this.debounceMs)
      this.flushTimer.unref?.()
    }
  }

  /** Atomically flushes the Bilibili cache metadata index to disk. */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    if (!this.isDirty || this.isReadOnly) {
      await this.writeChain.catch(() => {})
      return
    }
    this.isDirty = false
    const payload: PersistedBilibiliIndex = {
      version: 1,
      entries: Object.fromEntries(this.entries.entries()),
    }
    const serialized = JSON.stringify(payload)
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        const cacheDir = await this.cacheDirResolver()
        const indexPath = join(cacheDir, BILIBILI_INDEX_FILENAME)
        try {
          await atomicWriteFile(indexPath, serialized)
        } catch (error) {
          this.isDirty = true
          throw error
        }
      })
    await this.writeChain
  }

  /** Resolves the absolute local disk path of a cached video entry. */
  async getVideoFilePath(entry: BilibiliCachedVideo): Promise<string> {
    if (!SAFE_CACHE_FILE_RE.test(entry.fileName)) {
      throw new Error(`Unsafe cached video filename: ${entry.fileName}`)
    }
    const cacheDir = await this.cacheDirResolver()
    return join(cacheDir, entry.fileName)
  }

  /**
   * Starts resolving and caching detected Bilibili links in the background for `scopeId`,
   * tracking in-flight promises so imminent turns can await them up to `parseWaitTimeoutMs`.
   */
  enqueueBackgroundResolve(
    candidates: BilibiliLinkCandidate[],
    context: { scopeId: string; messageId?: string; sharedBy?: string; nowMs?: number },
  ): void {
    if (!this.config.enabled || candidates.length === 0) return

    let scopeSet = this.inflightByScope.get(context.scopeId)
    if (!scopeSet) {
      scopeSet = new Set()
      this.inflightByScope.set(context.scopeId, scopeSet)
    }

    for (const candidate of candidates.slice(0, MAX_LINKS_PER_MESSAGE)) {
      const task = this.resolveAndCache(candidate, context)
        .then((result) => {
          if (result.status === 'cached') {
            this.logger?.info?.(
              `Bilibili video ${result.cacheHit ? 'hit cache' : 'cached'} [${result.entry.key}] (${result.entry.qualityLabel}, ${(result.entry.sizeBytes / BYTES_PER_MEGABYTE).toFixed(1)}MB) -> ${result.entry.title}`,
            )
          } else if (result.status === 'skipped_too_long') {
            this.logger?.info?.(
              `Skipped Bilibili video [${result.bvid}] (${result.title}): duration ${result.durationSec}s exceeds limit`,
            )
          } else if (result.status === 'skipped_too_large') {
            this.logger?.info?.(
              `Skipped Bilibili video [${result.bvid}] (${result.title}): exceeds max size limit`,
            )
          } else if (result.status === 'failed') {
            this.logger?.warn?.(`Failed resolving Bilibili link (${candidate.rawUrl}): ${result.reason}`)
          }
        })
        .catch((err) => {
          this.logger?.warn?.(`Bilibili background resolve error (${candidate.rawUrl}):`, err)
        })
        .finally(() => {
          scopeSet?.delete(task)
          if (scopeSet && scopeSet.size === 0) {
            this.inflightByScope.delete(context.scopeId)
          }
        })
      scopeSet.add(task)
    }
  }

  /** Returns true if `scopeId` currently has any in-flight Bilibili resolution/download task. */
  hasScopeInflight(scopeId: string): boolean {
    const scopeSet = this.inflightByScope.get(scopeId)
    return Boolean(scopeSet && scopeSet.size > 0)
  }

  /**
   * Waits up to `timeoutMs` for any in-flight Bilibili downloads triggered by `scopeId` to finish.
   */
  async waitForScopeInflight(
    scopeId: string,
    timeoutMs = this.config.parseWaitTimeoutMs,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return
    const scopeSet = this.inflightByScope.get(scopeId)
    if (!scopeSet || scopeSet.size === 0) return
    const pending = [...scopeSet]
    const waitMs = Math.max(0, timeoutMs)
    if (waitMs === 0) return

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs)
          timer.unref?.()
          if (signal) {
            onAbort = () => resolve()
            signal.addEventListener('abort', onAbort, { once: true })
          }
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Resolves a single Bilibili video link (including `b23.tv` short links), downloads up to
   * `maxQuality` (default 1080p) as MP4 into local cache, and records the scope sighting.
   */
  async resolveAndCache(
    candidate: BilibiliLinkCandidate,
    context: { scopeId: string; messageId?: string; sharedBy?: string; nowMs?: number },
  ): Promise<BilibiliResolveResult> {
    await this.ensureLoaded()
    const nowMs = context.nowMs ?? Date.now()

    const inflightKey = candidate.dedupeKey
    const existingTask = this.inflightByKey.get(inflightKey)
    if (existingTask) {
      const result = await existingTask
      if (result.status === 'cached') {
        this.recordSighting(result.entry, context, candidate.rawUrl, nowMs)
      }
      return result
    }

    const task = this.doResolveAndCache(candidate, context, nowMs).finally(() => {
      if (this.inflightByKey.get(inflightKey) === task) {
        this.inflightByKey.delete(inflightKey)
      }
    })
    this.inflightByKey.set(inflightKey, task)
    return task
  }

  private async doResolveAndCache(
    candidate: BilibiliLinkCandidate,
    context: { scopeId: string; messageId?: string; sharedBy?: string; nowMs?: number },
    nowMs: number,
  ): Promise<BilibiliResolveResult> {
    try {
      let resolvedCandidate = candidate
      if (candidate.kind === 'short') {
        const expanded = await this.expandShortUrl(candidate.rawUrl, candidate)
        if (!expanded) {
          return { status: 'ignored', reason: 'not_a_video_url' }
        }
        resolvedCandidate = expanded
      }

      // Fast cache check when bvid is already known
      if (resolvedCandidate.bvid) {
        const fastKey = `${resolvedCandidate.bvid}_p${resolvedCandidate.page}`
        const hit = await this.tryGetValidCacheHit(fastKey, nowMs)
        if (hit) {
          this.recordSighting(hit.entry, context, candidate.rawUrl, nowMs)
          return { status: 'cached', entry: hit.entry, filePath: hit.filePath, cacheHit: true }
        }
      }

      const metadata = await this.fetchVideoMetadata(resolvedCandidate)
      if (!metadata) {
        return { status: 'failed', reason: 'metadata_unavailable' }
      }

      const cacheKey = `${metadata.bvid}_p${metadata.page}`
      const hitAfterMeta = await this.tryGetValidCacheHit(cacheKey, nowMs)
      if (hitAfterMeta) {
        this.recordSighting(hitAfterMeta.entry, context, candidate.rawUrl, nowMs)
        return {
          status: 'cached',
          entry: hitAfterMeta.entry,
          filePath: hitAfterMeta.filePath,
          cacheHit: true,
        }
      }

      // Second-stage dedupe by canonical `${bvid}_p${page}` so concurrent short-link & BV-link shares
      // never download and mux the same video twice or race on the same output `.mp4` path.
      const existingCacheTask = this.inflightByCacheKey.get(cacheKey)
      if (existingCacheTask) {
        const sharedResult = await existingCacheTask
        if (sharedResult.status === 'cached') {
          this.recordSighting(sharedResult.entry, context, candidate.rawUrl, nowMs)
        }
        return sharedResult
      }

      const cacheDownloadTask = this.downloadAndCommitByCacheKey({
        cacheKey,
        metadata,
        candidate,
        context,
        nowMs,
      }).finally(() => {
        if (this.inflightByCacheKey.get(cacheKey) === cacheDownloadTask) {
          this.inflightByCacheKey.delete(cacheKey)
        }
      })
      this.inflightByCacheKey.set(cacheKey, cacheDownloadTask)
      return await cacheDownloadTask
    } catch (error) {
      return {
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async downloadAndCommitByCacheKey(params: {
    cacheKey: string
    metadata: VideoMetadataInfo
    candidate: BilibiliLinkCandidate
    context: { scopeId: string; messageId?: string; sharedBy?: string; nowMs?: number }
    nowMs: number
  }): Promise<BilibiliResolveResult> {
    const { cacheKey, metadata, candidate, context, nowMs } = params
    const maxDurationSec =
      this.config.maxVideoDurationMinutes > 0 ? this.config.maxVideoDurationMinutes * 60 : 0
    if (maxDurationSec > 0 && metadata.durationSec > maxDurationSec) {
      return {
        status: 'skipped_too_long',
        bvid: metadata.bvid,
        title: metadata.title,
        durationSec: metadata.durationSec,
      }
    }

    const releaseSlot = await this.acquireDownloadSlot()
    const targetFileName = `${cacheKey}.mp4`
    this.activeDownloadFilenames.add(targetFileName)
    try {
      const hitBeforeDownload = await this.tryGetValidCacheHit(cacheKey, nowMs)
      if (hitBeforeDownload) {
        this.recordSighting(hitBeforeDownload.entry, context, candidate.rawUrl, nowMs)
        return {
          status: 'cached',
          entry: hitBeforeDownload.entry,
          filePath: hitBeforeDownload.filePath,
          cacheHit: true,
        }
      }

      const maxBytes = Math.max(1, this.config.maxVideoSizeMb) * BYTES_PER_MEGABYTE
      const cacheDir = await this.cacheDirResolver()
      const tmpDir = join(cacheDir, BILIBILI_TMP_SUBDIR)
      await mkdir(tmpDir, { recursive: true })

      const downloaded = await this.downloadVideoToCache({
        metadata,
        cacheDir,
        tmpDir,
        maxBytes,
      })
      if (!downloaded.ok) {
        if (downloaded.reason === 'too_large') {
          return {
            status: 'skipped_too_large',
            bvid: metadata.bvid,
            title: metadata.title,
            maxBytes,
          }
        }
        return { status: 'failed', reason: downloaded.reason }
      }

      const ttlMs = this.getTtlMs()
      const entry: BilibiliCachedVideo = {
        key: cacheKey,
        bvid: metadata.bvid,
        aid: metadata.aid,
        cid: metadata.cid,
        page: metadata.page,
        ...(metadata.pageTitle ? { pageTitle: metadata.pageTitle } : {}),
        title: metadata.title,
        ownerName: metadata.ownerName,
        ...(metadata.description ? { description: metadata.description } : {}),
        durationSec: metadata.durationSec,
        qualityQn: downloaded.qualityQn,
        qualityLabel: QN_TO_LABEL[downloaded.qualityQn] ?? `${downloaded.qualityQn}`,
        fileName: downloaded.fileName,
        sizeBytes: downloaded.sizeBytes,
        mime: 'video/mp4',
        canonicalUrl: `https://www.bilibili.com/video/${metadata.bvid}${metadata.page > 1 ? `?p=${metadata.page}` : ''}`,
        cachedAt: nowMs,
        expiresAt: nowMs + ttlMs,
        lastAccessedAt: nowMs,
        sightings: [
          {
            scopeId: context.scopeId,
            messageId: context.messageId,
            sharedBy: context.sharedBy,
            sharedAt: nowMs,
            rawUrl: candidate.rawUrl,
          },
        ],
      }

      this.entries.set(cacheKey, entry)
      this.markDirty()
      await this.enforceCacheSizeBudget(nowMs, cacheKey)
      await this.flush()

      return {
        status: 'cached',
        entry,
        filePath: downloaded.filePath,
        cacheHit: false,
      }
    } finally {
      this.activeDownloadFilenames.delete(targetFileName)
      releaseSlot()
    }
  }

  private async tryGetValidCacheHit(
    cacheKey: string,
    nowMs: number,
  ): Promise<{ entry: BilibiliCachedVideo; filePath: string } | undefined> {
    const entry = this.entries.get(cacheKey)
    if (!entry) return undefined
    if (this.isEntryExpired(entry, nowMs)) {
      await this.removeEntry(cacheKey)
      return undefined
    }
    try {
      const filePath = await this.getVideoFilePath(entry)
      const fileStats = await stat(filePath)
      if (!fileStats.isFile() || fileStats.size <= 0) {
        await this.removeEntry(cacheKey)
        return undefined
      }
      return { entry, filePath }
    } catch {
      await this.removeEntry(cacheKey)
      return undefined
    }
  }

  private recordSighting(
    entry: BilibiliCachedVideo,
    context: { scopeId: string; messageId?: string; sharedBy?: string },
    rawUrl: string,
    nowMs: number,
  ): void {
    entry.lastAccessedAt = nowMs
    entry.expiresAt = Math.max(entry.expiresAt, nowMs + this.getTtlMs())

    const alreadyRecorded =
      context.messageId !== undefined &&
      entry.sightings.some(
        (item) => item.scopeId === context.scopeId && item.messageId === context.messageId,
      )
    if (!alreadyRecorded) {
      entry.sightings.push({
        scopeId: context.scopeId,
        messageId: context.messageId,
        sharedBy: context.sharedBy,
        sharedAt: nowMs,
        rawUrl,
      })
      if (entry.sightings.length > MAX_SIGHTINGS_PER_VIDEO) {
        entry.sightings = entry.sightings.slice(-MAX_SIGHTINGS_PER_VIDEO)
      }
    }
    this.markDirty()
  }

  private buildBilibiliCdnHeaders(referer = BILIBILI_REFERER): Record<string, string> {
    return {
      'user-agent': BILIBILI_USER_AGENT,
      referer,
      origin: 'https://www.bilibili.com',
    }
  }

  private buildBilibiliApiHeaders(targetUrl: string, referer = BILIBILI_REFERER): Record<string, string> {
    const headers = this.buildBilibiliCdnHeaders(referer)
    const rawSessdata = this.config.sessdata.replace(/[\r\n\0]/g, '').trim()
    if (!rawSessdata) return headers
    try {
      const parsed = new URL(targetUrl)
      const host = parsed.hostname.toLowerCase()
      // Only attach SESSDATA cookie to official HTTPS Bilibili API / web origins — never to CDN/MCDN/P2P nodes.
      if (parsed.protocol === 'https:' && (host === 'api.bilibili.com' || host === 'www.bilibili.com')) {
        headers.cookie = rawSessdata.includes('SESSDATA=') ? rawSessdata : `SESSDATA=${rawSessdata}`
      }
    } catch {
      // Ignore malformed URLs; do not attach credentials.
    }
    return headers
  }

  private async assertSafeUrl(url: string): Promise<void> {
    if (this.skipSsrfCheckForTests) return
    await assertSafeRemoteUrl(url)
  }

  private async expandShortUrl(
    shortUrl: string,
    original: BilibiliLinkCandidate,
  ): Promise<BilibiliLinkCandidate | undefined> {
    let currentUrl = shortUrl
    for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop++) {
      const parsedCurrent = new URL(currentUrl)
      if (!isAllowedBilibiliHost(parsedCurrent.hostname)) {
        return undefined
      }
      await this.assertSafeUrl(currentUrl)
      const response = await this.fetchImpl(currentUrl, {
        method: 'GET',
        headers: { 'user-agent': BILIBILI_USER_AGENT },
        redirect: 'manual',
        signal: AbortSignal.timeout(SHORT_LINK_TIMEOUT_MS),
      })

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => {})
        if (!location || hop === MAX_SHORT_LINK_REDIRECTS) return undefined
        currentUrl = new URL(location, currentUrl).toString()
        const maybeParsed = parseBilibiliUrl(currentUrl, {
          titleHint: original.titleHint,
          source: original.source,
        })
        if (maybeParsed && maybeParsed.kind !== 'short') {
          return maybeParsed
        }
        continue
      }

      await response.body?.cancel().catch(() => {})
      const maybeParsed = parseBilibiliUrl(response.url || currentUrl, {
        titleHint: original.titleHint,
        source: original.source,
      })
      return maybeParsed && maybeParsed.kind !== 'short' ? maybeParsed : undefined
    }
    return undefined
  }

  private async fetchJson<T>(url: string, referer?: string): Promise<T | undefined> {
    await this.assertSafeUrl(url)
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.buildBilibiliApiHeaders(url, referer),
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    })
    if (!response.ok) return undefined
    return (await response.json()) as T
  }

  private async fetchVideoMetadata(candidate: BilibiliLinkCandidate): Promise<VideoMetadataInfo | undefined> {
    const query = candidate.bvid
      ? `bvid=${encodeURIComponent(candidate.bvid)}`
      : candidate.aid
        ? `aid=${candidate.aid}`
        : ''
    if (!query) return undefined

    const payload = await this.fetchJson<{
      code?: number
      data?: {
        bvid?: string
        aid?: number
        cid?: number
        title?: string
        desc?: string
        duration?: number
        owner?: { name?: string }
        pages?: Array<{ page?: number; cid?: number; part?: string; duration?: number }>
      }
    }>(`https://api.bilibili.com/x/web-interface/view?${query}`)

    if (!payload || payload.code !== 0 || !payload.data) return undefined
    const data = payload.data
    const bvid = typeof data.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(data.bvid) ? data.bvid : ''
    if (!bvid) return undefined

    const pages = Array.isArray(data.pages) ? data.pages : []
    const requestedPage = candidate.page
    const matchedPage =
      pages.find((item) => item.page === requestedPage) ??
      pages[requestedPage - 1] ??
      pages[0]

    const effectivePage = matchedPage?.page ?? 1
    const cid = matchedPage?.cid ?? data.cid ?? 0
    if (!cid) return undefined

    return {
      bvid,
      aid: Number(data.aid ?? candidate.aid ?? 0),
      cid,
      page: effectivePage,
      pageTitle: matchedPage?.part?.trim() || undefined,
      title: String(data.title ?? candidate.titleHint ?? bvid).trim(),
      ownerName: String(data.owner?.name ?? '').trim(),
      description: String(data.desc ?? '').trim().slice(0, 200) || undefined,
      durationSec: Number(matchedPage?.duration ?? data.duration ?? 0),
    }
  }

  private async getWbiKeys(): Promise<{ imgKey: string; subKey: string } | undefined> {
    if (this.wbiKeysCache && Date.now() - this.wbiKeysCache.fetchedAt < WBI_KEY_TTL_MS) {
      return { imgKey: this.wbiKeysCache.imgKey, subKey: this.wbiKeysCache.subKey }
    }
    const nav = await this.fetchJson<{
      data?: {
        wbi_img?: { img_url?: string; sub_url?: string }
      }
    }>('https://api.bilibili.com/x/web-interface/nav')
    const imgUrl = nav?.data?.wbi_img?.img_url ?? ''
    const subUrl = nav?.data?.wbi_img?.sub_url ?? ''
    const extractStem = (url: string) => {
      const fileName = url.slice(url.lastIndexOf('/') + 1)
      const dot = fileName.indexOf('.')
      return dot > 0 ? fileName.slice(0, dot) : fileName
    }
    const imgKey = extractStem(imgUrl)
    const subKey = extractStem(subUrl)
    if (!imgKey || !subKey) return undefined
    this.wbiKeysCache = { imgKey, subKey, fetchedAt: Date.now() }
    return { imgKey, subKey }
  }

  private async isFfmpegAvailable(): Promise<boolean> {
    if (this.ffmpegAvailableOverride !== undefined) return this.ffmpegAvailableOverride
    const path = this.config.ffmpegPath.trim() || 'ffmpeg'
    if (this.ffmpegAvailableCache && this.ffmpegAvailableCache.path === path) {
      return this.ffmpegAvailableCache.ok
    }
    const ok = await probeFfmpegAvailable(path)
    this.ffmpegAvailableCache = { path, ok }
    return ok
  }

  private async streamDownloadToFile(params: {
    urls: string[]
    destPath: string
    maxBytes: number
    referer: string
  }): Promise<{ ok: true; sizeBytes: number } | { ok: false; reason: 'too_large' | 'download_failed' }> {
    let sawTooLarge = false
    for (const initialUrl of params.urls) {
      try {
        let currentUrl = initialUrl
        let response: Response | undefined
        for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop++) {
          await this.assertSafeUrl(currentUrl)
          const res = await this.fetchImpl(currentUrl, {
            method: 'GET',
            headers: this.buildBilibiliCdnHeaders(params.referer),
            redirect: 'manual',
            signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
          })
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location')
            await res.body?.cancel().catch(() => {})
            if (!location || hop === MAX_SHORT_LINK_REDIRECTS) {
              response = undefined
              break
            }
            currentUrl = new URL(location, currentUrl).toString()
            continue
          }
          response = res
          break
        }

        if (!response || !response.ok) {
          await response?.body?.cancel().catch(() => {})
          continue
        }
        const declaredLen = Number(response.headers.get('content-length') ?? 0)
        if (Number.isFinite(declaredLen) && declaredLen > params.maxBytes) {
          await response.body?.cancel().catch(() => {})
          sawTooLarge = true
          continue
        }

        const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
        if (contentType.includes('text/html') || contentType.includes('application/json')) {
          await response.body?.cancel().catch(() => {})
          continue
        }

        const written = await this.writeResponseStreamBounded(response, params.destPath, params.maxBytes)
        if (written.ok) {
          return written
        }
        await rm(params.destPath, { force: true }).catch(() => {})
        if (written.reason === 'too_large') {
          sawTooLarge = true
          return { ok: false, reason: 'too_large' }
        }
      } catch {
        await rm(params.destPath, { force: true }).catch(() => {})
      }
    }
    return { ok: false, reason: sawTooLarge ? 'too_large' : 'download_failed' }
  }

  private async writeResponseStreamBounded(
    response: Response,
    destPath: string,
    maxBytes: number,
  ): Promise<{ ok: true; sizeBytes: number } | { ok: false; reason: 'too_large' | 'download_failed' }> {
    if (!response.body) {
      const buf = Buffer.from(await response.arrayBuffer())
      if (buf.byteLength === 0) return { ok: false, reason: 'download_failed' }
      if (buf.byteLength > maxBytes) return { ok: false, reason: 'too_large' }
      await new Promise<void>((resolve, reject) => {
        const ws = createWriteStream(destPath)
        ws.once('error', reject)
        ws.once('finish', () => resolve())
        ws.end(buf)
      })
      return { ok: true, sizeBytes: buf.byteLength }
    }

    const reader = response.body.getReader()
    const ws = createWriteStream(destPath)
    let totalBytes = 0
    let writeError: Error | undefined
    ws.on('error', (err) => {
      writeError = err
    })

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        if (writeError) throw writeError
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {})
          ws.destroy()
          return { ok: false, reason: 'too_large' }
        }
        if (!ws.write(value)) {
          await new Promise<void>((resolve, reject) => {
            ws.once('drain', resolve)
            ws.once('error', reject)
          })
        }
      }
      await new Promise<void>((resolve, reject) => {
        ws.once('finish', resolve)
        ws.once('error', reject)
        ws.end()
      })
    } catch {
      ws.destroy()
      return { ok: false, reason: 'download_failed' }
    } finally {
      reader.releaseLock()
    }

    if (totalBytes === 0) return { ok: false, reason: 'download_failed' }
    return { ok: true, sizeBytes: totalBytes }
  }

  private async downloadVideoToCache(params: {
    metadata: VideoMetadataInfo
    cacheDir: string
    tmpDir: string
    maxBytes: number
  }): Promise<
    | { ok: true; fileName: string; filePath: string; sizeBytes: number; qualityQn: number }
    | { ok: false; reason: string }
  > {
    const { metadata, cacheDir, tmpDir, maxBytes } = params
    const fileName = `${metadata.bvid}_p${metadata.page}.mp4`
    if (!SAFE_CACHE_FILE_RE.test(fileName)) {
      return { ok: false, reason: 'invalid_filename' }
    }
    const finalPath = join(cacheDir, fileName)
    const referer = `https://www.bilibili.com/video/${metadata.bvid}`
    const maxQn = QUALITY_TO_QN[this.config.maxQuality] ?? 80
    const token = randomUUID().slice(0, 8)
    const tmpVideoPath = join(tmpDir, `${fileName}.${token}.video.m4s`)
    const tmpAudioPath = join(tmpDir, `${fileName}.${token}.audio.m4s`)
    const tmpOutPath = join(tmpDir, `${fileName}.${token}.out.mp4`)

    const cleanupTemps = async () => {
      await Promise.allSettled([
        rm(tmpVideoPath, { force: true }),
        rm(tmpAudioPath, { force: true }),
        rm(tmpOutPath, { force: true }),
      ])
    }

    try {
      const wbiKeys = await this.getWbiKeys()
      const hasFfmpeg = await this.isFfmpegAvailable()

      // Strategy 1: WBI DASH (supports true 1080p qn=80 + H.264 preference + lossless ffmpeg mux)
      if (hasFfmpeg) {
        const dashQuery = wbiKeys
          ? signWbiParams(
              {
                bvid: metadata.bvid,
                cid: metadata.cid,
                qn: maxQn,
                fnval: 16,
                fnver: 0,
                fourk: 0,
                try_look: 1,
              },
              wbiKeys.imgKey,
              wbiKeys.subKey,
            ).toString()
          : new URLSearchParams({
              bvid: metadata.bvid,
              cid: String(metadata.cid),
              qn: String(maxQn),
              fnval: '16',
              fnver: '0',
              fourk: '0',
              try_look: '1',
            }).toString()

        const dashEndpoint = wbiKeys
          ? `https://api.bilibili.com/x/player/wbi/playurl?${dashQuery}`
          : `https://api.bilibili.com/x/player/playurl?${dashQuery}`

        const dashResp = await this.fetchJson<{
          code?: number
          data?: { dash?: BilibiliDashPayload }
        }>(dashEndpoint, referer)

        const selectedDash = dashResp?.code === 0 && dashResp.data?.dash
          ? selectDashStreams(dashResp.data.dash, this.config.maxQuality, maxBytes, metadata.durationSec)
          : undefined

        if (selectedDash) {
          const videoDownload = await this.streamDownloadToFile({
            urls: getStreamUrls(selectedDash.video),
            destPath: tmpVideoPath,
            maxBytes,
            referer,
          })

          if (videoDownload.ok) {
            const remainingBytes = Math.max(1024, maxBytes - videoDownload.sizeBytes)
            const audioDownload = await this.streamDownloadToFile({
              urls: getStreamUrls(selectedDash.audio),
              destPath: tmpAudioPath,
              maxBytes: remainingBytes,
              referer,
            })

            if (audioDownload.ok) {
              await this.muxImpl({
                ffmpegPath: this.config.ffmpegPath.trim() || 'ffmpeg',
                videoPath: tmpVideoPath,
                audioPath: tmpAudioPath,
                outputPath: tmpOutPath,
              })

              const outStat = await stat(tmpOutPath)
              if (outStat.isFile() && outStat.size > 0 && outStat.size <= maxBytes) {
                await rename(tmpOutPath, finalPath)
                return {
                  ok: true,
                  fileName,
                  filePath: finalPath,
                  sizeBytes: outStat.size,
                  qualityQn: selectedDash.video.id,
                }
              }
              if (outStat.size > maxBytes) {
                return { ok: false, reason: 'too_large' }
              }
            } else if (audioDownload.reason === 'too_large') {
              return { ok: false, reason: 'too_large' }
            }
          } else if (videoDownload.reason === 'too_large') {
            return { ok: false, reason: 'too_large' }
          }
        }
      }

      // Strategy 2: Progressive single-file MP4 fallback (`durl`, no ffmpeg required)
      const durlParams: Record<string, string | number> = {
        bvid: metadata.bvid,
        cid: metadata.cid,
        qn: Math.min(maxQn, 64),
        fnval: 1,
        fnver: 0,
        fourk: 0,
        platform: 'html5',
        high_quality: 1,
      }
      const durlQuery = wbiKeys
        ? signWbiParams(durlParams, wbiKeys.imgKey, wbiKeys.subKey).toString()
        : new URLSearchParams(
            Object.entries(durlParams).map(([k, v]) => [k, String(v)]),
          ).toString()

      const durlEndpoint = wbiKeys
        ? `https://api.bilibili.com/x/player/wbi/playurl?${durlQuery}`
        : `https://api.bilibili.com/x/player/playurl?${durlQuery}`

      const durlResp = await this.fetchJson<{
        code?: number
        data?: {
          quality?: number
          durl?: Array<{ url?: string; backup_url?: string[] | null; size?: number }>
        }
      }>(durlEndpoint, referer)

      const firstDurl = durlResp?.code === 0 ? durlResp.data?.durl?.[0] : undefined
      if (!firstDurl?.url) {
        return { ok: false, reason: 'no_playable_stream' }
      }
      const durlUrls = [
        firstDurl.url,
        ...(Array.isArray(firstDurl.backup_url) ? firstDurl.backup_url : []),
      ].filter((u): u is string => typeof u === 'string' && u.trim().length > 0)

      const durlDownload = await this.streamDownloadToFile({
        urls: durlUrls,
        destPath: tmpOutPath,
        maxBytes,
        referer,
      })
      if (!durlDownload.ok) {
        return { ok: false, reason: durlDownload.reason }
      }

      if (!(await hasMp4MagicHeader(tmpOutPath))) {
        return { ok: false, reason: 'invalid_mp4_payload' }
      }

      await rename(tmpOutPath, finalPath)
      return {
        ok: true,
        fileName,
        filePath: finalPath,
        sizeBytes: durlDownload.sizeBytes,
        qualityQn: durlResp?.data?.quality ?? 32,
      }
    } finally {
      await cleanupTemps()
    }
  }

  /**
   * Selects relevant locally cached Bilibili videos for a chat turn on demand:
   * - Tier 1 (`required`): video shared in current unread/trigger message or explicitly quoted.
   * - Tier 2 (`required`): video matched by BV/av ID, title/UP主 keywords, or explicit video cues.
   * - Tier 3 (`on_demand`): video shared inside the active working message window or last 10 minutes
   *   (exposed with metadata + path so `agy-cli` reads it ONLY if relevant to the conversation).
   */
  async selectVideosForContext(params: {
    scopeId: string
    messages: WorkingMessage[]
    unreadMessages?: WorkingMessage[]
    currentText?: string
    quoteId?: string
    quoteText?: string
    triggerMessageId?: string
    maxVideos?: number
    nowMs?: number
  }): Promise<BilibiliSelectedVideo[]> {
    await this.ensureLoaded()
    const nowMs = params.nowMs ?? Date.now()
    const maxVideos = Math.max(1, params.maxVideos ?? this.config.maxVideosPerTurn)

    const scopeCandidates: Array<{ entry: BilibiliCachedVideo; latestSighting: BilibiliScopeSighting }> = []
    for (const entry of this.entries.values()) {
      if (this.isEntryExpired(entry, nowMs)) continue
      const sightings = entry.sightings.filter((item) => item.scopeId === params.scopeId)
      if (sightings.length === 0) continue
      const latestSighting = sightings.reduce((latest, cur) =>
        cur.sharedAt >= latest.sharedAt ? cur : latest,
      )
      scopeCandidates.push({ entry, latestSighting })
    }

    if (scopeCandidates.length === 0) return []

    const unreadList = params.unreadMessages ?? []
    const unreadMessageIds = new Set(unreadList.map((m) => m.id).filter(Boolean))
    if (params.triggerMessageId) unreadMessageIds.add(params.triggerMessageId)

    const workingMessageIds = new Set(params.messages.map((m) => m.id).filter(Boolean))
    const earliestWorkingTs =
      params.messages.length > 0
        ? params.messages.reduce((min, m) => Math.min(min, m.timestamp), Infinity)
        : Infinity

    const unreadText = [
      params.currentText ?? '',
      params.quoteText ?? '',
      ...unreadList.map((m) => m.content),
    ]
      .filter(Boolean)
      .join('\n')

    const hasVideoCue = VIDEO_REF_CUE_RE.test(unreadText)
    const directBvidMatch = unreadText.match(BVID_RE)?.[1]?.toLowerCase()

    const scored: Array<{
      entry: BilibiliCachedVideo
      latestSighting: BilibiliScopeSighting
      priority: number
      score: number
      inspectionMode: 'required' | 'on_demand'
      reason: 'direct' | 'quoted' | 'referenced' | 'recent_context'
    }> = []

    for (const { entry, latestSighting } of scopeCandidates) {
      const scopeSightings = entry.sightings.filter((item) => item.scopeId === params.scopeId)
      const isQuoted = Boolean(
        params.quoteId && scopeSightings.some((item) => item.messageId === params.quoteId),
      )
      const isDirectMessage =
        scopeSightings.some((item) => item.messageId && unreadMessageIds.has(item.messageId)) ||
        (directBvidMatch !== undefined && entry.bvid.toLowerCase() === directBvidMatch)

      if (isQuoted) {
        scored.push({
          entry,
          latestSighting,
          priority: 4,
          score: 1000,
          inspectionMode: 'required',
          reason: 'quoted',
        })
        continue
      }

      if (isDirectMessage) {
        scored.push({
          entry,
          latestSighting,
          priority: 4,
          score: 950,
          inspectionMode: 'required',
          reason: 'direct',
        })
        continue
      }

      const keywordScore = unreadText ? computeKeywordMatchScore(unreadText, entry) : 0
      if (keywordScore >= 18) {
        scored.push({
          entry,
          latestSighting,
          priority: 3,
          score: keywordScore,
          inspectionMode: 'required',
          reason: 'referenced',
        })
        continue
      }

      const isInWorkingWindow =
        scopeSightings.some((item) => item.messageId && workingMessageIds.has(item.messageId)) ||
        latestSighting.sharedAt >= earliestWorkingTs
      const isVeryRecent = nowMs - latestSighting.sharedAt <= RECENT_CONTEXT_WINDOW_MS

      if (hasVideoCue) {
        scored.push({
          entry,
          latestSighting,
          priority: 2,
          score: (isInWorkingWindow ? 40 : 15) + (isVeryRecent ? 20 : 0),
          inspectionMode: 'required',
          reason: 'referenced',
        })
        continue
      }

      if (isInWorkingWindow || isVeryRecent) {
        scored.push({
          entry,
          latestSighting,
          priority: 1,
          score: isVeryRecent ? 20 : 10,
          inspectionMode: 'on_demand',
          reason: 'recent_context',
        })
      }
    }

    scored.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority
      if (b.score !== a.score) return b.score - a.score
      return b.latestSighting.sharedAt - a.latestSighting.sharedAt
    })

    const selected: BilibiliSelectedVideo[] = []
    for (const item of scored) {
      if (selected.length >= maxVideos) break
      try {
        const filePath = await this.getVideoFilePath(item.entry)
        const fileStats = await stat(filePath)
        if (!fileStats.isFile() || fileStats.size <= 0) continue
        item.entry.lastAccessedAt = nowMs
        this.markDirty()
        selected.push({
          entry: item.entry,
          filePath,
          inspectionMode: item.inspectionMode,
          reason: item.reason,
        })
      } catch {
        await this.removeEntry(item.entry.key)
      }
    }

    return selected
  }

  private async removeEntry(key: string): Promise<number> {
    const existing = this.entries.get(key)
    if (!existing) return 0
    this.entries.delete(key)
    this.markDirty()
    let freed = existing.sizeBytes
    try {
      const filePath = await this.getVideoFilePath(existing)
      const fileStats = await stat(filePath).catch(() => undefined)
      if (fileStats) freed = fileStats.size
      await rm(filePath, { force: true })
    } catch {
      // Ignore missing files
    }
    return freed
  }

  private async enforceCacheSizeBudget(nowMs: number, protectedKey?: string): Promise<number> {
    const maxCacheBytes = Math.max(1, this.config.maxCacheSizeMb) * BYTES_PER_MEGABYTE
    let totalBytes = 0
    for (const entry of this.entries.values()) {
      totalBytes += entry.sizeBytes
    }
    if (totalBytes <= maxCacheBytes) return 0

    const evictOrder = [...this.entries.values()]
      .filter((entry) => entry.key !== protectedKey)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)

    let evictedCount = 0
    for (const entry of evictOrder) {
      if (totalBytes <= maxCacheBytes) break
      const freed = await this.removeEntry(entry.key)
      totalBytes = Math.max(0, totalBytes - freed)
      evictedCount++
    }
    if (evictedCount > 0) {
      this.logger?.info?.(
        `Bilibili cache size budget (${this.config.maxCacheSizeMb}MB) evicted ${evictedCount} oldest entries at ${new Date(nowMs).toISOString()}`,
      )
    }
    return evictedCount
  }

  /**
   * Removes expired cached videos, dangling index entries, stale `.tmp` artifacts,
   * and enforces `maxCacheSizeMb`.
   */
  async pruneExpired(nowMs = Date.now()): Promise<{ removedCount: number; freedBytes: number }> {
    await this.ensureLoaded()
    let removedCount = 0
    let freedBytes = 0

    for (const [key, entry] of [...this.entries.entries()]) {
      const expired = this.isEntryExpired(entry, nowMs)
      let missing = false
      if (!expired) {
        try {
          const filePath = await this.getVideoFilePath(entry)
          const fileStats = await stat(filePath)
          if (!fileStats.isFile() || fileStats.size <= 0) missing = true
        } catch {
          missing = true
        }
      }
      if (expired || missing) {
        freedBytes += await this.removeEntry(key)
        removedCount++
      }
    }

    const evicted = await this.enforceCacheSizeBudget(nowMs)
    removedCount += evicted

    // Wait for any in-flight index atomic write before scanning cacheDir for orphaned `.mp4` files.
    await this.writeChain.catch(() => {})

    // Remove orphaned `.mp4` files in cache dir and stale `.tmp` files (> 1 hour)
    try {
      const cacheDir = await this.cacheDirResolver()
      const isFileReferencedLive = (fileName: string): boolean => {
        if (this.activeDownloadFilenames.has(fileName)) return true
        for (const entry of this.entries.values()) {
          if (entry.fileName === fileName) return true
        }
        return false
      }

      const dirEntries = await readdir(cacheDir)
      for (const name of dirEntries) {
        if (!name.endsWith('.mp4') || isFileReferencedLive(name)) continue
        const fullPath = join(cacheDir, name)
        const fileStats = await stat(fullPath).catch(() => undefined)
        // Re-check live entries & in-flight downloads after awaiting `stat` to avoid deleting newly-committed files.
        if (fileStats?.isFile() && !isFileReferencedLive(name)) {
          freedBytes += fileStats.size
          await rm(fullPath, { force: true }).catch(() => {})
          removedCount++
        }
      }

      const tmpDir = join(cacheDir, BILIBILI_TMP_SUBDIR)
      const tmpEntries = await readdir(tmpDir).catch(() => [])
      for (const name of tmpEntries) {
        const fullPath = join(tmpDir, name)
        const fileStats = await stat(fullPath).catch(() => undefined)
        if (fileStats && nowMs - fileStats.mtimeMs > 60 * MS_PER_MINUTE) {
          await rm(fullPath, { force: true }).catch(() => {})
        }
      }
    } catch {
      // Cache dir doesn't exist yet
    }

    await this.flush()
    return { removedCount, freedBytes }
  }

  /** Removes a scope's sightings from all cached entries (used when clearing a group workspace). */
  async clearScopeSightings(scopeId: string): Promise<void> {
    await this.ensureLoaded()
    let modified = false
    for (const entry of this.entries.values()) {
      const filtered = entry.sightings.filter((item) => item.scopeId !== scopeId)
      if (filtered.length !== entry.sightings.length) {
        entry.sightings = filtered
        modified = true
      }
    }
    if (modified) {
      this.markDirty()
      await this.flush()
    }
  }

  /** Clears all cached Bilibili videos from disk and resets the index. */
  async clearAll(): Promise<{ removedCount: number; freedBytes: number }> {
    await this.ensureLoaded()
    let removedCount = 0
    let freedBytes = 0
    for (const key of [...this.entries.keys()]) {
      freedBytes += await this.removeEntry(key)
      removedCount++
    }
    await this.flush()
    return { removedCount, freedBytes }
  }

  /** Lists non-expired cached Bilibili videos, optionally filtered to a specific scope. */
  async listCachedVideos(scopeId?: string, nowMs = Date.now()): Promise<BilibiliCachedVideo[]> {
    await this.ensureLoaded()
    const list: BilibiliCachedVideo[] = []
    for (const entry of this.entries.values()) {
      if (this.isEntryExpired(entry, nowMs)) continue
      if (scopeId && !entry.sightings.some((item) => item.scopeId === scopeId)) continue
      list.push(entry)
    }
    return list.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt)
  }

  /** Returns summary stats for status commands and WebUI overview. */
  async getStats(nowMs = Date.now()): Promise<{
    count: number
    totalBytes: number
    cacheTtlDays: number
    maxQuality: BilibiliMaxQuality
  }> {
    const active = await this.listCachedVideos(undefined, nowMs)
    const totalBytes = active.reduce((sum, item) => sum + item.sizeBytes, 0)
    return {
      count: active.length,
      totalBytes,
      cacheTtlDays: this.config.cacheTtlDays,
      maxQuality: this.config.maxQuality,
    }
  }
}
