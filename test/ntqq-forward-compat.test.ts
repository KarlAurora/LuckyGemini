import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { h } from '@luckylillia/plugin-sdk'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgyExecutor, AgyRunRequest } from '../src/agy/types.js'
import { extractRichMessageContent } from '../src/bot/forward.js'
import {
  encodeNTQQMessageId,
  extractMultiForwardXmlPreview,
  extractNTMultiForwardNodes,
  hasSatoriDecodableElements,
} from '../src/bot/nt-forward.js'
import * as LuckyGemini from '../src/index.js'

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

const SAMPLE_FORWARD_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<msg serviceID="35" templateID="1" action="viewMultiMsg" brief="[聊天记录]" m_resid="res-xml-001" m_fileName="MultiMsg" tSum="2">
  <item layout="1">
    <title size="34">群聊的聊天记录</title>
    <title size="26">阿明: 周六去露营吗</title>
    <title size="26">小雪: [图片]</title>
    <summary size="26">查看2条转发消息</summary>
  </item>
</msg>`

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

function createMockExecutor(replyFactory: (req: AgyRunRequest, index: number) => string) {
  const capturedRequests: AgyRunRequest[] = []
  const executor: AgyExecutor = {
    async run(req) {
      const index = capturedRequests.length
      capturedRequests.push(req)
      return {
        text: replyFactory(req, index),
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
  return { executor, capturedRequests }
}

describe('NTQQ merged forward helpers, cards, and native fallback', () => {
  it('parses NTQQ multiForwardMsgElement XML, detects Satori-decodable siblings, and encodes message IDs', () => {
    expect(encodeNTQQMessageId(2, '595858270', 157421)).toBe('2|595858270|157421')
    expect(encodeNTQQMessageId(1, 'u_abc', 42)).toBe('1|u_abc|42')

    const xmlInfo = extractMultiForwardXmlPreview(SAMPLE_FORWARD_XML)
    expect(xmlInfo.resId).toBe('res-xml-001')
    expect(xmlInfo.fileName).toBe('MultiMsg')
    expect(xmlInfo.preview).toContain('群聊的聊天记录')
    expect(xmlInfo.preview).toContain('阿明: 周六去露营吗')

    const standaloneElements = [
      {
        elementType: 16,
        multiForwardMsgElement: {
          resId: '',
          fileName: '',
          xmlContent: SAMPLE_FORWARD_XML,
        },
      },
    ]
    expect(hasSatoriDecodableElements(standaloneElements)).toBe(false)
    const nodes = extractNTMultiForwardNodes(standaloneElements)
    expect(nodes).toHaveLength(1)
    expect(nodes[0].type).toBe('forward')
    expect(nodes[0].attrs.id).toBe('res-xml-001')
    expect(nodes[0].attrs.preview).toContain('阿明: 周六去露营吗')

    expect(
      hasSatoriDecodableElements([
        ...standaloneElements,
        { elementType: 1, textElement: { atType: 0, content: '看看这个' } },
      ]),
    ).toBe(true)
  })

  it('unpacks com.tencent.multimsg <ntqq:ark> cards, <xml serviceID="35"> cards, and falls back to preview when RPC fails', async () => {
    const getForwardMsg = vi.fn(async ({ id }: { id: string }) => {
      if (id === 'res-ark-1' || id === 'res-xml-001') {
        return {
          messages: [
            {
              sender: { user_id: '10001', nickname: '阿明' },
              time: 1700000000,
              content: [
                { type: 'text', data: { text: '转发里的关键决定：明天九点集合' } },
                { type: 'image', data: { url: TINY_PNG_DATA_URL, summary: '集合地图' } },
              ],
            },
          ],
        }
      }
      throw new Error('forward archive expired')
    })

    const mockBot = {
      platform: 'ntqq',
      selfId: '3485296518',
      internal: { getForwardMsg },
    } as any

    const multimsgArkJson = JSON.stringify({
      app: 'com.tencent.multimsg',
      config: { autosize: 1, forward: 1, round: 1, type: 'normal', width: 300 },
      desc: '[聊天记录]',
      extra: JSON.stringify({ filename: 'uuid-ark-1', tsum: 2 }),
      meta: {
        detail: {
          news: [{ text: '阿明: 转发里的关键决定' }, { text: '小雪: 收到' }],
          resid: 'res-ark-1',
          source: '群聊的聊天记录',
          summary: '查看2条转发消息',
        },
      },
      prompt: '[聊天记录]',
      view: 'contact',
    })

    const extractedArk = await extractRichMessageContent({
      elements: [h('ntqq:ark', { data: multimsgArkJson }, [h.text('[聊天记录]')])],
      bot: mockBot,
      readForwardMessages: true,
    })
    expect(getForwardMsg).toHaveBeenCalledWith({ id: 'res-ark-1', message_id: 'res-ark-1' })
    expect(extractedArk.forwardMessageCount).toBe(1)
    expect(extractedArk.forwardTranscript).toContain('转发里的关键决定：明天九点集合')
    expect(extractedArk.media).toHaveLength(1)

    const extractedXml = await extractRichMessageContent({
      elements: [h('xml', { data: SAMPLE_FORWARD_XML })],
      bot: mockBot,
      readForwardMessages: true,
    })
    expect(extractedXml.forwardMessageCount).toBe(1)
    expect(extractedXml.forwardTranscript).toContain('转发里的关键决定：明天九点集合')

    // Expired forward archive -> retains human-readable preview instead of losing all context
    const expiredArkJson = multimsgArkJson.replace('res-ark-1', 'res-expired-404')
    const extractedExpired = await extractRichMessageContent({
      elements: [h('ntqq:ark', { data: expiredArkJson })],
      bot: mockBot,
      readForwardMessages: true,
    })
    expect(extractedExpired.forwardMessageCount).toBe(0)
    expect(extractedExpired.text).toContain('阿明: 转发里的关键决定')
    expect(extractedExpired.text).toContain('查看2条转发消息')
  })

  it('falls back to native NTQQ internal.messages.getForwardedMsgs when getForwardMsg is unavailable', async () => {
    const getForwardedMsgs = vi.fn(async (resId: string) => {
      if (resId !== 'res-native-1') return { msgList: [] }
      return {
        msgList: [
          {
            senderUin: 20002,
            sendNickName: '小雪',
            sendMemberName: '雪宝',
            msgTime: 1700000100,
            elements: [
              { elementType: 1, textElement: { atType: 0, content: '原生 NTQQ 转发内容测试' } },
              {
                elementType: 2,
                picElement: { originImageUrl: 'https://example.com/pic.png', summary: '测试图' },
              },
            ],
          },
        ],
      }
    })

    const mockBot = {
      platform: 'ntqq',
      selfId: '3485296518',
      internal: {
        messages: { getForwardedMsgs },
      },
    } as any

    const extracted = await extractRichMessageContent({
      elements: [h('forward', { id: 'res-native-1' })],
      bot: mockBot,
      readForwardMessages: true,
    })
    expect(getForwardedMsgs).toHaveBeenCalledWith('res-native-1')
    expect(extracted.forwardMessageCount).toBe(1)
    expect(extracted.forwardTranscript).toContain('雪宝：原生 NTQQ 转发内容测试')
    expect(extracted.media).toHaveLength(1)
    expect(extracted.media[0].url).toBe('https://example.com/pic.png')
  })
})

describe('GroupChatHandler NTQQ nt/message-created merged forward bridge', () => {
  it('observes standalone NTQQ merged forwards in lurking groups so unquoted follow-ups read full transcript and images', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-ntqq-fwd-lurk-'))
    cleanupDirs.push(dataDir)

    const app = await createTestApp()
    const { executor, capturedRequests } = createMockExecutor(() => '看到你刚才转发的聊天记录和截图啦！')

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true, enableWebSearch: false },
      chat: { passiveReplyProbability: 0, cooldownMs: 0, readForwardMessages: true },
      presence: { enabled: true, activeDebounceMs: 0 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor, dataDir }))
    await new Promise((r) => setTimeout(r, 60))

    const getForwardMsg = vi.fn(async ({ id }: { id: string }) => {
      expect(id).toBe('res-group-lurk-1')
      return {
        messages: [
          {
            sender: { user_id: '2624664964', nickname: '佐伯桂', card: '佐伯 桂' },
            time: 1700000000,
            content: [
              { type: 'text', data: { text: '今晚跑团记得带骰子，秘密暗号是银色列车' } },
              { type: 'image', data: { url: TINY_PNG_DATA_URL, summary: '人物卡截图' } },
            ],
          },
        ],
      }
    })

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      features: ['message.face'],
      internal: { getForwardMsg },
    })

    // Step 1: Standalone merged forward arrives ONLY on `nt/message-created`
    // (LLBot 9.x `plugin-nt-protocol`'s `decodeElement()` omits `multiForwardMsgElement`,
    // so `bot/session` and `bot/message` NEVER fire!)
    await (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgId: '74000000001',
        msgTime: Math.floor(Date.now() / 1000),
        msgSeq: 157421,
        chatType: 2,
        peerUid: '595858270',
        peerUin: 595858270,
        peerName: '羟基鸽子2号养殖场',
        senderUin: 2624664964,
        sendNickName: '佐伯桂',
        sendMemberName: '佐伯 桂',
        elements: [
          {
            elementType: 16,
            multiForwardMsgElement: {
              resId: 'res-group-lurk-1',
              fileName: 'MultiMsg',
              xmlContent: SAMPLE_FORWARD_XML.replace('res-xml-001', 'res-group-lurk-1'),
            },
          },
        ],
      },
    })

    expect(getForwardMsg).toHaveBeenCalledTimes(1)
    // Lurking mode: standalone forward is observed silently without unprompted reply
    expect(capturedRequests).toHaveLength(0)

    // Step 2: User asks `@bot 我发了什么` WITHOUT quoting the forward message!
    await bot.receive('<at id="3485296518"/> 我发了什么', {
      guildId: '595858270',
      userId: '2624664964',
      name: '佐伯桂',
    })

    expect(capturedRequests).toHaveLength(1)
    const prompt = capturedRequests[0].prompt
    expect(prompt).toContain('[合并转发摘要(1条)]')
    expect(prompt).toContain('秘密暗号是银色列车')
    expect(prompt).toContain('## 附带的合并转发聊天记录')
    expect(capturedRequests[0].addDirs?.length).toBe(1)
    expect(prompt).toContain('view_file')

    await app.dispose()
  })

  it('recovers full transcript and images on unquoted follow-up even after an active scan already advanced lastScanAt', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-ntqq-fwd-active-'))
    cleanupDirs.push(dataDir)

    const app = await createTestApp()
    const { executor, capturedRequests } = createMockExecutor((_req, index) => {
      if (index === 0) return '在呢，怎么啦？'
      if (index === 1) return '[[silent]]'
      return '你刚发的那条转发我全都看见啦！'
    })

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true, enableWebSearch: false },
      chat: { passiveReplyProbability: 0, cooldownMs: 0, readForwardMessages: true },
      presence: { enabled: true, activeDebounceMs: 0, activeMaxSilentScans: 5 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor, dataDir }))
    await new Promise((r) => setTimeout(r, 60))

    const getForwardMsg = vi.fn(async () => ({
      messages: [
        {
          sender: { user_id: '2624664964', nickname: '佐伯桂' },
          time: 1700000000,
          content: [
            { type: 'text', data: { text: '长内容前情：' + '测试'.repeat(300) + ' 关键结尾：彩蛋暗号7749' } },
            { type: 'image', data: { url: TINY_PNG_DATA_URL, summary: '附带截图' } },
          ],
        },
      ],
    }))

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      features: ['message.face'],
      internal: { getForwardMsg },
    })

    // Enter active mode first
    await bot.receive('<at id="3485296518"/> 在吗', {
      guildId: '595858270',
      userId: '2624664964',
      name: '佐伯桂',
    })
    expect(capturedRequests).toHaveLength(1)

    // Standalone merged forward arrives while already active -> scanned & silenced (advances lastScanAt)
    await (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgId: '74000000002',
        msgTime: Math.floor(Date.now() / 1000),
        msgSeq: 157422,
        chatType: 2,
        peerUid: '595858270',
        peerUin: 595858270,
        peerName: '测试群',
        senderUin: 2624664964,
        sendNickName: '佐伯桂',
        elements: [
          {
            elementType: 16,
            multiForwardMsgElement: { resId: 'res-active-long-1' },
          },
        ],
      },
    })
    expect(capturedRequests).toHaveLength(2)

    // Follow-up WITHOUT quoting the forward -> must still recover FULL transcript (including tail beyond summary) + image!
    await bot.receive('<at id="3485296518"/> 我发了什么', {
      guildId: '595858270',
      userId: '2624664964',
      name: '佐伯桂',
    })

    expect(capturedRequests).toHaveLength(3)
    expect(capturedRequests[2].prompt).toContain('彩蛋暗号7749')
    expect(capturedRequests[2].prompt).toContain('## 附带的合并转发聊天记录')
    expect(capturedRequests[2].addDirs?.length).toBe(1)

    await app.dispose()
  })

  it('synchronizes rapid follow-up messages behind an in-flight NTQQ forward unpack and avoids duplicates on mixed or future-adapter messages', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-ntqq-fwd-race-'))
    cleanupDirs.push(dataDir)

    const app = await createTestApp()
    const { executor, capturedRequests } = createMockExecutor(() => '全部按顺序看到啦！')

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true, enableWebSearch: false },
      chat: { passiveReplyProbability: 0, cooldownMs: 0, readForwardMessages: true },
      presence: { enabled: true, activeDebounceMs: 0 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor, dataDir }))
    await new Promise((r) => setTimeout(r, 60))

    const getForwardMsg = vi.fn(async ({ id }: { id: string }) => {
      if (id === 'res-slow-1') {
        await new Promise((r) => setTimeout(r, 120))
        return {
          messages: [{ sender: { nickname: '阿明' }, content: [{ type: 'text', data: { text: '慢速拉取的转发正文' } }] }],
        }
      }
      if (id === 'res-mixed-1') {
        return {
          messages: [{ sender: { nickname: '小雪' }, content: [{ type: 'text', data: { text: '混合消息里的转发正文' } }] }],
        }
      }
      return { messages: [] }
    })

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      internal: { getForwardMsg },
    })

    // 1. Fire slow standalone forward WITHOUT awaiting it, then 20ms later send `@bot 我发了什么`
    const ntForwardPromise = (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgSeq: 1001,
        chatType: 2,
        peerUid: '888888',
        peerUin: 888888,
        senderUin: 10001,
        sendNickName: '阿明',
        elements: [{ elementType: 16, multiForwardMsgElement: { resId: 'res-slow-1' } }],
      },
    })
    await new Promise((r) => setTimeout(r, 20))
    await bot.receive('<at id="3485296518"/> 我发了什么', {
      guildId: '888888',
      userId: '10001',
      name: '阿明',
    })
    await ntForwardPromise

    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].prompt).toContain('慢速拉取的转发正文')
    const fwdPos = capturedRequests[0].prompt.indexOf('慢速拉取的转发正文')
    const askPos = capturedRequests[0].prompt.indexOf('我发了什么')
    expect(fwdPos).toBeGreaterThan(-1)
    expect(askPos).toBeGreaterThan(fwdPos)

    // 2. Simulate future LLBot ALSO dispatching bot/session+bot/message for the exact same standalone messageId `2|888888|1001`
    await bot.receive('<forward id="res-slow-1"/>', {
      guildId: '888888',
      userId: '10001',
      name: '阿明',
      event: { message: { id: '2|888888|1001', content: '<forward id="res-slow-1"/>' } },
    })
    // Must be deduplicated (getForwardMsg still called only once for res-slow-1!)
    expect(getForwardMsg).toHaveBeenCalledTimes(1)

    // 3. Mixed message (text + multiForwardMsgElement): nt/message-created stashes the forward,
    // and bot.receive delivers the text with the same messageId `2|888888|1002`.
    await (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgSeq: 1002,
        chatType: 2,
        peerUid: '888888',
        peerUin: 888888,
        senderUin: 10001,
        sendNickName: '阿明',
        elements: [
          { elementType: 1, textElement: { atType: 0, content: '帮看这段' } },
          { elementType: 16, multiForwardMsgElement: { resId: 'res-mixed-1' } },
        ],
      },
    })
    await bot.receive('<at id="3485296518"/> 帮看这段', {
      guildId: '888888',
      userId: '10001',
      name: '阿明',
      event: {
        message: { id: '2|888888|1002', content: '<at id="3485296518"/> 帮看这段' },
      },
    })

    expect(capturedRequests).toHaveLength(2)
    expect(capturedRequests[1].prompt).toContain('帮看这段')
    expect(capturedRequests[1].prompt).toContain('混合消息里的转发正文')
    // Must not duplicate `2|888888|1002` in working history
    expect(capturedRequests[1].prompt.match(/混合消息里的转发正文/g)?.length).toBeGreaterThanOrEqual(1)
    expect(getForwardMsg).toHaveBeenCalledTimes(2)

    await app.dispose()
  })

  it('handles standalone NTQQ merged forwards in private chat and respects blockGroups/self-message guards', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-ntqq-fwd-dm-'))
    cleanupDirs.push(dataDir)

    const app = await createTestApp()
    const { executor, capturedRequests } = createMockExecutor(() => '私聊转发我读到啦！')

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: false, enableWebSearch: false },
      chat: {
        replyInPrivate: true,
        blockGroups: ['999999'],
        passiveReplyProbability: 0,
        cooldownMs: 0,
        readForwardMessages: true,
      },
      presence: { enabled: true, activeDebounceMs: 0 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor, dataDir }))
    await new Promise((r) => setTimeout(r, 60))

    const getForwardMsg = vi.fn(async () => ({
      messages: [
        { sender: { user_id: '1872581107', nickname: '叶月歌' }, content: [{ type: 'text', data: { text: '私聊转发正文测试' } }] },
      ],
    }))

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      internal: { getForwardMsg },
    })

    // Ignored: blocked group
    await (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgSeq: 2001,
        chatType: 2,
        peerUid: '999999',
        peerUin: 999999,
        senderUin: 1872581107,
        elements: [{ elementType: 16, multiForwardMsgElement: { resId: 'res-blocked' } }],
      },
    })
    // Ignored: bot's own UIN
    await (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgSeq: 2002,
        chatType: 2,
        peerUid: '595858270',
        peerUin: 595858270,
        senderUin: 3485296518,
        elements: [{ elementType: 16, multiForwardMsgElement: { resId: 'res-self' } }],
      },
    })
    expect(getForwardMsg).not.toHaveBeenCalled()
    expect(capturedRequests).toHaveLength(0)

    // Private chat standalone merged forward -> unpacked & replied directly
    await (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgSeq: 3001,
        chatType: 1,
        peerUid: 'u_friend_1',
        peerUin: 1872581107,
        senderUin: 1872581107,
        sendNickName: '叶月歌',
        elements: [{ elementType: 16, multiForwardMsgElement: { resId: 'res-dm-1' } }],
      },
    })

    expect(getForwardMsg).toHaveBeenCalledTimes(1)
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].prompt).toContain('私聊转发正文测试')
    expect(bot.sent.some((msg) => msg.channelId === 'private:1872581107' && msg.content.includes('私聊转发我读到啦'))).toBe(true)

    await app.dispose()
  })
})
