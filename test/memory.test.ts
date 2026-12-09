import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import {
  classifyClarity,
  computeInitialStabilityHours,
  computeRetrievability,
  reinforceMemoryOnRecall,
} from '../src/memory/forgetting.js'
import { DEFAULT_MEMORY_CONFIG, GroupMemoryManager } from '../src/memory/manager.js'
import type { MemoryNode } from '../src/memory/types.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Cognitive forgetting curve & spacing effect', () => {
  it('assigns higher stability to emotionally salient & important memories than trivial episodes', () => {
    const trivial = computeInitialStabilityHours({
      type: 'episode',
      importance: 2,
      emotionalArousal: 0.1,
      emotionalValence: 0,
    })
    const vividJoke = computeInitialStabilityHours({
      type: 'inside_joke',
      importance: 9,
      emotionalArousal: 0.85,
      emotionalValence: 0.8,
    })
    expect(vividJoke).toBeGreaterThan(trivial * 5)
  })

  it('transitions smoothly through vivid -> hazy -> dormant -> forgotten and respects spacing effect', () => {
    const t0 = 1_700_000_000_000
    const mem: MemoryNode = {
      id: 'm1',
      groupId: 'g1',
      type: 'episode',
      summary: '小明在群里说他周五要去爬山',
      gist: '隐约记得小明打算去爬山',
      participants: ['u1'],
      participantNames: ['小明'],
      entities: ['爬山'],
      importance: 5,
      emotionalValence: 0.3,
      emotionalArousal: 0.3,
      stabilityHours: 48,
      createdAt: t0,
      lastRecalledAt: t0,
      recallCount: 0,
      pinned: false,
      relatedIds: [],
    }

    // Fresh: vivid
    const rFresh = computeRetrievability(mem, t0 + 10 * HOUR)
    expect(classifyClarity(rFresh, DEFAULT_MEMORY_CONFIG)).toBe('vivid')

    // After 48 hours (1 stability unit): R = e^-1 ≈ 0.368 -> hazy
    const rHazy = computeRetrievability(mem, t0 + 48 * HOUR)
    expect(classifyClarity(rHazy, DEFAULT_MEMORY_CONFIG)).toBe('hazy')

    // After 90 hours: R = e^-1.875 ≈ 0.153 -> dormant
    const rDormant = computeRetrievability(mem, t0 + 90 * HOUR)
    expect(classifyClarity(rDormant, DEFAULT_MEMORY_CONFIG)).toBe('dormant')

    // After 140 hours: R = e^-2.91 ≈ 0.054 -> forgotten
    const rForgotten = computeRetrievability(mem, t0 + 140 * HOUR)
    expect(classifyClarity(rForgotten, DEFAULT_MEMORY_CONFIG)).toBe('forgotten')

    // Spacing effect: recalling immediately boosts far less than recalling in optimal spacing zone
    const rapidRecall = reinforceMemoryOnRecall(mem, t0 + 0.5 * HOUR)
    const spacedRecall = reinforceMemoryOnRecall(mem, t0 + 48 * HOUR)
    expect(spacedRecall.stabilityHours).toBeGreaterThan(rapidRecall.stabilityHours * 1.4)
  })
})

