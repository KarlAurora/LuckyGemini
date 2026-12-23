import { h } from '@luckylillia/plugin-sdk'
import { decodeHtmlEntities } from './forward-card-parser.js'

const CQ_TOKEN_REGEX =
  /\[CQ:(image|mface|face|forward|json|xml|share|record|audio|voice|video),([^\]]+)\]/gi
const DIGITS_ONLY_REGEX = /^\d+$/

function parseCqParams(paramString: string): Record<string, string> {
  const parsed: Record<string, string> = {}
  for (const pair of paramString.split(',')) {
    const separatorIndex = pair.indexOf('=')
    if (separatorIndex < 0) continue
    const key = pair.slice(0, separatorIndex).trim()
    const value = decodeHtmlEntities(pair.slice(separatorIndex + 1).trim())
    if (key) parsed[key] = value
  }
  return parsed
}

const CQ_ELEMENT_BUILDERS: Record<
  string,
  (params: Record<string, string>, fullMatch: string) => h
> = {
  image: (params) =>
    h('img', {
      src: params.url ?? params.src ?? params.path ?? '',
      file: params.file ?? params.file_id ?? '',
      summary: params.summary ?? '',
      subType: params.subType ?? params.sub_type ?? '',
    }),
  mface: (params) =>
    h('mface', {
      src: params.url ?? '',
      summary: params.summary ?? '商城表情',
      emojiId: params.emoji_id ?? '',
    }),
  face: (params, fullMatch) =>
    params.id && DIGITS_ONLY_REGEX.test(params.id) ? h('face', { id: params.id }) : h.text(fullMatch),
  forward: (params) => h('forward', { id: params.id ?? params.resid ?? '' }),
  json: (params) => h('json', { data: params.data ?? '' }),
  xml: (params) => h('xml', { data: params.data ?? '' }),
  share: (params) =>
    h('share', {
      url: params.url ?? '',
      title: params.title ?? '',
      content: params.content ?? '',
    }),
  record: (params) =>
    h('audio', {
      src: params.url ?? params.src ?? params.path ?? '',
      file: params.file ?? params.file_id ?? '',
      ...(params.file_id ? { file_id: params.file_id } : {}),
      ...(params.duration ? { duration: params.duration } : {}),
      ...(params.text ? { transcript: params.text } : {}),
    }),
  audio: (params) =>
    h('audio', {
      src: params.url ?? params.src ?? params.path ?? '',
      file: params.file ?? params.file_id ?? '',
      ...(params.file_id ? { file_id: params.file_id } : {}),
      ...(params.duration ? { duration: params.duration } : {}),
      ...(params.text ? { transcript: params.text } : {}),
    }),
  voice: (params) =>
    h('audio', {
      src: params.url ?? params.src ?? params.path ?? '',
      file: params.file ?? params.file_id ?? '',
      ...(params.file_id ? { file_id: params.file_id } : {}),
      ...(params.duration ? { duration: params.duration } : {}),
      ...(params.text ? { transcript: params.text } : {}),
    }),
  video: (params) =>
    h('video', {
      src: params.url ?? params.src ?? params.path ?? '',
      file: params.file ?? params.file_id ?? '',
    }),
}

const ONEBOT_SEGMENT_BUILDERS: Record<
  string,
  (data: Record<string, any>, rawSegment: unknown) => h
