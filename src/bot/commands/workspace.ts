import { cleanupGroupWorkspace } from '../../provider/routes/common.js'
import {
  normalizeWorkspaceScopeId,
  type GroupWorkspaceOverride,
  type WorkspaceConfigManager,
} from '../../workspace/config.js'
import type { CircadianProfile } from '../presence.js'
import {
  parseBooleanFlag,
  parseClampedNumber,
  parseIntegerInput,
  parseProbabilityInput,
  parseSubcommandArgs,
  type CommandContext,
} from './types.js'

const MIN_TICK_INTERVAL_SEC = 15
const MIN_COLD_THRESHOLD_MINUTES = 10
const MIN_IDLE_TIMEOUT_MINUTES = 1
const MIN_MAX_PROBABILITY = 0.05
const MAX_BOREDOM_MULTIPLIER = 8
const MAX_FREQUENCY_IMPACT_STRENGTH = 2
const WHITESPACE_SPLIT_REGEX = /\s+/

const VALID_CIRCADIAN_PROFILES = new Set<CircadianProfile>([
  'normal',
  'night_owl',
  'student',
  'uniform',
])

const OWNER_ONLY_WS_OPS = new Set(['list', 'alias', 'merge', 'delete', 'del', 'rm'])

type WorkspaceOverrideSection = 'presence' | 'affect' | 'chat' | 'memory' | 'persona' | 'style'
type WorkspacePatch = Omit<GroupWorkspaceOverride, 'scopeId' | 'updatedAt'>

interface WorkspaceSettingSpec {
  aliases: string[]
  section: WorkspaceOverrideSection
  field?: string
  helpLabel: string
  parsePatch?: (rawValue: string) => WorkspacePatch | undefined
}

