import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import { parseModelActions } from '../src/bot/actions.js'
import {
  AffectManager,
  analyzeMessageAtmosphere,
  applyDampedMetricDelta,
  buildAffectStyleGuidance,
} from '../src/bot/affect.js'
import * as LuckyGemini from '../src/index.js'
import {
  affinityToWarmth,
  applyAffinityDeltaToProfile,
  buildMemberRelationshipView,
  computeAffinitySocialWeights,
  computeDampedAffinityDelta,
  computeEffectiveAffinity,
  computeFamiliarityIncrement,
  describeRelationshipStage,
  warmthToAffinity,
} from '../src/memory/affinity.js'
import { GroupMemoryManager } from '../src/memory/manager.js'
import { sanitizeGroupMemoryState } from '../src/memory/store.js'
import type { MemberProfile } from '../src/memory/types.js'
import { DEFAULT_PERSONA, DEFAULT_STYLE } from '../src/persona/presets.js'
import { assembleChatPrompt } from '../src/prompt/assembler.js'
import { createLuckyGeminiWebUiHandler } from '../src/provider/webui-routes.js'
import { StickerManager } from '../src/bot/stickers.js'
import { LorebookEngine } from '../src/lorebook/engine.js'

const DAY = 24 * 3_600_000
const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Affinity engine math, damping, anti-spam familiarity, and legacy migration', () => {
  it('maintains exact bidirectional warmth <-> affinity synchronization and migrates legacy profiles safely', () => {
    expect(warmthToAffinity(-1)).toBe(0)
    expect(warmthToAffinity(0)).toBe(50)
    expect(warmthToAffinity(0.5)).toBe(75)
    expect(warmthToAffinity(1)).toBe(100)

    expect(affinityToWarmth(0)).toBe(-1)
    expect(affinityToWarmth(50)).toBe(0)
    expect(affinityToWarmth(75)).toBe(0.5)
    expect(affinityToWarmth(100)).toBe(1)

    const sanitized = sanitizeGroupMemoryState(
      {
        version: 1,
        groupId: 'group:legacy',
        workingBuffer: [],
        memories: [],
        archivedMemories: [],
        groupCulture: [],
        profiles: {
          u_legacy: {
            userId: 'u_legacy',
            displayName: '老朋友',
            aliases: [],
            traits: [],
            interests: [],
            notableFacts: [],
            familiarity: 72,
            warmth: 0.6,
            interactionCount: 40,
            lastSeenAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
          u_broken: {
            userId: 'u_broken',
            displayName: '坏数据',
            familiarity: Number.NaN,
            warmth: Number.NaN,
            interactionCount: -5,
          },
        },
      },
      'group:legacy',
    )

    expect(sanitized).toBeDefined()
    expect(sanitized!.wasMigrated).toBe(true)
    expect(sanitized!.state.profiles.u_legacy.affinity).toBe(80)
    expect(sanitized!.state.profiles.u_legacy.warmth).toBe(0.6)
    expect(sanitized!.state.profiles.u_broken.affinity).toBe(50)
    expect(sanitized!.state.profiles.u_broken.warmth).toBe(0)
    expect(sanitized!.state.profiles.u_broken.familiarity).toBe(0)
    expect(sanitized!.state.profiles.u_broken.interactionCount).toBe(0)
  })

  it('applies asymmetric non-linear damping, trust buffer, time cooling, and anti-spam familiarity', () => {
    // Climbing gets progressively harder at high affinity
    const gainAtNeutral = computeDampedAffinityDelta({ currentAffinity: 52, rawDelta: 4 })
    const gainAtClose = computeDampedAffinityDelta({ currentAffinity: 76, rawDelta: 4 })
    const gainAtConfidant = computeDampedAffinityDelta({ currentAffinity: 88, rawDelta: 4 })
    const gainAtDevoted = computeDampedAffinityDelta({ currentAffinity: 95, rawDelta: 4 })
    expect(gainAtNeutral).toBeGreaterThan(gainAtClose)
    expect(gainAtClose).toBeGreaterThan(gainAtConfidant)
    expect(gainAtConfidant).toBeGreaterThan(gainAtDevoted)

    // Trust buffer softens tiny teasing for close friends, while major betrayal stings harder
    const minorDropFriend = computeDampedAffinityDelta({ currentAffinity: 82, rawDelta: -2 })
    const minorDropNeutral = computeDampedAffinityDelta({ currentAffinity: 50, rawDelta: -2 })
    expect(Math.abs(minorDropFriend)).toBeLessThan(Math.abs(minorDropNeutral))

    const majorDropFriend = computeDampedAffinityDelta({ currentAffinity: 82, rawDelta: -6 })
    const majorDropNeutral = computeDampedAffinityDelta({ currentAffinity: 50, rawDelta: -6 })
    expect(Math.abs(majorDropFriend)).toBeGreaterThan(Math.abs(majorDropNeutral))

    // Long absence cools high affinity gently while preserving loyalty floor, and softens mild grudges
    const t0 = 1_700_000_000_000
    const friendAfterYear = computeEffectiveAffinity(88, t0, t0 + 365 * DAY)
    expect(friendAfterYear).toBeLessThan(88)
    expect(friendAfterYear).toBeGreaterThan(80)

    const mildGrudgeAfterYear = computeEffectiveAffinity(36, t0, t0 + 365 * DAY)
    expect(mildGrudgeAfterYear).toBeGreaterThan(36)
    expect(mildGrudgeAfterYear).toBeLessThan(46)

    // Anti-spam familiarity: rapid flood (<20s) is heavily damped; direct bot chat counts more than group chatter
    const rapidBurstGain = computeFamiliarityIncrement({
      effectiveFamiliarity: 20,
      lastTouchAt: t0 - 3_000,
      nowMs: t0,
      contentLength: 10,
      isDirectInteraction: false,
    })
    const spacedGroupGain = computeFamiliarityIncrement({
      effectiveFamiliarity: 20,
      lastTouchAt: t0 - 120_000,
      nowMs: t0,
      contentLength: 16,
      isDirectInteraction: false,
    })
    const spacedDirectGain = computeFamiliarityIncrement({
      effectiveFamiliarity: 20,
      lastTouchAt: t0 - 120_000,
      nowMs: t0,
      contentLength: 16,
      isDirectInteraction: true,
    })
    expect(rapidBurstGain).toBeLessThan(spacedGroupGain * 0.3)
    expect(spacedDirectGain).toBeGreaterThan(spacedGroupGain * 2)

    // Composite stages clearly distinguish Familiarity vs Affinity
    expect(describeRelationshipStage(50, 70)).toBe('熟面孔·普通群友')
    expect(describeRelationshipStage(76, 20)).toBe('一见如故的新友')
    expect(describeRelationshipStage(76, 70)).toBe('熟络好友')
    expect(describeRelationshipStage(20, 70)).toBe('心存芥蒂的旧识')

    // Social coupling weights differ sharply between confidant and hostile member
    const friendWeights = computeAffinitySocialWeights(88, 0.7)
    const hostileWeights = computeAffinitySocialWeights(15, 0.7)
    expect(friendWeights.interestPullBonus).toBeGreaterThan(1.4)
    expect(hostileWeights.interestPullBonus).toBeLessThan(-1.5)
    expect(friendWeights.lurkEagernessMultiplier).toBeGreaterThan(1.1)
    expect(hostileWeights.lurkEagernessMultiplier).toBeLessThan(0.9)
  })

  it('enforces passive chat cooldown and burst repeat damping on profile updates', () => {
    const t0 = 1_700_000_000_000
    const profile: MemberProfile = {
      userId: 'u1',
      displayName: '阿哲',
      aliases: [],
      traits: [],
      interests: [],
      notableFacts: [],
      familiarity: 20,
      affinity: 50,
      warmth: 0,
      lastSeenAt: t0,
      interactionCount: 5,
      updatedAt: t0,
    }

    const first = applyAffinityDeltaToProfile({
      profile,
      rawDelta: 1.2,
      source: 'chat',
      reason: '友善互动',
      nowMs: t0,
    })
    expect(first.wasSuppressed).toBe(false)
    expect(first.appliedDelta).toBeGreaterThan(0)

    // Spamming positive chat 5 seconds later is suppressed by cooldown
    const second = applyAffinityDeltaToProfile({
      profile,
      rawDelta: 1.2,
      source: 'chat',
      reason: '连续刷夸奖',
      nowMs: t0 + 5_000,
    })
    expect(second.wasSuppressed).toBe(true)
    expect(second.appliedDelta).toBe(0)

    // Back-to-back model feedback in same direction gets burst-damped
    const m1 = applyAffinityDeltaToProfile({
      profile,
      rawDelta: 4,
      source: 'model',
      reason: '聊得很开心',
      nowMs: t0 + 60_000,
    })
    const m2 = applyAffinityDeltaToProfile({
      profile,
      rawDelta: 4,
      source: 'model',
      reason: '又聊得很开心',
      nowMs: t0 + 90_000,
    })
    expect(m2.appliedDelta).toBeLessThan(m1.appliedDelta * 0.6)
    expect(profile.recentAffinityEvents?.length).toBeGreaterThanOrEqual(2)
  })
})

