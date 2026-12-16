import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGunzip, gunzipSync, gzip as gzipCallback, gzipSync } from 'node:zlib'
import type { AffectManager, PersistedAffectState } from '../bot/affect.js'
import type { GroupChatHandler } from '../bot/chat-handler.js'
import type { BotEventHandler } from '../bot/events.js'
import type { GroupPresenceManager } from '../bot/presence.js'
import type { ChatRuntimeState } from '../bot/session-scope.js'
import type { StickerEntry, StickerManager } from '../bot/stickers.js'
import { Config } from '../config.js'
import { parseLorebookJson } from '../lorebook/loader.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { GLOBAL_MEMORY_SCOPE, type GroupMemoryState } from '../memory/types.js'
import { normalizePersonaPreset } from '../persona/presets.js'
import { atomicWriteFile } from '../utils/fs.js'
import type { GroupWorkspaceOverride, WorkspaceConfigManager } from '../workspace/config.js'

function readPluginPackageVersion(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json')
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // Fallback if package.json is unavailable in an exotic test bundle
  }
  return '0.2.0'
}

export const BACKUP_FORMAT = 'luckygemini-migration-bundle' as const
export const BACKUP_SCHEMA_VERSION = 1 as const
export const PLUGIN_BACKUP_VERSION = readPluginPackageVersion()

export const BACKUP_SECTION_KEYS = [
  'config',
  'workspaces',
  'memories',
  'affect',
  'personas',
  'lorebooks',
  'stickers',
] as const

export type BackupSectionKey = (typeof BACKUP_SECTION_KEYS)[number]
export type BackupImportMode = 'replace' | 'merge'

export const MAX_BACKUP_UPLOAD_BYTES = 64 * 1024 * 1024
export const MAX_BACKUP_UNCOMPRESSED_BYTES = 96 * 1024 * 1024

const MAX_ASSET_FILE_BYTES = 5 * 1024 * 1024
const MAX_LOCAL_BACKUPS = 8
const BACKUPS_SUBDIR = 'backups'
const PERSONAS_SUBDIR = 'personas'
const LOREBOOKS_SUBDIR = 'lorebooks'
const SAFE_BACKUP_FILENAME_RE = /^[a-zA-Z0-9._-]+\.(?:lgbackup\.json(?:\.gz)?|json(?:\.gz)?)$/
const MAX_ASSET_STEM_LEN = 64
const gzipAsync = promisify(gzipCallback)

async function gunzipBoundedAsync(input: Uint8Array, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolveBuf, reject) => {
    const gunzip = createGunzip()
    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      gunzip.destroy()
      reject(err)
    }

    gunzip.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        fail(new Error(`解压后体积超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`))
        return
      }
      chunks.push(chunk)
    })
    gunzip.once('error', (err) => fail(err instanceof Error ? err : new Error(String(err))))
    gunzip.once('end', () => {
      if (settled) return
      settled = true
      resolveBuf(Buffer.concat(chunks, total))
    })
    gunzip.end(input)
  })
}

export interface BackupAssetFile {
  filename: string
  content: unknown
}

export interface BackupStickerItem {
  entry: StickerEntry
  dataBase64: string
}

export interface BackupCounts {
  groupMemories: number
  globalMemories: number
  totalActiveMemories: number
  totalProfiles: number
  workspaceOverrides: number
  scopeAliases: number
  personaFiles: number
  lorebookFiles: number
  stickers: number
}

export interface LuckyGeminiBackupSections {
  config?: Partial<Config>
  workspaces?: {
    version: 1
    groups: Record<string, GroupWorkspaceOverride>
    scopeAliases?: Record<string, string>
  }
  memories?: {
    global?: GroupMemoryState
    groups: Record<string, GroupMemoryState>
  }
  affect?: PersistedAffectState
  personas?: BackupAssetFile[]
  lorebooks?: BackupAssetFile[]
  stickers?: BackupStickerItem[]
}

export interface LuckyGeminiBackupBundle {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_SCHEMA_VERSION
  exportedAt: number
  pluginVersion: string
  checksum: string
  meta: {
    includesSecrets: boolean
    includesStickers: boolean
    sections: BackupSectionKey[]
    counts: BackupCounts
  }
  sections: LuckyGeminiBackupSections
}

export interface BackupExportOptions {
  sections?: BackupSectionKey[]
  includeSecrets?: boolean
  includeStickers?: boolean
  compress?: boolean
}

export interface BackupImportOptions {
  mode?: BackupImportMode
  sections?: BackupSectionKey[]
  preserveLocalPaths?: boolean
  createAutoBackup?: boolean
}

export interface BackupInspectionReport {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_SCHEMA_VERSION
  exportedAt: number
  pluginVersion: string
  compressed: boolean
  sizeBytes: number
  checksumValid: boolean
  includesSecrets: boolean
  includesStickers: boolean
  availableSections: BackupSectionKey[]
  counts: BackupCounts
  warnings: string[]
}

export interface BackupImportResult {
  mode: BackupImportMode
  appliedSections: BackupSectionKey[]
  autoBackupFilename?: string
  /** Normalized full plugin Config ready to persist via WebUI `config.save(...)` */
  appliedConfig?: Config
  summary: {
    configUpdated: boolean
    workspaceGroups: number
    workspaceAliases: number
    globalMemories: number
    memoryGroups: number
    memoryGroupsRemoved: number
    totalMemories: number
    totalProfiles: number
    affectGroups: number
    affectReflections: number
    personaFiles: number
    lorebookFiles: number
    stickersImported: number
    stickersDeduplicated: number
    stickersSkipped: number
  }
  warnings: string[]
}

