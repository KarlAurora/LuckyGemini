import { randomUUID } from 'node:crypto'
import type { AgyExecutor } from '../agy/types.js'
import { extractMemoriesFromConversation } from './extractor.js'
import {
  classifyClarity,
  computeEffectiveFamiliarity,
  computeInitialStabilityHours,
  computeRetrievability,
  createHazyGist,
  reinforceMemoryOnRecall,
} from './forgetting.js'
import { computeTokenOverlapSimilarity, retrieveGroupMemories } from './retriever.js'
import { MemoryStore } from './store.js'
import type {
  ForgettingSweepReport,
  GroupMemoryState,
  MemberProfile,
  MemoryClarity,
  MemoryNode,
  MemoryRecallResult,
  MemorySystemConfig,
  MemoryType,
  WorkingMessage,
} from './types.js'

export const DEFAULT_MEMORY_CONFIG: MemorySystemConfig = {
  enabled: true,
  workingBufferSize: 24,
  consolidateThreshold: 12,
  consolidateCooldownMs: 3 * 60_000,
  extractionMode: 'llm',
  vividThreshold: 0.6,
  hazyThreshold: 0.25,
  forgetThreshold: 0.08,
  forgettingRateMultiplier: 1.0,
  maxActiveMemoriesPerGroup: 180,
  maxRecalledMemories: 8,
  memoryPromptCharBudget: 1200,
  sweepIntervalMinutes: 30,
}

function mergeUniqueStrings(target: string[], additions: string[], maxLen = 12): string[] {
  const seen = new Set(target.map((s) => s.toLowerCase()))
  const next = [...target]
  for (const item of additions) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    next.push(trimmed)
  }
  return next.slice(-maxLen)
}

export class GroupMemoryManager {
  private readonly store: MemoryStore
  private config: MemorySystemConfig
  private readonly consolidating = new Set<string>()
  private readonly executor?: AgyExecutor

  constructor(params: {
    dataDir: string | (() => Promise<string>)
    config?: Partial<MemorySystemConfig>
    executor?: AgyExecutor
    flushDebounceMs?: number
  }) {
    this.config = { ...DEFAULT_MEMORY_CONFIG, ...params.config }
    this.store = new MemoryStore(params.dataDir, params.flushDebounceMs ?? 1500)
    this.executor = params.executor
  }

  updateConfig(next: Partial<MemorySystemConfig>) {
    this.config = { ...this.config, ...next }
  }

  getConfig(): Readonly<MemorySystemConfig> {
    return this.config
  }

  async getState(groupId: string, groupName?: string): Promise<GroupMemoryState> {
    return this.store.load(groupId, groupName)
  }

  /**
   * Passively observes every message in a group chat:
   * - Appends to short-term working memory ring buffer
   * - Updates member presence & familiarity
   * - Optionally triggers background consolidation when enough new messages have accumulated
   */
  async observeMessage(
    groupId: string,
    message: Omit<WorkingMessage, 'id'> & { id?: string },
    options: { groupName?: string; autoConsolidate?: boolean; nowMs?: number } = {},
  ): Promise<{ triggeredConsolidation: boolean }> {
    const nowMs = options.nowMs ?? message.timestamp ?? Date.now()
    const state = await this.store.load(groupId, options.groupName)
    const entry: WorkingMessage = {
      id: message.id ?? randomUUID().slice(0, 8),
      userId: message.userId,
      userName: message.userName || message.userId,
      content: message.content.trim(),
      timestamp: message.timestamp ?? nowMs,
      ...(message.isBot ? { isBot: true } : {}),
      ...(message.replyToUser ? { replyToUser: message.replyToUser } : {}),
    }

    if (!entry.content) return { triggeredConsolidation: false }

    state.workingBuffer.push(entry)
    if (state.workingBuffer.length > this.config.workingBufferSize) {
      state.workingBuffer = state.workingBuffer.slice(-this.config.workingBufferSize)
    }

    if (!entry.isBot) {
      state.unconsolidatedCount++
      this.touchMemberProfile(state, entry.userId, entry.userName, nowMs)
    }

    this.store.markDirty(groupId)

    const shouldConsolidate =
      this.config.enabled &&
      options.autoConsolidate !== false &&
      state.unconsolidatedCount >= this.config.consolidateThreshold &&
      nowMs - state.lastConsolidatedAt >= this.config.consolidateCooldownMs &&
      !this.consolidating.has(groupId)

    if (shouldConsolidate) {
      void this.consolidate(groupId, { nowMs }).catch(() => {})
      return { triggeredConsolidation: true }
    }

    return { triggeredConsolidation: false }
  }

