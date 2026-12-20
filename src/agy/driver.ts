import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MS_PER_MINUTE, MS_PER_SECOND } from '../utils/math.js'
import { formatErrorMessage } from '../utils/text.js'
import {
  assertNonClaudeCliArgs,
  assertNonClaudeModel,
  assertNonClaudeSettings,
  filterNonClaudeModelInfos,
} from './claude-guard.js'
import {
  classifyAgyError,
  parseAgyJsonOutput,
  parseAgyModelsOutput,
  parseAgyStreamLine,
  splitThinkingBlock,
  StreamThinkingFilter,
  tryParseStructuredFromText,
  type ParsedAgyJson,
} from './parser.js'
import {
  AgyDriverError,
  type AgyDriverConfig,
  type AgyExecutor,
  type AgyModelInfo,
  type AgyRunRequest,
  type AgyRunResult,
} from './types.js'

/** Default executable name for Antigravity CLI (`agy`). */
export const DEFAULT_AGY_BINARY_PATH = 'agy'

/** Default single-turn execution timeout in milliseconds. */
export const DEFAULT_AGY_TIMEOUT_MS = 120_000

/** Default maximum concurrent `agy-cli` subprocess executions. */
export const DEFAULT_AGY_MAX_CONCURRENCY = 3

const SIGKILL_GRACE_MS = 1500
const INLINE_SCHEMA_MAX_CHARS = 1500
const MODEL_CACHE_TTL_MS = 5 * MS_PER_MINUTE
const LIST_MODELS_TIMEOUT_MS = 30_000
const DEFAULT_MODEL_ID = 'agy-default'
const SCHEMA_TEMP_PREFIX = 'lucky-gemini-schema-'
const SETTINGS_TEMP_PREFIX = 'lucky-gemini-settings-'
const DANGEROUS_TOOL_DENY_PATTERNS = [
  'command(*)',
  'run_command(*)',
  'bash(*)',
  'powershell(*)',
  'write_file(*)',
  'edit_file(*)',
  'delete_file(*)',
  'run_workflow(*)',
  'call_mcp_tool(*)',
] as const
const WINDOWS_SHELL_SCRIPT_REGEX = /\.(cmd|bat)$/i
const WINDOWS_MAX_ARG_PROMPT_CHARS = 24_000
const POSIX_MAX_ARG_PROMPT_CHARS = 64_000
const CMD_UNSAFE_CHARS_REGEX = /[\r\n\0%!]/

const DEFAULT_AGY_CONFIG: AgyDriverConfig = {
  binaryPath: DEFAULT_AGY_BINARY_PATH,
  defaultModel: '',
  effort: '',
  timeoutMs: DEFAULT_AGY_TIMEOUT_MS,
  sandbox: true,
  disableSlashCommands: true,
  maxConcurrency: DEFAULT_AGY_MAX_CONCURRENCY,
  enableWebSearch: true,
  denyDangerousTools: true,
}

class Semaphore {
  private activeCount = 0
  private maxConcurrency: number
  private readonly waiters: Array<() => void> = []

  constructor(maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, maxConcurrency)
  }

  /** Updates capacity in place without leaking or overshooting in-flight permits. */
  setMax(nextMax: number): void {
    this.maxConcurrency = Math.max(1, nextMax)
    while (this.activeCount < this.maxConcurrency && this.waiters.length > 0) {
      this.waiters.shift()!()
    }
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount++
      return () => this.release()
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const waiterIndex = this.waiters.indexOf(grant)
        if (waiterIndex >= 0) this.waiters.splice(waiterIndex, 1)
        reject(signal?.reason ?? new Error('Aborted'))
      }
      const grant = () => {
        signal?.removeEventListener('abort', onAbort)
        this.activeCount++
        resolve(() => this.release())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(grant)
    })
  }

  private release(): void {
    this.activeCount = Math.max(0, this.activeCount - 1)
    if (this.activeCount < this.maxConcurrency && this.waiters.length > 0) {
      this.waiters.shift()!()
    }
  }
}

interface StreamLineProcessor {
  processLine(line: string): string | undefined
  flushFilter(): string
  getStreamError(): string | undefined
  getObservedModel(): string | undefined
}

