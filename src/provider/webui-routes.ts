import type { LorebookEngine } from '../lorebook/engine.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import type { AgyAiProviderService } from './service.js'

/**
 * Exposes `/api/aiprovider/*` routes so LuckyLilliaBot's WebUI `.role('ai-model')`
 * dropdowns discover LuckyGemini's native `agy-cli` models seamlessly, plus
 * `/api/luckygemini/*` inspection endpoints for lorebooks and memories.
 */
export function createAiProviderWebUiHandler(provider: AgyAiProviderService) {
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const path = url.pathname

      if (path === '/api/aiprovider/ais' && request.method === 'GET') {
        const ais = provider.list().map((ai) => ({ ...ai, ...provider.stats.get(ai.name) }))
        return Response.json({
          success: true,
          data: { default: provider.defaultName(), ais },
        })
      }

      if (path === '/api/aiprovider/models' && request.method === 'POST') {
        try {
          const models = await provider.discoverModels(true)
          return Response.json({ success: true, data: { models } })
        } catch (error) {
          return Response.json(
            { success: false, message: error instanceof Error ? error.message : String(error) },
            { status: 502 },
          )
        }
      }

      if (path === '/api/aiprovider/test' && request.method === 'POST') {
        const started = Date.now()
        const payload = (await request.json().catch(() => ({}))) as { model?: string }
        try {
          const result = await provider.chat('只回复两个字母：OK', {
            model: typeof payload.model === 'string' ? payload.model : undefined,
          })
          return Response.json({
            success: true,
            data: {
              ok: true,
              latency: Date.now() - started,
              model: result.model,
              text: result.text.slice(0, 200),
            },
          })
        } catch (error) {
          return Response.json({
            success: true,
            data: {
              ok: false,
              latency: Date.now() - started,
              error: error instanceof Error ? error.message : String(error),
            },
          })
        }
      }

      return Response.json({ success: false, message: 'not found' }, { status: 404 })
    },
  }
}

export function createLuckyGeminiWebUiHandler(deps: {
  provider: AgyAiProviderService
  lorebook: LorebookEngine
  memory: GroupMemoryManager
}) {
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const path = url.pathname

      if (path === '/api/luckygemini/status' && request.method === 'GET') {
        return Response.json({
          success: true,
          data: {
            service: deps.provider.list()[0],
            stats: deps.provider.stats.get(deps.provider.defaultName()) ?? { calls: 0, failures: 0 },
            lorebooks: deps.lorebook.listBooks(),
          },
        })
      }

      if (path === '/api/luckygemini/memories' && request.method === 'GET') {
        const groupId = url.searchParams.get('groupId')?.trim()
        if (!groupId) {
          return Response.json({ success: false, message: 'groupId query parameter is required' }, { status: 400 })
        }
        const [stats, items] = await Promise.all([
          deps.memory.getStats(groupId),
          deps.memory.listMemories(groupId),
        ])
        return Response.json({
          success: true,
          data: {
            stats,
            memories: items.slice(0, 50).map((i) => ({
              id: i.memory.id,
              type: i.memory.type,
              summary: i.memory.summary,
              gist: i.memory.gist,
              clarity: i.clarity,
              retrievability: Math.round(i.retrievability * 1000) / 1000,
              stabilityHours: Math.round(i.memory.stabilityHours * 10) / 10,
              importance: i.memory.importance,
              recallCount: i.memory.recallCount,
              pinned: i.memory.pinned,
            })),
          },
        })
      }

      return Response.json({ success: false, message: 'not found' }, { status: 404 })
    },
  }
}
