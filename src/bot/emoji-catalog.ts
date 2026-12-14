export interface EmojiSpec {
  /** QQ system face / emoji_like numeric ID */
  id: string
  /** Primary Chinese display name */
  name: string
  /** Standard Unicode emoji fallback for platforms without `message.face` (e.g. QQ Official Bot) */
  unicode: string
  /** Aliases & Unicode equivalents the model or user might write */
  aliases: string[]
}

const NUMERIC_EMOJI_ID_REGEX = /^\d{1,7}$/
const BMP_EMOJI_MIN = 0x2600
const BMP_EMOJI_MAX = 0x27bf
const SMP_EMOJI_MIN = 0x1f000
const SMP_EMOJI_MAX = 0x1ffff
const FALLBACK_UNICODE_EMOJI = '🙂'
const REACTION_CATALOG_HINT_LIMIT = 16

/**
 * Curated QQ system face & message reaction catalog (QQ NT emoji_id + Unicode fallback).
 */
export const QQ_EMOJI_CATALOG: EmojiSpec[] = [
  { id: '76', name: '赞', unicode: '👍', aliases: ['点赞', '强', 'thumbsup', 'like', 'good'] },
  { id: '66', name: '爱心', unicode: '❤️', aliases: ['心', '喜欢', '❤', 'heart', 'love'] },
  { id: '182', name: '笑哭', unicode: '😂', aliases: ['🤣', '破防笑', 'lol', 'joy'] },
  { id: '277', name: '狗头', unicode: '🐶', aliases: ['旺柴', 'doge', '滑稽狗'] },
  { id: '178', name: '滑稽', unicode: '😏', aliases: ['斜眼笑', 'smirk'] },
  { id: '271', name: '吃瓜', unicode: '🍉', aliases: ['围观', 'watermelon'] },
  { id: '319', name: '比心', unicode: '🫶', aliases: ['贴贴', '💖'] },
  { id: '318', name: '崇拜', unicode: '🤩', aliases: ['星星眼', '加油'] },
  { id: '297', name: '拜谢', unicode: '🙏', aliases: ['感谢', 'thanks'] },
  { id: '298', name: '元宝', unicode: '🔥', aliases: ['666', '牛'] },
  { id: '265', name: '眼睛', unicode: '👀', aliases: ['裂开', 'eyes'] },
  { id: '307', name: '喵喵', unicode: '🐱', aliases: ['猫猫', 'cat'] },
  { id: '324', name: '吃糖', unicode: '🍬', aliases: ['摸头', '开心糖'] },
  { id: '13', name: '呲牙', unicode: '😁', aliases: ['开心', '😄', 'smile', 'happy'] },
  { id: '20', name: '偷笑', unicode: '🤭', aliases: ['捂嘴笑', 'giggle'] },
  { id: '5', name: '流泪', unicode: '😢', aliases: ['哭', '感动', 'cry'] },
  { id: '9', name: '大哭', unicode: '😭', aliases: ['委屈', '🥺'] },
  { id: '0', name: '惊讶', unicode: '😮', aliases: ['震惊', '😱', 'wow', 'shock'] },
  { id: '26', name: '惊恐', unicode: '😨', aliases: ['吓到'] },
  { id: '49', name: '拥抱', unicode: '🤗', aliases: ['抱抱', 'hug'] },
  { id: '38', name: '敲打', unicode: '🔨', aliases: ['敲木鱼', '敲头'] },
  { id: '99', name: '鼓掌', unicode: '👏', aliases: ['拍手', 'clap'] },
  { id: '124', name: 'OK', unicode: '👌', aliases: ['ok', '好的'] },
  { id: '60', name: '咖啡', unicode: '☕', aliases: ['喝咖啡', 'coffee'] },
  { id: '63', name: '玫瑰', unicode: '🌹', aliases: ['送花', 'rose'] },
  { id: '79', name: '胜利', unicode: '✌️', aliases: ['耶', '✌'] },
  { id: '144', name: '喝彩', unicode: '🎉', aliases: ['庆祝', 'party'] },
  { id: '287', name: '辣眼睛', unicode: '😅', aliases: ['无语', '汗'] },
  { id: '305', name: '右亲亲', unicode: '😘', aliases: ['亲亲'] },
]

const BY_ID = new Map<string, EmojiSpec>()
const BY_ALIAS = new Map<string, EmojiSpec>()

for (const item of QQ_EMOJI_CATALOG) {
  BY_ID.set(item.id, item)
  BY_ALIAS.set(item.name.toLowerCase(), item)
  BY_ALIAS.set(item.unicode.toLowerCase(), item)
  for (const alias of item.aliases) {
    const normalizedAlias = alias.toLowerCase()
    if (!BY_ALIAS.has(normalizedAlias)) {
      BY_ALIAS.set(normalizedAlias, item)
    }
  }
}

function isRenderableEmojiCodePoint(codePoint: number): boolean {
  if (!Number.isInteger(codePoint)) return false
  return (
    (codePoint >= BMP_EMOJI_MIN && codePoint <= BMP_EMOJI_MAX) ||
    (codePoint >= SMP_EMOJI_MIN && codePoint <= SMP_EMOJI_MAX)
  )
}

/**
 * Resolves a QQ face ID, Chinese name, alias, or Unicode emoji into an `EmojiSpec`.
 * Falls back to a synthetic spec when given an unlisted numeric ID (1–7 digits).
 */
export function resolveEmojiSpec(input: string): EmojiSpec | undefined {
  const cleaned = input.trim()
  if (!cleaned) return undefined

  const exactById = BY_ID.get(cleaned)
  if (exactById) return exactById

  const lower = cleaned.toLowerCase()
  const exactByAlias = BY_ALIAS.get(lower)
  if (exactByAlias) return exactByAlias

  if (NUMERIC_EMOJI_ID_REGEX.test(cleaned)) {
    return {
      id: cleaned,
      name: `表情#${cleaned}`,
      unicode: FALLBACK_UNICODE_EMOJI,
      aliases: [],
    }
  }

  for (const item of QQ_EMOJI_CATALOG) {
    if (
      item.name.toLowerCase().includes(lower) ||
      item.aliases.some((alias) => alias.toLowerCase().includes(lower))
    ) {
      return item
    }
  }
  return undefined
}

/**
 * Formats a QQ face ID or Unicode emoji codepoint into a human-readable label (e.g. `赞(76)` or `😂(128514)`).
 */
export function describeEmojiId(id: string): string {
  const cleanedId = String(id).trim()
  const spec = BY_ID.get(cleanedId)
  if (spec) return `${spec.name}(${spec.id})`

  const codePoint = Number(cleanedId)
  if (isRenderableEmojiCodePoint(codePoint)) {
    return `${String.fromCodePoint(codePoint)}(${cleanedId})`
  }
  return `表情(${cleanedId})`
}

/**
 * Builds a concise prompt hint listing the most common QQ reaction names and numeric IDs.
 */
export function formatReactionCatalogHint(): string {
  const summary = QQ_EMOJI_CATALOG.slice(0, REACTION_CATALOG_HINT_LIMIT)
    .map((spec) => `${spec.name}=${spec.id}`)
    .join('、')
  return `常用贴表情名称/ID：${summary}`
}
