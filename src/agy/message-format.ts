/** Structured multimodal content part within an OpenAI / AI-provider chat message. */
export interface AgyChatMessagePart {
  type: string
  text?: string
  url?: string
  image_url?: string | { url?: string }
  input_audio?: { format?: string }
  mime?: string
}

/** OpenAI-style chat message accepted by `formatChatMessagesForAgy`. */
export interface AgyChatMessage {
  role: 'system' | 'user' | 'assistant' | string
  content: string | AgyChatMessagePart[]
}

const ROLE_LABELS: Record<string, string> = {
  system: '[System]',
  assistant: '[Assistant]',
}

function formatMessagePart(part: AgyChatMessagePart): string {
  if (part.type === 'text' && typeof part.text === 'string') return part.text
  if (part.type === 'image') return part.url ? `[Image: ${part.url}]` : '[Image]'
  if (part.type === 'image_url') {
    const resolvedUrl =
      typeof part.image_url === 'string'
        ? part.image_url
        : typeof part.image_url?.url === 'string'
          ? part.image_url.url
          : part.url
    return resolvedUrl ? `[Image: ${resolvedUrl}]` : '[Image]'
  }
  if (part.type === 'audio' || part.type === 'input_audio') {
    const fmt = part.input_audio?.format ?? part.mime
    return fmt ? `[Audio: ${fmt}]` : '[Audio]'
  }
  if (part.type === 'video') {
    return part.url ? `[Video: ${part.url}]` : '[Video]'
  }
  return ''
}

function formatMessageContent(content: string | AgyChatMessagePart[]): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(formatMessagePart).filter(Boolean).join('\n')
  }
  return ''
}

/**
 * Converts OpenAI / `@luckylillia/plugin-aiprovider` `ChatMessage[]` (or raw prompt text)
 * into a clean prompt string for native `agy-cli` execution.
 */
export function formatChatMessagesForAgy(input: string | AgyChatMessage[]): string {
  if (typeof input === 'string') return input
  if (input.length === 1 && input[0].role === 'user') {
    return formatMessageContent(input[0].content)
  }

  const blocks: string[] = []
  for (const message of input) {
    const content = formatMessageContent(message.content)
    const roleLabel = ROLE_LABELS[message.role] ?? '[User]'
    blocks.push(`${roleLabel}\n${content}`)
  }
  return blocks.join('\n\n')
}
