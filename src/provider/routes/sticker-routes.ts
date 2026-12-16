import { ALLOWED_STICKER_MIMES } from '../../bot/stickers.js'
import {
  DEFAULT_STICKER_EMOTION,
  MAX_STICKER_BYTES,
  STICKER_CACHE_CONTROL,
  getErrorMessage,
  jsonErr,
  jsonFoundOr404,
  jsonOk,
  parseStringList,
  readJsonBody,
  safeDecodeUriComponent,
  type JsonRecord,
  type LuckyGeminiWebUiDeps,
} from './common.js'

const STICKER_FILE_PREFIX = '/api/luckygemini/stickers/file/'
const STICKER_ITEM_PREFIX = '/api/luckygemini/stickers/'
const BASE64_DATA_URL_PATTERN = /^data:([^;,]+)?;base64,(.+)$/i
const MAX_STICKER_REQUEST_BYTES = Math.ceil((MAX_STICKER_BYTES * 4) / 3) + 256 * 1024

function estimateBase64DecodedBytes(b64: string): number {
  const cleanedLen = b64.replace(/\s+/g, '').length
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((cleanedLen * 3) / 4) - padding)
}

/** Handles sticker library listing, binary serving, upload, metadata update, and deletion routes. */
export async function handleStickerRoutes(
  path: string,
  request: Request,
  deps: LuckyGeminiWebUiDeps,
): Promise<Response | undefined> {
  if (path === '/api/luckygemini/stickers' && request.method === 'GET') {
    const stickers = await deps.stickers.list()
    return jsonOk({ stickers })
  }

  if (path.startsWith(STICKER_FILE_PREFIX) && request.method === 'GET') {
    const stickerId = safeDecodeUriComponent(path.slice(STICKER_FILE_PREFIX.length))
    if (!stickerId) {
      return jsonErr('无效的表情包 ID', 400)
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
    const contentLengthHeader = request.headers.get('content-length')
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader)
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_STICKER_REQUEST_BYTES) {
        return jsonErr('请求体过大，单张表情包不能超过 8MB', 413)
      }
    }
    const body = await readJsonBody<JsonRecord>(request, MAX_STICKER_REQUEST_BYTES)
    const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : ''
    if (dataUrl.length > MAX_STICKER_REQUEST_BYTES) {
      return jsonErr('单张表情包不能超过 8MB', 413)
    }
    const match = dataUrl.match(BASE64_DATA_URL_PATTERN)
    if (!match) {
      return jsonErr('请上传有效的图片文件（base64 dataUrl）', 400)
    }
    if (estimateBase64DecodedBytes(match[2]) > MAX_STICKER_BYTES) {
      return jsonErr('单张表情包不能超过 8MB', 413)
    }
    const bytes = new Uint8Array(Buffer.from(match[2], 'base64'))
    if (bytes.byteLength > MAX_STICKER_BYTES) {
      return jsonErr('单张表情包不能超过 8MB', 413)
    }
    const tags = parseStringList(body.tags, 'whitespace') ?? []
    try {
      const result = await deps.stickers.addFromBytes({
        bytes,
        mime: match[1] || undefined,
        name: typeof body.name === 'string' ? body.name : undefined,
        tags,
        emotion: typeof body.emotion === 'string' ? body.emotion : DEFAULT_STICKER_EMOTION,
        description: typeof body.description === 'string' ? body.description : '',
        source: 'manual',
      })
      return jsonOk(result)
    } catch (error) {
      return jsonErr(getErrorMessage(error), 400)
    }
  }

  if (path === '/api/luckygemini/stickers/update' && request.method === 'POST') {
    const body = await readJsonBody<JsonRecord>(request, MAX_STICKER_REQUEST_BYTES)
    const stickerId = String(body.id ?? '').trim()
    if (!stickerId) {
      return jsonErr('表情包 ID 为必填项', 400)
    }
    const updated = await deps.stickers.updateMetadata(stickerId, {
      name: typeof body.name === 'string' ? body.name : undefined,
      emotion: typeof body.emotion === 'string' ? body.emotion : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      tags: parseStringList(body.tags, 'whitespace'),
    })
    if (!updated) return jsonErr('未找到表情包', 404)
    return jsonOk({ entry: updated })
  }

  if (path.startsWith(STICKER_ITEM_PREFIX) && request.method === 'DELETE') {
    const stickerId = safeDecodeUriComponent(path.slice(STICKER_ITEM_PREFIX.length))
    if (!stickerId) {
      return jsonErr('无效的表情包 ID', 400)
    }
    const ok = await deps.stickers.remove(stickerId)
    return jsonFoundOr404(ok, '未找到表情包')
  }

  return undefined
}
