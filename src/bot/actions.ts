import { h, type Bot } from '@luckylillia/plugin-sdk'
import {
  AFFINITY_DELTA_BOUNDS,
  MAX_AFFINITY_REASON_CHARS,
} from '../memory/affinity.js'
import { dedupeByKey, dedupeWithLimit } from '../utils/collections.js'
import { clamp, roundTo } from '../utils/math.js'
import { escapeRegExp } from '../utils/text.js'
import type { ModelAffectFeedback, ModelAffinityFeedback } from './affect.js'
import { QQ_EMOJI_CATALOG, resolveEmojiSpec } from './emoji-catalog.js'
import { getQQInternal } from './platform.js'

const MAX_VIBE_CHARS = 24
const MAX_THOUGHT_CHARS = 80
const MIN_GLOBAL_MEMORY_CHARS = 4
const MAX_GLOBAL_MEMORY_CHARS = 140
const DEFAULT_MAX_BUBBLES = 4
const MAX_STICKERS_PER_BUBBLE = 2
const MAX_REACTIONS = 3
const MAX_POKES = 2
const MAX_TOTAL_STICKERS = 2
const MAX_GLOBAL_MEMORIES = 2
const MAX_AFFINITY_UPDATES = 3
const MAX_AT_PER_BUBBLE = 3
const DEFAULT_POKE_TARGET_KEY = '__default__'

const LOCAL_FILE_MARKDOWN_LINK_REGEX = /\[([^\]]+)\]\(file:\/\/\/[^)]+\)/gi
const CODE_SPAN_PATTERN_SOURCE = '```[\\s\\S]*?```|`[^`\\r\\n]+`'
const TARGETED_REACTION_REGEX = /^#?([a-zA-Z0-9_-]+)\s*[:：]\s*(.+)$/
const AFFECT_PAIR_SPLIT_REGEX = /[,，;；]/
const AFFECT_KEY_VALUE_SEPARATOR_REGEX = /[=＝:：]/
const AFFECT_KEY_NORMALIZE_REGEX = /[\s-]+/g
const SILENT_TAG_REGEX = /\[\[\s*(?:silent|skip|wait)\s*\]\]/gi
const LEAVE_TAG_REGEX = /\[\[\s*(?:leave|lurk|exit)\s*\]\]/gi
const REMEMBER_GLOBAL_TAG_REGEX = /\[\[\s*remember_global\s*[:：]\s*([^\]]+?)\s*\]\]/gi
const AFFECT_TAG_REGEX = /\[\[\s*affect\s*[:：]\s*([^\]]+?)\s*\]\]/gi
const AFFINITY_TAG_REGEX = /\[\[\s*(?:affinity|favor|bond)\s*[:：]\s*([^\]]+?)\s*\]\]/gi
const REACT_TAG_REGEX = /\[\[\s*react\s*[:：]\s*([^\]]+?)\s*\]\]/gi
const POKE_TAG_REGEX = /\[\[\s*poke(?:\s*[:：]\s*([^\]]+?))?\s*\]\]/gi
const NEXT_BUBBLE_TAG_PATTERN = '\\[\\[\\s*next\\s*\\]\\]'
const DOUBLE_PIPE_DELIMITER_PATTERN = '(?<![|｜])[|｜]{2}(?![|｜])'
const REPLY_TAG_REGEX = /\[\[\s*(?:reply|quote)\s*[:：]\s*([^\]]+?)\s*\]\]/gi
const LEADING_HASH_REGEX = /^#/
const STICKER_TAG_REGEX = /\[\[\s*sticker\s*[:：]\s*([^\]]+?)\s*\]\]/gi
const EXCESS_NEWLINES_REGEX = /\n{3,}/g
const FACE_TAG_PATTERN_SOURCE = '\\[\\[\\s*face\\s*[:：]\\s*([^\\]]+?)\\s*\\]\\]|\\[([\\u4e00-\\u9fff]{1,4})\\]'
const AT_TAG_PATTERN_SOURCE = '\\[\\[\\s*at\\s*[:：]\\s*([^\\]]+?)\\s*\\]\\]'
const LEADING_AT_REGEX = /^@/
const WHITESPACE_CHAR_REGEX = /\s/
const SIGNED_NUMBER_REGEX = /^[+-]?\d+(?:\.\d+)?$/
const AFFINITY_REASON_PAIR_REGEX = /^(?:reason|note|thought)\s*[=＝:：]\s*(.+)$/i
const AFFINITY_DELTA_PAIR_REGEX =
  /^(?:delta|change|value|affinity|favor|bond)\s*[=＝:：]\s*([+-]?\d+(?:\.\d+)?)$/i