> = {
  text: (data) => h.text(String(data.text ?? '')),
  image: (data) => {
    const rawUrl = data.url ?? data.src ?? data.path ?? ''
    const resolvedUrl =
      !rawUrl && typeof data.base64 === 'string' && data.base64.trim()
        ? `base64://${data.base64.trim()}`
        : rawUrl
    return h('img', {
      src: typeof resolvedUrl === 'string' ? decodeHtmlEntities(resolvedUrl) : '',
      file: String(data.file ?? data.file_id ?? ''),
      file_id: String(data.file_id ?? ''),
      summary: String(data.summary ?? ''),
      subType: String(data.subType ?? data.sub_type ?? ''),
    })
  },
  mface: (data) =>
    h('mface', {
      src: typeof data.url === 'string' ? decodeHtmlEntities(data.url) : '',
      summary: String(data.summary ?? '商城表情'),
      emojiId: String(data.emoji_id ?? ''),
    }),
  face: (data) => h('face', { id: String(data.id ?? '') }),
  at: (data) => h('at', { id: String(data.qq ?? data.id ?? ''), name: String(data.name ?? '') }),
  forward: (data) => {
    const forwardNode = h('forward', { id: String(data.id ?? data.resid ?? '') })
    // Preserve inline nested forward messages when OneBot/LLOneBot already expanded `data.content`.
    if (Array.isArray(data.content) && data.content.length > 0) {
      ;(forwardNode.attrs as Record<string, unknown>)._inlineMessages = data.content
    }
    return forwardNode
  },
  node: (data, rawSegment) => {
    const forwardNode = h('forward', { id: String(data.id ?? '') })
    ;(forwardNode.attrs as Record<string, unknown>)._inlineMessages = [rawSegment]
    return forwardNode
  },
  video: (data) =>
    h('video', {
      src: String(data.url ?? data.path ?? ''),
      file: String(data.file ?? data.file_id ?? ''),
    }),
  record: (data) => {
    const rawUrl = data.url ?? data.src ?? data.path ?? ''
    const resolvedUrl =
      !rawUrl && typeof data.base64 === 'string' && data.base64.trim()
        ? `base64://${data.base64.trim()}`
        : rawUrl
    return h('audio', {
      src: typeof resolvedUrl === 'string' ? decodeHtmlEntities(resolvedUrl) : '',
      file: String(data.file ?? data.file_id ?? ''),
      ...(data.file_id ? { file_id: String(data.file_id) } : {}),
      ...(data.duration !== undefined ? { duration: String(data.duration) } : {}),
      ...(typeof data.text === 'string' && data.text.trim() ? { transcript: data.text.trim() } : {}),
    })
  },
  file: (data) =>
    h('file', {
      src: String(data.url ?? data.path ?? ''),
      file: String(data.file ?? data.file_id ?? ''),
      name: String(data.name ?? '文件'),
    }),
  json: (data) => h('json', { data: String(data.data ?? data.content ?? '') }),
  xml: (data) => h('xml', { data: String(data.data ?? data.content ?? '') }),
  markdown: (data) => h.text(String(data.content ?? '')),
  flash_file: (data) => h.text(`[闪传文件:${String(data.title ?? '文件')}]`),
  share: (data) =>
    h('share', {
      url: String(data.url ?? ''),
      title: String(data.title ?? ''),
      content: String(data.content ?? ''),
    }),
}

/**
 * Converts a OneBot CQ string or OneBot11 segment array into Satori elements without
 * running raw user text through `h.parse` (preventing crafted XML tag injection).
 */
export function parseOneBotSegmentsToElements(rawContent: unknown): h[] {
  if (typeof rawContent === 'string') {
    const elements: h[] = []
    let cursor = 0

    for (const match of rawContent.matchAll(CQ_TOKEN_REGEX)) {
      const index = match.index ?? 0
      if (index > cursor) {
        elements.push(h.text(rawContent.slice(cursor, index)))
      }
      const cqType = match[1].toLowerCase()
      const builder = CQ_ELEMENT_BUILDERS[cqType]
      if (builder) {
        elements.push(builder(parseCqParams(match[2] ?? ''), match[0]))
      }
      cursor = index + match[0].length
    }

    if (cursor < rawContent.length) {
      elements.push(h.text(rawContent.slice(cursor)))
    }
    return elements
  }

  if (!Array.isArray(rawContent)) return []

  const elements: h[] = []
  for (const segment of rawContent) {
    if (!segment || typeof segment !== 'object') continue
    const segmentRecord = segment as Record<string, unknown>
    const type = String(segmentRecord.type ?? '')
    const builder = ONEBOT_SEGMENT_BUILDERS[type]
    if (!builder) continue
    const data = (segmentRecord.data ?? {}) as Record<string, any>
    elements.push(builder(data, segment))
  }
  return elements
}
