import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { h } from '@luckylillia/plugin-sdk'
import { describe, expect, it } from 'vitest'
import { extractRichMessageContent } from '../src/bot/forward.js'
import { clearIdentityCache, resolveBotUserIdentity } from '../src/bot/identity.js'
import { GroupPresenceManager } from '../src/bot/presence.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { DEFAULT_MEMORY_CONFIG } from '../src/memory/manager.js'
import {
  computeTokenSetOverlap,
  getMemorySummaryTokenSet,
  retrieveGroupMemories,
} from '../src/memory/retriever.js'
import type { GroupMemoryState, MemoryNode } from '../src/memory/types.js'

function makeMemoryNode(id: string, summary: string, nowMs: number): MemoryNode {
  return {
    id,
    groupId: 'group:1',
    type: 'fact',
    summary,
    gist: summary,
    participants: ['u1'],
    participantNames: ['阿哲'],
    entities: ['咖啡'],
    importance: 7,
    emotionalValence: 0.2,
    emotionalArousal: 0.3,
    stabilityHours: 96,
    createdAt: nowMs - 3_600_000,
    lastRecalledAt: nowMs - 1_800_000,
    recallCount: 2,
    isPinned: false,
    relatedIds: [],
  }
}

describe('Audit Phase 3: retrieval caching, forward RPC guard, negative identity cache & long-uptime bounds', () => {
  it('P-04: caches WeakMap summary tokens with automatic invalidation on summary edit and retrieves accurately in single pass', () => {
    const now = Date.now()
    const node = makeMemoryNode('m1', '阿哲很喜欢城西小巷的冷萃咖啡', now)
    const firstSet = getMemorySummaryTokenSet(node)
    const secondSet = getMemorySummaryTokenSet(node)
    expect(secondSet).toBe(firstSet)

    // Mutating summary invalidates cached token set automatically
    node.summary = '阿哲最近改喝乌龙茶了'
    const updatedSet = getMemorySummaryTokenSet(node)
    expect(updatedSet).not.toBe(firstSet)
    expect(computeTokenSetOverlap(updatedSet, updatedSet)).toBe(1)

    const state: GroupMemoryState = {
      version: 1,
      groupId: 'group:1',
      workingBuffer: [],
      unconsolidatedCount: 0,
      lastConsolidatedAt: 0,
      memories: [
        makeMemoryNode('m_match', '城西小巷的冷萃咖啡超级好喝', now),
        makeMemoryNode('m_other', '明天上午十点开项目评审会', now),
      ],
      archivedMemories: [],
      profiles: {},
      groupCulture: [],
    }

    const recalled = retrieveGroupMemories({
      state,
      queryText: '城西小巷的冷萃咖啡怎么样',
      activeUserIds: ['u1'],
      config: DEFAULT_MEMORY_CONFIG,
      nowMs: now,
    })
    expect(recalled.vivid.length).toBeGreaterThanOrEqual(1)
    expect(recalled.vivid[0].memory.id).toBe('m_match')
  })

  it('P-05: stops cyclic & wide nested forward RPC amplification via visitedIds + RPC budget, and caches negative group card lookups', async () => {
    // 1. Cyclic + wide forward unpacking must never exceed RPC budget (8) or loop infinitely
    let forwardRpcCalls = 0
    const cyclicBot = {
      platform: 'luckylillia',
      selfId: '99999',
      internal: {
        getForwardMsg: async ({ id }: { id: string }) => {
          forwardRpcCalls++
          // Every forward returns a self-cycle + 10 child forwards
          return {
            messages: [
              {
                sender: { user_id: '1001', nickname: '测试' },
                content: [
                  { type: 'text', data: { text: `node-${id}` } },
                  { type: 'forward', data: { id } }, // self-cycle
                  ...Array.from({ length: 10 }, (_, i) => ({
                    type: 'forward',
                    data: { id: `${id}-child-${i}` },
                  })),
                ],
              },
            ],
          }
        },
      },
    } as any

    const rich = await extractRichMessageContent({
      elements: [h('forward', { id: 'root-loop' })],
      bot: cyclicBot,
      maxForwardDepth: 5,
      maxForwardMessages: 100,
    })
    expect(forwardRpcCalls).toBeGreaterThan(0)
    expect(forwardRpcCalls).toBeLessThanOrEqual(8)
    expect(rich.forwardMessages.length).toBeGreaterThanOrEqual(1)

    // 2. Negative cache in resolveBotUserIdentity: user with NO group card triggers remote RPC only ONCE within TTL
    clearIdentityCache()
    let memberRpcCalls = 0
    const pokeBot = {
      platform: 'ntqq',
      selfId: '99999',
      internal: {
        getGroupMemberInfo: async () => {
          memberRpcCalls++
          return { user_id: 20001, nickname: '小王', card: '' }
        },
      },
    } as any

    const id1 = await resolveBotUserIdentity({
      bot: pokeBot,
      guildId: 'g-poke',
      rawUserId: '20001',
      nowMs: 1_000_000,
    })
    expect(id1.userNick).toBe('小王')
    expect(id1.groupNick).toBe('')
    expect(memberRpcCalls).toBe(1)

    // Repeat poke 10s later -> hits negative cache, ZERO extra RPC!
    const id2 = await resolveBotUserIdentity({
      bot: pokeBot,
      guildId: 'g-poke',
      rawUserId: '20001',
      nowMs: 1_010_000,
    })
    expect(id2.userNick).toBe('小王')
    expect(memberRpcCalls).toBe(1)
  })

  it('P-06: bounds GroupPresenceManager stale lurking groups, matches ASCII whole words without RegExp thrashing, guards {m,n} ReDoS, and removes per-render WebUI stringify', async () => {
    // 1. GroupPresenceManager evicts stale lurking groups > 7 days old
    const presence = new GroupPresenceManager()
    const fakeBot = { platform: 'onebot', selfId: '99999' } as any
    const day0 = 1_700_000_000_000
    presence.observeGroupMessage({
      scopeId: 'group:old',
      groupId: 'old',
      channelId: 'old',
      selfId: '99999',
      bot: fakeBot,
      timestamp: day0,
    })
    presence.observeGroupMessage({
      scopeId: 'group:fresh',
      groupId: 'fresh',
      channelId: 'fresh',
      selfId: '99999',
      bot: fakeBot,
      timestamp: day0 + 8 * 24 * 3_600_000,
    })
    const evicted = presence.pruneStaleGroups(day0 + 8 * 24 * 3_600_000)
    expect(evicted).toBe(1)
    expect(presence.get('group:old')).toBeUndefined()
    expect(presence.get('group:fresh')).toBeDefined()

    // 2. LorebookEngine ASCII whole-word boundary matching & {m,n} ReDoS guard
    const lore = new LorebookEngine({ matchWholeWords: true, caseSensitive: false })
    lore.registerBook(
      {
        id: 'test-book',
        name: 'Test',
        entries: [
          {
            uid: 'e1',
            bookId: 'test-book',
            comment: 'whole-word cat',
            keys: ['cat'],
            secondaryKeys: [],
            selective: false,
            selectiveLogic: 'AND_ANY',
            content: 'Cat lore activated',
            constant: false,
            enabled: true,
            order: 100,
            position: 'before_char',
            depth: 4,
            probability: 100,
            useRegex: false,
            sticky: 0,
            cooldown: 0,
            delay: 0,
            excludeRecursion: false,
            preventRecursion: false,
            delayUntilRecursion: 0,
            group: '',
            groupOverride: false,
            groupWeight: 100,
            ignoreBudget: false,
          },
          {
            uid: 'e2',
            bookId: 'test-book',
            comment: 'redos brace quantifier',
            keys: ['([a-z]{1,10})+x'],
            secondaryKeys: [],
            selective: false,
            selectiveLogic: 'AND_ANY',
            content: 'Should be rejected by ReDoS guard',
            constant: false,
            enabled: true,
            order: 100,
            position: 'before_char',
            depth: 4,
            probability: 100,
            useRegex: true,
            sticky: 0,
            cooldown: 0,
            delay: 0,
            excludeRecursion: false,
            preventRecursion: false,
            delayUntilRecursion: 0,
            group: '',
            groupOverride: false,
            groupWeight: 100,
            ignoreBudget: false,
          },
        ],
      },
      true,
    )

    expect(lore.scan({ messages: ['concatenate catalog'], dryRun: true }).activated).toHaveLength(0)
    expect(lore.scan({ messages: ['my CAT! is cute'], dryRun: true }).activated.map((m) => m.entry.uid)).toEqual(['e1'])
    expect(lore.scan({ messages: ['aaaaaaaaaaaaaaaaaaaaaaaaax'], dryRun: true }).activated).toHaveLength(0)

    // 3. WebUI LuckyGeminiWorkbench no longer runs JSON.stringify(draft) !== JSON.stringify(config.value) on every render
    const webuiSrc = await readFile(join(process.cwd(), 'webui', 'index.js'), 'utf8')
    expect(webuiSrc).not.toContain('JSON.stringify(draft) !== JSON.stringify(config.value)')
  })
})
