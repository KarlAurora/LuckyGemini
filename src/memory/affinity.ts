import { neutralizeActionTags } from '../utils/fs.js'
import { clamp, MS_PER_DAY, MS_PER_SECOND, roundTo } from '../utils/math.js'
import { computeEffectiveFamiliarity } from './forgetting.js'
import type { AffinityEventEntry, AffinityTierId, MemberProfile } from './types.js'

/** Neutral starting affinity on the unified 0..100 scale (`warmth = 0.00`). */
export const DEFAULT_PROFILE_AFFINITY = 50
/** Neutral legacy warmth mirror (`-1..+1`). */
export const DEFAULT_PROFILE_WARMTH = 0
export const MIN_AFFINITY = 0
export const MAX_AFFINITY = 100
export const MAX_RECENT_AFFINITY_EVENTS = 6
export const MAX_AFFINITY_REASON_CHARS = 48
export const MAX_RELATIONSHIP_NOTE_CHARS = 80

/** Bounds for single-update raw affinity deltas before non-linear damping. */
export const AFFINITY_DELTA_BOUNDS = {
  chatPassivePositive: 1.5,
  chatPassiveNegative: -2.8,
  modelPositive: 6,
  modelNegative: -8,
  consolidationPositive: 8,
  consolidationNegative: -10,
  reflectionPositive: 2.5,
  reflectionNegative: -2.5,
} as const

/** Anti-spam cooldown thresholds (ms). */
const PASSIVE_AFFINITY_COOLDOWN_MS = 45 * MS_PER_SECOND
const MODEL_BURST_DAMP_WINDOW_MS = 120 * MS_PER_SECOND
const MODEL_BURST_SAME_SIGN_SCALE = 0.45
const RAPID_FAMILIARITY_BURST_MS = 20 * MS_PER_SECOND
const AFFINITY_COOLING_GRACE_DAYS = 45
const AFFINITY_COOLING_TAU_DAYS = 210
const HIGH_AFFINITY_COOLING_ANCHOR = 60
const HIGH_AFFINITY_COOLING_MAX_RATIO = 0.18
const GRUDGE_SOFTEN_ANCHOR = 46
const MILD_GRUDGE_SOFTEN_RATIO = 0.35
const DEEP_HOSTILITY_SOFTEN_RATIO = 0.12

const FAMILIARITY_GROWTH_RATE = 0.03
const MIN_FAMILIARITY_GAIN = 0.25

/** Semantic metadata for one band on the 0..100 affinity scale. */
export interface AffinityTierDescriptor {
  id: AffinityTierId
  min: number
  max: number
  label: string
  shortLabel: string
  attitudeGuidance: string
}

/** Ordered high-to-low semantic tiers for the 0..100 affinity scale. */
export const AFFINITY_TIERS: readonly AffinityTierDescriptor[] = [
  {
    id: 'devoted',
    min: 95,
    max: 100,
    label: '灵魂羁绊',
    shortLabel: '羁绊',
    attitudeGuidance: '极度信任与无条件偏爱，默契十足，会挂念对方、自然护短，但在外人面前仍保有人设分寸。',
  },
  {
    id: 'confidant',
    min: 85,
    max: 94.999,
    label: '挚友·偏爱',
    shortLabel: '挚友',
    attitudeGuidance: '非常信赖且偏爱，放松交心，愿意主动关心、分享小情绪，心情不好时也愿对TA卸下防备。',
  },
  {
    id: 'close',
    min: 70,
    max: 84.999,
    label: '亲近·熟络',
    shortLabel: '亲近',
    attitudeGuidance: '很信任放松，可自然互损开玩笑、接梗打闹，乐意捧场和帮忙。',
  },
  {
    id: 'friendly',
    min: 55,
    max: 69.999,
    label: '友善·聊得来',
    shortLabel: '友善',
    attitudeGuidance: '印象不错，语气轻松友好，愿意顺着话题多聊两句，保持自然分寸。',
  },
  {
    id: 'neutral',
    min: 45,
    max: 54.999,
    label: '初识·中性',
    shortLabel: '中性',
    attitudeGuidance: '礼貌自然、不卑不亢，不刻意讨好也不冷淡，按正常群友边界相处。',
  },
  {
    id: 'cool',
    min: 30,
    max: 44.999,
    label: '微冷·拘谨',
    shortLabel: '微冷',
    attitudeGuidance: '略带客套或小芥蒂，公事公办、回复偏简短，不主动凑近或接过度亲密的玩笑。',
  },
  {
    id: 'guarded',
    min: 15,
    max: 29.999,
    label: '戒备·疏离',
    shortLabel: '戒备',
    attitudeGuidance: '明显有防备和疏离感，语气冷淡敷衍，不交心、少搭茬，对挑衅会冷处理或直接点破。',
  },
  {
    id: 'hostile',
    min: 0,
    max: 14.999,
    label: '厌恶·排斥',
    shortLabel: '排斥',
    attitudeGuidance: '强烈反感与排斥，冷脸防备，尽量少理睬，对方继续招惹时会直接呛回去或无视。',
  },
] as const

