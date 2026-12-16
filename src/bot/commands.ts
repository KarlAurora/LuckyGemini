import { h, type CommandConfig, type Context, type Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../agy/types.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import { formatBilibiliVideoSummary, type BilibiliVideoCache } from '../media/bilibili.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import type { MemoryClarity, MemoryNode } from '../memory/types.js'
import { listLocalBackups, saveLocalBackupSnapshot } from '../migration/manager.js'
import { BUILTIN_PERSONA_PRESETS, BUILTIN_STYLE_PRESETS } from '../persona/presets.js'
import type { AgyAiProviderService } from '../provider/service.js'
import { cleanupGroupWorkspace } from '../provider/routes/common.js'
import { clamp } from '../utils/math.js'
import {
  normalizeWorkspaceScopeId,
  type GroupWorkspaceOverride,
  type WorkspaceConfigManager,
} from '../workspace/config.js'
import type { AffectManager, MemoryReflectionResult } from './affect.js'
import type { GroupChatHandler, ScanOutcome } from './chat-handler.js'
import type { BotEventHandler } from './events.js'
import type { CircadianProfile, GroupPresenceManager } from './presence.js'
import {
  extractCanonicalGroupId,
  isBotAllowedByConfig,
  isGroupAllowedForScope,
  resolveEffectivePersonaAndStyle,
  resolveSessionScopeId,
  resolveSessionUserId,
  type ChatRuntimeState,
} from './session-scope.js'
import type { StickerManager } from './stickers.js'

const MAX_OVERRIDE_KEYS_PREVIEW = 6
const MAX_MODELS_DISPLAY = 20
const MAX_PERSONA_DESC_PREVIEW = 120
const MAX_MEMORIES_DISPLAY = 10
const MAX_GLOBAL_PROFILES_DISPLAY = 8
const MAX_STICKERS_DISPLAY = 15
const MANUAL_MEMORY_IMPORTANCE = 9
const MIN_TICK_INTERVAL_SEC = 15
const MIN_COLD_THRESHOLD_MINUTES = 10
const MIN_IDLE_TIMEOUT_MINUTES = 1
const MIN_MAX_PROBABILITY = 0.05
const MAX_BOREDOM_MULTIPLIER = 8
const MAX_FREQUENCY_IMPACT_STRENGTH = 2

const TRUTHY_BOOL_STRINGS = new Set(['on', 'true', '1', 'yes', '开', '开启'])
const FALSY_BOOL_STRINGS = new Set(['off', 'false', '0', 'no', '关', '关闭'])
const VALID_CIRCADIAN_PROFILES = new Set<CircadianProfile>(['normal', 'night_owl', 'student', 'uniform'])

type WorkspaceOverrideSection = 'presence' | 'affect' | 'chat' | 'memory' | 'persona' | 'style'
type WorkspacePatch = Omit<GroupWorkspaceOverride, 'scopeId' | 'updatedAt'>

interface WorkspaceSettingSpec {
  aliases: string[]
  section: WorkspaceOverrideSection
  field?: string
  helpLabel: string
  parsePatch?: (rawValue: string) => WorkspacePatch | undefined
}

/**
 * Dependencies required to register `/lg` administrative and diagnostic commands.
 */
export interface LuckyGeminiCommandDeps {
  ctx: Context
  runtime: ChatRuntimeState
  driver: AgyExecutor
  provider: AgyAiProviderService
  lorebook: LorebookEngine
  memory: GroupMemoryManager
  stickers?: StickerManager
  bilibiliCache?: BilibiliVideoCache
  presence?: GroupPresenceManager
  affect?: AffectManager
  workspaces?: WorkspaceConfigManager
  getChatHandler?: () => Pick<GroupChatHandler, 'clearScopeCaches'> | undefined
  getEventHandler?: () => Pick<BotEventHandler, 'clearScopeCaches'> | undefined
  triggerLurkScan?: (scopeId: string) => Promise<ScanOutcome>
  triggerReflection?: (scopeId: string) => Promise<MemoryReflectionResult>
  getDataDir?: () => Promise<string>
  reloadAssets: () => Promise<{ presets: number; lorebooks: number }>
}

interface CommandContext {
  deps: LuckyGeminiCommandDeps
  session: Session
  scopeId: string
  argText: string
}

type SubcommandHandler = (context: CommandContext) => Promise<string> | string

function parseBooleanFlag(rawValue?: string): boolean | undefined {
  if (!rawValue) return undefined
  const lower = rawValue.toLowerCase()
  if (TRUTHY_BOOL_STRINGS.has(lower)) return true
  if (FALSY_BOOL_STRINGS.has(lower)) return false
  return undefined
}

function parseProbabilityInput(rawValue: string, minValue: number): number | undefined {
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue)) return undefined
  const normalized = numericValue > 1 ? numericValue / 100 : numericValue
  return clamp(normalized, minValue, 1)
}

