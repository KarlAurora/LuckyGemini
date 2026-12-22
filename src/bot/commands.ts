import { handleAffinityCommand } from './commands/affinity.js'
import {
  handleBackupCommand,
  handleBilibiliAllCommand,
  handleBilibiliClearCommand,
  handleBilibiliCommand,
  handleBilibiliPruneCommand,
  handleHelpCommand,
  handleLoreCommand,
  handleLoreReloadCommand,
  handleModelsCommand,
  handleStatusCommand,
  handleStickerCommand,
  handleStickerDeleteCommand,
} from './commands/assets.js'
import {
  handleGlobalMemoryOp,
  handleMemoryCommand,
  handleMemoryPromoteCommand,
  handleResetCommand,
} from './commands/memory.js'
import {
  handleModeCommand,
  handleMoodCommand,
  handleMoodGlobalCommand,
  handleMoodGlobalResetCommand,
  handleMoodGlobalSetCommand,
  handlePersonaCommand,
  handleStyleCommand,
} from './commands/mood-mode.js'
import {
  registerGuardedCommand,
  type GuardedCommandSpec,
  type LuckyGeminiCommandDeps,
} from './commands/types.js'
import {
  handleWorkspaceAliasCommand,
  handleWorkspaceCommand,
  handleWorkspaceDeleteCommand,
  handleWorkspaceListCommand,
  handleWorkspaceMergeCommand,
} from './commands/workspace.js'

export type { LuckyGeminiCommandDeps }

const MODELS_COMMAND_COOLDOWN_MS = 3_000
const BACKUP_COMMAND_COOLDOWN_MS = 5_000

