export const GLOBAL_MEMORY_SCOPE = '__global__'

export type MemoryScope = 'group' | 'global'

export type PromotionReason = 'ai_essential' | 'long_term_strong' | 'manual'

export const MEMORY_TYPES = [
  'episode',
  'fact',
  'preference',
  'inside_joke',
  'relationship',
  'event',
  'commitment',
  'reflection',
] as const

export type MemoryType = (typeof MEMORY_TYPES)[number]

/** Shared capacity and retention caps across memory consolidation, promotion, and workspace merge. */
export const MEMORY_LIMITS = {
  maxArchivedMemories: 100,
  maxProfileAliases: 12,
  maxProfileTraits: 12,
  maxProfileInterests: 12,
  maxProfileFacts: 15,
  maxGroupCultureNotes: 20,
  maxMemoryEntities: 10,
  maxMemoryParticipants: 8,
  maxMemoryRelatedIds: 8,
  globalDuplicateSimilarity: 0.72,
  globalPromotionMinStabilityHours: 336,
} as const

export const VALID_MEMORY_TYPES: ReadonlySet<MemoryType> = new Set<MemoryType>(MEMORY_TYPES)

export type MemoryClarity = 'vivid' | 'hazy' | 'dormant' | 'forgotten'

/**
 * Triple identity preserved on every incoming message whenever available:
 * QQ号 (`userId`) - 用户昵称 (`userNick`) - 群昵称 (`groupNick`).
 * Any field that cannot be obtained (e.g. inside merged forward logs or private chat) stays empty `""`.
 */
export interface UserIdentity {
  /** QQ号 / canonical user ID (immutable primary identifier) */
  userId: string
  /** 用户昵称 / QQ昵称 */
  userNick: string
  /** 群昵称 / 群名片 */
  groupNick: string
}

export interface WorkingMessage {
  id: string
  /** QQ号 / canonical user ID */
  userId: string
  /** Effective display name (groupNick || userNick || userId) for backward compatibility */
  userName: string
  /** 用户昵称 / QQ昵称 (empty string if unavailable) */
  userNick?: string
  /** 群昵称 / 群名片 (empty string if unavailable or private chat) */
  groupNick?: string
  content: string
  timestamp: number
  isBot?: boolean
  replyToUser?: string
  /** Triple identity of the quoted message author, if known */
  replyToIdentity?: UserIdentity
  /** Triple identities extracted from unpacked merged forward logs */
  forwardIdentities?: UserIdentity[]
  /** Triple identities of `@`-mentioned users in this message */
  mentionedIdentities?: UserIdentity[]
}

export interface MemoryNode {
  id: string
  groupId: string
  /** Workspace scope: isolated `'group'` memory or promoted `'global'` memory */
  scope?: MemoryScope
  /** Original group workspace ID when this node was promoted to global memory */
  sourceGroupId?: string
  /** Original group memory ID when this node was promoted to global memory */
  sourceMemoryId?: string
  /** Why this memory ascended to the global memory workspace */
  promotionReason?: PromotionReason
  /** Timestamp when this memory was promoted to global memory */
  promotedAt?: number
  /** On a group memory node: ID of the corresponding promoted global memory node */
  promotedToGlobalId?: string
  /** Optional explicit AI consent flag recorded during extraction (`false` blocks auto-promotion) */
  allowGlobalPromotion?: boolean
  type: MemoryType
  /** Full clear recollection */
  summary: string
  /** Fuzzier gist surfaced when memory degrades to `hazy` */
  gist: string
  participants: string[]
  participantNames: string[]
  entities: string[]
  /** 1 (trivial) to 10 (unforgettable) */
  importance: number
  /** -1 (negative) to +1 (positive) */
  emotionalValence: number
  /** 0 (calm) to 1 (vividly emotional / exciting / dramatic) */
  emotionalArousal: number
  /** Current memory stability S in hours (Ebbinghaus / FSRS model) */
  stabilityHours: number
  createdAt: number
  lastRecalledAt: number
  recallCount: number
  isPinned: boolean
  /** ID of a newer memory that contradicts/replaces this one */
  supersededBy?: string
  /** IDs of associatively linked memories for spreading activation */
  relatedIds: string[]
}

export interface ArchivedMemory {
  id: string
  type: MemoryType
  summary: string
  createdAt: number
  forgottenAt: number
  recallCount: number
}

