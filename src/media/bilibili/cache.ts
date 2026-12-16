import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkingMessage } from '../../memory/types.js'
import { atomicWriteFile, readJsonFileSafely } from '../../utils/fs.js'
import { BYTES_PER_KB, BYTES_PER_MB, MS_PER_DAY, MS_PER_HOUR, MS_PER_MINUTE } from '../../utils/math.js'
import { formatErrorMessage } from '../../utils/text.js'
import { assertSafeRemoteUrl } from '../staging.js'
import { rankVideosForContext } from './selector.js'
import {
  DEFAULT_BILIBILI_CONFIG,
  type BilibiliCachedVideo,
  type BilibiliConfig,
  type BilibiliDashPayload,
  type BilibiliLinkCandidate,
  type BilibiliMaxQuality,
  type BilibiliResolveResult,
  type BilibiliScopeSighting,
  type BilibiliSelectedVideo,
  type BilibiliVideoCacheOptions,
  type FetchLike,
  type MuxLike,
  type PersistedBilibiliIndex,
  type VideoMetadataInfo,
} from './types.js'
import {
  BVID_EXACT_REGEX,
  isAllowedBilibiliHost,
  MAX_LINKS_PER_MESSAGE,
  normalizeBilibiliTitle,
  parseBilibiliUrl,
} from './url-parser.js'
import {
  DEFAULT_MAX_QN,
  DEFAULT_PROGRESSIVE_FALLBACK_QN,
  defaultMuxDashWithFfmpeg,
  FNVAL_DASH,
  FNVAL_PROGRESSIVE,
  getStreamUrls,
  hasMp4MagicHeader,
  MAX_PROGRESSIVE_QN,
  QN_TO_LABEL,
  QUALITY_TO_QN,
  resetFfmpegProbeCache,
  resolveUsableFfmpegPath,
  selectDashStreams,
  signWbiParams,
} from './wbi-api.js'

const BILIBILI_CACHE_SUBDIR = 'bilibili-cache'
const BILIBILI_TMP_SUBDIR = '.tmp'
const BILIBILI_INDEX_FILENAME = 'index.json'
const WBI_KEY_TTL_MS = 6 * MS_PER_HOUR
const GUEST_COOKIE_TTL_MS = 6 * MS_PER_HOUR
const API_TIMEOUT_MS = 15_000
const SHORT_LINK_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 120_000
const MAX_SHORT_LINK_REDIRECTS = 5
const MAX_CONCURRENT_DOWNLOADS = 2
const MAX_SIGHTINGS_PER_VIDEO = 80
const DEFAULT_FLUSH_DEBOUNCE_MS = 1_000
const MIN_CACHE_TTL_DAYS = 0.01
const DEFAULT_CACHE_TTL_DAYS = 3
const MAX_VIDEO_DESC_CHARS = 200
const TMP_TOKEN_LENGTH = 8
const STALE_TMP_AGE_MS = 60 * MS_PER_MINUTE
const SECONDS_PER_MINUTE = 60
const PROGRESSIVE_LOW_QUALITY_QN = 16
const TITLE_SEARCH_PREFIX_MIN_LENGTH = 12
const DEFAULT_FFMPEG_BIN = 'ffmpeg'
const BILIBILI_ORIGIN = 'https://www.bilibili.com'
const BILIBILI_REFERER = 'https://www.bilibili.com/'
const BILIBILI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SAFE_CACHE_FILE_REGEX = /^BV[0-9A-Za-z]{10}_p\d+\.mp4$/
const CONTROL_CHAR_REGEX = /[\r\n\0]/g

type StreamDownloadOutcome =
  | { isOk: true; sizeBytes: number }
  | { isOk: false; reason: 'too_large' | 'download_failed' }

type VideoDownloadOutcome =
  | { isOk: true; fileName: string; filePath: string; sizeBytes: number; qualityQn: number }
  | { isOk: false; reason: string }

interface WbiKeys {
  imgKey: string
  subKey: string
}

interface ResolveSightingContext {
  scopeId: string
  messageId?: string
  extraMessageIds?: string[]
  sharedBy?: string
  nowMs?: number
}

