export type AgyEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type AgyErrorKind =
  | 'config'
  | 'auth'
  | 'quota'
  | 'rate-limit'
  | 'request'
  | 'server'
  | 'network'
  | 'timeout'
  | 'response'

export class AgyDriverError extends Error {
  readonly name = 'AgyDriverError'
  readonly kind: AgyErrorKind
  readonly exitCode?: number | null
  readonly stderr?: string
  readonly code?: string

  constructor(
    message: string,
    kind: AgyErrorKind,
    details: { exitCode?: number | null; stderr?: string; code?: string } = {},
  ) {
    super(message)
    this.kind = kind
    this.exitCode = details.exitCode
    this.stderr = details.stderr
    this.code = details.code
  }
}

export interface AgyDriverConfig {
  /** Path or executable name for native agy CLI (default: 'agy') */
  binaryPath: string
  /** Optional prefix arguments prepended before agy flags (useful for wrapper binaries/testing) */
  binaryArgs?: string[]
  /** Default model ID passed to `--model` when request doesn't specify one */
  defaultModel: string
  /** Default reasoning effort passed to `--effort` */
  effort: AgyEffort | ''
  /** Execution timeout in milliseconds */
  timeoutMs: number
  /** Enable `--sandbox` flag for safety */
  sandbox: boolean
  /** Pass `--disable-slash-commands` to prevent prompt injection */
  disableSlashCommands: boolean
  /** Deliver prompt via stdin (`--input-format text`) or CLI argument (`-p <prompt>`) */
  inputTransport: 'stdin' | 'arg'
  /** Working directory for spawned agy processes */
  cwd?: string
  /** Optional extra CLI flags */
  extraArgs?: string[]
  /** Optional transient settings passed via `--settings` */
  settingsJson?: Record<string, unknown>
  /** Maximum concurrent agy CLI executions */
  maxConcurrency: number
}

export interface AgyUsage {
  input: number
  output: number
  thinking?: number
  cacheRead?: number
  total?: number
}

export interface AgyRunRequest {
  prompt: string
  model?: string
  effort?: AgyEffort | ''
  conversationId?: string
  jsonSchema?: Record<string, unknown>
  timeoutMs?: number
  signal?: AbortSignal
  extraArgs?: string[]
}

export interface AgyRunResult {
  text: string
  model: string
  conversationId?: string
  reasoning?: string
  structuredOutput?: unknown
  usage?: AgyUsage
  durationMs: number
  raw: Record<string, unknown>
}

export interface AgyModelInfo {
  id: string
  label: string
}

export type AgyStreamEvent =
  | { type: 'init'; sessionId?: string; model?: string }
  | { type: 'delta'; text: string; isCumulative?: boolean }
  | { type: 'reasoning'; text: string }
  | { type: 'result'; text?: string; model?: string; conversationId?: string; usage?: AgyUsage; structuredOutput?: unknown; raw: Record<string, unknown> }
  | { type: 'error'; message: string; code?: string }

export interface AgyExecutor {
  run(request: AgyRunRequest): Promise<AgyRunResult>
  stream(request: AgyRunRequest): AsyncIterable<string>
  listModels(options?: { forceRefresh?: boolean; signal?: AbortSignal }): Promise<AgyModelInfo[]>
}