/** Comprehensive, time-decayed relationship snapshot computed for a `MemberProfile`. */
export interface MemberRelationshipView {
  userId: string
  rawAffinity: number
  effectiveAffinity: number
  warmth: number
  rawFamiliarity: number
  effectiveFamiliarity: number
  tier: AffinityTierDescriptor
  familiarityLabel: string
  relationshipStage: string
  attitudeGuidance: string
}

/** Cross-system modulation weights derived from a member's effective affinity. */
export interface AffinitySocialWeights {
  /** Multiplier on how strongly this member's message moves the bot's mood (0.65..1.4) */
  moodImpactScale: number
  /** Additive pull on speaking interest when this member interacts (-3.5..+2.8) */
  interestPullBonus: number
  /** Lurk eagerness multiplier when this member recently spoke (0.75..1.35) */
  lurkEagernessMultiplier: number
  /** Mood bias applied when this member directly addresses the bot (-2.0..+1.5) */
  directAddressMoodBias: number
}

/** Converts legacy warmth (`-1..+1`) into unified affinity (`0..100`). */
export function warmthToAffinity(warmth: number): number {
  const safeWarmth = Number.isFinite(warmth) ? clamp(warmth, -1, 1) : DEFAULT_PROFILE_WARMTH
  return roundTo(clamp(50 + safeWarmth * 50, MIN_AFFINITY, MAX_AFFINITY), 1)
}

/** Converts unified affinity (`0..100`) into legacy warmth (`-1..+1`). */
export function affinityToWarmth(affinity: number): number {
  const safeAffinity = Number.isFinite(affinity)
    ? clamp(affinity, MIN_AFFINITY, MAX_AFFINITY)
    : DEFAULT_PROFILE_AFFINITY
  return roundTo(clamp((safeAffinity - 50) / 50, -1, 1), 2)
}

/**
 * Resolves a profile's canonical raw affinity (`0..100`), falling back seamlessly
 * to `warmthToAffinity(profile.warmth)` for legacy persisted profiles without `affinity`.
 */
export function resolveProfileAffinity(
  profile: Pick<MemberProfile, 'affinity' | 'warmth'>,
): number {
  if (typeof profile.affinity === 'number' && Number.isFinite(profile.affinity)) {
    return roundTo(clamp(profile.affinity, MIN_AFFINITY, MAX_AFFINITY), 1)
  }
  return warmthToAffinity(profile.warmth)
}

/** Synchronizes `profile.affinity` (0..100) and `profile.warmth` (-1..+1) in-place. */
export function syncProfileAffinityAndWarmth(
  profile: MemberProfile,
  source: 'affinity' | 'warmth' = 'affinity',
): void {
  if (source === 'warmth' && Number.isFinite(profile.warmth)) {
    profile.warmth = roundTo(clamp(profile.warmth, -1, 1), 2)
    profile.affinity = warmthToAffinity(profile.warmth)
    return
  }
  const affinity = resolveProfileAffinity(profile)
  profile.affinity = affinity
  profile.warmth = affinityToWarmth(affinity)
}

