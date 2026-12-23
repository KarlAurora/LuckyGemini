/** Reserved scope identifier for the cross-group Global Memory Workspace. */
export const GLOBAL_MEMORY_SCOPE = '__global__'

/** Memory isolation scope (`group` vs promoted `global`). */
export type MemoryScope = 'group' | 'global'

/** Reason a group memory ascended into the cross-group Global Memory Workspace. */
export type PromotionReason = 'ai_essential' | 'long_term_strong' | 'manual'

/** Canonical list of supported cognitive memory node types. */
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

/** Cognitive category assigned to a persisted `MemoryNode`. */
export type MemoryType = (typeof MEMORY_TYPES)[number]

/** Shared capacity, text-length, and retention caps across memory consolidation, promotion, CRUD, and merge. */
export const MEMORY_LIMITS = {
  maxSummaryChars: 600,
  maxGistChars: 240,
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

/** Readonly set of valid `MemoryType` discriminators for fast validation. */
export const VALID_MEMORY_TYPES: ReadonlySet<MemoryType> = new Set<MemoryType>(MEMORY_TYPES)

/** Discrete forgetting clarity tiers derived from retrievability `R(t)`. */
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

/** Short-term working-memory chat message entry retained in a group's rolling buffer. */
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

/** Persisted long-term episodic/semantic memory node governed by Ebbinghaus stability decay. */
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

/** Compact archive entry preserved after a forgotten memory is swept out of active recall. */
export interface ArchivedMemory {
  id: string
  type: MemoryType
  summary: string
  createdAt: number
  forgottenAt: number
  recallCount: number
}

/** Discrete semantic tier derived from a member's 0..100 affinity score. */
export type AffinityTierId =
  | 'hostile'
  | 'guarded'
  | 'cool'
  | 'neutral'
  | 'friendly'
  | 'close'
  | 'confidant'
  | 'devoted'

/** Recorded single affinity change event for continuity and diagnostics. */
export interface AffinityEventEntry {
  timestamp: number
  delta: number
  resultingAffinity: number
  source: 'chat' | 'model' | 'consolidation' | 'event' | 'manual'
  reason?: string
}

/** Per-member relationship and personality impression indexed by immutable QQ `userId`. */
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
  /** 0..100 familiarity score (depth of acquaintance, orthogonal to liking) */
  familiarity: number
  /** -1..+1 legacy compatibility warmth mirror synchronized with `(affinity - 50) / 50` */
  warmth: number
  /** 0..100 primary affinity score (50 = neutral, >50 positive bond, <50 guarded/hostile) */
  affinity?: number
  /** Optional concise summary of the current relationship impression */
  relationshipNote?: string
  /** Timestamp of the last familiarity increment (guards against message-spam inflation) */
  lastFamiliarityTouchAt?: number
  /** Timestamp of the most recent meaningful affinity shift (anti-spam damping) */
  lastAffinityChangeAt?: number
  /** Bounded recent affinity change log (most recent last) */
  recentAffinityEvents?: AffinityEventEntry[]
  lastSeenAt: number
  interactionCount: number
  updatedAt: number
}

/** Complete persisted JSON state for a single group (or global) memory workspace. */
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

/** Configuration parameters governing memory capture, consolidation, forgetting, and global promotion. */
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
  /** Allow this workspace to read/recall promoted memories & profiles from the global memory workspace (default: true; set false for strict hard isolation) */
  globalRecallEnabled?: boolean
  /** Enable automatic privacy & single-group leakage screening before global promotion and cross-group recall (default: true) */
  globalPrivacyGuardEnabled?: boolean
  /** Allow 1-on-1 private chat (`direct:*`) workspaces to auto-promote memories/profiles to global (default: false to prevent DM leaks into public groups) */
  allowDirectAutoPromotion?: boolean
  /** Restrict participant-scoped global memories so they only surface when the participant is active, known in this workspace, or explicitly asked about (default: true) */
  strictGlobalParticipantIsolation?: boolean
  /** Minimum importance (1..10) required for LLM-extracted `promoteToGlobal` candidates to ascend (default: 9) */
  aiPromotionMinImportance?: number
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

/** Single scored memory item returned during contextual recall. */
export interface RecalledMemoryItem {
  memory: MemoryNode
  clarity: Exclude<MemoryClarity, 'forgotten'>
  retrievability: number
  score: number
  /** True when a dormant memory was woken up by a strong direct cue */
  isCueReactivated: boolean
}

/** Structured contextual recall bundle injected into layered chat prompts. */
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

/** Summary counts emitted after running a forgetting sweep on one group workspace. */
export interface ForgettingSweepReport {
  groupId: string
  vivid: number
  hazy: number
  dormant: number
  newlyForgotten: number
  totalRemaining: number
}
