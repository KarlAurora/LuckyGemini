import { assertNonClaudeModel } from '../agy/claude-guard.js'
import type { AgyExecutor } from '../agy/types.js'
import {
  cleanIdentityString,
  extractWorkingMessageIdentity,
  formatTripleIdentityTag,
  getPreferredDisplayName,
  stripUserIdPrefix,
} from '../bot/identity.js'
import { clamp, parseFiniteNumberOr, roundTo } from '../utils/math.js'
import { extractFirstJsonObject } from '../utils/text.js'
import {
  AFFINITY_DELTA_BOUNDS,
  buildMemberRelationshipView,
  MAX_AFFINITY_REASON_CHARS,
  MAX_RELATIONSHIP_NOTE_CHARS,
} from './affinity.js'
import { createHazyGist } from './forgetting.js'
import {
  MEMORY_TYPES,
  VALID_MEMORY_TYPES,
  type MemberProfile,
  type MemoryNode,
  type MemoryType,
  type UserIdentity,
  type WorkingMessage,
} from './types.js'

const EXTRACTION_TIMEOUT_MS = 60_000
const PROMPT_MAX_EXISTING_MEMORIES = 20
const PROMPT_MAX_EXISTING_PROFILES = 20
const PROMPT_MAX_PROFILE_FACTS = 3
const MIN_MEMORY_SUMMARY_LENGTH = 4
const MAX_ENTITIES_PER_MEMORY = 8
const MAX_WARMTH_DELTA = 0.3
const DEFAULT_IMPORTANCE = 5
const DEFAULT_EMOTIONAL_VALENCE = 0
const DEFAULT_EMOTIONAL_AROUSAL = 0.3
const MIN_CULTURE_NOTE_LENGTH = 3

const MIN_HEURISTIC_MESSAGE_LENGTH = 4
const MAX_HEURISTIC_INTEREST_LENGTH = 20
const HEURISTIC_PREF_IMPORTANCE = 6
const HEURISTIC_PREF_POS_VALENCE = 0.6
const HEURISTIC_PREF_NEG_VALENCE = -0.4
const HEURISTIC_PREF_AROUSAL = 0.45
const HEURISTIC_PLAN_IMPORTANCE = 6
const HEURISTIC_PLAN_VALENCE = 0.1
const HEURISTIC_PLAN_AROUSAL = 0.35
const HEURISTIC_PLAN_GIST_LEN = 16
const HEURISTIC_PLAN_ENTITY_LEN = 12
const HEURISTIC_FACT_IMPORTANCE = 7
const HEURISTIC_FACT_VALENCE = 0.2
const HEURISTIC_FACT_AROUSAL = 0.4
const HEURISTIC_FACT_GIST_LEN = 18
const HEURISTIC_FACT_ENTITY_LEN = 14
const HEURISTIC_REMEMBER_IMPORTANCE = 8
const HEURISTIC_REMEMBER_VALENCE = 0.2
const HEURISTIC_REMEMBER_AROUSAL = 0.55
const HEURISTIC_REMEMBER_GIST_LEN = 18
const HEURISTIC_REMEMBER_ENTITY_LEN = 16
const HEURISTIC_FALLBACK_MIN_MESSAGES = 4
const HEURISTIC_FALLBACK_MIN_HIGHLIGHT_LEN = 12
const HEURISTIC_FALLBACK_MAX_SUBJECTS = 3
const HEURISTIC_FALLBACK_SUMMARY_LEN = 60
const HEURISTIC_FALLBACK_GIST_LEN = 20
const HEURISTIC_FALLBACK_ENTITY_LEN = 12
const HEURISTIC_FALLBACK_IMPORTANCE = 4
const HEURISTIC_FALLBACK_VALENCE = 0.1
const HEURISTIC_FALLBACK_AROUSAL = 0.25

const NUMERIC_QQ_REGEX = /^\d{5,}$/
const TEXT_UID_REGEX = /(?:QQ|qq|uid)\s*[:：]\s*([A-Za-z0-9_-]+)/g
const PREFERENCE_REGEX = /(?:我(?:很|超|挺|最|比较)?(?:喜欢|爱玩|爱吃|爱听|沉迷|推)|我讨厌|我不喜欢)([^，。！？\n]{2,28})/
const NEGATIVE_PREFERENCE_REGEX = /讨厌|不喜欢/
const PLAN_REGEX = /(?:明天|后天|周末|下周|今晚|待会儿|准备|打算|约定)([^。！？\n]{3,36})/
const FACT_REGEX = /(?:以后叫我|我其实是|我现在在|我最近在|我买了个?|我养了)([^，。！？\n]{2,30})/
const REMEMBER_REGEX = /(?:记住|别忘了|帮我记一下)[：:\s]*(.{3,80})/
const HEURISTIC_WARM_SIGNAL_REGEX = /谢谢|感谢|辛苦啦|辛苦了|喜欢你|爱你|贴贴|抱抱|帮大忙|太暖了|真棒/
const HEURISTIC_HOSTILE_SIGNAL_REGEX = /滚开|滚蛋|傻逼|弱智|智障|闭嘴|真恶心|讨厌你|人工智障/
const JSON_FENCE_REGEX = /```(?:json)?\s*([\s\S]*?)```/i

