import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { formatChatMessagesForAgy, type AgyChatMessage } from '../agy/message-format.js'
import type { AgyExecutor } from '../agy/types.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const MS_PER_SECOND = 1000
const DEFAULT_PROVIDER_OWNER = 'antigravity-cli'
const DEFAULT_MODEL_ID = 'agy-default'
const BEARER_PREFIX_PATTERN = /^Bearer\s+/i

export const DEFAULT_BRIDGE_HOST = '127.0.0.1'
export const DEFAULT_BRIDGE_PORT = 18790

/** Configuration options for `OpenAIBridgeServer`. */
export interface OpenAIBridgeConfig {
  host: string
  port: number
  apiKey?: string
  defaultModel?: string
  /** Optional prompt decorator (e.g. injecting persona/style/lorebook) */
  transformPrompt?: (prompt: string, messages: Array<{ role: string; content: unknown }>) => string
}

function jsonOpenAiError(message: string, type: string, status: number): Response {
  return Response.json({ error: { message, type } }, { status })
}

function formatSseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function readNodeBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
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

  /** Updates runtime bridge configuration (API key, default model, prompt decorator). */
  updateConfig(next: Partial<OpenAIBridgeConfig>): void {
    this.config = { ...this.config, ...next }
  }

  /** Base URL (`http://<host>:<port>/v1`) once the HTTP listener is bound. */
  get baseUrl(): string | undefined {
    if (this.boundPort === undefined) return undefined
    return `http://${this.config.host}:${this.boundPort}/v1`
  }

  /** Starts the local Node HTTP listener and resolves with its bound address details. */
  async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server && this.boundPort !== undefined) {
      return {
        host: this.config.host,
        port: this.boundPort,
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

    const address = server.address()
    this.boundPort = typeof address === 'object' && address ? address.port : this.config.port
    this.server = server

    return {
      host: this.config.host,
      port: this.boundPort,
      baseUrl: this.baseUrl!,
    }
  }

  /** Gracefully closes the HTTP listener if currently running. */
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
    const authHeader = headers.get('authorization') ?? ''
    const token = authHeader.replace(BEARER_PREFIX_PATTERN, '').trim()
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
      return jsonOpenAiError('Invalid API key', 'authentication_error', 401)
    }

    if ((path === '/v1/models' || path === '/models') && request.method === 'GET') {
      return this.handleModelsRequest()
    }

    if (
      (path === '/v1/chat/completions' || path === '/chat/completions') &&
      request.method === 'POST'
    ) {
      return this.handleChatCompletions(request)
    }

    return jsonOpenAiError(`Not found: ${path}`, 'not_found_error', 404)
  }

  private async handleModelsRequest(): Promise<Response> {
    try {
      const models = await this.driver.listModels({ forceRefresh: false })
      const created = Math.floor(Date.now() / MS_PER_SECOND)
      return Response.json({
        object: 'list',
        data: models.map((modelInfo) => ({
          id: modelInfo.id,
          object: 'model',
          created,
          owned_by: DEFAULT_PROVIDER_OWNER,
          display_name: modelInfo.label,
        })),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return jsonOpenAiError(message, 'upstream_error', 502)
    }
  }

  private async handleChatCompletions(request: Request): Promise<Response> {
    let body: Record<string, unknown>
    try {
      body = (await request.json()) as Record<string, unknown>
    } catch {
      return jsonOpenAiError('Invalid JSON request body', 'invalid_request_error', 400)
    }

    const rawMessages = Array.isArray(body.messages) ? body.messages : []
    if (rawMessages.length === 0) {
      return jsonOpenAiError('`messages` array is required', 'invalid_request_error', 400)
    }

    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : this.config.defaultModel || undefined
    const isStreaming = Boolean(body.stream)

    let prompt = formatChatMessagesForAgy(rawMessages as AgyChatMessage[])
    if (this.config.transformPrompt) {
      prompt = this.config.transformPrompt(
        prompt,
        rawMessages as Array<{ role: string; content: unknown }>,
      )
    }

    const completionId = `chatcmpl-agy-${Date.now()}`
    const created = Math.floor(Date.now() / MS_PER_SECOND)

    if (isStreaming) {
      return this.createSseChatResponse({
        prompt,
        model,
        signal: request.signal,
        completionId,
        created,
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
      const message = error instanceof Error ? error.message : String(error)
      return jsonOpenAiError(message, 'upstream_error', 502)
    }
  }

  private createSseChatResponse(params: {
    prompt: string
    model?: string
    signal: AbortSignal
    completionId: string
    created: number
  }): Response {
    const encoder = new TextEncoder()
    const driver = this.driver
    const resolvedModel = params.model ?? DEFAULT_MODEL_ID

    const readable = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const piece of driver.stream({
            prompt: params.prompt,
            model: params.model,
            signal: params.signal,
          })) {
            const chunk = {
              id: params.completionId,
              object: 'chat.completion.chunk',
              created: params.created,
              model: resolvedModel,
              choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
            }
            controller.enqueue(encoder.encode(formatSseChunk(chunk)))
          }

          const finalChunk = {
            id: params.completionId,
            object: 'chat.completion.chunk',
            created: params.created,
            model: resolvedModel,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }
          controller.enqueue(encoder.encode(formatSseChunk(finalChunk)))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        } catch (error) {
          const errorPayload = {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'server_error',
            },
          }
          controller.enqueue(encoder.encode(formatSseChunk(errorPayload)))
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

  private async handleNodeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const controller = new AbortController()
    // On Node >= 16, `req` emits 'close' as soon as the request body finishes reading;
    // listen on `res` and check `res.writableEnded` to detect true client disconnects.
    res.once('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    const hostHeader = req.headers.host ?? `${this.config.host}:${this.boundPort ?? this.config.port}`
    const url = `http://${hostHeader}${req.url ?? '/'}`
    const headers = new Headers()
    for (const [key, headerVal] of Object.entries(req.headers)) {
      if (Array.isArray(headerVal)) {
        for (const entry of headerVal) headers.append(key, entry)
      } else if (headerVal !== undefined) {
        headers.set(key, headerVal)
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
