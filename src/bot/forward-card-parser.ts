import type { h } from '@luckylillia/plugin-sdk'
import type { ExtractedCardLink } from '../media/bilibili.js'

const MAX_CARD_PAYLOAD_CHARS = 65_536
const MAX_JSON_WALK_DEPTH = 8
const MAX_JSON_STRINGS_COLLECTED = 120
const MAX_JSON_CARD_LABEL_CHARS = 140
const MAX_XML_CARD_TITLE_CHARS = 120

const ESCAPED_SLASH_REGEX = /\\\//g
const UNICODE_AMP_REGEX = /\\u0026/gi
const ACTIONABLE_URL_PREFIX_REGEX = /^(?:https?:\/\/|pages\/video\/video\?)/i
const HTTP_PREFIX_REGEX = /^https?:\/\//i
const RAW_CARD_URL_REGEX = /(?:https?:\/\/[^\s"'<>\\]+|pages\/video\/video\?[^\s"'<>\\]+)/gi
const BILIBILI_URL_HINT_REGEX =
  /(?:bilibili\.com|b23\.tv|bili2233\.cn|b22\.top|pages\/video\/video\?)/i
const BILIBILI_SOURCE_HINT_REGEX = /哔哩|bilibili|b站/i
const BILIBILI_MINIAPP_APPID = '1109937557'
const PROMPT_CARD_PREFIX_REGEX = /^\[(?:QQ小程序|分享)\]\s*/
const XML_TITLE_REGEX = /<title[^>]*>([^<]+)<\/title>/i
const XML_BRIEF_ATTR_REGEX = /\bbrief="([^"]+)"/i
const XML_URL_ATTR_REGEX = /\burl="([^"]+)"/i

/** Decodes common HTML entities found in Satori/OneBot card and CQ payloads. */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
}

/** Collects concatenated raw text from a Satori element's descendant text nodes. */
export function extractNodeRawText(node: h): string {
  const parts: string[] = []
  const visit = (nodes: h[]) => {
    for (const child of nodes) {
      if (child.type === 'text') parts.push(String(child.attrs?.content ?? ''))
      else if (child.children?.length) visit(child.children)
    }
  }
  if (node.children?.length) visit(node.children)
  return parts.join('')
}

function collectStringsFromJson(value: unknown, out: string[], depth = 0): void {
  if (depth > MAX_JSON_WALK_DEPTH || out.length >= MAX_JSON_STRINGS_COLLECTED) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) out.push(trimmed)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsFromJson(item, out, depth + 1)
    return
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectStringsFromJson(entry, out, depth + 1)
    }
  }
}

