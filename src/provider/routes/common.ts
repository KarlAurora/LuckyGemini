import type { AgyDriver } from '../../agy/driver.js'
import type { AffectManager } from '../../bot/affect.js'
import type { GroupChatHandler } from '../../bot/chat-handler.js'
import type { BotEventHandler } from '../../bot/events.js'
import type { GroupPresenceManager } from '../../bot/presence.js'
import type { ChatRuntimeState } from '../../bot/session-scope.js'
import type { StickerManager } from '../../bot/stickers.js'
import type { Config } from '../../config.js'
import type { LorebookEngine } from '../../lorebook/engine.js'
import type { BilibiliVideoCache } from '../../media/bilibili.js'
import type { GroupMemoryManager } from '../../memory/manager.js'
import { BYTES_PER_MB, parseFiniteNumber } from '../../utils/math.js'
import { formatErrorMessage, readStreamBytesBounded } from '../../utils/text.js'
import type { WorkspaceConfigManager } from '../../workspace/config.js'
import type { AgyAiProviderService } from '../service.js'

export { parseFiniteNumber }

export const HEALTH_CHECK_PROMPT = '只回复两个字母：OK'
export const MAX_FILE_STEM_LEN = 48
export const MAX_LORE_PREVIEW_LEN = 260
export const DEFAULT_MANUAL_MEMORY_IMPORTANCE = 8
export const STICKER_CACHE_CONTROL = 'public, max-age=3600'
export const MAX_STICKER_BYTES = 8 * BYTES_PER_MB
export const MAX_JSON_BODY_BYTES = 2 * BYTES_PER_MB
export const DEFAULT_STICKER_EMOTION = '通用'
export const AI_PROVIDER_TEST_PREVIEW_LEN = 200
export const LUCKY_GEMINI_TEST_PREVIEW_LEN = 120

const MAX_PUBLIC_ERROR_LENGTH = 240
const WINDOWS_PATH_REGEX = /[A-Za-z]:\\[^\s"'<>]+/g
const POSIX_PATH_REGEX = /(?:\/(?:home|Users|root|var|etc|tmp|opt|usr)\/[^\s"'<>]+)/g
const NON_STEM_CHAR_REGEX = /[^\w\u4e00-\u9fff-]+/g
const EDGE_UNDERSCORE_REGEX = /^_+|_+$/g
const NEWLINE_SPLIT_REGEX = /[\r\n]+/
const WHITESPACE_SPLIT_REGEX = /[,，\s]+/
const COMMA_SPLIT_REGEX = /[,，、\r\n]+/

export type JsonRecord = Record<string, unknown>

/** Error raised when an incoming HTTP request body exceeds its configured streaming byte limit. */
export class PayloadTooLargeError extends Error {
  readonly name = 'PayloadTooLargeError'
  readonly status = 413
}

/** Runtime dependencies injected into LuckyGemini's WebUI HTTP route handler. */
export interface LuckyGeminiWebUiDeps {
  provider: AgyAiProviderService
  driver?: Pick<AgyDriver, 'checkHealth'>
  lorebook: LorebookEngine
  memory: GroupMemoryManager
  stickers: StickerManager
  bilibiliCache?: BilibiliVideoCache
  presence?: GroupPresenceManager
  affect?: AffectManager
  workspaces?: WorkspaceConfigManager
  getChatHandler?: () =>
    | (Pick<GroupChatHandler, 'clearScopeCaches'> &
        Partial<Pick<GroupChatHandler, 'clearAllScopeCaches'>>)
    | undefined
  getEventHandler?: () =>
    | (Pick<BotEventHandler, 'clearScopeCaches'> &
        Partial<Pick<BotEventHandler, 'clearAllScopeCaches'>>)
    | undefined
  runtime: ChatRuntimeState
  getDataDir: () => Promise<string>
  reloadAssets: () => Promise<{ presets: number; lorebooks: number }>
  applyConfigInRuntime?: (next: Config) => void
}

/**
 * Reads a Request body stream up to `maxBytes`, aborting early if exceeded (protects chunked requests).
 */
export async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
  label = '请求体',
): Promise<Uint8Array> {
  const limitMessage = `${label}过大，超过 ${Math.round(maxBytes / BYTES_PER_MB)} MB 上限`
  const declaredLen = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new PayloadTooLargeError(limitMessage)
  }
  if (!request.body) {
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      throw new PayloadTooLargeError(limitMessage)
    }
    return bytes
  }

  const readResult = await readStreamBytesBounded(request.body, maxBytes)
  if (readResult.isTooLarge) {
    throw new PayloadTooLargeError(limitMessage)
  }
  return readResult.bytes
}

/**
 * Formats an error for WebUI clients, redacting host filesystem paths and capping length.
 */
export function getErrorMessage(error: unknown): string {
  return formatErrorMessage(error)
    .replace(WINDOWS_PATH_REGEX, '<path>')
    .replace(POSIX_PATH_REGEX, '<path>')
    .slice(0, MAX_PUBLIC_ERROR_LENGTH)
}

