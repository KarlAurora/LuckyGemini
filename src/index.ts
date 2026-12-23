import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@luckylillia/plugin-sdk'
import {
  filterNonClaudeModelIds,
  isBlockedClaudeModel,
  isBlockedClaudeProvider,
} from './agy/claude-guard.js'
import { AgyDriver } from './agy/driver.js'
import type { AgyDriverConfig, AgyExecutor } from './agy/types.js'
import { AffectManager } from './bot/affect.js'
import { GroupChatHandler } from './bot/chat-handler.js'
import { registerLuckyGeminiCommands } from './bot/commands.js'
import { BotEventHandler } from './bot/events.js'
import { OwnOutboundTracker } from './bot/outbound-observer.js'
import { GroupPresenceManager } from './bot/presence.js'
import {
  resolveEffectivePersonaAndStyle,
  type ChatRuntimeState,
} from './bot/session-scope.js'
import { StickerManager } from './bot/stickers.js'
import { OpenAIBridgeServer, type OpenAIBridgeConfig } from './bridge/openai-server.js'
import { Config } from './config.js'
import { LorebookEngine } from './lorebook/engine.js'
import { loadLorebooksFromDir, normalizeLoreEntry } from './lorebook/loader.js'
import { BilibiliVideoCache } from './media/bilibili.js'
import { MediaStager } from './media/staging.js'
import { GroupMemoryManager } from './memory/manager.js'
import { compilePersonaBlock, compileStyleBlock, expandMacros } from './persona/compiler.js'
import { loadPersonaPresetsFromDir } from './persona/presets.js'
import { AgyAiProviderService, type AgyProviderState } from './provider/service.js'
import {
  createAiProviderWebUiHandler,
  createLuckyGeminiWebUiHandler,
} from './provider/webui-routes.js'
import { MS_PER_MINUTE, MS_PER_SECOND } from './utils/math.js'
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

export const name = 'lucky-gemini'
export { Config }
export type { Config as LuckyGeminiConfig } from './config.js'

