import { loadJsonFilesFromDir } from '../utils/fs.js'
import type { DialogueExample, LanguageStyleConfig, PersonaConfig, PersonaPreset } from './types.js'

const ST_START_SPLIT_RE = /<START>/i
const LINE_SPLIT_RE = /\r?\n/
const ST_USER_LINE_RE = /^(?:\{\{user\}\}|user)\s*[:：]\s*(.*)$/i
const ST_CHAR_LINE_RE = /^(?:\{\{char\}\}|char|assistant)\s*[:：]\s*(.*)$/i
const CUSTOM_PRESET_ID = 'custom'

/** Built-in default persona configuration (`莉莉娅`). */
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

/** Built-in default casual group chat language style configuration. */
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
  shouldAvoidAiCliche: true,
}

/** Catalog of built-in language style presets keyed by preset ID. */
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
    shouldAvoidAiCliche: true,
  },
  gentle: {
    name: '温柔治愈风',
    tone: '细腻温和、善于倾听和共情，语气温软不敷衍',
    verbosity: 'balanced',
    maxCharsHint: 180,
    catchphrases: [],
    avoidPhrases: DEFAULT_STYLE.avoidPhrases,
    formattingRules: '措辞轻柔自然，适度使用波浪号或温柔的语气词，不要说教。',
    shouldAvoidAiCliche: true,
  },
  scholarly: {
    name: '理性考据风',
    tone: '条理清晰、克制准确、对技术与知识问题讲求事实与细节',
    verbosity: 'detailed',
    maxCharsHint: 400,
    catchphrases: [],
    avoidPhrases: ['作为一名AI', '作为人工智能'],
    formattingRules: '需要解释复杂问题时可适当分段，但仍保持友好对话感，不堆砌套话。',
    shouldAvoidAiCliche: true,
  },
  nyan: {
    name: '元气猫娘风',
    tone: '活泼粘人、有点小傲娇、对群友的话题反应热烈',
    verbosity: 'concise',
    maxCharsHint: 120,
    catchphrases: ['喵', '哼哼'],
    avoidPhrases: DEFAULT_STYLE.avoidPhrases,
    formattingRules: '句子轻快，可以自然地在句尾偶尔带一点点语气词（不要每句硬塞），可用少量颜文字。',
    shouldAvoidAiCliche: true,
  },
}

/** Catalog of built-in persona presets keyed by preset ID. */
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
 * Transparently migrates legacy `antiAiCliché` fields to `shouldAvoidAiCliche` on style objects.
 */
export function normalizeStylePartial(
  raw: Record<string, unknown> | undefined,
): { style?: Partial<LanguageStyleConfig>; wasMigrated: boolean } {
  if (!raw || typeof raw !== 'object') return { style: undefined, wasMigrated: false }
  const normalized: Record<string, unknown> = { ...raw }
  let wasMigrated = false
  if ('antiAiCliché' in normalized) {
    if (
      typeof normalized.shouldAvoidAiCliche !== 'boolean' &&
      typeof normalized.antiAiCliché === 'boolean'
    ) {
      normalized.shouldAvoidAiCliche = normalized.antiAiCliché
    }
    delete normalized.antiAiCliché
    wasMigrated = true
  }
  return { style: normalized as Partial<LanguageStyleConfig>, wasMigrated }
}

/**
 * Resolves effective persona and style by layering base config, global presets,
 * and optional per-scope workspace overrides.
 */
export function resolvePersonaAndStyleLayers(params: {
  basePersona: PersonaConfig
  baseStyle: LanguageStyleConfig & { antiAiCliché?: boolean }
  globalPersonaPresetId?: string
  globalStylePresetId?: string
  filePresets: Map<string, PersonaPreset>
  override?: {
    presetId?: string
    stylePresetId?: string
    persona?: Partial<PersonaConfig>
    style?: Partial<LanguageStyleConfig> & { antiAiCliché?: boolean }
  }
}): { persona: PersonaConfig; style: LanguageStyleConfig } {
  const normalizedBaseStyle = normalizeStylePartial(
    params.baseStyle as unknown as Record<string, unknown>,
  ).style as LanguageStyleConfig

  let persona: PersonaConfig = {
    name: params.basePersona.name,
    aliases: [...params.basePersona.aliases],
    description: params.basePersona.description,
    personality: params.basePersona.personality,
    scenario: params.basePersona.scenario,
    systemPrompt: params.basePersona.systemPrompt,
    postHistoryInstructions: params.basePersona.postHistoryInstructions,
    exampleDialogues: [...params.basePersona.exampleDialogues],
  }

  let style: LanguageStyleConfig = {
    name: normalizedBaseStyle.name,
    tone: normalizedBaseStyle.tone,
    verbosity: normalizedBaseStyle.verbosity,
    maxCharsHint: normalizedBaseStyle.maxCharsHint,
    catchphrases: [...normalizedBaseStyle.catchphrases],
    avoidPhrases: [...normalizedBaseStyle.avoidPhrases],
    formattingRules: normalizedBaseStyle.formattingRules,
    shouldAvoidAiCliche: normalizedBaseStyle.shouldAvoidAiCliche ?? true,
    multiBubbleDelimiter: normalizedBaseStyle.multiBubbleDelimiter || undefined,
  }

  const applyPresetById = (presetId?: string) => {
    if (!presetId || presetId === CUSTOM_PRESET_ID) return
    const preset = params.filePresets.get(presetId) ?? BUILTIN_PERSONA_PRESETS[presetId]
    if (!preset) return
    persona = { ...persona, ...preset.persona }
    if (preset.style) {
      const { style: cleanPresetStyle } = normalizeStylePartial(
        preset.style as unknown as Record<string, unknown>,
      )
      if (cleanPresetStyle) style = { ...style, ...cleanPresetStyle }
    }
  }

  const applyStylePresetById = (stylePresetId?: string) => {
    if (!stylePresetId || stylePresetId === CUSTOM_PRESET_ID) return
    const preset = BUILTIN_STYLE_PRESETS[stylePresetId]
    if (preset) style = { ...style, ...preset }
  }

  applyPresetById(params.globalPersonaPresetId)
  applyStylePresetById(params.globalStylePresetId)

  if (params.override) {
    applyPresetById(params.override.presetId)
    applyStylePresetById(params.override.stylePresetId)
    if (params.override.persona) {
      persona = { ...persona, ...params.override.persona }
    }
    if (params.override.style) {
      const { style: cleanOverrideStyle } = normalizeStylePartial(
        params.override.style as unknown as Record<string, unknown>,
      )
      if (cleanOverrideStyle) style = { ...style, ...cleanOverrideStyle }
    }
  }

  return { persona, style }
}