function parseIntegerInput(rawValue: string, minValue: number): number | undefined {
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue)) return undefined
  return Math.max(minValue, Math.round(numericValue))
}

function parseClampedNumber(rawValue: string, minValue: number, maxValue: number): number | undefined {
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue)) return undefined
  return clamp(numericValue, minValue, maxValue)
}

/**
 * Declarative workspace setting definitions powering `lg ws set`, `lg ws unset`, and help output.
 */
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
    aliases: ['persona'],
    section: 'persona',
    helpLabel: 'persona(仅支持 unset)',
  },
  {
    aliases: ['style'],
    section: 'style',
    helpLabel: 'style(仅支持 unset)',
  },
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

function parseSubcommandArgs(
  argText: string,
  defaultOperation: string,
): { operation: string; tokens: string[]; restText: string } {
  const tokens = argText.trim().split(/\s+/).filter(Boolean)
  const operation = (tokens[0] || defaultOperation).toLowerCase()
  const restText = tokens.slice(1).join(' ').trim()
  return { operation, tokens, restText }
}

function getCanonicalUserId(session: Session, runtime: ChatRuntimeState): string {
  return session.userId ? resolveSessionUserId(session.userId, runtime) : ''
}

function formatSignedDelta(delta: number): string {
  return `${delta >= 0 ? '+' : ''}${delta}`
}

function formatMemorySummaryLine(
  memoryItem: { memory: MemoryNode; clarity: MemoryClarity; retrievability: number },
  extraTag?: string,
): string {
  const percent = Math.round(memoryItem.retrievability * 100)
  const pinTag = memoryItem.memory.isPinned ? '📌' : ''
  const suffixTag = extraTag ? `|${extraTag}` : ''
  return `- ${pinTag}[${memoryItem.memory.id}|${memoryItem.clarity} ${percent}%${suffixTag}] ${memoryItem.memory.summary}`
}

function handleHelpCommand(): string {
  return [
    'LuckyGemini 指令一览（所有指令权限均可在 LLBot 控制台「指令管理」中统一调整）：',
    '[所有人可用]',
    '- lg / lg status：查看 AGY 服务、群工作区配置、水群状态、心境与兴趣、世界书与记忆状态',
    '- lg help：查看本帮助说明',
    '[群管理员 / Bot 拥有者默认可用]',
    '- lg ws [status|set <项> <值>|unset <项>|reset]：管理本群工作区独立活跃度/互动配置',
    '- lg mode [status|active|lurk|scan]：查看或切换当前群潜水/活跃水群状态，或手动触发窥屏扫描',
    '- lg mood [status|reflect|set <心情> <兴趣>|reset]：查看/调整当前群心情与兴趣，或触发离线记忆回顾',
    '- lg persona [预设名|reset]：查看或切换当前群人设（持久化到群工作区）',
    '- lg style [风格名|reset]：查看或切换当前群语言风格（持久化到群工作区）',
    '- lg lore <list|mount|unmount|test> [参数]：管理本群世界书挂载与测试',
    '- lg memory <stats|list|search|remember|pin|forget|consolidate|sweep|profile> [参数]：管理当前群工作区记忆',
    '- lg bili [status|list]：查看本群 B 站视频解析缓存',
    '- lg sticker [list]：查看表情包库',
    '- lg reset：清空当前群短期工作缓冲（保留长期记忆）',
    '[仅 Bot 拥有者默认可用（跨群/全局操作）]',
    '- lg ws <list|alias|merge|delete>：跨群工作区列表、别名归并、合并与删除',
    '- lg memory <global|promote>：管理全局跨群记忆与记忆晋升',
    '- lg mood <set global|reset global>：全局心境与兴致调节/重置',
    '- lg lore reload / lg models / lg backup [list] / lg sticker del <id> / lg bili <all|prune|clear>',
  ].join('\n')
}

