import type { AgyExecutor } from '../agy/types.js'
import { createHazyGist } from './forgetting.js'
import type { MemberProfile, MemoryNode, MemoryType, WorkingMessage } from './types.js'

export interface ExtractedMemoryDraft {
  type: MemoryType
  summary: string
  gist?: string
  participantIds: string[]
  participantNames: string[]
  entities: string[]
  importance: number
  emotionalValence: number
  emotionalArousal: number
  supersedesMemoryId?: string
}

export interface ExtractedProfileUpdate {
  userId: string
  displayName?: string
  addTraits?: string[]
  addInterests?: string[]
  addFacts?: string[]
  warmthDelta?: number
}

export interface ConsolidationExtractionResult {
  memories: ExtractedMemoryDraft[]
  profileUpdates: ExtractedProfileUpdate[]
  groupCultureAdditions: string[]
}

const VALID_TYPES = new Set<MemoryType>([
  'episode',
  'fact',
  'preference',
  'inside_joke',
  'relationship',
  'event',
  'commitment',
  'reflection',
])

export const EXTRACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    memories: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['episode', 'fact', 'preference', 'inside_joke', 'relationship', 'event', 'commitment', 'reflection'],
          },
          summary: { type: 'string' },
          gist: { type: 'string' },
          participantIds: { type: 'array', items: { type: 'string' } },
          entities: { type: 'array', items: { type: 'string' } },
          importance: { type: 'number' },
          emotionalValence: { type: 'number' },
          emotionalArousal: { type: 'number' },
          supersedesMemoryId: { type: 'string' },
        },
        required: ['type', 'summary', 'importance'],
      },
    },
    profileUpdates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          displayName: { type: 'string' },
          addTraits: { type: 'array', items: { type: 'string' } },
          addInterests: { type: 'array', items: { type: 'string' } },
          addFacts: { type: 'array', items: { type: 'string' } },
          warmthDelta: { type: 'number' },
        },
        required: ['userId'],
      },
    },
    groupCultureAdditions: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['memories', 'profileUpdates', 'groupCultureAdditions'],
}

