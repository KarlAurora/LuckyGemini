import type { Bot } from '@luckylillia/plugin-sdk'
import type { WorkingMessage } from '../memory/types.js'
import { clamp, roundTo } from '../utils/math.js'

const MS_PER_SECOND = 1_000
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
const HOURS_PER_DAY = 24
const MINUTES_PER_HOUR = 60
const SUNDAY_DAY_INDEX = 0
const FRIDAY_DAY_INDEX = 5
const FRIDAY_EVENING_START_HOUR = 18
const FRIDAY_EVENING_BOOST = 0.12
const SUNDAY_LATE_START_HOUR = 22
const SUNDAY_LATE_PENALTY = 0.1
const MIN_BOREDOM_TAU_HOURS = 0.25
const MIN_AFFECT_MULTIPLIER = 0.1
const MAX_AFFECT_MULTIPLIER = 3.0
const CLOCK_SKEW_TOLERANCE_MS = 5_000
const MIN_LURK_TICK_INTERVAL_SEC = 15

export type GroupPresenceMode = 'lurking' | 'active'

export type CircadianProfile = 'normal' | 'night_owl' | 'student' | 'uniform'

/**
 * Configuration for the per-group Lurking / Active human-like presence engine.
 */
export interface PresenceConfig {
  /** Enable human-like lurking / active dual-state group chat engine */
  enabled: boolean
  /** Fixed interval (seconds) between probabilistic lurking scan ticks */
  lurkTickIntervalSec: number
  /** Baseline probability per lurking tick at 1.0x multiplier (0..1) */
  lurkBaseScanProbability: number
  /** Upper cap for lurking scan probability per tick (0..1) */
  lurkMaxScanProbability: number
  /** Daily & weekly activity rhythm curve */
  circadianProfile: CircadianProfile
  /** Time constant (hours) governing how fast boredom multiplier grows since last active */
  lurkBoredomGrowthHours: number
  /** Maximum extra multiplier from boredom when away from active chat for a long time */
  lurkBoredomMaxMultiplier: number
  /** Max recent messages included in a lurking short-context scan */
  lurkShortContextMaxMessages: number
  /** Only messages within this recent time window (minutes) are included in lurking short-context scan */
  lurkShortContextWindowMinutes: number
  /** Silence duration (minutes) before a lurking scan considers starting a new topic in a cold group */
  lurkColdGroupThresholdMinutes: number
  /** Max consecutive cold-group topic starters without any human reply (prevents talking to oneself) */
  lurkMaxConsecutiveColdRevives: number
  /** Silence duration (minutes) in active mode before automatically returning to lurking */
  activeIdleTimeoutMinutes: number
  /** Short debounce (ms) in active mode to batch rapid back-to-back messages before scanning */
  activeDebounceMs: number
  /** Maximum wait (ms) while batching rapid messages in active mode so busy groups aren't starved */
  activeMaxBatchWaitMs: number
  /** Auto-return to lurking after N consecutive [[silent]] scans in active mode (0 = disabled) */
  activeMaxSilentScans: number
}

export const DEFAULT_PRESENCE_CONFIG: PresenceConfig = {
  enabled: true,
  lurkTickIntervalSec: 120,
  lurkBaseScanProbability: 0.12,
  lurkMaxScanProbability: 0.85,
  circadianProfile: 'normal',
  lurkBoredomGrowthHours: 4,
  lurkBoredomMaxMultiplier: 3.0,
  lurkShortContextMaxMessages: 8,
  lurkShortContextWindowMinutes: 30,
  lurkColdGroupThresholdMinutes: 90,
  lurkMaxConsecutiveColdRevives: 1,
  activeIdleTimeoutMinutes: 10,
  activeDebounceMs: 2500,
  activeMaxBatchWaitMs: 8000,
  activeMaxSilentScans: 5,
}

/**
 * Factor-by-factor breakdown of a lurking scan probability calculation.
 */
export interface LurkProbabilityBreakdown {
  probability: number
  baseProbability: number
  hourMultiplier: number
  weekdayMultiplier: number
  boredomMultiplier: number
  affectMultiplier: number
  hoursSinceActive: number
}

