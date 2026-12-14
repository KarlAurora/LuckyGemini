import type { AgyErrorKind, AgyModelInfo, AgyStreamEvent, AgyUsage } from './types.js'

const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

const THINK_BLOCK_PATTERN = /^\s*<think>([\s\S]*?)<\/think>\s*/
const FENCED_JSON_PATTERN = /```(?:json)?\s*([\s\S]*?)```/i
const MODELS_HEADER_PATTERN = /^(fetching|loading|available|model\s+id|id(?:\s{2,}|\t|\s+)name\b|---|===)/i
const MODEL_LINE_PATTERN = /^([a-zA-Z0-9._:/-]+)(?:\s+(.+))?$/

const AUTH_ERROR_PATTERN =
  /auth(?:entication)?\s*required|not\s+authenticated|unauthenticated|please\s+log\s*in|\b(?:http\s*|status\s*[:=]?\s*|code\s*[:=]?\s*)?(?:401|403)\b/i
const QUOTA_ERROR_PATTERN = /quota|exhausted|insufficient|credit|balance/i
const RATE_LIMIT_ERROR_PATTERN =
  /rate[\s_-]?limit|too\s+many\s+requests|\b(?:http\s*|status\s*[:=]?\s*|code\s*[:=]?\s*)?429\b/i
const REQUEST_ERROR_PATTERN =
  /unknown\s+model|invalid\s+model|model\s+not\s+found|invalid\s+flag|flag\s+provided/i
const NETWORK_ERROR_PATTERN = /econnrefused|enotfound|network|connection\s+reset|tls|socket/i

const ERROR_DETAIL_LIMIT = 240
const SERVER_ERROR_DETAIL_LIMIT = 300

const IGNORED_STEP_TYPES = new Set(['user_input', 'tool_call', 'tool_result'])

interface ParsedAgyJson {
  text: string
  model: string
  conversationId?: string
  reasoning?: string
  structuredOutput?: unknown
  usage?: AgyUsage
  status?: string
  error?: string
  raw: Record<string, unknown>
}

function splitThinkingBlock(content: string): { text: string; reasoning?: string } {
  const match = content.match(THINK_BLOCK_PATTERN)
  if (!match) return { text: content }
  return {
    text: content.slice(match[0].length),
    reasoning: match[1].trim() || undefined,
  }
}

/**
 * Stateful streaming filter that strips a leading `<think>...</think>` block
 * without introducing buffering latency once the visible answer begins.
 */
export class StreamThinkingFilter {
  private state: 'start' | 'thinking' | 'answer' = 'start'
  private held = ''
  private thinkingFallbackBuffer = ''
  private static readonly MAX_FALLBACK_BUFFER_CHARS = 8192

  /** Consumes the next streamed text chunk and returns any visible text ready to emit. */
  push(piece: string): string {
    if (!piece) return ''
    if (this.state === 'answer') return piece
    this.held += piece
    if (this.state === 'start') {
      const head = this.held.trimStart()
      if (head.length < THINK_OPEN.length && THINK_OPEN.startsWith(head)) return ''
      if (!head.startsWith(THINK_OPEN)) return this.release()
      this.state = 'thinking'
      this.held = head.slice(THINK_OPEN.length)
    }
    const closeIndex = this.held.indexOf(THINK_CLOSE)
    if (closeIndex < 0) {
      if (this.thinkingFallbackBuffer.length < StreamThinkingFilter.MAX_FALLBACK_BUFFER_CHARS) {
        this.thinkingFallbackBuffer += this.held.slice(
          0,
          Math.max(0, this.held.length - (THINK_CLOSE.length - 1)),
        )
      }
      // Retain only the last `THINK_CLOSE.length - 1` chars so a `</think>` tag
      // split across chunk boundaries is still detected without unbounded buffering.
      this.held = this.held.slice(-(THINK_CLOSE.length - 1))
      return ''
    }
    const remainingText = this.held.slice(closeIndex + THINK_CLOSE.length).trimStart()
    this.state = 'answer'
    this.held = ''
    this.thinkingFallbackBuffer = ''
    return remainingText
  }

  /**
   * Releases any buffered prefix if the stream ended before confirming a `<think>` block,
   * or recovers unclosed `<think>` content so answers are never silently swallowed empty.
   */
  flush(): string {
    if (this.state === 'start') return this.release()
    if (this.state === 'thinking') {
      const recovered = (this.thinkingFallbackBuffer + this.held).trim()
      this.state = 'answer'
      this.held = ''
      this.thinkingFallbackBuffer = ''
      return recovered
    }
    return ''
  }