  private touchMemberProfile(
    state: GroupMemoryState,
    userId: string,
    displayName: string,
    nowMs: number,
  ) {
    let profile = state.profiles[userId]
    if (!profile) {
      profile = {
        userId,
        displayName,
        aliases: [],
        traits: [],
        interests: [],
        notableFacts: [],
        familiarity: 5,
        warmth: 0.1,
        lastSeenAt: nowMs,
        interactionCount: 1,
        updatedAt: nowMs,
      }
      state.profiles[userId] = profile
      return
    }

    if (displayName && displayName !== profile.displayName) {
      profile.aliases = mergeUniqueStrings(profile.aliases, [profile.displayName], 6)
      profile.displayName = displayName
    }

    const effective = computeEffectiveFamiliarity(profile.familiarity, profile.lastSeenAt, nowMs)
    // Logarithmic familiarity growth: quick initial bonding, saturates cleanly toward 100
    const gain = Math.max(0.25, (100 - effective) * 0.03)
    profile.familiarity = Math.min(100, Math.round((effective + gain) * 10) / 10)
    profile.interactionCount++
    profile.lastSeenAt = nowMs
    profile.updatedAt = nowMs
  }

  /**
   * Retrieves relevant vivid, hazy, and cue-reactivated dormant memories for a group turn,
   * and applies spacing-effect reinforcement to recalled memories.
   */
  async recallForContext(params: {
    groupId: string
    queryText: string
    activeUserIds: string[]
    nowMs?: number
    reinforce?: boolean
  }): Promise<MemoryRecallResult> {
    if (!this.config.enabled) {
      return { vivid: [], hazy: [], reactivated: [], profiles: [], groupCulture: [] }
    }

    const nowMs = params.nowMs ?? Date.now()
    const state = await this.store.load(params.groupId)
    const result = retrieveGroupMemories({
      state,
      queryText: params.queryText,
      activeUserIds: params.activeUserIds,
      config: this.config,
      nowMs,
    })

    if (params.reinforce !== false) {
      const recalledIds = new Set<string>([
        ...result.vivid.map((i) => i.memory.id),
        ...result.hazy.map((i) => i.memory.id),
        ...result.reactivated.map((i) => i.memory.id),
      ])
      if (recalledIds.size > 0) {
        state.memories = state.memories.map((m) =>
          recalledIds.has(m.id)
            ? reinforceMemoryOnRecall(m, nowMs, this.config.forgettingRateMultiplier)
            : m,
        )
        this.store.markDirty(params.groupId)
      }
    }

    return result
  }

