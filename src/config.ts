import { Schema } from '@luckylillia/plugin-sdk'
import {
  DEFAULT_AGY_BINARY_PATH,
  DEFAULT_AGY_MAX_CONCURRENCY,
  DEFAULT_AGY_TIMEOUT_MS,
} from './agy/driver.js'
import type { AgyEffort } from './agy/types.js'
import { DEFAULT_AFFECT_CONFIG, type AffectConfig, type ReflectionMode } from './bot/affect.js'
import { DEFAULT_PRESENCE_CONFIG, type CircadianProfile, type PresenceConfig } from './bot/presence.js'
import { DEFAULT_MAX_COLLECTED_STICKERS } from './bot/stickers.js'
import {
  DEFAULT_BILIBILI_CONFIG,
  type BilibiliConfig,
  type BilibiliMaxQuality,
} from './media/bilibili.js'
import { DEFAULT_MEMORY_CONFIG } from './memory/manager.js'
import { DEFAULT_PERSONA, DEFAULT_STYLE } from './persona/presets.js'
import type { DialogueExample, VerbosityLevel } from './persona/types.js'

/** WebUI-configured inline lorebook entry stored inside plugin config. */
export interface InlineLoreEntryConfig {
  comment: string
  keys: string[]
  secondaryKeys: string[]
  content: string
  constant: boolean
  order: number
  position: 'before_char' | 'after_char' | 'before_an' | 'after_an' | 'at_depth'
  depth: number
  probability: number
  useRegex: boolean
  enabled: boolean
}

/** Cross-platform scope alias mapping entry (e.g. QQ OpenID -> canonical group ID). */
export interface ScopeAliasConfigEntry {
  alias: string
  target: string
  note?: string
}

/** Per-group workspace override entry stored in plugin configuration. */
export interface GroupWorkspaceConfigEntry {
  groupId: string
  label: string
  enabled: boolean
  chatEnabled: 'inherit' | 'on' | 'off'
  presenceEnabled: 'inherit' | 'on' | 'off'
  lurkTickIntervalSec: number
  lurkBaseScanProbability: number
  lurkMaxScanProbability: number
  circadianProfile: 'inherit' | CircadianProfile
  lurkBoredomMaxMultiplier: number
  lurkColdGroupThresholdMinutes: number
  activeIdleTimeoutMinutes: number
  activeDebounceMs: number
  activeMaxSilentScans: number
  affectEnabled: 'inherit' | 'on' | 'off'
  affinityEnabled: 'inherit' | 'on' | 'off'
  baselineMood: number
  baselineInterest: number
  frequencyImpactStrength: number
  globalInfluenceWeight: number
  globalSpilloverRatio: number
  allowModelReactions: 'inherit' | 'on' | 'off'
  allowModelStickers: 'inherit' | 'on' | 'off'
  respondToPoke: 'inherit' | 'on' | 'off'
  bilibiliEnabled: 'inherit' | 'on' | 'off'
  globalPromotionEnabled: 'inherit' | 'on' | 'off'
  globalRecallEnabled: 'inherit' | 'on' | 'off'
  personaPreset: string
  stylePreset: string
}

/** Root configuration schema interface for the LuckyGemini plugin. */
export interface Config {
  agy: {
    binaryPath: string
    serviceName: string
    defaultModel: string
    models: string[]
    effort: AgyEffort | ''
    timeoutMs: number
    sandbox: boolean
    disableSlashCommands: boolean
    inputTransport: 'stdin' | 'arg'
    maxConcurrency: number
    extraArgs: string[]
    enableWebSearch: boolean
    enableMultimodal: boolean
    maxMediaPerTurn: number
    maxMediaSizeMb: number
    denyDangerousTools: boolean
  }
  chat: {
    enabled: boolean
    replyInPrivate: boolean
    replyOnMention: boolean
    replyOnQuoteSelf: boolean
    replyOnNameMention: boolean
    triggerPrefixes: string[]
    triggerKeywords: string[]
    passiveReplyProbability: number
    allowGroups: string[]
    blockGroups: string[]
    allowPlatforms: string[]
    blockPlatforms: string[]
    allowBots: string[]
    blockBots: string[]
    cooldownMs: number
    quoteReply: boolean
    multiBubbleDelayMs: number
    readForwardMessages: boolean
    maxForwardDepth: number
    maxForwardMessages: number
    respondToPoke: boolean
    pokeCooldownMs: number
    respondToReaction: boolean
    reactionReplyProbability: number
    allowModelReactions: boolean
    allowModelStickers: boolean
    autoCollectStickers: boolean
    maxCollectedStickers: number
  }
  presence: PresenceConfig
  affect: AffectConfig
  workspaces: {
    scopeAliases: ScopeAliasConfigEntry[]
    groups: GroupWorkspaceConfigEntry[]
  }
  persona: {
    preset: string
    presetsDir: string
    name: string
    aliases: string[]
    description: string
    personality: string
    scenario: string
    systemPrompt: string
    postHistoryInstructions: string
    exampleDialogues: DialogueExample[]
  }
  style: {
    preset: string
    name: string
    tone: string
    verbosity: VerbosityLevel
    maxCharsHint: number
    catchphrases: string[]
    avoidPhrases: string[]
    formattingRules: string
    shouldAvoidAiCliche: boolean
    multiBubbleDelimiter: string
  }
  lorebook: {
    enabled: boolean
    lorebooksDir: string
    defaultScanDepth: number
    tokenBudget: number
    recursiveScanning: boolean
    maxRecursionSteps: number
    caseSensitive: boolean
    matchWholeWords: boolean
    inlineEntries: InlineLoreEntryConfig[]
  }
  memory: {
    enabled: boolean
    workingBufferSize: number
    consolidateThreshold: number
    consolidateCooldownMs: number
    extractionMode: 'llm' | 'heuristic'
    extractionModel: string
    vividThreshold: number
    hazyThreshold: number
    forgetThreshold: number
    forgettingRateMultiplier: number
    maxActiveMemoriesPerGroup: number
    maxRecalledMemories: number
    memoryPromptCharBudget: number
    sweepIntervalMinutes: number
    globalPromotionEnabled: boolean
    globalRecallEnabled: boolean
    globalPrivacyGuardEnabled: boolean
    allowDirectAutoPromotion: boolean
    strictGlobalParticipantIsolation: boolean
    aiPromotionMinImportance: number
    allowInstantModelGlobalWrite: boolean
    maxGlobalMemories: number
    maxRecalledGlobalMemories: number
    promotionMinImportance: number
    promotionMinEmotionalIntensity: number
    promotionMinRecalls: number
    promotionMinAgeHours: number
    promotionMinStabilityHours: number
    promotionMinFamiliarity: number
    promotionMinInteractions: number
  }
  openaiBridge: {
    enabled: boolean
    host: string
    port: number
    apiKey: string
    applyPersonaToBridge: boolean
  }
  bilibili: BilibiliConfig
}