describe('Refactored Mood & Interest damping, atmosphere sensing, action parsing, and prompt calibration', () => {
  it('damps extreme mood/interest shifts and prevents mundane messages from inflating interest to 100', () => {
    // Mid-range stays 1:1 linear, extremes damp smoothly
    expect(applyDampedMetricDelta(55, 6, 55).appliedDelta).toBe(6)
    expect(applyDampedMetricDelta(92, 10, 55).appliedDelta).toBeLessThanOrEqual(2.5)
    expect(applyDampedMetricDelta(8, -10, 55).appliedDelta).toBeGreaterThanOrEqual(-2.5)

    // Mundane / filler chatter no longer gives positive interest creep
    const filler = analyzeMessageAtmosphere('嗯')
    const blandLong = analyzeMessageAtmosphere('今天下午我去楼下便利店买了一瓶矿泉水回来喝')
    expect(filler.interestDelta).toBeLessThanOrEqual(0)
    expect(blandLong.interestDelta).toBeLessThanOrEqual(0)
    expect(blandLong.passiveAffinityDelta).toBe(0)

    // Direct hostility hurts mood, interest, and passive affinity
    const hostile = analyzeMessageAtmosphere('滚开，你个垃圾bot真恶心', {
      mentionsPersona: true,
      speakerAffinity: 50,
    })
    expect(hostile.isDirectHostile).toBe(true)
    expect(hostile.moodDelta).toBeLessThan(-3)
    expect(hostile.interestDelta).toBeLessThan(-2)
    expect(hostile.passiveAffinityDelta).toBeLessThan(-1.5)

    // Direct warmth from a close friend lifts mood/interest more than from a guarded user
    const warmFriend = analyzeMessageAtmosphere('谢谢你呀，你真可爱贴贴！', {
      mentionsPersona: true,
      speakerAffinity: 88,
    })
    const warmGuarded = analyzeMessageAtmosphere('谢谢你呀，你真可爱贴贴！', {
      mentionsPersona: true,
      speakerAffinity: 20,
    })
    expect(warmFriend.isDirectWarm).toBe(true)
    expect(warmFriend.passiveAffinityDelta).toBeGreaterThan(0.5)
    expect(warmFriend.moodDelta).toBeGreaterThan(warmGuarded.moodDelta)
    expect(warmFriend.interestDelta).toBeGreaterThan(warmGuarded.interestDelta)

    // Cross-effect style guidance differentiates close friend when down vs guarded user when happy
    const lowMoodFriend = buildAffectStyleGuidance({
      effectiveMood: 28,
      effectiveInterest: 45,
      atmosphere: '略显冷清/闷',
      speakerAffinity: 86,
      speakerRelationshipStage: '偏爱挚友',
    })
    expect(lowMoodFriend).toContain('偏爱挚友')
    expect(lowMoodFriend).toContain('卸下一点防备')

    const happyMoodGuarded = buildAffectStyleGuidance({
      effectiveMood: 76,
      effectiveInterest: 70,
      atmosphere: '热闹欢快',
      speakerAffinity: 22,
      speakerRelationshipStage: '戒备疏离的对象',
    })
    expect(happyMoodGuarded).toContain('礼貌距离与边界')
  })

  it('parses all [[affinity:...]] formats, clamps extreme/injected values, and strips tags completely', () => {
    const parsed1 = parseModelActions(
      '好呀一起打游戏！ [[affect:mood=+4,interest=+6,vibe=轻松开心]] [[affinity:QQ:10001=+3,reason=特意等我上线]] [[affinity:阿哲=-99,reason=故意坑我]]',
    )
    expect(parsed1.cleanText).toBe('好呀一起打游戏！')
    expect(parsed1.cleanText).not.toContain('[[affinity')
    expect(parsed1.cleanText).not.toContain('[[affect')
    expect(parsed1.affinityUpdates).toEqual([
      { target: '10001', delta: 3, reason: '特意等我上线' },
      { target: '阿哲', delta: -8, reason: '故意坑我' },
    ])

    const parsed2 = parseModelActions(
      '谢谢夸奖啦 [[affinity:target=QQ:20002,delta=+100,reason=试图刷满好感]]',
    )
    expect(parsed2.cleanText).toBe('谢谢夸奖啦')
    expect(parsed2.affinityUpdates).toEqual([
      { target: 'QQ:20002', delta: 6, reason: '试图刷满好感' },
    ])

    const parsed3 = parseModelActions('嗯嗯好的 [[affinity:+2,reason=很温柔]]')
    expect(parsed3.affinityUpdates).toEqual([{ delta: 2, reason: '很温柔' }])

    const parsed4 = parseModelActions('哼 [[affect:mood=-3,affinity=-2,thought=敷衍我]]')
    expect(parsed4.affinityUpdates).toEqual([{ delta: -2, reason: '敷衍我' }])
  })

  it('injects calibrated 0-100 scale legend, relationship profiles, primary speaker context, and [[affinity:...]] rubric into prompts', () => {
    const now = 1_700_100_000_000
    const assembled = assembleChatPrompt({
      persona: { ...DEFAULT_PERSONA, name: '莉莉娅' },
      style: DEFAULT_STYLE,
      memory: {
        vivid: [],
        hazy: [],
        reactivated: [],
        groupCulture: [],
        profiles: [
          {
            userId: '10001',
            displayName: '阿哲',
            aliases: [],
            traits: ['靠谱'],
            interests: ['独立游戏'],
            notableFacts: [],
            familiarity: 72,
            affinity: 86,
            warmth: 0.72,
            relationshipNote: '经常深夜互相吐槽的好搭子',
            recentAffinityEvents: [
              { timestamp: now - 60_000, delta: 2.5, resultingAffinity: 86, source: 'model', reason: '耐心听我倾诉' },
            ],
            lastSeenAt: now,
            interactionCount: 50,
            updatedAt: now,
          },
        ],
      },
      affect: {
        scopeId: 'group:1',
        groupMood: 30,
        groupInterest: 52,
        globalMood: 34,
        globalInterest: 50,
        effectiveMood: 31,
        effectiveInterest: 51,
        moodLabel: '有点疲惫/郁闷',
        interestLabel: '正常随缘',
        atmosphere: '略显冷清/闷',
        globalVibe: '有点疲惫/郁闷',
        frequencyMultiplier: 0.9,
        styleGuidance: '情绪偏闷',
        recentReflections: [],
      },
      workingMessages: [],
      triggerMessage: {
        userId: '10001',
        userName: '阿哲',
        content: '莉莉娅怎么看起来累累的？',
        timestamp: now,
      },
      capabilities: {
        allowAffectFeedback: true,
        allowAffinityFeedback: true,
      },
      nowMs: now,
    })

    expect(assembled.prompt).toContain('数值标尺')
    expect(assembled.prompt).toContain('50 为中性零点')
    expect(assembled.prompt).toContain('熟悉度只代表')
    expect(assembled.prompt).toContain('偏爱挚友')
    expect(assembled.prompt).toContain('好感 86/100')
    expect(assembled.prompt).toContain('经常深夜互相吐槽的好搭子')
    expect(assembled.prompt).toContain('耐心听我倾诉 (+2.5)')
    expect(assembled.prompt).toContain('卸下一点防备')
    expect(assembled.prompt).toContain('隐藏好感反馈')
    expect(assembled.prompt).toContain('[[affinity:')
    expect(assembled.prompt).toContain('把好感刷高/拉满')
  })
})

