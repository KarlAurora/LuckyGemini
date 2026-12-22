import { computeAffinitySocialWeights } from '../memory/affinity.js'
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

const DAMPING_BAND = {
  lowEdge: 24,
  lowExtreme: 10,
  highEdge: 78,
  highExtreme: 90,
  edgeResistance: 0.55,
  extremeResistance: 0.22,
  returnInertiaHigh: 86,
  returnInertiaLow: 14,
  returnInertiaScale: 0.85,
} as const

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

const DIRECT_HOSTILE_PATTERNS = [
  /滚(?:开|蛋|粗)?|傻逼|sb|弱智|脑残|智障|蠢货|闭嘴|少废话|真恶心|烦死了你|讨厌你|别说话|垃圾bot|人工智障|有病吧|骂你/i,
  /🤬|🖕/,
]

const DIRECT_WARM_PATTERNS = [
  /谢谢|感谢|多谢|辛苦啦|辛苦了|喜欢你|爱你|贴贴|抱抱|摸摸头|夸夸|真棒|好聪明|帮大忙|太暖|好可爱|最好了|想你/i,
  /🥰|❤️|💕|💖|🤗|🫶/,
]

const ENGAGING_PATTERNS = [
  /\?|？|怎么看|大家|推荐|有没有|一起|今晚|周末|新番|游戏|电影|音乐|八卦|卧槽|离大谱|真的假的|快看|分享|好玩|聊聊/,
  /\[图片|\[合并转发聊天记录\]|\[视频\]/,
]

const VALID_REFLECTION_SOURCES = new Set<AffectReflectionEntry['source']>([
  'chat',
  'memory_review',
  'event',
])

export type ReflectionMode = 'heuristic' | 'llm'

/**
 * Configuration controlling mood/interest baselines, spillover, decay, memory reflection,
 * and member affinity dynamics/coupling.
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
  /** Enable per-member affinity (好感度 0..100) evolution, prompt calibration, and feedback tags */
  affinityEnabled?: boolean
  /** Multiplier on positive affinity gains (0.2..3.0, default 1.0) */
  affinityGainMultiplier?: number
  /** Multiplier on negative affinity drops (0.2..3.0, default 1.0) */
  affinityLossMultiplier?: number
  /** How strongly speaker affinity modulates mood, interest, and lurking eagerness (0..1, default 0.65) */
  affinityMoodCoupling?: number
}

/** Default balanced affect & affinity configuration. */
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
  affinityEnabled: true,
  affinityGainMultiplier: 1.0,
  affinityLossMultiplier: 1.0,
  affinityMoodCoupling: 0.65,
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
  /** Shorthand inline affinity delta when the model writes `affinity=±N` inside `[[affect:...]]` */
  affinityDelta?: number
  vibe?: string
  thought?: string
}

