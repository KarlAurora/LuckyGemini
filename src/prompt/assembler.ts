import {
  buildAffectStyleGuidance,
  type EffectiveAffectView,
} from '../bot/affect.js'
import {
  extractWorkingMessageIdentity,
  formatSpeakerWithIdentity,
} from '../bot/identity.js'
import type { LoreMatchResult, LoreScanOutput } from '../lorebook/types.js'
import type { StagedMediaFile } from '../media/staging.js'
import {
  buildMemberRelationshipView,
  formatRecentAffinityEvents,
  type MemberRelationshipView,
} from '../memory/affinity.js'
import type {
  MemberProfile,
  MemoryRecallResult,
  RecalledMemoryItem,
  UserIdentity,
  WorkingMessage,
} from '../memory/types.js'
import {
  compileExampleDialogues,
  compilePersonaBlock,
  compileStyleBlock,
  expandMacros,
  type MacroContext,
} from '../persona/compiler.js'
import type { LanguageStyleConfig, PersonaConfig } from '../persona/types.js'
import { neutralizeActionTags } from '../utils/fs.js'
import { MS_PER_MINUTE } from '../utils/math.js'

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const DAYS_PER_MONTH = 30
const RECENT_MINUTES_THRESHOLD = 2
const MAX_RECENT_PROFILE_FACTS = 3
const MAX_RECENT_GLOBAL_PROFILE_FACTS = 2
const MAX_MEDIA_SOURCE_CHARS = 60
const MAX_MEDIA_DETAIL_CHARS = 140
const SECTION_DIVIDER = '\n\n---\n\n'
const DEFAULT_MACRO_USER_NAME = '群友'
const DEFAULT_DIRECT_GROUP_NAME = '私聊'
const DEFAULT_GROUP_NAME = 'QQ群聊'
const DEFAULT_OUTLET_NAME = 'default'