const AFFINITY_TARGET_EQUALS_REGEX =
  /^(?:target|user|uid|qq|user_id|userid|uin)\s*[=＝]\s*(.+)$/i
const AFFINITY_TARGET_COLON_EXPLICIT_REGEX = /^(?:target|user_id|userid)\s*[:：]\s*(.+)$/i
const AFFINITY_TARGET_DELTA_REGEX =
  /^(?:(?:qq|uid|user_id|userid|user|uin)\s*[:：]\s*)?(.+?)\s*[=＝:：]\s*([+-]?\d+(?:\.\d+)?)$/i
const AFFINITY_RESERVED_DELTA_KEYS = new Set(['delta', 'change', 'value', 'affinity', 'favor', 'bond'])
const AFFINITY_RESERVED_TARGET_KEYS = new Set(['target', 'user', 'uid', 'qq', 'user_id', 'userid', 'uin'])
const AFFINITY_RESERVED_REASON_KEYS = new Set(['reason', 'note', 'thought'])

type AffectNumericField =
  | 'moodDelta'
  | 'interestDelta'
  | 'globalMoodDelta'
  | 'globalInterestDelta'
  | 'affinityDelta'

const AFFECT_NUMERIC_FIELD_MAP: Record<string, AffectNumericField> = {
  mood: 'moodDelta',
  group_mood: 'moodDelta',
  interest: 'interestDelta',
  group_interest: 'interestDelta',
  global_mood: 'globalMoodDelta',
  gmood: 'globalMoodDelta',
  global_interest: 'globalInterestDelta',
  ginterest: 'globalInterestDelta',
  affinity: 'affinityDelta',
  favor: 'affinityDelta',
  bond: 'affinityDelta',
}

const AFFECT_TEXT_FIELD_MAP: Record<string, { field: 'vibe' | 'thought'; maxChars: number }> = {
  vibe: { field: 'vibe', maxChars: MAX_VIBE_CHARS },
  atmosphere: { field: 'vibe', maxChars: MAX_VIBE_CHARS },
  thought: { field: 'thought', maxChars: MAX_THOUGHT_CHARS },
  note: { field: 'thought', maxChars: MAX_THOUGHT_CHARS },
}

const EXACT_BRACKET_FACE_NAMES = new Map(
  QQ_EMOJI_CATALOG.map((spec) => [spec.name, spec] as const),
)

/**
 * Targeted emoji reaction extracted from a model reply (e.g. `[[react:#m12:狗头]]`).
 */
export interface TargetedReactionAction {
  /** Optional short ref like `m12` or raw message ID; undefined means default trigger/latest message */
  targetRef?: string
  emoji: string
}

/**
 * Targeted poke action extracted from a model reply (e.g. `[[poke:阿哲]]`).
 */
export interface TargetedPokeAction {
  /** Optional userId or nickname; undefined means default trigger/latest user */
  target?: string
}

/**
 * Single reply bubble extracted from a multi-bubble model output.
 */
export interface ParsedReplyBubble {
  /** Optional message ref (`m12`, `#m12`, raw message ID, or user name) to quote-reply */
  replyToRef?: string
  /** Bubble text preserving inline `[[at:...]]` and `[[face:...]]` tags for Satori rendering */
  text: string
  /** Sticker IDs/tags attached to this bubble */
  stickers: string[]
}

/**
 * Structured representation of all control/action tags and spoken bubbles emitted by the LLM.
 */
