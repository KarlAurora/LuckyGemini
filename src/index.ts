import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@luckylillia/plugin-sdk'
import { AgyDriver } from './agy/driver.js'
import type { AgyExecutor } from './agy/types.js'
import { GroupChatHandler, resolveEffectivePersonaAndStyle, type ChatRuntimeState } from './bot/chat-handler.js'
import { registerLuckyGeminiCommands } from './bot/commands.js'
import { BotEventHandler } from './bot/events.js'
import { StickerManager } from './bot/stickers.js'
import { OpenAIBridgeServer } from './bridge/openai-server.js'
import { Config } from './config.js'
import { LorebookEngine } from './lorebook/engine.js'
import { loadLorebooksFromDir, normalizeLoreEntry } from './lorebook/loader.js'
import { MediaStager } from './media/staging.js'
import { GroupMemoryManager } from './memory/manager.js'
import { compilePersonaBlock, compileStyleBlock } from './persona/compiler.js'
import { loadPersonaPresetsFromDir } from './persona/presets.js'
import { AgyAiProviderService, type AgyProviderState } from './provider/service.js'
import { createAiProviderWebUiHandler, createLuckyGeminiWebUiHandler } from './provider/webui-routes.js'

export const name = 'lucky-gemini'
export { Config }
export type { Config as LuckyGeminiConfig } from './config.js'

// Re-export core modules for programmatic use & testing
export { AgyDriver } from './agy/driver.js'
export { AgyDriverError } from './agy/types.js'
export type { AgyDriverConfig, AgyExecutor, AgyModelInfo, AgyRunRequest, AgyRunResult } from './agy/types.js'
export { LorebookEngine } from './lorebook/engine.js'
export { loadLorebookFile, loadLorebooksFromDir, parseLorebookJson } from './lorebook/loader.js'
export type { Lorebook, LoreEntry, LoreScanOutput } from './lorebook/types.js'
export { GroupMemoryManager } from './memory/manager.js'
export {
  classifyClarity,
  computeInitialStabilityHours,
  computeRetrievability,
  reinforceMemoryOnRecall,
} from './memory/forgetting.js'
export type { GroupMemoryState, MemberProfile, MemoryNode, MemoryRecallResult } from './memory/types.js'
export { assembleChatPrompt, formatChatMessagesForAgy } from './prompt/assembler.js'
export { AgyAiProviderService, LuckyAiError } from './provider/service.js'
export { OpenAIBridgeServer } from './bridge/openai-server.js'
export { MediaStager } from './media/staging.js'
export { StickerManager } from './bot/stickers.js'
export { extractRichMessageContent } from './bot/forward.js'
export { parseModelActions, renderTextWithFaces, executeBotReaction, executeBotPoke } from './bot/actions.js'
export { BotEventHandler, detectPokeEvent, detectReactionEvent } from './bot/events.js'
export { resolveEmojiSpec, describeEmojiId, QQ_EMOJI_CATALOG } from './bot/emoji-catalog.js'

export interface LuckyGeminiApplyOptions {
  /** Optional custom AgyExecutor override (primarily for tests) */
  executor?: AgyExecutor
  /** Optional fallback data directory when `ctx.storage` is absent */
  dataDir?: string
}

