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
import {
  CLAUDE_MODEL_BLOCKED_CODE,
  filterNonClaudeModelIds,
  filterNonClaudeModelInfos,
  formatClaudeBlockedMessage,
  isBlockedClaudeModel,
  isBlockedClaudeProvider,
} from '../agy/claude-guard.js'
import { formatChatMessagesForAgy } from '../agy/message-format.js'
import { AgyDriverError, type AgyExecutor } from '../agy/types.js'
import type { Config } from '../config.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import type { IncomingMediaRef, MediaStager, StagedMediaBundle } from '../media/staging.js'
import {
  compileExampleDialogues,
  compilePersonaBlock,
  compileStyleBlock,
  expandMacros,
} from '../persona/compiler.js'
import { MS_PER_SECOND } from '../utils/math.js'
import { formatErrorMessage } from '../utils/text.js'
import type { WorkspaceConfigManager } from '../workspace/config.js'

const DEFAULT_SERVICE_NAME = 'agy-cli'
const DEFAULT_PROVIDER_OWNER = 'antigravity-cli'
const IMAGE_ATTACHMENT_FALLBACK_TEXT = '图片附件'
const AUDIO_ATTACHMENT_FALLBACK_TEXT = '音频附件'

const AUDIO_FORMAT_TO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  mpeg: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  silk: 'audio/silk',
  amr: 'audio/amr',
}

/**
 * Options accepted by `ctx.ai.resolvePersonaContext()` so downstream LLBot plugins
 * (such as LuckySealDice) can fetch LuckyGemini's effective per-group persona, style,
 * examples, and dry-run lorebook context.
 */
export interface LLBotAiPersonaResolveOptions {
  scopeId?: string
  groupId?: string
  groupName?: string
  userId?: string
  userName?: string
  scanMessages?: string[]
  shouldIncludeExamples?: boolean
  shouldIncludeLorebook?: boolean
}

/**
 * Compiled persona, style, and lorebook prompt payload returned by `resolvePersonaContext()`.
 */
export interface ResolvedPersonaContext {
  source: 'lucky-gemini-runtime' | 'lucky-gemini-files' | 'custom'
  personaName: string
  styleName?: string
  systemPrompt: string
  postHistoryInstructions?: string
  multiBubbleDelimiter?: string
  hasGroupOverride?: boolean
}

/** Runtime call counters and latency metrics tracked per provider service name. */
export interface AgyProviderStats {
  calls: number
  failures: number
  latency?: number
  lastError?: { at: number; message: string }
}

/** Mutable service identity and configured model catalog shared with `AgyAiProviderService`. */
export interface AgyProviderState {
  serviceName: string
  defaultModel: string
  models: string[]
}

/** Standardized AI provider error compatible with `@luckylillia/plugin-aiprovider`. */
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

/** Dependency configuration passed when registering `AgyAiProviderService` on Cordis. */
export interface AgyProviderPluginConfig {
  driver: AgyExecutor
  state: AgyProviderState
  mediaStager?: MediaStager
  workspaces?: WorkspaceConfigManager
  lorebook?: LorebookEngine
  getConfig?: () => Config
}

interface PreparedTurn {
  prompt: string
  model?: string
  staged?: StagedMediaBundle
}

/**
 * Native LuckyLilliaBot `ctx.ai` Service implementation backed directly by `agy-cli`.
 * Drop-in compatible with `@luckylillia/plugin-aiprovider` so any LLBot plugin
 * declaring `inject = ['ai']` automatically uses native `agy-cli`, including
 * native multimodal image staging via `--add-dir` + `view_file` and shared
 * `resolvePersonaContext()` ecosystem integration.
 */
export class AgyAiProviderService extends Service implements AiProvider {
  readonly stats = new Map<string, AgyProviderStats>()
  private discoveredModels: string[] = []
  private readonly driver: AgyExecutor
  private readonly state: AgyProviderState
  private readonly mediaStager?: MediaStager
  private readonly workspaces?: WorkspaceConfigManager
  private readonly lorebook?: LorebookEngine
  private readonly getConfig?: () => Config

  constructor(ctx: Context, config: AgyProviderPluginConfig) {
    super(ctx, 'ai')
    this.driver = config.driver
    this.state = config.state
    this.mediaStager = config.mediaStager
    this.workspaces = config.workspaces
    this.lorebook = config.lorebook
    this.getConfig = config.getConfig
  }