function prioritizeBilibiliUrls(urls: string[]): string[] {
  return [...new Set(urls)].sort(
    (left, right) => Number(BILIBILI_URL_HINT_REGEX.test(right)) - Number(BILIBILI_URL_HINT_REGEX.test(left)),
  )
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function cleanRawCardUrls(input: string): string {
  return input.replace(ESCAPED_SLASH_REGEX, '/').replace(UNICODE_AMP_REGEX, '&')
}

/** Extracts human-readable summary and actionable URLs from a QQ JSON/Ark/LightApp card. */
export function extractJsonCardInfo(
  rawPayload: string,
  source?: string,
): { summary: string; links: ExtractedCardLink[] } {
  const boundedPayload =
    rawPayload.length > MAX_CARD_PAYLOAD_CHARS
      ? rawPayload.slice(0, MAX_CARD_PAYLOAD_CHARS)
      : rawPayload
  const decoded = decodeHtmlEntities(boundedPayload).trim()
  if (!decoded) return { summary: '', links: [] }

  const candidateUrls: string[] = []
  const pushUrl = (raw?: unknown) => {
    if (typeof raw !== 'string') return
    const cleaned = cleanRawCardUrls(raw.trim())
    if (!cleaned) return
    if (ACTIONABLE_URL_PREFIX_REGEX.test(cleaned)) {
      candidateUrls.push(cleaned)
      return
    }
    for (const match of cleaned.matchAll(RAW_CARD_URL_REGEX)) {
      candidateUrls.push(cleanRawCardUrls(match[0]))
    }
  }

  let appLabel = ''
  let cardTitle = ''
  let cardDesc = ''
  let isBilibiliCard = false

  try {
    const parsed = JSON.parse(decoded) as Record<string, unknown>
    const fields = asRecord(parsed.fields)
    const meta = asRecord(parsed.meta) ?? {}
    const detail = asRecord(meta.detail_1) ?? asRecord(meta.detail)
    const news = asRecord(meta.news)
    const appInfo = asRecord(parsed.appInfo)

    appLabel = String(
      fields?.source ?? detail?.title ?? news?.tag ?? appInfo?.appName ?? parsed.desc ?? parsed.prompt ?? '',
    ).trim()
    cardTitle = String(fields?.title ?? news?.title ?? detail?.desc ?? '').trim()
    cardDesc = String(news?.desc ?? '').trim()
    if (!cardTitle && typeof parsed.prompt === 'string') {
      cardTitle = parsed.prompt.trim().replace(PROMPT_CARD_PREFIX_REGEX, '').trim()
    }

    const sourceHints = [
      fields?.source,
      detail?.title,
      news?.tag,
      appInfo?.appName,
      parsed.desc,
    ]
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .join(' ')
    isBilibiliCard =
      BILIBILI_SOURCE_HINT_REGEX.test(sourceHints) ||
      String(detail?.appid ?? '').trim() === BILIBILI_MINIAPP_APPID

    pushUrl(fields?.qqdocurl)
    pushUrl(fields?.jump_url)
    pushUrl(fields?.jumpUrl)
    pushUrl(fields?.url)
    pushUrl(detail?.qqdocurl)
    pushUrl(detail?.jumpUrl)
    pushUrl(detail?.url)
    pushUrl(detail?.path)
    pushUrl(news?.jumpUrl)
    pushUrl(news?.pcJumpUrl)
    pushUrl(news?.url)
    pushUrl(parsed.url)

    const allStrings: string[] = []
    collectStringsFromJson(parsed, allStrings)
    for (const text of allStrings) {
      if (BILIBILI_URL_HINT_REGEX.test(text) || HTTP_PREFIX_REGEX.test(text)) {
        pushUrl(text)
      }
    }
  } catch {
    const unescaped = cleanRawCardUrls(decoded)
    for (const match of unescaped.matchAll(RAW_CARD_URL_REGEX)) {
      candidateUrls.push(match[0])
    }
  }

  const uniqueUrls = prioritizeBilibiliUrls(candidateUrls)
  const primaryUrl = uniqueUrls[0]
  const links: ExtractedCardLink[] = uniqueUrls.map((url) => ({
    url,
    title: cardTitle || appLabel || undefined,
    source: source ?? '小程序卡片',
  }))

  // Some QQ Bilibili mini-program cards strip qqdocurl/b23.tv and only retain source + title;
  // emit a verified Bilibili title-search fallback so BilibiliVideoCache can still resolve it.
  const hasBilibiliUrl = uniqueUrls.some((url) => BILIBILI_URL_HINT_REGEX.test(url))
  if (isBilibiliCard && !hasBilibiliUrl && cardTitle) {
    links.push({
      url: '',
      title: cardTitle,
      source: source ?? '小程序卡片',
      isBilibiliTitleFallback: true,
    })
  }

  const labelParts: string[] = []
  if (appLabel && appLabel !== cardTitle) labelParts.push(appLabel)
  if (cardTitle) labelParts.push(cardTitle)
  if (cardDesc && cardDesc !== cardTitle) labelParts.push(cardDesc)
  const labelText = labelParts.join(' · ').slice(0, MAX_JSON_CARD_LABEL_CHARS)
  const summary =
    labelText || primaryUrl
      ? `[分享卡片${labelText ? `:${labelText}` : ''}${primaryUrl ? ` (${primaryUrl})` : ''}]`
      : '[分享卡片]'

  return { summary, links }
}

/** Extracts human-readable summary and actionable URLs from a QQ XML share card. */
export function extractXmlCardInfo(
  rawPayload: string,
  source?: string,
): { summary: string; links: ExtractedCardLink[] } {
  const boundedPayload =
    rawPayload.length > MAX_CARD_PAYLOAD_CHARS
      ? rawPayload.slice(0, MAX_CARD_PAYLOAD_CHARS)
      : rawPayload
  const decoded = decodeHtmlEntities(boundedPayload).trim()
  if (!decoded) return { summary: '', links: [] }

  const titleMatch = decoded.match(XML_TITLE_REGEX)
  const briefMatch = decoded.match(XML_BRIEF_ATTR_REGEX)
  const urlAttrMatch = decoded.match(XML_URL_ATTR_REGEX)
  const title = (titleMatch?.[1] ?? briefMatch?.[1] ?? '').trim()

  const urls: string[] = []
  if (urlAttrMatch?.[1]) urls.push(urlAttrMatch[1].trim())
  for (const match of decoded.matchAll(RAW_CARD_URL_REGEX)) {
    urls.push(match[0].replace(ESCAPED_SLASH_REGEX, '/'))
  }
  const uniqueUrls = prioritizeBilibiliUrls(urls)
  const primaryUrl = uniqueUrls[0]

  const links: ExtractedCardLink[] = uniqueUrls.map((url) => ({
    url,
    title: title || undefined,
    source: source ?? '分享卡片',
  }))

  const summary =
    title || primaryUrl
      ? `[分享卡片${title ? `:${title.slice(0, MAX_XML_CARD_TITLE_CHARS)}` : ''}${primaryUrl ? ` (${primaryUrl})` : ''}]`
      : '[分享卡片]'
  return { summary, links }
}
