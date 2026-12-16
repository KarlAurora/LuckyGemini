import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@luckylillia/plugin-sdk'
import { AgyDriver } from './agy/driver.js'
import type { AgyDriverConfig, AgyExecutor } from './agy/types.js'
import { AffectManager } from './bot/affect.js'
import {
  GroupChatHandler,
  resolveEffectivePersonaAndStyle,
  type ChatRuntimeState,
} from './bot/chat-handler.js'
import { registerLuckyGeminiCommands } from './bot/commands.js'
import { BotEventHandler } from './bot/events.js'
import { GroupPresenceManager } from './bot/presence.js'
import { StickerManager } from './bot/stickers.js'
import { OpenAIBridgeServer, type OpenAIBridgeConfig } from './bridge/openai-server.js'
import { Config } from './config.js'
import { LorebookEngine } from './lorebook/engine.js'
import { loadLorebooksFromDir, normalizeLoreEntry } from './lorebook/loader.js'
import { BilibiliVideoCache } from './media/bilibili.js'
import { MediaStager } from './media/staging.js'
import { GroupMemoryManager } from './memory/manager.js'
import { compilePersonaBlock, compileStyleBlock } from './persona/compiler.js'
import { loadPersonaPresetsFromDir } from './persona/presets.js'
import { AgyAiProviderService, type AgyProviderState } from './provider/service.js'
import {
  createAiProviderWebUiHandler,
  createLuckyGeminiWebUiHandler,
} from './provider/webui-routes.js'
import { WorkspaceConfigManager } from './workspace/config.js'

const DEFAULT_DATA_DIR_NAME = '.lucky-gemini-data'
const AGY_SANDBOX_CWD_SUBDIR = 'agy-workspace'
const LOREBOOKS_SUBDIR = 'lorebooks'
const PERSONAS_SUBDIR = 'personas'
const INLINE_LOREBOOK_ID = 'inline-config'
const INLINE_LOREBOOK_NAME = 'WebUI 内联世界书'
const MIN_SWEEP_INTERVAL_MIN = 5
const MIN_LURK_TICK_INTERVAL_SEC = 15
const MAX_LURK_POLL_INTERVAL_SEC = 30
const IDLE_CHECK_INTERVAL_MS = 30_000
const MIN_REFLECTION_INTERVAL_MIN = 5
const MS_PER_MINUTE = 60_000
const MS_PER_SECOND = 1_000

export const name = 'lucky-gemini'
export { Config }
export type { Config as LuckyGeminiConfig } from './config.js'