export interface MemberProfile {
  /** Primary immutable identifier: QQ号 / canonical userId */
  userId: string
  /** Current display name (groupNick || userNick || userId), for display only — never an identifier */
  displayName: string
  /** Latest observed QQ用户昵称 */
  userNick?: string
  /** Latest observed 群昵称 / 群名片 */
  groupNick?: string
  /** Previously observed nicknames / group cards */
  aliases: string[]
  traits: string[]
  interests: string[]
  notableFacts: string[]
  /** 0..100 familiarity score */
  familiarity: number
  /** -1..+1 relationship warmth */
  warmth: number
  lastSeenAt: number
  interactionCount: number
  updatedAt: number
}

export interface GroupMemoryState {
  version: 1
  groupId: string
  groupName?: string
  workingBuffer: WorkingMessage[]
  unconsolidatedCount: number
  lastConsolidatedAt: number
  /** Watermark timestamp of the newest workingBuffer message already fed into consolidation */
  lastConsolidatedMessageTs?: number
  /** Watermark ID of the newest workingBuffer message already fed into consolidation */
  lastConsolidatedMessageId?: string
  memories: MemoryNode[]
  archivedMemories: ArchivedMemory[]
  profiles: Record<string, MemberProfile>
  groupCulture: string[]
}

export interface MemorySystemConfig {
  enabled: boolean
  /** Max messages kept in per-group short-term working memory */
  workingBufferSize: number
  /** Number of new messages before triggering background consolidation */
  consolidateThreshold: number
  /** Minimum interval (ms) between automatic consolidations in the same group */
  consolidateCooldownMs: number
  /** Extraction engine: LLM-powered via agy-cli (with heuristic fallback), or heuristic-only */
  extractionMode: 'llm' | 'heuristic'
  /** Optional model override for memory extraction (e.g. a faster/cheaper model) */
  extractionModel?: string
  /** Retrievability threshold for vivid vs hazy recall (default 0.60) */
  vividThreshold: number
  /** Retrievability threshold for hazy vs dormant (default 0.25) */
  hazyThreshold: number
  /** Retrievability threshold below which memories are forgotten during sweeps (default 0.08) */
  forgetThreshold: number
  /** Global decay speed multiplier (1.0 = realistic default, >1 = forgets faster, <1 = forgets slower) */
  forgettingRateMultiplier: number
  /** Maximum active memories stored per group before pruning lowest-activation entries */
  maxActiveMemoriesPerGroup: number
  /** Maximum memories injected per prompt */
  maxRecalledMemories: number
  /** Character budget for memory block in prompt */
  memoryPromptCharBudget: number
  /** Periodic maintenance / forgetting sweep interval in minutes */
  sweepIntervalMinutes: number
  /** Allow high-value / long-term strong group memories & impressions to ascend to global memory */
  globalPromotionEnabled: boolean
  /** Allow single-turn model `[[remember_global:...]]` tags to write directly to global memory (default: false; stages locally instead) */
  allowInstantModelGlobalWrite?: boolean
  /** Max active memories stored in the global memory workspace */
  maxGlobalMemories: number
  /** Max global memories injected alongside group memories per turn */
  maxRecalledGlobalMemories: number
  /** Minimum importance (1..10) required for automatic long-term promotion to global memory */
  promotionMinImportance: number
  /** Minimum emotional intensity (max(arousal, |valence|), 0..1) for automatic long-term promotion */
  promotionMinEmotionalIntensity: number
  /** Minimum recall count required for automatic long-term promotion */
  promotionMinRecalls: number
  /** Minimum age (hours) required for automatic long-term promotion */
  promotionMinAgeHours: number
  /** Minimum stability (hours) required for automatic long-term promotion */
  promotionMinStabilityHours: number
  /** Minimum familiarity (0..100) for a group member profile to ascend to global impression */
  promotionMinFamiliarity: number
  /** Minimum interactions required for a group member profile to ascend to global impression */
  promotionMinInteractions: number
}

export interface RecalledMemoryItem {
  memory: MemoryNode
  clarity: Exclude<MemoryClarity, 'forgotten'>
  retrievability: number
  score: number
  /** True when a dormant memory was woken up by a strong direct cue */
  isCueReactivated: boolean
}

export interface MemoryRecallResult {
  vivid: RecalledMemoryItem[]
  hazy: RecalledMemoryItem[]
  reactivated: RecalledMemoryItem[]
  profiles: MemberProfile[]
  groupCulture: string[]
  /** Promoted global vivid memories recalled across workspaces (strictly separate from other groups' private memories) */
  globalVivid?: RecalledMemoryItem[]
  /** Promoted global hazy memories */
  globalHazy?: RecalledMemoryItem[]
  /** Promoted cross-group member impressions for active speakers */
  globalProfiles?: MemberProfile[]
}

export interface ForgettingSweepReport {
  groupId: string
  vivid: number
  hazy: number
  dormant: number
  newlyForgotten: number
  totalRemaining: number
}
