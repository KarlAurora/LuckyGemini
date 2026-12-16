import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import { AffectManager } from '../src/bot/affect.js'
import { resolveSessionIdentity } from '../src/bot/identity.js'
import { isGroupAllowedForScope } from '../src/bot/session-scope.js'
import { StickerManager } from '../src/bot/stickers.js'
import { OpenAIBridgeServer } from '../src/bridge/openai-server.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { normalizeLoreEntry } from '../src/lorebook/loader.js'
import { selectDashStreams } from '../src/media/bilibili.js'
import { GroupMemoryManager } from '../src/memory/manager.js'
import { DEFAULT_PERSONA, DEFAULT_STYLE } from '../src/persona/presets.js'
import { assembleChatPrompt } from '../src/prompt/assembler.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Stage 3 code review P0 regression tests', () => {
  it('P0-3: expands {{outlet::Name}} macros in place and falls back unreferenced outlet entries to 补充设定', () => {
    const lorebook = new LorebookEngine()
    lorebook.registerBook({
      id: 'outlets',
      name: 'Outlet Book',
      entries: [
        normalizeLoreEntry(
          {
            uid: 'o1',
            comment: 'Referenced Outlet',
            key: ['魔法'],
            content: '这里是 {{char}} 的秘密学院规则',
            order: 100,
            position: 'outlet',
            outletName: 'AcademyRules',
          },
          'outlets',
          'o1',
        ),
        normalizeLoreEntry(
          {
            uid: 'o2',
            comment: 'Unreferenced Outlet',
            key: ['魔法'],
            content: '未被直接引用的补充背景',
            order: 90,
            position: 'outlet',
            outletName: 'ExtraNote',
          },
          'outlets',
          'o2',
        ),
      ],
    })

    const lore = lorebook.scan({ messages: ['今天聊聊魔法吧'], dryRun: true })
    const assembled = assembleChatPrompt({
      persona: {
        ...DEFAULT_PERSONA,
        name: '小星',
        scenario: '当前场景：{{outlet::AcademyRules}}',
      },
      style: DEFAULT_STYLE,
      lore,
      workingMessages: [],
      triggerMessage: { userId: 'u1', userName: '测试', content: '聊聊魔法', timestamp: Date.now() },
    })

    expect(assembled.prompt).toContain('当前场景：这里是 小星 的秘密学院规则')
    expect(assembled.prompt).toContain('# 补充设定')
    expect(assembled.prompt).toContain('未被直接引用的补充背景')
    // Referenced outlet must not be duplicated into 补充设定
    expect(assembled.prompt.split('这里是 小星 的秘密学院规则')).toHaveLength(2)
  })

  it('P0-1: StickerManager enters read-only mode on corrupted index.json and blocks mutations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-stk-corrupt-'))
    cleanupDirs.push(dir)

    const stickersDir = join(dir, 'stickers')
    await mkdir(stickersDir, { recursive: true })
    await writeFile(join(stickersDir, 'index.json'), '{ corrupted json', 'utf8')

    const stickers = new StickerManager(dir)
    expect(await stickers.list()).toEqual([])
    expect(stickers.isReadOnlyMode).toBe(true)

    await expect(
      stickers.addFromBytes({ bytes: TINY_PNG, name: 'test' }),
    ).rejects.toThrow(/只读保护模式/)
    await expect(stickers.remove('stk_any')).rejects.toThrow(/只读保护模式/)
  })

  it('P0-2: selectDashStreams falls back to lowest-bitrate streams when every pair exceeds maxBytes', () => {
    const selected = selectDashStreams(
      {
        video: [
          { id: 80, height: 1080, codecid: 7, bandwidth: 5_000_000, baseUrl: 'https://cdn/1080.m4s' },
          { id: 32, height: 480, codecid: 7, bandwidth: 800_000, baseUrl: 'https://cdn/480.m4s' },
          { id: 16, height: 360, codecid: 7, bandwidth: 300_000, baseUrl: 'https://cdn/360.m4s' },
        ],
        audio: [
          { id: 30280, bandwidth: 192_000, baseUrl: 'https://cdn/audio-hi.m4s' },
          { id: 30216, bandwidth: 64_000, baseUrl: 'https://cdn/audio-lo.m4s' },
        ],
      },
      1080,
      10_000, // Tiny budget that every stream pair exceeds
      120,
    )

    expect(selected).toBeDefined()
    expect(selected!.video.id).toBe(16)
    expect(selected!.audio.id).toBe(30216)
  })

  it('P0-4: OpenAIBridgeServer returns HTTP 413 cleanly when request body exceeds 4 MiB', async () => {
    const fakeExecutor: AgyExecutor = {
      run: async () => ({ text: 'ok', model: 'mock', durationMs: 1, raw: {} }),
      async *stream() {
        yield 'ok'
      },
      listModels: async () => [],
    }
    const bridge = new OpenAIBridgeServer(fakeExecutor, { host: '127.0.0.1', port: 0 })
    const { baseUrl } = await bridge.start()
    try {
      const oversizedPayload = JSON.stringify({
        model: 'mock',
        messages: [{ role: 'user', content: 'A'.repeat(4_500_000) }],
      })
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedPayload,
      })
      expect(response.status).toBe(413)
      const json = (await response.json()) as { error?: { type?: string } }
      expect(json.error?.type).toBe('invalid_request_error')
    } finally {
      await bridge.stop()
    }
  })

  it('P0-11b: resolveSessionIdentity keeps cached groupNick when userNick changes', async () => {
    const getGuildMember = vi.fn(async () => ({ nick: '群名片老王', user: { name: '老王旧昵称' } }))
    const baseSession = {
      isDirect: false,
      guildId: 'g-identity-keep',
      userId: 'u-identity-keep',
      bot: { platform: 'ntqq', getGuildMember },
      event: {
        user: { name: '老王旧昵称', nick: '老王旧昵称' },
        member: {},
      },
    } as any

    const first = await resolveSessionIdentity(baseSession, 'u-identity-keep', { nowMs: 1_000 })
    expect(first.groupNick).toBe('群名片老王')
    expect(getGuildMember).toHaveBeenCalledTimes(1)

    // User changes their account userNick while the next event omits member.nick
    const second = await resolveSessionIdentity(
      {
        ...baseSession,
        event: {
          user: { name: '老王新昵称', nick: '老王新昵称' },
          member: {},
        },
      },
      'u-identity-keep',
      { nowMs: 2_000 },
    )
    expect(second.userNick).toBe('老王新昵称')
    expect(second.groupNick).toBe('群名片老王')
    expect(getGuildMember).toHaveBeenCalledTimes(1)
  })

  it('P0-12: AffectManager read views do not mutate state and manual edits cancel in-flight reflections', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-affect-p012-'))
    cleanupDirs.push(dir)

    let releaseLlm!: (value: { text: string; model: string; durationMs: number; raw: Record<string, unknown> }) => void
    const deferredExecutor: AgyExecutor = {
      run: () =>
        new Promise((resolve) => {
          releaseLlm = resolve
        }),
      async *stream() {
        yield ''
      },
      listModels: async () => [],
    }

    const memory = new GroupMemoryManager({ dataDir: dir, flushDebounceMs: 0 })
    await memory.addManualMemory({
      groupId: 'group:100',
      summary: '大家在群里聊了很久的猫猫话题',
      importance: 8,
      nowMs: 1_000,
    })

    const affect = new AffectManager({
      dataDir: dir,
      executor: deferredExecutor,
      config: { reflectionMode: 'llm' },
      flushDebounceMs: 0,
    })
    await affect.setManualAffect({ scopeId: 'group:100', mood: 90, interest: 85, nowMs: 1_000 })

    // Read-only future view must NOT mutate persisted state
    const futureView = await affect.getEffectiveView('group:100', 1_000 + 24 * 3_600_000)
    expect(futureView.groupMood).toBeLessThan(90)
    const exported = await affect.exportSnapshot(1_000)
    expect(exported.groups['group:100'].mood).toBe(90)
    expect(exported.groups['group:100'].updatedAt).toBe(1_000)

    // In-flight LLM reflection must be discarded if manual affect change happens mid-flight
    const reflectionPromise = affect.runMemoryReflectionCycle({
      memory,
      scopeId: 'group:100',
      nowMs: 2_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await affect.setManualAffect({ scopeId: 'group:100', mood: 30, interest: 25, nowMs: 3_000 })

    releaseLlm({
      text: JSON.stringify({
        thought: '过时的回忆',
        groupMoodDelta: 12,
        groupInterestDelta: 12,
        globalMoodDelta: 5,
        globalInterestDelta: 5,
      }),
      model: 'mock',
      durationMs: 1,
      raw: {},
    })
    const reflectionResult = await reflectionPromise
    expect(reflectionResult.hasReflected).toBe(false)

    const currentView = await affect.getEffectiveView('group:100', 3_000)
    expect(currentView.groupMood).toBe(30)
  })

  it('P0-11a: isGroupAllowedForScope enforces blockGroups on both canonical and raw IDs', () => {
    expect(
      isGroupAllowedForScope('canonical-g', 'raw-alias-g', {
        allowGroups: [],
        blockGroups: ['raw-alias-g'],
      }),
    ).toBe(false)
    expect(
      isGroupAllowedForScope('canonical-g', 'raw-alias-g', {
        allowGroups: [],
        blockGroups: ['canonical-g'],
      }),
    ).toBe(false)
    expect(
      isGroupAllowedForScope('canonical-g', 'raw-alias-g', {
        allowGroups: ['canonical-g'],
        blockGroups: [],
      }),
    ).toBe(true)
  })
})
