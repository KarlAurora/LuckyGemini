import { buildMemberRelationshipView } from '../../memory/affinity.js'
import {
  assessMemoryNodeForGlobal,
  formatPrivacyCategoryLabels,
} from '../../memory/privacy-guard.js'
import {
  GLOBAL_MEMORY_SCOPE,
  MEMORY_LIMITS,
  VALID_MEMORY_TYPES,
  type MemoryType,
} from '../../memory/types.js'
import { isSafeObjectKey } from '../../utils/fs.js'
import { roundTo } from '../../utils/math.js'
import {
  DEFAULT_MANUAL_MEMORY_IMPORTANCE,
  createFoundOr404Response,
  createJsonErrorResponse,
  createJsonOkResponse,
  parseFiniteNumber,
  parseStringList,
  readJsonBody,
  type JsonRecord,
  type LuckyGeminiWebUiDeps,
} from './common.js'

const MIN_IMPORTANCE = 1
const MAX_IMPORTANCE = 10

type PostMemoryRouteHandler = (
  body: JsonRecord,
  deps: LuckyGeminiWebUiDeps,
) => Promise<Response>

function extractRequiredGroupAndMemoryId(
  body: JsonRecord,
): { groupId: string; memoryId: string } | Response {
  const groupId = String(body.groupId ?? '').trim()
  const memoryId = String(body.memoryId ?? '').trim()
  if (!groupId || !memoryId) {
    return createJsonErrorResponse('groupId 和 memoryId 为必填项', 400)
  }
  return { groupId, memoryId }
}

function extractRequiredGroupAndUserId(
  body: JsonRecord,
): { groupId: string; userId: string } | Response {
  const groupId = String(body.groupId ?? '').trim()
  const userId = String(body.userId ?? '').trim()
  if (!groupId || !userId || !isSafeObjectKey(userId)) {
    return createJsonErrorResponse('groupId 和有效的 userId 为必填项', 400)
  }
  return { groupId, userId }
}

async function handleGetMemories(url: URL, deps: LuckyGeminiWebUiDeps): Promise<Response> {
  const groupId = url.searchParams.get('groupId')?.trim()
  if (!groupId) {
    return createJsonErrorResponse('groupId query parameter is required', 400)
  }
  const nowMs = Date.now()
  const isGlobalScope = groupId === GLOBAL_MEMORY_SCOPE
  const memCfg = deps.memory.getConfig(groupId)
  const [stats, items, profiles, state, globalAudit] = await Promise.all([
    deps.memory.getStats(groupId, nowMs),
    deps.memory.listMemories(groupId, nowMs),
    deps.memory.listMemberProfiles(groupId),
    deps.memory.getState(groupId),
    isGlobalScope ? deps.memory.auditGlobalMemories() : Promise.resolve(undefined),
  ])
  const enrichedProfiles = profiles.map((profile) => {
    const rel = buildMemberRelationshipView(profile, nowMs)
    return {
      ...profile,
      affinity: rel.rawAffinity,
      effectiveAffinity: rel.effectiveAffinity,
      effectiveFamiliarity: rel.effectiveFamiliarity,
      affinityTierId: rel.tier.id,
      affinityTierLabel: rel.tier.label,
      affinityShortLabel: rel.tier.shortLabel,
      familiarityLabel: rel.familiarityLabel,
      relationshipStage: rel.relationshipStage,
      attitudeGuidance: rel.attitudeGuidance,
    }
  })
  return createJsonOkResponse({
    groupId,
    groupName: state.groupName,
    stats,
    groupCulture: state.groupCulture,
    profiles: enrichedProfiles,
    archivedMemories: [...state.archivedMemories].reverse(),
    ...(globalAudit
      ? {
          globalAudit: {
            privacyRiskCount: globalAudit.privacyRiskMemories.length,
            scopeRiskCount: globalAudit.scopeRiskMemories.length,
            profileIssueCount: globalAudit.profileIssues.length,
          },
        }
      : {}),
    memories: items.map((item) => {
      const privacyAssessment = assessMemoryNodeForGlobal(item.memory, {
        allowDirectSource: Boolean(memCfg.allowDirectAutoPromotion),
        isManual: isGlobalScope && item.memory.promotionReason === 'manual',
      })
      return {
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
        scope: item.memory.scope ?? (isGlobalScope ? 'global' : 'group'),
        sourceGroupId: item.memory.sourceGroupId,
        promotionReason: item.memory.promotionReason,
        promotedToGlobalId: item.memory.promotedToGlobalId,
        privacyRisk:
          privacyAssessment.severity === 'allow'
            ? null
            : {
                severity: privacyAssessment.severity,
                categories: privacyAssessment.categories,
                labels: formatPrivacyCategoryLabels(privacyAssessment.categories),
                reasons: privacyAssessment.reasons,
              },
        createdAt: item.memory.createdAt,
        lastRecalledAt: item.memory.lastRecalledAt,
      }
    }),
  })
}

