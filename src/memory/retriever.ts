import { clamp } from '../utils/math.js'
import { classifyClarity, computeRetrievability } from './forgetting.js'
import type {
  GroupMemoryState,
  MemberProfile,
  MemoryNode,
  MemoryRecallResult,
  MemorySystemConfig,
  RecalledMemoryItem,
} from './types.js'

const LATIN_TOKEN_RE = /[a-z0-9_+#.-]{2,}/g
const CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g
const MAX_CJK_FULL_RUN_LENGTH = 4
const MIN_SUBSTRING_MATCH_LENGTH = 2
const DEFAULT_TOKEN_IDF = 1.5
const ENTITY_SUBSTRING_BONUS = 0.2
const PARTICIPANT_ID_BONUS = 0.25
const MAX_ENTITY_BONUS = 0.4
const DORMANT_CUE_THRESHOLD = 0.32
const MIN_LEXICAL_RELEVANCE = 0.06
const PARTICIPANT_FALLBACK_IMPORTANCE = 7
const PARTICIPANT_FALLBACK_RETRIEVABILITY = 0.5
const IMPORTANCE_SCALE = 10
const SALIENCE_AROUSAL_WEIGHT = 0.7
const SALIENCE_VALENCE_WEIGHT = 0.3
const WEIGHT_LEXICAL = 0.44
const WEIGHT_PARTICIPANT = 0.22
const WEIGHT_RETRIEVABILITY = 0.16
const WEIGHT_IMPORTANCE = 0.12
const WEIGHT_SALIENCE = 0.06
const PINNED_SCORE_BONUS = 0.15
const SPREADING_SEED_COUNT = 3
const SPREADING_EXISTING_BONUS = 0.12
const SPREADING_DISCOVERY_DECAY = 0.65
const MIN_CHAR_BUDGET = 200
const MAX_RECALLED_PROFILES = 6
const MAX_GROUP_CULTURE_NOTES = 6

const STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'and', 'or', 'for', 'to', 'of', 'in', 'a', 'an', 'it', 'that', 'this',
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '就', '都', '也', '和', '与', '吗', '呢', '吧', '啊', '呀', '哦', '嗯',
])

/**
 * Lightweight bilingual tokenizer (Latin words + CJK bigrams/unigrams) requiring zero native deps.
 */
function tokenizeText(text: string): string[] {
  const normalized = text.toLowerCase().trim()
  if (!normalized) return []
  const tokens: string[] = []

  const latinMatches = normalized.match(LATIN_TOKEN_RE) ?? []
  for (const word of latinMatches) {
    if (!STOP_WORDS.has(word)) tokens.push(word)
  }

  const cjkRuns = normalized.match(CJK_RUN_RE) ?? []
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) tokens.push(run)
      continue
    }
    for (let index = 0; index < run.length - 1; index++) {
      tokens.push(run.slice(index, index + 2))
    }
    if (run.length <= MAX_CJK_FULL_RUN_LENGTH) {
      tokens.push(run)
    }
  }

  return tokens
}

const summaryTokenCache = new WeakMap<MemoryNode, { summary: string; tokens: Set<string> }>()

/**
 * Tokenizes a bilingual string into a deduplicated token set.
 */
export function tokenizeTextToSet(text: string): Set<string> {
  return new Set(tokenizeText(text))
}

/**
 * Computes Jaccard similarity in `[0, 1]` between two precomputed token sets.
 */
export function computeTokenSetOverlap(
  firstTokens: ReadonlySet<string>,
  secondTokens: ReadonlySet<string>,
): number {
  if (firstTokens.size === 0 || secondTokens.size === 0) return 0
  const [smaller, larger] =
    firstTokens.size <= secondTokens.size ? [firstTokens, secondTokens] : [secondTokens, firstTokens]
  let intersectionCount = 0
  for (const token of smaller) {
    if (larger.has(token)) intersectionCount++
  }
  const unionCount = firstTokens.size + secondTokens.size - intersectionCount
  return intersectionCount / unionCount
}

/**
 * Returns a WeakMap-cached token set for `memory.summary`, automatically invalidating if `summary` mutates.
 */
