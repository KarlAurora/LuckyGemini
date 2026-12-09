import type { LanguageStyleConfig, PersonaConfig } from './types.js'

export interface MacroContext {
  charName: string
  userName?: string
  groupName?: string
  currentTime?: string
}

export function expandMacros(text: string, ctx: MacroContext): string {
  if (!text) return ''
  return text
    .replace(/\{\{char\}\}/gi, ctx.charName)
    .replace(/\{\{user\}\}/gi, ctx.userName ?? '群友')
    .replace(/\{\{group\}\}/gi, ctx.groupName ?? '当前群聊')
    .replace(/\{\{time\}\}/gi, ctx.currentTime ?? new Date().toLocaleString('zh-CN'))
}

export function compilePersonaBlock(persona: PersonaConfig, macros: MacroContext): string {
  const lines: string[] = []
  lines.push(`# 角色设定 (${persona.name})`)
  if (persona.aliases.length > 0) {
    lines.push(`- 常见称呼/别名：${persona.aliases.join('、')}`)
  }
  if (persona.description.trim()) {
    lines.push(`- 身份与背景：${expandMacros(persona.description.trim(), macros)}`)
  }
  if (persona.personality.trim()) {
    lines.push(`- 性格特征：${expandMacros(persona.personality.trim(), macros)}`)
  }
  if (persona.scenario.trim()) {
    lines.push(`- 当前场景：${expandMacros(persona.scenario.trim(), macros)}`)
  }
  if (persona.systemPrompt.trim()) {
    lines.push(`- 行为准则：${expandMacros(persona.systemPrompt.trim(), macros)}`)
  }
  return lines.join('\n')
}

const VERBOSITY_HINTS: Record<LanguageStyleConfig['verbosity'], string> = {
  concise: '简短精炼，通常 1~3 句即可，像真实的即时聊天回复。',
  balanced: '长短适中，视话题深度自然展开，不刻意敷衍也不啰嗦。',
  detailed: '可以展开细节与解释，保持逻辑清晰但避免机械八股。',
}

export function compileStyleBlock(style: LanguageStyleConfig, macros: MacroContext): string {
  const lines: string[] = []
  lines.push(`# 语言风格 (${style.name})`)
  if (style.tone.trim()) {
    lines.push(`- 语气基调：${expandMacros(style.tone.trim(), macros)}`)
  }
  lines.push(`- 篇幅控制：${VERBOSITY_HINTS[style.verbosity]}`)
  if (style.maxCharsHint > 0) {
    lines.push(`- 日常闲聊字数参考：尽量控制在约 ${style.maxCharsHint} 字以内（遇到需要详细解答的问题时可适当放宽）。`)
  }
  if (style.catchphrases.length > 0) {
    lines.push(`- 标志性口癖/习惯用语（自然点缀，切忌每句重复）：${style.catchphrases.join('、')}`)
  }
  if (style.formattingRules.trim()) {
    lines.push(`- 排版与表达习惯：${expandMacros(style.formattingRules.trim(), macros)}`)
  }
  if (style.avoidPhrases.length > 0) {
    lines.push(`- 禁止出现的出戏表达：${style.avoidPhrases.map((p) => `“${p}”`).join('、')}`)
  }
  if (style.antiAiCliché) {
    lines.push('- 真实感要求：绝不要使用客服套话、总分总模板或“首先/其次/最后”式 AI 腔。')
  }
  if (style.multiBubbleDelimiter) {
    lines.push(
      `- 连续发消息节奏：如果自然聊天需要分两条短消息发，可以用 \`${style.multiBubbleDelimiter}\` 分隔（多数时候一条即可，不要强行拆分）。`,
    )
  }
  return lines.join('\n')
}

export function compileExampleDialogues(persona: PersonaConfig, macros: MacroContext): string {
  if (!persona.exampleDialogues.length) return ''
  const lines = ['# 对话示例（仅参考语气与节奏，不要照搬内容）']
  for (const pair of persona.exampleDialogues) {
    lines.push(`用户：${expandMacros(pair.user, macros)}`)
    lines.push(`${persona.name}：${expandMacros(pair.assistant, macros)}`)
  }
  return lines.join('\n')
}
