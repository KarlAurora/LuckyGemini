import { join } from 'node:path'
import type { AgyExecutor } from '../agy/types.js'
import { classifyClarity, computeRetrievability } from '../memory/forgetting.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { GLOBAL_MEMORY_SCOPE, type MemoryNode } from '../memory/types.js'
import type { PersonaConfig } from '../persona/types.js'
import { atomicWriteFile, isSafeObjectKey, readJsonFileSafely } from '../utils/fs.js'
import { clamp, roundTo } from '../utils/math.js'

const AFFECT_SUBDIR = 'affect'
const AFFECT_STATE_FILENAME = 'state.json'
const DEFAULT_FLUSH_DEBOUNCE_MS = 1500
const PASSIVE_FLUSH_DEBOUNCE_MS = 10_000
const MAX_AFFECT_GROUP_SCOPES = 250
const MS_PER_HOUR = 3_600_000
const MIN_DRIFT_ELAPSED_HOURS = 0.05
const MIN_DRIFT_HALF_LIFE_HOURS = 0.25
const ATMOSPHERE_DECAY_HALF_LIFE_HOURS = 4
const ATMOSPHERE_EMA_PREV_WEIGHT = 0.78
const ATMOSPHERE_EMA_NEW_WEIGHT = 0.22
const INTEREST_GROUP_WEIGHT_BIAS = 0.08
const MAX_STORED_REFLECTIONS = 20
const SNAPSHOT_RECENT_REFLECTIONS_LIMIT = 8
const VIEW_RECENT_REFLECTIONS_LIMIT = 3
const MAX_REFLECTION_THOUGHT_CHARS = 100
const MAX_LLM_THOUGHT_CHARS = 80
const MAX_VIBE_CHARS = 24
const MAX_PERSONA_HINT_CHARS = 120
const MAX_HEURISTIC_SNIPPET_CHARS = 36
const SECONDARY_REFLECTION_PROBABILITY = 0.45
const MIN_WEIGHTED_ITEM_WEIGHT = 0.001
const DEFAULT_ATMOSPHERE_LABEL = '日常平稳'

const FREQUENCY_AFFECT_WEIGHTS = {
  interest: 0.65,
  mood: 0.35,
  positiveBoostSlope: 0.75,
  negativeSuppressSlope: 0.6,
  minMultiplier: 0.3,
  maxMultiplier: 2.0,
} as const

const MODEL_FEEDBACK_DELTA_BOUNDS = {
  groupMood: 18,
  groupInterest: 22,
  globalMood: 12,
  globalInterest: 12,
} as const

const LLM_REFLECTION_DELTA_BOUNDS = {
  groupMood: 14,
  groupInterest: 16,
  globalMood: 10,
  globalInterest: 10,
} as const

const INTERACTION_EVENT_DELTAS = {
  poke: { mood: 3.5, interest: 5.5 },
  positive_reaction: { mood: 4.0, interest: 3.5 },
  negative_reaction: { mood: -3.5, interest: -2.0 },
  ignored_cold_revive: { mood: -4.5, interest: -7.5 },
  active_silent: { mood: 0, interest: -2.5 },
} as const

type InteractionEventKind = keyof typeof INTERACTION_EVENT_DELTAS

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

const JSON_FENCE_REGEX = /```(?:json)?\s*([\s\S]*?)```/i

export type ReflectionMode = 'heuristic' | 'llm'

/**
 * Configuration controlling mood/interest baselines, spillover, decay, and memory reflection.
 */
export interface AffectConfig {
  /** Enable dynamic mood & speaking interest system */
  enabled: boolean
  /** Natural resting baseline mood (0..100, 50 = neutral, 55 = mildly pleasant) */
  baselineMood: number
  /** Natural resting baseline speaking interest (0..100) */
  baselineInterest: number
  /** Fraction (0..1) of per-group mood/interest delta that spills over into global state */
  globalSpilloverRatio: number
  /** Weight (0..1) of global mood/interest when computing effective state inside a group */
  globalInfluenceWeight: number
  /** How strongly mood & interest modulate lurking/speaking frequency (0 = style only, 1 = balanced, 2 = strong) */
  frequencyImpactStrength: number
  /** Half-life (hours) for extreme mood to drift naturally back toward baseline */
  moodDecayHalfLifeHours: number
  /** Half-life (hours) for interest to drift naturally back toward baseline */
  interestDecayHalfLifeHours: number
  /** Enable periodic out-of-chat memory reminiscence that evolves mood & interest over time */
  memoryReflectionEnabled: boolean
  /** Interval (minutes) between background out-of-chat memory reminiscence cycles */
  reflectionIntervalMinutes: number
  /** Reflection engine: zero-cost local valence/arousal heuristic, or LLM-driven via agy-cli */
  reflectionMode: ReflectionMode
  /** Optional model override when `reflectionMode === 'llm'` */
  reflectionModel: string
}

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

/**
 * Persisted cross-group global mood and speaking interest state.
 */
export interface GlobalAffectState {
  mood: number
  interest: number
  vibe: string
  updatedAt: number
}

/**
 * Persisted per-group mood, speaking interest, and conversation atmosphere state.
 */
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

/**
 * Recorded emotional reflection or mood shift event.
 */
export interface AffectReflectionEntry {
  timestamp: number
  source: 'chat' | 'memory_review' | 'event' | 'drift' | 'manual'
  scopeId?: string
  thought: string
  memoryIds?: string[]
  groupMoodDelta?: number
  groupInterestDelta?: number
  globalMoodDelta?: number
  globalInterestDelta?: number
}

/**
 * On-disk JSON structure for `<dataDir>/affect/state.json`.
 */
export interface PersistedAffectState {
  version: 1
  global: GlobalAffectState
  groups: Record<string, GroupAffectState>
  recentReflections: AffectReflectionEntry[]
}

/**
 * Blended group + global affect snapshot injected into prompts and presence calculations.
 */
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

/**
 * Optional invisible self-feedback emitted by the LLM via `[[affect:...]]`.
 */
export interface ModelAffectFeedback {
  moodDelta?: number
  interestDelta?: number
  globalMoodDelta?: number
  globalInterestDelta?: number
  vibe?: string
  thought?: string
}

/**
 * Outcome of a periodic out-of-chat memory reflection cycle.
 */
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

/**
 * Result of lightweight heuristic message atmosphere analysis.
 */
export interface MessageAtmosphereAnalysis {
  valence: number
  engagement: number
  moodDelta: number
  interestDelta: number
}

interface WeightedReflectionMemory {
  scopeId: string
  groupName?: string
  memory: MemoryNode
  clarity: 'vivid' | 'hazy' | 'dormant'
  retrievability: number
  weight: number
}

interface ReflectionEvaluation {
  modeUsed: ReflectionMode
  groupMoodDelta: number
  groupInterestDelta: number
  globalMoodDelta?: number
  globalInterestDelta?: number
  thought: string
}