  private extractMediaFromInput(input: string | ChatMessage[]): IncomingMediaRef[] {
    if (typeof input === 'string') return []
    const refs: IncomingMediaRef[] = []
    for (const message of input) {
      if (typeof message.content === 'string') continue
      for (const rawPart of message.content) {
        const part = rawPart as unknown as Record<string, unknown>
        const partType = typeof part.type === 'string' ? part.type : ''

        if (partType === 'image') {
          if (typeof part.url === 'string' && part.url.trim()) {
            refs.push({ kind: 'image', url: part.url.trim(), label: IMAGE_ATTACHMENT_FALLBACK_TEXT })
          } else if (part.data instanceof Uint8Array || part.data instanceof ArrayBuffer) {
            refs.push({
              kind: 'image',
              data: part.data,
              mime: typeof part.mime === 'string' ? part.mime : undefined,
              label: IMAGE_ATTACHMENT_FALLBACK_TEXT,
            })
          }
          continue
        }

        if (partType === 'image_url') {
          const imageUrl = part.image_url
          const resolvedUrl =
            typeof imageUrl === 'string'
              ? imageUrl.trim()
              : imageUrl &&
                  typeof imageUrl === 'object' &&
                  typeof (imageUrl as Record<string, unknown>).url === 'string'
                ? String((imageUrl as Record<string, unknown>).url).trim()
                : typeof part.url === 'string'
                  ? part.url.trim()
                  : ''
          if (resolvedUrl) {
            refs.push({ kind: 'image', url: resolvedUrl, label: IMAGE_ATTACHMENT_FALLBACK_TEXT })
          }
          continue
        }

        if (partType === 'audio') {
          if (typeof part.url === 'string' && part.url.trim()) {
            refs.push({
              kind: 'audio',
              url: part.url.trim(),
              mime: typeof part.mime === 'string' ? part.mime : undefined,
              label: AUDIO_ATTACHMENT_FALLBACK_TEXT,
            })
          } else if (part.data instanceof Uint8Array || part.data instanceof ArrayBuffer) {
            refs.push({
              kind: 'audio',
              data: part.data,
              mime: typeof part.mime === 'string' ? part.mime : undefined,
              label: AUDIO_ATTACHMENT_FALLBACK_TEXT,
            })
          }
          continue
        }

        if (partType === 'input_audio') {
          const inputAudio =
            part.input_audio && typeof part.input_audio === 'object'
              ? (part.input_audio as Record<string, unknown>)
              : undefined
          const rawData = typeof inputAudio?.data === 'string' ? inputAudio.data.trim() : ''
          const rawFormat =
            typeof inputAudio?.format === 'string' ? inputAudio.format.trim().toLowerCase() : ''
          if (rawData) {
            const url =
              rawData.startsWith('data:') || rawData.startsWith('base64://')
                ? rawData
                : `base64://${rawData}`
            refs.push({
              kind: 'audio',
              url,
              mime: AUDIO_FORMAT_TO_MIME[rawFormat],
              label: AUDIO_ATTACHMENT_FALLBACK_TEXT,
            })
          }
        }
      }
    }
    return refs
  }

  private getEffectiveModels(): string[] {
    const merged = [
      ...(this.state.defaultModel ? [this.state.defaultModel] : []),
      ...this.state.models,
      ...this.discoveredModels,
    ]
      .map((modelId) => modelId.trim())
      .filter(Boolean)
    return [...new Set(filterNonClaudeModelIds(merged))]
  }

  private assertAllowedTarget(serviceName: string, requestedModel?: string): void {
    if (isBlockedClaudeProvider(serviceName)) {
      throw new LuckyAiError(
        formatClaudeBlockedMessage(`不允许接入服务源 "${serviceName}"`),
        'config',
        { ai: serviceName, code: CLAUDE_MODEL_BLOCKED_CODE },
      )
    }
    const candidate = requestedModel?.trim() || this.state.defaultModel.trim()
    if (isBlockedClaudeModel(candidate)) {
      throw new LuckyAiError(
        formatClaudeBlockedMessage(`不允许使用模型 "${candidate}"`),
        'config',
        { ai: serviceName, code: CLAUDE_MODEL_BLOCKED_CODE },
      )
    }
  }

  private async prepareTurn(
    input: string | ChatMessage[],
    options: ChatOptions,
  ): Promise<PreparedTurn> {
    const mediaRefs = this.extractMediaFromInput(input)
    const staged =
      mediaRefs.length > 0 && this.mediaStager
        ? await this.mediaStager.stage(mediaRefs)
        : undefined

    let prompt = formatChatMessagesForAgy(input)
    if (staged && staged.files.length > 0) {
      const attachmentHint = staged.files
        .map((file, index) => {
          const detail = file.metadataSummary ? ` (${file.metadataSummary})` : ''
          return `${index + 1}. [${file.kind}]${detail} \`${file.localPath}\``
        })
        .join('\n')
      prompt = `${prompt}\n\n[本地暂存的媒体附件，请调用 read_file 或 view_file 查看/聆听后作答]\n${attachmentHint}`
    }

    const model =
      options.model?.trim() ||
      this.state.defaultModel.trim() ||
      this.getEffectiveModels()[0] ||
      undefined

    return { prompt, model, staged }
  }