const WORKSPACE_SETTING_SPECS: readonly WorkspaceSettingSpec[] = [
  {
    aliases: ['prob', 'activity'],
    section: 'presence',
    field: 'lurkBaseScanProbability',
    helpLabel: 'prob(基础窥屏概率)',
    parsePatch: (raw) => {
      const prob = parseProbabilityInput(raw, 0)
      return prob !== undefined ? { presence: { lurkBaseScanProbability: prob } } : undefined
    },
  },
  {
    aliases: ['max_prob'],
    section: 'presence',
    field: 'lurkMaxScanProbability',
    helpLabel: 'max_prob(窥屏概率上限)',
    parsePatch: (raw) => {
      const prob = parseProbabilityInput(raw, MIN_MAX_PROBABILITY)
      return prob !== undefined ? { presence: { lurkMaxScanProbability: prob } } : undefined
    },
  },
  {
    aliases: ['tick'],
    section: 'presence',
    field: 'lurkTickIntervalSec',
    helpLabel: 'tick(周期秒)',
    parsePatch: (raw) => {
      const seconds = parseIntegerInput(raw, MIN_TICK_INTERVAL_SEC)
      return seconds !== undefined ? { presence: { lurkTickIntervalSec: seconds } } : undefined
    },
  },
  {
    aliases: ['profile', 'schedule'],
    section: 'presence',
    field: 'circadianProfile',
    helpLabel: 'profile(normal|night_owl|student|uniform)',
    parsePatch: (raw) =>
      VALID_CIRCADIAN_PROFILES.has(raw as CircadianProfile)
        ? { presence: { circadianProfile: raw as CircadianProfile } }
        : undefined,
  },
  {
    aliases: ['boredom'],
    section: 'presence',
    field: 'lurkBoredomMaxMultiplier',
    helpLabel: 'boredom(无聊上限倍率)',
    parsePatch: (raw) => {
      const multiplier = parseClampedNumber(raw, 1, MAX_BOREDOM_MULTIPLIER)
      return multiplier !== undefined ? { presence: { lurkBoredomMaxMultiplier: multiplier } } : undefined
    },
  },
  {
    aliases: ['cold'],
    section: 'presence',
    field: 'lurkColdGroupThresholdMinutes',
    helpLabel: 'cold(冷群暖场分钟)',
    parsePatch: (raw) => {
      const minutes = parseIntegerInput(raw, MIN_COLD_THRESHOLD_MINUTES)
      return minutes !== undefined ? { presence: { lurkColdGroupThresholdMinutes: minutes } } : undefined
    },
  },
  {
    aliases: ['idle'],
    section: 'presence',
    field: 'activeIdleTimeoutMinutes',
    helpLabel: 'idle(活跃超时分钟)',
    parsePatch: (raw) => {
      const minutes = parseIntegerInput(raw, MIN_IDLE_TIMEOUT_MINUTES)
      return minutes !== undefined ? { presence: { activeIdleTimeoutMinutes: minutes } } : undefined
    },
  },
  {
    aliases: ['debounce'],
    section: 'presence',
    field: 'activeDebounceMs',
    helpLabel: 'debounce(防抖毫秒)',
    parsePatch: (raw) => {
      const ms = parseIntegerInput(raw, 0)
      return ms !== undefined ? { presence: { activeDebounceMs: ms } } : undefined
    },
  },
  {
    aliases: ['max_silent'],
    section: 'presence',
    field: 'activeMaxSilentScans',
    helpLabel: 'max_silent(连续沉默退回潜水次数)',
    parsePatch: (raw) => {
      const count = parseIntegerInput(raw, 0)
      return count !== undefined ? { presence: { activeMaxSilentScans: count } } : undefined
    },
  },
  {
    aliases: ['presence'],
    section: 'presence',
    field: 'enabled',
    helpLabel: 'presence(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { presence: { enabled } } : undefined
    },
  },
  {
    aliases: ['affect'],
    section: 'affect',
    field: 'enabled',
    helpLabel: 'affect(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { affect: { enabled } } : undefined
    },
  },
  {
    aliases: ['affinity', 'favor'],
    section: 'affect',
    field: 'affinityEnabled',
    helpLabel: 'affinity(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { affect: { affinityEnabled: enabled } } : undefined
    },
  },
  {
    aliases: ['freq_impact'],
    section: 'affect',
    field: 'frequencyImpactStrength',
    helpLabel: 'freq_impact(心境调制强度0-2)',
    parsePatch: (raw) => {
      const strength = parseClampedNumber(raw, 0, MAX_FREQUENCY_IMPACT_STRENGTH)
      return strength !== undefined ? { affect: { frequencyImpactStrength: strength } } : undefined
    },
  },
  {
    aliases: ['chat'],
    section: 'chat',
    field: 'enabled',
    helpLabel: 'chat(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { chat: { enabled } } : undefined
    },
  },
  {
    aliases: ['reactions'],
    section: 'chat',
    field: 'allowModelReactions',
    helpLabel: 'reactions(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { chat: { allowModelReactions: enabled } } : undefined
    },
  },
  {
    aliases: ['stickers'],
    section: 'chat',
    field: 'allowModelStickers',
    helpLabel: 'stickers(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { chat: { allowModelStickers: enabled } } : undefined
    },
  },
  {
    aliases: ['poke'],
    section: 'chat',
    field: 'respondToPoke',
    helpLabel: 'poke(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { chat: { respondToPoke: enabled } } : undefined
    },
  },
  {
    aliases: ['bilibili', 'bili'],
    section: 'chat',
    field: 'bilibiliEnabled',
    helpLabel: 'bilibili(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { chat: { bilibiliEnabled: enabled } } : undefined
    },
  },
  {
    aliases: ['global_promote'],
    section: 'memory',
    field: 'globalPromotionEnabled',
    helpLabel: 'global_promote(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { memory: { globalPromotionEnabled: enabled } } : undefined
    },
  },
  {
    aliases: ['global_recall'],
    section: 'memory',
    field: 'globalRecallEnabled',
    helpLabel: 'global_recall(on|off)',
    parsePatch: (raw) => {
      const enabled = parseBooleanFlag(raw)
      return enabled !== undefined ? { memory: { globalRecallEnabled: enabled } } : undefined
    },
  },
  {
    aliases: ['isolate', 'sandbox'],
    section: 'memory',
    helpLabel: 'isolate(on|off 一键完全隔离全局记忆)',
    parsePatch: (raw) => {
      const isolated = parseBooleanFlag(raw)
      return isolated !== undefined
        ? {
            memory: {
              globalPromotionEnabled: !isolated,
              globalRecallEnabled: !isolated,
            },
          }
        : undefined
    },
  },
  { aliases: ['persona'], section: 'persona', helpLabel: 'persona(仅支持 unset)' },
  { aliases: ['style'], section: 'style', helpLabel: 'style(仅支持 unset)' },
]

const WORKSPACE_SPEC_BY_KEY = new Map<string, WorkspaceSettingSpec>()
for (const spec of WORKSPACE_SETTING_SPECS) {
  for (const alias of spec.aliases) {
    WORKSPACE_SPEC_BY_KEY.set(alias, spec)
  }
}

const WORKSPACE_SET_HELP_KEYS = WORKSPACE_SETTING_SPECS.filter((spec) => spec.parsePatch)
  .map((spec) => spec.helpLabel)
  .join(' / ')