/** Candidate memory node extracted from recent conversation before persistence. */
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
  /** Set true ONLY when AI deems this memory genuinely essential across all groups */
  promoteToGlobal?: boolean
}

/** Candidate member profile update extracted from recent conversation. */
export interface ExtractedProfileUpdate {
  /** Immutable primary identifier: QQ号 / canonical userId */
  userId: string
  displayName?: string
  userNick?: string
  groupNick?: string
  addTraits?: string[]
  addInterests?: string[]
  addFacts?: string[]
  /** Preferred 0..100 scale affinity delta (`-10..+8`) */
  affinityDelta?: number
  /** Concise reason explaining why affinity changed */
  affinityReason?: string
  /** Optional 1-line summary of the bot's relationship impression of this member */
  relationshipNote?: string
  /** Legacy `-0.3..+0.3` warmth delta (auto-converted when `affinityDelta` is absent) */
  warmthDelta?: number
}

/** Structured extraction output applied during group memory consolidation. */
export interface ConsolidationExtractionResult {
  memories: ExtractedMemoryDraft[]
  profileUpdates: ExtractedProfileUpdate[]
  groupCultureAdditions: string[]
}

/** JSON Schema enforced on LLM consolidation responses via `agy --json-schema`. */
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
            enum: [...MEMORY_TYPES],
          },
          summary: { type: 'string' },
          gist: { type: 'string' },
          participantIds: {
            type: 'array',
            items: { type: 'string' },
            description: '参与者的原始 QQ号/userId 列表（唯一标识，禁止填写昵称或群昵称）',
          },
          entities: { type: 'array', items: { type: 'string' } },
          importance: { type: 'number' },
          emotionalValence: { type: 'number' },
          emotionalArousal: { type: 'number' },
          supersedesMemoryId: { type: 'string' },
          promoteToGlobal: {
            type: 'boolean',
            description: '极严苛门槛：默认必须为 false！仅当重要性>=9、完全不含任何个人隐私/保密信息/单群语境/私聊秘密，且跨所有群都必须长期记住的核心关系或重大公开人生节点时才可为 true',
          },
        },
        required: ['type', 'summary', 'importance'],
      },
    },
    profileUpdates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          userId: {
            type: 'string',
            description: '用户的原始 QQ号/userId（唯一标识，严禁填写用户昵称或群昵称）',
          },
          displayName: { type: 'string' },
          addTraits: { type: 'array', items: { type: 'string' } },
          addInterests: { type: 'array', items: { type: 'string' } },
          addFacts: { type: 'array', items: { type: 'string' } },
          affinityDelta: {
            type: 'number',
            description: '本段对话对该成员好感度的增减（0~100体系下建议范围 -10~+8，普通日常填 0，友善互动 +1~+3，真诚暖心/帮大忙 +4~+6，失礼冒犯 -2~-6，严重辱骂 -7~-10）',
          },
          affinityReason: {
            type: 'string',
            description: '好感度变化的简短原因（仅在 affinityDelta != 0 时填写，<=40字）',
          },
          relationshipNote: {
            type: 'string',
            description: '可选：一句话概括当前与该成员的关系定位/印象（仅在关系明显演进时更新）',
          },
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

interface IdentityResolver {
  resolveUserId: (raw: unknown) => string | undefined
  inferParticipantIdsFromText: (text: string) => string[]
  identityById: Map<string, UserIdentity>
  getDisplayName: (userId: string) => string
}

function formatMemorySubjectByQq(identity: UserIdentity): string {
  const qqId = identity.userId || 'unknown'
  const nickParts: string[] = []
  if (identity.userNick) nickParts.push(`用户昵称:${identity.userNick}`)
  if (identity.groupNick && identity.groupNick !== identity.userNick) {
    nickParts.push(`群昵称:${identity.groupNick}`)
  }
  return nickParts.length > 0 ? `QQ:${qqId}（${nickParts.join('/')}）` : `QQ:${qqId}`
}

