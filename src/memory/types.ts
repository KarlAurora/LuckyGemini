export type MemoryType =
  | 'episode'
  | 'fact'
  | 'preference'
  | 'inside_joke'
  | 'relationship'
  | 'event'
  | 'commitment'
  | 'reflection'

export type MemoryClarity = 'vivid' | 'hazy' | 'dormant' | 'forgotten'

export interface WorkingMessage {
  id: string
  userId: string
  userName: string
  content: string
  timestamp: number
  isBot?: boolean
  replyToUser?: string
}

export interface MemoryNode {
  id: string
  groupId: string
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
  pinned: boolean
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
  userId: string
  displayName: string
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
}

export interface RecalledMemoryItem {
  memory: MemoryNode
  clarity: Exclude<MemoryClarity, 'forgotten'>
  retrievability: number
  score: number
  /** True when a dormant memory was woken up by a strong direct cue */
  cueReactivated: boolean
}

export interface MemoryRecallResult {
  vivid: RecalledMemoryItem[]
  hazy: RecalledMemoryItem[]
  reactivated: RecalledMemoryItem[]
  profiles: MemberProfile[]
  groupCulture: string[]
}

export interface ForgettingSweepReport {
  groupId: string
  vivid: number
  hazy: number
  dormant: number
  newlyForgotten: number
  totalRemaining: number
}