export interface ParsedModelActions {
  /** Combined text with control/action tags stripped (keeps [[face:...]] and [[at:...]] for inline Satori rendering) */
  cleanText: string
  /** Flat emoji IDs / names (backward-compatible view of `targetedReactions`) */
  reactions: string[]
  /** Structured reactions with optional target message refs */
  targetedReactions: TargetedReactionAction[]
  /** Flat sticker IDs or tags to send as image bubbles */
  stickers: string[]
  /** Whether the model chose to poke someone */
  shouldPokeBack: boolean
  /** Structured poke actions with optional target user refs */
  pokes: TargetedPokeAction[]
  /** Whether the model explicitly chose to stay silent (`[[silent]]` / `[[skip]]` / `[[wait]]`) */
  isSilent: boolean
  /** Whether the model chose to exit active mode and return to lurking (`[[leave]]` / `[[lurk]]` / `[[exit]]`) */
  shouldLeaveActive: boolean
  /** Optional subjective mood/interest/vibe self-feedback emitted by the model (`[[affect:...]]`) */
  affect?: ModelAffectFeedback
  /** Optional per-member affinity updates emitted via `[[affinity:...]]` (or inline `affinity=` in `[[affect:...]]`) */
  affinityUpdates: ModelAffinityFeedback[]
  /** Optional essential memories explicitly promoted by AI to the Global Memory Workspace (`[[remember_global:...]]`) */
  globalMemories: string[]
  /** Structured per-bubble replies (supports multi-target / multi-bubble via `[[next]]` or custom delimiter) */
  bubbles: ParsedReplyBubble[]
}

/**
 * Resolved `@`-mention target returned by participant roster lookup.
 */
export interface ResolvedAtTarget {
  userId: string
  name?: string
}

/**
 * Strips accidental role-name prefixes (e.g. `白鸟奈久留：`) and leaked local `file:///` markdown links.
 */
export function cleanModelReply(rawText: string, charName: string): string {
  let text = rawText.trim()
  const trimmedCharName = charName.trim()
  if (trimmedCharName) {
    const escaped = escapeRegExp(trimmedCharName)
    text = text.replace(new RegExp(`^${escaped}(?:\\(你\\))?\\s*[:：]\\s*`), '')
  }
  text = text.replace(LOCAL_FILE_MARKDOWN_LINK_REGEX, '$1')
  return text.trim()
}

/**
 * Splits text by `splitRegex` while preserving fenced code blocks (```...```) and inline code (`...`),
 * so delimiters such as `||` inside code snippets (e.g. `a || b`) are never broken across bubbles.
 */
function splitOutsideCode(text: string, splitRegex: RegExp): string[] {
  const codePattern = new RegExp(CODE_SPAN_PATTERN_SOURCE, 'g')
  const segments: string[] = []
  let current = ''
  let cursor = 0
  let match: RegExpExecArray | null

  const pushPlainSegment = (plainText: string) => {
    const parts = plainText.split(splitRegex)
    current += parts[0]
    for (let index = 1; index < parts.length; index++) {
      segments.push(current)
      current = parts[index]
    }
  }

  while ((match = codePattern.exec(text)) !== null) {
    if (match.index > cursor) {
      pushPlainSegment(text.slice(cursor, match.index))
    }
    current += match[0]
    cursor = match.index + match[0].length
  }

  if (cursor < text.length) {
    pushPlainSegment(text.slice(cursor))
  }
  segments.push(current)

  return segments
}

function parseReactionPayload(payload: string): TargetedReactionAction | undefined {
  const trimmed = payload.trim()
  if (!trimmed) return undefined

  const targetedMatch = trimmed.match(TARGETED_REACTION_REGEX)
  if (targetedMatch) {
    return {
      targetRef: targetedMatch[1].trim(),
      emoji: targetedMatch[2].trim(),
    }
  }

  return { emoji: trimmed }
}

