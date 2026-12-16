import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseLorebookJson } from '../../lorebook/loader.js'
import {
  BUILTIN_PERSONA_PRESETS,
  BUILTIN_STYLE_PRESETS,
  normalizePersonaPreset,
} from '../../persona/presets.js'
import { atomicWriteFile } from '../../utils/fs.js'
import {
  MAX_LORE_PREVIEW_LEN,
  createJsonErrorResponse,
  createJsonOkResponse,
  getErrorMessage,
  readJsonBody,
  sanitizeFileStem,
  tryReadJsonBody,
  type LuckyGeminiWebUiDeps,
} from './common.js'

const LINE_SPLIT_REGEX = /\r?\n/

interface JsonImportPayload {
  filename?: string
  content?: unknown
}

async function importJsonAsset<T>(params: {
  request: Request
  deps: LuckyGeminiWebUiDeps
  emptyMessage: string
  errorPrefix: string
  defaultSubdir: string
  configuredDir: string
  fallbackStemPrefix: string
  resolveRawName: (payload: JsonImportPayload, parsed: unknown) => string
  validate: (parsed: unknown, stem: string) => T | undefined
  invalidMessage: string
  buildResponse: (validated: T) => unknown
}): Promise<Response> {
  const payload = await tryReadJsonBody<JsonImportPayload>(params.request)
  if (!payload || payload.content === undefined) {
    return createJsonErrorResponse(params.emptyMessage, 400)
  }

  try {
    const parsed =
      typeof payload.content === 'string' ? JSON.parse(payload.content) : payload.content
    const stem = sanitizeFileStem(
      params.resolveRawName(payload, parsed),
      `${params.fallbackStemPrefix}_${Date.now()}`,
    )
    const validated = params.validate(parsed, stem)
    if (!validated) {
      return createJsonErrorResponse(params.invalidMessage, 400)
    }

    const dataDir = await params.deps.getDataDir()
    const targetDir = params.configuredDir.trim() || join(dataDir, params.defaultSubdir)
    await mkdir(targetDir, { recursive: true })
    await atomicWriteFile(join(targetDir, `${stem}.json`), JSON.stringify(parsed, null, 2))
    await params.deps.reloadAssets()
    return createJsonOkResponse(params.buildResponse(validated))
  } catch (error) {
    return createJsonErrorResponse(`${params.errorPrefix}${getErrorMessage(error)}`, 400)
  }
}

/** Handles persona preset and SillyTavern lorebook inspection, import, reload, and dry-run routes. */
export async function handleAssetRoutes(
  path: string,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (path === '/api/luckygemini/presets' && request.method === 'GET') {
    const mergedPersonas = new Map<
      string,
      {
        id: string
        label: string
        source: 'builtin' | 'file'
        persona: (typeof BUILTIN_PERSONA_PRESETS)[string]['persona']
        style?: (typeof BUILTIN_PERSONA_PRESETS)[string]['style']
      }
    >()
    for (const preset of Object.values(BUILTIN_PERSONA_PRESETS)) {
      mergedPersonas.set(preset.id, {
        id: preset.id,
        label: preset.label,
        source: 'builtin',
        persona: preset.persona,
        ...(preset.style ? { style: preset.style } : {}),
      })
    }
    for (const preset of deps.runtime.filePresets.values()) {
      mergedPersonas.set(preset.id, {
        id: preset.id,
        label: preset.label,
        source: 'file',
        persona: preset.persona,
        ...(preset.style ? { style: preset.style } : {}),
      })
    }
    const styles = Object.entries(BUILTIN_STYLE_PRESETS).map(([id, style]) => ({
      id,
      ...style,
    }))
    return createJsonOkResponse({ personas: [...mergedPersonas.values()], styles })
  }

  if (path === '/api/luckygemini/presets/import' && request.method === 'POST') {
    return importJsonAsset({
      request,
      deps,
      emptyMessage: '请提供有效的 JSON 内容',
      errorPrefix: '导入失败：',
      defaultSubdir: 'personas',
      configuredDir: deps.runtime.config.persona.presetsDir,
      fallbackStemPrefix: 'preset',
      resolveRawName: (payload, parsed) => {
        const record = parsed as { id?: unknown; data?: { name?: unknown } } | null
        return String(payload.filename ?? record?.id ?? record?.data?.name ?? 'preset')
      },
      validate: (parsed, stem) => normalizePersonaPreset(parsed, stem),
      invalidMessage: '无法识别的人设 JSON 格式（支持 LuckyGemini 预设与 SillyTavern Card V2）',
      buildResponse: (normalized) => ({
        id: normalized.id,
        label: normalized.label,
        source: 'file',
        persona: normalized.persona,
        ...(normalized.style ? { style: normalized.style } : {}),
      }),
    })
  }

  if (path === '/api/luckygemini/lorebooks' && request.method === 'GET') {
    return createJsonOkResponse({ books: deps.lorebook.listBooks() })
  }

  if (path === '/api/luckygemini/lorebooks/reload' && request.method === 'POST') {
    const counts = await deps.reloadAssets()
    return createJsonOkResponse({ ...counts, books: deps.lorebook.listBooks() })
  }

  if (path === '/api/luckygemini/lorebooks/import' && request.method === 'POST') {
    return importJsonAsset({
      request,
      deps,
      emptyMessage: '请提供世界书 JSON 内容',
      errorPrefix: '世界书格式解析失败：',
      defaultSubdir: 'lorebooks',
      configuredDir: deps.runtime.config.lorebook.lorebooksDir,
      fallbackStemPrefix: 'lore',
      resolveRawName: (payload, parsed) => {
        const record = parsed as { name?: unknown } | null
        return String(payload.filename ?? record?.name ?? 'lorebook')
      },
      validate: (parsed, stem) => parseLorebookJson(parsed, stem),
      invalidMessage: '世界书格式解析失败',
      buildResponse: (validated) => ({
        id: validated.id,
        name: validated.name,
        entries: validated.entries.length,
        books: deps.lorebook.listBooks(),
      }),
    })
  }

  if (path === '/api/luckygemini/lorebooks/test' && request.method === 'POST') {
    const payload = await readJsonBody<{ text?: string; scopeId?: string }>(request)
    const text = typeof payload.text === 'string' ? payload.text : ''
    const scopeId =
      typeof payload.scopeId === 'string' && payload.scopeId.trim()
        ? payload.scopeId.trim()
        : undefined
    const scan = deps.lorebook.scan({
      messages: text.split(LINE_SPLIT_REGEX).filter(Boolean),
      scopeId,
      dryRun: true,
    })
    return createJsonOkResponse({
      totalTokens: scan.totalTokens,
      budgetTruncated: scan.budgetTruncated,
      activated: scan.activated.map((match) => ({
        bookId: match.entry.bookId,
        uid: match.entry.uid,
        comment: match.entry.comment,
        matchedBy: match.matchedBy,
        matchedKeys: match.matchedKeys,
        recursionDepth: match.recursionDepth,
        position: match.entry.position,
        order: match.entry.order,
        estimatedTokens: match.estimatedTokens,
        content: match.entry.content.slice(0, MAX_LORE_PREVIEW_LEN),
      })),
    })
  }

  return undefined
}