/**
 * Mutable per-group runtime presence record tracked by `GroupPresenceManager`.
 */
export interface GroupPresenceRecord {
  scopeId: string
  groupId?: string
  channelId: string
  groupName?: string
  selfId: string
  bot: Bot
  mode: GroupPresenceMode
  /** Timestamp of the last completed scan (watermark for lurking short-context slicing & [新] markers) */
  lastScanAt: number
  /** Timestamp when the group was last active (entering/staying/leaving active); drives boredom curve */
  lastActiveAt: number
  /** Timestamp when the current active session started (undefined while lurking) */
  enteredActiveAt?: number
  /** Timestamp of the latest message in this group (human or bot) */
  lastGroupMessageAt: number
  /** Timestamp of the latest non-bot message in this group */
  lastHumanMessageAt: number
  /** Timestamp of the bot's latest spoken message in this group */
  lastBotReplyAt: number
  /** Number of active scans completed in the current active session */
  activeTurns: number
  /** Consecutive active scans where the model chose [[silent]] */
  consecutiveSilentScans: number
  /** Consecutive cold-group topic starters without a human reply */
  consecutiveColdRevives: number
  /** Timestamp when a background lurking tick last evaluated this group */
  lastTickEvaluatedAt: number
  lastTransitionReason: string
  lastTransitionAt: number
}

/**
 * Serializable snapshot of a group's presence state for commands and WebUI inspection.
 */
export interface GroupPresenceSnapshot {
  scopeId: string
  groupId?: string
  groupName?: string
  mode: GroupPresenceMode
  lastScanAt: number
  lastActiveAt: number
  enteredActiveAt?: number
  lastGroupMessageAt: number
  lastHumanMessageAt: number
  lastBotReplyAt: number
  activeTurns: number
  consecutiveSilentScans: number
  consecutiveColdRevives: number
  idleMinutes: number
  lastTransitionReason: string
  lastTransitionAt: number
  lurkProbability: LurkProbabilityBreakdown
}

/**
 * Candidate group selected during a probabilistic lurking tick.
 */
export interface LurkTickCandidate {
  record: GroupPresenceRecord
  breakdown: LurkProbabilityBreakdown
}

/**
 * 24-hour energy & chatting frequency curves (index = hour 0..23).
 * Smoothly interpolated by minute within each hour.
 */
const HOURLY_CURVES: Record<Exclude<CircadianProfile, 'uniform'>, readonly number[]> = {
  // Typical office worker / daily rhythm: deep sleep 2-5am, lunch spike 12-13, evening prime 19-22
  normal: [
    0.55, 0.28, 0.1, 0.05, 0.05, 0.08, // 00..05
    0.18, 0.48, 0.78, 0.85, 0.65, 0.72, // 06..11
    1.28, 1.22, 0.8, 0.75, 0.85, 1.05, // 12..17
    1.25, 1.45, 1.58, 1.62, 1.4, 0.95, // 18..23
  ],
  // Night owl: active late night 21-02, sleeps through morning 04-11
  night_owl: [
    1.45, 1.25, 0.85, 0.35, 0.12, 0.06, // 00..05
    0.05, 0.06, 0.1, 0.22, 0.45, 0.75, // 06..11
    0.95, 1.05, 0.95, 0.9, 0.95, 1.05, // 12..17
    1.15, 1.3, 1.45, 1.6, 1.68, 1.6, // 18..23
  ],
  // Student rhythm: quieter during morning/afternoon classes, lively at lunch, late afternoon & late night
  student: [
    0.85, 0.45, 0.15, 0.06, 0.05, 0.06, // 00..05
    0.12, 0.4, 0.55, 0.45, 0.48, 0.75, // 06..11
    1.35, 1.25, 0.6, 0.58, 0.85, 1.2, // 12..17
    1.35, 1.4, 1.5, 1.6, 1.55, 1.25, // 18..23
  ],
}

/**
 * Day-of-week chatting frequency multipliers (`0 = Sun .. 6 = Sat`).
 */
