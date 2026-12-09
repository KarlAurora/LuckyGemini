import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyAgyError,
  parseAgyJsonOutput,
  parseAgyModelsOutput,
  parseAgyStreamLine,
  StreamThinkingFilter,
} from './parser.js'
import {
  AgyDriverError,
  type AgyDriverConfig,
  type AgyExecutor,
  type AgyModelInfo,
  type AgyRunRequest,
  type AgyRunResult,
} from './types.js'

class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly max: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
    if (this.active < this.max) {
      this.active++
      return () => this.release()
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const idx = this.queue.indexOf(grant)
        if (idx >= 0) this.queue.splice(idx, 1)
        reject(signal?.reason ?? new Error('Aborted'))
      }
      const grant = () => {
        signal?.removeEventListener('abort', onAbort)
        this.active++
        resolve(() => this.release())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(grant)
    })
  }

  private release() {
    this.active = Math.max(0, this.active - 1)
    const next = this.queue.shift()
    if (next) next()
  }
}

function shouldUseShell(binaryPath: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath.trim())
}

function formatGoDuration(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  return `${seconds}s`
}

function killProcessTree(child: ChildProcess) {
  if (child.killed || child.exitCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    // ignore
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
  }, 1500)
  timer.unref?.()
}

export const DEFAULT_AGY_CONFIG: AgyDriverConfig = {
  binaryPath: 'agy',
  defaultModel: '',
  effort: '',
  timeoutMs: 120_000,
  sandbox: true,
  disableSlashCommands: true,
  inputTransport: 'arg',
  maxConcurrency: 3,
  enableWebSearch: true,
  enableMultimodal: true,
  denyDangerousTools: true,
}

export class AgyDriver implements AgyExecutor {
  private config: AgyDriverConfig
  private semaphore: Semaphore
  private cachedModels?: { fetchedAt: number; models: AgyModelInfo[] }

  constructor(config: Partial<AgyDriverConfig> = {}) {
    this.config = { ...DEFAULT_AGY_CONFIG, ...config }
    this.semaphore = new Semaphore(Math.max(1, this.config.maxConcurrency))
  }

  updateConfig(next: Partial<AgyDriverConfig>) {
    const prevMax = this.config.maxConcurrency
    this.config = { ...this.config, ...next }
    if (this.config.maxConcurrency !== prevMax) {
      this.semaphore = new Semaphore(Math.max(1, this.config.maxConcurrency))
    }
    this.cachedModels = undefined
  }

  getConfig(): Readonly<AgyDriverConfig> {
    return this.config
  }

