import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { Lorebook, LoreEntry, LorePosition, LoreRole, SelectiveLogic } from './types.js'

const SELECTIVE_LOGIC_MAP: Record<number, SelectiveLogic> = {
  0: 'AND_ANY',
  1: 'NOT_ALL',
  2: 'NOT_ANY',
  3: 'AND_ALL',
}

const POSITION_MAP: Record<number, LorePosition> = {
  0: 'before_char',
  1: 'after_char',
  2: 'before_an',
  3: 'after_an',
  4: 'at_depth',
  5: 'before_char',
  6: 'after_char',
}

const ROLE_MAP: Record<number, LoreRole> = {
  0: 'system',
  1: 'user',
  2: 'assistant',
}

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean)
  }
  if (typeof value === 'string') {
    return value
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}

function normalizeSelectiveLogic(value: unknown): SelectiveLogic {
  if (typeof value === 'number' && value in SELECTIVE_LOGIC_MAP) {
    return SELECTIVE_LOGIC_MAP[value]
  }
  if (typeof value === 'string') {
    const upper = value.toUpperCase()
    if (upper === 'AND_ANY' || upper === 'NOT_ALL' || upper === 'NOT_ANY' || upper === 'AND_ALL') {
      return upper
    }
  }
  return 'AND_ANY'
}

function normalizePosition(value: unknown): LorePosition {
  if (typeof value === 'number' && value in POSITION_MAP) {
    return POSITION_MAP[value]
  }
  if (typeof value === 'string') {
    const lower = value.toLowerCase()
    if (
      lower === 'before_char' ||
      lower === 'after_char' ||
      lower === 'before_an' ||
      lower === 'after_an' ||
      lower === 'at_depth'
    ) {
      return lower
    }
  }
  return 'before_char'
}

function normalizeRole(value: unknown): LoreRole {
  if (typeof value === 'number' && value in ROLE_MAP) {
    return ROLE_MAP[value]
  }
  if (value === 'system' || value === 'user' || value === 'assistant') {
    return value
  }
  return 'system'
}

function toNumber(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function toOptionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function toOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  return undefined
}

export function normalizeLoreEntry(
  raw: Record<string, unknown>,
  bookId: string,
  fallbackUid: string,
): LoreEntry {
  const uid = String(raw.uid ?? raw.id ?? fallbackUid)
  const keys = normalizeStringArray(raw.key ?? raw.keys)
  const secondaryKeys = normalizeStringArray(raw.keysecondary ?? raw.secondary_keys ?? raw.secondaryKeys)
  const disabled = typeof raw.disable === 'boolean' ? raw.disable : undefined
  const enabledField = typeof raw.enabled === 'boolean' ? raw.enabled : undefined
  const enabled = enabledField !== undefined ? enabledField : disabled !== undefined ? !disabled : true

  const useProbability = raw.useProbability !== false
  const rawProb = toNumber(raw.probability, 100)
  const probability = useProbability ? Math.max(0, Math.min(100, rawProb)) : 100

  const delayUntilRaw = raw.delayUntilRecursion ?? raw.delay_until_recursion
  const delayUntilRecursion =
    typeof delayUntilRaw === 'boolean'
      ? delayUntilRaw
        ? 1
        : 0
      : Math.max(0, toNumber(delayUntilRaw, 0))

  return {
    uid,
    comment: String(raw.comment ?? raw.name ?? raw.title ?? uid),
    keys,
    secondaryKeys,
    content: String(raw.content ?? '').trim(),
    enabled,
    constant: Boolean(raw.constant),
    selective: raw.selective !== undefined ? Boolean(raw.selective) : secondaryKeys.length > 0,
    selectiveLogic: normalizeSelectiveLogic(raw.selectiveLogic ?? raw.selective_logic),
    order: toNumber(raw.order ?? raw.insertion_order ?? raw.priority, 100),
    position: normalizePosition(raw.position),
    depth: Math.max(0, toNumber(raw.depth, 4)),
    role: normalizeRole(raw.role),
    probability,
    caseSensitive: toOptionalBoolean(raw.caseSensitive ?? raw.case_sensitive),
    matchWholeWords: toOptionalBoolean(raw.matchWholeWords ?? raw.match_whole_words),
    useRegex: Boolean(raw.useRegex ?? raw.use_regex ?? false),
    scanDepth: toOptionalNumber(raw.scanDepth ?? raw.scan_depth),
    sticky: Math.max(0, toNumber(raw.sticky, 0)),
    cooldown: Math.max(0, toNumber(raw.cooldown, 0)),
    delay: Math.max(0, toNumber(raw.delay, 0)),
    group: String(raw.group ?? '').trim(),
    groupWeight: Math.max(1, toNumber(raw.groupWeight ?? raw.group_weight, 100)),
    groupOverride: Boolean(raw.groupOverride ?? raw.group_override ?? false),
    preventRecursion: Boolean(raw.preventRecursion ?? raw.prevent_recursion ?? false),
    excludeRecursion: Boolean(raw.excludeRecursion ?? raw.exclude_recursion ?? false),
    delayUntilRecursion,
    ignoreBudget: Boolean(raw.ignoreBudget ?? raw.ignore_budget ?? false),
    bookId,
  }
}

