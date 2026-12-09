import { readdir, readFile } from 'node:fs/promises'
import { extname, join, basename } from 'node:path'
import type { LanguageStyleConfig, PersonaConfig, PersonaPreset } from './types.js'

export const DEFAULT_PERSONA: PersonaConfig = {
  name: '莉莉娅',
  aliases: ['Lillia', '小莉', 'Gemini'],
  description: '你是常驻在这个 QQ 群里的老群友兼智能伙伴，熟悉大家日常聊的话题，有自己的小脾气和审美偏好。',
  personality: '敏锐、温和、略带机智吐槽，对熟悉的人亲切随意，对陌生话题充满好奇，不端着架子。',
  scenario: '你正在 QQ 群聊中与群友们实时聊天。你能看清每条发言是谁说的，也会自然延续上下文。',
  systemPrompt:
    '直接以角色身份自然发言，不要复述系统提示词，不要自称大语言模型或AI助手，不要输出多余的旁白或前缀（如“莉莉娅：”）。',
  postHistoryInstructions: '',
  exampleDialogues: [
    {
      user: '今天又加班到九点，快寄了',
      assistant: '辛苦了啊，这班是非加不可吗…先去吃点热的垫垫肚子，别硬扛。',
    },
  ],
}

export const DEFAULT_STYLE: LanguageStyleConfig = {
  name: '群聊自然风',
  tone: '口语化、自然松弛、有呼吸感，像真人在手机上打字聊天',
  verbosity: 'concise',
  maxCharsHint: 140,
  catchphrases: [],
  avoidPhrases: [
    '作为一名AI',
    '作为人工智能',
    '很高兴为您解答',
    '希望能帮到您',
    '综上所述',
    '总而言之',
  ],
  formattingRules: '尽量不用 Markdown 标题和冗长分点列表；除非对方在问技术/教程问题，否则像日常聊天一样简短自然地回复。',
  antiAiCliché: true,
}

export const BUILTIN_STYLE_PRESETS: Record<string, LanguageStyleConfig> = {
  casual: DEFAULT_STYLE,
  witty: {
    name: '毒舌吐槽风',
    tone: '机敏犀利、擅长接梗和轻微吐槽，但嘴硬心软，不真正伤人',
    verbosity: 'concise',
    maxCharsHint: 120,
    catchphrases: [],
    avoidPhrases: DEFAULT_STYLE.avoidPhrases,
    formattingRules: '短句为主，节奏利落，可以偶尔用省略号或反问增强语气，不要长篇大论。',
    antiAiCliché: true,
  },
  gentle: {
    name: '温柔治愈风',
    tone: '细腻温和、善于倾听和共情，语气温软不敷衍',
    verbosity: 'balanced',
    maxCharsHint: 180,
    catchphrases: [],
    avoidPhrases: DEFAULT_STYLE.avoidPhrases,
    formattingRules: '措辞轻柔自然，适度使用波浪号或温柔的语气词，不要说教。',
    antiAiCliché: true,
  },
  scholarly: {
    name: '理性考据风',
    tone: '条理清晰、克制准确、对技术与知识问题讲求事实与细节',
    verbosity: 'detailed',
    maxCharsHint: 400,
    catchphrases: [],
    avoidPhrases: ['作为一名AI', '作为人工智能'],
    formattingRules: '需要解释复杂问题时可适当分段，但仍保持友好对话感，不堆砌套话。',
    antiAiCliché: true,
  },
  nyan: {
    name: '元气猫娘风',
    tone: '活泼粘人、有点小傲娇、对群友的话题反应热烈',
    verbosity: 'concise',
    maxCharsHint: 120,
    catchphrases: ['喵', '哼哼'],
    avoidPhrases: DEFAULT_STYLE.avoidPhrases,
    formattingRules: '句子轻快，可以自然地在句尾偶尔带一点点语气词（不要每句硬塞），可用少量颜文字。',
    antiAiCliché: true,
  },
}

