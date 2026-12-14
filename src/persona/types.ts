/** Single user/assistant example turn for SillyTavern-style persona tone guidance. */
export interface DialogueExample {
  user: string
  assistant: string
}

/** Character persona profile compiled into layered chat prompts. */
export interface PersonaConfig {
  /** Character display name (also expands {{char}}) */
  name: string
  /** Alternative names / nicknames that people might call the bot */
  aliases: string[]
  /** Role, identity, and core background */
  description: string
  /** Personality traits and behavioral tendencies */
  personality: string
  /** Current setting / scenario context */
  scenario: string
  /** Extra system instructions / behavioral boundaries */
  systemPrompt: string
  /** Post-history / author's note style steering */
  postHistoryInstructions: string
  /** SillyTavern-style example dialogues */
  exampleDialogues: DialogueExample[]
}

/** Target verbosity mode for conversational responses. */
export type VerbosityLevel = 'concise' | 'balanced' | 'detailed'

/** Language style rules controlling tone, length hints, catchphrases, and anti-AI-cliché rules. */
export interface LanguageStyleConfig {
  /** Style preset name or custom label */
  name: string
  /** Tone description, e.g. '轻松自然、带点吐槽和冷幽默' */
  tone: string
  /** Target reply length style */
  verbosity: VerbosityLevel
  /** Max preferred characters in casual group chat (0 = unlimited) */
  maxCharsHint: number
  /** Catchphrases or signature expressions */
  catchphrases: string[]
  /** Expressions / clichés to avoid (e.g. '作为AI语言模型', '希望能帮到你') */
  avoidPhrases: string[]
  /** Formatting habits (emoji, kaomoji, punctuation, markdown usage) */
  formattingRules: string
  /** Whether to forbid typical AI bullet-list essay replies in casual chat */
  shouldAvoidAiCliche: boolean
  /** Optional delimiter for splitting a response into natural consecutive chat bubbles */
  multiBubbleDelimiter?: string
}

/** Named reusable persona preset (optionally bundled with a matching language style). */
export interface PersonaPreset {
  id: string
  label: string
  persona: Partial<PersonaConfig>
  style?: Partial<LanguageStyleConfig>
}

/** Per-group partial persona and style override. */
export interface GroupPersonaOverride {
  presetId?: string
  persona?: Partial<PersonaConfig>
  style?: Partial<LanguageStyleConfig>
}