function buildExtractionPrompt(params: {
  messages: WorkingMessage[]
  existingMemories: MemoryNode[]
  profiles: Record<string, MemberProfile>
}): string {
  const chatLines = params.messages.map((m) => {
    const time = new Date(m.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
    const roleTag = m.isBot ? '[Bot]' : `[uid:${m.userId}]`
    return `${time} ${m.userName}${roleTag}: ${m.content}`
  })

  const existingSummary = params.existingMemories.slice(0, 20).map(
    (m) => `- (${m.id}) [${m.type}] ${m.summary}`,
  )

  return [
    '你是一个拟真群聊记忆整理器。请从下面这段 QQ 群聊记录中，像人类一样提炼“真正值得记住”的信息。',
    '规则：',
    '1. 忽略无意义水群（如“哈哈哈”“？？”“在吗”），只提取有长期或中期价值的事件、群友偏好、事实、群梗、约定、关系变化。',
    '2. 每条记忆给出 summary（清晰记忆）和 gist（如果过几天快忘了时的模糊印象，简短口语化）。',
    '3. importance 为 1~10（日常小事 2~4，个人偏好/约定 5~7，重大事件/爆笑群梗 8~10）。',
    '4. emotionalValence (-1~1) 表示情绪正负，emotionalArousal (0~1) 表示情绪强烈程度。',
    '5. 如果某条新事实推翻或更新了已有记忆，在 supersedesMemoryId 中填写被覆盖的已有记忆 ID。',
    '6. 仅输出符合 JSON Schema 的纯 JSON 对象，不要附加解释文字。',
    '',
    existingSummary.length > 0 ? '【现有记忆参考】\n' + existingSummary.join('\n') : '【现有记忆参考】暂无',
    '',
    '【最近群聊记录】',
    ...chatLines,
  ].join('\n')
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

function sanitizeExtractionOutput(
  raw: unknown,
  messages: WorkingMessage[],
): ConsolidationExtractionResult {
  const empty: ConsolidationExtractionResult = {
    memories: [],
    profileUpdates: [],
    groupCultureAdditions: [],
  }
  if (!raw || typeof raw !== 'object') return empty
  const obj = raw as Record<string, unknown>
  const nameById = new Map<string, string>()
  for (const m of messages) {
    if (!m.isBot) nameById.set(m.userId, m.userName)
  }

  const memories: ExtractedMemoryDraft[] = []
  if (Array.isArray(obj.memories)) {
    for (const item of obj.memories) {
      if (!item || typeof item !== 'object') continue
      const m = item as Record<string, unknown>
      const summary = typeof m.summary === 'string' ? m.summary.trim() : ''
      if (summary.length < 4) continue
      const type = VALID_TYPES.has(m.type as MemoryType) ? (m.type as MemoryType) : 'episode'
      const participantIds = Array.isArray(m.participantIds)
        ? m.participantIds.map(String).filter(Boolean)
        : []
      const participantNames = participantIds.map((id) => nameById.get(id) ?? id)
      const entities = Array.isArray(m.entities)
        ? m.entities.map((e) => String(e).trim()).filter(Boolean).slice(0, 8)
        : []
      const gist =
        typeof m.gist === 'string' && m.gist.trim()
          ? m.gist.trim()
          : createHazyGist(summary, entities, participantNames)
      memories.push({
        type,
        summary,
        gist,
        participantIds,
        participantNames,
        entities,
        importance: clamp(Number(m.importance) || 5, 1, 10),
        emotionalValence: clamp(Number(m.emotionalValence) || 0, -1, 1),
        emotionalArousal: clamp(Number(m.emotionalArousal) || 0.3, 0, 1),
        ...(typeof m.supersedesMemoryId === 'string' && m.supersedesMemoryId.trim()
          ? { supersedesMemoryId: m.supersedesMemoryId.trim() }
          : {}),
      })
    }
  }

  const profileUpdates: ExtractedProfileUpdate[] = []
  if (Array.isArray(obj.profileUpdates)) {
    for (const item of obj.profileUpdates) {
      if (!item || typeof item !== 'object') continue
      const p = item as Record<string, unknown>
      const userId = typeof p.userId === 'string' ? p.userId.trim() : ''
      if (!userId) continue
      profileUpdates.push({
        userId,
        displayName: typeof p.displayName === 'string' ? p.displayName.trim() : nameById.get(userId),
        addTraits: Array.isArray(p.addTraits) ? p.addTraits.map((s) => String(s).trim()).filter(Boolean) : [],
        addInterests: Array.isArray(p.addInterests) ? p.addInterests.map((s) => String(s).trim()).filter(Boolean) : [],
        addFacts: Array.isArray(p.addFacts) ? p.addFacts.map((s) => String(s).trim()).filter(Boolean) : [],
        warmthDelta: typeof p.warmthDelta === 'number' ? clamp(p.warmthDelta, -0.3, 0.3) : 0,
      })
    }
  }

  const groupCultureAdditions = Array.isArray(obj.groupCultureAdditions)
    ? obj.groupCultureAdditions.map((s) => String(s).trim()).filter((s) => s.length >= 3)
    : []

  return { memories, profileUpdates, groupCultureAdditions }
}

/**
 * Deterministic heuristic extractor for zero-LLM / offline operation or fallback.
 * Recognizes preferences, self-introductions, commitments, emotional peaks, and explicit remember requests.
 */
export function extractMemoriesHeuristically(messages: WorkingMessage[]): ConsolidationExtractionResult {
  const memories: ExtractedMemoryDraft[] = []
  const profileMap = new Map<string, ExtractedProfileUpdate>()
  const userMessages = messages.filter((m) => !m.isBot && m.content.trim().length >= 4)

  const getProfile = (userId: string, displayName: string): ExtractedProfileUpdate => {
    let p = profileMap.get(userId)
    if (!p) {
      p = { userId, displayName, addTraits: [], addInterests: [], addFacts: [], warmthDelta: 0 }
      profileMap.set(userId, p)
    }
    return p
  }

  for (const msg of userMessages) {
    const text = msg.content.trim()

    // Preference / Interest detection
    const prefMatch = text.match(/(?:我(?:很|超|挺|最|比较)?(?:喜欢|爱玩|爱吃|爱听|沉迷|推)|我讨厌|我不喜欢)([^，。！？\n]{2,28})/)
    if (prefMatch) {
      const isNegative = /讨厌|不喜欢/.test(prefMatch[0])
      const target = prefMatch[1].trim()
      const profile = getProfile(msg.userId, msg.userName)
      if (!isNegative && target.length <= 20) profile.addInterests!.push(target)
      memories.push({
        type: 'preference',
        summary: `${msg.userName}${isNegative ? '不太喜欢' : '喜欢'}${target}`,
        gist: `好像记得${msg.userName}对「${target}」有明确偏好`,
        participantIds: [msg.userId],
        participantNames: [msg.userName],
        entities: [target],
        importance: 6,
        emotionalValence: isNegative ? -0.4 : 0.6,
        emotionalArousal: 0.45,
      })
      continue
    }

    // Commitment / Plan detection
    const planMatch = text.match(/(?:明天|后天|周末|下周|今晚|待会儿|准备|打算|约定)([^。！？\n]{3,36})/)
    if (planMatch) {
      const plan = planMatch[0].trim()
      memories.push({
        type: 'commitment',
        summary: `${msg.userName}提到计划：${plan}`,
        gist: `隐约记得${msg.userName}说过近期打算${plan.slice(0, 16)}`,
        participantIds: [msg.userId],
        participantNames: [msg.userName],
        entities: [plan.slice(0, 12)],
        importance: 6,
        emotionalValence: 0.1,
        emotionalArousal: 0.35,
      })
      continue
    }

    // Self-fact / Nickname / Identity disclosure
    const factMatch = text.match(/(?:以后叫我|我其实是|我现在在|我最近在|我买了个?|我养了)([^，。！？\n]{2,30})/)
    if (factMatch) {
      const detail = factMatch[0].trim()
      const profile = getProfile(msg.userId, msg.userName)
      profile.addFacts!.push(detail)
      memories.push({
        type: 'fact',
        summary: `${msg.userName}提到：${detail}`,
        gist: `好像记得${msg.userName}提过「${detail.slice(0, 18)}」`,
        participantIds: [msg.userId],
        participantNames: [msg.userName],
        entities: [factMatch[1].trim().slice(0, 14)],
        importance: 7,
        emotionalValence: 0.2,
        emotionalArousal: 0.4,
      })
      continue
    }

    // Explicit remember request
    const rememberMatch = text.match(/(?:记住|别忘了|帮我记一下)[：:\s]*(.{3,80})/)
    if (rememberMatch) {
      const item = rememberMatch[1].trim()
      memories.push({
        type: 'fact',
        summary: `${msg.userName}特意叮嘱记住：${item}`,
        gist: `记得${msg.userName}叮嘱过关于「${item.slice(0, 18)}」的事`,
        participantIds: [msg.userId],
        participantNames: [msg.userName],
        entities: [item.slice(0, 16)],
        importance: 8,
        emotionalValence: 0.2,
        emotionalArousal: 0.55,
      })
    }
  }

  // If no structured trigger matched, capture a compact episodic summary for rich multi-turn conversations
  if (memories.length === 0 && userMessages.length >= 4) {
    const participants = [...new Map(userMessages.map((m) => [m.userId, m.userName])).entries()]
    const highlight = userMessages
      .slice()
      .sort((a, b) => b.content.length - a.content.length)[0]
    if (highlight && highlight.content.length >= 12) {
      const names = participants.map(([, n]) => n).slice(0, 3)
      memories.push({
        type: 'episode',
        summary: `${names.join('、')}在群里聊到：${highlight.content.slice(0, 60)}`,
        gist: `隐约记得${names[0]}等人在群里讨论过「${highlight.content.slice(0, 20)}」`,
        participantIds: participants.map(([id]) => id),
        participantNames: names,
        entities: [highlight.content.slice(0, 12)],
        importance: 4,
        emotionalValence: 0.1,
        emotionalArousal: 0.25,
      })
    }
  }

  return {
    memories,
    profileUpdates: [...profileMap.values()],
    groupCultureAdditions: [],
  }
}

export async function extractMemoriesFromConversation(params: {
  mode: 'llm' | 'heuristic'
  executor?: AgyExecutor
  model?: string
  messages: WorkingMessage[]
  existingMemories: MemoryNode[]
  profiles: Record<string, MemberProfile>
}): Promise<ConsolidationExtractionResult> {
  if (params.mode === 'heuristic' || !params.executor) {
    return extractMemoriesHeuristically(params.messages)
  }

  try {
    const prompt = buildExtractionPrompt({
      messages: params.messages,
      existingMemories: params.existingMemories,
      profiles: params.profiles,
    })
    const result = await params.executor.run({
      prompt,
      model: params.model,
      jsonSchema: EXTRACTION_JSON_SCHEMA,
      timeoutMs: 60_000,
    })

    const parsed = result.structuredOutput ?? safeJsonParse(result.text)
    if (parsed && typeof parsed === 'object') {
      return sanitizeExtractionOutput(parsed, params.messages)
    }
  } catch {
    // Graceful fallback to heuristic extraction when agy-cli is unavailable or times out
  }

  return extractMemoriesHeuristically(params.messages)
}

function safeJsonParse(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    const match = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (match) {
      try {
        return JSON.parse(match[1].trim())
      } catch {
        return undefined
      }
    }
    return undefined
  }
}
