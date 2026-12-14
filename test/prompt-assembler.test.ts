import { describe, expect, it } from 'vitest'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { parseLorebookJson } from '../src/lorebook/loader.js'
import { DEFAULT_PERSONA, DEFAULT_STYLE } from '../src/persona/presets.js'
import { assembleChatPrompt } from '../src/prompt/assembler.js'

describe('Layered Prompt Assembler', () => {
  it('assembles Persona, Language Style, positioned Lorebook entries, and vivid/hazy memory layers', () => {
    const engine = new LorebookEngine()
    engine.registerBook(
      parseLorebookJson(
        {
          name: 'Test Book',
          entries: [
            { uid: '1', comment: '前置世界观', key: ['星港'], content: '星港位于近地轨道，{{char}}常去那里。', position: 'before_char' },
            { uid: '2', comment: '深度插入提醒', key: ['星港'], content: '此时{{user}}刚下飞船。', position: 'at_depth', depth: 1 },
          ],
        },
        'test-book',
      ),
    )

    const lore = engine.scan({ messages: ['我们要去星港吗'] })
    const now = 1_700_100_000_000

    const assembled = assembleChatPrompt({
      persona: { ...DEFAULT_PERSONA, name: '莉莉娅' },
      style: { ...DEFAULT_STYLE, catchphrases: ['嗯哼'] },
      lore,
      memory: {
        vivid: [
          {
            memory: {
              id: 'm1',
              groupId: 'g1',
              type: 'fact',
              summary: '阿哲买了新键盘',
              gist: '好像记得阿哲买了外设',
              participants: ['u1'],
              participantNames: ['阿哲'],
              entities: ['键盘'],
              importance: 7,
              emotionalValence: 0.4,
              emotionalArousal: 0.4,
              stabilityHours: 200,
              createdAt: now - 3 * 3_600_000,
              lastRecalledAt: now,
              recallCount: 1,
              isPinned: false,
              relatedIds: [],
            },
            clarity: 'vivid',
            retrievability: 0.92,
            score: 0.85,
            isCueReactivated: false,
          },
        ],
        hazy: [
          {
            memory: {
              id: 'm2',
              groupId: 'g1',
              type: 'episode',
              summary: '两周前聊过拉面店',
              gist: '隐约记得有人推荐过一家很好吃的拉面店',
              participants: ['u2'],
              participantNames: ['小舟'],
              entities: ['拉面'],
              importance: 4,
              emotionalValence: 0.2,
              emotionalArousal: 0.2,
              stabilityHours: 80,
              createdAt: now - 14 * 24 * 3_600_000,
              lastRecalledAt: now - 5 * 24 * 3_600_000,
              recallCount: 0,
              isPinned: false,
              relatedIds: [],
            },
            clarity: 'hazy',
            retrievability: 0.35,
            score: 0.5,
            isCueReactivated: false,
          },
        ],
        reactivated: [],
        profiles: [
          {
            userId: 'u1',
            displayName: '阿哲',
            aliases: [],
            traits: ['键圈玩家'],
            interests: ['机械键盘'],
            notableFacts: [],
            familiarity: 65,
            warmth: 0.5,
            lastSeenAt: now,
            interactionCount: 30,
            updatedAt: now,
          },
        ],
        groupCulture: ['群里经常半夜放毒聊美食'],
      },
      workingMessages: [
        { id: 'w1', userId: 'u1', userName: '阿哲', content: '大家好呀', timestamp: now - 120_000 },
        { id: 'w2', userId: 'u2', userName: '小舟', content: '刚到星港', timestamp: now - 60_000 },
      ],
      triggerMessage: {
        userId: 'u1',
        userName: '阿哲',
        content: '莉莉娅，咱们去星港吃拉面吗？',
        timestamp: now,
      },
      groupName: '极客茶水间',
      nowMs: now,
    })

    expect(assembled.prompt).toContain('星港位于近地轨道，莉莉娅常去那里。')
    expect(assembled.prompt).toContain('此时阿哲刚下飞船。')
    expect(assembled.prompt).toContain('## 清晰记忆')
    expect(assembled.prompt).toContain('阿哲买了新键盘')
    expect(assembled.prompt).toContain('## 模糊印象')
    expect(assembled.prompt).toContain('隐约记得有人推荐过一家很好吃的拉面店')
    expect(assembled.prompt).toContain('群友印象')
    expect(assembled.meta.loreCount).toBe(2)
    expect(assembled.meta.vividMemoryCount).toBe(1)
    expect(assembled.meta.hazyMemoryCount).toBe(1)
  })
})
