import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { h } from '@luckylillia/plugin-sdk'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgyExecutor, AgyRunRequest } from '../src/agy/types.js'
import { parseModelActions, renderTextWithFaces } from '../src/bot/actions.js'
import { describeEmojiId, resolveEmojiSpec } from '../src/bot/emoji-catalog.js'
import { extractRichMessageContent } from '../src/bot/forward.js'
import { StickerManager } from '../src/bot/stickers.js'
import * as LuckyGemini from '../src/index.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { parseLorebookJson } from '../src/lorebook/loader.js'
import { MediaStager } from '../src/media/staging.js'
import { GroupMemoryManager } from '../src/memory/manager.js'
import { createLuckyGeminiWebUiHandler } from '../src/provider/webui-routes.js'

// 1x1 transparent PNG bytes
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('MediaStager & inline model action parsing', () => {
  it('stages PNG data URLs to disk with sniffed extensions and cleans up cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-media-'))
    cleanupDirs.push(dir)

    const stager = new MediaStager(dir)
    const bundle = await stager.stage([
      { kind: 'sticker', url: TINY_PNG_DATA_URL, label: '猫猫震惊' },
    ])

    expect(bundle.dir).toBeTruthy()
    expect(bundle.files.length).toBe(1)
    expect(bundle.files[0].mime).toBe('image/png')
    expect(bundle.files[0].localPath.endsWith('.png')).toBe(true)
    expect((await stat(bundle.files[0].localPath)).size).toBe(TINY_PNG.byteLength)

    await bundle.cleanup()
    await expect(stat(bundle.files[0].localPath)).rejects.toThrow()
  })

  it('parses [[react:...]], [[sticker:...]], [[poke]], and renders [[face:...]] into Satori elements', () => {
    const parsed = parseModelActions('哈哈笑死 [[face:狗头]] 真的假的 [[react:点赞]] [[sticker:猫猫]] [[poke]]')
    expect(parsed.cleanText).toBe('哈哈笑死 [[face:狗头]] 真的假的')
    expect(parsed.reactions).toEqual(['点赞'])
    expect(parsed.stickers).toEqual(['猫猫'])
    expect(parsed.shouldPokeBack).toBe(true)

    const nodes = renderTextWithFaces(parsed.cleanText, true)
    expect(nodes.some((n) => n.type === 'face' && n.attrs.id === '277')).toBe(true)

    // On platforms without `message.face` (e.g. QQ Official Bot), downgrade cleanly to Unicode emoji (never literal `[狗头]`)
    const unicodeNodes = renderTextWithFaces('太强了 [[face:狗头]] [笑哭] [图片]', false)
    const renderedPlain = unicodeNodes.map((n) => String(n.attrs?.content ?? '')).join('')
    expect(renderedPlain).toBe('太强了 🐶 😂 [图片]')

    expect(resolveEmojiSpec('👍')?.id).toBe('76')
    expect(describeEmojiId('182')).toContain('笑哭')
  })

  it('splits multi-bubble replies with || / full-width ｜｜ / [[next]] while preserving code blocks', () => {
    const emojiSplit = parseModelActions(
      '诶？！怎么真在我这条消息底下现场集齐君子六艺了啦，Kora！😂||已经贴了四个了，再补个鲸鱼和棒棒糖是不是就能直接达成成就了的说……',
      { multiBubbleDelimiter: '||' },
    )
    expect(emojiSplit.bubbles.map((b) => b.text)).toEqual([
      '诶？！怎么真在我这条消息底下现场集齐君子六艺了啦，Kora！😂',
      '已经贴了四个了，再补个鲸鱼和棒棒糖是不是就能直接达成成就了的说……',
    ])

    const fullwidthSplit = parseModelActions('第一句｜｜第二句[[next]]第三句', {
      multiBubbleDelimiter: '||',
    })
    expect(fullwidthSplit.bubbles.map((b) => b.text)).toEqual(['第一句', '第二句', '第三句'])

    const codeProtected = parseModelActions(
      '用 `a || b` 就行啦||完整示例：\n```ts\nconst v = x || y\n```\n试试看？',
      { multiBubbleDelimiter: '||' },
    )
    expect(codeProtected.bubbles.map((b) => b.text)).toEqual([
      '用 `a || b` 就行啦',
      '完整示例：\n```ts\nconst v = x || y\n```\n试试看？',
    ])
  })

  it('extracts quoted image media from <quote> and event.message.quote, plus recent unquoted group images', async () => {
    const app = await createTestApp()
    const capturedRequests: AgyRunRequest[] = []

    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedRequests.push(req)
        return {
          text: '看到图啦 [狗头]',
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
      agy: { enableMultimodal: true, enableWebSearch: true },
      chat: { passiveReplyProbability: 0, cooldownMs: 0 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor: mockExecutor }))
    await new Promise((r) => setTimeout(r, 60))

    // Simulate QQ Official Bot (no `message.face` feature!)
    const qqOfficialBot = app.bot({
      platform: 'qq',
      selfId: 'bot-qq',
      features: [],
    })

    // Step 1: User posts a standalone image (bot silently observes & caches media ref)
    await qqOfficialBot.receive(`<img src="${TINY_PNG_DATA_URL}" summary="群聊截图"/>`, {
      guildId: 'g-quote',
      userId: 'u-yue',
      name: '叶月歌',
      event: { message: { id: 'msg-img-1' } },
    })

    // Step 2: User quotes that image message with `@bot 如何评价`
    const quoteReplies = await qqOfficialBot.receive(
      `<quote id="msg-img-1"><img src="${TINY_PNG_DATA_URL}"/></quote><at id="bot-qq"/> 如何评价`,
      { guildId: 'g-quote', userId: 'u-yue', name: '叶月歌' },
    )

    expect(capturedRequests.length).toBe(1)
    expect(capturedRequests[0].addDirs?.length).toBe(1)
    expect(capturedRequests[0].prompt).toContain('view_file')
    // On QQ official bot without `message.face`, `[狗头]` renders as 🐶 instead of ugly literal `[狗头]`
    expect(quoteReplies[0]).toContain('🐶')
    expect(quoteReplies[0]).not.toContain('[狗头]')

    // Step 3: Even WITHOUT quoting, asking `@bot 评价一下上面那张图` recovers the recent cached image!
    await qqOfficialBot.receive('<at id="bot-qq"/> 评价一下上面那张图', {
      guildId: 'g-quote',
      userId: 'u-yue',
      name: '叶月歌',
    })
    expect(capturedRequests.length).toBe(2)
    expect(capturedRequests[1].addDirs?.length).toBe(1)
    expect(capturedRequests[1].prompt).toContain('view_file')

    await app.dispose()
  })
})

