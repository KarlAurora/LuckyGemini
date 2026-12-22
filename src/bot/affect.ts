import { join } from 'node:path'
import type { AgyExecutor } from '../agy/types.js'
import { buildMemberRelationshipView } from '../memory/affinity.js'
import { classifyClarity, computeRetrievability } from '../memory/forgetting.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { GLOBAL_MEMORY_SCOPE } from '../memory/types.js'
import type { PersonaConfig } from '../persona/types.js'
import { dedupeByKey } from '../utils/collections.js'
import { atomicWriteFile, isSafeObjectKey, readJsonFileSafely } from '../utils/fs.js'
import { clamp, MS_PER_HOUR, roundTo } from '../utils/math.js'
import {
  analyzeMessageAtmosphere,
  appendReflectionEntry,
  applyDampedMetricDelta,
  applyGlobalStateDeltas,
  applyHomeostaticDrift,
  buildAffectStyleGuidance,
  computeAffectFrequencyMultiplier,
  createEmptyReflectionResult,
  DEFAULT_AFFECT_CONFIG,
  DEFAULT_ATMOSPHERE_LABEL,
  describeAtmosphereScore,
  describeInterest,
  describeMood,
  MAX_REFLECTION_THOUGHT_CHARS,
  MAX_STORED_REFLECTIONS,
  normalizePersistedAffectState,
  resetGroupAffectState,
  scoreMemoryForReflection,
  selectReflectionMemories,
  type AffectConfig,
  type AffectReflectionEntry,
  type EffectiveAffectView,
  type GlobalAffectState,
  type GroupAffectState,
  type MemoryReflectionResult,
  type MessageAtmosphereAnalysis,
  type ModelAffectFeedback,
  type ModelAffinityFeedback,
  type PersistedAffectState,
  type ReflectionMode,
  type WeightedReflectionMemory,
} from './affect-math.js'
import { evaluateMemoryReflection, type ReflectionParticipantContext } from './affect-reflection.js'

export {
  analyzeMessageAtmosphere,
  applyDampedMetricDelta,
  applyHomeostaticDrift,
  buildAffectStyleGuidance,
  computeAffectFrequencyMultiplier,
  DEFAULT_AFFECT_CONFIG,
  describeAtmosphereScore,
  describeInterest,
  describeMood,
  type AffectConfig,
  type AffectReflectionEntry,
  type EffectiveAffectView,
  type GlobalAffectState,
  type GroupAffectState,
  type MemoryReflectionResult,
  type MessageAtmosphereAnalysis,
  type ModelAffectFeedback,
  type ModelAffinityFeedback,
  type PersistedAffectState,
  type ReflectionMode,
}

const AFFECT_SUBDIR = 'affect'
const AFFECT_STATE_FILENAME = 'state.json'
const DEFAULT_FLUSH_DEBOUNCE_MS = 1500
const PASSIVE_FLUSH_DEBOUNCE_MS = 10_000
const MAX_AFFECT_GROUP_SCOPES = 250
const MIN_DRIFT_ELAPSED_HOURS = 0.05
const ATMOSPHERE_DECAY_HALF_LIFE_HOURS = 4
const ATMOSPHERE_EMA_PREV_WEIGHT = 0.78
const ATMOSPHERE_EMA_NEW_WEIGHT = 0.22
const INTEREST_GROUP_WEIGHT_BIAS = 0.08
const SNAPSHOT_RECENT_REFLECTIONS_LIMIT = 8
const VIEW_RECENT_REFLECTIONS_LIMIT = 3
const MAX_VIBE_CHARS = 24

const MODEL_FEEDBACK_DELTA_BOUNDS = {
  groupMood: 14,
  groupInterest: 16,
  globalMood: 10,
  globalInterest: 10,
} as const