async function handleStatusCommand({ deps, scopeId }: CommandContext): Promise<string> {
  const { runtime, provider, lorebook, memory, presence, affect, workspaces, bilibiliCache } = deps
  const resolvedWorkspace = workspaces?.resolve(scopeId)
  const { persona, style } = resolvedWorkspace ?? resolveEffectivePersonaAndStyle(runtime, scopeId)
  const [groupMemoryStats, globalMemoryStats, biliStats] = await Promise.all([
    memory.getStats(scopeId),
    memory.getGlobalStats(),
    bilibiliCache ? bilibiliCache.getStats() : Promise.resolve(undefined),
  ])
  const mountedBooks = lorebook.getActiveBooksForScope(scopeId)
  const primaryService = provider.list()[0]
  const serviceStats = provider.stats.get(provider.defaultName())
  const effectivePresence = resolvedWorkspace?.presence ?? runtime.config.presence
  const effectiveAffect = resolvedWorkspace?.affect ?? runtime.config.affect
  const affectView =
    affect && effectiveAffect.enabled ? await affect.getEffectiveView(scopeId) : undefined
  const presenceSnapshot = presence?.getSnapshot(
    scopeId,
    Date.now(),
    affectView?.frequencyMultiplier ?? 1.0,
  )

  const workspaceLine = resolvedWorkspace
    ? resolvedWorkspace.hasOverride
      ? `- 群工作区配置：继承全局并覆写 ${resolvedWorkspace.overrideKeys.length} 项 (${resolvedWorkspace.overrideKeys.slice(0, MAX_OVERRIDE_KEYS_PREVIEW).join(', ')}${resolvedWorkspace.overrideKeys.length > MAX_OVERRIDE_KEYS_PREVIEW ? '…' : ''})`
      : '- 群工作区配置：完全继承全局默认'
    : '- 群工作区配置：默认'

  const presenceLine = effectivePresence.enabled
    ? presenceSnapshot
      ? `- 水群状态：${presenceSnapshot.mode === 'active' ? '活跃中 (Active)' : '潜水中 (Lurking)'} | 静默 ${presenceSnapshot.idleMinutes} 分钟 | 窥屏概率 ${(presenceSnapshot.lurkProbability.probability * 100).toFixed(1)}% (时段×${presenceSnapshot.lurkProbability.hourMultiplier} 星期×${presenceSnapshot.lurkProbability.weekdayMultiplier} 无聊×${presenceSnapshot.lurkProbability.boredomMultiplier} 心境×${presenceSnapshot.lurkProbability.affectMultiplier})`
      : '- 水群状态：拟真双态已启用（当前会话尚未记录群状态）'
    : '- 水群状态：传统触发模式（未启用拟真双态）'

  const affectLine = affectView
    ? `- 心境与兴致：综合心情 ${affectView.effectiveMood}/100 (${affectView.moodLabel}) | 发言兴趣 ${affectView.effectiveInterest}/100 (${affectView.interestLabel}) | 频率倍率 ×${affectView.frequencyMultiplier} | 群氛围：${affectView.atmosphere}`
    : '- 心境与兴致：未启用'

  const effectiveBiliEnabled = resolvedWorkspace?.bilibili.enabled ?? runtime.config.bilibili.enabled
  const biliLine = effectiveBiliEnabled
    ? `- B站视频解析：已启用（最高 ${runtime.config.bilibili.maxQuality}P / 缓存 ${runtime.config.bilibili.cacheTtlDays} 天${biliStats ? ` / 已缓存 ${biliStats.count} 个, ${(biliStats.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ''}）`
    : '- B站视频解析：未启用'

  return [
    '[LuckyGemini 状态]',
    `- AI 服务源：${primaryService?.name ?? 'agy-cli'} (模型: ${runtime.config.agy.defaultModel || 'agy 默认'})`,
    `- 调用统计：${serviceStats?.calls ?? 0} 次调用 / ${serviceStats?.failures ?? 0} 次失败${serviceStats?.latency ? ` / 最近耗时 ${serviceStats.latency}ms` : ''}`,
    workspaceLine,
    presenceLine,
    affectLine,
    biliLine,
    `- 当前人设：${persona.name} | 风格：${style.name} (${style.verbosity})`,
    `- 已挂载世界书：${mountedBooks.length} 本 (${mountedBooks.map((book) => `${book.name}[${book.entries.length}]`).join('、') || '无'})`,
    `- 本群记忆：活跃 ${groupMemoryStats.totalActive} 条（清晰 ${groupMemoryStats.vivid} / 模糊 ${groupMemoryStats.hazy} / 沉睡 ${groupMemoryStats.dormant} / 固定 ${groupMemoryStats.pinned}），群友档案 ${groupMemoryStats.profiles} 份`,
    `- 全局跨群记忆：活跃 ${globalMemoryStats.totalActive} 条，跨群熟人档案 ${globalMemoryStats.profiles} 份`,
  ].join('\n')
}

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

async function handleWorkspaceListCommand({ deps }: CommandContext): Promise<string> {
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

async function handleWorkspaceAliasCommand({ deps, argText }: CommandContext): Promise<string> {
  const { workspaces } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'
  const tokens = argText.trim().split(/\s+/).filter(Boolean)
  return handleWorkspaceAliasOp(workspaces, ['alias', ...tokens])
}

async function handleWorkspaceMergeCommand({ deps, argText }: CommandContext): Promise<string> {
  const { workspaces, memory, affect } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'
  const tokens = argText.trim().split(/\s+/).filter(Boolean)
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

async function handleWorkspaceDeleteCommand({ deps, argText }: CommandContext): Promise<string> {
  const { workspaces, memory, affect } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'
  const rawScope = argText.trim().split(/\s+/)[0]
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

async function handleWorkspaceCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { workspaces } = deps
  if (!workspaces) return '工作区配置管理器尚未初始化。'

  const { operation, tokens } = parseSubcommandArgs(argText, 'status')

  if (
    operation === 'list' ||
    operation === 'alias' ||
    operation === 'merge' ||
    operation === 'delete' ||
    operation === 'del' ||
    operation === 'rm'
  ) {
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
    `- 互动与记忆：贴表情 ${resolved.chat.allowModelReactions ? '开' : '关'} | 表情包 ${resolved.chat.allowModelStickers ? '开' : '关'} | 全局记忆晋升 ${resolved.memory.globalPromotionEnabled ? '开' : '关'}${formatOverrideTag('memory.globalPromotionEnabled')}`,
    '用法：lg ws <status|list|set <prob|tick|profile|idle|cold|presence|affect|chat|...> <值>|unset <项>|reset>',
  ].join('\n')
}

async function handleMoodCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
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
    `- 频率调制倍率：×${view.frequencyMultiplier}（情绪强度系数 ${effectiveAffectConfig.frequencyImpactStrength}）`,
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

async function handleModeCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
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

async function handleModelsCommand({ deps }: CommandContext): Promise<string> {
  try {
    const models = await deps.driver.listModels({ forceRefresh: true })
    if (models.length === 0) {
      return 'agy models 未返回模型列表，请检查 agy-cli 是否已完成登录认证。'
    }
    return [
      `原生 agy-cli 可用模型 (${models.length})：`,
      ...models.slice(0, MAX_MODELS_DISPLAY).map((model) => `- ${model.id}  (${model.label})`),
    ].join('\n')
  } catch (error) {
    return `获取 agy 模型失败：${error instanceof Error ? error.message : String(error)}`
  }
}

async function handlePersonaCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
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
    // Only clear persona overrides so per-group style overrides remain intact.
    workspaces.unsetGroupOverrideField(scopeId, 'persona')
    await workspaces.flush()
    return '已恢复当前群聊为默认全局人设。'
  }

  if (runtime.filePresets.has(target) || target in BUILTIN_PERSONA_PRESETS) {
    // Clear any stale custom persona fields (e.g. previous inline description) before applying preset.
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

async function handleStyleCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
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

async function handleLoreCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { lorebook } = deps
  const { operation, restText } = parseSubcommandArgs(argText, 'list')

  if (operation === 'list') {
    const allBooks = lorebook.listBooks()
    const activeBookIds = new Set(lorebook.getActiveBooksForScope(scopeId).map((book) => book.id))
    if (allBooks.length === 0) {
      return '当前未加载任何世界书。可将 SillyTavern 导出的 JSON 放入 lorebooks 目录后执行 `lg lore reload`。'
    }
    return [
      `已加载世界书 (${allBooks.length})：`,
      ...allBooks.map(
        (book) =>
          `- ${book.id} (${book.name}, ${book.entries} 词条) ${activeBookIds.has(book.id) ? '[本群已挂载]' : '[未挂载]'}`,
      ),
    ].join('\n')
  }

  if (operation === 'reload') {
    return '重载全局世界书属于 Bot 拥有者独立指令，请使用 `lg lore reload` 或 `lg.lore.reload`。'
  }

  if (operation === 'mount' && restText) {
    return lorebook.mountForGroup(scopeId, restText)
      ? `已在本群挂载世界书：${restText}`
      : `未找到世界书 ID：${restText}`
  }

  if (operation === 'unmount' && restText) {
    return lorebook.unmountForGroup(scopeId, restText)
      ? `已在本群卸载世界书：${restText}`
      : `本群未单独挂载该世界书：${restText}`
  }

  if (operation === 'test' && restText) {
    const scanResult = lorebook.scan({ messages: [restText], scopeId, dryRun: true })
    if (scanResult.activated.length === 0) return '测试文本未触发任何世界书词条。'
    return [
      `触发 ${scanResult.activated.length} 条词条（估算 ${scanResult.totalTokens} tokens）：`,
      ...scanResult.activated.map(
        (match) =>
          `- [${match.matchedBy}|${match.entry.position}|order:${match.entry.order}] ${match.entry.comment}`,
      ),
    ].join('\n')
  }

  return '用法：lg lore <list|reload|mount <id>|unmount <id>|test <测试文本>>'
}

async function handleGlobalMemoryOp(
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
          .map(
            (profile) =>
              `QQ:${profile.userId}${profile.displayName && profile.displayName !== profile.userId ? `(${profile.displayName})` : ''}[熟悉度${Math.round(profile.familiarity)}]`,
          )
          .join('、')}`,
      )
    }
    return lines.join('\n')
  }

  if ((operation === 'add' || operation === 'remember') && restText) {
    const canonicalUserId = getCanonicalUserId(session, runtime)
    const createdNode = await memory.addGlobalMemory({
      summary: restText,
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

  return '用法：lg memory global <list|add <内容>|pin <id>|forget <id>>'
}

async function handleMemoryCommand(context: CommandContext): Promise<string> {
  const { deps, session, scopeId, argText } = context
  const { memory, runtime } = deps
  const { operation, restText } = parseSubcommandArgs(argText, 'stats')

  if (operation === 'stats') {
    const [groupStats, globalStats] = await Promise.all([
      memory.getStats(scopeId),
      memory.getGlobalStats(),
    ])
    return [
      `[当前群工作区记忆统计 (${scopeId})]`,
      `- 短期工作记忆：${groupStats.workingMessages} 条（待提炼 ${groupStats.unconsolidated} 条）`,
      `- 本群活跃记忆：${groupStats.totalActive} 条（清晰 ${groupStats.vivid} / 模糊 ${groupStats.hazy} / 沉睡 ${groupStats.dormant} / 永久固定 ${groupStats.pinned}）`,
      `- 已自然遗忘归档：${groupStats.archived} 条 | 群友档案：${groupStats.profiles} 份 | 群梗文化：${groupStats.cultureNotes} 条`,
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
    return [
      `[群友印象：QQ:${profile.userId}]`,
      `- 用户昵称：${profile.userNick || '（未知）'} | 群昵称：${profile.groupNick || '（无）'}${profile.aliases.length > 0 ? ` | 曾用名：${profile.aliases.join('、')}` : ''}`,
      `- 熟悉度：${profile.familiarity}/100 | 互动次数：${profile.interactionCount}`,
      `- 性格印象：${profile.traits.join('、') || '暂无'}`,
      `- 兴趣偏好：${profile.interests.join('、') || '暂无'}`,
      `- 已知信息：${profile.notableFacts.join('；') || '暂无'}`,
    ].join('\n')
  }

  return '用法：lg memory <stats|list|search <词>|remember <内容>|pin <id>|forget <id>|consolidate|sweep|profile [uid]>'
}

async function handleStickerCommand({ deps, argText }: CommandContext): Promise<string> {
  const { stickers } = deps
  if (!stickers) return '表情包库尚未初始化。'

  const { operation } = parseSubcommandArgs(argText, 'list')
  if (operation === 'list') {
    const stickerList = await stickers.list()
    if (stickerList.length === 0) {
      return '当前表情包库为空。可在 WebUI「LuckyGemini 工作台 -> 互动与表情包」中上传，或开启自动收集。'
    }
    return [
      `表情包库共 ${stickerList.length} 张（前 ${MAX_STICKERS_DISPLAY} 张）：`,
      ...stickerList
        .slice(0, MAX_STICKERS_DISPLAY)
        .map(
          (sticker) =>
            `- [${sticker.id}] ${sticker.name} (${sticker.emotion}) 标签:${sticker.tags.join('/') || '无'} 使用:${sticker.usageCount}次`,
        ),
    ].join('\n')
  }
  if (operation === 'del' || operation === 'delete' || operation === 'rm') {
    return '删除表情包属于 Bot 拥有者独立指令，请使用 `lg sticker del <id>` 或 `lg.sticker.del`。'
  }
  return '用法：lg sticker list（删除请使用 lg sticker del <id>）'
}

async function handleBackupCommand({ deps, argText }: CommandContext): Promise<string> {
  if (!deps.getDataDir || !deps.stickers) {
    return '当前环境未启用本地备份目录，请通过 WebUI 工作台「迁移与备份」页面导出。'
  }
  const migrationDeps = {
    runtime: deps.runtime,
    memory: deps.memory,
    stickers: deps.stickers,
    workspaces: deps.workspaces,
    affect: deps.affect,
    presence: deps.presence,
    getDataDir: deps.getDataDir,
    reloadAssets: deps.reloadAssets,
  }
  const { operation } = parseSubcommandArgs(argText, 'create')
  if (operation === 'list' || operation === 'ls') {
    const backups = await listLocalBackups(migrationDeps)
    if (backups.length === 0) {
      return '暂无本地迁移包快照。发送 `lg backup` 可立即生成一份备份，或在 WebUI 工作台一键导出。'
    }
    return [
      `本地迁移快照共 ${backups.length} 份（最新在前）：`,
      ...backups.map((item) => {
        const kb = Math.max(1, Math.round(item.sizeBytes / 1024))
        return `- ${item.filename} (${kb} KB · ${new Date(item.modifiedAt).toLocaleString()})`
      }),
    ].join('\n')
  }

  const snapshot = await saveLocalBackupSnapshot(migrationDeps, {
    includeSecrets: false,
    includeStickers: true,
    compress: true,
  })
  const kb = Math.max(1, Math.round(snapshot.sizeBytes / 1024))
  return [
    `已一键导出迁移包快照：${snapshot.filename} (${kb} KB)`,
    `- 记忆：全局 ${snapshot.counts.globalMemories} 条 / ${snapshot.counts.groupMemories} 个群共 ${snapshot.counts.totalActiveMemories} 条 / ${snapshot.counts.totalProfiles} 份群友档案`,
    `- 配置与资产：${snapshot.counts.workspaceOverrides} 个群覆写 · ${snapshot.counts.personaFiles} 个人设文件 · ${snapshot.counts.lorebookFiles} 本世界书 · ${snapshot.counts.stickers} 张表情包`,
    '可在 WebUI 工作台「迁移与备份」中下载该文件并导入到其他设备。',
  ].join('\n')
}

async function handleBilibiliCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { bilibiliCache, runtime, workspaces } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const { operation } = parseSubcommandArgs(argText, 'status')
  const effectiveCfg = workspaces ? workspaces.resolveBilibili(scopeId) : runtime.config.bilibili

  if (operation === 'status') {
    const [stats, scopeVideos] = await Promise.all([
      bilibiliCache.getStats(),
      bilibiliCache.listCachedVideos(scopeId),
    ])
    const mb = (stats.totalBytes / (1024 * 1024)).toFixed(1)
    return [
      '[B 站视频解析缓存状态]',
      `- 当前群开关：${effectiveCfg.enabled ? '已开启' : '已关闭'}（全局：${runtime.config.bilibili.enabled ? '开启' : '关闭'}）`,
      `- 清晰度上限：最高 ${effectiveCfg.maxQuality}P | 保留时长：${effectiveCfg.cacheTtlDays} 天 | 单视频上限：${effectiveCfg.maxVideoSizeMb} MB / ${effectiveCfg.maxVideoDurationMinutes || '不限'} 分钟`,
      `- 全局缓存：${stats.count} 个视频，共 ${mb} MB（总上限 ${effectiveCfg.maxCacheSizeMb} MB）`,
      `- 本群可见缓存：${scopeVideos.length} 个（发送 \`lg bili list\` 查看详情，\`lg ws set bilibili on|off\` 可单独开关本群）`,
    ].join('\n')
  }

  if (operation === 'all' || operation === 'prune' || operation === 'clear') {
    return '全局 B 站缓存查看与清理属于 Bot 拥有者独立指令，请使用 `lg bili <all|prune|clear>` 或 `lg.bili.<操作>`。'
  }

  if (operation === 'list' || operation === 'ls') {
    const videos = await bilibiliCache.listCachedVideos(scopeId)
    if (videos.length === 0) {
      return '本群暂无缓存的 B 站视频。'
    }
    return [
      `本群已缓存 B 站视频（共 ${videos.length} 个）：`,
      ...videos.slice(0, 12).map((item) => {
        const mb = (item.sizeBytes / (1024 * 1024)).toFixed(1)
        const remainHours = Math.max(0, Math.round((item.expiresAt - Date.now()) / 3_600_000))
        return `- ${formatBilibiliVideoSummary(item)} | ${mb} MB | 剩余 ${remainHours}h`
      }),
    ].join('\n')
  }

  return '用法：lg bili <status|list>（全局操作请使用 lg bili <all|prune|clear>）'
}

async function handleBilibiliAllCommand({ deps }: CommandContext): Promise<string> {
  const { bilibiliCache } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const videos = await bilibiliCache.listCachedVideos(undefined)
  if (videos.length === 0) return '全局暂无缓存的 B 站视频。'
  return [
    `全局已缓存 B 站视频（共 ${videos.length} 个）：`,
    ...videos.slice(0, 12).map((item) => {
      const mb = (item.sizeBytes / (1024 * 1024)).toFixed(1)
      const remainHours = Math.max(0, Math.round((item.expiresAt - Date.now()) / 3_600_000))
      return `- ${formatBilibiliVideoSummary(item)} | ${mb} MB | 剩余 ${remainHours}h`
    }),
  ].join('\n')
}

async function handleBilibiliPruneCommand({ deps }: CommandContext): Promise<string> {
  const { bilibiliCache } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const result = await bilibiliCache.pruneExpired()
  const freedMb = (result.freedBytes / (1024 * 1024)).toFixed(1)
  return `已清理过期/失效的 B 站视频缓存：移除 ${result.removedCount} 项，释放 ${freedMb} MB。`
}

async function handleBilibiliClearCommand({ deps }: CommandContext): Promise<string> {
  const { bilibiliCache } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const result = await bilibiliCache.clearAll()
  const freedMb = (result.freedBytes / (1024 * 1024)).toFixed(1)
  return `已清空全部 B 站视频缓存：移除 ${result.removedCount} 项，释放 ${freedMb} MB。`
}

async function handleMoodGlobalSetCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const { affect } = deps
  if (!affect) return '心情与兴趣系统尚未初始化。'
  const tokens = argText.trim().split(/\s+/).filter(Boolean)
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

async function handleMoodGlobalResetCommand({ deps }: CommandContext): Promise<string> {
  const { affect } = deps
  if (!affect) return '心情与兴趣系统尚未初始化。'
  const view = await affect.resetAll(undefined)
  return `已将全局及所有群聊的心情与兴趣重置为基准值（心情 ${view.globalMood} / 兴趣 ${view.globalInterest}）。`
}

async function handleMoodGlobalCommand(context: CommandContext): Promise<string> {
  const { operation, restText } = parseSubcommandArgs(context.argText, 'status')
  if (operation === 'set') {
    return handleMoodGlobalSetCommand({ ...context, argText: restText })
  }
  if (operation === 'reset') {
    return handleMoodGlobalResetCommand(context)
  }
  return '用法：lg mood global <set <心情> [兴趣]|reset>'
}

async function handleLoreReloadCommand({ deps }: CommandContext): Promise<string> {
  const counts = await deps.reloadAssets()
  return `热重载完成：已加载 ${counts.lorebooks} 本世界书、${counts.presets} 份外部人设预设。`
}

async function handleMemoryPromoteCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
  const targetId = argText.trim()
  if (!targetId) return '用法：lg memory promote <记忆id>'
  const promoted = await deps.memory.promoteMemoryToGlobal(scopeId, targetId, 'manual')
  if (!promoted) return `未在当前群工作区找到记忆 ID：${targetId}`
  await deps.memory.flushAll()
  return `已将本群记忆 ${targetId} 上升至全局记忆工作区 [${promoted.id}]：${promoted.summary}`
}

async function handleStickerDeleteCommand({ deps, argText }: CommandContext): Promise<string> {
  if (!deps.stickers) return '表情包库尚未初始化。'
  const targetId = argText.trim()
  if (!targetId) return '用法：lg sticker del <id>'
  const isRemoved = await deps.stickers.remove(targetId)
  return isRemoved ? `已删除表情包 ${targetId}。` : `未找到表情包 ${targetId}。`
}

async function handleResetCommand({ deps, scopeId }: CommandContext): Promise<string> {
  await deps.memory.clearWorkingBuffer(scopeId)
  return '已清空当前群短期工作记忆缓冲（长期记忆与群友档案已保留）。'
}

function decodePlainCommandArg(raw?: string): string {
  if (!raw) return ''
  try {
    return h
      .parse(raw)
      .map((element) => {
        if (element.type === 'text') return String(element.attrs?.content ?? '')
        if (element.type === 'at' && element.attrs?.id) return `@${String(element.attrs.id)}`
        return element.toString(true)
      })
      .join('')
      .trim()
  } catch {
    return raw.trim()
  }
}

function isCommandSessionAllowed(
  session: Session,
  scopeId: string,
  deps: LuckyGeminiCommandDeps,
): boolean {
  const chatCfg = deps.runtime.config.chat
  if (!isBotAllowedByConfig(session, chatCfg)) return false
  if (session.isDirect) return true

  const rawGroupId = session.guildId || session.channelId
  const canonicalGroupId = extractCanonicalGroupId(scopeId, rawGroupId)
  return isGroupAllowedForScope(canonicalGroupId, rawGroupId, chatCfg)
}

function registerGuardedCommand(
  deps: LuckyGeminiCommandDeps,
  spec: {
    def: string
    description: string
    config: CommandConfig
    aliases?: string[]
    handler: SubcommandHandler
  },
): void {
  const cmd = deps.ctx.command(spec.def, spec.description, spec.config)
  if (spec.aliases?.length) {
    cmd.alias(...spec.aliases)
  }
  cmd.action(async ({ session }, rawArg?: string) => {
    const scopeId = resolveSessionScopeId(session, deps.runtime)
    if (!isCommandSessionAllowed(session, scopeId, deps)) {
      return undefined
    }
    const argText = decodePlainCommandArg(typeof rawArg === 'string' ? rawArg : '')
    const output = await spec.handler({ deps, session, scopeId, argText })
    // Always wrap string replies in `h.text(...)` so Satori never XML-parses user-controlled text into elements.
    return output ? h.text(output) : undefined
  })
}

/**
 * Registers the `lg` command suite with native LLBot `CommandService` authority tiers
 * (`everyone` / `admin` / `owner`) so every command can be managed centrally in LLBot's
 * unified command permission console while preserving `/lg ...` compatibility via aliases.
 */
export function registerLuckyGeminiCommands(deps: LuckyGeminiCommandDeps): void {
  // ── Public diagnostic & help entrypoint (everyone) ──
  registerGuardedCommand(deps, {
    def: 'lg [topic:string]',
    description: '查看 LuckyGemini 状态与指令帮助',
    config: { authority: 'everyone' },
    handler: async (context) => {
      const topic = (context.argText || 'status').trim().toLowerCase()
      if (topic === 'status') return handleStatusCommand(context)
      if (topic === 'help' || topic === 'h') return handleHelpCommand()
      return `未知指令 "${topic}"，发送 \`lg help\` 查看帮助。`
    },
  })

  // ── Per-group management commands (default: group admin / owner; overridable in LLBot console) ──
  registerGuardedCommand(deps, {
    def: 'lg.ws [arg:text]',
    description: '管理当前群工作区配置 (status|set|unset|reset)',
    config: { authority: 'admin' },
    aliases: ['lg ws', 'lg workspace', 'lg group'],
    handler: handleWorkspaceCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.mode [arg:text]',
    description: '查看或切换当前群潜水/活跃水群状态',
    config: { authority: 'admin' },
    aliases: ['lg mode', 'lg state', 'lg presence'],
    handler: handleModeCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.mood [arg:text]',
    description: '查看、反思或调整当前群心情与发言兴趣',
    config: { authority: 'admin' },
    aliases: ['lg mood', 'lg affect', 'lg interest'],
    handler: handleMoodCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.persona [arg:text]',
    description: '查看或切换当前群人设',
    config: { authority: 'admin' },
    aliases: ['lg persona'],
    handler: handlePersonaCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.style [arg:text]',
    description: '查看或切换当前群语言风格',
    config: { authority: 'admin' },
    aliases: ['lg style'],
    handler: handleStyleCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.lore [arg:text]',
    description: '管理当前群世界书挂载与触发测试',
    config: { authority: 'admin' },
    aliases: ['lg lore'],
    handler: handleLoreCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.memory [arg:text]',
    description: '管理当前群工作区记忆与群友档案',
    config: { authority: 'admin' },
    aliases: ['lg memory', 'lg mem'],
    handler: handleMemoryCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.bili [arg:text]',
    description: '查看当前群 B 站视频解析缓存',
    config: { authority: 'admin' },
    aliases: ['lg bili', 'lg bilibili'],
    handler: handleBilibiliCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.sticker [arg:text]',
    description: '查看表情包库列表',
    config: { authority: 'admin' },
    aliases: ['lg sticker', 'lg stickers'],
    handler: handleStickerCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.reset',
    description: '清空当前群短期工作记忆缓冲',
    config: { authority: 'admin' },
    aliases: ['lg reset'],
    handler: handleResetCommand,
  })

  // ── Cross-group / global / high-privilege commands (default: Bot owner; overridable in LLBot console) ──
  registerGuardedCommand(deps, {
    def: 'lg.models',
    description: '实时拉取原生 agy-cli 可用模型列表',
    config: { authority: 'owner', cooldown: 3_000 },
    aliases: ['lg models'],
    handler: handleModelsCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.backup [arg:text]',
    description: '一键导出或查看本机全量迁移快照',
    config: { authority: 'owner', cooldown: 5_000 },
    aliases: ['lg backup', 'lg export'],
    handler: handleBackupCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.ws.list',
    description: '列出所有独立覆写配置的群工作区',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws list', 'lg workspace list', 'lg group list'],
    handler: handleWorkspaceListCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.ws.alias [arg:text]',
    description: '管理跨平台会话归并别名',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws alias', 'lg workspace alias', 'lg group alias'],
    handler: handleWorkspaceAliasCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.ws.merge [arg:text]',
    description: '跨群合并工作区记忆与档案并绑定别名',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws merge', 'lg workspace merge', 'lg group merge'],
    handler: handleWorkspaceMergeCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.ws.delete [arg:text]',
    description: '删除指定群工作区记忆与状态',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws delete', 'lg ws del', 'lg ws rm', 'lg workspace delete', 'lg group delete'],
    handler: handleWorkspaceDeleteCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.mood.global [arg:text]',
    description: '调节或重置全局心境与兴致',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg mood global', 'lg affect global'],
    handler: handleMoodGlobalCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.mood.global.set [arg:text]',
    description: '手动设置全局心境与兴致',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg mood set global', 'lg affect set global'],
    handler: handleMoodGlobalSetCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.mood.global.reset',
    description: '重置全局及全部群聊心境与兴致',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg mood reset global', 'lg mood reset all', 'lg affect reset global'],
    handler: handleMoodGlobalResetCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.lore.reload',
    description: '热重载全局世界书与人设预设文件',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg lore reload'],
    handler: handleLoreReloadCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.memory.global [arg:text]',
    description: '管理全局跨群记忆工作区',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg memory global', 'lg mem global'],
    handler: (context) => handleGlobalMemoryOp(context, context.argText),
  })

  registerGuardedCommand(deps, {
    def: 'lg.memory.promote [arg:text]',
    description: '手动将本群记忆晋升至全局记忆工作区',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg memory promote', 'lg mem promote'],
    handler: handleMemoryPromoteCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.sticker.del [arg:text]',
    description: '从表情包库删除指定表情',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg sticker del', 'lg sticker delete', 'lg sticker rm', 'lg stickers del', 'lg stickers delete', 'lg stickers rm'],
    handler: handleStickerDeleteCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.bili.all',
    description: '列出全局全部已缓存的 B 站视频',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg bili all', 'lg bilibili all'],
    handler: handleBilibiliAllCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.bili.prune',
    description: '清理过期或失效的 B 站视频缓存',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg bili prune', 'lg bilibili prune'],
    handler: handleBilibiliPruneCommand,
  })

  registerGuardedCommand(deps, {
    def: 'lg.bili.clear',
    description: '清空全部 B 站视频缓存',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg bili clear', 'lg bilibili clear'],
    handler: handleBilibiliClearCommand,
  })
}
