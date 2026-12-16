import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import type { GroupChatHandler } from '../src/bot/chat-handler.js'
import { StickerManager } from '../src/bot/stickers.js'
import * as LuckyGemini from '../src/index.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import {
  DEFAULT_MEMORY_CONFIG,
  GroupMemoryManager,
  isEligibleForLongTermPromotion,
  isProfileEligibleForGlobalPromotion,
} from '../src/memory/manager.js'
import { GLOBAL_MEMORY_SCOPE } from '../src/memory/types.js'
import { createLuckyGeminiWebUiHandler } from '../src/provider/webui-routes.js'
import { WorkspaceConfigManager } from '../src/workspace/config.js'

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Global vs Isolated Group Memory Workspaces', () => {
  it('strictly isolates group memories so Group B never sees Group A private memories, and promotes only AI-essential or long-term strong impressions to global', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-mem-iso-'))
    cleanupDirs.push(dir)

    const now = 1_700_000_000_000

    // Mock LLM extractor that marks ONE memory as cross-group essential (`promoteToGlobal: true`)
    // and ONE casual memory as group-local (`promoteToGlobal: false`)
    const mockExecutor: AgyExecutor = {
      async run() {
        return {
          text: JSON.stringify({
            memories: [
              {
                type: 'inside_joke',
                summary: 'A群专属秘密暗号是星光灯塔',
                gist: '记得A群有个暗号',
                participantIds: ['u1'],
                entities: ['星光灯塔', '暗号'],
                importance: 6,
                emotionalValence: 0.4,
                emotionalArousal: 0.4,
                promoteToGlobal: false,
              },
              {
                type: 'relationship',
                summary: '阿哲其实是莉莉娅认识很多年的青梅竹马老友',
                gist: '阿哲是认识很久的老朋友',
                participantIds: ['u1'],
                entities: ['阿哲', '青梅竹马'],
                importance: 9,
                emotionalValence: 0.85,
                emotionalArousal: 0.8,
                promoteToGlobal: true,
              },
            ],
            profileUpdates: [],
            groupCultureAdditions: ['A群爱对暗号'],
          }),
          model: 'gemini-4-neon-medium',
          durationMs: 10,
          raw: {},
        }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const memory = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      executor: mockExecutor,
      config: { extractionMode: 'llm', globalPromotionEnabled: true },
    })

    await memory.observeMessage(
      'group:A',
      { userId: 'u1', userName: '阿哲', content: '咱们A群暗号是星光灯塔，另外别忘了咱俩青梅竹马', timestamp: now },
      { groupName: 'A群', autoConsolidate: false, nowMs: now },
    )

    const cons = await memory.consolidate('group:A', { nowMs: now })
    expect(cons.added).toBe(2)
    expect(cons.promotedToGlobal).toBe(1)

    // Verify Group B CANNOT recall Group A's private memory ("星光灯塔")
    const recallBPrivate = await memory.recallForContext({
      groupId: 'group:B',
      queryText: '星光灯塔 暗号',
      activeUserIds: ['u2'],
      nowMs: now + 60_000,
    })
    expect(recallBPrivate.vivid).toEqual([])
    expect(recallBPrivate.hazy).toEqual([])
    expect(recallBPrivate.globalVivid ?? []).toEqual([])
    expect(recallBPrivate.groupCulture).toEqual([])

    // Verify Group B CAN recall the AI-promoted global memory ("青梅竹马") under `globalVivid`
    const recallBGlobal = await memory.recallForContext({
      groupId: 'group:B',
      queryText: '阿哲 青梅竹马',
      activeUserIds: ['u1'],
      nowMs: now + 60_000,
    })
    expect(recallBGlobal.vivid).toEqual([])
    expect(recallBGlobal.globalVivid?.length).toBe(1)
    expect(recallBGlobal.globalVivid![0].memory.summary).toContain('青梅竹马')
    expect(recallBGlobal.globalVivid![0].memory.promotionReason).toBe('ai_essential')

    // Verify `listGroupIds()` never leaks `__global__`
    const groupIds = await memory.listGroupIds()
    expect(groupIds).toContain('group:A')
    expect(groupIds).not.toContain(GLOBAL_MEMORY_SCOPE)

    // Long-term strong impression automatic promotion check:
    // 1) A fresh or casual memory does NOT auto-promote
    const casual = await memory.addManualMemory({
      groupId: 'group:A',
      summary: '中午在A群点了黄焖鸡',
      importance: 4,
      nowMs: now,
    })
    expect(isEligibleForLongTermPromotion(casual, now + 100 * 3_600_000, DEFAULT_MEMORY_CONFIG)).toBe(false)

    // 2) A deeply intense, high-importance memory recalled multiple times over >72h DOES auto-promote!
    const deep = await memory.addManualMemory({
      groupId: 'group:A',
      summary: '全员在雪山顶一起看日出许下十年之约',
      type: 'event',
      importance: 9,
      entities: ['雪山', '日出', '十年之约'],
      nowMs: now,
    })
    deep.emotionalValence = 0.9
    deep.emotionalArousal = 0.85
    deep.recallCount = 4
    deep.stabilityHours = 320

    const fourDaysLater = now + 96 * 3_600_000
    expect(isEligibleForLongTermPromotion(deep, fourDaysLater, DEFAULT_MEMORY_CONFIG)).toBe(true)

    // Deeply familiar member profile also ascends to global profiles
    const stateA = await memory.getState('group:A')
    stateA.profiles['u1'].familiarity = 82
    stateA.profiles['u1'].interactionCount = 40
    stateA.profiles['u1'].traits = ['靠谱', '幽默']
    stateA.profiles['u1'].warmth = 0.7
    expect(isProfileEligibleForGlobalPromotion(stateA.profiles['u1'], DEFAULT_MEMORY_CONFIG)).toBe(true)

    const evalRes = await memory.evaluateGlobalPromotions('group:A', fourDaysLater)
    expect(evalRes.memoriesPromoted).toBe(1)
    expect(evalRes.profilesPromoted).toBe(1)

    // Group C now sees BOTH the long-term strong memory and the global close-friend profile
    const recallC = await memory.recallForContext({
      groupId: 'group:C',
      queryText: '雪山 日出 十年之约',
      activeUserIds: ['u1'],
      nowMs: fourDaysLater + 1000,
    })
    expect(recallC.globalVivid?.some((m) => m.memory.summary.includes('十年之约'))).toBe(true)
    expect(recallC.globalProfiles?.some((p) => p.userId === 'u1')).toBe(true)
  })
})

