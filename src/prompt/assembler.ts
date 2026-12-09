import type { LoreScanOutput } from '../lorebook/types.js'
import type { MemoryRecallResult, WorkingMessage } from '../memory/types.js'
import {
  compileExampleDialogues,
  compilePersonaBlock,
  compileStyleBlock,
  expandMacros,
  type MacroContext,
} from '../persona/compiler.js'
import type { LanguageStyleConfig, PersonaConfig } from '../persona/types.js'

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
  }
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

  // 8. Current Trigger Message
  const replyNote = input.triggerMessage.replyToUser
    ? `（回复 ${input.triggerMessage.replyToUser}）`
    : ''
  sections.push(
    [
      '# 当前需要你回复的消息',
      `${input.triggerMessage.userName}${replyNote}：${input.triggerMessage.content}`,
      '',
      `请直接以「${input.persona.name}」的身份回复上述发言，只输出要发送到聊天窗口的正文内容。`,
    ].join('\n'),
  )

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