export function getMemorySummaryTokenSet(memory: MemoryNode): Set<string> {
  const cached = summaryTokenCache.get(memory)
  if (cached && cached.summary === memory.summary) {
    return cached.tokens
  }
  const tokens = tokenizeTextToSet(memory.summary)
  summaryTokenCache.set(memory, { summary: memory.summary, tokens })
  return tokens
}

/**
 * Computes Jaccard token-overlap similarity in `[0, 1]` between two bilingual strings.
 */
export function computeTokenOverlapSimilarity(firstText: string, secondText: string): number {
  return computeTokenSetOverlap(tokenizeTextToSet(firstText), tokenizeTextToSet(secondText))
}

function buildMemorySearchableText(
  memory: MemoryNode,
  profiles: Record<string, MemberProfile>,
): string {
  const identityTokens: string[] = []
  for (const userId of memory.participants) {
    if (!userId) continue
    identityTokens.push(userId)
    const profile = profiles[userId]
    if (profile) {
      if (profile.displayName) identityTokens.push(profile.displayName)
      if (profile.userNick) identityTokens.push(profile.userNick)
      if (profile.groupNick) identityTokens.push(profile.groupNick)
      if (profile.aliases.length > 0) identityTokens.push(...profile.aliases)
    }
  }
  return `${memory.summary} ${memory.gist} ${memory.entities.join(' ')} ${memory.participantNames.join(' ')} ${identityTokens.join(' ')}`
}

function scoreLexicalMatch(
  queryTokens: Set<string>,
  normalizedQueryText: string,
  memory: MemoryNode,
  memoryTokens: ReadonlySet<string>,
  idfMap: Map<string, number>,
): number {
  if (queryTokens.size === 0 || memoryTokens.size === 0) return 0

  let matchedWeight = 0
  let totalQueryWeight = 0

  for (const token of queryTokens) {
    const idf = idfMap.get(token) ?? DEFAULT_TOKEN_IDF
    totalQueryWeight += idf
    if (memoryTokens.has(token)) {
      matchedWeight += idf
    }
  }

  // Direct entity or QQ participant ID exact substring boost against the raw lowercase query
  let entityBonus = 0
  for (const entity of memory.entities) {
    const lowerEntity = entity.toLowerCase().trim()
    if (lowerEntity.length >= MIN_SUBSTRING_MATCH_LENGTH && normalizedQueryText.includes(lowerEntity)) {
      entityBonus += ENTITY_SUBSTRING_BONUS
    }
  }
  for (const userId of memory.participants) {
    const lowerUserId = userId.toLowerCase().trim()
    if (lowerUserId.length >= MIN_SUBSTRING_MATCH_LENGTH && queryTokens.has(lowerUserId)) {
      entityBonus += PARTICIPANT_ID_BONUS
    }
  }

  const baseScore = matchedWeight / totalQueryWeight
  return Math.min(1, baseScore + Math.min(MAX_ENTITY_BONUS, entityBonus))
}

function buildDocTokensAndIdfMap(
  memories: MemoryNode[],
  profiles: Record<string, MemberProfile>,
): { docTokensById: Map<string, Set<string>>; idfMap: Map<string, number> } {
  const docTokensById = new Map<string, Set<string>>()
  const docFreq = new Map<string, number>()
  const totalDocs = Math.max(1, memories.length)
  for (const memory of memories) {
    const uniqueTokens = tokenizeTextToSet(buildMemorySearchableText(memory, profiles))
    docTokensById.set(memory.id, uniqueTokens)
    for (const token of uniqueTokens) {
      docFreq.set(token, (docFreq.get(token) ?? 0) + 1)
    }
  }
  const idfMap = new Map<string, number>()
  for (const [token, count] of docFreq) {
    idfMap.set(token, Math.log((totalDocs + 1) / (count + 1)) + 1)
  }
  return { docTokensById, idfMap }
}

