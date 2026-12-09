import type { AgyErrorKind, AgyModelInfo, AgyStreamEvent, AgyUsage } from './types.js'

const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

export function splitThinkingBlock(content: string): { text: string; reasoning?: string } {
  const match = content.match(/^\s*<think>([\s\S]*?)(?:<\/think>\s*|$)/)
  if (!match) return { text: content }
  return {
    text: content.slice(match[0].length),
    reasoning: match[1].trim() || undefined,
  }
}

/**
 * Stateful streaming filter that removes leading `<think>...</think>` blocks
 * without introducing buffering latency once the visible answer begins.
 */
export class StreamThinkingFilter {
  private state: 'start' | 'thinking' | 'answer' = 'start'
  private held = ''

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
    const end = this.held.indexOf(THINK_CLOSE)
    if (end < 0) {
      this.held = this.held.slice(-(THINK_CLOSE.length - 1))
      return ''
    }
    const rest = this.held.slice(end + THINK_CLOSE.length).trimStart()
    this.state = 'answer'
    this.held = ''
    return rest
  }

  flush(): string {
    return this.state === 'start' ? this.release() : ''
  }

  private release(): string {
    const out = this.held
    this.state = 'answer'
    this.held = ''
    return out
  }
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return undefined
}

export function extractUsage(rawUsage: unknown): AgyUsage | undefined {
  if (!rawUsage || typeof rawUsage !== 'object') return undefined
  const u = rawUsage as Record<string, unknown>
  const input = toNumber(u.input_tokens ?? u.prompt_tokens ?? u.input)
  const output = toNumber(u.output_tokens ?? u.completion_tokens ?? u.output)
  const thinking = toNumber(u.thinking_tokens ?? u.reasoning_tokens)
  const cacheRead = toNumber(u.cache_read_tokens ?? u.cached_tokens)
  const total = toNumber(u.total_tokens ?? u.total)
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
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fallback: locate the outermost JSON object if diagnostic text was prefixed/suffixed
    const first = trimmed.indexOf('{')
    const last = trimmed.lastIndexOf('}')
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(trimmed.slice(first, last + 1))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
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
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          if (typeof obj.text === 'string') return obj.text
          if (typeof obj.content === 'string') return obj.content
        }
        return ''
      })
      .filter(Boolean)
    if (parts.length > 0) return parts.join('')
  }
  return undefined
}

export interface ParsedAgyJson {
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

export function parseAgyJsonOutput(stdout: string, fallbackModel: string): ParsedAgyJson {
  const obj = tryParseJsonObject(stdout)
  if (!obj) {
    const { text, reasoning } = splitThinkingBlock(stdout.trim())
    return {
      text,
      model: fallbackModel,
      ...(reasoning ? { reasoning } : {}),
      raw: { rawText: stdout },
    }
  }

  const status = typeof obj.status === 'string' ? obj.status : undefined
  const error =
    typeof obj.error === 'string'
      ? obj.error
      : obj.error && typeof obj.error === 'object' && typeof (obj.error as Record<string, unknown>).message === 'string'
        ? String((obj.error as Record<string, unknown>).message)
        : undefined

  const rawText =
    extractTextFromField(obj.response) ??
    extractTextFromField(obj.result) ??
    extractTextFromField(obj.text) ??
    extractTextFromField(obj.content) ??
    (obj.structured_output !== undefined ? JSON.stringify(obj.structured_output) : '')

  const { text, reasoning: thinkReasoning } = splitThinkingBlock(rawText)
  const explicitReasoning =
    typeof obj.reasoning === 'string' && obj.reasoning.trim()
      ? obj.reasoning.trim()
      : typeof obj.thinking === 'string' && obj.thinking.trim()
        ? obj.thinking.trim()
        : undefined

  const conversationId =
    typeof obj.conversation_id === 'string' && obj.conversation_id
      ? obj.conversation_id
      : typeof obj.session_id === 'string' && obj.session_id
        ? obj.session_id
        : undefined

  const model =
    typeof obj.model === 'string' && obj.model.trim()
      ? obj.model.trim()
      : fallbackModel

  const structuredOutput =
    obj.structured_output !== undefined
      ? obj.structured_output
      : tryParseStructuredFromText(text)

  return {
    text,
    model,
    conversationId,
    reasoning: explicitReasoning ?? thinkReasoning,
    structuredOutput,
    usage: extractUsage(obj.usage ?? obj.stats),
    status,
    error,
    raw: obj,
  }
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
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim())
    } catch {
      return undefined
    }
  }
  return undefined
}

