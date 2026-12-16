import { clamp } from '../utils/math.js'
import type {
  Lorebook,
  LorebookScanConfig,
  LoreEntry,
  LoreMatchResult,
  LorePosition,
  LoreScanOutput,
} from './types.js'

const MAX_RECURSION_STEPS_CAP = 10
const MIN_CHARS_PER_TOKEN = 0.5
const PROBABILITY_FULL_PERCENT = 100
const DEFAULT_GLOBAL_LORE_SCOPE = '__global__'
const REGEX_LITERAL_RE = /^\/(.+)\/([gimsuy]*)$/
const ASCII_WORD_KEY_RE = /^[a-zA-Z0-9_]+$/
const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g
const MAX_SAFE_REGEX_PATTERN_LEN = 256
const MAX_REGEX_HAYSTACK_CHARS = 8_000
const NESTED_QUANTIFIER_REDOS_RE =
  /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,?\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,?\d*\})/
const REPEATED_WILDCARD_REDOS_RE = /(?:\.\*|\.\+){2,}/
const compiledRegexCache = new Map<string, RegExp | null>()
const MAX_COMPILED_REGEX_CACHE = 1024
const MAX_TIMED_STATE_SCOPES = 500

function isPotentiallyUnsafeRegex(pattern: string): boolean {
  if (pattern.length > MAX_SAFE_REGEX_PATTERN_LEN) return true
  if (NESTED_QUANTIFIER_REDOS_RE.test(pattern)) return true
  if (REPEATED_WILDCARD_REDOS_RE.test(pattern)) return true
  return false
}

function getSafeCompiledRegex(pattern: string, flags: string): RegExp | null {
  const safeFlags = flags.replace(/g/g, '')
  const cacheKey = `${pattern}\u0000${safeFlags}`
  const cached = compiledRegexCache.get(cacheKey)
  if (cached !== undefined) return cached

  let compiled: RegExp | null = null
  if (!isPotentiallyUnsafeRegex(pattern)) {
    try {
      compiled = new RegExp(pattern, safeFlags)
    } catch {
      compiled = null
    }
  }
  if (compiledRegexCache.size >= MAX_COMPILED_REGEX_CACHE) {
    const oldest = compiledRegexCache.keys().next().value
    if (oldest !== undefined) compiledRegexCache.delete(oldest)
  }
  compiledRegexCache.set(cacheKey, compiled)
  return compiled
}

/** Default scan parameters for `LorebookEngine`. */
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

interface LoreCandidate {
  entry: LoreEntry
  book: Lorebook
  key: string
}

function isAsciiWordCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  )
}

/** O(N) ASCII whole-word lookup using `indexOf` + boundary char-code check (never compiles RegExp). */
function matchAsciiWholeWord(haystack: string, needle: string): boolean {
  if (!needle) return false
  let fromIndex = 0
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex)
    if (idx < 0) return false
    const leftOk = idx === 0 || !isAsciiWordCharCode(haystack.charCodeAt(idx - 1))
    const rightIdx = idx + needle.length
    const rightOk = rightIdx >= haystack.length || !isAsciiWordCharCode(haystack.charCodeAt(rightIdx))
    if (leftOk && rightOk) return true
    fromIndex = idx + 1
  }
  return false
}

interface PreparedHaystack {
  raw: string
  lower: string
}

function prepareHaystack(raw: string): PreparedHaystack {
  return { raw, lower: raw.toLowerCase() }
}

function isAsciiWordKey(key: string): boolean {
  return ASCII_WORD_KEY_RE.test(key)
}

function createEmptyPositionMap(): Record<LorePosition, LoreMatchResult[]> {
  return {
    before_char: [],
    after_char: [],
    before_em: [],
    after_em: [],
    before_an: [],
    after_an: [],
    at_depth: [],
    outlet: [],
  }
}

/**
 * Matches a single SillyTavern key against text.
 * Supports `/pattern/flags` regex literals when regex is enabled (or not explicitly disabled),
 * with static ReDoS guards and compiled RegExp caching.
 */
