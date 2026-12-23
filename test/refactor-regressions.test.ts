import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import type { GroupChatHandler } from '../src/bot/chat-handler.js'
import { StickerManager } from '../src/bot/stickers.js'
import { OpenAIBridgeServer } from '../src/bridge/openai-server.js'
import * as LuckyGemini from '../src/index.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { parseLorebookJson } from '../src/lorebook/loader.js'
import { DEFAULT_MEMORY_CONFIG, GroupMemoryManager } from '../src/memory/manager.js'
import { retrieveGroupMemories } from '../src/memory/retriever.js'
import { MemoryStore } from '../src/memory/store.js'
import type { GroupMemoryState, MemoryNode } from '../src/memory/types.js'
import { normalizeStylePartial } from '../src/persona/presets.js'
import { AgyAiProviderService, LuckyAiError } from '../src/provider/service.js'
import { createLuckyGeminiWebUiHandler } from '../src/provider/webui-routes.js'
import { WorkspaceConfigManager } from '../src/workspace/config.js'

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('LuckyGemini LG-3 Refactor & Bugfix Regressions', () => {
  it('1. AgyAiProviderService.resolvePersonaContext resolves global, per-group override, lorebook dry-run, and shouldIncludeExamples: false', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-persona-ctx-'))
    cleanupDirs.push(dir)

    const config = LuckyGemini.Config({
      persona: {
        preset: 'custom',
        name: '莉莉娅',
        description: '{{char}}是温柔的咖啡馆主理人',
        postHistoryInstructions: '保持{{char}}口吻与{{user}}在{{group}}互动',
        exampleDialogues: [{ user: '你好', assistant: '欢迎光临~' }],
      },
      style: {
        preset: 'casual',
        multiBubbleDelimiter: '||',
      },
    } as any)

    const workspaces = new WorkspaceConfigManager({ config, dataDir: dir, flushDebounceMs: 0 })
    await workspaces.load()
    workspaces.setGroupOverride('group:888', {
      presetId: 'tsukkomi',
      stylePresetId: 'witty',
    })

    const lorebook = new LorebookEngine()
    lorebook.registerBook(
      parseLorebookJson(
        {
          name: '咖啡馆设定',
          entries: [
            {
              uid: 'coffee-1',
              comment: '月影冷萃',
              key: ['月影冷萃'],
              content: '月影冷萃是{{char}}亲手调制的招牌饮品。',
            },
          ],
        },
        'cafe',
      ),
    )

    const app = await createTestApp()
    const mockDriver: AgyExecutor = {
      async run() {
        return { text: 'ok', model: 'mock', durationMs: 5, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const service = new AgyAiProviderService(app.ctx, {
      driver: mockDriver,
      state: { serviceName: 'agy-cli', defaultModel: 'mock', models: ['mock'] },
      workspaces,
      lorebook,
      getConfig: () => config,
    })

    // Global resolution with lorebook dry-run & examples enabled
    const globalCtx = await service.resolvePersonaContext({
      userName: '阿哲',
      groupName: '咖啡馆群',
      scanMessages: ['来一杯月影冷萃'],
    })
    expect(globalCtx).not.toBeNull()
    expect(globalCtx!.source).toBe('lucky-gemini-runtime')
    expect(globalCtx!.personaName).toBe('莉莉娅')
    expect(globalCtx!.hasGroupOverride).toBe(false)
    expect(globalCtx!.systemPrompt).toContain('莉莉娅是温柔的咖啡馆主理人')
    expect(globalCtx!.systemPrompt).toContain('欢迎光临~')
    expect(globalCtx!.systemPrompt).toContain('# 世界知识')
    expect(globalCtx!.systemPrompt).toContain('月影冷萃是莉莉娅亲手调制的招牌饮品。')
    expect(globalCtx!.postHistoryInstructions).toBe('保持莉莉娅口吻与阿哲在咖啡馆群互动')
    expect(globalCtx!.multiBubbleDelimiter).toBe('||')

    // Per-group override + shouldIncludeExamples: false + shouldIncludeLorebook: false
    const groupCtx = await service.resolvePersonaContext({
      groupId: '888',
      scanMessages: ['来一杯月影冷萃'],
      shouldIncludeExamples: false,
      shouldIncludeLorebook: false,
    })
    expect(groupCtx).not.toBeNull()
    expect(groupCtx!.source).toBe('lucky-gemini-runtime')
    expect(groupCtx!.hasGroupOverride).toBe(true)
    expect(groupCtx!.personaName).not.toBe('莉莉娅')
    expect(groupCtx!.systemPrompt).not.toContain('# 对话示例')
    expect(groupCtx!.systemPrompt).not.toContain('# 世界知识')

    await app.dispose()
  })

  it('2. executeLurkScan drains hasUnreadInActive when an explicit @-mention arrives while a lurk scan is in flight', async () => {
    const app = await createTestApp()
    let releaseFirstCall: (() => void) | undefined
    const capturedPrompts: string[] = []
    let callCount = 0

    const mockExecutor: AgyExecutor = {
      async run(req) {
        callCount++
        capturedPrompts.push(req.prompt)
        if (callCount === 1) {
          // Hold the lurking scan in flight until the explicit @-mention arrives
          await new Promise<void>((resolve) => {
            releaseFirstCall = resolve
          })
          return { text: '[[silent]]', model: 'mock', durationMs: 10, raw: {} }
        }
        return { text: '收到你的艾特啦！', model: 'mock', durationMs: 10, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    let handlerRef: GroupChatHandler | undefined
    const config = LuckyGemini.Config({
      chat: { cooldownMs: 0, multiBubbleDelayMs: 0 },
      presence: {
        enabled: true,
        lurkTickIntervalSec: 3600,
        lurkBaseScanProbability: 1.0,
        lurkMaxScanProbability: 1.0,
        circadianProfile: 'uniform',
        activeDebounceMs: 0,
      },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        rng: () => 0.01,
        onRuntimeReady: ({ chatHandler }) => {
          handlerRef = chatHandler
        },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 60))

    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })
    const groupId = '70701'

    // Seed an ordinary lurking message so the lurking scan runs
    await bot.receive('大家晚上吃什么', { guildId: groupId, userId: 'u1', name: '阿哲' })

    // Start lurk scan (blocks inside mockExecutor call #1)
    const lurkPromise = handlerRef!.runLurkTick(Date.now() + 1000)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(callCount).toBe(1)

    // While lurk scan holds busyScopes, an explicit @-mention arrives!
    await bot.receive('<at id="99999"/> 快出来帮我看看这个', {
      guildId: groupId,
      userId: 'u2',
      name: '小林',
    })

    // Release the in-flight lurk scan -> its finally block must drain hasUnreadInActive!
    releaseFirstCall?.()
    await lurkPromise
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(callCount).toBe(2)
    expect(bot.sent.some((msg) => msg.content.includes('收到你的艾特啦！'))).toBe(true)

    await app.dispose()
  })

  it('3. actions.isSilent suppresses stray spoken bubbles in autonomous scan', async () => {
    const app = await createTestApp()
    const mockExecutor: AgyExecutor = {
      async run() {
        return {
          text: '本来想说点什么但是还是算了 [[silent]]',
          model: 'mock',
          durationMs: 5,
          raw: {},
        }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    let handlerRef: GroupChatHandler | undefined
    const config = LuckyGemini.Config({
      chat: { cooldownMs: 0, multiBubbleDelayMs: 0 },
      presence: {
        enabled: true,
        lurkTickIntervalSec: 3600,
        lurkBaseScanProbability: 1.0,
        lurkMaxScanProbability: 1.0,
        circadianProfile: 'uniform',
        activeDebounceMs: 0,
      },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        rng: () => 0.01,
        onRuntimeReady: ({ chatHandler }) => {
          handlerRef = chatHandler
        },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 60))

    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })
    await bot.receive('普通闲聊一句', { guildId: '70702', userId: 'u1', name: '阿哲' })

    const tick = await handlerRef!.runLurkTick(Date.now() + 1000)
    expect(tick[0].outcome.hasExecuted).toBe(true)
    expect(tick[0].outcome.hasSpoken).toBe(false)
    expect(bot.sent.length).toBe(0)

    await app.dispose()
  })

  it('4. OpenAIBridgeServer handles real Node HTTP POST on port 0 without premature abort on Node >= 16', async () => {
    const observedAbortStates: boolean[] = []
    const mockExecutor: AgyExecutor = {
      async run(req) {
        observedAbortStates.push(Boolean(req.signal?.aborted))
        await new Promise((resolve) => setTimeout(resolve, 25))
        observedAbortStates.push(Boolean(req.signal?.aborted))
        return {
          text: 'Real HTTP POST succeeded!',
          model: req.model ?? 'gemini-4-neon-medium',
          usage: { input: 10, output: 5 },
          durationMs: 25,
          raw: {},
        }
      },
      async *stream(req) {
        observedAbortStates.push(Boolean(req.signal?.aborted))
        await new Promise((resolve) => setTimeout(resolve, 15))
        yield 'chunk-1'
        yield 'chunk-2'
      },
      async listModels() {
        return [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon' }]
      },
    }

    const server = new OpenAIBridgeServer(mockExecutor, {
      host: '127.0.0.1',
      port: 0,
      defaultModel: 'gemini-4-neon-medium',
    })
    const info = await server.start()
    try {
      const response = await fetch(`${info.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-4-neon-medium',
          messages: [{ role: 'user', content: 'ping over real TCP' }],
        }),
      })
      expect(response.status).toBe(200)
      const json = (await response.json()) as any
      expect(json.choices[0].message.content).toBe('Real HTTP POST succeeded!')
      expect(observedAbortStates).toEqual([false, false])

      // Also verify SSE streaming over real TCP does not abort after body read
      const sseRes = await fetch(`${info.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stream: true,
          messages: [{ role: 'user', content: 'stream over real TCP' }],
        }),
      })
      expect(sseRes.status).toBe(200)
      const sseBody = await sseRes.text()
      expect(sseBody).toContain('chunk-1')
      expect(sseBody).toContain('chunk-2')
      expect(sseBody).toContain('[DONE]')
    } finally {
      await server.stop()
    }
  })

  it('5. WorkspaceConfigManager writes and reads back consistently through a scope alias', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-ws-alias-'))
    cleanupDirs.push(dir)

    const config = LuckyGemini.Config({
      workspaces: {
        scopeAliases: [
          { alias: 'group:DEADBEEF000000000000000000000099', target: 'group:595858270' },
        ],
      },
    } as any)

    const workspaces = new WorkspaceConfigManager({ config, dataDir: dir, flushDebounceMs: 0 })
    await workspaces.load()

    workspaces.setGroupOverride('group:DEADBEEF000000000000000000000099', {
      presence: { lurkBaseScanProbability: 0.77 },
    })

    // Both alias and canonical target resolve the written override!
    expect(workspaces.getOverride('group:DEADBEEF000000000000000000000099')?.presence?.lurkBaseScanProbability).toBe(
      0.77,
    )
    expect(workspaces.getOverride('group:595858270')?.presence?.lurkBaseScanProbability).toBe(0.77)
    expect(workspaces.resolve('group:DEADBEEF000000000000000000000099').presence.lurkBaseScanProbability).toBe(0.77)

    // Unsetting & resetting through the alias also affects the canonical scope
    expect(
      workspaces.unsetGroupOverrideField(
        'group:DEADBEEF000000000000000000000099',
        'presence',
        'lurkBaseScanProbability',
      ),
    ).toBe(true)
    expect(workspaces.getOverride('group:595858270')).toBeUndefined()
  })

  it('6. GroupMemoryManager.promoteProfileToGlobal strips groupNick under privacy guard and archives superseded nicknames into aliases', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-prof-alias-'))
    cleanupDirs.push(dir)

    // With default privacy guard ON: groupNick is isolated per group and superseded userNick is archived
    const safeMemory = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      config: { extractionMode: 'heuristic' },
    })

    await safeMemory.upsertMemberProfile('group:A', '10086', {
      userNick: '旧昵称',
      groupNick: 'A群专属名片',
      displayName: 'A群专属名片',
      familiarity: 80,
      interactionCount: 30,
    })
    const safeFirst = await safeMemory.promoteProfileToGlobal('group:A', '10086')
    expect(safeFirst?.groupNick).toBeUndefined()
    expect(safeFirst?.displayName).toBe('旧昵称')

    await safeMemory.upsertMemberProfile('group:B', '10086', {
      userNick: '新昵称',
      groupNick: 'B群专属名片',
      displayName: 'B群专属名片',
      familiarity: 85,
      interactionCount: 35,
    })
    const safeSecond = await safeMemory.promoteProfileToGlobal('group:B', '10086')
    expect(safeSecond?.groupNick).toBeUndefined()
    expect(safeSecond?.userNick).toBe('新昵称')
    expect(safeSecond?.aliases).toContain('旧昵称')

    // With privacy guard explicitly OFF: legacy groupNick archiving into aliases still works
    const legacyDir = await mkdtemp(join(tmpdir(), 'lg-prof-alias-legacy-'))
    cleanupDirs.push(legacyDir)
    const legacyMemory = new GroupMemoryManager({
      dataDir: legacyDir,
      flushDebounceMs: 0,
      config: { extractionMode: 'heuristic', globalPrivacyGuardEnabled: false },
    })

    await legacyMemory.upsertMemberProfile('group:A', '10086', {
      userNick: '星辰',
      groupNick: '老群名片',
      displayName: '老群名片',
      familiarity: 80,
      interactionCount: 30,
    })
    const first = await legacyMemory.promoteProfileToGlobal('group:A', '10086')
    expect(first?.groupNick).toBe('老群名片')

    await legacyMemory.upsertMemberProfile('group:B', '10086', {
      userNick: '星辰',
      groupNick: '新群名片',
      displayName: '新群名片',
      familiarity: 85,
      interactionCount: 35,
    })
    const second = await legacyMemory.promoteProfileToGlobal('group:B', '10086')
    expect(second?.groupNick).toBe('新群名片')
    expect(second?.aliases).toContain('老群名片')
  })

  it('7. retrieveGroupMemories boosts CJK >= 3 char entity substring matches', () => {
    const now = 1_700_000_000_000
    const makeNode = (id: string, summary: string, entities: string[]): MemoryNode => ({
      id,
      groupId: 'group:cjk',
      type: 'fact',
      summary,
      gist: summary,
      participants: ['u1'],
      participantNames: ['阿哲'],
      entities,
      importance: 6,
      emotionalValence: 0.1,
      emotionalArousal: 0.2,
      stabilityHours: 200,
      createdAt: now - 3_600_000,
      lastRecalledAt: now - 3_600_000,
      recallCount: 1,
      isPinned: false,
      relatedIds: [],
    })

    const state: GroupMemoryState = {
      version: 1,
      groupId: 'group:cjk',
      workingBuffer: [],
      unconsolidatedCount: 0,
      lastConsolidatedAt: now,
      memories: [
        makeNode('m-entity', '小周加入了新成立的研究团队', ['人工智能实验室']),
        makeNode('m-other', '小周昨天去楼下买了早餐', ['便利店早餐']),
      ],
      archivedMemories: [],
      profiles: {},
      groupCulture: [],
    }

    const recalled = retrieveGroupMemories({
      state,
      queryText: '听说人工智能实验室最近发了新论文',
      activeUserIds: [],
      config: DEFAULT_MEMORY_CONFIG,
      nowMs: now,
    })

    expect(recalled.vivid.length).toBeGreaterThanOrEqual(1)
    expect(recalled.vivid[0].memory.id).toBe('m-entity')
    expect(recalled.vivid[0].score).toBeGreaterThan(0.2)
  })

  it('8. Transparently migrates legacy JSON fields (pinned -> isPinned, antiAiCliché -> shouldAvoidAiCliche)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-legacy-mig-'))
    cleanupDirs.push(dir)

    // 8a. Legacy MemoryStore file with `pinned: true`
    const groupId = 'group:legacy'
    const groupsDir = join(dir, 'memory', 'groups')
    await mkdir(groupsDir, { recursive: true })
    const encodedName = `${Buffer.from(groupId, 'utf8').toString('base64url')}.json`
    const legacyState = {
      version: 1,
      groupId,
      workingBuffer: [],
      unconsolidatedCount: 0,
      lastConsolidatedAt: 0,
      memories: [
        {
          id: 'legacy-1',
          groupId,
          type: 'fact',
          summary: '旧版本固定记忆',
          gist: '旧版本固定记忆',
          participants: [],
          participantNames: [],
          entities: [],
          importance: 8,
          emotionalValence: 0,
          emotionalArousal: 0.2,
          stabilityHours: 200,
          createdAt: 1_700_000_000_000,
          lastRecalledAt: 1_700_000_000_000,
          recallCount: 1,
          pinned: true,
          relatedIds: [],
        },
      ],
      archivedMemories: [],
      profiles: {},
      groupCulture: [],
    }
    await writeFile(join(groupsDir, encodedName), JSON.stringify(legacyState), 'utf8')

    const store = new MemoryStore(dir, 0)
    const loaded = await store.load(groupId)
    expect(loaded.memories[0].isPinned).toBe(true)
    expect('pinned' in (loaded.memories[0] as unknown as Record<string, unknown>)).toBe(false)

    // Flushed JSON must only contain standardized `isPinned`, never legacy `pinned`
    await store.flushAll()
    const persistedRaw = JSON.parse(await readFile(join(groupsDir, encodedName), 'utf8'))
    expect(persistedRaw.memories[0].isPinned).toBe(true)
    expect(persistedRaw.memories[0].pinned).toBeUndefined()

    // 8b. Legacy `antiAiCliché` -> `shouldAvoidAiCliche` in normalizeStylePartial & WorkspaceConfigManager
    const migratedStyle = normalizeStylePartial({ name: '旧风', antiAiCliché: false })
    expect(migratedStyle.wasMigrated).toBe(true)
    expect(migratedStyle.style?.shouldAvoidAiCliche).toBe(false)
    expect('antiAiCliché' in (migratedStyle.style as Record<string, unknown>)).toBe(false)

    const wsDir = join(dir, 'workspaces')
    await mkdir(wsDir, { recursive: true })
    await writeFile(
      join(wsDir, 'groups.json'),
      JSON.stringify({
        version: 1,
        groups: {
          'group:legacy-ws': {
            scopeId: 'group:legacy-ws',
            style: { antiAiCliché: false },
            updatedAt: 1_700_000_000_000,
          },
        },
      }),
      'utf8',
    )
    const workspaces = new WorkspaceConfigManager({
      config: LuckyGemini.Config(undefined),
      dataDir: dir,
      flushDebounceMs: 0,
    })
    await workspaces.load()
    expect(workspaces.resolve('group:legacy-ws').style.shouldAvoidAiCliche).toBe(false)
    await workspaces.flush()
    const persistedWs = JSON.parse(await readFile(join(wsDir, 'groups.json'), 'utf8'))
    expect(persistedWs.groups['group:legacy-ws'].style.shouldAvoidAiCliche).toBe(false)
    expect(persistedWs.groups['group:legacy-ws'].style.antiAiCliché).toBeUndefined()
  })

  it('9. AgyAiProviderService wraps media staging errors & malformed JSON in LuckyAiError and WebUI routes guard bad inputs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-guards-'))
    cleanupDirs.push(dir)

    const app = await createTestApp()
    const mockDriver: AgyExecutor = {
      async run() {
        return { text: 'ok', model: 'mock', durationMs: 5, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }
    const failingStager = {
      stage: vi.fn(async () => {
        throw new Error('disk full while staging')
      }),
    }

    const service = new AgyAiProviderService(app.ctx, {
      driver: mockDriver,
      state: { serviceName: 'agy-cli', defaultModel: 'mock', models: ['mock'] },
      mediaStager: failingStager as any,
    })

    await expect(
      service.chat([
        { role: 'user', content: [{ type: 'image', url: 'https://example.com/a.png' }] },
      ]),
    ).rejects.toBeInstanceOf(LuckyAiError)
    expect(service.stats.get('agy-cli')?.failures).toBe(1)

    await expect(
      service.request(undefined, 'chat/completions', { method: 'POST', body: '{bad-json' }),
    ).rejects.toMatchObject({ kind: 'request', status: 400 })

    // WebUI route boundary checks
    const memory = new GroupMemoryManager({ dataDir: dir, flushDebounceMs: 0 })
    const clearScopeCaches = vi.fn()
    const handler = createLuckyGeminiWebUiHandler({
      provider: service,
      lorebook: new LorebookEngine(),
      memory,
      stickers: new StickerManager(dir),
      getChatHandler: () => ({ clearScopeCaches }),
      runtime: { config: LuckyGemini.Config(undefined), filePresets: new Map() },
      getDataDir: async () => dir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 0 }),
    })

    // Missing workspaces -> 503
    expect(
      (await handler.fetch(new Request('http://localhost/api/luckygemini/workspaces/detail?scopeId=group:1'))).status,
    ).toBe(503)

    // Missing groupId/memoryId on /memories/pin & /memories/forget -> 400
    expect(
      (
        await handler.fetch(
          new Request('http://localhost/api/luckygemini/memories/pin', {
            method: 'POST',
            body: JSON.stringify({ groupId: '  ', memoryId: '' }),
          }),
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await handler.fetch(
          new Request('http://localhost/api/luckygemini/memories/forget', {
            method: 'POST',
            body: JSON.stringify({ groupId: 'group:1' }),
          }),
        )
      ).status,
    ).toBe(400)

    // Malformed % encoding on sticker file & delete -> 400
    expect(
      (await handler.fetch(new Request('http://localhost/api/luckygemini/stickers/file/%E0%A4%A'))).status,
    ).toBe(400)
    expect(
      (
        await handler.fetch(
          new Request('http://localhost/api/luckygemini/stickers/%E0%A4%A', { method: 'DELETE' }),
        )
      ).status,
    ).toBe(400)

    // Non-numeric importance/familiarity does not produce NaN
    const addRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories/add', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:nan', summary: '测试非数字重要度', importance: 'abc' }),
      }),
    )
    const addJson = (await addRes.json()) as any
    expect(addJson.data.memory.importance).toBe(8)

    // Cascade delete calls chatHandler.clearScopeCaches
    await handler.fetch(
      new Request('http://localhost/api/luckygemini/groups/delete', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:nan' }),
      }),
    )
    expect(clearScopeCaches).toHaveBeenCalledWith('group:nan')

    await app.dispose()
  })
})