  /** Returns the configured service name registered under `ctx.ai`. */
  defaultName(): string {
    return this.state.serviceName || DEFAULT_SERVICE_NAME
  }

  /** Lists available AI service descriptors exposed to downstream LLBot plugins. */
  list(): AiInfo[] {
    const models = this.getEffectiveModels()
    return [
      {
        name: this.defaultName(),
        models,
        model: models[0] ?? '',
        proxy: false,
      },
    ]
  }

  /** Retrieves the service descriptor matching `name`, or the default service if omitted. */
  get(name?: string): AiInfo | undefined {
    const serviceName = this.defaultName()
    if (name && name.trim() !== serviceName) return undefined
    return this.list()[0]
  }

  /** Queries `agy-cli` for live available models and merges them into the cached catalog. */
  async discoverModels(forceRefresh = false): Promise<string[]> {
    const models = filterNonClaudeModelInfos(await this.driver.listModels({ forceRefresh }))
    this.discoveredModels = models.map((modelInfo) => modelInfo.id)
    return this.getEffectiveModels()
  }

  /**
   * Resolves LuckyGemini's active persona, language style, optional example dialogues,
   * and optional dry-run lorebook context for the requested scope/group.
   */
  async resolvePersonaContext(
    options: LLBotAiPersonaResolveOptions = {},
  ): Promise<ResolvedPersonaContext | null> {
    if (!this.workspaces) return null

    const rawScopeId =
      options.scopeId?.trim() ||
      (options.groupId?.trim() ? `group:${options.groupId.trim()}` : undefined)
    const resolvedWorkspace = this.workspaces.resolve(rawScopeId)
    const { persona, style } = resolvedWorkspace
    const macroContext = {
      charName: persona.name,
      userName: options.userName?.trim() || undefined,
      groupName: options.groupName?.trim() || undefined,
    }

    const sections: string[] = [
      compilePersonaBlock(persona, macroContext),
      compileStyleBlock(style, macroContext),
    ]

    if (options.shouldIncludeExamples !== false) {
      const examplesBlock = compileExampleDialogues(persona, macroContext)
      if (examplesBlock) sections.push(examplesBlock)
    }

    const isLorebookEnabled = this.getConfig ? this.getConfig().lorebook.enabled : true
    const scanMessages =
      options.scanMessages?.filter((msg) => typeof msg === 'string' && msg.trim().length > 0) ?? []

    if (
      options.shouldIncludeLorebook !== false &&
      isLorebookEnabled &&
      this.lorebook &&
      scanMessages.length > 0
    ) {
      const loreScan = this.lorebook.scan({
        messages: scanMessages,
        scopeId: resolvedWorkspace.scopeId ?? rawScopeId,
        dryRun: true,
      })
      const loreBlocks = loreScan.activated
        .map((match) => expandMacros(match.entry.content.trim(), macroContext))
        .filter(Boolean)
      if (loreBlocks.length > 0) {
        sections.push(`# 世界知识\n${loreBlocks.join('\n\n')}`)
      }
    }

    const postHistoryInstructions = persona.postHistoryInstructions.trim()
      ? expandMacros(persona.postHistoryInstructions.trim(), macroContext)
      : undefined
    const multiBubbleDelimiter = style.multiBubbleDelimiter?.trim() || undefined

    return {
      source: 'lucky-gemini-runtime',
      personaName: persona.name,
      ...(style.name ? { styleName: style.name } : {}),
      systemPrompt: sections.join('\n\n'),
      ...(postHistoryInstructions ? { postHistoryInstructions } : {}),
      ...(multiBubbleDelimiter ? { multiBubbleDelimiter } : {}),
      hasGroupOverride: resolvedWorkspace.hasOverride,
    }
  }