function parseAffectPayload(payload: string): ModelAffectFeedback | undefined {
  const feedback: ModelAffectFeedback = {}
  const entries = payload
    .split(AFFECT_PAIR_SPLIT_REGEX)
    .map((entry) => entry.trim())
    .filter(Boolean)

  for (const entry of entries) {
    const separatorIndex = entry.search(AFFECT_KEY_VALUE_SEPARATOR_REGEX)
    if (separatorIndex <= 0) continue

    const key = entry
      .slice(0, separatorIndex)
      .trim()
      .toLowerCase()
      .replace(AFFECT_KEY_NORMALIZE_REGEX, '_')
    const rawValue = entry.slice(separatorIndex + 1).trim()
    if (!rawValue) continue

    const numericField = AFFECT_NUMERIC_FIELD_MAP[key]
    if (numericField) {
      const numericValue = Number(rawValue)
      if (Number.isFinite(numericValue)) {
        feedback[numericField] = numericValue
      }
      continue
    }

    const textFieldSpec = AFFECT_TEXT_FIELD_MAP[key]
    if (textFieldSpec) {
      feedback[textFieldSpec.field] = rawValue.slice(0, textFieldSpec.maxChars)
    }
  }

  return Object.keys(feedback).length > 0 ? feedback : undefined
}

function clampModelAffinityDelta(rawValue: number): number {
  return roundTo(
    clamp(rawValue, AFFINITY_DELTA_BOUNDS.modelNegative, AFFINITY_DELTA_BOUNDS.modelPositive),
    1,
  )
}

/**
 * Parses `[[affinity:...]]` payloads in flexible formats:
 * - `10001=+2,reason=耐心安慰了我`
 * - `QQ:10001=+3,reason=记得我喜欢的口味`
 * - `阿哲=-4,reason=阴阳怪气`
 * - `target=QQ:10001,delta=+3,reason=...`
 * - `+2,reason=夸我可爱` (targets default speaker)
 */
function parseAffinityPayload(payload: string): ModelAffinityFeedback[] {
  const entries = payload
    .split(AFFECT_PAIR_SPLIT_REGEX)
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (entries.length === 0) return []

  const results: ModelAffinityFeedback[] = []
  let structuredTarget: string | undefined
  let structuredDelta: number | undefined
  let sharedReason: string | undefined

  for (const entry of entries) {
    if (SIGNED_NUMBER_REGEX.test(entry)) {
      const numeric = Number(entry)
      if (Number.isFinite(numeric) && numeric !== 0) {
        structuredDelta = numeric
      }
      continue
    }

    // Handle explicit reserved key-value fields first so values containing colons
    // (such as `target=QQ:20002` or `reason=评分:10`) are never misread as `<target>:<delta>`.
    const reasonMatch = entry.match(AFFINITY_REASON_PAIR_REGEX)
    if (reasonMatch) {
      sharedReason = reasonMatch[1].trim().slice(0, MAX_AFFINITY_REASON_CHARS)
      continue
    }

    const deltaMatch = entry.match(AFFINITY_DELTA_PAIR_REGEX)
    if (deltaMatch) {
      const numeric = Number(deltaMatch[1])
      if (Number.isFinite(numeric) && numeric !== 0) {
        structuredDelta = numeric
      }
      continue
    }

    const explicitTargetMatch =
      entry.match(AFFINITY_TARGET_EQUALS_REGEX) ?? entry.match(AFFINITY_TARGET_COLON_EXPLICIT_REGEX)
    if (explicitTargetMatch) {
      const targetValue = explicitTargetMatch[1].trim().replace(LEADING_AT_REGEX, '').trim()
      if (targetValue) {
        structuredTarget = targetValue
      }
      continue
    }

    // Check explicit `<target>=<±delta>` / `QQ:<id>=<±delta>` next so colons in `QQ:10001=+3` work cleanly.
    const pairMatch = entry.match(AFFINITY_TARGET_DELTA_REGEX)
    if (pairMatch) {
      const candidateKey = pairMatch[1].trim()
      const normalizedKey = candidateKey.toLowerCase().replace(AFFECT_KEY_NORMALIZE_REGEX, '_')
      const numeric = Number(pairMatch[2])
      if (Number.isFinite(numeric) && numeric !== 0) {
        if (AFFINITY_RESERVED_TARGET_KEYS.has(normalizedKey)) {
          // e.g. `qq:10001` (unsigned numeric ID, NOT a delta)
          if (!pairMatch[2].startsWith('+') && !pairMatch[2].startsWith('-')) {
            structuredTarget = pairMatch[2].trim()
            continue
          }
        }
        if (
          !AFFINITY_RESERVED_DELTA_KEYS.has(normalizedKey) &&
          !AFFINITY_RESERVED_REASON_KEYS.has(normalizedKey)
        ) {
          const cleanTarget = candidateKey.replace(LEADING_AT_REGEX, '').trim()
          if (cleanTarget) {
            results.push({
              target: cleanTarget,
              delta: clampModelAffinityDelta(numeric),
            })
            continue
          }
        }
      }
    }

    const separatorIndex = entry.search(AFFECT_KEY_VALUE_SEPARATOR_REGEX)
    if (separatorIndex <= 0) continue

    const rawKey = entry.slice(0, separatorIndex).trim()
    const normalizedKey = rawKey.toLowerCase().replace(AFFECT_KEY_NORMALIZE_REGEX, '_')
    const rawValue = entry.slice(separatorIndex + 1).trim()
    if (!rawValue) continue

    if (AFFINITY_RESERVED_TARGET_KEYS.has(normalizedKey)) {
      structuredTarget = rawValue.replace(LEADING_AT_REGEX, '').trim()
    }
  }

  if (results.length === 0 && structuredDelta !== undefined && structuredDelta !== 0) {
    results.push({
      ...(structuredTarget ? { target: structuredTarget } : {}),
      delta: clampModelAffinityDelta(structuredDelta),
    })
  }

  if (sharedReason) {
    for (const item of results) {
      item.reason = sharedReason
    }
  }

  return results
}

