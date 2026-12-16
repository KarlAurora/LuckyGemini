import {
  BACKUP_SECTION_KEYS,
  MAX_BACKUP_UPLOAD_BYTES,
  decodeAndValidateBackupBundle,
  exportMigrationBundle,
  getMigrationSummary,
  importMigrationBundle,
  readLocalBackupFile,
  saveLocalBackupSnapshot,
  type BackupExportOptions,
  type BackupImportMode,
  type BackupImportOptions,
  type BackupSectionKey,
  type MigrationDeps,
} from '../../migration/manager.js'
import {
  getErrorMessage,
  jsonErr,
  jsonOk,
  readJsonBody,
  safeDecodeUriComponent,
  type JsonRecord,
  type LuckyGeminiWebUiDeps,
} from './common.js'

const BACKUP_DOWNLOAD_PREFIX = '/api/luckygemini/migration/backups/download/'
const VALID_SECTION_SET = new Set<string>(BACKUP_SECTION_KEYS)

function buildMigrationDeps(deps: LuckyGeminiWebUiDeps): MigrationDeps {
  return {
    runtime: deps.runtime,
    memory: deps.memory,
    stickers: deps.stickers,
    workspaces: deps.workspaces,
    affect: deps.affect,
    presence: deps.presence,
    getChatHandler: () => deps.chatHandler ?? deps.getChatHandler?.(),
    getDataDir: deps.getDataDir,
    reloadAssets: deps.reloadAssets,
    applyConfigInRuntime: deps.applyConfigInRuntime,
  }
}

function parseSectionsParam(raw: unknown): BackupSectionKey[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const list = Array.isArray(raw)
    ? raw.map((item) => String(item).trim())
    : typeof raw === 'string'
      ? raw.split(/[,，\s]+/).map((item) => item.trim())
      : []
  const valid = list.filter((item): item is BackupSectionKey => VALID_SECTION_SET.has(item))
  return valid.length > 0 ? [...new Set(valid)] : undefined
}

