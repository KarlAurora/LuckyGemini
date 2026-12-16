import {
  LUCKY_GEMINI_TEST_PREVIEW_LEN,
  createJsonOkResponse,
  handleDiscoverModels,
  handleHealthTest,
  type LuckyGeminiWebUiDeps,
} from './common.js'

/** Handles overview status, live model discovery, and connectivity probe routes. */
export async function handleStatusRoutes(
  path: string,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (path === '/api/luckygemini/status' && request.method === 'GET') {
    const [groups, stickerList, affectSnapshot, bilibiliCacheStats] = await Promise.all([
      deps.memory.listGroupIds(),
      deps.stickers.list(),
      deps.affect ? deps.affect.getSnapshot() : Promise.resolve(undefined),
      deps.bilibiliCache ? deps.bilibiliCache.getStats() : Promise.resolve(undefined),
    ])
    return createJsonOkResponse({
      service: deps.provider.list()[0],
      stats: deps.provider.stats.get(deps.provider.defaultName()) ?? { calls: 0, failures: 0 },
      lorebooks: deps.lorebook.listBooks(),
      groups,
      stickersCount: stickerList.length,
      bilibiliCache: bilibiliCacheStats,
      presence:
        deps.presence?.listSnapshots(
          Date.now(),
          (scopeId) => deps.affect?.getCachedFrequencyMultiplier(scopeId) ?? 1.0,
        ) ?? [],
      affect: affectSnapshot,
      workspaces: deps.workspaces?.listConfiguredScopeIds() ?? [],
      capabilities: {
        webSearch: deps.runtime.config.agy.enableWebSearch,
        multimodal: deps.runtime.config.agy.enableMultimodal,
        bilibiliParse: deps.runtime.config.bilibili.enabled,
        presenceMode: deps.runtime.config.presence.enabled,
        affectMode: deps.runtime.config.affect.enabled,
        forwardMessages: deps.runtime.config.chat.readForwardMessages,
        poke: deps.runtime.config.chat.respondToPoke,
        reaction: deps.runtime.config.chat.respondToReaction,
        modelReactions: deps.runtime.config.chat.allowModelReactions,
        modelStickers: deps.runtime.config.chat.allowModelStickers,
      },
    })
  }

  if (path === '/api/luckygemini/test' && request.method === 'POST') {
    return handleHealthTest(deps.provider, request, {
      maxPreviewLen: LUCKY_GEMINI_TEST_PREVIEW_LEN,
      driver: deps.driver,
    })
  }

  if (path === '/api/luckygemini/models' && request.method === 'POST') {
    return handleDiscoverModels(deps.provider)
  }

  return undefined
}
