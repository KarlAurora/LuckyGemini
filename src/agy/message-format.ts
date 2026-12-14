/** Structured multimodal content part within an OpenAI / AI-provider chat message. */
export interface AgyChatMessagePart {
  type: string
  text?: string
  url?: string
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
  return ''
}

/**
 * Converts OpenAI / `@luckylillia/plugin-aiprovider` `ChatMessage[]` (or raw prompt text)
 * into a clean prompt string for native `agy-cli` execution.
 */
export function formatChatMessagesForAgy(input: string | AgyChatMessage[]): string {
  if (typeof input === 'string') return input
  if (input.length === 1 && input[0].role === 'user' && typeof input[0].content === 'string') {
    return input[0].content
  }

  const blocks: string[] = []
  for (const message of input) {
    const content =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map(formatMessagePart).filter(Boolean).join('\n')
          : ''
    const roleLabel = ROLE_LABELS[message.role] ?? '[User]'
    blocks.push(`${roleLabel}\n${content}`)
  }
  return blocks.join('\n\n')
}