describe('GroupMemoryManager lifecycle, retrieval, consolidation & persistence', () => {
  it('observes group chat, extracts memories heuristically, wakes dormant memories on direct cue, and persists to disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lucky-gemini-mem-'))
    tempDirs.push(dir)

    const t0 = 1_700_000_000_000
    const manager = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      config: {
        extractionMode: 'heuristic',
        consolidateThreshold: 100,
      },
    })

    await manager.observeMessage(
      'group:42',
      { userId: 'u1', userName: '阿明', content: '我超喜欢玩黑神话悟空和吃抹茶冰淇淋', timestamp: t0 },
      { autoConsolidate: false, nowMs: t0 },
    )
    await manager.observeMessage(
      'group:42',
      { userId: 'u2', userName: '小雪', content: '周末准备去杭州西湖拍胶片照片', timestamp: t0 + 60_000 },
      { autoConsolidate: false, nowMs: t0 + 60_000 },
    )

    const consolidated = await manager.consolidate('group:42', { nowMs: t0 + 120_000 })
    expect(consolidated.added).toBe(2)

    // Pinned memory should survive extreme time passage
    const pinned = await manager.addManualMemory({
      groupId: 'group:42',
      summary: '本群每周五晚上九点固定联机打游戏',
      pinned: true,
      nowMs: t0,
    })

    // Recall soon after: vivid
    const freshRecall = await manager.recallForContext({
      groupId: 'group:42',
      queryText: '阿明最近在玩什么游戏？抹茶冰淇淋好吃吗',
      activeUserIds: ['u1'],
      nowMs: t0 + 2 * HOUR,
      reinforce: false,
    })
    expect(freshRecall.vivid.length).toBeGreaterThanOrEqual(1)
    expect(freshRecall.profiles.some((p) => p.userId === 'u1')).toBe(true)

    // Advance time so the weekend commitment decays into dormant, then test cue reactivation!
    const state = await manager.getState('group:42')
    const commitMem = state.memories.find((m) => m.type === 'commitment')!
    commitMem.stabilityHours = 40
    const dormantTime = t0 + 75 * HOUR // R ≈ e^-1.875 ≈ 0.15 -> dormant
    const wakeRecall = await manager.recallForContext({
      groupId: 'group:42',
      queryText: '小雪周末去杭州西湖拍胶片照片怎么样了',
      activeUserIds: ['u2'],
      nowMs: dormantTime,
    })
    expect(wakeRecall.reactivated.some((r) => r.memory.id === commitMem.id)).toBe(true)

    // Advance far into the future (180 days) and run forgetting sweep
    const sweep = await manager.runForgettingSweep('group:42', t0 + 180 * DAY)
    expect(sweep.newlyForgotten).toBeGreaterThanOrEqual(1)

    const remaining = await manager.listMemories('group:42', t0 + 180 * DAY)
    expect(remaining.some((item) => item.memory.id === pinned.id)).toBe(true)

    await manager.flushAll()

    // Reload from fresh manager instance to verify atomic disk persistence
    const reloaded = new GroupMemoryManager({ dataDir: dir, config: { extractionMode: 'heuristic' } })
    const reloadedStats = await reloaded.getStats('group:42', t0 + 180 * DAY)
    expect(reloadedStats.pinned).toBe(1)
    expect(reloadedStats.archived).toBeGreaterThanOrEqual(1)
  })

  it('supports LLM-assisted structured extraction with contradiction superseding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lucky-gemini-mem-llm-'))
    tempDirs.push(dir)

    const t0 = 1_700_000_000_000
    let oldMemId = ''
    const mockExecutor: AgyExecutor = {
      async run() {
        return {
          text: '',
          model: 'mock-model',
          durationMs: 20,
          raw: {},
          structuredOutput: {
            memories: [
              {
                type: 'preference',
                summary: '阿明现在已经戒掉咖啡改喝乌龙茶了',
                gist: '隐约记得阿明最近改喝茶不喝咖啡了',
                participantIds: ['u1'],
                entities: ['乌龙茶', '咖啡'],
                importance: 7,
                emotionalValence: 0.3,
                emotionalArousal: 0.4,
                supersedesMemoryId: oldMemId,
              },
            ],
            profileUpdates: [
              {
                userId: 'u1',
                displayName: '阿明',
                addInterests: ['乌龙茶'],
                addTraits: ['养生'],
                warmthDelta: 0.1,
              },
            ],
            groupCultureAdditions: ['群里流行下午三点互相提醒喝茶'],
          },
        }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const manager = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      executor: mockExecutor,
      config: { extractionMode: 'llm' },
    })

    const old = await manager.addManualMemory({
      groupId: 'group:99',
      summary: '阿明每天必须喝两杯美式咖啡',
      type: 'preference',
      entities: ['咖啡'],
      participants: ['u1'],
      participantNames: ['阿明'],
      nowMs: t0,
    })
    oldMemId = old.id

    await manager.observeMessage(
      'group:99',
      { userId: 'u1', userName: '阿明', content: '我戒咖啡了，最近天天泡冷泡乌龙茶', timestamp: t0 + DAY },
      { autoConsolidate: false, nowMs: t0 + DAY },
    )

    const res = await manager.consolidate('group:99', { nowMs: t0 + DAY + 1000 })
    expect(res.added).toBe(1)
    expect(res.superseded).toBe(1)
    expect(res.profilesUpdated).toBe(1)

    const state = await manager.getState('group:99')
    expect(state.memories.find((m) => m.id === oldMemId)?.supersededBy).toBeTruthy()
    expect(state.profiles.u1.interests).toContain('乌龙茶')
    expect(state.groupCulture).toContain('群里流行下午三点互相提醒喝茶')
    await manager.flushAll()
  })
})