  /**
   * Consolidates recent working buffer messages into long-term episodic/semantic memories,
   * merges near-duplicates, resolves superseded contradictions, links associative edges,
   * and updates member impression profiles.
   */
  async consolidate(
    groupId: string,
    options: { nowMs?: number; forceMode?: 'llm' | 'heuristic' } = {},
  ): Promise<{ added: number; merged: number; superseded: number; profilesUpdated: number }> {
    if (this.consolidating.has(groupId)) {
      return { added: 0, merged: 0, superseded: 0, profilesUpdated: 0 }
    }
    this.consolidating.add(groupId)
    const nowMs = options.nowMs ?? Date.now()

    try {
      const state = await this.store.load(groupId)
      if (state.workingBuffer.length === 0) {
        return { added: 0, merged: 0, superseded: 0, profilesUpdated: 0 }
      }

      const extraction = await extractMemoriesFromConversation({
        mode: options.forceMode ?? this.config.extractionMode,
        executor: this.executor,
        model: this.config.extractionModel,
        messages: state.workingBuffer,
        existingMemories: state.memories.filter((m) => !m.supersededBy),
        profiles: state.profiles,
      })

      let added = 0
      let merged = 0
      let superseded = 0
      const newlyCreatedIds: string[] = []

      for (const draft of extraction.memories) {
        // Check for near-duplicate among active memories -> reinforce & merge instead of duplicating
        const existingMatch = state.memories.find(
          (m) =>
            !m.supersededBy &&
            computeTokenOverlapSimilarity(m.summary, draft.summary) >= 0.62,
        )

        if (existingMatch) {
          const reinforced = reinforceMemoryOnRecall(
            existingMatch,
            nowMs,
            this.config.forgettingRateMultiplier,
          )
          existingMatch.stabilityHours = Math.max(
            reinforced.stabilityHours,
            existingMatch.stabilityHours * 1.25,
          )
          existingMatch.lastRecalledAt = nowMs
          existingMatch.recallCount = reinforced.recallCount
          existingMatch.importance = Math.max(existingMatch.importance, draft.importance)
          existingMatch.entities = mergeUniqueStrings(existingMatch.entities, draft.entities, 10)
          existingMatch.participants = mergeUniqueStrings(
            existingMatch.participants,
            draft.participantIds,
            8,
          )
          existingMatch.participantNames = mergeUniqueStrings(
            existingMatch.participantNames,
            draft.participantNames,
            8,
          )
          merged++
          continue
        }

        const id = `mem_${randomUUID().slice(0, 8)}`
        const stabilityHours = computeInitialStabilityHours({
          type: draft.type,
          importance: draft.importance,
          emotionalArousal: draft.emotionalArousal,
          emotionalValence: draft.emotionalValence,
        })

        // Handle contradiction superseding
        if (draft.supersedesMemoryId) {
          const old = state.memories.find((m) => m.id === draft.supersedesMemoryId)
          if (old && !old.supersededBy) {
            old.supersededBy = id
            superseded++
          }
        }

        // Link associatively to existing memories sharing entities or participants
        const relatedIds: string[] = []
        for (const existing of state.memories) {
          if (existing.supersededBy) continue
          const sharedEntity = existing.entities.some((e) =>
            draft.entities.some((de) => de.toLowerCase() === e.toLowerCase()),
          )
          if (sharedEntity) {
            relatedIds.push(existing.id)
            existing.relatedIds = mergeUniqueStrings(existing.relatedIds, [id], 8)
            if (relatedIds.length >= 4) break
          }
        }

        const node: MemoryNode = {
          id,
          groupId,
          type: draft.type,
          summary: draft.summary,
          gist: draft.gist ?? createHazyGist(draft.summary, draft.entities, draft.participantNames),
          participants: draft.participantIds,
          participantNames: draft.participantNames,
          entities: draft.entities,
          importance: draft.importance,
          emotionalValence: draft.emotionalValence,
          emotionalArousal: draft.emotionalArousal,
          stabilityHours,
          createdAt: nowMs,
          lastRecalledAt: nowMs,
          recallCount: 0,
          pinned: false,
          relatedIds,
        }
        state.memories.push(node)
        newlyCreatedIds.push(id)
        added++
      }

      // Cross-link memories created from the same conversation batch
      if (newlyCreatedIds.length > 1) {
        for (const id of newlyCreatedIds) {
          const node = state.memories.find((m) => m.id === id)
          if (!node) continue
          node.relatedIds = mergeUniqueStrings(
            node.relatedIds,
            newlyCreatedIds.filter((other) => other !== id),
            8,
          )
        }
      }

      // Apply profile updates
      let profilesUpdated = 0
      for (const upd of extraction.profileUpdates) {
        let profile = state.profiles[upd.userId]
        if (!profile) {
          profile = {
            userId: upd.userId,
            displayName: upd.displayName || upd.userId,
            aliases: [],
            traits: [],
            interests: [],
            notableFacts: [],
            familiarity: 10,
            warmth: 0.1,
            lastSeenAt: nowMs,
            interactionCount: 1,
            updatedAt: nowMs,
          }
          state.profiles[upd.userId] = profile
        }
        if (upd.addTraits?.length) {
          profile.traits = mergeUniqueStrings(profile.traits, upd.addTraits, 8)
        }
        if (upd.addInterests?.length) {
          profile.interests = mergeUniqueStrings(profile.interests, upd.addInterests, 10)
        }
        if (upd.addFacts?.length) {
          profile.notableFacts = mergeUniqueStrings(profile.notableFacts, upd.addFacts, 10)
        }
        if (typeof upd.warmthDelta === 'number' && upd.warmthDelta !== 0) {
          profile.warmth = Math.max(-1, Math.min(1, Math.round((profile.warmth + upd.warmthDelta) * 100) / 100))
        }
        profile.updatedAt = nowMs
        profilesUpdated++
      }

      if (extraction.groupCultureAdditions.length > 0) {
        state.groupCulture = mergeUniqueStrings(state.groupCulture, extraction.groupCultureAdditions, 15)
      }

      state.unconsolidatedCount = 0
      state.lastConsolidatedAt = nowMs

      // Enforce per-group active memory cap by archiving lowest retrievability/importance non-pinned nodes
      this.enforceCapacity(state, nowMs)
      this.store.markDirty(groupId)

      return { added, merged, superseded, profilesUpdated }
    } finally {
      this.consolidating.delete(groupId)
    }
  }

