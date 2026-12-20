import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  CLAUDE_MODEL_BLOCKED_CODE,
  filterNonClaudeModelInfos,
  formatClaudeBlockedMessage,
  isBlockedClaudeModel,
} from '../agy/claude-guard.js'
import { formatChatMessagesForAgy, type AgyChatMessage } from '../agy/message-format.js'
import { AgyDriverError, type AgyExecutor } from '../agy/types.js'
import { BYTES_PER_MB, MS_PER_SECOND } from '../utils/math.js'
import { formatErrorMessage } from '../utils/text.js'

const MAX_BODY_BYTES = 4 * BYTES_PER_MB
const DEFAULT_PROVIDER_OWNER = 'antigravity-cli'
const DEFAULT_MODEL_ID = 'agy-default'
const BEARER_PREFIX_REGEX = /^Bearer\s+/i
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost'])

const HTTP_STATUS = {
  OK: 200,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  INTERNAL_ERROR: 500,
  BAD_GATEWAY: 502,
} as const

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body too large')
    this.name = 'PayloadTooLargeError'
  }
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return LOOPBACK_HOSTS.has(normalized) || normalized.startsWith('127.')
}

function safeCompareSecrets(actual: string, expected: string): boolean {
  const actualHash = createHash('sha256').update(actual, 'utf8').digest()
  const expectedHash = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(actualHash, expectedHash)
}

function extractHostnameFromHostHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase()
  if (!trimmed) return ''
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']')
    return endBracket > 0 ? trimmed.slice(0, endBracket + 1) : trimmed
  }
  const colonIndex = trimmed.lastIndexOf(':')
  return colonIndex > 0 ? trimmed.slice(0, colonIndex) : trimmed
}

function isAllowedHostHeader(hostHeader: string, configuredHost: string): boolean {
  const hostname = extractHostnameFromHostHeader(hostHeader)
  if (!hostname) return false
  const normalizedConfigured = configuredHost.trim().toLowerCase()
  if (hostname === normalizedConfigured || hostname === `[${normalizedConfigured}]`) {
    return true
  }
  if (
    isLoopbackHost(normalizedConfigured) ||
    normalizedConfigured === '0.0.0.0' ||
    normalizedConfigured === '::'
  ) {
    return isLoopbackHost(hostname)
  }
  return false
}

function isAllowedOriginHeader(originHeader: string, configuredHost: string): boolean {
  try {
    const parsed = new URL(originHeader)
    return isAllowedHostHeader(parsed.host, configuredHost)
  } catch {
    return false
  }
}

/** Default loopback listen host for `OpenAIBridgeServer`. */
export const DEFAULT_BRIDGE_HOST = '127.0.0.1'

/** Default local TCP port for `OpenAIBridgeServer`. */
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

function createOpenAiErrorResponse(
  message: string,
  type: string,
  status: number,
  code?: string,
): Response {
  return Response.json({ error: { message, type, ...(code ? { code } : {}) } }, { status })
}

function formatSseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function readNodeBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let isSettled = false

    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
    }

    const onData = (chunk: Buffer) => {
      if (isSettled) return
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        isSettled = true
        cleanup()
        // Pause instead of destroying the socket so the server can write a proper 413 response.
        req.pause()
        reject(new PayloadTooLargeError())
        return
      }
      chunks.push(chunk)
    }

    const onEnd = () => {
      if (isSettled) return
      isSettled = true
      cleanup()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }

    const onError = (err: Error) => {
      if (isSettled) return
      isSettled = true
      cleanup()
      reject(err)
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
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

    if (!isLoopbackHost(this.config.host) && !this.config.apiKey?.trim()) {
      throw new Error(
        `Refusing to start OpenAI bridge on non-loopback host "${this.config.host}" without an apiKey`,
      )
    }

    const server = createServer((req, res) => {
      void this.handleNodeRequest(req, res).catch((error) => {
        if (res.destroyed) return
        if (!res.headersSent) {
          const isTooLarge = error instanceof PayloadTooLargeError
          const status = isTooLarge ? HTTP_STATUS.PAYLOAD_TOO_LARGE : HTTP_STATUS.INTERNAL_ERROR
          const payload = JSON.stringify({
            error: {
              message: formatErrorMessage(error),
              type: isTooLarge ? 'invalid_request_error' : 'server_error',
            },
          })
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            ...(isTooLarge ? { connection: 'close' } : {}),
          })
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

  private hasValidAuth(headers: Headers): boolean {
    const expected = this.config.apiKey?.trim()
    if (!expected) return true
    const authHeader = headers.get('authorization') ?? ''
    const token = authHeader.replace(BEARER_PREFIX_REGEX, '').trim()
    if (!token) return false
    return safeCompareSecrets(token, expected)
  }

  /**
   * Standard Fetch API handler (`(Request) => Promise<Response>`),
   * usable directly by Node HTTP bridge, WebUI routes, or unit tests.
   */
  async fetch(request: Request): Promise<Response> {
    const hostHeader = request.headers.get('host')
    if (hostHeader && !isAllowedHostHeader(hostHeader, this.config.host)) {
      return createOpenAiErrorResponse('Forbidden Host header', 'forbidden_error', HTTP_STATUS.FORBIDDEN)
    }

    const originHeader = request.headers.get('origin')
    if (originHeader && !isAllowedOriginHeader(originHeader, this.config.host)) {
      return createOpenAiErrorResponse('Forbidden Origin header', 'forbidden_error', HTTP_STATUS.FORBIDDEN)
    }

    const url = new URL(request.url)
    const path = url.pathname

    if (path === '/health' && request.method === 'GET') {
      return Response.json({ ok: true, service: 'LuckyGemini OpenAI Bridge' })
    }

    if (!this.hasValidAuth(request.headers)) {
      return createOpenAiErrorResponse('Invalid API key', 'authentication_error', HTTP_STATUS.UNAUTHORIZED)
    }

    if ((path === '/v1/models' || path === '/models') && request.method === 'GET') {
      return this.handleModelsRequest()
    }

    if (
      (path === '/v1/chat/completions' || path === '/chat/completions') &&
      request.method === 'POST'
    ) {
      const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
      if (!contentType.startsWith('application/json')) {
        return createOpenAiErrorResponse(
          'Content-Type must be application/json',
          'invalid_request_error',
          HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
        )
      }
      return this.handleChatCompletions(request)
    }

    return createOpenAiErrorResponse(`Not found: ${path}`, 'not_found_error', HTTP_STATUS.NOT_FOUND)
  }

  private async handleModelsRequest(): Promise<Response> {
    try {
      const models = filterNonClaudeModelInfos(await this.driver.listModels({ forceRefresh: false }))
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
      if (error instanceof AgyDriverError && error.code === CLAUDE_MODEL_BLOCKED_CODE) {
        return createOpenAiErrorResponse(
          error.message,
          'forbidden_error',
          HTTP_STATUS.FORBIDDEN,
          'claude_model_blocked',
        )
      }
      return createOpenAiErrorResponse(formatErrorMessage(error), 'upstream_error', HTTP_STATUS.BAD_GATEWAY)
    }
  }

  private async handleChatCompletions(request: Request): Promise<Response> {
    let body: Record<string, unknown>
    try {
      body = (await request.json()) as Record<string, unknown>
    } catch {
      return createOpenAiErrorResponse('Invalid JSON request body', 'invalid_request_error', HTTP_STATUS.BAD_REQUEST)
    }

    const rawMessages = Array.isArray(body.messages) ? body.messages : []
    if (rawMessages.length === 0) {
      return createOpenAiErrorResponse('`messages` array is required', 'invalid_request_error', HTTP_STATUS.BAD_REQUEST)
    }

    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : this.config.defaultModel || undefined
    if (isBlockedClaudeModel(model)) {
      return createOpenAiErrorResponse(
        formatClaudeBlockedMessage(`不允许使用模型 "${model}"`),
        'forbidden_error',
        HTTP_STATUS.FORBIDDEN,
        'claude_model_blocked',
      )
    }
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
      if (isBlockedClaudeModel(result.model)) {
        return createOpenAiErrorResponse(
          formatClaudeBlockedMessage(`上游实际返回了禁止的模型 "${result.model}"`),
          'forbidden_error',
          HTTP_STATUS.FORBIDDEN,
          'claude_model_blocked',
        )
      }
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
      if (error instanceof AgyDriverError && error.code === CLAUDE_MODEL_BLOCKED_CODE) {
        return createOpenAiErrorResponse(
          error.message,
          'forbidden_error',
          HTTP_STATUS.FORBIDDEN,
          'claude_model_blocked',
        )
      }
      return createOpenAiErrorResponse(formatErrorMessage(error), 'upstream_error', HTTP_STATUS.BAD_GATEWAY)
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
              message: formatErrorMessage(error),
              type: 'server_error',
            },
          }
          controller.enqueue(encoder.encode(formatSseChunk(errorPayload)))
          controller.close()
        }
      },
    })

    return new Response(readable, {
      status: HTTP_STATUS.OK,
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

    const rawHostHeader = req.headers.host
    if (rawHostHeader && !isAllowedHostHeader(rawHostHeader, this.config.host)) {
      res.writeHead(HTTP_STATUS.FORBIDDEN, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: 'Forbidden Host header', type: 'forbidden_error' } }))
      return
    }
    const safeHost = rawHostHeader ?? `${this.config.host}:${this.boundPort ?? this.config.port}`
    const url = `http://${safeHost}${req.url ?? '/'}`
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
