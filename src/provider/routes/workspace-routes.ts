import { GLOBAL_MEMORY_SCOPE } from '../../memory/types.js'
import type { GroupWorkspaceOverride } from '../../workspace/config.js'
import {
  cleanupGroupWorkspace,
  jsonErr,
  jsonOk,
  readJsonBody,
  type LuckyGeminiWebUiDeps,
} from './common.js'

/** Handles group workspace discovery, merge/delete lifecycle, and per-group override routes. */
export async function handleWorkspaceRoutes(
  path: string,
  url: URL,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (path === '/api/luckygemini/groups' && request.method === 'GET') {
    const [groups, globalState] = await Promise.all([
      deps.memory.listGroupIds(),
      deps.memory.getGlobalState(),
    ])
    const groupDetails = [
      {
        groupId: GLOBAL_MEMORY_SCOPE,
        groupName: '🌐 全局工作区（跨群核心记忆）',
        memories: globalState.memories.length,
        profiles: Object.keys(globalState.profiles).length,
        isGlobal: true,
      },
      ...(await Promise.all(
        groups.map(async (groupId) => {
          const state = await deps.memory.getState(groupId)
          return {
            groupId,
            groupName: state.groupName,
            memories: state.memories.length,
            profiles: Object.keys(state.profiles).length,
            isGlobal: false,
          }
        }),
      )),
    ]
    return jsonOk({
      groups: [GLOBAL_MEMORY_SCOPE, ...groups],
      groupDetails,
      scopeAliases: deps.workspaces?.listScopeAliases() ?? [],
    })
  }

  if (path === '/api/luckygemini/groups/merge' && request.method === 'POST') {
    const body = await readJsonBody<{
      sourceGroupId?: unknown
      targetGroupId?: unknown
      createAlias?: unknown
    }>(request)
    const sourceGroupId = String(body.sourceGroupId ?? '').trim()
    const targetGroupId = String(body.targetGroupId ?? '').trim()
    const shouldCreateAlias = body.createAlias !== false
    if (!sourceGroupId || !targetGroupId || sourceGroupId === targetGroupId) {
      return jsonErr('请指定两个不同的来源与目标工作区 ID', 400)
    }
    if (sourceGroupId === GLOBAL_MEMORY_SCOPE || targetGroupId === GLOBAL_MEMORY_SCOPE) {
      return jsonErr('全局工作区不可作为普通群合并对象', 400)
    }

    const merged = await deps.memory.mergeGroupWorkspaces(sourceGroupId, targetGroupId)
    if (!merged.ok) {
      return jsonErr('合并工作区失败', 400)
    }

    await cleanupGroupWorkspace(deps, sourceGroupId)
    const alias = shouldCreateAlias
      ? deps.workspaces?.setScopeAlias(sourceGroupId, targetGroupId)
      : undefined
    await Promise.all([deps.workspaces?.flush(), deps.affect?.flush(), deps.memory.flushAll()])
    return jsonOk({ ...merged, alias: alias ?? null })
  }

  if (path === '/api/luckygemini/groups/delete' && request.method === 'POST') {
    const body = await readJsonBody<{ groupId?: unknown }>(request)
    const groupId = String(body.groupId ?? '').trim()
    if (!groupId || groupId === GLOBAL_MEMORY_SCOPE) {
      return jsonErr('请指定要删除的非全局工作区 ID', 400)
    }

    const ok = await deps.memory.deleteGroupWorkspace(groupId)
    await cleanupGroupWorkspace(deps, groupId)
    await Promise.all([deps.workspaces?.flush(), deps.affect?.flush()])
    return jsonOk({ ok })
  }

  if (path === '/api/luckygemini/workspaces' && request.method === 'GET') {
    const workspaces = deps.workspaces
    if (!workspaces) {
      return jsonOk({ workspaces: [] })
    }
    const observedGroups = await deps.memory.listGroupIds()
    const allScopes = [...new Set([...workspaces.listConfiguredScopeIds(), ...observedGroups])]
      .filter((scope) => scope !== GLOBAL_MEMORY_SCOPE && !scope.startsWith('direct:'))
      .sort()
    const items = allScopes.map((scopeId) => {
      const resolved = workspaces.resolve(scopeId)
      return {
        scopeId,
        hasOverride: resolved.hasOverride,
        overrideKeys: resolved.overrideKeys,
        override: workspaces.getOverride(scopeId),
        effective: {
          presence: resolved.presence,
          affect: resolved.affect,
          chat: resolved.chat,
          memory: resolved.memory,
          personaName: resolved.persona.name,
          styleName: resolved.style.name,
        },
      }
    })
    return jsonOk({ workspaces: items })
  }

  if (path === '/api/luckygemini/workspaces/detail' && request.method === 'GET') {
    if (!deps.workspaces) {
      return jsonErr('工作区配置管理器未初始化', 503)
    }
    const scopeId = url.searchParams.get('scopeId')?.trim()
    if (!scopeId) {
      return jsonErr('scopeId 为必填项', 400)
    }
    return jsonOk({
      scopeId,
      override: deps.workspaces.getOverride(scopeId) ?? null,
      resolved: deps.workspaces.resolve(scopeId),
    })
  }

  if (path === '/api/luckygemini/workspaces/update' && request.method === 'POST') {
    if (!deps.workspaces) {
      return jsonErr('工作区配置管理器未初始化', 503)
    }
    const body = await readJsonBody<{
      scopeId?: unknown
      replace?: unknown
      override?: unknown
    }>(request)
    const scopeId = String(body.scopeId ?? '').trim()
    if (!scopeId) {
      return jsonErr('scopeId 为必填项', 400)
    }

    const isReplace = Boolean(body.replace)
    const rawOverride =
      body.override && typeof body.override === 'object'
        ? (body.override as Omit<GroupWorkspaceOverride, 'scopeId' | 'updatedAt'>)
        : undefined
    if (!isReplace && !rawOverride) {
      return jsonErr('override 对象为必填项', 400)
    }

    const override = isReplace
      ? deps.workspaces.replaceGroupOverride(scopeId, rawOverride)
      : deps.workspaces.setGroupOverride(scopeId, rawOverride!)
    await deps.workspaces.flush()
    return jsonOk({ override: override ?? null, resolved: deps.workspaces.resolve(scopeId) })
  }

  if (path === '/api/luckygemini/workspaces/reset' && request.method === 'POST') {
    if (!deps.workspaces) {
      return jsonErr('工作区配置管理器未初始化', 503)
    }
    const body = await readJsonBody<{ scopeId?: unknown }>(request)
    const scopeId = String(body.scopeId ?? '').trim()
    if (!scopeId) {
      return jsonErr('scopeId 为必填项', 400)
    }
    const ok = deps.workspaces.resetGroupOverride(scopeId)
    await deps.workspaces.flush()
    return jsonOk({ ok, resolved: deps.workspaces.resolve(scopeId) })
  }

  return undefined
}