const INTERACTION_EVENT_DELTAS = {
  poke: { mood: 3.5, interest: 5.0 },
  positive_reaction: { mood: 3.8, interest: 3.2 },
  negative_reaction: { mood: -3.5, interest: -2.0 },
  ignored_cold_revive: { mood: -4.5, interest: -7.5 },
  active_silent: { mood: 0, interest: -2.5 },
  bot_spoken_satiation: { mood: 0, interest: -1.2 },
} as const

type InteractionEventKind = keyof typeof INTERACTION_EVENT_DELTAS

function resolveAffinityAwareEventDelta(
  kind: InteractionEventKind,
  speakerAffinity?: number,
): { mood: number; interest: number } {
  const base = INTERACTION_EVENT_DELTAS[kind]
  if (typeof speakerAffinity !== 'number' || !Number.isFinite(speakerAffinity)) {
    return base
  }
  if (kind === 'poke') {
    if (speakerAffinity >= 70) return { mood: 4.2, interest: 5.8 }
    if (speakerAffinity >= 55) return { mood: 3.2, interest: 4.8 }
    if (speakerAffinity >= 40) return { mood: 1.5, interest: 3.2 }
    return { mood: -2.8, interest: -2.2 }
  }
  if (kind === 'positive_reaction') {
    if (speakerAffinity >= 70) return { mood: 4.5, interest: 4.0 }
    if (speakerAffinity < 35) return { mood: 1.2, interest: 0.8 }
    return base
  }
  if (kind === 'negative_reaction') {
    if (speakerAffinity >= 75) return { mood: -2.2, interest: -1.0 }
    if (speakerAffinity < 35) return { mood: -4.8, interest: -3.2 }
    return base
  }
  return base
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
  private isFlushTimerPassive = false
  private writeChain: Promise<void> = Promise.resolve()
  private readonly executor?: AgyExecutor
  private readonly debounceMs: number
  private readonly resolveGroupConfig?: (scopeId: string) => AffectConfig
  private readonly logger?: { warn?: (...args: unknown[]) => void }

  constructor(options: {
    dataDir: string | (() => Promise<string>)
    config?: Partial<AffectConfig>
    executor?: AgyExecutor
    flushDebounceMs?: number
    resolveGroupConfig?: (scopeId: string) => AffectConfig
    logger?: { warn?: (...args: unknown[]) => void }
  }) {
    this.dirResolver =
      typeof options.dataDir === 'function' ? options.dataDir : async () => options.dataDir as string
    this.config = { ...DEFAULT_AFFECT_CONFIG, ...(options.config ?? {}) }
    this.executor = options.executor
    this.debounceMs = options.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
    this.resolveGroupConfig = options.resolveGroupConfig
    this.logger = options.logger
  }

  /** Updates global default affect configuration at runtime. */
  updateConfig(config: Partial<AffectConfig>): void {
    this.config = { ...this.config, ...config }
  }

  /** Returns the effective affect configuration for `scopeId` (applying per-group overrides when configured). */
  getConfig(scopeId?: string): Readonly<AffectConfig> {
    if (scopeId && this.resolveGroupConfig) {
      return this.resolveGroupConfig(scopeId)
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
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const root = await this.dirResolver()
          const filePath = join(root, AFFECT_SUBDIR, AFFECT_STATE_FILENAME)
          const readResult = await readJsonFileSafely<Record<string, unknown>>(
            filePath,
            'AffectManager',
          )
          if (readResult.status === 'ok' && readResult.data && typeof readResult.data === 'object') {
            const normalized = normalizePersistedAffectState(readResult.data)
            if (normalized) {
              this.isReadOnly = false
              this.state = normalized
              return this.state
            }
            this.isReadOnly = true
            this.state = this.createFreshState(nowMs)
            return this.state
          }
          this.isReadOnly = readResult.status !== 'missing'
          this.state = this.createFreshState(nowMs)
          return this.state
        } catch (error) {
          this.loadPromise = undefined
          throw error
        }
      })()
    }
    return this.loadPromise
  }

  private evictExcessGroups(state: PersistedAffectState): void {
    const keys = Object.keys(state.groups)
    if (keys.length <= MAX_AFFECT_GROUP_SCOPES) return
    keys.sort((left, right) => (state.groups[left]?.updatedAt ?? 0) - (state.groups[right]?.updatedAt ?? 0))
    const excessCount = keys.length - MAX_AFFECT_GROUP_SCOPES
    for (let index = 0; index < excessCount; index++) {
      delete state.groups[keys[index]]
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
    if (this.flushTimer && urgency === 'immediate' && this.isFlushTimerPassive) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
      this.isFlushTimerPassive = false
    }
    if (!this.flushTimer) {
      this.isFlushTimerPassive = urgency === 'passive'
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        this.isFlushTimerPassive = false
        void this.flush().catch(() => {})
      }, targetDelay)
      this.flushTimer.unref?.()
    }
  }

  /** Flushes any pending in-memory affect changes atomically to disk. */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
      this.isFlushTimerPassive = false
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
          await atomicWriteFile(join(root, AFFECT_SUBDIR, AFFECT_STATE_FILENAME), serializedState)
        } catch (error) {
          this.isDirty = true
          throw error
        }
      })
    await this.writeChain
  }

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
      groupState.atmosphereScore = roundTo(
        groupState.atmosphereScore * Math.pow(0.5, elapsedHours / ATMOSPHERE_DECAY_HALF_LIFE_HOURS),
        3,
      )
      groupState.atmosphere = describeAtmosphereScore(groupState.atmosphereScore)
      groupState.updatedAt = nowMs
    }
  }

  private createDriftedStateView(
    state: PersistedAffectState,
    nowMs: number,
    scopeId?: string,
  ): PersistedAffectState {
    const clonedGroups: Record<string, GroupAffectState> = {}
    if (scopeId) {
      if (state.groups[scopeId]) clonedGroups[scopeId] = { ...state.groups[scopeId] }
    } else {
      for (const [id, groupState] of Object.entries(state.groups)) {
        clonedGroups[id] = { ...groupState }
      }
    }
    const ephemeralState: PersistedAffectState = {
      version: state.version,
      global: { ...state.global },
      groups: clonedGroups,
      recentReflections: state.recentReflections,
    }
    this.applyDriftToState(ephemeralState, nowMs, scopeId)
    return ephemeralState
  }

  /**
   * Synchronously computes the effective frequency multiplier for a group using cached state
   * without mutating persisted state in-place. Returns 1.0 if disabled or state not yet loaded.
   */
  getCachedFrequencyMultiplier(scopeId?: string, nowMs = Date.now()): number {
    const effectiveConfig = this.getConfig(scopeId)
    if (!effectiveConfig.enabled || !this.state) return 1.0
    const drifted = this.createDriftedStateView(this.state, nowMs, scopeId)
    return this.buildViewSync(drifted, scopeId).frequencyMultiplier
  }

  /**
   * Returns the complete effective mood & interest view without mutating persisted state in-place.
   */
  async getEffectiveView(scopeId?: string, nowMs = Date.now()): Promise<EffectiveAffectView> {
    const state = await this.ensureLoaded(nowMs)
    const drifted = this.createDriftedStateView(state, nowMs, scopeId)
    return this.buildViewSync(drifted, scopeId)
  }

  /**
   * Returns a full snapshot of global and per-group affect states for WebUI and diagnostics
   * without mutating persisted state in-place.
   */
  async getSnapshot(nowMs = Date.now()): Promise<{
    enabled: boolean
    global: GlobalAffectState
    groups: Array<EffectiveAffectView & { groupName?: string; updatedAt: number }>
    recentReflections: AffectReflectionEntry[]
  }> {
    const state = await this.ensureLoaded(nowMs)
    const drifted = this.createDriftedStateView(state, nowMs)
    const groups = Object.values(drifted.groups)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map((groupState) => ({
        ...this.buildViewSync(drifted, groupState.scopeId),
        groupName: groupState.groupName,
        updatedAt: groupState.updatedAt,
      }))
    return {
      enabled: this.config.enabled,
      global: { ...drifted.global },
      groups,
      recentReflections: drifted.recentReflections.slice(-SNAPSHOT_RECENT_REFLECTIONS_LIMIT).reverse(),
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
   * Passively senses the atmosphere & engagement of an incoming group or private message,
   * smoothly updating that scope's mood/interest (modulated by speaker affinity) and gently
   * spilling over to global state.
   */
  async observeGroupMessage(params: {
    scopeId: string
    groupName?: string
    content: string
    mentionsPersona?: boolean
    personaKeywords?: string[]
    isDirect?: boolean
    speakerAffinity?: number
    precomputedAnalysis?: MessageAtmosphereAnalysis
    nowMs?: number
  }): Promise<EffectiveAffectView> {
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.ensureLoaded(nowMs)
    const scopeConfig = this.getConfig(params.scopeId)
    if (!scopeConfig.enabled) return this.buildViewSync(state, params.scopeId)

    this.applyDriftToState(state, nowMs, params.scopeId)
    const groupState = this.getOrCreateGroupSync(state, params.scopeId, params.groupName, nowMs)
    const analysis =
      params.precomputedAnalysis ??
      analyzeMessageAtmosphere(params.content, {
        mentionsPersona: params.mentionsPersona,
        personaKeywords: params.personaKeywords,
        isDirect: params.isDirect,
        speakerAffinity: scopeConfig.affinityEnabled !== false ? params.speakerAffinity : undefined,
        affinityMoodCoupling: scopeConfig.affinityMoodCoupling ?? 0.65,
      })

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
   * Applies interactive event impact (e.g. poke, emoji reaction on bot's message, ignored cold revive),
   * modulated by the actor's current affinity when supplied.
   */
  async recordInteractionEvent(params: {
    scopeId: string
    groupName?: string
    kind: InteractionEventKind
    speakerAffinity?: number
    thought?: string
    nowMs?: number
  }): Promise<EffectiveAffectView> {
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.ensureLoaded(nowMs)
    const scopeConfig = this.getConfig(params.scopeId)
    if (!scopeConfig.enabled) return this.buildViewSync(state, params.scopeId)

    this.applyDriftToState(state, nowMs, params.scopeId)
    const eventDelta = resolveAffinityAwareEventDelta(
      params.kind,
      scopeConfig.affinityEnabled !== false ? params.speakerAffinity : undefined,
    )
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

  /** Applies the AI's own subjective `[[affect:...]]` self-reflection emitted during a scan/reply. */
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

  /** Manual adjustment helper (for `/lg mood set`). */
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
      this.stateEpoch++
      if (typeof params.mood === 'number') state.global.mood = roundTo(clamp(params.mood, 0, 100), 1)
      if (typeof params.interest === 'number') {
        state.global.interest = roundTo(clamp(params.interest, 0, 100), 1)
      }
      state.global.vibe = describeMood(state.global.mood)
      state.global.updatedAt = nowMs
    } else {
      this.scopeEpochs.set(params.scopeId, (this.scopeEpochs.get(params.scopeId) ?? 0) + 1)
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

  /** Deletes persisted affect state and reflections for a specific group workspace. */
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

  /** Resets a single group (or global + all groups when `scopeId` is omitted) back to effective baselines. */
  async resetAll(scopeId?: string, nowMs = Date.now()): Promise<EffectiveAffectView> {
    const state = await this.ensureLoaded(nowMs)
    if (scopeId && state.groups[scopeId]) {
      this.scopeEpochs.set(scopeId, (this.scopeEpochs.get(scopeId) ?? 0) + 1)
      resetGroupAffectState(state.groups[scopeId], this.getConfig(scopeId), nowMs)
    } else {
      this.stateEpoch++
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

  /** Exports a deep-cloned persisted affect state snapshot (`global`, `groups`, and `recentReflections`). */
  async exportSnapshot(nowMs = Date.now()): Promise<PersistedAffectState> {
    const state = await this.ensureLoaded(nowMs)
    await this.flush()
    return structuredClone(state)
  }

  /** Imports a persisted affect state snapshot in either `replace` or `merge` mode and persists immediately. */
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

    this.isReadOnly = false
    this.stateEpoch++
    if (mode === 'replace') {
      this.state = structuredClone(normalized)
    } else {
      if (normalized.global.updatedAt >= current.global.updatedAt) {
        current.global = structuredClone(normalized.global)
      }
      for (const [scopeId, incomingGroup] of Object.entries(normalized.groups)) {
        const existingGroup = current.groups[scopeId]
        if (!existingGroup || incomingGroup.updatedAt >= existingGroup.updatedAt) {
          current.groups[scopeId] = structuredClone(incomingGroup)
        }
      }
      const sortedReflections = [...current.recentReflections, ...normalized.recentReflections].sort(
        (left, right) => left.timestamp - right.timestamp,
      )
      current.recentReflections = dedupeByKey(
        sortedReflections,
        (entry) => `${entry.timestamp}|${entry.scopeId ?? ''}|${entry.thought}`,
      )
        .map((entry) => structuredClone(entry))
        .slice(-MAX_STORED_REFLECTIONS)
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
          weight: scoreMemoryForReflection(memoryNode, clarity),
        })
      }
    }

    return weightedMemories
  }

  /**
   * Out-of-chat periodic Memory Reminiscence Cycle:
   * Drifts affect toward baseline and spontaneously reviews salient memories, letting those
   * memories color group & global mood/interest.
   */
  async runMemoryReflectionCycle(params: {
    memory: GroupMemoryManager
    scopeId?: string
    persona?: PersonaConfig
    nowMs?: number
    rng?: () => number
  }): Promise<MemoryReflectionResult> {
    const nowMs = params.nowMs ?? Date.now()
    const nextRandom = params.rng ?? Math.random
    const state = await this.ensureLoaded(nowMs)
    const entryConfig = this.getConfig(params.scopeId)

    if (!entryConfig.enabled || !entryConfig.memoryReflectionEnabled) {
      return createEmptyReflectionResult(entryConfig.reflectionMode)
    }

    this.applyDriftToState(state, nowMs, params.scopeId)

    const candidateGroups = params.scopeId
      ? [params.scopeId, GLOBAL_MEMORY_SCOPE]
      : [...(await params.memory.listGroupIds()), GLOBAL_MEMORY_SCOPE]

    const weightedMemories = await this.collectWeightedMemories(params.memory, candidateGroups, nowMs)
    if (weightedMemories.length === 0) {
      this.markDirty()
      return createEmptyReflectionResult(entryConfig.reflectionMode)
    }

    const selectedMemories = selectReflectionMemories(weightedMemories, nextRandom)
    const targetScopeId = selectedMemories[0].scopeId
    const targetGroupName = selectedMemories[0].groupName
    const scopeConfig = this.getConfig(targetScopeId)
    const currentView = this.buildViewSync(state, targetScopeId)
    const startStateEpoch = this.stateEpoch
    const startScopeEpoch = this.scopeEpochs.get(targetScopeId) ?? 0

    const participantContexts: ReflectionParticipantContext[] = []
    const participantIds = [...new Set(selectedMemories.flatMap((item) => item.memory.participants))]
    if (participantIds.length > 0 && scopeConfig.affinityEnabled !== false) {
      const memState = await params.memory.getState(targetScopeId)
      for (const userId of participantIds) {
        const profile = memState.profiles[userId]
        if (!profile) continue
        const rel = buildMemberRelationshipView(profile, nowMs)
        participantContexts.push({
          userId,
          displayName: profile.displayName || userId,
          effectiveAffinity: rel.effectiveAffinity,
          relationshipStage: rel.relationshipStage,
        })
      }
    }

    const evaluation = await evaluateMemoryReflection({
      selectedMemories,
      currentView,
      scopeConfig,
      executor: this.executor,
      persona: params.persona,
      groupName: targetGroupName,
      participants: participantContexts,
      onWarn: (message, error) =>
        error !== undefined ? this.logger?.warn?.(message, error) : this.logger?.warn?.(message),
    })

    // Abort committing reflection deltas if affect state was replaced, reset, or manually edited mid-LLM call.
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
    const appliedGlobal = applyGlobalStateDeltas(
      state,
      roundedGlobalMoodDelta,
      roundedGlobalInterestDelta,
      params.nowMs,
      { mood: this.config.baselineMood, interest: this.config.baselineInterest },
    )

    if (params.thought?.trim()) {
      appendReflectionEntry(state, {
        timestamp: params.nowMs,
        source: params.source,
        scopeId: GLOBAL_MEMORY_SCOPE,
        thought: params.thought.trim().slice(0, MAX_REFLECTION_THOUGHT_CHARS),
        ...(params.memoryIds?.length ? { memoryIds: params.memoryIds } : {}),
        groupMoodDelta: 0,
        groupInterestDelta: 0,
        globalMoodDelta: appliedGlobal.appliedGlobalMoodDelta,
        globalInterestDelta: appliedGlobal.appliedGlobalInterestDelta,
      })
    }

    return {
      groupMoodDelta: 0,
      groupInterestDelta: 0,
      globalMoodDelta: appliedGlobal.appliedGlobalMoodDelta,
      globalInterestDelta: appliedGlobal.appliedGlobalInterestDelta,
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
    const scopeConfig = this.getConfig(params.scopeId)
    const spilloverRatio = clamp(scopeConfig.globalSpilloverRatio, 0, 1)

    const moodResult = applyDampedMetricDelta(
      groupState.mood,
      roundTo(params.groupMoodDelta, 1),
      scopeConfig.baselineMood,
    )
    const interestResult = applyDampedMetricDelta(
      groupState.interest,
      roundTo(params.groupInterestDelta, 1),
      scopeConfig.baselineInterest,
    )

    const appliedGroupMoodDelta = moodResult.appliedDelta
    const appliedGroupInterestDelta = interestResult.appliedDelta
    const canSpillExplicitGlobal = spilloverRatio > 0
    const rawGlobalMoodDelta = roundTo(
      params.explicitGlobalMoodDelta !== undefined
        ? canSpillExplicitGlobal
          ? params.explicitGlobalMoodDelta
          : 0
        : appliedGroupMoodDelta * spilloverRatio,
      1,
    )
    const rawGlobalInterestDelta = roundTo(
      params.explicitGlobalInterestDelta !== undefined
        ? canSpillExplicitGlobal
          ? params.explicitGlobalInterestDelta
          : 0
        : appliedGroupInterestDelta * spilloverRatio,
      1,
    )

    groupState.mood = moodResult.nextValue
    groupState.interest = interestResult.nextValue
    groupState.updatedAt = params.nowMs

    const appliedGlobal = applyGlobalStateDeltas(
      state,
      rawGlobalMoodDelta,
      rawGlobalInterestDelta,
      params.nowMs,
      { mood: this.config.baselineMood, interest: this.config.baselineInterest },
    )

    if (params.thought?.trim()) {
      appendReflectionEntry(state, {
        timestamp: params.nowMs,
        source: params.source,
        scopeId: params.scopeId,
        thought: params.thought.trim().slice(0, MAX_REFLECTION_THOUGHT_CHARS),
        ...(params.memoryIds?.length ? { memoryIds: params.memoryIds } : {}),
        groupMoodDelta: appliedGroupMoodDelta,
        groupInterestDelta: appliedGroupInterestDelta,
        globalMoodDelta: appliedGlobal.appliedGlobalMoodDelta,
        globalInterestDelta: appliedGlobal.appliedGlobalInterestDelta,
      })
    }

    return {
      groupMoodDelta: appliedGroupMoodDelta,
      groupInterestDelta: appliedGroupInterestDelta,
      globalMoodDelta: appliedGlobal.appliedGlobalMoodDelta,
      globalInterestDelta: appliedGlobal.appliedGlobalInterestDelta,
    }
  }
}