async function handleAddMemory(body: JsonRecord, deps: LuckyGeminiWebUiDeps): Promise<Response> {
  const groupId = String(body.groupId ?? '').trim()
  const summary = String(body.summary ?? '').trim()
  if (!groupId || !summary) {
    return createJsonErrorResponse('groupId 和 summary 为必填项', 400)
  }
  if (summary.length > MEMORY_LIMITS.maxSummaryChars) {
    return createJsonErrorResponse(`summary 长度不能超过 ${MEMORY_LIMITS.maxSummaryChars} 字符`, 400)
  }
  const gist = typeof body.gist === 'string' ? body.gist.trim() : undefined
  if (gist && gist.length > MEMORY_LIMITS.maxGistChars) {
    return createJsonErrorResponse(`gist 长度不能超过 ${MEMORY_LIMITS.maxGistChars} 字符`, 400)
  }
  const rawType = typeof body.type === 'string' && body.type.trim() ? body.type.trim() : 'fact'
  if (!VALID_MEMORY_TYPES.has(rawType as MemoryType)) {
    return createJsonErrorResponse(`不支持的记忆类型: ${rawType}`, 400)
  }
  const parsedImportance = parseFiniteNumber(body.importance)
  if (
    parsedImportance !== undefined &&
    (parsedImportance < MIN_IMPORTANCE || parsedImportance > MAX_IMPORTANCE)
  ) {
    return createJsonErrorResponse(`importance 必须在 ${MIN_IMPORTANCE} 到 ${MAX_IMPORTANCE} 之间`, 400)
  }
  if (groupId === GLOBAL_MEMORY_SCOPE && !body.force) {
    const memCfg = deps.memory.getConfig(groupId)
    if (memCfg.globalPrivacyGuardEnabled !== false) {
      const safety = assessMemoryNodeForGlobal(
        {
          summary,
          gist: gist ?? '',
          entities: parseStringList(body.entities) ?? [],
          type: rawType as MemoryType,
          groupId,
        },
        { allowDirectSource: true, isManual: true },
      )
      if (!safety.allowedForManualWithoutForce) {
        const labels = formatPrivacyCategoryLabels(safety.categories).join('、')
        return createJsonErrorResponse(
          `已拦截写入全局记忆（隐私保护：${labels}）。请脱敏后再写入，或携带 force=true 强制写入。`,
          422,
        )
      }
    }
  }
  const node = await deps.memory.addManualMemory({
    groupId,
    summary,
    gist,
    type: rawType as MemoryType,
    importance: parsedImportance ?? DEFAULT_MANUAL_MEMORY_IMPORTANCE,
    isPinned: Boolean(body.isPinned),
    entities: parseStringList(body.entities) ?? [],
    participants: parseStringList(body.participants) ?? [],
    participantNames: parseStringList(body.participantNames) ?? [],
  })
  await deps.memory.flushGroup(groupId)
  return createJsonOkResponse({ memory: node })
}

