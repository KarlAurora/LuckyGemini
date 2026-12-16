import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import { parseModelActions } from '../src/bot/actions.js'
import {
  AffectManager,
  applyHomeostaticDrift,
  buildAffectStyleGuidance,
  computeAffectFrequencyMultiplier,
} from '../src/bot/affect.js'
import type { GroupChatHandler } from '../src/bot/chat-handler.js'
import { DEFAULT_PRESENCE_CONFIG, computeLurkScanProbability } from '../src/bot/presence.js'
import * as LuckyGemini from '../src/index.js'
import { GroupMemoryManager } from '../src/memory/manager.js'

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Mood & Interest engine: atmosphere sensing, spillover, frequency & style modulation', () => {
  it('updates per-group and global mood/interest from conversation atmosphere, persists cleanly, and drifts over time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-affect-'))
    cleanupDirs.push(dir)

    const now = 1_700_000_000_000
    const affect = new AffectManager({ dataDir: dir, flushDebounceMs: 0 })
    const initial = await affect.getEffectiveView('group:A', now)
    expect(initial.effectiveMood).toBe(55)
    expect(initial.effectiveInterest).toBe(50)

    // Lively, cheerful messages in Group A lift both Group A and Global mood/interest
    for (const msg of [
      '哈哈哈哈笑死我了，今晚一起去吃火锅吗？',
      '太棒了好耶！大家怎么看，超级开心🎉',
      '厉害厉害，莉莉娅也一起来玩呀！',
    ]) {
      await affect.observeGroupMessage({
        scopeId: 'group:A',
        groupName: '快乐群',
        content: msg,
        mentionsPersona: msg.includes('莉莉娅'),
        nowMs: now + 1000,
      })
    }

    const viewA = await affect.getEffectiveView('group:A', now + 2000)
    expect(viewA.groupMood).toBeGreaterThan(58)
    expect(viewA.groupInterest).toBeGreaterThan(56)
    expect(viewA.globalMood).toBeGreaterThan(55)
    expect(viewA.frequencyMultiplier).toBeGreaterThan(1.05)

    // Gloomy/tense messages in Group B dampen Group B's mood without erasing Group A's positive vibe
    for (const msg of [
      '烦死了加班加到崩溃😭',
      '气死我了真无语，好惨心累💀',
      '太糟糕了吵架真难受😡',
    ]) {
      await affect.observeGroupMessage({
        scopeId: 'group:B',
        groupName: '吐槽群',
        content: msg,
        nowMs: now + 3000,
      })
    }

    const viewB = await affect.getEffectiveView('group:B', now + 4000)
    expect(viewB.groupMood).toBeLessThan(viewA.groupMood)
    expect(viewB.frequencyMultiplier).toBeLessThan(viewA.frequencyMultiplier)

    // Persistence check: fresh manager reloads persisted state from disk (global mood reflects Group B's negative spillover too!)
    await affect.flush()
    const reloaded = new AffectManager({ dataDir: dir, flushDebounceMs: 0 })
    const reloadedA = await reloaded.getEffectiveView('group:A', now + 4000)
    expect(reloadedA.groupMood).toBeCloseTo(viewA.groupMood, 1)
    expect(reloadedA.globalMood).toBeCloseTo(viewB.globalMood, 1)
    expect(reloadedA.globalMood).toBeLessThan(viewA.globalMood)

    // Time drift check: extreme mood decays gently back toward baseline over 24 hours
    const drifted = applyHomeostaticDrift(95, 55, 12, 12)
    expect(drifted).toBeCloseTo(75, 1)

    // Frequency multiplier & style guidance differentiate high vs low affect
    const highMult = computeAffectFrequencyMultiplier(85, 88, 1.0)
    const lowMult = computeAffectFrequencyMultiplier(20, 18, 1.0)
    expect(highMult).toBeGreaterThan(1.4)
    expect(lowMult).toBeLessThan(0.65)

    const highProb = computeLurkScanProbability(now, now, DEFAULT_PRESENCE_CONFIG, highMult)
    const lowProb = computeLurkScanProbability(now, now, DEFAULT_PRESENCE_CONFIG, lowMult)
    expect(highProb.probability).toBeGreaterThan(lowProb.probability * 2)

    expect(buildAffectStyleGuidance({ effectiveMood: 82, effectiveInterest: 80, atmosphere: '热闹欢快' })).toContain('明快活泼')
    expect(buildAffectStyleGuidance({ effectiveMood: 25, effectiveInterest: 22, atmosphere: '低气压' })).toContain('简短克制')
  })

  it('evolves mood and interest outside of chat via periodic memory reminiscence (heuristic & LLM)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-reflect-'))
    cleanupDirs.push(dir)

    const now = 1_700_000_000_000
    const memory = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      config: { extractionMode: 'heuristic' },
    })

    // Seed a vividly joyful inside-joke memory in group:happy
    const happyMem = await memory.addManualMemory({
      groupId: 'group:happy',
      summary: '大家通宵看流星雨还一起讲了超好笑的冷笑话',
      type: 'inside_joke',
      importance: 9,
      nowMs: now - 2 * 3_600_000,
    })
    happyMem.emotionalValence = 0.85
    happyMem.emotionalArousal = 0.8
    await memory.flushAll()

    // 1. Heuristic out-of-chat memory reflection boosts group & global mood + interest
    const affect = new AffectManager({
      dataDir: dir,
      flushDebounceMs: 0,
      config: { reflectionMode: 'heuristic' },
    })
    const before = await affect.getEffectiveView('group:happy', now)
    const res = await affect.runMemoryReflectionCycle({
      memory,
      scopeId: 'group:happy',
      nowMs: now + 3_600_000, // 1 hour later, out of chat!
      rng: () => 0.1,
    })

    expect(res.hasReflected).toBe(true)
    expect(res.modeUsed).toBe('heuristic')
    expect(res.memoryIds).toContain(happyMem.id)
    expect(res.groupMoodDelta).toBeGreaterThan(0)
    expect(res.groupInterestDelta).toBeGreaterThan(0)
    expect(res.globalMoodDelta).toBeGreaterThan(0)
    expect(res.thought).toContain('流星雨')

    const after = await affect.getEffectiveView('group:happy', now + 3_600_000)
    expect(after.groupMood).toBeGreaterThan(before.groupMood)
    expect(after.groupInterest).toBeGreaterThan(before.groupInterest)
    expect(after.recentReflections.length).toBeGreaterThan(0)

    // 2. LLM reflection mode parses structured inner monologue & deltas
    const mockExecutor: AgyExecutor = {
      async run() {
        return {
          text: '{"thought":"想起上次通宵看流星雨，忍不住嘴角上扬，想看看群里大家在干嘛","groupMoodDelta":7,"groupInterestDelta":9,"globalMoodDelta":3,"globalInterestDelta":4}',
          model: 'gemini-4-neon-medium',
          durationMs: 12,
          raw: {},
        }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }
    const llmAffect = new AffectManager({
      dataDir: dir,
      flushDebounceMs: 0,
      executor: mockExecutor,
      config: { reflectionMode: 'llm' },
    })
    const llmRes = await llmAffect.runMemoryReflectionCycle({
      memory,
      scopeId: 'group:happy',
      nowMs: now + 2 * 3_600_000,
      rng: () => 0.1,
    })
    expect(llmRes.hasReflected).toBe(true)
    expect(llmRes.modeUsed).toBe('llm')
    expect(llmRes.groupMoodDelta).toBe(7)
    expect(llmRes.groupInterestDelta).toBe(9)
    expect(llmRes.globalMoodDelta).toBe(3)
    expect(llmRes.thought).toContain('嘴角上扬')
  })

  it('parses and strips invisible [[affect:...]] feedback tags cleanly', () => {
    const parsed = parseModelActions(
      '哈哈这也太离谱了吧！ [[affect:mood=+8,interest=+12,global_mood=+3,vibe=沙雕热闹,thought=群里讲的段子太好笑了]]',
    )
    expect(parsed.cleanText).toBe('哈哈这也太离谱了吧！')
    expect(parsed.affect).toEqual({
      moodDelta: 8,
      interestDelta: 12,
      globalMoodDelta: 3,
      vibe: '沙雕热闹',
      thought: '群里讲的段子太好笑了',
    })
  })
})