  private release(): string {
    const released = this.held
    this.state = 'answer'
    this.held = ''
    this.thinkingFallbackBuffer = ''
    return released
  }
}

function parseNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return undefined
}

function parsePlainObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

function extractUsage(rawUsage: unknown): AgyUsage | undefined {
  const usageObj = parsePlainObject(rawUsage)
  if (!usageObj) return undefined
  const input = parseNumber(usageObj.input_tokens ?? usageObj.prompt_tokens ?? usageObj.input)
  const output = parseNumber(usageObj.output_tokens ?? usageObj.completion_tokens ?? usageObj.output)
  const thinking = parseNumber(usageObj.thinking_tokens ?? usageObj.reasoning_tokens)
  const cacheRead = parseNumber(usageObj.cache_read_tokens ?? usageObj.cached_tokens)
  const total = parseNumber(usageObj.total_tokens ?? usageObj.total)
  if (input === undefined && output === undefined && total === undefined) return undefined
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(thinking !== undefined ? { thinking } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(total !== undefined ? { total } : {}),
  }
}

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return parsePlainObject(JSON.parse(trimmed))
  } catch {
    // Fallback: locate the outermost JSON object if diagnostic text was prefixed/suffixed
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return parsePlainObject(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)))
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

function extractTextFromField(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => {
        if (typeof entry === 'string') return entry
        const record = parsePlainObject(entry)
        if (!record) return ''
        if (typeof record.text === 'string') return record.text
        if (typeof record.content === 'string') return record.content
        return ''
      })
      .filter(Boolean)
    if (parts.length > 0) return parts.join('')
  }
  return undefined
}

function extractFirstText(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const extracted = extractTextFromField(record[key])
    if (extracted !== undefined) return extracted
  }
  return undefined
}

function extractSessionId(
  primary: Record<string, unknown>,
  secondary?: Record<string, unknown>,
): string | undefined {
  if (typeof primary.conversation_id === 'string' && primary.conversation_id) {
    return primary.conversation_id
  }
  if (typeof primary.session_id === 'string' && primary.session_id) {
    return primary.session_id
  }
  if (secondary && typeof secondary.conversation_id === 'string' && secondary.conversation_id) {
    return secondary.conversation_id
  }
  if (secondary && typeof secondary.session_id === 'string' && secondary.session_id) {
    return secondary.session_id
  }
  return undefined
}

function tryParseStructuredFromText(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return undefined
    }
  }
  const fenced = trimmed.match(FENCED_JSON_PATTERN)
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim())
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Parses stdout from `agy --output-format json`, gracefully handling plain text
 * fallbacks, embedded `<think>` blocks, token usage, and structured JSON payloads.
 */
export function parseAgyJsonOutput(stdout: string, fallbackModel: string): ParsedAgyJson {
  const payload = tryParseJsonObject(stdout)
  if (!payload) {
    const { text, reasoning } = splitThinkingBlock(stdout.trim())
    return {
      text,
      model: fallbackModel,
      ...(reasoning ? { reasoning } : {}),
      raw: { rawText: stdout },
    }
  }

  const status = typeof payload.status === 'string' ? payload.status : undefined
  const errorObj = parsePlainObject(payload.error)
  const error =
    typeof payload.error === 'string'
      ? payload.error
      : errorObj && typeof errorObj.message === 'string'
        ? errorObj.message
        : undefined

  const rawText =
    extractFirstText(payload, ['response', 'result', 'text', 'content']) ??
    (payload.structured_output !== undefined ? JSON.stringify(payload.structured_output) : '')

  const { text, reasoning: thinkReasoning } = splitThinkingBlock(rawText)
  const explicitReasoning =
    typeof payload.reasoning === 'string' && payload.reasoning.trim()
      ? payload.reasoning.trim()
      : typeof payload.thinking === 'string' && payload.thinking.trim()
        ? payload.thinking.trim()
        : undefined

  const model =
    typeof payload.model === 'string' && payload.model.trim()
      ? payload.model.trim()
      : fallbackModel

  const structuredOutput =
    payload.structured_output !== undefined
      ? payload.structured_output
      : tryParseStructuredFromText(text)

  return {
    text,
    model,
    conversationId: extractSessionId(payload),
    reasoning: explicitReasoning ?? thinkReasoning,
    structuredOutput,
    usage: extractUsage(payload.usage ?? payload.stats),
    status,
    error,
    raw: payload,
  }
}