/** Maps a 0..100 affinity score to its semantic tier descriptor. */
export function describeAffinityTier(affinity: number): AffinityTierDescriptor {
  const safe = Number.isFinite(affinity) ? clamp(affinity, MIN_AFFINITY, MAX_AFFINITY) : DEFAULT_PROFILE_AFFINITY
  for (const tier of AFFINITY_TIERS) {
    if (safe >= tier.min) return tier
  }
  return AFFINITY_TIERS[AFFINITY_TIERS.length - 1]
}

/** Maps a 0..100 familiarity score to a human-readable acquaintance depth label. */
export function describeFamiliarity(familiarity: number): string {
  const safe = Number.isFinite(familiarity) ? clamp(familiarity, 0, 100) : 0
  if (safe >= 85) return '知根知底'
  if (safe >= 65) return '非常熟稔'
  if (safe >= 45) return '比较熟悉'
  if (safe >= 25) return '渐渐脸熟'
  if (safe >= 10) return '略有印象'
  return '初次见面'
}

/**
 * Combines effective affinity (emotional liking/trust) and familiarity (depth of acquaintance)
 * into a realistic composite social relationship stage label.
 */
export function describeRelationshipStage(
  effectiveAffinity: number,
  effectiveFamiliarity: number,
): string {
  const aff = clamp(effectiveAffinity, MIN_AFFINITY, MAX_AFFINITY)
  const fam = clamp(effectiveFamiliarity, 0, 100)

  if (aff >= 95) return fam >= 60 ? '灵魂挚交' : '一见倾心的羁绊'
  if (aff >= 85) return fam >= 55 ? '偏爱挚友' : '极投缘的密友'
  if (aff >= 70) return fam >= 45 ? '熟络好友' : '一见如故的新友'
  if (aff >= 55) return fam >= 45 ? '友善老群友' : '印象不错的朋友'
  if (aff >= 45) return fam >= 45 ? '熟面孔·普通群友' : fam >= 15 ? '点头之交' : '初识路人'
  if (aff >= 30) return fam >= 45 ? '略生疏的熟人' : '客套微冷的对象'
  if (aff >= 15) return fam >= 45 ? '心存芥蒂的旧识' : '戒备疏离的对象'
  return fam >= 45 ? '明确反感的老冤家' : '极度排斥的对象'
}

/**
 * Computes long-term time-drifted effective affinity without mutating persisted state.
 * - Close bonds cool only gently over months of absence (preserving high loyalty floors).
 * - Minor awkwardness softens slowly over long silence; deep hostility mostly persists.
 */
export function computeEffectiveAffinity(
  rawAffinity: number,
  lastSeenAt: number,
  nowMs: number,
): number {
  const safeAffinity = Number.isFinite(rawAffinity)
    ? clamp(rawAffinity, MIN_AFFINITY, MAX_AFFINITY)
    : DEFAULT_PROFILE_AFFINITY
  const daysAbsent = Math.max(0, (nowMs - lastSeenAt) / MS_PER_DAY)
  if (daysAbsent <= AFFINITY_COOLING_GRACE_DAYS) return roundTo(safeAffinity, 1)

  const excessDays = daysAbsent - AFFINITY_COOLING_GRACE_DAYS
  const decayFactor = Math.exp(-excessDays / AFFINITY_COOLING_TAU_DAYS)

  if (safeAffinity > HIGH_AFFINITY_COOLING_ANCHOR) {
    const floor =
      safeAffinity - (safeAffinity - HIGH_AFFINITY_COOLING_ANCHOR) * HIGH_AFFINITY_COOLING_MAX_RATIO
    return roundTo(floor + (safeAffinity - floor) * decayFactor, 1)
  }

  if (safeAffinity < GRUDGE_SOFTEN_ANCHOR) {
    const softenRatio = safeAffinity < 25 ? DEEP_HOSTILITY_SOFTEN_RATIO : MILD_GRUDGE_SOFTEN_RATIO
    const ceiling = safeAffinity + (GRUDGE_SOFTEN_ANCHOR - safeAffinity) * softenRatio
    return roundTo(ceiling - (ceiling - safeAffinity) * decayFactor, 1)
  }

  return roundTo(safeAffinity, 1)
}

