const REGEX_META_CHARS_REGEX = /[.*+?^${}()|[\]\\]/g
const JSON_FENCE_REGEX = /```(?:json)?\s*([\s\S]*?)```/i

/** Extracts a concise human-readable message from an unknown thrown value. */
export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Escapes special regular-expression metacharacters so `value` matches literally. */
export function escapeRegExp(value: string): string {
  return value.replace(REGEX_META_CHARS_REGEX, '\\$&')
}

/** Resolves after `ms` milliseconds (resolves immediately when `ms <= 0`). */
export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Scans `text` for the first balanced JSON object literal `{ ... }`, properly ignoring
 * braces inside quoted string literals and escaped characters.
 */
export function extractFirstJsonObject(text: string): string | undefined {
  const startIndex = text.indexOf('{')
  if (startIndex < 0) return undefined

  let depth = 0
  let isInsideString = false
  let isEscaped = false

  for (let index = startIndex; index < text.length; index++) {
    const char = text[index]
    if (isInsideString) {
      if (isEscaped) {
        isEscaped = false
      } else if (char === '\\') {
        isEscaped = true
      } else if (char === '"') {
        isInsideString = false
      }
      continue
    }

    if (char === '"') {
      isInsideString = true
    } else if (char === '{') {
      depth++
    } else if (char === '}') {
      depth--
      if (depth === 0) {
        return text.slice(startIndex, index + 1)
      }
    }
  }

  return undefined
}

/**
 * Extracts and parses the first valid JSON object from raw LLM output (checking fenced
 * ```json blocks first, then raw text, then scanning balanced `{...}` spans).
 */
export function parseFirstJsonObject(text: string): Record<string, unknown> | undefined {
  const tryParseObject = (candidate: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(candidate)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }

  const fencedMatch = text.match(JSON_FENCE_REGEX)
  if (fencedMatch?.[1]) {
    const fencedObj = tryParseObject(fencedMatch[1].trim())
    if (fencedObj) return fencedObj
  }

  const directObj = tryParseObject(text.trim())
  if (directObj) return directObj

  let searchOffset = 0
  while (searchOffset < text.length) {
    const slice = text.slice(searchOffset)
    const objectText = extractFirstJsonObject(slice)
    if (!objectText) break
    const parsedObj = tryParseObject(objectText)
    if (parsedObj) return parsedObj
    const foundAt = slice.indexOf('{')
    if (foundAt < 0) break
    searchOffset += foundAt + 1
  }

  return undefined
}

/** Result of reading a `ReadableStream<Uint8Array>` with a hard byte ceiling. */
export type BoundedStreamReadResult =
  | { bytes: Uint8Array; isTooLarge: false }
  | { bytes: undefined; isTooLarge: true }

/**
 * Reads all bytes from `stream` up to `maxBytes`. Cancels the reader immediately and
 * returns `{ isTooLarge: true }` if the stream exceeds `maxBytes`.
 */
export async function readStreamBytesBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<BoundedStreamReadResult> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        return { bytes: undefined, isTooLarge: true }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes: merged, isTooLarge: false }
}
