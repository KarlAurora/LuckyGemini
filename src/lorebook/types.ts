/**
 * SillyTavern-compatible World Info / Lorebook schema.
 * Supports both SillyTavern V2/V3 numeric enums and human-readable string enums.
 */
export type SelectiveLogic = 'AND_ANY' | 'NOT_ALL' | 'NOT_ANY' | 'AND_ALL'

/** Prompt injection slot for an activated lorebook entry. */
export type LorePosition =
  | 'before_char'
  | 'after_char'
  | 'before_em'
  | 'after_em'
  | 'before_an'
  | 'after_an'
  | 'at_depth'
  | 'outlet'

export type LoreEntryRole = 'system' | 'user' | 'assistant'

/** Normalized SillyTavern-compatible World Info entry. */
export interface LoreEntry {
  uid: string
  comment: string
  keys: string[]
  secondaryKeys: string[]
  content: string
  enabled: boolean
  constant: boolean
  selective: boolean
  selectiveLogic: SelectiveLogic
  order: number
  position: LorePosition
  depth: number
  /** Optional SillyTavern message role (`system` | `user` | `assistant`) for `at_depth` entries */
  role?: LoreEntryRole
  /** Optional outlet name when `position === 'outlet'` */
  outletName?: string
  probability: number
  caseSensitive?: boolean
  matchWholeWords?: boolean
  useRegex: boolean
  /** True when the entry explicitly set `useRegex: false` (disables `/.../` literal auto-regex) */
  useRegexExplicitFalse?: boolean
  scanDepth?: number
  sticky: number
  cooldown: number
  delay: number
  group: string
  groupWeight: number
  groupOverride: boolean
  preventRecursion: boolean
  excludeRecursion: boolean
  delayUntilRecursion: number
  ignoreBudget: boolean
  bookId: string
}

/** Normalized SillyTavern-compatible World Info / Lorebook collection. */
export interface Lorebook {
  id: string
  name: string
  scanDepth?: number
  recursiveScanning?: boolean
  maxRecursionSteps?: number
  caseSensitive?: boolean
  matchWholeWords?: boolean
  entries: LoreEntry[]
}

/** Global default scan settings for `LorebookEngine`. */
export interface LorebookScanConfig {
  defaultScanDepth: number
  tokenBudget: number
  recursiveScanning: boolean
  maxRecursionSteps: number
  caseSensitive: boolean
  matchWholeWords: boolean
  /** Character-to-token approximation ratio (default ~2.5 chars/token for mixed CJK/EN) */
  charsPerToken: number
}

/** Single activated lorebook entry returned by `LorebookEngine.scan()`. */
export interface LoreMatchResult {
  entry: LoreEntry
  matchedBy: 'constant' | 'sticky' | 'keyword' | 'recursion'
  matchedKeys: string[]
  recursionDepth: number
  estimatedTokens: number
}

/** Aggregated scan output grouped by prompt insertion position and token budget accounting. */
export interface LoreScanOutput {
  activated: LoreMatchResult[]
  byPosition: Record<LorePosition, LoreMatchResult[]>
  totalTokens: number
  /** Tokens counted against `tokenBudget` (excludes `ignoreBudget` entries) */
  budgetUsedTokens?: number
  budgetTruncated: number
}
