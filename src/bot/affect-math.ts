import type { MemoryNode } from '../memory/types.js'
import { isSafeObjectKey } from '../utils/fs.js'
import { clamp, roundTo } from '../utils/math.js'

export const DEFAULT_ATMOSPHERE_LABEL = '日常平稳'
export const MAX_STORED_REFLECTIONS = 20
export const MAX_REFLECTION_THOUGHT_CHARS = 100

const MIN_DRIFT_HALF_LIFE_HOURS = 0.25
const MAX_HEURISTIC_SNIPPET_CHARS = 36
const SECONDARY_REFLECTION_PROBABILITY = 0.45
const MIN_WEIGHTED_ITEM_WEIGHT = 0.001

const FREQUENCY_AFFECT_WEIGHTS = {
  interest: 0.65,
  mood: 0.35,
  positiveBoostSlope: 0.75,
  negativeSuppressSlope: 0.6,
  minMultiplier: 0.3,
  maxMultiplier: 2.0,
} as const

const POSITIVE_PATTERNS = [
  /哈哈|笑死|好耶|太棒|牛逼|牛批|厉害|好玩|好看|好吃|可爱|喜欢|爱了|谢谢|感谢|开心|快乐|爽|绝了|神仙|nb|nice|lol|lmao|great|awesome|haha/i,
  /😂|🤣|😄|😁|😊|🥰|❤️|👍|🎉|✨|🐶/,
  /\[(?:QQ)?表情:(?:点赞|爱心|笑哭|狗头|滑稽|呲牙|偷笑|鼓掌|玫瑰|比心)\]/,
]

const NEGATIVE_PATTERNS = [
  /烦死|气死|无语|离谱|崩溃|难受|累死|加班|抑郁|伤心|讨厌|滚|傻逼|弱智|蠢|吵架|垃圾|糟糕|完蛋|好惨|emo|惨了|心累|绝望|恶心/i,
  /😭|😡|🤬|😤|😒|💀|💔/,
  /\[(?:QQ)?表情:(?:流泪|大哭|愤怒|怒|敲打|衰|裂开|委屈)\]/,
]

