import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { loadLorebookFile, parseLorebookJson } from '../src/lorebook/loader.js'

describe('SillyTavern-compatible LorebookEngine', () => {
  it('loads the example SillyTavern JSON and supports constant, keyword, selective, sticky, and recursion', async () => {
    const book = await loadLorebookFile(resolve('examples/lorebook-example.json'))
    const engine = new LorebookEngine({
      defaultScanDepth: 4,
      tokenBudget: 1000,
      recursiveScanning: true,
      maxRecursionSteps: 3,
    })
    engine.registerBook(book, true)

    // Turn 1: Trigger "月影冷萃" -> activates constant(0), entry(1), AND recursive entry(2 "星尘豆")
    const turn1 = engine.scan({
      messages: ['店长，来一杯月影冷萃吧'],
      scopeId: 'group:100',
    })
    const ids1 = turn1.activated.map((m) => m.entry.uid)
    expect(ids1).toContain('0')
    expect(ids1).toContain('1')
    expect(ids1).toContain('2')
    expect(turn1.activated.find((m) => m.entry.uid === '2')?.matchedBy).toBe('recursion')

    // Turn 2: Entry 1 has sticky=2, so it stays active even without repeating "月影冷萃"
    const turn2 = engine.scan({
      messages: ['今天天气真不错'],
      scopeId: 'group:100',
    })
    expect(turn2.activated.find((m) => m.entry.uid === '1')?.matchedBy).toBe('sticky')

    // Turn 3: Selective logic AND_ANY (加班 + 累) triggers entry 3 at_depth=2
    const turn3 = engine.scan({
      messages: ['今晚又要加班，真的好累啊'],
      scopeId: 'group:100',
    })
    expect(turn3.byPosition.at_depth.some((m) => m.entry.uid === '3')).toBe(true)

    // Without secondary keyword, entry 3 must NOT activate
    const turn4 = engine.scan({
      messages: ['明天好像要加班'],
      scopeId: 'group:100',
    })
    expect(turn4.byPosition.at_depth.some((m) => m.entry.uid === '3')).toBe(false)
  })

  it('supports regex keys, inclusion groups, cooldown, delay, and token budget enforcement', () => {
    const book = parseLorebookJson(
      {
        name: 'Advanced Mechanics',
        entries: [
          {
            uid: 'regex_1',
            comment: 'Regex entry',
            key: ['/v\\d+\\.\\d+/i'],
            content: '语义化版本规范：主版本.次版本。',
            order: 200,
            cooldown: 2,
          },
          {
            uid: 'grp_a',
            comment: 'Weather Sunny',
            key: ['天气'],
            content: '今天晴空万里。',
            group: 'weather',
            groupOverride: true,
            order: 150,
          },
          {
            uid: 'grp_b',
            comment: 'Weather Rainy',
            key: ['天气'],
            content: '今天阴雨绵绵。',
            group: 'weather',
            order: 100,
          },
          {
            uid: 'delayed',
            comment: 'Delayed reveal',
            key: ['秘密'],
            content: '只有聊够 5 句后才会揭示的隐藏设定。',
            delay: 5,
            order: 90,
          },
          {
            uid: 'heavy',
            comment: 'Huge lore entry',
            key: ['百科'],
            content: '这是一段非常非常长的设定文本。'.repeat(40),
            order: 10,
          },
        ],
      },
      'adv',
    )

    const engine = new LorebookEngine({ tokenBudget: 60 }, () => 0.5)
    engine.registerBook(book, true)

    const s1 = engine.scan({
      messages: ['我们升级到了 v2.5，今天天气真好，还有什么秘密和百科？'],
      scopeId: 'group:adv',
      conversationLength: 2,
    })

    const uids1 = s1.activated.map((m) => m.entry.uid)
    expect(uids1).toContain('regex_1')
    // Only grp_a wins inclusion group 'weather'
    expect(uids1).toContain('grp_a')
    expect(uids1).not.toContain('grp_b')
    // Delayed entry blocked because conversationLength=2 < delay=5
    expect(uids1).not.toContain('delayed')
    // Heavy low-order entry truncated by tokenBudget=60
    expect(uids1).not.toContain('heavy')
    expect(s1.budgetTruncated).toBeGreaterThanOrEqual(1)

    // Next turn: regex_1 is on cooldown=2, delayed now unlocks with conversationLength=6
    const s2 = engine.scan({
      messages: ['v3.0 的秘密是什么'],
      scopeId: 'group:adv',
      conversationLength: 6,
    })
    const uids2 = s2.activated.map((m) => m.entry.uid)
    expect(uids2).not.toContain('regex_1')
    expect(uids2).toContain('delayed')
  })
})