function matchSingleKey(
  key: string,
  haystack: PreparedHaystack,
  options: {
    caseSensitive: boolean
    matchWholeWords: boolean
    useRegex: boolean
    useRegexExplicitFalse?: boolean
  },
): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false

  const regexLiteral = trimmed.match(REGEX_LITERAL_RE)
  const allowLiteralRegex =
    Boolean(regexLiteral) &&
    !options.useRegexExplicitFalse &&
    (options.useRegex ||
      Boolean(regexLiteral![2]) ||
      /[\\^$*+?()[\]{}|]/.test(regexLiteral![1]))

  if (regexLiteral && allowLiteralRegex) {
    const flags =
      regexLiteral[2].includes('i') || options.caseSensitive
        ? regexLiteral[2]
        : `${regexLiteral[2]}i`
    const compiled = getSafeCompiledRegex(regexLiteral[1], flags)
    if (!compiled) return false
    const boundedHaystack =
      haystack.raw.length > MAX_REGEX_HAYSTACK_CHARS
        ? haystack.raw.slice(-MAX_REGEX_HAYSTACK_CHARS)
        : haystack.raw
    return compiled.test(boundedHaystack)
  }

  if (options.useRegex) {
    const flags = options.caseSensitive ? '' : 'i'
    const compiled = getSafeCompiledRegex(trimmed, flags)
    if (!compiled) return false
    const boundedHaystack =
      haystack.raw.length > MAX_REGEX_HAYSTACK_CHARS
        ? haystack.raw.slice(-MAX_REGEX_HAYSTACK_CHARS)
        : haystack.raw
    return compiled.test(boundedHaystack)
  }

  if (options.matchWholeWords && isAsciiWordKey(trimmed)) {
    return options.caseSensitive
      ? matchAsciiWholeWord(haystack.raw, trimmed)
      : matchAsciiWholeWord(haystack.lower, trimmed.toLowerCase())
  }

  if (options.caseSensitive) {
    return haystack.raw.includes(trimmed)
  }
  return haystack.lower.includes(trimmed.toLowerCase())
}

function evaluateSecondaryKeys(
  entry: LoreEntry,
  haystack: PreparedHaystack,
  matchOptions: {
    caseSensitive: boolean
    matchWholeWords: boolean
    useRegex: boolean
    useRegexExplicitFalse?: boolean
  },
): boolean {
  if (!entry.selective || entry.secondaryKeys.length === 0) return true
  const results = entry.secondaryKeys.map((key) => matchSingleKey(key, haystack, matchOptions))
  switch (entry.selectiveLogic) {
    case 'AND_ANY':
      return results.some(Boolean)
    case 'AND_ALL':
      return results.every(Boolean)
    case 'NOT_ANY':
      return results.every((matched) => !matched)
    case 'NOT_ALL':
      return results.some((matched) => !matched)
  }
}

/**
 * Estimates token cost with CJK-aware accounting (~1.0 token per CJK char, ~1/charsPerToken for Latin).
 */
export function estimateLoreTokens(
  text: string,
  charsPerToken = DEFAULT_LORE_SCAN_CONFIG.charsPerToken,
): number {
  if (!text) return 0
  const cjkMatches = text.match(CJK_CHAR_RE)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const nonCjkCount = Math.max(0, text.length - cjkCount)
  const safeRatio = Math.max(MIN_CHARS_PER_TOKEN, charsPerToken)
  const estimate = cjkCount + nonCjkCount / safeRatio
  return Math.max(1, Math.ceil(estimate))
}

