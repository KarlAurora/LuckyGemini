import type {
  Lorebook,
  LorebookScanConfig,
  LoreEntry,
  LoreMatchResult,
  LorePosition,
  LoreScanOutput,
} from './types.js'

export const DEFAULT_LORE_SCAN_CONFIG: LorebookScanConfig = {
  defaultScanDepth: 6,
  tokenBudget: 1200,
  recursiveScanning: true,
  maxRecursionSteps: 3,
  caseSensitive: false,
  matchWholeWords: false,
  charsPerToken: 2.5,
}

interface TimedEntryState {
  /** Turn number until which entry stays sticky (inclusive) */
  stickyUntilTurn: number
  /** Turn number until which entry is on cooldown (inclusive) */
  cooldownUntilTurn: number
}

interface ScopeTimedState {
  turnCount: number
  entries: Map<string, TimedEntryState>
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isAsciiWordKey(key: string): boolean {
  return /^[a-zA-Z0-9_]+$/.test(key)
}

/**
 * Matches a single SillyTavern key against text.
 * Supports `/pattern/flags` regex literals natively as well as plain keywords.
 */
export function matchSingleKey(
  key: string,
  haystack: string,
  options: { caseSensitive: boolean; matchWholeWords: boolean; useRegex: boolean },
): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false

  // SillyTavern supports explicit regex literals like `/foo|bar/i`
  const regexLiteral = trimmed.match(/^\/(.+)\/([gimsuy]*)$/)
  if (regexLiteral) {
    try {
      const flags = regexLiteral[2].includes('i') || options.caseSensitive
        ? regexLiteral[2]
        : `${regexLiteral[2]}i`
      return new RegExp(regexLiteral[1], flags).test(haystack)
    } catch {
      return false
    }
  }

  if (options.useRegex) {
    try {
      const flags = options.caseSensitive ? '' : 'i'
      return new RegExp(trimmed, flags).test(haystack)
    } catch {
      return false
    }
  }

  if (options.matchWholeWords && isAsciiWordKey(trimmed)) {
    const flags = options.caseSensitive ? '' : 'i'
    return new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, flags).test(haystack)
  }

  if (options.caseSensitive) {
    return haystack.includes(trimmed)
  }
  return haystack.toLowerCase().includes(trimmed.toLowerCase())
}

function evaluateSecondaryKeys(
  entry: LoreEntry,
  haystack: string,
  matchOptions: { caseSensitive: boolean; matchWholeWords: boolean; useRegex: boolean },
): boolean {
  if (!entry.selective || entry.secondaryKeys.length === 0) return true
  const results = entry.secondaryKeys.map((k) => matchSingleKey(k, haystack, matchOptions))
  switch (entry.selectiveLogic) {
    case 'AND_ANY':
      return results.some(Boolean)
    case 'AND_ALL':
      return results.every(Boolean)
    case 'NOT_ANY':
      return results.every((r) => !r)
    case 'NOT_ALL':
      return results.some((r) => !r)
  }
}

export function estimateTokens(text: string, charsPerToken = 2.5): number {
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / Math.max(0.5, charsPerToken)))
}

export class LorebookEngine {
  private readonly books = new Map<string, Lorebook>()
  private readonly globalMounted = new Set<string>()
  private readonly groupMounted = new Map<string, Set<string>>()
  private readonly timedStates = new Map<string, ScopeTimedState>()
  private config: LorebookScanConfig
  private readonly rng: () => number

  constructor(config: Partial<LorebookScanConfig> = {}, rng: () => number = Math.random) {
    this.config = { ...DEFAULT_LORE_SCAN_CONFIG, ...config }
    this.rng = rng
  }

  updateConfig(next: Partial<LorebookScanConfig>) {
    this.config = { ...this.config, ...next }
  }

  registerBook(book: Lorebook, mountGlobally = true) {
    this.books.set(book.id, book)
    if (mountGlobally) {
      this.globalMounted.add(book.id)
    }
  }

  unregisterBook(bookId: string) {
    this.books.delete(bookId)
    this.globalMounted.delete(bookId)
    for (const set of this.groupMounted.values()) {
      set.delete(bookId)
    }
  }

  clearBooks() {
    this.books.clear()
    this.globalMounted.clear()
  }

  listBooks(): Array<{ id: string; name: string; entries: number; mountedGlobally: boolean }> {
    return [...this.books.values()].map((book) => ({
      id: book.id,
      name: book.name,
      entries: book.entries.length,
      mountedGlobally: this.globalMounted.has(book.id),
    }))
  }

  mountForGroup(groupId: string, bookId: string): boolean {
    if (!this.books.has(bookId)) return false
    let set = this.groupMounted.get(groupId)
    if (!set) {
      set = new Set<string>()
      this.groupMounted.set(groupId, set)
    }
    set.add(bookId)
    return true
  }

  unmountForGroup(groupId: string, bookId: string): boolean {
    const set = this.groupMounted.get(groupId)
    if (!set) return false
    return set.delete(bookId)
  }

