import { resolveEffectivePersonaAndStyle } from '../../bot/session-scope.js'
import {
  LUCKY_GEMINI_TEST_PREVIEW_LEN,
  createJsonErrorResponse,
  createJsonOkResponse,
  handleDiscoverModels,
  handleHealthTest,
  parseFiniteNumber,
  readJsonBody,
  type LuckyGeminiWebUiDeps,
} from './common.js'

/** Handles overview status, live model discovery, connectivity probe, and live affect controls. */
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
        affinityMode: deps.runtime.config.affect.affinityEnabled !== false,
        forwardMessages: deps.runtime.config.chat.readForwardMessages,
        poke: deps.runtime.config.chat.respondToPoke,
        reaction: deps.runtime.config.chat.respondToReaction,
        modelReactions: deps.runtime.config.chat.allowModelReactions,
        modelStickers: deps.runtime.config.chat.allowModelStickers,
      },
    })
  }

  if (path === '/api/luckygemini/affect/set' && request.method === 'POST') {
    if (!deps.affect) {
      return createJsonErrorResponse('心境与兴趣系统尚未初始化', 503)
    }
    const body = await readJsonBody(request)
    const scopeId = typeof body.scopeId === 'string' && body.scopeId.trim() ? body.scopeId.trim() : undefined
    const targetGlobal = Boolean(body.targetGlobal) || !scopeId
    const mood = parseFiniteNumber(body.mood)
    const interest = parseFiniteNumber(body.interest)
    if (mood === undefined && interest === undefined) {
      return createJsonErrorResponse('请至少提供有效的 mood 或 interest (0-100)', 400)
    }
    const view = await deps.affect.setManualAffect({
      scopeId,
      targetGlobal,
      mood,
      interest,
    })
    await deps.affect.flush()
    const snapshot = await deps.affect.getSnapshot()
    return createJsonOkResponse({ view, affect: snapshot })
  }

  if (path === '/api/luckygemini/affect/reset' && request.method === 'POST') {
    if (!deps.affect) {
      return createJsonErrorResponse('心境与兴趣系统尚未初始化', 503)
    }
    const body = await readJsonBody(request)
    const scopeId = typeof body.scopeId === 'string' && body.scopeId.trim() ? body.scopeId.trim() : undefined
    const view = await deps.affect.resetAll(scopeId)
    await deps.affect.flush()
    const snapshot = await deps.affect.getSnapshot()
    return createJsonOkResponse({ view, affect: snapshot })
  }

  if (path === '/api/luckygemini/affect/reflect' && request.method === 'POST') {
    if (!deps.affect) {
      return createJsonErrorResponse('心境与兴趣系统尚未初始化', 503)
    }
    const body = await readJsonBody(request)
    const scopeId = typeof body.scopeId === 'string' && body.scopeId.trim() ? body.scopeId.trim() : undefined
    const { persona } = resolveEffectivePersonaAndStyle(deps.runtime, scopeId)
    const result = await deps.affect.runMemoryReflectionCycle({
      memory: deps.memory,
      scopeId,
      persona,
    })
    await deps.affect.flush()
    const snapshot = await deps.affect.getSnapshot()
    return createJsonOkResponse({ result, affect: snapshot })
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
