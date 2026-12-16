import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { describe, expect, it, vi } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import { parseModelActions, renderBubbleElements } from '../src/bot/actions.js'
import type { GroupChatHandler } from '../src/bot/chat-handler.js'
import {
  DEFAULT_PRESENCE_CONFIG,
  GroupPresenceManager,
  computeBoredomMultiplier,
  computeHourMultiplier,
  computeLurkScanProbability,
  computeWeekdayMultiplier,
  selectLurkShortContext,
} from '../src/bot/presence.js'
import * as LuckyGemini from '../src/index.js'

describe('Presence probability curves & short-context slicing', () => {
  it('varies lurking scan probability across time of day, day of week, and boredom duration', () => {
    // Normal circadian profile: 21:00 evening prime vs 03:30 deep sleep vs 12:30 lunch
    const deepNight = new Date(2026, 4, 13, 3, 30) // Wed 03:30
    const morningWork = new Date(2026, 4, 13, 10, 0) // Wed 10:00
    const lunch = new Date(2026, 4, 13, 12, 30) // Wed 12:30
    const eveningPrime = new Date(2026, 4, 13, 21, 0) // Wed 21:00

    expect(computeHourMultiplier(deepNight, 'normal')).toBeLessThan(0.1)
    expect(computeHourMultiplier(lunch, 'normal')).toBeGreaterThan(computeHourMultiplier(morningWork, 'normal'))
    expect(computeHourMultiplier(eveningPrime, 'normal')).toBeGreaterThan(1.4)

    // Night owl is much more awake at 01:00 than normal profile
    const oneAm = new Date(2026, 4, 13, 1, 0)
    expect(computeHourMultiplier(oneAm, 'night_owl')).toBeGreaterThan(
      computeHourMultiplier(oneAm, 'normal') * 2,
    )

    // Uniform profile has flat multipliers
    expect(computeHourMultiplier(deepNight, 'uniform')).toBe(1)
    expect(computeWeekdayMultiplier(deepNight, 'uniform')).toBe(1)

    // Weekday rhythm: Saturday > Friday evening > Monday
    const mondayNoon = new Date(2026, 4, 11, 12, 0) // Mon
    const fridayNight = new Date(2026, 4, 15, 20, 0) // Fri 20:00
    const saturdayNoon = new Date(2026, 4, 16, 12, 0) // Sat
    expect(computeWeekdayMultiplier(saturdayNoon, 'normal')).toBeGreaterThan(
      computeWeekdayMultiplier(mondayNoon, 'normal'),
    )
    expect(computeWeekdayMultiplier(fridayNight, 'normal')).toBeGreaterThan(
      computeWeekdayMultiplier(mondayNoon, 'normal'),
    )

    // Boredom multiplier grows monotonically with hours since last active and saturates cleanly
    const b0 = computeBoredomMultiplier(0, DEFAULT_PRESENCE_CONFIG)
    const b2 = computeBoredomMultiplier(2, DEFAULT_PRESENCE_CONFIG)
    const b8 = computeBoredomMultiplier(8, DEFAULT_PRESENCE_CONFIG)
    const b100 = computeBoredomMultiplier(100, DEFAULT_PRESENCE_CONFIG)
    expect(b0).toBe(1)
    expect(b2).toBeGreaterThan(b0)
    expect(b8).toBeGreaterThan(b2)
    expect(b100).toBeLessThanOrEqual(DEFAULT_PRESENCE_CONFIG.lurkBoredomMaxMultiplier)
    expect(b100).toBeGreaterThan(2.9)

    // Combined probability respects cap & reflects boredom growth
    const nowMs = eveningPrime.getTime()
    const fresh = computeLurkScanProbability(nowMs, nowMs, DEFAULT_PRESENCE_CONFIG)
    const bored = computeLurkScanProbability(nowMs - 10 * 3_600_000, nowMs, DEFAULT_PRESENCE_CONFIG)
    expect(bored.probability).toBeGreaterThan(fresh.probability)
    expect(bored.probability).toBeLessThanOrEqual(DEFAULT_PRESENCE_CONFIG.lurkMaxScanProbability)
  })

  it('selects only recent messages after lastScanAt within window & max count', () => {
    const now = 1_700_000_000_000
    const msgs = [
      { id: '1', userId: 'u1', userName: 'A', content: '太旧了(45分钟前)', timestamp: now - 45 * 60_000 },
      { id: '2', userId: 'u1', userName: 'A', content: '上次扫过(10分钟前)', timestamp: now - 10 * 60_000 },
      { id: '3', userId: 'u2', userName: 'B', content: '新消息1', timestamp: now - 4 * 60_000 },
      { id: '4', userId: 'u3', userName: 'C', content: '新消息2', timestamp: now - 2 * 60_000 },
      { id: '5', userId: 'u1', userName: 'A', content: '新消息3', timestamp: now - 1 * 60_000 },
    ]

    const slice = selectLurkShortContext(msgs, now - 8 * 60_000, now, {
      lurkShortContextWindowMinutes: 30,
      lurkShortContextMaxMessages: 2,
    })
    expect(slice.map((m) => m.id)).toEqual(['4', '5'])

    // If lastScanAt is 0, window still drops the 45-min-old message
    const windowOnly = selectLurkShortContext(msgs, 0, now, {
      lurkShortContextWindowMinutes: 30,
      lurkShortContextMaxMessages: 8,
    })
    expect(windowOnly.map((m) => m.id)).toEqual(['2', '3', '4', '5'])
  })
})