  private enforceCapacity(state: GroupMemoryState, nowMs: number) {
    const cap = Math.max(10, this.config.maxActiveMemoriesPerGroup)
    if (state.memories.length <= cap) return

    const scored = state.memories.map((m) => ({
      m,
      keepScore: m.pinned
        ? Infinity
        : computeRetrievability(m, nowMs, this.config.forgettingRateMultiplier) * 0.65 +
          (m.importance / 10) * 0.35,
    }))
    scored.sort((a, b) => b.keepScore - a.keepScore)

    const kept = scored.slice(0, cap).map((s) => s.m)
    const dropped = scored.slice(cap).map((s) => s.m)

    for (const d of dropped) {
      state.archivedMemories.push({
        id: d.id,
        type: d.type,
        summary: d.summary,
        createdAt: d.createdAt,
        forgottenAt: nowMs,
        recallCount: d.recallCount,
      })
    }
    state.archivedMemories = state.archivedMemories.slice(-100)
    state.memories = kept
  }

  /**
   * Executes a realistic forgetting curve sweep:
   * archives memories whose retrievability has decayed below `forgetThreshold`.
   */
  async runForgettingSweep(groupId: string, nowMs = Date.now()): Promise<ForgettingSweepReport> {
    const state = await this.store.load(groupId)
    let vivid = 0
    let hazy = 0
    let dormant = 0
    let newlyForgotten = 0

    const remaining: MemoryNode[] = []
    for (const memory of state.memories) {
      const r = computeRetrievability(memory, nowMs, this.config.forgettingRateMultiplier)
      const clarity = classifyClarity(r, this.config)
      if (clarity === 'forgotten' && !memory.pinned) {
        newlyForgotten++
        state.archivedMemories.push({
          id: memory.id,
          type: memory.type,
          summary: memory.summary,
          createdAt: memory.createdAt,
          forgottenAt: nowMs,
          recallCount: memory.recallCount,
        })
        continue
      }
      remaining.push(memory)
      if (clarity === 'vivid') vivid++
      else if (clarity === 'hazy') hazy++
      else dormant++
    }

    if (newlyForgotten > 0) {
      state.memories = remaining
      state.archivedMemories = state.archivedMemories.slice(-100)
      this.store.markDirty(groupId)
    }

    return {
      groupId,
      vivid,
      hazy,
      dormant,
      newlyForgotten,
      totalRemaining: remaining.length,
    }
  }

  async runGlobalForgettingSweep(nowMs = Date.now()): Promise<ForgettingSweepReport[]> {
    const groupIds = await this.store.listStoredGroupIds()
    const reports: ForgettingSweepReport[] = []
    for (const gid of groupIds) {
      reports.push(await this.runForgettingSweep(gid, nowMs))
    }
    return reports
  }