function parseBoolParam(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true
    if (normalized === '0' || normalized === 'false' || normalized === 'no') return false
  }
  return fallback
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Buffer> {
  const declaredHeader = request.headers.get('content-length')
  if (declaredHeader) {
    const declared = Number(declaredHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`上传文件超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`)
    }
  }

  if (!request.body) {
    const arr = new Uint8Array(await request.arrayBuffer())
    if (arr.byteLength > maxBytes) {
      throw new Error(`上传文件超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`)
    }
    return Buffer.from(arr)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`上传文件超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks, total)
}

async function extractUploadPayload(
  request: Request,
  url: URL,
): Promise<{
  bytes: Buffer
  options: BackupImportOptions
}> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()

  const queryOptions: BackupImportOptions = {
    mode: url.searchParams.get('mode') === 'merge' ? 'merge' : 'replace',
    sections: parseSectionsParam(url.searchParams.get('sections')),
    preserveLocalPaths: parseBoolParam(url.searchParams.get('preserveLocalPaths'), true),
    createAutoBackup: parseBoolParam(url.searchParams.get('createAutoBackup'), true),
  }

  if (contentType.includes('multipart/form-data')) {
    const declaredHeader = request.headers.get('content-length')
    if (declaredHeader) {
      const declared = Number(declaredHeader)
      if (Number.isFinite(declared) && declared > MAX_BACKUP_UPLOAD_BYTES + 256 * 1024) {
        throw new Error(`上传文件超过上限 (${Math.round(MAX_BACKUP_UPLOAD_BYTES / 1024 / 1024)} MB)`)
      }
    }
    const formData = await request.formData()
    const fileEntry = formData.get('file')
    if (!fileEntry || typeof fileEntry === 'string') {
      throw new Error('请选择要上传的迁移包文件')
    }
    if (fileEntry.size > MAX_BACKUP_UPLOAD_BYTES) {
      throw new Error(`上传文件超过上限 (${Math.round(MAX_BACKUP_UPLOAD_BYTES / 1024 / 1024)} MB)`)
    }
    const bytes = Buffer.from(await fileEntry.arrayBuffer())
    let options: BackupImportOptions = { ...queryOptions }
    const rawOptions = formData.get('options')
    if (typeof rawOptions === 'string' && rawOptions.trim()) {
      try {
        const parsed = JSON.parse(rawOptions) as Record<string, unknown>
        options = {
          mode: (parsed.mode === 'merge' ? 'merge' : 'replace') as BackupImportMode,
          sections: parseSectionsParam(parsed.sections),
          preserveLocalPaths: parseBoolParam(parsed.preserveLocalPaths, true),
          createAutoBackup: parseBoolParam(parsed.createAutoBackup, true),
        }
      } catch {
        throw new Error('导入选项 JSON 格式无效')
      }
    }
    return { bytes, options }
  }

  const rawBytes = await readBoundedBytes(request, MAX_BACKUP_UPLOAD_BYTES)

  // Support wrapper JSON payload `{ bundle, mode, sections, preserveLocalPaths, createAutoBackup }`
  if (
    contentType.includes('application/json') &&
    rawBytes.length > 0 &&
    !(rawBytes[0] === 0x1f && rawBytes[1] === 0x8b)
  ) {
    try {
      const parsed = JSON.parse(rawBytes.toString('utf8')) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && 'bundle' in parsed && parsed.bundle !== undefined) {
        const bundleBytes =
          typeof parsed.bundle === 'string'
            ? Buffer.from(parsed.bundle, 'utf8')
            : Buffer.from(JSON.stringify(parsed.bundle), 'utf8')
        return {
          bytes: bundleBytes,
          options: {
            mode: parsed.mode === 'merge' ? 'merge' : 'replace',
            sections: parseSectionsParam(parsed.sections),
            preserveLocalPaths: parseBoolParam(parsed.preserveLocalPaths, true),
            createAutoBackup: parseBoolParam(parsed.createAutoBackup, true),
          },
        }
      }
    } catch {
      // Fall through to let decodeAndValidateBackupBundle produce the structured parse error
    }
  }

  return { bytes: rawBytes, options: queryOptions }
}

/** Handles one-click export, inspect, import, and local rollback snapshot routes. */
export async function handleMigrationRoutes(
  path: string,
  url: URL,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (!path.startsWith('/api/luckygemini/migration')) {
    return undefined
  }

  const migrationDeps = buildMigrationDeps(deps)

  if (path === '/api/luckygemini/migration/summary' && request.method === 'GET') {
    const summary = await getMigrationSummary(migrationDeps)
    return jsonOk(summary)
  }

  if (
    path === '/api/luckygemini/migration/export' &&
    (request.method === 'POST' || request.method === 'GET')
  ) {
    try {
      let exportOptions: BackupExportOptions
      if (request.method === 'GET') {
        if (parseBoolParam(url.searchParams.get('includeSecrets'), false)) {
          return jsonErr('包含敏感凭据的迁移包导出仅支持 POST 请求', 405)
        }
        exportOptions = {
          sections: parseSectionsParam(url.searchParams.get('sections')),
          includeSecrets: false,
          includeStickers: parseBoolParam(url.searchParams.get('includeStickers'), true),
          compress: parseBoolParam(url.searchParams.get('compress'), true),
        }
      } else {
        const body = await readJsonBody<JsonRecord>(request)
        exportOptions = {
          sections: parseSectionsParam(body.sections),
          includeSecrets: parseBoolParam(body.includeSecrets, false),
          includeStickers: parseBoolParam(body.includeStickers, true),
          compress: parseBoolParam(body.compress, true),
        }
      }

      const exported = await exportMigrationBundle(migrationDeps, exportOptions)
      return new Response(new Uint8Array(exported.bytes), {
        status: 200,
        headers: {
          'content-type': exported.contentType,
          'content-disposition': `attachment; filename="${exported.filename}"`,
          'x-luckygemini-filename': exported.filename,
          'cache-control': 'no-store',
        },
      })
    } catch (error) {
      return jsonErr(`导出迁移包失败：${getErrorMessage(error)}`, 500)
    }
  }

  if (path === '/api/luckygemini/migration/inspect' && request.method === 'POST') {
    try {
      const { bytes } = await extractUploadPayload(request, url)
      const { inspection } = decodeAndValidateBackupBundle(bytes)
      return jsonOk(inspection)
    } catch (error) {
      const message = getErrorMessage(error)
      const status = message.includes('上限') ? 413 : 400
      return jsonErr(message, status)
    }
  }

  if (path === '/api/luckygemini/migration/import' && request.method === 'POST') {
    try {
      const { bytes, options } = await extractUploadPayload(request, url)
      const result = await importMigrationBundle(migrationDeps, bytes, options)
      return jsonOk(result)
    } catch (error) {
      const message = getErrorMessage(error)
      const status = message.includes('上限') ? 413 : 400
      return jsonErr(message, status)
    }
  }

  if (path === '/api/luckygemini/migration/backups/create' && request.method === 'POST') {
    try {
      const body = await readJsonBody<JsonRecord>(request)
      const snapshot = await saveLocalBackupSnapshot(migrationDeps, {
        includeSecrets: parseBoolParam(body.includeSecrets, false),
        includeStickers: parseBoolParam(body.includeStickers, true),
        compress: parseBoolParam(body.compress, true),
      })
      return jsonOk({
        filename: snapshot.filename,
        sizeBytes: snapshot.sizeBytes,
        counts: snapshot.counts,
      })
    } catch (error) {
      return jsonErr(`创建本地快照失败：${getErrorMessage(error)}`, 500)
    }
  }

  if (path.startsWith(BACKUP_DOWNLOAD_PREFIX) && request.method === 'GET') {
    const filename = safeDecodeUriComponent(path.slice(BACKUP_DOWNLOAD_PREFIX.length))
    if (!filename) {
      return jsonErr('无效的备份文件名', 400)
    }
    try {
      const file = await readLocalBackupFile(migrationDeps, filename)
      return new Response(new Uint8Array(file.bytes), {
        status: 200,
        headers: {
          'content-type': file.contentType,
          'content-disposition': `attachment; filename="${file.filename}"`,
          'cache-control': 'no-store',
        },
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      return jsonErr(
        code === 'ENOENT' ? '未找到指定备份文件' : getErrorMessage(error),
        code === 'ENOENT' ? 404 : 400,
      )
    }
  }

  if (path === '/api/luckygemini/migration/backups/restore' && request.method === 'POST') {
    try {
      const body = await readJsonBody<JsonRecord>(request)
      const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
      if (!filename) {
        return jsonErr('filename 为必填项', 400)
      }
      const file = await readLocalBackupFile(migrationDeps, filename)
      const result = await importMigrationBundle(migrationDeps, file.bytes, {
        mode: body.mode === 'merge' ? 'merge' : 'replace',
        sections: parseSectionsParam(body.sections),
        preserveLocalPaths: parseBoolParam(body.preserveLocalPaths, true),
        createAutoBackup: parseBoolParam(body.createAutoBackup, true),
      })
      return jsonOk(result)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      return jsonErr(
        code === 'ENOENT' ? '未找到指定备份文件' : getErrorMessage(error),
        code === 'ENOENT' ? 404 : 400,
      )
    }
  }

  return undefined
}
