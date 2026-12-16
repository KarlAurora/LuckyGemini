import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { h } from '@luckylillia/plugin-sdk'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgyExecutor, AgyRunRequest } from '../src/agy/types.js'
import { extractRichMessageContent } from '../src/bot/forward.js'
import * as LuckyGemini from '../src/index.js'
import {
  BilibiliVideoCache,
  computeWbiMixinKey,
  extractBilibiliLinks,
  selectDashStreams,
  signWbiParams,
} from '../src/media/bilibili.js'

// Minimal valid MP4 header (`ftypisom`) so MP4 magic-byte checks pass cleanly.
const TINY_MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
])

const SAMPLE_BVID = 'BV1xx411c7mD'
const SAMPLE_BVID_2 = 'BV1ab411c7XY'

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

function buildMockBilibiliFetch(options: {
  shortTargetUrl?: string
  bvid?: string
  title?: string
  ownerName?: string
  durationSec?: number
  useDash?: boolean
} = {}) {
  const bvid = options.bvid ?? SAMPLE_BVID
  const title = options.title ?? '橘猫极限跑酷实录'
  const ownerName = options.ownerName ?? '橘猫观察员'
  const durationSec = options.durationSec ?? 95
  const shortTargetUrl = options.shortTargetUrl ?? `https://www.bilibili.com/video/${bvid}`
  const useDash = options.useDash !== false
  const requestedUrls: string[] = []

  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    requestedUrls.push(url)

    if (url.startsWith('https://b23.tv/')) {
      return new Response(null, {
        status: 302,
        headers: { location: shortTargetUrl },
      })
    }

    if (url.startsWith('https://api.bilibili.com/x/web-interface/view')) {
      return Response.json({
        code: 0,
        data: {
          bvid,
          aid: 170001,
          cid: 279786,
          title,
          desc: '一段非常精彩的猫咪跑酷视频',
          duration: durationSec,
          owner: { name: ownerName },
          pages: [
            { page: 1, cid: 279786, part: '正片', duration: durationSec },
            { page: 2, cid: 279787, part: '花絮', duration: 42 },
          ],
        },
      })
    }

    if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) {
      return Response.json({
        code: 0,
        data: {
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      })
    }

    if (url.includes('/x/player/wbi/playurl') || url.includes('/x/player/playurl')) {
      const parsed = new URL(url)
      const fnval = Number(parsed.searchParams.get('fnval') ?? '0')
      if (useDash && (fnval & 16) === 16) {
        return Response.json({
          code: 0,
          data: {
            dash: {
              video: [
                {
                  id: 120,
                  height: 2160,
                  codecid: 7,
                  bandwidth: 12_000_000,
                  baseUrl: 'https://cdn.bilivideo.com/4k.m4s',
                },
                {
                  id: 80,
                  height: 1080,
                  codecid: 12,
                  bandwidth: 3_000_000,
                  baseUrl: 'https://cdn.bilivideo.com/1080_hevc.m4s',
                },
                {
                  id: 80,
                  height: 1080,
                  codecid: 7,
                  bandwidth: 3_500_000,
                  baseUrl: 'https://cdn.bilivideo.com/1080_avc.m4s',
                },
                {
                  id: 64,
                  height: 720,
                  codecid: 7,
                  bandwidth: 1_500_000,
                  baseUrl: 'https://cdn.bilivideo.com/720_avc.m4s',
                },
              ],
              audio: [
                {
                  id: 30280,
                  bandwidth: 192_000,
                  baseUrl: 'https://cdn.bilivideo.com/audio.m4s',
                },
              ],
            },
          },
        })
      }

      return Response.json({
        code: 0,
        data: {
          quality: 64,
          durl: [
            {
              url: 'https://cdn.bilivideo.com/progressive_720.mp4',
              size: TINY_MP4_BYTES.byteLength,
            },
          ],
        },
      })
    }

    if (url.startsWith('https://cdn.bilivideo.com/')) {
      const headers = new Headers(init?.headers)
      expect(headers.get('referer')).toContain('bilibili.com')
      return new Response(TINY_MP4_BYTES, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(TINY_MP4_BYTES.byteLength),
        },
      })
    }

    return new Response('Not Found', { status: 404 })
  })

  return { fetchImpl, requestedUrls }
}

