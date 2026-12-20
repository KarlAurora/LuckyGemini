import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { h } from '@luckylillia/plugin-sdk'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgyExecutor, AgyRunRequest } from '../src/agy/types.js'
import { extractRichMessageContent } from '../src/bot/forward.js'
import { clearIdentityCache, formatMessageForLoreScan } from '../src/bot/identity.js'
import * as LuckyGemini from '../src/index.js'
import type { LorebookEngine } from '../src/lorebook/engine.js'
import { parseLorebookJson } from '../src/lorebook/loader.js'
import { GroupMemoryManager } from '../src/memory/manager.js'

const tempDirs: string[] = []

beforeEach(() => {
  clearIdentityCache()
})

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Triple identity (QQ号 - 用户昵称 - 群昵称) in forwards, messages, memory & lorebook', () => {
  it('preserves triple identity on merged forward messages and leaves unavailable fields blank', async () => {
    const mockBot: any = {
      platform: 'luckylillia',
      selfId: '999',
      internal: {
        getForwardMsg: vi.fn(async ({ id }: { id: string }) => {
          if (id === 'fwd-triple') {
            return {
              messages: [
                {
                  sender: { user_id: 1008611, nickname: '星辰', card: '摸鱼大王' },
                  time: 1700000000,
                  message: '完整三重身份消息',
                },
                {
                  sender: { nickname: '无号路人' },
                  time: 1700000060,
                  message: '只有昵称没有QQ号和群名片',
                },
                {
                  sender: {},
                  time: 1700000120,
                  message: '完全匿名转发',
                },
              ],
            }
          }
          return { messages: [] }
        }),
      },
    }

    const rich = await extractRichMessageContent({
      elements: h.parse('看下这个转发 <forward id="fwd-triple"/>'),
      bot: mockBot,
      readForwardMessages: true,
    })

    expect(rich.forwardMessageCount).toBe(3)
    expect(rich.forwardMessages[0].identity).toEqual({
      userId: '1008611',
      userNick: '星辰',
      groupNick: '摸鱼大王',
    })
    // Unavailable fields must be left empty ""
    expect(rich.forwardMessages[1].identity).toEqual({
      userId: '',
      userNick: '无号路人',
      groupNick: '',
    })
    expect(rich.forwardMessages[2].identity).toEqual({
      userId: '',
      userNick: '',
      groupNick: '',
    })

    expect(rich.forwardTranscript).toContain('[QQ:1008611 | 用户昵称:星辰 | 群昵称:摸鱼大王]')
    expect(rich.forwardTranscript).toContain('[QQ: | 用户昵称:无号路人 | 群昵称:]')
    expect(rich.forwardTranscript).toContain('[QQ: | 用户昵称: | 群昵称:]')

    // Also test pre-expanded Satori <message forward> with partial author attributes
    const satoriRich = await extractRichMessageContent({
      elements: h.parse(
        '<message forward><message><author id="20002" name="月见" nick="月见团子"/>Satori转发</message><message><author name="仅昵称"/>缺省字段</message></message>',
      ),
      bot: mockBot,
      readForwardMessages: true,
    })
    expect(satoriRich.forwardMessages[0].identity).toEqual({
      userId: '20002',
      userNick: '月见',
      groupNick: '月见团子',
    })
    expect(satoriRich.forwardMessages[1].identity).toEqual({
      userId: '',
      userNick: '仅昵称',
      groupNick: '',
    })
  })

  it('keys memories and member profiles strictly by QQ号 and preserves memory continuity after renaming', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-triple-mem-'))
    tempDirs.push(dir)

    const t0 = 1_700_000_000_000
    let llmPromptCaptured = ''
    const mockExecutor: AgyExecutor = {
      async run(req) {
        llmPromptCaptured = req.prompt
        // Intentionally return a nickname in participantIds and prefixed/nickname userId in profileUpdates
        // plus a hallucinated non-QQ nickname profile to verify strict QQ号 normalization & protection!
        return {
          text: '',
          model: 'mock-model',
          durationMs: 10,
          raw: {},
          structuredOutput: {
            memories: [
              {
                type: 'preference',
                summary: 'QQ:10001（用户昵称:星辰/群昵称:摸鱼大王）超级喜欢喝手冲瑰夏咖啡',
                gist: '好像记得QQ:10001喜欢喝手冲咖啡',
                participantIds: ['摸鱼大王'], // nickname instead of QQ -> must normalize to 10001
                entities: ['手冲瑰夏咖啡'],
                importance: 8,
                emotionalValence: 0.6,
                emotionalArousal: 0.5,
              },
            ],
            profileUpdates: [
              {
                userId: 'QQ:10001', // prefixed -> must normalize to 10001
                addTraits: ['咖啡控'],
                addInterests: ['手冲咖啡'],
                addFacts: ['喜欢喝瑰夏'],
                warmthDelta: 0.2,
              },
              {
                userId: '星辰', // nickname -> must resolve and merge into 10001, NOT create a second profile
                addTraits: ['熬夜选手'],
              },
              {
                userId: '完全不存在的假昵称', // unresolvable nickname -> must be rejected
                addTraits: ['幽灵'],
              },
            ],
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
      config: { extractionMode: 'llm', consolidateThreshold: 100 },
    })

    // Day 1: User 10001 speaks with userNick="星辰", groupNick="摸鱼大王"
    await manager.observeMessage(
      'group:888',
      {
        userId: '10001',
        userName: '摸鱼大王',
        userNick: '星辰',
        groupNick: '摸鱼大王',
        content: '我超喜欢喝手冲瑰夏咖啡，每天熬夜都要来一杯',
        timestamp: t0,
      },
      { autoConsolidate: false, nowMs: t0 },
    )

    const res = await manager.consolidate('group:888', { nowMs: t0 + 1000 })
    expect(res.added).toBe(1)
    expect(res.profilesUpdated).toBe(1)

    // Extraction prompt must include triple identity and QQ-keyed rules
    expect(llmPromptCaptured).toContain('[QQ:10001 | 用户昵称:星辰 | 群昵称:摸鱼大王]')
    expect(llmPromptCaptured).toContain('QQ号')

    const stateAfterDay1 = await manager.getState('group:888')
    // Only ONE profile exists, strictly keyed by QQ号 '10001'
    expect(Object.keys(stateAfterDay1.profiles)).toEqual(['10001'])
    expect(stateAfterDay1.profiles['10001'].userId).toBe('10001')
    expect(stateAfterDay1.profiles['10001'].userNick).toBe('星辰')
    expect(stateAfterDay1.profiles['10001'].groupNick).toBe('摸鱼大王')
    expect(stateAfterDay1.profiles['10001'].traits).toContain('咖啡控')
    expect(stateAfterDay1.profiles['10001'].traits).toContain('熬夜选手')
    expect(stateAfterDay1.memories[0].participants).toEqual(['10001'])

    // Day 2: User 10001 renames BOTH QQ nickname and group card!
    await manager.observeMessage(
      'group:888',
      {
        userId: '10001',
        userName: '夜行猫',
        userNick: '银河',
        groupNick: '夜行猫',
        content: '今天好困啊，想找点提神的喝',
        timestamp: t0 + 24 * 3_600_000,
      },
      { autoConsolidate: false, nowMs: t0 + 24 * 3_600_000 },
    )

    const stateAfterRename = await manager.getState('group:888')
    // Still ONE profile keyed by QQ号 '10001', with old names archived into aliases and traits preserved
    expect(Object.keys(stateAfterRename.profiles)).toEqual(['10001'])
    const prof = stateAfterRename.profiles['10001']
    expect(prof.userNick).toBe('银河')
    expect(prof.groupNick).toBe('夜行猫')
    expect(prof.aliases).toContain('星辰')
    expect(prof.aliases).toContain('摸鱼大王')
    expect(prof.traits).toContain('咖啡控')
    expect(prof.interests).toContain('手冲咖啡')

    // Recalling by active QQ号 '10001' OR querying by the NEW nickname '夜行猫' still retrieves the old memory!
    const recalledByQq = await manager.recallForContext({
      groupId: 'group:888',
      queryText: '提神喝什么',
      activeUserIds: ['10001'],
      nowMs: t0 + 24 * 3_600_000 + 1000,
      reinforce: false,
    })
    expect(recalledByQq.profiles.length).toBe(1)
    expect(recalledByQq.profiles[0].userId).toBe('10001')
    expect(recalledByQq.vivid.some((v) => v.memory.summary.includes('手冲瑰夏咖啡'))).toBe(true)

    const recalledByNewNick = await manager.recallForContext({
      groupId: 'group:888',
      queryText: '夜行猫 平时喝什么',
      activeUserIds: [],
      nowMs: t0 + 24 * 3_600_000 + 2000,
      reinforce: false,
    })
    expect(recalledByNewNick.vivid.some((v) => v.memory.summary.includes('手冲瑰夏咖啡'))).toBe(true)

    // Heuristic mode also identifies subjects by QQ号 while keeping nicknames in the text body
    await manager.observeMessage(
      'group:888',
      {
        userId: '20002',
        userName: '猫粮采购员',
        userNick: '林深',
        groupNick: '猫粮采购员',
        content: '我超喜欢玩空洞骑士',
        timestamp: t0 + 25 * 3_600_000,
      },
      { autoConsolidate: false, nowMs: t0 + 25 * 3_600_000 },
    )
    await manager.consolidate('group:888', { forceMode: 'heuristic', nowMs: t0 + 25 * 3_600_000 + 500 })
    const stateHeuristic = await manager.getState('group:888')
    const hkMem = stateHeuristic.memories.find((m) => m.summary.includes('空洞骑士'))
    expect(hkMem).toBeDefined()
    expect(hkMem!.participants).toEqual(['20002'])
    expect(hkMem!.summary).toContain('QQ:20002')
    expect(hkMem!.summary).toContain('林深')
    expect(hkMem!.summary).toContain('猫粮采购员')
  })

  it('triggers lorebook entries via QQ号, 用户昵称, 群昵称, and merged forward identities end-to-end', async () => {
    const app = await createTestApp()
    const capturedRequests: AgyRunRequest[] = []
    let lorebookRef: LorebookEngine | undefined
    let memoryRef: GroupMemoryManager | undefined
    let initialAssetsReady: Promise<void> | undefined
    let resolveReady: (() => void) | undefined
    const runtimeReady = new Promise<void>((resolve) => {
      resolveReady = resolve
    })

    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedRequests.push(req)
        return {
          text: '收到啦！',
          model: 'gemini-4-neon-medium',
          durationMs: 10,
          raw: {},
        }
      },
      async *stream() {},
      async listModels() {
        return [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon' }]
      },
    }

    const config = LuckyGemini.Config({
      agy: { defaultModel: 'gemini-4-neon-medium' },
      chat: {
        passiveReplyProbability: 0,
        cooldownMs: 0,
        readForwardMessages: true,
      },
      presence: { enabled: false },
      lorebook: { enabled: true, matchWholeWords: true },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        onRuntimeReady: ({ lorebook, memory, initialAssetsReady: readyPromise }) => {
          lorebookRef = lorebook
          memoryRef = memory
          initialAssetsReady = readyPromise
          resolveReady?.()
        },
      }),
    )
    await runtimeReady
    await initialAssetsReady

    expect(lorebookRef).toBeDefined()
    lorebookRef!.registerBook(
      parseLorebookJson(
        {
          name: 'Identity Lorebook',
          entries: [
            { uid: 'by_qq', comment: 'QQ号触发设定', key: ['8848001'], content: 'LORE_HIT_BY_QQ_8848001' },
            { uid: 'by_usernick', comment: '用户昵称触发设定', key: ['白露未晞'], content: 'LORE_HIT_BY_USER_NICK' },
            { uid: 'by_groupnick', comment: '群昵称触发设定', key: ['机甲修理工'], content: 'LORE_HIT_BY_GROUP_NICK' },
            { uid: 'by_fwd_qq', comment: '转发QQ号触发设定', key: ['9955002'], content: 'LORE_HIT_BY_FORWARD_QQ' },
            { uid: 'by_fwd_card', comment: '转发群名片触发设定', key: ['星舰船长'], content: 'LORE_HIT_BY_FORWARD_CARD' },
          ],
        },
        'identity-lore',
      ),
    )

    const getForwardMsg = vi.fn(async () => ({
      messages: [
        {
          sender: { user_id: '9955002', nickname: '遥远航行者', card: '星舰船长' },
          message: '跃迁引擎启动完毕',
        },
      ],
    }))

    const bot = app.bot({
      platform: 'luckylillia',
      selfId: '99999',
      internal: { getForwardMsg },
    })

    // 1. Trigger with QQ号 + 用户昵称 + 群昵称 (note: message content itself has NONE of those keywords!)
    await bot.receive('<at id="99999"/> 今天天气真好', {
      guildId: '55555',
      userId: '8848001',
      name: '白露未晞',
      event: {
        user: { id: '8848001', name: '白露未晞' },
        member: { nick: '机甲修理工', user: { id: '8848001', name: '白露未晞' } },
      },
    })

    expect(capturedRequests.length).toBe(1)
    const prompt1 = capturedRequests[0].prompt
    // All three identity types triggered their respective Lorebook entries!
    expect(prompt1).toContain('LORE_HIT_BY_QQ_8848001')
    expect(prompt1).toContain('LORE_HIT_BY_USER_NICK')
    expect(prompt1).toContain('LORE_HIT_BY_GROUP_NICK')
    // Triple identity is preserved in the prompt and in working memory!
    expect(prompt1).toContain('[QQ:8848001 | 用户昵称:白露未晞 | 群昵称:机甲修理工]')

    const working = await memoryRef!.getRecentWorkingMessages('group:55555')
    const userMsg = working.find((m) => !m.isBot && m.userId === '8848001')
    expect(userMsg?.userNick).toBe('白露未晞')
    expect(userMsg?.groupNick).toBe('机甲修理工')

    // 2. Trigger via merged forward sender's QQ号 & group card
    await bot.receive('<at id="99999"/> 看看这个 <forward id="fwd-ship"/>', {
      guildId: '55555',
      userId: '7777003',
      name: '普通群友',
      event: {
        user: { id: '7777003', name: '普通群友' },
        member: { nick: '', user: { id: '7777003', name: '普通群友' } },
      },
    })

    expect(capturedRequests.length).toBe(2)
    const prompt2 = capturedRequests[1].prompt
    expect(prompt2).toContain('LORE_HIT_BY_FORWARD_QQ')
    expect(prompt2).toContain('LORE_HIT_BY_FORWARD_CARD')
    expect(prompt2).toContain('[QQ:9955002 | 用户昵称:遥远航行者 | 群昵称:星舰船长]')

    // 3. Verify scan helper format handles matchWholeWords cleanly for numeric QQ
    const scanLine = formatMessageForLoreScan({
      userId: '8848001',
      userName: '机甲修理工',
      userNick: '白露未晞',
      groupNick: '机甲修理工',
      content: '普通发言',
    })
    expect(scanLine).toContain('8848001')
    expect(scanLine).toContain('白露未晞')
    expect(scanLine).toContain('机甲修理工')

    // 4. Verify presence active/lurking mode also triggers lorebook via QQ号 / 用户昵称 / 群昵称
    await app.dispose()

    const app2 = await createTestApp()
    const capturedPresence: AgyRunRequest[] = []
    let lorebook2: LorebookEngine | undefined
    let initialAssetsReady2: Promise<void> | undefined
    let resolveReady2: (() => void) | undefined
    const runtimeReady2 = new Promise<void>((resolve) => {
      resolveReady2 = resolve
    })
    const mockExecutor2: AgyExecutor = {
      async run(req) {
        capturedPresence.push(req)
        return { text: '在群里看到你啦！', model: 'gemini-4-neon-medium', durationMs: 5, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }
    const cfg2 = LuckyGemini.Config({
      agy: { defaultModel: 'gemini-4-neon-medium' },
      chat: { cooldownMs: 0, multiBubbleDelayMs: 0 },
      presence: { enabled: true, activeDebounceMs: 0, lurkTickIntervalSec: 3600 },
      lorebook: { enabled: true, matchWholeWords: true },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)
    app2.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, cfg2, {
        executor: mockExecutor2,
        onRuntimeReady: ({ lorebook, initialAssetsReady: readyPromise }) => {
          lorebook2 = lorebook
          initialAssetsReady2 = readyPromise
          resolveReady2?.()
        },
      }),
    )
    await runtimeReady2
    await initialAssetsReady2
    lorebook2!.registerBook(
      parseLorebookJson(
        {
          name: 'Presence Identity Lorebook',
          entries: [
            { uid: 'p_qq', comment: 'QQ', key: ['3141592'], content: 'PRESENCE_HIT_QQ' },
            { uid: 'p_un', comment: 'UserNick', key: ['圆周率'], content: 'PRESENCE_HIT_USER_NICK' },
            { uid: 'p_gn', comment: 'GroupNick', key: ['数学课代表'], content: 'PRESENCE_HIT_GROUP_NICK' },
          ],
        },
        'presence-lore',
      ),
    )
    const bot2 = app2.bot({ platform: 'luckylillia', selfId: '99999' })
    await bot2.receive('<at id="99999"/> 晚上好', {
      guildId: '66600',
      userId: '3141592',
      name: '圆周率',
      event: {
        user: { id: '3141592', name: '圆周率' },
        member: { nick: '数学课代表', user: { id: '3141592', name: '圆周率' } },
      },
    })
    expect(capturedPresence.length).toBe(1)
    expect(capturedPresence[0].prompt).toContain('PRESENCE_HIT_QQ')
    expect(capturedPresence[0].prompt).toContain('PRESENCE_HIT_USER_NICK')
    expect(capturedPresence[0].prompt).toContain('PRESENCE_HIT_GROUP_NICK')
    expect(capturedPresence[0].prompt).toContain('[QQ:3141592 | 用户昵称:圆周率 | 群昵称:数学课代表]')

    await app2.dispose()
  })
})
