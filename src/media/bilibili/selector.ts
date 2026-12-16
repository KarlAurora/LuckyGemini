import type { WorkingMessage } from '../../memory/types.js'
import { MS_PER_MINUTE } from '../../utils/math.js'
import type { BilibiliCachedVideo, BilibiliScopeSighting } from './types.js'
import { BVID_INLINE_REGEX } from './url-parser.js'

const RECENT_CONTEXT_WINDOW_MS = 10 * MS_PER_MINUTE
const NON_ALNUM_UNICODE_REGEX = /[^\p{L}\p{N}]+/gu
const WHITESPACE_SPLIT_REGEX = /\s+/
const NON_CJK_REGEX = /[^\u4e00-\u9fff]/g
const VIDEO_REF_CUE_REGEX =
  /视频|b站|B站|bilibili|哔哩哔哩|小破站|up主|UP主|bv号|BV号|这个片|那个片|刚才那个|上面那个|前面那个|看下|看看|讲了啥|讲了什么|说了啥|说了什么|什么内容|总结|评价|画质|bgm|BGM|开头|结尾|弹幕|切片|第几秒|几分几秒|里面那个/i

const SCORE_BVID_MATCH = 100
const SCORE_AID_MATCH = 95
const SCORE_OWNER_MATCH = 35
const SCORE_TOKEN_MAX = 25
const SCORE_TOKEN_PER_CHAR = 4
const MIN_TOKEN_LENGTH = 2
const CJK_FALLBACK_THRESHOLD = 20
const CJK_MIN_TITLE_LENGTH = 4
const CJK_CHUNK_LENGTH = 3
const CJK_CHUNK_STEP = 2
const CJK_CHUNK_SCORE = 18
const CJK_CHUNK_MAX_SCORE = 40

const PRIORITY_EXPLICIT = 4
const PRIORITY_KEYWORD = 3
const PRIORITY_CUE = 2
const PRIORITY_RECENT = 1

const SCORE_QUOTED = 1000
const SCORE_DIRECT = 950
const MIN_KEYWORD_MATCH_SCORE = 18
const SCORE_CUE_IN_WINDOW = 40
const SCORE_CUE_OUTSIDE_WINDOW = 15
const SCORE_CUE_RECENT_BONUS = 20
const SCORE_RECENT_VERY_FRESH = 20
const SCORE_RECENT_IN_WINDOW = 10

/** Scored cached video candidate before disk availability verification. */
export interface ScoredBilibiliCandidate {
  entry: BilibiliCachedVideo
  latestSighting: BilibiliScopeSighting
  priority: number
  score: number
  inspectionMode: 'required' | 'on_demand'
  reason: 'direct' | 'quoted' | 'referenced' | 'recent_context'
}

function extractMatchTokens(text: string): string[] {
  const cleaned = text.toLowerCase().replace(NON_ALNUM_UNICODE_REGEX, ' ').trim()
  if (!cleaned) return []
  const tokens: string[] = []
  for (const piece of cleaned.split(WHITESPACE_SPLIT_REGEX)) {
    if (piece.length >= MIN_TOKEN_LENGTH) tokens.push(piece)
  }
  return [...new Set(tokens)]
}

/** Computes a relevance score between `queryText` and a cached video's ID, author, and title. */
export function computeKeywordMatchScore(queryText: string, entry: BilibiliCachedVideo): number {
  const lowerQuery = queryText.toLowerCase()
  if (lowerQuery.includes(entry.bvid.toLowerCase())) return SCORE_BVID_MATCH
  if (entry.aid > 0 && lowerQuery.includes(`av${entry.aid}`)) return SCORE_AID_MATCH

  let score = 0
  if (
    entry.ownerName &&
    entry.ownerName.length >= MIN_TOKEN_LENGTH &&
    lowerQuery.includes(entry.ownerName.toLowerCase())
  ) {
    score += SCORE_OWNER_MATCH
  }

  for (const token of extractMatchTokens(entry.title)) {
    if (lowerQuery.includes(token)) {
      score += Math.min(SCORE_TOKEN_MAX, token.length * SCORE_TOKEN_PER_CHAR)
    }
  }

  const cjkTitle = entry.title.replace(NON_CJK_REGEX, '')
  if (cjkTitle.length >= CJK_MIN_TITLE_LENGTH && score < CJK_FALLBACK_THRESHOLD) {
    let matchedChunks = 0
    for (let index = 0; index <= cjkTitle.length - CJK_CHUNK_LENGTH; index += CJK_CHUNK_STEP) {
      if (queryText.includes(cjkTitle.slice(index, index + CJK_CHUNK_LENGTH))) {
        matchedChunks++
      }
    }
    if (matchedChunks > 0) {
      score += Math.min(CJK_CHUNK_MAX_SCORE, matchedChunks * CJK_CHUNK_SCORE)
    }
  }

  return score
}

