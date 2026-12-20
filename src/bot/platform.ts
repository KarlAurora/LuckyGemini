import { internalOf, type Bot, type LuckyLilliaInternal } from '@luckylillia/plugin-sdk'

/**
 * Subset of LLBot 9.0.12+ NTQQ native capability groups exposed on `bot.internal`.
 */
export interface NTQQNativeGroups {
  groups?: {
    sendGroupNudge?: (groupCode: number, targetUin: number) => Promise<unknown>
  }
  friends?: {
    sendFriendNudge?: (friendUin: number, isSelf?: boolean) => Promise<unknown>
  }
  messages?: {
    setGroupMsgReaction?: (
      groupCode: number,
      msgSeq: number,
      emojiId: string,
      isSet: boolean,
    ) => Promise<unknown>
    getForwardedMsgs?: (resId: string) => Promise<{ msgList?: unknown[] }>
  }
}

/**
 * Combined NTQQ / legacy LuckyLillia `bot.internal` surface supporting both LLBot 9.0.12+
 * (`platform: 'ntqq'`) and pre-9.0.12 (`platform: 'luckylillia'`).
 */
export type QQInternalApi = Partial<LuckyLilliaInternal> & NTQQNativeGroups

/**
 * Returns true when `platform` belongs to the NTQQ adapter (`ntqq` on LLBot >= 9.0.12,
 * or legacy `luckylillia` on older versions).
 */
export function isNTQQPlatform(platform: string | undefined): boolean {
  const normalized = String(platform ?? '')
    .trim()
    .toLowerCase()
  return normalized === 'ntqq' || normalized === 'luckylillia'
}

/**
 * Safely retrieves the NTQQ / OneBot-compatible `bot.internal` API across both
 * `platform === 'ntqq'` (LLBot >= 9.0.12) and legacy `platform === 'luckylillia'`.
 */
export function getQQInternal(bot: Bot): QQInternalApi | undefined {
  if (isNTQQPlatform(bot.platform)) {
    return bot.internal as QQInternalApi | undefined
  }
  return internalOf(bot, 'luckylillia') as QQInternalApi | undefined
}
