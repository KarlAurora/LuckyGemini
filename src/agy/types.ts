/** Reasoning effort level passed to the `agy` CLI `--effort` flag. */
export type AgyEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Normalized failure category produced by `AgyDriver` and `classifyAgyError`. */
export type AgyErrorKind =
  | 'config'
  | 'auth'
  | 'quota'
  | 'rate-limit'
  | 'request'
  | 'server'
  | 'network'
  | 'timeout'

/** Structured error thrown when an `agy` CLI invocation fails or times out. */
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

/** Configuration options for spawning and controlling the native `agy` CLI process. */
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
  /** Prompt transport mode (`arg` for `--print=<prompt>`, `stdin` for `--input-format stream-json`) */
  inputTransport?: 'arg' | 'stdin'
  /** Working directory for spawned agy processes */
  cwd?: string
  /** Optional lazy resolver for an isolated working directory (takes precedence over `process.cwd()`) */
  resolveCwd?: () => Promise<string>
  /** Optional extra CLI flags */
  extraArgs?: string[]
  /** Optional transient settings passed via `--settings` */
  settingsJson?: Record<string, unknown>
  /** Maximum concurrent agy CLI executions */
  maxConcurrency: number
  /** Enable native `search_web` / `read_url_content` capability */
  enableWebSearch?: boolean
  /** Deny destructive host tools (`command`, `write_file`) during chat turns */
  denyDangerousTools?: boolean
}

/** Token usage summary reported by `agy-cli`. */
export interface AgyUsage {
  input: number
  output: number
  thinking?: number
  cacheRead?: number
  total?: number
}

/** Parameters for a single `agy-cli` completion or streaming turn. */
export interface AgyRunRequest {
  prompt: string
  model?: string
  effort?: AgyEffort | ''
  conversationId?: string
  jsonSchema?: Record<string, unknown>
  timeoutMs?: number
  signal?: AbortSignal
  extraArgs?: string[]
  /** Extra directories mounted via `--add-dir` (e.g. staged multimodal media) */
  addDirs?: string[]
  /** Per-request web search toggle (overrides driver default) */
  enableWebSearch?: boolean
  /** Optional per-request mode (`auto`, `accept-edits`, `plan`) */
  mode?: 'auto' | 'accept-edits' | 'plan'
  /** Optional transient `--settings` override merged with security/tool rules */
  settingsJson?: Record<string, unknown>
}

/** Parsed result returned by a non-streaming `AgyExecutor.run()` call. */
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

/** Model descriptor parsed from `agy models`. */
export interface AgyModelInfo {
  id: string
  label: string
}

/** Discriminated union of NDJSON events emitted by `agy --output-format stream-json`. */
export type AgyStreamEvent =
  | { type: 'init'; sessionId?: string; model?: string }
  | { type: 'delta'; text: string; isCumulative?: boolean }
  | { type: 'reasoning'; text: string }
  | {
      type: 'result'
      text?: string
      model?: string
      conversationId?: string
      usage?: AgyUsage
      structuredOutput?: unknown
      raw: Record<string, unknown>
    }
  | { type: 'error'; message: string; code?: string }

/** Abstraction for executing prompts and discovering models against `agy-cli`. */
export interface AgyExecutor {
  run(request: AgyRunRequest): Promise<AgyRunResult>
  stream(request: AgyRunRequest): AsyncIterable<string>
  listModels(options?: { forceRefresh?: boolean; signal?: AbortSignal }): Promise<AgyModelInfo[]>
}