  /** Executes a non-streaming completion turn against `agy-cli` with optional media staging. */
  async chat(input: string | ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    const serviceName = this.requireServiceName(options.ai)
    const stats = this.getOrCreateStats(serviceName)
    stats.calls++
    const startedAtMs = Date.now()
    let staged: StagedMediaBundle | undefined

    try {
      this.assertAllowedTarget(serviceName, options.model)
      const prepared = await this.prepareTurn(input, options)
      staged = prepared.staged
      const result = await this.driver.run({
        prompt: prepared.prompt,
        model: prepared.model,
        timeoutMs: options.timeout,
        signal: options.signal,
        ...(staged?.dir ? { addDirs: [staged.dir] } : {}),
      })
      if (isBlockedClaudeModel(result.model)) {
        throw new LuckyAiError(
          formatClaudeBlockedMessage(`agy-cli 实际返回了禁止的模型 "${result.model}"`),
          'config',
          { ai: serviceName, code: CLAUDE_MODEL_BLOCKED_CODE },
        )
      }
      stats.latency = Date.now() - startedAtMs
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
      throw this.wrapAsAiError(error, serviceName)
    } finally {
      await staged?.cleanup()
    }
  }

  /** Executes a streaming completion turn against `agy-cli` and yields text deltas. */
  async *stream(input: string | ChatMessage[], options: ChatOptions = {}): AsyncIterable<string> {
    const serviceName = this.requireServiceName(options.ai)
    const stats = this.getOrCreateStats(serviceName)
    stats.calls++
    const startedAtMs = Date.now()
    let hasRecordedLatency = false
    let staged: StagedMediaBundle | undefined

    try {
      this.assertAllowedTarget(serviceName, options.model)
      const prepared = await this.prepareTurn(input, options)
      staged = prepared.staged
      for await (const chunk of this.driver.stream({
        prompt: prepared.prompt,
        model: prepared.model,
        timeoutMs: options.timeout,
        signal: options.signal,
        ...(staged?.dir ? { addDirs: [staged.dir] } : {}),
      })) {
        if (!hasRecordedLatency) {
          stats.latency = Date.now() - startedAtMs
          hasRecordedLatency = true
        }
        yield chunk
      }
    } catch (error) {
      this.recordFailure(serviceName, error, options.signal)
      throw this.wrapAsAiError(error, serviceName)
    } finally {
      await staged?.cleanup()
    }
  }

  /** Handles lightweight OpenAI-compatible provider requests (`GET /models`, `POST /chat/completions`). */
  async request(
    ai: string | undefined,
    path: string,
    init: RequestInit & { timeout?: number } = {},
  ): Promise<Response> {
    const serviceName = this.requireServiceName(ai)
    const normalized = path.replace(/^\/+/, '')

    if (normalized === 'models' && (!init.method || init.method.toUpperCase() === 'GET')) {
      const modelIds = await this.discoverModels(false).catch(() => this.getEffectiveModels())
      return Response.json({
        object: 'list',
        data: modelIds.map((id) => ({ id, object: 'model', owned_by: DEFAULT_PROVIDER_OWNER })),
      })
    }

    if (normalized === 'chat/completions' && init.method?.toUpperCase() === 'POST') {
      let payload: Record<string, unknown> = {}
      if (typeof init.body === 'string') {
        try {
          payload = JSON.parse(init.body) as Record<string, unknown>
        } catch {
          throw new LuckyAiError('Invalid JSON request body', 'request', {
            ai: serviceName,
            status: 400,
          })
        }
      }
      const messages = Array.isArray(payload.messages) ? (payload.messages as ChatMessage[]) : []
      const chatResult = await this.chat(messages, {
        ai: serviceName,
        model: typeof payload.model === 'string' ? payload.model : undefined,
        timeout: init.timeout,
        signal: init.signal ?? undefined,
      })
      return Response.json({
        id: `agy-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / MS_PER_SECOND),
        model: chatResult.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: chatResult.text },
            finish_reason: 'stop',
          },
        ],
        usage: chatResult.usage
          ? {
              prompt_tokens: chatResult.usage.input,
              completion_tokens: chatResult.usage.output,
              total_tokens: chatResult.usage.input + chatResult.usage.output,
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

  private getOrCreateStats(name: string): AgyProviderStats {
    let entry = this.stats.get(name)
    if (!entry) {
      entry = { calls: 0, failures: 0 }
      this.stats.set(name, entry)
    }
    return entry
  }

  private recordFailure(name: string, error: unknown, signal?: AbortSignal) {
    if (signal?.aborted) return
    const stats = this.getOrCreateStats(name)
    stats.failures++
    stats.lastError = {
      at: Date.now(),
      message: formatErrorMessage(error),
    }
  }

  private wrapAsAiError(error: unknown, ai: string): LuckyAiError {
    if (error instanceof LuckyAiError) return error
    if (error instanceof AgyDriverError) {
      return new LuckyAiError(error.message, error.kind, { ai, code: error.code })
    }
    return new LuckyAiError(formatErrorMessage(error), 'server', { ai })
  }
}