/**
 * SillyTavern-compatible World Info / Lorebook scanning engine supporting constant,
 * sticky/cooldown/delay, selective secondary keys, regex, recursive scanning,
 * inclusion groups, and token-budget truncation.
 */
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

  /** Merges updated scan defaults into the engine configuration. */
  updateConfig(next: Partial<LorebookScanConfig>): void {
    this.config = { ...this.config, ...next }
  }

  /** Registers a lorebook and optionally mounts it globally across all scopes. */
  registerBook(book: Lorebook, mountGlobally = true): void {
    this.books.set(book.id, book)
    if (mountGlobally) {
      this.globalMounted.add(book.id)
    }
  }

  /**
   * Clears registered lorebooks and global mounts.
   * Preserves per-group `/lg lore mount` bindings across hot reloads by default (`preserveGroupMounts = true`).
   */
  clearBooks(options: { preserveGroupMounts?: boolean } = {}): void {
    this.books.clear()
    this.globalMounted.clear()
    if (options.preserveGroupMounts === false) {
      this.groupMounted.clear()
      this.timedStates.clear()
    }
  }

  /** Drops any stale per-group mounted book IDs that no longer exist after a reload. */
  pruneMissingGroupMounts(): void {
    for (const [groupId, mountedSet] of this.groupMounted.entries()) {
      for (const bookId of mountedSet) {
        if (!this.books.has(bookId)) {
          mountedSet.delete(bookId)
        }
      }
      if (mountedSet.size === 0) {
        this.groupMounted.delete(groupId)
      }
    }
  }

  /** Lists metadata for all registered lorebooks. */
  listBooks(): Array<{ id: string; name: string; entries: number; mountedGlobally: boolean }> {
    return [...this.books.values()].map((book) => ({
      id: book.id,
      name: book.name,
      entries: book.entries.length,
      mountedGlobally: this.globalMounted.has(book.id),
    }))
  }

  /** Mounts a registered lorebook specifically for `groupId`. */
  mountForGroup(groupId: string, bookId: string): boolean {
    if (!this.books.has(bookId)) return false
    let mountedSet = this.groupMounted.get(groupId)
    if (!mountedSet) {
      mountedSet = new Set<string>()
      this.groupMounted.set(groupId, mountedSet)
    }
    mountedSet.add(bookId)
    return true
  }

  /** Unmounts a group-specific lorebook mount for `groupId`. */
  unmountForGroup(groupId: string, bookId: string): boolean {
    const mountedSet = this.groupMounted.get(groupId)
    if (!mountedSet) return false
    return mountedSet.delete(bookId)
  }

  /** Returns all lorebooks active for `scopeId` (global mounts plus scope-specific mounts). */
  getActiveBooksForScope(scopeId?: string): Lorebook[] {
    const bookIds = new Set<string>(this.globalMounted)
    if (scopeId) {
      const scopedIds = this.groupMounted.get(scopeId)
      if (scopedIds) {
        for (const id of scopedIds) bookIds.add(id)
      }
    }
    const activeBooks: Lorebook[] = []
    for (const id of bookIds) {
      const book = this.books.get(id)
      if (book) activeBooks.push(book)
    }
    return activeBooks
  }

  private tryMatchEntry(
    entry: LoreEntry,
    book: Lorebook,
    haystack: PreparedHaystack,
    matchedBy: 'keyword' | 'recursion',
    recursionDepth: number,
  ): LoreMatchResult | undefined {
    if (!haystack.raw) return undefined
    const matchOptions = {
      caseSensitive: entry.caseSensitive ?? book.caseSensitive ?? this.config.caseSensitive,
      matchWholeWords: entry.matchWholeWords ?? book.matchWholeWords ?? this.config.matchWholeWords,
      useRegex: entry.useRegex,
      useRegexExplicitFalse: entry.useRegexExplicitFalse,
    }
    const matchedKeys = entry.keys.filter((key) => matchSingleKey(key, haystack, matchOptions))
    if (
      matchedKeys.length === 0 ||
      !evaluateSecondaryKeys(entry, haystack, matchOptions) ||
      entry.probability <= 0 ||
      (entry.probability < PROBABILITY_FULL_PERCENT &&
        this.rng() * PROBABILITY_FULL_PERCENT >= entry.probability)
    ) {
      return undefined
    }
    return {
      entry,
      matchedBy,
      matchedKeys,
      recursionDepth,
      estimatedTokens: estimateLoreTokens(entry.content, this.config.charsPerToken),
    }
  }

  private collectConstantAndStickyEntries(params: {
    candidates: LoreCandidate[]
    scopeState: ScopeTimedState
    currentTurn: number
    messageCount: number
    matchedMap: Map<string, LoreMatchResult>
    recursionQueue: string[]
  }): void {
    const { candidates, scopeState, currentTurn, messageCount, matchedMap, recursionQueue } = params
    for (const { entry, key } of candidates) {
      if (entry.delay > 0 && messageCount < entry.delay) continue
      const timed = scopeState.entries.get(key)
      const isSticky = timed !== undefined && currentTurn <= timed.stickyUntilTurn
      const isOnCooldown = !isSticky && timed !== undefined && currentTurn <= timed.cooldownUntilTurn
      if (isOnCooldown) continue

      const matchedBy = entry.constant ? 'constant' : isSticky ? 'sticky' : undefined
      if (!matchedBy) continue

      matchedMap.set(key, {
        entry,
        matchedBy,
        matchedKeys: [],
        recursionDepth: 0,
        estimatedTokens: estimateLoreTokens(entry.content, this.config.charsPerToken),
      })
      if (!entry.preventRecursion) recursionQueue.push(entry.content)
    }
  }

  private runPrimaryScan(params: {
    candidates: LoreCandidate[]
    messages: string[]
    scopeState: ScopeTimedState
    currentTurn: number
    messageCount: number
    matchedMap: Map<string, LoreMatchResult>
    recursionQueue: string[]
  }): void {
    const { candidates, messages, scopeState, currentTurn, messageCount, matchedMap, recursionQueue } = params
    // Memoize sliced/joined/lowercased haystacks per distinct scanDepth within this scan() call.
    const haystackByDepth = new Map<number, PreparedHaystack>()
    const getHaystackForDepth = (depth: number): PreparedHaystack => {
      const normalizedDepth = depth > 0 ? depth : 0
      let prepared = haystackByDepth.get(normalizedDepth)
      if (!prepared) {
        const slice = normalizedDepth > 0 ? messages.slice(-normalizedDepth) : messages
        prepared = prepareHaystack(slice.join('\n'))
        haystackByDepth.set(normalizedDepth, prepared)
      }
      return prepared
    }

    for (const { entry, book, key } of candidates) {
      if (
        matchedMap.has(key) ||
        (entry.delay > 0 && messageCount < entry.delay) ||
        entry.delayUntilRecursion > 0
      ) {
        continue
      }

      const timed = scopeState.entries.get(key)
      if (timed && currentTurn <= timed.cooldownUntilTurn) continue

      const depth = entry.scanDepth ?? book.scanDepth ?? this.config.defaultScanDepth
      const matched = this.tryMatchEntry(entry, book, getHaystackForDepth(depth), 'keyword', 0)
      if (!matched) continue

      matchedMap.set(key, matched)
      if (!entry.preventRecursion) recursionQueue.push(entry.content)
    }
  }

  private runRecursiveScan(params: {
    books: Lorebook[]
    candidates: LoreCandidate[]
    scopeState: ScopeTimedState
    currentTurn: number
    messageCount: number
    matchedMap: Map<string, LoreMatchResult>
    initialFrontier: string[]
  }): void {
    const { books, candidates, scopeState, currentTurn, messageCount, matchedMap, initialFrontier } = params
    const canRecurse =
      this.config.recursiveScanning && books.some((book) => book.recursiveScanning !== false)
    const maxSteps = clamp(
      books.reduce(
        (acc, book) => Math.max(acc, book.maxRecursionSteps ?? this.config.maxRecursionSteps),
        this.config.maxRecursionSteps,
      ),
      0,
      MAX_RECURSION_STEPS_CAP,
    )
    if (!canRecurse || maxSteps <= 0) return

    let frontier = [...initialFrontier]
    for (let step = 1; step <= maxSteps && frontier.length > 0; step++) {
      const recursionHaystack = prepareHaystack(frontier.join('\n'))
      const nextFrontier: string[] = []

      for (const { entry, book, key } of candidates) {
        if (
          matchedMap.has(key) ||
          book.recursiveScanning === false ||
          entry.excludeRecursion ||
          (entry.delay > 0 && messageCount < entry.delay) ||
          entry.delayUntilRecursion > step
        ) {
          continue
        }

        const timed = scopeState.entries.get(key)
        if (timed && currentTurn <= timed.cooldownUntilTurn) continue

        const matched = this.tryMatchEntry(entry, book, recursionHaystack, 'recursion', step)
        if (!matched) continue

        matchedMap.set(key, matched)
        if (!entry.preventRecursion) nextFrontier.push(entry.content)
      }
      frontier = nextFrontier
    }
  }

  private selectWeightedContender(contenders: LoreMatchResult[]): LoreMatchResult {
    const totalWeight = contenders.reduce((sum, contender) => sum + contender.entry.groupWeight, 0)
    let roll = this.rng() * totalWeight
    for (const contender of contenders) {
      roll -= contender.entry.groupWeight
      if (roll <= 0) return contender
    }
    return contenders[0]
  }

  private resolveInclusionGroups(matchedEntries: Iterable<LoreMatchResult>): LoreMatchResult[] {
    const grouped = new Map<string, LoreMatchResult[]>()
    const resolved: LoreMatchResult[] = []

    for (const match of matchedEntries) {
      if (!match.entry.group) {
        resolved.push(match)
        continue
      }
      const contenders = grouped.get(match.entry.group) ?? []
      contenders.push(match)
      grouped.set(match.entry.group, contenders)
    }

    for (const contenders of grouped.values()) {
      if (contenders.length === 1) {
        resolved.push(contenders[0])
        continue
      }
      const overrides = contenders.filter((contender) => contender.entry.groupOverride)
      if (overrides.length > 0) {
        overrides.sort((a, b) => b.entry.order - a.entry.order)
        resolved.push(overrides[0])
      } else {
        resolved.push(this.selectWeightedContender(contenders))
      }
    }

    return resolved
  }

  private applyTokenBudget(resolved: LoreMatchResult[]): {
    activated: LoreMatchResult[]
    totalTokens: number
    budgetUsedTokens: number
    budgetTruncated: number
  } {
    resolved.sort((a, b) => {
      if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1
      return b.entry.order - a.entry.order
    })

    const budget = this.config.tokenBudget
    let totalTokens = 0
    let budgetUsedTokens = 0
    let budgetTruncated = 0
    const activated: LoreMatchResult[] = []

    for (const match of resolved) {
      if (match.entry.ignoreBudget) {
        totalTokens += match.estimatedTokens
        activated.push(match)
        continue
      }
      if (budget > 0 && budgetUsedTokens + match.estimatedTokens > budget) {
        budgetTruncated++
        continue
      }
      budgetUsedTokens += match.estimatedTokens
      totalTokens += match.estimatedTokens
      activated.push(match)
    }

    return { activated, totalTokens, budgetUsedTokens, budgetTruncated }
  }

  private getOrTouchTimedState(scopeId: string): ScopeTimedState {
    let scopeState = this.timedStates.get(scopeId)
    if (scopeState) {
      this.timedStates.delete(scopeId)
      this.timedStates.set(scopeId, scopeState)
      return scopeState
    }
    scopeState = { turnCount: 0, entries: new Map() }
    this.timedStates.set(scopeId, scopeState)
    if (this.timedStates.size > MAX_TIMED_STATE_SCOPES) {
      const oldestKey = this.timedStates.keys().next().value
      if (oldestKey !== undefined) {
        this.timedStates.delete(oldestKey)
      }
    }
    return scopeState
  }

  /**
   * Commits sticky/cooldown turn progression for a previously dry-run scan once a real
   * reply is actually delivered (prevents silent lurk ticks from burning sticky/cooldown turns).
   */
  commitScanResult(scopeId: string, activated: LoreMatchResult[]): void {
    if (!scopeId) return
    const scopeState = this.getOrTouchTimedState(scopeId)
    this.updateTimedStates(scopeState, activated, scopeState.turnCount + 1)
  }

  private updateTimedStates(
    scopeState: ScopeTimedState,
    activated: LoreMatchResult[],
    currentTurn: number,
  ): void {
    scopeState.turnCount = currentTurn
    // Prune expired entry timers so per-scope maps stay compact over long uptime.
    for (const [entryKey, state] of scopeState.entries.entries()) {
      if (currentTurn > state.stickyUntilTurn && currentTurn > state.cooldownUntilTurn) {
        scopeState.entries.delete(entryKey)
      }
    }
    for (const match of activated) {
      if (match.entry.sticky <= 0 && match.entry.cooldown <= 0) continue
      const key = `${match.entry.bookId}:${match.entry.uid}`
      const previous = scopeState.entries.get(key)
      const wasSticky = previous !== undefined && currentTurn <= previous.stickyUntilTurn
      if (wasSticky) continue

      // The triggering turn itself counts as turn 1 of `sticky` (so sticky=2 stays active
      // on `currentTurn` and `currentTurn + 1`). Cooldown starts only after sticky expires
      // so the entry cannot cool down while still being held active.
      const stickyUntilTurn = match.entry.sticky > 0 ? currentTurn + match.entry.sticky - 1 : 0
      const cooldownStartTurn = stickyUntilTurn > 0 ? stickyUntilTurn : currentTurn
      const cooldownUntilTurn =
        match.entry.cooldown > 0 ? cooldownStartTurn + match.entry.cooldown : 0
      scopeState.entries.set(key, { stickyUntilTurn, cooldownUntilTurn })
    }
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
    const scopeId = params.scopeId
    const effectiveDryRun = params.dryRun ?? !scopeId
    const books = this.getActiveBooksForScope(scopeId)
    if (books.length === 0) {
      return {
        activated: [],
        byPosition: createEmptyPositionMap(),
        totalTokens: 0,
        budgetUsedTokens: 0,
        budgetTruncated: 0,
      }
    }

    const stateKey = scopeId ?? DEFAULT_GLOBAL_LORE_SCOPE
    const scopeState = effectiveDryRun
      ? (this.timedStates.get(stateKey) ?? { turnCount: 0, entries: new Map() })
      : this.getOrTouchTimedState(stateKey)

    const currentTurn = scopeState.turnCount + 1
    const messageCount = params.conversationLength ?? params.messages.length

    const candidates: LoreCandidate[] = []
    for (const book of books) {
      for (const entry of book.entries) {
        if (!entry.enabled || !entry.content) continue
        candidates.push({ entry, book, key: `${book.id}:${entry.uid}` })
      }
    }

    const matchedMap = new Map<string, LoreMatchResult>()
    const recursionQueue: string[] = []

    this.collectConstantAndStickyEntries({
      candidates,
      scopeState,
      currentTurn,
      messageCount,
      matchedMap,
      recursionQueue,
    })

    this.runPrimaryScan({
      candidates,
      messages: params.messages,
      scopeState,
      currentTurn,
      messageCount,
      matchedMap,
      recursionQueue,
    })

    this.runRecursiveScan({
      books,
      candidates,
      scopeState,
      currentTurn,
      messageCount,
      matchedMap,
      initialFrontier: recursionQueue,
    })

    const resolved = this.resolveInclusionGroups(matchedMap.values())
    const { activated, totalTokens, budgetUsedTokens, budgetTruncated } = this.applyTokenBudget(resolved)

    if (!effectiveDryRun) {
      this.updateTimedStates(scopeState, activated, currentTurn)
    }

    const byPosition = createEmptyPositionMap()
    for (const item of activated) {
      byPosition[item.entry.position].push(item)
    }

    return { activated, byPosition, totalTokens, budgetUsedTokens, budgetTruncated }
  }
}