describe('Bilibili link & QQ mini-program extraction', () => {
  it('extracts standard URLs, multi-part pages, short links, and miniapp paths cleanly', () => {
    const links = extractBilibiliLinks({
      text: `快看 https://www.bilibili.com/video/${SAMPLE_BVID}?p=2 和短链 https://b23.tv/AbC1234 还有 https://m.bilibili.com/video/av170001`,
      maxLinks: 5,
    })

    expect(links.length).toBe(3)
    expect(links[0]).toMatchObject({ kind: 'bvid', bvid: SAMPLE_BVID, page: 2 })
    expect(links[1]).toMatchObject({ kind: 'short', rawUrl: 'https://b23.tv/AbC1234' })
    expect(links[2]).toMatchObject({ kind: 'aid', aid: 170001, page: 1 })
  })

  it('extracts Bilibili links from QQ mini-program <json> cards and OneBot merged forwards', async () => {
    const miniappJson = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      desc: '哔哩哔哩',
      prompt: '[QQ小程序]哔哩哔哩',
      meta: {
        detail_1: {
          appid: '1109937557',
          title: '哔哩哔哩',
          desc: '橘猫极限跑酷实录',
          qqdocurl: 'https://b23.tv/MiniApp88?share_medium=android',
          url: `pages/video/video?bvid=${SAMPLE_BVID}`,
        },
      },
    })

    const mockBot = {
      platform: 'luckylillia',
      selfId: '999',
    } as any

    const extracted = await extractRichMessageContent({
      elements: [h('json', { data: miniappJson })],
      bot: mockBot,
    })

    expect(extracted.text).toContain('橘猫极限跑酷实录')
    expect(extracted.cardLinks.length).toBeGreaterThanOrEqual(1)

    const biliLinks = extractBilibiliLinks({
      text: extracted.text,
      cardLinks: extracted.cardLinks,
    })
    expect(biliLinks.some((item) => item.rawUrl === 'https://b23.tv/MiniApp88')).toBe(true)
    expect(biliLinks.some((item) => item.bvid === SAMPLE_BVID)).toBe(true)
  })
})

