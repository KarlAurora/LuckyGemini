import { describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import { OpenAIBridgeServer } from '../src/bridge/openai-server.js'

describe('OpenAIBridgeServer', () => {
  const mockDriver: AgyExecutor = {
    async run(req) {
      return {
        text: `ANSWER(${req.model ?? 'default'}): ${req.prompt}`,
        model: req.model ?? 'gemini-4-neon-medium',
        usage: { input: 15, output: 8, total: 23 },
        durationMs: 12,
        raw: {},
      }
    },
    async *stream() {
      yield '你好，'
      yield '世界！'
    },
    async listModels() {
      return [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }]
    },
  }

  it('serves /health, /v1/models, non-streaming and SSE streaming /v1/chat/completions with Bearer auth', async () => {
    const server = new OpenAIBridgeServer(mockDriver, {
      host: '127.0.0.1',
      port: 18790,
      apiKey: 'secret-token',
    })

    // GET /health (public)
    const healthRes = await server.fetch(new Request('http://127.0.0.1:18790/health'))
    expect(healthRes.status).toBe(200)

    // Missing auth -> 401
    const unauth = await server.fetch(new Request('http://127.0.0.1:18790/v1/models'))
    expect(unauth.status).toBe(401)

    // GET /v1/models
    const modelsRes = await server.fetch(
      new Request('http://127.0.0.1:18790/v1/models', {
        headers: { Authorization: 'Bearer secret-token' },
      }),
    )
    expect(modelsRes.status).toBe(200)
    const modelsJson = (await modelsRes.json()) as any
    expect(modelsJson.data[0].id).toBe('gemini-4-neon-medium')

    // POST /v1/chat/completions (non-streaming)
    const chatRes = await server.fetch(
      new Request('http://127.0.0.1:18790/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gemini-4-neon-medium',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      }),
    )
    expect(chatRes.status).toBe(200)
    const chatJson = (await chatRes.json()) as any
    expect(chatJson.choices[0].message.content).toBe('ANSWER(gemini-4-neon-medium): ping')
    expect(chatJson.usage.total_tokens).toBe(23)

    // POST /v1/chat/completions (SSE streaming)
    const streamRes = await server.fetch(
      new Request('http://127.0.0.1:18790/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gemini-4-neon-medium',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
    )
    expect(streamRes.status).toBe(200)
    const sseText = await streamRes.text()
    expect(sseText).toContain('你好，')
    expect(sseText).toContain('世界！')
    expect(sseText).toContain('data: [DONE]')
  })
})
