import {
  buildMemberRelationshipView,
  DEFAULT_PROFILE_AFFINITY,
  formatRecentAffinityEvents,
} from '../../memory/affinity.js'
import { resolveSessionUserId } from '../session-scope.js'
import {
  formatSignedDelta,
  parseSubcommandArgs,
  type CommandContext,
} from './types.js'

const MAX_RANK_DISPLAY = 12

function formatMemberDisplayLabel(profile: {
  userId: string
  displayName?: string
  groupNick?: string
  userNick?: string
}): string {
  const nick = profile.groupNick || profile.userNick || profile.displayName
  return nick && nick !== profile.userId ? `QQ:${profile.userId}(${nick})` : `QQ:${profile.userId}`
}

function buildAffinityDetailLines(
  profile: NonNullable<Awaited<ReturnType<CommandContext['deps']['memory']['getMemberProfile']>>>,
  nowMs: number,
): string[] {
  const rel = buildMemberRelationshipView(profile, nowMs)
  const recentShifts = formatRecentAffinityEvents(profile.recentAffinityEvents, 4)
  const lines = [
    `[成员好感与关系档案：${formatMemberDisplayLabel(profile)}]`,
    `- 关系定位：${rel.relationshipStage}（好感分层：${rel.tier.label}）`,
    `- 好感度：${rel.effectiveAffinity}/100${rel.effectiveAffinity !== rel.rawAffinity ? `（原始 ${rel.rawAffinity}，久未互动略微回落）` : ''} | 兼容亲密度：${rel.warmth >= 0 ? `+${rel.warmth.toFixed(2)}` : rel.warmth.toFixed(2)}`,
    `- 熟悉度：${Math.round(rel.effectiveFamiliarity)}/100（${rel.familiarityLabel}） | 互动次数：${profile.interactionCount}`,
    `- 态度参考：${rel.attitudeGuidance}`,
  ]
  if (profile.relationshipNote) {
    lines.push(`- 关系备注：${profile.relationshipNote}`)
  }
  if (recentShifts.length > 0) {
    lines.push(`- 近期好感变动：${recentShifts.join('；')}`)
  }
  return lines
}

/** Handles per-group `lg affinity [rank|show <uid>|set <uid> <0-100> [原因]|add <uid> <±数值> [原因]|reset <uid>]`. */
export async function handleAffinityCommand({
  deps,
  session,
  scopeId,
  argText,
}: CommandContext): Promise<string> {
  const { memory, runtime } = deps
  const nowMs = Date.now()
  const { operation, tokens } = parseSubcommandArgs(argText, 'rank')

  if (operation === 'rank' || operation === 'list' || operation === 'top') {
    const profiles = await memory.listMemberProfiles(scopeId)
    if (profiles.length === 0) {
      return '当前群还没有记录到任何成员的好感档案，多聊几句后会自动建立。'
    }
    const ranked = profiles
      .map((profile) => ({ profile, rel: buildMemberRelationshipView(profile, nowMs) }))
      .sort(
        (a, b) =>
          b.rel.effectiveAffinity - a.rel.effectiveAffinity ||
          b.rel.effectiveFamiliarity - a.rel.effectiveFamiliarity,
      )
    const lines = [
      `[当前群成员好感榜 (${scopeId} · 共 ${ranked.length} 人，前 ${Math.min(MAX_RANK_DISPLAY, ranked.length)} 位)]`,
      ...ranked.slice(0, MAX_RANK_DISPLAY).map(
        ({ profile, rel }, idx) =>
          `${idx + 1}. ${formatMemberDisplayLabel(profile)} | 好感 ${rel.effectiveAffinity}/100 [${rel.tier.shortLabel}·${rel.relationshipStage}] | 熟悉 ${Math.round(rel.effectiveFamiliarity)} | 互动 ${profile.interactionCount}次`,
      ),
      '用法：lg affinity <rank|show [uid]|set <uid> <0-100> [原因]|add <uid> <±值> [原因]|reset <uid>>',
    ]
    return lines.join('\n')
  }

  if (operation === 'set') {
    const rawUserId = tokens[1]
    const value = Number(tokens[2])
    if (!rawUserId || !Number.isFinite(value)) {
      return '用法：lg affinity set <QQ号> <0-100> [原因]'
    }
    const canonicalUserId = resolveSessionUserId(rawUserId, runtime)
    const reason = tokens.slice(3).join(' ').trim() || undefined
    const updated = await memory.setMemberAffinity({
      groupId: scopeId,
      userId: canonicalUserId,
      affinity: value,
      reason,
      nowMs,
    })
    await memory.flushGroup(scopeId)
    const rel = buildMemberRelationshipView(updated, nowMs)
    return `已将 ${formatMemberDisplayLabel(updated)} 的好感度设为 ${rel.effectiveAffinity}/100（${rel.tier.label} · ${rel.relationshipStage}）。`
  }

  if (operation === 'add' || operation === 'delta') {
    const rawUserId = tokens[1]
    const delta = Number(tokens[2])
    if (!rawUserId || !Number.isFinite(delta) || delta === 0) {
      return '用法：lg affinity add <QQ号> <±数值> [原因]'
    }
    const canonicalUserId = resolveSessionUserId(rawUserId, runtime)
    const reason = tokens.slice(3).join(' ').trim() || '管理员手动微调'
    const result = await memory.adjustMemberAffinity({
      groupId: scopeId,
      userId: canonicalUserId,
      delta,
      source: 'manual',
      reason,
      bypassDamping: true,
      nowMs,
    })
    await memory.flushGroup(scopeId)
    const rel = buildMemberRelationshipView(result.profile, nowMs)
    return `已调整 ${formatMemberDisplayLabel(result.profile)} 的好感度：${result.previousAffinity} -> ${result.nextAffinity}/100（${formatSignedDelta(result.appliedDelta)}，${rel.tier.label} · ${rel.relationshipStage}）。`
  }

  if (operation === 'reset') {
    const rawUserId = tokens[1] || session.userId || ''
    if (!rawUserId) return '用法：lg affinity reset <QQ号>'
    const canonicalUserId = resolveSessionUserId(rawUserId, runtime)
    const updated = await memory.setMemberAffinity({
      groupId: scopeId,
      userId: canonicalUserId,
      affinity: DEFAULT_PROFILE_AFFINITY,
      reason: '手动重置为中性初识',
      nowMs,
    })
    await memory.flushGroup(scopeId)
    return `已将 ${formatMemberDisplayLabel(updated)} 的好感度重置为中性基准 ${DEFAULT_PROFILE_AFFINITY}/100。`
  }

  // `lg affinity show [uid]` or shorthand `lg affinity <uid>`
  const rawTargetUid = operation === 'show' || operation === 'info' ? tokens[1] || session.userId || '' : tokens[0]
  const canonicalUserId = rawTargetUid ? resolveSessionUserId(rawTargetUid, runtime) : ''
  if (!canonicalUserId) {
    return '用法：lg affinity <rank|show [uid]|set <uid> <0-100>|add <uid> <±值>|reset <uid>>'
  }
  const profile = await memory.getMemberProfile(scopeId, canonicalUserId)
  if (!profile) {
    return `当前群暂无 QQ:${canonicalUserId} 的好感档案（默认中性初识 ${DEFAULT_PROFILE_AFFINITY}/100）。`
  }
  return buildAffinityDetailLines(profile, nowMs).join('\n')
}
