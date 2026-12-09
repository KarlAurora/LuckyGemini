import { Context, Service } from '@luckylillia/plugin-sdk'
import type {
  AiError as AiErrorShape,
  AiErrorKind,
  AiInfo,
  AiProvider,
  ChatMessage,
  ChatOptions,
  ChatResult,
} from '@luckylillia/plugin-aiprovider'
import { AgyDriverError, type AgyExecutor } from '../agy/types.js'
import type { IncomingMediaRef, MediaStager } from '../media/staging.js'
import { formatChatMessagesForAgy } from '../prompt/assembler.js'

export interface AgyProviderStats {
  calls: number
  failures: number
  latency?: number
  lastError?: { at: number; message: string }
}

export interface AgyProviderState {
  serviceName: string
  defaultModel: string
  models: string[]
}

export class LuckyAiError extends Error implements AiErrorShape {
  readonly name = 'AiError' as const
  readonly ai?: string
  readonly status?: number
  readonly code?: string

  constructor(
    message: string,
    readonly kind: AiErrorKind,
    details: { ai?: string; status?: number; code?: string } = {},
  ) {
    super(message)
    this.ai = details.ai
    this.status = details.status
    this.code = details.code
  }
}

export interface AgyProviderPluginConfig {
  driver: AgyExecutor
  state: AgyProviderState
  mediaStager?: MediaStager
}

/**
 * Native LuckyLilliaBot `ctx.ai` Service implementation backed directly by `agy-cli`.
 * Drop-in compatible with `@luckylillia/plugin-aiprovider` so any LLBot plugin
 * declaring `inject = ['ai']` automatically uses native `agy-cli`, including
 * native multimodal image staging via `--add-dir` + `view_file`.
 */
export class AgyAiProviderService extends Service implements AiProvider {
  readonly stats = new Map<string, AgyProviderStats>()
  private discoveredModels: string[] = []
  private readonly driver: AgyExecutor
  private readonly state: AgyProviderState
  private readonly mediaStager?: MediaStager

  constructor(ctx: Context, config: AgyProviderPluginConfig) {
    super(ctx, 'ai')
    this.driver = config.driver
    this.state = config.state
    this.mediaStager = config.mediaStager
  }

  private extractMediaFromInput(input: string | ChatMessage[]): IncomingMediaRef[] {
    if (typeof input === 'string') return []
    const refs: IncomingMediaRef[] = []
    for (const msg of input) {
      if (typeof msg.content === 'string') continue
      for (const part of msg.content) {
        if (part.type === 'image') {
          if ('url' in part) {
            refs.push({ kind: 'image', url: part.url, label: '图片附件' })
          } else {
            refs.push({ kind: 'image', data: part.data, mime: part.mime, label: '图片附件' })
          }
        }
      }
    }
    return refs
  }

  private effectiveModels(): string[] {
    const merged = [
      ...(this.state.defaultModel ? [this.state.defaultModel] : []),
      ...this.state.models,
      ...this.discoveredModels,
    ]
      .map((m) => m.trim())
      .filter(Boolean)
    return [...new Set(merged)]
  }

  defaultName(): string {
    return this.state.serviceName || 'agy-cli'
  }

  list(): AiInfo[] {
    const models = this.effectiveModels()
    return [
      {
        name: this.defaultName(),
        models,
        model: models[0] ?? '',
        proxy: false,
      },
    ]
  }

  get(name?: string): AiInfo | undefined {
    const serviceName = this.defaultName()
    if (name && name.trim() !== serviceName) return undefined
    return this.list()[0]
  }

  async discoverModels(forceRefresh = false): Promise<string[]> {
    const models = await this.driver.listModels({ forceRefresh })
    this.discoveredModels = models.map((m) => m.id)
    return this.effectiveModels()
  }

  async chat(input: string | ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    const serviceName = this.requireServiceName(options.ai)
    const stats = this.statsOf(serviceName)
    stats.calls++
    const started = Date.now()
    const mediaRefs = this.extractMediaFromInput(input)
    const staged =
      mediaRefs.length > 0 && this.mediaStager
        ? await this.mediaStager.stage(mediaRefs)
        : undefined

    try {
      let prompt = formatChatMessagesForAgy(input)
      if (staged && staged.files.length > 0) {
        const attachmentHint = staged.files
          .map((f, idx) => `${idx + 1}. [${f.kind}] \`${f.localPath}\``)
          .join('\n')
        prompt = `${prompt}\n\n[本地暂存的图片附件，请调用 view_file 查看后作答]\n${attachmentHint}`
      }
      const model = options.model?.trim() || this.state.defaultModel.trim() || this.effectiveModels()[0] || undefined
      const result = await this.driver.run({
        prompt,
        model,
        timeoutMs: options.timeout,
        signal: options.signal,
        ...(staged?.dir ? { addDirs: [staged.dir] } : {}),
      })
      stats.latency = Date.now() - started
      return {
        text: result.text,
        ai: serviceName,
        model: result.model,
        usage: result.usage ? { input: result.usage.input, output: result.usage.output } : undefined,
        finishReason: 'stop',
        ...(result.reasoning ? { reasoning: result.reasoning } : {}),
        raw: result.raw,
      }
    } catch (error) {
      this.recordFailure(serviceName, error, options.signal)
      throw this.toAiError(error, serviceName)
    } finally {
      await staged?.cleanup()
    }
  }

