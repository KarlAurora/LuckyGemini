import type { AgyAiProviderService } from './service.js'
import { handleAssetRoutes } from './routes/asset-routes.js'
import {
  AI_PROVIDER_TEST_PREVIEW_LEN,
  PayloadTooLargeError,
  createJsonErrorResponse,
  createJsonOkResponse,
  handleDiscoverModels,
  handleHealthTest,
  type LuckyGeminiWebUiDeps,
} from './routes/common.js'
import { handleMemoryRoutes } from './routes/memory-routes.js'
import { handleMigrationRoutes } from './routes/migration-routes.js'
import { handleStatusRoutes } from './routes/status-routes.js'
import { handleStickerRoutes } from './routes/sticker-routes.js'
import { handleWorkspaceRoutes } from './routes/workspace-routes.js'

export type { LuckyGeminiWebUiDeps } from './routes/common.js'

/**
 * Exposes `/api/aiprovider/*` routes so LuckyLilliaBot's WebUI `.role('ai-model')`
 * dropdowns discover LuckyGemini's native `agy-cli` models seamlessly.
 */
export function createAiProviderWebUiHandler(provider: AgyAiProviderService) {
  return {
    async fetch(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url)
        const path = url.pathname

        if (path === '/api/aiprovider/ais' && request.method === 'GET') {
          const ais = provider.list().map((ai) => ({ ...ai, ...provider.stats.get(ai.name) }))
          return createJsonOkResponse({ default: provider.defaultName(), ais })
        }

        if (path === '/api/aiprovider/models' && request.method === 'POST') {
          return await handleDiscoverModels(provider)
        }

        if (path === '/api/aiprovider/test' && request.method === 'POST') {
          return await handleHealthTest(provider, request, {
            maxPreviewLen: AI_PROVIDER_TEST_PREVIEW_LEN,
          })
        }

        return createJsonErrorResponse('not found', 404)
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          return createJsonErrorResponse(error.message, 413)
        }
        return createJsonErrorResponse('internal server error', 500)
      }
    },
  }
}

/**
 * Exposes `/api/luckygemini/*` routes backing the LuckyGemini WebUI workbench
 * (status, presets, lorebooks, workspaces, dynamic memories, profiles, and stickers).
 */
export function createLuckyGeminiWebUiHandler(deps: LuckyGeminiWebUiDeps) {
  return {
    async fetch(request: Request): Promise<Response> {
      try {
        const url = new URL(request.url)
        const path = url.pathname

        const response =
          (await handleStatusRoutes(path, request, deps)) ??
          (await handleAssetRoutes(path, request, deps)) ??
          (await handleWorkspaceRoutes(path, url, request, deps)) ??
          (await handleMemoryRoutes(path, url, request, deps)) ??
          (await handleStickerRoutes(path, request, deps)) ??
          (await handleMigrationRoutes(path, url, request, deps))

        return response ?? createJsonErrorResponse('not found', 404)
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          return createJsonErrorResponse(error.message, 413)
        }
        return createJsonErrorResponse('internal server error', 500)
      }
    },
  }
}
