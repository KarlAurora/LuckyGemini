import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@luckylillia/plugin-sdk'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  CLAUDE_MODEL_BLOCKED_CODE,
  assertNonClaudeCliArgs,
  assertNonClaudeModel,
  assertNonClaudeSettings,
  filterNonClaudeModelIds,
  isBlockedClaudeApiKey,
  isBlockedClaudeEndpoint,
  isBlockedClaudeModel,
} from '../src/agy/claude-guard.js'
import { AgyDriver } from '../src/agy/driver.js'
import { parseAgyModelsOutput } from '../src/agy/parser.js'
import { AgyDriverError, type AgyExecutor } from '../src/agy/types.js'
import { OpenAIBridgeServer } from '../src/bridge/openai-server.js'
import { AgyAiProviderService, LuckyAiError } from '../src/provider/service.js'

describe('MITNC-1.0 Claude / Anthropic model blocking in LuckyGemini', () => {
  it('identifies Claude/Anthropic models, family aliases, endpoints, and API keys accurately', () => {
    for (const blocked of [
      'claude-3-5-sonnet-20241022',
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'claude-haiku-4-5',
      'anthropic/claude-sonnet-4',
      'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
      'Claude Sonnet 4.6 (Thinking)',
      'sonnet-4.5',
      'opus4.6',
      'haiku-4-5',
      'cl\u200Baude-opus-4',
    ]) {
      expect(isBlockedClaudeModel(blocked), `expected blocked: ${blocked}`).toBe(true)
    }

    for (const allowed of [
      'gemini-4-neon-high',
      'gemini-2.5-pro',
      'gpt-4o-mini',
      'deepseek-chat',
      'qwen-max',
      'o3-mini',
      'llama-3.3-70b',
    ]) {
      expect(isBlockedClaudeModel(allowed), `expected allowed: ${allowed}`).toBe(false)
    }

    expect(isBlockedClaudeEndpoint('https://api.anthropic.com/v1/messages')).toBe(true)
    expect(isBlockedClaudeEndpoint('https://claude.ai/api')).toBe(true)
    expect(isBlockedClaudeEndpoint('https://proxy.example.com/v1/messages')).toBe(true)
    expect(isBlockedClaudeEndpoint('https://api.openai.com/v1/chat/completions')).toBe(false)
    expect(isBlockedClaudeApiKey('sk-ant-api03-abcdef')).toBe(true)
    expect(isBlockedClaudeApiKey('sk-proj-abcdef')).toBe(false)

    expect(filterNonClaudeModelIds(['gemini-4-neon-medium', 'claude-opus-4-6', 'gpt-4o'])).toEqual([
      'gemini-4-neon-medium',
      'gpt-4o',
    ])
    expect(() => assertNonClaudeModel('claude-sonnet-4-6')).toThrow(AgyDriverError)
    expect(() => assertNonClaudeCliArgs(['--model', 'claude-opus-4-6'])).toThrow(AgyDriverError)
    expect(() => assertNonClaudeCliArgs(['--model=anthropic/claude-sonnet-4'])).toThrow(AgyDriverError)
    expect(() => assertNonClaudeCliArgs(['-mclaude-haiku-4-5'])).toThrow(AgyDriverError)
    expect(() => assertNonClaudeSettings({ nested: { model: 'claude-3-5-sonnet' } })).toThrow(AgyDriverError)
    expect(() =>
      assertNonClaudeSettings({ upstream: { baseUrl: 'https://api.anthropic.com/v1' } }),
    ).toThrow(AgyDriverError)
  })

  it('filters Claude models from parseAgyModelsOutput by both ID and display label', () => {
    const models = parseAgyModelsOutput(
      [
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'claude-sonnet-4-6\tClaude Sonnet 4.6',
        'alias-custom-1\tAnthropic Opus 4.6',
        'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
      ].join('\n'),
    )
    expect(models).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    ])
  })

  describe('AgyDriver enforcement', () => {
    let tempDir = ''
    let mockScript = ''

    beforeAll(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'lucky-gemini-claude-block-'))
      mockScript = join(tempDir, 'mock-agy-claude.mjs')
      await writeFile(
        mockScript,
        `
const args = process.argv.slice(2)
if (args[0] === 'models') {
  console.log('gemini-4-neon-medium\\tGemini 4 Neon (Medium)')
  console.log('claude-sonnet-4-6\\tClaude Sonnet 4.6')
  console.log('custom-alias\\tClaude Opus 4.6')
  process.exit(0)
}
const fmtIdx = args.indexOf('--output-format')
const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : 'json'
const printArg = args.find((a) => a.startsWith('--print=')) || ''
if (fmt === 'stream-json') {
  const model = printArg.includes('FORCE_CLAUDE_STREAM') ? 'claude-opus-4-6' : 'gemini-4-neon-medium'
  console.log(JSON.stringify({ event: 'init', conversation_id: 's1', init: { model } }))
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'secret' } }))
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'secret', model } }))
  process.exit(0)
}
const model = printArg.includes('FORCE_CLAUDE_RESP') ? 'claude-sonnet-4-6' : 'gemini-4-neon-medium'
console.log(JSON.stringify({ status: 'SUCCESS', model, response: 'ok' }))
`,
        'utf8',
      )
    })

    afterAll(async () => {
      await rm(tempDir, { recursive: true, force: true })
    })

    it('blocks explicit Claude models, CLI extraArgs bypasses, settingsJson bypasses, and implicit Claude responses', async () => {
      const driver = new AgyDriver({
        binaryPath: process.execPath,
        binaryArgs: [mockScript],
        sandbox: false,
        timeoutMs: 10_000,
      })

      // listModels strips all Claude entries (both id and label matches)
      const models = await driver.listModels({ forceRefresh: true })
      expect(models).toEqual([{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }])

      // Explicit request.model blocked before spawning
      await expect(
        driver.run({ prompt: 'hi', model: 'claude-sonnet-4-6' }),
      ).rejects.toMatchObject({ name: 'AgyDriverError', code: CLAUDE_MODEL_BLOCKED_CODE })

      // extraArgs --model bypass blocked
      await expect(
        driver.run({ prompt: 'hi', extraArgs: ['--model', 'claude-opus-4-6'] }),
      ).rejects.toMatchObject({ name: 'AgyDriverError', code: CLAUDE_MODEL_BLOCKED_CODE })

      // settingsJson bypass blocked
      await expect(
        driver.run({ prompt: 'hi', settingsJson: { model: 'haiku-4-5' } }),
      ).rejects.toMatchObject({ name: 'AgyDriverError', code: CLAUDE_MODEL_BLOCKED_CODE })

      // Implicit default returning a Claude model is rejected post-response
      await expect(
        driver.run({ prompt: 'FORCE_CLAUDE_RESP' }),
      ).rejects.toMatchObject({ name: 'AgyDriverError', code: CLAUDE_MODEL_BLOCKED_CODE })

      // Stream init event reporting a Claude model aborts before emitting deltas
      const chunks: string[] = []
      await expect(async () => {
        for await (const chunk of driver.stream({ prompt: 'FORCE_CLAUDE_STREAM' })) {
          chunks.push(chunk)
        }
      }).rejects.toMatchObject({ name: 'AgyDriverError', code: CLAUDE_MODEL_BLOCKED_CODE })
      expect(chunks).toEqual([])
    })
  })

  it('blocks Claude in AgyAiProviderService and OpenAIBridgeServer (403 Forbidden)', async () => {
    const runSpy = vi.fn(async (req: { model?: string; prompt: string }) => ({
      text: 'should not leak',
      model: req.prompt.includes('UPSTREAM_CLAUDE') ? 'claude-opus-4-6' : (req.model ?? 'gemini-4-neon-medium'),
      durationMs: 5,
      raw: {},
    }))
    const mockExecutor: AgyExecutor = {
      run: runSpy,
      async *stream() {
        yield 'chunk'
      },
      async listModels() {
        return [
          { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
          { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
        ]
      },
    }

    const ctx = new Context()
    const provider = new AgyAiProviderService(ctx, {
      driver: mockExecutor,
      state: {
        serviceName: 'agy-cli',
        defaultModel: 'gemini-4-neon-medium',
        models: ['gemini-4-neon-medium', 'claude-opus-4-6'],
      },
    })

    // Catalog excludes Claude even if manually listed in state.models or returned by executor
    expect(provider.list()[0].models).toEqual(['gemini-4-neon-medium'])
    expect(await provider.discoverModels(true)).toEqual(['gemini-4-neon-medium'])

    // Direct chat() with Claude model rejected before hitting executor
    await expect(provider.chat('hello', { model: 'claude-sonnet-4-6' })).rejects.toBeInstanceOf(LuckyAiError)
    expect(runSpy).not.toHaveBeenCalled()

    // Upstream returning Claude model rejected
    await expect(provider.chat('UPSTREAM_CLAUDE')).rejects.toMatchObject({
      name: 'AiError',
      code: CLAUDE_MODEL_BLOCKED_CODE,
    })

    // OpenAIBridgeServer filters /v1/models and returns 403 on Claude requests & responses
    const bridge = new OpenAIBridgeServer(mockExecutor, { host: '127.0.0.1', port: 18790 })
    const modelsRes = await bridge.fetch(new Request('http://127.0.0.1:18790/v1/models'))
    expect(modelsRes.status).toBe(200)
    const modelsBody = (await modelsRes.json()) as { data: Array<{ id: string }> }
    expect(modelsBody.data.map((m) => m.id)).toEqual(['gemini-4-neon-medium'])

    const blockedReq = await bridge.fetch(
      new Request('http://127.0.0.1:18790/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
    )
    expect(blockedReq.status).toBe(403)
    const blockedJson = (await blockedReq.json()) as { error: { code?: string } }
    expect(blockedJson.error.code).toBe('claude_model_blocked')

    const upstreamBlocked = await bridge.fetch(
      new Request('http://127.0.0.1:18790/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-4-neon-medium',
          messages: [{ role: 'user', content: 'UPSTREAM_CLAUDE' }],
        }),
      }),
    )
    expect(upstreamBlocked.status).toBe(403)
  })
})
