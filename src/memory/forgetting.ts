import { clamp, roundTo } from '../utils/math.js'
import type { MemoryClarity, MemoryNode, MemorySystemConfig, MemoryType } from './types.js'

const MS_PER_HOUR = 3_600_000
const HOURS_PER_DAY = 24
const DEFAULT_BASE_STABILITY_HOURS = 72
const SUPERSEDED_STABILITY_FACTOR = 0.15
const MIN_EFFECTIVE_RATE = 0.05
const IMPORTANCE_BASE_FACTOR = 0.4
const IMPORTANCE_SLOPE = 0.165
const AROUSAL_WEIGHT = 0.9
const VALENCE_WEIGHT = 0.25
const IMMEDIATE_RECALL_INTERVAL_THRESHOLD = 0.05
const IMMEDIATE_RECALL_GROWTH = 1.04
const HIGH_RETRIEVABILITY_THRESHOLD = 0.75
const HIGH_RETRIEVABILITY_GROWTH = 1.22
const OPTIMAL_SPACING_THRESHOLD = 0.25
const OPTIMAL_SPACING_BASE_GROWTH = 1.65
const OPTIMAL_SPACING_BONUS = 0.45
const DORMANT_REACTIVATION_GROWTH = 1.38
const RECALL_DIMINISHING_RATE = 0.05
const RECALL_DIMINISHING_FLOOR = 0.35
const SHORT_SUMMARY_GIST_LEN = 28
const FALLBACK_GIST_PARTICIPANTS = 2
const FALLBACK_GIST_ENTITIES = 3
const FALLBACK_GIST_SNIPPET_LEN = 24
const FAMILIARITY_GRACE_DAYS = 30
const FAMILIARITY_FLOOR_RATIO = 0.45
const FAMILIARITY_DECAY_TAU_DAYS = 180

/**
 * Baseline stability S0 (in hours) by memory type, reflecting cognitive differences
 * between transient episodic details vs durable semantic/social knowledge.
 */
const BASE_STABILITY_HOURS: Record<MemoryType, number> = {
  episode: 36,
  event: 72,
  commitment: 96,
  fact: 168,
  preference: 240,
  inside_joke: 240,
  relationship: 336,
  reflection: 480,
}

const MAX_STABILITY_HOURS = 24 * 365 // 1 year cap for non-pinned memories
const MIN_STABILITY_HOURS = 6

/**
 * Computes initial memory stability S0 (in hours) from memory type, importance,
 * and emotional salience (arousal + valence magnitude).
 */
export function computeInitialStabilityHours(params: {
  type: MemoryType
  importance: number
  emotionalArousal: number
  emotionalValence: number
}): number {
  const base = BASE_STABILITY_HOURS[params.type] ?? DEFAULT_BASE_STABILITY_HOURS
  const clampedImportance = clamp(params.importance, 1, 10)
  const clampedArousal = clamp(params.emotionalArousal, 0, 1)
  const clampedValence = clamp(params.emotionalValence, -1, 1)

  // Importance spans 0.565x (importance=1) up to 2.05x (importance=10)
  const importanceFactor = IMPORTANCE_BASE_FACTOR + clampedImportance * IMPORTANCE_SLOPE
  // Emotionally vivid or strongly valenced memories consolidate deeper (amygdala modulation)
  const emotionFactor = 1 + clampedArousal * AROUSAL_WEIGHT + Math.abs(clampedValence) * VALENCE_WEIGHT

  return clamp(base * importanceFactor * emotionFactor, MIN_STABILITY_HOURS, MAX_STABILITY_HOURS)
}

/**
 * Computes current retrievability R(t) in [0, 1] using an exponential Ebbinghaus decay curve:
 *   R(t) = exp(-elapsedHours * rateMultiplier / effectiveStability)
 */
export function computeRetrievability(
  memory: MemoryNode,
  nowMs: number,
  rateMultiplier = 1.0,
): number {
  if (memory.isPinned) return 1.0
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
  const safeLastRecalled = Number.isFinite(memory.lastRecalledAt) ? memory.lastRecalledAt : safeNow
  const elapsedMs = Math.max(0, safeNow - safeLastRecalled)
  const elapsedHours = elapsedMs / MS_PER_HOUR

  const rawStability =
    Number.isFinite(memory.stabilityHours) && memory.stabilityHours > 0
      ? memory.stabilityHours
      : MIN_STABILITY_HOURS

  // Superseded memories decay much faster so contradictions naturally fade away
  const effectiveStability = Math.max(
    1,
    memory.supersededBy ? rawStability * SUPERSEDED_STABILITY_FACTOR : rawStability,
  )
  const safeRateMultiplier = Number.isFinite(rateMultiplier) ? rateMultiplier : 1.0
  const effectiveRate = Math.max(MIN_EFFECTIVE_RATE, safeRateMultiplier)
  const retrievability = Math.exp((-elapsedHours * effectiveRate) / effectiveStability)
  return Number.isFinite(retrievability) ? clamp(retrievability, 0, 1) : 0
}