function buildExtractionPrompt(params: {
  messages: WorkingMessage[]
  existingMemories: MemoryNode[]
  profiles: Record<string, MemberProfile>
  scopeId?: string
}): string {
  const chatLines = params.messages.map((message) => {
    const time = new Date(message.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
    if (message.isBot) return `${time} [Bot]: ${message.content}`
    const senderIdentity = extractWorkingMessageIdentity(message)
    return `${time} ${formatTripleIdentityTag(senderIdentity)}: ${message.content}`
  })

  const existingSummary = params.existingMemories.slice(0, PROMPT_MAX_EXISTING_MEMORIES).map((memory) => {
    const qqTag = memory.participants.length > 0 ? `[QQ:${memory.participants.join(',')}] ` : ''
    return `- (${memory.id}) [${memory.type}] ${qqTag}${memory.summary}`
  })

  const existingProfileLines = Object.values(params.profiles)
    .slice(0, PROMPT_MAX_EXISTING_PROFILES)
    .map((profile) => {
      const relationship = buildMemberRelationshipView(profile)
      const nickParts: string[] = []
      if (profile.userNick) nickParts.push(`用户昵称:${profile.userNick}`)
      if (profile.groupNick) nickParts.push(`群昵称:${profile.groupNick}`)
      if (!profile.userNick && !profile.groupNick && profile.displayName && profile.displayName !== profile.userId) {
        nickParts.push(`昵称:${profile.displayName}`)
      }
      if (profile.aliases.length > 0) nickParts.push(`曾用名:${profile.aliases.join('、')}`)
      const relationSummary = `关系:${relationship.relationshipStage}(好感${relationship.effectiveAffinity}/100|熟悉${Math.round(relationship.effectiveFamiliarity)}/100)`
      const info = [
        relationSummary,
        profile.relationshipNote ? `备注:${profile.relationshipNote}` : '',
        profile.traits.length > 0 ? `性格:${profile.traits.join('、')}` : '',
        profile.interests.length > 0 ? `兴趣:${profile.interests.join('、')}` : '',
        profile.notableFacts.length > 0
          ? `事实:${profile.notableFacts.slice(-PROMPT_MAX_PROFILE_FACTS).join('；')}`
          : '',
      ]
        .filter(Boolean)
        .join(' | ')
      return `- [QQ:${profile.userId}]${nickParts.length > 0 ? ` (${nickParts.join(' / ')})` : ''}${info ? ` ${info}` : ''}`
    })

  const isDirectScope = Boolean(params.scopeId?.startsWith('direct:'))

  return [
    '你是一个拟真群聊记忆与人际好感整理器。请从下面这段 QQ 聊天记录中，像人类一样提炼“真正值得记住”的信息与成员关系变化。',
    '规则：',
    '1. 忽略无意义水群（如“哈哈哈”“？？”“在吗”），只提取有长期或中期价值的事件、群友偏好、事实、群梗、约定、关系变化。',
    '2. **核心身份标识规则（防止改名丢失记忆）**：',
    '   - 记忆的 `participantIds` 和角色画像 `profileUpdates[].userId` **必须严格填写原始 QQ号（`QQ:` 后的纯 ID）作为唯一标识**，绝对禁止填写用户昵称或群昵称！',
    '   - 在 `summary`、`gist` 和画像 `addFacts` 正文中，请以 `QQ:xxx`（如 `QQ:10001`）标识人物，可以顺带在正文中记录其对应的用户昵称和群昵称（如 `QQ:10001（用户昵称:星辰/群昵称:摸鱼大王）喜欢喝冷萃`），但不要脱离 QQ号 单独以昵称作为标识。',
    '3. 每条记忆给出 summary（清晰记忆）和 gist（如果过几天快忘了时的模糊印象，简短口语化）。',
    '4. importance 为 1~10（日常小事 2~4，个人偏好/约定 5~7，重大事件/爆笑群梗 8~10）。',
    '5. emotionalValence (-1~1) 表示情绪正负，emotionalArousal (0~1) 表示情绪强烈程度。',
    '6. **好感度评估（`profileUpdates[].affinityDelta`，0~100 体系，50 为中性零点）**：',
    '   - 好感需要日积月累，无明显情感互动的普通群聊请填 `0`；绝不要仅因对方发言多就给高分。',
    '   - 仅当某成员对 Bot 表现出明显友善/默契/帮忙（+1~+3，极暖心深聊 +4~+6），或表现出明显失礼/阴阳怪气/敌意（-2~-5，严重辱骂或背刺 -6~-10）时，才填写非零 `affinityDelta` 与简短 `affinityReason`。',
    '   - 如有关系阶段明显进展，可附带简短 `relationshipNote`（<=30字）。',
    '7. 如果某条新事实推翻或更新了已有记忆，在 supersedesMemoryId 中填写被覆盖的已有记忆 ID。',
    '8. **工作区严格隔离与全局记忆红线（`promoteToGlobal`）**：',
    '   - 不同群聊和私聊的工作区记忆严格隔离，**99% 的普通记忆都必须保持 `promoteToGlobal: false`**，只保存在当前工作区！',
    isDirectScope
      ? '   - **当前是一对一私聊工作区**：私聊内容绝对禁止跨群泄露，所有记忆的 `promoteToGlobal` **必须填 `false`**！'
      : '   - **隐私防泄露绝对红线**：凡涉及手机号、身份证、邮箱、微信号/银行卡、详细住址/宿舍号、真实姓名、密码/Token/API Key/内网地址、病历健康/心理状态、薪资负债、暗恋/情感八卦/背后吐槽、或对方提及“别告诉别人/保密/私下说”的内容，`promoteToGlobal` **绝对禁止为 `true`**！',
    '   - **单群语境禁止跨群**：凡是单群梗（`inside_joke`）、单群日常闲聊（`episode`）、短期计划/约定（`commitment`）、群规/群主/管理员/群专属暗号等，`promoteToGlobal` **绝对禁止为 `true`**！',
    '   - 仅当重要性 **≥ 9**、不含任何个人隐私、非单群专属，且属于**跨所有群都长期成立的核心身份关系或重大公开人生节点**（如核心老友关系定位、出国留学等长期公开里程碑）时，才可慎重设为 `true`（每次提炼至多 1 条）。',
    '9. 仅输出符合 JSON Schema 的纯 JSON 对象，不要附加解释文字。',
    '',
    existingProfileLines.length > 0
      ? '【现有角色画像参考（以 QQ号 为唯一标识）】\n' + existingProfileLines.join('\n')
      : '【现有角色画像参考】暂无',
    '',
    existingSummary.length > 0 ? '【现有记忆参考】\n' + existingSummary.join('\n') : '【现有记忆参考】暂无',
    '',
    '【最近群聊记录】',
    ...chatLines,
  ].join('\n')
}

function buildIdentityResolver(
  messages: WorkingMessage[],
  profiles: Record<string, MemberProfile> = {},
): IdentityResolver {
  const knownIds = new Set<string>()
  const identityById = new Map<string, UserIdentity>()
  const nameCandidates = new Map<string, Set<string>>()

  const registerName = (name: string | undefined, userId: string) => {
    const trimmed = cleanIdentityString(name)
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    let candidates = nameCandidates.get(key)
    if (!candidates) {
      candidates = new Set<string>()
      nameCandidates.set(key, candidates)
    }
    candidates.add(userId)
  }

  for (const profile of Object.values(profiles)) {
    const userId = cleanIdentityString(profile.userId)
    if (!userId) continue
    knownIds.add(userId)
    identityById.set(userId, {
      userId,
      userNick: cleanIdentityString(profile.userNick),
      groupNick: cleanIdentityString(profile.groupNick),
    })
    registerName(profile.displayName, userId)
    registerName(profile.userNick, userId)
    registerName(profile.groupNick, userId)
    for (const alias of profile.aliases) {
      registerName(alias, userId)
    }
  }

  for (const message of messages) {
    if (message.isBot) continue
    const senderIdentity = extractWorkingMessageIdentity(message)
    if (!senderIdentity.userId) continue
    knownIds.add(senderIdentity.userId)
    const previous = identityById.get(senderIdentity.userId)
    identityById.set(senderIdentity.userId, {
      userId: senderIdentity.userId,
      userNick: senderIdentity.userNick || previous?.userNick || '',
      groupNick: senderIdentity.groupNick || previous?.groupNick || '',
    })
    registerName(message.userName, senderIdentity.userId)
    registerName(senderIdentity.userNick, senderIdentity.userId)
    registerName(senderIdentity.groupNick, senderIdentity.userId)
  }

  const resolveUserId = (raw: unknown): string | undefined => {
    const rawStr = cleanIdentityString(raw)
    if (!rawStr) return undefined
    const stripped = stripUserIdPrefix(rawStr)
    if (!stripped) return undefined

    if (knownIds.has(stripped)) return stripped

    const strippedLower = stripped.toLowerCase()
    for (const id of knownIds) {
      if (id.toLowerCase() === strippedLower) return id
    }

    const matched = nameCandidates.get(strippedLower) ?? nameCandidates.get(rawStr.toLowerCase())
    if (matched && matched.size === 1) {
      return [...matched][0]
    }

    if (NUMERIC_QQ_REGEX.test(stripped)) return stripped
    return undefined
  }

  const inferParticipantIdsFromText = (text: string): string[] => {
    const found = new Set<string>()
    for (const match of text.matchAll(TEXT_UID_REGEX)) {
      const resolved = resolveUserId(match[1])
      if (resolved) found.add(resolved)
    }
    return [...found]
  }

  const getDisplayName = (userId: string): string => {
    const identity = identityById.get(userId)
    if (identity) return getPreferredDisplayName(identity, userId)
    return profiles[userId]?.displayName || userId
  }

  return { resolveUserId, inferParticipantIdsFromText, identityById, getDisplayName }
}

function sanitizeMemoryDrafts(
  rawMemories: unknown,
  resolver: IdentityResolver,
): ExtractedMemoryDraft[] {
  if (!Array.isArray(rawMemories)) return []
  const memories: ExtractedMemoryDraft[] = []

  for (const entry of rawMemories) {
    if (!entry || typeof entry !== 'object') continue
    const rawMemory = entry as Record<string, unknown>
    const summary = typeof rawMemory.summary === 'string' ? rawMemory.summary.trim() : ''
    if (summary.length < MIN_MEMORY_SUMMARY_LENGTH) continue

    const type = VALID_MEMORY_TYPES.has(rawMemory.type as MemoryType)
      ? (rawMemory.type as MemoryType)
      : 'episode'

    const rawParticipantIds = Array.isArray(rawMemory.participantIds) ? rawMemory.participantIds : []
    const resolvedIds = new Set<string>()
    for (const candidate of rawParticipantIds) {
      const userId = resolver.resolveUserId(candidate)
      if (userId) resolvedIds.add(userId)
    }
    if (resolvedIds.size === 0) {
      for (const inferredId of resolver.inferParticipantIdsFromText(summary)) {
        resolvedIds.add(inferredId)
      }
    }

    const participantIds = [...resolvedIds]
    const participantNames = participantIds.map((id) => resolver.getDisplayName(id))
    const entities = Array.isArray(rawMemory.entities)
      ? rawMemory.entities.map((item) => String(item).trim()).filter(Boolean).slice(0, MAX_ENTITIES_PER_MEMORY)
      : []
    const gist =
      typeof rawMemory.gist === 'string' && rawMemory.gist.trim()
        ? rawMemory.gist.trim()
        : createHazyGist(summary, entities, participantIds.map((id) => `QQ:${id}`))

    memories.push({
      type,
      summary,
      gist,
      participantIds,
      participantNames,
      entities,
      importance: clamp(parseFiniteNumberOr(rawMemory.importance, DEFAULT_IMPORTANCE), 1, 10),
      emotionalValence: clamp(
        parseFiniteNumberOr(rawMemory.emotionalValence, DEFAULT_EMOTIONAL_VALENCE),
        -1,
        1,
      ),
      emotionalArousal: clamp(
        parseFiniteNumberOr(rawMemory.emotionalArousal, DEFAULT_EMOTIONAL_AROUSAL),
        0,
        1,
      ),
      ...(typeof rawMemory.supersedesMemoryId === 'string' && rawMemory.supersedesMemoryId.trim()
        ? { supersedesMemoryId: rawMemory.supersedesMemoryId.trim() }
        : {}),
      ...(typeof rawMemory.promoteToGlobal === 'boolean'
        ? { promoteToGlobal: rawMemory.promoteToGlobal }
        : {}),
    })
  }

  return memories
}

function sanitizeProfileUpdates(
  rawProfiles: unknown,
  resolver: IdentityResolver,
): ExtractedProfileUpdate[] {
  if (!Array.isArray(rawProfiles)) return []
  const mergedProfiles = new Map<string, ExtractedProfileUpdate>()

  for (const entry of rawProfiles) {
    if (!entry || typeof entry !== 'object') continue
    const rawProfile = entry as Record<string, unknown>
    const userId = resolver.resolveUserId(rawProfile.userId)
    if (!userId) continue

    const observed = resolver.identityById.get(userId)
    const addTraits = Array.isArray(rawProfile.addTraits)
      ? rawProfile.addTraits.map((item) => String(item).trim()).filter(Boolean)
      : []
    const addInterests = Array.isArray(rawProfile.addInterests)
      ? rawProfile.addInterests.map((item) => String(item).trim()).filter(Boolean)
      : []
    const addFacts = Array.isArray(rawProfile.addFacts)
      ? rawProfile.addFacts.map((item) => String(item).trim()).filter(Boolean)
      : []
    const warmthDelta = clamp(
      parseFiniteNumberOr(rawProfile.warmthDelta, 0),
      -MAX_WARMTH_DELTA,
      MAX_WARMTH_DELTA,
    )
    const rawAffinityDelta = parseFiniteNumberOr(rawProfile.affinityDelta, Number.NaN)
    const affinityDelta = Number.isFinite(rawAffinityDelta)
      ? roundTo(
          clamp(
            rawAffinityDelta,
            AFFINITY_DELTA_BOUNDS.consolidationNegative,
            AFFINITY_DELTA_BOUNDS.consolidationPositive,
          ),
          1,
        )
      : undefined
    const affinityReason =
      typeof rawProfile.affinityReason === 'string' && rawProfile.affinityReason.trim()
        ? rawProfile.affinityReason.trim().slice(0, MAX_AFFINITY_REASON_CHARS)
        : undefined
    const relationshipNote =
      typeof rawProfile.relationshipNote === 'string' && rawProfile.relationshipNote.trim()
        ? rawProfile.relationshipNote.trim().slice(0, MAX_RELATIONSHIP_NOTE_CHARS)
        : undefined

    const existing = mergedProfiles.get(userId)
    if (existing) {
      existing.addTraits!.push(...addTraits)
      existing.addInterests!.push(...addInterests)
      existing.addFacts!.push(...addFacts)
      existing.warmthDelta = clamp(existing.warmthDelta! + warmthDelta, -MAX_WARMTH_DELTA, MAX_WARMTH_DELTA)
      if (affinityDelta !== undefined) {
        existing.affinityDelta = roundTo(
          clamp(
            (existing.affinityDelta ?? 0) + affinityDelta,
            AFFINITY_DELTA_BOUNDS.consolidationNegative,
            AFFINITY_DELTA_BOUNDS.consolidationPositive,
          ),
          1,
        )
      }
      if (affinityReason) existing.affinityReason = affinityReason
      if (relationshipNote) existing.relationshipNote = relationshipNote
      continue
    }

    mergedProfiles.set(userId, {
      userId,
      displayName: observed
        ? getPreferredDisplayName(observed, userId)
        : typeof rawProfile.displayName === 'string' && rawProfile.displayName.trim()
          ? rawProfile.displayName.trim()
          : userId,
      ...(observed?.userNick ? { userNick: observed.userNick } : {}),
      ...(observed?.groupNick ? { groupNick: observed.groupNick } : {}),
      addTraits,
      addInterests,
      addFacts,
      ...(affinityDelta !== undefined ? { affinityDelta } : {}),
      ...(affinityReason ? { affinityReason } : {}),
      ...(relationshipNote ? { relationshipNote } : {}),
      warmthDelta,
    })
  }

  return [...mergedProfiles.values()]
}

function sanitizeExtractionOutput(
  rawPayload: Record<string, unknown>,
  messages: WorkingMessage[],
  profiles: Record<string, MemberProfile> = {},
): ConsolidationExtractionResult {
  const resolver = buildIdentityResolver(messages, profiles)
  const groupCultureAdditions = Array.isArray(rawPayload.groupCultureAdditions)
    ? rawPayload.groupCultureAdditions
        .map((item) => String(item).trim())
        .filter((item) => item.length >= MIN_CULTURE_NOTE_LENGTH)
    : []

  return {
    memories: sanitizeMemoryDrafts(rawPayload.memories, resolver),
    profileUpdates: sanitizeProfileUpdates(rawPayload.profileUpdates, resolver),
    groupCultureAdditions,
  }
}

interface HeuristicMessageContext {
  text: string
  identity: UserIdentity
  subject: string
  displayName: string
  getProfile: (identity: UserIdentity) => ExtractedProfileUpdate
}

function tryExtractPreference(ctx: HeuristicMessageContext): ExtractedMemoryDraft | undefined {
  const match = ctx.text.match(PREFERENCE_REGEX)
  if (!match) return undefined
  const isNegative = NEGATIVE_PREFERENCE_REGEX.test(match[0])
  const target = match[1].trim()
  const profile = ctx.getProfile(ctx.identity)
  if (!isNegative && target.length <= MAX_HEURISTIC_INTEREST_LENGTH) {
    profile.addInterests!.push(target)
  }
  return {
    type: 'preference',
    summary: `${ctx.subject}${isNegative ? '不太喜欢' : '喜欢'}${target}`,
    gist: `好像记得${ctx.subject}对「${target}」有明确偏好`,
    participantIds: [ctx.identity.userId],
    participantNames: [ctx.displayName],
    entities: [target],
    importance: HEURISTIC_PREF_IMPORTANCE,
    emotionalValence: isNegative ? HEURISTIC_PREF_NEG_VALENCE : HEURISTIC_PREF_POS_VALENCE,
    emotionalArousal: HEURISTIC_PREF_AROUSAL,
  }
}

function tryExtractPlan(ctx: HeuristicMessageContext): ExtractedMemoryDraft | undefined {
  const match = ctx.text.match(PLAN_REGEX)
  if (!match) return undefined
  const plan = match[0].trim()
  return {
    type: 'commitment',
    summary: `${ctx.subject}提到计划：${plan}`,
    gist: `隐约记得${ctx.subject}说过近期打算${plan.slice(0, HEURISTIC_PLAN_GIST_LEN)}`,
    participantIds: [ctx.identity.userId],
    participantNames: [ctx.displayName],
    entities: [plan.slice(0, HEURISTIC_PLAN_ENTITY_LEN)],
    importance: HEURISTIC_PLAN_IMPORTANCE,
    emotionalValence: HEURISTIC_PLAN_VALENCE,
    emotionalArousal: HEURISTIC_PLAN_AROUSAL,
  }
}

function tryExtractFact(ctx: HeuristicMessageContext): ExtractedMemoryDraft | undefined {
  const match = ctx.text.match(FACT_REGEX)
  if (!match) return undefined
  const detail = match[0].trim()
  const profile = ctx.getProfile(ctx.identity)
  profile.addFacts!.push(detail)
  return {
    type: 'fact',
    summary: `${ctx.subject}提到：${detail}`,
    gist: `好像记得${ctx.subject}提过「${detail.slice(0, HEURISTIC_FACT_GIST_LEN)}」`,
    participantIds: [ctx.identity.userId],
    participantNames: [ctx.displayName],
    entities: [match[1].trim().slice(0, HEURISTIC_FACT_ENTITY_LEN)],
    importance: HEURISTIC_FACT_IMPORTANCE,
    emotionalValence: HEURISTIC_FACT_VALENCE,
    emotionalArousal: HEURISTIC_FACT_AROUSAL,
  }
}

function tryExtractRememberRequest(ctx: HeuristicMessageContext): ExtractedMemoryDraft | undefined {
  const match = ctx.text.match(REMEMBER_REGEX)
  if (!match) return undefined
  const item = match[1].trim()
  return {
    type: 'fact',
    summary: `${ctx.subject}特意叮嘱记住：${item}`,
    gist: `记得${ctx.subject}叮嘱过关于「${item.slice(0, HEURISTIC_REMEMBER_GIST_LEN)}」的事`,
    participantIds: [ctx.identity.userId],
    participantNames: [ctx.displayName],
    entities: [item.slice(0, HEURISTIC_REMEMBER_ENTITY_LEN)],
    importance: HEURISTIC_REMEMBER_IMPORTANCE,
    emotionalValence: HEURISTIC_REMEMBER_VALENCE,
    emotionalArousal: HEURISTIC_REMEMBER_AROUSAL,
  }
}

function tryExtractFallbackEpisode(userMessages: WorkingMessage[]): ExtractedMemoryDraft | undefined {
  if (userMessages.length < HEURISTIC_FALLBACK_MIN_MESSAGES) return undefined
  const participantMap = new Map<string, UserIdentity>()
  for (const message of userMessages) {
    const senderIdentity = extractWorkingMessageIdentity(message)
    if (senderIdentity.userId) participantMap.set(senderIdentity.userId, senderIdentity)
  }
  const participants = [...participantMap.values()]
  const highlight = userMessages.slice().sort((a, b) => b.content.length - a.content.length)[0]
  if (!highlight || highlight.content.length < HEURISTIC_FALLBACK_MIN_HIGHLIGHT_LEN || participants.length === 0) {
    return undefined
  }
  const subjects = participants.slice(0, HEURISTIC_FALLBACK_MAX_SUBJECTS).map(formatMemorySubjectByQq)
  const names = participants
    .slice(0, HEURISTIC_FALLBACK_MAX_SUBJECTS)
    .map((participant) => getPreferredDisplayName(participant, participant.userId))
  return {
    type: 'episode',
    summary: `${subjects.join('、')}在群里聊到：${highlight.content.slice(0, HEURISTIC_FALLBACK_SUMMARY_LEN)}`,
    gist: `隐约记得${subjects[0]}等人在群里讨论过「${highlight.content.slice(0, HEURISTIC_FALLBACK_GIST_LEN)}」`,
    participantIds: participants.map((participant) => participant.userId),
    participantNames: names,
    entities: [highlight.content.slice(0, HEURISTIC_FALLBACK_ENTITY_LEN)],
    importance: HEURISTIC_FALLBACK_IMPORTANCE,
    emotionalValence: HEURISTIC_FALLBACK_VALENCE,
    emotionalArousal: HEURISTIC_FALLBACK_AROUSAL,
  }
}

const HEURISTIC_EXTRACTORS = [
  tryExtractPreference,
  tryExtractPlan,
  tryExtractFact,
  tryExtractRememberRequest,
] as const

/**
 * Deterministic heuristic extractor for zero-LLM / offline operation or fallback.
 * Recognizes preferences, self-introductions, commitments, and explicit remember requests.
 */
function extractMemoriesHeuristically(messages: WorkingMessage[]): ConsolidationExtractionResult {
  const memories: ExtractedMemoryDraft[] = []
  const profileMap = new Map<string, ExtractedProfileUpdate>()
  const userMessages = messages.filter(
    (message) => !message.isBot && message.content.trim().length >= MIN_HEURISTIC_MESSAGE_LENGTH,
  )

  const getProfile = (identity: UserIdentity): ExtractedProfileUpdate => {
    let profile = profileMap.get(identity.userId)
    if (!profile) {
      profile = {
        userId: identity.userId,
        displayName: getPreferredDisplayName(identity, identity.userId),
        ...(identity.userNick ? { userNick: identity.userNick } : {}),
        ...(identity.groupNick ? { groupNick: identity.groupNick } : {}),
        addTraits: [],
        addInterests: [],
        addFacts: [],
        warmthDelta: 0,
      }
      profileMap.set(identity.userId, profile)
    } else {
      if (identity.userNick) profile.userNick = identity.userNick
      if (identity.groupNick) profile.groupNick = identity.groupNick
      profile.displayName = getPreferredDisplayName(identity, profile.displayName || identity.userId)
    }
    return profile
  }

  for (const message of userMessages) {
    const identity = extractWorkingMessageIdentity(message)
    if (!identity.userId) continue
    const trimmedText = message.content.trim()
    const ctx: HeuristicMessageContext = {
      text: trimmedText,
      identity,
      subject: formatMemorySubjectByQq(identity),
      displayName: getPreferredDisplayName(identity, identity.userId),
      getProfile,
    }
    if (HEURISTIC_HOSTILE_SIGNAL_REGEX.test(trimmedText)) {
      const profile = getProfile(identity)
      profile.affinityDelta = clamp((profile.affinityDelta ?? 0) - 2.5, -6, 4)
      profile.affinityReason = '群聊中言语不客气'
    } else if (HEURISTIC_WARM_SIGNAL_REGEX.test(trimmedText)) {
      const profile = getProfile(identity)
      profile.affinityDelta = clamp((profile.affinityDelta ?? 0) + 1.2, -6, 4)
      profile.affinityReason = '群聊中友善暖心互动'
    }
    for (const extractor of HEURISTIC_EXTRACTORS) {
      const draft = extractor(ctx)
      if (draft) {
        memories.push(draft)
        break
      }
    }
  }

  if (memories.length === 0) {
    const fallbackEpisode = tryExtractFallbackEpisode(userMessages)
    if (fallbackEpisode) memories.push(fallbackEpisode)
  }

  return {
    memories,
    profileUpdates: [...profileMap.values()],
    groupCultureAdditions: [],
  }
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    const fenced = trimmed.match(JSON_FENCE_REGEX)
    const candidate = fenced ? fenced[1].trim() : extractFirstJsonObject(trimmed)
    if (!candidate) return undefined
    try {
      return JSON.parse(candidate)
    } catch {
      return undefined
    }
  }
}