/** Builds a standardized `{ success: true, data }` JSON HTTP response. */
export function createJsonOkResponse(data: unknown, status = 200): Response {
  return Response.json({ success: true, data }, { status })
}

/** Builds a standardized `{ success: false, message }` JSON error HTTP response. */
export function createJsonErrorResponse(message: string, status = 400): Response {
  return Response.json({ success: false, message }, { status })
}

/** Builds a 200 or 404 JSON response based on whether the target resource was found. */
export function createFoundOr404Response(isFound: boolean, notFoundMessage: string): Response {
  return Response.json(
    { success: isFound, data: { ok: isFound }, ...(isFound ? {} : { message: notFoundMessage }) },
    { status: isFound ? 200 : 404 },
  )
}

/** Parses a bounded JSON object body, returning `undefined` when empty, invalid, or non-object. */
export async function tryReadJsonBody<T = JsonRecord>(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<T | undefined> {
  const bytes = await readBoundedRequestBytes(request, maxBytes)
  if (bytes.byteLength === 0) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : undefined
  } catch {
    return undefined
  }
}

/** Parses a bounded JSON object body, defaulting to `{}` on empty or invalid input. */
export async function readJsonBody<T = JsonRecord>(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<T> {
  return (await tryReadJsonBody<T>(request, maxBytes)) ?? ({} as T)
}

/** Decodes a URI component safely, returning `undefined` on malformed percent-encoding. */
export function safeDecodeUriComponent(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

/** Normalizes an untrusted asset name into a safe bounded filename stem. */
export function sanitizeFileStem(name: string, fallback: string): string {
  const stem = name
    .replace(NON_STEM_CHAR_REGEX, '_')
    .replace(EDGE_UNDERSCORE_REGEX, '')
    .slice(0, MAX_FILE_STEM_LEN)
  return stem || fallback
}

/** Parses a string or array input into trimmed non-empty strings using the requested delimiter mode. */
export function parseStringList(
  input: unknown,
  mode: 'comma' | 'newline' | 'whitespace' = 'comma',
): string[] | undefined {
  if (input === undefined) return undefined
  if (Array.isArray(input)) {
    return input.map((value) => String(value).trim()).filter(Boolean)
  }
  if (typeof input === 'string') {
    const splitter =
      mode === 'newline'
        ? NEWLINE_SPLIT_REGEX
        : mode === 'whitespace'
          ? WHITESPACE_SPLIT_REGEX
          : COMMA_SPLIT_REGEX
    return input
      .split(splitter)
      .map((value) => value.trim())
      .filter(Boolean)
  }
  return undefined
}

/** Triggers live model discovery via `AgyAiProviderService` and returns the JSON response. */
export async function handleDiscoverModels(provider: AgyAiProviderService): Promise<Response> {
  try {
    const models = await provider.discoverModels(true)
    return createJsonOkResponse({ models })
  } catch (error) {
    return createJsonErrorResponse(getErrorMessage(error), 502)
  }
}

/** Executes either a lightweight `ping` health probe or a live chat smoke test. */
export async function handleHealthTest(
  provider: AgyAiProviderService,
  request: Request,
  options: {
    maxPreviewLen: number
    driver?: Pick<AgyDriver, 'checkHealth'>
  },
): Promise<Response> {
  const startedAtMs = Date.now()
  const payload = await readJsonBody<{ model?: string; mode?: 'chat' | 'ping' }>(request)

  if (payload.mode === 'ping' && options.driver) {
    const probe = await options.driver.checkHealth()
    return createJsonOkResponse({
      ok: probe.isOk,
      latency: probe.latencyMs,
      models: probe.models.map((item) => item.id),
      ...(probe.error ? { error: probe.error } : {}),
    })
  }

  try {
    const model =
      typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : undefined
    const result = await provider.chat(HEALTH_CHECK_PROMPT, { model })
    return createJsonOkResponse({
      ok: true,
      latency: Date.now() - startedAtMs,
      model: result.model,
      text: result.text.trim().slice(0, options.maxPreviewLen),
    })
  } catch (error) {
    return createJsonOkResponse({
      ok: false,
      latency: Date.now() - startedAtMs,
      error: getErrorMessage(error),
    })
  }
}

/**
 * Cleans up all runtime state associated with a deleted or merged group workspace
 * (affect, presence, workspace override, chat caches, event cooldowns, and Bilibili sightings).
 */
export async function cleanupGroupWorkspace(
  deps: Pick<
    LuckyGeminiWebUiDeps,
    'affect' | 'presence' | 'workspaces' | 'getChatHandler' | 'getEventHandler' | 'bilibiliCache'
  >,
  scopeId: string,
): Promise<void> {
  await deps.affect?.deleteGroup(scopeId)
  deps.presence?.deleteGroup(scopeId)
  deps.workspaces?.resetGroupOverride(scopeId)
  deps.getChatHandler?.()?.clearScopeCaches(scopeId)
  deps.getEventHandler?.()?.clearScopeCaches(scopeId)
  await deps.bilibiliCache?.clearScopeSightings(scopeId).catch(() => {})
}