  private async prepareSchemaArg(
    jsonSchema?: Record<string, unknown>,
  ): Promise<{ arg?: string; cleanup?: () => Promise<void> }> {
    if (!jsonSchema) return {}
    const serialized = JSON.stringify(jsonSchema)
    // Use a temporary schema file on Windows or for large schemas to stay well under CLI length limits
    if (serialized.length > 1500 || process.platform === 'win32') {
      const dir = await mkdtemp(join(tmpdir(), 'lucky-gemini-schema-'))
      const file = join(dir, 'schema.json')
      await writeFile(file, serialized, 'utf8')
      return {
        arg: file,
        cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}),
      }
    }
    return { arg: serialized }
  }

  private buildEffectiveSettings(request: AgyRunRequest): Record<string, unknown> | undefined {
    const webSearch = request.enableWebSearch ?? this.config.enableWebSearch ?? false
    const hasMountedMedia = Boolean(request.addDirs?.length)
    const denyDangerous = this.config.denyDangerousTools !== false

    const allow: string[] = []
    const deny: string[] = []

    if (hasMountedMedia) {
      for (const dir of request.addDirs ?? []) {
        const normalized = dir.replace(/\\/g, '/')
        allow.push(`read_file(${normalized}/*)`, `view_file(${normalized}/*)`)
      }
      allow.push('read_file(*)', 'view_file(*)')
    }

    if (webSearch) {
      allow.push('search_web(*)', 'web_search(*)', 'read_url_content(*)')
    } else {
      deny.push('search_web(*)', 'web_search(*)', 'read_url_content(*)')
    }

    if (denyDangerous) {
      deny.push('command(*)', 'write_file(*)')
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

    return Object.keys(merged).length > 0 ? merged : undefined
  }

  private buildRunArgs(
    request: AgyRunRequest,
    outputFormat: 'json' | 'stream-json',
    schemaArg?: string,
  ): { args: string[]; stdinPayload?: string } {
    const args: string[] = [...(this.config.binaryArgs ?? [])]

    args.push('--output-format', outputFormat)

    const model = request.model?.trim() || this.config.defaultModel.trim()
    if (model) {
      args.push('--model', model)
    }

    const effort = request.effort ?? this.config.effort
    if (effort) {
      args.push('--effort', effort)
    }

    if (request.mode) {
      args.push('--mode', request.mode)
    }

    if (request.conversationId?.trim()) {
      args.push('--conversation', request.conversationId.trim())
    }

    if (this.config.disableSlashCommands) {
      args.push('--disable-slash-commands')
    }

    if (this.config.sandbox) {
      args.push('--sandbox')
    }

    if (request.addDirs?.length) {
      for (const dir of request.addDirs) {
        if (dir.trim()) args.push('--add-dir', dir.trim())
      }
    }

    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs
    if (timeoutMs > 0) {
      args.push('--print-timeout', formatGoDuration(timeoutMs))
    }

    if (schemaArg) {
      args.push('--json-schema', schemaArg)
    }

    const effectiveSettings = this.buildEffectiveSettings(request)
    if (effectiveSettings) {
      args.push('--settings', JSON.stringify(effectiveSettings))
    }

    if (this.config.extraArgs?.length) {
      args.push(...this.config.extraArgs)
    }

    if (request.extraArgs?.length) {
      args.push(...request.extraArgs)
    }

    // Native `agy` requires `--print=<prompt>` (Go flag parser treats `--print` as a string flag;
    // attaching via `=` also safely handles prompts that start with `-` or contain newlines).
    args.push(`--print=${request.prompt}`)

    return {
      args,
      stdinPayload: undefined,
    }
  }

  async run(request: AgyRunRequest): Promise<AgyRunResult> {
    const release = await this.semaphore.acquire(request.signal)
    const started = Date.now()
    const { arg: schemaArg, cleanup } = await this.prepareSchemaArg(request.jsonSchema)
    try {
      const { args, stdinPayload } = this.buildRunArgs(request, 'json', schemaArg)
      const timeoutMs = request.timeoutMs ?? this.config.timeoutMs
      const { stdout, stderr, exitCode, timedOut, spawnErrorCode } = await this.execProcess(args, {
        stdinPayload,
        timeoutMs,
        signal: request.signal,
      })

      if (request.signal?.aborted) {
        throw request.signal.reason ?? new Error('Aborted')
      }

      const fallbackModel = request.model?.trim() || this.config.defaultModel.trim() || 'agy-default'

      if (spawnErrorCode || timedOut || exitCode !== 0) {
        // Check if stdout still contains a JSON envelope with error details
        const parsed = parseAgyJsonOutput(stdout, fallbackModel)
        const classified = classifyAgyError({
          stderr: parsed.error ? `${parsed.error}\n${stderr}` : stderr,
          stdout,
          exitCode,
          timedOut,
          spawnErrorCode,
        })
        throw new AgyDriverError(classified.message, classified.kind, {
          exitCode,
          stderr,
          code: spawnErrorCode,
        })
      }

      const parsed = parseAgyJsonOutput(stdout, fallbackModel)
      if (parsed.status?.toUpperCase() === 'ERROR' || parsed.error) {
        const classified = classifyAgyError({
          stderr: parsed.error ?? stderr,
          stdout,
          exitCode,
        })
        throw new AgyDriverError(classified.message, classified.kind, { exitCode, stderr })
      }

      return {
        text: parsed.text,
        model: parsed.model,
        conversationId: parsed.conversationId,
        reasoning: parsed.reasoning,
        structuredOutput: parsed.structuredOutput,
        usage: parsed.usage,
        durationMs: Date.now() - started,
        raw: parsed.raw,
      }
    } finally {
      release()
      if (cleanup) await cleanup()
    }
  }

  async *stream(request: AgyRunRequest): AsyncIterable<string> {
    const release = await this.semaphore.acquire(request.signal)
    const { arg: schemaArg, cleanup } = await this.prepareSchemaArg(request.jsonSchema)
    let child: ChildProcess | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined

    try {
      const { args, stdinPayload } = this.buildRunArgs(request, 'stream-json', schemaArg)
      const timeoutMs = request.timeoutMs ?? this.config.timeoutMs
      const binary = this.config.binaryPath.trim() || 'agy'

      child = spawn(binary, args, {
        cwd: this.config.cwd || process.cwd(),
        shell: shouldUseShell(binary),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let timedOut = false
      let spawnErrorCode: string | undefined
      let stderr = ''
      let stdoutAll = ''

      const resetIdleTimer = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (timeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            timedOut = true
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

      if (stdinPayload !== undefined) {
        child.stdin?.write(stdinPayload, 'utf8')
      }
      child.stdin?.end()

      const filter = new StreamThinkingFilter()
      let buffer = ''
      let emittedLength = 0
      let emittedAnyDelta = false
      let streamError: string | undefined

      if (child.stdout) {
        for await (const chunk of child.stdout) {
          resetIdleTimer()
          const decoded = (chunk as Buffer).toString('utf8')
          stdoutAll += decoded
          buffer += decoded

          for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
            const line = buffer.slice(0, nl)
            buffer = buffer.slice(nl + 1)
            const event = parseAgyStreamLine(line)
            if (!event) continue

            if (event.type === 'error') {
              streamError = event.message
            } else if (event.type === 'delta') {
              let piece = event.text
              if (event.isCumulative && piece.length >= emittedLength) {
                piece = piece.slice(emittedLength)
                emittedLength = event.text.length
              } else {
                emittedLength += piece.length
              }
              const visible = filter.push(piece)
              if (visible) {
                emittedAnyDelta = true
                yield visible
              }
            } else if (event.type === 'result' && !emittedAnyDelta && event.text) {
              const visible = filter.push(event.text)
              if (visible) {
                emittedAnyDelta = true
                yield visible
              }
            }
          }
        }
      }

      if (buffer.trim()) {
        const event = parseAgyStreamLine(buffer)
        if (event?.type === 'delta') {
          const visible = filter.push(event.text)
          if (visible) {
            emittedAnyDelta = true
            yield visible
          }
        } else if (event?.type === 'result' && !emittedAnyDelta && event.text) {
          const visible = filter.push(event.text)
          if (visible) {
            emittedAnyDelta = true
            yield visible
          }
        } else if (event?.type === 'error') {
          streamError = event.message
        }
      }

      const remaining = filter.flush()
      if (remaining) {
        emittedAnyDelta = true
        yield remaining
      }

      const exitCode = await exitPromise
      request.signal?.removeEventListener('abort', onAbort)

      if (request.signal?.aborted) {
        throw request.signal.reason ?? new Error('Aborted')
      }

      if (streamError) {
        const classified = classifyAgyError({ stderr: streamError, stdout: stdoutAll, exitCode })
        throw new AgyDriverError(classified.message, classified.kind, { exitCode, stderr: streamError })
      }

      if (spawnErrorCode || timedOut || exitCode !== 0) {
        const classified = classifyAgyError({ stderr, stdout: stdoutAll, exitCode, timedOut, spawnErrorCode })
        throw new AgyDriverError(classified.message, classified.kind, {
          exitCode,
          stderr,
          code: spawnErrorCode,
        })
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (child) killProcessTree(child)
      release()
      if (cleanup) await cleanup()
    }
  }

  async listModels(options: { forceRefresh?: boolean; signal?: AbortSignal } = {}): Promise<AgyModelInfo[]> {
    const cacheTtlMs = 5 * 60_000
    if (
      !options.forceRefresh &&
      this.cachedModels &&
      Date.now() - this.cachedModels.fetchedAt < cacheTtlMs
    ) {
      return [...this.cachedModels.models]
    }

    const args = [...(this.config.binaryArgs ?? []), 'models']
    const { stdout, stderr, exitCode, timedOut, spawnErrorCode } = await this.execProcess(args, {
      timeoutMs: Math.min(this.config.timeoutMs, 30_000),
      signal: options.signal,
    })

    if (spawnErrorCode || timedOut || exitCode !== 0) {
      const classified = classifyAgyError({ stderr, stdout, exitCode, timedOut, spawnErrorCode })
      throw new AgyDriverError(classified.message, classified.kind, {
        exitCode,
        stderr,
        code: spawnErrorCode,
      })
    }

    const models = parseAgyModelsOutput(stdout)
    this.cachedModels = { fetchedAt: Date.now(), models }
    return [...models]
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number; models: AgyModelInfo[]; error?: string }> {
    const started = Date.now()
    try {
      const models = await this.listModels({ forceRefresh: true })
      return { ok: true, latencyMs: Date.now() - started, models }
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        models: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private execProcess(
    args: string[],
    options: { stdinPayload?: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    timedOut: boolean
    spawnErrorCode?: string
  }> {
    return new Promise((resolve) => {
      const binary = this.config.binaryPath.trim() || 'agy'
      const child = spawn(binary, args, {
        cwd: this.config.cwd || process.cwd(),
        shell: shouldUseShell(binary),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let stdout = ''
      let stderr = ''
      let timedOut = false
      let spawnErrorCode: string | undefined
      let settled = false

      const finish = (exitCode: number | null) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        resolve({ stdout, stderr, exitCode, timedOut, spawnErrorCode })
      }

      const onAbort = () => {
        killProcessTree(child)
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      let timer: ReturnType<typeof setTimeout> | undefined
      if (options.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true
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

      if (options.stdinPayload !== undefined) {
        child.stdin?.write(options.stdinPayload, 'utf8')
      }
      child.stdin?.end()
    })
  }
}