function parseInitEvent(payload: Record<string, unknown>): AgyStreamEvent {
  const inner = parsePlainObject(payload.init) ?? payload
  return {
    type: 'init',
    sessionId: extractSessionId(payload, inner),
    model:
      typeof inner.model === 'string'
        ? inner.model
        : typeof payload.model === 'string'
          ? payload.model
          : undefined,
  }
}

function parseErrorEvent(payload: Record<string, unknown>): AgyStreamEvent {
  const message =
    typeof payload.message === 'string'
      ? payload.message
      : typeof payload.error === 'string'
        ? payload.error
        : JSON.stringify(payload)
  return {
    type: 'error',
    message,
    code: typeof payload.code === 'string' ? payload.code : undefined,
  }
}

function parseStepUpdateEvent(payload: Record<string, unknown>): AgyStreamEvent | undefined {
  const update = parsePlainObject(payload.step_update) ?? payload
  const stepType = typeof update.step_type === 'string' ? update.step_type.toLowerCase() : ''
  if (IGNORED_STEP_TYPES.has(stepType)) return undefined

  if (stepType === 'thinking' || stepType === 'reasoning') {
    const text = extractFirstText(update, ['text_delta', 'content', 'text'])
    return text ? { type: 'reasoning', text } : undefined
  }

  const deltaText = extractFirstText(update, ['text_delta'])
  if (deltaText) {
    return { type: 'delta', text: deltaText, isCumulative: false }
  }

  const snapshotText = extractFirstText(update, ['content', 'text', 'response'])
  if (!snapshotText) return undefined
  const state = typeof update.state === 'string' ? update.state.toUpperCase() : ''
  const isCumulative = state === 'DONE' || update.delta === false || update.cumulative === true
  return { type: 'delta', text: snapshotText, isCumulative }
}

function parseMessageDeltaEvent(payload: Record<string, unknown>): AgyStreamEvent | undefined {
  const role = typeof payload.role === 'string' ? payload.role.toLowerCase() : 'assistant'
  if (role !== 'assistant' && role !== 'model' && role !== '') return undefined

  const explicitDelta =
    extractFirstText(payload, ['text_delta']) ??
    (typeof payload.delta === 'string' ? payload.delta : undefined)
  if (explicitDelta) {
    return { type: 'delta', text: explicitDelta, isCumulative: false }
  }

  const text = extractFirstText(payload, ['content', 'text', 'response'])
  if (!text) return undefined
  const isCumulative =
    payload.delta === false ||
    payload.cumulative === true ||
    (payload.type === 'message' && payload.delta !== true)
  return { type: 'delta', text, isCumulative }
}

function parseResultEvent(payload: Record<string, unknown>): AgyStreamEvent {
  const inner = parsePlainObject(payload.result) ?? payload
  const status = typeof inner.status === 'string' ? inner.status.toUpperCase() : ''
  const errorMessage =
    typeof inner.error === 'string' && inner.error.trim() ? inner.error.trim() : undefined

  if (status === 'ERROR' || errorMessage) {
    return {
      type: 'error',
      message: errorMessage ?? 'agy-cli returned ERROR result',
    }
  }

  return {
    type: 'result',
    text: extractFirstText(inner, ['response', 'result', 'text', 'content']),
    model: typeof inner.model === 'string' ? inner.model : undefined,
    conversationId: extractSessionId(inner),
    usage: extractUsage(inner.usage ?? inner.stats),
    structuredOutput: inner.structured_output,
    raw: inner,
  }
}

/**
 * Parses a single NDJSON line from `agy --output-format stream-json` into a normalized
 * `AgyStreamEvent`. Supports both native `"event"` envelopes and legacy `"type"` envelopes.
 */