  async *stream(input: string | ChatMessage[], options: ChatOptions = {}): AsyncIterable<string> {
    const serviceName = this.requireServiceName(options.ai)
    const stats = this.statsOf(serviceName)
    stats.calls++
    const started = Date.now()
    let recordedLatency = false
    const mediaRefs = this.extractMediaFromInput(input)
    const staged =
      mediaRefs.length > 0 && this.mediaStager
        ? await this.mediaStager.stage(mediaRefs)
        : undefined
    try {
      let prompt = formatChatMessagesForAgy(input)
      if (staged && staged.files.length > 0) {
        const attachmentHint = staged.files
          .map((f, idx) => `${idx + 1}. [${f.kind}] \`${f.localPath}\``)
          .join('\n')
        prompt = `${prompt}\n\n[本地暂存的图片附件，请调用 view_file 查看后作答]\n${attachmentHint}`
      }
      const model = options.model?.trim() || this.state.defaultModel.trim() || this.effectiveModels()[0] || undefined
      for await (const chunk of this.driver.stream({
        prompt,
        model,
        timeoutMs: options.timeout,
        signal: options.signal,
        ...(staged?.dir ? { addDirs: [staged.dir] } : {}),
      })) {
        if (!recordedLatency) {
          stats.latency = Date.now() - started
          recordedLatency = true
        }
        yield chunk
      }
    } catch (error) {
      this.recordFailure(serviceName, error, options.signal)
      throw this.toAiError(error, serviceName)
    } finally {
      await staged?.cleanup()
    }
  }

  async request(
    ai: string | undefined,
    path: string,
    init: RequestInit & { timeout?: number } = {},
  ): Promise<Response> {
    const serviceName = this.requireServiceName(ai)
    const normalized = path.replace(/^\/+/, '')

    if (normalized === 'models' && (!init.method || init.method.toUpperCase() === 'GET')) {
      const ids = await this.discoverModels(false).catch(() => this.effectiveModels())
      return Response.json({
        object: 'list',
        data: ids.map((id) => ({ id, object: 'model', owned_by: 'antigravity-cli' })),
      })
    }

    if (normalized === 'chat/completions' && init.method?.toUpperCase() === 'POST') {
      const payload = typeof init.body === 'string' ? JSON.parse(init.body) : {}
      const messages = Array.isArray(payload.messages) ? payload.messages : []
      const res = await this.chat(messages, {
        ai: serviceName,
        model: typeof payload.model === 'string' ? payload.model : undefined,
        timeout: init.timeout,
        signal: init.signal ?? undefined,
      })
      return Response.json({
        id: `agy-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: res.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: res.text },
            finish_reason: res.finishReason ?? 'stop',
          },
        ],
        usage: res.usage
          ? {
              prompt_tokens: res.usage.input,
              completion_tokens: res.usage.output,
              total_tokens: res.usage.input + res.usage.output,
            }
          : undefined,
      })
    }

    throw new LuckyAiError(
      `native agy-cli provider does not support arbitrary HTTP endpoint "/${normalized}"`,
      'request',
      { ai: serviceName, status: 400 },
    )
  }

  private requireServiceName(requested?: string): string {
    const serviceName = this.defaultName()
    if (requested && requested.trim() && requested.trim() !== serviceName) {
      throw new LuckyAiError(`no AI service named ${requested}`, 'config', { ai: requested })
    }
    return serviceName
  }

  private statsOf(name: string): AgyProviderStats {
    let s = this.stats.get(name)
    if (!s) {
      s = { calls: 0, failures: 0 }
      this.stats.set(name, s)
    }
    return s
  }

  private recordFailure(name: string, error: unknown, signal?: AbortSignal) {
    if (signal?.aborted) return
    const stats = this.statsOf(name)
    stats.failures++
    stats.lastError = {
      at: Date.now(),
      message: error instanceof Error ? error.message : String(error),
    }
  }

  private toAiError(error: unknown, ai: string): LuckyAiError {
    if (error instanceof LuckyAiError) return error
    if (error instanceof AgyDriverError) {
      return new LuckyAiError(error.message, error.kind, { ai, code: error.code })
    }
    return new LuckyAiError(
      error instanceof Error ? error.message : String(error),
      'server',
      { ai },
    )
  }
}
