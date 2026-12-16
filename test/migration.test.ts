import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AffectManager } from '../src/bot/affect.js'
import { GroupPresenceManager } from '../src/bot/presence.js'
import { StickerManager } from '../src/bot/stickers.js'
import { Config } from '../src/config.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { loadLorebooksFromDir } from '../src/lorebook/loader.js'
import { GroupMemoryManager } from '../src/memory/manager.js'
import { GLOBAL_MEMORY_SCOPE } from '../src/memory/types.js'
import {
  BACKUP_FORMAT,
  decodeAndValidateBackupBundle,
  exportMigrationBundle,
  getMigrationSummary,
  importMigrationBundle,
  listLocalBackups,
  type MigrationDeps,
} from '../src/migration/manager.js'
import { loadPersonaPresetsFromDir } from '../src/persona/presets.js'
import { AgyAiProviderService } from '../src/provider/service.js'
import { createLuckyGeminiWebUiHandler } from '../src/provider/webui-routes.js'
import { WorkspaceConfigManager } from '../src/workspace/config.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const TINY_PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

function createDefaultConfig(): Config {
  return Config(undefined as unknown as Config)
}

async function createDeviceHarness(configOverrides: Partial<Config> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'lg-migration-'))
  cleanupDirs.push(dataDir)

  const baseConfig = Config({
    ...createDefaultConfig(),
    ...configOverrides,
  })
  const getDataDir = async () => dataDir
  const workspaces = new WorkspaceConfigManager({
    config: baseConfig,
    dataDir: getDataDir,
    flushDebounceMs: 0,
  })
  await workspaces.load()

  const runtime = {
    config: baseConfig,
    filePresets: new Map<string, ReturnType<typeof loadPersonaPresetsFromDir> extends Promise<Map<string, infer V>> ? V : never>(),
    workspaces,
  }
  const presence = new GroupPresenceManager(baseConfig.presence, (scopeId) =>
    workspaces.resolvePresence(scopeId),
  )
  const affect = new AffectManager({
    dataDir: getDataDir,
    config: baseConfig.affect,
    flushDebounceMs: 0,
    resolveGroupConfig: (scopeId) => workspaces.resolveAffect(scopeId),
  })
  const memory = new GroupMemoryManager({
    dataDir: getDataDir,
    config: baseConfig.memory,
    flushDebounceMs: 0,
    resolveGroupConfig: (scopeId) => workspaces.resolveMemory(scopeId),
  })
  const stickers = new StickerManager(getDataDir)
  const lorebook = new LorebookEngine()

  const reloadAssets = async () => {
    const personasDir = runtime.config.persona.presetsDir.trim() || join(dataDir, 'personas')
    const lorebooksDir = runtime.config.lorebook.lorebooksDir.trim() || join(dataDir, 'lorebooks')
    await Promise.all([
      mkdir(personasDir, { recursive: true }),
      mkdir(lorebooksDir, { recursive: true }),
    ])
    runtime.filePresets = await loadPersonaPresetsFromDir(personasDir)
    workspaces.setFilePresets(runtime.filePresets)
    lorebook.clearBooks()
    const books = await loadLorebooksFromDir(lorebooksDir)
    for (const book of books) lorebook.registerBook(book, true)
    return { presets: runtime.filePresets.size, lorebooks: lorebook.listBooks().length }
  }

  let clearedAllCachesCount = 0
  const chatHandler = {
    clearScopeCaches: () => {},
    clearAllScopeCaches: () => {
      clearedAllCachesCount++
    },
  }

  const migrationDeps: MigrationDeps = {
    runtime,
    memory,
    stickers,
    workspaces,
    affect,
    presence,
    getChatHandler: () => chatHandler,
    getDataDir,
    reloadAssets,
  }

  return {
    dataDir,
    runtime,
    workspaces,
    presence,
    affect,
    memory,
    stickers,
    lorebook,
    reloadAssets,
    chatHandler,
    getClearedAllCachesCount: () => clearedAllCachesCount,
    migrationDeps,
  }
}