function buildPlayurlEndpoint(params: Record<string, string | number>, wbiKeys?: WbiKeys): string {
  const query = wbiKeys
    ? signWbiParams(params, wbiKeys.imgKey, wbiKeys.subKey).toString()
    : new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString()
  const basePath = wbiKeys
    ? 'https://api.bilibili.com/x/player/wbi/playurl'
    : 'https://api.bilibili.com/x/player/playurl'
  return `${basePath}?${query}`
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
  private readonly shouldSkipSsrfCheckForTests: boolean
  private readonly ffmpegAvailableOverride?: boolean
  private readonly debounceMs: number

  private readonly entries = new Map<string, BilibiliCachedVideo>()
  private readonly inflightByKey = new Map<string, Promise<BilibiliResolveResult>>()
  private readonly inflightByCacheKey = new Map<string, Promise<BilibiliResolveResult>>()
  private readonly activeDownloadFilenames = new Set<string>()
  private readonly inflightByScope = new Map<string, Set<Promise<unknown>>>()
  private activeDownloadSlots = 0
  private readonly downloadWaitQueue: Array<() => void> = []
  private wbiKeysCache?: WbiKeys & { fetchedAt: number }
  private guestCookieCache?: { cookie: string; fetchedAt: number }
  private guestCookieInflight?: Promise<string | undefined>
  private ffmpegResolvedCache?: { requested: string; resolvedPath?: string }
  private isLoaded = false
  private isReadOnly = false
  private loadPromise?: Promise<void>
  private isDirty = false
  private flushTimer?: ReturnType<typeof setTimeout>
  private writeChain: Promise<void> = Promise.resolve()

  constructor(options: BilibiliVideoCacheOptions) {
    this.config = { ...DEFAULT_BILIBILI_CONFIG, ...(options.config ?? {}) }
    this.logger = options.logger
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.muxImpl = options.muxImpl ?? defaultMuxDashWithFfmpeg
    this.shouldSkipSsrfCheckForTests = Boolean(options.skipSsrfCheckForTests)
    this.ffmpegAvailableOverride = options.ffmpegAvailableOverride
    this.debounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
    const baseDir = options.dataDir
    this.cacheDirResolver =
      typeof baseDir === 'function'
        ? async () => join(await baseDir(), BILIBILI_CACHE_SUBDIR)
        : async () => join(baseDir, BILIBILI_CACHE_SUBDIR)
  }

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
    this.downloadWaitQueue.shift()?.()
  }

  /** Updates live Bilibili configuration without losing cached index state. */
  updateConfig(next: Partial<BilibiliConfig>): void {
    const previousFfmpegPath = this.config.ffmpegPath
    this.config = { ...this.config, ...next }
    if (this.config.ffmpegPath !== previousFfmpegPath) {
      this.ffmpegResolvedCache = undefined
      resetFfmpegProbeCache()
    }
  }

  /** Returns the current effective Bilibili cache configuration. */
  getConfig(): BilibiliConfig {
    return { ...this.config }
  }

  private getMaxVideoBytes(): number {
    return Math.max(1, this.config.maxVideoSizeMb) * BYTES_PER_MB
  }

  private getTtlMs(): number {
    const days = Number.isFinite(this.config.cacheTtlDays)
      ? Math.max(MIN_CACHE_TTL_DAYS, this.config.cacheTtlDays)
      : DEFAULT_CACHE_TTL_DAYS
    return Math.round(days * MS_PER_DAY)
  }

  private isEntryExpired(entry: BilibiliCachedVideo, nowMs: number): boolean {
    return nowMs > entry.expiresAt || nowMs - entry.cachedAt > this.getTtlMs()
  }

  private async ensureLoaded(): Promise<void> {
    if (this.isLoaded) return
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk()
        .then(() => {
          this.isLoaded = true
        })
        .catch((error) => {
          this.loadPromise = undefined
          throw error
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
      this.logger?.warn?.(
        `Failed to load Bilibili video cache index (${readResult.status}); switched to read-only protection`,
      )
      return
    }
    const parsed = readResult.data
    if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      for (const [key, item] of Object.entries(parsed.entries)) {
        if (!item || typeof item !== 'object') continue
        if (typeof item.fileName !== 'string' || !SAFE_CACHE_FILE_REGEX.test(item.fileName)) continue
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
    if (!SAFE_CACHE_FILE_REGEX.test(entry.fileName)) {
      throw new Error(`Unsafe cached video filename: ${entry.fileName}`)
    }
    return join(await this.cacheDirResolver(), entry.fileName)
  }

  /**
   * Starts resolving and caching detected Bilibili links in the background for `scopeId`,
   * tracking in-flight promises so imminent turns can await them up to `parseWaitTimeoutMs`.
   */
  enqueueBackgroundResolve(
    candidates: BilibiliLinkCandidate[],
    context: ResolveSightingContext,
  ): void {
    if (!this.config.enabled || candidates.length === 0) return

    let scopeSet = this.inflightByScope.get(context.scopeId)
    if (!scopeSet) {
      scopeSet = new Set()
      this.inflightByScope.set(context.scopeId, scopeSet)
    }

    for (const candidate of candidates.slice(0, MAX_LINKS_PER_MESSAGE)) {
      const task = this.resolveAndCache(candidate, context)
        .then((result) => this.logResolveOutcome(candidate, result))
        .catch((error) => {
          this.logger?.warn?.(`Bilibili background resolve error (${candidate.rawUrl}):`, error)
        })
        .finally(() => {
          scopeSet.delete(task)
          if (scopeSet.size === 0) {
            this.inflightByScope.delete(context.scopeId)
          }
        })
      scopeSet.add(task)
    }
  }

  private logResolveOutcome(candidate: BilibiliLinkCandidate, result: BilibiliResolveResult): void {
    if (result.status === 'cached') {
      this.logger?.info?.(
        `Bilibili video ${result.cacheHit ? 'hit cache' : 'cached'} [${result.entry.key}] (${result.entry.qualityLabel}, ${(result.entry.sizeBytes / BYTES_PER_MB).toFixed(1)}MB) -> ${result.entry.title}`,
      )
    } else if (result.status === 'skipped_too_long') {
      this.logger?.info?.(
        `Skipped Bilibili video [${result.bvid}] (${result.title}): duration ${result.durationSec}s exceeds limit`,
      )
    } else if (result.status === 'skipped_too_large') {
      this.logger?.info?.(
        `Skipped Bilibili video [${result.bvid}] (${result.title}): exceeds ${(result.maxBytes / BYTES_PER_MB).toFixed(1)}MB size limit`,
      )
    } else if (result.status === 'ignored') {
      this.logger?.info?.(
        `Ignored Bilibili candidate (${candidate.rawUrl}): ${result.reason}`,
      )
    } else if (result.status === 'failed') {
      this.logger?.warn?.(`Failed resolving Bilibili link (${candidate.rawUrl}): ${result.reason}`)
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
    context: ResolveSightingContext,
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
    context: ResolveSightingContext,
    nowMs: number,
  ): Promise<BilibiliResolveResult> {
    try {
      let resolvedCandidate = candidate
      if (candidate.kind === 'short') {
        const expanded = await this.expandShortUrl(candidate.rawUrl, candidate)
        if (!expanded) return { status: 'ignored', reason: 'not_a_video_url' }
        resolvedCandidate = expanded
      } else if (candidate.kind === 'title_search') {
        const matched = await this.resolveTitleSearchCandidate(candidate)
        if (!matched) return { status: 'ignored', reason: 'title_search_no_match' }
        resolvedCandidate = matched
      }

      if (resolvedCandidate.bvid) {
        const fastKey = `${resolvedCandidate.bvid}_p${resolvedCandidate.page}`
        const hit = await this.tryGetValidCacheHit(fastKey, nowMs)
        if (hit) {
          this.recordSighting(hit.entry, context, candidate.rawUrl, nowMs)
          return { status: 'cached', entry: hit.entry, filePath: hit.filePath, cacheHit: true }
        }
      }

      const metadata = await this.fetchVideoMetadata(resolvedCandidate)
      if (!metadata) return { status: 'failed', reason: 'metadata_unavailable' }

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
      return { status: 'failed', reason: formatErrorMessage(error) }
    }
  }

  private async downloadAndCommitByCacheKey(params: {
    cacheKey: string
    metadata: VideoMetadataInfo
    candidate: BilibiliLinkCandidate
    context: ResolveSightingContext
    nowMs: number
  }): Promise<BilibiliResolveResult> {
    const { cacheKey, metadata, candidate, context, nowMs } = params
    const maxDurationSec =
      this.config.maxVideoDurationMinutes > 0
        ? this.config.maxVideoDurationMinutes * SECONDS_PER_MINUTE
        : 0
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

      const maxBytes = this.getMaxVideoBytes()
      const cacheDir = await this.cacheDirResolver()
      const tmpDir = join(cacheDir, BILIBILI_TMP_SUBDIR)
      await mkdir(tmpDir, { recursive: true })

      const downloaded = await this.downloadVideoToCache({ metadata, cacheDir, tmpDir, maxBytes })
      if (!downloaded.isOk) {
        return downloaded.reason === 'too_large'
          ? { status: 'skipped_too_large', bvid: metadata.bvid, title: metadata.title, maxBytes }
          : { status: 'failed', reason: downloaded.reason }
      }

      const initialSightings: BilibiliScopeSighting[] = this.collectSightingMessageIds(context).map(
        (messageId) => ({
          scopeId: context.scopeId,
          messageId,
          sharedBy: context.sharedBy,
          sharedAt: nowMs,
          rawUrl: candidate.rawUrl,
        }),
      )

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
        expiresAt: nowMs + this.getTtlMs(),
        lastAccessedAt: nowMs,
        sightings: initialSightings,
      }

      this.entries.set(cacheKey, entry)
      this.markDirty()
      await this.enforceCacheSizeBudget(nowMs, cacheKey)
      await this.flush()

      return { status: 'cached', entry, filePath: downloaded.filePath, cacheHit: false }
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
      if (fileStats.size > this.getMaxVideoBytes()) {
        this.logger?.info?.(
          `Cached Bilibili video [${cacheKey}] (${(fileStats.size / BYTES_PER_MB).toFixed(1)}MB) exceeds current maxVideoSizeMb (${this.config.maxVideoSizeMb}MB); re-caching at lower quality`,
        )
        await this.removeEntry(cacheKey)
        return undefined
      }
      return { entry, filePath }
    } catch {
      await this.removeEntry(cacheKey)
      return undefined
    }
  }

  private collectSightingMessageIds(context: {
    messageId?: string
    extraMessageIds?: string[]
  }): Array<string | undefined> {
    const ids: string[] = []
    if (context.messageId) ids.push(context.messageId)
    for (const extraId of context.extraMessageIds ?? []) {
      if (extraId && !ids.includes(extraId)) ids.push(extraId)
    }
    return ids.length > 0 ? ids : [undefined]
  }

  private recordSighting(
    entry: BilibiliCachedVideo,
    context: ResolveSightingContext,
    rawUrl: string,
    nowMs: number,
  ): void {
    entry.lastAccessedAt = nowMs
    entry.expiresAt = Math.max(entry.expiresAt, nowMs + this.getTtlMs())

    for (const messageId of this.collectSightingMessageIds(context)) {
      const isAlreadyRecorded =
        messageId !== undefined &&
        entry.sightings.some(
          (item) => item.scopeId === context.scopeId && item.messageId === messageId,
        )
      if (!isAlreadyRecorded) {
        entry.sightings.push({
          scopeId: context.scopeId,
          messageId,
          sharedBy: context.sharedBy,
          sharedAt: nowMs,
          rawUrl,
        })
      }
    }
    if (entry.sightings.length > MAX_SIGHTINGS_PER_VIDEO) {
      entry.sightings = entry.sightings.slice(-MAX_SIGHTINGS_PER_VIDEO)
    }
    this.markDirty()
  }

  private buildCdnHeaders(referer = BILIBILI_REFERER): Record<string, string> {
    return {
      'user-agent': BILIBILI_USER_AGENT,
      referer,
      origin: BILIBILI_ORIGIN,
    }
  }

  private getSanitizedSessdata(): string {
    return this.config.sessdata.replace(CONTROL_CHAR_REGEX, '').trim()
  }

  private buildApiHeaders(
    targetUrl: string,
    referer = BILIBILI_REFERER,
    guestCookie?: string,
  ): Record<string, string> {
    const headers = this.buildCdnHeaders(referer)
    const rawSessdata = this.getSanitizedSessdata()
    const effectiveCookie = rawSessdata
      ? rawSessdata.includes('SESSDATA=')
        ? rawSessdata
        : `SESSDATA=${rawSessdata}`
      : (guestCookie ?? '').replace(CONTROL_CHAR_REGEX, '').trim()
    if (!effectiveCookie) return headers
    try {
      const parsed = new URL(targetUrl)
      const host = parsed.hostname.toLowerCase()
      // Only attach Bilibili cookies to official HTTPS Bilibili API / web origins — never to CDN/MCDN nodes.
      if (parsed.protocol === 'https:' && (host === 'api.bilibili.com' || host === 'www.bilibili.com')) {
        headers.cookie = effectiveCookie
      }
    } catch {
      // Ignore malformed URLs; do not attach credentials.
    }
    return headers
  }

  private async getGuestBuvidCookie(): Promise<string | undefined> {
    if (this.getSanitizedSessdata()) return undefined
    if (this.guestCookieCache && Date.now() - this.guestCookieCache.fetchedAt < GUEST_COOKIE_TTL_MS) {
      return this.guestCookieCache.cookie
    }
    if (this.guestCookieInflight) return this.guestCookieInflight

    const task = (async () => {
      try {
        const spiUrl = 'https://api.bilibili.com/x/frontend/finger/spi'
        await this.assertSafeUrl(spiUrl)
        const response = await this.fetchImpl(spiUrl, {
          method: 'GET',
          headers: this.buildCdnHeaders(BILIBILI_REFERER),
          redirect: 'error',
          signal: AbortSignal.timeout(API_TIMEOUT_MS),
        })
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          return undefined
        }
        const payload = (await response.json()) as {
          code?: number
          data?: { b_3?: string; b_4?: string }
        }
        const b3 = String(payload?.data?.b_3 ?? '').replace(CONTROL_CHAR_REGEX, '').trim()
        const b4 = String(payload?.data?.b_4 ?? '').replace(CONTROL_CHAR_REGEX, '').trim()
        if (!b3) return undefined
        const cookie = b4 ? `buvid3=${b3}; buvid4=${b4}` : `buvid3=${b3}`
        this.guestCookieCache = { cookie, fetchedAt: Date.now() }
        return cookie
      } catch {
        return undefined
      }
    })().finally(() => {
      this.guestCookieInflight = undefined
    })

    this.guestCookieInflight = task
    return task
  }

  private async assertSafeUrl(url: string): Promise<void> {
    if (this.shouldSkipSsrfCheckForTests) return
    await assertSafeRemoteUrl(url)
  }

  private async expandShortUrl(
    shortUrl: string,
    original: BilibiliLinkCandidate,
  ): Promise<BilibiliLinkCandidate | undefined> {
    let currentUrl = shortUrl
    for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop++) {
      if (!isAllowedBilibiliHost(new URL(currentUrl).hostname)) return undefined
      await this.assertSafeUrl(currentUrl)
      const response = await this.fetchImpl(currentUrl, {
        method: 'GET',
        headers: { 'user-agent': BILIBILI_USER_AGENT },
        redirect: 'manual',
        signal: AbortSignal.timeout(SHORT_LINK_TIMEOUT_MS),
      })

      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})

      if (response.status >= 300 && response.status < 400) {
        if (!location || hop === MAX_SHORT_LINK_REDIRECTS) return undefined
        currentUrl = new URL(location, currentUrl).toString()
        const parsedHop = parseBilibiliUrl(currentUrl, {
          titleHint: original.titleHint,
          source: original.source,
        })
        if (parsedHop && parsedHop.kind !== 'short') return parsedHop
        continue
      }

      const parsedFinal = parseBilibiliUrl(response.url || currentUrl, {
        titleHint: original.titleHint,
        source: original.source,
      })
      return parsedFinal && parsedFinal.kind !== 'short' ? parsedFinal : undefined
    }
    return undefined
  }

  private async resolveTitleSearchCandidate(
    candidate: BilibiliLinkCandidate,
  ): Promise<BilibiliLinkCandidate | undefined> {
    const query = (candidate.titleQuery ?? candidate.titleHint ?? '').trim()
    const targetNormalized = normalizeBilibiliTitle(query)
    if (!query || targetNormalized.length < 2) return undefined

    const wbiKeys = await this.getWbiKeys()
    const guestCookie = await this.getGuestBuvidCookie()
    const searchParams: Record<string, string | number> = {
      search_type: 'video',
      keyword: query,
      page: 1,
      page_size: 10,
    }
    const queryString = wbiKeys
      ? signWbiParams(searchParams, wbiKeys.imgKey, wbiKeys.subKey).toString()
      : new URLSearchParams(Object.entries(searchParams).map(([k, v]) => [k, String(v)])).toString()
    const endpoint = wbiKeys
      ? `https://api.bilibili.com/x/web-interface/wbi/search/type?${queryString}`
      : `https://api.bilibili.com/x/web-interface/search/type?${queryString}`

    const payload = await this.fetchJson<{
      code?: number
      data?: {
        result?: Array<{ bvid?: string; title?: string }>
      }
    }>(endpoint, 'https://search.bilibili.com/', { guestCookie })

    const results = payload?.code === 0 && Array.isArray(payload.data?.result) ? payload.data.result : []
    if (results.length === 0) return undefined

    const exactMatch = results.find((item) => {
      if (typeof item.bvid !== 'string' || !BVID_EXACT_REGEX.test(item.bvid)) return false
      return typeof item.title === 'string' && normalizeBilibiliTitle(item.title) === targetNormalized
    })
    const prefixMatch =
      exactMatch ??
      (targetNormalized.length >= TITLE_SEARCH_PREFIX_MIN_LENGTH
        ? results.find((item) => {
            if (typeof item.bvid !== 'string' || !BVID_EXACT_REGEX.test(item.bvid)) return false
            if (typeof item.title !== 'string') return false
            const itemNorm = normalizeBilibiliTitle(item.title)
            return (
              itemNorm.length >= TITLE_SEARCH_PREFIX_MIN_LENGTH &&
              (itemNorm.startsWith(targetNormalized) || targetNormalized.startsWith(itemNorm))
            )
          })
        : undefined)

    const matchedBvid = prefixMatch?.bvid
    if (!matchedBvid) return undefined
    return {
      kind: 'bvid',
      bvid: matchedBvid,
      page: 1,
      rawUrl: `https://www.bilibili.com/video/${matchedBvid}`,
      dedupeKey: `${matchedBvid}:p1`,
      titleHint: candidate.titleHint,
      source: candidate.source,
    }
  }

  private async fetchJson<T>(
    url: string,
    referer?: string,
    options: { guestCookie?: string; canRetryWithGuestCookie?: boolean } = {},
  ): Promise<T | undefined> {
    await this.assertSafeUrl(url)
    const canRetry = options.canRetryWithGuestCookie !== false && !this.getSanitizedSessdata()
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.buildApiHeaders(url, referer, options.guestCookie),
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 412 && canRetry && !options.guestCookie) {
        const guestCookie = await this.getGuestBuvidCookie()
        if (guestCookie) {
          return this.fetchJson<T>(url, referer, { guestCookie, canRetryWithGuestCookie: false })
        }
      }
      this.logger?.warn?.(`Bilibili API HTTP ${response.status} for ${new URL(url).pathname}`)
      return undefined
    }
    const data = (await response.json()) as T
    const apiCode =
      data && typeof data === 'object' && 'code' in data
        ? Number((data as { code?: unknown }).code)
        : undefined
    if ((apiCode === -412 || apiCode === -352) && canRetry && !options.guestCookie) {
      const guestCookie = await this.getGuestBuvidCookie()
      if (guestCookie) {
        return this.fetchJson<T>(url, referer, { guestCookie, canRetryWithGuestCookie: false })
      }
    }
    return data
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
      message?: string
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

    if (!payload || payload.code !== 0 || !payload.data) {
      if (payload && payload.code !== 0) {
        this.logger?.warn?.(
          `Bilibili view API returned code=${payload.code} (${payload.message ?? ''}) for ${query}`,
        )
      }
      return undefined
    }
    const videoData = payload.data
    const bvid =
      typeof videoData.bvid === 'string' && BVID_EXACT_REGEX.test(videoData.bvid)
        ? videoData.bvid
        : ''
    if (!bvid) return undefined

    const pages = Array.isArray(videoData.pages) ? videoData.pages : []
    const matchedPage =
      pages.find((item) => item.page === candidate.page) ??
      pages[candidate.page - 1] ??
      pages[0]

    const cid = matchedPage?.cid ?? videoData.cid ?? 0
    if (!cid) return undefined

    return {
      bvid,
      aid: Number(videoData.aid ?? candidate.aid ?? 0),
      cid,
      page: matchedPage?.page ?? 1,
      pageTitle: matchedPage?.part?.trim() || undefined,
      title: String(videoData.title ?? candidate.titleHint ?? bvid).trim(),
      ownerName: String(videoData.owner?.name ?? '').trim(),
      description: String(videoData.desc ?? '').trim().slice(0, MAX_VIDEO_DESC_CHARS) || undefined,
      durationSec: Number(matchedPage?.duration ?? videoData.duration ?? 0),
    }
  }

  private async getWbiKeys(): Promise<WbiKeys | undefined> {
    if (this.wbiKeysCache && Date.now() - this.wbiKeysCache.fetchedAt < WBI_KEY_TTL_MS) {
      return { imgKey: this.wbiKeysCache.imgKey, subKey: this.wbiKeysCache.subKey }
    }
    const nav = await this.fetchJson<{
      data?: { wbi_img?: { img_url?: string; sub_url?: string } }
    }>('https://api.bilibili.com/x/web-interface/nav')
    const extractStem = (url: string) => {
      const fileName = url.slice(url.lastIndexOf('/') + 1)
      const dotIndex = fileName.indexOf('.')
      return dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName
    }
    const imgKey = extractStem(nav?.data?.wbi_img?.img_url ?? '')
    const subKey = extractStem(nav?.data?.wbi_img?.sub_url ?? '')
    if (!imgKey || !subKey) return undefined
    this.wbiKeysCache = { imgKey, subKey, fetchedAt: Date.now() }
    return { imgKey, subKey }
  }

  private async resolveFfmpegBinary(): Promise<string | undefined> {
    const binaryPath = this.config.ffmpegPath.trim() || DEFAULT_FFMPEG_BIN
    if (this.ffmpegAvailableOverride !== undefined) {
      return this.ffmpegAvailableOverride ? binaryPath : undefined
    }
    if (this.ffmpegResolvedCache?.requested === binaryPath && this.ffmpegResolvedCache.resolvedPath) {
      return this.ffmpegResolvedCache.resolvedPath
    }
    const resolvedPath = await resolveUsableFfmpegPath(binaryPath)
    this.ffmpegResolvedCache = { requested: binaryPath, resolvedPath }
    return resolvedPath
  }

  private async isFfmpegAvailable(): Promise<boolean> {
    return Boolean(await this.resolveFfmpegBinary())
  }

  private async fetchFollowingSafeRedirects(
    initialUrl: string,
    referer: string,
  ): Promise<Response | undefined> {
    let currentUrl = initialUrl
    for (let hop = 0; hop <= MAX_SHORT_LINK_REDIRECTS; hop++) {
      await this.assertSafeUrl(currentUrl)
      const response = await this.fetchImpl(currentUrl, {
        method: 'GET',
        headers: this.buildCdnHeaders(referer),
        redirect: 'manual',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => {})
        if (!location || hop === MAX_SHORT_LINK_REDIRECTS) return undefined
        currentUrl = new URL(location, currentUrl).toString()
        continue
      }
      return response
    }
    return undefined
  }

  private async streamDownloadToFile(params: {
    urls: string[]
    destPath: string
    maxBytes: number
    referer: string
  }): Promise<StreamDownloadOutcome> {
    let hasSeenTooLarge = false
    for (const initialUrl of params.urls) {
      try {
        const response = await this.fetchFollowingSafeRedirects(initialUrl, params.referer)
        if (!response || !response.ok) {
          await response?.body?.cancel().catch(() => {})
          continue
        }

        const declaredLen = Number(response.headers.get('content-length') ?? 0)
        if (Number.isFinite(declaredLen) && declaredLen > params.maxBytes) {
          await response.body?.cancel().catch(() => {})
          hasSeenTooLarge = true
          continue
        }

        const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
        if (contentType.includes('text/html') || contentType.includes('application/json')) {
          await response.body?.cancel().catch(() => {})
          continue
        }

        const written = await this.writeResponseStreamBounded(response, params.destPath, params.maxBytes)
        if (written.isOk) return written
        await rm(params.destPath, { force: true }).catch(() => {})
        if (written.reason === 'too_large') {
          return { isOk: false, reason: 'too_large' }
        }
      } catch {
        await rm(params.destPath, { force: true }).catch(() => {})
      }
    }
    return { isOk: false, reason: hasSeenTooLarge ? 'too_large' : 'download_failed' }
  }

  private async writeResponseStreamBounded(
    response: Response,
    destPath: string,
    maxBytes: number,
  ): Promise<StreamDownloadOutcome> {
    if (!response.body) {
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.byteLength === 0) return { isOk: false, reason: 'download_failed' }
      if (buffer.byteLength > maxBytes) return { isOk: false, reason: 'too_large' }
      await new Promise<void>((resolve, reject) => {
        const writeStream = createWriteStream(destPath)
        const onFinish = () => {
          writeStream.off('error', onError)
          resolve()
        }
        const onError = (err: Error) => {
          writeStream.off('finish', onFinish)
          reject(err)
        }
        writeStream.once('error', onError)
        writeStream.once('finish', onFinish)
        writeStream.end(buffer)
      })
      return { isOk: true, sizeBytes: buffer.byteLength }
    }

    const reader = response.body.getReader()
    const writeStream = createWriteStream(destPath)
    let totalBytes = 0
    let writeError: Error | undefined
    writeStream.on('error', (error) => {
      writeError = error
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
          writeStream.destroy()
          return { isOk: false, reason: 'too_large' }
        }
        if (!writeStream.write(value)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              writeStream.off('error', onError)
              resolve()
            }
            const onError = (err: Error) => {
              writeStream.off('drain', onDrain)
              reject(err)
            }
            writeStream.once('drain', onDrain)
            writeStream.once('error', onError)
          })
        }
      }
      await new Promise<void>((resolve, reject) => {
        const onFinish = () => {
          writeStream.off('error', onError)
          resolve()
        }
        const onError = (err: Error) => {
          writeStream.off('finish', onFinish)
          reject(err)
        }
        writeStream.once('finish', onFinish)
        writeStream.once('error', onError)
        writeStream.end()
      })
    } catch {
      writeStream.destroy()
      return { isOk: false, reason: 'download_failed' }
    } finally {
      reader.releaseLock()
    }

    return totalBytes > 0
      ? { isOk: true, sizeBytes: totalBytes }
      : { isOk: false, reason: 'download_failed' }
  }

  private async tryDownloadDashVideo(params: {
    metadata: VideoMetadataInfo
    maxQn: number
    maxBytes: number
    referer: string
    wbiKeys?: WbiKeys
    tmpVideoPath: string
    tmpAudioPath: string
    tmpOutPath: string
    fileName: string
    finalPath: string
  }): Promise<VideoDownloadOutcome | undefined> {
    const endpoint = buildPlayurlEndpoint(
      {
        bvid: params.metadata.bvid,
        cid: params.metadata.cid,
        qn: params.maxQn,
        fnval: FNVAL_DASH,
        fnver: 0,
        fourk: 0,
        try_look: 1,
      },
      params.wbiKeys,
    )
    const dashResp = await this.fetchJson<{
      code?: number
      data?: { dash?: BilibiliDashPayload }
    }>(endpoint, params.referer)

    const selectedDash =
      dashResp?.code === 0 && dashResp.data?.dash
        ? selectDashStreams(
            dashResp.data.dash,
            this.config.maxQuality,
            params.maxBytes,
            params.metadata.durationSec,
          )
        : undefined
    if (!selectedDash) return undefined

    const videoDownload = await this.streamDownloadToFile({
      urls: getStreamUrls(selectedDash.video),
      destPath: params.tmpVideoPath,
      maxBytes: params.maxBytes,
      referer: params.referer,
    })
    if (!videoDownload.isOk) {
      return videoDownload.reason === 'too_large' ? { isOk: false, reason: 'too_large' } : undefined
    }

    const remainingBytes = Math.max(BYTES_PER_KB, params.maxBytes - videoDownload.sizeBytes)
    const audioDownload = await this.streamDownloadToFile({
      urls: getStreamUrls(selectedDash.audio),
      destPath: params.tmpAudioPath,
      maxBytes: remainingBytes,
      referer: params.referer,
    })
    if (!audioDownload.isOk) {
      return audioDownload.reason === 'too_large' ? { isOk: false, reason: 'too_large' } : undefined
    }

    const resolvedFfmpeg =
      (await this.resolveFfmpegBinary()) ?? (this.config.ffmpegPath.trim() || DEFAULT_FFMPEG_BIN)
    await this.muxImpl({
      ffmpegPath: resolvedFfmpeg,
      videoPath: params.tmpVideoPath,
      audioPath: params.tmpAudioPath,
      outputPath: params.tmpOutPath,
    })

    const outStat = await stat(params.tmpOutPath)
    if (outStat.size > params.maxBytes) return { isOk: false, reason: 'too_large' }
    if (!outStat.isFile() || outStat.size <= 0) return undefined

    await rename(params.tmpOutPath, params.finalPath)
    return {
      isOk: true,
      fileName: params.fileName,
      filePath: params.finalPath,
      sizeBytes: outStat.size,
      qualityQn: selectedDash.video.id,
    }
  }

  private async downloadProgressiveVideo(params: {
    metadata: VideoMetadataInfo
    maxQn: number
    maxBytes: number
    referer: string
    wbiKeys?: WbiKeys
    tmpOutPath: string
    fileName: string
    finalPath: string
  }): Promise<VideoDownloadOutcome> {
    // Try high-quality 720P HTML5 progressive MP4 first when allowed, then step down to compact
    // 360P HTML5 progressive MP4 (without `high_quality=1`) so videos stay within `maxBytes`
    // (critical for `agy-cli` `read_file`'s ~20MB video limit when ffmpeg DASH muxing is absent).
    const attempts: Array<{
      label: string
      query: Record<string, string | number>
      fallbackQn: number
    }> = []

    if (params.maxQn >= MAX_PROGRESSIVE_QN) {
      attempts.push({
        label: '720P',
        query: {
          bvid: params.metadata.bvid,
          cid: params.metadata.cid,
          qn: MAX_PROGRESSIVE_QN,
          fnval: FNVAL_PROGRESSIVE,
          fnver: 0,
          fourk: 0,
          platform: 'html5',
          high_quality: 1,
        },
        fallbackQn: MAX_PROGRESSIVE_QN,
      })
    }

    attempts.push({
      label: '360P',
      query: {
        bvid: params.metadata.bvid,
        cid: params.metadata.cid,
        qn: Math.min(params.maxQn, PROGRESSIVE_LOW_QUALITY_QN),
        fnval: FNVAL_PROGRESSIVE,
        fnver: 0,
        fourk: 0,
        platform: 'html5',
      },
      fallbackQn: PROGRESSIVE_LOW_QUALITY_QN,
    })

    let hasSeenTooLarge = false
    let lastFailureReason = 'no_playable_stream'
    const triedPrimaryUrls = new Set<string>()

    for (let index = 0; index < attempts.length; index++) {
      const attempt = attempts[index]
      const hasNextAttempt = index < attempts.length - 1
      const endpoint = buildPlayurlEndpoint(attempt.query, params.wbiKeys)
      const durlResp = await this.fetchJson<{
        code?: number
        data?: {
          quality?: number
          durl?: Array<{ url?: string; backup_url?: string[] | null; size?: number }>
        }
      }>(endpoint, params.referer)

      const firstDurl = durlResp?.code === 0 ? durlResp.data?.durl?.[0] : undefined
      if (!firstDurl?.url) {
        lastFailureReason =
          durlResp && durlResp.code !== 0 ? `playurl_code_${durlResp.code}` : 'no_playable_stream'
        continue
      }

      if (triedPrimaryUrls.has(firstDurl.url)) {
        continue
      }
      triedPrimaryUrls.add(firstDurl.url)

      if (
        typeof firstDurl.size === 'number' &&
        Number.isFinite(firstDurl.size) &&
        firstDurl.size > params.maxBytes
      ) {
        hasSeenTooLarge = true
        if (hasNextAttempt) {
          this.logger?.info?.(
            `Bilibili progressive ${attempt.label} [${params.metadata.bvid}] is ${(firstDurl.size / BYTES_PER_MB).toFixed(1)}MB (> ${(params.maxBytes / BYTES_PER_MB).toFixed(1)}MB limit); stepping down to lower quality`,
          )
          continue
        }
        return { isOk: false, reason: 'too_large' }
      }

      const durlUrls = [
        firstDurl.url,
        ...(Array.isArray(firstDurl.backup_url) ? firstDurl.backup_url : []),
      ].filter((url): url is string => typeof url === 'string' && url.trim().length > 0)

      await rm(params.tmpOutPath, { force: true }).catch(() => {})
      const durlDownload = await this.streamDownloadToFile({
        urls: durlUrls,
        destPath: params.tmpOutPath,
        maxBytes: params.maxBytes,
        referer: params.referer,
      })
      if (!durlDownload.isOk) {
        if (durlDownload.reason === 'too_large') {
          hasSeenTooLarge = true
          if (hasNextAttempt) {
            this.logger?.info?.(
              `Bilibili progressive ${attempt.label} [${params.metadata.bvid}] exceeded ${(params.maxBytes / BYTES_PER_MB).toFixed(1)}MB during download; stepping down to lower quality`,
            )
            continue
          }
          return { isOk: false, reason: 'too_large' }
        }
        lastFailureReason = durlDownload.reason
        continue
      }

      if (!(await hasMp4MagicHeader(params.tmpOutPath))) {
        await rm(params.tmpOutPath, { force: true }).catch(() => {})
        lastFailureReason = 'invalid_mp4_payload'
        continue
      }

      await rename(params.tmpOutPath, params.finalPath)
      return {
        isOk: true,
        fileName: params.fileName,
        filePath: params.finalPath,
        sizeBytes: durlDownload.sizeBytes,
        qualityQn: durlResp?.data?.quality ?? attempt.fallbackQn ?? DEFAULT_PROGRESSIVE_FALLBACK_QN,
      }
    }

    return { isOk: false, reason: hasSeenTooLarge ? 'too_large' : lastFailureReason }
  }

  private async downloadVideoToCache(params: {
    metadata: VideoMetadataInfo
    cacheDir: string
    tmpDir: string
    maxBytes: number
  }): Promise<VideoDownloadOutcome> {
    const { metadata, cacheDir, tmpDir, maxBytes } = params
    const fileName = `${metadata.bvid}_p${metadata.page}.mp4`
    if (!SAFE_CACHE_FILE_REGEX.test(fileName)) {
      return { isOk: false, reason: 'invalid_filename' }
    }
    const finalPath = join(cacheDir, fileName)
    const referer = `https://www.bilibili.com/video/${metadata.bvid}`
    const maxQn = QUALITY_TO_QN[this.config.maxQuality] ?? DEFAULT_MAX_QN
    const token = randomUUID().slice(0, TMP_TOKEN_LENGTH)
    const tmpVideoPath = join(tmpDir, `${fileName}.${token}.video.m4s`)
    const tmpAudioPath = join(tmpDir, `${fileName}.${token}.audio.m4s`)
    const tmpOutPath = join(tmpDir, `${fileName}.${token}.out.mp4`)

    try {
      const wbiKeys = await this.getWbiKeys()
      let dashFailureReason: string | undefined
      if (await this.isFfmpegAvailable()) {
        const dashResult = await this.tryDownloadDashVideo({
          metadata,
          maxQn,
          maxBytes,
          referer,
          wbiKeys,
          tmpVideoPath,
          tmpAudioPath,
          tmpOutPath,
          fileName,
          finalPath,
        })
        if (dashResult?.isOk) return dashResult
        dashFailureReason = dashResult?.reason
        if (dashFailureReason === 'too_large') {
          this.logger?.info?.(
            `Bilibili DASH stream for [${metadata.bvid}] exceeded ${(maxBytes / BYTES_PER_MB).toFixed(1)}MB limit; trying compact progressive fallback`,
          )
        }
        await rm(tmpOutPath, { force: true }).catch(() => {})
      }

      const progressiveResult = await this.downloadProgressiveVideo({
        metadata,
        maxQn,
        maxBytes,
        referer,
        wbiKeys,
        tmpOutPath,
        fileName,
        finalPath,
      })
      if (progressiveResult.isOk) return progressiveResult
      if (dashFailureReason === 'too_large' && progressiveResult.reason !== 'too_large') {
        return { isOk: false, reason: 'too_large' }
      }
      return progressiveResult
    } finally {
      await Promise.allSettled([
        rm(tmpVideoPath, { force: true }),
        rm(tmpAudioPath, { force: true }),
        rm(tmpOutPath, { force: true }),
      ])
    }
  }

  /**
   * Selects relevant locally cached Bilibili videos for a chat turn on demand:
   * - Tier 1 (`required`): video shared in current unread/trigger message or explicitly quoted.
   * - Tier 2 (`required`): video matched by BV/av ID, title/UP主 keywords, or explicit video cues.
   * - Tier 3 (`on_demand`): video shared inside the active working window or last 10 minutes.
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

    const scopeCandidates: Array<{
      entry: BilibiliCachedVideo
      scopeSightings: BilibiliScopeSighting[]
      latestSighting: BilibiliScopeSighting
    }> = []
    for (const entry of this.entries.values()) {
      if (this.isEntryExpired(entry, nowMs)) continue
      const scopeSightings = entry.sightings.filter((item) => item.scopeId === params.scopeId)
      if (scopeSightings.length === 0) continue
      const latestSighting = scopeSightings.reduce((latest, current) =>
        current.sharedAt >= latest.sharedAt ? current : latest,
      )
      scopeCandidates.push({ entry, scopeSightings, latestSighting })
    }
    if (scopeCandidates.length === 0) return []

    const ranked = rankVideosForContext({
      scopeCandidates,
      messages: params.messages,
      unreadMessages: params.unreadMessages,
      currentText: params.currentText,
      quoteId: params.quoteId,
      quoteText: params.quoteText,
      triggerMessageId: params.triggerMessageId,
      nowMs,
    })

    const selected: BilibiliSelectedVideo[] = []
    for (const item of ranked) {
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
    let freedBytes = existing.sizeBytes
    try {
      const filePath = await this.getVideoFilePath(existing)
      const fileStats = await stat(filePath).catch(() => undefined)
      if (fileStats) freedBytes = fileStats.size
      await rm(filePath, { force: true })
    } catch {
      // Ignore missing files
    }
    return freedBytes
  }

  private async enforceCacheSizeBudget(nowMs: number, protectedKey?: string): Promise<number> {
    const maxCacheBytes = Math.max(1, this.config.maxCacheSizeMb) * BYTES_PER_MB
    let totalBytes = 0
    for (const entry of this.entries.values()) {
      totalBytes += entry.sizeBytes
    }
    if (totalBytes <= maxCacheBytes) return 0

    const evictOrder = [...this.entries.values()]
      .filter((entry) => entry.key !== protectedKey)
      .sort((left, right) => left.lastAccessedAt - right.lastAccessedAt)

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
      const isExpired = this.isEntryExpired(entry, nowMs)
      let isMissing = false
      if (!isExpired) {
        try {
          const fileStats = await stat(await this.getVideoFilePath(entry))
          if (!fileStats.isFile() || fileStats.size <= 0) isMissing = true
        } catch {
          isMissing = true
        }
      }
      if (isExpired || isMissing) {
        freedBytes += await this.removeEntry(key)
        removedCount++
      }
    }

    removedCount += await this.enforceCacheSizeBudget(nowMs)
    await this.writeChain.catch(() => {})

    const orphanCleanup = await this.pruneOrphanedCacheFiles(nowMs)
    removedCount += orphanCleanup.removedCount
    freedBytes += orphanCleanup.freedBytes

    await this.flush()
    return { removedCount, freedBytes }
  }

  private async pruneOrphanedCacheFiles(
    nowMs: number,
  ): Promise<{ removedCount: number; freedBytes: number }> {
    let removedCount = 0
    let freedBytes = 0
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
      for (const fileName of dirEntries) {
        if (!fileName.endsWith('.mp4') || isFileReferencedLive(fileName)) continue
        const fullPath = join(cacheDir, fileName)
        const fileStats = await stat(fullPath).catch(() => undefined)
        if (fileStats?.isFile() && !isFileReferencedLive(fileName)) {
          freedBytes += fileStats.size
          await rm(fullPath, { force: true }).catch(() => {})
          removedCount++
        }
      }

      const tmpDir = join(cacheDir, BILIBILI_TMP_SUBDIR)
      const tmpEntries = await readdir(tmpDir).catch(() => [])
      for (const fileName of tmpEntries) {
        const fullPath = join(tmpDir, fileName)
        const fileStats = await stat(fullPath).catch(() => undefined)
        if (fileStats && nowMs - fileStats.mtimeMs > STALE_TMP_AGE_MS) {
          await rm(fullPath, { force: true }).catch(() => {})
        }
      }
    } catch {
      // Cache directory does not exist yet
    }
    return { removedCount, freedBytes }
  }

  /** Removes a scope's sightings from all cached entries (used when clearing a group workspace). */
  async clearScopeSightings(scopeId: string): Promise<void> {
    await this.ensureLoaded()
    let isModified = false
    for (const entry of this.entries.values()) {
      const filtered = entry.sightings.filter((item) => item.scopeId !== scopeId)
      if (filtered.length !== entry.sightings.length) {
        entry.sightings = filtered
        isModified = true
      }
    }
    if (isModified) {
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
    return list.sort((left, right) => right.lastAccessedAt - left.lastAccessedAt)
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
