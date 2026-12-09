import { h, internalOf, type Bot } from '@luckylillia/plugin-sdk'
import { QQ_EMOJI_CATALOG, resolveEmojiSpec } from './emoji-catalog.js'

export interface ParsedModelActions {
  /** Text with [[react:...]], [[sticker:...]], [[poke]] stripped (keeps [[face:...]] for inline Satori rendering) */
  cleanText: string
  /** Emoji IDs / names to react to the user's message with */
  reactions: string[]
  /** Sticker IDs or tags to send as image bubbles */
  stickers: string[]
  /** Whether the model chose to poke the user back */
  pokeBack: boolean
}

/**
 * Extracts structured lightweight action tags emitted by the model:
 * - `[[react:点赞]]` or `[[react:76]]`
 * - `[[sticker:stk_123]]` or `[[sticker:震惊]]`
 * - `[[poke]]`
 * Inline `[[face:277]]` or `[[face:狗头]]` are preserved and rendered via `renderTextWithFaces()`.
 */
export function parseModelActions(rawText: string): ParsedModelActions {
  const reactions: string[] = []
  const stickers: string[] = []
  let pokeBack = false

  let text = rawText.replace(/\[\[\s*react\s*[:：]\s*([^\]]+?)\s*\]\]/gi, (_, target: string) => {
    const t = target.trim()
    if (t) reactions.push(t)
    return ''
  })

  text = text.replace(/\[\[\s*sticker\s*[:：]\s*([^\]]+?)\s*\]\]/gi, (_, target: string) => {
    const t = target.trim()
    if (t) stickers.push(t)
    return ''
  })

  text = text.replace(/\[\[\s*poke\s*\]\]/gi, () => {
    pokeBack = true
    return ''
  })

  // Clean up extra blank lines left by removed tags
  text = text.replace(/\n{3,}/g, '\n\n').trim()

  return {
    cleanText: text,
    reactions: [...new Set(reactions)].slice(0, 3),
    stickers: [...new Set(stickers)].slice(0, 2),
    pokeBack,
  }
}

const EXACT_BRACKET_FACE_NAMES = new Map(
  QQ_EMOJI_CATALOG.map((spec) => [spec.name, spec] as const),
)

/**
 * Converts text containing inline `[[face:狗头]]`, `[[face:277]]`, or accidental `[狗头]`
 * (for exact QQ catalog face names) into Satori `h[]` elements.
 * When `supportsFace` is false (e.g. QQ Official Bot, which lacks `message.face` and would
 * otherwise downgrade `<face>` into literal `[狗头]` text), renders crisp Unicode emojis instead.
 */
export function renderTextWithFaces(text: string, supportsFace = true): h[] {
  const elements: h[] = []
  const regex = /\[\[\s*face\s*[:：]\s*([^\]]+?)\s*\]\]|\[([\u4e00-\u9fff]{1,4})\]/gi
  let lastIdx = 0
  let match: RegExpExecArray | null

  while ((match = regex.exec(text)) !== null) {
    const isExplicitTag = match[1] !== undefined
    const spec = isExplicitTag
      ? resolveEmojiSpec(match[1])
      : EXACT_BRACKET_FACE_NAMES.get(match[2])

    if (!spec) continue

    if (match.index > lastIdx) {
      elements.push(h.text(text.slice(lastIdx, match.index)))
    }
    if (supportsFace) {
      elements.push(h('face', { id: spec.id, name: spec.name }))
    } else {
      elements.push(h.text(spec.unicode))
    }
    lastIdx = match.index + match[0].length
  }

  if (lastIdx < text.length) {
    elements.push(h.text(text.slice(lastIdx)))
  }

  return elements.length > 0 ? elements : text ? [h.text(text)] : []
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
}): Promise<{ ok: boolean; emojiId?: string; emojiName?: string }> {
  const { bot, channelId, messageId, emojiInput } = params
  if (!messageId) return { ok: false }

  const spec = resolveEmojiSpec(emojiInput)
  const emojiId = spec?.id ?? emojiInput.trim()
  if (!emojiId) return { ok: false }

  // Prefer LuckyLillia QQ native `setMsgEmojiLike` when on luckylillia platform
  const internal = internalOf(bot, 'luckylillia')
  if (internal?.setMsgEmojiLike) {
    try {
      await internal.setMsgEmojiLike({
        message_id: messageId,
        emoji_id: emojiId,
      })
      return { ok: true, emojiId, emojiName: spec?.name }
    } catch {
      // Fall through to standard Satori `createReaction`
    }
  }

  if (bot.createReaction && channelId) {
    try {
      await bot.createReaction(channelId, messageId, emojiId)
      return { ok: true, emojiId, emojiName: spec?.name }
    } catch {
      return { ok: false, emojiId, emojiName: spec?.name }
    }
  }

  return { ok: false, emojiId, emojiName: spec?.name }
}

/**
 * Pokes a user back in group or private chat using LuckyLillia internal APIs.
 */
export async function executeBotPoke(params: {
  bot: Bot
  userId: string
  guildId?: string
  isDirect?: boolean
}): Promise<boolean> {
  const internal = internalOf(params.bot, 'luckylillia')
  if (!internal) return false

  try {
    if (!params.isDirect && params.guildId) {
      if (internal.groupPoke) {
        await internal.groupPoke({ group_id: params.guildId, user_id: params.userId })
        return true
      }
      if (internal.sendPoke) {
        await internal.sendPoke({ group_id: params.guildId, user_id: params.userId })
        return true
      }
    } else {
      if (internal.friendPoke) {
        await internal.friendPoke({ user_id: params.userId })
        return true
      }
      if (internal.sendPoke) {
        await internal.sendPoke({ user_id: params.userId })
        return true
      }
    }
  } catch {
    return false
  }
  return false
}