async function handleWorkspaceAliasOp(
  workspaces: WorkspaceConfigManager,
  tokens: string[],
): Promise<string> {
  const subOperation = (tokens[1] || 'list').toLowerCase()
  if (subOperation === 'list') {
    const aliases = workspaces.listScopeAliases()
    if (aliases.length === 0) {
      return '当前未配置跨平台会话别名归并（如 QQ 官方机器人 OpenID -> QQ 群号/私聊）。'
    }
    return [
      `跨平台会话别名归并 (${aliases.length})：`,
      ...aliases.map((entry) => `- ${entry.alias} -> ${entry.target} [${entry.source}]`),
    ].join('\n')
  }
  if ((subOperation === 'add' || subOperation === 'set') && tokens[2] && tokens[3]) {
    const addedAlias = workspaces.setScopeAlias(tokens[2], tokens[3])
    if (!addedAlias) return '别名设置失败：来源与目标不能为空且不能相同。'
    await workspaces.flush()
    return `已绑定跨平台会话归并：${addedAlias.alias} -> ${addedAlias.target}`
  }
  if ((subOperation === 'del' || subOperation === 'rm' || subOperation === 'remove') && tokens[2]) {
    const isRemoved = workspaces.removeScopeAlias(tokens[2])
    await workspaces.flush()
    return isRemoved ? `已移除会话别名：${tokens[2]}` : `未找到运行时会话别名：${tokens[2]}`
  }
  return '用法：lg ws alias <list|add <别名scope> <目标scope>|del <别名scope>>'
}

/** Handles `lg ws list` (owner). */
export async function handleWorkspaceListCommand({ deps }: CommandContext): Promise<string> {
  const { workspaces } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'
  const configuredScopes = workspaces.listConfiguredScopeIds()
  if (configuredScopes.length === 0) {
    return '当前所有群均完全继承全局工作区配置，暂无单独覆写。'
  }
  return [
    `已配置独立覆写的群工作区 (${configuredScopes.length})：`,
    ...configuredScopes.map((configuredScopeId) => {
      const resolved = workspaces.resolve(configuredScopeId)
      return `- ${configuredScopeId}：覆写 ${resolved.overrideKeys.length} 项 (${resolved.overrideKeys.join(', ')}) | 基础窥屏 ${(resolved.presence.lurkBaseScanProbability * 100).toFixed(0)}% / 周期 ${resolved.presence.lurkTickIntervalSec}s / 作息 ${resolved.presence.circadianProfile}`
    }),
  ].join('\n')
}

/** Handles `lg ws alias` (owner). */
export async function handleWorkspaceAliasCommand({ deps, argText }: CommandContext): Promise<string> {
  const { workspaces } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'
  const tokens = argText.trim().split(WHITESPACE_SPLIT_REGEX).filter(Boolean)
  return handleWorkspaceAliasOp(workspaces, ['alias', ...tokens])
}

/** Handles `lg ws merge` (owner). */
export async function handleWorkspaceMergeCommand({ deps, argText }: CommandContext): Promise<string> {
  const { workspaces, memory, affect } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'
  const tokens = argText.trim().split(WHITESPACE_SPLIT_REGEX).filter(Boolean)
  const sourceScope = tokens[0] ? normalizeWorkspaceScopeId(tokens[0]) : undefined
  const targetScope = tokens[1] ? normalizeWorkspaceScopeId(tokens[1]) : undefined
  if (!sourceScope || !targetScope) {
    return '用法：lg ws merge <来源scope> <目标scope>'
  }
  const mergeResult = await memory.mergeGroupWorkspaces(sourceScope, targetScope)
  if (!mergeResult.ok) return '合并失败：来源与目标工作区无效或相同。'
  await cleanupGroupWorkspace(deps, sourceScope)
  const addedAlias = workspaces.setScopeAlias(sourceScope, targetScope)
  await Promise.all([workspaces.flush(), affect?.flush(), memory.flushAll()])
  return `已将工作区 ${sourceScope} 合并至 ${targetScope}（合并记忆 ${mergeResult.mergedMemories} 条、画像 ${mergeResult.mergedProfiles} 份、短期记录 ${mergeResult.mergedWorkingMessages} 条）${addedAlias ? `，并已自动绑定归并别名 ${addedAlias.alias} -> ${addedAlias.target}` : ''}。`
}

/** Handles `lg ws delete` (owner). */
export async function handleWorkspaceDeleteCommand({ deps, argText }: CommandContext): Promise<string> {
  const { workspaces, memory, affect } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'
  const rawScope = argText.trim().split(WHITESPACE_SPLIT_REGEX)[0]
  const targetScope = rawScope ? normalizeWorkspaceScopeId(rawScope) : undefined
  if (!targetScope) {
    return '用法：lg ws delete <目标scope>'
  }
  const isDeleted = await memory.deleteGroupWorkspace(targetScope)
  await cleanupGroupWorkspace(deps, targetScope)
  await Promise.all([workspaces.flush(), affect?.flush()])
  return isDeleted
    ? `已删除重复工作区 ${targetScope}。`
    : `未找到可删除的工作区 ${targetScope}（全局工作区不可删除）。`
}