describe('Bilibili WBI signing, 1080p quality selection, and TTL cache', () => {
  it('computes deterministic WBI mixin key and signed w_rid', () => {
    const mixin = computeWbiMixinKey(
      '7cd084941338484aae1ad9425b84077c',
      '4932caff0ff746eab6f01bf08b70ac45',
    )
    expect(mixin).toBe('ea1db124af3c7062474693fa704f4ff8')

    const signed = signWbiParams(
      { bvid: SAMPLE_BVID, cid: 279786, qn: 80, fnval: 16, note: "hello!'()*world" },
      '7cd084941338484aae1ad9425b84077c',
      '4932caff0ff746eab6f01bf08b70ac45',
      1700000000,
    )
    expect(signed.get('note')).toBe('helloworld')
    expect(signed.get('wts')).toBe('1700000000')
    expect(signed.get('w_rid')).toMatch(/^[0-9a-f]{32}$/)
  })

  it('caps DASH quality strictly at 1080p (qn<=80), prefers AVC, and steps down when size exceeds budget', () => {
    const dash = {
      video: [
        { id: 120, height: 2160, codecid: 7, bandwidth: 10_000_000, baseUrl: 'https://cdn/4k.m4s' },
        { id: 80, height: 1080, codecid: 12, bandwidth: 3_000_000, baseUrl: 'https://cdn/1080_hevc.m4s' },
        { id: 80, height: 1080, codecid: 7, bandwidth: 4_000_000, baseUrl: 'https://cdn/1080_avc.m4s' },
        { id: 64, height: 720, codecid: 7, bandwidth: 1_000_000, baseUrl: 'https://cdn/720_avc.m4s' },
      ],
      audio: [{ id: 30280, bandwidth: 128_000, baseUrl: 'https://cdn/audio.m4s' }],
    }

    // Generous budget -> picks 1080p AVC (never 4K)
    const best = selectDashStreams(dash, 1080, 150 * 1024 * 1024, 60)
    expect(best?.video.id).toBe(80)
    expect(best?.video.codecid).toBe(7)

    // Tight 12MB budget for 60s -> 1080p (~31MB) too big, automatically steps down to 720p (~8.5MB)
    const steppedDown = selectDashStreams(dash, 1080, 12 * 1024 * 1024, 60)
    expect(steppedDown?.video.id).toBe(64)
  })

  it('resolves b23.tv short link, caches 1080p DASH MP4, enforces 3-day TTL, and isolates groups', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-bili-cache-'))
    cleanupDirs.push(dir)

    const { fetchImpl, requestedUrls } = buildMockBilibiliFetch({ useDash: true })
    const muxImpl = vi.fn(async ({ outputPath }: { outputPath: string }) => {
      await writeFile(outputPath, TINY_MP4_BYTES)
    })

    const cache = new BilibiliVideoCache({
      dataDir: dir,
      config: { enabled: true, cacheTtlDays: 3, maxQuality: 1080, maxVideoSizeMb: 150 },
      fetchImpl,
      muxImpl,
      ffmpegAvailableOverride: true,
      skipSsrfCheckForTests: true,
      flushDebounceMs: 0,
    })

    const t0 = 1_700_000_000_000
    const [candidate] = extractBilibiliLinks({ text: 'https://b23.tv/ShortCat1' })
    const first = await cache.resolveAndCache(candidate, {
      scopeId: 'group:100',
      messageId: 'm-bili-1',
      sharedBy: '小明',
      nowMs: t0,
    })

    expect(first.status).toBe('cached')
    if (first.status !== 'cached') throw new Error('expected cached')
    expect(first.cacheHit).toBe(false)
    expect(first.entry.bvid).toBe(SAMPLE_BVID)
    expect(first.entry.qualityQn).toBe(80)
    expect(first.entry.qualityLabel).toBe('1080P')
    expect(muxImpl).toHaveBeenCalledTimes(1)
    expect(requestedUrls).toContain('https://cdn.bilivideo.com/1080_avc.m4s')
    expect((await stat(first.filePath)).size).toBe(TINY_MP4_BYTES.byteLength)

    // Cache hit on second sighting (zero extra mux/download)
    const second = await cache.resolveAndCache(
      extractBilibiliLinks({ text: `https://www.bilibili.com/video/${SAMPLE_BVID}` })[0],
      { scopeId: 'group:100', messageId: 'm-bili-2', sharedBy: '小红', nowMs: t0 + 60_000 },
    )
    expect(second.status).toBe('cached')
    if (second.status === 'cached') {
      expect(second.cacheHit).toBe(true)
    }
    expect(muxImpl).toHaveBeenCalledTimes(1)

    // Group isolation: group:200 never sees group:100's cached video
    const otherGroupSelection = await cache.selectVideosForContext({
      scopeId: 'group:200',
      messages: [],
      currentText: '看看刚才那个橘猫视频',
      nowMs: t0 + 120_000,
    })
    expect(otherGroupSelection).toEqual([])

    // On-demand recall after 1 day: unrelated chat -> NOT attached; mentioning title -> recalled!
    const oneDayLater = t0 + 24 * 60 * 60 * 1000
    const unrelated = await cache.selectVideosForContext({
      scopeId: 'group:100',
      messages: [{ id: 'm-other', userId: 'u1', userName: '小明', content: '中午吃啥', timestamp: oneDayLater }],
      currentText: '中午吃啥',
      nowMs: oneDayLater,
    })
    expect(unrelated).toEqual([])

    const recalledByTitle = await cache.selectVideosForContext({
      scopeId: 'group:100',
      messages: [{ id: 'm-ask', userId: 'u1', userName: '小明', content: '昨天那个橘猫跑酷视频真离谱', timestamp: oneDayLater }],
      currentText: '昨天那个橘猫跑酷视频真离谱',
      nowMs: oneDayLater,
    })
    expect(recalledByTitle.length).toBe(1)
    expect(recalledByTitle[0].entry.bvid).toBe(SAMPLE_BVID)
    expect(recalledByTitle[0].inspectionMode).toBe('required')

    // TTL expiration: still valid at 2.9 days, expired & removed at 3.1 days
    const beforeExpire = t0 + 2.9 * 24 * 60 * 60 * 1000
    expect((await cache.pruneExpired(beforeExpire)).removedCount).toBe(0)

    const afterExpire = t0 + 3.2 * 24 * 60 * 60 * 1000
    const pruned = await cache.pruneExpired(afterExpire)
    expect(pruned.removedCount).toBe(1)
    await expect(stat(first.filePath)).rejects.toThrow()
  })

  it('falls back cleanly to progressive single-stream MP4 when ffmpeg is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-bili-nofmpeg-'))
    cleanupDirs.push(dir)

    const { fetchImpl } = buildMockBilibiliFetch({ bvid: SAMPLE_BVID_2, useDash: false })
    const cache = new BilibiliVideoCache({
      dataDir: dir,
      config: { enabled: true, cacheTtlDays: 2, maxQuality: 1080 },
      fetchImpl,
      ffmpegAvailableOverride: false,
      skipSsrfCheckForTests: true,
      flushDebounceMs: 0,
    })

    const [candidate] = extractBilibiliLinks({
      text: `https://www.bilibili.com/video/${SAMPLE_BVID_2}`,
    })
    const res = await cache.resolveAndCache(candidate, { scopeId: 'group:300' })
    expect(res.status).toBe('cached')
    if (res.status === 'cached') {
      expect(res.entry.qualityQn).toBe(64)
      expect((await stat(res.filePath)).size).toBe(TINY_MP4_BYTES.byteLength)
    }
  })
})

