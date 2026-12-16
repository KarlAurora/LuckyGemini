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
  maxVideoSizeMb: 18,
  maxVideoDurationMinutes: 15,
  maxCacheSizeMb: 1024,
  maxVideosPerTurn: 2,
  parseWaitTimeoutMs: 20_000,
  sessdata: '',
  ffmpegPath: 'ffmpeg',
}

/** Lightweight card/link record extracted from Satori JSON/XML/share/anchor elements. */
export interface ExtractedCardLink {
  url: string
  title?: string
  source?: string
  /** True when a verified Bilibili mini-program/Ark card carried a title but no URL/BV ID. */
  isBilibiliTitleFallback?: boolean
}

/** Candidate Bilibili video link parsed from chat text or QQ mini-program cards. */
export interface BilibiliLinkCandidate {
  kind: 'bvid' | 'aid' | 'short' | 'title_search'
  bvid?: string
  aid?: number
  page: number
  rawUrl: string
  dedupeKey: string
  titleHint?: string
  titleQuery?: string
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

/** DASH stream container returned by Bilibili playurl APIs. */
export interface BilibiliDashPayload {
  video?: BilibiliDashStream[]
  audio?: BilibiliDashStream[]
}

/** Internal persisted index payload for `<dataDir>/bilibili-cache/index.json`. */
export interface PersistedBilibiliIndex {
  version: 1
  entries: Record<string, BilibiliCachedVideo>
}

/** Normalized Bilibili video metadata returned by `/x/web-interface/view`. */
export interface VideoMetadataInfo {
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

/** Injectable fetch function type for Bilibili API & CDN requests. */
export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

/** Injectable ffmpeg DASH muxer function type. */
export type MuxLike = (params: {
  ffmpegPath: string
  videoPath: string
  audioPath: string
  outputPath: string
}) => Promise<void>

/** Constructor options for `BilibiliVideoCache`. */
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
