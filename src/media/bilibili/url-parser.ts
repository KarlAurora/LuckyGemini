import type { BilibiliCachedVideo, BilibiliLinkCandidate, ExtractedCardLink } from './types.js'

export const ALLOWED_SHORT_HOSTS = new Set(['b23.tv', 'bili2233.cn', 'b22.top'])
export const MAX_LINKS_PER_MESSAGE = 3
export const BVID_EXACT_REGEX = /^BV[0-9A-Za-z]{10}$/
export const BVID_INLINE_REGEX = /\b(BV[0-9A-Za-z]{10})\b/

const MAX_BILIBILI_PAGE = 500
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_MINUTE = 60
const ESCAPED_SLASH_REGEX = /\\\//g
const HTML_AMP_REGEX = /&amp;/g
const HTTP_SCHEME_REGEX = /^https?:\/\//i
const TRAILING_URL_PUNCT_REGEX =
  /[),.;!?'"\u3002\uff0c\uff1b\uff01\uff1f\u300b\u300d\u3011\u3015\])>]+$/
const MINIAPP_PREFIX_REGEX = /^pages\/video\/video\?/i
const DIGITS_ONLY_REGEX = /^\d+$/
const BV_PATH_REGEX = /\/(?:s\/)?video\/(BV[0-9A-Za-z]{10})(?:\/|$)/
const AV_PATH_REGEX = /\/(?:s\/)?video\/av(\d+)(?:\/|$)/i
const SHORT_BV_PATH_REGEX = /^\/(BV[0-9A-Za-z]{10})(?:\/|$)/
const SHORT_AV_PATH_REGEX = /^\/av(\d+)(?:\/|$)/i
const SHORT_CODE_PATH_REGEX = /^\/([0-9A-Za-z]{4,24})(?:\/|$)/
const URL_SCAN_REGEX =
  /(?:https?:\/\/)?(?:(?:www|m)\.)?(?:bilibili\.com\/[^\s"'<>\]）)】]+|(?:b23\.tv|bili2233\.cn|b22\.top)\/[0-9A-Za-z/?=&_%#-]+)/gi
const MINIAPP_VIDEO_PATH_REGEX = /pages\/video\/video\?[^\s"'<>\]）)】]+/gi

interface LinkMeta {
  titleHint?: string
  source?: string
}

function normalizeHttpUrl(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(ESCAPED_SLASH_REGEX, '/')
    .replace(HTML_AMP_REGEX, '&')
    .replace(TRAILING_URL_PUNCT_REGEX, '')
  if (!cleaned) return ''
  return HTTP_SCHEME_REGEX.test(cleaned) ? cleaned : `https://${cleaned}`
}

function parsePageNumber(rawPage: string | null): number {
  if (!rawPage) return 1
  const numeric = Number.parseInt(rawPage, 10)
  return Number.isInteger(numeric) && numeric >= 1 && numeric <= MAX_BILIBILI_PAGE ? numeric : 1
}

function buildBvidCandidate(
  bvid: string,
  page: number,
  rawUrl: string,
  meta: LinkMeta,
): BilibiliLinkCandidate {
  return {
    kind: 'bvid',
    bvid,
    page,
    rawUrl,
    dedupeKey: `${bvid}:p${page}`,
    titleHint: meta.titleHint,
    source: meta.source,
  }
}

function buildAidCandidate(
  aidRaw: string,
  page: number,
  rawUrl: string,
  meta: LinkMeta,
): BilibiliLinkCandidate | undefined {
  const aid = Number.parseInt(aidRaw, 10)
  if (!Number.isSafeInteger(aid) || aid <= 0) return undefined
  return {
    kind: 'aid',
    aid,
    page,
    rawUrl,
    dedupeKey: `av${aid}:p${page}`,
    titleHint: meta.titleHint,
    source: meta.source,
  }
}

function parseMiniappVideoPath(trimmed: string, meta: LinkMeta): BilibiliLinkCandidate | undefined {
  const query = trimmed.slice(trimmed.indexOf('?') + 1)
  const params = new URLSearchParams(query)
  const bvid = params.get('bvid')?.trim()
  const aidRaw = params.get('avid') ?? params.get('aid')
  const page = parsePageNumber(params.get('p') ?? params.get('page'))
  const pageQuery = page > 1 ? `?p=${page}` : ''

  if (bvid && BVID_EXACT_REGEX.test(bvid)) {
    return buildBvidCandidate(bvid, page, `https://www.bilibili.com/video/${bvid}${pageQuery}`, meta)
  }
  if (aidRaw && DIGITS_ONLY_REGEX.test(aidRaw)) {
    return buildAidCandidate(aidRaw, page, `https://www.bilibili.com/video/av${aidRaw}${pageQuery}`, meta)
  }
  return undefined
}

function parseShortHostPath(
  host: string,
  pathname: string,
  page: number,
  fullUrl: string,
  meta: LinkMeta,
): BilibiliLinkCandidate | undefined {
  const shortBvMatch = pathname.match(SHORT_BV_PATH_REGEX)
  if (shortBvMatch) {
    return buildBvidCandidate(shortBvMatch[1], page, fullUrl, meta)
  }
  const shortAvMatch = pathname.match(SHORT_AV_PATH_REGEX)
  if (shortAvMatch) {
    return buildAidCandidate(shortAvMatch[1], page, fullUrl, meta)
  }
  const shortCodeMatch = pathname.match(SHORT_CODE_PATH_REGEX)
  if (!shortCodeMatch) return undefined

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

/** Checks whether a hostname belongs to official Bilibili web/API or short-link domains. */
export function isAllowedBilibiliHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === 'bilibili.com' || lower.endsWith('.bilibili.com') || ALLOWED_SHORT_HOSTS.has(lower)
}

/**
 * Parses a single URL or QQ mini-program path into a normalized `BilibiliLinkCandidate`.
 */
export function parseBilibiliUrl(
  rawInput: string,
  meta: LinkMeta = {},
): BilibiliLinkCandidate | undefined {
  const trimmed = rawInput.trim().replace(ESCAPED_SLASH_REGEX, '/').replace(HTML_AMP_REGEX, '&')
  if (!trimmed) return undefined

  if (MINIAPP_PREFIX_REGEX.test(trimmed)) {
    return parseMiniappVideoPath(trimmed, meta)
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
  const fullUrl = parsed.toString()

  const queryBvid = parsed.searchParams.get('bvid')?.trim()
  if (queryBvid && BVID_EXACT_REGEX.test(queryBvid)) {
    return buildBvidCandidate(queryBvid, page, fullUrl, meta)
  }

  const bvPathMatch = parsed.pathname.match(BV_PATH_REGEX)
  if (bvPathMatch) {
    return buildBvidCandidate(bvPathMatch[1], page, fullUrl, meta)
  }

  const avPathMatch = parsed.pathname.match(AV_PATH_REGEX)
  if (avPathMatch) {
    return buildAidCandidate(avPathMatch[1], page, fullUrl, meta)
  }

  if (ALLOWED_SHORT_HOSTS.has(host)) {
    return parseShortHostPath(host, parsed.pathname, page, fullUrl, meta)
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
  const seenKeys = new Set<string>()
  const results: BilibiliLinkCandidate[] = []

  const pushCandidate = (candidate: BilibiliLinkCandidate | undefined) => {
    if (!candidate || results.length >= limit || seenKeys.has(candidate.dedupeKey)) return
    seenKeys.add(candidate.dedupeKey)
    results.push(candidate)
  }

  for (const cardLink of sources.cardLinks ?? []) {
    pushCandidate(
      parseBilibiliUrl(cardLink.url, {
        titleHint: cardLink.title,
        source: cardLink.source,
      }),
    )
  }

  const textBlocks = [
    { text: sources.text, source: undefined },
    { text: sources.quoteText, source: '引用消息' },
    { text: sources.forwardTranscript, source: '合并转发' },
  ]

  for (const block of textBlocks) {
    if (!block.text || results.length >= limit) continue
    for (const match of block.text.matchAll(URL_SCAN_REGEX)) {
      pushCandidate(parseBilibiliUrl(match[0], { source: block.source }))
      if (results.length >= limit) break
    }
    for (const match of block.text.matchAll(MINIAPP_VIDEO_PATH_REGEX)) {
      pushCandidate(parseBilibiliUrl(match[0], { source: block.source }))
      if (results.length >= limit) break
    }
  }

  return results
}

function formatDurationClock(durationSec: number): string {
  const totalSec = Math.max(0, Math.round(durationSec))
  const hours = Math.floor(totalSec / SECONDS_PER_HOUR)
  const minutes = Math.floor((totalSec % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)
  const seconds = totalSec % SECONDS_PER_MINUTE
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`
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