const WEEKDAY_MULTIPLIERS: Record<Exclude<CircadianProfile, 'uniform'>, readonly number[]> = {
  //              Sun   Mon   Tue   Wed   Thu   Fri   Sat
  normal:      [ 1.25, 0.85, 0.9,  0.95, 1.0,  1.15, 1.35 ],
  night_owl:   [ 1.2,  0.9,  0.92, 0.95, 1.02, 1.22, 1.38 ],
  student:     [ 1.3,  0.88, 0.9,  0.95, 1.0,  1.2,  1.4  ],
}

function getLastActivityAt(record: Pick<GroupPresenceRecord, 'enteredActiveAt' | 'lastGroupMessageAt'>): number {
  return Math.max(record.enteredActiveAt ?? 0, record.lastGroupMessageAt)
}

/**
 * Computes the smooth time-of-day energy/chatting multiplier for a given `Date`.
 */
export function computeHourMultiplier(date: Date, profile: CircadianProfile = 'normal'): number {
  if (profile === 'uniform') return 1.0
  const curve = HOURLY_CURVES[profile] ?? HOURLY_CURVES.normal
  const hour = date.getHours()
  const nextHour = (hour + 1) % HOURS_PER_DAY
  const minuteFraction = date.getMinutes() / MINUTES_PER_HOUR
  const interpolated = curve[hour] * (1 - minuteFraction) + curve[nextHour] * minuteFraction
  return roundTo(interpolated, 3)
}

/**
 * Computes the day-of-week chatting multiplier, with a gentle Friday-evening boost
 * and Sunday-late-night wind-down for natural weekly rhythm.
 */
export function computeWeekdayMultiplier(date: Date, profile: CircadianProfile = 'normal'): number {
  if (profile === 'uniform') return 1.0
  const table = WEEKDAY_MULTIPLIERS[profile] ?? WEEKDAY_MULTIPLIERS.normal
  const dayOfWeek = date.getDay()
  const hour = date.getHours()
  let multiplier = table[dayOfWeek] ?? 1.0

  // Friday evening (18:00+) feels like the start of the weekend
  if (dayOfWeek === FRIDAY_DAY_INDEX && hour >= FRIDAY_EVENING_START_HOUR) {
    multiplier += FRIDAY_EVENING_BOOST
  }
  // Sunday late night (22:00+) slightly winds down for Monday
  if (dayOfWeek === SUNDAY_DAY_INDEX && hour >= SUNDAY_LATE_START_HOUR) {
    multiplier -= SUNDAY_LATE_PENALTY
  }

  return roundTo(multiplier, 3)
}

/**
 * Computes the boredom multiplier as a smooth, bounded function of how long it has been
 * since the bot was last active in this group:
 *   f(h) = 1 + (M_max - 1) * (1 - exp(-h / tau))
 */
export function computeBoredomMultiplier(
  hoursSinceActive: number,
  config: Pick<PresenceConfig, 'lurkBoredomGrowthHours' | 'lurkBoredomMaxMultiplier'>,
): number {
  const maxMultiplier = Math.max(1, config.lurkBoredomMaxMultiplier)
  if (maxMultiplier <= 1 || hoursSinceActive <= 0) return 1.0
  const tauHours = Math.max(MIN_BOREDOM_TAU_HOURS, config.lurkBoredomGrowthHours)
  // `1 - exp(-h/tau)` is strictly in `(0, 1)`, so the result is naturally bounded by `maxMultiplier`.
  const multiplier = 1 + (maxMultiplier - 1) * (1 - Math.exp(-hoursSinceActive / tauHours))
  return roundTo(multiplier, 3)
}

/**
 * Calculates the full lurking scan probability for a tick at `nowMs`.
 */
