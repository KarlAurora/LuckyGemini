import type { LoreScanOutput } from '../lorebook/types.js'
import type { StagedMediaFile } from '../media/staging.js'
import type { MemoryRecallResult, WorkingMessage } from '../memory/types.js'
import {
  compileExampleDialogues,
  compilePersonaBlock,
  compileStyleBlock,
  expandMacros,
  type MacroContext,
} from '../persona/compiler.js'
import type { LanguageStyleConfig, PersonaConfig } from '../persona/types.js'

export interface PromptCapabilities {
  webSearch?: boolean
  allowReactions?: boolean
  reactionCatalogHint?: string
  allowStickers?: boolean
  stickerCatalog?: string
  allowPoke?: boolean
  /** Whether current bot platform supports native QQ `<face>` tags (`bot.features.includes('message.face')`) */
  supportsNativeFace?: boolean
}

export interface PromptAssemblyInput {
  persona: PersonaConfig
  style: LanguageStyleConfig
  lore?: LoreScanOutput
  memory?: MemoryRecallResult
  workingMessages: WorkingMessage[]
  triggerMessage: {
    userId: string
    userName: string
    content: string
    timestamp?: number
    replyToUser?: string
    quoteText?: string
  }
  /** Locally staged images / stickers / audio / video for native agy-cli `view_file` inspection */
  stagedMedia?: StagedMediaFile[]
  /** Unpacked merged forward chat transcript, if the trigger message included one */
  forwardTranscript?: string
  /** Enabled native tools & QQ interactive action hints */
  capabilities?: PromptCapabilities
  groupName?: string
  isDirect?: boolean
  nowMs?: number
}

export interface AssembledPrompt {
  prompt: string
  meta: {
    loreCount: number
    vividMemoryCount: number
    hazyMemoryCount: number
    reactivatedMemoryCount: number
    profileCount: number
    workingMessageCount: number
  }
}

function formatLoreEntries(entries: Array<{ entry: { comment: string; content: string } }>, macros: MacroContext): string {
  if (entries.length === 0) return ''
  return entries
    .map((m) => `### ${m.entry.comment}\n${expandMacros(m.entry.content, macros)}`)
    .join('\n\n')
}

function formatMemorySection(memory: MemoryRecallResult, nowMs: number): string {
  const blocks: string[] = []

  if (memory.profiles.length > 0) {
    const lines = memory.profiles.map((p) => {
      const parts: string[] = [`${p.displayName}(熟悉度:${Math.round(p.familiarity)}/100)`]
      if (p.traits.length > 0) parts.push(`性格印象:${p.traits.join('、')}`)
      if (p.interests.length > 0) parts.push(`兴趣:${p.interests.join('、')}`)
      if (p.notableFacts.length > 0) parts.push(`已知信息:${p.notableFacts.slice(-3).join('；')}`)
      return `- ${parts.join(' | ')}`
    })
    blocks.push(`## 群友印象\n${lines.join('\n')}`)
  }

  if (memory.groupCulture.length > 0) {
    blocks.push(`## 群内氛围与梗\n${memory.groupCulture.map((c) => `- ${c}`).join('\n')}`)
  }

  if (memory.vivid.length > 0) {
    const lines = memory.vivid.map((item) => {
      const ageLabel = formatRelativeAge(nowMs - item.memory.createdAt)
      return `- [${ageLabel}] ${item.memory.summary}`
    })
    blocks.push(`## 清晰记忆（可以直接自然提及）\n${lines.join('\n')}`)
  }

  if (memory.hazy.length > 0) {
    const lines = memory.hazy.map((item) => {
      const ageLabel = formatRelativeAge(nowMs - item.memory.createdAt)
      return `- [${ageLabel}·记忆较淡] ${item.memory.gist}`
    })
    blocks.push(
      `## 模糊印象（时间久了记不太清细节，如果提及请用“好像/隐约记得”等自然口吻，不要强行编造细节）\n${lines.join('\n')}`,
    )
  }

  if (memory.reactivated.length > 0) {
    const lines = memory.reactivated.map((item) => {
      const ageLabel = formatRelativeAge(nowMs - item.memory.createdAt)
      return `- [${ageLabel}·被刚才的话题勾起] ${item.memory.summary}`
    })
    blocks.push(`## 刚刚被勾起的旧记忆（类似“经你一说我想起来了”）\n${lines.join('\n')}`)
  }

  if (blocks.length === 0) return ''
  return `# 动态群聊记忆（请自然融进对话，切忌生硬背诵记忆条目）\n\n${blocks.join('\n\n')}`
}

function formatRelativeAge(deltaMs: number): string {
  const minutes = Math.max(0, Math.floor(deltaMs / 60_000))
  if (minutes < 60) return minutes <= 2 ? '刚才' : `${minutes}分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}天前`
  return `${Math.floor(days / 30)}个月前`
}