// Public programmatic API & cross-plugin type exports
export {
  CLAUDE_MODEL_BLOCKED_CODE,
  assertNonClaudeCliArgs,
  assertNonClaudeModel,
  assertNonClaudeSettings,
  filterNonClaudeModelIds,
  filterNonClaudeModelInfos,
  isBlockedClaudeApiKey,
  isBlockedClaudeEndpoint,
  isBlockedClaudeModel,
  isBlockedClaudeModelInfo,
  isBlockedClaudeProvider,
} from './agy/claude-guard.js'
export { AgyDriver } from './agy/driver.js'
export { AgyDriverError } from './agy/types.js'
export type {
  AgyDriverConfig,
  AgyExecutor,
  AgyModelInfo,
  AgyRunRequest,
  AgyRunResult,
} from './agy/types.js'
export { AgyAiProviderService, LuckyAiError } from './provider/service.js'
export type {
  LLBotAiPersonaResolveOptions,
  ResolvedPersonaContext,
} from './provider/service.js'
export { OpenAIBridgeServer } from './bridge/openai-server.js'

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
    initialAssetsReady: Promise<void>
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

    const [filePresets, fileBooks] = await Promise.all([
      loadPersonaPresetsFromDir(personasDir),
      loadLorebooksFromDir(lorebooksDir),
    ])

    params.runtime.filePresets = filePresets
    params.workspaces.setFilePresets(params.runtime.filePresets)

    // Swap lorebooks synchronously after disk I/O finishes so concurrent scans never see an empty window.
    params.lorebook.clearBooks()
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
          const loreText =
            loreScan?.activated
              .map((match) => expandMacros(match.entry.content.trim(), macros))
              .filter(Boolean)
              .join('\n\n') ?? ''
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

  const resolveAgySandboxCwd = async (): Promise<string> =>
    join(await getDataDir(), AGY_SANDBOX_CWD_SUBDIR)

  const ownDriver = options.executor
    ? undefined
    : new AgyDriver(buildDriverConfig(config, resolveAgySandboxCwd))
  const executor: AgyExecutor = options.executor ?? ownDriver!
  const rng = options.rng ?? Math.random

  const providerState: AgyProviderState = {
    serviceName: config.agy.serviceName,
    defaultModel: config.agy.defaultModel,
    models: filterNonClaudeModelIds(config.agy.models),
  }

  const warnIfBlockedClaudeConfig = (cfg: Config) => {
    if (isBlockedClaudeProvider(cfg.agy.serviceName)) {
      logger.warn(`Blocked Claude/Anthropic serviceName "${cfg.agy.serviceName}" (MITNC-1.0 policy)`)
    }
    if (isBlockedClaudeModel(cfg.agy.defaultModel)) {
      logger.warn(`Blocked Claude/Anthropic defaultModel "${cfg.agy.defaultModel}" (MITNC-1.0 policy)`)
    }
    if (isBlockedClaudeModel(cfg.memory.extractionModel)) {
      logger.warn(
        `Blocked Claude/Anthropic memory.extractionModel "${cfg.memory.extractionModel}" (MITNC-1.0 policy)`,
      )
    }
    if (isBlockedClaudeModel(cfg.affect.reflectionModel)) {
      logger.warn(
        `Blocked Claude/Anthropic affect.reflectionModel "${cfg.affect.reflectionModel}" (MITNC-1.0 policy)`,
      )
    }
    const blockedListed = cfg.agy.models.filter((m) => isBlockedClaudeModel(m))
    if (blockedListed.length > 0) {
      logger.warn(
        `Filtered ${blockedListed.length} blocked Claude/Anthropic model(s) from agy.models: ${blockedListed.join(', ')}`,
      )
    }
  }
  warnIfBlockedClaudeConfig(config)

  const workspaces = new WorkspaceConfigManager({ config, dataDir: getDataDir })
  void workspaces.load().catch((err) => logger.warn('Failed to load workspace overrides:', err))

  const runtime: ChatRuntimeState = {
    config,
    filePresets: new Map(),
    workspaces,
    ownOutbound: new OwnOutboundTracker(),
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
  let activeEventHandler: BotEventHandler | undefined

  const lorebook = new LorebookEngine(buildLorebookConfig(config.lorebook))
  const memory = new GroupMemoryManager({
    dataDir: getDataDir,
    config: config.memory,
    executor,
    resolveGroupConfig: (scopeId) => workspaces.resolveMemory(scopeId),
  })

  const mediaStager = new MediaStager(getDataDir, undefined, {
    ffmpegPath: config.bilibili.ffmpegPath,
  })
  ctx.inject(['http'], (httpCtx) => {
    mediaStager.setHttp(httpCtx.http)
    httpCtx.effect(() => () => mediaStager.setHttp(undefined))
  })
  ctx.inject(['ffmpeg'], (ffmpegCtx) => {
    mediaStager.setFfmpegPlugin(ffmpegCtx.ffmpeg)
    ffmpegCtx.effect(() => () => mediaStager.setFfmpegPlugin(undefined))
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
  const initialAssetsReady = reloadAssets().then(
    () => undefined,
    (err) => {
      logger.warn('Initial asset load failed:', err)
    },
  )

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
  workspaces.setOnOverridesChanged(() => timers.rescheduleLurk())

  const bridgeController = setupOpenAIBridge({ ctx, logger, executor, runtime, lorebook })

  const applyRuntimeConfigUpdate = (next: Config, options?: { reloadAssets?: boolean }) => {
    const previousSweepMinutes = runtime.config.memory.sweepIntervalMinutes
    runtime.config = next
    workspaces.updateGlobalConfig(next)
    providerState.serviceName = next.agy.serviceName
    providerState.defaultModel = next.agy.defaultModel
    providerState.models = filterNonClaudeModelIds(next.agy.models)
    warnIfBlockedClaudeConfig(next)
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
    mediaStager.setFfmpegPath(next.bilibili.ffmpegPath)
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
        getEventHandler: () => activeEventHandler,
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
      initialAssetsReady,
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
    activeEventHandler = eventHandler
    botCtx.effect(() => () => {
      if (activeEventHandler === eventHandler) {
        activeEventHandler = undefined
      }
    })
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
      getChatHandler: () => activeChatHandler,
      getEventHandler: () => activeEventHandler,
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