function scoreCandidateMemories(params: {
  candidates: MemoryNode[]
  docTokensById: Map<string, Set<string>>
  queryTokens: Set<string>
  normalizedQueryText: string
  activeUserSet: Set<string>
  idfMap: Map<string, number>
  config: MemorySystemConfig
  nowMs: number
}): { scored: RecalledMemoryItem[]; byId: Map<string, RecalledMemoryItem> } {
  const scored: RecalledMemoryItem[] = []
  const byId = new Map<string, RecalledMemoryItem>()
  const emptyTokens: ReadonlySet<string> = new Set()

  for (const memory of params.candidates) {
    const retrievability = computeRetrievability(
      memory,
      params.nowMs,
      params.config.forgettingRateMultiplier,
    )
    const clarity = classifyClarity(retrievability, params.config)
    if (clarity === 'forgotten') continue

    const lexical = scoreLexicalMatch(
      params.queryTokens,
      params.normalizedQueryText,
      memory,
      params.docTokensById.get(memory.id) ?? emptyTokens,
      params.idfMap,
    )
    const isCueReactivated = clarity === 'dormant'
    if (isCueReactivated && lexical < DORMANT_CUE_THRESHOLD) continue

    const participantHit = memory.participants.some((userId) => params.activeUserSet.has(userId)) ? 1 : 0
    const hasHighImportanceParticipantMatch =
      participantHit > 0 &&
      memory.importance >= PARTICIPANT_FALLBACK_IMPORTANCE &&
      retrievability >= PARTICIPANT_FALLBACK_RETRIEVABILITY

    if (
      !memory.isPinned &&
      !isCueReactivated &&
      params.queryTokens.size > 0 &&
      lexical < MIN_LEXICAL_RELEVANCE &&
      !hasHighImportanceParticipantMatch
    ) {
      continue
    }

    const importanceNorm = clamp(memory.importance / IMPORTANCE_SCALE, 0, 1)
    const salienceNorm = Math.min(
      1,
      memory.emotionalArousal * SALIENCE_AROUSAL_WEIGHT +
        Math.abs(memory.emotionalValence) * SALIENCE_VALENCE_WEIGHT,
    )

    const score =
      lexical * WEIGHT_LEXICAL +
      participantHit * WEIGHT_PARTICIPANT +
      retrievability * WEIGHT_RETRIEVABILITY +
      importanceNorm * WEIGHT_IMPORTANCE +
      salienceNorm * WEIGHT_SALIENCE +
      (memory.isPinned ? PINNED_SCORE_BONUS : 0)

    const recalledItem: RecalledMemoryItem = {
      memory,
      clarity,
      retrievability,
      score,
      isCueReactivated,
    }
    scored.push(recalledItem)
    byId.set(memory.id, recalledItem)
  }

  return { scored, byId }
}

function applySpreadingActivation(params: {
  scored: RecalledMemoryItem[]
  byId: Map<string, RecalledMemoryItem>
  candidateById: Map<string, MemoryNode>
  config: MemorySystemConfig
  nowMs: number
}): void {
  params.scored.sort((a, b) => b.score - a.score)
  const topSeeds = params.scored.slice(0, SPREADING_SEED_COUNT)

  for (const seed of topSeeds) {
    for (const relatedId of seed.memory.relatedIds) {
      const existing = params.byId.get(relatedId)
      if (existing) {
        existing.score += SPREADING_EXISTING_BONUS
        continue
      }
      const target = params.candidateById.get(relatedId)
      if (!target) continue
      const retrievability = computeRetrievability(
        target,
        params.nowMs,
        params.config.forgettingRateMultiplier,
      )
      const clarity = classifyClarity(retrievability, params.config)
      if (clarity === 'forgotten' || clarity === 'dormant') continue

      const spreadItem: RecalledMemoryItem = {
        memory: target,
        clarity,
        retrievability,
        score: seed.score * SPREADING_DISCOVERY_DECAY,
        isCueReactivated: false,
      }
      params.scored.push(spreadItem)
      params.byId.set(relatedId, spreadItem)
    }
  }
}