describe('Rich autonomous action parsing & bubble rendering', () => {
  it('parses multi-bubble replies, per-bubble quotes, targeted reactions, pokes, silent and leave flags', () => {
    const raw =
      '[[reply:m2]] 哈哈笑死我了 [[next]] [[at:小林]] 你也别跑 [[face:狗头]] [[sticker:震惊猫]] [[react:m1:笑哭]] [[poke:阿哲]] [[leave]]'
    const parsed = parseModelActions(raw)

    expect(parsed.shouldLeaveActive).toBe(true)
    expect(parsed.isSilent).toBe(false)
    expect(parsed.bubbles.length).toBe(2)
    expect(parsed.bubbles[0].replyToRef).toBe('m2')
    expect(parsed.bubbles[0].text).toBe('哈哈笑死我了')
    expect(parsed.bubbles[1].replyToRef).toBeUndefined()
    expect(parsed.bubbles[1].text).toBe('[[at:小林]] 你也别跑 [[face:狗头]]')
    expect(parsed.bubbles[1].stickers).toEqual(['震惊猫'])
    expect(parsed.targetedReactions).toEqual([{ targetRef: 'm1', emoji: '笑哭' }])
    expect(parsed.pokes).toEqual([{ target: '阿哲' }])

    const rendered = renderBubbleElements(parsed.bubbles[1].text, {
      supportsFace: true,
      quoteMessageId: 'real-msg-2',
      resolveAtTarget: (q) => (q === '小林' ? { userId: '10002', name: '小林' } : undefined),
    })
    expect(rendered[0].type).toBe('quote')
    expect(rendered[0].attrs.id).toBe('real-msg-2')
    expect(rendered.some((e) => e.type === 'at' && e.attrs.id === '10002')).toBe(true)
    expect(rendered.some((e) => e.type === 'face' && e.attrs.id === '277')).toBe(true)

    const silentParsed = parseModelActions('[[silent]]')
    expect(silentParsed.isSilent).toBe(true)
    expect(silentParsed.bubbles).toEqual([])
  })
})