/**
 * Maps a continuous retrievability value `R(t)` into discrete cognitive clarity tiers.
 */
export function classifyClarity(
  retrievability: number,
  config: Pick<MemorySystemConfig, 'vividThreshold' | 'hazyThreshold' | 'forgetThreshold'>,
): MemoryClarity {
  if (retrievability >= config.vividThreshold) return 'vivid'
  if (retrievability >= config.hazyThreshold) return 'hazy'
  if (retrievability >= config.forgetThreshold) return 'dormant'
  return 'forgotten'
}

/**
 * Applies realistic spaced-repetition reinforcement when a memory is recalled.
 * - Rapid back-to-back recalls yield tiny stability gain (prevents artificial immortality).
 * - Recalling a memory after meaningful decay ("desirable difficulty") produces strong consolidation.
 * - Waking a dormant memory via a cue triggers reconsolidation.
 */
export function reinforceMemoryOnRecall(
  memory: MemoryNode,
  nowMs: number,
  rateMultiplier = 1.0,
): MemoryNode {
  const prevRetrievability = computeRetrievability(memory, nowMs, rateMultiplier)
  const elapsedHours = Math.max(0, nowMs - memory.lastRecalledAt) / MS_PER_HOUR
  const relativeInterval = elapsedHours / Math.max(1, memory.stabilityHours)

  let growthFactor: number
  if (relativeInterval < IMMEDIATE_RECALL_INTERVAL_THRESHOLD) {
    // Immediate re-mention in the same conversation: minimal spacing boost
    growthFactor = IMMEDIATE_RECALL_GROWTH
  } else if (prevRetrievability >= HIGH_RETRIEVABILITY_THRESHOLD) {
    growthFactor = HIGH_RETRIEVABILITY_GROWTH
  } else if (prevRetrievability >= OPTIMAL_SPACING_THRESHOLD) {
    // Optimal spacing zone: strongest long-term stability gain
    growthFactor = OPTIMAL_SPACING_BASE_GROWTH + (1 - prevRetrievability) * OPTIMAL_SPACING_BONUS
  } else {
    // Dormant cue reactivation (relearning / reconsolidation)
    growthFactor = DORMANT_REACTIVATION_GROWTH
  }

  // Diminishing returns after many recalls
  const diminishing = 1 / (1 + memory.recallCount * RECALL_DIMINISHING_RATE)
  const appliedFactor = 1 + (growthFactor - 1) * Math.max(RECALL_DIMINISHING_FLOOR, diminishing)

  return {
    ...memory,
    stabilityHours: Math.min(MAX_STABILITY_HOURS, memory.stabilityHours * appliedFactor),
    lastRecalledAt: nowMs,
    recallCount: memory.recallCount + 1,
  }
}

/**
 * Generates a realistic "hazy" gist fallback if an explicit gist wasn't provided.
 */
export function createHazyGist(summary: string, entities: string[], participantNames: string[]): string {
  const trimmed = summary.trim()
  if (trimmed.length <= SHORT_SUMMARY_GIST_LEN) return `隐约记得：${trimmed}`
  const who = participantNames.length > 0 ? participantNames.slice(0, FALLBACK_GIST_PARTICIPANTS).join('、') : ''
  const about =
    entities.length > 0
      ? entities.slice(0, FALLBACK_GIST_ENTITIES).join('、')
      : trimmed.slice(0, FALLBACK_GIST_SNIPPET_LEN)
  if (who && about) {
    return `好像记得${who}之前聊过关于「${about}」的事，具体细节有点模糊了`
  }
  return `隐约记得之前提过「${about}」相关的事，但记不太清细节了`
}

/**
 * Member familiarity gradually cools during very long absences (>30 days),
 * while preserving a floor for close friends.
 */
export function computeEffectiveFamiliarity(
  familiarity: number,
  lastSeenAt: number,
  nowMs: number,
): number {
  const daysAbsent = Math.max(0, (nowMs - lastSeenAt) / (MS_PER_HOUR * HOURS_PER_DAY))
  if (daysAbsent <= FAMILIARITY_GRACE_DAYS) return familiarity
  const excessDays = daysAbsent - FAMILIARITY_GRACE_DAYS
  const floor = familiarity * FAMILIARITY_FLOOR_RATIO
  const decayed = floor + (familiarity - floor) * Math.exp(-excessDays / FAMILIARITY_DECAY_TAU_DAYS)
  return roundTo(decayed, 1)
}