// Re-export core modules for programmatic use & testing
export { AgyDriver } from './agy/driver.js'
export { formatChatMessagesForAgy } from './agy/message-format.js'
export { AgyDriverError } from './agy/types.js'
export type {
  AgyDriverConfig,
  AgyExecutor,
  AgyModelInfo,
  AgyRunRequest,
  AgyRunResult,
} from './agy/types.js'
export { LorebookEngine } from './lorebook/engine.js'
export { loadLorebookFile, loadLorebooksFromDir, parseLorebookJson } from './lorebook/loader.js'
export type { Lorebook, LoreEntry, LoreScanOutput } from './lorebook/types.js'
export {
  GroupMemoryManager,
  isEligibleForLongTermPromotion,
  isProfileEligibleForGlobalPromotion,
} from './memory/manager.js'
export { GLOBAL_MEMORY_SCOPE } from './memory/types.js'
export { WorkspaceConfigManager, normalizeWorkspaceScopeId } from './workspace/config.js'
export type {
  GroupChatOverride,
  GroupMemoryOverride,
  GroupWorkspaceOverride,
  ResolvedWorkspaceConfig,
} from './workspace/config.js'
export {
  classifyClarity,
  computeInitialStabilityHours,
  computeRetrievability,
  reinforceMemoryOnRecall,
} from './memory/forgetting.js'
export type {
  GroupMemoryState,
  MemberProfile,
  MemoryNode,
  MemoryRecallResult,
} from './memory/types.js'
export { assembleChatPrompt } from './prompt/assembler.js'
export { AgyAiProviderService, LuckyAiError } from './provider/service.js'
export type {
  LLBotAiPersonaResolveOptions,
  ResolvedPersonaContext,
} from './provider/service.js'
export { OpenAIBridgeServer } from './bridge/openai-server.js'
export { MediaStager } from './media/staging.js'
export {
  BilibiliVideoCache,
  DEFAULT_BILIBILI_CONFIG,
  computeWbiMixinKey,
  extractBilibiliLinks,
  formatBilibiliVideoSummary,
  parseBilibiliUrl,
  selectDashStreams,
  signWbiParams,
} from './media/bilibili.js'
export type {
  BilibiliCachedVideo,
  BilibiliConfig,
  BilibiliDashPayload,
  BilibiliDashStream,
  BilibiliLinkCandidate,
  BilibiliMaxQuality,
  BilibiliResolveResult,
  BilibiliScopeSighting,
  BilibiliSelectedVideo,
  BilibiliVideoCacheOptions,
  ExtractedCardLink,
} from './media/bilibili.js'
export { StickerManager } from './bot/stickers.js'
export { extractRichMessageContent } from './bot/forward.js'
export {
  parseModelActions,
  renderTextWithFaces,
  renderBubbleElements,
  executeBotReaction,
  executeBotPoke,
} from './bot/actions.js'
export type {
  ParsedModelActions,
  ParsedReplyBubble,
  TargetedReactionAction,
  TargetedPokeAction,
  ResolvedAtTarget,
} from './bot/actions.js'
export {
  GroupPresenceManager,
  DEFAULT_PRESENCE_CONFIG,
  computeHourMultiplier,
  computeWeekdayMultiplier,
  computeBoredomMultiplier,
  computeLurkScanProbability,
  selectLurkShortContext,
} from './bot/presence.js'
export type {
  GroupPresenceMode,
  CircadianProfile,
  PresenceConfig,
  LurkProbabilityBreakdown,
  GroupPresenceRecord,
  GroupPresenceSnapshot,
} from './bot/presence.js'
export {
  AffectManager,
  DEFAULT_AFFECT_CONFIG,
  analyzeMessageAtmosphere,
  applyHomeostaticDrift,
  buildAffectStyleGuidance,
  computeAffectFrequencyMultiplier,
  describeAtmosphereScore,
  describeInterest,
  describeMood,
} from './bot/affect.js'
export type {
  AffectConfig,
  AffectReflectionEntry,
  EffectiveAffectView,
  GlobalAffectState,
  GroupAffectState,
  MemoryReflectionResult,
  ModelAffectFeedback,
  ReflectionMode,
} from './bot/affect.js'
export { GroupChatHandler } from './bot/chat-handler.js'
export type { ScanOutcome } from './bot/chat-handler.js'
export {
  BotEventHandler,
  detectPokeEvent,
  detectReactionEvent,
  parseNTGroupNudge,
  parseNTFriendNudge,
} from './bot/events.js'
export type { NTFriendNudgePayload, NTGroupNudgePayload } from './bot/events.js'
export { getQQInternal, isNTQQPlatform } from './bot/platform.js'
export type { NTQQNativeGroups, QQInternalApi } from './bot/platform.js'
export { resolveEmojiSpec, describeEmojiId, QQ_EMOJI_CATALOG } from './bot/emoji-catalog.js'
export {
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  BACKUP_SECTION_KEYS,
  buildBackupFilename,
  computeSectionsChecksum,
  decodeAndValidateBackupBundle,
  encodeBackupBundle,
  exportMigrationBundle,
  getMigrationSummary,
  importMigrationBundle,
  listLocalBackups,
  readLocalBackupFile,
  resolveImportedConfig,
  saveLocalBackupSnapshot,
} from './migration/manager.js'
export type {
  BackupAssetFile,
  BackupCounts,
  BackupExportOptions,
  BackupImportMode,
  BackupImportOptions,
  BackupImportResult,
  BackupInspectionReport,
  BackupSectionKey,
  BackupStickerItem,
  LocalBackupFileInfo,
  LuckyGeminiBackupBundle,
  LuckyGeminiBackupSections,
  MigrationDeps,
  MigrationSummary,
} from './migration/manager.js'

/** Optional dependency overrides and test hooks accepted by `apply()`. */
export interface LuckyGeminiApplyOptions {
  /** Optional custom AgyExecutor override (primarily for tests) */
  executor?: AgyExecutor
  /** Optional custom BilibiliVideoCache override (primarily for tests) */
  bilibiliCache?: BilibiliVideoCache
  /** Optional fallback data directory when `ctx.storage` is absent */
  dataDir?: string
  /** Optional deterministic RNG override (primarily for tests) */
  rng?: () => number
  /** Optional hook exposing runtime handles once chat handler initializes (primarily for tests) */
  onRuntimeReady?: (handles: {
    presence: GroupPresenceManager
    affect: AffectManager
    workspaces: WorkspaceConfigManager
    memory: GroupMemoryManager
    lorebook: LorebookEngine
    bilibiliCache: BilibiliVideoCache
    chatHandler: GroupChatHandler
  }) => void
}