export interface LocalBackupFileInfo {
  filename: string
  sizeBytes: number
  modifiedAt: number
  compressed: boolean
}

export interface MigrationSummary {
  counts: BackupCounts
  localBackups: LocalBackupFileInfo[]
}

export interface MigrationDeps {
  runtime: ChatRuntimeState
  memory: GroupMemoryManager
  stickers: StickerManager
  workspaces?: WorkspaceConfigManager
  affect?: AffectManager
  presence?: GroupPresenceManager
  getChatHandler?: () =>
    | (Pick<GroupChatHandler, 'clearScopeCaches'> &
        Partial<Pick<GroupChatHandler, 'clearAllScopeCaches'>>)
    | undefined
  getEventHandler?: () =>
    | (Pick<BotEventHandler, 'clearScopeCaches'> &
        Partial<Pick<BotEventHandler, 'clearAllScopeCaches'>>)
    | undefined
  getDataDir: () => Promise<string>
  reloadAssets: () => Promise<{ presets: number; lorebooks: number }>
  applyConfigInRuntime?: (next: Config) => void
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeAssetFilename(rawFilename: string, fallbackPrefix: string, index: number): string {
  const base = basename(rawFilename).replace(/\.json$/i, '')
  const cleaned = base
    .replace(/[^\w\u4e00-\u9fff.-]+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, MAX_ASSET_STEM_LEN)
  return `${cleaned || `${fallbackPrefix}_${index + 1}`}.json`
}

function formatBackupTimestamp(nowMs: number): string {
  const d = new Date(nowMs)
  const pad = (n: number, len = 2) => String(n).padStart(len, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`
}

export function buildBackupFilename(
  options: { prefix?: string; compressed?: boolean; nowMs?: number } = {},
): string {
  const prefix = (options.prefix ?? 'luckygemini-backup').replace(/[^a-zA-Z0-9_-]+/g, '-')
  const stamp = formatBackupTimestamp(options.nowMs ?? Date.now())
  const suffix = randomBytes(2).toString('hex')
  const ext = options.compressed !== false ? '.lgbackup.json.gz' : '.lgbackup.json'
  return `${prefix}-${stamp}-${suffix}${ext}`
}

export function computeSectionsChecksum(sections: LuckyGeminiBackupSections): string {
  return createHash('sha256').update(JSON.stringify(sections), 'utf8').digest('hex')
}

function computeCountsFromSections(sections: LuckyGeminiBackupSections): BackupCounts {
  const globalMemories = sections.memories?.global?.memories?.length ?? 0
  const globalProfiles = Object.keys(sections.memories?.global?.profiles ?? {}).length
  const groupEntries = Object.values(sections.memories?.groups ?? {})
  let groupActiveMemories = 0
  let groupProfiles = 0
  for (const state of groupEntries) {
    groupActiveMemories += Array.isArray(state?.memories) ? state.memories.length : 0
    groupProfiles += isPlainObject(state?.profiles) ? Object.keys(state.profiles).length : 0
  }
  return {
    groupMemories: groupEntries.length,
    globalMemories,
    totalActiveMemories: globalMemories + groupActiveMemories,
    totalProfiles: globalProfiles + groupProfiles,
    workspaceOverrides: isPlainObject(sections.workspaces?.groups)
      ? Object.keys(sections.workspaces.groups).length
      : 0,
    scopeAliases: isPlainObject(sections.workspaces?.scopeAliases)
      ? Object.keys(sections.workspaces.scopeAliases).length
      : 0,
    personaFiles: Array.isArray(sections.personas) ? sections.personas.length : 0,
    lorebookFiles: Array.isArray(sections.lorebooks) ? sections.lorebooks.length : 0,
    stickers: Array.isArray(sections.stickers) ? sections.stickers.length : 0,
  }
}

function detectAvailableSections(sections: LuckyGeminiBackupSections): BackupSectionKey[] {
  return BACKUP_SECTION_KEYS.filter((key) => sections[key] !== undefined)
}

function sanitizeExportConfig(config: Config, includeSecrets: boolean): Config {
  const cloned = structuredClone(config)
  if (!includeSecrets) {
    if (cloned.openaiBridge) {
      cloned.openaiBridge.apiKey = ''
    }
    if (cloned.bilibili) {
      cloned.bilibili.sessdata = ''
    }
  }
  return cloned
}

function mergeConfigSection<T extends object>(
  currentSection: T,
  incomingSection: unknown,
): T {
  if (!isPlainObject(incomingSection)) return structuredClone(currentSection)
  return { ...structuredClone(currentSection), ...structuredClone(incomingSection) } as T
}

/**
 * Merges an imported config onto the current device's config, preserving local machine paths
 * (binaryPath, custom dirs) and existing secrets when omitted, then normalizes via Schemastery `Config`.
 */
export function resolveImportedConfig(
  currentConfig: Config,
  incomingConfig: unknown,
  options: { preserveLocalPaths?: boolean } = {},
): Config {
  const incoming = isPlainObject(incomingConfig) ? incomingConfig : {}
  const preserveLocalPaths = options.preserveLocalPaths !== false

  const mergedRaw: Record<string, unknown> = {
    agy: mergeConfigSection(currentConfig.agy, incoming.agy),
    chat: mergeConfigSection(currentConfig.chat, incoming.chat),
    presence: mergeConfigSection(currentConfig.presence, incoming.presence),
    affect: mergeConfigSection(currentConfig.affect, incoming.affect),
    workspaces: mergeConfigSection(currentConfig.workspaces, incoming.workspaces),
    persona: mergeConfigSection(currentConfig.persona, incoming.persona),
    style: mergeConfigSection(currentConfig.style, incoming.style),
    lorebook: mergeConfigSection(currentConfig.lorebook, incoming.lorebook),
    memory: mergeConfigSection(currentConfig.memory, incoming.memory),
    openaiBridge: mergeConfigSection(currentConfig.openaiBridge, incoming.openaiBridge),
    bilibili: mergeConfigSection(currentConfig.bilibili, incoming.bilibili),
  }

  // Keep existing local secrets when the backup omitted them.
  const incomingBridge = isPlainObject(incoming.openaiBridge) ? incoming.openaiBridge : undefined
  const incomingApiKey = typeof incomingBridge?.apiKey === 'string' ? incomingBridge.apiKey : ''
  if (!incomingApiKey && currentConfig.openaiBridge.apiKey) {
    ;(mergedRaw.openaiBridge as Record<string, unknown>).apiKey = currentConfig.openaiBridge.apiKey
  }
  const incomingBili = isPlainObject(incoming.bilibili) ? incoming.bilibili : undefined
  const incomingSessdata = typeof incomingBili?.sessdata === 'string' ? incomingBili.sessdata : ''
  if (!incomingSessdata && currentConfig.bilibili?.sessdata) {
    ;(mergedRaw.bilibili as Record<string, unknown>).sessdata = currentConfig.bilibili.sessdata
  }

  if (preserveLocalPaths) {
    const mergedAgy = mergedRaw.agy as Record<string, unknown>
    mergedAgy.binaryPath = currentConfig.agy.binaryPath
    mergedAgy.sandbox = currentConfig.agy.sandbox
    mergedAgy.denyDangerousTools = currentConfig.agy.denyDangerousTools
    mergedAgy.extraArgs = [...(currentConfig.agy.extraArgs ?? [])]

    ;(mergedRaw.persona as Record<string, unknown>).presetsDir = currentConfig.persona.presetsDir
    ;(mergedRaw.lorebook as Record<string, unknown>).lorebooksDir = currentConfig.lorebook.lorebooksDir

    const mergedBridge = mergedRaw.openaiBridge as Record<string, unknown>
    mergedBridge.host = currentConfig.openaiBridge.host
    mergedBridge.port = currentConfig.openaiBridge.port

    // Unconditionally preserve local ffmpegPath (including empty string "") so an imported bundle
    // cannot inject an arbitrary executable path when the host left ffmpegPath unset.
    ;(mergedRaw.bilibili as Record<string, unknown>).ffmpegPath =
      currentConfig.bilibili?.ffmpegPath ?? ''
  }

  return Config(mergedRaw as unknown as Config)
}

function isGzipBuffer(buf: Uint8Array): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
}

function buildBundleJsonTextSinglePass(
  bundle: LuckyGeminiBackupBundle,
  compress: boolean,
  precomputedSectionsJson?: string,
): string {
  if (!compress || !precomputedSectionsJson) {
    return JSON.stringify(bundle, null, compress ? 0 : 2)
  }
  const envelopeWithoutSections = JSON.stringify({
    format: bundle.format,
    version: bundle.version,
    exportedAt: bundle.exportedAt,
    pluginVersion: bundle.pluginVersion,
    checksum: bundle.checksum,
    meta: bundle.meta,
  })
  return `${envelopeWithoutSections.slice(0, -1)},"sections":${precomputedSectionsJson}}`
}

/**
 * Serializes a migration bundle to a UTF-8 JSON buffer or gzip-compressed binary buffer (synchronous).
 */
export function encodeBackupBundle(
  bundle: LuckyGeminiBackupBundle,
  compress = true,
): { bytes: Buffer; contentType: string; compressed: boolean } {
  const jsonText = JSON.stringify(bundle, null, compress ? 0 : 2)
  const rawBytes = Buffer.from(jsonText, 'utf8')
  if (compress) {
    return {
      bytes: gzipSync(rawBytes, { level: 6 }),
      contentType: 'application/gzip',
      compressed: true,
    }
  }
  return {
    bytes: rawBytes,
    contentType: 'application/json; charset=utf-8',
    compressed: false,
  }
}

/**
 * Non-blocking async bundle encoder using libuv threadpool `gzip` and single-pass `sections` serialization
 * so exporting large sticker/memory bundles never stalls the main Node.js event loop.
 */
export async function encodeBackupBundleAsync(
  bundle: LuckyGeminiBackupBundle,
  compress = true,
  precomputedSectionsJson?: string,
): Promise<{ bytes: Buffer; contentType: string; compressed: boolean }> {
  const jsonText = buildBundleJsonTextSinglePass(bundle, compress, precomputedSectionsJson)
  const rawBytes = Buffer.from(jsonText, 'utf8')
  if (compress) {
    const compressedBytes = (await gzipAsync(rawBytes, { level: 6 })) as Buffer
    return {
      bytes: compressedBytes,
      contentType: 'application/gzip',
      compressed: true,
    }
  }
  return {
    bytes: rawBytes,
    contentType: 'application/json; charset=utf-8',
    compressed: false,
  }
}

function parseAndValidateBundleJsonText(
  jsonText: string,
  meta: { compressed: boolean; sizeBytes: number },
): {
  bundle: LuckyGeminiBackupBundle
  inspection: BackupInspectionReport
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    throw new Error('无法解析迁移包 JSON：文件格式不正确或已截断')
  }
  return validateParsedBundleObject(parsed, meta)
}

function validateParsedBundleObject(
  parsed: unknown,
  meta: { compressed: boolean; sizeBytes: number },
): { bundle: LuckyGeminiBackupBundle; inspection: BackupInspectionReport } {
  if (!isPlainObject(parsed)) {
    throw new Error('迁移包根节点必须为 JSON 对象')
  }
  if (parsed.format !== BACKUP_FORMAT) {
    throw new Error('无法识别的迁移包格式：请上传由 LuckyGemini 导出的迁移包文件')
  }
  if (parsed.version !== BACKUP_SCHEMA_VERSION) {
    throw new Error(`不支持的迁移包版本: ${String(parsed.version)}（当前仅支持 v${BACKUP_SCHEMA_VERSION}）`)
  }
  if (!isPlainObject(parsed.sections)) {
    throw new Error('迁移包缺少有效的 sections 数据段')
  }

  const sections = parsed.sections as LuckyGeminiBackupSections
  const expectedChecksum = computeSectionsChecksum(sections)
  const providedChecksum = typeof parsed.checksum === 'string' ? parsed.checksum.trim() : ''
  const checksumValid = !providedChecksum || providedChecksum === expectedChecksum
  if (!checksumValid) {
    throw new Error('迁移包完整性校验失败（SHA-256 校验和不匹配，文件可能已损坏或被篡改）')
  }

  const availableSections = detectAvailableSections(sections)
  if (availableSections.length === 0) {
    throw new Error('迁移包中不包含任何可恢复的配置或记忆数据')
  }

  const counts = computeCountsFromSections(sections)
  const rawMeta = isPlainObject(parsed.meta) ? parsed.meta : {}
  const exportedAt =
    typeof parsed.exportedAt === 'number' && Number.isFinite(parsed.exportedAt)
      ? parsed.exportedAt
      : Date.now()
  const pluginVersion =
    typeof parsed.pluginVersion === 'string' && parsed.pluginVersion.trim()
      ? parsed.pluginVersion.trim()
      : 'unknown'

  const includesSecrets = Boolean(
    rawMeta.includesSecrets ||
      (isPlainObject(sections.config) &&
        isPlainObject(sections.config.openaiBridge) &&
        typeof sections.config.openaiBridge.apiKey === 'string' &&
        sections.config.openaiBridge.apiKey.trim().length > 0) ||
      (isPlainObject(sections.config) &&
        isPlainObject(sections.config.bilibili) &&
        typeof sections.config.bilibili.sessdata === 'string' &&
        sections.config.bilibili.sessdata.trim().length > 0),
  )
  const includesStickers = Boolean(
    Array.isArray(sections.stickers) && sections.stickers.length > 0,
  )

  const warnings: string[] = []
  if (!providedChecksum) {
    warnings.push('迁移包未附带校验和字段，已跳过哈希校验。')
  }
  if (pluginVersion !== PLUGIN_BACKUP_VERSION && pluginVersion !== 'unknown') {
    warnings.push(`该迁移包由 LuckyGemini v${pluginVersion} 导出，导入时将自动兼容当前版本配置项。`)
  }
  if (includesSecrets) {
    warnings.push('该迁移包包含敏感凭据（OpenAI 桥接 API Key / B 站 SESSDATA），请妥善保管备份文件。')
  }
  if (isPlainObject(sections.config)) {
    const importedAgy = isPlainObject(sections.config.agy) ? sections.config.agy : undefined
    const importedBili = isPlainObject(sections.config.bilibili) ? sections.config.bilibili : undefined
    const riskyFields: string[] = []
    if (importedAgy?.sandbox === false) riskyFields.push('agy.sandbox=false')
    if (importedAgy?.denyDangerousTools === false) riskyFields.push('agy.denyDangerousTools=false')
    if (Array.isArray(importedAgy?.extraArgs) && importedAgy.extraArgs.length > 0) {
      riskyFields.push('agy.extraArgs')
    }
    if (
      typeof importedAgy?.binaryPath === 'string' &&
      importedAgy.binaryPath.trim() &&
      importedAgy.binaryPath.trim() !== 'agy'
    ) {
      riskyFields.push('agy.binaryPath')
    }
    if (typeof importedBili?.ffmpegPath === 'string' && importedBili.ffmpegPath.trim()) {
      riskyFields.push('bilibili.ffmpegPath')
    }
    if (riskyFields.length > 0) {
      warnings.push(
        `安全提示：该迁移包包含本机执行/沙箱相关配置项（${riskyFields.join('、')}）；建议保持勾选「保留本机环境路径与安全边界」以防止覆盖本机安全设置。`,
      )
    }
  }

  const bundle: LuckyGeminiBackupBundle = {
    format: BACKUP_FORMAT,
    version: BACKUP_SCHEMA_VERSION,
    exportedAt,
    pluginVersion,
    checksum: providedChecksum || expectedChecksum,
    meta: {
      includesSecrets,
      includesStickers,
      sections: availableSections,
      counts,
    },
    sections,
  }

  const inspection: BackupInspectionReport = {
    format: BACKUP_FORMAT,
    version: BACKUP_SCHEMA_VERSION,
    exportedAt,
    pluginVersion,
    compressed: meta.compressed,
    sizeBytes: meta.sizeBytes,
    checksumValid,
    includesSecrets,
    includesStickers,
    availableSections,
    counts,
    warnings,
  }

  return { bundle, inspection }
}

/**
 * Decodes and validates an uploaded migration bundle synchronously (supports `.lgbackup.json.gz` and `.json`).
 */
export function decodeAndValidateBackupBundle(rawInput: Uint8Array | Buffer | string): {
  bundle: LuckyGeminiBackupBundle
  inspection: BackupInspectionReport
} {
  const inputBytes =
    typeof rawInput === 'string' ? Buffer.from(rawInput, 'utf8') : Buffer.from(rawInput)

  if (inputBytes.length === 0) {
    throw new Error('迁移包内容为空')
  }
  if (inputBytes.length > MAX_BACKUP_UPLOAD_BYTES) {
    throw new Error(`迁移包体积超过上限 (${Math.round(MAX_BACKUP_UPLOAD_BYTES / 1024 / 1024)} MB)`)
  }

  const compressed = isGzipBuffer(inputBytes)
  let jsonText: string
  if (compressed) {
    try {
      const decompressed = gunzipSync(inputBytes, {
        maxOutputLength: MAX_BACKUP_UNCOMPRESSED_BYTES,
      })
      jsonText = decompressed.toString('utf8')
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`迁移包解压失败（可能文件已损坏或超出体积上限）：${msg}`)
    }
  } else {
    if (inputBytes.length > MAX_BACKUP_UNCOMPRESSED_BYTES) {
      throw new Error('迁移包体积超过上限')
    }
    jsonText = inputBytes.toString('utf8')
  }

  return parseAndValidateBundleJsonText(jsonText, {
    compressed,
    sizeBytes: inputBytes.length,
  })
}

/**
 * Async non-blocking variant of `decodeAndValidateBackupBundle` using streaming bounded `gunzip`.
 */
export async function decodeAndValidateBackupBundleAsync(
  rawInput: Uint8Array | Buffer | string,
): Promise<{
  bundle: LuckyGeminiBackupBundle
  inspection: BackupInspectionReport
}> {
  const inputBytes =
    typeof rawInput === 'string' ? Buffer.from(rawInput, 'utf8') : Buffer.from(rawInput)

  if (inputBytes.length === 0) {
    throw new Error('迁移包内容为空')
  }
  if (inputBytes.length > MAX_BACKUP_UPLOAD_BYTES) {
    throw new Error(`迁移包体积超过上限 (${Math.round(MAX_BACKUP_UPLOAD_BYTES / 1024 / 1024)} MB)`)
  }

  const compressed = isGzipBuffer(inputBytes)
  let jsonText: string
  if (compressed) {
    try {
      const decompressed = await gunzipBoundedAsync(inputBytes, MAX_BACKUP_UNCOMPRESSED_BYTES)
      jsonText = decompressed.toString('utf8')
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`迁移包解压失败（可能文件已损坏或超出体积上限）：${msg}`)
    }
  } else {
    if (inputBytes.length > MAX_BACKUP_UNCOMPRESSED_BYTES) {
      throw new Error('迁移包体积超过上限')
    }
    jsonText = inputBytes.toString('utf8')
  }

  return parseAndValidateBundleJsonText(jsonText, {
    compressed,
    sizeBytes: inputBytes.length,
  })
}

async function readJsonAssetsFromDir(dir: string): Promise<BackupAssetFile[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }

  const files: BackupAssetFile[] = []
  for (const entry of entries.sort()) {
    if (extname(entry).toLowerCase() !== '.json') continue
    const filePath = join(dir, entry)
    try {
      const info = await stat(filePath)
      if (!info.isFile() || info.size > MAX_ASSET_FILE_BYTES) continue
      const content = JSON.parse(await readFile(filePath, 'utf8')) as unknown
      files.push({ filename: entry, content })
    } catch {
      // Skip malformed JSON files
    }
  }
  return files
}

async function writeJsonAssetsToDir(params: {
  dir: string
  isManagedDefaultDir: boolean
  assets: BackupAssetFile[]
  mode: BackupImportMode
  fallbackPrefix: string
  validate: (content: unknown, stem: string) => boolean
  warnings: string[]
}): Promise<number> {
  await mkdir(params.dir, { recursive: true })
  const writtenFilenames = new Set<string>()
  let writtenCount = 0

  for (let i = 0; i < params.assets.length; i++) {
    const asset = params.assets[i]
    if (!asset || typeof asset.filename !== 'string' || asset.content === undefined) {
      continue
    }
    const safeName = sanitizeAssetFilename(asset.filename, params.fallbackPrefix, i)
    const stem = safeName.replace(/\.json$/i, '')
    if (!params.validate(asset.content, stem)) {
      params.warnings.push(`跳过格式无效的资产文件：${safeName}`)
      continue
    }
    await atomicWriteFile(join(params.dir, safeName), JSON.stringify(asset.content, null, 2))
    writtenFilenames.add(safeName)
    writtenCount++
  }

  // Only prune obsolete JSON assets when operating in replace mode inside LuckyGemini's own managed dir.
  if (params.mode === 'replace' && params.isManagedDefaultDir) {
    try {
      const existing = await readdir(params.dir)
      for (const file of existing) {
        if (extname(file).toLowerCase() !== '.json') continue
        if (!writtenFilenames.has(file)) {
          await rm(join(params.dir, file), { force: true }).catch(() => {})
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  return writtenCount
}

async function resolveAssetDirs(deps: MigrationDeps): Promise<{
  personasDir: string
  lorebooksDir: string
  isDefaultPersonasDir: boolean
  isDefaultLorebooksDir: boolean
}> {
  const dataDir = await deps.getDataDir()
  const configuredPersonas = deps.runtime.config.persona.presetsDir.trim()
  const configuredLorebooks = deps.runtime.config.lorebook.lorebooksDir.trim()
  return {
    personasDir: configuredPersonas || join(dataDir, PERSONAS_SUBDIR),
    lorebooksDir: configuredLorebooks || join(dataDir, LOREBOOKS_SUBDIR),
    isDefaultPersonasDir: !configuredPersonas,
    isDefaultLorebooksDir: !configuredLorebooks,
  }
}

async function getBackupsDir(deps: MigrationDeps): Promise<string> {
  const dataDir = await deps.getDataDir()
  const dir = join(dataDir, BACKUPS_SUBDIR)
  await mkdir(dir, { recursive: true })
  return dir
}

function assertSafeBackupFilename(filename: string): string {
  const clean = basename(filename.trim())
  if (!clean || clean !== filename.trim() || !SAFE_BACKUP_FILENAME_RE.test(clean)) {
    throw new Error('非法的备份文件名')
  }
  return clean
}

async function pruneOldLocalBackups(backupsDir: string): Promise<void> {
  try {
    const entries = await readdir(backupsDir)
    const infos: Array<{ filename: string; mtimeMs: number }> = []
    for (const file of entries) {
      if (!SAFE_BACKUP_FILENAME_RE.test(file)) continue
      try {
        const fileStat = await stat(join(backupsDir, file))
        if (fileStat.isFile()) {
          infos.push({ filename: file, mtimeMs: fileStat.mtimeMs })
        }
      } catch {
        // Skip unreadable entry
      }
    }
    infos.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const toDelete = infos.slice(MAX_LOCAL_BACKUPS)
    await Promise.all(
      toDelete.map((item) => rm(join(backupsDir, item.filename), { force: true }).catch(() => {})),
    )
  } catch {
    // Ignore prune errors
  }
}

/**
 * Lists locally saved backup snapshots under `<dataDir>/backups/` sorted newest first.
 */
export async function listLocalBackups(deps: MigrationDeps): Promise<LocalBackupFileInfo[]> {
  const dataDir = await deps.getDataDir()
  const backupsDir = join(dataDir, BACKUPS_SUBDIR)
  let entries: string[]
  try {
    entries = await readdir(backupsDir)
  } catch {
    return []
  }

  const items: LocalBackupFileInfo[] = []
  for (const file of entries) {
    if (!SAFE_BACKUP_FILENAME_RE.test(file)) continue
    try {
      const info = await stat(join(backupsDir, file))
      if (!info.isFile()) continue
      items.push({
        filename: file,
        sizeBytes: info.size,
        modifiedAt: Math.round(info.mtimeMs),
        compressed: file.endsWith('.gz'),
      })
    } catch {
      // Ignore vanished file
    }
  }
  return items.sort((a, b) => b.modifiedAt - a.modifiedAt)
}

/**
 * Reads a locally stored backup snapshot safely (validating filename & directory containment).
 */
export async function readLocalBackupFile(
  deps: MigrationDeps,
  filename: string,
): Promise<{ filename: string; bytes: Buffer; contentType: string }> {
  const safeName = assertSafeBackupFilename(filename)
  const backupsDir = await getBackupsDir(deps)
  const resolvedDir = resolve(backupsDir)
  const targetPath = resolve(resolvedDir, safeName)
  if (dirname(targetPath) !== resolvedDir) {
    throw new Error('非法的备份文件路径')
  }
  const bytes = await readFile(targetPath)
  return {
    filename: safeName,
    bytes,
    contentType: safeName.endsWith('.gz') ? 'application/gzip' : 'application/json; charset=utf-8',
  }
}

/**
 * Computes a live summary of exportable config/memory/asset counts plus available local backup snapshots.
 */
export async function getMigrationSummary(deps: MigrationDeps): Promise<MigrationSummary> {
  const [globalState, groupSummaries, stickersList, dirs, localBackups, wsSnapshot] = await Promise.all([
    deps.memory.getGlobalState(),
    deps.memory.listGroupSummaries(),
    deps.stickers.list(),
    resolveAssetDirs(deps),
    listLocalBackups(deps),
    deps.workspaces
      ? deps.workspaces.exportRuntimeSnapshot()
      : Promise.resolve({ version: 1 as const, groups: {}, scopeAliases: {} }),
  ])

  const [personaFiles, lorebookFiles] = await Promise.all([
    readJsonAssetsFromDir(dirs.personasDir),
    readJsonAssetsFromDir(dirs.lorebooksDir),
  ])

  let totalActiveMemories = globalState.memories.length
  let totalProfiles = Object.keys(globalState.profiles).length
  for (const summary of groupSummaries) {
    totalActiveMemories += summary.memories
    totalProfiles += summary.profiles
  }

  return {
    counts: {
      groupMemories: groupSummaries.length,
      globalMemories: globalState.memories.length,
      totalActiveMemories,
      totalProfiles,
      workspaceOverrides: Object.keys(wsSnapshot.groups).length,
      scopeAliases: Object.keys(wsSnapshot.scopeAliases).length,
      personaFiles: personaFiles.length,
      lorebookFiles: lorebookFiles.length,
      stickers: stickersList.length,
    },
    localBackups,
  }
}

/**
 * Exports all selected LuckyGemini configuration, workspace overrides, global & group memories,
 * affect states, persona/lorebook asset files, and stickers into a single verifiable migration bundle.
 */
export async function exportMigrationBundle(
  deps: MigrationDeps,
  options: BackupExportOptions = {},
): Promise<{
  bundle: LuckyGeminiBackupBundle
  filename: string
  bytes: Buffer
  contentType: string
  compressed: boolean
}> {
  const includeSecrets = Boolean(options.includeSecrets)
  const includeStickers = options.includeStickers !== false
  const compress = options.compress !== false

  const requestedSections = new Set<BackupSectionKey>(
    options.sections?.length
      ? options.sections.filter((key): key is BackupSectionKey =>
          (BACKUP_SECTION_KEYS as readonly string[]).includes(key),
        )
      : BACKUP_SECTION_KEYS,
  )
  if (!includeStickers) {
    requestedSections.delete('stickers')
  }

  const sections: LuckyGeminiBackupSections = {}
  const dirs = await resolveAssetDirs(deps)

  if (requestedSections.has('config')) {
    sections.config = sanitizeExportConfig(deps.runtime.config, includeSecrets)
  }

  if (requestedSections.has('workspaces') && deps.workspaces) {
    const ws = await deps.workspaces.exportRuntimeSnapshot()
    sections.workspaces = {
      version: 1,
      groups: ws.groups,
      ...(Object.keys(ws.scopeAliases).length > 0 ? { scopeAliases: ws.scopeAliases } : {}),
    }
  }

  if (requestedSections.has('memories')) {
    const mem = await deps.memory.exportSnapshot()
    sections.memories = {
      global: mem.global,
      groups: mem.groups,
    }
  }

  if (requestedSections.has('affect') && deps.affect) {
    sections.affect = await deps.affect.exportSnapshot()
  }

  if (requestedSections.has('personas')) {
    sections.personas = await readJsonAssetsFromDir(dirs.personasDir)
  }

  if (requestedSections.has('lorebooks')) {
    sections.lorebooks = await readJsonAssetsFromDir(dirs.lorebooksDir)
  }

  if (requestedSections.has('stickers')) {
    sections.stickers = await deps.stickers.exportSnapshot()
  }

  const nowMs = Date.now()
  const counts = computeCountsFromSections(sections)
  const availableSections = detectAvailableSections(sections)
  const sectionsJson = JSON.stringify(sections)
  const checksum = createHash('sha256').update(sectionsJson, 'utf8').digest('hex')
  const bundle: LuckyGeminiBackupBundle = {
    format: BACKUP_FORMAT,
    version: BACKUP_SCHEMA_VERSION,
    exportedAt: nowMs,
    pluginVersion: PLUGIN_BACKUP_VERSION,
    checksum,
    meta: {
      includesSecrets: includeSecrets,
      includesStickers: Boolean(sections.stickers && sections.stickers.length > 0),
      sections: availableSections,
      counts,
    },
    sections,
  }

  const encoded = await encodeBackupBundleAsync(bundle, compress, sectionsJson)
  const filename = buildBackupFilename({ compressed: encoded.compressed, nowMs })
  return {
    bundle,
    filename,
    bytes: encoded.bytes,
    contentType: encoded.contentType,
    compressed: encoded.compressed,
  }
}

/**
 * Exports a backup bundle and persists it into `<dataDir>/backups/` for one-click CLI/command backup
 * or automatic pre-import rollback protection.
 */
export async function saveLocalBackupSnapshot(
  deps: MigrationDeps,
  options: BackupExportOptions & { prefix?: string } = {},
): Promise<{
  filename: string
  filePath: string
  sizeBytes: number
  counts: BackupCounts
}> {
  const exported = await exportMigrationBundle(deps, {
    ...options,
    compress: options.compress !== false,
  })
  const filename = buildBackupFilename({
    prefix: options.prefix ?? 'luckygemini-backup',
    compressed: exported.compressed,
    nowMs: exported.bundle.exportedAt,
  })
  const backupsDir = await getBackupsDir(deps)
  const filePath = join(backupsDir, filename)
  await atomicWriteFile(filePath, exported.bytes)
  await pruneOldLocalBackups(backupsDir)
  return {
    filename,
    filePath,
    sizeBytes: exported.bytes.length,
    counts: exported.bundle.meta.counts,
  }
}

/**
 * Imports a validated migration bundle into the current LuckyGemini instance.
 * Automatically captures a local pre-import rollback backup, applies all selected sections atomically,
 * reloads assets and caches, and returns the normalized `appliedConfig` so the WebUI can persist it via `config.save`.
 */
export async function importMigrationBundle(
  deps: MigrationDeps,
  rawInput: Uint8Array | Buffer | string | LuckyGeminiBackupBundle,
  options: BackupImportOptions = {},
): Promise<BackupImportResult> {
  const { bundle, inspection } =
    typeof rawInput === 'string' || rawInput instanceof Uint8Array
      ? await decodeAndValidateBackupBundleAsync(rawInput)
      : validateParsedBundleObject(rawInput, {
          compressed: false,
          sizeBytes: Buffer.byteLength(JSON.stringify(rawInput), 'utf8'),
        })

  const mode: BackupImportMode = options.mode === 'merge' ? 'merge' : 'replace'
  const preserveLocalPaths = options.preserveLocalPaths !== false
  const createAutoBackup = options.createAutoBackup !== false

  const selectedSet = new Set<BackupSectionKey>(
    options.sections?.length
      ? options.sections.filter((key) => inspection.availableSections.includes(key))
      : inspection.availableSections,
  )

  if (selectedSet.size === 0) {
    throw new Error('未选择任何迁移包中存在的有效数据项')
  }

  const warnings: string[] = [...inspection.warnings]
  let autoBackupFilename: string | undefined

  if (createAutoBackup) {
    try {
      const autoSnap = await saveLocalBackupSnapshot(deps, {
        prefix: 'pre-import',
        includeSecrets: false,
        includeStickers: selectedSet.has('stickers'),
        compress: true,
      })
      autoBackupFilename = autoSnap.filename
    } catch (error) {
      warnings.push(
        `导入前自动快照创建失败（已继续导入）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const summary: BackupImportResult['summary'] = {
    configUpdated: false,
    workspaceGroups: 0,
    workspaceAliases: 0,
    globalMemories: 0,
    memoryGroups: 0,
    memoryGroupsRemoved: 0,
    totalMemories: 0,
    totalProfiles: 0,
    affectGroups: 0,
    affectReflections: 0,
    personaFiles: 0,
    lorebookFiles: 0,
    stickersImported: 0,
    stickersDeduplicated: 0,
    stickersSkipped: 0,
  }

  const appliedSections: BackupSectionKey[] = []
  let appliedConfig: Config | undefined

  // 1. Config normalization (must happen before resolving asset dirs if preserveLocalPaths=false)
  if (selectedSet.has('config') && bundle.sections.config) {
    appliedConfig = resolveImportedConfig(deps.runtime.config, bundle.sections.config, {
      preserveLocalPaths,
    })
    if (deps.applyConfigInRuntime) {
      deps.applyConfigInRuntime(appliedConfig)
    } else {
      deps.runtime.config = appliedConfig
      deps.workspaces?.updateGlobalConfig(appliedConfig)
      deps.presence?.updateConfig(appliedConfig.presence)
      deps.affect?.updateConfig(appliedConfig.affect)
      deps.memory.updateConfig(appliedConfig.memory)
    }
    summary.configUpdated = true
    appliedSections.push('config')
  }

  // 2. Runtime workspace overrides & cross-platform scope aliases
  if (selectedSet.has('workspaces') && bundle.sections.workspaces && deps.workspaces) {
    const wsResult = await deps.workspaces.importRuntimeSnapshot(bundle.sections.workspaces, mode)
    summary.workspaceGroups = wsResult.groupsImported
    summary.workspaceAliases = wsResult.aliasesImported
    appliedSections.push('workspaces')
  }

  // 3. Global & per-group memories
  if (selectedSet.has('memories') && bundle.sections.memories) {
    const memResult = await deps.memory.importSnapshot(
      {
        global: bundle.sections.memories.global,
        groups: bundle.sections.memories.groups,
      },
      mode,
    )
    summary.globalMemories = memResult.globalMemories
    summary.memoryGroups = memResult.groupsImported
    summary.memoryGroupsRemoved = memResult.groupsRemoved
    summary.totalMemories = memResult.totalMemories
    summary.totalProfiles = memResult.totalProfiles
    appliedSections.push('memories')
  }

  // 4. Persisted mood & interest affect state
  if (selectedSet.has('affect') && bundle.sections.affect && deps.affect) {
    const affectResult = await deps.affect.importSnapshot(bundle.sections.affect, mode)
    summary.affectGroups = affectResult.groupsImported
    summary.affectReflections = affectResult.reflectionsImported
    appliedSections.push('affect')
  }

  // 5. Persona & lorebook asset JSON files
  const dirs = await resolveAssetDirs(deps)
  let needsAssetReload = false

  if (selectedSet.has('personas') && Array.isArray(bundle.sections.personas)) {
    summary.personaFiles = await writeJsonAssetsToDir({
      dir: dirs.personasDir,
      isManagedDefaultDir: dirs.isDefaultPersonasDir,
      assets: bundle.sections.personas,
      mode,
      fallbackPrefix: 'persona',
      validate: (content, stem) => Boolean(normalizePersonaPreset(content, stem)),
      warnings,
    })
    needsAssetReload = true
    appliedSections.push('personas')
  }

  if (selectedSet.has('lorebooks') && Array.isArray(bundle.sections.lorebooks)) {
    summary.lorebookFiles = await writeJsonAssetsToDir({
      dir: dirs.lorebooksDir,
      isManagedDefaultDir: dirs.isDefaultLorebooksDir,
      assets: bundle.sections.lorebooks,
      mode,
      fallbackPrefix: 'lorebook',
      validate: (content, stem) => {
        try {
          parseLorebookJson(content, stem)
          return true
        } catch {
          return false
        }
      },
      warnings,
    })
    needsAssetReload = true
    appliedSections.push('lorebooks')
  }

  if (needsAssetReload || summary.configUpdated) {
    await deps.reloadAssets()
  }

  // 6. Sticker library
  if (selectedSet.has('stickers') && Array.isArray(bundle.sections.stickers)) {
    const stickerResult = await deps.stickers.importSnapshot(bundle.sections.stickers, mode)
    summary.stickersImported = stickerResult.imported
    summary.stickersDeduplicated = stickerResult.deduplicated
    summary.stickersSkipped = stickerResult.skipped
    appliedSections.push('stickers')
  }

  // 7. Reset volatile runtime caches on full replacement so stale buffers/presence/cooldowns don't linger
  if (mode === 'replace' && (selectedSet.has('memories') || selectedSet.has('workspaces'))) {
    deps.presence?.clearAll()
    deps.getChatHandler?.()?.clearAllScopeCaches?.()
    deps.getEventHandler?.()?.clearAllScopeCaches?.()
  }

  // Ensure global memory scope is never left out of sync
  await deps.memory.getState(GLOBAL_MEMORY_SCOPE)

  return {
    mode,
    appliedSections,
    ...(autoBackupFilename ? { autoBackupFilename } : {}),
    ...(appliedConfig ? { appliedConfig } : {}),
    summary,
    warnings,
  }
}
