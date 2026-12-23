import {
  buildMemberRelationshipView,
  formatRecentAffinityEvents,
} from '../../memory/affinity.js'
import {
  assessGlobalPromotionSafety,
  formatPrivacyCategoryLabels,
} from '../../memory/privacy-guard.js'
import type { MemoryClarity, MemoryNode } from '../../memory/types.js'
import { resolveSessionUserId } from '../session-scope.js'
import {
  getCanonicalUserId,
  parseSubcommandArgs,
  type CommandContext,
} from './types.js'

const MAX_MEMORIES_DISPLAY = 10
const MAX_GLOBAL_PROFILES_DISPLAY = 8
const MANUAL_MEMORY_IMPORTANCE = 9

function formatMemorySummaryLine(
  memoryItem: { memory: MemoryNode; clarity: MemoryClarity; retrievability: number },
  extraTag?: string,
): string {
  const percent = Math.round(memoryItem.retrievability * 100)
  const pinTag = memoryItem.memory.isPinned ? '📌' : ''
  const suffixTag = extraTag ? `|${extraTag}` : ''
  return `- ${pinTag}[${memoryItem.memory.id}|${memoryItem.clarity} ${percent}%${suffixTag}] ${memoryItem.memory.summary}`
}

/** Handles `lg memory global <list|add|pin|forget>` (owner). */
export async function handleGlobalMemoryOp(
  context: CommandContext,
  globalArgText: string,
): Promise<string> {
  const { deps, session, scopeId } = context
  const { memory, runtime } = deps
  const { operation, restText } = parseSubcommandArgs(globalArgText, 'list')

  if (operation === 'list' || operation === 'stats') {
    const [globalItems, globalProfiles] = await Promise.all([
      memory.listGlobalMemories(),
      memory.listGlobalProfiles(),
    ])
    if (globalItems.length === 0 && globalProfiles.length === 0) {
      return '全局记忆工作区当前为空（不同群记忆严格隔离，仅极重要或长期强烈印象会上升至此）。'
    }
    const lines = [
      `[全局跨群记忆工作区] 记忆 ${globalItems.length} 条 | 跨群熟人 ${globalProfiles.length} 位`,
    ]
    for (const memoryItem of globalItems.slice(0, MAX_MEMORIES_DISPLAY)) {
      lines.push(formatMemorySummaryLine(memoryItem, memoryItem.memory.promotionReason))
    }
    if (globalProfiles.length > 0) {
      lines.push(
        `跨群熟人：${globalProfiles
          .slice(0, MAX_GLOBAL_PROFILES_DISPLAY)
          .map((profile) => {
            const rel = buildMemberRelationshipView(profile)
            return `QQ:${profile.userId}${profile.displayName && profile.displayName !== profile.userId ? `(${profile.displayName})` : ''}[好感${rel.effectiveAffinity}·${rel.tier.shortLabel}/熟悉${Math.round(rel.effectiveFamiliarity)}]`
          })
          .join('、')}`,
      )
    }
    return lines.join('\n')
  }

  if (operation === 'audit' || operation === 'check') {
    const report = await memory.auditGlobalMemories()
    const totalIssues =
      report.privacyRiskMemories.length +
      report.scopeRiskMemories.length +
      report.profileIssues.length
    if (totalIssues === 0) {
      return `[全局记忆隐私与隔离体检] 共检查 ${report.totalMemories} 条记忆、${report.totalProfiles} 份画像，未发现隐私风险或单群串台问题。`
    }
    const lines = [
      `[全局记忆隐私与隔离体检] 总计 ${report.totalMemories} 条记忆 / ${report.totalProfiles} 份画像`,
      `- 高危隐私/私聊来源风险：${report.privacyRiskMemories.length} 条`,
      `- 单群语境/短期琐事不当晋升：${report.scopeRiskMemories.length} 条`,
      `- 全局画像需清洗（含群昵称或敏感记录）：${report.profileIssues.length} 份`,
    ]
    for (const item of report.privacyRiskMemories.slice(0, 5)) {
      const labels = formatPrivacyCategoryLabels(item.assessment.categories).join('、')
      lines.push(`  [隐私] ${item.memoryId}${item.isPinned ? '📌' : ''} (${labels})：${item.summary.slice(0, 48)}`)
    }
    for (const item of report.scopeRiskMemories.slice(0, 5)) {
      const labels = formatPrivacyCategoryLabels(item.assessment.categories).join('、')
      lines.push(`  [单群] ${item.memoryId}${item.isPinned ? '📌' : ''} (${labels})：${item.summary.slice(0, 48)}`)
    }
    for (const issue of report.profileIssues.slice(0, 4)) {
      const detailParts: string[] = []
      if (issue.hasGroupNick) detailParts.push('含单群名片')
      if (issue.unsafeFacts.length > 0) detailParts.push(`敏感/单群事实 ${issue.unsafeFacts.length} 条`)
      if (issue.unsafeRelationshipNote) detailParts.push('敏感关系备注')
      lines.push(`  [画像] QQ:${issue.userId}(${issue.displayName})：${detailParts.join('、')}`)
    }
    lines.push('清理指令：`lg memory global prune privacy`（清理高危隐私+清洗画像）或 `lg memory global prune all`（连同单群琐事一起归档清理）。')
    return lines.join('\n')
  }

  if (operation === 'prune' || operation === 'clean') {
    const mode = restText.trim().toLowerCase()
    const includeScopeRisks = mode === 'all' || mode === 'strict'
    const outcome = await memory.pruneUnsafeGlobalMemories({
      includeScopeRisks,
      sanitizeProfiles: true,
    })
    await memory.flushAll()
    return [
      `[全局记忆清理完成 (${includeScopeRisks ? '隐私 + 单群不当项' : '仅高危隐私项'})]`,
      `- 已归档移出全局记忆：${outcome.archivedMemories} 条（永久固定 📌 记忆默认保留）`,
      `- 已清洗跨群熟人画像：${outcome.sanitizedProfiles} 份（已剥离单群名片与敏感/单群事实）`,
    ].join('\n')
  }

  if ((operation === 'add' || operation === 'remember') && restText) {
    const force = /(?:^|\s)--force(?:\s|$)/i.test(restText)
    const cleanText = restText.replace(/(?:^|\s)--force(?:\s|$)/gi, ' ').trim()
    if (!cleanText) return '用法：lg memory global add <内容> [--force]'
    const memCfg = memory.getConfig(scopeId)
    if (memCfg.globalPrivacyGuardEnabled !== false && !force) {
      const safety = assessGlobalPromotionSafety({
        summary: cleanText,
        allowDirectSource: true,
        isManual: true,
      })
      if (!safety.allowedForManualWithoutForce) {
        const labels = formatPrivacyCategoryLabels(safety.categories).join('、')
        return `已拦截写入全局记忆（触发隐私保护：${labels}）。请脱敏后再写入，或确认安全后附带 \`--force\` 强制写入。`
      }
    }
    const canonicalUserId = getCanonicalUserId(session, runtime)
    const createdNode = await memory.addGlobalMemory({
      summary: cleanText,
      sourceGroupId: scopeId,
      promotionReason: 'manual',
      importance: MANUAL_MEMORY_IMPORTANCE,
      participants: canonicalUserId ? [canonicalUserId] : [],
    })
    await memory.flushAll()
    return `已写入全局记忆工作区 [${createdNode.id}]：${createdNode.summary}`
  }

  if (operation === 'pin' && restText) {
    const isUpdated = await memory.pinGlobalMemory(restText, true)
    if (isUpdated) await memory.flushAll()
    return isUpdated ? `已永久固定全局记忆 ${restText}。` : `未找到全局记忆 ID：${restText}`
  }

  if (operation === 'forget' && restText) {
    const isDeleted = await memory.forgetGlobalMemory(restText)
    if (isDeleted) await memory.flushAll()
    return isDeleted ? `已遗忘归档全局记忆 ${restText}。` : `未找到全局记忆 ID：${restText}`
  }

  return '用法：lg memory global <list|audit|prune [privacy|all]|add <内容> [--force]|pin <id>|forget <id>>'
}