/** Builds a full, read-only relationship view for prompts, commands, and WebUI. */
export function buildMemberRelationshipView(
  profile: MemberProfile,
  nowMs = Date.now(),
): MemberRelationshipView {
  const rawAffinity = resolveProfileAffinity(profile)
  const effectiveAffinity = computeEffectiveAffinity(rawAffinity, profile.lastSeenAt, nowMs)
  const rawFamiliarity = Number.isFinite(profile.familiarity) ? clamp(profile.familiarity, 0, 100) : 0
  const effectiveFamiliarity = computeEffectiveFamiliarity(rawFamiliarity, profile.lastSeenAt, nowMs)
  const tier = describeAffinityTier(effectiveAffinity)
  const familiarityLabel = describeFamiliarity(effectiveFamiliarity)
  const relationshipStage = describeRelationshipStage(effectiveAffinity, effectiveFamiliarity)

  let attitudeGuidance = tier.attitudeGuidance
  if (effectiveAffinity >= 70 && effectiveFamiliarity < 35) {
    attitudeGuidance = '虽然认识还不算久，但非常投缘有好感，语气热情自然又保留一点新鲜分寸。'
  } else if (effectiveAffinity >= 45 && effectiveAffinity < 55 && effectiveFamiliarity >= 50) {
    attitudeGuidance = '在群里经常见面的熟面孔，聊得来可以自然搭话，但没有特别偏爱或过度亲密。'
  } else if (effectiveAffinity < 30 && effectiveFamiliarity >= 50) {
    attitudeGuidance = '彼此很熟悉但关系已经变差，你知道对方的风格且抱有明显戒心，回复简短冷淡、不给好脸色。'
  }

  return {
    userId: profile.userId,
    rawAffinity,
    effectiveAffinity,
    warmth: affinityToWarmth(effectiveAffinity),
    rawFamiliarity: roundTo(rawFamiliarity, 1),
    effectiveFamiliarity: roundTo(effectiveFamiliarity, 1),
    tier,
    familiarityLabel,
    relationshipStage,
    attitudeGuidance,
  }
}

/**
 * Computes non-linear, asymmetric damped affinity delta:
 * - Positive gains face progressive resistance at high affinity (hard to max out, rewarding real depth)
 *   and healthy skepticism when recovering from low affinity.
 * - Negative drops are softened for minor friction with close friends (trust buffer),
 *   while major hostility/betrayal still hits hard, and taper cleanly near 0.
 */
export function computeDampedAffinityDelta(params: {
  currentAffinity: number
  rawDelta: number
  gainMultiplier?: number
  lossMultiplier?: number
  isBurstRepeat?: boolean
}): number {
  const { currentAffinity, rawDelta } = params
  if (!Number.isFinite(rawDelta) || rawDelta === 0) return 0

  const current = clamp(currentAffinity, MIN_AFFINITY, MAX_AFFINITY)
  const gainMult = clamp(params.gainMultiplier ?? 1.0, 0.2, 3.0)
  const lossMult = clamp(params.lossMultiplier ?? 1.0, 0.2, 3.0)
  const burstScale = params.isBurstRepeat ? MODEL_BURST_SAME_SIGN_SCALE : 1.0

  if (rawDelta > 0) {
    let resistance: number
    if (current < 25) {
      resistance = 0.55 // Deep distrust heals cautiously
    } else if (current < 45) {
      resistance = 0.72 // Guarded/cool warms up carefully
    } else if (current < 68) {
      resistance = 0.92 // Natural acquaintance -> friendly progression
    } else if (current < 82) {
      resistance = 0.62 // Close friend tier requires genuine moments
    } else if (current < 92) {
      resistance = 0.34 // Confidant tier grows slowly
    } else {
      resistance = 0.14 // 92..100 ultra-rare devotion band
    }
    const scaled = rawDelta * resistance * gainMult * burstScale
    return roundTo(Math.min(MAX_AFFINITY - current, Math.max(0.1, scaled)), 1)
  }

  // Negative delta
  const absDelta = Math.abs(rawDelta)
  let sensitivity: number
  if (current >= 78 && absDelta <= 3) {
    // High trust buffers tiny playful teasing or minor misunderstandings
    sensitivity = 0.62
  } else if (current >= 78 && absDelta >= 5) {
    // Serious betrayal from a trusted friend stings harder
    sensitivity = 1.12
  } else if (current <= 12) {
    // Smooth taper approaching 0 floor
    sensitivity = 0.38
  } else if (current <= 25) {
    sensitivity = 0.68
  } else {
    sensitivity = 1.0
  }

  const scaled = -absDelta * sensitivity * lossMult * burstScale
  return roundTo(Math.max(MIN_AFFINITY - current, Math.min(-0.1, scaled)), 1)
}