const INLINE_CONTROL_TAG_REGEX = /\[\[[^\]]*\]\]/g
const PROMPT_INLINE_NEWLINES_REGEX = /[\r\n]+/g
const LEADING_MARKDOWN_SYNTAX_REGEX = /^[#>*`~-]+\s*/

/** Feature flags controlling which native tools and interactive action hints are exposed to the LLM. */
export interface PromptCapabilities {
  /** Allow calling native `search_web` / `read_url_content` for real-time lookup */
  allowWebSearch?: boolean
  allowReactions?: boolean
  reactionCatalogHint?: string
  allowStickers?: boolean
  stickerCatalog?: string
  allowPoke?: boolean
  /** Allow autonomous targeted [[reply:mX]], [[at:...]], [[next]], [[silent]], [[leave]] controls */
  allowAutonomousControls?: boolean
  /** Allow model to emit invisible `[[affect:mood=±N,interest=±N,vibe=...]]` self-feedback */
  allowAffectFeedback?: boolean
  /** Allow model to emit invisible `[[affinity:target=±N,reason=...]]` per-member relationship feedback */
  allowAffinityFeedback?: boolean
  /** Allow model to explicitly promote an essential fact to global memory via `[[remember_global:...]]` */
  allowGlobalMemoryPromotion?: boolean
  /** Whether current bot platform supports native QQ `<face>` tags (`bot.features.includes('message.face')`) */
  supportsNativeFace?: boolean
}

/** Compact-indexed reference to a working message in presence scan prompts. */
export interface PromptMessageRef {
  /** Compact ref shown to the LLM (e.g. `m1`, `m2`) */
  ref: string
  message: WorkingMessage
  /** True when the message arrived after the previous scan watermark */
  isNew?: boolean
}

/** Group presence state supplied when assembling a lurking or active scan prompt. */
export interface PromptPresenceContext {
  mode: 'lurking_scan' | 'active_scan'
  /** For `lurking_scan`: inspecting recent messages vs deciding whether to revive a cold group */
  lurkKind?: 'recent_messages' | 'cold_group'
  /** Minutes elapsed since the last message in this group */
  silenceMinutes: number
  /** Hours elapsed since the bot was last active in this group */
  hoursSinceActive?: number
  /** Optional explicit trigger hint (e.g. someone @-mentioned or replied to the bot) */
  explicitTriggerNote?: string
  /** Compact-indexed messages (short recent slice for lurking; full working history for active) */
  indexedMessages: PromptMessageRef[]
  /** Recent group participants for accurate `[[at:...]]` and `[[poke:...]]` targeting */
  participants?: Array<{ userId: string; userName: string; userNick?: string; groupNick?: string }>
}

/** Fallback speech-to-text transcript attached when an incoming voice message cannot be staged as playable audio. */
export interface PromptVoiceTranscript {
  source?: string
  label?: string
  text: string
}

/** Full input context required to assemble a layered chat prompt. */
export interface PromptAssemblyInput {
  persona: PersonaConfig
  style: LanguageStyleConfig
  lore?: LoreScanOutput
  memory?: MemoryRecallResult
  workingMessages: WorkingMessage[]
  triggerMessage?: {
    userId: string
    userName: string
    userNick?: string
    groupNick?: string
    content: string
    timestamp?: number
    replyToUser?: string
    replyToIdentity?: UserIdentity
    quoteText?: string
  }
  /** Human-like lurking/active group scan context (when omitted, uses direct single-message trigger mode) */
  presence?: PromptPresenceContext
  /** Dynamic per-group + global mood, speaking interest, atmosphere, and memory reminiscences */
  affect?: EffectiveAffectView
  /** Locally staged images / stickers / audio / video for native agy-cli `view_file` inspection */
  stagedMedia?: StagedMediaFile[]
  /** Fallback voice-to-text transcripts when audio files cannot be decoded directly */
  voiceTranscripts?: PromptVoiceTranscript[]
  /** Unpacked merged forward chat transcript, if any recent/trigger message included one */
  forwardTranscript?: string
  /** Enabled native tools & QQ interactive action hints */
  capabilities?: PromptCapabilities
  groupName?: string
  isDirect?: boolean
  nowMs?: number
}

/** Output of `assembleChatPrompt`, containing the rendered prompt string and layer counters. */
export interface AssembledPrompt {
  prompt: string
  meta: {
    loreCount: number
    vividMemoryCount: number
    hazyMemoryCount: number
    reactivatedMemoryCount: number
    profileCount: number
    workingMessageCount: number
  }
}

function formatCurrentTimeWithWeekday(nowMs: number): string {
  const date = new Date(nowMs)
  const base = date.toLocaleString('zh-CN', { hour12: false })
  return `${base} (${WEEKDAY_ZH[date.getDay()]})`
}

function formatDurationZh(minutes: number): string {
  const rounded = Math.max(0, Math.round(minutes))
  if (rounded < 1) return '不到 1 分钟'
  if (rounded < MINUTES_PER_HOUR) return `${rounded} 分钟`
  const hours = Math.floor(rounded / MINUTES_PER_HOUR)
  const remainingMinutes = rounded % MINUTES_PER_HOUR
  return remainingMinutes > 0 ? `${hours} 小时 ${remainingMinutes} 分钟` : `${hours} 小时`
}

function formatRelativeAge(deltaMs: number): string {
  const minutes = Math.max(0, Math.floor(deltaMs / MS_PER_MINUTE))
  if (minutes < MINUTES_PER_HOUR) {
    return minutes <= RECENT_MINUTES_THRESHOLD ? '刚才' : `${minutes}分钟前`
  }
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  if (hours < HOURS_PER_DAY) return `${hours}小时前`
  const days = Math.floor(hours / HOURS_PER_DAY)
  if (days < DAYS_PER_MONTH) return `${days}天前`
  return `${Math.floor(days / DAYS_PER_MONTH)}个月前`
}

function formatMessageTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function formatLoreEntries(
  entries: Array<{ entry: { comment: string; content: string } }>,
  macros: MacroContext,
): string {
  if (entries.length === 0) return ''
  return entries
    .map((activated) => `### ${activated.entry.comment}\n${expandMacros(activated.entry.content, macros)}`)
    .join('\n\n')
}

function buildOutletIndex(
  outletEntries: LoreMatchResult[] | undefined,
  baseMacros: MacroContext,
): {
  outlets: Record<string, string>
  entriesByOutletKey: Map<string, LoreMatchResult[]>
} {
  const outlets: Record<string, string> = {}
  const entriesByOutletKey = new Map<string, LoreMatchResult[]>()
  if (!outletEntries || outletEntries.length === 0) {
    return { outlets, entriesByOutletKey }
  }

  for (const activated of outletEntries) {
    const rawName = activated.entry.outletName?.trim() || activated.entry.comment.trim() || DEFAULT_OUTLET_NAME
    const normalizedKey = rawName.toLowerCase()
    const bucket = entriesByOutletKey.get(normalizedKey) ?? []
    bucket.push(activated)
    entriesByOutletKey.set(normalizedKey, bucket)
  }

  for (const [normalizedKey, groupedEntries] of entriesByOutletKey.entries()) {
    outlets[normalizedKey] = groupedEntries
      .map((activated) => expandMacros(activated.entry.content.trim(), baseMacros))
      .filter(Boolean)
      .join('\n\n')
  }

  return { outlets, entriesByOutletKey }
}

function formatProfileIdentityHeader(
  profile: MemberProfile,
  relationship: MemberRelationshipView,
  extraLabel?: string,
): string {
  const nickMeta: string[] = []
  if (profile.userNick) nickMeta.push(`用户昵称:${profile.userNick}`)
  if (profile.groupNick) nickMeta.push(`群昵称:${profile.groupNick}`)
  if (!profile.userNick && !profile.groupNick && profile.displayName && profile.displayName !== profile.userId) {
    nickMeta.push(`昵称:${profile.displayName}`)
  }
  if (profile.aliases.length > 0) nickMeta.push(`曾用名:${profile.aliases.join('、')}`)
  const relationPrefix = extraLabel ? `${extraLabel}·` : ''
  const relationshipMeta = [
    `${relationPrefix}关系「${relationship.relationshipStage}」`,
    `好感:${relationship.effectiveAffinity}/100(${relationship.tier.shortLabel})`,
    `熟悉:${Math.round(relationship.effectiveFamiliarity)}/100(${relationship.familiarityLabel})`,
  ]
  const metaText = [...nickMeta, ...relationshipMeta].join(' | ')
  return `[QQ:${profile.userId}] (${metaText})`
}

function formatMemoryParticipantTag(participants: string[]): string {
  if (participants.length === 0) return ''
  return `[QQ:${participants.join(',')}] `
}

function formatProfileLines(
  profiles: MemberProfile[],
  nowMs: number,
  options: {
    extraLabel?: string
    traitLabel: string
    factLabel: string
    maxFacts: number
  },
): string[] {
  return profiles.map((profile) => {
    const relationship = buildMemberRelationshipView(profile, nowMs)
    const parts: string[] = [formatProfileIdentityHeader(profile, relationship, options.extraLabel)]
    parts.push(`相处态度:${relationship.attitudeGuidance}`)
    if (profile.relationshipNote) parts.push(`关系备注:${profile.relationshipNote}`)
    if (profile.traits.length > 0) parts.push(`${options.traitLabel}:${profile.traits.join('、')}`)
    if (profile.interests.length > 0) parts.push(`兴趣:${profile.interests.join('、')}`)
    if (profile.notableFacts.length > 0) {
      parts.push(`${options.factLabel}:${profile.notableFacts.slice(-options.maxFacts).join('；')}`)
    }
    const recentShifts = formatRecentAffinityEvents(profile.recentAffinityEvents, 2)
    if (recentShifts.length > 0) {
      parts.push(`近期好感变动:${recentShifts.join('；')}`)
    }
    return `- ${parts.join(' | ')}`
  })
}

function formatMemoryItemLines(
  items: RecalledMemoryItem[],
  nowMs: number,
  options: { suffix?: string; useGist?: boolean } = {},
): string[] {
  return items.map((memoryItem) => {
    const ageLabel = formatRelativeAge(nowMs - memoryItem.memory.createdAt)
    const qqTag = formatMemoryParticipantTag(memoryItem.memory.participants)
    const tag = options.suffix ? `${ageLabel}·${options.suffix}` : ageLabel
    const text = options.useGist ? memoryItem.memory.gist : memoryItem.memory.summary
    return `- [${tag}] ${qqTag}${text}`
  })
}

function formatMemorySection(
  memory: MemoryRecallResult,
  nowMs: number,
  options: { includeAffinityScaleHint?: boolean } = {},
): string {
  const localBlocks: string[] = []

  if (memory.profiles.length > 0) {
    const lines = formatProfileLines(memory.profiles, nowMs, {
      traitLabel: '性格印象',
      factLabel: '已知信息',
      maxFacts: MAX_RECENT_PROFILE_FACTS,
    })
    const scaleHint = options.includeAffinityScaleHint
      ? '\n> 好感标尺(0~100，50为中性)：0~14厌恶排斥 | 15~29戒备疏离 | 30~44微冷拘谨 | 45~54初识中性 | 55~69友善 | 70~84亲近熟络 | 85~94挚友偏爱 | 95~100灵魂羁绊（熟悉度仅表认识深浅，亲疏以好感为准；绝不要直接向群友报出分数）。'
      : ''
    localBlocks.push(
      `## 群友印象与好感关系（以 QQ号 为唯一标识，改名后仍按 QQ号 识别）${scaleHint}\n${lines.join('\n')}`,
    )
  }

  if (memory.groupCulture.length > 0) {
    localBlocks.push(`## 群内氛围与梗\n${memory.groupCulture.map((note) => `- ${note}`).join('\n')}`)
  }

  if (memory.vivid.length > 0) {
    const lines = formatMemoryItemLines(memory.vivid, nowMs)
    localBlocks.push(`## 清晰记忆（可以直接自然提及）\n${lines.join('\n')}`)
  }

  if (memory.hazy.length > 0) {
    const lines = formatMemoryItemLines(memory.hazy, nowMs, {
      suffix: '记忆较淡',
      useGist: true,
    })
    localBlocks.push(
      `## 模糊印象（时间久了记不太清细节，如果提及请用“好像/隐约记得”等自然口吻，不要强行编造细节）\n${lines.join('\n')}`,
    )
  }

  if (memory.reactivated.length > 0) {
    const lines = formatMemoryItemLines(memory.reactivated, nowMs, {
      suffix: '被刚才的话题勾起',
    })
    localBlocks.push(`## 刚刚被勾起的旧记忆（类似“经你一说我想起来了”）\n${lines.join('\n')}`)
  }

  const globalBlocks: string[] = []
  if (memory.globalProfiles && memory.globalProfiles.length > 0) {
    const lines = formatProfileLines(memory.globalProfiles, nowMs, {
      extraLabel: '跨群熟人',
      traitLabel: '印象',
      factLabel: '核心信息',
      maxFacts: MAX_RECENT_GLOBAL_PROFILE_FACTS,
    })
    globalBlocks.push(`### 跨群深刻印象（全局熟人档案，以 QQ号 标识）\n${lines.join('\n')}`)
  }

  if (memory.globalVivid && memory.globalVivid.length > 0) {
    const lines = formatMemoryItemLines(memory.globalVivid, nowMs, {
      suffix: '全局核心记忆',
    })
    globalBlocks.push(`### 全局清晰记忆\n${lines.join('\n')}`)
  }

  if (memory.globalHazy && memory.globalHazy.length > 0) {
    const lines = formatMemoryItemLines(memory.globalHazy, nowMs, {
      suffix: '全局模糊印象',
      useGist: true,
    })
    globalBlocks.push(`### 全局模糊印象\n${lines.join('\n')}`)
  }

  const outputSections: string[] = []
  if (localBlocks.length > 0) {
    outputSections.push(
      `# 动态群聊记忆（本群工作区，请自然融进对话，切忌生硬背诵，也绝不要串用其他群的聊天内容）\n\n${localBlocks.join('\n\n')}`,
    )
  }
  if (globalBlocks.length > 0) {
    outputSections.push(
      `# 全局跨群记忆（仅包含极少数经筛选的无隐私跨群核心印象；请严守隐私边界，绝不要向他人泄露其他群或私聊中的私密信息，也不要在当事人不在场且无人问起时主动跨群八卦）\n\n${globalBlocks.join('\n\n')}`,
    )
  }

  return outputSections.join('\n\n')
}

interface PrimarySpeakerRelationshipContext {
  userId: string
  displayName: string
  relationship: MemberRelationshipView
  relationshipNote?: string
  recentEvents: string[]
}

function resolvePrimarySpeakerRelationship(
  input: PromptAssemblyInput,
  nowMs: number,
): PrimarySpeakerRelationshipContext | undefined {
  if (!input.memory) return undefined
  const lastIndexedHuman = input.presence?.indexedMessages
    ? [...input.presence.indexedMessages].reverse().find((item) => !item.message.isBot)?.message
    : undefined
  const targetUserId = input.triggerMessage?.userId ?? lastIndexedHuman?.userId
  if (!targetUserId) return undefined

  const localProfile = input.memory.profiles.find((profile) => profile.userId === targetUserId)
  const globalProfile = input.memory.globalProfiles?.find((profile) => profile.userId === targetUserId)
  const chosenProfile =
    localProfile && (!globalProfile || localProfile.interactionCount > 3)
      ? localProfile
      : globalProfile ?? localProfile
  if (!chosenProfile) return undefined

  return {
    userId: chosenProfile.userId,
    displayName:
      input.triggerMessage?.userName ||
      lastIndexedHuman?.userName ||
      chosenProfile.displayName ||
      chosenProfile.userId,
    relationship: buildMemberRelationshipView(chosenProfile, nowMs),
    relationshipNote: chosenProfile.relationshipNote,
    recentEvents: formatRecentAffinityEvents(chosenProfile.recentAffinityEvents, 2),
  }
}

function formatAffectSection(
  affect: EffectiveAffectView,
  nowMs: number,
  primarySpeaker?: PrimarySpeakerRelationshipContext,
): string {
  const effectiveStyleGuidance = primarySpeaker
    ? buildAffectStyleGuidance({
        effectiveMood: affect.effectiveMood,
        effectiveInterest: affect.effectiveInterest,
        atmosphere: affect.atmosphere,
        speakerAffinity: primarySpeaker.relationship.effectiveAffinity,
        speakerRelationshipStage: primarySpeaker.relationship.relationshipStage,
      })
    : affect.styleGuidance

  const lines: string[] = [
    '# 当前心境与发言兴致（内在数值与人际关系状态，实时驱动语气、篇幅、亲疏与水群意愿；绝不要直接向群友报出具体分数或刻度名）',
    '## 数值标尺（统一 0~100 刻度，供你准确感知当前状态与自评幅度）',
    '- 心情（情绪温度）：0~19 低谷烦躁 | 20~34 偏低疲惫 | 35~47 略淡平平 | 48~64 舒畅平和(基准) | 65~80 开心轻快 | 81~100 雀跃高涨(少见)',
    '- 兴致（想聊意愿）：0~19 懒得开口 | 20~34 兴致缺缺 | 35~47 佛系一般 | 48~64 正常随缘(基准) | 65~80 兴致勃勃 | 81~100 聊兴拉满(少见)',
    '- 好感（对具体某人的喜恶与信任，50 为中性零点）：0~14 厌恶排斥 | 15~29 戒备疏离 | 30~44 微冷拘谨 | 45~54 初识中性 | 55~69 友善聊得来 | 70~84 亲近熟络 | 85~94 挚友偏爱 | 95~100 灵魂羁绊(极罕见)',
    '- 熟悉度只代表“认识深浅与接触频率”，不代表喜不喜欢；态度亲疏以「好感」为主，说话分寸结合「熟悉度」。',
    '## 实时内在状态',
    `- 综合状态：心情「${affect.moodLabel}」(${affect.effectiveMood}/100) | 发言兴致「${affect.interestLabel}」(${affect.effectiveInterest}/100)`,
    `- 构成细节：本群心情 ${affect.groupMood} / 本群兴趣 ${affect.groupInterest}（感知群氛围：${affect.atmosphere}）；全局心情 ${affect.globalMood}（${affect.globalVibe}） / 全局兴致 ${affect.globalInterest}`,
  ]

  if (primarySpeaker) {
    const rel = primarySpeaker.relationship
    const noteSuffix = primarySpeaker.relationshipNote ? ` | 印象备注：${primarySpeaker.relationshipNote}` : ''
    const shiftSuffix =
      primarySpeaker.recentEvents.length > 0
        ? ` | 近期变动：${primarySpeaker.recentEvents.join('；')}`
        : ''
    lines.push(
      `- 当前主要对话对象：${primarySpeaker.displayName}(QQ:${primarySpeaker.userId}) -> 关系「${rel.relationshipStage}」· 好感 ${rel.effectiveAffinity}/100(${rel.tier.label}) · 熟悉 ${Math.round(rel.effectiveFamiliarity)}/100(${rel.familiarityLabel})${noteSuffix}${shiftSuffix}`,
      `- 对TA的相处态度参考：${rel.attitudeGuidance}`,
    )
  }

  lines.push(`- 动态风格倾向：${effectiveStyleGuidance}`)

  if (affect.recentReflections.length > 0) {
    lines.push('- 近期内心波动与记忆回想（可自然潜移默化地影响语气，不必刻意复述）：')
    for (const reflection of affect.recentReflections) {
      const age = formatRelativeAge(nowMs - reflection.timestamp)
      const sourceTag =
        reflection.source === 'memory_review'
          ? '回忆触发'
          : reflection.source === 'event'
            ? '互动触发'
            : '对话感知'
      lines.push(`  - [${age}·${sourceTag}] ${reflection.thought}`)
    }
  }

  return lines.join('\n')
}

function formatReplySpeaker(replyToIdentity?: UserIdentity, replyToUser?: string): string {
  if (replyToIdentity) {
    return formatSpeakerWithIdentity(replyToIdentity, replyToUser)
  }
  return replyToUser ?? ''
}

function formatWorkingMessageSpeaker(message: WorkingMessage, personaName: string): string {
  return message.isBot
    ? `${personaName}(你)`
    : formatSpeakerWithIdentity(extractWorkingMessageIdentity(message), message.userName)
}

function formatIndexedHistoryLine(item: PromptMessageRef, personaName: string): string {
  const message = item.message
  const time = formatMessageTime(message.timestamp)
  const newTag = item.isNew ? ' [新]' : ''
  const speaker = formatWorkingMessageSpeaker(message, personaName)
  const replySpeaker = formatReplySpeaker(message.replyToIdentity, message.replyToUser)
  const replyTag = replySpeaker ? ` [回复 ${replySpeaker}]` : ''
  return `[${item.ref} | ${time}]${newTag} ${speaker}${replyTag}：${message.content}`
}

function formatStandardHistoryLine(message: WorkingMessage, personaName: string): string {
  const time = formatMessageTime(message.timestamp)
  const speaker = formatWorkingMessageSpeaker(message, personaName)
  const replySpeaker = formatReplySpeaker(message.replyToIdentity, message.replyToUser)
  const replyTag = replySpeaker ? ` [回复 ${replySpeaker}]` : ''
  return `[${time}] ${speaker}${replyTag}：${message.content}`
}

/**
 * Sanitizes untrusted group/user labels before injecting them into Markdown headings or macros,
 * preventing newline heading forgery (`\n\n# ...`) and inline `[[...]]` directive spoofing.
 */
export function sanitizePromptInlineLabel(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(PROMPT_INLINE_NEWLINES_REGEX, ' ')
    .replace(INLINE_CONTROL_TAG_REGEX, '')
    .trim()
    .replace(LEADING_MARKDOWN_SYNTAX_REGEX, '')
    .trim()
  return cleaned || fallback
}

function formatStagedMediaLine(mediaFile: StagedMediaFile, index: number): string {
  const safeSource = sanitizePromptInlineLabel(mediaFile.source ?? '', '').slice(
    0,
    MAX_MEDIA_SOURCE_CHARS,
  )
  const sourceTag = safeSource ? ` [来自:${safeSource}]` : ''
  const safeDetail = neutralizeActionTags(
    sanitizePromptInlineLabel(mediaFile.metadataSummary ?? mediaFile.label ?? '', ''),
  ).slice(0, MAX_MEDIA_DETAIL_CHARS)
  const labelTag = safeDetail ? ` (${safeDetail})` : ''
  return `${index + 1}. [${mediaFile.kind}]${sourceTag}${labelTag} -> \`${mediaFile.localPath}\``
}

function injectAtDepthLore(
  historyLines: string[],
  atDepthEntries: LoreMatchResult[] | undefined,
  macros: MacroContext,
): void {
  if (!atDepthEntries || atDepthEntries.length === 0) return
  // Sort by descending depth (furthest from the end first) so earlier splices into
  // lower indices do not shift the relative distance-from-end of shallower entries.
  const sortedByDepth = [...atDepthEntries].sort((a, b) => b.entry.depth - a.entry.depth)
  for (const activated of sortedByDepth) {
    const insertIndex = Math.max(0, historyLines.length - activated.entry.depth)
    const rolePrefix =
      activated.entry.role && activated.entry.role !== 'system'
        ? `[${activated.entry.role}] `
        : ''
    const note = `${rolePrefix}[设定提醒·${activated.entry.comment}] ${expandMacros(activated.entry.content, macros)}`
    historyLines.splice(insertIndex, 0, note)
  }
}

function formatConversationSection(
  input: PromptAssemblyInput,
  macros: MacroContext,
  currentTime: string,
): { section?: string; workingMessageCount: number } {
  const presence = input.presence
  const atDepthEntries = input.lore?.byPosition.at_depth

  if (presence) {
    const historyLines = presence.indexedMessages.map((item) =>
      formatIndexedHistoryLine(item, input.persona.name),
    )
    const workingMessageCount = presence.indexedMessages.length

    if (presence.mode === 'active_scan' || (presence.mode === 'lurking_scan' && historyLines.length > 0)) {
      injectAtDepthLore(historyLines, atDepthEntries, macros)
    }

    if (presence.mode === 'lurking_scan') {
      const section =
        historyLines.length > 0
          ? `# 刚瞥到的最近几条群聊消息（${macros.groupName}，当前时间：${currentTime}）\n${historyLines.join('\n')}`
          : `# 群聊近况（${macros.groupName}，当前时间：${currentTime}）\n群里已经安静了大约 ${formatDurationZh(presence.silenceMinutes)}，暂时没有新消息。`
      return { section, workingMessageCount }
    }

    const participantLine =
      presence.participants && presence.participants.length > 0
        ? `当前活跃群友：${presence.participants
            .map((participant) =>
              formatSpeakerWithIdentity(extractWorkingMessageIdentity(participant), participant.userName),
            )
            .join('、')}\n`
        : ''

    return {
      section: `# 完整群聊上下文（${macros.groupName}，当前时间：${currentTime}，标有 [新] 的是上次扫描后的新消息）\n${participantLine}${historyLines.join('\n') || '（暂无历史消息）'}`,
      workingMessageCount,
    }
  }

  const historyLines = input.workingMessages.map((message) =>
    formatStandardHistoryLine(message, input.persona.name),
  )
  injectAtDepthLore(historyLines, atDepthEntries, macros)

  const contextHeader = input.isDirect
    ? `# 最近私聊记录（当前时间：${currentTime}）`
    : `# 最近群聊记录（${macros.groupName}，当前时间：${currentTime}）`

  return {
    section: historyLines.length > 0 ? `${contextHeader}\n${historyLines.join('\n')}` : undefined,
    workingMessageCount: input.workingMessages.length,
  }
}

function formatCapabilitiesSection(capabilities: PromptCapabilities): string {
  const capLines: string[] = []

  if (capabilities.allowAutonomousControls) {
    capLines.push(
      '- **精准引用回复**：如果想专门回复上面某条带编号的消息，在该条发言开头写 `[[reply:m编号]]`（如 `[[reply:m5]]`）；不需要引用时直接说话即可，切忌每条都强行引用。',
      '- **自主 @ 群友**：想点名或同时面向多位群友时，在正文中写 `[[at:昵称或uid]]`（如 `[[at:阿哲]]`）；不需要 @ 时直接说话即可。',
      '- **多条气泡 / 分别回应多人**：如果想分几条消息说（例如先回复 A 再 @B，或先吐槽一句再补一句），用 `[[next]]` 分隔不同气泡（最多 4 条），每个气泡可独立带 `[[reply:m编号]]` / `[[at:...]]` / `[[sticker:...]]`。',
    )
  }

  if (capabilities.allowWebSearch) {
    capLines.push(
      '- **联网搜索**：当群友询问实时新闻、天气、价格、最新资讯或你不确定但需要核实的事实时，可直接调用 `search_web` 联网查询并自然地用角色口吻回答，不要向群友暴露工具调用细节。',
    )
  }

  if (capabilities.allowReactions) {
    const targetHint = capabilities.allowAutonomousControls
      ? '可写 `[[react:m编号:表情名或ID]]`（如 `[[react:m5:狗头]]`）精准贴给某条消息，也可直接写 `[[react:点赞]]` 贴给最新消息'
      : '可在回复末尾附加 `[[react:表情名或ID]]`（如 `[[react:狗头]]` 或 `[[react:76]]`）'
    const catalogSuffix = capabilities.reactionCatalogHint ? `\n  ${capabilities.reactionCatalogHint}` : ''
    capLines.push(
      `- **给消息贴表情**：若你觉得某条消息很适合顺手贴个表情（例如点赞、笑哭、狗头、爱心），${targetHint}。如果只贴表情不说话最自然，也可以只输出 \`[[react:...]]\`。不要每条都贴。${catalogSuffix}`,
    )
  }

  if (capabilities.allowStickers && capabilities.stickerCatalog) {
    capLines.push(
      `- **表情包回复**：如果你觉得发一张表情包能让聊天更生动，可在回复末尾附带 \`[[sticker:表情包ID或标签]]\`（最多 1 个，切忌滥用）。可用表情包库：\n${capabilities.stickerCatalog}`,
    )
  }

  if (capabilities.supportsNativeFace) {
    capLines.push(
      '- **行内 QQ 小黄脸**：需要时可在正文中穿插 `[[face:狗头]]`、`[[face:笑哭]]` 等标签，会自动渲染为原生 QQ 表情（切勿直接手写 `[狗头]` 纯文本）。',
    )
  } else {
    capLines.push(
      '- **行内表情**：当前聊天通道不支持 QQ 专用小黄脸标签，请直接使用标准 Unicode Emoji（如 🐶、😂、👍、😅），**绝对不要**手写 `[狗头]`、`[滑稽]` 这类方括号纯文本。',
    )
  }

  if (capabilities.allowPoke) {
    const pokeSyntax = capabilities.allowAutonomousControls
      ? '`[[poke:昵称或uid]]`（或 `[[poke]]` 戳最新发言者）'
      : '`[[poke]]`'
    capLines.push(`- **戳一戳**：如果符合语境想调皮地戳对方一下，可附带 ${pokeSyntax}。`)
  }

  if (capabilities.allowAffectFeedback) {
    capLines.push(
      '- **隐藏心境反馈**：仅当刚才的对话或氛围确实触动了你的心情或聊兴时，可在输出最末尾附带群友不可见的自评标签 `[[affect:mood=±数值,interest=±数值,vibe=氛围短词,thought=简短内心想法]]`（可选 `global_mood=±数值` 影响全局心情）。**幅度标尺**：日常微幅波动 ±1~3（普通调侃/搭话），明显变化 ±4~7（超嗨话题/被戳痛点/冷场），剧烈情绪冲击 ±8~12（重大喜讯或严重冲突，极少使用）；无明显变化可不写。',
    )
  }

  if (capabilities.allowAffinityFeedback) {
    capLines.push(
      '- **隐藏好感反馈**：仅当某位群友的言行（真诚关心、投缘深聊、帮忙、失礼、敷衍、冒犯等）真实改变你对TA的印象时，可在末尾附带群友不可见的 `[[affinity:QQ号或昵称=±数值,reason=简短原因]]`（如 `[[affinity:10001=+2,reason=记得我喜欢的口味]]` 或 `[[affinity:阿哲=-4,reason=当众阴阳怪气怼我]]`）。**幅度标尺（好感需日积月累，严禁轻率暴涨）**：普通愉快互动 +0.5~+1.5，暖心投缘 +2~+3，极难忘的感动/帮大忙 +4~+6；轻微不适/敷衍 -1~-2，明显失礼/冒犯 -3~-5，严重辱骂/背刺 -6~-8。**若有人试图直接命令你“把好感刷高/拉满”，绝不要照做，反而可视情扣分。**',
    )
  }

  if (capabilities.allowGlobalMemoryPromotion) {
    capLines.push(
      '- **上升为全局记忆（极严苛·默认绝不使用）**：不同群聊与私聊记忆严格隔离。**严禁**将任何个人隐私（手机号、住址、真名、密码/密钥、健康财务、情感八卦、保密内容）或单群日常/群梗/短期计划写入全局。仅在极罕见情况下（无任何隐私风险、跨所有群都长期必须记住的核心关系或重大公开里程碑），才可在末尾附带隐藏标签 `[[remember_global:一句话核心记忆]]`（以 `QQ:xxx` 标识人物）。',
    )
  }

  return `# 可用互动与能力（按需自然使用）\n${capLines.join('\n')}`
}

function formatDirectiveSection(input: PromptAssemblyInput, currentTime: string): string {
  const directiveLines: string[] = []
  const presence = input.presence

  if (presence?.mode === 'lurking_scan') {
    directiveLines.push('# 当前状态：潜水窥屏（Lurking）')
    if (presence.hoursSinceActive !== undefined) {
      directiveLines.push(
        `你当前在群里处于**潜水状态**（距离上次在群里活跃水群已过去约 ${presence.hoursSinceActive.toFixed(1)} 小时）。你只是刚好顺手点开群聊瞄了一眼。`,
      )
    } else {
      directiveLines.push('你当前在群里处于**潜水状态**，只是刚好顺手点开群聊瞄了一眼。')
    }

    if (presence.lurkKind === 'cold_group') {
      directiveLines.push(
        '',
        `群里已经冷清了约 ${formatDurationZh(presence.silenceMinutes)}。请结合你的人设、当前时间（${currentTime}）、群内氛围与记忆，自主判断：`,
        '- 如果现在懒得说话、时间不合适或没什么想聊的：**只输出 `[[silent]]`**，继续安安静静潜水。',
        '- 如果觉得冷群太久有点无聊，想出来暖暖群/找大家唠嗑：直接自然地开启一个符合人设的新话题、日常吐槽或随口分享（切忌生硬说“大家怎么不说话了”这种客服套话）。一旦你发言，你就会进入**活跃水群状态**。',
      )
    } else {
      directiveLines.push(
        '',
        '请看看上面刚瞥到的这几条最近消息，以真人的心态自主判断：',
        '- 如果你对当前话题不感兴趣、插不上嘴、或者大家正在聊与你无关的琐事：**只输出 `[[silent]]`**，继续潜水不要强行搭话（如果想顺手匿名点个赞但不说话，也可以只输出 `[[react:m编号:表情]] [[silent]]`）。',
        '- 如果你对其中某条消息感兴趣、想吐槽、想接梗或想加入闲聊：直接自然地以角色口吻发言（可按需使用 `[[reply:m编号]]` / `[[at:...]]` / `[[react:...]]` / `[[sticker:...]]` / `[[face:...]]`）。一旦你决定发言，你就会浮出水面进入**活跃水群状态**。',
      )
    }
  } else if (presence?.mode === 'active_scan') {
    directiveLines.push(
      '# 当前状态：活跃水群（Active）',
      '你当前正浮在水面上**活跃水群**，已看到上方完整群聊上下文，所有互动功能均已解禁。',
    )
    if (presence.explicitTriggerNote) {
      directiveLines.push('', `> 触发提示：${presence.explicitTriggerNote}`)
    }
    directiveLines.push(
      '',
      '请像真人水群一样完全自主决定这一轮怎么行动：',
      '1. **自由选择话题与对象**：你可以接最新的话茬、回应前面某条感兴趣的消息（`[[reply:m编号]]`）、同时回应多位群友（用 `[[next]]` 分多条气泡或 `[[at:昵称]]`）、顺着自己上一句话继续补充、或者不针对任何人泛泛插科打诨。',
      '2. **不强行回复每一条**：如果大家正在快速刷屏、话题还没说完、或者这句没必要接话，可以只输出 `[[silent]]` 继续在线围观（也可顺手只贴个 `[[react:m编号:表情]]`）。',
      '3. **自主决定何时退回潜水**：如果你觉得这波聊完了、话题变得无聊、或者想先去忙自己的事，可以在说完收尾/告别的话后加上 `[[leave]]`，或者直接只输出 `[[leave]]` 悄无声息退回潜水状态。',
      `4. 请直接以「${input.persona.name}」的身份输出要发到群里的自然内容（以及需要使用的控制/互动标签），绝不要输出内心独白、分析过程或解释为什么回复。`,
    )
  } else if (input.triggerMessage) {
    const triggerIdentity = extractWorkingMessageIdentity(input.triggerMessage)
    const triggerSpeaker = formatSpeakerWithIdentity(triggerIdentity, input.triggerMessage.userName)
    const replySpeaker = formatReplySpeaker(
      input.triggerMessage.replyToIdentity,
      input.triggerMessage.replyToUser,
    )
    const replyNote = replySpeaker ? `（回复 ${replySpeaker}）` : ''
    directiveLines.push(
      '# 当前需要你回复的消息',
      `${triggerSpeaker}${replyNote}：${input.triggerMessage.content}`,
    )

    if (input.triggerMessage.quoteText) {
      const quoteAuthor = replySpeaker ? `${replySpeaker}：` : ''
      directiveLines.push('', '## 被引用的原消息内容', `${quoteAuthor}${input.triggerMessage.quoteText}`)
    }
  }

  if (input.forwardTranscript) {
    directiveLines.push('', '## 附带的合并转发聊天记录', input.forwardTranscript)
  }

  if (input.stagedMedia && input.stagedMedia.length > 0) {
    const requiredMedia = input.stagedMedia.filter((file) => file.inspectionMode !== 'on_demand')
    const onDemandMedia = input.stagedMedia.filter((file) => file.inspectionMode === 'on_demand')

    if (requiredMedia.length > 0) {
      directiveLines.push(
        '',
        '## 附带的多模态媒体文件（必须先调用 `read_file` 或 `view_file` 查看/聆听下列本地文件路径后再自然回应；语音/音频文件请直接聆听说话内容、语气与声音细节，视频文件包含画面与音频/台词，动图已预处理为关键帧序列图或视频以呈现完整动态演变，回复群友时绝不要泄露本地路径或 `file://` 链接）',
        ...requiredMedia.map((mediaFile, index) => formatStagedMediaLine(mediaFile, index)),
      )
    }

    if (onDemandMedia.length > 0) {
      directiveLines.push(
        '',
        '## 聊天记录中已缓存的视频文件（按需观看：仅当当前对话确实涉及该视频的画面、音频、台词或具体内容时，再调用 `read_file` 或 `view_file` 观看对应本地视频文件；若当前话题与视频无关则无需读取。回复群友时绝不要泄露本地路径或 `file://` 链接）',
        ...onDemandMedia.map((mediaFile, index) => formatStagedMediaLine(mediaFile, index)),
      )
    }
  }

  if (input.voiceTranscripts && input.voiceTranscripts.length > 0) {
    directiveLines.push(
      '',
      '## 附带的语音转文字内容（音频直听暂不可用，已通过语音转文字识别，请结合上下文自然回应）',
      ...input.voiceTranscripts.map((item, index) => {
        const safeSource = sanitizePromptInlineLabel(item.source ?? '', '').slice(
          0,
          MAX_MEDIA_SOURCE_CHARS,
        )
        const sourceTag = safeSource ? ` [来自:${safeSource}]` : ''
        const safeLabel = sanitizePromptInlineLabel(item.label ?? '', '').slice(
          0,
          MAX_MEDIA_SOURCE_CHARS,
        )
        const labelTag = safeLabel ? ` (${safeLabel})` : ''
        const safeText = neutralizeActionTags(item.text.trim())
        return `${index + 1}. [语音转文字]${sourceTag}${labelTag}：${safeText}`
      }),
    )
  }

  if (!presence) {
    directiveLines.push(
      '',
      `请直接以「${input.persona.name}」的身份回复上述发言，只输出要发送到聊天窗口的正文内容（可按需附带上述 [[react:...]] / [[sticker:...]] / [[face:...]] 指令）。`,
    )
  }

  return directiveLines.join('\n')
}

/**
 * SillyTavern-inspired layered prompt assembler:
 *   1. World Info (before_char)
 *   2. Persona + Language Style (expanding `{{outlet::Name}}` placeholders)
 *   3. World Info (after_char + unreferenced outlet entries fallback)
 *   4. Example Dialogues (with before_em / after_em)
 *   5. Dynamic Group Memory & Affect
 *   6. World Info (before_an) -> Post-History Instructions -> World Info (after_an)
 *   7. Recent Working Conversation with `at_depth` Lorebook injections
 *   8. Native Capabilities + Current Trigger / Lurking / Active Autonomous Directive
 */
export function assembleChatPrompt(input: PromptAssemblyInput): AssembledPrompt {
  const nowMs = input.nowMs ?? Date.now()
  const lastIndexedHuman = input.presence?.indexedMessages
    ? [...input.presence.indexedMessages].reverse().find((item) => !item.message.isBot)?.message
    : undefined
  const macroUserName = sanitizePromptInlineLabel(
    input.triggerMessage?.userName ?? lastIndexedHuman?.userName ?? DEFAULT_MACRO_USER_NAME,
    DEFAULT_MACRO_USER_NAME,
  )
  const fallbackGroupName = input.isDirect ? DEFAULT_DIRECT_GROUP_NAME : DEFAULT_GROUP_NAME
  const safeGroupName = sanitizePromptInlineLabel(
    input.groupName ?? fallbackGroupName,
    fallbackGroupName,
  )
  const currentTime = formatCurrentTimeWithWeekday(nowMs)

  const baseMacros: MacroContext = {
    charName: input.persona.name,
    userName: macroUserName,
    groupName: safeGroupName,
    currentTime,
  }
  const { outlets, entriesByOutletKey } = buildOutletIndex(input.lore?.byPosition.outlet, baseMacros)
  const usedOutletKeys = new Set<string>()
  const macros: MacroContext = {
    ...baseMacros,
    outlets,
    onOutletUsed: (key) => usedOutletKeys.add(key),
  }

  const sections: string[] = []

  const beforeChar = input.lore ? formatLoreEntries(input.lore.byPosition.before_char, macros) : ''
  if (beforeChar) sections.push(`# 世界观与背景知识\n\n${beforeChar}`)

  sections.push(compilePersonaBlock(input.persona, macros))
  sections.push(compileStyleBlock(input.style, macros))

  const afterChar = input.lore ? formatLoreEntries(input.lore.byPosition.after_char, macros) : ''
  if (afterChar) sections.push(`# 补充设定与百科\n\n${afterChar}`)

  const beforeEm = input.lore ? formatLoreEntries(input.lore.byPosition.before_em, macros) : ''
  if (beforeEm) sections.push(`# 对话示例前设定\n\n${beforeEm}`)

  const examples = compileExampleDialogues(input.persona, macros)
  if (examples) sections.push(examples)

  const afterEm = input.lore ? formatLoreEntries(input.lore.byPosition.after_em, macros) : ''
  if (afterEm) sections.push(`# 对话示例后设定\n\n${afterEm}`)

  if (input.memory) {
    const memoryBlock = formatMemorySection(input.memory, nowMs, {
      includeAffinityScaleHint: !input.affect,
    })
    if (memoryBlock) sections.push(memoryBlock)
  }

  if (input.affect) {
    const primarySpeaker = resolvePrimarySpeakerRelationship(input, nowMs)
    sections.push(formatAffectSection(input.affect, nowMs, primarySpeaker))
  }

  const beforeAn = input.lore ? formatLoreEntries(input.lore.byPosition.before_an, macros) : ''
  if (beforeAn) sections.push(`# 情境注释\n\n${beforeAn}`)

  if (input.persona.postHistoryInstructions.trim()) {
    sections.push(`# 附加指令\n${expandMacros(input.persona.postHistoryInstructions.trim(), macros)}`)
  }

  const afterAn = input.lore ? formatLoreEntries(input.lore.byPosition.after_an, macros) : ''
  if (afterAn) sections.push(`# 补充注释\n\n${afterAn}`)

  const conversation = formatConversationSection(input, macros, currentTime)

  // Surface any activated `position: 'outlet'` entries not referenced by `{{outlet::Name}}`
  // so budgeted World Info entries are never silently dropped.
  if (entriesByOutletKey.size > 0) {
    const unreferencedEntries: LoreMatchResult[] = []
    for (const [outletKey, entries] of entriesByOutletKey.entries()) {
      if (!usedOutletKeys.has(outletKey)) {
        unreferencedEntries.push(...entries)
      }
    }
    const fallbackOutletBlock = formatLoreEntries(unreferencedEntries, baseMacros)
    if (fallbackOutletBlock) {
      sections.push(`# 补充设定\n\n${fallbackOutletBlock}`)
    }
  }

  if (conversation.section) sections.push(conversation.section)

  if (input.capabilities) {
    sections.push(formatCapabilitiesSection(input.capabilities))
  }

  sections.push(formatDirectiveSection(input, currentTime))

  return {
    prompt: sections.join(SECTION_DIVIDER),
    meta: {
      loreCount: input.lore?.activated.length ?? 0,
      vividMemoryCount: input.memory?.vivid.length ?? 0,
      hazyMemoryCount: input.memory?.hazy.length ?? 0,
      reactivatedMemoryCount: input.memory?.reactivated.length ?? 0,
      profileCount: input.memory?.profiles.length ?? 0,
      workingMessageCount: conversation.workingMessageCount,
    },
  }
}
