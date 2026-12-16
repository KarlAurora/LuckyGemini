import type { Bot, Session } from '@luckylillia/plugin-sdk'
import type { UserIdentity, WorkingMessage } from '../memory/types.js'
import { setBoundedMapEntry, unwrapOneBotPayload } from '../utils/collections.js'
import { MS_PER_MINUTE } from '../utils/math.js'
import { getQQInternal } from './platform.js'

const IDENTITY_CACHE_TTL_MS = 5 * MS_PER_MINUTE
const MAX_IDENTITY_CACHE_SIZE = 500
const DEFAULT_MEMBER_DISPLAY_NAME = '群友'
const DIRECT_CACHE_KEY_PREFIX = '__direct__'
const LEADING_AT_REGEX = /^@/
const USER_ID_PREFIX_REGEX = /^(?:qq|uid|user_id|userid|user|uin)\s*[:：]\s*/i
const IDENTITY_NEWLINE_REGEX = /[\r\n]+/g
const IDENTITY_CONTROL_TAG_REGEX = /\[\[[^\]]*\]\]/g

interface CachedIdentityEntry {
  identity: UserIdentity
  updatedAt: number
  /** Records that a remote guild member lookup already ran for this scope (negative cache for empty group card). */
  hasAttemptedGroupLookup?: boolean
}

const identityCache = new Map<string, CachedIdentityEntry>()

/**
 * Clears the in-memory session identity cache (primarily used by tests and reloads).
 */
export function clearIdentityCache(): void {
  identityCache.clear()
}

/**
 * Normalizes an arbitrary identity field value into a single-line trimmed string
 * with inline `[[...]]` control directives stripped (empty string for nullish values).
 */
export function cleanIdentityString(value: unknown): string {
  if (value === undefined || value === null) return ''
  return String(value)
    .replace(IDENTITY_NEWLINE_REGEX, ' ')
    .replace(IDENTITY_CONTROL_TAG_REGEX, '')
    .trim()
}

/**
 * Returns true if at least one of `userId`, `userNick`, or `groupNick` is non-empty.
 */
export function hasAnyIdentityField(identity?: Partial<UserIdentity> | null): boolean {
  if (!identity) return false
  return Boolean(
    cleanIdentityString(identity.userId) ||
      cleanIdentityString(identity.userNick) ||
      cleanIdentityString(identity.groupNick),
  )
}

/**
 * Strips accidental LLM/display prefixes like `QQ:`, `uid:`, `user:`, `@` from a candidate user ID.
 */
export function stripUserIdPrefix(rawUserId: string): string {
  return rawUserId
    .trim()
    .replace(LEADING_AT_REGEX, '')
    .replace(USER_ID_PREFIX_REGEX, '')
    .trim()
}

/**
 * Preferred human-readable display name for UI / natural dialogue / `{{user}}` macro.
 * Never use this as a persistent identifier — always use `userId` (QQ号) for identity.
 */
export function getPreferredDisplayName(
  identity: Partial<UserIdentity>,
  fallback = DEFAULT_MEMBER_DISPLAY_NAME,
): string {
  return (
    cleanIdentityString(identity.groupNick) ||
    cleanIdentityString(identity.userNick) ||
    cleanIdentityString(identity.userId) ||
    fallback
  )
}

/**
 * Formats a triple identity tag preserving QQ号 - 用户昵称 - 群昵称 (empty fields left blank).
 */
export function formatTripleIdentityTag(identity: Partial<UserIdentity>): string {
  const userId = cleanIdentityString(identity.userId)
  const userNick = cleanIdentityString(identity.userNick)
  const groupNick = cleanIdentityString(identity.groupNick)
  return `[QQ:${userId} | 用户昵称:${userNick} | 群昵称:${groupNick}]`
}

/**
 * Formats a speaker header for chat transcripts (e.g. `摸鱼大王 [QQ:10001 | 用户昵称:星辰 | 群昵称:摸鱼大王]`).
 */
export function formatSpeakerWithIdentity(
  identity: Partial<UserIdentity>,
  fallbackName?: string,
): string {
  const displayName = getPreferredDisplayName(identity, fallbackName || undefined)
  return `${displayName} ${formatTripleIdentityTag(identity)}`
}

/**
 * Extracts triple identity from a stored `WorkingMessage` (with clean backward compatibility
 * for older records that only stored `userId` and `userName`).
 */
