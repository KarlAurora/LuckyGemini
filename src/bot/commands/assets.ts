import {
  formatBilibiliVideoSummary,
  type BilibiliCachedVideo,
} from '../../media/bilibili.js'
import { listLocalBackups, saveLocalBackupSnapshot } from '../../migration/manager.js'
import { BYTES_PER_KB, BYTES_PER_MB, MS_PER_HOUR } from '../../utils/math.js'
import { formatErrorMessage } from '../../utils/text.js'
import { resolveEffectivePersonaAndStyle } from '../session-scope.js'
import { parseSubcommandArgs, type CommandContext } from './types.js'

const MAX_OVERRIDE_KEYS_PREVIEW = 6
const MAX_MODELS_DISPLAY = 20
const MAX_STICKERS_DISPLAY = 15
const MAX_BILIBILI_VIDEOS_DISPLAY = 12

function formatBilibiliVideoList(header: string, videos: BilibiliCachedVideo[]): string {
  return [
    `${header}（共 ${videos.length} 个）：`,
    ...videos.slice(0, MAX_BILIBILI_VIDEOS_DISPLAY).map((item) => {
      const mb = (item.sizeBytes / BYTES_PER_MB).toFixed(1)
      const remainHours = Math.max(0, Math.round((item.expiresAt - Date.now()) / MS_PER_HOUR))
      return `- ${formatBilibiliVideoSummary(item)} | ${mb} MB | 剩余 ${remainHours}h`
    }),
  ].join('\n')
}

/** Handles `lg help`. */
export function handleHelpCommand(): string {
  return [
    'LuckyGemini 指令一览（所有指令权限均可在 LLBot 控制台「指令管理」中统一调整）：',
    '[所有人可用]',
    '- lg / lg status：查看 AGY 服务、群工作区配置、水群状态、心境与兴趣、世界书与记忆状态',
    '- lg help：查看本帮助说明',
    '[群管理员 / Bot 拥有者默认可用]',
    '- lg ws [status|set <项> <值>|unset <项>|reset]：管理本群工作区独立活跃度/互动配置',
    '- lg mode [status|active|lurk|scan]：查看或切换当前群潜水/活跃水群状态，或手动触发窥屏扫描',
    '- lg mood [status|reflect|set <心情> <兴趣>|reset]：查看/调整当前群心情与兴趣，或触发离线记忆回顾',
    '- lg affinity [rank|show [uid]|set <uid> <0-100>|add <uid> <±值>|reset <uid>]：查看/调整当前群成员好感度与关系阶段',
    '- lg persona [预设名|reset]：查看或切换当前群人设（持久化到群工作区）',
    '- lg style [风格名|reset]：查看或切换当前群语言风格（持久化到群工作区）',
    '- lg lore <list|mount|unmount|test> [参数]：管理本群世界书挂载与测试',
    '- lg memory <stats|list|search|remember|pin|forget|consolidate|sweep|profile> [参数]：管理当前群工作区记忆',
    '- lg bili [status|list]：查看本群 B 站视频解析缓存',
    '- lg sticker [list]：查看表情包库',
    '- lg reset：清空当前群短期工作缓冲（保留长期记忆）',
    '[仅 Bot 拥有者默认可用（跨群/全局操作）]',
    '- lg ws <list|alias|merge|delete>：跨群工作区列表、别名归并、合并与删除',
    '- lg memory <global [list|audit|prune|add|pin|forget]|promote <id> [--force]>：管理全局跨群记忆、隐私体检清理与记忆晋升',
    '- lg mood <set global|reset global>：全局心境与兴致调节/重置',
    '- lg lore reload / lg models / lg backup [list] / lg sticker del <id> / lg bili <all|prune|clear>',
  ].join('\n')
}

/** Handles `lg status`. */
export async function handleStatusCommand({ deps, scopeId }: CommandContext): Promise<string> {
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
    : '- 群工作区配置：未启用'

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
    ? `- B站视频解析：已启用（最高 ${runtime.config.bilibili.maxQuality}P / 缓存 ${runtime.config.bilibili.cacheTtlDays} 天${biliStats ? ` / 已缓存 ${biliStats.count} 个, ${(biliStats.totalBytes / BYTES_PER_MB).toFixed(1)} MB` : ''}）`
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

/** Handles `lg models` (owner). */
export async function handleModelsCommand({ deps }: CommandContext): Promise<string> {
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
    return `获取 agy 模型失败：${formatErrorMessage(error)}`
  }
}