export function parseAgyStreamLine(line: string): AgyStreamEvent | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  const obj = tryParseJsonObject(trimmed)
  if (!obj) return undefined

  const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : ''

  if (type === 'init' || type === 'session_start') {
    return {
      type: 'init',
      sessionId:
        typeof obj.session_id === 'string'
          ? obj.session_id
          : typeof obj.conversation_id === 'string'
            ? obj.conversation_id
            : undefined,
      model: typeof obj.model === 'string' ? obj.model : undefined,
    }
  }

  if (type === 'error') {
    const message =
      typeof obj.message === 'string'
        ? obj.message
        : typeof obj.error === 'string'
          ? obj.error
          : JSON.stringify(obj)
    return {
      type: 'error',
      message,
      code: typeof obj.code === 'string' ? obj.code : undefined,
    }
  }

  if (type === 'thinking' || type === 'reasoning') {
    const text = extractTextFromField(obj.content ?? obj.text ?? obj.delta) ?? ''
    if (!text) return undefined
    return { type: 'reasoning', text }
  }

  if (type === 'message' || type === 'step_update' || type === 'assistant' || type === 'delta' || type === 'content_block_delta') {
    const role = typeof obj.role === 'string' ? obj.role.toLowerCase() : 'assistant'
    if (role !== 'assistant' && role !== 'model' && role !== '') return undefined
    const text =
      extractTextFromField(obj.content) ??
      extractTextFromField(obj.text) ??
      extractTextFromField(obj.response) ??
      (typeof obj.delta === 'string' ? obj.delta : undefined)
    if (!text) return undefined
    const isCumulative = obj.delta === false
    return { type: 'delta', text, isCumulative }
  }

  if (type === 'result' || type === 'done' || type === 'complete') {
    const text =
      extractTextFromField(obj.response) ??
      extractTextFromField(obj.result) ??
      extractTextFromField(obj.text) ??
      extractTextFromField(obj.content)
    return {
      type: 'result',
      text,
      model: typeof obj.model === 'string' ? obj.model : undefined,
      conversationId:
        typeof obj.conversation_id === 'string'
          ? obj.conversation_id
          : typeof obj.session_id === 'string'
            ? obj.session_id
            : undefined,
      usage: extractUsage(obj.usage ?? obj.stats),
      structuredOutput: obj.structured_output,
      raw: obj,
    }
  }

  return undefined
}

/**
 * Parses output from `agy models`:
 *   Fetching available models...
 *   gemini-4-neon-high\tGemini 4 Neon (High)
 */
export function parseAgyModelsOutput(stdout: string): AgyModelInfo[] {
  const models: AgyModelInfo[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^(fetching|loading|available|model\s+id|---|===)/i.test(line)) continue
    let id = ''
    let label = ''
    if (line.includes('\t')) {
      const [first, ...rest] = line.split('\t')
      id = first.trim()
      label = rest.join(' ').trim() || id
    } else {
      const match = line.match(/^([a-zA-Z0-9._:/-]+)(?:\s{2,}(.+))?$/)
      if (!match) continue
      id = match[1].trim()
      label = (match[2] ?? id).trim()
    }
    if (!id || id.endsWith('...') || seen.has(id)) continue
    seen.add(id)
    models.push({ id, label })
  }
  return models
}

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
      message: 'agy-cli binary was not found. Please install Antigravity CLI (`agy`) or configure `agy.binaryPath`.',
    }
  }
  const combined = `${params.stderr}\n${params.stdout}`.trim()
  if (/auth(?:entication)?\s*required|not\s+authenticated|unauthenticated|please\s+log\s*in|401|403/i.test(combined)) {
    return {
      kind: 'auth',
      message: `agy-cli is not authenticated. Run \`agy\` interactively once to sign in. Details: ${combined.slice(0, 240)}`,
    }
  }
  if (/quota|exhausted|insufficient|credit|balance/i.test(combined)) {
    return {
      kind: 'quota',
      message: `agy-cli quota exhausted: ${combined.slice(0, 240)}`,
    }
  }
  if (/rate[\s_-]?limit|too\s+many\s+requests|429/i.test(combined)) {
    return {
      kind: 'rate-limit',
      message: `agy-cli rate limited: ${combined.slice(0, 240)}`,
    }
  }
  if (/unknown\s+model|invalid\s+model|model\s+not\s+found|invalid\s+flag|flag\s+provided/i.test(combined)) {
    return {
      kind: 'request',
      message: `agy-cli rejected the request: ${combined.slice(0, 240)}`,
    }
  }
  if (/econnrefused|enotfound|network|connection\s+reset|tls|socket/i.test(combined)) {
    return {
      kind: 'network',
      message: `agy-cli network error: ${combined.slice(0, 240)}`,
    }
  }
  const detail = params.stderr.trim() || params.stdout.trim() || `exit code ${params.exitCode ?? 'unknown'}`
  return {
    kind: 'server',
    message: `agy-cli failed (${params.exitCode ?? 'signal'}): ${detail.slice(0, 300)}`,
  }
}
