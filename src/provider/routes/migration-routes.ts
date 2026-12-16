import {
  BACKUP_SECTION_KEYS,
  MAX_BACKUP_UPLOAD_BYTES,
  decodeAndValidateBackupBundleAsync,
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
import { BYTES_PER_MB } from '../../utils/math.js'
import {
  PayloadTooLargeError,
  createJsonErrorResponse,
  createJsonOkResponse,
  getErrorMessage,
  readBoundedRequestBytes,
  readJsonBody,
  safeDecodeUriComponent,
  type JsonRecord,
  type LuckyGeminiWebUiDeps,
} from './common.js'

const BACKUP_DOWNLOAD_PREFIX = '/api/luckygemini/migration/backups/download/'
const MULTIPART_OVERHEAD_BYTES = 2 * BYTES_PER_MB
const GZIP_MAGIC_BYTE_0 = 0x1f
const GZIP_MAGIC_BYTE_1 = 0x8b
const SECTION_SPLIT_REGEX = /[,，\s]+/
const VALID_SECTION_SET = new Set<string>(BACKUP_SECTION_KEYS)

function buildMigrationDeps(deps: LuckyGeminiWebUiDeps): MigrationDeps {
  return {
    runtime: deps.runtime,
    memory: deps.memory,
    stickers: deps.stickers,
    workspaces: deps.workspaces,
    affect: deps.affect,
    presence: deps.presence,
    getChatHandler: deps.getChatHandler,
    getEventHandler: deps.getEventHandler,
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
      ? raw.split(SECTION_SPLIT_REGEX).map((item) => item.trim())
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

function parseImportOptionsRecord(record: Record<string, unknown>): BackupImportOptions {
  return {
    mode: (record.mode === 'merge' ? 'merge' : 'replace') as BackupImportMode,
    sections: parseSectionsParam(record.sections),
    preserveLocalPaths: parseBoolParam(record.preserveLocalPaths, true),
    createAutoBackup: parseBoolParam(record.createAutoBackup, true),
  }
}

async function extractMultipartUploadPayload(
  request: Request,
  contentType: string,
  defaultOptions: BackupImportOptions,
): Promise<{ bytes: Buffer; options: BackupImportOptions }> {
  const boundedMultipart = await readBoundedRequestBytes(
    request,
    MAX_BACKUP_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES,
    '上传文件',
  )
  const formData = await new Response(new Uint8Array(boundedMultipart), {
    headers: { 'content-type': request.headers.get('content-type') ?? contentType },
  }).formData()

  const fileEntry = formData.get('file')
  if (!fileEntry || typeof fileEntry === 'string') {
    throw new Error('请选择要上传的迁移包文件')
  }
  if (fileEntry.size > MAX_BACKUP_UPLOAD_BYTES) {
    throw new PayloadTooLargeError(
      `上传文件超过上限 (${Math.round(MAX_BACKUP_UPLOAD_BYTES / BYTES_PER_MB)} MB)`,
    )
  }

  const bytes = Buffer.from(await fileEntry.arrayBuffer())
  const rawOptions = formData.get('options')
  if (typeof rawOptions !== 'string' || !rawOptions.trim()) {
    return { bytes, options: defaultOptions }
  }

  try {
    const parsed = JSON.parse(rawOptions) as Record<string, unknown>
    return { bytes, options: parseImportOptionsRecord(parsed) }
  } catch {
    throw new Error('导入选项 JSON 格式无效')
  }
}

function tryExtractWrappedJsonBundle(
  rawBytes: Buffer,
  contentType: string,
): { bytes: Buffer; options: BackupImportOptions } | undefined {
  const isGzip =
    rawBytes.length >= 2 &&
    rawBytes[0] === GZIP_MAGIC_BYTE_0 &&
    rawBytes[1] === GZIP_MAGIC_BYTE_1
  if (!contentType.includes('application/json') || rawBytes.length === 0 || isGzip) {
    return undefined
  }
  try {
    const parsed = JSON.parse(rawBytes.toString('utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || parsed.bundle === undefined) {
      return undefined
    }
    const bundleBytes =
      typeof parsed.bundle === 'string'
        ? Buffer.from(parsed.bundle, 'utf8')
        : Buffer.from(JSON.stringify(parsed.bundle), 'utf8')
    return {
      bytes: bundleBytes,
      options: parseImportOptionsRecord(parsed),
    }
  } catch {
    // Fall through so decodeAndValidateBackupBundleAsync reports the structured parse error.
    return undefined
  }
}

async function extractUploadPayload(
  request: Request,
  url: URL,
): Promise<{ bytes: Buffer; options: BackupImportOptions }> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
  const queryOptions: BackupImportOptions = {
    mode: url.searchParams.get('mode') === 'merge' ? 'merge' : 'replace',
    sections: parseSectionsParam(url.searchParams.get('sections')),
    preserveLocalPaths: parseBoolParam(url.searchParams.get('preserveLocalPaths'), true),
    createAutoBackup: parseBoolParam(url.searchParams.get('createAutoBackup'), true),
  }

  if (contentType.includes('multipart/form-data')) {
    return extractMultipartUploadPayload(request, contentType, queryOptions)
  }

  const rawBytes = Buffer.from(
    await readBoundedRequestBytes(request, MAX_BACKUP_UPLOAD_BYTES, '上传文件'),
  )
  return tryExtractWrappedJsonBundle(rawBytes, contentType) ?? {
    bytes: rawBytes,
    options: queryOptions,
  }
}

function createBackupFileErrorResponse(error: unknown): Response {
  const code = (error as NodeJS.ErrnoException)?.code
  return createJsonErrorResponse(
    code === 'ENOENT' ? '未找到指定备份文件' : getErrorMessage(error),
    code === 'ENOENT' ? 404 : 400,
  )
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
    return createJsonOkResponse(summary)
  }

  if (
    path === '/api/luckygemini/migration/export' &&
    (request.method === 'POST' || request.method === 'GET')
  ) {
    try {
      let exportOptions: BackupExportOptions
      if (request.method === 'GET') {
        if (parseBoolParam(url.searchParams.get('includeSecrets'), false)) {
          return createJsonErrorResponse('包含敏感凭据的迁移包导出仅支持 POST 请求', 405)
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
      return createJsonErrorResponse(`导出迁移包失败：${getErrorMessage(error)}`, 500)
    }
  }

  if (path === '/api/luckygemini/migration/inspect' && request.method === 'POST') {
    try {
      const { bytes } = await extractUploadPayload(request, url)
      const { inspection } = await decodeAndValidateBackupBundleAsync(bytes)
      return createJsonOkResponse(inspection)
    } catch (error) {
      const status = error instanceof PayloadTooLargeError ? 413 : 400
      return createJsonErrorResponse(getErrorMessage(error), status)
    }
  }

  if (path === '/api/luckygemini/migration/import' && request.method === 'POST') {
    try {
      const { bytes, options } = await extractUploadPayload(request, url)
      const result = await importMigrationBundle(migrationDeps, bytes, options)
      return createJsonOkResponse(result)
    } catch (error) {
      const status = error instanceof PayloadTooLargeError ? 413 : 400
      return createJsonErrorResponse(getErrorMessage(error), status)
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
      return createJsonOkResponse({
        filename: snapshot.filename,
        sizeBytes: snapshot.sizeBytes,
        counts: snapshot.counts,
      })
    } catch (error) {
      return createJsonErrorResponse(`创建本地快照失败：${getErrorMessage(error)}`, 500)
    }
  }

  if (path.startsWith(BACKUP_DOWNLOAD_PREFIX) && request.method === 'GET') {
    const filename = safeDecodeUriComponent(path.slice(BACKUP_DOWNLOAD_PREFIX.length))
    if (!filename) {
      return createJsonErrorResponse('无效的备份文件名', 400)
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
      return createBackupFileErrorResponse(error)
    }
  }

  if (path === '/api/luckygemini/migration/backups/restore' && request.method === 'POST') {
    try {
      const body = await readJsonBody<JsonRecord>(request)
      const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
      if (!filename) {
        return createJsonErrorResponse('filename 为必填项', 400)
      }
      const file = await readLocalBackupFile(migrationDeps, filename)
      const result = await importMigrationBundle(
        migrationDeps,
        file.bytes,
        parseImportOptionsRecord(body),
      )
      return createJsonOkResponse(result)
    } catch (error) {
      return createBackupFileErrorResponse(error)
    }
  }

  return undefined
}
