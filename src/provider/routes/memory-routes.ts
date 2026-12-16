import {
  GLOBAL_MEMORY_SCOPE,
  VALID_MEMORY_TYPES,
  type MemoryType,
} from '../../memory/types.js'
import { isSafeObjectKey } from '../../utils/fs.js'
import { roundTo } from '../../utils/math.js'
import {
  DEFAULT_MANUAL_MEMORY_IMPORTANCE,
  jsonErr,
  jsonFoundOr404,
  jsonOk,
  parseFiniteNumber,
  parseStringList,
  readJsonBody,
  type JsonRecord,
  type LuckyGeminiWebUiDeps,
} from './common.js'

/** Handles active memory, archive, working buffer, member profile, and group culture CRUD routes. */
export async function handleMemoryRoutes(
  path: string,
  url: URL,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (path === '/api/luckygemini/memories' && request.method === 'GET') {
    const groupId = url.searchParams.get('groupId')?.trim()
    if (!groupId) {
      return jsonErr('groupId query parameter is required', 400)
    }
    const [stats, items, profiles, state] = await Promise.all([
      deps.memory.getStats(groupId),
      deps.memory.listMemories(groupId),
      deps.memory.listMemberProfiles(groupId),
      deps.memory.getState(groupId),
    ])
    return jsonOk({
      groupId,
      groupName: state.groupName,
      stats,
      groupCulture: state.groupCulture,
      profiles,
      archivedMemories: [...state.archivedMemories].reverse(),
      memories: items.map((item) => ({
        id: item.memory.id,
        type: item.memory.type,
        summary: item.memory.summary,
        gist: item.memory.gist,
        entities: item.memory.entities,
        participants: item.memory.participants,
        participantNames: item.memory.participantNames,
        clarity: item.clarity,
        retrievability: roundTo(item.retrievability, 3),
        stabilityHours: roundTo(item.memory.stabilityHours, 1),
        importance: item.memory.importance,
        recallCount: item.memory.recallCount,
        isPinned: item.memory.isPinned,
        scope: item.memory.scope ?? (groupId === GLOBAL_MEMORY_SCOPE ? 'global' : 'group'),
        sourceGroupId: item.memory.sourceGroupId,
        promotionReason: item.memory.promotionReason,
        promotedToGlobalId: item.memory.promotedToGlobalId,
        createdAt: item.memory.createdAt,
        lastRecalledAt: item.memory.lastRecalledAt,
      })),
    })
  }

  if (path === '/api/luckygemini/memories/promote' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const memoryId = String(body.memoryId ?? '').trim()
    if (!groupId || !memoryId) {
      return jsonErr('groupId 和 memoryId 为必填项', 400)
    }
    const promoted = await deps.memory.promoteMemoryToGlobal(groupId, memoryId, 'manual')
    if (!promoted) {
      return jsonErr('未找到指定群记忆或不可晋升', 404)
    }
    await deps.memory.flushAll()
    return jsonOk({ memory: promoted })
  }

  if (path === '/api/luckygemini/memories/add' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const summary = String(body.summary ?? '').trim()
    if (!groupId || !summary) {
      return jsonErr('groupId 和 summary 为必填项', 400)
    }
    if (summary.length > 600) {
      return jsonErr('summary 长度不能超过 600 字符', 400)
    }
    const gist = typeof body.gist === 'string' ? body.gist.trim() : undefined
    if (gist && gist.length > 240) {
      return jsonErr('gist 长度不能超过 240 字符', 400)
    }
    const rawType = typeof body.type === 'string' && body.type.trim() ? body.type.trim() : 'fact'
    if (!VALID_MEMORY_TYPES.has(rawType as MemoryType)) {
      return jsonErr(`不支持的记忆类型: ${rawType}`, 400)
    }
    const parsedImportance = parseFiniteNumber(body.importance)
    if (parsedImportance !== undefined && (parsedImportance < 1 || parsedImportance > 10)) {
      return jsonErr('importance 必须在 1 到 10 之间', 400)
    }
    const importance = parsedImportance ?? DEFAULT_MANUAL_MEMORY_IMPORTANCE
    const node = await deps.memory.addManualMemory({
      groupId,
      summary,
      gist,
      type: rawType as MemoryType,
      importance,
      isPinned: Boolean(body.isPinned),
      entities: parseStringList(body.entities) ?? [],
      participants: parseStringList(body.participants) ?? [],
      participantNames: parseStringList(body.participantNames) ?? [],
    })
    await deps.memory.flushGroup(groupId)
    return jsonOk({ memory: node })
  }

  if (path === '/api/luckygemini/memories/update' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const memoryId = String(body.memoryId ?? '').trim()
    if (!groupId || !memoryId) {
      return jsonErr('groupId 和 memoryId 为必填项', 400)
    }
    if (body.summary !== undefined && !String(body.summary).trim()) {
      return jsonErr('记忆内容不能为空', 400)
    }

    const importance = parseFiniteNumber(body.importance)
    const stabilityHours = parseFiniteNumber(body.stabilityHours)
    const updated = await deps.memory.updateMemory(groupId, memoryId, {
      ...(typeof body.type === 'string' && body.type ? { type: body.type as MemoryType } : {}),
      ...(body.summary !== undefined ? { summary: String(body.summary) } : {}),
      ...(body.gist !== undefined ? { gist: String(body.gist) } : {}),
      ...(body.entities !== undefined ? { entities: parseStringList(body.entities) ?? [] } : {}),
      ...(body.participants !== undefined
        ? { participants: parseStringList(body.participants) ?? [] }
        : {}),
      ...(body.participantNames !== undefined
        ? { participantNames: parseStringList(body.participantNames) ?? [] }
        : {}),
      ...(importance !== undefined ? { importance } : {}),
      ...(stabilityHours !== undefined ? { stabilityHours } : {}),
      ...(typeof body.isPinned === 'boolean' ? { isPinned: body.isPinned } : {}),
      ...(body.refreshRecall ? { refreshRecall: true } : {}),
    })
    if (!updated) {
      return jsonErr('未找到指定记忆', 404)
    }
    await deps.memory.flushGroup(groupId)
    return jsonOk({ memory: updated })
  }

  if (path === '/api/luckygemini/memories/delete' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const memoryId = String(body.memoryId ?? '').trim()
    if (!groupId || !memoryId) {
      return jsonErr('groupId 和 memoryId 为必填项', 400)
    }
    const ok = await deps.memory.deleteMemory(groupId, memoryId)
    if (ok) await deps.memory.flushGroup(groupId)
    return jsonFoundOr404(ok, '未找到指定记忆')
  }

  if (path === '/api/luckygemini/memories/pin' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const memoryId = String(body.memoryId ?? '').trim()
    if (!groupId || !memoryId) {
      return jsonErr('groupId 和 memoryId 为必填项', 400)
    }
    const ok = await deps.memory.pinMemory(groupId, memoryId, Boolean(body.isPinned))
    if (ok) await deps.memory.flushGroup(groupId)
    return jsonFoundOr404(ok, '未找到指定记忆')
  }

  if (path === '/api/luckygemini/memories/forget' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const memoryId = String(body.memoryId ?? '').trim()
    if (!groupId || !memoryId) {
      return jsonErr('groupId 和 memoryId 为必填项', 400)
    }
    const ok = await deps.memory.forgetMemory(groupId, memoryId)
    if (ok) await deps.memory.flushGroup(groupId)
    return jsonFoundOr404(ok, '未找到指定记忆')
  }

  if (path === '/api/luckygemini/memories/archive/restore' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const memoryId = String(body.memoryId ?? '').trim()
    if (!groupId || !memoryId) {
      return jsonErr('groupId 和 memoryId 为必填项', 400)
    }
    const restored = await deps.memory.restoreArchivedMemory(groupId, memoryId)
    if (!restored) {
      return jsonErr('未找到指定归档记忆', 404)
    }
    await deps.memory.flushGroup(groupId)
    return jsonOk({ memory: restored })
  }

  if (path === '/api/luckygemini/memories/archive/delete' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) {
      return jsonErr('groupId 必填', 400)
    }
    if (body.clearAll === true) {
      const deleted = await deps.memory.clearArchivedMemories(groupId)
      await deps.memory.flushGroup(groupId)
      return jsonOk({ ok: true, deleted })
    }
    const memoryId = String(body.memoryId ?? '').trim()
    if (!memoryId) {
      return jsonErr('memoryId 必填', 400)
    }
    const ok = await deps.memory.deleteArchivedMemory(groupId, memoryId)
    if (ok) await deps.memory.flushGroup(groupId)
    return jsonFoundOr404(ok, '未找到指定归档记忆')
  }

  if (path === '/api/luckygemini/memories/working/clear' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return jsonErr('groupId 必填', 400)
    await deps.memory.clearWorkingBuffer(groupId)
    await deps.memory.flushGroup(groupId)
    return jsonOk({ ok: true })
  }

  if (path === '/api/luckygemini/profiles/save' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const userId = String(body.userId ?? '').trim()
    if (!groupId || !userId || !isSafeObjectKey(userId)) {
      return jsonErr('groupId 和有效的 userId 为必填项', 400)
    }

    const familiarity = parseFiniteNumber(body.familiarity)
    const warmth = parseFiniteNumber(body.warmth)
    const interactionCount = parseFiniteNumber(body.interactionCount)

    const profile = await deps.memory.upsertMemberProfile(groupId, userId, {
      ...(body.displayName !== undefined ? { displayName: String(body.displayName) } : {}),
      ...(body.userNick !== undefined ? { userNick: String(body.userNick) } : {}),
      ...(body.groupNick !== undefined ? { groupNick: String(body.groupNick) } : {}),
      ...(body.aliases !== undefined ? { aliases: parseStringList(body.aliases) ?? [] } : {}),
      ...(body.traits !== undefined ? { traits: parseStringList(body.traits) ?? [] } : {}),
      ...(body.interests !== undefined ? { interests: parseStringList(body.interests) ?? [] } : {}),
      ...(body.notableFacts !== undefined
        ? { notableFacts: parseStringList(body.notableFacts, 'newline') ?? [] }
        : {}),
      ...(familiarity !== undefined ? { familiarity } : {}),
      ...(warmth !== undefined ? { warmth } : {}),
      ...(interactionCount !== undefined ? { interactionCount } : {}),
    })
    await deps.memory.flushGroup(groupId)
    return jsonOk({ profile })
  }

  if (path === '/api/luckygemini/profiles/delete' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    const userId = String(body.userId ?? '').trim()
    if (!groupId || !userId || !isSafeObjectKey(userId)) {
      return jsonErr('groupId 和有效的 userId 为必填项', 400)
    }
    const ok = await deps.memory.deleteMemberProfile(groupId, userId)
    if (ok) await deps.memory.flushGroup(groupId)
    return jsonFoundOr404(ok, '未找到指定角色画像')
  }

  if (path === '/api/luckygemini/culture/update' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return jsonErr('groupId 必填', 400)
    const items = parseStringList(body.items, 'newline') ?? []
    const groupCulture = await deps.memory.setGroupCulture(groupId, items)
    await deps.memory.flushGroup(groupId)
    return jsonOk({ groupCulture })
  }

  if (path === '/api/luckygemini/memories/consolidate' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return jsonErr('groupId 必填', 400)
    const report = await deps.memory.consolidate(groupId)
    await deps.memory.flushAll()
    return jsonOk(report)
  }

  if (path === '/api/luckygemini/memories/sweep' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request)
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return jsonErr('groupId 必填', 400)
    const report = await deps.memory.runForgettingSweep(groupId)
    await deps.memory.flushGroup(groupId)
    return jsonOk(report)
  }

  return undefined
}