export function extractWorkingMessageIdentity(
  message: Pick<WorkingMessage, 'userId' | 'userName' | 'userNick' | 'groupNick'>,
): UserIdentity {
  const userId = cleanIdentityString(message.userId)
  if (message.userNick !== undefined || message.groupNick !== undefined) {
    return {
      userId,
      userNick: cleanIdentityString(message.userNick),
      groupNick: cleanIdentityString(message.groupNick),
    }
  }
  const fallbackNick = cleanIdentityString(message.userName)
  return {
    userId,
    userNick: fallbackNick && fallbackNick !== userId ? fallbackNick : '',
    groupNick: '',
  }
}

function extractRawSessionSender(session: Session): {
  rawData?: Record<string, any>
  rawSender?: Record<string, any>
} {
  const sessionEvent = session.event
  const rawData =
    sessionEvent._data && typeof sessionEvent._data === 'object'
      ? (sessionEvent._data as Record<string, any>)
      : undefined
  const rawSender =
    rawData?.sender && typeof rawData.sender === 'object'
      ? (rawData.sender as Record<string, any>)
      : undefined
  return { rawData, rawSender }
}

function extractSessionIdentity(session: Session, canonicalUserId?: string): UserIdentity {
  const sessionEvent = session.event
  const { rawData, rawSender } = extractRawSessionSender(session)

  const userId = cleanIdentityString(
    canonicalUserId ??
      session.userId ??
      sessionEvent.user?.id ??
      sessionEvent.member?.user?.id ??
      rawSender?.user_id ??
      rawData?.user_id,
  )

  const userNick = cleanIdentityString(
    rawSender?.nickname ??
      sessionEvent.user?.name ??
      sessionEvent.member?.user?.name ??
      sessionEvent.user?.nick ??
      sessionEvent.member?.user?.nick ??
      sessionEvent.operator?.name ??
      sessionEvent.operator?.nick,
  )

  const groupNick = session.isDirect
    ? ''
    : cleanIdentityString(rawSender?.card ?? sessionEvent.member?.nick)

  return { userId, userNick, groupNick }
}

function makeCacheKey(guildId: string | undefined, userId: string): string {
  return `${guildId ?? DIRECT_CACHE_KEY_PREFIX}::${userId}`
}

function rememberCachedIdentity(
  guildId: string | undefined,
  identity: UserIdentity,
  nowMs = Date.now(),
  hasAttemptedGroupLookup = false,
): void {
  if (!identity.userId) return
  const key = makeCacheKey(guildId, identity.userId)
  const existing = identityCache.get(key)
  setBoundedMapEntry(
    identityCache,
    key,
    {
      identity: {
        userId: identity.userId,
        userNick: identity.userNick,
        groupNick: guildId ? identity.groupNick : '',
      },
      updatedAt: nowMs,
      hasAttemptedGroupLookup: hasAttemptedGroupLookup || existing?.hasAttemptedGroupLookup || false,
    },
    MAX_IDENTITY_CACHE_SIZE,
  )
}

function getCachedIdentityEntry(
  guildId: string | undefined,
  userId: string,
  nowMs = Date.now(),
): CachedIdentityEntry | undefined {
  if (!userId) return undefined
  const key = makeCacheKey(guildId, userId)
  const entry = identityCache.get(key)
  if (!entry) return undefined
  if (nowMs - entry.updatedAt > IDENTITY_CACHE_TTL_MS) {
    identityCache.delete(key)
    return undefined
  }
  return entry
}

/**
 * Reads a non-expired cached `UserIdentity` for `(guildId, userId)`.
 */
export function getCachedIdentity(
  guildId: string | undefined,
  userId: string,
  nowMs = Date.now(),
): UserIdentity | undefined {
  return getCachedIdentityEntry(guildId, userId, nowMs)?.identity
}