describe('Global & Per-Group Workspace Configuration Inheritance', () => {
  it('inherits global config cleanly, applies static + runtime per-group activity overrides, and persists across reload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-ws-cfg-'))
    cleanupDirs.push(dir)

    const cfg = LuckyGemini.Config({
      presence: {
        enabled: true,
        lurkTickIntervalSec: 120,
        lurkBaseScanProbability: 0.1,
        circadianProfile: 'normal',
        activeIdleTimeoutMinutes: 10,
      },
      affect: {
        enabled: true,
        baselineMood: 55,
        frequencyImpactStrength: 1.0,
      },
      workspaces: {
        groups: [
          {
            groupId: '11111',
            label: '夜猫子开黑群',
            enabled: true,
            lurkBaseScanProbability: 0.45,
            circadianProfile: 'night_owl',
            lurkTickIntervalSec: 60,
          },
        ],
      },
    } as any)

    const ws = new WorkspaceConfigManager({ config: cfg, dataDir: dir, flushDebounceMs: 0 })
    await ws.load()

    // Group 11111 gets static overrides AND inherits unset fields from global!
    const r1 = ws.resolve('group:11111')
    expect(r1.hasOverride).toBe(true)
    expect(r1.presence.lurkBaseScanProbability).toBe(0.45)
    expect(r1.presence.circadianProfile).toBe('night_owl')
    expect(r1.presence.lurkTickIntervalSec).toBe(60)
    expect(r1.presence.activeIdleTimeoutMinutes).toBe(10) // inherited from global!
    expect(r1.affect.baselineMood).toBe(55) // inherited from global!

    // Group 22222 has no overrides -> inherits 100% from global
    const r2 = ws.resolve('group:22222')
    expect(r2.hasOverride).toBe(false)
    expect(r2.presence.lurkBaseScanProbability).toBe(0.1)
    expect(r2.presence.circadianProfile).toBe('normal')

    // Runtime override on Group 22222 persists to disk
    ws.setGroupOverride('group:22222', {
      presence: { lurkBaseScanProbability: 0.85, activeIdleTimeoutMinutes: 25 },
      affect: { frequencyImpactStrength: 1.6 },
    })
    await ws.flush()

    const reloaded = new WorkspaceConfigManager({ config: cfg, dataDir: dir, flushDebounceMs: 0 })
    await reloaded.load()
    const r2After = reloaded.resolve('group:22222')
    expect(r2After.presence.lurkBaseScanProbability).toBe(0.85)
    expect(r2After.presence.activeIdleTimeoutMinutes).toBe(25)
    expect(r2After.presence.circadianProfile).toBe('normal') // still inherited!
    expect(r2After.affect.frequencyImpactStrength).toBe(1.6)

    // Unset single field & reset
    reloaded.unsetGroupOverrideField('group:22222', 'presence', 'activeIdleTimeoutMinutes')
    expect(reloaded.resolve('group:22222').presence.activeIdleTimeoutMinutes).toBe(10)
    reloaded.resetGroupOverride('group:22222')
    expect(reloaded.resolve('group:22222').hasOverride).toBe(false)
  })
})