const ENGAGING_PATTERNS = [
  /\?|？|怎么看|大家|推荐|有没有|一起|今晚|周末|新番|游戏|电影|音乐|八卦|卧槽|离大谱|真的假的|快看|分享/,
  /\[图片|\[合并转发聊天记录\]|\[视频\]/,
]

const VALID_REFLECTION_SOURCES = new Set<AffectReflectionEntry['source']>([
  'chat',
  'memory_review',
  'event',
])

export type ReflectionMode = 'heuristic' | 'llm'

/**
 * Configuration controlling mood/interest baselines, spillover, decay, and memory reflection.
 */
export interface AffectConfig {
  enabled: boolean
  baselineMood: number
  baselineInterest: number
  globalSpilloverRatio: number
  globalInfluenceWeight: number
  frequencyImpactStrength: number
  moodDecayHalfLifeHours: number
  interestDecayHalfLifeHours: number
  memoryReflectionEnabled: boolean
  reflectionIntervalMinutes: number
  reflectionMode: ReflectionMode
  reflectionModel: string
}

/** Default balanced affect configuration. */
export const DEFAULT_AFFECT_CONFIG: AffectConfig = {
  enabled: true,
  baselineMood: 55,
  baselineInterest: 50,
  globalSpilloverRatio: 0.3,
  globalInfluenceWeight: 0.35,
  frequencyImpactStrength: 1.0,
  moodDecayHalfLifeHours: 12,
  interestDecayHalfLifeHours: 6,
  memoryReflectionEnabled: true,
  reflectionIntervalMinutes: 45,
  reflectionMode: 'heuristic',
  reflectionModel: '',
}

/** Persisted cross-group global mood and speaking interest state. */
export interface GlobalAffectState {
  mood: number
  interest: number
  vibe: string
  updatedAt: number
}

/** Persisted per-group mood, speaking interest, and conversation atmosphere state. */
export interface GroupAffectState {
  scopeId: string
  groupName?: string
  mood: number
  interest: number
  atmosphere: string
  /** Rolling exponential moving average (-1..+1) of observed conversation warmth/valence */
  atmosphereScore: number
  updatedAt: number
}

/** Recorded emotional reflection or mood shift event. */
export interface AffectReflectionEntry {
  timestamp: number
  source: 'chat' | 'memory_review' | 'event'
  scopeId?: string
  thought: string
  memoryIds?: string[]
  groupMoodDelta?: number
  groupInterestDelta?: number
  globalMoodDelta?: number
  globalInterestDelta?: number
}

/** On-disk JSON structure for `<dataDir>/affect/state.json`. */
export interface PersistedAffectState {
  version: 1
  global: GlobalAffectState
  groups: Record<string, GroupAffectState>
  recentReflections: AffectReflectionEntry[]
}

/** Blended group + global affect snapshot injected into prompts and presence calculations. */
export interface EffectiveAffectView {
  scopeId?: string
  groupMood: number
  groupInterest: number
  globalMood: number
  globalInterest: number
  effectiveMood: number
  effectiveInterest: number
  moodLabel: string
  interestLabel: string
  atmosphere: string
  globalVibe: string
  frequencyMultiplier: number
  styleGuidance: string
  recentReflections: AffectReflectionEntry[]
}

/** Optional invisible self-feedback emitted by the LLM via `[[affect:...]]`. */
export interface ModelAffectFeedback {
  moodDelta?: number
  interestDelta?: number
  globalMoodDelta?: number
  globalInterestDelta?: number
  vibe?: string
  thought?: string
}

/** Outcome of a periodic out-of-chat memory reflection cycle. */
export interface MemoryReflectionResult {
  hasReflected: boolean
  scopeId?: string
  memoryIds: string[]
  thought?: string
  groupMoodDelta: number
  groupInterestDelta: number
  globalMoodDelta: number
  globalInterestDelta: number
  modeUsed: ReflectionMode
}

/** Result of lightweight heuristic message atmosphere analysis. */
export interface MessageAtmosphereAnalysis {
  valence: number
  engagement: number
  moodDelta: number
  interestDelta: number
}

/** Internal candidate memory weighted for spontaneous reminiscence sampling. */
export interface WeightedReflectionMemory {
  scopeId: string
  groupName?: string
  memory: MemoryNode
  clarity: 'vivid' | 'hazy' | 'dormant'
  weight: number
}

function countPatternHits(text: string, patterns: readonly RegExp[]): number {
  let hitCount = 0
  for (const pattern of patterns) {
    if (pattern.test(text)) hitCount++
  }
  return hitCount
}

function pickWeightedItem<T extends { weight: number }>(items: T[], nextRandom: () => number): T {
  const totalWeight = items.reduce(
    (sum, item) => sum + Math.max(MIN_WEIGHTED_ITEM_WEIGHT, item.weight),
    0,
  )
  let cursor = nextRandom() * totalWeight
  for (const item of items) {
    cursor -= Math.max(MIN_WEIGHTED_ITEM_WEIGHT, item.weight)
    if (cursor <= 0) return item
  }
  return items[items.length - 1]
}

/** Returns a standardized no-op `MemoryReflectionResult`. */
export function createEmptyReflectionResult(modeUsed: ReflectionMode): MemoryReflectionResult {
  return {
    hasReflected: false,
    memoryIds: [],
    groupMoodDelta: 0,
    groupInterestDelta: 0,
    globalMoodDelta: 0,
    globalInterestDelta: 0,
    modeUsed,
  }
}

/** Scores a memory node's spontaneous reminiscence salience for weighted sampling. */
export function scoreMemoryForReflection(
  memory: MemoryNode,
  clarity: 'vivid' | 'hazy' | 'dormant',
): number {
  const emotionalPull = 0.4 + Math.abs(memory.emotionalValence) * 0.8 + memory.emotionalArousal * 0.9
  const importancePull = 0.4 + (memory.importance / 10) * 0.9
  const typePull =
    memory.type === 'inside_joke' || memory.type === 'relationship' || memory.type === 'event'
      ? 1.35
      : memory.type === 'episode'
        ? 1.15
        : 0.9
  const clarityPull = clarity === 'vivid' ? 1.1 : clarity === 'hazy' ? 0.95 : 0.45
  return emotionalPull * importancePull * typePull * clarityPull
}

/** Samples 1-2 memories from the same scope using weighted probability. */
export function selectReflectionMemories(
  weightedMemories: WeightedReflectionMemory[],
  nextRandom: () => number,
): WeightedReflectionMemory[] {
  const primary = pickWeightedItem(weightedMemories, nextRandom)
  const sameGroupCandidates = weightedMemories.filter(
    (item) => item.scopeId === primary.scopeId && item.memory.id !== primary.memory.id,
  )
  const selected = [primary]
  if (sameGroupCandidates.length > 0 && nextRandom() < SECONDARY_REFLECTION_PROBABILITY) {
    selected.push(pickWeightedItem(sameGroupCandidates, nextRandom))
  }
  return selected
}

/** Computes zero-cost heuristic mood & interest deltas and inner thought from sampled memories. */
export function computeHeuristicMemoryReflection(
  items: Array<{ memory: MemoryNode; clarity: 'vivid' | 'hazy' | 'dormant' }>,
): { groupMoodDelta: number; groupInterestDelta: number; thought: string } {
  let moodSum = 0
  let interestSum = 0

  for (const { memory, clarity } of items) {
    const intensity = 0.55 + memory.emotionalArousal * 0.75 + (memory.importance / 10) * 0.4
    const clarityScale = clarity === 'vivid' ? 1.0 : clarity === 'hazy' ? 0.75 : 0.5
    moodSum += memory.emotionalValence * 7.5 * intensity * clarityScale

    const socialBonus =
      memory.type === 'inside_joke' || memory.type === 'event' || memory.type === 'relationship'
        ? 3.2
        : memory.type === 'episode' || memory.type === 'commitment'
          ? 2.0
          : 0.8
    const valenceInterest = memory.emotionalValence >= -0.15 ? socialBonus : -2.2
    interestSum += valenceInterest * (0.65 + memory.emotionalArousal * 0.6) * clarityScale
  }

  const divisor = Math.max(1, items.length * 0.75)
  const groupMoodDelta = roundTo(clamp(moodSum / divisor, -12, 12), 1)
  const groupInterestDelta = roundTo(clamp(interestSum / divisor, -10, 12), 1)

  const leadItem = items[0]
  const snippet = (
    leadItem.clarity === 'hazy' ? leadItem.memory.gist : leadItem.memory.summary
  ).slice(0, MAX_HEURISTIC_SNIPPET_CHARS)
  const toneNote =
    groupMoodDelta >= 2
      ? '心里暖暖的，有点想去群里逛逛'
      : groupMoodDelta <= -2
        ? '莫名有点感慨，情绪略微沉了点'
        : groupInterestDelta >= 2
          ? '突然勾起了好奇心，想看看群里最近怎么样了'
          : '随手翻到的一段回忆，心境平平淡淡'

  const clarityPrefix = leadItem.clarity === 'hazy' ? '隐约回想起' : '刚想起'
  return {
    groupMoodDelta,
    groupInterestDelta,
    thought: `${clarityPrefix}「${snippet}」，${toneNote}`,
  }
}

/** Translates a 0-100 mood score into a human-readable Chinese mood label. */
export function describeMood(mood: number): string {
  if (mood >= 82) return '心情大好·雀跃'
  if (mood >= 68) return '开心轻快'
  if (mood >= 54) return '舒畅平和'
  if (mood >= 42) return '平静一般'
  if (mood >= 28) return '有点疲惫/郁闷'
  return '明显低落/烦躁'
}

/** Translates a 0-100 speaking interest score into a human-readable Chinese interest label. */
export function describeInterest(interest: number): string {
  if (interest >= 82) return '兴致勃勃'
  if (interest >= 66) return '挺感兴趣'
  if (interest >= 48) return '正常随缘'
  if (interest >= 32) return '兴致一般'
  return '懒得开口'
}

/** Translates a rolling atmosphere valence score (-1..+1) into a Chinese atmosphere label. */
export function describeAtmosphereScore(score: number): string {
  if (score >= 0.45) return '热闹欢快'
  if (score >= 0.15) return '轻松友好'
  if (score > -0.15) return DEFAULT_ATMOSPHERE_LABEL
  if (score > -0.45) return '略显冷清/闷'
  return '低气压/有点紧绷'
}

/**
 * Computes the speaking/lurking frequency multiplier driven by effective mood & speaking interest.
 */
export function computeAffectFrequencyMultiplier(
  effectiveMood: number,
  effectiveInterest: number,
  strength = 1.0,
): number {
  const clampedStrength = clamp(strength, 0, 2)
  if (clampedStrength === 0) return 1.0

  const interestTerm = (clamp(effectiveInterest, 0, 100) - 50) / 50
  const moodTerm = (clamp(effectiveMood, 0, 100) - 50) / 50
  const composite =
    interestTerm * FREQUENCY_AFFECT_WEIGHTS.interest + moodTerm * FREQUENCY_AFFECT_WEIGHTS.mood

  const slope =
    composite >= 0
      ? FREQUENCY_AFFECT_WEIGHTS.positiveBoostSlope
      : FREQUENCY_AFFECT_WEIGHTS.negativeSuppressSlope
  const rawMultiplier = 1 + composite * slope * clampedStrength
  return roundTo(
    clamp(rawMultiplier, FREQUENCY_AFFECT_WEIGHTS.minMultiplier, FREQUENCY_AFFECT_WEIGHTS.maxMultiplier),
    3,
  )
}

/** Translates effective mood, interest, and perceived atmosphere into natural style guidance. */
export function buildAffectStyleGuidance(params: {
  effectiveMood: number
  effectiveInterest: number
  atmosphere: string
}): string {
  const { effectiveMood: mood, effectiveInterest: interest, atmosphere } = params

  if (mood >= 70 && interest >= 66) {
    return `当前心情轻快、聊兴正浓（群氛围偏「${atmosphere}」）：语气可以更明快活泼一些，乐于接梗吐槽、延展话题，可自然使用表情或分 2~3 条短气泡表达。`
  }
  if (mood >= 70 && interest < 40) {
    return `心情不错但对眼前话题兴致一般（群氛围「${atmosphere}」）：保持佛系轻松的围观感，发言简短随性，或者顺手贴个表情/保持沉默，不必强行长篇大论。`
  }
  if (mood < 38 && interest >= 62) {
    return `虽然心境略显低落/疲惫，但这个话题勾起了你的注意（群氛围「${atmosphere}」）：语气偏克制真实，少用过度亢奋的感叹号，可以带一点淡淡吐槽或共鸣，顺着有意思的点聊。`
  }
  if (mood < 38 && interest < 40) {
    return `现在有点提不起劲、聊兴不高（群氛围「${atmosphere}」）：回复明显更简短克制，少发表情，不主动拉长对话；如果没有必要接话，优先 [[silent]] 或早点 [[leave]] 潜水休息。`
  }
  if (interest >= 68) {
    return `对当前话题很感兴趣（群氛围「${atmosphere}」）：专注投入、好奇心强，愿意多聊两句、追问细节或分享自己的想法。`
  }
  if (interest < 36) {
    return `对当前话题兴致偏低（群氛围「${atmosphere}」）：保持简短随口附和即可，没必要硬聊，合适时可以直接 [[silent]] 或 [[leave]]。`
  }
  return `心境与聊兴都比较平稳自然（群氛围「${atmosphere}」）：按角色平时的日常水群节奏自由发挥即可。`
}

/** Exponential homeostatic decay toward a resting baseline value. */
export function applyHomeostaticDrift(
  current: number,
  baseline: number,
  elapsedHours: number,
  halfLifeHours: number,
): number {
  if (elapsedHours <= 0 || halfLifeHours <= 0) return current
  const decayFactor = Math.pow(0.5, elapsedHours / Math.max(MIN_DRIFT_HALF_LIFE_HOURS, halfLifeHours))
  return roundTo(clamp(baseline + (current - baseline) * decayFactor, 0, 100), 1)
}

/** Lightweight zero-cost heuristic analyzer estimating conversational atmosphere & interest pull. */
export function analyzeMessageAtmosphere(
  content: string,
  options: { mentionsPersona?: boolean; personaKeywords?: string[] } = {},
): MessageAtmosphereAnalysis {
  const text = content.trim()
  if (!text) return { valence: 0, engagement: 0, moodDelta: 0, interestDelta: 0 }

  const positiveHits = countPatternHits(text, POSITIVE_PATTERNS)
  const negativeHits = countPatternHits(text, NEGATIVE_PATTERNS)
  const engagingHits = countPatternHits(text, ENGAGING_PATTERNS)

  let hasPersonaHit = Boolean(options.mentionsPersona)
  if (!hasPersonaHit && options.personaKeywords?.length) {
    const lowerText = text.toLowerCase()
    hasPersonaHit = options.personaKeywords.some(
      (keyword) => keyword.length >= 2 && lowerText.includes(keyword.toLowerCase()),
    )
  }

  const valence = clamp((positiveHits - negativeHits) * 0.35, -1, 1)
  const lengthBonus = text.length >= 16 ? 0.15 : text.length <= 2 ? -0.1 : 0
  const engagement = clamp(engagingHits * 0.28 + (hasPersonaHit ? 0.45 : 0) + lengthBonus, 0, 1)

  const moodDelta = roundTo(valence * 2.4 + (hasPersonaHit && valence >= 0 ? 0.6 : 0), 1)
  const interestDelta = roundTo(
    engagement * 2.8 + (positiveHits > 0 ? 0.6 : 0) - (negativeHits >= 2 ? 1.4 : 0),
    1,
  )

  return { valence, engagement, moodDelta, interestDelta }
}

/** Resets a single group affect record back to resting baseline values. */
export function resetGroupAffectState(
  group: GroupAffectState,
  config: Readonly<AffectConfig>,
  nowMs: number,
): void {
  group.mood = config.baselineMood
  group.interest = config.baselineInterest
  group.atmosphereScore = 0
  group.atmosphere = DEFAULT_ATMOSPHERE_LABEL
  group.updatedAt = nowMs
}

/** Applies bounded deltas to global mood/interest state in-place. */
export function applyGlobalStateDeltas(
  state: PersistedAffectState,
  globalMoodDelta: number,
  globalInterestDelta: number,
  nowMs: number,
): void {
  state.global.mood = roundTo(clamp(state.global.mood + globalMoodDelta, 0, 100), 1)
  state.global.interest = roundTo(clamp(state.global.interest + globalInterestDelta, 0, 100), 1)
  state.global.vibe = describeMood(state.global.mood)
  state.global.updatedAt = nowMs
}

/** Appends a reflection entry while capping persisted reflection history length. */
export function appendReflectionEntry(
  state: PersistedAffectState,
  entry: AffectReflectionEntry,
): void {
  state.recentReflections.push(entry)
  if (state.recentReflections.length > MAX_STORED_REFLECTIONS) {
    state.recentReflections = state.recentReflections.slice(-MAX_STORED_REFLECTIONS)
  }
}

/** Validates and normalizes persisted affect JSON into a safe `PersistedAffectState`. */
export function normalizePersistedAffectState(
  parsed: Record<string, unknown>,
): PersistedAffectState | undefined {
  const globalRaw = parsed.global as Record<string, unknown> | undefined
  if (parsed.version !== 1 || !globalRaw || typeof globalRaw.mood !== 'number') {
    return undefined
  }

  const groups: Record<string, GroupAffectState> = {}
  if (parsed.groups && typeof parsed.groups === 'object') {
    for (const [scopeId, rawGroup] of Object.entries(parsed.groups as Record<string, unknown>)) {
      if (!isSafeObjectKey(scopeId) || !rawGroup || typeof rawGroup !== 'object') continue
      const groupObj = rawGroup as Record<string, unknown>
      if (typeof groupObj.mood !== 'number' || typeof groupObj.interest !== 'number') continue
      groups[scopeId] = {
        scopeId:
          typeof groupObj.scopeId === 'string' && isSafeObjectKey(groupObj.scopeId)
            ? groupObj.scopeId
            : scopeId,
        ...(typeof groupObj.groupName === 'string' ? { groupName: groupObj.groupName } : {}),
        mood: groupObj.mood,
        interest: groupObj.interest,
        atmosphere:
          typeof groupObj.atmosphere === 'string' ? groupObj.atmosphere : DEFAULT_ATMOSPHERE_LABEL,
        atmosphereScore: typeof groupObj.atmosphereScore === 'number' ? groupObj.atmosphereScore : 0,
        updatedAt: typeof groupObj.updatedAt === 'number' ? groupObj.updatedAt : Date.now(),
      }
    }
  }

  const sanitizedReflections: AffectReflectionEntry[] = []
  if (Array.isArray(parsed.recentReflections)) {
    for (const rawEntry of parsed.recentReflections) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
      const entry = rawEntry as Record<string, unknown>
      if (typeof entry.thought !== 'string' || typeof entry.timestamp !== 'number') continue
      const source = VALID_REFLECTION_SOURCES.has(entry.source as AffectReflectionEntry['source'])
        ? (entry.source as AffectReflectionEntry['source'])
        : 'chat'
      sanitizedReflections.push({
        timestamp: entry.timestamp,
        source,
        ...(typeof entry.scopeId === 'string' ? { scopeId: entry.scopeId } : {}),
        thought: entry.thought,
        ...(Array.isArray(entry.memoryIds)
          ? { memoryIds: entry.memoryIds.filter((id): id is string => typeof id === 'string') }
          : {}),
        ...(typeof entry.groupMoodDelta === 'number' && Number.isFinite(entry.groupMoodDelta)
          ? { groupMoodDelta: entry.groupMoodDelta }
          : {}),
        ...(typeof entry.groupInterestDelta === 'number' && Number.isFinite(entry.groupInterestDelta)
          ? { groupInterestDelta: entry.groupInterestDelta }
          : {}),
        ...(typeof entry.globalMoodDelta === 'number' && Number.isFinite(entry.globalMoodDelta)
          ? { globalMoodDelta: entry.globalMoodDelta }
          : {}),
        ...(typeof entry.globalInterestDelta === 'number' && Number.isFinite(entry.globalInterestDelta)
          ? { globalInterestDelta: entry.globalInterestDelta }
          : {}),
      })
    }
  }

  return {
    version: 1,
    global: {
      mood: globalRaw.mood,
      interest:
        typeof globalRaw.interest === 'number'
          ? globalRaw.interest
          : DEFAULT_AFFECT_CONFIG.baselineInterest,
      vibe: typeof globalRaw.vibe === 'string' ? globalRaw.vibe : describeMood(globalRaw.mood),
      updatedAt: typeof globalRaw.updatedAt === 'number' ? globalRaw.updatedAt : Date.now(),
    },
    groups,
    recentReflections: sanitizedReflections,
  }
}
