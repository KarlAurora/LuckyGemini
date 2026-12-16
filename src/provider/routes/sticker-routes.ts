import { ALLOWED_STICKER_MIMES } from '../../bot/stickers.js'
import { BYTES_PER_KB, BYTES_PER_MB } from '../../utils/math.js'
import {
  DEFAULT_STICKER_EMOTION,
  MAX_STICKER_BYTES,
  STICKER_CACHE_CONTROL,
  createFoundOr404Response,
  createJsonErrorResponse,
  createJsonOkResponse,
  getErrorMessage,
  parseStringList,
  readJsonBody,
  safeDecodeUriComponent,
  type JsonRecord,
  type LuckyGeminiWebUiDeps,
} from './common.js'

const STICKER_FILE_PREFIX = '/api/luckygemini/stickers/file/'
const STICKER_ITEM_PREFIX = '/api/luckygemini/stickers/'
const BASE64_DATA_URL_REGEX = /^data:([^;,]+)?;base64,(.+)$/i
const WHITESPACE_REGEX = /\s+/g
const STICKER_JSON_OVERHEAD_BYTES = 256 * BYTES_PER_KB
const MAX_STICKER_REQUEST_BYTES = Math.ceil((MAX_STICKER_BYTES * 4) / 3) + STICKER_JSON_OVERHEAD_BYTES
const MAX_STICKER_MB_LABEL = Math.round(MAX_STICKER_BYTES / BYTES_PER_MB)

function estimateBase64DecodedBytes(base64Payload: string): number {
  const cleanedLength = base64Payload.replace(WHITESPACE_REGEX, '').length
  const padding = base64Payload.endsWith('==') ? 2 : base64Payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((cleanedLength * 3) / 4) - padding)
}

/** Handles sticker library listing, binary serving, upload, and deletion routes. */
export async function handleStickerRoutes(
  path: string,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (path === '/api/luckygemini/stickers' && request.method === 'GET') {
    const stickers = await deps.stickers.list()
    return createJsonOkResponse({ stickers })
  }

  if (path.startsWith(STICKER_FILE_PREFIX) && request.method === 'GET') {
    const stickerId = safeDecodeUriComponent(path.slice(STICKER_FILE_PREFIX.length))
    if (!stickerId) {
      return createJsonErrorResponse('无效的表情包 ID', 400)
    }
    const file = await deps.stickers.readStickerFile(stickerId)
    if (!file) return new Response('Not found', { status: 404 })
    const safeMime = ALLOWED_STICKER_MIMES.has(file.mime)
      ? file.mime
      : 'application/octet-stream'
    return new Response(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        'content-type': safeMime,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': STICKER_CACHE_CONTROL,
      },
    })
  }

  if (path === '/api/luckygemini/stickers/upload' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request, MAX_STICKER_REQUEST_BYTES)
    const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : ''
    if (dataUrl.length > MAX_STICKER_REQUEST_BYTES) {
      return createJsonErrorResponse(`单张表情包不能超过 ${MAX_STICKER_MB_LABEL}MB`, 413)
    }
    const match = dataUrl.match(BASE64_DATA_URL_REGEX)
    if (!match) {
      return createJsonErrorResponse('请上传有效的图片文件（base64 dataUrl）', 400)
    }
    if (estimateBase64DecodedBytes(match[2]) > MAX_STICKER_BYTES) {
      return createJsonErrorResponse(`单张表情包不能超过 ${MAX_STICKER_MB_LABEL}MB`, 413)
    }
    const bytes = new Uint8Array(Buffer.from(match[2], 'base64'))
    if (bytes.byteLength > MAX_STICKER_BYTES) {
      return createJsonErrorResponse(`单张表情包不能超过 ${MAX_STICKER_MB_LABEL}MB`, 413)
    }
    const tags = parseStringList(body.tags, 'whitespace') ?? []
    try {
      const result = await deps.stickers.addFromBytes({
        bytes,
        name: typeof body.name === 'string' ? body.name : undefined,
        tags,
        emotion: typeof body.emotion === 'string' ? body.emotion : DEFAULT_STICKER_EMOTION,
        description: typeof body.description === 'string' ? body.description : '',
        source: 'manual',
      })
      return createJsonOkResponse(result)
    } catch (error) {
      return createJsonErrorResponse(getErrorMessage(error), 400)
    }
  }

  if (path.startsWith(STICKER_ITEM_PREFIX) && request.method === 'DELETE') {
    const stickerId = safeDecodeUriComponent(path.slice(STICKER_ITEM_PREFIX.length))
    if (!stickerId) {
      return createJsonErrorResponse('无效的表情包 ID', 400)
    }
    const isRemoved = await deps.stickers.remove(stickerId)
    return createFoundOr404Response(isRemoved, '未找到表情包')
  }

  return undefined
}
