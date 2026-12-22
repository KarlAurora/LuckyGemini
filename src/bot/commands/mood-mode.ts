import { BUILTIN_PERSONA_PRESETS, BUILTIN_STYLE_PRESETS } from '../../persona/presets.js'
import { resolveEffectivePersonaAndStyle } from '../session-scope.js'
import {
  formatSignedDelta,
  parseSubcommandArgs,
  type CommandContext,
} from './types.js'

const MAX_PERSONA_DESC_PREVIEW = 120
const WHITESPACE_SPLIT_REGEX = /\s+/

/** Handles per-group `lg mood [status|reflect|set|reset]`. */
export async function handleMoodCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { affect, workspaces, runtime, triggerReflection } = deps
  if (!affect) return '心情与兴趣系统尚未初始化。'

  const { operation, tokens } = parseSubcommandArgs(argText, 'status')

  if (operation === 'reflect' || operation === 'review') {
    if (!triggerReflection) return '记忆回顾调度器未挂载。'
    const reflectionResult = await triggerReflection(scopeId)
    if (!reflectionResult.hasReflected) {
      return '当前群暂无可供回顾的长期记忆（可先多聊几句或执行 `lg memory consolidate` 提炼记忆）。'
    }
    return [
      `[离线记忆回顾完成 (${reflectionResult.modeUsed})]`,
      `- 内心感想：${reflectionResult.thought}`,
      `- 本群变动：心情 ${formatSignedDelta(reflectionResult.groupMoodDelta)} | 发言兴趣 ${formatSignedDelta(reflectionResult.groupInterestDelta)}`,
      `- 全局变动：心情 ${formatSignedDelta(reflectionResult.globalMoodDelta)} | 全局兴致 ${formatSignedDelta(reflectionResult.globalInterestDelta)}`,
    ].join('\n')
  }

  if (operation === 'reset') {
    const target = tokens[1]?.toLowerCase()
    if (target === 'global' || target === 'all') {
      return '重置全局心境属于 Bot 拥有者独立指令，请使用 `lg mood reset global` 或 `lg.mood.global.reset`。'
    }
    const view = await affect.resetAll(scopeId)
    return `已将当前群心情与兴趣重置为基准值（综合心情 ${view.effectiveMood} / 兴趣 ${view.effectiveInterest}）。`
  }

  if (operation === 'set') {
    if (tokens[1]?.toLowerCase() === 'global') {
      return '调整全局心境属于 Bot 拥有者独立指令，请使用 `lg mood set global <心情> [兴趣]` 或 `lg.mood.global.set`。'
    }
    const moodArg = Number(tokens[1])
    const interestArg = Number(tokens[2])
    if (!Number.isFinite(moodArg) && !Number.isFinite(interestArg)) {
      return '用法：lg mood set <心情0-100> [兴趣0-100]'
    }
    const view = await affect.setManualAffect({
      scopeId,
      targetGlobal: false,
      mood: Number.isFinite(moodArg) ? moodArg : undefined,
      interest: Number.isFinite(interestArg) ? interestArg : undefined,
    })
    return `已调整本群心境 -> 综合心情 ${view.effectiveMood}/100 (${view.moodLabel})，发言兴趣 ${view.effectiveInterest}/100 (${view.interestLabel})，频率倍率 ×${view.frequencyMultiplier}。`
  }

  const effectiveAffectConfig = workspaces?.resolveAffect(scopeId) ?? runtime.config.affect
  const view = await affect.getEffectiveView(scopeId)
  const lines = [
    `[心境与发言兴趣 (${scopeId})]`,
    `- 综合有效值：心情 ${view.effectiveMood}/100 (${view.moodLabel}) | 发言兴趣 ${view.effectiveInterest}/100 (${view.interestLabel})`,
    `- 本群状态：心情 ${view.groupMood}/100 | 兴趣 ${view.groupInterest}/100 | 感知氛围：${view.atmosphere}`,
    `- 全局心境：心情 ${view.globalMood}/100 (${view.globalVibe}) | 兴致 ${view.globalInterest}/100`,
    `- 频率调制倍率：×${view.frequencyMultiplier}（情绪强度系数 ${effectiveAffectConfig.frequencyImpactStrength} | 好感系统：${effectiveAffectConfig.affinityEnabled !== false ? `开·联动 ${effectiveAffectConfig.affinityMoodCoupling ?? 0.65}` : '关'}）`,
    `- 动态风格倾向：${view.styleGuidance}`,
  ]
  if (view.recentReflections.length > 0) {
    lines.push('- 近期记忆回顾/情绪波动：')
    for (const reflectionEntry of view.recentReflections) {
      lines.push(`  · [${reflectionEntry.source}] ${reflectionEntry.thought}`)
    }
  }
  lines.push('用法：lg mood <status|reflect|set [global] <心情> <兴趣>|reset>')
  return lines.join('\n')
}