function buildDriverConfig(
  config: Config,
  resolveCwd?: () => Promise<string>,
): AgyDriverConfig {
  return {
    binaryPath: config.agy.binaryPath,
    defaultModel: config.agy.defaultModel,
    effort: config.agy.effort,
    timeoutMs: config.agy.timeoutMs,
    sandbox: config.agy.sandbox,
    disableSlashCommands: config.agy.disableSlashCommands,
    inputTransport: config.agy.inputTransport,
    ...(resolveCwd ? { resolveCwd } : {}),
    maxConcurrency: config.agy.maxConcurrency,
    extraArgs: config.agy.extraArgs,
    enableWebSearch: config.agy.enableWebSearch,
    denyDangerousTools: config.agy.denyDangerousTools,
  }
}

function buildLorebookConfig(lorebookConfig: Config['lorebook']) {
  return {
    defaultScanDepth: lorebookConfig.defaultScanDepth,
    tokenBudget: lorebookConfig.tokenBudget,
    recursiveScanning: lorebookConfig.recursiveScanning,
    maxRecursionSteps: lorebookConfig.maxRecursionSteps,
    caseSensitive: lorebookConfig.caseSensitive,
    matchWholeWords: lorebookConfig.matchWholeWords,
  }
}

function createAssetReloader(params: {
  getDataDir: () => Promise<string>
  runtime: ChatRuntimeState
  workspaces: WorkspaceConfigManager
  lorebook: LorebookEngine
}) {
  return async () => {
    const dataDir = await params.getDataDir()
    const defaultLorebooksDir = join(dataDir, LOREBOOKS_SUBDIR)
    const defaultPersonasDir = join(dataDir, PERSONAS_SUBDIR)
    await Promise.all([
      mkdir(defaultLorebooksDir, { recursive: true }).catch(() => {}),
      mkdir(defaultPersonasDir, { recursive: true }).catch(() => {}),
    ])

    const personasDir = params.runtime.config.persona.presetsDir.trim() || defaultPersonasDir
    const lorebooksDir = params.runtime.config.lorebook.lorebooksDir.trim() || defaultLorebooksDir

    params.runtime.filePresets = await loadPersonaPresetsFromDir(personasDir)
    params.workspaces.setFilePresets(params.runtime.filePresets)

    params.lorebook.clearBooks()
    const fileBooks = await loadLorebooksFromDir(lorebooksDir)
    for (const book of fileBooks) {
      params.lorebook.registerBook(book, true)
    }

    if (params.runtime.config.lorebook.inlineEntries.length > 0) {
      const inlineEntries = params.runtime.config.lorebook.inlineEntries.map((entry, idx) =>
        normalizeLoreEntry(
          {
            uid: `inline_${idx}`,
            comment: entry.comment,
            key: entry.keys,
            keysecondary: entry.secondaryKeys,
            content: entry.content,
            constant: entry.constant,
            order: entry.order,
            position: entry.position,
            depth: entry.depth,
            probability: entry.probability,
            useRegex: entry.useRegex,
            enabled: entry.enabled,
          },
          INLINE_LOREBOOK_ID,
          `inline_${idx}`,
        ),
      )
      params.lorebook.registerBook(
        {
          id: INLINE_LOREBOOK_ID,
          name: INLINE_LOREBOOK_NAME,
          entries: inlineEntries,
        },
        true,
      )
    }

    params.lorebook.pruneMissingGroupMounts()

    return {
      presets: params.runtime.filePresets.size,
      lorebooks: params.lorebook.listBooks().length,
    }
  }
}

interface MaintenanceTimerControls {
  rescheduleSweep: () => void
  rescheduleLurk: () => void
  rescheduleReflection: () => void
}