/** Handles `lg memory promote <id> [--force]` (owner). */
export async function handleMemoryPromoteCommand({
  deps,
  scopeId,
  argText,
}: CommandContext): Promise<string> {
  const tokens = argText.trim().split(/\s+/).filter(Boolean)
  const force = tokens.some((token) => token === '--force' || token === '-f')
  const targetId = tokens.find((token) => token !== '--force' && token !== '-f') ?? ''
  if (!targetId) return '用法：lg memory promote <记忆id> [--force]'
  const result = await deps.memory.promoteMemoryToGlobalChecked(
    scopeId,
    targetId,
    'manual',
    Date.now(),
    { force },
  )
  if (!result.ok) {
    if (result.reason === 'blocked_privacy' && result.assessment) {
      const labels = formatPrivacyCategoryLabels(result.assessment.categories).join('、')
      return `已拦截晋升全局记忆 ${targetId}（隐私保护：${labels}）。请先编辑脱敏，或确认无跨群泄露风险后使用 \`lg memory promote ${targetId} --force\`。`
    }
    return `未在当前群工作区找到可晋升的记忆 ID：${targetId}`
  }
  await deps.memory.flushAll()
  return `已将本群记忆 ${targetId} 上升至全局记忆工作区 [${result.node.id}]：${result.node.summary}`
}