function scoreSingleVideoCandidate(params: {
  entry: BilibiliCachedVideo
  scopeSightings: BilibiliScopeSighting[]
  latestSighting: BilibiliScopeSighting
  quoteId?: string
  unreadMessageIds: Set<string>
  workingMessageIds: Set<string>
  earliestWorkingTs: number
  unreadText: string
  hasVideoCue: boolean
  directBvidMatch?: string
  nowMs: number
}): ScoredBilibiliCandidate | undefined {
  const { entry, scopeSightings, latestSighting } = params

  const isQuoted = Boolean(
    params.quoteId && scopeSightings.some((item) => item.messageId === params.quoteId),
  )
  if (isQuoted) {
    return {
      entry,
      latestSighting,
      priority: PRIORITY_EXPLICIT,
      score: SCORE_QUOTED,
      inspectionMode: 'required',
      reason: 'quoted',
    }
  }

  const isDirectMessage =
    scopeSightings.some((item) => item.messageId && params.unreadMessageIds.has(item.messageId)) ||
    (params.directBvidMatch !== undefined && entry.bvid.toLowerCase() === params.directBvidMatch)
  if (isDirectMessage) {
    return {
      entry,
      latestSighting,
      priority: PRIORITY_EXPLICIT,
      score: SCORE_DIRECT,
      inspectionMode: 'required',
      reason: 'direct',
    }
  }

  const keywordScore = params.unreadText ? computeKeywordMatchScore(params.unreadText, entry) : 0
  if (keywordScore >= MIN_KEYWORD_MATCH_SCORE) {
    return {
      entry,
      latestSighting,
      priority: PRIORITY_KEYWORD,
      score: keywordScore,
      inspectionMode: 'required',
      reason: 'referenced',
    }
  }

  const isInWorkingWindow =
    scopeSightings.some((item) => item.messageId && params.workingMessageIds.has(item.messageId)) ||
    latestSighting.sharedAt >= params.earliestWorkingTs
  const isVeryRecent = params.nowMs - latestSighting.sharedAt <= RECENT_CONTEXT_WINDOW_MS

  if (params.hasVideoCue) {
    return {
      entry,
      latestSighting,
      priority: PRIORITY_CUE,
      score:
        (isInWorkingWindow ? SCORE_CUE_IN_WINDOW : SCORE_CUE_OUTSIDE_WINDOW) +
        (isVeryRecent ? SCORE_CUE_RECENT_BONUS : 0),
      inspectionMode: 'required',
      reason: 'referenced',
    }
  }

  if (isInWorkingWindow || isVeryRecent) {
    return {
      entry,
      latestSighting,
      priority: PRIORITY_RECENT,
      score: isVeryRecent ? SCORE_RECENT_VERY_FRESH : SCORE_RECENT_IN_WINDOW,
      inspectionMode: 'on_demand',
      reason: 'recent_context',
    }
  }

  return undefined
}

/**
 * Ranks non-expired cached Bilibili videos sighted in `scopeId` by explicit quote, direct share,
 * keyword match, video cue, and recent working-window presence.
 */
export function rankVideosForContext(params: {
  scopeCandidates: Array<{
    entry: BilibiliCachedVideo
    scopeSightings: BilibiliScopeSighting[]
    latestSighting: BilibiliScopeSighting
  }>
  messages: WorkingMessage[]
  unreadMessages?: WorkingMessage[]
  currentText?: string
  quoteId?: string
  quoteText?: string
  triggerMessageId?: string
  nowMs: number
}): ScoredBilibiliCandidate[] {
  const unreadList = params.unreadMessages ?? []
  const unreadMessageIds = new Set(unreadList.map((message) => message.id).filter(Boolean))
  if (params.triggerMessageId) unreadMessageIds.add(params.triggerMessageId)

  const workingMessageIds = new Set(params.messages.map((message) => message.id).filter(Boolean))
  const earliestWorkingTs =
    params.messages.length > 0
      ? params.messages.reduce((min, message) => Math.min(min, message.timestamp), Infinity)
      : Infinity

  const unreadText = [
    params.currentText ?? '',
    params.quoteText ?? '',
    ...unreadList.map((message) => message.content),
  ]
    .filter(Boolean)
    .join('\n')

  const hasVideoCue = VIDEO_REF_CUE_REGEX.test(unreadText)
  const directBvidMatch = unreadText.match(BVID_INLINE_REGEX)?.[1]?.toLowerCase()

  const scored: ScoredBilibiliCandidate[] = []
  for (const candidate of params.scopeCandidates) {
    const result = scoreSingleVideoCandidate({
      ...candidate,
      quoteId: params.quoteId,
      unreadMessageIds,
      workingMessageIds,
      earliestWorkingTs,
      unreadText,
      hasVideoCue,
      directBvidMatch,
      nowMs: params.nowMs,
    })
    if (result) scored.push(result)
  }

  return scored.sort((left, right) => {
    if (right.priority !== left.priority) return right.priority - left.priority
    if (right.score !== left.score) return right.score - left.score
    return right.latestSighting.sharedAt - left.latestSighting.sharedAt
  })
}