describe('Merged forward reader & nested extraction', () => {
  it('recursively unpacks lazy OneBot getForwardMsg forwards including nested forwards and images', async () => {
    const mockBot: any = {
      platform: 'luckylillia',
      selfId: '999',
      internal: {
        getForwardMsg: vi.fn(async ({ id }: { id: string }) => {
          if (id === 'fwd-root') {
            return {
              messages: [
                {
                  sender: { nickname: '阿明' },
                  time: 1700000000,
                  message: [
                    { type: 'text', data: { text: '快看这张截图' } },
                    { type: 'image', data: { url: TINY_PNG_DATA_URL, summary: '战绩截图' } },
                  ],
                },
                {
                  sender: { nickname: '小雪' },
                  time: 1700000060,
                  message: [{ type: 'forward', data: { id: 'fwd-nested' } }],
                },
              ],
            }
          }
          return {
            messages: [
              {
                sender: { nickname: '老张' },
                time: 1700000120,
                message: '嵌套里的关键结论：今晚八点开黑',
              },
            ],
          }
        }),
      },
    }

    const rich = await extractRichMessageContent({
      elements: h.parse('帮我看看这段转发 <forward id="fwd-root"/>'),
      bot: mockBot,
      readForwardMessages: true,
    })

    expect(rich.forwardMessageCount).toBe(3)
    expect(rich.forwardTranscript).toContain('阿明：快看这张截图')
    expect(rich.forwardTranscript).toContain('老张：嵌套里的关键结论：今晚八点开黑')
    expect(rich.media.length).toBe(1)
    expect(rich.media[0].source).toContain('阿明')
  })

  it('fetches full forward images when Satori preview only has [图片] placeholder, supports inline nested forward content, and re-fetches quoted [聊天记录]', async () => {
    const getForwardMsg = vi.fn(async ({ id }: { id: string }) => {
      if (id === 'fwd-ph' || id === 'msg-fwd-quoted') {
        return {
          data: {
            messages: [
              {
                type: 'node',
                data: {
                  nickname: '小李',
                  content: [
                    { type: 'text', data: { text: '这是转发里的图' } },
                    { type: 'image', data: { file: 'img-abc.png', url: 'http://127.0.0.1:1/expired-url' } },
                    {
                      type: 'forward',
                      data: {
                        id: '',
                        content: [
                          {
                            type: 'node',
                            data: {
                              name: '内层用户',
                              content: `[CQ:image,file=inner.png,url=base64://${TINY_PNG.toString('base64')}]`,
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        }
      }
      return { messages: [] }
    })

    const getMsg = vi.fn(async ({ message_id }: { message_id: string }) => {
      if (message_id === 'msg-fwd-quoted') {
        return {
          sender: { nickname: '转发人' },
          message: [{ type: 'forward', data: { id: 'fwd-ph' } }],
        }
      }
      return undefined
    })

    const mockBot: any = {
      platform: 'luckylillia',
      selfId: '999',
      internal: { getForwardMsg, getMsg },
    }

    // Case 1: Pre-expanded Satori `<message forward id="fwd-ph">` whose preview only says `[图片]`
    const richPlaceholder = await extractRichMessageContent({
      elements: h.parse('<message forward id="fwd-ph"><message><author name="小李"/>这是转发里的图 [图片]</message></message>'),
      bot: mockBot,
      readForwardMessages: true,
    })
    expect(richPlaceholder.media.length).toBe(2)
    expect(richPlaceholder.media[0].fileId).toBe('img-abc.png')
    expect(richPlaceholder.media[1].url?.startsWith('base64://')).toBe(true)

    // Case 2: Quoted merged forward whose inline `<quote>` only carries `[聊天记录]` placeholder
    const richQuotedFwd = await extractRichMessageContent({
      elements: h.parse('<quote id="msg-fwd-quoted">[聊天记录]</quote> 帮我看看转发里的图'),
      bot: mockBot,
      readForwardMessages: true,
    })
    expect(getMsg).toHaveBeenCalledWith({ message_id: 'msg-fwd-quoted' })
    expect(richQuotedFwd.media.length).toBe(2)
    expect(richQuotedFwd.forwardTranscript).toContain('小李：这是转发里的图')

    // Case 3: MediaStager falls back to resolveFileId when the forward image URL fails/expires!
    const dir = await mkdtemp(join(tmpdir(), 'lg-fwd-fallback-'))
    cleanupDirs.push(dir)
    const stager = new MediaStager(dir)
    const staged = await stager.stage(richPlaceholder.media, {
      resolveFileId: async (fileId) =>
        fileId === 'img-abc.png' ? { base64: TINY_PNG.toString('base64') } : undefined,
    })
    expect(staged.files.length).toBe(2)
    expect(staged.files[0].mime).toBe('image/png')
    expect(staged.files[1].mime).toBe('image/png')
    await staged.cleanup()
  })
})

describe('LuckyGemini v0.2 end-to-end multimodal, forward, reaction, sticker, poke & WebUI APIs', () => {
  it('handles multimodal images, merged forwards, model-triggered reactions/stickers, and poke/reaction events', async () => {
    const app = await createTestApp()
    const capturedRequests: AgyRunRequest[] = []
    let nextReply = '笑死我了 [[face:狗头]] 截图我都看清了 [[react:点赞]] [[sticker:猫猫]]'

    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedRequests.push(req)
        return {
          text: nextReply,
          model: 'gemini-4-neon-medium',
          usage: { input: 60, output: 20 },
          durationMs: 10,
          raw: {},
        }
      },
      async *stream() {
        yield 'ok'
      },
      async listModels() {
        return [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }]
      },
    }

    const config = LuckyGemini.Config({
      agy: {
        enableWebSearch: true,
        enableMultimodal: true,
        defaultModel: 'gemini-4-neon-medium',
      },
      chat: {
        passiveReplyProbability: 0,
        cooldownMs: 0,
        pokeCooldownMs: 0,
        multiBubbleDelayMs: 0,
        respondToPoke: true,
        respondToReaction: true,
        reactionReplyProbability: 1,
        allowModelReactions: true,
        allowModelStickers: true,
        readForwardMessages: true,
      },
      style: {
        multiBubbleDelimiter: '||',
      },
      memory: {
        enabled: true,
        extractionMode: 'heuristic',
        consolidateThreshold: 50,
      },
    } as any)

    // Pre-seed a sticker into plugin storage so model's [[sticker:猫猫]] resolves cleanly
    const globalDir = await app.ctx.storage.dir('global')
    const stickerMgr = new StickerManager(globalDir)
    await stickerMgr.addFromBytes({
      bytes: new Uint8Array(TINY_PNG),
      name: '震惊猫猫',
      tags: ['猫猫', '震惊'],
      emotion: '搞笑',
      source: 'manual',
    })

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor: mockExecutor }))
    await new Promise((r) => setTimeout(r, 80))

    const setMsgEmojiLike = vi.fn(async () => ({}))
    const groupPoke = vi.fn(async () => ({}))
    const getForwardMsg = vi.fn(async () => ({
      messages: [
        { sender: { nickname: '老王' }, message: '合并转发正文：周六去露营' },
      ],
    }))

    const bot = app.bot({
      platform: 'luckylillia',
      selfId: '99999',
      features: ['message.face'],
      internal: { setMsgEmojiLike, groupPoke, getForwardMsg },
    })

    // 1. Send message with image + merged forward mentioning the bot
    const replies = await bot.receive(
      `莉莉娅 帮我看看图和转发 <img src="${TINY_PNG_DATA_URL}" summary="测试图"/> <forward id="fwd-1"/>`,
      { guildId: '77777', userId: '20001', name: '阿川' },
    )

    // Verify multimodal staging + forward transcript + web search passed to agy-cli
    const req1 = capturedRequests[capturedRequests.length - 1]
    expect(req1.enableWebSearch).toBe(true)
    expect(req1.addDirs?.length).toBe(1)
    expect(req1.prompt).toContain('view_file')
    expect(req1.prompt).toContain('合并转发正文：周六去露营')
    expect(req1.prompt).toContain('震惊猫猫')

    // Verify reaction API was called with QQ emoji_id 76 (点赞)
    expect(setMsgEmojiLike).toHaveBeenCalledWith(expect.objectContaining({ emoji_id: '76' }))
    // Verify both text reply (with inline face) and sticker image were sent
    expect(replies.some((r) => r.includes('笑死我了') && r.includes('277'))).toBe(true)
    expect(replies.some((r) => r.includes('data:image/png;base64'))).toBe(true)

    // 2. Simulate incoming QQ Poke event targeting the bot (multi-bubble with `||`)
    nextReply = '干嘛戳我呀！||反戳回去 [[poke]]'
    const beforeSent = bot.sent.length
    await bot.emit('internal', {
      _type: 'qq/poke',
      _data: {
        notice_type: 'notify',
        sub_type: 'poke',
        group_id: '77777',
        user_id: '20001',
        target_id: '99999',
        action: '戳了戳',
      },
    })
    await new Promise((r) => setTimeout(r, 80))

    expect(groupPoke).toHaveBeenCalledWith({ group_id: '77777', user_id: '20001' })
    const pokeSent = bot.sent.slice(beforeSent).map((m) => m.content)
    expect(pokeSent).toEqual(['干嘛戳我呀！', '反戳回去'])
    expect(pokeSent.some((c) => c.includes('||'))).toBe(false)

    // 3. Simulate incoming reaction event (`group_msg_emoji_like`, multi-bubble with `||`)
    nextReply = '唔哇，这就现场拿我当画板把君子六艺挨个集齐了吗😂||差一根棒棒糖就大圆满了的说 [[react:爱心]]'
    const beforeReactSent = bot.sent.length
    await bot.emit('internal', {
      _type: 'qq/group_msg_emoji_like',
      _data: {
        notice_type: 'group_msg_emoji_like',
        group_id: '77777',
        user_id: '20001',
        message_id: 'msg-123',
        is_add: true,
        likes: [{ emoji_id: '76', count: 1 }],
      },
    })
    await new Promise((r) => setTimeout(r, 80))

    const reactSent = bot.sent.slice(beforeReactSent).map((m) => m.content)
    expect(reactSent).toEqual([
      '唔哇，这就现场拿我当画板把君子六艺挨个集齐了吗😂',
      '差一根棒棒糖就大圆满了的说',
    ])
    expect(reactSent.some((c) => c.includes('||'))).toBe(false)
    expect(setMsgEmojiLike).toHaveBeenCalledWith({ message_id: 'msg-123', emoji_id: '66' })

    await app.dispose()
  })

  it('serves all interactive WebUI REST endpoints for lorebook simulation, memory actions, and stickers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-webui-'))
    cleanupDirs.push(dir)

    const lorebook = new LorebookEngine()
    lorebook.registerBook(
      parseLorebookJson(
        {
          name: '测试世界书',
          entries: [{ uid: '1', comment: '咖啡馆', key: ['冷萃'], content: '招牌月影冷萃。' }],
        },
        'cafe',
      ),
    )
    const memory = new GroupMemoryManager({ dataDir: dir, flushDebounceMs: 0, config: { extractionMode: 'heuristic' } })
    const stickers = new StickerManager(dir)
    const cfg = LuckyGemini.Config(undefined)

    const mockProvider: any = {
      defaultName: () => 'agy-cli',
      list: () => [{ name: 'agy-cli', models: ['gemini-4-neon-medium'], model: 'gemini-4-neon-medium', proxy: false }],
      stats: new Map(),
      chat: async () => ({ text: 'OK', model: 'gemini-4-neon-medium', ai: 'agy-cli', raw: {} }),
      discoverModels: async () => ['gemini-4-neon-medium'],
    }

    const handler = createLuckyGeminiWebUiHandler({
      provider: mockProvider,
      lorebook,
      memory,
      stickers,
      runtime: { config: cfg, filePresets: new Map() },
      getDataDir: async () => dir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 1 }),
    })

    // Lorebook simulator
    const simRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/lorebooks/test', {
        method: 'POST',
        body: JSON.stringify({ text: '来一杯冷萃' }),
      }),
    )
    const simJson = (await simRes.json()) as any
    expect(simJson.data.activated.length).toBe(1)
    expect(simJson.data.activated[0].comment).toBe('咖啡馆')

    // Add + Update + Pin + Forget + Archive Restore + Delete memory, and Profile/Culture CRUD via WebUI API
    const addRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories/add', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:1', summary: '周六晚上看电影', isPinned: false }),
      }),
    )
    const addedId = ((await addRes.json()) as any).data.memory.id
    expect(addedId).toBeTruthy()

    const updateRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories/update', {
        method: 'POST',
        body: JSON.stringify({
          groupId: 'group:1',
          memoryId: addedId,
          summary: '周六晚上八点看 IMAX 电影',
          gist: '记得周六要看电影',
          type: 'commitment',
          importance: 9,
          entities: '电影, IMAX',
          participantNames: '阿川',
          isPinned: true,
          refreshRecall: true,
        }),
      }),
    )
    const updateJson = (await updateRes.json()) as any
    expect(updateJson.success).toBe(true)
    expect(updateJson.data.memory.summary).toBe('周六晚上八点看 IMAX 电影')
    expect(updateJson.data.memory.entities).toEqual(['电影', 'IMAX'])
    expect(updateJson.data.memory.isPinned).toBe(true)

    const pinRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories/pin', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:1', memoryId: addedId, isPinned: false }),
      }),
    )
    expect(((await pinRes.json()) as any).success).toBe(true)

    // Forget -> Archived -> Restore -> Permanent Delete
    const forgetRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories/forget', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:1', memoryId: addedId }),
      }),
    )
    expect(((await forgetRes.json()) as any).success).toBe(true)

    const restoreRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories/archive/restore', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:1', memoryId: addedId }),
      }),
    )
    expect(((await restoreRes.json()) as any).success).toBe(true)

    const delMemRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/memories/delete', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:1', memoryId: addedId }),
      }),
    )
    expect(((await delMemRes.json()) as any).success).toBe(true)

    // Save + List + Delete Character Profile (角色画像)
    const saveProfRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/profiles/save', {
        method: 'POST',
        body: JSON.stringify({
          groupId: 'group:1',
          userId: '20001',
          displayName: '阿川',
          aliases: '川哥, 小川',
          traits: '热心, 话痨',
          interests: '摄影, 咖啡',
          notableFacts: '周末爱去露营\n养了两只橘猫',
          familiarity: 82,
          warmth: 0.65,
          interactionCount: 15,
        }),
      }),
    )
    const saveProfJson = (await saveProfRes.json()) as any
    expect(saveProfJson.success).toBe(true)
    expect(saveProfJson.data.profile.displayName).toBe('阿川')
    expect(saveProfJson.data.profile.notableFacts).toEqual(['周末爱去露营', '养了两只橘猫'])

    // Group culture update
    const cultureRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/culture/update', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:1', items: ['群内固定摸鱼打卡'] }),
      }),
    )
    expect(((await cultureRes.json()) as any).data.groupCulture).toEqual(['群内固定摸鱼打卡'])

    const groupsRes = await handler.fetch(new Request('http://localhost/api/luckygemini/groups'))
    const groupsJson = (await groupsRes.json()) as any
    expect(groupsJson.data.groups).toContain('group:1')
    expect(groupsJson.data.groupDetails.find((g: any) => g.groupId === 'group:1')?.profiles).toBe(1)

    const memListRes = await handler.fetch(new Request('http://localhost/api/luckygemini/memories?groupId=group%3A1'))
    const memListJson = (await memListRes.json()) as any
    expect(memListJson.data.profiles.length).toBe(1)
    expect(memListJson.data.memories.length).toBe(0)
    expect(memListJson.data.groupCulture).toEqual(['群内固定摸鱼打卡'])

    const delProfRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/profiles/delete', {
        method: 'POST',
        body: JSON.stringify({ groupId: 'group:1', userId: '20001' }),
      }),
    )
    expect(((await delProfRes.json()) as any).success).toBe(true)

    // Upload + Preview + Delete sticker via WebUI API
    const uploadRes = await handler.fetch(
      new Request('http://localhost/api/luckygemini/stickers/upload', {
        method: 'POST',
        body: JSON.stringify({ dataUrl: TINY_PNG_DATA_URL, name: '摸鱼猫', emotion: '摸鱼', tags: '猫,摸鱼' }),
      }),
    )
    const uploadedId = ((await uploadRes.json()) as any).data.entry.id
    expect(uploadedId).toBeTruthy()

    const previewRes = await handler.fetch(
      new Request(`http://localhost/api/luckygemini/stickers/file/${uploadedId}`),
    )
    expect(previewRes.status).toBe(200)
    expect(previewRes.headers.get('content-type')).toBe('image/png')

    const delRes = await handler.fetch(
      new Request(`http://localhost/api/luckygemini/stickers/${uploadedId}`, { method: 'DELETE' }),
    )
    expect(((await delRes.json()) as any).success).toBe(true)

    // Import + List Persona Presets via WebUI API (must include full persona & style payload)
    const runtime = { config: cfg, filePresets: new Map<string, any>() }
    const presetHandler = createLuckyGeminiWebUiHandler({
      provider: mockProvider,
      lorebook,
      memory,
      stickers,
      runtime,
      getDataDir: async () => dir,
      reloadAssets: async () => {
        const { loadPersonaPresetsFromDir } = await import('../src/persona/presets.js')
        runtime.filePresets = await loadPersonaPresetsFromDir(join(dir, 'personas'))
        return { presets: runtime.filePresets.size, lorebooks: 1 }
      },
    })

    const importRes = await presetHandler.fetch(
      new Request('http://localhost/api/luckygemini/presets/import', {
        method: 'POST',
        body: JSON.stringify({
          filename: 'persona-nakuru',
          content: {
            id: 'shiratori-nakuru',
            label: '透明感歌姬 · 白鸟奈久留',
            persona: {
              name: '白鸟奈久留',
              aliases: ['奈久留'],
              description: '银白发歌姬',
            },
            style: {
              name: '软糯松弛风',
              tone: '轻快自然',
              verbosity: 'balanced',
              maxCharsHint: 130,
              catchphrases: ['唔……', '的说'],
              avoidPhrases: ['作为AI'],
              formattingRules: '短句',
              shouldAvoidAiCliche: true,
              multiBubbleDelimiter: '||',
            },
          },
        }),
      }),
    )
    const importJson = (await importRes.json()) as any
    expect(importJson.success).toBe(true)
    expect(importJson.data.id).toBe('shiratori-nakuru')
    expect(importJson.data.persona.name).toBe('白鸟奈久留')
    expect(importJson.data.style.name).toBe('软糯松弛风')

    const listRes = await presetHandler.fetch(new Request('http://localhost/api/luckygemini/presets'))
    const listJson = (await listRes.json()) as any
    expect(listJson.success).toBe(true)
    const importedPreset = listJson.data.personas.find((p: any) => p.id === 'shiratori-nakuru')
    expect(importedPreset).toBeTruthy()
    expect(importedPreset.source).toBe('file')
    expect(importedPreset.persona.name).toBe('白鸟奈久留')
    expect(importedPreset.persona.description).toBe('银白发歌姬')
    expect(importedPreset.style.maxCharsHint).toBe(130)
    const wittyStyle = listJson.data.styles.find((s: any) => s.id === 'witty')
    expect(wittyStyle.formattingRules).toBeTruthy()
    expect(Array.isArray(wittyStyle.avoidPhrases)).toBe(true)
  })
})
