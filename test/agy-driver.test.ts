import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgyDriver } from '../src/agy/driver.js'
import {
  classifyAgyError,
  parseAgyJsonOutput,
  parseAgyModelsOutput,
  parseAgyStreamLine,
  StreamThinkingFilter,
} from '../src/agy/parser.js'
import { AgyDriverError } from '../src/agy/types.js'

describe('agy-cli parsers', () => {
  it('parses agy models tab-separated output', () => {
    const sample = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
    ].join('\n')

    const models = parseAgyModelsOutput(sample)
    expect(models).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
    ])
  })

  it('parses JSON response envelope with <think> block and usage', () => {
    const raw = JSON.stringify({
      status: 'SUCCESS',
      conversation_id: 'conv-123',
      model: 'gemini-4-neon-medium',
      response: '<think>internal reasoning</think>你好呀，今天过得怎么样？',
      usage: { input_tokens: 120, output_tokens: 45, thinking_tokens: 30, total_tokens: 195 },
    })

    const parsed = parseAgyJsonOutput(raw, 'fallback-model')
    expect(parsed.text).toBe('你好呀，今天过得怎么样？')
    expect(parsed.reasoning).toBe('internal reasoning')
    expect(parsed.conversationId).toBe('conv-123')
    expect(parsed.model).toBe('gemini-4-neon-medium')
    expect(parsed.usage).toEqual({ input: 120, output: 45, thinking: 30, total: 195 })
  })

  it('filters <think> tags cleanly across streamed chunks', () => {
    const filter = new StreamThinkingFilter()
    const chunks = ['<thi', 'nk>secret', ' plan</thi', 'nk>Hello ', 'world!']
    const visible = chunks.map((c) => filter.push(c)).join('') + filter.flush()
    expect(visible).toBe('Hello world!')
  })

  it('parses real agy stream-json NDJSON event envelopes and legacy type envelopes', () => {
    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: 'init',
          conversation_id: 'conv-1',
          init: { model: 'gemini-4-neon-medium', cwd: '/tmp' },
        }),
      ),
    ).toEqual({
      type: 'init',
      sessionId: 'conv-1',
      model: 'gemini-4-neon-medium',
    })
    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: 'step_update',
          step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' },
        }),
      ),
    ).toBeUndefined()
    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: 'step_update',
          step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '你好' },
        }),
      ),
    ).toEqual({
      type: 'delta',
      text: '你好',
      isCumulative: false,
    })
    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: 'result',
          result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '你好！' },
        }),
      ),
    ).toMatchObject({
      type: 'result',
      text: '你好！',
      conversationId: 'conv-1',
    })
    expect(parseAgyStreamLine(JSON.stringify({ type: 'error', message: 'rate limit' }))).toEqual({
      type: 'error',
      message: 'rate limit',
      code: undefined,
    })
  })

  it('classifies auth, quota, and ENOENT errors accurately', () => {
    expect(classifyAgyError({ stderr: 'authentication required', stdout: '', exitCode: 1 }).kind).toBe('auth')
    expect(classifyAgyError({ stderr: 'quota exhausted', stdout: '', exitCode: 1 }).kind).toBe('quota')
    expect(classifyAgyError({ stderr: '', stdout: '', spawnErrorCode: 'ENOENT' }).kind).toBe('config')
  })
})

describe('AgyDriver child process execution', () => {
  let tempDir = ''
  let mockScript = ''

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lucky-gemini-agy-test-'))
    mockScript = join(tempDir, 'mock-agy.mjs')
    await writeFile(
      mockScript,
      `
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'models') {
  console.log('Fetching available models...')
  console.log('gemini-4-neon-medium\\tGemini 4 Neon (Medium)')
  console.log('gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)')
  process.exit(0)
}
const printArg = args.find((a) => a.startsWith('--print='))
const promptText = printArg ? printArg.slice('--print='.length) : ''
if (!printArg) {
  console.error('Error: --print=<prompt> is required')
  process.exit(2)
}
const fmtIdx = args.indexOf('--output-format')
const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : 'text'
const modelIdx = args.indexOf('--model')
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-neon-medium'
if (promptText.includes('TRIGGER_AUTH_ERR')) {
  console.error('Error: authentication required, please login')
  process.exit(1)
}
if (promptText.includes('TRIGGER_SLOW')) {
  setTimeout(() => console.log('{}'), 5000)
} else if (fmt === 'stream-json') {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'sess-1', init: { model } }))
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } }))
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '<think>hmm</think>第一段' } }))
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '第二段' } }))
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'sess-1', status: 'SUCCESS', response: '第一段第二段', model } }))
} else {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    model,
    conversation_id: 'conv-mock-1',
    response: 'ECHO:' + promptText.trim(),
    usage: { input_tokens: 10, output_tokens: 5 }
  }))
}
`,
      'utf8',
    )
  })

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('executes run(), stream(), and listModels() over native stdio', async () => {
    const driver = new AgyDriver({
      binaryPath: process.execPath,
      binaryArgs: [mockScript],
      defaultModel: 'gemini-4-neon-medium',
      sandbox: false,
      timeoutMs: 10_000,
    })

    const models = await driver.listModels()
    expect(models.length).toBe(2)
    expect(models[0].id).toBe('gemini-4-neon-medium')

    const res = await driver.run({ prompt: '测试中文提示词' })
    expect(res.text).toBe('ECHO:测试中文提示词')
    expect(res.model).toBe('gemini-4-neon-medium')
    expect(res.conversationId).toBe('conv-mock-1')

    const chunks: string[] = []
    for await (const piece of driver.stream({ prompt: 'stream please' })) {
      chunks.push(piece)
    }
    expect(chunks.join('')).toBe('第一段第二段')
  })

  it('surfaces auth errors and timeouts cleanly as AgyDriverError', async () => {
    const driver = new AgyDriver({
      binaryPath: process.execPath,
      binaryArgs: [mockScript],
      sandbox: false,
      timeoutMs: 400,
    })

    await expect(driver.run({ prompt: 'TRIGGER_AUTH_ERR' })).rejects.toMatchObject({
      name: 'AgyDriverError',
      kind: 'auth',
    })

    await expect(driver.run({ prompt: 'TRIGGER_SLOW', timeoutMs: 250 })).rejects.toBeInstanceOf(
      AgyDriverError,
    )
  })
})