function selectWithinBudget(
  scored: RecalledMemoryItem[],
  config: MemorySystemConfig,
): {
  vivid: RecalledMemoryItem[]
  hazy: RecalledMemoryItem[]
  reactivated: RecalledMemoryItem[]
} {
  const vivid: RecalledMemoryItem[] = []
  const hazy: RecalledMemoryItem[] = []
  const reactivated: RecalledMemoryItem[] = []

  let usedChars = 0
  let totalSelected = 0
  const maxItems = Math.max(1, config.maxRecalledMemories)
  const charBudget = Math.max(MIN_CHAR_BUDGET, config.memoryPromptCharBudget)

  for (const recalledItem of scored) {
    if (totalSelected >= maxItems) break
    const rawText = recalledItem.clarity === 'hazy' ? recalledItem.memory.gist : recalledItem.memory.summary
    const remainingBudget = charBudget - usedChars
    if (remainingBudget <= 0) break

    let itemToSelect = recalledItem
    let effectiveLen = rawText.length

    if (effectiveLen > remainingBudget) {
      if (totalSelected > 0) continue
      // Enforce budget even on the first selected memory by truncating a shallow copy
      const truncatedText =
        remainingBudget > 3 ? `${rawText.slice(0, remainingBudget - 3)}...` : rawText.slice(0, remainingBudget)
      itemToSelect = {
        ...recalledItem,
        memory:
          recalledItem.clarity === 'hazy'
            ? { ...recalledItem.memory, gist: truncatedText }
            : { ...recalledItem.memory, summary: truncatedText },
      }
      effectiveLen = truncatedText.length
    }

    usedChars += effectiveLen
    totalSelected++

    if (itemToSelect.isCueReactivated) {
      reactivated.push(itemToSelect)
    } else if (itemToSelect.clarity === 'vivid') {
      vivid.push(itemToSelect)
    } else {
      hazy.push(itemToSelect)
    }
  }

  return { vivid, hazy, reactivated }
}

function selectActiveProfiles(
  profilesById: Record<string, MemberProfile>,
  activeUserIds: string[],
): MemberProfile[] {
  const profiles: MemberProfile[] = []
  const seenUsers = new Set<string>()
  for (const userId of activeUserIds) {
    if (seenUsers.has(userId)) continue
    seenUsers.add(userId)
    const profile = profilesById[userId]
    if (profile) profiles.push(profile)
  }
  profiles.sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.familiarity - a.familiarity)
  return profiles.slice(0, MAX_RECALLED_PROFILES)
}

/**
 * Retrieves relevant vivid, hazy, and cue-reactivated dormant memories plus active member
 * profiles from a single group workspace using TF-IDF lexical matching, participant overlap,
 * Ebbinghaus retrievability, and 1-hop spreading activation.
 */
export function retrieveGroupMemories(params: {
  state: GroupMemoryState
  queryText: string
  activeUserIds: string[]
  config: MemorySystemConfig
  nowMs?: number
}): MemoryRecallResult {
  const nowMs = params.nowMs ?? Date.now()
  const { state, queryText, activeUserIds, config } = params
  const activeUserSet = new Set(activeUserIds)

  const candidates = state.memories.filter((memory) => !memory.supersededBy)
  const candidateById = new Map<string, MemoryNode>(candidates.map((memory) => [memory.id, memory]))
  const normalizedQueryText = queryText.toLowerCase().trim()
  const queryTokens = tokenizeTextToSet(queryText)
  // Tokenize each candidate memory ONCE and share across IDF construction + lexical scoring.
  const { docTokensById, idfMap } = buildDocTokensAndIdfMap(candidates, state.profiles)

  const { scored, byId } = scoreCandidateMemories({
    candidates,
    docTokensById,
    queryTokens,
    normalizedQueryText,
    activeUserSet,
    idfMap,
    config,
    nowMs,
  })

  applySpreadingActivation({ scored, byId, candidateById, config, nowMs })
  scored.sort((a, b) => b.score - a.score)

  const { vivid, hazy, reactivated } = selectWithinBudget(scored, config)
  const profiles = selectActiveProfiles(state.profiles, activeUserIds)

  return {
    vivid,
    hazy,
    reactivated,
    profiles,
    groupCulture: state.groupCulture.slice(-MAX_GROUP_CULTURE_NOTES),
  }
}
