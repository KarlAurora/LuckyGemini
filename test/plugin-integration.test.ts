import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import * as LuckyGemini from '../src/index.js'

describe('LuckyGemini LuckyLilliaBot end-to-end integration', () => {
  it('provides native ctx.ai, observes group chat, injects lorebook & memory, and executes lg commands', async () => {
    const app = await createTestApp()
    const capturedPrompts: string[] = []

    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedPrompts.push(req.prompt)
        return {
          text: '收到啦，我记得月影冷萃是用星尘豆做的！',
          model: req.model || 'gemini-4-neon-medium',
          usage: { input: 50, output: 18 },
          durationMs: 15,
          raw: { ok: true },
        }
      },
      async *stream() {
        yield '流式'
        yield '回复'
      },
      async listModels() {
        return [
          { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
          { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        ]
      },
    }

    const config = LuckyGemini.Config({
      agy: {
        serviceName: 'agy-cli',
        defaultModel: 'gemini-4-neon-medium',
        models: ['gemini-4-neon-medium', 'gemini-4-neon-high'],
      },
      chat: {
        passiveReplyProbability: 0,
        cooldownMs: 0,
      },
      lorebook: {
        enabled: true,
        inlineEntries: [
          {
            comment: '月影冷萃',
            keys: ['月影冷萃'],
            secondaryKeys: [],
            content: '月影冷萃是星光咖啡馆的招牌冷萃，用星尘豆冲泡。',
            constant: false,
            order: 150,
            position: 'before_char',
            depth: 4,
            probability: 100,
            useRegex: false,
            enabled: true,
          },
        ],
      },
      memory: {
        enabled: true,
        extractionMode: 'heuristic',
        consolidateThreshold: 50,
      },
    } as any)

    // Register plugin with mock executor injected
    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor: mockExecutor }))
    await new Promise((r) => setTimeout(r, 80))

    // 1. Verify native ctx.ai service works for other LuckyLilliaBot plugins
    expect(app.ctx.ai).toBeDefined()
    expect(app.ctx.ai.list()[0].name).toBe('agy-cli')
    const aiReply = await app.ctx.ai.chat('测试直连 ctx.ai')
    expect(aiReply.ai).toBe('agy-cli')
    expect(aiReply.text).toContain('月影冷萃')

    const streamedParts: string[] = []
    for await (const chunk of app.ctx.ai.stream('测试流式')) {
      streamedParts.push(chunk)
    }
    expect(streamedParts.join('')).toBe('流式回复')

    // 2. Test group chat observation + lorebook + memory + commands via TestBot
    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })
    app.commands.owners.push('10001')

    // Silent observation (no mention -> bot observes but does not reply)
    const silentReplies = await bot.receive('我超喜欢喝月影冷萃和听爵士乐', {
      guildId: '88888',
      userId: '10001',
      name: '小林',
    })
    expect(silentReplies).toEqual([])

    // Run consolidation via command
    const consolidateOut = await bot.receive('/lg memory consolidate', {
      guildId: '88888',
      userId: '10001',
      name: '小林',
    })
    expect(consolidateOut.join('\n')).toContain('记忆提炼完成')

    // Mention bot by persona name -> triggers reply with lorebook + recalled memory!
    const chatReplies = await bot.receive('莉莉娅，帮我推荐一杯月影冷萃吧', {
      guildId: '88888',
      userId: '10001',
      name: '小林',
    })
    expect(chatReplies.length).toBe(1)
    expect(chatReplies[0]).toContain('星尘豆')

    const lastPrompt = capturedPrompts[capturedPrompts.length - 1]
    expect(lastPrompt).toContain('月影冷萃是星光咖啡馆的招牌冷萃')
    expect(lastPrompt).toContain('小林')
    expect(lastPrompt).toContain('清晰记忆')

    // Test status, persona switch, style switch, lore test, and models commands
    const statusOut = await bot.receive('/lg status', { guildId: '88888', userId: '10001', name: '小林' })
    expect(statusOut.join('\n')).toContain('agy-cli')

    const modelsOut = await bot.receive('/lg models', { guildId: '88888', userId: '10001', name: '小林' })
    expect(modelsOut.join('\n')).toContain('gemini-4-neon-high')

    const styleOut = await bot.receive('/lg style witty', { guildId: '88888', userId: '10001', name: '小林' })
    expect(styleOut.join('\n')).toContain('毒舌吐槽风')

    const loreTestOut = await bot.receive('/lg lore test 月影冷萃', {
      guildId: '88888',
      userId: '10001',
      name: '小林',
    })
    expect(loreTestOut.join('\n')).toContain('触发 1 条词条')

    await app.dispose()
  })
})