/** Handles `lg reset` to clear the current scope's short-term working buffer. */
export async function handleResetCommand({ deps, scopeId }: CommandContext): Promise<string> {
  await deps.memory.clearWorkingBuffer(scopeId)
  return '已清空当前群短期工作记忆缓冲（长期记忆与群友档案已保留）。'
}

/** Handles per-group `lg memory <stats|list|search|remember|pin|forget|consolidate|sweep|profile>`. */
export async function handleMemoryCommand(context: CommandContext): Promise<string> {
  const { deps, session, scopeId, argText } = context
  const { memory, runtime } = deps
  const { operation, restText } = parseSubcommandArgs(argText, 'stats')

  if (operation === 'stats') {
    const [groupStats, globalStats] = await Promise.all([
      memory.getStats(scopeId),
      memory.getGlobalStats(),
    ])
    const memCfg = memory.getConfig(scopeId)
    const isolationTag =
      !memCfg.globalPromotionEnabled && memCfg.globalRecallEnabled === false
        ? '完全沙盒隔离'
        : `晋升全局:${memCfg.globalPromotionEnabled ? '开' : '关'} | 召回全局:${memCfg.globalRecallEnabled !== false ? '开' : '关'} | 隐私守卫:${memCfg.globalPrivacyGuardEnabled !== false ? '开' : '关'}`
    return [
      `[当前群工作区记忆统计 (${scopeId})]`,
      `- 短期工作记忆：${groupStats.workingMessages} 条（待提炼 ${groupStats.unconsolidated} 条）`,
      `- 本群活跃记忆：${groupStats.totalActive} 条（清晰 ${groupStats.vivid} / 模糊 ${groupStats.hazy} / 沉睡 ${groupStats.dormant} / 永久固定 ${groupStats.pinned}）`,
      `- 已自然遗忘归档：${groupStats.archived} 条 | 群友档案：${groupStats.profiles} 份 | 群梗文化：${groupStats.cultureNotes} 条`,
      `- 工作区隔离策略：${isolationTag}`,
      '[全局跨群工作区记忆统计]',
      `- 全局核心记忆：${globalStats.totalActive} 条（清晰 ${globalStats.vivid} / 模糊 ${globalStats.hazy} / 永久固定 ${globalStats.pinned}） | 跨群熟人档案：${globalStats.profiles} 份`,
    ].join('\n')
  }

  if (operation === 'promote') {
    return '记忆晋升全局属于 Bot 拥有者独立指令，请使用 `lg memory promote <id>` 或 `lg.memory.promote`。'
  }
  if (operation === 'global') {
    return '全局跨群记忆管理属于 Bot 拥有者独立指令，请使用 `lg memory global <list|add|pin|forget>` 或 `lg.memory.global`。'
  }

  if (operation === 'list') {
    const memoryItems = await memory.listMemories(scopeId)
    if (memoryItems.length === 0) return '当前群还没有生成长期记忆。'
    return [
      `当前群活跃记忆（按记忆清晰度排序，前 ${MAX_MEMORIES_DISPLAY} 条）：`,
      ...memoryItems
        .slice(0, MAX_MEMORIES_DISPLAY)
        .map((memoryItem) => formatMemorySummaryLine(memoryItem, memoryItem.memory.type)),
    ].join('\n')
  }

  if (operation === 'search' && restText) {
    const canonicalUserId = getCanonicalUserId(session, runtime)
    const recalled = await memory.recallForContext({
      groupId: scopeId,
      queryText: restText,
      activeUserIds: canonicalUserId ? [canonicalUserId] : [],
      reinforce: false,
    })
    const allRecalled = [...recalled.vivid, ...recalled.hazy, ...recalled.reactivated]
    if (allRecalled.length === 0) return `没有检索到与「${restText}」相关的记忆。`
    return [
      `检索到 ${allRecalled.length} 条相关记忆：`,
      ...allRecalled.map(
        (memoryItem) =>
          `- [${memoryItem.memory.id}|${memoryItem.clarity}${memoryItem.isCueReactivated ? '·唤醒' : ''}] ${
            memoryItem.clarity === 'hazy' ? memoryItem.memory.gist : memoryItem.memory.summary
          }`,
      ),
    ].join('\n')
  }

  if (operation === 'remember' && restText) {
    const canonicalUserId = getCanonicalUserId(session, runtime)
    const createdNode = await memory.addManualMemory({
      groupId: scopeId,
      summary: restText,
      type: 'fact',
      importance: MANUAL_MEMORY_IMPORTANCE,
      isPinned: false,
      participants: canonicalUserId ? [canonicalUserId] : [],
    })
    await memory.flushAll()
    return `已记下这条记忆 [${createdNode.id}]：${createdNode.summary}`
  }

  if (operation === 'pin' && restText) {
    const isUpdated = await memory.pinMemory(scopeId, restText, true)
    if (isUpdated) await memory.flushAll()
    return isUpdated
      ? `已将记忆 ${restText} 设为永久固定（不会自然遗忘）。`
      : `未找到记忆 ID：${restText}`
  }

  if (operation === 'forget' && restText) {
    const isDeleted = await memory.forgetMemory(scopeId, restText)
    if (isDeleted) await memory.flushAll()
    return isDeleted ? `已手动遗忘并归档记忆 ${restText}。` : `未找到记忆 ID：${restText}`
  }

  if (operation === 'consolidate') {
    const report = await memory.consolidate(scopeId)
    return `记忆提炼完成：新增 ${report.added} 条，强化合并 ${report.merged} 条，更新覆盖 ${report.superseded} 条，刷新群友档案 ${report.profilesUpdated} 份${report.promotedToGlobal > 0 ? `，上升至全局记忆 ${report.promotedToGlobal} 条` : ''}。`
  }

  if (operation === 'sweep') {
    const report = await memory.runForgettingSweep(scopeId)
    return `遗忘曲线维护完成：清晰 ${report.vivid} / 模糊 ${report.hazy} / 沉睡 ${report.dormant} / 本次自然遗忘 ${report.newlyForgotten} 条。`
  }

  if (operation === 'profile') {
    const rawUserId = restText || session.userId || ''
    const canonicalUserId = rawUserId ? resolveSessionUserId(rawUserId, runtime) : ''
    const profile = await memory.getMemberProfile(scopeId, canonicalUserId)
    if (!profile) return `暂无 QQ:${canonicalUserId} 的群友印象档案。`
    const rel = buildMemberRelationshipView(profile)
    const recentShifts = formatRecentAffinityEvents(profile.recentAffinityEvents, 3)
    return [
      `[群友印象：QQ:${profile.userId}]`,
      `- 用户昵称：${profile.userNick || '（未知）'} | 群昵称：${profile.groupNick || '（无）'}${profile.aliases.length > 0 ? ` | 曾用名：${profile.aliases.join('、')}` : ''}`,
      `- 关系阶段：${rel.relationshipStage} | 好感度：${rel.effectiveAffinity}/100（${rel.tier.label}） | 熟悉度：${Math.round(rel.effectiveFamiliarity)}/100（${rel.familiarityLabel}） | 互动：${profile.interactionCount} 次`,
      `- 态度参考：${rel.attitudeGuidance}`,
      ...(profile.relationshipNote ? [`- 关系备注：${profile.relationshipNote}`] : []),
      ...(recentShifts.length > 0 ? [`- 近期好感变动：${recentShifts.join('；')}`] : []),
      `- 性格印象：${profile.traits.join('、') || '暂无'}`,
      `- 兴趣偏好：${profile.interests.join('、') || '暂无'}`,
      `- 已知信息：${profile.notableFacts.join('；') || '暂无'}`,
    ].join('\n')
  }

  return '用法：lg memory <stats|list|search <词>|remember <内容>|pin <id>|forget <id>|consolidate|sweep|profile [uid]>'
}