function extractGlobalActionTags(rawText: string): {
  remainingText: string
  isSilent: boolean
  shouldLeaveActive: boolean
  affect?: ModelAffectFeedback
  affinityUpdates: ModelAffinityFeedback[]
  globalMemories: string[]
  targetedReactions: TargetedReactionAction[]
  pokes: TargetedPokeAction[]
} {
  const targetedReactions: TargetedReactionAction[] = []
  const pokes: TargetedPokeAction[] = []
  const globalMemories: string[] = []
  const affinityUpdates: ModelAffinityFeedback[] = []
  let isSilent = false
  let shouldLeaveActive = false
  let affect: ModelAffectFeedback | undefined

  let text = rawText.replace(SILENT_TAG_REGEX, () => {
    isSilent = true
    return ''
  })

  text = text.replace(LEAVE_TAG_REGEX, () => {
    shouldLeaveActive = true
    return ''
  })

  text = text.replace(REMEMBER_GLOBAL_TAG_REGEX, (_, summary: string) => {
    const trimmedSummary = summary.trim()
    if (trimmedSummary.length >= MIN_GLOBAL_MEMORY_CHARS) {
      globalMemories.push(trimmedSummary.slice(0, MAX_GLOBAL_MEMORY_CHARS))
    }
    return ''
  })

  text = text.replace(AFFINITY_TAG_REGEX, (_, payload: string) => {
    const parsedUpdates = parseAffinityPayload(payload)
    if (parsedUpdates.length > 0) {
      affinityUpdates.push(...parsedUpdates)
    }
    return ''
  })

  text = text.replace(AFFECT_TAG_REGEX, (_, payload: string) => {
    const parsedFeedback = parseAffectPayload(payload)
    if (parsedFeedback) {
      affect = { ...affect, ...parsedFeedback }
    }
    return ''
  })

  // Support shorthand `[[affect:...,affinity=±N]]` when no explicit `[[affinity:...]]` targeted default user
  if (
    affect &&
    typeof affect.affinityDelta === 'number' &&
    Number.isFinite(affect.affinityDelta) &&
    affect.affinityDelta !== 0 &&
    !affinityUpdates.some((item) => !item.target)
  ) {
    affinityUpdates.push({
      delta: clampModelAffinityDelta(affect.affinityDelta),
      ...(affect.thought ? { reason: affect.thought.slice(0, MAX_AFFINITY_REASON_CHARS) } : {}),
    })
  }

  text = text.replace(REACT_TAG_REGEX, (_, target: string) => {
    const parsedReaction = parseReactionPayload(target)
    if (parsedReaction) targetedReactions.push(parsedReaction)
    return ''
  })

  text = text.replace(POKE_TAG_REGEX, (_, target?: string) => {
    const trimmedTarget = target?.trim()
    pokes.push({ target: trimmedTarget || undefined })
    return ''
  })

  return {
    remainingText: text,
    isSilent,
    shouldLeaveActive,
    affect,
    affinityUpdates,
    globalMemories,
    targetedReactions,
    pokes,
  }
}

