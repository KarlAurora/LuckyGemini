import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { describe, expect, it, vi } from 'vitest'
import type { AgyExecutor, AgyRunRequest } from '../src/agy/types.js'
import { executeBotPoke, executeBotReaction } from '../src/bot/actions.js'
import { buildMediaResolveFileId } from '../src/bot/chat-scan-pipeline.js'
import { parseNTFriendNudge, parseNTGroupNudge } from '../src/bot/events.js'
import { extractRichMessageContent } from '../src/bot/forward.js'
import { clearIdentityCache } from '../src/bot/identity.js'
import { getQQInternal, isNTQQPlatform } from '../src/bot/platform.js'
import * as LuckyGemini from '../src/index.js'
import { h } from '@luckylillia/plugin-sdk'

describe('LLBot 9.0.12+ NTQQ platform & nudge compatibility', () => {
  it('recognizes both ntqq and legacy luckylillia platforms in getQQInternal and executeBotPoke', async () => {
    expect(isNTQQPlatform('ntqq')).toBe(true)
    expect(isNTQQPlatform('luckylillia')).toBe(true)
    expect(isNTQQPlatform('qq')).toBe(false)

    const sendGroupNudge = vi.fn(async (): Promise<{ errorCode: number; errorMsg?: string }> => ({
      errorCode: 0,
    }))
    const sendFriendNudge = vi.fn(async () => ({ errorCode: 0 }))
    const groupPoke = vi.fn(async () => ({}))
    const setMsgEmojiLike = vi.fn(async () => ({}))
    const getImage = vi.fn(async () => ({ url: 'https://example.com/img.png' }))
    const getForwardMsg = vi.fn(async () => ({
      messages: [{ sender: { nickname: '小夏' }, message: 'NTQQ 合并转发测试' }],
    }))

    const ntqqBot: any = {
      platform: 'ntqq',
      selfId: '3485296518',
      internal: {
        groups: { sendGroupNudge },
        friends: { sendFriendNudge },
        groupPoke,
        setMsgEmojiLike,
        getImage,
        getForwardMsg,
      },
    }

    expect(getQQInternal(ntqqBot)).toBe(ntqqBot.internal)

    // Group poke prefers NTQQ native `internal.groups.sendGroupNudge`
    const groupOk = await executeBotPoke({
      bot: ntqqBot,
      userId: '1872581107',
      guildId: '595858270',
      isDirect: false,
    })
    expect(groupOk).toBe(true)
    expect(sendGroupNudge).toHaveBeenCalledWith(595858270, 1872581107)
    expect(groupPoke).not.toHaveBeenCalled()

    // Private poke prefers NTQQ native `internal.friends.sendFriendNudge`
    const friendOk = await executeBotPoke({
      bot: ntqqBot,
      userId: '1872581107',
      isDirect: true,
    })
    expect(friendOk).toBe(true)
    expect(sendFriendNudge).toHaveBeenCalledWith(1872581107, false)

    // Falls back to OneBot-compat `groupPoke` when native `sendGroupNudge` returns non-zero errorCode
    sendGroupNudge.mockResolvedValueOnce({ errorCode: -1, errorMsg: 'failed' })
    const fallbackOk = await executeBotPoke({
      bot: ntqqBot,
      userId: '1872581107',
      guildId: '595858270',
      isDirect: false,
    })
    expect(fallbackOk).toBe(true)
    expect(groupPoke).toHaveBeenCalledWith({ group_id: '595858270', user_id: '1872581107' })

    // Reaction, media file resolver, and merged forward reader all work on `platform: 'ntqq'`
    const reactionResult = await executeBotReaction({
      bot: ntqqBot,
      channelId: '595858270',
      messageId: 'msg-1',
      emojiInput: '点赞',
    })
    expect(reactionResult.isOk).toBe(true)
    expect(setMsgEmojiLike).toHaveBeenCalledWith({ message_id: 'msg-1', emoji_id: '76' })

    const resolver = buildMediaResolveFileId(ntqqBot)
    expect(resolver).toBeTypeOf('function')
    expect(await resolver!('img-1')).toEqual({ url: 'https://example.com/img.png' })

    const rich = await extractRichMessageContent({
      elements: h.parse('<forward id="fwd-ntqq"/>'),
      bot: ntqqBot,
      readForwardMessages: true,
    })
    expect(rich.forwardTranscript).toContain('小夏：NTQQ 合并转发测试')
  })

  it('parses nt/group-nudge and nt/friend-nudge payloads strictly for pokes targeting the bot', () => {
    const bot = { selfId: '3485296518' }

    const groupPoke = parseNTGroupNudge(
      {
        groupCode: 595858270,
        senderUin: 1872581107,
        receiverUin: 3485296518,
        displayAction: '拍了拍',
        displaySuffix: '的小脑袋',
      },
      bot,
    )
    expect(groupPoke).toEqual({
      actorId: '1872581107',
      actorName: '1872581107',
      actorUserNick: '',
      actorGroupNick: '',
      guildId: '595858270',
      channelId: '595858270',
      isDirect: false,
      actionText: '拍了拍你 的小脑袋',
    })

    // Poking another member or bot poking itself is ignored
    expect(
      parseNTGroupNudge({ groupCode: 595858270, senderUin: 1872581107, receiverUin: 10002 }, bot),
    ).toBeUndefined()
    expect(
      parseNTGroupNudge({ groupCode: 595858270, senderUin: 3485296518, receiverUin: 3485296518 }, bot),
    ).toBeUndefined()

    const friendPoke = parseNTFriendNudge(
      {
        uin: 1872581107,
        isSelfSend: false,
        isSelfReceive: true,
        displayAction: '',
        displaySuffix: '',
      },
      bot,
    )
    expect(friendPoke).toEqual({
      actorId: '1872581107',
      actorName: '1872581107',
      actorUserNick: '',
      actorGroupNick: '',
      guildId: undefined,
      channelId: 'private:1872581107',
      isDirect: true,
      actionText: '戳了戳你',
    })

    expect(
      parseNTFriendNudge({ uin: 1872581107, isSelfSend: true, isSelfReceive: false }, bot),
    ).toBeUndefined()
    expect(
      parseNTFriendNudge({ uin: 1872581107, isSelfSend: false, isSelfReceive: false }, bot),
    ).toBeUndefined()
  })

  it('responds to native Cordis nt/group-nudge and nt/friend-nudge events on platform=ntqq, enriches identity, pokes back, and deduplicates cross-source events', async () => {
    clearIdentityCache()
    const app = await createTestApp()
    const capturedRequests: AgyRunRequest[] = []
    let nextReply = '唔哇别戳啦！[[poke]]'

    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedRequests.push(req)
        return {
          text: nextReply,
          model: 'gemini-4-neon-medium',
          durationMs: 10,
          raw: {},
        }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const config = LuckyGemini.Config({
      chat: {
        passiveReplyProbability: 0,
        cooldownMs: 0,
        pokeCooldownMs: 0,
        multiBubbleDelayMs: 0,
        respondToPoke: true,
      },
      memory: {
        enabled: true,
        extractionMode: 'heuristic',
        consolidateThreshold: 50,
      },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor: mockExecutor }))
    await new Promise((r) => setTimeout(r, 60))

    const sendGroupNudge = vi.fn(async (): Promise<{ errorCode: number; errorMsg?: string }> => ({
      errorCode: 0,
    }))
    const sendFriendNudge = vi.fn(async () => ({ errorCode: 0 }))
    const getGroupMemberInfo = vi.fn(async () => ({
      nickname: '月歌本体',
      card: '叶月歌',
    }))
    const getStrangerInfo = vi.fn(async () => ({
      nickname: '私聊好友阿明',
    }))

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      features: ['message.face'],
      internal: {
        groups: { sendGroupNudge },
        friends: { sendFriendNudge },
        getGroupMemberInfo,
        getStrangerInfo,
      } as any,
    })

    // 1. Poking another user in the group should be ignored
    await (app.ctx as unknown as { parallel: (e: string, d: unknown) => Promise<void> }).parallel(
      'nt/group-nudge',
      {
        groupCode: 595858270,
        senderUin: 1872581107,
        receiverUin: 999999999,
        displayAction: '戳了戳',
        displaySuffix: '',
      },
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(capturedRequests.length).toBe(0)

    // 2. Group poke targeting the bot via `nt/group-nudge`
    await (app.ctx as unknown as { parallel: (e: string, d: unknown) => Promise<void> }).parallel(
      'nt/group-nudge',
      {
        groupCode: 595858270,
        senderUin: 1872581107,
        receiverUin: 3485296518,
        displayAction: '戳了戳',
        displaySuffix: '的脸颊',
      },
    )
    await new Promise((r) => setTimeout(r, 80))

    expect(capturedRequests.length).toBe(1)
    expect(getGroupMemberInfo).toHaveBeenCalledWith({
      group_id: '595858270',
      user_id: '1872581107',
      no_cache: false,
    })
    expect(capturedRequests[0].prompt).toContain('叶月歌')
    expect(capturedRequests[0].prompt).toContain('戳了戳你 的脸颊')
    expect(sendGroupNudge).toHaveBeenCalledWith(595858270, 1872581107)
    expect(bot.sent.some((m) => m.channelId === '595858270' && m.content.includes('唔哇别戳啦'))).toBe(
      true,
    )

    // 3. Immediately emitting the same poke via `bot/event` should be deduplicated
    await bot.emit('internal', {
      _type: 'qq/poke',
      _data: {
        notice_type: 'notify',
        sub_type: 'poke',
        group_id: '595858270',
        user_id: '1872581107',
        target_id: '3485296518',
        action: '戳了戳',
      },
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(capturedRequests.length).toBe(1)

    // 4. Private poke targeting the bot via `nt/friend-nudge`
    nextReply = '私聊也要戳我嘛 [[poke]]'
    await (app.ctx as unknown as { parallel: (e: string, d: unknown) => Promise<void> }).parallel(
      'nt/friend-nudge',
      {
        uin: 20002,
        isSelfSend: false,
        isSelfReceive: true,
        displayAction: '拍了拍',
        displaySuffix: '',
      },
    )
    await new Promise((r) => setTimeout(r, 80))

    expect(capturedRequests.length).toBe(2)
    expect(getStrangerInfo).toHaveBeenCalledWith({ user_id: '20002', no_cache: false })
    expect(capturedRequests[1].prompt).toContain('私聊好友阿明')
    expect(sendFriendNudge).toHaveBeenCalledWith(20002, false)
    expect(
      bot.sent.some((m) => m.channelId === 'private:20002' && m.content.includes('私聊也要戳我嘛')),
    ).toBe(true)

    await app.dispose()
  })
})