/**
 * Applies an affinity update onto a `MemberProfile` in-place, synchronizing `warmth`,
 * enforcing passive/burst cooldown damping, and appending a bounded event history record.
 */
export function applyAffinityDeltaToProfile(params: {
  profile: MemberProfile
  rawDelta: number
  source: AffinityEventEntry['source']
  reason?: string
  nowMs: number
  gainMultiplier?: number
  lossMultiplier?: number
  bypassDamping?: boolean
}): { appliedDelta: number; previousAffinity: number; nextAffinity: number; wasSuppressed: boolean } {
  const { profile, source, nowMs } = params
  const rawCurrent = resolveProfileAffinity(profile)
  const effectiveCurrent = computeEffectiveAffinity(rawCurrent, profile.lastSeenAt, nowMs)

  if (!Number.isFinite(params.rawDelta) || params.rawDelta === 0) {
    syncProfileAffinityAndWarmth(profile, 'affinity')
    return {
      appliedDelta: 0,
      previousAffinity: effectiveCurrent,
      nextAffinity: effectiveCurrent,
      wasSuppressed: false,
    }
  }

  // Anti-spam cooldown for passive heuristic chat nudges (still lets strong direct insults land)
  if (
    source === 'chat' &&
    params.rawDelta > 0 &&
    profile.lastAffinityChangeAt &&
    nowMs - profile.lastAffinityChangeAt < PASSIVE_AFFINITY_COOLDOWN_MS
  ) {
    return {
      appliedDelta: 0,
      previousAffinity: effectiveCurrent,
      nextAffinity: effectiveCurrent,
      wasSuppressed: true,
    }
  }

  const lastEvent = profile.recentAffinityEvents?.[profile.recentAffinityEvents.length - 1]
  const isBurstRepeat = Boolean(
    source === 'model' &&
      lastEvent &&
      lastEvent.source === 'model' &&
      nowMs - lastEvent.timestamp < MODEL_BURST_DAMP_WINDOW_MS &&
      Math.sign(lastEvent.delta) === Math.sign(params.rawDelta),
  )

  const appliedDelta = params.bypassDamping
    ? roundTo(clamp(effectiveCurrent + params.rawDelta, MIN_AFFINITY, MAX_AFFINITY) - effectiveCurrent, 1)
    : computeDampedAffinityDelta({
        currentAffinity: effectiveCurrent,
        rawDelta: params.rawDelta,
        gainMultiplier: params.gainMultiplier,
        lossMultiplier: params.lossMultiplier,
        isBurstRepeat,
      })

  const nextAffinity = roundTo(clamp(effectiveCurrent + appliedDelta, MIN_AFFINITY, MAX_AFFINITY), 1)
  profile.affinity = nextAffinity
  profile.warmth = affinityToWarmth(nextAffinity)
  profile.updatedAt = nowMs

  if (Math.abs(appliedDelta) >= 0.1) {
    profile.lastAffinityChangeAt = nowMs
    const cleanReason = params.reason
      ? neutralizeActionTags(params.reason.trim()).slice(0, MAX_AFFINITY_REASON_CHARS)
      : undefined
    const entry: AffinityEventEntry = {
      timestamp: nowMs,
      delta: appliedDelta,
      resultingAffinity: nextAffinity,
      source,
      ...(cleanReason ? { reason: cleanReason } : {}),
    }
    const history = Array.isArray(profile.recentAffinityEvents) ? [...profile.recentAffinityEvents] : []
    history.push(entry)
    profile.recentAffinityEvents = history.slice(-MAX_RECENT_AFFINITY_EVENTS)
  }

  return {
    appliedDelta,
    previousAffinity: effectiveCurrent,
    nextAffinity,
    wasSuppressed: false,
  }
}