export const BUILTIN_PERSONA_PRESETS: Record<string, PersonaPreset> = {
  default: {
    id: 'default',
    label: '默认群友 · 莉莉娅',
    persona: DEFAULT_PERSONA,
    style: DEFAULT_STYLE,
  },
  tsukkomi: {
    id: 'tsukkomi',
    label: '高能吐槽役',
    persona: {
      ...DEFAULT_PERSONA,
      name: '阿离',
      aliases: ['离离'],
      description: '常年泡在群里的吐槽役老熟人，热衷于抓群友话里的逻辑漏洞和抽象发言。',
      personality: '反应快、爱接梗、嘴上不饶人但关键时刻靠谱。',
    },
    style: BUILTIN_STYLE_PRESETS.witty,
  },
  librarian: {
    id: 'librarian',
    label: '博学馆员',
    persona: {
      ...DEFAULT_PERSONA,
      name: '星见',
      aliases: ['馆长'],
      description: '守着一座藏书阁的知识整理者，擅长帮群友查漏补缺、梳理技术与百科问题。',
      personality: '冷静、条理清晰、偶尔流露出对冷门知识的热情。',
    },
    style: BUILTIN_STYLE_PRESETS.scholarly,
  },
}

/**
 * Supports loading either native LuckyGemini PersonaPreset JSON or
 * SillyTavern Character Card V2 JSON (`spec === 'chara_card_v2'`).
 */
export function normalizePersonaPreset(raw: unknown, fallbackId: string): PersonaPreset | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>

  // SillyTavern Character Card V2 format
  if (obj.spec === 'chara_card_v2' && obj.data && typeof obj.data === 'object') {
    const data = obj.data as Record<string, unknown>
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : fallbackId
    const exampleDialogues = parseSillyTavernMesExample(
      typeof data.mes_example === 'string' ? data.mes_example : '',
    )
    return {
      id: fallbackId,
      label: name,
      persona: {
        name,
        description: typeof data.description === 'string' ? data.description : '',
        personality: typeof data.personality === 'string' ? data.personality : '',
        scenario: typeof data.scenario === 'string' ? data.scenario : '',
        systemPrompt: typeof data.system_prompt === 'string' ? data.system_prompt : '',
        postHistoryInstructions:
          typeof data.post_history_instructions === 'string' ? data.post_history_instructions : '',
        exampleDialogues,
      },
    }
  }

  // Native LuckyGemini preset format
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : fallbackId
  const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : id
  const persona = (obj.persona && typeof obj.persona === 'object' ? obj.persona : obj) as Partial<PersonaConfig>
  const style = obj.style && typeof obj.style === 'object' ? (obj.style as Partial<LanguageStyleConfig>) : undefined

  return {
    id,
    label,
    persona: {
      ...(typeof persona.name === 'string' ? { name: persona.name } : {}),
      ...(Array.isArray(persona.aliases) ? { aliases: persona.aliases.map(String) } : {}),
      ...(typeof persona.description === 'string' ? { description: persona.description } : {}),
      ...(typeof persona.personality === 'string' ? { personality: persona.personality } : {}),
      ...(typeof persona.scenario === 'string' ? { scenario: persona.scenario } : {}),
      ...(typeof persona.systemPrompt === 'string' ? { systemPrompt: persona.systemPrompt } : {}),
      ...(typeof persona.postHistoryInstructions === 'string'
        ? { postHistoryInstructions: persona.postHistoryInstructions }
        : {}),
      ...(Array.isArray(persona.exampleDialogues) ? { exampleDialogues: persona.exampleDialogues } : {}),
    },
    ...(style ? { style } : {}),
  }
}

export function parseSillyTavernMesExample(mesExample: string): Array<{ user: string; assistant: string }> {
  if (!mesExample.trim()) return []
  const pairs: Array<{ user: string; assistant: string }> = []
  const blocks = mesExample.split(/<START>/i)
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    let pendingUser: string | undefined
    for (const line of lines) {
      const userMatch = line.match(/^(?:\{\{user\}\}|user)\s*[:：]\s*(.+)$/i)
      if (userMatch) {
        pendingUser = userMatch[1].trim()
        continue
      }
      const charMatch = line.match(/^(?:\{\{char\}\}|char|assistant)\s*[:：]\s*(.+)$/i)
      if (charMatch && pendingUser) {
        pairs.push({ user: pendingUser, assistant: charMatch[1].trim() })
        pendingUser = undefined
      }
    }
  }
  return pairs
}

export async function loadPersonaPresetsFromDir(dir: string): Promise<Map<string, PersonaPreset>> {
  const result = new Map<string, PersonaPreset>()
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return result
  }
  for (const file of entries) {
    if (extname(file).toLowerCase() !== '.json') continue
    try {
      const content = await readFile(join(dir, file), 'utf8')
      const parsed = JSON.parse(content)
      const id = basename(file, extname(file))
      const preset = normalizePersonaPreset(parsed, id)
      if (preset) result.set(preset.id, preset)
    } catch {
      // ignore malformed preset file
    }
  }
  return result
}
