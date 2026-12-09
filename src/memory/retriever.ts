import { classifyClarity, computeRetrievability } from './forgetting.js'
import type {
  GroupMemoryState,
  MemberProfile,
  MemoryNode,
  MemoryRecallResult,
  MemorySystemConfig,
  RecalledMemoryItem,
} from './types.js'

const STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'and', 'or', 'for', 'to', 'of', 'in', 'a', 'an', 'it', 'that', 'this',
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '就', '都', '也', '和', '与', '吗', '呢', '吧', '啊', '呀', '哦', '嗯',
])

/**
 * Lightweight bilingual tokenizer (Latin words + CJK bigrams/unigrams) requiring zero native deps.
 */
export function tokenizeText(text: string): string[] {
  const normalized = text.toLowerCase().trim()
  if (!normalized) return []
  const tokens: string[] = []

  // Extract ASCII/alphanumeric words
  const latinMatches = normalized.match(/[a-z0-9_+#.-]{2,}/g) ?? []
  for (const w of latinMatches) {
    if (!STOP_WORDS.has(w)) tokens.push(w)
  }

  // Extract CJK contiguous runs and emit bigrams (plus single chars for short runs)
  const cjkRuns = normalized.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? []
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) tokens.push(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2)
      tokens.push(bigram)
    }
    if (run.length <= 4) {
      tokens.push(run)
    }
  }

  return tokens
}

export function computeTokenOverlapSimilarity(a: string, b: string): number {
  const setA = new Set(tokenizeText(a))
  const setB = new Set(tokenizeText(b))
  if (setA.size === 0 || setB.size === 0) return 0
  let intersection = 0
  for (const token of setA) {
    if (setB.has(token)) intersection++
  }
  const union = setA.size + setB.size - intersection
  return union > 0 ? intersection / union : 0
}

function scoreLexicalMatch(
  queryTokens: Set<string>,
  memory: MemoryNode,
  idfMap: Map<string, number>,
): number {
  if (queryTokens.size === 0) return 0
  const memText = `${memory.summary} ${memory.gist} ${memory.entities.join(' ')} ${memory.participantNames.join(' ')}`
  const memTokens = new Set(tokenizeText(memText))
  if (memTokens.size === 0) return 0

  let matchedWeight = 0
  let totalQueryWeight = 0

  for (const token of queryTokens) {
    const idf = idfMap.get(token) ?? 1.5
    totalQueryWeight += idf
    if (memTokens.has(token)) {
      matchedWeight += idf
    }
  }

  // Direct entity exact substring boost
  const queryJoined = [...queryTokens].join(' ')
  let entityBonus = 0
  for (const entity of memory.entities) {
    const lower = entity.toLowerCase().trim()
    if (lower.length >= 2 && queryJoined.includes(lower)) {
      entityBonus += 0.2
    }
  }

  const base = totalQueryWeight > 0 ? matchedWeight / totalQueryWeight : 0
  return Math.min(1, base + Math.min(0.4, entityBonus))
}

