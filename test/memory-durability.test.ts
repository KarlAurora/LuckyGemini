import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import { computeRetrievability } from '../src/memory/forgetting.js'
import { DEFAULT_MEMORY_CONFIG, GroupMemoryManager, isEligibleForLongTermPromotion } from '../src/memory/manager.js'
import { promoteNodeToGlobalState } from '../src/memory/promotion.js'
import { MemoryStore } from '../src/memory/store.js'
import { GLOBAL_MEMORY_SCOPE, type GroupMemoryState, type MemoryNode } from '../src/memory/types.js'

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Phase 2 memory durability & correctness', () => {
  it('P0-3: backs up corrupted group JSON and enters read-only protection instead of silently wiping it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-mem-corrupt-'))
    cleanupDirs.push(dir)

    const groupsDir = join(dir, 'memory', 'groups')
    await mkdir(groupsDir, { recursive: true })
    const encoded = Buffer.from('group:999', 'utf8').toString('base64url')
    const groupFile = join(groupsDir, `${encoded}.json`)
    await writeFile(groupFile, '{ broken json !!!', 'utf8')

    const store = new MemoryStore(dir, 0)
    const loaded = await store.load('group:999')
    expect(loaded.memories).toEqual([])
    expect(store.isReadOnly('group:999')).toBe(true)

    // Subsequent writes must be suppressed so the backup / original path is never silently overwritten
    store.markDirty('group:999')
    await store.flushAll()

    const files = await readdir(groupsDir)
    expect(files.some((f) => f.includes('.corrupt-') && f.endsWith('.bak'))).toBe(true)
    expect(files.includes(`${encoded}.json`)).toBe(false)
    expect(await store.listStoredGroupIds()).not.toContain('group:999')
  })

  it('P2-8: repairs missing stabilityHours on load and never produces NaN retrievability', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-mem-nan-'))
    cleanupDirs.push(dir)

    const groupsDir = join(dir, 'memory', 'groups')
    await mkdir(groupsDir, { recursive: true })
    const encoded = Buffer.from('group:nan', 'utf8').toString('base64url')
    const groupFile = join(groupsDir, `${encoded}.json`)
    const t0 = 1_700_000_000_000
    await writeFile(
      groupFile,
      JSON.stringify({
        version: 1,
        groupId: 'group:nan',
        workingBuffer: [],
        unconsolidatedCount: 0,
        lastConsolidatedAt: 0,
        memories: [
          {
            id: 'mem_legacy',
            groupId: 'group:nan',
            type: 'fact',
            summary: '缺少稳定性字段的旧记忆',
            createdAt: t0,
            lastRecalledAt: t0,
          },
        ],
        archivedMemories: [],
        profiles: {},
        groupCulture: [],
      }),
      'utf8',
    )

    const brokenNode = {
      id: 'x',
      groupId: 'g',
      type: 'fact',
      summary: 's',
      gist: 'g',
      participants: [],
      participantNames: [],
      entities: [],
      importance: 5,
      emotionalValence: 0,
      emotionalArousal: 0,
      stabilityHours: Number.NaN,
      createdAt: t0,
      lastRecalledAt: Number.NaN,
      recallCount: 0,
      isPinned: false,
      relatedIds: [],
    } satisfies MemoryNode
    const r = computeRetrievability(brokenNode, t0 + 1000)
    expect(Number.isFinite(r)).toBe(true)
    expect(r).toBeGreaterThan(0)

    const manager = new GroupMemoryManager({ dataDir: dir, flushDebounceMs: 0 })
    const sweep = await manager.runForgettingSweep('group:nan', t0 + 60_000)
    expect(sweep.newlyForgotten).toBe(0)
    expect(sweep.vivid).toBe(1)
  })

  it('P1-8 & P1-9: consolidates only new messages incrementally and prioritizes supersedesMemoryId over fuzzy merge', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-mem-inc-'))
    cleanupDirs.push(dir)

    const t0 = 1_700_000_000_000
    let oldId = ''
    let llmCalls = 0
    const seenPrompts: string[] = []

    const mockExecutor: AgyExecutor = {
      async run(req) {
        llmCalls++
        seenPrompts.push(req.prompt)
        if (llmCalls === 1) {
          return {
            text: '',
            model: 'mock',
            durationMs: 1,
            raw: {},
            structuredOutput: {
              memories: [
                {
                  type: 'preference',
                  summary: '阿明每天早上都喜欢喝冰美式咖啡',
                  gist: '阿明喜欢喝冰美式',
                  participantIds: ['10001'],
                  entities: ['冰美式', '咖啡'],
                  importance: 7,
                  emotionalValence: 0.4,
                  emotionalArousal: 0.3,
                  promoteToGlobal: false,
                },
              ],
              profileUpdates: [],
              groupCultureAdditions: [],
            },
          }
        }
        return {
          text: '',
          model: 'mock',
          durationMs: 1,
          raw: {},
          structuredOutput: {
            memories: [
              {
                type: 'preference',
                summary: '阿明每天早上现在改喝热乌龙茶不喝冰美式咖啡了',
                gist: '阿明现在改喝热乌龙茶',
                participantIds: ['10001'],
                entities: ['乌龙茶', '冰美式', '咖啡'],
                importance: 7,
                emotionalValence: 0.4,
                emotionalArousal: 0.3,
                supersedesMemoryId: oldId,
              },
            ],
            profileUpdates: [],
            groupCultureAdditions: [],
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
      config: { extractionMode: 'llm', globalPromotionEnabled: true },
    })

    await manager.observeMessage(
      'group:tea',
      { id: 'm1', userId: '10001', userName: '阿明', content: '我每天早上都喝冰美式咖啡', timestamp: t0 },
      { autoConsolidate: false, nowMs: t0 },
    )
    const r1 = await manager.consolidate('group:tea', { nowMs: t0 + 1000 })
    expect(r1.added).toBe(1)

    // Consolidating again with NO new messages must be a no-op (no extra LLM call, no stability inflation)
    const rIdle = await manager.consolidate('group:tea', { nowMs: t0 + 2000 })
    expect(rIdle.added).toBe(0)
    expect(rIdle.merged).toBe(0)
    expect(llmCalls).toBe(1)

    const state1 = await manager.getState('group:tea')
    oldId = state1.memories[0].id
    // Verify promoteToGlobal: false persisted onto node and blocks auto-promotion (P2-9)
    state1.memories[0].importance = 10
    state1.memories[0].emotionalArousal = 0.95
    state1.memories[0].recallCount = 10
    state1.memories[0].stabilityHours = 500
    expect(
      isEligibleForLongTermPromotion(state1.memories[0], t0 + 200 * 3_600_000, DEFAULT_MEMORY_CONFIG),
    ).toBe(false)

    await manager.observeMessage(
      'group:tea',
      { id: 'm2', userId: '10001', userName: '阿明', content: '我现在每天早上改喝乌龙茶了', timestamp: t0 + 60_000 },
      { autoConsolidate: false, nowMs: t0 + 60_000 },
    )
    const r2 = await manager.consolidate('group:tea', { nowMs: t0 + 61_000 })
    expect(r2.superseded).toBe(1)
    expect(r2.added).toBe(1)
    expect(seenPrompts).toHaveLength(2)
    expect(seenPrompts[0]).toContain('我每天早上都喝冰美式咖啡')
    expect(seenPrompts[1]).not.toContain('我每天早上都喝冰美式咖啡')
    expect(seenPrompts[1]).toContain('我现在每天早上改喝乌龙茶了')
  })

  it('P2-10, P3-7, P3-8: preserves richer summary without resetting recall decay, clamps budget on first item, and protects newly added memory at capacity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-mem-edge-'))
    cleanupDirs.push(dir)

    const t0 = 1_700_000_000_000
    const globalState: GroupMemoryState = {
      version: 1,
      groupId: GLOBAL_MEMORY_SCOPE,
      workingBuffer: [],
      unconsolidatedCount: 0,
      lastConsolidatedAt: 0,
      memories: [
        {
          id: 'gmem_1',
          groupId: GLOBAL_MEMORY_SCOPE,
          scope: 'global',
          type: 'fact',
          summary: '阿哲喜欢摄影和猫猫',
          gist: '阿哲喜欢摄影',
          participants: ['10001'],
          participantNames: ['阿哲'],
          entities: ['摄影'],
          importance: 8,
          emotionalValence: 0.5,
          emotionalArousal: 0.5,
          stabilityHours: 200,
          createdAt: t0,
          lastRecalledAt: t0,
          recallCount: 2,
          isPinned: false,
          relatedIds: [],
        },
      ],
      archivedMemories: [],
      profiles: {},
      groupCulture: [],
    }
    const sourceNode: MemoryNode = {
      ...globalState.memories[0],
      id: 'mem_src',
      groupId: 'group:B',
      scope: 'group',
      summary: '阿哲喜欢摄影和猫猫（团子）',
      createdAt: t0 + 1000,
      lastRecalledAt: t0,
    }
    const promoted = promoteNodeToGlobalState({
      sourceGroupId: 'group:B',
      sourceNode,
      globalState,
      reason: 'long_term_strong',
      nowMs: t0 + 72 * 3_600_000,
    })
    expect(promoted.wasCreated).toBe(false)
    expect(promoted.promotedNode.summary).toContain('团子')
    // Must not artificially bump lastRecalledAt to nowMs when deduplicating
    expect(promoted.promotedNode.lastRecalledAt).toBe(t0)

    // P3-7 & P3-8: capacity protection & strict prompt char budget on first item
    const manager = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      config: { maxActiveMemoriesPerGroup: 10, memoryPromptCharBudget: 200 },
    })
    for (let i = 0; i < 10; i++) {
      await manager.addManualMemory({
        groupId: 'group:cap',
        summary: `已有记忆 ${i} `.repeat(20),
        importance: 10,
        nowMs: t0 + i,
      })
    }
    const fresh = await manager.addManualMemory({
      groupId: 'group:cap',
      summary: '新创建的低分记忆绝不能刚创建就被归档',
      importance: 1,
      nowMs: t0 + 100,
    })
    const state = await manager.getState('group:cap')
    expect(state.memories.some((m) => m.id === fresh.id)).toBe(true)

    const recalled = await manager.recallForContext({
      groupId: 'group:cap',
      queryText: '已有记忆',
      activeUserIds: [],
      nowMs: t0 + 200,
    })
    const totalChars = [...recalled.vivid, ...recalled.hazy, ...recalled.reactivated].reduce(
      (sum, item) => sum + (item.clarity === 'hazy' ? item.memory.gist.length : item.memory.summary.length),
      0,
    )
    expect(totalChars).toBeLessThanOrEqual(200)
  })
})