/** Handles `lg lore <list|mount|unmount|test>`. */
export async function handleLoreCommand({ deps, scopeId, argText }: CommandContext): Promise<string> {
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

/** Handles `lg lore reload` (owner). */
export async function handleLoreReloadCommand({ deps }: CommandContext): Promise<string> {
  const counts = await deps.reloadAssets()
  return `热重载完成：已加载 ${counts.lorebooks} 本世界书、${counts.presets} 份外部人设预设。`
}

/** Handles `lg sticker [list]`. */
export async function handleStickerCommand({ deps, argText }: CommandContext): Promise<string> {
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

/** Handles `lg sticker del <id>` (owner). */
export async function handleStickerDeleteCommand({ deps, argText }: CommandContext): Promise<string> {
  if (!deps.stickers) return '表情包库尚未初始化。'
  const targetId = argText.trim()
  if (!targetId) return '用法：lg sticker del <id>'
  const isRemoved = await deps.stickers.remove(targetId)
  return isRemoved ? `已删除表情包 ${targetId}。` : `未找到表情包 ${targetId}。`
}

/** Handles `lg backup [list]` (owner). */
export async function handleBackupCommand({ deps, argText }: CommandContext): Promise<string> {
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
        const kb = Math.max(1, Math.round(item.sizeBytes / BYTES_PER_KB))
        return `- ${item.filename} (${kb} KB · ${new Date(item.modifiedAt).toLocaleString()})`
      }),
    ].join('\n')
  }

  const snapshot = await saveLocalBackupSnapshot(migrationDeps, {
    includeSecrets: false,
    includeStickers: true,
    compress: true,
  })
  const kb = Math.max(1, Math.round(snapshot.sizeBytes / BYTES_PER_KB))
  return [
    `已一键导出迁移包快照：${snapshot.filename} (${kb} KB)`,
    `- 记忆：全局 ${snapshot.counts.globalMemories} 条 / ${snapshot.counts.groupMemories} 个群共 ${snapshot.counts.totalActiveMemories} 条 / ${snapshot.counts.totalProfiles} 份群友档案`,
    `- 配置与资产：${snapshot.counts.workspaceOverrides} 个群覆写 · ${snapshot.counts.personaFiles} 个人设文件 · ${snapshot.counts.lorebookFiles} 本世界书 · ${snapshot.counts.stickers} 张表情包`,
    '可在 WebUI 工作台「迁移与备份」中下载该文件并导入到其他设备。',
  ].join('\n')
}

/** Handles `lg bili [status|list]`. */
export async function handleBilibiliCommand({
  deps,
  scopeId,
  argText,
}: CommandContext): Promise<string> {
  const { bilibiliCache, runtime, workspaces } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const { operation } = parseSubcommandArgs(argText, 'status')
  const effectiveCfg = workspaces ? workspaces.resolveBilibili(scopeId) : runtime.config.bilibili

  if (operation === 'status') {
    const [stats, scopeVideos] = await Promise.all([
      bilibiliCache.getStats(),
      bilibiliCache.listCachedVideos(scopeId),
    ])
    const mb = (stats.totalBytes / BYTES_PER_MB).toFixed(1)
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
    return videos.length === 0
      ? '本群暂无缓存的 B 站视频。'
      : formatBilibiliVideoList('本群已缓存 B 站视频', videos)
  }

  return '用法：lg bili <status|list>（全局操作请使用 lg bili <all|prune|clear>）'
}

/** Handles `lg bili all` (owner). */
export async function handleBilibiliAllCommand({ deps }: CommandContext): Promise<string> {
  const { bilibiliCache } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const videos = await bilibiliCache.listCachedVideos(undefined)
  return videos.length === 0
    ? '全局暂无缓存的 B 站视频。'
    : formatBilibiliVideoList('全局已缓存 B 站视频', videos)
}

/** Handles `lg bili prune` (owner). */
export async function handleBilibiliPruneCommand({ deps }: CommandContext): Promise<string> {
  const { bilibiliCache } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const result = await bilibiliCache.pruneExpired()
  return `已清理过期/失效的 B 站视频缓存：移除 ${result.removedCount} 项，释放 ${(result.freedBytes / BYTES_PER_MB).toFixed(1)} MB。`
}

/** Handles `lg bili clear` (owner). */
export async function handleBilibiliClearCommand({ deps }: CommandContext): Promise<string> {
  const { bilibiliCache } = deps
  if (!bilibiliCache) return 'B 站视频缓存服务未初始化。'
  const result = await bilibiliCache.clearAll()
  return `已清空全部 B 站视频缓存：移除 ${result.removedCount} 项，释放 ${(result.freedBytes / BYTES_PER_MB).toFixed(1)} MB。`
}
