import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChatRuntimeState } from '../bot/chat-handler.js'
import type { StickerManager } from '../bot/stickers.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import { parseLorebookJson } from '../lorebook/loader.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { BUILTIN_PERSONA_PRESETS, BUILTIN_STYLE_PRESETS, normalizePersonaPreset } from '../persona/presets.js'
import type { AgyAiProviderService } from './service.js'

/**
 * Exposes `/api/aiprovider/*` routes so LuckyLilliaBot's WebUI `.role('ai-model')`
 * dropdowns discover LuckyGemini's native `agy-cli` models seamlessly.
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

function sanitizeFileStem(name: string, fallback: string): string {
  const stem = name.replace(/[^\w\u4e00-\u9fff-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
  return stem || fallback
}

export function createLuckyGeminiWebUiHandler(deps: {
  provider: AgyAiProviderService
  lorebook: LorebookEngine
  memory: GroupMemoryManager
  stickers: StickerManager
  runtime: ChatRuntimeState
  getDataDir: () => Promise<string>
  reloadAssets: () => Promise<{ presets: number; lorebooks: number }>
}) {
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const path = url.pathname

      // ── 1. Overview & Live Status ─────────────────────────────────────────
      if (path === '/api/luckygemini/status' && request.method === 'GET') {
        const [groups, stickerList] = await Promise.all([
          deps.memory.listGroupIds(),
          deps.stickers.list(),
        ])
        return Response.json({
          success: true,
          data: {
            service: deps.provider.list()[0],
            stats: deps.provider.stats.get(deps.provider.defaultName()) ?? { calls: 0, failures: 0 },
            lorebooks: deps.lorebook.listBooks(),
            groups,
            stickersCount: stickerList.length,
            capabilities: {
              webSearch: deps.runtime.config.agy.enableWebSearch,
              multimodal: deps.runtime.config.agy.enableMultimodal,
              forwardMessages: deps.runtime.config.chat.readForwardMessages,
              poke: deps.runtime.config.chat.respondToPoke,
              reaction: deps.runtime.config.chat.respondToReaction,
              modelReactions: deps.runtime.config.chat.allowModelReactions,
              modelStickers: deps.runtime.config.chat.allowModelStickers,
            },
          },
        })
      }

      if (path === '/api/luckygemini/test' && request.method === 'POST') {
        const started = Date.now()
        const payload = (await request.json().catch(() => ({}))) as { model?: string }
        try {
          const result = await deps.provider.chat('只回复两个字母：OK', {
            model: typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : undefined,
          })
          return Response.json({
            success: true,
            data: { ok: true, latency: Date.now() - started, model: result.model, text: result.text.trim().slice(0, 120) },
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

      if (path === '/api/luckygemini/models' && request.method === 'POST') {
        try {
          const models = await deps.provider.discoverModels(true)
          return Response.json({ success: true, data: { models } })
        } catch (error) {
          return Response.json(
            { success: false, message: error instanceof Error ? error.message : String(error) },
            { status: 502 },
          )
        }
      }

      // ── 2. Persona & Style Presets ────────────────────────────────────────
      if (path === '/api/luckygemini/presets' && request.method === 'GET') {
        const personas = [
          ...Object.values(BUILTIN_PERSONA_PRESETS).map((p) => ({ id: p.id, label: p.label, source: 'builtin' })),
          ...[...deps.runtime.filePresets.values()].map((p) => ({ id: p.id, label: p.label, source: 'file' })),
        ]
        const styles = Object.entries(BUILTIN_STYLE_PRESETS).map(([id, s]) => ({
          id,
          name: s.name,
          tone: s.tone,
          verbosity: s.verbosity,
        }))
        return Response.json({ success: true, data: { personas, styles } })
      }

      if (path === '/api/luckygemini/presets/import' && request.method === 'POST') {
        const payload = (await request.json().catch(() => undefined)) as { filename?: string; content?: unknown } | undefined
        if (!payload || payload.content === undefined) {
          return Response.json({ success: false, message: '请提供有效的 JSON 内容' }, { status: 400 })
        }
        try {
          const parsed = typeof payload.content === 'string' ? JSON.parse(payload.content) : payload.content
          const stem = sanitizeFileStem(
            String(payload.filename ?? (parsed as any)?.id ?? (parsed as any)?.data?.name ?? 'preset'),
            `preset_${Date.now()}`,
          )
          const normalized = normalizePersonaPreset(parsed, stem)
          if (!normalized) {
            return Response.json({ success: false, message: '无法识别的人设 JSON 格式（支持 LuckyGemini 预设与 SillyTavern Card V2）' }, { status: 400 })
          }
          const dataDir = await deps.getDataDir()
          const targetDir = deps.runtime.config.persona.presetsDir.trim() || join(dataDir, 'personas')
          await mkdir(targetDir, { recursive: true })
          await writeFile(join(targetDir, `${stem}.json`), JSON.stringify(parsed, null, 2), 'utf8')
          await deps.reloadAssets()
          return Response.json({ success: true, data: { id: normalized.id, label: normalized.label } })
        } catch (error) {
          return Response.json(
            { success: false, message: `导入失败：${error instanceof Error ? error.message : String(error)}` },
            { status: 400 },
          )
        }
      }

      // ── 3. SillyTavern Lorebooks ──────────────────────────────────────────
      if (path === '/api/luckygemini/lorebooks' && request.method === 'GET') {
        return Response.json({ success: true, data: { books: deps.lorebook.listBooks() } })
      }

      if (path === '/api/luckygemini/lorebooks/reload' && request.method === 'POST') {
        const counts = await deps.reloadAssets()
        return Response.json({ success: true, data: { ...counts, books: deps.lorebook.listBooks() } })
      }

      if (path === '/api/luckygemini/lorebooks/import' && request.method === 'POST') {
        const payload = (await request.json().catch(() => undefined)) as { filename?: string; content?: unknown } | undefined
        if (!payload || payload.content === undefined) {
          return Response.json({ success: false, message: '请提供世界书 JSON 内容' }, { status: 400 })
        }
        try {
          const parsed = typeof payload.content === 'string' ? JSON.parse(payload.content) : payload.content
          const stem = sanitizeFileStem(
            String(payload.filename ?? (parsed as any)?.name ?? 'lorebook'),
            `lore_${Date.now()}`,
          )
          const validated = parseLorebookJson(parsed, stem)
          const dataDir = await deps.getDataDir()
          const targetDir = deps.runtime.config.lorebook.lorebooksDir.trim() || join(dataDir, 'lorebooks')
          await mkdir(targetDir, { recursive: true })
          await writeFile(join(targetDir, `${stem}.json`), JSON.stringify(parsed, null, 2), 'utf8')
          await deps.reloadAssets()
          return Response.json({
            success: true,
            data: { id: validated.id, name: validated.name, entries: validated.entries.length, books: deps.lorebook.listBooks() },
          })
        } catch (error) {
          return Response.json(
            { success: false, message: `世界书格式解析失败：${error instanceof Error ? error.message : String(error)}` },
            { status: 400 },
          )
        }
      }

      if (path === '/api/luckygemini/lorebooks/test' && request.method === 'POST') {
        const payload = (await request.json().catch(() => ({}))) as { text?: string; scopeId?: string }
        const text = typeof payload.text === 'string' ? payload.text : ''
        const scan = deps.lorebook.scan({
          messages: text.split(/\r?\n/).filter(Boolean),
          scopeId: typeof payload.scopeId === 'string' && payload.scopeId.trim() ? payload.scopeId.trim() : undefined,
          dryRun: true,
        })
        return Response.json({
          success: true,
          data: {
            totalTokens: scan.totalTokens,
            budgetTruncated: scan.budgetTruncated,
            activated: scan.activated.map((m) => ({
              bookId: m.entry.bookId,
              uid: m.entry.uid,
              comment: m.entry.comment,
              matchedBy: m.matchedBy,
              matchedKeys: m.matchedKeys,
              recursionDepth: m.recursionDepth,
              position: m.entry.position,
              order: m.entry.order,
              estimatedTokens: m.estimatedTokens,
              content: m.entry.content.slice(0, 260),
            })),
          },
        })
      }

      // ── 4. Dynamic Memory Workbench ───────────────────────────────────────
      if (path === '/api/luckygemini/groups' && request.method === 'GET') {
        const groups = await deps.memory.listGroupIds()
        return Response.json({ success: true, data: { groups } })
      }

      if (path === '/api/luckygemini/memories' && request.method === 'GET') {
        const groupId = url.searchParams.get('groupId')?.trim()
        if (!groupId) {
          return Response.json({ success: false, message: 'groupId query parameter is required' }, { status: 400 })
        }
        const [stats, items, profiles, state] = await Promise.all([
          deps.memory.getStats(groupId),
          deps.memory.listMemories(groupId),
          deps.memory.listMemberProfiles(groupId),
          deps.memory.getState(groupId),
        ])
        return Response.json({
          success: true,
          data: {
            groupId,
            groupName: state.groupName,
            stats,
            groupCulture: state.groupCulture,
            profiles,
            memories: items.slice(0, 100).map((i) => ({
              id: i.memory.id,
              type: i.memory.type,
              summary: i.memory.summary,
              gist: i.memory.gist,
              entities: i.memory.entities,
              participantNames: i.memory.participantNames,
              clarity: i.clarity,
              retrievability: Math.round(i.retrievability * 1000) / 1000,
              stabilityHours: Math.round(i.memory.stabilityHours * 10) / 10,
              importance: i.memory.importance,
              recallCount: i.memory.recallCount,
              pinned: i.memory.pinned,
              createdAt: i.memory.createdAt,
            })),
          },
        })
      }

      if (path === '/api/luckygemini/memories/add' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any
        if (!body.groupId || !body.summary?.trim()) {
          return Response.json({ success: false, message: 'groupId 和 summary 为必填项' }, { status: 400 })
        }
        const node = await deps.memory.addManualMemory({
          groupId: String(body.groupId).trim(),
          summary: String(body.summary).trim(),
          type: body.type || 'fact',
          importance: Number(body.importance) || 8,
          pinned: Boolean(body.pinned),
          entities: Array.isArray(body.entities) ? body.entities.map(String) : [],
        })
        await deps.memory.flushAll()
        return Response.json({ success: true, data: { memory: node } })
      }

      if (path === '/api/luckygemini/memories/pin' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any
        const ok = await deps.memory.pinMemory(String(body.groupId ?? ''), String(body.memoryId ?? ''), Boolean(body.pinned))
        if (ok) await deps.memory.flushAll()
        return Response.json({ success: ok, data: { ok }, ...(ok ? {} : { message: '未找到指定记忆' }) }, { status: ok ? 200 : 404 })
      }

      if (path === '/api/luckygemini/memories/forget' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any
        const ok = await deps.memory.forgetMemory(String(body.groupId ?? ''), String(body.memoryId ?? ''))
        if (ok) await deps.memory.flushAll()
        return Response.json({ success: ok, data: { ok }, ...(ok ? {} : { message: '未找到指定记忆' }) }, { status: ok ? 200 : 404 })
      }

      if (path === '/api/luckygemini/memories/consolidate' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any
        if (!body.groupId) return Response.json({ success: false, message: 'groupId 必填' }, { status: 400 })
        const res = await deps.memory.consolidate(String(body.groupId).trim())
        await deps.memory.flushAll()
        return Response.json({ success: true, data: res })
      }

      if (path === '/api/luckygemini/memories/sweep' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any
        if (!body.groupId) return Response.json({ success: false, message: 'groupId 必填' }, { status: 400 })
        const rep = await deps.memory.runForgettingSweep(String(body.groupId).trim())
        await deps.memory.flushAll()
        return Response.json({ success: true, data: rep })
      }

      // ── 5. Sticker Library Management ─────────────────────────────────────
      if (path === '/api/luckygemini/stickers' && request.method === 'GET') {
        const list = await deps.stickers.list()
        return Response.json({ success: true, data: { stickers: list } })
      }

      if (path.startsWith('/api/luckygemini/stickers/file/') && request.method === 'GET') {
        const id = decodeURIComponent(path.slice('/api/luckygemini/stickers/file/'.length))
        const file = await deps.stickers.readStickerFile(id)
        if (!file) return new Response('Not found', { status: 404 })
        return new Response(new Uint8Array(file.bytes), {
          status: 200,
          headers: {
            'content-type': file.mime,
            'cache-control': 'public, max-age=3600',
          },
        })
      }

      if (path === '/api/luckygemini/stickers/upload' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any
        const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : ''
        const match = dataUrl.match(/^data:([^;,]+)?;base64,(.+)$/i)
        if (!match) {
          return Response.json({ success: false, message: '请上传有效的图片文件（base64 dataUrl）' }, { status: 400 })
        }
        const bytes = new Uint8Array(Buffer.from(match[2], 'base64'))
        if (bytes.byteLength > 8 * 1024 * 1024) {
          return Response.json({ success: false, message: '单张表情包不能超过 8MB' }, { status: 400 })
        }
        const tags =
          typeof body.tags === 'string'
            ? body.tags.split(/[,，\s]+/).filter(Boolean)
            : Array.isArray(body.tags)
              ? body.tags.map(String)
              : []
        const res = await deps.stickers.addFromBytes({
          bytes,
          mime: match[1] || undefined,
          name: typeof body.name === 'string' ? body.name : undefined,
          tags,
          emotion: typeof body.emotion === 'string' ? body.emotion : '通用',
          description: typeof body.description === 'string' ? body.description : '',
          source: 'manual',
        })
        return Response.json({ success: true, data: res })
      }

      if (path === '/api/luckygemini/stickers/update' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any
        const updated = await deps.stickers.updateMetadata(String(body.id ?? ''), {
          name: body.name,
          emotion: body.emotion,
          description: body.description,
          tags:
            typeof body.tags === 'string'
              ? body.tags.split(/[,，\s]+/).filter(Boolean)
              : Array.isArray(body.tags)
                ? body.tags.map(String)
                : undefined,
        })
        if (!updated) return Response.json({ success: false, message: '未找到表情包' }, { status: 404 })
        return Response.json({ success: true, data: { entry: updated } })
      }

      if (path.startsWith('/api/luckygemini/stickers/') && request.method === 'DELETE') {
        const id = decodeURIComponent(path.slice('/api/luckygemini/stickers/'.length))
        const ok = await deps.stickers.remove(id)
        return Response.json({ success: ok, data: { ok } }, { status: ok ? 200 : 404 })
      }

      return Response.json({ success: false, message: 'not found' }, { status: 404 })
    },
  }
}
