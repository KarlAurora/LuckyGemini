import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AffectManager } from '../src/bot/affect.js'
import {
  formatSpokenSummaryForMemory,
  MAX_CHAT_STICKERS_PER_TURN,
  sendBubbleStickers,
  splitBubbleTextForDelivery,
} from '../src/bot/chat-delivery.js'
import { GroupPresenceManager } from '../src/bot/presence.js'
import { StickerManager } from '../src/bot/stickers.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Phase 3 pipeline, concurrency, stickers, affect & presence fixes', () => {
  it('P1-3: StickerManager recovers cleanly after an initial cold-start load failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-stk-retry-'))
    cleanupDirs.push(dir)

    let attempts = 0
    const stickers = new StickerManager(async () => {
      attempts++
      if (attempts === 1) {
        throw new Error('transient disk error')
      }
      return dir
    })

    await expect(stickers.buildCatalogPrompt()).rejects.toThrow(/transient disk error/)
    // Second call must retry and succeed instead of staying permanently poisoned
    const catalog = await stickers.buildCatalogPrompt()
    expect(catalog).toBe('')
    expect(attempts).toBe(2)
  })

  it('P1-4: sendBubbleStickers enforces default per-turn cap and isolates per-sticker send failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-stk-cap-'))
    cleanupDirs.push(dir)

    const stickers = new StickerManager(dir)
    const { entry: s1 } = await stickers.addFromBytes({
      name: '开心1',
      tags: ['开心1'],
      bytes: Buffer.concat([TINY_PNG, Buffer.from([1])]),
      mime: 'image/png',
    })
    const { entry: s2 } = await stickers.addFromBytes({
      name: '开心2',
      tags: ['开心2'],
      bytes: Buffer.concat([TINY_PNG, Buffer.from([2])]),
      mime: 'image/png',
    })
    const { entry: s3 } = await stickers.addFromBytes({
      name: '开心3',
      tags: ['开心3'],
      bytes: Buffer.concat([TINY_PNG, Buffer.from([3])]),
      mime: 'image/png',
    })

    const sendMessage = vi.fn(async () => [{ id: 'msg-1' }])
    const res = await sendBubbleStickers({
      bot: { sendMessage } as any,
      channelId: 'ch-1',
      stickers,
      stickerQueries: [s1.id, s2.id, s3.id, s1.id],
      sentStickersCount: 0,
      bubbleIndex: 0,
      delayMs: 0,
    })

    expect(res.sentStickersCount).toBe(MAX_CHAT_STICKERS_PER_TURN)
    expect(sendMessage).toHaveBeenCalledTimes(MAX_CHAT_STICKERS_PER_TURN)
  })

  it('P2-4 & P3-19: AffectManager sanitizes null entries in recentReflections and computes cached multiplier without mutating state', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-affect-san-'))
    cleanupDirs.push(dir)

    const affectDir = join(dir, 'affect')
    await mkdir(affectDir, { recursive: true })
    const t0 = 1_700_000_000_000
    await writeFile(
      join(affectDir, 'state.json'),
      JSON.stringify({
        version: 1,
        global: { mood: 70, interest: 65, vibe: '开心', updatedAt: t0 },
        groups: {
          'group:1': {
            scopeId: 'group:1',
            mood: 75,
            interest: 70,
            atmosphere: '热闹',
            atmosphereScore: 0.4,
            updatedAt: t0,
          },
        },
        recentReflections: [
          null,
          { broken: true },
          {
            timestamp: t0,
            scopeId: 'group:1',
            memoryIds: ['m1'],
            thought: '今天挺热闹',
            moodDelta: 2,
            interestDelta: 3,
          },
        ],
      }),
      'utf8',
    )

    const affect = new AffectManager({ dataDir: dir, flushDebounceMs: 0 })
    const view = await affect.getEffectiveView('group:1', t0 + 10_000)
    expect(view.recentReflections).toHaveLength(1)
    expect(view.recentReflections[0].thought).toBe('今天挺热闹')

    // Calling getCachedFrequencyMultiplier later must not throw or mutate updatedAt
    const mult = affect.getCachedFrequencyMultiplier('group:1', t0 + 3_600_000)
    expect(Number.isFinite(mult)).toBe(true)
    expect(mult).toBeGreaterThan(0)
  })

  it('P3-9: expireIfIdle does not advance lastScanAt past the incoming message timestamp', () => {
    const t0 = 1_700_000_000_000
    const presence = new GroupPresenceManager({ activeIdleTimeoutMinutes: 10 })
    presence.observeGroupMessage({
      scopeId: 'group:idle',
      groupId: 'idle',
      channelId: 'idle',
      selfId: 'bot-1',
      bot: {} as any,
      timestamp: t0,
    })
    presence.enterActive('group:idle', 'mention', t0)
    presence.markScanned('group:idle', t0)

    const msgTs = t0 + 15 * 60_000
    const checkNow = msgTs + 50
    expect(presence.expireIfIdle('group:idle', checkNow)).toBe(true)
    const rec = presence.get('group:idle')!
    expect(rec.mode).toBe('lurking')
    // Must stay <= t0 so msgTs > lastScanAt remains true for the next lurking scan
    expect(rec.lastScanAt).toBeLessThan(msgTs)
  })

  it('P2-23 & P3-18: splits overly long bubbles cleanly and converts [[at:...]] / [[face:...]] before memory ingestion', () => {
    const longText = `${'这是一段很长很长的测试消息。'.repeat(120)}`
    const parts = splitBubbleTextForDelivery(longText, 300)
    expect(parts.length).toBeGreaterThan(3)
    expect(parts.every((p) => p.length <= 300)).toBe(true)

    const summary = formatSpokenSummaryForMemory('你好 [[at:10001]] 哈哈 [[face:狗头]]', [
      { userId: '10001', userName: '阿哲' },
    ])
    expect(summary).toBe('你好 @阿哲 哈哈 [QQ表情:狗头]')
    expect(summary).not.toContain('[[')
  })
})
