import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { normalizeStringList } from '../utils/collections.js'
import { loadJsonFilesFromDir } from '../utils/fs.js'
import { clamp } from '../utils/math.js'
import type { Lorebook, LoreEntry, LoreEntryRole, LorePosition, SelectiveLogic } from './types.js'

const DEFAULT_LORE_ORDER = 100
const DEFAULT_LORE_DEPTH = 4
const DEFAULT_LORE_PROBABILITY = 100
const DEFAULT_GROUP_WEIGHT = 100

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
  5: 'before_em',
  6: 'after_em',
  7: 'outlet',
}

const ROLE_MAP: Record<number, LoreEntryRole> = {
  0: 'system',
  1: 'user',
  2: 'assistant',
}

function normalizeRole(value: unknown): LoreEntryRole | undefined {
  if (typeof value === 'number' && value in ROLE_MAP) {
    return ROLE_MAP[value]
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (lower === 'system' || lower === 'user' || lower === 'assistant') {
      return lower
    }
  }
  return undefined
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
      lower === 'before_em' ||
      lower === 'after_em' ||
      lower === 'before_an' ||
      lower === 'after_an' ||
      lower === 'at_depth' ||
      lower === 'outlet'
    ) {
      return lower
    }
  }
  return 'before_char'
}

function parseNumber(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return fallback
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Normalizes a raw SillyTavern V2/V3 World Info entry object into a typed `LoreEntry`.
 */
export function normalizeLoreEntry(
  raw: Record<string, unknown>,
  bookId: string,
  fallbackUid: string,
): LoreEntry {
  // SillyTavern V2/V3 Character Cards store authoritative World Info fields inside `entry.extensions`
  const ext =
    raw.extensions && typeof raw.extensions === 'object' && !Array.isArray(raw.extensions)
      ? (raw.extensions as Record<string, unknown>)
      : {}
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) {
      if (ext[key] !== undefined && ext[key] !== null) return ext[key]
    }
    for (const key of keys) {
      if (raw[key] !== undefined && raw[key] !== null) return raw[key]
    }
    return undefined
  }

  const uid = String(raw.uid ?? raw.id ?? fallbackUid)
  const keys = normalizeStringList(raw.key ?? raw.keys)
  const secondaryKeys = normalizeStringList(
    raw.keysecondary ?? raw.secondary_keys ?? raw.secondaryKeys ?? ext.secondary_keys,
  )
  const isDisabled = typeof raw.disable === 'boolean' ? raw.disable : undefined
  const enabledField = typeof raw.enabled === 'boolean' ? raw.enabled : undefined
  const enabled = enabledField !== undefined ? enabledField : isDisabled !== undefined ? !isDisabled : true

  const useProbabilityRaw = pick('useProbability', 'use_probability')
  const useProbability = useProbabilityRaw !== false
  const rawProbability = parseNumber(pick('probability'), DEFAULT_LORE_PROBABILITY)
  const probability = useProbability ? clamp(rawProbability, 0, 100) : DEFAULT_LORE_PROBABILITY

  const delayUntilRaw = pick('delayUntilRecursion', 'delay_until_recursion')
  const delayUntilRecursion =
    typeof delayUntilRaw === 'boolean'
      ? delayUntilRaw
        ? 1
        : 0
      : Math.max(0, parseNumber(delayUntilRaw, 0))

  const rawUseRegex = pick('useRegex', 'use_regex')
  const role = normalizeRole(pick('role'))
  const rawOutlet = pick('outletName', 'outlet_name')
  const outletName = typeof rawOutlet === 'string' && rawOutlet.trim() ? rawOutlet.trim() : undefined

  return {
    uid,
    comment: String(raw.comment ?? raw.name ?? raw.title ?? uid),
    keys,
    secondaryKeys,
    content: String(raw.content ?? '').trim(),
    enabled,
    constant: Boolean(raw.constant ?? ext.constant),
    selective: raw.selective !== undefined ? Boolean(raw.selective) : secondaryKeys.length > 0,
    selectiveLogic: normalizeSelectiveLogic(pick('selectiveLogic', 'selective_logic')),
    order: parseNumber(raw.order ?? raw.insertion_order ?? raw.priority ?? ext.display_index, DEFAULT_LORE_ORDER),
    position: normalizePosition(pick('position')),
    depth: Math.max(0, parseNumber(pick('depth'), DEFAULT_LORE_DEPTH)),
    ...(role ? { role } : {}),
    ...(outletName ? { outletName } : {}),
    probability,
    caseSensitive: parseOptionalBoolean(pick('caseSensitive', 'case_sensitive')),
    matchWholeWords: parseOptionalBoolean(pick('matchWholeWords', 'match_whole_words')),
    useRegex: rawUseRegex === true,
    ...(rawUseRegex === false ? { useRegexExplicitFalse: true } : {}),
    scanDepth: parseOptionalNumber(pick('scanDepth', 'scan_depth')),
    sticky: Math.max(0, parseNumber(pick('sticky'), 0)),
    cooldown: Math.max(0, parseNumber(pick('cooldown'), 0)),
    delay: Math.max(0, parseNumber(pick('delay'), 0)),
    group: String(pick('group') ?? '').trim(),
    groupWeight: Math.max(1, parseNumber(pick('groupWeight', 'group_weight'), DEFAULT_GROUP_WEIGHT)),
    groupOverride: Boolean(pick('groupOverride', 'group_override')),
    preventRecursion: Boolean(pick('preventRecursion', 'prevent_recursion')),
    excludeRecursion: Boolean(pick('excludeRecursion', 'exclude_recursion')),
    delayUntilRecursion,
    ignoreBudget: Boolean(pick('ignoreBudget', 'ignore_budget')),
    bookId,
  }
}