/** Optional invisible per-member affinity update emitted via `[[affinity:...]]`. */
export interface ModelAffinityFeedback {
  /** Target QQ/userId or display name; undefined resolves to current trigger speaker */
  target?: string
  delta: number
  reason?: string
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

/** Result of lightweight heuristic message atmosphere & social signal analysis. */
export interface MessageAtmosphereAnalysis {
  valence: number
  engagement: number
  moodDelta: number
  interestDelta: number
  /** Suggested passive affinity delta when the message directly addresses the bot (0 otherwise) */
  passiveAffinityDelta: number
  passiveAffinityReason?: string
  isDirectHostile: boolean
  isDirectWarm: boolean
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

/**
 * Applies a delta to a 0..100 mood or interest metric with soft boundary saturation:
 * - Inside the normal operating band `[24, 78]`, deltas apply cleanly at 1.0x.
 * - Pushing further toward 100 or 0 tapers progressively so active chats do not stay pinned at extremes.
 * - Pulling back from extreme highs/lows has subtle inertia so intense feelings settle naturally.
 */
export function applyDampedMetricDelta(
  current: number,
  rawDelta: number,
  baseline = 50,
): { nextValue: number; appliedDelta: number } {
  const safeCurrent = clamp(Number.isFinite(current) ? current : baseline, 0, 100)
  if (!Number.isFinite(rawDelta) || rawDelta === 0) {
    return { nextValue: roundTo(safeCurrent, 1), appliedDelta: 0 }
  }

  let scale = 1.0
  if (rawDelta > 0) {
    if (safeCurrent >= DAMPING_BAND.highExtreme) {
      scale = DAMPING_BAND.extremeResistance
    } else if (safeCurrent >= DAMPING_BAND.highEdge) {
      scale = DAMPING_BAND.edgeResistance
    } else if (safeCurrent <= DAMPING_BAND.returnInertiaLow) {
      scale = DAMPING_BAND.returnInertiaScale
    }
  } else {
    if (safeCurrent <= DAMPING_BAND.lowExtreme) {
      scale = DAMPING_BAND.extremeResistance
    } else if (safeCurrent <= DAMPING_BAND.lowEdge) {
      scale = DAMPING_BAND.edgeResistance
    } else if (safeCurrent >= DAMPING_BAND.returnInertiaHigh) {
      scale = DAMPING_BAND.returnInertiaScale
    }
  }

  const scaledDelta = roundTo(rawDelta * scale, 1)
  const nextValue = roundTo(clamp(safeCurrent + scaledDelta, 0, 100), 1)
  return {
    nextValue,
    appliedDelta: roundTo(nextValue - safeCurrent, 1),
  }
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
  participantAffinities?: number[],
): { groupMoodDelta: number; groupInterestDelta: number; thought: string } {
  let moodSum = 0
  let interestSum = 0

  const avgParticipantAffinity =
    participantAffinities && participantAffinities.length > 0
      ? participantAffinities.reduce((sum, value) => sum + value, 0) / participantAffinities.length
      : 50
  const affinityBias = clamp((avgParticipantAffinity - 50) / 50, -1, 1)

  for (const { memory, clarity } of items) {
    const intensity = 0.55 + memory.emotionalArousal * 0.75 + (memory.importance / 10) * 0.4
    const clarityScale = clarity === 'vivid' ? 1.0 : clarity === 'hazy' ? 0.75 : 0.5
    moodSum += (memory.emotionalValence * 7.5 + affinityBias * 1.6) * intensity * clarityScale

    const socialBonus =
      memory.type === 'inside_joke' || memory.type === 'event' || memory.type === 'relationship'
        ? 3.2
        : memory.type === 'episode' || memory.type === 'commitment'
          ? 2.0
          : 0.8
    const valenceInterest = memory.emotionalValence >= -0.15 ? socialBonus : -2.2
    interestSum +=
      (valenceInterest + affinityBias * 1.4) * (0.65 + memory.emotionalArousal * 0.6) * clarityScale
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

/** Translates a 0-100 mood score into a human-readable 6-tier Chinese mood label. */
export function describeMood(mood: number): string {
  if (mood >= 81) return '心情大好·雀跃'
  if (mood >= 65) return '开心轻快'
  if (mood >= 48) return '舒畅平和'
  if (mood >= 35) return '略淡平平'
  if (mood >= 20) return '有点疲惫/郁闷'
  return '明显低落/烦躁'
}

/** Translates a 0-100 speaking interest score into a human-readable 6-tier Chinese interest label. */
export function describeInterest(interest: number): string {
  if (interest >= 81) return '聊兴拉满'
  if (interest >= 65) return '兴致勃勃'
  if (interest >= 48) return '正常随缘'
  if (interest >= 35) return '佛系一般'
  if (interest >= 20) return '兴致缺缺'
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

/**
 * Translates effective mood, interest, perceived atmosphere, and optional active speaker affinity
 * into natural, actionable behavioral style guidance.
 */
export function buildAffectStyleGuidance(params: {
  effectiveMood: number
  effectiveInterest: number
  atmosphere: string
  speakerAffinity?: number
  speakerRelationshipStage?: string
}): string {
  const { effectiveMood: mood, effectiveInterest: interest, atmosphere } = params

  let baseGuidance: string
  if (mood >= 65 && interest >= 65) {
    baseGuidance = `当前心情轻快、聊兴正浓（群氛围偏「${atmosphere}」）：语气可以更明快活泼一些，乐于接梗吐槽、延展话题，可自然使用表情或分 2~3 条短气泡表达。`
  } else if (mood >= 65 && interest < 38) {
    baseGuidance = `心情不错但对眼前话题兴致一般（群氛围「${atmosphere}」）：保持佛系轻松的围观感，发言简短随性，或者顺手贴个表情/保持沉默，不必强行长篇大论。`
  } else if (mood < 35 && interest >= 62) {
    baseGuidance = `虽然心境略显低落/疲惫，但这个话题勾起了你的注意（群氛围「${atmosphere}」）：语气偏克制真实，少用过度亢奋的感叹号，可以带一点淡淡吐槽或共鸣，顺着有意思的点聊。`
  } else if (mood < 35 && interest < 38) {
    baseGuidance = `现在有点提不起劲、聊兴不高（群氛围「${atmosphere}」）：回复明显更简短克制，少发表情，不主动拉长对话；如果没有必要接话，优先 [[silent]] 或早点 [[leave]] 潜水休息。`
  } else if (interest >= 66) {
    baseGuidance = `对当前话题很感兴趣（群氛围「${atmosphere}」）：专注投入、好奇心强，愿意多聊两句、追问细节或分享自己的想法。`
  } else if (interest < 35) {
    baseGuidance = `对当前话题兴致偏低（群氛围「${atmosphere}」）：保持简短随口附和即可，没必要硬聊，合适时可以直接 [[silent]] 或 [[leave]]。`
  } else if (mood < 35) {
    baseGuidance = `情绪偏闷或有些疲惫（群氛围「${atmosphere}」）：语气收着一点、真实自然，不用硬装热情，正常简短回应即可。`
  } else {
    baseGuidance = `心境与聊兴都比较平稳自然（群氛围「${atmosphere}」）：按角色平时的日常水群节奏自由发挥即可。`
  }

  // Cross-effect between current mood/interest and active speaker's affinity
  if (typeof params.speakerAffinity === 'number' && Number.isFinite(params.speakerAffinity)) {
    const aff = params.speakerAffinity
    const stage = params.speakerRelationshipStage ? `「${params.speakerRelationshipStage}」` : ''
    if (aff >= 75 && mood < 38) {
      baseGuidance += ` 面对${stage}这位很信任的亲近对象，不必冷脸敷衍，可以自然卸下一点防备或吐露真实小情绪。`
    } else if (aff >= 75 && interest < 38) {
      baseGuidance += ` 虽然平时懒得多说，但对${stage}还是愿意给面子认真接一句。`
    } else if (aff <= 32 && mood >= 60) {
      baseGuidance += ` 就算今天心情不错，面对${stage}仍需保持礼貌距离与边界，不要突然变得熟络热切。`
    } else if (aff <= 32 && mood < 45) {
      baseGuidance += ` 本来兴致就不高，面对${stage}更容易显得冷淡简短，对方若继续挑衅可直接冷处理或反呛。`
    }
  }

  return baseGuidance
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

/**
 * Lightweight zero-cost heuristic analyzer estimating conversational atmosphere,
 * interest pull, and (when directly addressing the bot) passive affinity nudges.
 *
 * Fixes unbounded interest creep: mundane/filler messages without engagement cues
 * gently cool or stay neutral instead of perpetually inflating interest toward 100.
 */
export function analyzeMessageAtmosphere(
  content: string,
  options: {
    mentionsPersona?: boolean
    personaKeywords?: string[]
    isDirect?: boolean
    speakerAffinity?: number
    affinityMoodCoupling?: number
  } = {},
): MessageAtmosphereAnalysis {
  const text = content.trim()
  if (!text) {
    return {
      valence: 0,
      engagement: 0,
      moodDelta: 0,
      interestDelta: 0,
      passiveAffinityDelta: 0,
      isDirectHostile: false,
      isDirectWarm: false,
    }
  }

  const positiveHits = countPatternHits(text, POSITIVE_PATTERNS)
  const negativeHits = countPatternHits(text, NEGATIVE_PATTERNS)
  const engagingHits = countPatternHits(text, ENGAGING_PATTERNS)
  const directHostileHits = countPatternHits(text, DIRECT_HOSTILE_PATTERNS)
  const directWarmHits = countPatternHits(text, DIRECT_WARM_PATTERNS)

  let hasPersonaHit = Boolean(options.mentionsPersona || options.isDirect)
  if (!hasPersonaHit && options.personaKeywords?.length) {
    const lowerText = text.toLowerCase()
    hasPersonaHit = options.personaKeywords.some(
      (keyword) => keyword.length >= 2 && lowerText.includes(keyword.toLowerCase()),
    )
  }

  const isDirectHostile = hasPersonaHit && directHostileHits > 0
  const isDirectWarm = hasPersonaHit && directWarmHits > 0 && !isDirectHostile

  const valence = clamp(
    (positiveHits + (isDirectWarm ? 0.6 : 0) - negativeHits - (isDirectHostile ? 1.2 : 0)) * 0.35,
    -1,
    1,
  )

  const hasAnySignal =
    positiveHits > 0 || negativeHits > 0 || engagingHits > 0 || hasPersonaHit || isDirectHostile || isDirectWarm
  const engagement = clamp(
    engagingHits * 0.3 +
      (hasPersonaHit ? 0.42 : 0) +
      (positiveHits > 0 && text.length >= 8 ? 0.14 : 0) +
      (text.length >= 24 && engagingHits > 0 ? 0.1 : 0),
    0,
    1,
  )

  const socialWeights =
    typeof options.speakerAffinity === 'number' && Number.isFinite(options.speakerAffinity)
      ? computeAffinitySocialWeights(options.speakerAffinity, options.affinityMoodCoupling ?? 0.65)
      : undefined

  let rawMoodDelta = valence * 2.4 + (hasPersonaHit && valence >= 0 ? 0.6 : 0)
  if (isDirectHostile) {
    rawMoodDelta = Math.min(rawMoodDelta, -3.8)
  } else if (isDirectWarm) {
    rawMoodDelta = Math.max(rawMoodDelta, 2.2)
  }
  if (socialWeights) {
    rawMoodDelta *= socialWeights.moodImpactScale
    if (hasPersonaHit) {
      rawMoodDelta += socialWeights.directAddressMoodBias * 0.55
    }
  }

  let rawInterestDelta: number
  if (isDirectHostile) {
    rawInterestDelta = -2.6
  } else if (!hasAnySignal) {
    // Prevent mundane chatter from infinitely inflating interest toward 100
    rawInterestDelta = text.length <= 2 ? -0.5 : text.length <= 8 ? -0.2 : 0
  } else {
    rawInterestDelta =
      engagement * 2.7 +
      (positiveHits > 0 ? 0.5 : 0) -
      (negativeHits >= 2 && !hasPersonaHit ? 1.4 : 0)
  }

  if (socialWeights) {
    const interestScale = hasPersonaHit ? 0.45 : 0.18
    rawInterestDelta += socialWeights.interestPullBonus * interestScale
    if (options.speakerAffinity !== undefined && options.speakerAffinity <= 30 && rawInterestDelta > 0) {
      rawInterestDelta *= 0.45
    }
  }

  let passiveAffinityDelta = 0
  let passiveAffinityReason: string | undefined
  if (isDirectHostile) {
    passiveAffinityDelta = -2.2
    passiveAffinityReason = '言语冲撞/不客气'
  } else if (isDirectWarm) {
    passiveAffinityDelta = 1.1
    passiveAffinityReason = '友善暖心的互动'
  }

  return {
    valence: roundTo(valence, 3),
    engagement: roundTo(engagement, 3),
    moodDelta: roundTo(clamp(rawMoodDelta, -6, 6), 1),
    interestDelta: roundTo(clamp(rawInterestDelta, -5, 6), 1),
    passiveAffinityDelta,
    ...(passiveAffinityReason ? { passiveAffinityReason } : {}),
    isDirectHostile,
    isDirectWarm,
  }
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

/** Applies edge-damped bounded deltas to global mood/interest state in-place. */
export function applyGlobalStateDeltas(
  state: PersistedAffectState,
  globalMoodDelta: number,
  globalInterestDelta: number,
  nowMs: number,
  baselines?: { mood?: number; interest?: number },
): { appliedGlobalMoodDelta: number; appliedGlobalInterestDelta: number } {
  const moodRes = applyDampedMetricDelta(
    state.global.mood,
    globalMoodDelta,
    baselines?.mood ?? DEFAULT_AFFECT_CONFIG.baselineMood,
  )
  const interestRes = applyDampedMetricDelta(
    state.global.interest,
    globalInterestDelta,
    baselines?.interest ?? DEFAULT_AFFECT_CONFIG.baselineInterest,
  )
  state.global.mood = moodRes.nextValue
  state.global.interest = interestRes.nextValue
  state.global.vibe = describeMood(state.global.mood)
  state.global.updatedAt = nowMs
  return {
    appliedGlobalMoodDelta: moodRes.appliedDelta,
    appliedGlobalInterestDelta: interestRes.appliedDelta,
  }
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
        mood: roundTo(clamp(groupObj.mood, 0, 100), 1),
        interest: roundTo(clamp(groupObj.interest, 0, 100), 1),
        atmosphere:
          typeof groupObj.atmosphere === 'string' ? groupObj.atmosphere : DEFAULT_ATMOSPHERE_LABEL,
        atmosphereScore:
          typeof groupObj.atmosphereScore === 'number' && Number.isFinite(groupObj.atmosphereScore)
            ? clamp(groupObj.atmosphereScore, -1, 1)
            : 0,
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

  const safeGlobalMood = roundTo(clamp(globalRaw.mood, 0, 100), 1)
  const safeGlobalInterest =
    typeof globalRaw.interest === 'number' && Number.isFinite(globalRaw.interest)
      ? roundTo(clamp(globalRaw.interest, 0, 100), 1)
      : DEFAULT_AFFECT_CONFIG.baselineInterest

  return {
    version: 1,
    global: {
      mood: safeGlobalMood,
      interest: safeGlobalInterest,
      vibe: typeof globalRaw.vibe === 'string' ? globalRaw.vibe : describeMood(safeGlobalMood),
      updatedAt: typeof globalRaw.updatedAt === 'number' ? globalRaw.updatedAt : Date.now(),
    },
    groups,
    recentReflections: sanitizedReflections,
  }
}
