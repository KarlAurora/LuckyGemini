import { assertNonClaudeModel } from '../agy/claude-guard.js'
import type { AgyExecutor } from '../agy/types.js'
import type { MemoryNode } from '../memory/types.js'
import type { PersonaConfig } from '../persona/types.js'
import { clamp } from '../utils/math.js'
import { parseFirstJsonObject } from '../utils/text.js'
import {
  computeHeuristicMemoryReflection,
  type AffectConfig,
  type EffectiveAffectView,
  type ReflectionMode,
  type WeightedReflectionMemory,
} from './affect-math.js'

const MAX_LLM_THOUGHT_CHARS = 80
const MAX_PERSONA_HINT_CHARS = 120

export const LLM_REFLECTION_DELTA_BOUNDS = {
  groupMood: 12,
  groupInterest: 14,
  globalMood: 8,
  globalInterest: 8,
} as const

/** Relationship snapshot for a member involved in a reminisced memory. */
export interface ReflectionParticipantContext {
  userId: string
  displayName: string
  effectiveAffinity: number
  relationshipStage: string
}

/** Outcome of evaluating a sampled memory batch via LLM or heuristic reflection. */
export interface ReflectionEvaluation {
  modeUsed: ReflectionMode
  groupMoodDelta: number
  groupInterestDelta: number
  globalMoodDelta?: number
  globalInterestDelta?: number
  thought: string
}

/** Builds the reflection prompt instructing the LLM to output a calibrated strict JSON affect delta. */
export function buildReflectionPrompt(params: {
  memories: Array<{ memory: MemoryNode; clarity: 'vivid' | 'hazy' | 'dormant' }>
  currentView: EffectiveAffectView
  persona?: PersonaConfig
  groupName?: string
  participants?: ReflectionParticipantContext[]
}): string {
  const memoryLines = params.memories.map((item) => {
    const text = item.clarity === 'hazy' ? item.memory.gist : item.memory.summary
    return `- [${item.clarity}|情感效价:${item.memory.emotionalValence}|强度:${item.memory.emotionalArousal}] ${text}`
  })

  const personaHeader = params.persona
    ? `你是「${params.persona.name}」（性格：${params.persona.personality.slice(0, MAX_PERSONA_HINT_CHARS)}）。`
    : '你是一个有真实情感波动的群聊角色。'

  const participantLine =
    params.participants && params.participants.length > 0
      ? `回忆涉及的群友关系：${params.participants
          .map(
            (p) =>
              `${p.displayName}(QQ:${p.userId})「${p.relationshipStage}·好感 ${p.effectiveAffinity}/100」`,
          )
          .join('、')}。`
      : ''

  return [
    personaHeader,
    `现在群里没人找你说话，你独自发呆时偶然回想起了「${params.groupName ?? '这个群'}」里的旧记忆：`,
    ...memoryLines,
    ...(participantLine ? [participantLine] : []),
    '',
    '数值标尺（0~100）：心情 50 为平静基准（<35 偏低/郁闷，65~80 开心，>80 雀跃少见）；发言兴致 50 为随缘基准（<35 懒得聊，>65 很想聊）。',
    `你当前在该群的心情为 ${params.currentView.groupMood}/100（${params.currentView.moodLabel}），发言兴趣为 ${params.currentView.groupInterest}/100（${params.currentView.interestLabel}）；全局心情为 ${params.currentView.globalMood}/100。`,
    '请以角色内心视角评估这段回忆对你心情与想不想去水群的兴致产生了怎样的真实波动（普通回忆 ±1~3，难忘/触动回忆 ±4~8，极强烈回忆才用 ±9~12），并**严格只输出一个 JSON 对象**：',
    `{"thought":"一句简短的内心感想(<=${MAX_LLM_THOUGHT_CHARS}字)","groupMoodDelta":0,"groupInterestDelta":0,"globalMoodDelta":0,"globalInterestDelta":0}`,
    `其中群内波动范围 -${LLM_REFLECTION_DELTA_BOUNDS.groupMood}~+${LLM_REFLECTION_DELTA_BOUNDS.groupMood}（兴趣 -${LLM_REFLECTION_DELTA_BOUNDS.groupInterest}~+${LLM_REFLECTION_DELTA_BOUNDS.groupInterest}），全局波动范围 -${LLM_REFLECTION_DELTA_BOUNDS.globalMood}~+${LLM_REFLECTION_DELTA_BOUNDS.globalMood}。`,
  ].join('\n')
}

