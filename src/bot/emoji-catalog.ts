export interface EmojiSpec {
  /** QQ system face / emoji_like numeric ID */
  id: string
  /** Primary Chinese display name */
  name: string
  /** Aliases & Unicode equivalents the model or user might write */
  aliases: string[]
}

/**
 * Curated QQ system face & message reaction catalog (QQ NT emoji_id compatible).
 */
export const QQ_EMOJI_CATALOG: EmojiSpec[] = [
  { id: '76', name: '赞', aliases: ['点赞', '强', '👍', 'thumbsup', 'like', 'good'] },
  { id: '66', name: '爱心', aliases: ['心', '喜欢', '❤️', '❤', 'heart', 'love'] },
  { id: '182', name: '笑哭', aliases: ['😂', '🤣', '破防笑', 'lol', 'joy'] },
  { id: '277', name: '狗头', aliases: ['旺柴', 'doge', '🐶', '滑稽狗'] },
  { id: '178', name: '滑稽', aliases: ['斜眼笑', '😏', 'smirk'] },
  { id: '271', name: '吃瓜', aliases: ['围观', '🍉', 'watermelon'] },
  { id: '319', name: '比心', aliases: ['贴贴', '🫶', '💖'] },
  { id: '318', name: '崇拜', aliases: ['星星眼', '🤩', '加油'] },
  { id: '297', name: '拜谢', aliases: ['感谢', '🙏', 'thanks'] },
  { id: '298', name: '元宝', aliases: ['666', '牛', '🔥'] },
  { id: '265', name: '眼睛', aliases: ['裂开', '👀', 'eyes'] },
  { id: '307', name: '喵喵', aliases: ['猫猫', '🐱', 'cat'] },
  { id: '324', name: '吃糖', aliases: ['摸头', '开心糖', '🍬'] },
  { id: '13', name: '呲牙', aliases: ['开心', '😁', '😄', 'smile', 'happy'] },
  { id: '20', name: '偷笑', aliases: ['捂嘴笑', '🤭', 'giggle'] },
  { id: '5', name: '流泪', aliases: ['哭', '感动', '😢', '😭', 'cry'] },
  { id: '9', name: '大哭', aliases: ['委屈', '🥺'] },
  { id: '0', name: '惊讶', aliases: ['震惊', '😮', '😱', 'wow', 'shock'] },
  { id: '26', name: '惊恐', aliases: ['吓到', '😨'] },
  { id: '49', name: '拥抱', aliases: ['抱抱', '🤗', 'hug'] },
  { id: '38', name: '敲打', aliases: ['敲木鱼', '敲头', '🔨'] },
  { id: '99', name: '鼓掌', aliases: ['拍手', '👏', 'clap'] },
  { id: '124', name: 'OK', aliases: ['ok', '👌', '好的'] },
  { id: '60', name: '咖啡', aliases: ['喝咖啡', '☕', 'coffee'] },
  { id: '63', name: '玫瑰', aliases: ['送花', '🌹', 'rose'] },
  { id: '79', name: '胜利', aliases: ['耶', '✌️', '✌'] },
  { id: '144', name: '喝彩', aliases: ['庆祝', '🎉', 'party'] },
  { id: '287', name: '辣眼睛', aliases: ['无语', '😅', '汗'] },
  { id: '305', name: '右亲亲', aliases: ['亲亲', '😘'] },
]

const BY_ID = new Map<string, EmojiSpec>()
const BY_ALIAS = new Map<string, EmojiSpec>()

for (const item of QQ_EMOJI_CATALOG) {
  BY_ID.set(item.id, item)
  BY_ALIAS.set(item.name.toLowerCase(), item)
  for (const alias of item.aliases) {
    BY_ALIAS.set(alias.toLowerCase(), item)
  }
}

export function resolveEmojiSpec(input: string): EmojiSpec | undefined {
  const cleaned = input.trim()
  if (!cleaned) return undefined
  if (BY_ID.has(cleaned)) return BY_ID.get(cleaned)
  const lower = cleaned.toLowerCase()
  if (BY_ALIAS.has(lower)) return BY_ALIAS.get(lower)
  // Numeric QQ / Unicode codepoint emoji ID passed directly
  if (/^\d{1,7}$/.test(cleaned)) {
    return { id: cleaned, name: `表情#${cleaned}`, aliases: [] }
  }
  // Substring fuzzy match on Chinese names
  for (const item of QQ_EMOJI_CATALOG) {
    if (item.name.includes(cleaned) || item.aliases.some((a) => a.toLowerCase().includes(lower))) {
      return item
    }
  }
  return undefined
}

export function describeEmojiId(id: string): string {
  const spec = BY_ID.get(String(id).trim())
  if (spec) return `${spec.name}(${spec.id})`
  // If it's a Unicode codepoint in QQ emoji_like (e.g. 128077 -> 👍)
  const code = Number(id)
  if (Number.isInteger(code) && code >= 0x1f000 && code <= 0x1ffff) {
    try {
      return `${String.fromCodePoint(code)}(${id})`
    } catch {
      // ignore
    }
  }
  return `表情(${id})`
}

export function formatReactionCatalogHint(): string {
  const top = QQ_EMOJI_CATALOG.slice(0, 16)
    .map((e) => `${e.name}=${e.id}`)
    .join('、')
  return `常用贴表情名称/ID：${top}`
}