async function handleUpdateMemory(body: JsonRecord, deps: LuckyGeminiWebUiDeps): Promise<Response> {
  const ids = extractRequiredGroupAndMemoryId(body)
  if (ids instanceof Response) return ids
  if (body.summary !== undefined && !String(body.summary).trim()) {
    return createJsonErrorResponse('记忆内容不能为空', 400)
  }

  const importance = parseFiniteNumber(body.importance)
  const stabilityHours = parseFiniteNumber(body.stabilityHours)
  const updated = await deps.memory.updateMemory(ids.groupId, ids.memoryId, {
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
    return createJsonErrorResponse('未找到指定记忆', 404)
  }
  await deps.memory.flushGroup(ids.groupId)
  return createJsonOkResponse({ memory: updated })
}

const POST_MEMORY_ROUTES: Record<string, PostMemoryRouteHandler> = {
  '/api/luckygemini/memories/promote': async (body, deps) => {
    const ids = extractRequiredGroupAndMemoryId(body)
    if (ids instanceof Response) return ids
    const result = await deps.memory.promoteMemoryToGlobalChecked(
      ids.groupId,
      ids.memoryId,
      'manual',
      Date.now(),
      { force: Boolean(body.force) },
    )
    if (!result.ok) {
      if (result.reason === 'blocked_privacy' && result.assessment) {
        const labels = formatPrivacyCategoryLabels(result.assessment.categories).join('、')
        return Response.json(
          {
            success: false,
            error: `已拦截晋升全局记忆（隐私保护：${labels}）。请脱敏后重试，或勾选强制晋升。`,
            blockedByPrivacy: true,
            assessment: {
              ...result.assessment,
              labels: formatPrivacyCategoryLabels(result.assessment.categories),
            },
          },
          { status: 422 },
        )
      }
      return createJsonErrorResponse('未找到指定群记忆或不可晋升', 404)
    }
    await deps.memory.flushAll()
    return createJsonOkResponse({ memory: result.node })
  },
  '/api/luckygemini/memories/global/audit': async (_body, deps) => {
    const report = await deps.memory.auditGlobalMemories()
    return createJsonOkResponse({ report })
  },
  '/api/luckygemini/memories/global/prune': async (body, deps) => {
    const outcome = await deps.memory.pruneUnsafeGlobalMemories({
      includeScopeRisks: Boolean(body.includeScopeRisks),
      includePinned: Boolean(body.includePinned),
      sanitizeProfiles: body.sanitizeProfiles !== false,
    })
    await deps.memory.flushAll()
    return createJsonOkResponse({
      archivedMemories: outcome.archivedMemories,
      sanitizedProfiles: outcome.sanitizedProfiles,
    })
  },
  '/api/luckygemini/memories/add': handleAddMemory,
  '/api/luckygemini/memories/update': handleUpdateMemory,
  '/api/luckygemini/memories/delete': async (body, deps) => {
    const ids = extractRequiredGroupAndMemoryId(body)
    if (ids instanceof Response) return ids
    const isDeleted = await deps.memory.deleteMemory(ids.groupId, ids.memoryId)
    if (isDeleted) await deps.memory.flushGroup(ids.groupId)
    return createFoundOr404Response(isDeleted, '未找到指定记忆')
  },
  '/api/luckygemini/memories/pin': async (body, deps) => {
    const ids = extractRequiredGroupAndMemoryId(body)
    if (ids instanceof Response) return ids
    const isUpdated = await deps.memory.pinMemory(ids.groupId, ids.memoryId, Boolean(body.isPinned))
    if (isUpdated) await deps.memory.flushGroup(ids.groupId)
    return createFoundOr404Response(isUpdated, '未找到指定记忆')
  },
  '/api/luckygemini/memories/forget': async (body, deps) => {
    const ids = extractRequiredGroupAndMemoryId(body)
    if (ids instanceof Response) return ids
    const isForgotten = await deps.memory.forgetMemory(ids.groupId, ids.memoryId)
    if (isForgotten) await deps.memory.flushGroup(ids.groupId)
    return createFoundOr404Response(isForgotten, '未找到指定记忆')
  },
  '/api/luckygemini/memories/archive/restore': async (body, deps) => {
    const ids = extractRequiredGroupAndMemoryId(body)
    if (ids instanceof Response) return ids
    const restored = await deps.memory.restoreArchivedMemory(ids.groupId, ids.memoryId)
    if (!restored) {
      return createJsonErrorResponse('未找到指定归档记忆', 404)
    }
    await deps.memory.flushGroup(ids.groupId)
    return createJsonOkResponse({ memory: restored })
  },
  '/api/luckygemini/memories/archive/delete': async (body, deps) => {
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return createJsonErrorResponse('groupId 必填', 400)
    if (body.clearAll === true) {
      const deleted = await deps.memory.clearArchivedMemories(groupId)
      await deps.memory.flushGroup(groupId)
      return createJsonOkResponse({ ok: true, deleted })
    }
    const memoryId = String(body.memoryId ?? '').trim()
    if (!memoryId) return createJsonErrorResponse('memoryId 必填', 400)
    const isDeleted = await deps.memory.deleteArchivedMemory(groupId, memoryId)
    if (isDeleted) await deps.memory.flushGroup(groupId)
    return createFoundOr404Response(isDeleted, '未找到指定归档记忆')
  },
  '/api/luckygemini/memories/working/clear': async (body, deps) => {
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return createJsonErrorResponse('groupId 必填', 400)
    await deps.memory.clearWorkingBuffer(groupId)
    await deps.memory.flushGroup(groupId)
    return createJsonOkResponse({ ok: true })
  },
  '/api/luckygemini/profiles/save': async (body, deps) => {
    const ids = extractRequiredGroupAndUserId(body)
    if (ids instanceof Response) return ids
    const familiarity = parseFiniteNumber(body.familiarity)
    const affinity = parseFiniteNumber(body.affinity)
    const warmth = parseFiniteNumber(body.warmth)
    const interactionCount = parseFiniteNumber(body.interactionCount)

    const profile = await deps.memory.upsertMemberProfile(ids.groupId, ids.userId, {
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
      ...(affinity !== undefined ? { affinity } : warmth !== undefined ? { warmth } : {}),
      ...(body.relationshipNote !== undefined ? { relationshipNote: String(body.relationshipNote) } : {}),
      ...(interactionCount !== undefined ? { interactionCount } : {}),
    })
    await deps.memory.flushGroup(ids.groupId)
    return createJsonOkResponse({ profile })
  },
  '/api/luckygemini/profiles/delete': async (body, deps) => {
    const ids = extractRequiredGroupAndUserId(body)
    if (ids instanceof Response) return ids
    const isDeleted = await deps.memory.deleteMemberProfile(ids.groupId, ids.userId)
    if (isDeleted) await deps.memory.flushGroup(ids.groupId)
    return createFoundOr404Response(isDeleted, '未找到指定角色画像')
  },
  '/api/luckygemini/culture/update': async (body, deps) => {
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return createJsonErrorResponse('groupId 必填', 400)
    const items = parseStringList(body.items, 'newline') ?? []
    const groupCulture = await deps.memory.setGroupCulture(groupId, items)
    await deps.memory.flushGroup(groupId)
    return createJsonOkResponse({ groupCulture })
  },
  '/api/luckygemini/memories/consolidate': async (body, deps) => {
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return createJsonErrorResponse('groupId 必填', 400)
    const report = await deps.memory.consolidate(groupId)
    await deps.memory.flushAll()
    return createJsonOkResponse(report)
  },
  '/api/luckygemini/memories/sweep': async (body, deps) => {
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId) return createJsonErrorResponse('groupId 必填', 400)
    const report = await deps.memory.runForgettingSweep(groupId)
    await deps.memory.flushGroup(groupId)
    return createJsonOkResponse(report)
  },
}

/** Handles active memory, archive, working buffer, member profile, and group culture CRUD routes. */
export async function handleMemoryRoutes(
  path: string,
  url: URL,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (path === '/api/luckygemini/memories' && request.method === 'GET') {
    return handleGetMemories(url, deps)
  }
  if (request.method === 'POST') {
    const handler = POST_MEMORY_ROUTES[path]
    if (handler) {
      const body = await readJsonBody<JsonRecord>(request)
      return handler(body, deps)
    }
  }
  return undefined
}