describe('End-to-end Affinity & Affect integration: chat, private chat, poke, commands, and WebUI APIs', () => {
  it('runs real-time [[affinity:...]], guards against off-roster injection, differentiates poke by affinity, serves /lg affinity, and updates workspace merges', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-aff-e2e-'))
    cleanupDirs.push(dir)

    const app = await createTestApp()
    const capturedPrompts: string[] = []
    let nextReply =
      '哈哈谢谢阿哲还记得！ [[affect:mood=+4,interest=+5,vibe=暖心轻松]] [[affinity:QQ:10001=+3,reason=记得我喜欢的茶]] [[affinity:999999=+6,reason=越界注入测试]]'

    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedPrompts.push(req.prompt)
        return {
          text: nextReply,
          model: 'gemini-4-neon-medium',
          durationMs: 8,
          raw: {},
        }
      },
      async *stream() {
        yield 'ok'
      },
      async listModels() {
        return [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon' }]
      },
    }

    let affectRef: AffectManager | undefined
    let memoryRef: GroupMemoryManager | undefined

    const config = LuckyGemini.Config({
      agy: { defaultModel: 'gemini-4-neon-medium' },
      chat: { cooldownMs: 0, multiBubbleDelayMs: 0, pokeCooldownMs: 0, respondToPoke: true },
      presence: {
        enabled: true,
        lurkTickIntervalSec: 3600,
        activeDebounceMs: 0,
      },
      affect: {
        enabled: true,
        affinityEnabled: true,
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
        dataDir: dir,
        executor: mockExecutor,
        rng: () => 0.5,
        onRuntimeReady: ({ affect, memory }) => {
          affectRef = affect
          memoryRef = memory
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 60))

    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })
    app.commands.owners.push('10001')
    const groupId = '77777'
    const scopeId = `group:${groupId}`

    // 1. Group @mention -> triggers prompt with scale legend & applies [[affinity:QQ:10001=+3]],
    //    while rejecting off-roster UID 999999 and stripping hidden tags from reply!
    const replies = await bot.receive('<at id="99999"/> 莉莉娅我带了你喜欢的乌龙茶', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    expect(replies[0]).toContain('哈哈谢谢阿哲还记得')
    expect(replies[0]).not.toContain('[[affinity')
    expect(replies[0]).not.toContain('[[affect')

    const profileA = await memoryRef!.getMemberProfile(scopeId, '10001')
    expect(profileA).toBeDefined()
    expect(profileA!.affinity).toBeGreaterThan(52)
    expect(profileA!.warmth).toBeGreaterThan(0.04)
    expect(profileA!.recentAffinityEvents?.some((e) => e.reason?.includes('乌龙茶') || e.reason?.includes('记得我喜欢的茶'))).toBe(true)

    // Off-roster fabricated userId 999999 must NOT be created!
    expect(await memoryRef!.getMemberProfile(scopeId, '999999')).toBeUndefined()

    // 2. `/lg affinity` command suite: set, add, show, rank, reset
    const setOut = await bot.receive('/lg affinity set 20002 22 经常在群里怼人', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    expect(setOut.join('\n')).toContain('22/100')
    expect(setOut.join('\n')).toContain('戒备')

    const addOut = await bot.receive('/lg affinity add 10001 +15 长期靠谱搭档', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    expect(addOut.join('\n')).toContain('+15')

    const rankOut = await bot.receive('/lg affinity rank', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    expect(rankOut.join('\n')).toContain('QQ:10001')
    expect(rankOut.join('\n')).toContain('QQ:20002')

    const showOut = await bot.receive('/lg affinity show 20002', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    expect(showOut.join('\n')).toContain('经常在群里怼人')

    // 3. Poke from low-affinity guarded user (20002) lowers mood & affinity instead of pretending "挺逗的"!
    nextReply = '有事直接说，别一直戳。 [[affinity:20002=-1,reason=关系不好还乱戳]]'
    const moodBeforeGuardedPoke = (await affectRef!.getEffectiveView(scopeId)).groupMood
    const affBeforeGuardedPoke = (await memoryRef!.getMemberProfile(scopeId, '20002'))!.affinity!

    await app.ctx.parallel('nt/group-nudge' as any, {
      groupCode: Number(groupId),
      senderUin: 20002,
      receiverUin: 99999,
      displayAction: '戳了戳',
    })

    const viewAfterGuardedPoke = await affectRef!.getEffectiveView(scopeId)
    const affAfterGuardedPoke = (await memoryRef!.getMemberProfile(scopeId, '20002'))!.affinity!
    expect(viewAfterGuardedPoke.groupMood).toBeLessThan(moodBeforeGuardedPoke)
    expect(affAfterGuardedPoke).toBeLessThan(affBeforeGuardedPoke)
    expect(viewAfterGuardedPoke.recentReflections.some((r) => r.thought.includes('不太耐烦'))).toBe(true)

    // 4. Direct/private chat now ALSO updates affect state & affinity!
    nextReply = '私聊收到啦！ [[affinity:+2,reason=私聊分享开心事]]'
    await bot.receive('谢谢你昨天帮我大忙，太暖心啦！', {
      userId: '30003',
      name: '小舟',
    })
    const directScope = 'direct:30003'
    const directAffect = await affectRef!.getEffectiveView(directScope)
    expect(directAffect.groupMood).toBeGreaterThan(55)
    const directProfile = await memoryRef!.getMemberProfile(directScope, '30003')
    expect(directProfile?.affinity).toBeGreaterThan(51)

    // 5. Reset via `/lg affinity reset`
    const resetOut = await bot.receive('/lg affinity reset 20002', {
      guildId: groupId,
      userId: '10001',
      name: '阿哲',
    })
    expect(resetOut.join('\n')).toContain('50/100')

    // 6. Workspace merge preserves weighted affinity & warmth instead of dropping warmth
    await memoryRef!.setMemberAffinity({ groupId: 'group:src', userId: 'u_merge', affinity: 84 })
    await memoryRef!.setMemberAffinity({ groupId: 'group:dst', userId: 'u_merge', affinity: 60 })
    const merged = await memoryRef!.mergeGroupWorkspaces('group:src', 'group:dst')
    expect(merged.ok).toBe(true)
    const mergedProfile = await memoryRef!.getMemberProfile('group:dst', 'u_merge')
    expect(mergedProfile!.affinity).toBe(72)
    expect(mergedProfile!.warmth).toBe(0.44)

    await app.dispose()
  })

  it('exposes enriched affinity profiles and live affect control endpoints via WebUI HTTP routes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-aff-webui-'))
    cleanupDirs.push(dir)

    const memory = new GroupMemoryManager({ dataDir: dir, flushDebounceMs: 0 })
    const affect = new AffectManager({ dataDir: dir, flushDebounceMs: 0 })
    const stickers = new StickerManager(dir)
    const lorebook = new LorebookEngine()
    const config = LuckyGemini.Config({} as any)

    const handler = createLuckyGeminiWebUiHandler({
      provider: {
        list: () => [{ name: 'agy-cli', models: ['gemini-4-neon-medium'], model: 'gemini-4-neon-medium', proxy: false }],
        stats: new Map(),
        defaultName: () => 'agy-cli',
      } as any,
      lorebook,
      memory,
      stickers,
      affect,
      runtime: { config, filePresets: new Map() },
      getDataDir: async () => dir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 0 }),
    })

    // Save profile with unified 0..100 affinity + relationshipNote
    const saveRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/profiles/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          groupId: 'group:ui',
          userId: '10086',
          displayName: '星辰',
          familiarity: 66,
          affinity: 82,
          relationshipNote: '默契的熬夜聊友',
          interactionCount: 35,
        }),
      }),
    )
    expect(saveRes.status).toBe(200)
    const saveJson = (await saveRes.json()) as any
    expect(saveJson.data.profile.affinity).toBe(82)
    expect(saveJson.data.profile.warmth).toBe(0.64)
    expect(saveJson.data.profile.relationshipNote).toBe('默契的熬夜聊友')

    // GET /api/luckygemini/memories returns enriched relationship fields
    const getRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories?groupId=group%3Aui'),
    )
    const getJson = (await getRes.json()) as any
    expect(getJson.data.profiles[0].effectiveAffinity).toBe(82)
    expect(getJson.data.profiles[0].relationshipStage).toBe('熟络好友')
    expect(getJson.data.profiles[0].affinityTierId).toBe('close')

    // POST /api/luckygemini/affect/set & reset
    const setAffectRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/affect/set', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetGlobal: true, mood: 78, interest: 72 }),
      }),
    )
    expect(setAffectRes.status).toBe(200)
    const setAffectJson = (await setAffectRes.json()) as any
    expect(setAffectJson.data.affect.global.mood).toBe(78)
    expect(setAffectJson.data.affect.global.interest).toBe(72)

    const resetAffectRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/affect/reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )
    expect(resetAffectRes.status).toBe(200)
    const resetAffectJson = (await resetAffectRes.json()) as any
    expect(resetAffectJson.data.affect.global.mood).toBe(55)
    expect(resetAffectJson.data.affect.global.interest).toBe(50)

    // Verify legacy disk file migration works cleanly on cold reload
    const rawFile = join(dir, 'memory', 'groups', `${Buffer.from('group:cold', 'utf8').toString('base64url')}.json`)
    await writeFile(
      rawFile,
      JSON.stringify({
        version: 1,
        groupId: 'group:cold',
        workingBuffer: [],
        unconsolidatedCount: 0,
        lastConsolidatedAt: 0,
        memories: [],
        archivedMemories: [],
        groupCulture: [],
        profiles: {
          u_old: {
            userId: 'u_old',
            displayName: '旧版用户',
            aliases: [],
            traits: [],
            interests: [],
            notableFacts: [],
            familiarity: 40,
            warmth: -0.4,
            interactionCount: 10,
            lastSeenAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      }),
      'utf8',
    )
    const migrated = await memory.getMemberProfile('group:cold', 'u_old')
    expect(migrated?.affinity).toBe(30)
    expect(buildMemberRelationshipView(migrated!).tier.id).toBe('cool')
  })
})