export function computeLurkScanProbability(
  lastActiveAt: number,
  nowMs: number,
  config: PresenceConfig,
  affectMultiplier = 1.0,
): LurkProbabilityBreakdown {
  const baseProbability = clamp(config.lurkBaseScanProbability, 0, 1)
  const maxProbability = clamp(config.lurkMaxScanProbability, 0, 1)
  const date = new Date(nowMs)
  const hourMultiplier = computeHourMultiplier(date, config.circadianProfile)
  const weekdayMultiplier = computeWeekdayMultiplier(date, config.circadianProfile)
  const hoursSinceActive = Math.max(0, (nowMs - lastActiveAt) / MS_PER_HOUR)
  const boredomMultiplier = computeBoredomMultiplier(hoursSinceActive, config)
  const boundedAffect = roundTo(
    clamp(affectMultiplier, MIN_AFFECT_MULTIPLIER, MAX_AFFECT_MULTIPLIER),
    3,
  )

  const rawProbability =
    baseProbability * hourMultiplier * weekdayMultiplier * boredomMultiplier * boundedAffect
  const probability = roundTo(clamp(rawProbability, 0, maxProbability), 4)

  return {
    probability,
    baseProbability,
    hourMultiplier,
    weekdayMultiplier,
    boredomMultiplier,
    affectMultiplier: boundedAffect,
    hoursSinceActive: roundTo(hoursSinceActive, 2),
  }
}

/**
 * Selects the short-context slice for a lurking scan:
 * messages within `lurkShortContextWindowMinutes` (inclusive of the window boundary)
 * that arrived after `lastScanAt`, capped to the latest `lurkShortContextMaxMessages`.
 */
export function selectLurkShortContext(
  messages: WorkingMessage[],
  lastScanAt: number,
  nowMs: number,
  config: Pick<PresenceConfig, 'lurkShortContextMaxMessages' | 'lurkShortContextWindowMinutes'>,
): WorkingMessage[] {
  const windowMs = Math.max(1, config.lurkShortContextWindowMinutes) * MS_PER_MINUTE
  const maxMessages = Math.max(1, config.lurkShortContextMaxMessages)
  const windowStartMs = nowMs - windowMs
  const maxTimestampMs = nowMs + CLOCK_SKEW_TOLERANCE_MS

  const recentMessages = messages.filter((message) => {
    if (message.timestamp > maxTimestampMs) return false
    if (message.timestamp < windowStartMs) return false
    // Strictly after `lastScanAt` prevents re-scanning already-seen messages when `lastScanAt > 0`.
    return lastScanAt <= 0 || message.timestamp > lastScanAt
  })
  if (recentMessages.length <= maxMessages) return recentMessages
  return recentMessages.slice(-maxMessages)
}

const MAX_PRESENCE_GROUPS = 500
const STALE_LURKING_EVICT_MS = 7 * 24 * 3_600_000

/**
 * Manages per-group Lurking / Active presence state machines across all observed groups.
 */
export class GroupPresenceManager {
  private readonly groups = new Map<string, GroupPresenceRecord>()
  private config: PresenceConfig
  private readonly groupConfigResolver?: (scopeId: string) => PresenceConfig

  /** Evicts inactive lurking groups beyond 7 days or capacity limit to prevent unbounded Bot reference leaks. */
  pruneStaleGroups(nowMs = Date.now()): number {
    let evicted = 0
    for (const [scopeId, record] of this.groups.entries()) {
      if (
        record.mode === 'lurking' &&
        nowMs - Math.max(record.lastGroupMessageAt, record.lastActiveAt) > STALE_LURKING_EVICT_MS
      ) {
        this.groups.delete(scopeId)
        evicted++
      }
    }
    if (this.groups.size > MAX_PRESENCE_GROUPS) {
      const evictCandidates = [...this.groups.values()]
        .filter((r) => r.mode === 'lurking')
        .sort((a, b) => a.lastGroupMessageAt - b.lastGroupMessageAt)
      for (const candidate of evictCandidates) {
        if (this.groups.size <= MAX_PRESENCE_GROUPS) break
        this.groups.delete(candidate.scopeId)
        evicted++
      }
    }
    return evicted
  }

  constructor(
    config?: Partial<PresenceConfig>,
    resolveGroupConfig?: (scopeId: string) => PresenceConfig,
  ) {
    this.config = { ...DEFAULT_PRESENCE_CONFIG, ...config }
    this.groupConfigResolver = resolveGroupConfig
  }

