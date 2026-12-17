import type { Session } from '@luckylillia/plugin-sdk'
import type { Config } from '../config.js'
import { resolvePersonaAndStyleLayers } from '../persona/presets.js'
import type { LanguageStyleConfig, PersonaConfig, PersonaPreset } from '../persona/types.js'
import type { WorkspaceConfigManager } from '../workspace/config.js'
import type { OwnOutboundTracker } from './outbound-observer.js'

const GROUP_SCOPE_PREFIX = 'group:'

/**
 * Shared mutable plugin runtime state referenced by chat, event, command, and WebUI handlers.
 */
export interface ChatRuntimeState {
  config: Config
  filePresets: Map<string, PersonaPreset>
  workspaces?: WorkspaceConfigManager
  ownOutbound?: OwnOutboundTracker
}

/**
 * Checks whether a single group ID is permitted by `allowGroups` / `blockGroups`.
 */
export function isGroupAllowedByConfig(
  groupId: string | undefined,
  chatConfig: Pick<Config['chat'], 'allowGroups' | 'blockGroups'>,
): boolean {
  if (!groupId) return true
  if (chatConfig.blockGroups.includes(groupId)) return false
  return chatConfig.allowGroups.length === 0 || chatConfig.allowGroups.includes(groupId)
}

/**
 * Checks whether a group (identified by canonical and/or raw ID after alias resolution)
 * is permitted by `allowGroups` / `blockGroups`.
 *
 * Explicit block rules apply if either the canonical or raw ID is blocked; allow rules pass
 * if either ID is listed.
 */
export function isGroupAllowedForScope(
  canonicalGroupId: string | undefined,
  rawGroupId: string | undefined,
  chatConfig: Pick<Config['chat'], 'allowGroups' | 'blockGroups'>,
): boolean {
  const primaryGroupId = canonicalGroupId ?? rawGroupId
  if (!primaryGroupId) return true
  if (
    chatConfig.blockGroups.includes(primaryGroupId) ||
    (rawGroupId !== undefined && chatConfig.blockGroups.includes(rawGroupId))
  ) {
    return false
  }
  if (chatConfig.allowGroups.length === 0) return true
  return (
    chatConfig.allowGroups.includes(primaryGroupId) ||
    (rawGroupId !== undefined && chatConfig.allowGroups.includes(rawGroupId))
  )
}

/**
 * Extracts the canonical group ID from a resolved workspace scope ID, falling back to `rawGroupId`.
 */
export function extractCanonicalGroupId(
  scopeId: string,
  rawGroupId?: string,
): string | undefined {
  return scopeId.startsWith(GROUP_SCOPE_PREFIX)
    ? scopeId.slice(GROUP_SCOPE_PREFIX.length)
    : rawGroupId
}

/**
 * Checks whether the current bot platform and bot account ID are permitted by chat allow/block lists.
 */
export function isBotAllowedByConfig(
  session: Pick<Session, 'platform' | 'selfId' | 'bot'>,
  chatConfig: Pick<Config['chat'], 'allowPlatforms' | 'blockPlatforms' | 'allowBots' | 'blockBots'>,
): boolean {
  const platform = String(session.platform || session.bot?.platform || '').trim().toLowerCase()
  const selfId = String(session.selfId || session.bot?.selfId || '').trim()
  const sid = String(session.bot?.sid || (platform && selfId ? `${platform}:${selfId}` : '')).trim()

  const blockPlatforms = chatConfig.blockPlatforms
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  if (platform && blockPlatforms.includes(platform)) return false

  const allowPlatforms = chatConfig.allowPlatforms
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  if (allowPlatforms.length > 0 && (!platform || !allowPlatforms.includes(platform))) return false

  const blockBots = chatConfig.blockBots.map((entry) => entry.trim()).filter(Boolean)
  if (blockBots.length > 0 && (blockBots.includes(sid) || blockBots.includes(selfId))) return false

  const allowBots = chatConfig.allowBots.map((entry) => entry.trim()).filter(Boolean)
  if (allowBots.length > 0 && !allowBots.includes(sid) && !allowBots.includes(selfId)) return false

  return true
}

/**
 * Resolves the canonical workspace scope ID (`group:...`, `channel:...`, or `direct:...`) for a session.
 */
export function resolveSessionScopeId(
  session: Pick<Session, 'isDirect' | 'guildId' | 'channelId' | 'userId'>,
  runtime?: ChatRuntimeState,
): string {
  const rawScopeId =
    !session.isDirect && session.guildId
      ? `${GROUP_SCOPE_PREFIX}${session.guildId}`
      : !session.isDirect && session.channelId
        ? `channel:${session.channelId}`
        : `direct:${session.userId ?? session.channelId ?? 'unknown'}`
  return runtime?.workspaces ? runtime.workspaces.resolveCanonicalScopeId(rawScopeId) : rawScopeId
}

/**
 * Resolves a raw user ID (such as a QQ Official OpenID) to its canonical user ID via workspace aliases.
 */
export function resolveSessionUserId(userId: string, runtime?: ChatRuntimeState): string {
  return runtime?.workspaces ? runtime.workspaces.resolveCanonicalUserId(userId) : userId
}

/**
 * Resolves the effective persona and language style for `scopeId`, delegating to
 * `WorkspaceConfigManager` when present or `resolvePersonaAndStyleLayers` otherwise.
 */
export function resolveEffectivePersonaAndStyle(
  runtime: ChatRuntimeState,
  scopeId?: string,
): { persona: PersonaConfig; style: LanguageStyleConfig } {
  if (runtime.workspaces) {
    return runtime.workspaces.resolvePersonaAndStyle(scopeId)
  }
  return resolvePersonaAndStyleLayers({
    basePersona: runtime.config.persona,
    baseStyle: runtime.config.style,
    globalPersonaPresetId: runtime.config.persona.preset,
    globalStylePresetId: runtime.config.style.preset,
    filePresets: runtime.filePresets,
  })
}