/** Handles per-group `lg ws [status|set|unset|reset]`. */
export async function handleWorkspaceCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { workspaces } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'

  const { operation, tokens } = parseSubcommandArgs(argText, 'status')
  if (OWNER_ONLY_WS_OPS.has(operation)) {
    return '跨群工作区管理操作属于 Bot 拥有者独立指令，请使用标准单空格命令 `lg ws <list|alias|merge|delete>` 或 `lg.ws.<操作>`（权限可在控制台「指令管理」中配置）。'
  }

  if (operation === 'reset') {
    const isReset = workspaces.resetGroupOverride(scopeId)
    await workspaces.flush()
    return isReset
      ? '已清空本群所有动态覆写，恢复继承全局工作区配置。'
      : '本群当前没有动态工作区覆写。'
  }

  if (operation === 'unset' && tokens[1]) {
    const settingKey = tokens[1].toLowerCase()
    const spec = WORKSPACE_SPEC_BY_KEY.get(settingKey)
    if (!spec) return `未知配置项 "${settingKey}"。`
    const isRemoved = workspaces.unsetGroupOverrideField(scopeId, spec.section, spec.field)
    await workspaces.flush()
    return isRemoved
      ? `已移除本群的 ${settingKey} 覆写，恢复继承全局值。`
      : `本群未单独覆写 ${settingKey}。`
  }

  if (operation === 'set' && tokens[1] && tokens[2] !== undefined) {
    const settingKey = tokens[1].toLowerCase()
    const rawValue = tokens[2]
    const spec = WORKSPACE_SPEC_BY_KEY.get(settingKey)
    const patch = spec?.parsePatch?.(rawValue)
    if (!patch) {
      return `参数无效。支持项：${WORKSPACE_SET_HELP_KEYS}`
    }
    workspaces.setGroupOverride(scopeId, patch)
    await workspaces.flush()
    const resolved = workspaces.resolve(scopeId)
    return `已更新本群工作区 ${settingKey} = ${rawValue}（当前本群覆写项：${resolved.overrideKeys.join(', ')}）。`
  }

  const resolved = workspaces.resolve(scopeId)
  const formatOverrideTag = (overrideKey: string) =>
    resolved.overrideKeys.includes(overrideKey) ? '[本群覆写]' : '[继承全局]'
  return [
    `[群工作区配置：${scopeId}]`,
    `- 覆写项数：${resolved.overrideKeys.length} 项${resolved.overrideKeys.length > 0 ? ` (${resolved.overrideKeys.join(', ')})` : '（全部继承全局）'}`,
    `- 双态活跃度：${resolved.presence.enabled ? '开启' : '关闭'}${formatOverrideTag('presence.enabled')} | 基础窥屏概率 ${(resolved.presence.lurkBaseScanProbability * 100).toFixed(0)}%${formatOverrideTag('presence.lurkBaseScanProbability')} | 周期 ${resolved.presence.lurkTickIntervalSec}s${formatOverrideTag('presence.lurkTickIntervalSec')} | 作息 ${resolved.presence.circadianProfile}${formatOverrideTag('presence.circadianProfile')}`,
    `- 活跃退出/防抖：冷群超时 ${resolved.presence.activeIdleTimeoutMinutes} 分钟${formatOverrideTag('presence.activeIdleTimeoutMinutes')} | 聚合防抖 ${resolved.presence.activeDebounceMs}ms${formatOverrideTag('presence.activeDebounceMs')} | 冷群暖场 ${resolved.presence.lurkColdGroupThresholdMinutes} 分钟${formatOverrideTag('presence.lurkColdGroupThresholdMinutes')}`,
    `- 心境与兴趣：${resolved.affect.enabled ? '开启' : '关闭'}${formatOverrideTag('affect.enabled')} | 频率调制强度 ×${resolved.affect.frequencyImpactStrength}${formatOverrideTag('affect.frequencyImpactStrength')} | 全局影响权重 ${resolved.affect.globalInfluenceWeight}`,
    `- 互动与记忆：贴表情 ${resolved.chat.allowModelReactions ? '开' : '关'} | 表情包 ${resolved.chat.allowModelStickers ? '开' : '关'} | 全局晋升 ${resolved.memory.globalPromotionEnabled ? '开' : '关'}${formatOverrideTag('memory.globalPromotionEnabled')} | 全局召回 ${resolved.memory.globalRecallEnabled !== false ? '开' : '关'}${formatOverrideTag('memory.globalRecallEnabled')}${!resolved.memory.globalPromotionEnabled && resolved.memory.globalRecallEnabled === false ? ' [完全沙盒隔离]' : ''}`,
    '用法：lg ws <status|list|set <prob|tick|profile|idle|cold|presence|affect|affinity|chat|global_promote|global_recall|isolate|...> <值>|unset <项>|reset>',
  ].join('\n')
}
