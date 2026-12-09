/**
 * SillyTavern-compatible World Info / Lorebook schema.
 * Supports both SillyTavern V2/V3 numeric enums and human-readable string enums.
 */
export type SelectiveLogic = 'AND_ANY' | 'NOT_ALL' | 'NOT_ANY' | 'AND_ALL'

export type LorePosition =
  | 'before_char'
  | 'after_char'
  | 'before_an'
  | 'after_an'
  | 'at_depth'

export type LoreRole = 'system' | 'user' | 'assistant'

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
  role: LoreRole
  probability: number
  caseSensitive?: boolean
  matchWholeWords?: boolean
  useRegex: boolean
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

export interface Lorebook {
  id: string
  name: string
  description?: string
  scanDepth?: number
  tokenBudget?: number
  recursiveScanning?: boolean
  maxRecursionSteps?: number
  caseSensitive?: boolean
  matchWholeWords?: boolean
  entries: LoreEntry[]
}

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

export interface LoreMatchResult {
  entry: LoreEntry
  matchedBy: 'constant' | 'sticky' | 'keyword' | 'recursion'
  matchedKeys: string[]
  recursionDepth: number
  estimatedTokens: number
}

export interface LoreScanOutput {
  activated: LoreMatchResult[]
  byPosition: Record<LorePosition, LoreMatchResult[]>
  totalTokens: number
  budgetTruncated: number
}