/**
 * Extracts structured long-term memories, profile updates, and group culture notes
 * from recent working messages using `agy-cli` structured output with heuristic fallback.
 */
export async function extractMemoriesFromConversation(params: {
  mode: 'llm' | 'heuristic'
  executor?: AgyExecutor
  model?: string
  scopeId?: string
  messages: WorkingMessage[]
  existingMemories: MemoryNode[]
  profiles: Record<string, MemberProfile>
}): Promise<ConsolidationExtractionResult> {
  if (params.mode === 'heuristic' || !params.executor) {
    return extractMemoriesHeuristically(params.messages)
  }

  try {
    assertNonClaudeModel(params.model, '记忆提炼专用模型')
    const prompt = buildExtractionPrompt({
      messages: params.messages,
      existingMemories: params.existingMemories,
      profiles: params.profiles,
      scopeId: params.scopeId,
    })
    const result = await params.executor.run({
      prompt,
      model: params.model,
      jsonSchema: EXTRACTION_JSON_SCHEMA,
      timeoutMs: EXTRACTION_TIMEOUT_MS,
    })
    assertNonClaudeModel(result.model, '记忆提炼实际返回模型')

    const parsed = result.structuredOutput ?? tryParseJson(result.text)
    if (parsed && typeof parsed === 'object') {
      return sanitizeExtractionOutput(
        parsed as Record<string, unknown>,
        params.messages,
        params.profiles,
      )
    }
  } catch {
    // Graceful fallback to heuristic extraction when agy-cli is unavailable or times out
  }

  return extractMemoriesHeuristically(params.messages)
}