const COMMAND_SPECS: readonly GuardedCommandSpec[] = [
  // Public diagnostic & help entrypoint (everyone)
  {
    def: 'lg [topic:string]',
    description: '查看 LuckyGemini 状态与指令帮助',
    config: { authority: 'everyone' },
    handler: async (context) => {
      const topic = (context.argText || 'status').trim().toLowerCase()
      if (topic === 'status') return handleStatusCommand(context)
      if (topic === 'help' || topic === 'h') return handleHelpCommand()
      return `未知指令 "${topic}"，发送 \`lg help\` 查看帮助。`
    },
  },
  // Per-group management commands (default: group admin / owner)
  {
    def: 'lg.ws [arg:text]',
    description: '管理当前群工作区配置 (status|set|unset|reset)',
    config: { authority: 'admin' },
    aliases: ['lg ws', 'lg workspace', 'lg group'],
    handler: handleWorkspaceCommand,
  },
  {
    def: 'lg.mode [arg:text]',
    description: '查看或切换当前群潜水/活跃水群状态',
    config: { authority: 'admin' },
    aliases: ['lg mode', 'lg state', 'lg presence'],
    handler: handleModeCommand,
  },
  {
    def: 'lg.mood [arg:text]',
    description: '查看、反思或调整当前群心情与发言兴趣',
    config: { authority: 'admin' },
    aliases: ['lg mood', 'lg affect', 'lg interest'],
    handler: handleMoodCommand,
  },
  {
    def: 'lg.affinity [arg:text]',
    description: '查看或调整当前群成员好感度与关系阶段',
    config: { authority: 'admin' },
    aliases: ['lg affinity', 'lg favor', 'lg bond', 'lg 好感'],
    handler: handleAffinityCommand,
  },
  {
    def: 'lg.persona [arg:text]',
    description: '查看或切换当前群人设',
    config: { authority: 'admin' },
    aliases: ['lg persona'],
    handler: handlePersonaCommand,
  },
  {
    def: 'lg.style [arg:text]',
    description: '查看或切换当前群语言风格',
    config: { authority: 'admin' },
    aliases: ['lg style'],
    handler: handleStyleCommand,
  },
  {
    def: 'lg.lore [arg:text]',
    description: '管理当前群世界书挂载与触发测试',
    config: { authority: 'admin' },
    aliases: ['lg lore'],
    handler: handleLoreCommand,
  },
  {
    def: 'lg.memory [arg:text]',
    description: '管理当前群工作区记忆与群友档案',
    config: { authority: 'admin' },
    aliases: ['lg memory', 'lg mem'],
    handler: handleMemoryCommand,
  },
  {
    def: 'lg.bili [arg:text]',
    description: '查看当前群 B 站视频解析缓存',
    config: { authority: 'admin' },
    aliases: ['lg bili', 'lg bilibili'],
    handler: handleBilibiliCommand,
  },
  {
    def: 'lg.sticker [arg:text]',
    description: '查看表情包库列表',
    config: { authority: 'admin' },
    aliases: ['lg sticker', 'lg stickers'],
    handler: handleStickerCommand,
  },
  {
    def: 'lg.reset',
    description: '清空当前群短期工作记忆缓冲',
    config: { authority: 'admin' },
    aliases: ['lg reset'],
    handler: handleResetCommand,
  },
  // Cross-group / global / high-privilege commands (default: Bot owner)
  {
    def: 'lg.models',
    description: '实时拉取原生 agy-cli 可用模型列表',
    config: { authority: 'owner', cooldown: MODELS_COMMAND_COOLDOWN_MS },
    aliases: ['lg models'],
    handler: handleModelsCommand,
  },
  {
    def: 'lg.backup [arg:text]',
    description: '一键导出或查看本机全量迁移快照',
    config: { authority: 'owner', cooldown: BACKUP_COMMAND_COOLDOWN_MS },
    aliases: ['lg backup', 'lg export'],
    handler: handleBackupCommand,
  },
  {
    def: 'lg.ws.list',
    description: '列出所有独立覆写配置的群工作区',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws list', 'lg workspace list', 'lg group list'],
    handler: handleWorkspaceListCommand,
  },
  {
    def: 'lg.ws.alias [arg:text]',
    description: '管理跨平台会话归并别名',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws alias', 'lg workspace alias', 'lg group alias'],
    handler: handleWorkspaceAliasCommand,
  },
  {
    def: 'lg.ws.merge [arg:text]',
    description: '跨群合并工作区记忆与档案并绑定别名',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws merge', 'lg workspace merge', 'lg group merge'],
    handler: handleWorkspaceMergeCommand,
  },
  {
    def: 'lg.ws.delete [arg:text]',
    description: '删除指定群工作区记忆与状态',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg ws delete', 'lg ws del', 'lg ws rm', 'lg workspace delete', 'lg group delete'],
    handler: handleWorkspaceDeleteCommand,
  },
  {
    def: 'lg.mood.global [arg:text]',
    description: '调节或重置全局心境与兴致',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg mood global', 'lg affect global'],
    handler: handleMoodGlobalCommand,
  },
  {
    def: 'lg.mood.global.set [arg:text]',
    description: '手动设置全局心境与兴致',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg mood set global', 'lg affect set global'],
    handler: handleMoodGlobalSetCommand,
  },
  {
    def: 'lg.mood.global.reset',
    description: '重置全局及全部群聊心境与兴致',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg mood reset global', 'lg mood reset all', 'lg affect reset global'],
    handler: handleMoodGlobalResetCommand,
  },
  {
    def: 'lg.lore.reload',
    description: '热重载全局世界书与人设预设文件',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg lore reload'],
    handler: handleLoreReloadCommand,
  },
  {
    def: 'lg.memory.global [arg:text]',
    description: '管理全局跨群记忆工作区',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg memory global', 'lg mem global'],
    handler: (context) => handleGlobalMemoryOp(context, context.argText),
  },
  {
    def: 'lg.memory.promote [arg:text]',
    description: '手动将本群记忆晋升至全局记忆工作区',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg memory promote', 'lg mem promote'],
    handler: handleMemoryPromoteCommand,
  },
  {
    def: 'lg.sticker.del [arg:text]',
    description: '从表情包库删除指定表情',
    config: { authority: 'owner', hidden: true },
    aliases: [
      'lg sticker del',
      'lg sticker delete',
      'lg sticker rm',
      'lg stickers del',
      'lg stickers delete',
      'lg stickers rm',
    ],
    handler: handleStickerDeleteCommand,
  },
  {
    def: 'lg.bili.all',
    description: '列出全局全部已缓存的 B 站视频',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg bili all', 'lg bilibili all'],
    handler: handleBilibiliAllCommand,
  },
  {
    def: 'lg.bili.prune',
    description: '清理过期或失效的 B 站视频缓存',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg bili prune', 'lg bilibili prune'],
    handler: handleBilibiliPruneCommand,
  },
  {
    def: 'lg.bili.clear',
    description: '清空全部 B 站视频缓存',
    config: { authority: 'owner', hidden: true },
    aliases: ['lg bili clear', 'lg bilibili clear'],
    handler: handleBilibiliClearCommand,
  },
]

/**
 * Registers the `lg` command suite with native LLBot `CommandService` authority tiers
 * (`everyone` / `admin` / `owner`) while preserving `/lg ...` compatibility via aliases.
 */
export function registerLuckyGeminiCommands(deps: LuckyGeminiCommandDeps): void {
  for (const spec of COMMAND_SPECS) {
    registerGuardedCommand(deps, spec)
  }
}