function buildBubbleSplitRegex(customDelimiter?: string): RegExp {
  const splitPatterns: string[] = [NEXT_BUBBLE_TAG_PATTERN]
  const trimmedDelimiter = customDelimiter?.trim()
  if (trimmedDelimiter) {
    if (trimmedDelimiter === '||') {
      splitPatterns.push(DOUBLE_PIPE_DELIMITER_PATTERN)
    } else {
      splitPatterns.push(escapeRegExp(trimmedDelimiter))
    }
  }
  return new RegExp(splitPatterns.join('|'), 'gi')
}

function parseBubbleSegments(
  rawSegments: string[],
  maxBubbles: number,
): { bubbles: ParsedReplyBubble[]; allStickers: string[] } {
  const bubbles: ParsedReplyBubble[] = []
  const allStickers: string[] = []

  for (const segment of rawSegments) {
    let replyToRef: string | undefined
    const bubbleStickers: string[] = []

    let segmentText = segment.replace(REPLY_TAG_REGEX, (_, ref: string) => {
      const cleanedRef = ref.trim().replace(LEADING_HASH_REGEX, '')
      if (cleanedRef && !replyToRef) replyToRef = cleanedRef
      return ''
    })

    segmentText = segmentText.replace(STICKER_TAG_REGEX, (_, target: string) => {
      const trimmedTarget = target.trim()
      if (trimmedTarget) {
        bubbleStickers.push(trimmedTarget)
        allStickers.push(trimmedTarget)
      }
      return ''
    })

    segmentText = segmentText.replace(EXCESS_NEWLINES_REGEX, '\n\n').trim()

    if (segmentText || bubbleStickers.length > 0) {
      bubbles.push({
        ...(replyToRef ? { replyToRef } : {}),
        text: segmentText,
        stickers: dedupeWithLimit(bubbleStickers, MAX_STICKERS_PER_BUBBLE),
      })
      if (bubbles.length >= maxBubbles) break
    }
  }

  return { bubbles, allStickers }
}

/**
 * Extracts structured lightweight action tags emitted by the model:
 * - `[[silent]]` / `[[skip]]` / `[[wait]]` — stay silent this turn
 * - `[[leave]]` / `[[lurk]]` / `[[exit]]` — exit active state back to lurking
 * - `[[affect:...]]` — optional invisible mood/interest self-feedback
 * - `[[next]]` (or optional `multiBubbleDelimiter`) — split into multiple bubbles
 * - `[[reply:m12]]` / `[[quote:#m12]]` — quote-reply a specific message
 * - `[[at:...]]`, `[[react:...]]`, `[[sticker:...]]`, `[[poke:...]]`, `[[face:...]]`
 */