/**
 * Computes anti-spam familiarity increment for an observed message:
 * - Rapid burst spam (<20s) is heavily damped (`0.15x`) so flooding cannot inflate familiarity.
 * - Direct interaction with the bot (`isDirectInteraction`) carries much more weight than
 *   background group chatter between other people.
 * - Ultra-short filler messages (`<= 2` chars) carry reduced weight.
 */
export function computeFamiliarityIncrement(params: {
  effectiveFamiliarity: number
  lastTouchAt?: number
  nowMs: number
  contentLength: number
  isDirectInteraction?: boolean
}): number {
  const { effectiveFamiliarity, lastTouchAt, nowMs, contentLength, isDirectInteraction } = params
  const baseGain = Math.max(
    MIN_FAMILIARITY_GAIN,
    (100 - clamp(effectiveFamiliarity, 0, 100)) * FAMILIARITY_GROWTH_RATE,
  )

  const isRapidBurst = Boolean(lastTouchAt && nowMs - lastTouchAt < RAPID_FAMILIARITY_BURST_MS)
  const burstFactor = isRapidBurst ? 0.15 : 1.0
  const interactionFactor = isDirectInteraction ? 1.85 : 0.6
  const lengthFactor = contentLength <= 2 ? 0.4 : contentLength >= 14 ? 1.15 : 0.9

  const rawIncrement = baseGain * burstFactor * interactionFactor * lengthFactor
  return roundTo(clamp(rawIncrement, isRapidBurst ? 0.05 : 0.1, 4.5), 2)
}

/**
 * Translates a speaker's effective affinity (`0..100`) into modulation weights for
 * Mood sensitivity, Speaking Interest pull, and Lurking eagerness.
 */
export function computeAffinitySocialWeights(
  effectiveAffinity: number,
  couplingStrength = 0.65,
): AffinitySocialWeights {
  const strength = clamp(couplingStrength, 0, 1)
  if (strength === 0) {
    return {
      moodImpactScale: 1,
      interestPullBonus: 0,
      lurkEagernessMultiplier: 1,
      directAddressMoodBias: 0,
    }
  }

  // Normalized centered affinity in [-1, +1]
  const norm = clamp((effectiveAffinity - 50) / 50, -1, 1)

  const moodImpactScale = roundTo(
    clamp(1 + (norm >= 0 ? norm * 0.42 : -norm * 0.25) * strength, 0.65, 1.42),
    3,
  )
  const interestPullBonus = roundTo((norm >= 0 ? norm * 2.8 : norm * 3.5) * strength, 2)
  const lurkEagernessMultiplier = roundTo(
    clamp(1 + (norm >= 0 ? norm * 0.35 : norm * 0.28) * strength, 0.72, 1.35),
    3,
  )
  const directAddressMoodBias = roundTo((norm >= 0 ? norm * 1.4 : norm * 2.2) * strength, 2)

  return {
    moodImpactScale,
    interestPullBonus,
    lurkEagernessMultiplier,
    directAddressMoodBias,
  }
}

/**
 * Formats a concise human-readable summary of recent affinity shifts for prompts/commands.
 */
export function formatRecentAffinityEvents(
  events: readonly AffinityEventEntry[] | undefined,
  maxItems = 2,
): string[] {
  if (!events || events.length === 0) return []
  return events
    .slice(-maxItems)
    .reverse()
    .map((event) => {
      const sign = event.delta > 0 ? `+${event.delta}` : `${event.delta}`
      return event.reason ? `${event.reason} (${sign})` : `互动印象变动 (${sign})`
    })
}