// ---------------------------------------------------------------------------
// Pure Helpers
// ---------------------------------------------------------------------------

function countPatternHits(text: string, patterns: readonly RegExp[]): number {
  let hitCount = 0
  for (const pattern of patterns) {
    if (pattern.test(text)) hitCount++
  }
  return hitCount
}

function pickWeightedItem<T extends { weight: number }>(items: T[], rng: () => number): T {
  const totalWeight = items.reduce(
    (sum, item) => sum + Math.max(MIN_WEIGHTED_ITEM_WEIGHT, item.weight),
    0,
  )
  let randomCursor = rng() * totalWeight
  for (const item of items) {
    randomCursor -= Math.max(MIN_WEIGHTED_ITEM_WEIGHT, item.weight)
    if (randomCursor <= 0) return item
  }
  return items[items.length - 1]
}

function createEmptyReflectionResult(modeUsed: ReflectionMode): MemoryReflectionResult {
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

function scoreMemoryForReflection(
  memory: MemoryNode,
  clarity: 'vivid' | 'hazy' | 'dormant',
): number {
  // Emotionally salient, important, or nostalgic hazy memories are more likely to surface spontaneously.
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

function selectReflectionMemories(
  weightedMemories: WeightedReflectionMemory[],
  rng: () => number,
): WeightedReflectionMemory[] {
  const primary = pickWeightedItem(weightedMemories, rng)
  const sameGroupCandidates = weightedMemories.filter(
    (item) => item.scopeId === primary.scopeId && item.memory.id !== primary.memory.id,
  )
  const selected = [primary]
  if (sameGroupCandidates.length > 0 && rng() < SECONDARY_REFLECTION_PROBABILITY) {
    selected.push(pickWeightedItem(sameGroupCandidates, rng))
  }
  return selected
}

function buildReflectionPrompt(params: {
  memories: Array<{ memory: MemoryNode; clarity: 'vivid' | 'hazy' | 'dormant' }>
  currentView: EffectiveAffectView
  persona?: PersonaConfig
  groupName?: string
}): string {
  const memoryLines = params.memories.map((item) => {
    const text = item.clarity === 'hazy' ? item.memory.gist : item.memory.summary
    return `- [${item.clarity}|情感效价:${item.memory.emotionalValence}|强度:${item.memory.emotionalArousal}] ${text}`
  })

  const personaHeader = params.persona
    ? `你是「${params.persona.name}」（性格：${params.persona.personality.slice(0, MAX_PERSONA_HINT_CHARS)}）。`
    : '你是一个有真实情感波动的群聊角色。'

  return [
    personaHeader,
    `现在群里没人找你说话，你独自发呆时偶然回想起了「${params.groupName ?? '这个群'}」里的旧记忆：`,
    ...memoryLines,
    '',
    `你当前在该群的心情为 ${params.currentView.groupMood}/100，发言兴趣为 ${params.currentView.groupInterest}/100；全局心情为 ${params.currentView.globalMood}/100。`,
    '请以角色内心视角评估这段回忆对你心情与想不想去水群的兴致产生了怎样的微小波动，并**严格只输出一个 JSON 对象**：',
    '{"thought":"一句简短的内心感想(<=40字)","groupMoodDelta":0,"groupInterestDelta":0,"globalMoodDelta":0,"globalInterestDelta":0}',
    '其中各 delta 为 -12 到 +12 之间的数字。',
  ].join('\n')
}

function extractFirstJsonObject(text: string): Record<string, unknown> | undefined {
  const candidates: string[] = []
  const fencedMatch = text.match(JSON_FENCE_REGEX)
  if (fencedMatch?.[1]) {
    candidates.push(fencedMatch[1].trim())
  }
  candidates.push(text.trim())

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Fall through to balanced brace scan
    }
  }

  // Scan balanced `{...}` spans so surrounding prose or multiple braces do not break parsing.
  let startIndex = -1
  let depth = 0
  let inString = false
  let isEscaped = false

  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (isEscaped) {
      isEscaped = false
      continue
    }
    if (char === '\\' && inString) {
      isEscaped = true
      continue
    }
    if (char === '"') {
      inString = !inString
      continue
    }
    if (inString) continue

    if (char === '{') {
      if (depth === 0) startIndex = index
      depth++
    } else if (char === '}' && depth > 0) {
      depth--
      if (depth === 0 && startIndex >= 0) {
        try {
          const parsed = JSON.parse(text.slice(startIndex, index + 1))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>
          }
        } catch {
          // Try next JSON object in response
        }
        startIndex = -1
      }
    }
  }

  return undefined
}