export function parseModelActions(
  rawText: string,
  options: { multiBubbleDelimiter?: string; maxBubbles?: number } = {},
): ParsedModelActions {
  const extracted = extractGlobalActionTags(rawText)
  const splitRegex = buildBubbleSplitRegex(options.multiBubbleDelimiter)
  const rawSegments = splitOutsideCode(extracted.remainingText, splitRegex)
  const maxBubbles = Math.max(1, options.maxBubbles ?? DEFAULT_MAX_BUBBLES)
  const { bubbles, allStickers } = parseBubbleSegments(rawSegments, maxBubbles)

  const dedupedReactions = dedupeByKey(
    extracted.targetedReactions,
    (reaction) => `${reaction.targetRef ?? ''}|${reaction.emoji}`,
    MAX_REACTIONS,
  )
  const dedupedPokes = dedupeByKey(
    extracted.pokes,
    (poke) => poke.target ?? DEFAULT_POKE_TARGET_KEY,
    MAX_POKES,
  )
  const dedupedAffinityUpdates = dedupeByKey(
    extracted.affinityUpdates,
    (update) => (update.target ? update.target.toLowerCase() : DEFAULT_POKE_TARGET_KEY),
    MAX_AFFINITY_UPDATES,
  )

  const cleanText = bubbles
    .map((bubble) => bubble.text)
    .filter(Boolean)
    .join('\n')
    .trim()

  return {
    cleanText,
    reactions: dedupeWithLimit(dedupedReactions.map((reaction) => reaction.emoji)),
    targetedReactions: dedupedReactions,
    stickers: dedupeWithLimit(allStickers, MAX_TOTAL_STICKERS),
    shouldPokeBack: dedupedPokes.length > 0,
    pokes: dedupedPokes,
    isSilent: extracted.isSilent,
    shouldLeaveActive: extracted.shouldLeaveActive,
    ...(extracted.affect ? { affect: extracted.affect } : {}),
    affinityUpdates: dedupedAffinityUpdates,
    globalMemories: dedupeWithLimit(extracted.globalMemories, MAX_GLOBAL_MEMORIES),
    bubbles,
  }
}

/**
 * Converts text containing inline `[[face:狗头]]`, `[[face:277]]`, or accidental `[狗头]`
 * (for exact QQ catalog face names) into Satori `h[]` elements.
 * When `supportsFace` is false (e.g. QQ Official Bot), renders crisp Unicode emojis instead.
 */
export function renderTextWithFaces(text: string, supportsFace = true): h[] {
  const elements: h[] = []
  const tokenRegex = new RegExp(`(${CODE_SPAN_PATTERN_SOURCE})|${FACE_TAG_PATTERN_SOURCE}`, 'gi')
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match[1] !== undefined) continue

    const isExplicitTag = match[2] !== undefined
    const spec = isExplicitTag
      ? resolveEmojiSpec(match[2])
      : EXACT_BRACKET_FACE_NAMES.get(match[3])

    if (!spec) continue

    if (match.index > lastIndex) {
      elements.push(h.text(text.slice(lastIndex, match.index)))
    }
    elements.push(
      supportsFace ? h('face', { id: spec.id, name: spec.name }) : h.text(spec.unicode),
    )
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    elements.push(h.text(text.slice(lastIndex)))
  }

  return elements
}

function appendMentionWithSpacing(elements: h[], mentionElement: h, nextChar?: string): void {
  elements.push(mentionElement)
  if (nextChar && !WHITESPACE_CHAR_REGEX.test(nextChar)) {
    elements.push(h.text(' '))
  }
}

/**
 * Renders a reply bubble containing optional quote-reply, inline `[[at:target]]` mentions,
 * and inline `[[face:...]]` / `[狗头]` QQ faces into Satori `h[]` elements.
 */
export function renderBubbleElements(
  text: string,
  options: {
    supportsFace?: boolean
    quoteMessageId?: string
    resolveAtTarget?: (query: string) => ResolvedAtTarget | undefined
  } = {},
): h[] {
  const supportsFace = options.supportsFace ?? true
  const elements: h[] = []

  if (options.quoteMessageId) {
    elements.push(h.quote(options.quoteMessageId))
  }

  const atRegex = new RegExp(`(${CODE_SPAN_PATTERN_SOURCE})|${AT_TAG_PATTERN_SOURCE}`, 'gi')
  let lastIndex = 0
  let emittedAtCount = 0
  let match: RegExpExecArray | null

  while ((match = atRegex.exec(text)) !== null) {
    if (match[1] !== undefined) continue

    if (match.index > lastIndex) {
      elements.push(...renderTextWithFaces(text.slice(lastIndex, match.index), supportsFace))
    }

    const rawTarget = match[2].trim().replace(LEADING_AT_REGEX, '')
    const nextChar = text[match.index + match[0].length]
    const resolved = options.resolveAtTarget?.(rawTarget)

    // Only emit live `h.at(...)` for participants verified in the current conversation roster,
    // capped at MAX_AT_PER_BUBBLE to prevent off-roster / spam mention abuse.
    if (resolved && emittedAtCount < MAX_AT_PER_BUBBLE) {
      emittedAtCount++
      const mentionElement = h.at(
        resolved.userId,
        resolved.name ? { name: resolved.name } : undefined,
      )
      appendMentionWithSpacing(elements, mentionElement, nextChar)
    } else if (rawTarget) {
      elements.push(h.text(`@${rawTarget}`))
    }

    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    elements.push(...renderTextWithFaces(text.slice(lastIndex), supportsFace))
  }

  return elements
}