function parseSillyTavernMesExample(mesExample: string): DialogueExample[] {
  if (!mesExample.trim()) return []
  const pairs: DialogueExample[] = []
  const blocks = mesExample.split(ST_START_SPLIT_RE)

  for (const block of blocks) {
    const rawLines = block.split(LINE_SPLIT_RE)
    let activeSpeaker: 'user' | 'char' | undefined
    let userLines: string[] = []
    let charLines: string[] = []

    const flushPair = () => {
      const userText = userLines.join('\n').trim()
      const charText = charLines.join('\n').trim()
      if (userText && charText) {
        pairs.push({ user: userText, assistant: charText })
      }
      userLines = []
      charLines = []
    }

    for (const rawLine of rawLines) {
      const line = rawLine.trim()
      if (!line) continue

      const userMatch = line.match(ST_USER_LINE_RE)
      if (userMatch) {
        if (charLines.length > 0) flushPair()
        else if (userLines.length > 0) userLines = []
        activeSpeaker = 'user'
        if (userMatch[1].trim()) userLines.push(userMatch[1].trim())
        continue
      }

      const charMatch = line.match(ST_CHAR_LINE_RE)
      if (charMatch) {
        activeSpeaker = 'char'
        if (charMatch[1].trim()) charLines.push(charMatch[1].trim())
        continue
      }

      // Preserve multi-line continuation lines for whichever speaker is currently active
      if (activeSpeaker === 'user') {
        userLines.push(line)
      } else if (activeSpeaker === 'char') {
        charLines.push(line)
      }
    }

    if (userLines.length > 0 && charLines.length > 0) {
      flushPair()
    }
  }

  return pairs
}

/**
 * Parses either a native LuckyGemini `PersonaPreset` JSON object or a
 * SillyTavern Character Card V2/V3 JSON object (`spec === 'chara_card_v2' | 'chara_card_v3'`).
 */
export function normalizePersonaPreset(raw: unknown, fallbackId: string): PersonaPreset | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rawRecord = raw as Record<string, unknown>

  // SillyTavern Character Card V2 / V3 format
  if (
    (rawRecord.spec === 'chara_card_v2' || rawRecord.spec === 'chara_card_v3') &&
    rawRecord.data &&
    typeof rawRecord.data === 'object'
  ) {
    const cardData = rawRecord.data as Record<string, unknown>
    const name = typeof cardData.name === 'string' && cardData.name.trim() ? cardData.name.trim() : fallbackId
    const exampleDialogues = parseSillyTavernMesExample(
      typeof cardData.mes_example === 'string' ? cardData.mes_example : '',
    )
    return {
      id: fallbackId,
      label: name,
      persona: {
        name,
        aliases: [],
        description: typeof cardData.description === 'string' ? cardData.description : '',
        personality: typeof cardData.personality === 'string' ? cardData.personality : '',
        scenario: typeof cardData.scenario === 'string' ? cardData.scenario : '',
        systemPrompt: typeof cardData.system_prompt === 'string' ? cardData.system_prompt : '',
        postHistoryInstructions:
          typeof cardData.post_history_instructions === 'string'
            ? cardData.post_history_instructions
            : '',
        exampleDialogues,
      },
    }
  }

  // Native LuckyGemini preset format
  const id = typeof rawRecord.id === 'string' && rawRecord.id.trim() ? rawRecord.id.trim() : fallbackId
  const label = typeof rawRecord.label === 'string' && rawRecord.label.trim() ? rawRecord.label.trim() : id
  const persona = (
    rawRecord.persona && typeof rawRecord.persona === 'object' ? rawRecord.persona : rawRecord
  ) as Partial<PersonaConfig>
  const { style } =
    rawRecord.style && typeof rawRecord.style === 'object'
      ? normalizeStylePartial(rawRecord.style as Record<string, unknown>)
      : { style: undefined }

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

/**
 * Loads all `.json` persona presets (native or SillyTavern V2 cards) from `dir` into an ID-keyed map.
 */
export async function loadPersonaPresetsFromDir(dir: string): Promise<Map<string, PersonaPreset>> {
  const loaded = await loadJsonFilesFromDir(dir, (raw, fallbackId) =>
    normalizePersonaPreset(raw, fallbackId),
  )
  const presetsById = new Map<string, PersonaPreset>()
  for (const preset of loaded) {
    presetsById.set(preset.id, preset)
  }
  return presetsById
}