export function parseAgyStreamLine(line: string): AgyStreamEvent | undefined {
  const payload = tryParseJsonObject(line)
  if (!payload) return undefined

  const kind =
    typeof payload.event === 'string'
      ? payload.event.toLowerCase()
      : typeof payload.type === 'string'
        ? payload.type.toLowerCase()
        : ''

  if (kind === 'init' || kind === 'session_start') return parseInitEvent(payload)
  if (kind === 'error') return parseErrorEvent(payload)

  if (kind === 'thinking' || kind === 'reasoning') {
    const text = extractFirstText(payload, ['content', 'text', 'delta'])
    return text ? { type: 'reasoning', text } : undefined
  }

  if (kind === 'step_update') return parseStepUpdateEvent(payload)

  if (kind === 'message' || kind === 'assistant' || kind === 'delta' || kind === 'content_block_delta') {
    return parseMessageDeltaEvent(payload)
  }

  if (kind === 'result' || kind === 'done' || kind === 'complete') {
    return parseResultEvent(payload)
  }

  return undefined
}

/**
 * Parses model listings from `agy models` stdout (tab-separated or space-aligned rows).
 */
export function parseAgyModelsOutput(stdout: string): AgyModelInfo[] {
  const models: AgyModelInfo[] = []
  const seenIds = new Set<string>()

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || MODELS_HEADER_PATTERN.test(line)) continue

    let modelId = ''
    let label = ''
    if (line.includes('\t')) {
      const [first, ...rest] = line.split('\t')
      modelId = first.trim()
      label = rest.join(' ').trim() || modelId
    } else {
      const match = line.match(MODEL_LINE_PATTERN)
      if (!match) continue
      modelId = match[1].trim()
      label = (match[2] ?? modelId).trim()
    }

    if (!modelId || modelId.endsWith('...') || seenIds.has(modelId)) continue
    seenIds.add(modelId)
    models.push({ id: modelId, label })
  }

  return models
}

/**
 * Classifies `agy-cli` process failures into normalized `AgyErrorKind` categories
 * with concise, user-actionable diagnostic messages.
 */
export function classifyAgyError(params: {
  stderr: string
  stdout: string
  exitCode?: number | null
  timedOut?: boolean
  spawnErrorCode?: string
}): { kind: AgyErrorKind; message: string } {
  if (params.timedOut) {
    return { kind: 'timeout', message: 'agy-cli timed out before finishing the turn' }
  }
  if (params.spawnErrorCode === 'ENOENT') {
    return {
      kind: 'config',
      message:
        'agy-cli binary was not found. Please install Antigravity CLI (`agy`) or configure `agy.binaryPath`.',
    }
  }

  // Prefer classifying stderr (and JSON error field) first so normal JSON fields like
  // `"input_tokens": 1401` in stdout never trigger false-positive auth/rate-limit matches.
  const stderrText = params.stderr.trim()
  const parsedStdoutObj = tryParseJsonObject(params.stdout.trim())
  const stdoutErrorText =
    parsedStdoutObj && typeof parsedStdoutObj.error === 'string' ? parsedStdoutObj.error.trim() : ''
  const primaryErrorText = [stderrText, stdoutErrorText].filter(Boolean).join('\n')
  const combined = primaryErrorText || params.stdout.trim()
  if (AUTH_ERROR_PATTERN.test(combined)) {
    return {
      kind: 'auth',
      message: `agy-cli is not authenticated. Run \`agy\` interactively once to sign in. Details: ${combined.slice(0, ERROR_DETAIL_LIMIT)}`,
    }
  }
  if (QUOTA_ERROR_PATTERN.test(combined)) {
    return {
      kind: 'quota',
      message: `agy-cli quota exhausted: ${combined.slice(0, ERROR_DETAIL_LIMIT)}`,
    }
  }
  if (RATE_LIMIT_ERROR_PATTERN.test(combined)) {
    return {
      kind: 'rate-limit',
      message: `agy-cli rate limited: ${combined.slice(0, ERROR_DETAIL_LIMIT)}`,
    }
  }
  if (REQUEST_ERROR_PATTERN.test(combined)) {
    return {
      kind: 'request',
      message: `agy-cli rejected the request: ${combined.slice(0, ERROR_DETAIL_LIMIT)}`,
    }
  }
  if (NETWORK_ERROR_PATTERN.test(combined)) {
    return {
      kind: 'network',
      message: `agy-cli network error: ${combined.slice(0, ERROR_DETAIL_LIMIT)}`,
    }
  }

  const detail = params.stderr.trim() || params.stdout.trim() || `exit code ${params.exitCode ?? 'unknown'}`
  return {
    kind: 'server',
    message: `agy-cli failed (${params.exitCode ?? 'signal'}): ${detail.slice(0, SERVER_ERROR_DETAIL_LIMIT)}`,
  }
}