function registerMaintenanceTimers(params: {
  ctx: Context
  logger: ReturnType<Context['logger']>
  runtime: ChatRuntimeState
  workspaces: WorkspaceConfigManager
  memory: GroupMemoryManager
  affect: AffectManager
  mediaStager: MediaStager
  bilibiliCache: BilibiliVideoCache
  rng: () => number
  getChatHandler: () => GroupChatHandler | undefined
}): MaintenanceTimerControls {
  let rescheduleSweepTimer: (() => void) | undefined
  let rescheduleLurkTimer: (() => void) | undefined
  let rescheduleReflectionTimer: (() => void) | undefined

  params.ctx.inject(['timer'], (timerCtx) => {
    let stopSweepInterval: (() => void) | undefined
    let isSweepRunning = false
    const startSweepInterval = () => {
      stopSweepInterval?.()
      const sweepIntervalMs =
        Math.max(MIN_SWEEP_INTERVAL_MIN, params.runtime.config.memory.sweepIntervalMinutes) *
        MS_PER_MINUTE
      stopSweepInterval = timerCtx.interval(() => {
        if (isSweepRunning) return
        isSweepRunning = true
        void (async () => {
          await Promise.allSettled([
            params.mediaStager.pruneExpired(),
            params.bilibiliCache.pruneExpired(),
          ])
          if (!params.runtime.config.memory.enabled) return
          const reports = await params.memory.runGlobalForgettingSweep()
          const totalForgotten = reports.reduce((sum, report) => sum + report.newlyForgotten, 0)
          if (totalForgotten > 0) {
            params.logger.info(
              `Memory forgetting sweep archived ${totalForgotten} faded memories across ${reports.length} groups`,
            )
          }
        })()
          .catch((err) => params.logger.warn('Forgetting sweep failed:', err))
          .finally(() => {
            isSweepRunning = false
          })
      }, sweepIntervalMs)
    }
    startSweepInterval()
    rescheduleSweepTimer = startSweepInterval

    // Watchdog checking active -> lurking cold-group timeouts every 30s
    timerCtx.interval(() => {
      params.getChatHandler()?.checkActiveIdleTimeouts()
    }, IDLE_CHECK_INTERVAL_MS)

    // Fixed-interval lurking probability scan tick (evaluates each group at its own `lurkTickIntervalSec`)
    let stopLurkInterval: (() => void) | undefined
    let isLurkRunning = false
    const startLurkInterval = () => {
      stopLurkInterval?.()
      let minIntervalSec = Math.max(
        MIN_LURK_TICK_INTERVAL_SEC,
        params.runtime.config.presence.lurkTickIntervalSec,
      )
      for (const scopeId of params.workspaces.listConfiguredScopeIds()) {
        const groupIntervalSec = params.workspaces.resolvePresence(scopeId).lurkTickIntervalSec
        if (groupIntervalSec >= MIN_LURK_TICK_INTERVAL_SEC && groupIntervalSec < minIntervalSec) {
          minIntervalSec = groupIntervalSec
        }
      }
      const tickMs = Math.min(minIntervalSec, MAX_LURK_POLL_INTERVAL_SEC) * MS_PER_SECOND
      stopLurkInterval = timerCtx.interval(() => {
        if (isLurkRunning) return
        const handler = params.getChatHandler()
        if (!handler) return
        isLurkRunning = true
        void handler
          .runLurkTick(Date.now(), { shouldRespectGroupInterval: true })
          .catch((err) => params.logger.warn('Lurk tick failed:', err))
          .finally(() => {
            isLurkRunning = false
          })
      }, tickMs)
    }
    startLurkInterval()
    rescheduleLurkTimer = startLurkInterval

    // Periodic out-of-chat memory reminiscence timer (evolves mood & interest over time)
    let stopReflectionInterval: (() => void) | undefined
    let isReflectionRunning = false
    const startReflectionInterval = () => {
      stopReflectionInterval?.()
      const intervalMs =
        Math.max(
          MIN_REFLECTION_INTERVAL_MIN,
          params.runtime.config.affect.reflectionIntervalMinutes,
        ) * MS_PER_MINUTE
      stopReflectionInterval = timerCtx.interval(() => {
        if (isReflectionRunning) return
        if (
          !params.runtime.config.affect.enabled ||
          !params.runtime.config.affect.memoryReflectionEnabled
        ) {
          return
        }
        isReflectionRunning = true
        const { persona } = resolveEffectivePersonaAndStyle(params.runtime)
        void params.affect
          .runMemoryReflectionCycle({ memory: params.memory, persona, rng: params.rng })
          .then((reflectionResult) => {
            if (reflectionResult.hasReflected && reflectionResult.thought) {
              params.logger.info(
                `Memory reminiscence (${reflectionResult.scopeId ?? 'global'}): ${reflectionResult.thought} [mood ${reflectionResult.groupMoodDelta >= 0 ? '+' : ''}${reflectionResult.groupMoodDelta}, interest ${reflectionResult.groupInterestDelta >= 0 ? '+' : ''}${reflectionResult.groupInterestDelta}]`,
              )
            }
          })
          .catch((err) => params.logger.warn('Memory reflection cycle failed:', err))
          .finally(() => {
            isReflectionRunning = false
          })
      }, intervalMs)
    }
    startReflectionInterval()
    rescheduleReflectionTimer = startReflectionInterval

    timerCtx.effect(() => () => {
      stopSweepInterval?.()
      stopSweepInterval = undefined
      if (rescheduleSweepTimer === startSweepInterval) rescheduleSweepTimer = undefined

      stopLurkInterval?.()
      stopLurkInterval = undefined
      if (rescheduleLurkTimer === startLurkInterval) rescheduleLurkTimer = undefined

      stopReflectionInterval?.()
      stopReflectionInterval = undefined
      if (rescheduleReflectionTimer === startReflectionInterval) {
        rescheduleReflectionTimer = undefined
      }
    })
  })

  return {
    rescheduleSweep: () => rescheduleSweepTimer?.(),
    rescheduleLurk: () => rescheduleLurkTimer?.(),
    rescheduleReflection: () => rescheduleReflectionTimer?.(),
  }
}