/**
 * Parses a SillyTavern World Info JSON object (or Character Card V2/V3 embedded `character_book`).
 */
export function parseLorebookJson(raw: unknown, fallbackId: string): Lorebook {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Invalid lorebook JSON for "${fallbackId}"`)
  }
  const root = raw as Record<string, unknown>

  // Support Character Card V2 & V3 embedded `data.character_book`
  const isCharacterCard = root.spec === 'chara_card_v2' || root.spec === 'chara_card_v3'
  const embeddedBook =
    isCharacterCard &&
    root.data &&
    typeof root.data === 'object' &&
    (root.data as Record<string, unknown>).character_book &&
    typeof (root.data as Record<string, unknown>).character_book === 'object'
      ? ((root.data as Record<string, unknown>).character_book as Record<string, unknown>)
      : undefined
  const source = embeddedBook ?? root

  const id = String(source.id ?? fallbackId).trim() || fallbackId
  const name = String(source.name ?? id).trim() || id

  const rawEntries = source.entries
  const entries: LoreEntry[] = []
  if (Array.isArray(rawEntries)) {
    rawEntries.forEach((item, index) => {
      if (item && typeof item === 'object') {
        const entry = normalizeLoreEntry(item as Record<string, unknown>, id, String(index))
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
    scanDepth: parseOptionalNumber(source.scan_depth ?? source.scanDepth),
    recursiveScanning: parseOptionalBoolean(source.recursive_scanning ?? source.recursiveScanning),
    maxRecursionSteps: parseOptionalNumber(source.max_recursion_steps ?? source.maxRecursionSteps),
    caseSensitive: parseOptionalBoolean(source.case_sensitive ?? source.caseSensitive),
    matchWholeWords: parseOptionalBoolean(source.match_whole_words ?? source.matchWholeWords),
    entries,
  }
}

/** Reads and parses a single SillyTavern World Info `.json` file from disk. */
export async function loadLorebookFile(filePath: string): Promise<Lorebook> {
  const raw = JSON.parse(await readFile(filePath, 'utf8'))
  const id = basename(filePath, extname(filePath))
  return parseLorebookJson(raw, id)
}

/** Loads and parses all `.json` lorebooks inside `dir`, skipping malformed files. */
export async function loadLorebooksFromDir(dir: string): Promise<Lorebook[]> {
  return loadJsonFilesFromDir(dir, (raw, fallbackId) => parseLorebookJson(raw, fallbackId))
}
