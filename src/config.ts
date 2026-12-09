import { Schema } from '@luckylillia/plugin-sdk'
import type { AgyEffort } from './agy/types.js'
import { DEFAULT_MEMORY_CONFIG } from './memory/manager.js'
import { DEFAULT_PERSONA, DEFAULT_STYLE } from './persona/presets.js'
import type { DialogueExample, VerbosityLevel } from './persona/types.js'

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
    replyOnNameMention: boolean
    triggerPrefixes: string[]
    triggerKeywords: string[]
    passiveReplyProbability: number
    allowGroups: string[]
    blockGroups: string[]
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
    antiAiCliché: boolean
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
  }
  openaiBridge: {
    enabled: boolean
    host: string
    port: number
    apiKey: string
    applyPersonaToBridge: boolean
  }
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

export const Config: Schema<Config> = Schema.object({
  agy: Schema.object({
    binaryPath: Schema.string().default('agy').description('原生 agy-cli 可执行文件路径或命令名（默认 agy）'),
    serviceName: Schema.string().default('agy-cli').description('注册到 LuckyLilliaBot ctx.ai 的服务名称'),
    defaultModel: Schema.string().default('').description('默认模型 ID（留空使用 agy 默认模型，可通过 `/lg models` 查看）'),
    models: Schema.array(Schema.string())
      .default([
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-hydrogen-medium',
        'gemini-4-carbon-medium',
      ])
      .description('提供给其他插件选择的模型列表（运行时也可自动发现 `agy models`）'),
    effort: Schema.union([
      Schema.const('' as const).description('跟随模型默认'),
      Schema.const('none' as const),
      Schema.const('low' as const),
      Schema.const('medium' as const),
      Schema.const('high' as const),
      Schema.const('xhigh' as const),
      Schema.const('max' as const),
    ]).default('').description('思考深度 (`--effort`)'),
    timeoutMs: Schema.natural().role('ms').default(120_000).description('单次 agy-cli 调用超时时间（毫秒）'),
    sandbox: Schema.boolean().default(true).description('为 agy-cli 启用 `--sandbox` 安全沙箱'),
    disableSlashCommands: Schema.boolean().default(true).description('禁用斜杠命令解析以防止群聊提示词注入'),
    inputTransport: Schema.union([
      Schema.const('arg' as const).description('原生 --print=<prompt> 参数传递（推荐，兼容原生 agy-cli）'),
      Schema.const('stdin' as const).description('保留兼容项（同样自动转为安全 --print=<prompt>）'),
    ]).default('arg').description('提示词传输方式'),
    maxConcurrency: Schema.natural().min(1).max(16).default(3).description('最大并发 agy-cli 进程数'),
    extraArgs: Schema.array(Schema.string()).default([]).description('传递给 agy-cli 的额外参数'),
    enableWebSearch: Schema.boolean().default(true).description('启用原生联网搜索能力（允许模型按需调用 agy-cli 内置 search_web / read_url_content）'),
    enableMultimodal: Schema.boolean().default(true).description('启用原生多模态能力（自动暂存图片/表情包/音视频并挂载给 agy-cli 直接识图理解）'),
    maxMediaPerTurn: Schema.natural().min(1).max(8).default(4).description('单次对话最多挂载给模型的多模态附件数量'),
    maxMediaSizeMb: Schema.natural().min(1).max(50).default(10).description('单个附件大小上限（MB）'),
    denyDangerousTools: Schema.boolean().default(true).description('安全锁：群聊对话时禁止模型执行主机命令与写入文件（强烈建议开启）'),
  }).description('原生 AGY CLI 服务源配置'),

  chat: Schema.object({
    enabled: Schema.boolean().default(true).description('启用 LuckyGemini 内置群聊/私聊对话与记忆观察'),
    replyInPrivate: Schema.boolean().default(true).description('私聊消息自动回复'),
    replyOnMention: Schema.boolean().default(true).description('群聊 @机器人 时触发回复'),
    replyOnNameMention: Schema.boolean().default(true).description('群聊呼唤角色名或别名时触发回复'),
    triggerPrefixes: Schema.array(Schema.string()).default([]).description('触发前缀列表（例如 ["!", "问 "]）'),
    triggerKeywords: Schema.array(Schema.string()).default([]).description('额外触发关键词列表'),
    passiveReplyProbability: Schema.number().min(0).max(1).step(0.01).default(0.03).description('未点名时的随机插话概率 (0=关闭，推荐 0.02~0.08)'),
    allowGroups: Schema.array(Schema.string()).default([]).description('仅在指定群号生效（留空表示全部群）'),
    blockGroups: Schema.array(Schema.string()).default([]).description('忽略的群号黑名单'),
    cooldownMs: Schema.natural().role('ms').default(3000).description('同一群聊两次自动回复的最小间隔（毫秒）'),
    quoteReply: Schema.boolean().default(false).description('回复时引用原消息'),
    multiBubbleDelayMs: Schema.natural().role('ms').default(900).description('多气泡分条发送间隔（毫秒）'),
    readForwardMessages: Schema.boolean().default(true).description('自动递归展开并读取合并转发聊天记录（含转发内附图与表情包）'),
    maxForwardDepth: Schema.natural().min(1).max(5).default(3).description('合并转发最大嵌套展开层数'),
    maxForwardMessages: Schema.natural().min(5).max(100).default(30).description('单次合并转发最多读取的消息条数'),
    respondToPoke: Schema.boolean().default(true).description('对戳一戳做出符合人设的自然回应（支持反戳）'),
    pokeCooldownMs: Schema.natural().role('ms').default(8000).description('同一群聊响应戳一戳的冷却时间（毫秒）'),
    respondToReaction: Schema.boolean().default(true).description('感知并适时回应群友对消息的贴表情互动'),
    reactionReplyProbability: Schema.number().min(0).max(1).step(0.05).default(0.35).description('回应贴表情事件的概率（针对机器人自身消息时自动提升）'),
    allowModelReactions: Schema.boolean().default(true).description('允许模型在合适的时候给群友消息主动贴表情'),
    allowModelStickers: Schema.boolean().default(true).description('允许模型在合适的时候从表情包库发表情包回复'),
    autoCollectStickers: Schema.boolean().default(false).description('自动收录群友发送的表情包到表情包库（按哈希自动去重）'),
    maxCollectedStickers: Schema.natural().min(10).max(500).default(80).description('自动收录表情包上限（不影响手动上传）'),
  }).description('群聊触发与互动控制'),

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
    antiAiCliché: Schema.boolean().default(true).description('启用去 AI 味规则（禁用客服腔与模板化分点）'),
    multiBubbleDelimiter: Schema.string().default('').description('多气泡分隔符（如 `||`，留空表示单条发送）'),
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
  }).description('拟真动态遗忘群聊记忆系统'),

  openaiBridge: Schema.object({
    enabled: Schema.boolean().default(false).description('开启本地 OpenAI 兼容 HTTP 桥接（供其他框架或外部工具调用）'),
    host: Schema.string().default('127.0.0.1').description('监听地址（建议 127.0.0.1 仅本机访问）'),
    port: Schema.natural().min(1024).max(65535).default(18790).description('监听端口'),
    apiKey: Schema.string().role('secret').default('').description('可选鉴权 Bearer Key（留空不校验）'),
    applyPersonaToBridge: Schema.boolean().default(false).description('桥接请求是否自动附带当前人设、语言风格与世界书'),
  }).description('可选 OpenAI 兼容本地桥接服务'),
})