  getActiveBooksForScope(scopeId?: string): Lorebook[] {
    const ids = new Set<string>(this.globalMounted)
    if (scopeId) {
      const scoped = this.groupMounted.get(scopeId)
      if (scoped) {
        for (const id of scoped) ids.add(id)
      }
    }
    const result: Lorebook[] = []
    for (const id of ids) {
      const book = this.books.get(id)
      if (book) result.push(book)
    }
    return result
  }

  resetScopeState(scopeId: string) {
    this.timedStates.delete(scopeId)
  }

  /**
   * Scans recent messages (ordered oldest -> newest) against mounted lorebooks.
   * Supports constant entries, keyword + selective logic, regex, sticky/cooldown/delay,
   * inclusion groups, recursive scanning, and token budget enforcement.
   */
  scan(params: {
    messages: string[]
    scopeId?: string
    /** Total message count in conversation (used for `delay` entries) */
    conversationLength?: number
    /** Dry run does not mutate sticky/cooldown turn counters */
    dryRun?: boolean
  }): LoreScanOutput {
    const scopeId = params.scopeId ?? '__global__'
    const books = this.getActiveBooksForScope(params.scopeId)
    const emptyPositions: Record<LorePosition, LoreMatchResult[]> = {
      before_char: [],
      after_char: [],
      before_an: [],
      after_an: [],
      at_depth: [],
    }

    if (books.length === 0) {
      return { activated: [], byPosition: emptyPositions, totalTokens: 0, budgetTruncated: 0 }
    }

    let scopeState = this.timedStates.get(scopeId)
    if (!scopeState) {
      scopeState = { turnCount: 0, entries: new Map() }
      if (!params.dryRun) this.timedStates.set(scopeId, scopeState)
    }

    const currentTurn = scopeState.turnCount + 1
    const messageCount = params.conversationLength ?? params.messages.length

    const allCandidates: Array<{ entry: LoreEntry; book: Lorebook; key: string }> = []
    for (const book of books) {
      for (const entry of book.entries) {
        if (!entry.enabled || !entry.content) continue
        allCandidates.push({ entry, book, key: `${book.id}:${entry.uid}` })
      }
    }

    const matchedMap = new Map<string, LoreMatchResult>()
    const recursionQueue: string[] = []

    // Step 1: Constant & Sticky entries
    for (const { entry, key } of allCandidates) {
      if (entry.delay > 0 && messageCount < entry.delay) continue
      const timed = scopeState.entries.get(key)
      const isSticky = timed !== undefined && currentTurn <= timed.stickyUntilTurn
      const isOnCooldown = !isSticky && timed !== undefined && currentTurn <= timed.cooldownUntilTurn
      if (isOnCooldown) continue

      if (entry.constant) {
        const res: LoreMatchResult = {
          entry,
          matchedBy: 'constant',
          matchedKeys: [],
          recursionDepth: 0,
          estimatedTokens: estimateTokens(entry.content, this.config.charsPerToken),
        }
        matchedMap.set(key, res)
        if (!entry.preventRecursion) recursionQueue.push(entry.content)
      } else if (isSticky) {
        const res: LoreMatchResult = {
          entry,
          matchedBy: 'sticky',
          matchedKeys: [],
          recursionDepth: 0,
          estimatedTokens: estimateTokens(entry.content, this.config.charsPerToken),
        }
        matchedMap.set(key, res)
        if (!entry.preventRecursion) recursionQueue.push(entry.content)
      }
    }

    // Step 2: Primary scan against recent messages
    for (const { entry, book, key } of allCandidates) {
      if (matchedMap.has(key)) continue
      if (entry.delay > 0 && messageCount < entry.delay) continue
      if (entry.delayUntilRecursion > 0) continue

      const timed = scopeState.entries.get(key)
      if (timed && currentTurn <= timed.cooldownUntilTurn) continue

      const depth = entry.scanDepth ?? book.scanDepth ?? this.config.defaultScanDepth
      const slice = depth > 0 ? params.messages.slice(-depth) : params.messages
      const haystack = slice.join('\n')
      if (!haystack) continue

      const matchOptions = {
        caseSensitive: entry.caseSensitive ?? book.caseSensitive ?? this.config.caseSensitive,
        matchWholeWords: entry.matchWholeWords ?? book.matchWholeWords ?? this.config.matchWholeWords,
        useRegex: entry.useRegex,
      }

      const matchedKeys = entry.keys.filter((k) => matchSingleKey(k, haystack, matchOptions))
      if (matchedKeys.length === 0) continue
      if (!evaluateSecondaryKeys(entry, haystack, matchOptions)) continue
      if (entry.probability < 100 && this.rng() * 100 > entry.probability) continue

      const res: LoreMatchResult = {
        entry,
        matchedBy: 'keyword',
        matchedKeys,
        recursionDepth: 0,
        estimatedTokens: estimateTokens(entry.content, this.config.charsPerToken),
      }
      matchedMap.set(key, res)
      if (!entry.preventRecursion) recursionQueue.push(entry.content)
    }

    // Step 3: Recursive scanning (activated lore entries can trigger other entries)
    const allowRecursion =
      this.config.recursiveScanning && books.some((b) => b.recursiveScanning !== false)
    const maxSteps = Math.max(
      0,
      Math.min(
        10,
        books.reduce(
          (acc, b) => Math.max(acc, b.maxRecursionSteps ?? this.config.maxRecursionSteps),
          this.config.maxRecursionSteps,
        ),
      ),
    )

    if (allowRecursion && maxSteps > 0) {
      let frontier = [...recursionQueue]
      for (let step = 1; step <= maxSteps && frontier.length > 0; step++) {
        const recursionHaystack = frontier.join('\n')
        const nextFrontier: string[] = []

        for (const { entry, book, key } of allCandidates) {
          if (matchedMap.has(key)) continue
          if (entry.excludeRecursion) continue
          if (entry.delay > 0 && messageCount < entry.delay) continue
          if (entry.delayUntilRecursion > step) continue

          const timed = scopeState.entries.get(key)
          if (timed && currentTurn <= timed.cooldownUntilTurn) continue

          const matchOptions = {
            caseSensitive: entry.caseSensitive ?? book.caseSensitive ?? this.config.caseSensitive,
            matchWholeWords: entry.matchWholeWords ?? book.matchWholeWords ?? this.config.matchWholeWords,
            useRegex: entry.useRegex,
          }

          const matchedKeys = entry.keys.filter((k) => matchSingleKey(k, recursionHaystack, matchOptions))
          if (matchedKeys.length === 0) continue
          if (!evaluateSecondaryKeys(entry, recursionHaystack, matchOptions)) continue
          if (entry.probability < 100 && this.rng() * 100 > entry.probability) continue

          const res: LoreMatchResult = {
            entry,
            matchedBy: 'recursion',
            matchedKeys,
            recursionDepth: step,
            estimatedTokens: estimateTokens(entry.content, this.config.charsPerToken),
          }
          matchedMap.set(key, res)
          if (!entry.preventRecursion) nextFrontier.push(entry.content)
        }
        frontier = nextFrontier
      }
    }

    // Step 4: Inclusion Group resolution (only 1 winner per group)
    const grouped = new Map<string, LoreMatchResult[]>()
    const ungrouped: LoreMatchResult[] = []
    for (const match of matchedMap.values()) {
      if (match.entry.group) {
        const list = grouped.get(match.entry.group) ?? []
        list.push(match)
        grouped.set(match.entry.group, list)
      } else {
        ungrouped.push(match)
      }
    }

    const resolved: LoreMatchResult[] = [...ungrouped]
    for (const contenders of grouped.values()) {
      if (contenders.length === 1) {
        resolved.push(contenders[0])
        continue
      }
      // Prioritize groupOverride + highest order, then weighted selection
      const overrides = contenders.filter((c) => c.entry.groupOverride)
      if (overrides.length > 0) {
        overrides.sort((a, b) => b.entry.order - a.entry.order)
        resolved.push(overrides[0])
      } else {
        const totalWeight = contenders.reduce((sum, c) => sum + c.entry.groupWeight, 0)
        let roll = this.rng() * totalWeight
        let winner = contenders[0]
        for (const contender of contenders) {
          roll -= contender.entry.groupWeight
          if (roll <= 0) {
            winner = contender
            break
          }
        }
        resolved.push(winner)
      }
    }

    // Step 5: Sort by priority (constant first, then higher order first) & enforce token budget
    resolved.sort((a, b) => {
      if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1
      return b.entry.order - a.entry.order
    })

    const budget = this.config.tokenBudget
    let usedTokens = 0
    let budgetTruncated = 0
    const activated: LoreMatchResult[] = []

    for (const match of resolved) {
      if (
        budget > 0 &&
        !match.entry.ignoreBudget &&
        usedTokens + match.estimatedTokens > budget
      ) {
        budgetTruncated++
        continue
      }
      usedTokens += match.estimatedTokens
      activated.push(match)
    }

    // Update timed sticky/cooldown states
    if (!params.dryRun) {
      scopeState.turnCount = currentTurn
      for (const match of activated) {
        const key = `${match.entry.bookId}:${match.entry.uid}`
        if (match.entry.sticky > 0 || match.entry.cooldown > 0) {
          const prev = scopeState.entries.get(key)
          const wasSticky = prev !== undefined && currentTurn <= prev.stickyUntilTurn
          if (!wasSticky) {
            const stickyUntilTurn = match.entry.sticky > 0 ? currentTurn + match.entry.sticky - 1 : 0
            const cooldownUntilTurn =
              match.entry.cooldown > 0
                ? (stickyUntilTurn > 0 ? stickyUntilTurn : currentTurn) + match.entry.cooldown
                : 0
            scopeState.entries.set(key, { stickyUntilTurn, cooldownUntilTurn })
          }
        }
      }
    }

    const byPosition: Record<LorePosition, LoreMatchResult[]> = {
      before_char: [],
      after_char: [],
      before_an: [],
      after_an: [],
      at_depth: [],
    }
    for (const item of activated) {
      byPosition[item.entry.position].push(item)
    }

    return {
      activated,
      byPosition,
      totalTokens: usedTokens,
      budgetTruncated,
    }
  }
}