  async addManualMemory(params: {
    groupId: string
    summary: string
    type?: MemoryType
    importance?: number
    pinned?: boolean
    participants?: string[]
    participantNames?: string[]
    entities?: string[]
    nowMs?: number
  }): Promise<MemoryNode> {
    const nowMs = params.nowMs ?? Date.now()
    const state = await this.store.load(params.groupId)
    const type = params.type ?? 'fact'
    const importance = Math.max(1, Math.min(10, params.importance ?? 8))
    const entities = params.entities ?? []
    const participantNames = params.participantNames ?? []
    const node: MemoryNode = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      groupId: params.groupId,
      type,
      summary: params.summary.trim(),
      gist: createHazyGist(params.summary, entities, participantNames),
      participants: params.participants ?? [],
      participantNames,
      entities,
      importance,
      emotionalValence: 0.1,
      emotionalArousal: 0.4,
      stabilityHours: computeInitialStabilityHours({
        type,
        importance,
        emotionalArousal: 0.4,
        emotionalValence: 0.1,
      }),
      createdAt: nowMs,
      lastRecalledAt: nowMs,
      recallCount: 0,
      pinned: Boolean(params.pinned),
      relatedIds: [],
    }
    state.memories.push(node)
    this.store.markDirty(params.groupId)
    return node
  }

  async pinMemory(groupId: string, memoryId: string, pinned = true): Promise<boolean> {
    const state = await this.store.load(groupId)
    const mem = state.memories.find((m) => m.id === memoryId)
    if (!mem) return false
    mem.pinned = pinned
    this.store.markDirty(groupId)
    return true
  }

  async forgetMemory(groupId: string, memoryId: string, nowMs = Date.now()): Promise<boolean> {
    const state = await this.store.load(groupId)
    const idx = state.memories.findIndex((m) => m.id === memoryId)
    if (idx < 0) return false
    const [removed] = state.memories.splice(idx, 1)
    state.archivedMemories.push({
      id: removed.id,
      type: removed.type,
      summary: removed.summary,
      createdAt: removed.createdAt,
      forgottenAt: nowMs,
      recallCount: removed.recallCount,
    })
    state.archivedMemories = state.archivedMemories.slice(-100)
    this.store.markDirty(groupId)
    return true
  }

  async listMemories(
    groupId: string,
    nowMs = Date.now(),
  ): Promise<Array<{ memory: MemoryNode; retrievability: number; clarity: MemoryClarity }>> {
    const state = await this.store.load(groupId)
    return state.memories
      .map((memory) => {
        const retrievability = computeRetrievability(
          memory,
          nowMs,
          this.config.forgettingRateMultiplier,
        )
        const clarity = classifyClarity(retrievability, this.config)
        return { memory, retrievability, clarity }
      })
      .sort((a, b) => b.retrievability - a.retrievability)
  }

  async getRecentWorkingMessages(groupId: string, limit?: number): Promise<WorkingMessage[]> {
    const state = await this.store.load(groupId)
    if (!limit || limit >= state.workingBuffer.length) return [...state.workingBuffer]
    return state.workingBuffer.slice(-limit)
  }

  async clearWorkingBuffer(groupId: string): Promise<void> {
    const state = await this.store.load(groupId)
    state.workingBuffer = []
    state.unconsolidatedCount = 0
    this.store.markDirty(groupId)
  }

  async getMemberProfile(groupId: string, userId: string): Promise<MemberProfile | undefined> {
    const state = await this.store.load(groupId)
    return state.profiles[userId]
  }

  async listMemberProfiles(groupId: string): Promise<MemberProfile[]> {
    const state = await this.store.load(groupId)
    return Object.values(state.profiles).sort((a, b) => b.familiarity - a.familiarity || b.lastSeenAt - a.lastSeenAt)
  }

  async listGroupIds(): Promise<string[]> {
    return this.store.listStoredGroupIds()
  }

  async getStats(groupId: string, nowMs = Date.now()): Promise<{
    workingMessages: number
    unconsolidated: number
    totalActive: number
    vivid: number
    hazy: number
    dormant: number
    pinned: number
    archived: number
    profiles: number
    cultureNotes: number
  }> {
    const state = await this.store.load(groupId)
    let vivid = 0
    let hazy = 0
    let dormant = 0
    let pinned = 0
    for (const m of state.memories) {
      if (m.pinned) pinned++
      const r = computeRetrievability(m, nowMs, this.config.forgettingRateMultiplier)
      const c = classifyClarity(r, this.config)
      if (c === 'vivid') vivid++
      else if (c === 'hazy') hazy++
      else if (c === 'dormant') dormant++
    }
    return {
      workingMessages: state.workingBuffer.length,
      unconsolidated: state.unconsolidatedCount,
      totalActive: state.memories.length,
      vivid,
      hazy,
      dormant,
      pinned,
      archived: state.archivedMemories.length,
      profiles: Object.keys(state.profiles).length,
      cultureNotes: state.groupCulture.length,
    }
  }

  async flushAll(): Promise<void> {
    await this.store.flushAll()
  }
}