/** Handles `lg mood set global` (owner). */
export async function handleMoodGlobalSetCommand({
  deps,
  scopeId,
  argText,
}: CommandContext): Promise<string> {
  const { affect } = deps
  if (!affect) return '心情与兴趣系统尚未初始化。'
  const tokens = argText.trim().split(WHITESPACE_SPLIT_REGEX).filter(Boolean)
  const moodArg = Number(tokens[0])
  const interestArg = Number(tokens[1])
  if (!Number.isFinite(moodArg) && !Number.isFinite(interestArg)) {
    return '用法：lg mood set global <心情0-100> [兴趣0-100]'
  }
  const view = await affect.setManualAffect({
    scopeId,
    targetGlobal: true,
    mood: Number.isFinite(moodArg) ? moodArg : undefined,
    interest: Number.isFinite(interestArg) ? interestArg : undefined,
  })
  return `已调整全局心境 -> 综合心情 ${view.effectiveMood}/100 (${view.moodLabel})，发言兴趣 ${view.effectiveInterest}/100 (${view.interestLabel})，频率倍率 ×${view.frequencyMultiplier}。`
}

/** Handles `lg mood reset global` (owner). */
export async function handleMoodGlobalResetCommand({ deps }: CommandContext): Promise<string> {
  const { affect } = deps
  if (!affect) return '心情与兴趣系统尚未初始化。'
  const view = await affect.resetAll(undefined)
  return `已将全局及所有群聊的心情与兴趣重置为基准值（心情 ${view.globalMood} / 兴趣 ${view.globalInterest}）。`
}

/** Handles `lg mood global <set|reset>` (owner). */
export async function handleMoodGlobalCommand(context: CommandContext): Promise<string> {
  const { operation, restText } = parseSubcommandArgs(context.argText, 'status')
  if (operation === 'set') return handleMoodGlobalSetCommand({ ...context, argText: restText })
  if (operation === 'reset') return handleMoodGlobalResetCommand(context)
  return '用法：lg mood global <set <心情> [兴趣]|reset>'
}

/** Handles `lg mode [status|active|lurk|scan]`. */
export async function handleModeCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { presence, affect, workspaces, runtime, triggerLurkScan } = deps
  if (!presence) return '水群状态机尚未初始化。'

  const operation = (argText || 'status').trim().toLowerCase()
  if (operation === 'active' || operation === 'wake') {
    const record = presence.enterActive(scopeId, 'manual_command')
    return record
      ? '已将当前群手动切换为「活跃水群 (Active)」状态，所有互动能力已就绪。'
      : '当前群尚未观察到普通群聊消息，无法切换（发一条消息后再试）。'
  }
  if (operation === 'lurk' || operation === 'sleep') {
    const record = presence.enterLurking(scopeId, 'manual_command')
    return record
      ? '已将当前群手动切换为「潜水窥屏 (Lurking)」状态。'
      : '当前群尚未观察到普通群聊消息，默认即为潜水状态。'
  }
  if (operation === 'scan') {
    if (!triggerLurkScan) return '当前未挂载窥屏扫描器。'
    const outcome = await triggerLurkScan(scopeId)
    if (!outcome.hasExecuted) {
      return `本次手动窥屏未调用模型（原因：${outcome.reason ?? '无新消息且未达冷群阈值'}）。`
    }
    return `手动窥屏完成：${outcome.hasSpoken ? 'AI 决定发言加入聊群' : 'AI 选择继续潜水沉默'} -> 当前状态：${outcome.mode === 'active' ? '活跃 (Active)' : '潜水 (Lurking)'}。`
  }

  const effectivePresenceConfig = workspaces?.resolvePresence(scopeId) ?? runtime.config.presence
  const effectiveAffectConfig = workspaces?.resolveAffect(scopeId) ?? runtime.config.affect
  const affectView =
    affect && effectiveAffectConfig.enabled ? await affect.getEffectiveView(scopeId) : undefined
  const snapshot = presence.getSnapshot(scopeId, Date.now(), affectView?.frequencyMultiplier ?? 1.0)
  if (!snapshot) {
    return `当前会话 (${scopeId}) 尚未建立群聊水群状态（拟真双态：${effectivePresenceConfig.enabled ? '已开启' : '已关闭'}）。`
  }

  const probability = snapshot.lurkProbability
  return [
    `[当前群水群状态：${snapshot.mode === 'active' ? '活跃水群 (Active)' : '潜水窥屏 (Lurking)'}]`,
    `- 上次状态变更：${snapshot.lastTransitionReason}`,
    `- 群聊静默时长：${snapshot.idleMinutes} 分钟（活跃冷群超时：${effectivePresenceConfig.activeIdleTimeoutMinutes} 分钟）`,
    `- 距上次活跃：${probability.hoursSinceActive} 小时 | 本轮活跃发言数：${snapshot.activeTurns}`,
    `- 当前潜水单次窥屏概率：${(probability.probability * 100).toFixed(2)}% = 基础 ${(probability.baseProbability * 100).toFixed(0)}% × 时段(${probability.hourMultiplier}) × 星期(${probability.weekdayMultiplier}) × 无聊(${probability.boredomMultiplier}) × 心境(${probability.affectMultiplier})`,
    `- 判定周期：每 ${effectivePresenceConfig.lurkTickIntervalSec} 秒 | 作息曲线：${effectivePresenceConfig.circadianProfile}`,
    '用法：lg mode <status|active|lurk|scan>',
  ].join('\n')
}

