import type { MemoryClarity, MemoryNode, MemorySystemConfig, MemoryType } from './types.js'

const MS_PER_HOUR = 3_600_000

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

export function computeInitialStabilityHours(params: {
  type: MemoryType
  importance: number
  emotionalArousal: number
  emotionalValence: number
}): number {
  const base = BASE_STABILITY_HOURS[params.type] ?? 72
  const clampedImportance = Math.max(1, Math.min(10, params.importance))
  const clampedArousal = Math.max(0, Math.min(1, params.emotionalArousal))
  const clampedValence = Math.max(-1, Math.min(1, params.emotionalValence))

  // Importance spans 0.55x (importance=1) up to 2.05x (importance=10)
  const importanceFactor = 0.4 + clampedImportance * 0.165
  // Emotionally vivid or strongly valenced memories consolidate deeper (amygdala modulation)
  const emotionFactor = 1 + clampedArousal * 0.9 + Math.abs(clampedValence) * 0.25

  return Math.max(
    MIN_STABILITY_HOURS,
    Math.min(MAX_STABILITY_HOURS, base * importanceFactor * emotionFactor),
  )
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
  if (memory.pinned) return 1.0
  const elapsedMs = Math.max(0, nowMs - memory.lastRecalledAt)
  const elapsedHours = elapsedMs / MS_PER_HOUR

  // Superseded memories decay much faster so contradictions naturally fade away
  const effectiveStability = Math.max(
    1,
    memory.supersededBy ? memory.stabilityHours * 0.15 : memory.stabilityHours,
  )
  const effectiveRate = Math.max(0.05, rateMultiplier)
  const r = Math.exp((-elapsedHours * effectiveRate) / effectiveStability)
  return Math.max(0, Math.min(1, r))
}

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
  const prevR = computeRetrievability(memory, nowMs, rateMultiplier)
  const elapsedHours = Math.max(0, nowMs - memory.lastRecalledAt) / MS_PER_HOUR
  const relativeInterval = elapsedHours / Math.max(1, memory.stabilityHours)

  let growthFactor: number
  if (relativeInterval < 0.05) {
    // Immediate re-mention in the same conversation: minimal spacing boost
    growthFactor = 1.04
  } else if (prevR >= 0.75) {
    growthFactor = 1.22
  } else if (prevR >= 0.25) {
    // Optimal spacing zone: strongest long-term stability gain
    growthFactor = 1.65 + (1 - prevR) * 0.45
  } else {
    // Dormant cue reactivation (relearning / reconsolidation)
    growthFactor = 1.38
  }

  // Diminishing returns after many recalls
  const diminishing = 1 / (1 + memory.recallCount * 0.05)
  const appliedFactor = 1 + (growthFactor - 1) * Math.max(0.35, diminishing)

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
  if (trimmed.length <= 28) return `隐约记得：${trimmed}`
  const who = participantNames.length > 0 ? participantNames.slice(0, 2).join('、') : ''
  const about = entities.length > 0 ? entities.slice(0, 3).join('、') : trimmed.slice(0, 24)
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
  const daysAbsent = Math.max(0, (nowMs - lastSeenAt) / (MS_PER_HOUR * 24))
  if (daysAbsent <= 30) return familiarity
  const excessDays = daysAbsent - 30
  const floor = familiarity * 0.45
  const decayed = floor + (familiarity - floor) * Math.exp(-excessDays / 180)
  return Math.round(decayed * 10) / 10
}