function isWindowsShellScript(binaryPath: string): boolean {
  return process.platform === 'win32' && WINDOWS_SHELL_SCRIPT_REGEX.test(binaryPath.trim())
}

function quoteWindowsCmdArg(arg: string): string {
  if (CMD_UNSAFE_CHARS_REGEX.test(arg)) {
    throw new AgyDriverError(
      'Refusing to pass unsafe control/expansion characters to a Windows .cmd/.bat wrapper. Point binaryPath to the native agy.exe executable or use stdin transport.',
      'config',
    )
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${escaped}"`
}

function buildWindowsCmdCommandLine(binary: string, args: string[]): string {
  const parts = [quoteWindowsCmdArg(binary), ...args.map(quoteWindowsCmdArg)]
  return `"${parts.join(' ')}"`
}

function buildStreamJsonStdinPayload(prompt: string): string {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: prompt,
    },
  })}\n`
}

function extractDeltaPiece(
  text: string,
  isCumulative: boolean | undefined,
  emittedSnapshot: string,
): { piece: string; nextSnapshot: string } {
  if (isCumulative) {
    // Handle multi-step tool turns where a later assistant step starts a fresh snapshot
    // that does not begin with the previous step's accumulated text.
    if (text.startsWith(emittedSnapshot)) {
      return { piece: text.slice(emittedSnapshot.length), nextSnapshot: text }
    }
    return { piece: text, nextSnapshot: text }
  }
  return { piece: text, nextSnapshot: emittedSnapshot + text }
}

function parseStreamJsonOutputAsRunResult(stdout: string, fallbackModel: string): ParsedAgyJson {
  const filter = new StreamThinkingFilter()
  let emittedSnapshot = ''
  let accumulatedVisible = ''
  const streamedReasoning: string[] = []
  let finalResultText: string | undefined
  let finalStructuredOutput: unknown
  let finalModel = fallbackModel
  let conversationId: string | undefined
  let usage: ParsedAgyJson['usage']
  let streamError: string | undefined
  let lastRaw: Record<string, unknown> = {}

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const event = parseAgyStreamLine(line)
    if (!event) continue

    if (event.type === 'init') {
      if (event.model) finalModel = event.model
      if (event.sessionId) conversationId = event.sessionId
    } else if (event.type === 'reasoning') {
      if (event.text) streamedReasoning.push(event.text)
    } else if (event.type === 'delta') {
      const { piece, nextSnapshot } = extractDeltaPiece(
        event.text,
        event.isCumulative,
        emittedSnapshot,
      )
      emittedSnapshot = nextSnapshot
      const visible = filter.push(piece)
      if (visible) accumulatedVisible += visible
    } else if (event.type === 'result') {
      if (event.text !== undefined) finalResultText = event.text
      if (event.structuredOutput !== undefined) finalStructuredOutput = event.structuredOutput
      if (event.model) finalModel = event.model
      if (event.conversationId) conversationId = event.conversationId
      if (event.usage) usage = event.usage
      if (event.raw) lastRaw = event.raw
    } else if (event.type === 'error') {
      streamError = event.message
    }
  }

  const remaining = filter.flush()
  if (remaining) accumulatedVisible += remaining

  const joinedStreamReasoning = streamedReasoning.join('').trim() || undefined
  if (finalResultText !== undefined) {
    const { text, reasoning: thinkReasoning } = splitThinkingBlock(finalResultText)
    const structuredOutput =
      finalStructuredOutput !== undefined ? finalStructuredOutput : tryParseStructuredFromText(text)
    return {
      text,
      model: finalModel,
      conversationId,
      reasoning: joinedStreamReasoning ?? thinkReasoning,
      structuredOutput,
      usage,
      status: streamError ? 'ERROR' : 'SUCCESS',
      error: streamError,
      raw: lastRaw,
    }
  }

  const visibleText = accumulatedVisible.trim()
  return {
    text: visibleText,
    model: finalModel,
    conversationId,
    reasoning: joinedStreamReasoning,
    structuredOutput:
      finalStructuredOutput !== undefined
        ? finalStructuredOutput
        : tryParseStructuredFromText(visibleText),
    usage,
    status: streamError ? 'ERROR' : 'SUCCESS',
    error: streamError,
    raw: lastRaw,
  }
}

function formatGoDuration(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / MS_PER_SECOND))
  return `${seconds}s`
}

function killProcessTree(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.unref?.()
    } catch {
      // Fallback to direct kill below
    }
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // Process may have already exited between checks
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Process already exited before SIGKILL grace elapsed
      }
    }
  }, SIGKILL_GRACE_MS)
  timer.unref?.()
}

function throwClassifiedError(params: {
  stderr: string
  stdout: string
  exitCode?: number | null
  hasTimedOut?: boolean
  spawnErrorCode?: string
  rawStderr?: string
}): never {
  const classified = classifyAgyError({
    stderr: params.stderr,
    stdout: params.stdout,
    exitCode: params.exitCode,
    timedOut: params.hasTimedOut,
    spawnErrorCode: params.spawnErrorCode,
  })
  throw new AgyDriverError(classified.message, classified.kind, {
    exitCode: params.exitCode,
    stderr: params.rawStderr ?? params.stderr,
    ...(params.spawnErrorCode !== undefined ? { code: params.spawnErrorCode } : {}),
  })
}

function createStreamLineProcessor(): StreamLineProcessor {
  const filter = new StreamThinkingFilter()
  let emittedSnapshot = ''
  let hasEmittedDelta = false
  let streamError: string | undefined
  let observedModel: string | undefined

  return {
    processLine(line: string): string | undefined {
      const event = parseAgyStreamLine(line)
      if (!event) return undefined

      if (event.type === 'init') {
        if (event.model) {
          observedModel = event.model
          assertNonClaudeModel(event.model, 'agy-cli 实际会话模型')
        }
        return undefined
      }

      if (event.type === 'error') {
        streamError = event.message
        return undefined
      }

      if (event.type === 'delta') {
        const { piece, nextSnapshot } = extractDeltaPiece(
          event.text,
          event.isCumulative,
          emittedSnapshot,
        )
        emittedSnapshot = nextSnapshot
        const visible = filter.push(piece)
        if (visible) {
          hasEmittedDelta = true
          return visible
        }
        return undefined
      }

      if (event.type === 'result') {
        if (event.model) {
          observedModel = event.model
          assertNonClaudeModel(event.model, 'agy-cli 实际返回模型')
        }
        if (!hasEmittedDelta && event.text) {
          const visible = filter.push(event.text)
          if (visible) {
            hasEmittedDelta = true
            return visible
          }
        }
      }

      return undefined
    },

    flushFilter(): string {
      const remainingText = filter.flush()
      if (remainingText) hasEmittedDelta = true
      return remainingText
    },

    getStreamError(): string | undefined {
      return streamError
    },

    getObservedModel(): string | undefined {
      return observedModel
    },
  }
}

async function* readUtf8Lines(
  readable: AsyncIterable<Buffer>,
  onChunk?: (decodedChunk: string) => void,
): AsyncIterable<string> {
  let buffer = ''
  for await (const chunk of readable) {
    const decoded = chunk.toString('utf8')
    onChunk?.(decoded)
    buffer += decoded
    for (
      let newlineIndex = buffer.indexOf('\n');
      newlineIndex >= 0;
      newlineIndex = buffer.indexOf('\n')
    ) {
      yield buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
    }
  }
  if (buffer.trim()) {
    yield buffer
  }
}

/**
 * Concurrency-bounded subprocess driver for native `agy-cli` executions,
 * supporting JSON completion, NDJSON streaming, model discovery, and health checks.
 */
export class AgyDriver implements AgyExecutor {
  private config: AgyDriverConfig
  private readonly semaphore: Semaphore
  private cachedModels?: { fetchedAt: number; models: AgyModelInfo[] }

  constructor(config: Partial<AgyDriverConfig> = {}) {
    this.config = { ...DEFAULT_AGY_CONFIG, ...config }
    this.semaphore = new Semaphore(this.config.maxConcurrency)
  }

  /** Applies updated driver configuration in place and invalidates cached model lists. */
  updateConfig(next: Partial<AgyDriverConfig>): void {
    const prevMax = this.config.maxConcurrency
    this.config = { ...this.config, ...next }
    if (this.config.maxConcurrency !== prevMax) {
      this.semaphore.setMax(this.config.maxConcurrency)
    }
    this.cachedModels = undefined
  }

  private async prepareJsonFileArg(
    payload: Record<string, unknown> | undefined,
    fileName: string,
    tempPrefix: string,
  ): Promise<{ arg?: string; cleanup?: () => Promise<void> }> {
    if (!payload) return {}
    const serialized = JSON.stringify(payload)
    // Use a temporary file on Windows or for large payloads to stay under CLI argument limits.
    if (serialized.length > INLINE_SCHEMA_MAX_CHARS || process.platform === 'win32') {
      const dir = await mkdtemp(join(tmpdir(), tempPrefix))
      const file = join(dir, fileName)
      await writeFile(file, serialized, 'utf8')
      return {
        arg: file,
        cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}),
      }
    }
    return { arg: serialized }
  }

  private shouldUseStdinTransport(prompt: string, binaryPath: string): boolean {
    if (this.config.inputTransport === 'stdin') return true
    if (isWindowsShellScript(binaryPath)) return true
    const maxArgChars =
      process.platform === 'win32' ? WINDOWS_MAX_ARG_PROMPT_CHARS : POSIX_MAX_ARG_PROMPT_CHARS
    return prompt.length > maxArgChars
  }

  private buildEffectiveSettings(request: AgyRunRequest): Record<string, unknown> | undefined {
    const isWebSearchEnabled = request.enableWebSearch ?? this.config.enableWebSearch ?? true
    const shouldDenyDangerousTools = this.config.denyDangerousTools !== false
    const addDirs = request.addDirs

    const allow: string[] = []
    const deny: string[] = []

    if (addDirs && addDirs.length > 0) {
      for (const dir of addDirs) {
        const normalized = dir.replace(/\\/g, '/')
        allow.push(`read_file(${normalized}/*)`, `view_file(${normalized}/*)`)
      }
    }

    if (isWebSearchEnabled) {
      allow.push('search_web(*)', 'web_search(*)', 'read_url_content(*)')
    } else {
      deny.push('search_web(*)', 'web_search(*)', 'read_url_content(*)')
    }

    if (shouldDenyDangerousTools) {
      deny.push(...DANGEROUS_TOOL_DENY_PATTERNS)
    }

    const base: Record<string, unknown> = {}
    if (allow.length > 0 || deny.length > 0) {
      base.agentMode = request.mode ?? 'auto'
      base.permissions = {
        ...(allow.length > 0 ? { allow: [...new Set(allow)] } : {}),
        ...(deny.length > 0 ? { deny: [...new Set(deny)] } : {}),
      }
    }

    const merged: Record<string, unknown> = {
      ...base,
      ...(this.config.settingsJson ?? {}),
      ...(request.settingsJson ?? {}),
    }

    assertNonClaudeSettings(merged)
    return Object.keys(merged).length > 0 ? merged : undefined
  }

  private buildRunArgs(
    request: AgyRunRequest,
    outputFormat: 'json' | 'stream-json',
    options: {
      schemaArg?: string
      settingsArg?: string
      shouldUseStdin?: boolean
    } = {},
  ): string[] {
    const args: string[] = [...(this.config.binaryArgs ?? [])]

    const effectiveOutputFormat = options.shouldUseStdin ? 'stream-json' : outputFormat
    args.push('--output-format', effectiveOutputFormat)
    if (options.shouldUseStdin) {
      args.push('--input-format', 'stream-json')
    }

    const model = request.model?.trim() || this.config.defaultModel.trim()
    assertNonClaudeModel(model)
    assertNonClaudeCliArgs(this.config.binaryArgs)
    assertNonClaudeCliArgs(this.config.extraArgs)
    assertNonClaudeCliArgs(request.extraArgs)
    if (model) args.push('--model', model)

    const effort = request.effort ?? this.config.effort
    if (effort) args.push('--effort', effort)

    if (request.mode) args.push('--mode', request.mode)

    if (request.conversationId?.trim()) {
      args.push('--conversation', request.conversationId.trim())
    }

    if (this.config.disableSlashCommands) args.push('--disable-slash-commands')
    if (this.config.sandbox) args.push('--sandbox')

    if (request.addDirs?.length) {
      for (const dir of request.addDirs) {
        if (dir.trim()) args.push('--add-dir', dir.trim())
      }
    }

    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs
    if (timeoutMs > 0) {
      args.push('--print-timeout', formatGoDuration(timeoutMs))
    }

    if (options.schemaArg) args.push('--json-schema', options.schemaArg)
    if (options.settingsArg) args.push('--settings', options.settingsArg)

    if (this.config.extraArgs?.length) args.push(...this.config.extraArgs)
    if (request.extraArgs?.length) args.push(...request.extraArgs)

    if (!options.shouldUseStdin) {
      // Native `agy` requires `--print=<prompt>` (Go flag parser treats `--print` as a string flag;
      // attaching via `=` also safely handles prompts that start with `-` or contain newlines).
      args.push(`--print=${request.prompt}`)
    }
    return args
  }

  private async resolveSpawnCwd(): Promise<string> {
    const resolved = this.config.cwd || (this.config.resolveCwd ? await this.config.resolveCwd() : '')
    if (resolved) {
      await mkdir(resolved, { recursive: true }).catch(() => {})
      return resolved
    }
    return process.cwd()
  }

  private spawnAgyChild(args: string[], cwd: string, stdinText?: string): ChildProcess {
    const binary = this.config.binaryPath.trim() || DEFAULT_AGY_BINARY_PATH

    const child = isWindowsShellScript(binary)
      ? spawn(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', buildWindowsCmdCommandLine(binary, args)],
          {
            cwd,
            shell: false,
            windowsVerbatimArguments: true,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        )
      : spawn(binary, args, {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })

    child.stdin?.on('error', () => {})
    if (stdinText !== undefined) {
      child.stdin?.end(stdinText, 'utf8')
    } else {
      child.stdin?.end()
    }
    return child
  }

  private async prepareInvocationArgs(
    request: AgyRunRequest,
    outputFormat: 'json' | 'stream-json',
    cleanups: Array<() => Promise<void>>,
  ): Promise<{ args: string[]; shouldUseStdin: boolean }> {
    const { arg: schemaArg, cleanup: cleanupSchema } = await this.prepareJsonFileArg(
      request.jsonSchema,
      'schema.json',
      SCHEMA_TEMP_PREFIX,
    )
    if (cleanupSchema) cleanups.push(cleanupSchema)

    const effectiveSettings = this.buildEffectiveSettings(request)
    const { arg: settingsArg, cleanup: cleanupSettings } = await this.prepareJsonFileArg(
      effectiveSettings,
      'settings.json',
      SETTINGS_TEMP_PREFIX,
    )
    if (cleanupSettings) cleanups.push(cleanupSettings)

    const binary = this.config.binaryPath.trim() || DEFAULT_AGY_BINARY_PATH
    const shouldUseStdin = this.shouldUseStdinTransport(request.prompt, binary)
    const args = this.buildRunArgs(request, outputFormat, {
      schemaArg,
      settingsArg,
      shouldUseStdin,
    })
    return { args, shouldUseStdin }
  }

  /** Executes a single non-streaming `agy-cli` prompt and returns the parsed JSON result. */
  async run(request: AgyRunRequest): Promise<AgyRunResult> {
    assertNonClaudeModel(request.model?.trim() || this.config.defaultModel.trim())
    assertNonClaudeCliArgs(this.config.binaryArgs)
    assertNonClaudeCliArgs(this.config.extraArgs)
    assertNonClaudeCliArgs(request.extraArgs)
    assertNonClaudeSettings(this.config.settingsJson)
    assertNonClaudeSettings(request.settingsJson)

    const release = await this.semaphore.acquire(request.signal)
    const startedAtMs = Date.now()
    const cleanups: Array<() => Promise<void>> = []

    try {
      const { args, shouldUseStdin } = await this.prepareInvocationArgs(request, 'json', cleanups)
      const timeoutMs = request.timeoutMs ?? this.config.timeoutMs
      const { stdout, stderr, exitCode, hasTimedOut, spawnErrorCode } = await this.execProcess(args, {
        timeoutMs,
        signal: request.signal,
        stdinText: shouldUseStdin ? buildStreamJsonStdinPayload(request.prompt) : undefined,
      })

      if (request.signal?.aborted) {
        throw request.signal.reason ?? new Error('Aborted')
      }

      const fallbackModel = request.model?.trim() || this.config.defaultModel.trim() || DEFAULT_MODEL_ID
      const parsed = shouldUseStdin
        ? parseStreamJsonOutputAsRunResult(stdout, fallbackModel)
        : parseAgyJsonOutput(stdout, fallbackModel)

      if (spawnErrorCode || hasTimedOut || exitCode !== 0) {
        throwClassifiedError({
          stderr: parsed.error ? `${parsed.error}\n${stderr}` : stderr,
          rawStderr: stderr,
          stdout,
          exitCode,
          hasTimedOut,
          spawnErrorCode,
        })
      }

      if (parsed.status?.toUpperCase() === 'ERROR' || parsed.error) {
        throwClassifiedError({
          stderr: parsed.error ?? stderr,
          rawStderr: stderr,
          stdout,
          exitCode,
        })
      }

      assertNonClaudeModel(parsed.model, 'agy-cli 实际返回的模型')

      return {
        text: parsed.text,
        model: parsed.model,
        conversationId: parsed.conversationId,
        reasoning: parsed.reasoning,
        structuredOutput: parsed.structuredOutput,
        usage: parsed.usage,
        durationMs: Date.now() - startedAtMs,
        raw: parsed.raw,
      }
    } finally {
      release()
      for (const cleanup of cleanups) {
        await cleanup()
      }
    }
  }

  /** Executes a streaming `agy-cli` prompt and yields visible answer text chunks. */
  async *stream(request: AgyRunRequest): AsyncIterable<string> {
    assertNonClaudeModel(request.model?.trim() || this.config.defaultModel.trim())
    assertNonClaudeCliArgs(this.config.binaryArgs)
    assertNonClaudeCliArgs(this.config.extraArgs)
    assertNonClaudeCliArgs(request.extraArgs)
    assertNonClaudeSettings(this.config.settingsJson)
    assertNonClaudeSettings(request.settingsJson)

    const release = await this.semaphore.acquire(request.signal)
    const cleanups: Array<() => Promise<void>> = []
    let child: ChildProcess | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined

    try {
      const { args, shouldUseStdin } = await this.prepareInvocationArgs(
        request,
        'stream-json',
        cleanups,
      )
      const timeoutMs = request.timeoutMs ?? this.config.timeoutMs
      const spawnCwd = await this.resolveSpawnCwd()
      child = this.spawnAgyChild(
        args,
        spawnCwd,
        shouldUseStdin ? buildStreamJsonStdinPayload(request.prompt) : undefined,
      )

      let hasTimedOut = false
      let spawnErrorCode: string | undefined
      let stderr = ''
      let stdoutAll = ''

      const resetIdleTimer = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (timeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            hasTimedOut = true
            if (child) killProcessTree(child)
          }, timeoutMs)
          timeoutTimer.unref?.()
        }
      }
      resetIdleTimer()

      const onAbort = () => {
        if (child) killProcessTree(child)
      }
      request.signal?.addEventListener('abort', onAbort, { once: true })

      const exitPromise = new Promise<number | null>((resolve) => {
        child!.once('error', (err: NodeJS.ErrnoException) => {
          spawnErrorCode = err.code
          stderr += err.message
          resolve(null)
        })
        child!.once('close', (code) => resolve(code))
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })

      const lineProcessor = createStreamLineProcessor()
      if (child.stdout) {
        for await (const line of readUtf8Lines(child.stdout, (decoded) => {
          resetIdleTimer()
          stdoutAll += decoded
        })) {
          const visible = lineProcessor.processLine(line)
          if (visible) yield visible
        }
      }

      const remainingText = lineProcessor.flushFilter()
      if (remainingText) yield remainingText

      const exitCode = await exitPromise
      request.signal?.removeEventListener('abort', onAbort)

      if (request.signal?.aborted) {
        throw request.signal.reason ?? new Error('Aborted')
      }

      const streamError = lineProcessor.getStreamError()
      if (streamError) {
        throwClassifiedError({ stderr: streamError, stdout: stdoutAll, exitCode })
      }

      if (spawnErrorCode || hasTimedOut || exitCode !== 0) {
        throwClassifiedError({
          stderr,
          stdout: stdoutAll,
          exitCode,
          hasTimedOut,
          spawnErrorCode,
        })
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (child) killProcessTree(child)
      release()
      for (const cleanup of cleanups) {
        await cleanup()
      }
    }
  }

  /** Discovers available models via `agy models`, caching results for 5 minutes. */
  async listModels(options: { forceRefresh?: boolean; signal?: AbortSignal } = {}): Promise<AgyModelInfo[]> {
    if (
      !options.forceRefresh &&
      this.cachedModels &&
      Date.now() - this.cachedModels.fetchedAt < MODEL_CACHE_TTL_MS
    ) {
      return [...this.cachedModels.models]
    }

    const args = [...(this.config.binaryArgs ?? []), 'models']
    const { stdout, stderr, exitCode, hasTimedOut, spawnErrorCode } = await this.execProcess(args, {
      timeoutMs: Math.min(this.config.timeoutMs, LIST_MODELS_TIMEOUT_MS),
      signal: options.signal,
    })

    if (spawnErrorCode || hasTimedOut || exitCode !== 0) {
      throwClassifiedError({
        stderr,
        stdout,
        exitCode,
        hasTimedOut,
        spawnErrorCode,
      })
    }

    const models = filterNonClaudeModelInfos(parseAgyModelsOutput(stdout))
    this.cachedModels = { fetchedAt: Date.now(), models }
    return [...models]
  }

  /** Runs a live model-discovery probe against `agy-cli` and reports latency and status. */
  async checkHealth(): Promise<{ isOk: boolean; latencyMs: number; models: AgyModelInfo[]; error?: string }> {
    const startedAtMs = Date.now()
    try {
      const models = await this.listModels({ forceRefresh: true })
      return { isOk: true, latencyMs: Date.now() - startedAtMs, models }
    } catch (error) {
      return {
        isOk: false,
        latencyMs: Date.now() - startedAtMs,
        models: [],
        error: formatErrorMessage(error),
      }
    }
  }

  private async execProcess(
    args: string[],
    options: { timeoutMs: number; signal?: AbortSignal; stdinText?: string },
  ): Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    hasTimedOut: boolean
    spawnErrorCode?: string
  }> {
    const spawnCwd = await this.resolveSpawnCwd()
    return new Promise((resolve) => {
      let child: ChildProcess
      try {
        child = this.spawnAgyChild(args, spawnCwd, options.stdinText)
      } catch (error) {
        resolve({
          stdout: '',
          stderr: formatErrorMessage(error),
          exitCode: null,
          hasTimedOut: false,
          spawnErrorCode: error instanceof AgyDriverError ? 'CONFIG_ERROR' : 'SPAWN_ERROR',
        })
        return
      }

      let stdout = ''
      let stderr = ''
      let hasTimedOut = false
      let spawnErrorCode: string | undefined
      let isSettled = false

      const finish = (exitCode: number | null) => {
        if (isSettled) return
        isSettled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        resolve({ stdout, stderr, exitCode, hasTimedOut, spawnErrorCode })
      }

      const onAbort = () => {
        killProcessTree(child)
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      let timer: ReturnType<typeof setTimeout> | undefined
      if (options.timeoutMs > 0) {
        timer = setTimeout(() => {
          hasTimedOut = true
          killProcessTree(child)
        }, options.timeoutMs)
        timer.unref?.()
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.once('error', (err: NodeJS.ErrnoException) => {
        spawnErrorCode = err.code
        stderr += err.message
        finish(null)
      })
      child.once('close', (code) => finish(code))
    })
  }
}
