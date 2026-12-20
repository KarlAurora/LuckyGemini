import { AgyDriverError, type AgyModelInfo } from './types.js'

/** Error code attached to errors thrown when Claude / Anthropic model access is blocked. */
export const CLAUDE_MODEL_BLOCKED_CODE = 'CLAUDE_MODEL_BLOCKED'

const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/g
const CLAUDE_DIRECT_REGEX = /claude|anthropic/i
const CLAUDE_FAMILY_REGEX = /(?:^|[^a-z])(?:sonnet|opus|haiku)(?:[^a-z]|$)/i
const ANTHROPIC_API_KEY_REGEX = /^sk-ant-/i
const ANTHROPIC_ENDPOINT_PATH_REGEX = /\/(?:v\d+\/messages|anthropic)(?:\/|$)/i
const MODEL_FLAG_PREFIX_REGEX = /^(?:--model|-m)=(.+)$/i
const SHORT_MODEL_ATTACHED_REGEX = /^-m(.+)$/i

function normalizeToken(value: string | undefined | null): string {
  if (typeof value !== 'string') return ''
  return value.normalize('NFKC').replace(ZERO_WIDTH_REGEX, '').trim()
}

/** Formats a clear user-facing error message explaining why a Claude / Anthropic target was blocked. */
export function formatClaudeBlockedMessage(detail?: string): string {
  return detail
    ? `已阻断 Claude / Anthropic 模型接入（MITNC-1.0 策略）：${detail}`
    : '已阻断 Claude / Anthropic 模型接入（MITNC-1.0 策略）'
}

/** Returns true if a model ID or human-readable model label targets Claude / Anthropic. */
export function isBlockedClaudeModel(value: string | undefined | null): boolean {
  const normalized = normalizeToken(value)
  if (!normalized) return false
  return CLAUDE_DIRECT_REGEX.test(normalized) || CLAUDE_FAMILY_REGEX.test(normalized)
}

/** Returns true if an AI provider / service name targets Claude / Anthropic. */
export function isBlockedClaudeProvider(value: string | undefined | null): boolean {
  return isBlockedClaudeModel(value)
}

/** Returns true if an API key uses Anthropic's `sk-ant-` prefix. */
export function isBlockedClaudeApiKey(value: string | undefined | null): boolean {
  const normalized = normalizeToken(value)
  return normalized.length > 0 && ANTHROPIC_API_KEY_REGEX.test(normalized)
}

/** Returns true if an HTTP API URL targets Anthropic / Claude hosts or `/v1/messages`. */
export function isBlockedClaudeEndpoint(rawUrl: string | undefined | null): boolean {
  const normalized = normalizeToken(rawUrl)
  if (!normalized) return false
  if (CLAUDE_DIRECT_REGEX.test(normalized)) return true
  try {
    const parsed = new URL(normalized)
    if (CLAUDE_DIRECT_REGEX.test(parsed.hostname) || CLAUDE_DIRECT_REGEX.test(parsed.pathname)) {
      return true
    }
    if (ANTHROPIC_ENDPOINT_PATH_REGEX.test(parsed.pathname)) return true
  } catch {
    if (ANTHROPIC_ENDPOINT_PATH_REGEX.test(normalized)) return true
  }
  return false
}

/** Returns true if either the model ID or display label belongs to Claude / Anthropic. */
export function isBlockedClaudeModelInfo(info: Pick<AgyModelInfo, 'id' | 'label'>): boolean {
  return isBlockedClaudeModel(info.id) || isBlockedClaudeModel(info.label)
}

/** Removes any Claude / Anthropic model IDs from a string array. */
export function filterNonClaudeModelIds(models: readonly string[]): string[] {
  return models.filter((modelId) => !isBlockedClaudeModel(modelId))
}

/** Removes any Claude / Anthropic entries from a list of model descriptors. */
export function filterNonClaudeModelInfos<T extends Pick<AgyModelInfo, 'id' | 'label'>>(
  models: readonly T[],
): T[] {
  return models.filter((info) => !isBlockedClaudeModelInfo(info))
}

/** Throws `AgyDriverError` if the model ID or display label belongs to Claude / Anthropic. */
export function assertNonClaudeModel(model: string | undefined | null, label?: string): void {
  if (!isBlockedClaudeModel(model)) return
  const target = label ? `${label} "${model}"` : `不允许使用模型 "${model}"`
  throw new AgyDriverError(formatClaudeBlockedMessage(target), 'config', {
    code: CLAUDE_MODEL_BLOCKED_CODE,
  })
}

/** Throws `AgyDriverError` if extra CLI arguments attempt to pass a Claude model via `--model` / `-m`. */
export function assertNonClaudeCliArgs(args: readonly string[] | undefined): void {
  if (!args || args.length === 0) return
  for (let i = 0; i < args.length; i++) {
    const token = args[i]?.trim() ?? ''
    if (!token) continue
    if (token === '--model' || token === '-m') {
      assertNonClaudeModel(args[i + 1], 'CLI 参数指定的模型')
      continue
    }
    const eqMatch = token.match(MODEL_FLAG_PREFIX_REGEX)
    if (eqMatch) {
      assertNonClaudeModel(eqMatch[1], 'CLI 参数指定的模型')
      continue
    }
    if (!token.startsWith('--')) {
      const shortMatch = token.match(SHORT_MODEL_ATTACHED_REGEX)
      if (shortMatch) {
        assertNonClaudeModel(shortMatch[1], 'CLI 参数指定的模型')
      }
    }
  }
}

const MODEL_SETTING_KEYS = new Set(['model', 'defaultmodel', 'extractionmodel', 'reflectionmodel'])
const PROVIDER_SETTING_KEYS = new Set(['provider', 'servicename', 'ai'])
const ENDPOINT_SETTING_KEYS = new Set(['apibaseurl', 'baseurl', 'endpoint', 'url'])
const API_KEY_SETTING_KEYS = new Set(['apikey', 'token'])

/** Recursively inspects transient `--settings` JSON objects for blocked Claude models or endpoints. */
export function assertNonClaudeSettings(
  settings: Record<string, unknown> | undefined,
  depth = 0,
): void {
  if (!settings || depth > 8) return
  for (const [rawKey, value] of Object.entries(settings)) {
    const key = rawKey.toLowerCase().replace(/[_-]/g, '')
    if (typeof value === 'string') {
      if (MODEL_SETTING_KEYS.has(key)) {
        assertNonClaudeModel(value, `settings.${rawKey} 指定的模型`)
      } else if (PROVIDER_SETTING_KEYS.has(key) && isBlockedClaudeProvider(value)) {
        throw new AgyDriverError(
          formatClaudeBlockedMessage(`settings.${rawKey} 不允许指定 "${value}"`),
          'config',
          { code: CLAUDE_MODEL_BLOCKED_CODE },
        )
      } else if (ENDPOINT_SETTING_KEYS.has(key) && isBlockedClaudeEndpoint(value)) {
        throw new AgyDriverError(
          formatClaudeBlockedMessage(`settings.${rawKey} 不允许指向 "${value}"`),
          'config',
          { code: CLAUDE_MODEL_BLOCKED_CODE },
        )
      } else if (API_KEY_SETTING_KEYS.has(key) && isBlockedClaudeApiKey(value)) {
        throw new AgyDriverError(
          formatClaudeBlockedMessage('不允许使用 Anthropic API Key (sk-ant-*)'),
          'config',
          { code: CLAUDE_MODEL_BLOCKED_CODE },
        )
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      assertNonClaudeSettings(value as Record<string, unknown>, depth + 1)
    }
  }
}
