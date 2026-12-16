import type { LanguageStyleConfig, PersonaConfig } from './types.js'

const MACRO_CHAR_REGEX = /\{\{char\}\}/gi
const MACRO_USER_REGEX = /\{\{user\}\}/gi
const MACRO_GROUP_REGEX = /\{\{group\}\}/gi
const MACRO_TIME_REGEX = /\{\{time\}\}/gi
const MACRO_OUTLET_REGEX = /\{\{outlet::([^}]+)\}\}/gi

const DEFAULT_USER_LABEL = '群友'
const DEFAULT_GROUP_LABEL = '当前群聊'

const VERBOSITY_HINTS: Record<LanguageStyleConfig['verbosity'], string> = {
  concise: '简短精炼，通常 1~3 句即可，像真实的即时聊天回复。',
  balanced: '长短适中，视话题深度自然展开，不刻意敷衍也不啰嗦。',
  detailed: '可以展开细节与解释，保持逻辑清晰但避免机械八股。',
}

/** Macro substitution values expanded across persona, style, and lorebook templates. */
export interface MacroContext {
  charName: string
  userName?: string
  groupName?: string
  currentTime?: string
  /** Resolved SillyTavern `position: 'outlet'` lorebook blocks keyed by normalized outlet name. */
  outlets?: Record<string, string>
  /** Optional observer called with the normalized outlet name whenever `{{outlet::Name}}` expands. */
  onOutletUsed?: (normalizedName: string) => void
}

/**
 * Expands SillyTavern-compatible template macros (`{{char}}`, `{{user}}`, `{{group}}`,
 * `{{time}}`, and `{{outlet::Name}}`).
 */
export function expandMacros(text: string, macroContext: MacroContext): string {
  if (!text) return ''
  const charName = macroContext.charName
  const userName = macroContext.userName ?? DEFAULT_USER_LABEL
  const groupName = macroContext.groupName ?? DEFAULT_GROUP_LABEL
  let cachedCurrentTime: string | undefined

  let expanded = text
    .replace(MACRO_CHAR_REGEX, () => charName)
    .replace(MACRO_USER_REGEX, () => userName)
    .replace(MACRO_GROUP_REGEX, () => groupName)
    .replace(MACRO_TIME_REGEX, () => {
      cachedCurrentTime ??= macroContext.currentTime ?? new Date().toLocaleString('zh-CN')
      return cachedCurrentTime
    })

  if (expanded.includes('{{')) {
    expanded = expanded.replace(MACRO_OUTLET_REGEX, (_match, rawName: string) => {
      const normalizedKey = rawName.trim().toLowerCase()
      if (!normalizedKey) return ''
      const content = macroContext.outlets?.[normalizedKey]
      if (content) {
        macroContext.onOutletUsed?.(normalizedKey)
        return content
      }
      return ''
    })
  }

  return expanded
}

/**
 * Compiles a `PersonaConfig` into a structured Markdown prompt block with expanded macros.
 */
export function compilePersonaBlock(persona: PersonaConfig, macroContext: MacroContext): string {
  const lines: string[] = [`# 角色设定 (${persona.name})`]
  if (persona.aliases.length > 0) {
    lines.push(`- 常见称呼/别名：${persona.aliases.join('、')}`)
  }
  if (persona.description.trim()) {
    lines.push(`- 身份与背景：${expandMacros(persona.description.trim(), macroContext)}`)
  }
  if (persona.personality.trim()) {
    lines.push(`- 性格特征：${expandMacros(persona.personality.trim(), macroContext)}`)
  }
  if (persona.scenario.trim()) {
    lines.push(`- 当前场景：${expandMacros(persona.scenario.trim(), macroContext)}`)
  }
  if (persona.systemPrompt.trim()) {
    lines.push(`- 行为准则：${expandMacros(persona.systemPrompt.trim(), macroContext)}`)
  }
  return lines.join('\n')
}

/**
 * Compiles a `LanguageStyleConfig` into a structured Markdown prompt block.
 */
export function compileStyleBlock(style: LanguageStyleConfig, macroContext: MacroContext): string {
  const lines: string[] = [`# 语言风格 (${style.name})`]
  if (style.tone.trim()) {
    lines.push(`- 语气基调：${expandMacros(style.tone.trim(), macroContext)}`)
  }
  lines.push(`- 篇幅控制：${VERBOSITY_HINTS[style.verbosity]}`)
  if (style.maxCharsHint > 0) {
    lines.push(
      `- 日常闲聊字数参考：尽量控制在约 ${style.maxCharsHint} 字以内（遇到需要详细解答的问题时可适当放宽）。`,
    )
  }
  if (style.catchphrases.length > 0) {
    lines.push(`- 标志性口癖/习惯用语（自然点缀，切忌每句重复）：${style.catchphrases.join('、')}`)
  }
  if (style.formattingRules.trim()) {
    lines.push(`- 排版与表达习惯：${expandMacros(style.formattingRules.trim(), macroContext)}`)
  }
  if (style.avoidPhrases.length > 0) {
    lines.push(`- 禁止出现的出戏表达：${style.avoidPhrases.map((phrase) => `“${phrase}”`).join('、')}`)
  }
  if (style.shouldAvoidAiCliche) {
    lines.push('- 真实感要求：绝不要使用客服套话、总分总模板或“首先/其次/最后”式 AI 腔。')
  }
  if (style.multiBubbleDelimiter) {
    lines.push(
      `- 连续发消息节奏：如果自然聊天需要分两条短消息发，可以用 \`${style.multiBubbleDelimiter}\` 分隔（多数时候一条即可，不要强行拆分）。`,
    )
  }
  return lines.join('\n')
}

/**
 * Compiles a persona's example dialogue turns into a few-shot tone reference section.
 */
export function compileExampleDialogues(persona: PersonaConfig, macroContext: MacroContext): string {
  if (!persona.exampleDialogues.length) return ''
  const lines = ['# 对话示例（仅参考语气与节奏，不要照搬内容）']
  for (const pair of persona.exampleDialogues) {
    lines.push(`用户：${expandMacros(pair.user, macroContext)}`)
    lines.push(`${persona.name}：${expandMacros(pair.assistant, macroContext)}`)
  }
  return lines.join('\n')
}
