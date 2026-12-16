import type { AffectManager } from '../../bot/affect.js'
import type { ChatRuntimeState, GroupChatHandler } from '../../bot/chat-handler.js'
import type { GroupPresenceManager } from '../../bot/presence.js'
import type { StickerManager } from '../../bot/stickers.js'
import type { AgyDriver } from '../../agy/driver.js'
import type { Config } from '../../config.js'
import type { LorebookEngine } from '../../lorebook/engine.js'
import type { BilibiliVideoCache } from '../../media/bilibili.js'
import type { GroupMemoryManager } from '../../memory/manager.js'
import type { WorkspaceConfigManager } from '../../workspace/config.js'
import type { AgyAiProviderService } from '../service.js'

export const HEALTH_CHECK_PROMPT = '只回复两个字母：OK'
export const MAX_FILE_STEM_LEN = 48
export const MAX_LORE_PREVIEW_LEN = 260
export const DEFAULT_MANUAL_MEMORY_IMPORTANCE = 8
export const STICKER_CACHE_CONTROL = 'public, max-age=3600'
export const MAX_STICKER_BYTES = 8 * 1024 * 1024
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
export const DEFAULT_STICKER_EMOTION = '通用'

/** Error raised when an incoming HTTP request body exceeds its configured streaming byte limit. */
export class PayloadTooLargeError extends Error {
  readonly name = 'PayloadTooLargeError'
  readonly status = 413
}

/** Reads a Request body stream up to `maxBytes`, aborting early if exceeded (protects chunked requests). */
export async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
  label = '请求体',
): Promise<Uint8Array> {
  const declaredLen = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new PayloadTooLargeError(`${label}过大，超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`)
  }
  if (!request.body) {
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      throw new PayloadTooLargeError(`${label}过大，超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`)
    }
    return bytes
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new PayloadTooLargeError(`${label}过大，超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}
export const AI_PROVIDER_TEST_PREVIEW_LEN = 200
export const LUCKY_GEMINI_TEST_PREVIEW_LEN = 120

export type JsonRecord = Record<string, unknown>

/** Runtime dependencies injected into LuckyGemini's WebUI HTTP route handler. */
export interface LuckyGeminiWebUiDeps {
  provider: AgyAiProviderService
  driver?: Pick<AgyDriver, 'healthCheck'>
  lorebook: LorebookEngine
  memory: GroupMemoryManager
  stickers: StickerManager
  bilibiliCache?: BilibiliVideoCache
  presence?: GroupPresenceManager
  affect?: AffectManager
  workspaces?: WorkspaceConfigManager
  chatHandler?: Pick<GroupChatHandler, 'clearScopeCaches'> &
    Partial<Pick<GroupChatHandler, 'clearAllScopeCaches'>>
  getChatHandler?: () =>
    | (Pick<GroupChatHandler, 'clearScopeCaches'> &
        Partial<Pick<GroupChatHandler, 'clearAllScopeCaches'>>)
    | undefined
  runtime: ChatRuntimeState
  getDataDir: () => Promise<string>
  reloadAssets: () => Promise<{ presets: number; lorebooks: number }>
  applyConfigInRuntime?: (next: Config) => void
}

const WINDOWS_PATH_RE = /[A-Za-z]:\\[^\s"'<>]+/g
const POSIX_PATH_RE = /(?:\/(?:home|Users|root|var|etc|tmp|opt|usr)\/[^\s"'<>]+)/g

export function getErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  // Redact host filesystem paths and truncate noisy subprocess stderr before returning to WebUI clients
  return raw
    .replace(WINDOWS_PATH_RE, '<path>')
    .replace(POSIX_PATH_RE, '<path>')
    .slice(0, 240)
}

export function jsonOk(data: unknown, status = 200): Response {
  return Response.json({ success: true, data }, { status })
}

export function jsonErr(message: string, status = 400): Response {
  return Response.json({ success: false, message }, { status })
}

export function jsonFoundOr404(ok: boolean, notFoundMessage: string): Response {
  return Response.json(
    { success: ok, data: { ok }, ...(ok ? {} : { message: notFoundMessage }) },
    { status: ok ? 200 : 404 },
  )
}

export async function readJsonBody<T = JsonRecord>(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<T> {
  const bytes = await readBoundedRequestBytes(request, maxBytes)
  if (bytes.byteLength === 0) return {} as T
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T
    }
    return {} as T
  } catch {
    return {} as T
  }
}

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

export function parseFiniteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') {
    return undefined
  }
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : undefined
}

export function safeDecodeUriComponent(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

export function sanitizeFileStem(name: string, fallback: string): string {
  const stem = name
    .replace(/[^\w\u4e00-\u9fff-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_FILE_STEM_LEN)
  return stem || fallback
}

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
        ? /[\r\n]+/
        : mode === 'whitespace'
          ? /[,，\s]+/
          : /[,，、\r\n]+/
    return input
      .split(splitter)
      .map((value) => value.trim())
      .filter(Boolean)
  }
  return undefined
}

export async function handleDiscoverModels(provider: AgyAiProviderService): Promise<Response> {
  try {
    const models = await provider.discoverModels(true)
    return jsonOk({ models })
  } catch (error) {
    return jsonErr(getErrorMessage(error), 502)
  }
}

export async function handleHealthTest(
  provider: AgyAiProviderService,
  request: Request,
  options: {
    maxPreviewLen: number
    driver?: Pick<AgyDriver, 'healthCheck'>
  },
): Promise<Response> {
  const startedAtMs = Date.now()
  const payload = await readJsonBody<{ model?: string; mode?: 'chat' | 'ping' }>(request)

  if (payload.mode === 'ping' && options.driver) {
    const probe = await options.driver.healthCheck()
    return jsonOk({
      ok: probe.ok,
      latency: probe.latencyMs,
      models: probe.models.map((item) => item.id),
      ...(probe.error ? { error: probe.error } : {}),
    })
  }

  try {
    const model =
      typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : undefined
    const result = await provider.chat(HEALTH_CHECK_PROMPT, { model })
    return jsonOk({
      ok: true,
      latency: Date.now() - startedAtMs,
      model: result.model,
      text: result.text.trim().slice(0, options.maxPreviewLen),
    })
  } catch (error) {
    return jsonOk({
      ok: false,
      latency: Date.now() - startedAtMs,
      error: getErrorMessage(error),
    })
  }
}

export async function cleanupGroupWorkspace(
  deps: LuckyGeminiWebUiDeps,
  scopeId: string,
): Promise<void> {
  await deps.affect?.deleteGroup(scopeId)
  deps.presence?.deleteGroup(scopeId)
  deps.workspaces?.resetGroupOverride(scopeId)
  const chatHandler = deps.chatHandler ?? deps.getChatHandler?.()
  chatHandler?.clearScopeCaches(scopeId)
}