async function reflectWithLlm(params: {
  executor: AgyExecutor
  reflectionModel: string
  memories: Array<{ memory: MemoryNode; clarity: 'vivid' | 'hazy' | 'dormant' }>
  currentView: EffectiveAffectView
  persona?: PersonaConfig
  groupName?: string
  participants?: ReflectionParticipantContext[]
  onWarn?: (message: string) => void
}): Promise<
  | {
      thought: string
      groupMoodDelta: number
      groupInterestDelta: number
      globalMoodDelta: number
      globalInterestDelta: number
    }
  | undefined
> {
  assertNonClaudeModel(params.reflectionModel, '离线记忆回顾模型')
  const prompt = buildReflectionPrompt(params)
  const llmResult = await params.executor.run({
    prompt,
    model: params.reflectionModel || undefined,
    enableWebSearch: false,
  })
  assertNonClaudeModel(llmResult.model, '离线记忆回顾实际返回模型')

  const parsed = parseFirstJsonObject(llmResult.text)
  if (!parsed) {
    params.onWarn?.('LLM memory reflection returned non-JSON payload, falling back to heuristic')
    return undefined
  }

  const thought =
    typeof parsed.thought === 'string'
      ? parsed.thought.trim().slice(0, MAX_LLM_THOUGHT_CHARS)
      : ''
  if (!thought) return undefined

  return {
    thought,
    groupMoodDelta: Number(parsed.groupMoodDelta) || 0,
    groupInterestDelta: Number(parsed.groupInterestDelta) || 0,
    globalMoodDelta: Number(parsed.globalMoodDelta) || 0,
    globalInterestDelta: Number(parsed.globalInterestDelta) || 0,
  }
}

/**
 * Evaluates a batch of sampled memories using `agy-cli` when `reflectionMode === 'llm'`
 * (falling back automatically to the local valence/arousal heuristic on error or malformed output).
 */
export async function evaluateMemoryReflection(params: {
  selectedMemories: WeightedReflectionMemory[]
  currentView: EffectiveAffectView
  scopeConfig: Readonly<AffectConfig>
  executor?: AgyExecutor
  persona?: PersonaConfig
  groupName?: string
  participants?: ReflectionParticipantContext[]
  onWarn?: (message: string, error?: unknown) => void
}): Promise<ReflectionEvaluation> {
  if (params.scopeConfig.reflectionMode === 'llm' && params.executor) {
    const llmResult = await reflectWithLlm({
      executor: params.executor,
      reflectionModel: params.scopeConfig.reflectionModel,
      memories: params.selectedMemories,
      currentView: params.currentView,
      persona: params.persona,
      groupName: params.groupName,
      participants: params.participants,
      onWarn: (message) => params.onWarn?.(message),
    }).catch((error) => {
      params.onWarn?.('LLM memory reflection failed, falling back to heuristic:', error)
      return undefined
    })

    if (llmResult) {
      return {
        modeUsed: 'llm',
        groupMoodDelta: clamp(
          llmResult.groupMoodDelta,
          -LLM_REFLECTION_DELTA_BOUNDS.groupMood,
          LLM_REFLECTION_DELTA_BOUNDS.groupMood,
        ),
        groupInterestDelta: clamp(
          llmResult.groupInterestDelta,
          -LLM_REFLECTION_DELTA_BOUNDS.groupInterest,
          LLM_REFLECTION_DELTA_BOUNDS.groupInterest,
        ),
        globalMoodDelta: clamp(
          llmResult.globalMoodDelta,
          -LLM_REFLECTION_DELTA_BOUNDS.globalMood,
          LLM_REFLECTION_DELTA_BOUNDS.globalMood,
        ),
        globalInterestDelta: clamp(
          llmResult.globalInterestDelta,
          -LLM_REFLECTION_DELTA_BOUNDS.globalInterest,
          LLM_REFLECTION_DELTA_BOUNDS.globalInterest,
        ),
        thought: llmResult.thought,
      }
    }
  }

  const heuristicResult = computeHeuristicMemoryReflection(
    params.selectedMemories,
    params.participants?.map((p) => p.effectiveAffinity),
  )
  return {
    modeUsed: 'heuristic',
    groupMoodDelta: heuristicResult.groupMoodDelta,
    groupInterestDelta: heuristicResult.groupInterestDelta,
    thought: heuristicResult.thought,
  }
}