describe('End-to-end Workspace Isolation, Per-Group Activity & WebUI APIs', () => {
  it('applies independent per-group activity levels, isolates memories across groups, supports [[remember_global:...]], /lg ws, and WebUI workspace APIs', async () => {
    const app = await createTestApp()
    const capturedPrompts: string[] = []
    let nextReply = '好呀我记住啦！ [[remember_global:阿哲下个月要去东京留学一年]]'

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

    let wsRef: WorkspaceConfigManager | undefined
    let handlerRef: GroupChatHandler | undefined
    let memoryRef: GroupMemoryManager | undefined

    const config = LuckyGemini.Config({
      agy: { defaultModel: 'gemini-4-neon-medium' },
      chat: { cooldownMs: 0, multiBubbleDelayMs: 0 },
      presence: {
        enabled: true,
        lurkTickIntervalSec: 3600,
        lurkBaseScanProbability: 0.0, // global default = silent lurk
        lurkMaxScanProbability: 1.0,
        circadianProfile: 'uniform',
        activeDebounceMs: 0,
      },
      workspaces: {
        groups: [
          {
            groupId: '1001',
            label: '活跃水群',
            enabled: true,
            lurkBaseScanProbability: 1.0, // Group 1001 is super active!
            lurkTickIntervalSec: 30,
          },
          {
            groupId: '1002',
            label: '安静通知群',
            enabled: true,
            lurkBaseScanProbability: 0.0, // Group 1002 never lurk-scans!
            lurkTickIntervalSec: 600,
          },
        ],
      },
      memory: {
        enabled: true,
        extractionMode: 'heuristic',
        consolidateThreshold: 50,
        globalPromotionEnabled: true,
        allowInstantModelGlobalWrite: true,
      },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        rng: () => 0.2,
        onRuntimeReady: ({ workspaces, chatHandler, memory }) => {
          wsRef = workspaces
          handlerRef = chatHandler
          memoryRef = memory
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 70))

    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })

    // 1. Both groups receive an ordinary lurking message
    await bot.receive('群1001的私密话题：青蛙咖啡馆', { guildId: '1001', userId: 'u1', name: '阿哲' })
    await bot.receive('群1002的普通消息：明天开会', { guildId: '1002', userId: 'u2', name: '小林' })

    // 2. Run lurking tick with `shouldRespectGroupInterval: true`:
    //    ONLY Group 1001 (prob=1.0) triggers; Group 1002 (prob=0.0) stays completely silent!
    nextReply = '青蛙咖啡馆听起来好有意思！ [[remember_global:阿哲下个月要去东京留学一年]]'
    const tick1 = await handlerRef!.runLurkTick(Date.now() + 1000, { shouldRespectGroupInterval: true })
    expect(tick1.map((t) => t.scopeId)).toEqual(['group:1001'])
    expect(tick1[0].outcome.hasSpoken).toBe(true)

    // Verify `[[remember_global:...]]` was stripped from QQ message AND saved to Global Memory Workspace!
    expect(bot.sent[bot.sent.length - 1].content).not.toContain('remember_global')
    const globalList = await memoryRef!.listGlobalMemories()
    expect(globalList.some((m) => m.memory.summary.includes('东京留学'))).toBe(true)

    // 3. Add a group-local memory in Group 1001 ("青蛙咖啡馆")
    app.commands.owners.push('u1', 'u2')
    await bot.receive('/lg memory remember 青蛙咖啡馆在城西小巷', { guildId: '1001', userId: 'u1', name: '阿哲' })

    // 4. Mention bot in Group 1002 asking about BOTH "青蛙咖啡馆" (Group 1001 private) and "东京留学" (Global)!
    nextReply = '祝阿哲东京留学顺利！'
    await bot.receive('<at id="99999"/> 阿哲要去东京留学吗？青蛙咖啡馆在哪？', {
      guildId: '1002',
      userId: 'u2',
      name: '小林',
    })
    const prompt1002 = capturedPrompts[capturedPrompts.length - 1]
    expect(prompt1002).toContain('全局跨群记忆')
    expect(prompt1002).toContain('东京留学')
    expect(prompt1002).not.toContain('城西小巷') // STRICTLY ISOLATED — no leak from Group 1001!

    // 5. `/lg ws` & `/lg memory global` commands work cleanly
    const wsStatus = await bot.receive('/lg ws', { guildId: '1001', userId: 'u1', name: '阿哲' })
    expect(wsStatus.join('\n')).toContain('100%')
    expect(wsStatus.join('\n')).toContain('[本群覆写]')

    const wsSet = await bot.receive('/lg ws set prob 0.35', { guildId: '1002', userId: 'u2', name: '小林' })
    expect(wsSet.join('\n')).toContain('0.35')
    expect(wsRef!.resolvePresence('group:1002').lurkBaseScanProbability).toBe(0.35)

    const globalCmd = await bot.receive('/lg memory global list', { guildId: '1002', userId: 'u2', name: '小林' })
    expect(globalCmd.join('\n')).toContain('东京留学')

    // 6. WebUI workspace & global memory routes work cleanly
    const webuiDir = await mkdtemp(join(tmpdir(), 'lg-ws-webui-'))
    cleanupDirs.push(webuiDir)
    const webHandler = createLuckyGeminiWebUiHandler({
      provider: {
        defaultName: () => 'agy-cli',
        list: () => [{ name: 'agy-cli', models: [], model: '', proxy: false }],
        stats: new Map(),
      } as any,
      lorebook: new LorebookEngine(),
      memory: memoryRef!,
      stickers: new StickerManager(webuiDir),
      workspaces: wsRef!,
      runtime: { config, filePresets: new Map(), workspaces: wsRef! },
      getDataDir: async () => webuiDir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 0 }),
    })

    const groupsJson = (await (await webHandler.fetch(new Request('http://localhost/api/luckygemini/groups'))).json()) as any
    expect(groupsJson.data.groups[0]).toBe(GLOBAL_MEMORY_SCOPE)

    const wsApiJson = (await (await webHandler.fetch(new Request('http://localhost/api/luckygemini/workspaces'))).json()) as any
    expect(wsApiJson.data.workspaces.some((w: any) => w.scopeId === 'group:1001')).toBe(true)

    await app.dispose()
  })

  it('prevents duplicate workspaces across NTQQ + QQ Official Bot via platform filters, scope aliases, cross-bot dedup, and merge/delete cleanup', async () => {
    const app = await createTestApp()
    let calls = 0

    const mockExecutor: AgyExecutor = {
      async run() {
        calls++
        return { text: '收到啦！', model: 'gemini-4-neon-medium', durationMs: 5, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    let memoryRef: GroupMemoryManager | undefined
    let wsRef: WorkspaceConfigManager | undefined

    const config = LuckyGemini.Config({
      chat: {
        cooldownMs: 0,
        multiBubbleDelayMs: 0,
      },
      presence: {
        enabled: true,
        lurkTickIntervalSec: 3600,
        lurkBaseScanProbability: 0,
        activeDebounceMs: 0,
      },
      workspaces: {
        scopeAliases: [
          { alias: 'group:82CCBD882A5C872200135A2F204E7C1B', target: 'group:595858270' },
          { alias: 'direct:0858A401CE6F0C8BA8B0AF7B7EDEC408', target: 'direct:1872581107' },
        ],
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
        onRuntimeReady: ({ memory, workspaces }) => {
          memoryRef = memory
          wsRef = workspaces
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 70))

    const ntqqBot = app.bot({ platform: 'luckylillia', selfId: '99999' })
    const qqOfficialBot = app.bot({ platform: 'qq', selfId: 'official-bot-1' })

    // 1. Both NTQQ and QQ Official Bot receive the SAME group message concurrently:
    //    - Mapped via scopeAliases to ONE single canonical workspace `group:595858270`
    //    - Deduplicated so workingBuffer records it ONCE (not twice!)
    await ntqqBot.receive('今晚八点开黑打副本吗', {
      guildId: '595858270',
      userId: '1872581107',
      name: '群主',
    })
    await qqOfficialBot.receive('今晚八点开黑打副本吗', {
      guildId: '82CCBD882A5C872200135A2F204E7C1B',
      userId: '0858A401CE6F0C8BA8B0AF7B7EDEC408',
      name: '群主',
    })

    const groupsAfterAlias = await memoryRef!.listGroupIds()
    expect(groupsAfterAlias).toEqual(['group:595858270'])
    const buf = await memoryRef!.getRecentWorkingMessages('group:595858270')
    expect(buf.length).toBe(1)

    // 2. Same for private chat: both NTQQ DM and QQ Official Bot C2C resolve to `direct:1872581107` and only reply ONCE!
    await ntqqBot.receive('私聊测试消息', { userId: '1872581107', name: '群主' })
    await qqOfficialBot.receive('私聊测试消息', { userId: '0858A401CE6F0C8BA8B0AF7B7EDEC408', name: '群主' })
    expect(calls).toBe(1)
    expect((await memoryRef!.listGroupIds()).sort()).toEqual(['direct:1872581107', 'group:595858270'])

    // 3. Running `/lg status` on an untouched group must NOT create a ghost workspace!
    await ntqqBot.receive('/lg status', { guildId: '777777', userId: '1872581107', name: '群主' })
    expect(await memoryRef!.listGroupIds()).not.toContain('group:777777')

    // 4. Messages sent by another registered bot account are ignored (prevents cross-bot echo loops)
    await ntqqBot.receive('我是官方机器人发出的回复', {
      guildId: '595858270',
      userId: 'official-bot-1',
      name: '官方Bot',
    })
    expect((await memoryRef!.getRecentWorkingMessages('group:595858270')).length).toBe(1)

    // 5. Simulate an ALREADY-EXISTING duplicate OpenID workspace and merge/clean it via `mergeGroupWorkspaces` & `/api/luckygemini/groups/merge`
    await memoryRef!.addManualMemory({
      groupId: 'group:DEADBEEF000000000000000000000001',
      summary: '重复工作区里的一条历史记忆',
      importance: 7,
    })
    await memoryRef!.flushAll()

    const webuiDir = await mkdtemp(join(tmpdir(), 'lg-merge-webui-'))
    cleanupDirs.push(webuiDir)
    const webHandler = createLuckyGeminiWebUiHandler({
      provider: {
        defaultName: () => 'agy-cli',
        list: () => [{ name: 'agy-cli', models: [], model: '', proxy: false }],
        stats: new Map(),
      } as any,
      lorebook: new LorebookEngine(),
      memory: memoryRef!,
      stickers: new StickerManager(webuiDir),
      workspaces: wsRef!,
      runtime: { config, filePresets: new Map(), workspaces: wsRef! },
      getDataDir: async () => webuiDir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 0 }),
    })

    const mergeRes = await webHandler.fetch(
      new Request('http://localhost/api/luckygemini/groups/merge', {
        method: 'POST',
        body: JSON.stringify({
          sourceGroupId: 'group:DEADBEEF000000000000000000000001',
          targetGroupId: 'group:595858270',
          createAlias: true,
        }),
      }),
    )
    const mergeJson = (await mergeRes.json()) as any
    expect(mergeJson.success).toBe(true)
    expect(mergeJson.data.mergedMemories).toBe(1)
    expect(await memoryRef!.listGroupIds()).not.toContain('group:DEADBEEF000000000000000000000001')
    expect((await memoryRef!.listMemories('group:595858270')).some((m) => m.memory.summary.includes('重复工作区'))).toBe(true)
    expect(wsRef!.resolveCanonicalScopeId('group:DEADBEEF000000000000000000000001')).toBe('group:595858270')

    // 6. Platform filter (`blockPlatforms: ['qq']`) completely blocks QQ Official Bot from creating workspaces
    config.chat.blockPlatforms = ['qq']
    await qqOfficialBot.receive('这是一条来自新QQ官方群的消息', {
      guildId: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF',
      userId: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      name: '测试',
    })
    expect(await memoryRef!.listGroupIds()).not.toContain('group:FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF')

    await app.dispose()
  })
})
