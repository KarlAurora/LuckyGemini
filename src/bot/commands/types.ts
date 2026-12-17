import { h, type CommandConfig, type Context, type Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../../agy/types.js'
import type { LorebookEngine } from '../../lorebook/engine.js'
import type { BilibiliVideoCache } from '../../media/bilibili.js'
import type { GroupMemoryManager } from '../../memory/manager.js'
import type { AgyAiProviderService } from '../../provider/service.js'
import { clamp } from '../../utils/math.js'
import type { WorkspaceConfigManager } from '../../workspace/config.js'
import type { AffectManager, MemoryReflectionResult } from '../affect.js'
import type { GroupChatHandler, ScanOutcome } from '../chat-handler.js'
import type { BotEventHandler } from '../events.js'
import type { GroupPresenceManager } from '../presence.js'
import {
  extractCanonicalGroupId,
  isBotAllowedByConfig,
  isGroupAllowedForScope,
  resolveSessionScopeId,
  resolveSessionUserId,
  type ChatRuntimeState,
} from '../session-scope.js'
import type { StickerManager } from '../stickers.js'

const TRUTHY_BOOL_STRINGS = new Set(['on', 'true', '1', 'yes', '开', '开启'])
const FALSY_BOOL_STRINGS = new Set(['off', 'false', '0', 'no', '关', '关闭'])
const WHITESPACE_SPLIT_REGEX = /\s+/

/** Dependencies required to register `/lg` administrative and diagnostic commands. */
export interface LuckyGeminiCommandDeps {
  ctx: Context
  runtime: ChatRuntimeState
  driver: AgyExecutor
  provider: AgyAiProviderService
  lorebook: LorebookEngine
  memory: GroupMemoryManager
  stickers?: StickerManager
  bilibiliCache?: BilibiliVideoCache
  presence?: GroupPresenceManager
  affect?: AffectManager
  workspaces?: WorkspaceConfigManager
  getChatHandler?: () => Pick<GroupChatHandler, 'clearScopeCaches'> | undefined
  getEventHandler?: () => Pick<BotEventHandler, 'clearScopeCaches'> | undefined
  triggerLurkScan?: (scopeId: string) => Promise<ScanOutcome>
  triggerReflection?: (scopeId: string) => Promise<MemoryReflectionResult>
  getDataDir?: () => Promise<string>
  reloadAssets: () => Promise<{ presets: number; lorebooks: number }>
}

/** Normalized invocation context passed to every `/lg` subcommand handler. */
export interface CommandContext {
  deps: LuckyGeminiCommandDeps
  session: Session
  scopeId: string
  argText: string
}

/** Handler signature for `/lg` subcommands. */
export type SubcommandHandler = (context: CommandContext) => Promise<string> | string

/** Declarative registration entry for a `/lg` command. */
export interface GuardedCommandSpec {
  def: string
  description: string
  config: CommandConfig
  aliases?: string[]
  handler: SubcommandHandler
}

/** Parses common truthy/falsy flag strings (`on`/`off`/`开`/`关`/`1`/`0`). */
export function parseBooleanFlag(rawValue?: string): boolean | undefined {
  if (!rawValue) return undefined
  const lower = rawValue.toLowerCase()
  if (TRUTHY_BOOL_STRINGS.has(lower)) return true
  if (FALSY_BOOL_STRINGS.has(lower)) return false
  return undefined
}

/** Parses a 0..1 (or 0..100%) probability value clamped to `[minValue, 1]`. */
export function parseProbabilityInput(rawValue: string, minValue: number): number | undefined {
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue)) return undefined
  const normalized = numericValue > 1 ? numericValue / 100 : numericValue
  return clamp(normalized, minValue, 1)
}

/** Parses a rounded integer value floored at `minValue`. */
export function parseIntegerInput(rawValue: string, minValue: number): number | undefined {
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue)) return undefined
  return Math.max(minValue, Math.round(numericValue))
}

/** Parses a finite number clamped to `[minValue, maxValue]`. */
export function parseClampedNumber(
  rawValue: string,
  minValue: number,
  maxValue: number,
): number | undefined {
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue)) return undefined
  return clamp(numericValue, minValue, maxValue)
}

/** Splits an argument string into lowercase operation token, all tokens, and remaining text. */
export function parseSubcommandArgs(
  argText: string,
  defaultOperation: string,
): { operation: string; tokens: string[]; restText: string } {
  const tokens = argText.trim().split(WHITESPACE_SPLIT_REGEX).filter(Boolean)
  const operation = (tokens[0] || defaultOperation).toLowerCase()
  const restText = tokens.slice(1).join(' ').trim()
  return { operation, tokens, restText }
}

/** Resolves the session sender's canonical user ID via workspace aliases. */
export function getCanonicalUserId(session: Session, runtime: ChatRuntimeState): string {
  return session.userId ? resolveSessionUserId(session.userId, runtime) : ''
}

/** Formats a signed numeric delta (e.g. `+3.5` or `-2`). */
export function formatSignedDelta(delta: number): string {
  return `${delta >= 0 ? '+' : ''}${delta}`
}

function decodePlainCommandArg(raw?: string): string {
  if (!raw) return ''
  try {
    return h
      .parse(raw)
      .map((element) => {
        if (element.type === 'text') return String(element.attrs?.content ?? '')
        if (element.type === 'at' && element.attrs?.id) return `@${String(element.attrs.id)}`
        return element.toString(true)
      })
      .join('')
      .trim()
  } catch {
    return raw.trim()
  }
}

function isCommandSessionAllowed(
  session: Session,
  scopeId: string,
  deps: LuckyGeminiCommandDeps,
): boolean {
  const chatCfg = deps.runtime.config.chat
  if (!isBotAllowedByConfig(session, chatCfg)) return false
  if (session.isDirect) return true
  const rawGroupId = session.guildId || session.channelId
  const canonicalGroupId = extractCanonicalGroupId(scopeId, rawGroupId)
  return isGroupAllowedForScope(canonicalGroupId, rawGroupId, chatCfg)
}

/** Registers a single `/lg` command guarded by bot/group allow-lists and safe `h.text` wrapping. */
export function registerGuardedCommand(
  deps: LuckyGeminiCommandDeps,
  spec: GuardedCommandSpec,
): void {
  const cmd = deps.ctx.command(spec.def, spec.description, spec.config)
  if (spec.aliases?.length) {
    cmd.alias(...spec.aliases)
  }
  cmd.action(async ({ session }, rawArg?: string) => {
    const scopeId = resolveSessionScopeId(session, deps.runtime)
    if (!isCommandSessionAllowed(session, scopeId, deps)) {
      return undefined
    }
    const argText = decodePlainCommandArg(typeof rawArg === 'string' ? rawArg : '')
    const output = await spec.handler({ deps, session, scopeId, argText })
    if (!output) return undefined
    // Always wrap string replies in `h.text(...)` so Satori never XML-parses user-controlled text.
    const replyElement = h.text(output)
    deps.runtime.ownOutbound?.mark(replyElement)
    return replyElement
  })
}