const DialogueExampleSchema: Schema<DialogueExample> = Schema.object({
  user: Schema.string().required().description('示例用户输入'),
  assistant: Schema.string().required().description('示例角色回复'),
})

const InlineLoreEntrySchema: Schema<InlineLoreEntryConfig> = Schema.object({
  comment: Schema.string().required().description('词条标题/备注'),
  keys: Schema.array(Schema.string()).default([]).description('主触发关键词（支持 /regex/i 正则字面量）'),
  secondaryKeys: Schema.array(Schema.string()).default([]).description('次级关键词（可选）'),
  content: Schema.string().role('textarea').required().description('注入的世界知识内容（支持 {{char}} / {{user}} 宏）'),
  constant: Schema.boolean().default(false).description('常驻词条（无需关键词始终挂载）'),
  order: Schema.number().default(100).description('插入优先级（越大越优先）'),
  position: Schema.union([
    Schema.const('before_char' as const).description('角色设定之前'),
    Schema.const('after_char' as const).description('角色设定之后'),
    Schema.const('before_an' as const).description('附加指令之前'),
    Schema.const('after_an' as const).description('附加指令之后'),
    Schema.const('at_depth' as const).description('插入到对话历史指定深度'),
  ]).default('before_char').description('挂载位置'),
  depth: Schema.natural().default(4).description('仅 position=at_depth 时生效：距最新消息的深度'),
  probability: Schema.number().min(0).max(100).default(100).description('触发概率 (0-100)'),
  useRegex: Schema.boolean().default(false).description('按正则表达式匹配关键词'),
  enabled: Schema.boolean().default(true).description('启用此词条'),
})

const InheritTriStateSchema = Schema.union([
  Schema.const('inherit' as const).description('继承全局'),
  Schema.const('on' as const).description('强制开启'),
  Schema.const('off' as const).description('强制关闭'),
]).default('inherit')

const ScopeAliasEntrySchema: Schema<ScopeAliasConfigEntry> = Schema.object({
  alias: Schema.string().required().description('待归并的别名会话 ID（如 QQ 官方机器人的 group:82CCBD... 或 direct:0858A4...）'),
  target: Schema.string().required().description('归并到的主会话 ID（如 NTQQ 群号 group:595858270 或私聊 direct:1872581107）'),
  note: Schema.string().default('').description('备注（可选）'),
})

const GroupWorkspaceEntrySchema: Schema<GroupWorkspaceConfigEntry> = Schema.object({
  groupId: Schema.string().required().description('群号（或完整 scopeId，如 123456789 或 group:123456789）'),
  label: Schema.string().default('').description('群工作区备注名（可选）'),
  enabled: Schema.boolean().default(true).description('启用此群的独立工作区配置覆写'),
  chatEnabled: InheritTriStateSchema.description('本群对话总开关（默认继承全局）'),
  presenceEnabled: InheritTriStateSchema.description('本群拟真双态水群开关（默认继承全局）'),
  lurkTickIntervalSec: Schema.number().min(0).max(3600).default(0).description('本群潜水判定周期（秒，0 表示继承全局）'),
  lurkBaseScanProbability: Schema.number().min(-1).max(1).step(0.01).default(-1).description('本群潜水基础窥屏概率（-1 表示继承全局，0~1 单独覆写活跃度）'),
  lurkMaxScanProbability: Schema.number().min(-1).max(1).step(0.05).default(-1).description('本群潜水窥屏概率上限（-1 表示继承全局）'),
  circadianProfile: Schema.union([
    Schema.const('inherit' as const).description('继承全局作息'),
    Schema.const('normal' as const).description('常规作息'),
    Schema.const('night_owl' as const).description('夜猫子作息'),
    Schema.const('student' as const).description('学生作息'),
    Schema.const('uniform' as const).description('均匀无波动'),
  ]).default('inherit').description('本群作息曲线'),
  lurkBoredomMaxMultiplier: Schema.number().min(0).max(8).step(0.1).default(0).description('本群无聊倍率上限（0 表示继承全局，≥1 覆写）'),
  lurkColdGroupThresholdMinutes: Schema.number().min(0).max(1440).default(0).description('本群冷群暖场阈值（分钟，0 表示继承全局）'),
  activeIdleTimeoutMinutes: Schema.number().min(0).max(120).default(0).description('本群活跃冷群退出时长（分钟，0 表示继承全局）'),
  activeDebounceMs: Schema.number().min(-1).max(60000).default(-1).description('本群活跃消息聚合防抖（毫秒，-1 表示继承全局）'),
  activeMaxSilentScans: Schema.number().min(-1).max(20).default(-1).description('本群活跃连续沉默退潜次数（-1 表示继承全局）'),
  affectEnabled: InheritTriStateSchema.description('本群动态心情与兴趣开关'),
  affinityEnabled: InheritTriStateSchema.description('本群成员好感度演进与关系感知开关'),
  baselineMood: Schema.number().min(-1).max(100).default(-1).description('本群心情基准值（-1 表示继承全局）'),
  baselineInterest: Schema.number().min(-1).max(100).default(-1).description('本群发言兴趣基准值（-1 表示继承全局）'),
  frequencyImpactStrength: Schema.number().min(-1).max(2).step(0.1).default(-1).description('本群心情兴趣对发言频率的调制强度（-1 表示继承全局）'),
  globalInfluenceWeight: Schema.number().min(-1).max(1).step(0.05).default(-1).description('全局心境对本群的影响权重（-1 表示继承全局）'),
  globalSpilloverRatio: Schema.number().min(-1).max(1).step(0.05).default(-1).description('本群情绪向全局传导比例（-1 表示继承全局）'),
  allowModelReactions: InheritTriStateSchema.description('允许在本群主动贴表情'),
  allowModelStickers: InheritTriStateSchema.description('允许在本群发表情包'),
  respondToPoke: InheritTriStateSchema.description('允许在本群回应戳一戳'),
  bilibiliEnabled: InheritTriStateSchema.description('本群 B 站链接/小程序视频解析缓存开关（默认继承全局）'),
  globalPromotionEnabled: InheritTriStateSchema.description('允许本群高价值/长期强烈印象晋升到全局记忆'),
  globalRecallEnabled: InheritTriStateSchema.description('允许本群召回全局跨群记忆与跨群熟人档案（关闭可实现本群完全沙盒隔离）'),
  personaPreset: Schema.string().default('').description('本群人设预设 ID（留空继承全局）'),
  stylePreset: Schema.string().default('').description('本群语言风格预设 ID（留空继承全局）'),
})