  /**
   * Updates the global fallback presence configuration.
   */
  updateConfig(next: Partial<PresenceConfig>): void {
    this.config = { ...this.config, ...next }
  }

  /**
   * Returns the effective `PresenceConfig` for `scopeId` (falling back to global config).
   */
  getConfig(scopeId?: string): Readonly<PresenceConfig> {
    if (scopeId && this.groupConfigResolver) {
      return this.groupConfigResolver(scopeId)
    }
    return this.config
  }

  /**
   * Returns the mutable presence record for `scopeId`, if tracked.
   */
  get(scopeId: string): GroupPresenceRecord | undefined {
    return this.groups.get(scopeId)
  }

  /**
   * Removes presence tracking for `scopeId`.
   */
  deleteGroup(scopeId: string): boolean {
    return this.groups.delete(scopeId)
  }

  /**
   * Clears all tracked in-memory group presence records.
   */
  clearAll(): void {
    this.groups.clear()
  }

  /**
   * Lists all tracked group presence records.
   */
  listRecords(): GroupPresenceRecord[] {
    return [...this.groups.values()]
  }

  /**
   * Registers or updates a group when an incoming human message is observed.
   * Newly seen groups start in `lurking` mode with `lastScanAt = 0` so recent messages can be scanned.
   */
  observeGroupMessage(params: {
    scopeId: string
    groupId?: string
    channelId: string
    groupName?: string
    selfId: string
    bot: Bot
    timestamp: number
  }): GroupPresenceRecord {
    const existing = this.groups.get(params.scopeId)
    if (!existing) {
      const record: GroupPresenceRecord = {
        scopeId: params.scopeId,
        groupId: params.groupId,
        channelId: params.channelId,
        groupName: params.groupName,
        selfId: params.selfId,
        bot: params.bot,
        mode: 'lurking',
        lastScanAt: 0,
        lastActiveAt: params.timestamp,
        lastGroupMessageAt: params.timestamp,
        lastHumanMessageAt: params.timestamp,
        lastBotReplyAt: 0,
        activeTurns: 0,
        consecutiveSilentScans: 0,
        consecutiveColdRevives: 0,
        lastTickEvaluatedAt: 0,
        lastTransitionReason: 'init_lurking',
        lastTransitionAt: params.timestamp,
      }
      this.groups.set(params.scopeId, record)
      if (this.groups.size > MAX_PRESENCE_GROUPS) {
        this.pruneStaleGroups(params.timestamp)
      }
      return record
    }

    existing.bot = params.bot
    existing.channelId = params.channelId
    existing.selfId = params.selfId
    if (params.groupId) existing.groupId = params.groupId
    if (params.groupName) existing.groupName = params.groupName
    existing.lastGroupMessageAt = Math.max(existing.lastGroupMessageAt, params.timestamp)
    existing.lastHumanMessageAt = Math.max(existing.lastHumanMessageAt, params.timestamp)
    // A human spoke -> reset cold-group consecutive revival guard
    existing.consecutiveColdRevives = 0
    return existing
  }

  /**
   * Updates timestamps after the bot sends a message in the group (including while lurking).
   */
  recordBotMessage(scopeId: string, nowMs = Date.now(), options: { isColdRevive?: boolean } = {}): void {
    const record = this.groups.get(scopeId)
    if (!record) return
    record.lastGroupMessageAt = Math.max(record.lastGroupMessageAt, nowMs)
    record.lastBotReplyAt = Math.max(record.lastBotReplyAt, nowMs)
    record.lastActiveAt = Math.max(record.lastActiveAt, nowMs)
    record.consecutiveSilentScans = 0
    if (record.mode === 'active') {
      record.activeTurns++
    }
    if (options.isColdRevive) {
      record.consecutiveColdRevives++
    }
  }

  /**
   * Transitions a group into `active` state (or refreshes active timestamps).
   */
  enterActive(scopeId: string, reason: string, nowMs = Date.now()): GroupPresenceRecord | undefined {
    const record = this.groups.get(scopeId)
    if (!record) return undefined
    const wasLurking = record.mode !== 'active'
    record.mode = 'active'
    record.lastActiveAt = nowMs
    record.consecutiveSilentScans = 0
    if (wasLurking) {
      record.enteredActiveAt = nowMs
      record.activeTurns = 0
      record.lastTransitionReason = reason
      record.lastTransitionAt = nowMs
    }
    return record
  }

