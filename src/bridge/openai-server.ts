import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AgyExecutor } from '../agy/types.js'
import { formatChatMessagesForAgy } from '../prompt/assembler.js'

export interface OpenAIBridgeConfig {
  host: string
  port: number
  apiKey?: string
  defaultModel?: string
  /** Optional prompt decorator (e.g. injecting persona/style/lorebook) */
  transformPrompt?: (prompt: string, messages: Array<{ role: string; content: unknown }>) => string
}

function readNodeBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error('Request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Optional local OpenAI-compatible HTTP bridge backed by native `agy-cli`.
 * Supports both standalone `node:http` serving AND Fetch API `fetch(request)` invocation.
 * Allows `@luckylillia/plugin-aiprovider` or external OneBot/Koishi/AstrBot/NoneBot2
 * frameworks to use `agy-cli` via standard `/v1/chat/completions` and `/v1/models`.
 */
export class OpenAIBridgeServer {
  private server?: Server
  private boundPort?: number

  constructor(
    private readonly driver: AgyExecutor,
    private config: OpenAIBridgeConfig,
  ) {}

  updateConfig(next: Partial<OpenAIBridgeConfig>) {
    this.config = { ...this.config, ...next }
  }

  get port(): number | undefined {
    return this.boundPort
  }

  get baseUrl(): string | undefined {
    if (!this.boundPort) return undefined
    return `http://${this.config.host}:${this.boundPort}/v1`
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server) {
      return {
        host: this.config.host,
        port: this.boundPort ?? this.config.port,
        baseUrl: this.baseUrl!,
      }
    }

    const server = createServer((req, res) => {
      void this.handleNodeRequest(req, res).catch((error) => {
        if (!res.headersSent) {
          const payload = JSON.stringify({
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'server_error',
            },
          })
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(payload)
        } else {
          res.end()
        }
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.config.port, this.config.host, () => {
        server.off('error', reject)
        resolve()
      })
    })

    const addr = server.address()
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.config.port
    this.server = server

    return {
      host: this.config.host,
      port: this.boundPort,
      baseUrl: this.baseUrl!,
    }
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = undefined
    this.boundPort = undefined
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private checkAuth(headers: Headers): boolean {
    const expected = this.config.apiKey?.trim()
    if (!expected) return true
    const auth = headers.get('authorization') ?? ''
    const token = auth.replace(/^Bearer\s+/i, '').trim()
    return token === expected
  }

  /**
   * Standard Fetch API handler (`(Request) => Promise<Response>`),
   * usable directly by Node HTTP bridge, WebUI routes, or unit tests.
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname

    if (path === '/health' && request.method === 'GET') {
      return Response.json({ ok: true, service: 'LuckyGemini OpenAI Bridge' })
    }

    if (!this.checkAuth(request.headers)) {
      return Response.json(
        { error: { message: 'Invalid API key', type: 'authentication_error' } },
        { status: 401 },
      )
    }

    if ((path === '/v1/models' || path === '/models') && request.method === 'GET') {
      try {
        const models = await this.driver.listModels({ forceRefresh: false })
        return Response.json({
          object: 'list',
          data: models.map((m) => ({
            id: m.id,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'antigravity-cli',
            display_name: m.label,
          })),
        })
      } catch (error) {
        return Response.json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'upstream_error',
            },
          },
          { status: 502 },
        )
      }
    }

    if (
      (path === '/v1/chat/completions' || path === '/chat/completions') &&
      request.method === 'POST'
    ) {
      let body: Record<string, unknown>
      try {
        body = (await request.json()) as Record<string, unknown>
      } catch {
        return Response.json(
          { error: { message: 'Invalid JSON request body', type: 'invalid_request_error' } },
          { status: 400 },
        )
      }

      const rawMessages = Array.isArray(body.messages) ? body.messages : []
      if (rawMessages.length === 0) {
        return Response.json(
          { error: { message: '`messages` array is required', type: 'invalid_request_error' } },
          { status: 400 },
        )
      }

      const model =
        typeof body.model === 'string' && body.model.trim()
          ? body.model.trim()
          : this.config.defaultModel || undefined
      const stream = Boolean(body.stream)

      let prompt = formatChatMessagesForAgy(rawMessages as any)
      if (this.config.transformPrompt) {
        prompt = this.config.transformPrompt(prompt, rawMessages as any)
      }

      const completionId = `chatcmpl-agy-${Date.now()}`
      const created = Math.floor(Date.now() / 1000)

      if (stream) {
        const encoder = new TextEncoder()
        const driver = this.driver
        const signal = request.signal
        const readable = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for await (const piece of driver.stream({ prompt, model, signal })) {
                const chunk = {
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: model ?? 'agy-default',
                  choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
                }
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
              }
              const finalChunk = {
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: model ?? 'agy-default',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`))
              controller.enqueue(encoder.encode('data: [DONE]\n\n'))
              controller.close()
            } catch (error) {
              const errPayload = {
                error: {
                  message: error instanceof Error ? error.message : String(error),
                  type: 'server_error',
                },
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(errPayload)}\n\n`))
              controller.close()
            }
          },
        })

        return new Response(readable, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
          },
        })
      }

      try {
        const result = await this.driver.run({ prompt, model, signal: request.signal })
        return Response.json({
          id: completionId,
          object: 'chat.completion',
          created,
          model: result.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: result.text,
                ...(result.reasoning ? { reasoning_content: result.reasoning } : {}),
              },
              finish_reason: 'stop',
            },
          ],
          usage: result.usage
            ? {
                prompt_tokens: result.usage.input,
                completion_tokens: result.usage.output,
                total_tokens: result.usage.total ?? result.usage.input + result.usage.output,
              }
            : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        })
      } catch (error) {
        return Response.json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'upstream_error',
            },
          },
          { status: 502 },
        )
      }
    }

    return Response.json(
      { error: { message: `Not found: ${path}`, type: 'not_found_error' } },
      { status: 404 },
    )
  }

  private async handleNodeRequest(req: IncomingMessage, res: ServerResponse) {
    const controller = new AbortController()
    req.once('close', () => controller.abort())

    const url = `http://${req.headers.host ?? `${this.config.host}:${this.boundPort ?? this.config.port}`}${req.url ?? '/'}`
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v)
      } else if (value !== undefined) {
        headers.set(key, value)
      }
    }

    const method = req.method ?? 'GET'
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const body = hasBody ? await readNodeBody(req) : undefined

    const response = await this.fetch(
      new Request(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      }),
    )

    const outHeaders: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      outHeaders[key] = value
    })
    res.writeHead(response.status, outHeaders)

    if (!response.body) {
      res.end()
      return
    }

    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(value)
      }
    } finally {
      reader.releaseLock()
      res.end()
    }
  }
}