function setupOpenAIBridge(params: {
  ctx: Context
  logger: ReturnType<Context['logger']>
  executor: AgyExecutor
  runtime: ChatRuntimeState
  lorebook: LorebookEngine
}): { update: (next: Config) => void } {
  let bridge: OpenAIBridgeServer | undefined
  let activeHost = ''
  let activePort = 0
  let isDisposed = false
  let generation = 0

  const buildBridgeConfig = (cfg: Config): OpenAIBridgeConfig => ({
    host: cfg.openaiBridge.host,
    port: cfg.openaiBridge.port,
    apiKey: cfg.openaiBridge.apiKey || undefined,
    defaultModel: cfg.agy.defaultModel || undefined,
    transformPrompt: cfg.openaiBridge.applyPersonaToBridge
      ? (prompt) => {
          const { persona, style } = resolveEffectivePersonaAndStyle(params.runtime)
          const macros = { charName: persona.name }
          const loreScan = params.runtime.config.lorebook.enabled
            ? params.lorebook.scan({ messages: [prompt], dryRun: true })
            : undefined
          const loreText = loreScan?.activated.map((match) => match.entry.content).join('\n\n') ?? ''
          return [
            compilePersonaBlock(persona, macros),
            compileStyleBlock(style, macros),
            ...(loreText ? [`# 世界知识\n${loreText}`] : []),
            prompt,
          ].join('\n\n---\n\n')
        }
      : undefined,
  })

  const startBridge = (cfg: Config) => {
    const currentGen = ++generation
    const nextBridge = new OpenAIBridgeServer(params.executor, buildBridgeConfig(cfg))
    bridge = nextBridge
    activeHost = cfg.openaiBridge.host
    activePort = cfg.openaiBridge.port

    void nextBridge
      .start()
      .then((info) => {
        if (isDisposed || currentGen !== generation) {
          void nextBridge.stop()
          return
        }
        params.logger.info(`OpenAI-compatible agy-cli bridge listening on ${info.baseUrl}`)
      })
      .catch((err) => params.logger.error('Failed to start OpenAI bridge:', err))
  }

  const stopBridge = () => {
    generation++
    const current = bridge
    bridge = undefined
    activeHost = ''
    activePort = 0
    if (current) {
      void current.stop()
    }
  }

  if (params.runtime.config.openaiBridge.enabled) {
    startBridge(params.runtime.config)
  }

  params.ctx.effect(() => () => {
    isDisposed = true
    stopBridge()
  })

  return {
    update(next: Config) {
      if (isDisposed) return
      if (!next.openaiBridge.enabled) {
        stopBridge()
        return
      }
      if (!bridge) {
        startBridge(next)
        return
      }
      if (next.openaiBridge.host !== activeHost || next.openaiBridge.port !== activePort) {
        const previous = bridge
        bridge = undefined
        void previous.stop().finally(() => {
          if (!isDisposed && params.runtime.config.openaiBridge.enabled) {
            startBridge(params.runtime.config)
          }
        })
        return
      }
      bridge.updateConfig(buildBridgeConfig(next))
    },
  }
}