async function lookupRemoteUserIdentity(params: {
  bot: Bot
  guildId?: string
  rawUserId: string
  userNick: string
  groupNick: string
  hasExplicitEmptyGroupNick: boolean
}): Promise<{ userNick: string; groupNick: string }> {
  const { bot, guildId, rawUserId, hasExplicitEmptyGroupNick } = params
  let { userNick, groupNick } = params
  const internal = getQQInternal(bot)

  const isMissingGroupNick = () => Boolean(guildId) && !groupNick && !hasExplicitEmptyGroupNick

  // Probe remote sources sequentially until missing fields are satisfied so a failed or
  // partial OneBot response still falls back to Satori / stranger lookups.
  if (guildId && (!userNick || isMissingGroupNick()) && internal?.getGroupMemberInfo) {
    try {
      const response = await internal.getGroupMemberInfo({
        group_id: guildId,
        user_id: rawUserId,
        no_cache: false,
      })
      const payload = unwrapOneBotPayload(response) as Record<string, unknown> | undefined
      if (!userNick) userNick = cleanIdentityString(payload?.nickname)
      if (!groupNick) groupNick = cleanIdentityString(payload?.card)
    } catch {
      // Fall through to Satori member lookup
    }
  }

  if (guildId && (!userNick || isMissingGroupNick()) && bot.getGuildMember) {
    try {
      const member = await bot.getGuildMember(guildId, rawUserId)
      if (!userNick) userNick = cleanIdentityString(member?.user?.name ?? member?.user?.nick)
      if (!groupNick) groupNick = cleanIdentityString(member?.nick)
    } catch {
      // Fall through to stranger/user lookup
    }
  }

  if (!userNick && internal?.getStrangerInfo) {
    try {
      const response = await internal.getStrangerInfo({ user_id: rawUserId, no_cache: false })
      const payload = unwrapOneBotPayload(response) as Record<string, unknown> | undefined
      userNick = cleanIdentityString(payload?.nickname)
    } catch {
      // Fall through to Satori user lookup
    }
  }

  if (!userNick && bot.getUser) {
    try {
      const user = await bot.getUser(rawUserId)
      userNick = cleanIdentityString(user?.name ?? user?.nick)
    } catch {
      // Unobtainable userNick remains empty
    }
  }

  return { userNick, groupNick }
}

/**
 * Resolves triple identity for a user from a `Bot` handle (used by non-session events
 * such as NTQQ `nt/group-nudge` / `nt/friend-nudge` that only carry raw QQ UINs).
 * Never throws; any unobtainable field stays `""`.
 */
export async function resolveBotUserIdentity(params: {
  bot: Bot
  guildId?: string
  rawUserId: string
  canonicalUserId?: string
  userNick?: string
  groupNick?: string
  allowRemoteLookup?: boolean
  nowMs?: number
}): Promise<UserIdentity> {
  const nowMs = params.nowMs ?? Date.now()
  const userId = cleanIdentityString(params.canonicalUserId ?? params.rawUserId)
  if (!userId) return { userId: '', userNick: '', groupNick: '' }

  const guildId = params.guildId ? cleanIdentityString(params.guildId) || undefined : undefined
  const cachedEntry = getCachedIdentityEntry(guildId, userId, nowMs)
  const cached = cachedEntry?.identity
  let userNick = cleanIdentityString(params.userNick) || cached?.userNick || ''
  let groupNick = guildId ? cleanIdentityString(params.groupNick) || cached?.groupNick || '' : ''

  // Respect negative cache: if a remote lookup already ran for this guild member within TTL
  // (e.g. a member who simply has no group card), do not hammer remote RPCs on every poke.
  const hasAttemptedGroupLookup = Boolean(cachedEntry?.hasAttemptedGroupLookup)
  const needsGroupLookup = Boolean(guildId) && !groupNick && !hasAttemptedGroupLookup
  const shouldLookupRemote =
    params.allowRemoteLookup !== false && (!userNick || needsGroupLookup)
  if (shouldLookupRemote) {
    const lookedUp = await lookupRemoteUserIdentity({
      bot: params.bot,
      guildId,
      rawUserId: cleanIdentityString(params.rawUserId) || userId,
      userNick,
      groupNick,
      hasExplicitEmptyGroupNick: false,
    })
    userNick = lookedUp.userNick
    groupNick = lookedUp.groupNick
  }

  const resolved: UserIdentity = { userId, userNick, groupNick }
  rememberCachedIdentity(
    guildId,
    resolved,
    nowMs,
    Boolean(guildId) && (shouldLookupRemote || hasAttemptedGroupLookup),
  )
  return resolved
}

/**
 * Resolves triple identity for a session, enriching missing `userNick` / `groupNick`
 * from short-TTL cache or optional OneBot/Satori member lookup when available.
 * Never throws; any unobtainable field stays `""`.
 */