function buildDriverConfig(config: Config) {
  return {
    binaryPath: config.agy.binaryPath,
    defaultModel: config.agy.defaultModel,
    effort: config.agy.effort,
    timeoutMs: config.agy.timeoutMs,
    sandbox: config.agy.sandbox,
    disableSlashCommands: config.agy.disableSlashCommands,
    inputTransport: config.agy.inputTransport,
    maxConcurrency: config.agy.maxConcurrency,
    extraArgs: config.agy.extraArgs,
    enableWebSearch: config.agy.enableWebSearch,
    enableMultimodal: config.agy.enableMultimodal,
    denyDangerousTools: config.agy.denyDangerousTools,
  }
}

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
        : Promise.resolve(resolve(options.dataDir ?? '.lucky-gemini-data'))
    }
    return resolvedDataDirPromise
  }

  const ownDriver = options.executor ? undefined : new AgyDriver(buildDriverConfig(config))
  const executor: AgyExecutor = options.executor ?? ownDriver!

  const providerState: AgyProviderState = {
    serviceName: config.agy.serviceName,
    defaultModel: config.agy.defaultModel,
    models: [...config.agy.models],
  }

  const runtime: ChatRuntimeState = {
    config,
    filePresets: new Map(),
    groupOverrides: new Map(),
  }

  const lorebook = new LorebookEngine({
    defaultScanDepth: config.lorebook.defaultScanDepth,
    tokenBudget: config.lorebook.tokenBudget,
    recursiveScanning: config.lorebook.recursiveScanning,
    maxRecursionSteps: config.lorebook.maxRecursionSteps,
    caseSensitive: config.lorebook.caseSensitive,
    matchWholeWords: config.lorebook.matchWholeWords,
  })

  const memory = new GroupMemoryManager({
    dataDir: getDataDir,
    config: config.memory,
    executor,
  })

  const mediaStager = new MediaStager(getDataDir)
  ctx.inject(['http'], (httpCtx) => {
    mediaStager.setHttp(httpCtx.http)
    httpCtx.effect(() => () => mediaStager.setHttp(undefined))
  })
  const stickers = new StickerManager(getDataDir)

  const reloadAssets = async () => {
    const dataDir = await getDataDir()
    const defaultLorebooksDir = join(dataDir, 'lorebooks')
    const defaultPersonasDir = join(dataDir, 'personas')
    await Promise.all([
      mkdir(defaultLorebooksDir, { recursive: true }).catch(() => {}),
      mkdir(defaultPersonasDir, { recursive: true }).catch(() => {}),
    ])

    const personasDir = runtime.config.persona.presetsDir.trim() || defaultPersonasDir
    const lorebooksDir = runtime.config.lorebook.lorebooksDir.trim() || defaultLorebooksDir

    runtime.filePresets = await loadPersonaPresetsFromDir(personasDir)

    lorebook.clearBooks()
    const fileBooks = await loadLorebooksFromDir(lorebooksDir)
    for (const book of fileBooks) {
      lorebook.registerBook(book, true)
    }

    if (runtime.config.lorebook.inlineEntries.length > 0) {
      const inlineEntries = runtime.config.lorebook.inlineEntries.map((entry, idx) =>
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
          'inline-config',
          `inline_${idx}`,
        ),
      )
      lorebook.registerBook(
        {
          id: 'inline-config',
          name: 'WebUI 内联世界书',
          entries: inlineEntries,
        },
        true,
      )
    }

    return {
      presets: runtime.filePresets.size,
      lorebooks: lorebook.listBooks().length,
    }
  }

  // Trigger initial asynchronous loading of file-based lorebooks & persona presets
  void reloadAssets().catch((err) => logger.warn('Initial asset load failed:', err))

  // Register native Cordis `ctx.ai` service powered by `agy-cli` (with native multimodal staging!)
  ctx.plugin(AgyAiProviderService, { driver: executor, state: providerState, mediaStager })

  // Live config hot-update without restarting dependent plugins
  ctx.on('internal/update' as any, (next: Config) => {
    runtime.config = next
    providerState.serviceName = next.agy.serviceName
    providerState.defaultModel = next.agy.defaultModel
    providerState.models = [...next.agy.models]
    ownDriver?.updateConfig(buildDriverConfig(next))
    lorebook.updateConfig({
      defaultScanDepth: next.lorebook.defaultScanDepth,
      tokenBudget: next.lorebook.tokenBudget,
      recursiveScanning: next.lorebook.recursiveScanning,
      maxRecursionSteps: next.lorebook.maxRecursionSteps,
      caseSensitive: next.lorebook.caseSensitive,
      matchWholeWords: next.lorebook.matchWholeWords,
    })
    memory.updateConfig(next.memory)
    void reloadAssets().catch((err) => logger.warn('Failed reloading assets:', err))
  })

  // Flush memories cleanly on plugin disposal
  ctx.effect(() => () => {
    void memory.flushAll()
  })

  // Periodic forgetting curve maintenance sweep & media cache pruning
  const sweepIntervalMs = Math.max(5, config.memory.sweepIntervalMinutes) * 60_000
  ctx.inject(['timer'], (timerCtx) => {
    timerCtx.interval(() => {
      void mediaStager.pruneExpired().catch(() => {})
      if (!runtime.config.memory.enabled) return
      void memory
        .runGlobalForgettingSweep()
        .then((reports) => {
          const totalForgotten = reports.reduce((sum, r) => sum + r.newlyForgotten, 0)
          if (totalForgotten > 0) {
            logger.info(`Memory forgetting sweep archived ${totalForgotten} faded memories across ${reports.length} groups`)
          }
        })
        .catch((err) => logger.warn('Forgetting sweep failed:', err))
    }, sweepIntervalMs)
  })

  // Register WebUI HTTP routes for `.role('ai-model')` & LuckyGemini interactive workbench
  ctx.inject(['webuiServer', 'ai'], (webCtx) => {
    const aiProvider = webCtx.ai as AgyAiProviderService
    webCtx.webuiServer.route('/api/aiprovider', createAiProviderWebUiHandler(aiProvider))
    webCtx.webuiServer.route(
      '/api/luckygemini',
      createLuckyGeminiWebUiHandler({
        provider: aiProvider,
        lorebook,
        memory,
        stickers,
        runtime,
        getDataDir,
        reloadAssets,
      }),
    )
  })

  // Register native LuckyLilliaBot chat observer, responder & interactive poke/reaction handler
  ctx.inject(['bots'], (botCtx) => {
    const handler = new GroupChatHandler(botCtx, runtime, executor, lorebook, memory, mediaStager, stickers)
    handler.register()
    const eventHandler = new BotEventHandler(botCtx, runtime, executor, lorebook, memory, stickers)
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
      reloadAssets,
    })
  })

  // Optional local OpenAI-compatible HTTP bridge
  if (config.openaiBridge.enabled) {
    const bridge = new OpenAIBridgeServer(executor, {
      host: config.openaiBridge.host,
      port: config.openaiBridge.port,
      apiKey: config.openaiBridge.apiKey || undefined,
      defaultModel: config.agy.defaultModel || undefined,
      transformPrompt: config.openaiBridge.applyPersonaToBridge
        ? (prompt) => {
            const { persona, style } = resolveEffectivePersonaAndStyle(runtime)
            const macros = { charName: persona.name }
            const loreScan = runtime.config.lorebook.enabled
              ? lorebook.scan({ messages: [prompt], dryRun: true })
              : undefined
            const loreText = loreScan?.activated.map((m) => m.entry.content).join('\n\n') ?? ''
            return [
              compilePersonaBlock(persona, macros),
              compileStyleBlock(style, macros),
              ...(loreText ? [`# 世界知识\n${loreText}`] : []),
              prompt,
            ].join('\n\n---\n\n')
          }
        : undefined,
    })

    let disposed = false
    void bridge
      .start()
      .then((info) => {
        if (disposed) {
          void bridge.stop()
          return
        }
        logger.info(`OpenAI-compatible agy-cli bridge listening on ${info.baseUrl}`)
      })
      .catch((err) => logger.error('Failed to start OpenAI bridge:', err))

    ctx.effect(() => () => {
      disposed = true
      void bridge.stop()
    })
  }
}