function buildIdfMap(memories: MemoryNode[]): Map<string, number> {
  const df = new Map<string, number>()
  const total = Math.max(1, memories.length)
  for (const mem of memories) {
    const seen = new Set(
      tokenizeText(`${mem.summary} ${mem.entities.join(' ')} ${mem.participantNames.join(' ')}`),
    )
    for (const token of seen) {
      df.set(token, (df.get(token) ?? 0) + 1)
    }
  }
  const idf = new Map<string, number>()
  for (const [token, count] of df) {
    idf.set(token, Math.log((total + 1) / (count + 1)) + 1)
  }
  return idf
}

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

  const candidates = state.memories.filter((m) => !m.supersededBy)
  const queryTokens = new Set(tokenizeText(queryText))
  const idfMap = buildIdfMap(candidates)

  const scored: RecalledMemoryItem[] = []
  const byId = new Map<string, RecalledMemoryItem>()

  for (const memory of candidates) {
    const retrievability = computeRetrievability(memory, nowMs, config.forgettingRateMultiplier)
    const clarity = classifyClarity(retrievability, config)
    if (clarity === 'forgotten') continue

    const lexical = scoreLexicalMatch(queryTokens, memory, idfMap)
    const participantHit = memory.participants.some((uid) => activeUserSet.has(uid)) ? 1 : 0
    const importanceNorm = Math.max(0, Math.min(1, memory.importance / 10))
    const salienceNorm = Math.min(1, memory.emotionalArousal * 0.7 + Math.abs(memory.emotionalValence) * 0.3)

    // Dormant memories require a strong direct cue to be reactivated (recognition memory)
    const cueReactivated = clarity === 'dormant'
    if (cueReactivated && lexical < 0.32) {
      continue
    }

    // For vivid/hazy memories, require at least some relevance OR pinned OR active participant with high importance
    if (
      !memory.pinned &&
      !cueReactivated &&
      queryTokens.size > 0 &&
      lexical < 0.06 &&
      !(participantHit > 0 && memory.importance >= 7 && retrievability >= 0.5)
    ) {
      continue
    }

    const score =
      lexical * 0.44 +
      participantHit * 0.22 +
      retrievability * 0.16 +
      importanceNorm * 0.12 +
      salienceNorm * 0.06 +
      (memory.pinned ? 0.15 : 0)

    const item: RecalledMemoryItem = {
      memory,
      clarity,
      retrievability,
      score,
      cueReactivated,
    }
    scored.push(item)
    byId.set(memory.id, item)
  }

  // 1-hop spreading activation across relatedIds
  scored.sort((a, b) => b.score - a.score)
  const topSeeds = scored.slice(0, 3)
  for (const seed of topSeeds) {
    for (const relId of seed.memory.relatedIds) {
      const existing = byId.get(relId)
      if (existing) {
        existing.score += 0.12
      } else {
        const target = candidates.find((m) => m.id === relId)
        if (!target) continue
        const r = computeRetrievability(target, nowMs, config.forgettingRateMultiplier)
        const clarity = classifyClarity(r, config)
        if (clarity === 'forgotten' || clarity === 'dormant') continue
        const spreadItem: RecalledMemoryItem = {
          memory: target,
          clarity,
          retrievability: r,
          score: seed.score * 0.65,
          cueReactivated: false,
        }
        scored.push(spreadItem)
        byId.set(relId, spreadItem)
      }
    }
  }

  scored.sort((a, b) => b.score - a.score)

  const vivid: RecalledMemoryItem[] = []
  const hazy: RecalledMemoryItem[] = []
  const reactivated: RecalledMemoryItem[] = []

  let usedChars = 0
  let totalSelected = 0
  const maxItems = Math.max(1, config.maxRecalledMemories)
  const charBudget = Math.max(200, config.memoryPromptCharBudget)

  for (const item of scored) {
    if (totalSelected >= maxItems) break
    const text = item.clarity === 'hazy' ? item.memory.gist : item.memory.summary
    if (usedChars + text.length > charBudget && totalSelected > 0) continue

    usedChars += text.length
    totalSelected++

    if (item.cueReactivated) {
      reactivated.push(item)
    } else if (item.clarity === 'vivid') {
      vivid.push(item)
    } else {
      hazy.push(item)
    }
  }

  // Select member profiles for active speakers (sorted by recency & familiarity)
  const profiles: MemberProfile[] = []
  const seenUsers = new Set<string>()
  for (const uid of activeUserIds) {
    if (seenUsers.has(uid)) continue
    seenUsers.add(uid)
    const profile = state.profiles[uid]
    if (profile) profiles.push(profile)
  }

  return {
    vivid,
    hazy,
    reactivated,
    profiles: profiles.slice(0, 6),
    groupCulture: state.groupCulture.slice(-6),
  }
}