export async function resolveSessionIdentity(
  session: Session,
  canonicalUserId?: string,
  options: { allowRemoteLookup?: boolean; nowMs?: number } = {},
): Promise<UserIdentity> {
  const nowMs = options.nowMs ?? Date.now()
  const baseIdentity = extractSessionIdentity(session, canonicalUserId)
  const guildId = session.isDirect ? undefined : session.guildId

  if (!baseIdentity.userId) return baseIdentity

  const { rawSender } = extractRawSessionSender(session)
  const hasExplicitEmptyGroupNick =
    Boolean(guildId) &&
    !baseIdentity.groupNick &&
    ((rawSender !== undefined && 'card' in rawSender) ||
      (session.event.member !== undefined && 'nick' in session.event.member))

  const cachedEntry = getCachedIdentityEntry(guildId, baseIdentity.userId, nowMs)
  const cached = cachedEntry?.identity
  const hasAttemptedGroupLookup = Boolean(cachedEntry?.hasAttemptedGroupLookup)

  let userNick = baseIdentity.userNick || cached?.userNick || ''
  // Keep cached `groupNick` even when a member changes their global QQ `userNick`;
  // only clear it when the incoming platform payload explicitly carries an empty group card.
  let groupNick = !guildId
    ? ''
    : baseIdentity.groupNick || (hasExplicitEmptyGroupNick ? '' : cached?.groupNick || '')

  const needsGroupLookup = Boolean(guildId) && !groupNick && !hasExplicitEmptyGroupNick && !hasAttemptedGroupLookup
  const shouldLookupRemote =
    options.allowRemoteLookup !== false && (!userNick || needsGroupLookup)

  if (shouldLookupRemote) {
    const lookedUp = await lookupRemoteUserIdentity({
      bot: session.bot,
      guildId,
      rawUserId: cleanIdentityString(session.userId ?? baseIdentity.userId),
      userNick,
      groupNick,
      hasExplicitEmptyGroupNick,
    })
    userNick = lookedUp.userNick
    groupNick = lookedUp.groupNick
  }

  const resolved: UserIdentity = {
    userId: baseIdentity.userId,
    userNick,
    groupNick,
  }
  rememberCachedIdentity(
    guildId,
    resolved,
    nowMs,
    Boolean(guildId) && (shouldLookupRemote || hasExplicitEmptyGroupNick || hasAttemptedGroupLookup),
  )
  return resolved
}

function collectIdentityKeywords(
  identities: Array<Partial<UserIdentity> | undefined>,
  extraNames: Array<string | undefined> = [],
): string[] {
  const seen = new Set<string>()
  const keywords: string[] = []
  const pushKeyword = (token?: string) => {
    const trimmed = cleanIdentityString(token)
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    keywords.push(trimmed)
  }

  for (const identity of identities) {
    if (!identity) continue
    const userId = cleanIdentityString(identity.userId)
    if (userId) {
      pushKeyword(`QQ:${userId}`)
      pushKeyword(userId)
    }
    pushKeyword(identity.userNick)
    pushKeyword(identity.groupNick)
  }
  for (const name of extraNames) {
    pushKeyword(name)
  }
  return keywords
}

/**
 * Builds the Lorebook scan haystack line for a single message, ensuring that:
 * - The message's QQ号, 用户昵称, 群昵称
 * - Quoted message's QQ号, 用户昵称, 群昵称
 * - Merged forward senders' QQ号, 用户昵称, 群昵称
 * - Mentioned `@` targets' QQ号 / 名称
 * - Message content
 * can ALL trigger Lorebook entries as keywords while preserving 1-message-per-entry `scanDepth`.
 */
export function formatMessageForLoreScan(
  message: Pick<
    WorkingMessage,
    | 'userId'
    | 'userName'
    | 'userNick'
    | 'groupNick'
    | 'content'
    | 'isBot'
    | 'replyToUser'
    | 'replyToIdentity'
    | 'forwardIdentities'
    | 'mentionedIdentities'
  >,
): string {
  if (message.isBot) return message.content
  const senderIdentity = extractWorkingMessageIdentity(message)
  const keywords = collectIdentityKeywords(
    [
      senderIdentity,
      message.replyToIdentity,
      ...(message.forwardIdentities ?? []),
      ...(message.mentionedIdentities ?? []),
    ],
    [message.userName, message.replyToUser],
  )
  return keywords.length > 0 ? `${keywords.join(' ')} ${message.content}`.trim() : message.content
}