describe('One-click migration export & import', () => {
  it('migrates config, memories, profiles, workspaces, affect, personas, lorebooks & stickers cleanly across devices', async () => {
    // ── Setup Device A (Windows machine) ──
    const deviceA = await createDeviceHarness({
      agy: {
        ...createDefaultConfig().agy,
        binaryPath: 'C:\\tools\\agy.cmd',
        defaultModel: 'gemini-4-neon-high',
      },
      persona: {
        ...createDefaultConfig().persona,
        name: '星野琉璃',
        aliases: ['琉璃', 'Ruri'],
        description: '热爱天文与咖啡的群聊伙伴',
      },
      openaiBridge: {
        ...createDefaultConfig().openaiBridge,
        enabled: true,
        apiKey: 'sk-super-secret-device-a',
      },
    })

    // Populate memories & profiles
    await deviceA.memory.addManualMemory({
      groupId: GLOBAL_MEMORY_SCOPE,
      summary: 'QQ:10001 是核心开发者，最喜欢拿铁咖啡',
      type: 'preference',
      importance: 9,
      isPinned: true,
      participants: ['10001'],
      entities: ['拿铁咖啡'],
    })
    await deviceA.memory.upsertMemberProfile(GLOBAL_MEMORY_SCOPE, '10001', {
      displayName: '阿明',
      userNick: '阿明',
      traits: ['夜猫子', '代码洁癖'],
      interests: ['TypeScript', '咖啡'],
      familiarity: 88,
      warmth: 0.7,
    })
    await deviceA.memory.addManualMemory({
      groupId: 'group:777888',
      summary: '群里每周五晚十点一起联机打怪猎',
      type: 'event',
      importance: 8,
      participants: ['10001', '20002'],
      entities: ['怪猎', '周五'],
    })
    await deviceA.memory.setGroupCulture('group:777888', ['周五晚上固定联机', '禁止半夜放毒'])

    // Populate workspace overrides & scope alias
    deviceA.workspaces.setGroupOverride('group:777888', {
      label: '怪猎开黑群',
      presence: { lurkBaseScanProbability: 0.25 },
      chat: { allowModelStickers: true },
    })
    deviceA.workspaces.setScopeAlias('group:ABCDEF0123456789ABCDEF0123456789', 'group:777888')

    // Populate affect state
    await deviceA.affect.setManualAffect({ targetGlobal: true, mood: 78, interest: 72 })
    await deviceA.affect.setManualAffect({ scopeId: 'group:777888', mood: 85, interest: 80 })

    // Populate disk persona & lorebook files
    await mkdir(join(deviceA.dataDir, 'personas'), { recursive: true })
    await writeFile(
      join(deviceA.dataDir, 'personas', 'ruri-preset.json'),
      JSON.stringify({
        id: 'ruri-preset',
        label: '琉璃测试预设',
        persona: { name: '星野琉璃', description: '天文观测社成员' },
      }),
      'utf8',
    )
    await mkdir(join(deviceA.dataDir, 'lorebooks'), { recursive: true })
    await writeFile(
      join(deviceA.dataDir, 'lorebooks', 'star-world.json'),
      JSON.stringify({
        name: '星海世界观',
        entries: [
          { uid: '1', key: ['星海天文台'], content: '位于海边山顶的老旧天文台。', enabled: true },
        ],
      }),
      'utf8',
    )
    await deviceA.reloadAssets()

    // Populate sticker library
    const addedSticker = await deviceA.stickers.addFromBytes({
      bytes: TINY_PNG,
      name: '开心转圈',
      tags: ['开心', '好耶'],
      emotion: '开心',
      description: '开心的时候发的图',
      source: 'manual',
    })

    // ── Export from Device A (default: compressed, secrets sanitized) ──
    const exported = await exportMigrationBundle(deviceA.migrationDeps)
    expect(exported.compressed).toBe(true)
    expect(exported.filename).toMatch(/^luckygemini-backup-\d{8}-\d{6}-\d{3}-[0-9a-f]{4}\.lgbackup\.json\.gz$/)
    expect(exported.bundle.format).toBe(BACKUP_FORMAT)
    expect(exported.bundle.meta.includesSecrets).toBe(false)
    expect(exported.bundle.sections.config?.openaiBridge?.apiKey).toBe('')

    // Inspect decoded bundle before import
    const { inspection } = decodeAndValidateBackupBundle(exported.bytes)
    expect(inspection.checksumValid).toBe(true)
    expect(inspection.compressed).toBe(true)
    expect(inspection.counts).toMatchObject({
      globalMemories: 1,
      groupMemories: 1,
      totalActiveMemories: 2,
      totalProfiles: 1,
      workspaceOverrides: 1,
      scopeAliases: 1,
      personaFiles: 1,
      lorebookFiles: 1,
      stickers: 1,
    })

    // ── Setup Device B (Linux machine with its own paths, secret & stale group) ──
    const deviceB = await createDeviceHarness({
      agy: {
        ...createDefaultConfig().agy,
        binaryPath: '/usr/local/bin/agy',
        defaultModel: 'old-model',
      },
      openaiBridge: {
        ...createDefaultConfig().openaiBridge,
        apiKey: 'sk-device-b-local-key',
      },
    })
    await deviceB.memory.addManualMemory({
      groupId: 'group:999999',
      summary: '目标设备旧群记忆（覆盖模式下应被清理）',
      type: 'fact',
    })
    await deviceB.memory.flushAll()

    // ── Import into Device B (replace mode + preserveLocalPaths) ──
    const result = await importMigrationBundle(deviceB.migrationDeps, exported.bytes, {
      mode: 'replace',
      preserveLocalPaths: true,
      createAutoBackup: true,
    })

    expect(result.mode).toBe('replace')
    expect(result.autoBackupFilename).toMatch(/^pre-import-.*\.lgbackup\.json\.gz$/)
    expect(result.summary.configUpdated).toBe(true)
    expect(result.summary.memoryGroups).toBe(1)
    expect(result.summary.memoryGroupsRemoved).toBe(1)
    expect(result.summary.stickersImported).toBe(1)
    expect(deviceB.getClearedAllCachesCount()).toBe(1)

    // Cross-device path & secret preservation
    expect(result.appliedConfig?.agy.binaryPath).toBe('/usr/local/bin/agy')
    expect(result.appliedConfig?.agy.defaultModel).toBe('gemini-4-neon-high')
    expect(result.appliedConfig?.persona.name).toBe('星野琉璃')
    expect(result.appliedConfig?.openaiBridge.apiKey).toBe('sk-device-b-local-key')

    // Verify memories, profiles, culture, workspaces, affect, assets & stickers on Device B
    const bGroups = await deviceB.memory.listGroupIds()
    expect(bGroups).toEqual(['group:777888'])
    const bGlobal = await deviceB.memory.getGlobalState()
    expect(bGlobal.memories.map((m) => m.summary)).toContain('QQ:10001 是核心开发者，最喜欢拿铁咖啡')
    expect(bGlobal.profiles['10001']?.displayName).toBe('阿明')

    const bGroup = await deviceB.memory.getState('group:777888')
    expect(bGroup.memories[0]?.summary).toBe('群里每周五晚十点一起联机打怪猎')
    expect(bGroup.groupCulture).toEqual(['周五晚上固定联机', '禁止半夜放毒'])

    expect(deviceB.workspaces.getOverride('group:777888')?.presence?.lurkBaseScanProbability).toBe(0.25)
    expect(deviceB.workspaces.resolveCanonicalScopeId('group:ABCDEF0123456789ABCDEF0123456789')).toBe(
      'group:777888',
    )

    const bAffect = await deviceB.affect.exportSnapshot()
    expect(bAffect.global.mood).toBe(78)
    expect(bAffect.groups['group:777888']?.mood).toBe(85)

    expect(deviceB.runtime.filePresets.has('ruri-preset')).toBe(true)
    expect(deviceB.lorebook.listBooks().some((book) => book.name === '星海世界观')).toBe(true)

    const bStickers = await deviceB.stickers.list()
    expect(bStickers).toHaveLength(1)
    expect(bStickers[0].id).toBe(addedSticker.entry.id)
    expect(bStickers[0].name).toBe('开心转圈')
    const stickerFile = await deviceB.stickers.readStickerFile(bStickers[0].id)
    expect(stickerFile?.bytes.equals(TINY_PNG)).toBe(true)

    // Verify pre-import auto-backup exists on disk
    const backups = await listLocalBackups(deviceB.migrationDeps)
    expect(backups.some((b) => b.filename === result.autoBackupFilename)).toBe(true)

    // Verify persisted files survive fresh reload (cold start on Device B)
    const freshMemory = new GroupMemoryManager({ dataDir: deviceB.dataDir })
    expect((await freshMemory.listGroupIds())).toEqual(['group:777888'])
    expect((await freshMemory.getGlobalState()).memories).toHaveLength(1)
  })

  it('merges memories, workspaces, affect and deduplicates stickers in merge mode', async () => {
    const deviceA = await createDeviceHarness()
    await deviceA.memory.addManualMemory({
      groupId: 'group:100',
      summary: '来源设备记忆：群主昨天买了新相机',
      type: 'fact',
    })
    await deviceA.memory.addManualMemory({
      groupId: 'group:200',
      summary: '仅在来源设备存在的群',
      type: 'fact',
    })
    deviceA.workspaces.setGroupOverride('group:200', {
      label: '来源群',
      presence: { lurkBaseScanProbability: 0.22 },
    })
    await deviceA.stickers.addFromBytes({
      bytes: TINY_PNG,
      name: '共享图',
      tags: ['来源标签'],
    })
    await deviceA.stickers.addFromBytes({
      bytes: TINY_PNG_2,
      name: '新增图',
      tags: ['新图'],
    })

    const exported = await exportMigrationBundle(deviceA.migrationDeps, { compress: false })
    expect(exported.compressed).toBe(false)

    const deviceB = await createDeviceHarness()
    await deviceB.memory.addManualMemory({
      groupId: 'group:100',
      summary: '本机已有记忆：大家约好周末去爬山',
      type: 'event',
    })
    await deviceB.memory.addManualMemory({
      groupId: 'group:300',
      summary: '仅在本机存在的群',
      type: 'fact',
    })
    deviceB.workspaces.setGroupOverride('group:300', {
      label: '本机群',
      presence: { lurkBaseScanProbability: 0.11 },
    })
    await deviceB.stickers.addFromBytes({
      bytes: TINY_PNG,
      name: '共享图',
      tags: ['本机标签'],
    })

    const merged = await importMigrationBundle(deviceB.migrationDeps, exported.bytes, {
      mode: 'merge',
      createAutoBackup: false,
    })

    expect(merged.mode).toBe('merge')
    expect(merged.summary.memoryGroupsRemoved).toBe(0)
    expect((await deviceB.memory.listGroupIds()).sort()).toEqual([
      'group:100',
      'group:200',
      'group:300',
    ])
    const mergedGroup100 = await deviceB.memory.getState('group:100')
    expect(mergedGroup100.memories).toHaveLength(2)

    expect(deviceB.workspaces.getOverride('group:200')?.label).toBe('来源群')
    expect(deviceB.workspaces.getOverride('group:200')?.presence?.lurkBaseScanProbability).toBe(0.22)
    expect(deviceB.workspaces.getOverride('group:300')?.label).toBe('本机群')
    expect(deviceB.workspaces.getOverride('group:300')?.presence?.lurkBaseScanProbability).toBe(0.11)

    expect(merged.summary.stickersImported).toBe(1)
    expect(merged.summary.stickersDeduplicated).toBe(1)
    const stickersAfter = await deviceB.stickers.list()
    expect(stickersAfter).toHaveLength(2)
    const sharedSticker = stickersAfter.find((s) => s.name === '共享图')
    expect(sharedSticker?.tags).toEqual(expect.arrayContaining(['本机标签', '来源标签']))
  })

  it('rejects tampered checksums, invalid formats, and sanitizes malicious asset filenames', async () => {
    const device = await createDeviceHarness()
    await device.memory.addManualMemory({
      groupId: GLOBAL_MEMORY_SCOPE,
      summary: '重要测试记忆',
      type: 'fact',
    })

    const exported = await exportMigrationBundle(device.migrationDeps, { compress: false })
    const tampered = JSON.parse(exported.bytes.toString('utf8')) as Record<string, unknown>
    ;(tampered.sections as Record<string, unknown>).personas = [
      {
        filename: '../../escape-evil.json',
        content: { id: 'evil', label: 'Evil', persona: { name: 'Tester' } },
      },
    ]

    // Tampering without updating checksum must fail integrity verification
    expect(() => decodeAndValidateBackupBundle(JSON.stringify(tampered))).toThrow(/SHA-256|完整性/)

    // Even if checksum is recomputed (e.g., crafted archive), filename traversal must be neutralized inside personas dir
    delete tampered.checksum
    await importMigrationBundle(device.migrationDeps, JSON.stringify(tampered), {
      mode: 'merge',
      sections: ['personas'],
      createAutoBackup: false,
    })
    const safeWritten = await readFile(join(device.dataDir, 'personas', 'escape-evil.json'), 'utf8')
    expect(JSON.parse(safeWritten).id).toBe('evil')

    // Reject unrelated JSON
    expect(() => decodeAndValidateBackupBundle(JSON.stringify({ hello: 'world' }))).toThrow(
      /无法识别的迁移包格式/,
    )
  })

  it('serves WebUI HTTP export, inspect, import & local snapshot rollback routes end-to-end', async () => {
    const device = await createDeviceHarness({
      persona: { ...createDefaultConfig().persona, name: '原始角色A' },
    })
    await device.memory.addManualMemory({
      groupId: 'group:4242',
      summary: '原始记忆内容',
      type: 'fact',
    })

    const fakeProvider = {
      list: () => [],
      defaultName: () => 'agy-cli',
      stats: new Map(),
      discoverModels: async () => [],
      chat: async () => ({ text: 'OK', model: 'mock' }),
    } as unknown as AgyAiProviderService

    const handler = createLuckyGeminiWebUiHandler({
      provider: fakeProvider,
      lorebook: device.lorebook,
      memory: device.memory,
      stickers: device.stickers,
      presence: device.presence,
      affect: device.affect,
      workspaces: device.workspaces,
      getChatHandler: () => device.chatHandler,
      runtime: device.runtime,
      getDataDir: async () => device.dataDir,
      reloadAssets: device.reloadAssets,
    })

    // 1. Summary
    const summaryRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/migration/summary'),
    )
    expect(summaryRes.status).toBe(200)
    const summaryJson = (await summaryRes.json()) as {
      success: boolean
      data: Awaited<ReturnType<typeof getMigrationSummary>>
    }
    expect(summaryJson.success).toBe(true)
    expect(summaryJson.data.counts.totalActiveMemories).toBe(1)

    // 2. Export binary gzip bundle
    const exportRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/migration/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ compress: true, includeStickers: true }),
      }),
    )
    expect(exportRes.status).toBe(200)
    expect(exportRes.headers.get('content-type')).toBe('application/gzip')
    const exportedBytes = new Uint8Array(await exportRes.arrayBuffer())
    expect(exportedBytes[0]).toBe(0x1f)
    expect(exportedBytes[1]).toBe(0x8b)

    // 3. Mutate device state, then inspect & import via multipart/form-data
    await device.memory.addManualMemory({
      groupId: 'group:4242',
      summary: '临时新增记忆（稍后应被覆盖）',
      type: 'fact',
    })
    device.runtime.config = Config({
      ...device.runtime.config,
      persona: { ...device.runtime.config.persona, name: '修改后的临时角色B' },
    })

    const inspectForm = new FormData()
    inspectForm.append('file', new Blob([exportedBytes]), 'backup.lgbackup.json.gz')
    const inspectRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/migration/inspect', {
        method: 'POST',
        body: inspectForm,
      }),
    )
    expect(inspectRes.status).toBe(200)
    const inspectJson = (await inspectRes.json()) as {
      success: boolean
      data: { checksumValid: boolean; counts: { totalActiveMemories: number } }
    }
    expect(inspectJson.success).toBe(true)
    expect(inspectJson.data.checksumValid).toBe(true)
    expect(inspectJson.data.counts.totalActiveMemories).toBe(1)

    const importForm = new FormData()
    importForm.append('file', new Blob([exportedBytes]), 'backup.lgbackup.json.gz')
    importForm.append('options', JSON.stringify({ mode: 'replace', preserveLocalPaths: true }))
    const importRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/migration/import', {
        method: 'POST',
        body: importForm,
      }),
    )
    expect(importRes.status).toBe(200)
    const importJson = (await importRes.json()) as {
      success: boolean
      data: { autoBackupFilename?: string; appliedConfig?: Config }
    }
    expect(importJson.success).toBe(true)
    expect(importJson.data.appliedConfig?.persona.name).toBe('原始角色A')
    expect((await device.memory.getState('group:4242')).memories).toHaveLength(1)
    expect(importJson.data.autoBackupFilename).toBeTruthy()

    // 4. Download & rollback from the auto-created pre-import snapshot (restoring 2 memories + 角色B!)
    const autoName = importJson.data.autoBackupFilename!
    const badDownloadRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/migration/backups/download/..%2F..%2Fsecret.json'),
    )
    expect(badDownloadRes.status).toBe(400)

    const goodDownloadRes = await handler.fetch(
      new Request(
        `http://localhost/api/luckygemini/migration/backups/download/${encodeURIComponent(autoName)}`,
      ),
    )
    expect(goodDownloadRes.status).toBe(200)
    expect((await goodDownloadRes.arrayBuffer()).byteLength).toBeGreaterThan(20)

    const restoreRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/migration/backups/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filename: autoName }),
      }),
    )
    expect(restoreRes.status).toBe(200)
    const restoreJson = (await restoreRes.json()) as {
      success: boolean
      data: { appliedConfig?: Config }
    }
    expect(restoreJson.success).toBe(true)
    expect(restoreJson.data.appliedConfig?.persona.name).toBe('修改后的临时角色B')
    expect((await device.memory.getState('group:4242')).memories).toHaveLength(2)
  })
})