/**
 * SillyTavern-inspired layered prompt assembler:
 *   1. World Info (before_char)
 *   2. Persona + Language Style
 *   3. World Info (after_char)
 *   4. Example Dialogues
 *   5. Dynamic Group Memory (Profiles + Vivid / Hazy / Reactivated)
 *   6. World Info (before_an) -> Post-History Instructions -> World Info (after_an)
 *   7. Recent Working Conversation with `at_depth` Lorebook injections
 *   8. Current Trigger Message & Output Directive
 */
export function assembleChatPrompt(input: PromptAssemblyInput): AssembledPrompt {
  const nowMs = input.nowMs ?? Date.now()
  const macros: MacroContext = {
    charName: input.persona.name,
    userName: input.triggerMessage.userName,
    groupName: input.groupName ?? (input.isDirect ? '私聊' : 'QQ群聊'),
    currentTime: new Date(nowMs).toLocaleString('zh-CN', { hour12: false }),
  }

  const sections: string[] = []

  // 1. World Info: before_char
  const beforeChar = input.lore ? formatLoreEntries(input.lore.byPosition.before_char, macros) : ''
  if (beforeChar) {
    sections.push(`# 世界观与背景知识\n\n${beforeChar}`)
  }

  // 2. Persona & Language Style
  sections.push(compilePersonaBlock(input.persona, macros))
  sections.push(compileStyleBlock(input.style, macros))

  // 3. World Info: after_char
  const afterChar = input.lore ? formatLoreEntries(input.lore.byPosition.after_char, macros) : ''
  if (afterChar) {
    sections.push(`# 补充设定与百科\n\n${afterChar}`)
  }

  // 4. Example Dialogues
  const examples = compileExampleDialogues(input.persona, macros)
  if (examples) sections.push(examples)

  // 5. Dynamic Group Memory
  if (input.memory) {
    const memoryBlock = formatMemorySection(input.memory, nowMs)
    if (memoryBlock) sections.push(memoryBlock)
  }

  // 6. before_an / Author's Note / after_an
  const beforeAn = input.lore ? formatLoreEntries(input.lore.byPosition.before_an, macros) : ''
  if (beforeAn) sections.push(`# 情境注释\n\n${beforeAn}`)

  if (input.persona.postHistoryInstructions.trim()) {
    sections.push(`# 附加指令\n${expandMacros(input.persona.postHistoryInstructions.trim(), macros)}`)
  }

  const afterAn = input.lore ? formatLoreEntries(input.lore.byPosition.after_an, macros) : ''
  if (afterAn) sections.push(`# 补充注释\n\n${afterAn}`)

  // 7. Recent Group Chat History with SillyTavern `at_depth` injection
  const historyLines = input.workingMessages.map((m) => {
    const time = new Date(m.timestamp).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    const speaker = m.isBot ? `${input.persona.name}(你)` : m.userName
    const replyTag = m.replyToUser ? ` [回复 ${m.replyToUser}]` : ''
    return `[${time}] ${speaker}${replyTag}：${m.content}`
  })

  if (input.lore && input.lore.byPosition.at_depth.length > 0) {
    // Insert from deepest to shallowest so indices stay accurate
    const sortedDepth = [...input.lore.byPosition.at_depth].sort(
      (a, b) => b.entry.depth - a.entry.depth,
    )
    for (const item of sortedDepth) {
      const insertIdx = Math.max(0, historyLines.length - item.entry.depth)
      const note = `[设定提醒·${item.entry.comment}] ${expandMacros(item.entry.content, macros)}`
      historyLines.splice(insertIdx, 0, note)
    }
  }

  const contextHeader = input.isDirect
    ? `# 最近私聊记录（当前时间：${macros.currentTime}）`
    : `# 最近群聊记录（${macros.groupName}，当前时间：${macros.currentTime}）`
  if (historyLines.length > 0) {
    sections.push(`${contextHeader}\n${historyLines.join('\n')}`)
  }

  // 7.5 Native Capabilities (Web Search, Reactions, Stickers, Poke)
  if (input.capabilities) {
    const capLines: string[] = []
    if (input.capabilities.webSearch) {
      capLines.push(
        '- **联网搜索**：当群友询问实时新闻、天气、价格、最新资讯或你不确定但需要核实的事实时，可直接调用 `search_web` 联网查询并自然地用角色口吻回答，不要向群友暴露工具调用细节。',
      )
    }
    if (input.capabilities.allowReactions) {
      capLines.push(
        `- **给消息贴表情**：若你觉得当前消息很适合顺手贴个表情（例如点赞、笑哭、狗头、爱心），可在回复末尾附加 \`[[react:表情名或ID]]\`（如 \`[[react:狗头]]\` 或 \`[[react:76]]\`）。如果只贴表情不说话最自然，也可以只输出 \`[[react:...]]\`。不要每条都贴。${input.capabilities.reactionCatalogHint ? `\n  ${input.capabilities.reactionCatalogHint}` : ''}`,
      )
    }
    if (input.capabilities.allowStickers && input.capabilities.stickerCatalog) {
      capLines.push(
        `- **表情包回复**：如果你觉得发一张表情包能让聊天更生动，可在回复末尾附带 \`[[sticker:表情包ID或标签]]\`（最多 1 个，切忌滥用）。可用表情包库：\n${input.capabilities.stickerCatalog}`,
      )
    }
    if (input.capabilities.supportsNativeFace) {
      capLines.push(
        '- **行内 QQ 小黄脸**：需要时可在正文中穿插 `[[face:狗头]]`、`[[face:笑哭]]` 等标签，会自动渲染为原生 QQ 表情（切勿直接手写 `[狗头]` 纯文本）。',
      )
    } else {
      capLines.push(
        '- **行内表情**：当前聊天通道不支持 QQ 专用小黄脸标签，请直接使用标准 Unicode Emoji（如 🐶、😂、👍、😅），**绝对不要**手写 `[狗头]`、`[滑稽]` 这类方括号纯文本。',
      )
    }
    if (input.capabilities.allowPoke) {
      capLines.push('- **反戳一戳**：如果角色反应是反戳对方一下，可在回复中附带 `[[poke]]`。')
    }
    if (capLines.length > 0) {
      sections.push(`# 可用互动与能力（按需自然使用）\n${capLines.join('\n')}`)
    }
  }

  // 8. Current Trigger Message (with unpacked merged forward & staged multimodal media)
  const replyNote = input.triggerMessage.replyToUser
    ? `（回复 ${input.triggerMessage.replyToUser}）`
    : ''
  const triggerLines: string[] = [
    '# 当前需要你回复的消息',
    `${input.triggerMessage.userName}${replyNote}：${input.triggerMessage.content}`,
  ]

  if (input.triggerMessage.quoteText) {
    const qWho = input.triggerMessage.replyToUser ? `${input.triggerMessage.replyToUser}：` : ''
    triggerLines.push('', `## 被引用的原消息内容`, `${qWho}${input.triggerMessage.quoteText}`)
  }

  if (input.forwardTranscript) {
    triggerLines.push('', '## 附带的合并转发聊天记录', input.forwardTranscript)
  }

  if (input.stagedMedia && input.stagedMedia.length > 0) {
    triggerLines.push(
      '',
      '## 附带的多模态媒体文件（必须先调用 `view_file` 查看下列本地文件路径后再自然回应；回复群友时绝不要泄露本地路径或 `file://` 链接）',
      ...input.stagedMedia.map((f, idx) => {
        const src = f.source ? ` [来自:${f.source}]` : ''
        const lbl = f.label ? ` (${f.label})` : ''
        return `${idx + 1}. [${f.kind}]${src}${lbl} -> \`${f.localPath}\``
      }),
    )
  }

  triggerLines.push(
    '',
    `请直接以「${input.persona.name}」的身份回复上述发言，只输出要发送到聊天窗口的正文内容（可按需附带上述 [[react:...]] / [[sticker:...]] / [[face:...]] 指令）。`,
  )

  sections.push(triggerLines.join('\n'))

  return {
    prompt: sections.join('\n\n---\n\n'),
    meta: {
      loreCount: input.lore?.activated.length ?? 0,
      vividMemoryCount: input.memory?.vivid.length ?? 0,
      hazyMemoryCount: input.memory?.hazy.length ?? 0,
      reactivatedMemoryCount: input.memory?.reactivated.length ?? 0,
      profileCount: input.memory?.profiles.length ?? 0,
      workingMessageCount: input.workingMessages.length,
    },
  }
}

/**
 * Utility for converting OpenAI / `@luckylillia/plugin-aiprovider` `ChatMessage[]`
 * into a clean prompt string for native `agy-cli` execution.
 */
export function formatChatMessagesForAgy(
  input: string | Array<{ role: 'system' | 'user' | 'assistant'; content: string | Array<{ type: string; text?: string; url?: string }> }>,
): string {
  if (typeof input === 'string') return input
  if (input.length === 1 && input[0].role === 'user' && typeof input[0].content === 'string') {
    return input[0].content
  }
  const blocks: string[] = []
  for (const msg of input) {
    const content =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .map((part) => {
              if (part.type === 'text' && typeof part.text === 'string') return part.text
              if (part.type === 'image') return part.url ? `[Image: ${part.url}]` : '[Image]'
              return ''
            })
            .filter(Boolean)
            .join('\n')
    const label =
      msg.role === 'system' ? '[System]' : msg.role === 'assistant' ? '[Assistant]' : '[User]'
    blocks.push(`${label}\n${content}`)
  }
  return blocks.join('\n\n')
}