describe('End-to-end Mood, Interest & Memory Reflection inside LuckyGemini plugin', () => {
  it('injects dynamic mood/interest/reflections into prompts, applies [[affect:...]], gates cold revive when down, and serves /lg mood commands', async () => {
    const app = await createTestApp()
    const capturedPrompts: string[] = []
    let nextReply = '今天聊得太开心啦！ [[affect:mood=+10,interest=+14,global_mood=+4,vibe=超级热闹]]'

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

    let affectRef: AffectManager | undefined
    let handlerRef: GroupChatHandler | undefined

    const config = LuckyGemini.Config({
      agy: { defaultModel: 'gemini-4-neon-medium' },
      chat: { cooldownMs: 0, multiBubbleDelayMs: 0 },
      presence: {
        enabled: true,
        lurkTickIntervalSec: 3600,
        lurkBaseScanProbability: 1.0,
        lurkMaxScanProbability: 1.0,
        circadianProfile: 'uniform',
        lurkColdGroupThresholdMinutes: 60,
        activeDebounceMs: 0,
      },
      affect: {
        enabled: true,
        reflectionMode: 'heuristic',
        reflectionIntervalMinutes: 1440,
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
        onRuntimeReady: ({ affect, chatHandler }) => {
          affectRef = affect
          handlerRef = chatHandler
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 60))

    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })
    app.commands.owners.push('10001')
    const groupId = '55555'
    const scopeId = `group:${groupId}`

    // 1. Seed a memory via `/lg memory remember` and trigger `/lg mood reflect` (out-of-chat reflection!)
    await bot.receive('/lg memory remember 大家在群里约定周末一起去海边烧烤', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    const reflectOut = await bot.receive('/lg mood reflect', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    expect(reflectOut.join('\n')).toContain('离线记忆回顾完成')
    expect(reflectOut.join('\n')).toContain('海边烧烤')

    // 2. Wake bot with @mention -> verify prompt contains dynamic affect section + recent memory reflection!
    const replies = await bot.receive('<at id="99999"/> 晚上好呀，聊点啥！', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    // Invisible [[affect:...]] tag must NEVER leak to QQ chat!
    expect(replies[0]).toContain('今天聊得太开心啦！')
    expect(replies[0]).not.toContain('[[affect')

    const prompt = capturedPrompts[capturedPrompts.length - 1]
    expect(prompt).toContain('当前心境与发言兴致')
    expect(prompt).toContain('海边烧烤')
    expect(prompt).toContain('[[affect:')

    // Model's [[affect:...]] feedback boosted group mood, interest, global mood & vibe!
    const afterFeedback = await affectRef!.getEffectiveView(scopeId)
    expect(afterFeedback.groupMood).toBeGreaterThan(64)
    expect(afterFeedback.groupInterest).toBeGreaterThan(64)
    expect(afterFeedback.globalMood).toBeGreaterThan(58)
    expect(afterFeedback.atmosphere).toBe('超级热闹')

    // 3. `/lg mood` & `/lg status` display live mood/interest & frequency multiplier
    const moodOut = await bot.receive('/lg mood', { guildId: groupId, userId: '10001', name: '阿哲' })
    expect(moodOut.join('\n')).toContain('超级热闹')
    expect(moodOut.join('\n')).toContain('频率调制倍率')

    const statusOut = await bot.receive('/lg status', { guildId: groupId, userId: '10001', name: '阿哲' })
    expect(statusOut.join('\n')).toContain('心境与兴致')

    // 4. When mood & interest drop very low, bot skips proactive cold-group revival while lurking
    await bot.receive('/lg mode lurk', { guildId: groupId, userId: '10001', name: '阿哲' })
    await bot.receive('/lg mood set 15 15', { guildId: groupId, userId: '10001', name: '阿哲' })
    await bot.receive('/lg mood set global 15 15', { guildId: groupId, userId: '10001', name: '阿哲' })
    const lowView = await affectRef!.getEffectiveView(scopeId)
    expect(lowView.effectiveMood).toBeLessThan(28)
    expect(lowView.effectiveInterest).toBeLessThan(28)

    const coldSkip = await handlerRef!.runLurkTick(Date.now() + 2 * 3_600_000)
    expect(coldSkip[0]?.outcome.hasExecuted).toBe(false)
    expect(coldSkip[0]?.outcome.reason).toBe('low_mood_skip_cold_revive')

    // 5. `/lg mood reset` restores baselines
    const resetOut = await bot.receive('/lg mood reset all', { guildId: groupId, userId: '10001', name: '阿哲' })
    expect(resetOut.join('\n')).toContain('重置为基准值')

    await app.dispose()
  })
})