/**
 * Cordis / LuckyLilliaBot plugin entry point for LuckyGemini.
 * Registers the native `ctx.ai` provider backed by `agy-cli`, WebUI routes,
 * group chat & event handlers, `/lg` command suite, background maintenance timers,
 * and the optional local OpenAI-compatible HTTP bridge.
 */
export function apply(
  ctx: Context,
  config: Config,
  options: LuckyGeminiApplyOptions = {},
) {
  const logger = ctx.logger('lucky-gemini')
  let resolvedDataDirPromise: Promise<string> | undefined
  const getDataDir = (): Promise<string> => {
    if (!resolvedDataDirPromise) {
      resolvedDataDirPromise = ctx.storage
        ? ctx.storage.dir('global')
        : Promise.resolve(resolve(options.dataDir ?? DEFAULT_DATA_DIR_NAME))
    }
    return resolvedDataDirPromise
  }

  const resolveAgySandboxCwd = async (): Promise<string> => {
    const dir = join(await getDataDir(), AGY_SANDBOX_CWD_SUBDIR)
    await mkdir(dir, { recursive: true })
    return dir
  }

  const ownDriver = options.executor
    ? undefined
    : new AgyDriver(buildDriverConfig(config, resolveAgySandboxCwd))
  const executor: AgyExecutor = options.executor ?? ownDriver!
  const rng = options.rng ?? Math.random

  const providerState: AgyProviderState = {
    serviceName: config.agy.serviceName,
    defaultModel: config.agy.defaultModel,
    models: [...config.agy.models],
  }

  const workspaces = new WorkspaceConfigManager({ config, dataDir: getDataDir })
  void workspaces.load().catch((err) => logger.warn('Failed to load workspace overrides:', err))

  const runtime: ChatRuntimeState = {
    config,
    filePresets: new Map(),
    workspaces,
  }

  const presence = new GroupPresenceManager(config.presence, (scopeId) =>
    workspaces.resolvePresence(scopeId),
  )
  const affect = new AffectManager({
    dataDir: getDataDir,
    config: config.affect,
    executor,
    resolveGroupConfig: (scopeId) => workspaces.resolveAffect(scopeId),
  })
  let activeChatHandler: GroupChatHandler | undefined

  const lorebook = new LorebookEngine(buildLorebookConfig(config.lorebook))
  const memory = new GroupMemoryManager({
    dataDir: getDataDir,
    config: config.memory,
    executor,
    resolveGroupConfig: (scopeId) => workspaces.resolveMemory(scopeId),
  })

  const mediaStager = new MediaStager(getDataDir)
  ctx.inject(['http'], (httpCtx) => {
    mediaStager.setHttp(httpCtx.http)
    httpCtx.effect(() => () => mediaStager.setHttp(undefined))
  })
  const bilibiliCache =
    options.bilibiliCache ??
    new BilibiliVideoCache({
      dataDir: getDataDir,
      config: config.bilibili,
      logger,
    })
  void bilibiliCache.pruneExpired().catch(() => {})
  const stickers = new StickerManager(getDataDir)

  const reloadAssets = createAssetReloader({ getDataDir, runtime, workspaces, lorebook })
  void reloadAssets().catch((err) => logger.warn('Initial asset load failed:', err))

  // Register native Cordis `ctx.ai` service powered by `agy-cli` (with multimodal & persona API)
  ctx.plugin(AgyAiProviderService, {
    driver: executor,
    state: providerState,
    mediaStager,
    workspaces,
    lorebook,
    getConfig: () => runtime.config,
  })

  const timers = registerMaintenanceTimers({
    ctx,
    logger,
    runtime,
    workspaces,
    memory,
    affect,
    mediaStager,
    bilibiliCache,
    rng,
    getChatHandler: () => activeChatHandler,
  })

  const bridgeController = setupOpenAIBridge({ ctx, logger, executor, runtime, lorebook })

  const applyRuntimeConfigUpdate = (next: Config, options?: { reloadAssets?: boolean }) => {
    const previousSweepMinutes = runtime.config.memory.sweepIntervalMinutes
    runtime.config = next
    workspaces.updateGlobalConfig(next)
    providerState.serviceName = next.agy.serviceName
    providerState.defaultModel = next.agy.defaultModel
    providerState.models = [...next.agy.models]
    ownDriver?.updateConfig(buildDriverConfig(next, resolveAgySandboxCwd))
    presence.updateConfig(next.presence)
    affect.updateConfig(next.affect)
    if (next.memory.sweepIntervalMinutes !== previousSweepMinutes) {
      timers.rescheduleSweep()
    }
    timers.rescheduleLurk()
    timers.rescheduleReflection()
    lorebook.updateConfig(buildLorebookConfig(next.lorebook))
    memory.updateConfig(next.memory)
    bilibiliCache.updateConfig(next.bilibili)
    bridgeController.update(next)
    if (options?.reloadAssets !== false) {
      void reloadAssets().catch((err) => logger.warn('Failed reloading assets:', err))
    }
  }

  // Live config hot-update without restarting dependent plugins
  const configEventBus = ctx as unknown as {
    on(event: 'internal/update', listener: (next: Config) => void): void
  }
  configEventBus.on('internal/update', (next: Config) => {
    applyRuntimeConfigUpdate(next, { reloadAssets: true })
  })

  // Flush memories, workspace overrides, affect state & Bilibili cache index cleanly on plugin disposal
  ctx.effect(() => () => {
    void Promise.allSettled([
      memory.flushAll(),
      affect.flush(),
      workspaces.flush(),
      bilibiliCache.flush(),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.warn('Failed flushing persisted state on disposal:', result.reason)
        }
      }
    })
  })

  // Register WebUI HTTP routes for `.role('ai-model')` & LuckyGemini interactive workbench
  ctx.inject(['webuiServer', 'ai'], (webCtx) => {
    const aiProvider = webCtx.ai as AgyAiProviderService
    webCtx.webuiServer.route('/api/aiprovider', createAiProviderWebUiHandler(aiProvider))
    webCtx.webuiServer.route(
      '/api/luckygemini',
      createLuckyGeminiWebUiHandler({
        provider: aiProvider,
        driver: ownDriver,
        lorebook,
        memory,
        stickers,
        bilibiliCache,
        presence,
        affect,
        workspaces,
        getChatHandler: () => activeChatHandler,
        runtime,
        getDataDir,
        reloadAssets,
        applyConfigInRuntime: (next) => applyRuntimeConfigUpdate(next, { reloadAssets: false }),
      }),
    )
  })

  // Register native LuckyLilliaBot chat observer, dual-state responder & interactive poke/reaction handler
  ctx.inject(['bots'], (botCtx) => {
    const handler = new GroupChatHandler(
      botCtx,
      runtime,
      executor,
      lorebook,
      memory,
      mediaStager,
      stickers,
      rng,
      presence,
      affect,
      bilibiliCache,
    )
    handler.register()
    activeChatHandler = handler
    options.onRuntimeReady?.({
      presence,
      affect,
      workspaces,
      memory,
      lorebook,
      bilibiliCache,
      chatHandler: handler,
    })
    botCtx.effect(() => () => {
      if (activeChatHandler === handler) {
        activeChatHandler = undefined
      }
    })

    const eventHandler = new BotEventHandler(
      botCtx,
      runtime,
      executor,
      lorebook,
      memory,
      stickers,
      rng,
      presence,
      affect,
      (scopeId) => handler.tryAcquireScopeLock(scopeId),
    )
    eventHandler.register()
  })

  // Register `/lg` command suite
  ctx.inject(['commands', 'ai'], (cmdCtx) => {
    registerLuckyGeminiCommands({
      ctx: cmdCtx,
      runtime,
      driver: executor,
      provider: cmdCtx.ai as AgyAiProviderService,
      lorebook,
      memory,
      stickers,
      bilibiliCache,
      presence,
      affect,
      workspaces,
      triggerLurkScan: (scopeId) =>
        activeChatHandler
          ? activeChatHandler.triggerLurkScanForGroup(scopeId)
          : Promise.resolve({
              hasExecuted: false,
              mode: 'lurking',
              hasSpoken: false,
              hasLeftActive: false,
              hasEnteredActive: false,
              reason: 'handler_unavailable',
            }),
      triggerReflection: (scopeId) =>
        activeChatHandler
          ? activeChatHandler.runMemoryReflection(scopeId)
          : affect.runMemoryReflectionCycle({ memory, scopeId, rng }),
      getDataDir,
      reloadAssets,
    })
  })
}