/** Cordis Schema definition for LuckyGemini plugin configuration. */
export const Config: Schema<Config> = Schema.object({
  agy: Schema.object({
    binaryPath: Schema.string().default(DEFAULT_AGY_BINARY_PATH).description('原生 agy-cli 可执行文件路径或命令名（默认 agy）'),
    serviceName: Schema.string().default('agy-cli').description('注册到 LuckyLilliaBot ctx.ai 的服务名称'),
    defaultModel: Schema.string().default('').description('默认模型 ID（留空使用 agy 默认模型，可通过 `/lg models` 查看；禁止接入 Claude/Anthropic 系列模型）'),
    models: Schema.array(Schema.string())
      .default([
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-hydrogen-medium',
        'gemini-4-carbon-medium',
      ])
      .description('提供给其他插件选择的模型列表（运行时自动发现 `agy models`，且自动过滤并阻断 Claude/Anthropic 系列模型）'),
    effort: Schema.union([
      Schema.const('' as const).description('跟随模型默认'),
      Schema.const('none' as const),
      Schema.const('low' as const),
      Schema.const('medium' as const),
      Schema.const('high' as const),
      Schema.const('xhigh' as const),
      Schema.const('max' as const),
    ]).default('').description('思考深度 (`--effort`)'),
    timeoutMs: Schema.natural().role('ms').default(DEFAULT_AGY_TIMEOUT_MS).description('单次 agy-cli 调用超时时间（毫秒）'),
    sandbox: Schema.boolean().default(true).description('为 agy-cli 启用 `--sandbox` 安全沙箱'),
    disableSlashCommands: Schema.boolean().default(true).description('禁用斜杠命令解析以防止群聊提示词注入'),
    inputTransport: Schema.union([
      Schema.const('arg' as const).description('默认短提示词走 --print=<prompt>，超长或 .cmd/.bat 自动切换 stdin'),
      Schema.const('stdin' as const).description('强制走 --input-format stream-json 经 stdin 投递提示词'),
    ]).default('arg').description('提示词传输方式'),
    maxConcurrency: Schema.natural().min(1).max(16).default(DEFAULT_AGY_MAX_CONCURRENCY).description('最大并发 agy-cli 进程数'),
    extraArgs: Schema.array(Schema.string()).default([]).description('传递给 agy-cli 的额外参数'),
    enableWebSearch: Schema.boolean().default(true).description('启用原生联网搜索能力（允许模型按需调用 agy-cli 内置 search_web / read_url_content）'),
    enableMultimodal: Schema.boolean().default(true).description('启用原生多模态能力（自动暂存图片/表情包/QQ 语音自动转码与音视频，挂载给 agy-cli 直接识图听语音）'),
    maxMediaPerTurn: Schema.natural().min(1).max(12).default(6).description('单次对话最多挂载给模型的多模态附件数量'),
    maxMediaSizeMb: Schema.natural().min(1).max(50).default(10).description('单个附件大小上限（MB）'),
    denyDangerousTools: Schema.boolean().default(true).description('安全锁：群聊对话时禁止模型执行主机命令与写入文件（强烈建议开启）'),
  }).description('原生 AGY CLI 服务源配置'),

  chat: Schema.object({
    enabled: Schema.boolean().default(true).description('启用 LuckyGemini 内置群聊/私聊对话与记忆观察'),
    replyInPrivate: Schema.boolean().default(true).description('私聊消息自动回复'),
    replyOnMention: Schema.boolean().default(true).description('群聊 @机器人 时立即唤醒并进入活跃状态'),
    replyOnQuoteSelf: Schema.boolean().default(true).description('群聊引用回复机器人消息时立即唤醒并进入活跃状态'),
    replyOnNameMention: Schema.boolean().default(true).description('群聊呼唤角色名或别名时唤醒并进入活跃状态'),
    triggerPrefixes: Schema.array(Schema.string()).default([]).description('强制触发前缀列表（例如 ["!", "问 "]）'),
    triggerKeywords: Schema.array(Schema.string()).default([]).description('额外触发关键词列表（仅在关闭拟真双态模式时生效）'),
    passiveReplyProbability: Schema.number().min(0).max(1).step(0.01).default(0.03).description('兼容回退项：仅在关闭拟真双态模式时的逐条随机插话概率'),
    allowGroups: Schema.array(Schema.string()).default([]).description('仅在指定群号生效（留空表示全部群）'),
    blockGroups: Schema.array(Schema.string()).default([]).description('忽略的群号黑名单'),
    allowPlatforms: Schema.array(Schema.string()).default([]).description('仅在指定机器人平台生效（如 ["luckylillia"] 仅启用 NTQQ 个人号、屏蔽 QQ 官方机器人 qq；留空表示全部平台）'),
    blockPlatforms: Schema.array(Schema.string()).default([]).description('忽略的机器人平台黑名单（如填 ["qq"] 可屏蔽 QQ 官方机器人，避免与 NTQQ 重复维护同一群/私聊）'),
    allowBots: Schema.array(Schema.string()).default([]).description('仅在指定机器人账号生效（支持 `platform:selfId` 或 `selfId`，留空表示全部）'),
    blockBots: Schema.array(Schema.string()).default([]).description('忽略的机器人账号黑名单（支持 `platform:selfId` 或 `selfId`）'),
    cooldownMs: Schema.natural().role('ms').default(3000).description('同一群聊两次自动回复的最小间隔（毫秒）'),
    quoteReply: Schema.boolean().default(false).description('私聊/旧模式默认引用原消息（拟真双态模式下由 AI 自主决定是否引用）'),
    multiBubbleDelayMs: Schema.natural().role('ms').default(900).description('多气泡分条发送间隔（毫秒）'),
    readForwardMessages: Schema.boolean().default(true).description('自动递归展开并读取合并转发聊天记录（含转发内附图与表情包）'),
    maxForwardDepth: Schema.natural().min(1).max(5).default(3).description('合并转发最大嵌套展开层数'),
    maxForwardMessages: Schema.natural().min(5).max(100).default(30).description('单次合并转发最多读取的消息条数'),
    respondToPoke: Schema.boolean().default(true).description('对戳一戳做出符合人设的自然回应（支持反戳并可切入活跃状态）'),
    pokeCooldownMs: Schema.natural().role('ms').default(8000).description('同一群聊响应戳一戳的冷却时间（毫秒）'),
    respondToReaction: Schema.boolean().default(true).description('感知并适时回应群友对消息的贴表情互动'),
    reactionReplyProbability: Schema.number().min(0).max(1).step(0.05).default(0.35).description('回应贴表情事件的概率（针对机器人自身消息时自动提升）'),
    allowModelReactions: Schema.boolean().default(true).description('允许模型在合适的时候给群友消息主动贴表情'),
    allowModelStickers: Schema.boolean().default(true).description('允许模型在合适的时候从表情包库发表情包回复'),
    autoCollectStickers: Schema.boolean().default(false).description('自动收录群友发送的表情包到表情包库（按哈希自动去重）'),
    maxCollectedStickers: Schema.natural().min(10).max(500).default(DEFAULT_MAX_COLLECTED_STICKERS).description('自动收录表情包上限（不影响手动上传）'),
  }).description('群聊触发与互动控制'),

  presence: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_PRESENCE_CONFIG.enabled).description('启用拟真水群双态模式（潜水短扫 + 活跃全量自主互动）'),
    lurkTickIntervalSec: Schema.natural().min(15).max(3600).default(DEFAULT_PRESENCE_CONFIG.lurkTickIntervalSec).description('潜水状态概率判定周期（秒，默认每 120 秒判定一次是否窥屏）'),
    lurkBaseScanProbability: Schema.number().min(0).max(1).step(0.01).default(DEFAULT_PRESENCE_CONFIG.lurkBaseScanProbability).description('潜水状态单次周期的基础窥屏概率（1.0x 基准倍率，推荐 0.08~0.20）'),
    lurkMaxScanProbability: Schema.number().min(0.05).max(1).step(0.05).default(DEFAULT_PRESENCE_CONFIG.lurkMaxScanProbability).description('潜水状态单次窥屏概率上限（叠加时段/星期/无聊倍率后封顶）'),
    circadianProfile: Schema.union([
      Schema.const('normal' as CircadianProfile).description('常规作息（深夜沉睡、午休小高峰、晚间黄金水群、周末更活跃）'),
      Schema.const('night_owl' as CircadianProfile).description('夜猫子作息（深夜到凌晨最活跃、上午嗜睡）'),
      Schema.const('student' as CircadianProfile).description('学生作息（上课时间安静、午休与傍晚深夜活跃）'),
      Schema.const('uniform' as CircadianProfile).description('均匀无波动（不随一日时段与星期变化）'),
    ]).default(DEFAULT_PRESENCE_CONFIG.circadianProfile).description('一日作息与周内活跃节律曲线'),
    lurkBoredomGrowthHours: Schema.number().min(0.5).max(48).step(0.5).default(DEFAULT_PRESENCE_CONFIG.lurkBoredomGrowthHours).description('无聊倍率增长特征时长（小时，距上次活跃越久倍率越高）'),
    lurkBoredomMaxMultiplier: Schema.number().min(1).max(8).step(0.1).default(DEFAULT_PRESENCE_CONFIG.lurkBoredomMaxMultiplier).description('太久没水群的无聊概率额外倍率上限（如 3.0 表示最高 3 倍）'),
    lurkShortContextMaxMessages: Schema.natural().min(2).max(20).default(DEFAULT_PRESENCE_CONFIG.lurkShortContextMaxMessages).description('潜水短上下文扫描最多查看的近期消息条数'),
    lurkShortContextWindowMinutes: Schema.natural().min(5).max(240).default(DEFAULT_PRESENCE_CONFIG.lurkShortContextWindowMinutes).description('潜水短上下文扫描的有效时间窗口（分钟，仅看较近且在上次扫描之后的消息）'),
    lurkColdGroupThresholdMinutes: Schema.natural().min(10).max(1440).default(DEFAULT_PRESENCE_CONFIG.lurkColdGroupThresholdMinutes).description('冷群判定时长（分钟）：无新消息超过此时长时，窥屏会考虑主动开启话题'),
    lurkMaxConsecutiveColdRevives: Schema.natural().min(0).max(5).default(DEFAULT_PRESENCE_CONFIG.lurkMaxConsecutiveColdRevives).description('无人回应时最多连续主动暖群次数（0=不主动暖群，1=暖一次后等群友发言）'),
    activeIdleTimeoutMinutes: Schema.natural().min(1).max(120).default(DEFAULT_PRESENCE_CONFIG.activeIdleTimeoutMinutes).description('活跃状态冷群退出时长（分钟）：群聊安静超过此时长自动退回潜水状态'),
    activeDebounceMs: Schema.natural().role('ms').default(DEFAULT_PRESENCE_CONFIG.activeDebounceMs).description('活跃状态消息聚合防抖（毫秒）：把群友连发的多条短消息合并为一次全量扫描'),
    activeMaxBatchWaitMs: Schema.natural().role('ms').default(DEFAULT_PRESENCE_CONFIG.activeMaxBatchWaitMs).description('活跃状态最大聚合等待时长（毫秒），避免刷屏群里一直等不到扫描'),
    activeMaxSilentScans: Schema.natural().min(0).max(20).default(DEFAULT_PRESENCE_CONFIG.activeMaxSilentScans).description('活跃状态连续选择沉默多少次后自动退回潜水（0=仅靠 AI 主动退出或冷群超时）'),
  }).description('拟真水群状态机（潜水 / 活跃双态）'),

  affect: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_AFFECT_CONFIG.enabled).description('启用动态心情值与发言兴趣值系统（同时影响发言频率与语气风格）'),
    baselineMood: Schema.number().min(0).max(100).step(1).default(DEFAULT_AFFECT_CONFIG.baselineMood).description('平静休息时的心情基准值（0~100，50 为中性，55 为温和轻快）'),
    baselineInterest: Schema.number().min(0).max(100).step(1).default(DEFAULT_AFFECT_CONFIG.baselineInterest).description('平静休息时的发言兴趣基准值（0~100）'),
    globalSpilloverRatio: Schema.number().min(0).max(1).step(0.05).default(DEFAULT_AFFECT_CONFIG.globalSpilloverRatio).description('单群心情/兴趣变化传导至全局心境的比例（0~1，默认 0.30）'),
    globalInfluenceWeight: Schema.number().min(0).max(1).step(0.05).default(DEFAULT_AFFECT_CONFIG.globalInfluenceWeight).description('全局心境对某个具体群有效情绪的影响权重（0~1，默认 0.35）'),
    frequencyImpactStrength: Schema.number().min(0).max(2).step(0.1).default(DEFAULT_AFFECT_CONFIG.frequencyImpactStrength).description('心情与兴趣对水群频率的调制强度（0=仅改语气风格，1.0=自然均衡，2.0=情绪驱动强烈）'),
    moodDecayHalfLifeHours: Schema.number().min(1).max(72).step(1).default(DEFAULT_AFFECT_CONFIG.moodDecayHalfLifeHours).description('情绪自然平复半衰期（小时，聊天之外随时间缓慢回归基准心情）'),
    interestDecayHalfLifeHours: Schema.number().min(1).max(48).step(1).default(DEFAULT_AFFECT_CONFIG.interestDecayHalfLifeHours).description('发言兴致自然回落半衰期（小时）'),
    memoryReflectionEnabled: Schema.boolean().default(DEFAULT_AFFECT_CONFIG.memoryReflectionEnabled).description('启用聊天之外的定时记忆回顾（空闲时翻看旧记忆并自然触发心情与兴趣波动）'),
    reflectionIntervalMinutes: Schema.natural().min(5).max(1440).default(DEFAULT_AFFECT_CONFIG.reflectionIntervalMinutes).description('离线记忆回顾周期（分钟，默认 45 分钟）'),
    reflectionMode: Schema.union([
      Schema.const('heuristic' as ReflectionMode).description('本地零开销情感效价/唤醒度规则回顾（推荐）'),
      Schema.const('llm' as ReflectionMode).description('调用 agy-cli 深度内心独白回顾（失败自动降级启发式）'),
    ]).default(DEFAULT_AFFECT_CONFIG.reflectionMode).description('离线记忆回顾引擎'),
    reflectionModel: Schema.string().default(DEFAULT_AFFECT_CONFIG.reflectionModel).description('离线记忆回顾专用模型 ID（仅 reflectionMode=llm 时生效，留空复用默认模型）'),
    affinityEnabled: Schema.boolean().default(DEFAULT_AFFECT_CONFIG.affinityEnabled ?? true).description('启用成员好感度系统（0~100 统一刻度、关系阶段引导与实时 [[affinity:...]] 反馈）'),
    affinityGainMultiplier: Schema.number().min(0.2).max(3).step(0.1).default(DEFAULT_AFFECT_CONFIG.affinityGainMultiplier ?? 1.0).description('好感度正向提升倍率（1.0=自然日积月累，>1 升温更快，<1 更慢热）'),
    affinityLossMultiplier: Schema.number().min(0.2).max(3).step(0.1).default(DEFAULT_AFFECT_CONFIG.affinityLossMultiplier ?? 1.0).description('好感度负向扣除倍率（1.0=默认，>1 更记仇，<1 更宽容）'),
    affinityMoodCoupling: Schema.number().min(0).max(1).step(0.05).default(DEFAULT_AFFECT_CONFIG.affinityMoodCoupling ?? 0.65).description('好感度对心情、发言兴致与潜水窥屏意愿的联动强度（0=完全独立，0.65=自然联动）'),
  }).description('动态心情值、发言兴趣、成员好感度与离线记忆回顾（全局默认）'),

  workspaces: Schema.object({
    scopeAliases: Schema.array(ScopeAliasEntrySchema)
      .default([])
      .description('跨平台会话别名归并表：当同时挂载 NTQQ (`luckylillia`) 与 QQ 官方机器人 (`qq`) 时，可将官方机器人的 32 位 OpenID 会话归并到对应 QQ 群号/私聊工作区，避免同一群或私聊被两遍维护'),
    groups: Schema.array(GroupWorkspaceEntrySchema)
      .default([])
      .description('分群独立工作区配置：每个群默认继承全局配置，仅对填写了覆写值的活跃度/心境/人设/互动字段单独生效（也可在群内使用 `/lg ws` 或 WebUI 工作台动态调整）'),
  }).description('分群工作区配置与跨平台会话归并'),

  persona: Schema.object({
    preset: Schema.string().default('custom').description('预设模板 ID（`custom` 使用下方自定义，或填 `default`/`tsukkomi`/`librarian` 或预设文件名）'),
    presetsDir: Schema.string().default('').description('自定义人设预设目录（支持 LuckyGemini JSON 与 SillyTavern Character Card V2 JSON；留空使用插件数据目录 `personas/`）'),
    name: Schema.string().default(DEFAULT_PERSONA.name).description('角色名称（同时展开 {{char}} 宏）'),
    aliases: Schema.array(Schema.string()).default(DEFAULT_PERSONA.aliases).description('角色别名/昵称列表'),
    description: Schema.string().role('textarea').default(DEFAULT_PERSONA.description).description('身份背景与核心人设'),
    personality: Schema.string().role('textarea').default(DEFAULT_PERSONA.personality).description('性格特点与待人方式'),
    scenario: Schema.string().role('textarea').default(DEFAULT_PERSONA.scenario).description('所处场景设定'),
    systemPrompt: Schema.string().role('textarea').default(DEFAULT_PERSONA.systemPrompt).description('行为边界与系统约束'),
    postHistoryInstructions: Schema.string().role('textarea').default('').description('历史对话后置引导指令（类 SillyTavern Author\'s Note）'),
    exampleDialogues: Schema.array(DialogueExampleSchema).default(DEFAULT_PERSONA.exampleDialogues).description('少样本对话示例'),
  }).description('模型人设配置'),

  style: Schema.object({
    preset: Schema.string().default('custom').description('语言风格预设（`custom`/`casual`/`witty`/`gentle`/`scholarly`/`nyan`）'),
    name: Schema.string().default(DEFAULT_STYLE.name).description('风格名称'),
    tone: Schema.string().role('textarea').default(DEFAULT_STYLE.tone).description('语气与口吻描述'),
    verbosity: Schema.union([
      Schema.const('concise' as const).description('简短聊天气泡'),
      Schema.const('balanced' as const).description('适中自然'),
      Schema.const('detailed' as const).description('详尽展开'),
    ]).default('concise').description('回复篇幅倾向'),
    maxCharsHint: Schema.natural().default(DEFAULT_STYLE.maxCharsHint).description('日常闲聊推荐字数上限（0 表示不限制）'),
    catchphrases: Schema.array(Schema.string()).default([]).description('口癖/常用语'),
    avoidPhrases: Schema.array(Schema.string()).default(DEFAULT_STYLE.avoidPhrases).description('禁用出戏套话列表'),
    formattingRules: Schema.string().role('textarea').default(DEFAULT_STYLE.formattingRules).description('标点、表情、排版习惯'),
    shouldAvoidAiCliche: Schema.boolean().default(true).description('启用去 AI 味规则（禁用客服腔与模板化分点）'),
    multiBubbleDelimiter: Schema.string().default('').description('多气泡分隔符（如 `||`，拟真双态模式额外内置 `[[next]]`）'),
  }).description('语言风格配置'),

  lorebook: Schema.object({
    enabled: Schema.boolean().default(true).description('启用类 SillyTavern 世界知识（World Info / Lorebook）挂载'),
    lorebooksDir: Schema.string().default('').description('世界书 JSON 文件夹路径（兼容 SillyTavern V2/V3 导出文件；留空使用插件数据目录 `lorebooks/`）'),
    defaultScanDepth: Schema.natural().min(1).max(50).default(6).description('默认回溯扫描的近期消息条数'),
    tokenBudget: Schema.natural().default(1200).description('世界书单次注入 Token 预算（0 表示无上限）'),
    recursiveScanning: Schema.boolean().default(true).description('启用递归扫描（已激活词条内容可继续触发其他词条）'),
    maxRecursionSteps: Schema.natural().min(0).max(10).default(3).description('最大递归层数'),
    caseSensitive: Schema.boolean().default(false).description('默认区分英文大小写'),
    matchWholeWords: Schema.boolean().default(false).description('默认英文整词匹配'),
    inlineEntries: Schema.array(InlineLoreEntrySchema).default([]).description('WebUI 内联世界书词条（无需单独建文件）'),
  }).description('类 SillyTavern 世界知识挂载'),

  memory: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_MEMORY_CONFIG.enabled).description('启用拟真群聊动态记忆与遗忘系统'),
    workingBufferSize: Schema.natural().min(4).max(100).default(DEFAULT_MEMORY_CONFIG.workingBufferSize).description('每群短期工作记忆窗口消息数'),
    consolidateThreshold: Schema.natural().min(3).max(80).default(DEFAULT_MEMORY_CONFIG.consolidateThreshold).description('每累计多少条群聊新消息触发一次后台记忆提炼'),
    consolidateCooldownMs: Schema.natural().role('ms').default(DEFAULT_MEMORY_CONFIG.consolidateCooldownMs).description('同一群聊自动提炼最小冷却时间（毫秒）'),
    extractionMode: Schema.union([
      Schema.const('llm' as const).description('调用 agy-cli 智能提炼（失败自动降级启发式）'),
      Schema.const('heuristic' as const).description('纯本地零开销启发式规则提炼'),
    ]).default('llm').description('记忆提炼模式'),
    extractionModel: Schema.string().default('').description('记忆提炼专用模型 ID（留空复用默认模型，建议选轻量快速模型）'),
    vividThreshold: Schema.number().min(0.2).max(0.95).step(0.05).default(DEFAULT_MEMORY_CONFIG.vividThreshold).description('清晰记忆阈值（可提取度 ≥ 此值呈现完整细节）'),
    hazyThreshold: Schema.number().min(0.05).max(0.8).step(0.05).default(DEFAULT_MEMORY_CONFIG.hazyThreshold).description('模糊印象阈值（低于清晰但 ≥ 此值以“隐约记得”呈现）'),
    forgetThreshold: Schema.number().min(0.01).max(0.5).step(0.01).default(DEFAULT_MEMORY_CONFIG.forgetThreshold).description('遗忘归档阈值（低于此值在维护扫描时自然遗忘）'),
    forgettingRateMultiplier: Schema.number().min(0.1).max(5).step(0.1).default(1.0).description('遗忘速率倍率（1.0=拟真默认，>1 忘得更快，<1 记得更久）'),
    maxActiveMemoriesPerGroup: Schema.natural().min(20).max(1000).default(DEFAULT_MEMORY_CONFIG.maxActiveMemoriesPerGroup).description('单群最大活跃长期记忆条数'),
    maxRecalledMemories: Schema.natural().min(1).max(20).default(DEFAULT_MEMORY_CONFIG.maxRecalledMemories).description('单次对话最多召回的记忆条数'),
    memoryPromptCharBudget: Schema.natural().min(200).max(8000).default(DEFAULT_MEMORY_CONFIG.memoryPromptCharBudget).description('单次对话记忆上下文字符预算'),
    sweepIntervalMinutes: Schema.natural().min(5).max(1440).default(DEFAULT_MEMORY_CONFIG.sweepIntervalMinutes).description('定期遗忘维护扫描间隔（分钟）'),
    globalPromotionEnabled: Schema.boolean().default(DEFAULT_MEMORY_CONFIG.globalPromotionEnabled).description('启用全局记忆晋升：不同群记忆严格隔离不串行，仅将长期非常强烈且无隐私风险的印象上升到全局记忆工作区'),
    globalRecallEnabled: Schema.boolean().default(DEFAULT_MEMORY_CONFIG.globalRecallEnabled ?? true).description('允许在群聊/私聊中按隔离规则召回全局跨群记忆（可在单个群工作区覆写关闭实现完全沙盒隔离）'),
    globalPrivacyGuardEnabled: Schema.boolean().default(DEFAULT_MEMORY_CONFIG.globalPrivacyGuardEnabled ?? true).description('启用跨群隐私与边界检查：自动拦截含手机号/身份证/住址/密码密钥/健康财务隐私/保密嘱托/单群专属语境的记忆上升至全局或跨群泄露（强烈建议开启）'),
    allowDirectAutoPromotion: Schema.boolean().default(DEFAULT_MEMORY_CONFIG.allowDirectAutoPromotion ?? false).description('允许一对一私聊工作区自动向全局记忆晋升（默认关闭，防止私聊倾诉泄露到公开群聊）'),
    strictGlobalParticipantIsolation: Schema.boolean().default(DEFAULT_MEMORY_CONFIG.strictGlobalParticipantIsolation ?? true).description('启用全局记忆当事人隔离：涉及特定成员的全局记忆仅在该成员在场、属于本群或被明确点名问起时召回，避免向无关群泄露他人信息'),
    aiPromotionMinImportance: Schema.number().min(1).max(10).step(1).default(DEFAULT_MEMORY_CONFIG.aiPromotionMinImportance ?? 9).description('AI 记忆提炼直接判定上升全局的最低重要性门槛（1~10，默认 9，每次提炼最多 1 条）'),
    allowInstantModelGlobalWrite: Schema.boolean().default(false).description('允许模型在单轮对话中通过 [[remember_global:...]] 直写全局记忆（默认关闭以防公开群提示词注入跨群污染；关闭后将暂存为本群高权重记忆等待自然沉淀晋升）'),
    maxGlobalMemories: Schema.natural().min(10).max(1000).default(DEFAULT_MEMORY_CONFIG.maxGlobalMemories).description('全局记忆工作区最大活跃记忆条数'),
    maxRecalledGlobalMemories: Schema.natural().min(0).max(10).default(DEFAULT_MEMORY_CONFIG.maxRecalledGlobalMemories).description('单次群聊最多附带召回的全局记忆条数（默认 3）'),
    promotionMinImportance: Schema.number().min(1).max(10).step(1).default(DEFAULT_MEMORY_CONFIG.promotionMinImportance).description('自动晋升全局记忆的最低重要性门槛（1~10，默认 9）'),
    promotionMinEmotionalIntensity: Schema.number().min(0.1).max(1).step(0.05).default(DEFAULT_MEMORY_CONFIG.promotionMinEmotionalIntensity).description('自动晋升全局记忆的最低情绪强烈度门槛（0.1~1.0，默认 0.75）'),
    promotionMinRecalls: Schema.natural().min(1).max(20).default(DEFAULT_MEMORY_CONFIG.promotionMinRecalls).description('自动晋升全局记忆的最低被回忆次数（默认 4 次）'),
    promotionMinAgeHours: Schema.natural().min(1).max(720).default(DEFAULT_MEMORY_CONFIG.promotionMinAgeHours).description('自动晋升全局记忆的最低沉淀时长（小时，默认 96 小时，强制满足）'),
    promotionMinStabilityHours: Schema.natural().min(24).max(4000).default(DEFAULT_MEMORY_CONFIG.promotionMinStabilityHours).description('自动晋升全局记忆的最低长期稳定性（小时，默认 300 小时）'),
    promotionMinFamiliarity: Schema.number().min(20).max(100).step(5).default(DEFAULT_MEMORY_CONFIG.promotionMinFamiliarity).description('群友印象自动上升到全局熟人档案的最低熟悉度（默认 80）'),
    promotionMinInteractions: Schema.natural().min(5).max(500).default(DEFAULT_MEMORY_CONFIG.promotionMinInteractions).description('群友印象自动上升到全局熟人档案的最低互动次数（默认 35）'),
  }).description('拟真动态遗忘记忆系统（全局工作区 + 隔离群工作区）'),

  openaiBridge: Schema.object({
    enabled: Schema.boolean().default(false).description('开启本地 OpenAI 兼容 HTTP 桥接（供其他框架或外部工具调用）'),
    host: Schema.string().default('127.0.0.1').description('监听地址（建议 127.0.0.1 仅本机访问）'),
    port: Schema.natural().min(1024).max(65535).default(18790).description('监听端口'),
    apiKey: Schema.string().role('secret').default('').description('可选鉴权 Bearer Key（留空不校验）'),
    applyPersonaToBridge: Schema.boolean().default(false).description('桥接请求是否自动附带当前人设、语言风格与世界书'),
  }).description('可选 OpenAI 兼容本地桥接服务'),

  bilibili: Schema.object({
    enabled: Schema.boolean()
      .default(DEFAULT_BILIBILI_CONFIG.enabled)
      .description('启用 B 站视频链接与 QQ 小程序卡片解析缓存，并在后续聊天按需传入 agy-cli 观看'),
    cacheTtlDays: Schema.number()
      .min(0.5)
      .max(90)
      .step(0.5)
      .default(DEFAULT_BILIBILI_CONFIG.cacheTtlDays)
      .description('本地缓存保留时长（天，默认 3 天；超期自动清理）'),
    maxQuality: Schema.union([
      Schema.const(1080 as BilibiliMaxQuality).description('1080P 高清（推荐，最高清晰度）'),
      Schema.const(720 as BilibiliMaxQuality).description('720P 高清（体积更小）'),
      Schema.const(480 as BilibiliMaxQuality).description('480P 清晰（省流量）'),
      Schema.const(360 as BilibiliMaxQuality).description('360P 流畅（极速缓存）'),
    ])
      .default(DEFAULT_BILIBILI_CONFIG.maxQuality)
      .description('视频解析最高清晰度上限（默认最高 1080P）'),
    maxVideoSizeMb: Schema.natural()
      .min(5)
      .max(1024)
      .default(DEFAULT_BILIBILI_CONFIG.maxVideoSizeMb)
      .description('单个缓存视频最大体积上限（MB，默认 18 MB 以兼容 agy-cli read_file 约 20 MB 视频上限；超出时自动降清晰度至 480P/360P 或跳过）'),
    maxVideoDurationMinutes: Schema.natural()
      .min(0)
      .max(180)
      .default(DEFAULT_BILIBILI_CONFIG.maxVideoDurationMinutes)
      .description('单个缓存视频最大时长（分钟，默认 15 分钟，0 表示不限）'),
    maxCacheSizeMb: Schema.natural()
      .min(50)
      .max(20480)
      .default(DEFAULT_BILIBILI_CONFIG.maxCacheSizeMb)
      .description('B 站视频缓存目录总容量上限（MB，超出时按最久未访问自动淘汰）'),
    maxVideosPerTurn: Schema.natural()
      .min(1)
      .max(4)
      .default(DEFAULT_BILIBILI_CONFIG.maxVideosPerTurn)
      .description('单次对话最多按需挂载给 agy-cli 的 B 站缓存视频数量'),
    parseWaitTimeoutMs: Schema.natural()
      .role('ms')
      .min(0)
      .max(60_000)
      .default(DEFAULT_BILIBILI_CONFIG.parseWaitTimeoutMs)
      .description('回复前等待正在下载中的 B 站视频的最长毫秒数（超时不阻塞，后台继续缓存）'),
    sessdata: Schema.string()
      .role('secret')
      .default(DEFAULT_BILIBILI_CONFIG.sessdata)
      .description('可选 B 站登录 Cookie（SESSDATA），填写后可稳定获取 1080P 流；留空使用游客 WBI 尽力解析'),
    ffmpegPath: Schema.string()
      .default(DEFAULT_BILIBILI_CONFIG.ffmpegPath)
      .description('ffmpeg 可执行文件路径（用于无损合并 1080P DASH 音视频流；未安装时自动降级单流 MP4）'),
  }).description('B 站视频链接与小程序解析缓存（多模态视频理解）'),
})