function computeHeuristicMemoryReflection(
  items: Array<{ memory: MemoryNode; clarity: 'vivid' | 'hazy' | 'dormant' }>,
): { groupMoodDelta: number; groupInterestDelta: number; thought: string } {
  let moodSum = 0
  let interestSum = 0

  for (const { memory, clarity } of items) {
    const intensity = 0.55 + memory.emotionalArousal * 0.75 + (memory.importance / 10) * 0.4
    const clarityScale = clarity === 'vivid' ? 1.0 : clarity === 'hazy' ? 0.75 : 0.5

    // Valence drives mood directly; nostalgic hazy positive memories give warm lift.
    moodSum += memory.emotionalValence * 7.5 * intensity * clarityScale

    // Inside jokes, events, and relationships spark stronger curiosity / urge to chat.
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
  const thought = `${clarityPrefix}「${snippet}」，${toneNote}`

  return { groupMoodDelta, groupInterestDelta, thought }
}

/**
 * Translates a 0–100 mood score into a human-readable Chinese mood label.
 */
export function describeMood(mood: number): string {
  if (mood >= 82) return '心情大好·雀跃'
  if (mood >= 68) return '开心轻快'
  if (mood >= 54) return '舒畅平和'
  if (mood >= 42) return '平静一般'
  if (mood >= 28) return '有点疲惫/郁闷'
  return '明显低落/烦躁'
}

/**
 * Translates a 0–100 speaking interest score into a human-readable Chinese interest label.
 */
export function describeInterest(interest: number): string {
  if (interest >= 82) return '兴致勃勃'
  if (interest >= 66) return '挺感兴趣'
  if (interest >= 48) return '正常随缘'
  if (interest >= 32) return '兴致一般'
  return '懒得开口'
}

/**
 * Translates a rolling atmosphere valence score (-1..+1) into a Chinese atmosphere label.
 */
export function describeAtmosphereScore(score: number): string {
  if (score >= 0.45) return '热闹欢快'
  if (score >= 0.15) return '轻松友好'
  if (score > -0.15) return DEFAULT_ATMOSPHERE_LABEL
  if (score > -0.45) return '略显冷清/闷'
  return '低气压/有点紧绷'
}

/**
 * Computes the speaking/lurking frequency multiplier driven by effective mood & speaking interest.
 * - Neutral (50, 50) -> 1.0x
 * - High interest + good mood -> up to ~1.85x
 * - Low interest + low mood -> down to ~0.35x
 */
export function computeAffectFrequencyMultiplier(
  effectiveMood: number,
  effectiveInterest: number,
  strength = 1.0,
): number {
  const clampedStrength = clamp(strength, 0, 2)
  if (clampedStrength === 0) return 1.0

  // Interest drives desire to chime in more strongly (65%) than mood alone (35%).
  const interestTerm = (clamp(effectiveInterest, 0, 100) - 50) / 50
  const moodTerm = (clamp(effectiveMood, 0, 100) - 50) / 50
  const composite =
    interestTerm * FREQUENCY_AFFECT_WEIGHTS.interest + moodTerm * FREQUENCY_AFFECT_WEIGHTS.mood

  // Asymmetric curve: low interest suppresses sharply while high interest boosts smoothly.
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
 * Translates effective mood, interest, and perceived atmosphere into concrete natural style guidance.
 */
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

/**
 * Exponential homeostatic decay toward a resting baseline value.
 */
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
 * Lightweight zero-cost heuristic analyzer estimating conversational atmosphere & interest pull.
 */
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

  // Per-message deltas stay subtle so mood evolves smoothly across real conversations.
  const moodDelta = roundTo(valence * 2.4 + (hasPersonaHit && valence >= 0 ? 0.6 : 0), 1)
  const interestDelta = roundTo(
    engagement * 2.8 + (positiveHits > 0 ? 0.6 : 0) - (negativeHits >= 2 ? 1.4 : 0),
    1,
  )

  return { valence, engagement, moodDelta, interestDelta }
}

function resetGroupAffectState(group: GroupAffectState, config: Readonly<AffectConfig>, nowMs: number): void {
  group.mood = config.baselineMood
  group.interest = config.baselineInterest
  group.atmosphereScore = 0
  group.atmosphere = DEFAULT_ATMOSPHERE_LABEL
  group.updatedAt = nowMs
}

function applyGlobalStateDeltas(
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

function appendReflectionEntry(state: PersistedAffectState, entry: AffectReflectionEntry): void {
  state.recentReflections.push(entry)
  if (state.recentReflections.length > MAX_STORED_REFLECTIONS) {
    state.recentReflections = state.recentReflections.slice(-MAX_STORED_REFLECTIONS)
  }
}

function normalizePersistedAffectState(parsed: Record<string, unknown>): PersistedAffectState | undefined {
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
        scopeId: typeof groupObj.scopeId === 'string' && isSafeObjectKey(groupObj.scopeId) ? groupObj.scopeId : scopeId,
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

  const validReflectionSources = new Set<AffectReflectionEntry['source']>([
    'chat',
    'memory_review',
    'event',
    'drift',
    'manual',
  ])
  const sanitizedReflections: AffectReflectionEntry[] = []
  if (Array.isArray(parsed.recentReflections)) {
    for (const rawEntry of parsed.recentReflections) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
      const entry = rawEntry as Record<string, unknown>
      if (typeof entry.thought !== 'string' || typeof entry.timestamp !== 'number') continue
      const source = validReflectionSources.has(entry.source as AffectReflectionEntry['source'])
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
      interest: typeof globalRaw.interest === 'number' ? globalRaw.interest : DEFAULT_AFFECT_CONFIG.baselineInterest,
      vibe: typeof globalRaw.vibe === 'string' ? globalRaw.vibe : describeMood(globalRaw.mood),
      updatedAt: typeof globalRaw.updatedAt === 'number' ? globalRaw.updatedAt : Date.now(),
    },
    groups,
    recentReflections: sanitizedReflections,
  }
}

/**
 * Manages global + per-group Mood & Speaking Interest, atmosphere perception,
 * AI self-reported emotional shifts, homeostatic drift, and out-of-chat memory reminiscence.
 */
export class AffectManager {
  private readonly dirResolver: () => Promise<string>
  private config: AffectConfig
  private state?: PersistedAffectState
  private loadPromise?: Promise<PersistedAffectState>
  private isReadOnly = false
  private stateEpoch = 0
  private readonly scopeEpochs = new Map<string, number>()
  private isDirty = false
  private flushTimer?: ReturnType<typeof setTimeout>
  private flushTimerIsPassive = false
  private writeChain: Promise<void> = Promise.resolve()
  private readonly debounceMs: number
  private readonly executor?: AgyExecutor
  private readonly groupConfigResolver?: (scopeId: string) => AffectConfig
  private readonly logger?: { warn?: (message: string, ...args: unknown[]) => void }

  constructor(params: {
    dataDir: string | (() => Promise<string>)
    config?: Partial<AffectConfig>
    executor?: AgyExecutor
    flushDebounceMs?: number
    resolveGroupConfig?: (scopeId: string) => AffectConfig
    logger?: { warn?: (message: string, ...args: unknown[]) => void }
  }) {
    const baseDir = params.dataDir
    this.dirResolver = typeof baseDir === 'function' ? baseDir : async () => baseDir
    this.config = { ...DEFAULT_AFFECT_CONFIG, ...params.config }
    this.executor = params.executor
    this.debounceMs = params.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
    this.groupConfigResolver = params.resolveGroupConfig
    this.logger = params.logger
  }

  /**
   * Updates the global fallback affect configuration.
   */
  updateConfig(next: Partial<AffectConfig>): void {
    this.config = { ...this.config, ...next }
  }

  /**
   * Returns the effective `AffectConfig` for `scopeId` (falling back to global config).
   */
  getConfig(scopeId?: string): Readonly<AffectConfig> {
    if (scopeId && scopeId !== GLOBAL_MEMORY_SCOPE && this.groupConfigResolver) {
      return this.groupConfigResolver(scopeId)
    }
    return this.config
  }

  private createFreshState(nowMs: number): PersistedAffectState {
    return {
      version: 1,
      global: {
        mood: this.config.baselineMood,
        interest: this.config.baselineInterest,
        vibe: describeMood(this.config.baselineMood),
        updatedAt: nowMs,
      },
      groups: {},
      recentReflections: [],
    }
  }

  private async ensureLoaded(nowMs = Date.now()): Promise<PersistedAffectState> {
    if (this.state) return this.state
    // Memoize the cold-start load promise so concurrent callers never race or clobber state.
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const root = await this.dirResolver()
          const filePath = join(root, AFFECT_SUBDIR, AFFECT_STATE_FILENAME)
          const readResult = await readJsonFileSafely<Record<string, unknown>>(filePath, 'AffectManager')
          if (readResult.status === 'ok') {
            const normalized =
              readResult.data && typeof readResult.data === 'object'
                ? normalizePersistedAffectState(readResult.data)
                : undefined
            if (normalized) {
              this.isReadOnly = false
              this.state = normalized
              return this.state
            }
            this.isReadOnly = true
            this.state = this.createFreshState(nowMs)
            return this.state
          }
          if (readResult.status === 'missing') {
            this.isReadOnly = false
            this.state = this.createFreshState(nowMs)
            return this.state
          }
          // Corrupted JSON or transient I/O failure -> switch to read-only fallback without overwriting disk
          this.isReadOnly = true
          this.state = this.createFreshState(nowMs)
          return this.state
        } catch (err) {
          this.loadPromise = undefined
          throw err
        }
      })()
    }
    return this.loadPromise
  }

  private evictExcessGroups(state: PersistedAffectState): void {
    const keys = Object.keys(state.groups)
    if (keys.length <= MAX_AFFECT_GROUP_SCOPES) return
    keys.sort((a, b) => (state.groups[a]?.updatedAt ?? 0) - (state.groups[b]?.updatedAt ?? 0))
    const excess = keys.length - MAX_AFFECT_GROUP_SCOPES
    for (let i = 0; i < excess; i++) {
      delete state.groups[keys[i]]
    }
  }

  private getOrCreateGroupSync(
    state: PersistedAffectState,
    scopeId: string,
    groupName: string | undefined,
    nowMs: number,
  ): GroupAffectState {
    const safeScopeId = isSafeObjectKey(scopeId) ? scopeId : 'group:invalid'
    let groupState = Object.hasOwn(state.groups, safeScopeId) ? state.groups[safeScopeId] : undefined
    if (!groupState) {
      const groupConfig = this.getConfig(safeScopeId)
      groupState = {
        scopeId: safeScopeId,
        ...(groupName ? { groupName } : {}),
        mood: state.global.mood,
        interest: groupConfig.baselineInterest,
        atmosphere: DEFAULT_ATMOSPHERE_LABEL,
        atmosphereScore: 0,
        updatedAt: nowMs,
      }
      state.groups[safeScopeId] = groupState
      this.evictExcessGroups(state)
    } else if (groupName) {
      groupState.groupName = groupName
    }
    return groupState
  }

  private markDirty(urgency: 'immediate' | 'passive' = 'immediate'): void {
    if (this.isReadOnly) return
    this.isDirty = true
    if (this.debounceMs <= 0) {
      void this.flush().catch(() => {})
      return
    }
    const targetDelay =
      urgency === 'passive'
        ? Math.max(this.debounceMs, PASSIVE_FLUSH_DEBOUNCE_MS)
        : this.debounceMs
    if (this.flushTimer && urgency === 'immediate' && this.flushTimerIsPassive) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
      this.flushTimerIsPassive = false
    }
    if (!this.flushTimer) {
      this.flushTimerIsPassive = urgency === 'passive'
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        this.flushTimerIsPassive = false
        void this.flush().catch(() => {})
      }, targetDelay)
      this.flushTimer.unref?.()
    }
  }

  /**
   * Flushes any pending in-memory affect changes atomically to disk.
   */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
      this.flushTimerIsPassive = false
    }
    if (!this.isDirty || !this.state || this.isReadOnly) {
      await this.writeChain.catch(() => {})
      return
    }
    this.isDirty = false
    const serializedState = JSON.stringify(this.state)
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        try {
          const root = await this.dirResolver()
          const filePath = join(root, AFFECT_SUBDIR, AFFECT_STATE_FILENAME)
          await atomicWriteFile(filePath, serializedState)
        } catch (err) {
          // Restore dirty flag so subsequent flushes retry writing the state.
          this.isDirty = true
          throw err
        }
      })
    await this.writeChain
  }

  /**
   * Applies smooth exponential homeostatic drift toward resting baselines based on elapsed time.
   */
  private applyDriftToState(state: PersistedAffectState, nowMs: number, scopeId?: string): void {
    const globalElapsedHours = Math.max(0, (nowMs - state.global.updatedAt) / MS_PER_HOUR)
    if (globalElapsedHours >= MIN_DRIFT_ELAPSED_HOURS) {
      state.global.mood = applyHomeostaticDrift(
        state.global.mood,
        this.config.baselineMood,
        globalElapsedHours,
        this.config.moodDecayHalfLifeHours,
      )
      state.global.interest = applyHomeostaticDrift(
        state.global.interest,
        this.config.baselineInterest,
        globalElapsedHours,
        this.config.interestDecayHalfLifeHours,
      )
      state.global.vibe = describeMood(state.global.mood)
      state.global.updatedAt = nowMs
    }

    const targetGroups = scopeId
      ? state.groups[scopeId]
        ? [state.groups[scopeId]]
        : []
      : Object.values(state.groups)

    for (const groupState of targetGroups) {
      const groupConfig = this.getConfig(groupState.scopeId)
      const elapsedHours = Math.max(0, (nowMs - groupState.updatedAt) / MS_PER_HOUR)
      if (elapsedHours < MIN_DRIFT_ELAPSED_HOURS) continue

      groupState.mood = applyHomeostaticDrift(
        groupState.mood,
        groupConfig.baselineMood,
        elapsedHours,
        groupConfig.moodDecayHalfLifeHours,
      )
      groupState.interest = applyHomeostaticDrift(
        groupState.interest,
        groupConfig.baselineInterest,
        elapsedHours,
        groupConfig.interestDecayHalfLifeHours,
      )
      // Atmosphere score also fades gently back toward neutral over hours of silence.
      groupState.atmosphereScore = roundTo(
        groupState.atmosphereScore * Math.pow(0.5, elapsedHours / ATMOSPHERE_DECAY_HALF_LIFE_HOURS),
        3,
      )
      groupState.atmosphere = describeAtmosphereScore(groupState.atmosphereScore)
      groupState.updatedAt = nowMs
    }
  }

  /**
   * Synchronously computes the effective frequency multiplier for a group using cached state
   * without mutating persisted state in-place. Returns 1.0 if disabled or state not yet loaded.
   */
  getCachedFrequencyMultiplier(scopeId?: string, nowMs = Date.now()): number {
    const effectiveConfig = this.getConfig(scopeId)
    if (!effectiveConfig.enabled || !this.state) return 1.0
    const clonedGroups: Record<string, GroupAffectState> = {}
    if (scopeId && this.state.groups[scopeId]) {
      clonedGroups[scopeId] = { ...this.state.groups[scopeId] }
    }
    const ephemeralState: PersistedAffectState = {
      version: this.state.version,
      global: { ...this.state.global },
      groups: clonedGroups,
      recentReflections: this.state.recentReflections,
    }
    this.applyDriftToState(ephemeralState, nowMs, scopeId)
    return this.buildViewSync(ephemeralState, scopeId).frequencyMultiplier
  }

  /**
   * Returns the complete effective mood & interest view (group + global blend, frequency multiplier, style guidance).
   */
  async getEffectiveView(scopeId?: string, nowMs = Date.now()): Promise<EffectiveAffectView> {
    const state = await this.ensureLoaded(nowMs)
    this.applyDriftToState(state, nowMs, scopeId)
    return this.buildViewSync(state, scopeId)
  }

  /**
   * Returns a full snapshot of global and per-group affect states for WebUI and diagnostics.
   */
  async getSnapshot(nowMs = Date.now()): Promise<{
    enabled: boolean
    global: GlobalAffectState
    groups: Array<EffectiveAffectView & { groupName?: string; updatedAt: number }>
    recentReflections: AffectReflectionEntry[]
  }> {
    const state = await this.ensureLoaded(nowMs)
    this.applyDriftToState(state, nowMs)
    const groups = Object.values(state.groups)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map((groupState) => ({
        ...this.buildViewSync(state, groupState.scopeId),
        groupName: groupState.groupName,
        updatedAt: groupState.updatedAt,
      }))
    return {
      enabled: this.config.enabled,
      global: { ...state.global },
      groups,
      recentReflections: state.recentReflections.slice(-SNAPSHOT_RECENT_REFLECTIONS_LIMIT).reverse(),
    }
  }

  private buildViewSync(state: PersistedAffectState, scopeId?: string): EffectiveAffectView {
    const effectiveConfig = this.getConfig(scopeId)
    const groupState = scopeId ? state.groups[scopeId] : undefined
    const groupMood = groupState ? groupState.mood : state.global.mood
    const groupInterest = groupState ? groupState.interest : state.global.interest
    const globalWeight = clamp(effectiveConfig.globalInfluenceWeight, 0, 1)
    const groupWeight = 1 - globalWeight

    const effectiveMood = roundTo(
      clamp(groupMood * groupWeight + state.global.mood * globalWeight, 0, 100),
      1,
    )
    const effectiveInterest = roundTo(
      clamp(
        groupInterest * Math.min(1, groupWeight + INTEREST_GROUP_WEIGHT_BIAS) +
          state.global.interest * Math.max(0, globalWeight - INTEREST_GROUP_WEIGHT_BIAS),
        0,
        100,
      ),
      1,
    )

    const atmosphere = groupState?.atmosphere ?? describeAtmosphereScore(0)
    const frequencyMultiplier = effectiveConfig.enabled
      ? computeAffectFrequencyMultiplier(
          effectiveMood,
          effectiveInterest,
          effectiveConfig.frequencyImpactStrength,
        )
      : 1.0

    const recentReflections = state.recentReflections
      .filter(
        (reflectionEntry) =>
          !scopeId ||
          !reflectionEntry.scopeId ||
          reflectionEntry.scopeId === GLOBAL_MEMORY_SCOPE ||
          reflectionEntry.scopeId === scopeId,
      )
      .slice(-VIEW_RECENT_REFLECTIONS_LIMIT)

    return {
      scopeId,
      groupMood: roundTo(groupMood, 1),
      groupInterest: roundTo(groupInterest, 1),
      globalMood: roundTo(state.global.mood, 1),
      globalInterest: roundTo(state.global.interest, 1),
      effectiveMood,
      effectiveInterest,
      moodLabel: describeMood(effectiveMood),
      interestLabel: describeInterest(effectiveInterest),
      atmosphere,
      globalVibe: state.global.vibe,
      frequencyMultiplier,
      styleGuidance: buildAffectStyleGuidance({ effectiveMood, effectiveInterest, atmosphere }),
      recentReflections,
    }
  }

  /**
   * Passively senses the atmosphere & engagement of an incoming group message,
   * smoothly updating that group's mood/interest and gently spilling over to global state.
   */
  async observeGroupMessage(params: {
    scopeId: string
    groupName?: string
    content: string
    mentionsPersona?: boolean
    personaKeywords?: string[]
    nowMs?: number
  }): Promise<EffectiveAffectView> {
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.ensureLoaded(nowMs)
    if (!this.getConfig(params.scopeId).enabled) return this.buildViewSync(state, params.scopeId)

    this.applyDriftToState(state, nowMs, params.scopeId)
    const groupState = this.getOrCreateGroupSync(state, params.scopeId, params.groupName, nowMs)
    const analysis = analyzeMessageAtmosphere(params.content, {
      mentionsPersona: params.mentionsPersona,
      personaKeywords: params.personaKeywords,
    })

    // Smooth rolling EMA of group atmosphere
    groupState.atmosphereScore = roundTo(
      clamp(
        groupState.atmosphereScore * ATMOSPHERE_EMA_PREV_WEIGHT +
          analysis.valence * ATMOSPHERE_EMA_NEW_WEIGHT,
        -1,
        1,
      ),
      3,
    )
    groupState.atmosphere = describeAtmosphereScore(groupState.atmosphereScore)

    this.applyDeltaSync(state, {
      scopeId: params.scopeId,
      groupName: params.groupName,
      groupMoodDelta: analysis.moodDelta,
      groupInterestDelta: analysis.interestDelta,
      source: 'chat',
      nowMs,
    })
    this.markDirty('passive')
    return this.buildViewSync(state, params.scopeId)
  }

  /**
   * Applies interactive event impact (e.g. poke, emoji reaction on bot's message, ignored cold revive).
   */
  async recordInteractionEvent(params: {
    scopeId: string
    groupName?: string
    kind: InteractionEventKind
    thought?: string
    nowMs?: number
  }): Promise<EffectiveAffectView> {
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.ensureLoaded(nowMs)
    if (!this.getConfig(params.scopeId).enabled) return this.buildViewSync(state, params.scopeId)

    this.applyDriftToState(state, nowMs, params.scopeId)
    const eventDelta = INTERACTION_EVENT_DELTAS[params.kind]
    this.applyDeltaSync(state, {
      scopeId: params.scopeId,
      groupName: params.groupName,
      groupMoodDelta: eventDelta.mood,
      groupInterestDelta: eventDelta.interest,
      thought: params.thought,
      source: 'event',
      nowMs,
    })
    this.markDirty()
    return this.buildViewSync(state, params.scopeId)
  }

  /**
   * Applies the AI's own subjective `[[affect:...]]` self-reflection emitted during a scan/reply.
   */
  async applyModelFeedback(params: {
    scopeId: string
    groupName?: string
    feedback: ModelAffectFeedback
    nowMs?: number
  }): Promise<EffectiveAffectView> {
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.ensureLoaded(nowMs)
    if (!this.getConfig(params.scopeId).enabled) return this.buildViewSync(state, params.scopeId)

    this.applyDriftToState(state, nowMs, params.scopeId)
    const groupState = this.getOrCreateGroupSync(state, params.scopeId, params.groupName, nowMs)

    // Bound per-turn model self-adjustments so mood evolves naturally without whiplash.
    const groupMoodDelta =
      typeof params.feedback.moodDelta === 'number'
        ? clamp(
            params.feedback.moodDelta,
            -MODEL_FEEDBACK_DELTA_BOUNDS.groupMood,
            MODEL_FEEDBACK_DELTA_BOUNDS.groupMood,
          )
        : 0
    const groupInterestDelta =
      typeof params.feedback.interestDelta === 'number'
        ? clamp(
            params.feedback.interestDelta,
            -MODEL_FEEDBACK_DELTA_BOUNDS.groupInterest,
            MODEL_FEEDBACK_DELTA_BOUNDS.groupInterest,
          )
        : 0
    const explicitGlobalMood =
      typeof params.feedback.globalMoodDelta === 'number'
        ? clamp(
            params.feedback.globalMoodDelta,
            -MODEL_FEEDBACK_DELTA_BOUNDS.globalMood,
            MODEL_FEEDBACK_DELTA_BOUNDS.globalMood,
          )
        : undefined
    const explicitGlobalInterest =
      typeof params.feedback.globalInterestDelta === 'number'
        ? clamp(
            params.feedback.globalInterestDelta,
            -MODEL_FEEDBACK_DELTA_BOUNDS.globalInterest,
            MODEL_FEEDBACK_DELTA_BOUNDS.globalInterest,
          )
        : undefined

    if (params.feedback.vibe?.trim()) {
      groupState.atmosphere = params.feedback.vibe.trim().slice(0, MAX_VIBE_CHARS)
    }

    this.applyDeltaSync(state, {
      scopeId: params.scopeId,
      groupName: params.groupName,
      groupMoodDelta,
      groupInterestDelta,
      explicitGlobalMoodDelta: explicitGlobalMood,
      explicitGlobalInterestDelta: explicitGlobalInterest,
      thought: params.feedback.thought,
      source: 'chat',
      nowMs,
    })
    this.markDirty()
    return this.buildViewSync(state, params.scopeId)
  }

  /**
   * Manual adjustment helper (for `/lg mood set`).
   */
  async setManualAffect(params: {
    scopeId?: string
    mood?: number
    interest?: number
    targetGlobal?: boolean
    nowMs?: number
  }): Promise<EffectiveAffectView> {
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.ensureLoaded(nowMs)

    if (params.targetGlobal || !params.scopeId) {
      if (typeof params.mood === 'number') state.global.mood = roundTo(clamp(params.mood, 0, 100), 1)
      if (typeof params.interest === 'number') {
        state.global.interest = roundTo(clamp(params.interest, 0, 100), 1)
      }
      state.global.vibe = describeMood(state.global.mood)
      state.global.updatedAt = nowMs
    } else {
      const groupState = this.getOrCreateGroupSync(state, params.scopeId, undefined, nowMs)
      if (typeof params.mood === 'number') groupState.mood = roundTo(clamp(params.mood, 0, 100), 1)
      if (typeof params.interest === 'number') {
        groupState.interest = roundTo(clamp(params.interest, 0, 100), 1)
      }
      groupState.updatedAt = nowMs
    }

    this.markDirty()
    return this.buildViewSync(state, params.scopeId)
  }

  /**
   * Deletes persisted affect state and reflections for a specific group workspace.
   */
  async deleteGroup(scopeId: string): Promise<boolean> {
    if (!scopeId || scopeId === GLOBAL_MEMORY_SCOPE || !isSafeObjectKey(scopeId)) return false
    this.scopeEpochs.set(scopeId, (this.scopeEpochs.get(scopeId) ?? 0) + 1)
    const state = await this.ensureLoaded()
    const didExist = Object.hasOwn(state.groups, scopeId)
    if (didExist) {
      delete state.groups[scopeId]
      state.recentReflections = state.recentReflections.filter(
        (reflectionEntry) => reflectionEntry.scopeId !== scopeId,
      )
      this.markDirty()
    }
    return didExist
  }

  /**
   * Resets a single group (or global + all groups when `scopeId` is omitted) back to effective baselines.
   */
  async resetAll(scopeId?: string, nowMs = Date.now()): Promise<EffectiveAffectView> {
    const state = await this.ensureLoaded(nowMs)
    if (scopeId && state.groups[scopeId]) {
      resetGroupAffectState(state.groups[scopeId], this.getConfig(scopeId), nowMs)
    } else {
      state.global.mood = this.config.baselineMood
      state.global.interest = this.config.baselineInterest
      state.global.vibe = describeMood(this.config.baselineMood)
      state.global.updatedAt = nowMs
      for (const groupState of Object.values(state.groups)) {
        resetGroupAffectState(groupState, this.getConfig(groupState.scopeId), nowMs)
      }
    }
    this.markDirty()
    return this.buildViewSync(state, scopeId)
  }

  /**
   * Exports a deep-cloned persisted affect state snapshot (`global`, `groups`, and `recentReflections`).
   */
  async exportSnapshot(nowMs = Date.now()): Promise<PersistedAffectState> {
    const state = await this.ensureLoaded(nowMs)
    await this.flush()
    return structuredClone(state)
  }

  /**
   * Imports a persisted affect state snapshot in either `replace` or `merge` mode and persists immediately.
   */
  async importSnapshot(
    rawState: unknown,
    mode: 'replace' | 'merge',
    nowMs = Date.now(),
  ): Promise<{ groupsImported: number; reflectionsImported: number }> {
    if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) {
      throw new Error('Invalid affect state payload')
    }
    const normalized = normalizePersistedAffectState(rawState as Record<string, unknown>)
    if (!normalized) {
      throw new Error('Invalid affect state schema')
    }

    const current = await this.ensureLoaded(nowMs)
    await this.flush()

    if (mode === 'replace') {
      this.isReadOnly = false
      this.stateEpoch++
      this.state = structuredClone(normalized)
    } else {
      this.isReadOnly = false
      this.stateEpoch++
      if (normalized.global.updatedAt >= current.global.updatedAt) {
        current.global = structuredClone(normalized.global)
      }
      for (const [scopeId, incomingGroup] of Object.entries(normalized.groups)) {
        const existingGroup = current.groups[scopeId]
        if (!existingGroup || incomingGroup.updatedAt >= existingGroup.updatedAt) {
          current.groups[scopeId] = structuredClone(incomingGroup)
        }
      }
      const seenReflectionKeys = new Set<string>()
      const mergedReflections: AffectReflectionEntry[] = []
      for (const entry of [...current.recentReflections, ...normalized.recentReflections].sort(
        (left, right) => left.timestamp - right.timestamp,
      )) {
        const key = `${entry.timestamp}|${entry.scopeId ?? ''}|${entry.thought}`
        if (seenReflectionKeys.has(key)) continue
        seenReflectionKeys.add(key)
        mergedReflections.push(structuredClone(entry))
      }
      current.recentReflections = mergedReflections.slice(-MAX_STORED_REFLECTIONS)
      this.state = current
    }

    this.markDirty()
    await this.flush()
    return {
      groupsImported: Object.keys(normalized.groups).length,
      reflectionsImported: normalized.recentReflections.length,
    }
  }

  private async collectWeightedMemories(
    memory: GroupMemoryManager,
    candidateGroups: string[],
    nowMs: number,
  ): Promise<WeightedReflectionMemory[]> {
    const weightedMemories: WeightedReflectionMemory[] = []

    for (const groupScopeId of candidateGroups) {
      if (groupScopeId.startsWith('direct:')) continue
      const groupAffectConfig = this.getConfig(groupScopeId)
      if (
        groupScopeId !== GLOBAL_MEMORY_SCOPE &&
        (!groupAffectConfig.enabled || !groupAffectConfig.memoryReflectionEnabled)
      ) {
        continue
      }

      const memoryConfig = memory.getConfig(groupScopeId)
      const groupMemoryState = await memory.getState(groupScopeId)
      for (const memoryNode of groupMemoryState.memories) {
        if (memoryNode.supersededBy) continue
        const retrievability = computeRetrievability(
          memoryNode,
          nowMs,
          memoryConfig.forgettingRateMultiplier,
        )
        const clarity = classifyClarity(retrievability, memoryConfig)
        if (clarity === 'forgotten') continue

        weightedMemories.push({
          scopeId: groupScopeId,
          groupName: groupMemoryState.groupName,
          memory: memoryNode,
          clarity,
          retrievability,
          weight: scoreMemoryForReflection(memoryNode, clarity),
        })
      }
    }

    return weightedMemories
  }

  private async evaluateReflection(params: {
    selectedMemories: WeightedReflectionMemory[]
    currentView: EffectiveAffectView
    scopeConfig: Readonly<AffectConfig>
    persona?: PersonaConfig
    groupName?: string
  }): Promise<ReflectionEvaluation> {
    if (params.scopeConfig.reflectionMode === 'llm' && this.executor) {
      const llmResult = await this.reflectWithLlm({
        executor: this.executor,
        reflectionModel: params.scopeConfig.reflectionModel,
        memories: params.selectedMemories,
        currentView: params.currentView,
        persona: params.persona,
        groupName: params.groupName,
      }).catch((err) => {
        this.logger?.warn?.('LLM memory reflection failed, falling back to heuristic:', err)
        return undefined
      })

      if (llmResult) {
        return {
          modeUsed: 'llm',
          groupMoodDelta: clamp(
            llmResult.groupMoodDelta,
            -LLM_REFLECTION_DELTA_BOUNDS.groupMood,
            LLM_REFLECTION_DELTA_BOUNDS.groupMood,
          ),
          groupInterestDelta: clamp(
            llmResult.groupInterestDelta,
            -LLM_REFLECTION_DELTA_BOUNDS.groupInterest,
            LLM_REFLECTION_DELTA_BOUNDS.groupInterest,
          ),
          globalMoodDelta: clamp(
            llmResult.globalMoodDelta,
            -LLM_REFLECTION_DELTA_BOUNDS.globalMood,
            LLM_REFLECTION_DELTA_BOUNDS.globalMood,
          ),
          globalInterestDelta: clamp(
            llmResult.globalInterestDelta,
            -LLM_REFLECTION_DELTA_BOUNDS.globalInterest,
            LLM_REFLECTION_DELTA_BOUNDS.globalInterest,
          ),
          thought: llmResult.thought,
        }
      }
    }

    const heuristicResult = computeHeuristicMemoryReflection(params.selectedMemories)
    return {
      modeUsed: 'heuristic',
      groupMoodDelta: heuristicResult.groupMoodDelta,
      groupInterestDelta: heuristicResult.groupInterestDelta,
      thought: heuristicResult.thought,
    }
  }

  /**
   * Out-of-chat periodic Memory Reminiscence Cycle:
   * Even when nobody is talking, the AI drifts naturally over time and spontaneously reviews
   * salient memories from group memory, letting those memories color group & global mood/interest.
   */
  async runMemoryReflectionCycle(params: {
    memory: GroupMemoryManager
    scopeId?: string
    persona?: PersonaConfig
    nowMs?: number
    rng?: () => number
  }): Promise<MemoryReflectionResult> {
    const nowMs = params.nowMs ?? Date.now()
    const rng = params.rng ?? Math.random
    const state = await this.ensureLoaded(nowMs)
    const entryConfig = this.getConfig(params.scopeId)

    if (!entryConfig.enabled || !entryConfig.memoryReflectionEnabled) {
      return createEmptyReflectionResult(entryConfig.reflectionMode)
    }

    // 1. Apply natural homeostatic time drift first
    this.applyDriftToState(state, nowMs, params.scopeId)

    // 2. Gather candidate workspaces:
    //    - When targeting a specific group, ONLY inspect that group's isolated memories + Global Memory Workspace
    //    - When running globally, inspect stored groups + Global Memory Workspace
    const candidateGroups = params.scopeId
      ? [params.scopeId, GLOBAL_MEMORY_SCOPE]
      : [...(await params.memory.listGroupIds()), GLOBAL_MEMORY_SCOPE]

    const weightedMemories = await this.collectWeightedMemories(params.memory, candidateGroups, nowMs)
    if (weightedMemories.length === 0) {
      this.markDirty()
      return createEmptyReflectionResult(entryConfig.reflectionMode)
    }

    const selectedMemories = selectReflectionMemories(weightedMemories, rng)
    const targetScopeId = selectedMemories[0].scopeId
    const targetGroupName = selectedMemories[0].groupName
    const scopeConfig = this.getConfig(targetScopeId)
    const currentView = this.buildViewSync(state, targetScopeId)
    const startStateEpoch = this.stateEpoch
    const startScopeEpoch = this.scopeEpochs.get(targetScopeId) ?? 0

    const evaluation = await this.evaluateReflection({
      selectedMemories,
      currentView,
      scopeConfig,
      persona: params.persona,
      groupName: targetGroupName,
    })

    // Abort committing reflection deltas if the affect state was replaced or target scope was deleted mid-LLM call.
    if (
      this.stateEpoch !== startStateEpoch ||
      (this.scopeEpochs.get(targetScopeId) ?? 0) !== startScopeEpoch ||
      this.state !== state
    ) {
      return createEmptyReflectionResult(evaluation.modeUsed)
    }

    const memoryIds = selectedMemories.map((item) => item.memory.id)
    const applied =
      targetScopeId === GLOBAL_MEMORY_SCOPE
        ? this.applyGlobalOnlyDeltaSync(state, {
            globalMoodDelta: evaluation.globalMoodDelta ?? evaluation.groupMoodDelta,
            globalInterestDelta: evaluation.globalInterestDelta ?? evaluation.groupInterestDelta,
            thought: evaluation.thought,
            memoryIds,
            source: 'memory_review',
            nowMs,
          })
        : this.applyDeltaSync(state, {
            scopeId: targetScopeId,
            groupName: targetGroupName,
            groupMoodDelta: evaluation.groupMoodDelta,
            groupInterestDelta: evaluation.groupInterestDelta,
            explicitGlobalMoodDelta: evaluation.globalMoodDelta,
            explicitGlobalInterestDelta: evaluation.globalInterestDelta,
            thought: evaluation.thought,
            memoryIds,
            source: 'memory_review',
            nowMs,
          })

    this.markDirty()

    return {
      hasReflected: true,
      scopeId: targetScopeId,
      memoryIds,
      thought: evaluation.thought,
      groupMoodDelta: applied.groupMoodDelta,
      groupInterestDelta: applied.groupInterestDelta,
      globalMoodDelta: applied.globalMoodDelta,
      globalInterestDelta: applied.globalInterestDelta,
      modeUsed: evaluation.modeUsed,
    }
  }

  private async reflectWithLlm(params: {
    executor: AgyExecutor
    reflectionModel: string
    memories: Array<{ memory: MemoryNode; clarity: 'vivid' | 'hazy' | 'dormant' }>
    currentView: EffectiveAffectView
    persona?: PersonaConfig
    groupName?: string
  }): Promise<
    | {
        thought: string
        groupMoodDelta: number
        groupInterestDelta: number
        globalMoodDelta: number
        globalInterestDelta: number
      }
    | undefined
  > {
    const prompt = buildReflectionPrompt(params)
    const llmResult = await params.executor.run({
      prompt,
      model: params.reflectionModel || undefined,
      enableWebSearch: false,
    })

    const parsed = extractFirstJsonObject(llmResult.text)
    if (!parsed) {
      this.logger?.warn?.('LLM memory reflection returned non-JSON payload, falling back to heuristic')
      return undefined
    }

    const thought =
      typeof parsed.thought === 'string'
        ? parsed.thought.trim().slice(0, MAX_LLM_THOUGHT_CHARS)
        : ''
    if (!thought) return undefined

    return {
      thought,
      groupMoodDelta: Number(parsed.groupMoodDelta) || 0,
      groupInterestDelta: Number(parsed.groupInterestDelta) || 0,
      globalMoodDelta: Number(parsed.globalMoodDelta) || 0,
      globalInterestDelta: Number(parsed.globalInterestDelta) || 0,
    }
  }

  private applyGlobalOnlyDeltaSync(
    state: PersistedAffectState,
    params: {
      globalMoodDelta: number
      globalInterestDelta: number
      thought?: string
      memoryIds?: string[]
      source: AffectReflectionEntry['source']
      nowMs: number
    },
  ) {
    const roundedGlobalMoodDelta = roundTo(params.globalMoodDelta, 1)
    const roundedGlobalInterestDelta = roundTo(params.globalInterestDelta, 1)
    applyGlobalStateDeltas(state, roundedGlobalMoodDelta, roundedGlobalInterestDelta, params.nowMs)

    if (params.thought?.trim()) {
      appendReflectionEntry(state, {
        timestamp: params.nowMs,
        source: params.source,
        scopeId: GLOBAL_MEMORY_SCOPE,
        thought: params.thought.trim().slice(0, MAX_REFLECTION_THOUGHT_CHARS),
        ...(params.memoryIds?.length ? { memoryIds: params.memoryIds } : {}),
        groupMoodDelta: 0,
        groupInterestDelta: 0,
        globalMoodDelta: roundedGlobalMoodDelta,
        globalInterestDelta: roundedGlobalInterestDelta,
      })
    }

    return {
      groupMoodDelta: 0,
      groupInterestDelta: 0,
      globalMoodDelta: roundedGlobalMoodDelta,
      globalInterestDelta: roundedGlobalInterestDelta,
    }
  }

  private applyDeltaSync(
    state: PersistedAffectState,
    params: {
      scopeId: string
      groupName?: string
      groupMoodDelta: number
      groupInterestDelta: number
      explicitGlobalMoodDelta?: number
      explicitGlobalInterestDelta?: number
      thought?: string
      memoryIds?: string[]
      source: AffectReflectionEntry['source']
      nowMs: number
    },
  ) {
    const groupState = this.getOrCreateGroupSync(state, params.scopeId, params.groupName, params.nowMs)
    const spilloverRatio = clamp(this.getConfig(params.scopeId).globalSpilloverRatio, 0, 1)

    const roundedGroupMoodDelta = roundTo(params.groupMoodDelta, 1)
    const roundedGroupInterestDelta = roundTo(params.groupInterestDelta, 1)
    // Respect globalSpilloverRatio=0 strictly: isolated groups must not spill explicit global deltas.
    const allowExplicitGlobal = spilloverRatio > 0
    const roundedGlobalMoodDelta = roundTo(
      params.explicitGlobalMoodDelta !== undefined
        ? allowExplicitGlobal
          ? params.explicitGlobalMoodDelta
          : 0
        : roundedGroupMoodDelta * spilloverRatio,
      1,
    )
    const roundedGlobalInterestDelta = roundTo(
      params.explicitGlobalInterestDelta !== undefined
        ? allowExplicitGlobal
          ? params.explicitGlobalInterestDelta
          : 0
        : roundedGroupInterestDelta * spilloverRatio,
      1,
    )

    groupState.mood = roundTo(clamp(groupState.mood + roundedGroupMoodDelta, 0, 100), 1)
    groupState.interest = roundTo(clamp(groupState.interest + roundedGroupInterestDelta, 0, 100), 1)
    groupState.updatedAt = params.nowMs

    applyGlobalStateDeltas(state, roundedGlobalMoodDelta, roundedGlobalInterestDelta, params.nowMs)

    if (params.thought?.trim()) {
      appendReflectionEntry(state, {
        timestamp: params.nowMs,
        source: params.source,
        scopeId: params.scopeId,
        thought: params.thought.trim().slice(0, MAX_REFLECTION_THOUGHT_CHARS),
        ...(params.memoryIds?.length ? { memoryIds: params.memoryIds } : {}),
        groupMoodDelta: roundedGroupMoodDelta,
        groupInterestDelta: roundedGroupInterestDelta,
        globalMoodDelta: roundedGlobalMoodDelta,
        globalInterestDelta: roundedGlobalInterestDelta,
      })
    }

    return {
      groupMoodDelta: roundedGroupMoodDelta,
      groupInterestDelta: roundedGroupInterestDelta,
      globalMoodDelta: roundedGlobalMoodDelta,
      globalInterestDelta: roundedGlobalInterestDelta,
    }
  }
}