  /**
   * Transitions a group back into `lurking` state.
   * Preserves `lastActiveAt` if already lurking so boredom accumulation is not accidentally reset.
   */
  enterLurking(
    scopeId: string,
    reason: string,
    nowMs = Date.now(),
    options: { advanceScanWatermark?: boolean } = {},
  ): GroupPresenceRecord | undefined {
    const record = this.groups.get(scopeId)
    if (!record) return undefined
    const wasActive = record.mode === 'active'
    record.mode = 'lurking'
    record.enteredActiveAt = undefined
    if (wasActive) {
      record.lastActiveAt = nowMs
    }
    if (options.advanceScanWatermark !== false) {
      record.lastScanAt = Math.max(record.lastScanAt, nowMs)
    }
    record.consecutiveSilentScans = 0
    record.lastTransitionReason = reason
    record.lastTransitionAt = nowMs
    return record
  }

  /**
   * Advances the scan watermark for a group after completing a scan.
   */
  markScanned(scopeId: string, nowMs = Date.now()): void {
    const record = this.groups.get(scopeId)
    if (!record) return
    record.lastScanAt = Math.max(record.lastScanAt, nowMs)
  }

  /**
   * Records a silent decision during an active scan; returns true if the group
   * automatically drifted back to `lurking` due to exceeding `activeMaxSilentScans`.
   */
  recordSilentScan(scopeId: string, nowMs = Date.now()): boolean {
    const record = this.groups.get(scopeId)
    if (!record || record.mode !== 'active') return false

    record.consecutiveSilentScans++
    const limit = this.getConfig(scopeId).activeMaxSilentScans
    if (limit > 0 && record.consecutiveSilentScans >= limit) {
      this.enterLurking(scopeId, `consecutive_silent_${limit}`, nowMs)
      return true
    }
    return false
  }

  /**
   * Returns whether a lurking group has been cold long enough to consider
   * proactively starting a new topic (respecting the consecutive cold-revive cap).
   */
  canColdRevive(scopeId: string, nowMs = Date.now()): boolean {
    const record = this.groups.get(scopeId)
    if (!record) return false
    const groupConfig = this.getConfig(scopeId)
    const thresholdMs = Math.max(1, groupConfig.lurkColdGroupThresholdMinutes) * MS_PER_MINUTE
    const silenceMs = nowMs - record.lastGroupMessageAt
    if (silenceMs < thresholdMs) return false
    const maxColdRevives = groupConfig.lurkMaxConsecutiveColdRevives
    if (maxColdRevives >= 0 && record.consecutiveColdRevives >= maxColdRevives) return false
    return true
  }

  /**
   * Checks a single active group for idle timeout, transitioning it to `lurking` if expired.
   */
  expireIfIdle(scopeId: string, nowMs = Date.now()): boolean {
    const record = this.groups.get(scopeId)
    if (!record || record.mode !== 'active') return false
    const groupConfig = this.getConfig(scopeId)
    const timeoutMs = Math.max(1, groupConfig.activeIdleTimeoutMinutes) * MS_PER_MINUTE
    if (nowMs - getLastActivityAt(record) >= timeoutMs) {
      // Do not push `lastScanAt` to `nowMs` here: the message that triggered idle-expiration
      // check may have a timestamp <= nowMs and must remain visible to the next lurking scan.
      this.enterLurking(scopeId, 'idle_timeout', nowMs, { advanceScanWatermark: false })
      return true
    }
    return false
  }

  /**
   * Checks all active groups and returns those whose silence duration exceeded
   * their effective `activeIdleTimeoutMinutes`, transitioning them back to `lurking`.
   */
  checkActiveIdleTimeouts(nowMs = Date.now()): string[] {
    const transitionedScopes: string[] = []
    for (const record of this.groups.values()) {
      if (this.expireIfIdle(record.scopeId, nowMs)) {
        transitionedScopes.push(record.scopeId)
      }
    }
    this.pruneStaleGroups(nowMs)
    return transitionedScopes
  }