/**
 * Attaches an emoji reaction (贴表情) to a message, supporting both Satori `bot.createReaction`
 * and LuckyLillia/OneBot11 `setMsgEmojiLike`.
 */
export async function executeBotReaction(params: {
  bot: Bot
  channelId?: string
  messageId?: string
  emojiInput: string
}): Promise<{ isOk: boolean; emojiName?: string }> {
  const { bot, channelId, messageId, emojiInput } = params
  if (!messageId) return { isOk: false }

  const spec = resolveEmojiSpec(emojiInput)
  const emojiId = spec?.id ?? emojiInput.trim()
  if (!emojiId) return { isOk: false }

  const internal = getQQInternal(bot)
  if (internal?.setMsgEmojiLike) {
    try {
      await internal.setMsgEmojiLike({
        message_id: messageId,
        emoji_id: emojiId,
      })
      return { isOk: true, emojiName: spec?.name }
    } catch {
      // Fall through to standard Satori `createReaction`
    }
  }

  if (bot.createReaction && channelId) {
    try {
      await bot.createReaction(channelId, messageId, emojiId)
      return { isOk: true, emojiName: spec?.name }
    } catch {
      return { isOk: false, emojiName: spec?.name }
    }
  }

  return { isOk: false, emojiName: spec?.name }
}

function isNTQQNativeErrorResult(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const errorCode = (result as { errorCode?: unknown }).errorCode
  return typeof errorCode === 'number' && errorCode !== 0
}

/**
 * Pokes a user back in group or private chat using NTQQ native or OneBot-compatible internal APIs.
 */
export async function executeBotPoke(params: {
  bot: Bot
  userId: string
  guildId?: string
  isDirect?: boolean
}): Promise<boolean> {
  const internal = getQQInternal(params.bot)
  if (!internal) return false

  const isGroupPoke = !params.isDirect && Boolean(params.guildId)
  const numericUserId = Number(params.userId)
  const numericGuildId = isGroupPoke ? Number(params.guildId) : Number.NaN

  if (
    isGroupPoke &&
    internal.groups?.sendGroupNudge &&
    Number.isFinite(numericGuildId) &&
    Number.isFinite(numericUserId)
  ) {
    try {
      const result = await internal.groups.sendGroupNudge(numericGuildId, numericUserId)
      if (!isNTQQNativeErrorResult(result)) return true
    } catch {
      // Fall through to OneBot-compatible poke methods
    }
  }
  if (!isGroupPoke && internal.friends?.sendFriendNudge && Number.isFinite(numericUserId)) {
    try {
      const result = await internal.friends.sendFriendNudge(numericUserId, false)
      if (!isNTQQNativeErrorResult(result)) return true
    } catch {
      // Fall through to OneBot-compatible poke methods
    }
  }

  try {
    if (isGroupPoke && internal.groupPoke) {
      await internal.groupPoke({ group_id: params.guildId!, user_id: params.userId })
      return true
    }
    if (!isGroupPoke && internal.friendPoke) {
      await internal.friendPoke({ user_id: params.userId })
      return true
    }
    if (internal.sendPoke) {
      await internal.sendPoke(
        isGroupPoke
          ? { group_id: params.guildId!, user_id: params.userId }
          : { user_id: params.userId },
      )
      return true
    }
  } catch {
    return false
  }
  return false
}