/**
 * Parses a SillyTavern World Info JSON object (or Character Card V2 embedded character_book).
 */
export function parseLorebookJson(raw: unknown, fallbackId: string): Lorebook {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Invalid lorebook JSON for "${fallbackId}"`)
  }
  const root = raw as Record<string, unknown>

  // Support Character Card V2 embedded `data.character_book`
  const source =
    root.spec === 'chara_card_v2' &&
    root.data &&
    typeof root.data === 'object' &&
    (root.data as Record<string, unknown>).character_book &&
    typeof (root.data as Record<string, unknown>).character_book === 'object'
      ? ((root.data as Record<string, unknown>).character_book as Record<string, unknown>)
      : root

  const id = String(source.id ?? fallbackId).trim() || fallbackId
  const name = String(source.name ?? id).trim() || id

  const rawEntries = source.entries
  const entries: LoreEntry[] = []
  if (Array.isArray(rawEntries)) {
    rawEntries.forEach((item, idx) => {
      if (item && typeof item === 'object') {
        const entry = normalizeLoreEntry(item as Record<string, unknown>, id, String(idx))
        if (entry.content) entries.push(entry)
      }
    })
  } else if (rawEntries && typeof rawEntries === 'object') {
    for (const [key, item] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (item && typeof item === 'object') {
        const entry = normalizeLoreEntry(item as Record<string, unknown>, id, key)
        if (entry.content) entries.push(entry)
      }
    }
  }

  return {
    id,
    name,
    description: typeof source.description === 'string' ? source.description : undefined,
    scanDepth: toOptionalNumber(source.scan_depth ?? source.scanDepth),
    tokenBudget: toOptionalNumber(source.token_budget ?? source.tokenBudget),
    recursiveScanning: toOptionalBoolean(source.recursive_scanning ?? source.recursiveScanning),
    maxRecursionSteps: toOptionalNumber(source.max_recursion_steps ?? source.maxRecursionSteps),
    caseSensitive: toOptionalBoolean(source.case_sensitive ?? source.caseSensitive),
    matchWholeWords: toOptionalBoolean(source.match_whole_words ?? source.matchWholeWords),
    entries,
  }
}

export async function loadLorebookFile(filePath: string): Promise<Lorebook> {
  const raw = JSON.parse(await readFile(filePath, 'utf8'))
  const id = basename(filePath, extname(filePath))
  return parseLorebookJson(raw, id)
}

export async function loadLorebooksFromDir(dir: string): Promise<Lorebook[]> {
  let files: string[]
  try {
    files = await readdir(dir)
  } catch {
    return []
  }
  const books: Lorebook[] = []
  for (const file of files.sort()) {
    if (extname(file).toLowerCase() !== '.json') continue
    try {
      books.push(await loadLorebookFile(join(dir, file)))
    } catch {
      // skip invalid json files
    }
  }
  return books
}