  /**
   * Evaluates one lurking tick across all lurking groups (respecting each group's effective
   * `enabled`, `lurkTickIntervalSec`, circadian curve, boredom, and affect multiplier) and
   * returns the groups selected for a short-context lurking scan.
   */
  evaluateLurkTick(
    nowMs = Date.now(),
    rng: () => number = Math.random,
    isGroupBusy?: (scopeId: string) => boolean,
    getAffectMultiplier?: (scopeId: string) => number,
    options: { shouldRespectGroupInterval?: boolean } = {},
  ): LurkTickCandidate[] {
    const selectedCandidates: LurkTickCandidate[] = []

    for (const record of this.groups.values()) {
      if (record.mode !== 'lurking' || isGroupBusy?.(record.scopeId)) continue

      const groupConfig = this.getConfig(record.scopeId)
      if (!groupConfig.enabled) continue

      if (options.shouldRespectGroupInterval) {
        const intervalMs = Math.max(MIN_LURK_TICK_INTERVAL_SEC, groupConfig.lurkTickIntervalSec) * MS_PER_SECOND
        if (record.lastTickEvaluatedAt > 0 && nowMs - record.lastTickEvaluatedAt < intervalMs) {
          continue
        }
        record.lastTickEvaluatedAt = nowMs
      }

      const affectMultiplier = getAffectMultiplier?.(record.scopeId) ?? 1.0
      const breakdown = computeLurkScanProbability(
        record.lastActiveAt,
        nowMs,
        groupConfig,
        affectMultiplier,
      )
      if (breakdown.probability > 0 && rng() < breakdown.probability) {
        selectedCandidates.push({ record, breakdown })
      }
    }
    return selectedCandidates
  }

  /**
   * Returns a read-only presence snapshot for a single group.
   */
  getSnapshot(
    scopeId: string,
    nowMs = Date.now(),
    affectMultiplier = 1.0,
  ): GroupPresenceSnapshot | undefined {
    const record = this.groups.get(scopeId)
    if (!record) return undefined
    return this.toSnapshot(record, nowMs, affectMultiplier)
  }

  /**
   * Lists presence snapshots across all tracked groups sorted by most recent message.
   */
  listSnapshots(
    nowMs = Date.now(),
    getAffectMultiplier?: (scopeId: string) => number,
  ): GroupPresenceSnapshot[] {
    return [...this.groups.values()]
      .map((record) => this.toSnapshot(record, nowMs, getAffectMultiplier?.(record.scopeId) ?? 1.0))
      .sort((left, right) => right.lastGroupMessageAt - left.lastGroupMessageAt)
  }

  private toSnapshot(
    record: GroupPresenceRecord,
    nowMs: number,
    affectMultiplier: number,
  ): GroupPresenceSnapshot {
    const lastActivity = getLastActivityAt(record)
    const groupConfig = this.getConfig(record.scopeId)
    return {
      scopeId: record.scopeId,
      groupId: record.groupId,
      groupName: record.groupName,
      mode: record.mode,
      lastScanAt: record.lastScanAt,
      lastActiveAt: record.lastActiveAt,
      enteredActiveAt: record.enteredActiveAt,
      lastGroupMessageAt: record.lastGroupMessageAt,
      lastHumanMessageAt: record.lastHumanMessageAt,
      lastBotReplyAt: record.lastBotReplyAt,
      activeTurns: record.activeTurns,
      consecutiveSilentScans: record.consecutiveSilentScans,
      consecutiveColdRevives: record.consecutiveColdRevives,
      idleMinutes: Math.max(0, roundTo((nowMs - lastActivity) / MS_PER_MINUTE, 1)),
      lastTransitionReason: record.lastTransitionReason,
      lastTransitionAt: record.lastTransitionAt,
      lurkProbability: computeLurkScanProbability(
        record.lastActiveAt,
        nowMs,
        groupConfig,
        affectMultiplier,
      ),
    }
  }
}