describe('LuckyGemini end-to-end Bilibili video caching & on-demand agy-cli multimodal', () => {
  it('caches Bilibili mini-program video in background, passes it on demand to agy-cli, and respects the feature toggle', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-bili-e2e-'))
    cleanupDirs.push(dataDir)

    const { fetchImpl } = buildMockBilibiliFetch({
      bvid: SAMPLE_BVID,
      title: '橘猫极限跑酷实录',
      ownerName: '橘猫观察员',
      useDash: true,
    })
    const muxImpl = vi.fn(async ({ outputPath }: { outputPath: string }) => {
      await writeFile(outputPath, TINY_MP4_BYTES)
    })

    const bilibiliCache = new BilibiliVideoCache({
      dataDir,
      config: { enabled: true, cacheTtlDays: 3, maxQuality: 1080, parseWaitTimeoutMs: 5000 },
      fetchImpl,
      muxImpl,
      ffmpegAvailableOverride: true,
      skipSsrfCheckForTests: true,
      flushDebounceMs: 0,
    })

    const capturedRequests: AgyRunRequest[] = []
    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedRequests.push(req)
        // Verify the hardlinked video inside turnDir actually exists while agy-cli runs!
        if (req.addDirs?.[0]) {
          const stagedPathMatch = req.prompt.match(/`([^`]+\.mp4)`/)
          if (stagedPathMatch) {
            const st = await stat(stagedPathMatch[1])
            expect(st.size).toBe(TINY_MP4_BYTES.byteLength)
          }
        }
        return {
          text: '哈哈这只橘猫跳得也太高了吧！',
          model: 'gemini-4-neon-medium',
          durationMs: 12,
          raw: {},
        }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const app = await createTestApp()
    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true, enableWebSearch: false },
      chat: { passiveReplyProbability: 0, cooldownMs: 0 },
      presence: { enabled: false },
      bilibili: { enabled: true, cacheTtlDays: 3, maxQuality: 1080, parseWaitTimeoutMs: 5000 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        bilibiliCache,
        dataDir,
      }),
    )
    await new Promise((r) => setTimeout(r, 60))

    const bot = app.bot({ platform: 'luckylillia', selfId: 'bot-bili' })

    // Step 1: User posts a QQ Bilibili mini-program card WITHOUT mentioning the bot
    const miniappJson = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      desc: '哔哩哔哩',
      meta: {
        detail_1: {
          title: '哔哩哔哩',
          desc: '橘猫极限跑酷实录',
          qqdocurl: 'https://b23.tv/MiniCat1080',
        },
      },
    })
    await bot.receive(h('json', { data: miniappJson }).toString(), {
      guildId: 'g-bili',
      userId: 'u-1',
      name: '阿哲',
    })

    await bilibiliCache.waitForScopeInflight('group:g-bili', 5000)
    const cachedList = await bilibiliCache.listCachedVideos('group:g-bili')
    expect(cachedList.length).toBe(1)
    expect(cachedList[0].bvid).toBe(SAMPLE_BVID)
    const originalCachedFile = await bilibiliCache.getVideoFilePath(cachedList[0])
    expect((await stat(originalCachedFile)).size).toBe(TINY_MP4_BYTES.byteLength)

    // Step 2: Later, user asks `@bot 看看刚才那个视频讲了什么` -> cached MP4 is mounted to agy-cli!
    const replies = await bot.receive('<at id="bot-bili"/> 看看刚才那个视频讲了什么', {
      guildId: 'g-bili',
      userId: 'u-1',
      name: '阿哲',
    })
    expect(replies[0]).toContain('橘猫')
    expect(capturedRequests.length).toBe(1)
    expect(capturedRequests[0].addDirs?.length).toBe(1)
    expect(capturedRequests[0].prompt).toContain(SAMPLE_BVID)
    expect(capturedRequests[0].prompt).toContain('橘猫极限跑酷实录')
    expect(capturedRequests[0].prompt).toContain('.mp4')

    // Turn staging dir was cleaned up, while persistent cached MP4 stays untouched!
    expect((await stat(originalCachedFile)).size).toBe(TINY_MP4_BYTES.byteLength)

    // Step 3: Verify `/lg bili status` and `/lg bili list` commands
    app.commands.owners.push('u-1')
    const cmdStatus = await bot.receive('/lg bili status', {
      guildId: 'g-bili',
      userId: 'u-1',
      name: '阿哲',
    })
    expect(cmdStatus[0]).toContain('1080P')
    expect(cmdStatus[0]).toContain('3 天')
    expect(cmdStatus[0]).toContain('全局缓存：1 个视频')

    const cmdList = await bot.receive('/lg bili list', {
      guildId: 'g-bili',
      userId: 'u-1',
      name: '阿哲',
    })
    expect(cmdList[0]).toContain(SAMPLE_BVID)
    expect(cmdList[0]).toContain('橘猫极限跑酷实录')

    // Step 4: Turn OFF Bilibili parsing for this group via `/lg ws set bilibili off`
    await bot.receive('/lg ws set bilibili off', {
      guildId: 'g-bili',
      userId: 'u-1',
      name: '阿哲',
    })
    await bot.receive('<at id="bot-bili"/> 再评价一下刚才那个视频', {
      guildId: 'g-bili',
      userId: 'u-1',
      name: '阿哲',
    })
    expect(capturedRequests.length).toBe(2)
    expect(capturedRequests[1].addDirs).toBeUndefined()
    expect(capturedRequests[1].prompt).not.toContain('.mp4')

    await app.dispose()
  })

  it('extracts Bilibili links from LLBot 9.x <ntqq:ark>, rawEventData.ark_data, and standalone BV tokens without URL spoofing', async () => {
    const ntqqArkJson = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      desc: '哔哩哔哩',
      prompt: '[QQ小程序]哔哩哔哩',
      meta: {
        detail_1: {
          appid: '1109937557',
          title: '哔哩哔哩',
          desc: '「愿"AI幻觉"终有成真之时」棗いつき - 回葬列車 非官方同人MV',
          qqdocurl: 'https:\\/\\/b23.tv\\/ShareCard99?share_source=copy_web\\u0026vd_source=abc',
        },
      },
    })

    const mockBot = { platform: 'luckylillia', selfId: '999' } as any
    const extractedNtqq = await extractRichMessageContent({
      elements: [h('ntqq:ark', { data: ntqqArkJson }, [h.text('[QQ小程序]哔哩哔哩')])],
      bot: mockBot,
    })
    expect(extractedNtqq.text).toContain('回葬列車')
    const ntqqLinks = extractBilibiliLinks({
      text: extractedNtqq.text,
      cardLinks: extractedNtqq.cardLinks,
    })
    expect(ntqqLinks).toHaveLength(1)
    expect(ntqqLinks[0]).toMatchObject({ kind: 'short', rawUrl: 'https://b23.tv/ShareCard99' })

    // QQ Official adapter rawEventData.ark_data fallback
    const extractedOfficial = await extractRichMessageContent({
      elements: [],
      bot: mockBot,
      rawEventData: {
        d: {
          ark_data: {
            fields: {
              source: '哔哩哔哩',
              title: '官方适配器卡片',
              jump_url: `https://www.bilibili.com/zh-Hans/video/bv${SAMPLE_BVID.slice(2)}?p=2`,
            },
          },
        },
      },
    })
    const officialLinks = extractBilibiliLinks({
      text: extractedOfficial.text,
      cardLinks: extractedOfficial.cardLinks,
    })
    expect(officialLinks).toHaveLength(1)
    expect(officialLinks[0]).toMatchObject({ kind: 'bvid', bvid: SAMPLE_BVID, page: 2 })

    // Standalone BV token works in plain prose, but non-Bilibili URLs must NOT spoof BV extraction
    const proseLinks = extractBilibiliLinks({
      text: `推荐看 ${SAMPLE_BVID}，别点 https://evil.example.com/watch/${SAMPLE_BVID_2}`,
    })
    expect(proseLinks.map((item) => item.bvid)).toEqual([SAMPLE_BVID])
  })

  it('steps down progressive MP4 from 720P to compact 360P when 720P exceeds 18MB and re-caches oversized hits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-bili-stepdown-'))
    cleanupDirs.push(dir)

    const requestedUrls: string[] = []
    const fetchImpl = vi.fn(async (input: string | URL): Promise<Response> => {
      const url = String(input)
      requestedUrls.push(url)

      if (url.startsWith('https://api.bilibili.com/x/web-interface/view')) {
        return Response.json({
          code: 0,
          data: {
            bvid: SAMPLE_BVID,
            aid: 170001,
            cid: 279786,
            title: '回葬列車 MV',
            duration: 247,
            owner: { name: '同人UP' },
            pages: [{ page: 1, cid: 279786, part: '正片', duration: 247 }],
          },
        })
      }
      if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) {
        return Response.json({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        })
      }
      if (url.includes('/x/player/wbi/playurl') || url.includes('/x/player/playurl')) {
        const parsed = new URL(url)
        if (parsed.searchParams.get('high_quality') === '1') {
          return Response.json({
            code: 0,
            data: {
              quality: 64,
              durl: [
                {
                  url: 'https://cdn.bilivideo.com/oversized_720.mp4',
                  size: 20 * 1024 * 1024, // 20 MB > default 18 MB agy-cli safe limit
                },
              ],
            },
          })
        }
        return Response.json({
          code: 0,
          data: {
            quality: 16,
            durl: [
              {
                url: 'https://cdn.bilivideo.com/compact_360.mp4',
                size: TINY_MP4_BYTES.byteLength,
              },
            ],
          },
        })
      }
      if (url === 'https://cdn.bilivideo.com/compact_360.mp4') {
        return new Response(TINY_MP4_BYTES, {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(TINY_MP4_BYTES.byteLength),
          },
        })
      }
      return new Response('Not Found', { status: 404 })
    })

    const cache = new BilibiliVideoCache({
      dataDir: dir,
      config: { enabled: true, maxQuality: 1080 }, // defaults to maxVideoSizeMb: 18
      fetchImpl,
      ffmpegAvailableOverride: false,
      skipSsrfCheckForTests: true,
      flushDebounceMs: 0,
    })

    const [candidate] = extractBilibiliLinks({
      text: `https://www.bilibili.com/video/${SAMPLE_BVID}`,
    })
    const res = await cache.resolveAndCache(candidate, { scopeId: 'group:stepdown' })
    expect(res.status).toBe('cached')
    if (res.status !== 'cached') throw new Error('expected cached')
    expect(res.entry.qualityQn).toBe(16)
    expect(res.entry.qualityLabel).toBe('360P')
    // Oversized 720P stream was rejected via declared size BEFORE downloading a single byte
    expect(requestedUrls).not.toContain('https://cdn.bilivideo.com/oversized_720.mp4')
    expect(requestedUrls).toContain('https://cdn.bilivideo.com/compact_360.mp4')

    // Simulate an old oversized cached file (> current maxVideoSizeMb) -> must invalidate and re-cache
    await writeFile(res.filePath, Buffer.alloc(19 * 1024 * 1024, 0))
    const refreshed = await cache.resolveAndCache(candidate, { scopeId: 'group:stepdown' })
    expect(refreshed.status).toBe('cached')
    if (refreshed.status !== 'cached') throw new Error('expected re-cached')
    expect(refreshed.cacheHit).toBe(false)
    expect((await stat(refreshed.filePath)).size).toBe(TINY_MP4_BYTES.byteLength)
  })

  it('resolves URL-less Bilibili mini-program cards via guest buvid3 + WBI title search fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-bili-titlesearch-'))
    cleanupDirs.push(dir)

    let sawGuestCookieOnSearch = false
    const { fetchImpl: baseFetch } = buildMockBilibiliFetch({
      bvid: SAMPLE_BVID_2,
      title: '棗いつき - 回葬列車 非官方同人MV',
      useDash: false,
    })

    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.startsWith('https://api.bilibili.com/x/frontend/finger/spi')) {
        return Response.json({ code: 0, data: { b_3: 'GUEST-BUVID3-TOKEN', b_4: 'GUEST-BUVID4-TOKEN' } })
      }
      if (url.includes('/x/web-interface/wbi/search/type')) {
        const headers = new Headers(init?.headers)
        sawGuestCookieOnSearch = (headers.get('cookie') ?? '').includes('buvid3=GUEST-BUVID3-TOKEN')
        return Response.json({
          code: 0,
          data: {
            result: [
              { bvid: 'BV1wrong00001', title: '无关视频' },
              { bvid: SAMPLE_BVID_2, title: '<em class="keyword">棗いつき</em> - 回葬列車 非官方同人MV' },
            ],
          },
        })
      }
      return baseFetch(input, init)
    })

    const urlLessArkJson = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      desc: '哔哩哔哩',
      prompt: '[QQ小程序]哔哩哔哩',
      meta: {
        detail_1: {
          appid: '1109937557',
          title: '哔哩哔哩',
          desc: '棗いつき - 回葬列車 非官方同人MV',
        },
      },
    })

    const mockBot = { platform: 'luckylillia', selfId: '999' } as any
    const extracted = await extractRichMessageContent({
      elements: [h('ntqq:ark', { data: urlLessArkJson })],
      bot: mockBot,
    })
    const candidates = extractBilibiliLinks({
      text: extracted.text,
      cardLinks: extracted.cardLinks,
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0].kind).toBe('title_search')

    const cache = new BilibiliVideoCache({
      dataDir: dir,
      config: { enabled: true, maxQuality: 720 },
      fetchImpl,
      ffmpegAvailableOverride: false,
      skipSsrfCheckForTests: true,
      flushDebounceMs: 0,
    })
    const res = await cache.resolveAndCache(candidates[0], { scopeId: 'group:title' })
    expect(sawGuestCookieOnSearch).toBe(true)
    expect(res.status).toBe('cached')
    if (res.status === 'cached') {
      expect(res.entry.bvid).toBe(SAMPLE_BVID_2)
    }
  })

  it('quotes a historical LLBot 9.x <ntqq:ark> Bilibili card fetched via Satori XML getMessage(), caches it, and mounts it to agy-cli', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-bili-quote-ntqq-'))
    cleanupDirs.push(dataDir)

    const { fetchImpl } = buildMockBilibiliFetch({
      bvid: SAMPLE_BVID,
      title: '棗いつき - 回葬列車 非官方同人MV',
      ownerName: '同人作者',
      useDash: false,
    })

    const bilibiliCache = new BilibiliVideoCache({
      dataDir,
      config: { enabled: true, cacheTtlDays: 3, maxQuality: 720, parseWaitTimeoutMs: 5000 },
      fetchImpl,
      ffmpegAvailableOverride: false,
      skipSsrfCheckForTests: true,
      flushDebounceMs: 0,
    })

    const capturedRequests: AgyRunRequest[] = []
    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedRequests.push(req)
        return { text: '这个像素风回葬列车MV太神了！', model: 'gemini-4-neon-medium', durationMs: 10, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const app = await createTestApp()
    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true, enableWebSearch: false },
      chat: { passiveReplyProbability: 0, cooldownMs: 0 },
      presence: { enabled: false },
      bilibili: { enabled: true, cacheTtlDays: 3, maxQuality: 720, parseWaitTimeoutMs: 5000 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        bilibiliCache,
        dataDir,
      }),
    )
    await new Promise((r) => setTimeout(r, 60))

    const historicalArkJson = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      desc: '哔哩哔哩',
      prompt: '[QQ小程序]哔哩哔哩',
      meta: {
        detail_1: {
          appid: '1109937557',
          title: '哔哩哔哩',
          desc: '棗いつき - 回葬列車 非官方同人MV',
          qqdocurl: 'https://b23.tv/QuotedArk88',
        },
      },
    })
    const historicalSatoriXml = h('ntqq:ark', { data: historicalArkJson }, [
      h.text('[QQ小程序]哔哩哔哩'),
    ]).toString()

    const bot = app.bot({ platform: 'luckylillia', selfId: 'bot-bili-q' })
    bot.getMessage = vi.fn(async (_channelId: string, messageId: string) => ({
      id: messageId,
      content: historicalSatoriXml,
      user: { id: 'u-orig', name: '原分享者' },
    })) as any

    const replies = await bot.receive('<quote id="hist-card-1"/><at id="bot-bili-q"/> 看看这个讲了什么', {
      guildId: 'g-quote-ark',
      userId: 'u-asker',
      name: '提问者',
    })

    expect(bot.getMessage).toHaveBeenCalledWith('g-quote-ark', 'hist-card-1')
    expect(replies[0]).toContain('回葬列车')
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].addDirs?.length).toBe(1)
    expect(capturedRequests[0].prompt).toContain('read_file')
    expect(capturedRequests[0].prompt).toContain(SAMPLE_BVID)
    expect(capturedRequests[0].prompt).toContain('.mp4')

    const cached = await bilibiliCache.listCachedVideos('group:g-quote-ark')
    expect(cached).toHaveLength(1)
    expect(cached[0].sightings.some((item) => item.messageId === 'hist-card-1')).toBe(true)

    await app.dispose()
  })
})