/** Handles `lg persona [preset|description|reset]`. */
export async function handlePersonaCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { runtime, workspaces } = deps
  const target = argText.trim()
  const availablePresets = [
    ...new Set([...Object.keys(BUILTIN_PERSONA_PRESETS), ...runtime.filePresets.keys()]),
  ]

  if (!target) {
    const { persona } = resolveEffectivePersonaAndStyle(runtime, scopeId)
    return [
      `当前人设：${persona.name}`,
      `设定：${persona.description.slice(0, MAX_PERSONA_DESC_PREVIEW)}`,
      `可用预设：${availablePresets.join('、')}`,
      '用法：lg persona <预设名> 或 lg persona reset',
    ].join('\n')
  }

  if (!workspaces) return '工作区配置管理器尚未初始化，无法保存群人设覆写。'

  if (target === 'reset') {
    workspaces.unsetGroupOverrideField(scopeId, 'persona')
    await workspaces.flush()
    return '已恢复当前群聊为默认全局人设。'
  }

  if (runtime.filePresets.has(target) || target in BUILTIN_PERSONA_PRESETS) {
    workspaces.unsetGroupOverrideField(scopeId, 'persona')
    workspaces.setGroupOverride(scopeId, { presetId: target })
    await workspaces.flush()
    const { persona } = resolveEffectivePersonaAndStyle(runtime, scopeId)
    return `已将当前群聊人设切换为「${persona.name}」(预设: ${target})。`
  }

  workspaces.setGroupOverride(scopeId, { persona: { description: target } })
  await workspaces.flush()
  return '已动态更新当前群聊人设描述。'
}

/** Handles `lg style [preset|tone|reset]`. */
export async function handleStyleCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { runtime, workspaces } = deps
  const target = argText.trim()
  const builtinStyleNames = Object.keys(BUILTIN_STYLE_PRESETS)

  if (!target) {
    const { style } = resolveEffectivePersonaAndStyle(runtime, scopeId)
    return [
      `当前语言风格：${style.name}（语气：${style.tone}）`,
      `内置风格预设：${builtinStyleNames.join('、')}`,
      '用法：lg style <预设名> 或 lg style <自定义语气描述> 或 lg style reset',
    ].join('\n')
  }

  if (!workspaces) return '工作区配置管理器尚未初始化，无法保存群风格覆写。'

  if (target === 'reset') {
    workspaces.unsetGroupOverrideField(scopeId, 'style')
    await workspaces.flush()
    return '已恢复当前群聊为默认语言风格。'
  }

  if (target in BUILTIN_STYLE_PRESETS) {
    workspaces.unsetGroupOverrideField(scopeId, 'style')
    workspaces.setGroupOverride(scopeId, { stylePresetId: target })
    await workspaces.flush()
    return `已将当前群聊语言风格切换为「${BUILTIN_STYLE_PRESETS[target].name}」。`
  }

  workspaces.setGroupOverride(scopeId, { style: { name: '自定义风格', tone: target } })
  await workspaces.flush()
  return `已将当前群聊语气基调调整为：${target}`
}