describe('End-to-end Lurking <-> Active human-like group chat lifecycle', () => {
  it('supports lurking short-context scans, autonomous join/silent, cold-group revival, full-context active chat, multi-target actions, [[leave]], and idle timeout', async () => {
    const app = await createTestApp()
    const capturedPrompts: string[] = []
    let nextReply = '[[silent]]'

    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedPrompts.push(req.prompt)
        return {
          text: nextReply,
          model: 'gemini-4-neon-medium',
          durationMs: 10,
          raw: {},
        }
      },
      async *stream() {
        yield 'ok'
      },
      async listModels() {
        return [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }]
      },
    }

    let presenceRef: GroupPresenceManager | undefined
    let handlerRef: GroupChatHandler | undefined

    const config = LuckyGemini.Config({
      agy: { defaultModel: 'gemini-4-neon-medium', enableWebSearch: true },
      chat: {
        cooldownMs: 0,
        multiBubbleDelayMs: 0,
        allowModelReactions: true,
        respondToPoke: true,
      },
      presence: {
        enabled: true,
        lurkTickIntervalSec: 3600, // disable background firing during deterministic test; we call runLurkTick manually
        lurkBaseScanProbability: 1.0,
        lurkMaxScanProbability: 1.0,
        circadianProfile: 'uniform',
        lurkShortContextMaxMessages: 3,
        lurkShortContextWindowMinutes: 30,
        lurkColdGroupThresholdMinutes: 60,
        lurkMaxConsecutiveColdRevives: 1,
        activeIdleTimeoutMinutes: 10,
        activeDebounceMs: 0, // immediate in active mode for deterministic testing
        activeMaxSilentScans: 3,
      },
      memory: {
        enabled: true,
        extractionMode: 'heuristic',
        consolidateThreshold: 50,
      },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        rng: () => 0.01,
        onRuntimeReady: ({ presence, chatHandler }) => {
          presenceRef = presence
          handlerRef = chatHandler
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 60))

    expect(presenceRef).toBeDefined()
    expect(handlerRef).toBeDefined()

    const setMsgEmojiLike = vi.fn(async () => ({}))
    const groupPoke = vi.fn(async () => ({}))
    const bot = app.bot({
      platform: 'luckylillia',
      selfId: '99999',
      features: ['message.face'],
      internal: { setMsgEmojiLike, groupPoke },
    })

    const groupId = '66666'
    const scopeId = `group:${groupId}`

    // 1. In lurking mode, ordinary group messages do NOT trigger immediate replies
    const r1 = await bot.receive('大家今天午饭吃啥', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
      event: { message: { id: 'msg-1', content: '大家今天午饭吃啥' } },
    })
    const r2 = await bot.receive('我点了麻辣烫', {
      guildId: groupId,
      userId: '10002',
      name: '小林',
      event: { message: { id: 'msg-2', content: '我点了麻辣烫' } },
    })
    expect(r1).toEqual([])
    expect(r2).toEqual([])
    expect(capturedPrompts.length).toBe(0)
    expect(presenceRef!.get(scopeId)?.mode).toBe('lurking')

    // 2. Lurking tick fires -> AI sees short context & outputs [[silent]] -> stays lurking
    nextReply = '[[silent]]'
    const tick1 = await handlerRef!.runLurkTick(Date.now() + 1000)
    expect(tick1.length).toBe(1)
    expect(tick1[0].outcome.hasExecuted).toBe(true)
    expect(tick1[0].outcome.hasSpoken).toBe(false)
    expect(tick1[0].outcome.mode).toBe('lurking')
    expect(capturedPrompts[0]).toContain('潜水窥屏')
    expect(capturedPrompts[0]).toContain('大家今天午饭吃啥')
    expect(capturedPrompts[0]).toContain('我点了麻辣烫')

    // 3. Another lurking tick immediately with NO new messages & NOT cold -> skips LLM call!
    const tickNoNew = await handlerRef!.runLurkTick(Date.now() + 2000)
    expect(tickNoNew[0].outcome.hasExecuted).toBe(false)
    expect(capturedPrompts.length).toBe(1)

    // 4. New message arrives -> lurking tick fires -> ONLY new message is in short context!
    // AI decides to speak -> sends reply & enters ACTIVE mode!
    await bot.receive('听说今晚有流星雨，有人去山顶看吗', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
      event: { timestamp: Date.now() + 3000, message: { id: 'msg-3', content: '听说今晚有流星雨，有人去山顶看吗' } },
    })
    nextReply = '[[reply:m1]] 真的假的？我也想去看流星雨！'
    const sentBeforeJoin = bot.sent.length
    const tickJoin = await handlerRef!.runLurkTick(Date.now() + 5000)
    expect(tickJoin[0].outcome.hasSpoken).toBe(true)
    expect(tickJoin[0].outcome.hasEnteredActive).toBe(true)
    expect(presenceRef!.get(scopeId)?.mode).toBe('active')

    // Short context contained msg-3, NOT the previously scanned msg-1
    const lurkJoinPrompt = capturedPrompts[capturedPrompts.length - 1]
    expect(lurkJoinPrompt).toContain('听说今晚有流星雨')
    expect(lurkJoinPrompt).not.toContain('大家今天午饭吃啥')
    expect(bot.sent.slice(sentBeforeJoin)[0].content).toContain('<quote id="msg-3"/>')

    // 5. Now in ACTIVE mode: ordinary group message (NO @mention!) triggers FULL-CONTEXT scan!
    // AI exercises autonomous multi-bubble, targeted quote, @mention, targeted reaction, and targeted poke!
    nextReply =
      '[[reply:m1]] 午饭吃麻辣烫不错呀 [[next]] [[at:阿哲]] 今晚几点的流星雨来着？ [[react:m4:狗头]] [[poke:小林]]'
    const sentBeforeActive = bot.sent.length
    await bot.receive('几点出发呀，带件外套吧', {
      guildId: groupId,
      userId: '10002',
      name: '小林',
      event: { message: { id: 'msg-4', content: '几点出发呀，带件外套吧' } },
    })

    const activePrompt = capturedPrompts[capturedPrompts.length - 1]
    expect(activePrompt).toContain('活跃水群')
    // Full context includes earlier messages from before lurking join!
    expect(activePrompt).toContain('大家今天午饭吃啥')
    expect(activePrompt).toContain('听说今晚有流星雨')
    expect(activePrompt).toContain('几点出发呀，带件外套吧')

    const activeSent = bot.sent.slice(sentBeforeActive)
    expect(activeSent.length).toBe(2)
    expect(activeSent[0].content).toContain('<quote id="msg-1"/>')
    expect(activeSent[1].content).toContain('<at id="10001"')
    expect(setMsgEmojiLike).toHaveBeenCalledWith(expect.objectContaining({ emoji_id: '277' }))
    expect(groupPoke).toHaveBeenCalledWith({ group_id: groupId, user_id: '10002' })
    expect(presenceRef!.get(scopeId)?.mode).toBe('active')

    // 6. AI chooses to exit active mode with farewell + [[leave]]
    nextReply = '行那我先去准备相机啦，回头见~ [[leave]]'
    const leaveReplies = await bot.receive('大概十点半出发', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
      event: { message: { id: 'msg-5', content: '大概十点半出发' } },
    })
    expect(leaveReplies.some((m) => m.includes('准备相机'))).toBe(true)
    expect(leaveReplies.some((m) => m.includes('[[leave]]'))).toBe(false)
    expect(presenceRef!.get(scopeId)?.mode).toBe('lurking')

    // 7. Back in lurking: ordinary message does NOT trigger reply
    const promptsAfterLeave = capturedPrompts.length
    const ignoredAfterLeave = await bot.receive('好的我先收拾一下', {
      guildId: groupId,
      userId: '10002',
      name: '小林',
      event: { message: { id: 'msg-6', content: '好的我先收拾一下' } },
    })
    expect(ignoredAfterLeave).toEqual([])
    expect(capturedPrompts.length).toBe(promptsAfterLeave)

    // 8. Cold group revival: advance time by 2 hours with no new messages after lastScanAt -> AI starts topic -> enters active
    presenceRef!.markScanned(scopeId, Date.now() + 10_000)
    nextReply = '好安静啊，大家今晚到底看到流星雨没？'
    const twoHoursLater = Date.now() + 2 * 3_600_000
    const coldTick = await handlerRef!.runLurkTick(twoHoursLater)
    expect(coldTick[0].outcome.hasExecuted).toBe(true)
    expect(coldTick[0].outcome.hasSpoken).toBe(true)
    expect(coldTick[0].outcome.reason).toBe('lurk_cold_revive')
    expect(presenceRef!.get(scopeId)?.mode).toBe('active')
    expect(capturedPrompts[capturedPrompts.length - 1]).toContain('冷清')

    // 9. Active idle timeout: advance time by 15 minutes with no messages -> automatically returns to lurking!
    const expired = handlerRef!.checkActiveIdleTimeouts(Date.now() + 15 * 60_000)
    expect(expired).toContain(scopeId)
    expect(presenceRef!.get(scopeId)?.mode).toBe('lurking')

    // 10. Direct @mention while lurking immediately wakes into active mode
    nextReply = '在的在的，刚从水底冒出来！'
    const atReplies = await bot.receive('<at id="99999"/> 还在吗', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
      event: { message: { id: 'msg-7', content: '<at id="99999"/> 还在吗' } },
    })
    expect(atReplies.some((m) => m.includes('冒出来'))).toBe(true)
    expect(presenceRef!.get(scopeId)?.mode).toBe('active')

    // 11. `/lg mode` & `/lg status` report live dual-state status
    app.commands.owners.push('10001')
    const modeStatus = await bot.receive('/lg mode', { guildId: groupId, userId: '10001', name: '阿哲' })
    expect(modeStatus.join('\n')).toContain('活跃水群')
    const lurkCmd = await bot.receive('/lg mode lurk', { guildId: groupId, userId: '10001', name: '阿哲' })
    expect(lurkCmd.join('\n')).toContain('潜水')
    expect(presenceRef!.get(scopeId)?.mode).toBe('lurking')

    await app.dispose()
  })
})
