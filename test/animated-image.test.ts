import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgyExecutor, AgyRunRequest } from '../src/agy/types.js'
import { StickerManager } from '../src/bot/stickers.js'
import * as LuckyGemini from '../src/index.js'
import {
  computeContactSheetGrid,
  inspectAnimatedImage,
  planAnimatedImageExtraction,
  resetAnimatedFfmpegProbeCache,
  selectAdaptiveFrameIndices,
  type AnimatedImageProcessor,
} from '../src/media/animated-image.js'
import {
  probeFfmpegAvailable,
  resetFfmpegProbeCache,
  resolveUsableFfmpegPath,
} from '../src/media/bilibili/wbi-api.js'
import { MediaStager, sniffMimeAndExt } from '../src/media/staging.js'
import { assembleChatPrompt } from '../src/prompt/assembler.js'
import { DEFAULT_PERSONA, DEFAULT_STYLE } from '../src/persona/presets.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

/** Synthesizes a valid minimal GIF89a with `frameDelaysCs.length` frames and specified centisecond delays. */
function buildSyntheticGif(frameDelaysCs: number[], width = 4, height = 4): Buffer {
  const parts: Buffer[] = []
  // Header + Logical Screen Descriptor (no global color table)
  const header = Buffer.alloc(13)
  header.write('GIF89a', 0, 'ascii')
  header.writeUInt16LE(width, 6)
  header.writeUInt16LE(height, 8)
  header[10] = 0x00
  parts.push(header)

  for (const delayCs of frameDelaysCs) {
    // Graphic Control Extension
    const gce = Buffer.from([
      0x21,
      0xf9,
      0x04,
      0x00,
      delayCs & 0xff,
      (delayCs >> 8) & 0xff,
      0x00,
      0x00,
    ])
    // Image Descriptor (1x1 local frame, no LCT) + LZW min code size + 1-byte subblock + terminator
    const img = Buffer.from([
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0x02, 0x02, 0x4c, 0x01, 0x00,
    ])
    parts.push(gce, img)
  }

  parts.push(Buffer.from([0x3b]))
  return Buffer.concat(parts)
}

/** Synthesizes a minimal WebP container with optional `ANIM` + `ANMF` chunks. */
function buildSyntheticWebp(frameDurationsMs: number[], width = 120, height = 80): Buffer {
  const chunks: Buffer[] = []
  const makeChunk = (fourCc: string, payload: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.write(fourCc, 0, 'ascii')
    head.writeUInt32LE(payload.length, 4)
    return payload.length % 2 === 1 ? Buffer.concat([head, payload, Buffer.from([0])]) : Buffer.concat([head, payload])
  }

  const vp8x = Buffer.alloc(10)
  vp8x[0] = frameDurationsMs.length > 1 ? 0x02 : 0x00
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  vp8x[4] = wMinus1 & 0xff
  vp8x[5] = (wMinus1 >> 8) & 0xff
  vp8x[6] = (wMinus1 >> 16) & 0xff
  vp8x[7] = hMinus1 & 0xff
  vp8x[8] = (hMinus1 >> 8) & 0xff
  vp8x[9] = (hMinus1 >> 16) & 0xff
  chunks.push(makeChunk('VP8X', vp8x))

  if (frameDurationsMs.length > 1) {
    chunks.push(makeChunk('ANIM', Buffer.alloc(6)))
    for (const dur of frameDurationsMs) {
      const anmf = Buffer.alloc(16)
      anmf[12] = dur & 0xff
      anmf[13] = (dur >> 8) & 0xff
      anmf[14] = (dur >> 16) & 0xff
      chunks.push(makeChunk('ANMF', anmf))
    }
  } else {
    chunks.push(makeChunk('VP8 ', Buffer.alloc(10)))
  }

  const body = Buffer.concat(chunks)
  const riff = Buffer.alloc(12)
  riff.write('RIFF', 0, 'ascii')
  riff.writeUInt32LE(4 + body.length, 4)
  riff.write('WEBP', 8, 'ascii')
  return Buffer.concat([riff, body])
}

/** Synthesizes a minimal PNG/APNG container with `IHDR`, optional `acTL` + `fcTL`, and `IEND`. */
function buildSyntheticApng(
  frames: Array<{ delayNum: number; delayDen: number }>,
  width = 64,
  height = 64,
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const makeChunk = (type: string, payload: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(payload.length, 0)
    head.write(type, 4, 'ascii')
    const crc = Buffer.alloc(4)
    return Buffer.concat([head, payload, crc])
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  const parts: Buffer[] = [sig, makeChunk('IHDR', ihdr)]

  if (frames.length > 1) {
    const actl = Buffer.alloc(8)
    actl.writeUInt32BE(frames.length, 0)
    parts.push(makeChunk('acTL', actl))
    for (let i = 0; i < frames.length; i++) {
      const fctl = Buffer.alloc(26)
      fctl.writeUInt32BE(i, 0)
      fctl.writeUInt16BE(frames[i].delayNum, 20)
      fctl.writeUInt16BE(frames[i].delayDen, 22)
      parts.push(makeChunk('fcTL', fctl))
    }
  }

  parts.push(makeChunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

async function runFfmpegTestFixture(args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', args, { shell: false, windowsHide: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg fixture exited with code ${code}`))
    })
  })
}

const cleanupDirs: string[] = []
afterEach(async () => {
  resetAnimatedFfmpegProbeCache()
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Animated image binary inspector', () => {
  it('distinguishes single-frame vs multi-frame GIF89a and computes exact frame count and duration', () => {
    const singleGif = buildSyntheticGif([10])
    expect(inspectAnimatedImage(singleGif)).toEqual({
      isAnimated: false,
      format: 'gif',
      frameCount: 1,
      durationMs: 0,
      width: 4,
      height: 4,
    })

    // 12 frames: delayCs 0/1 clamp to 100ms, delayCs 15 => 150ms
    const delays = [0, 1, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15]
    const animGif = buildSyntheticGif(delays, 320, 240)
    expect(inspectAnimatedImage(animGif)).toEqual({
      isAnimated: true,
      format: 'gif',
      frameCount: 12,
      durationMs: 2 * 100 + 10 * 150,
      width: 320,
      height: 240,
    })
  })

  it('detects animated WebP (VP8X/ANIM/ANMF) and static WebP accurately', () => {
    const staticWebp = buildSyntheticWebp([0], 200, 100)
    expect(inspectAnimatedImage(staticWebp)).toEqual({
      isAnimated: false,
      format: 'webp',
      frameCount: 1,
      durationMs: 0,
      width: 200,
      height: 100,
    })

    const animWebp = buildSyntheticWebp([120, 120, 260, 0], 180, 180)
    expect(inspectAnimatedImage(animWebp)).toEqual({
      isAnimated: true,
      format: 'webp',
      frameCount: 4,
      durationMs: 120 + 120 + 260 + 100,
      width: 180,
      height: 180,
    })
  })

  it('detects APNG (acTL/fcTL) vs static PNG accurately', () => {
    expect(inspectAnimatedImage(TINY_PNG)).toEqual({
      isAnimated: false,
      format: 'apng',
      frameCount: 1,
      durationMs: 0,
      width: 1,
      height: 1,
    })

    // delayDen=0 defaults to 100 per APNG spec
    const apng = buildSyntheticApng(
      [
        { delayNum: 25, delayDen: 0 },
        { delayNum: 1, delayDen: 2 },
        { delayNum: 250, delayDen: 1000 },
      ],
      128,
      96,
    )
    expect(inspectAnimatedImage(apng)).toEqual({
      isAnimated: true,
      format: 'apng',
      frameCount: 3,
      durationMs: 250 + 500 + 250,
      width: 128,
      height: 96,
    })
  })

  it('handles truncated or non-image payloads safely without throwing', () => {
    expect(inspectAnimatedImage(Buffer.from('not an image'))).toBeUndefined()
    expect(inspectAnimatedImage(Buffer.from('GIF89a'))).toBeUndefined()
    const truncatedGif = buildSyntheticGif([10, 10, 10]).subarray(0, 22)
    expect(() => inspectAnimatedImage(truncatedGif)).not.toThrow()
  })
})

describe('Option C hybrid extraction planning (adaptive up to 16 frames)', () => {
  it('selects evenly-spaced strictly increasing indices including both first and last frames', () => {
    expect(selectAdaptiveFrameIndices(10, 4)).toEqual([0, 3, 6, 9])
    expect(selectAdaptiveFrameIndices(3, 3)).toEqual([0, 1, 2])
    const sixteen = selectAdaptiveFrameIndices(120, 16)
    expect(sixteen.length).toBe(16)
    expect(sixteen[0]).toBe(0)
    expect(sixteen[15]).toBe(119)
    for (let i = 1; i < sixteen.length; i++) {
      expect(sixteen[i]).toBeGreaterThan(sixteen[i - 1])
    }
  })

  it('computes balanced contact-sheet grids up to 4x4', () => {
    expect(computeContactSheetGrid(2)).toEqual({ cols: 2, rows: 1 })
    expect(computeContactSheetGrid(3)).toEqual({ cols: 3, rows: 1 })
    expect(computeContactSheetGrid(4)).toEqual({ cols: 2, rows: 2 })
    expect(computeContactSheetGrid(5)).toEqual({ cols: 3, rows: 2 })
    expect(computeContactSheetGrid(6)).toEqual({ cols: 3, rows: 2 })
    expect(computeContactSheetGrid(9)).toEqual({ cols: 3, rows: 3 })
    expect(computeContactSheetGrid(12)).toEqual({ cols: 4, rows: 3 })
    expect(computeContactSheetGrid(16)).toEqual({ cols: 4, rows: 4 })
  })

  it('uses contact_sheet for short animations (<= 4s) and slow low-frame slideshows, scaling adaptively up to 16 frames', () => {
    // Tiny 2-frame sticker
    const twoFrame = planAnimatedImageExtraction({
      isAnimated: true,
      format: 'gif',
      frameCount: 2,
      durationMs: 400,
    })
    expect(twoFrame.mode).toBe('contact_sheet')
    expect(twoFrame.targetFrames).toBe(2)
    expect(twoFrame.grid).toEqual({ cols: 2, rows: 1 })

    // Fast 0.6s 12-frame meme -> 4 frames (2x2)
    const fastMeme = planAnimatedImageExtraction({
      isAnimated: true,
      format: 'gif',
      frameCount: 12,
      durationMs: 600,
    })
    expect(fastMeme.mode).toBe('contact_sheet')
    expect(fastMeme.targetFrames).toBe(4)
    expect(fastMeme.grid).toEqual({ cols: 2, rows: 2 })

    // 2.2s 30-frame meme -> 9 frames (3x3)
    const mediumMeme = planAnimatedImageExtraction({
      isAnimated: true,
      format: 'gif',
      frameCount: 30,
      durationMs: 2200,
    })
    expect(mediumMeme.mode).toBe('contact_sheet')
    expect(mediumMeme.targetFrames).toBe(9)
    expect(mediumMeme.grid).toEqual({ cols: 3, rows: 3 })

    // 3.8s 80-frame meme -> capped at 16 frames (4x4)
    const denseShort = planAnimatedImageExtraction({
      isAnimated: true,
      format: 'gif',
      frameCount: 80,
      durationMs: 3800,
    })
    expect(denseShort.mode).toBe('contact_sheet')
    expect(denseShort.targetFrames).toBe(16)
    expect(denseShort.grid).toEqual({ cols: 4, rows: 4 })

    // Long 9s slideshow with only 3 frames -> stays contact_sheet (3x1)
    const slowSlideshow = planAnimatedImageExtraction({
      isAnimated: true,
      format: 'gif',
      frameCount: 3,
      durationMs: 9000,
    })
    expect(slowSlideshow.mode).toBe('contact_sheet')
    expect(slowSlideshow.targetFrames).toBe(3)
  })

  it('switches to 1fps paced MP4 for long animations (> 4s, >= 5 frames) and caps at 16 frames', () => {
    const sixSec = planAnimatedImageExtraction({
      isAnimated: true,
      format: 'gif',
      frameCount: 90,
      durationMs: 6000,
    })
    expect(sixSec.mode).toBe('mp4')
    expect(sixSec.targetFrames).toBe(9)
    expect(sixSec.frameIndices[0]).toBe(0)
    expect(sixSec.frameIndices[sixSec.frameIndices.length - 1]).toBe(89)

    const veryLong = planAnimatedImageExtraction({
      isAnimated: true,
      format: 'gif',
      frameCount: 600,
      durationMs: 30_000,
    })
    expect(veryLong.mode).toBe('mp4')
    expect(veryLong.targetFrames).toBe(16)
    expect(veryLong.frameIndices.length).toBe(16)
    expect(veryLong.frameIndices[0]).toBe(0)
    expect(veryLong.frameIndices[15]).toBe(599)
  })
})

describe('MediaStager animated image integration', () => {
  it('skips animated processor for static images, expands animated images when enabled, preserves raw bytes when disabled, and falls back gracefully', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-anim-stage-'))
    cleanupDirs.push(dir)

    const calls: Array<{ format: string; frameCount: number; maxFrames: number }> = []
    const mockProcessor: AnimatedImageProcessor = async (params) => {
      calls.push({
        format: params.info.format,
        frameCount: params.info.frameCount,
        maxFrames: params.maxFrames,
      })
      const outputPath = join(params.turnDir, `${params.baseName}_frames.png`)
      await writeFile(outputPath, TINY_PNG)
      return {
        mode: 'contact_sheet',
        outputPath,
        mime: 'image/png',
        sizeBytes: TINY_PNG.byteLength,
        extractedFrames: 4,
        grid: { cols: 2, rows: 2 },
        metadataSummary: '动图关键帧序列（原GIF 6帧/约0.6秒，抽4帧按2x2从左到右、从上到下排列）',
      }
    }

    const stager = new MediaStager(dir, undefined, { animatedImageProcessor: mockProcessor })

    // 1. Static PNG never triggers animated processor
    const staticBundle = await stager.stage([{ kind: 'image', data: TINY_PNG, label: '静态图' }])
    expect(calls.length).toBe(0)
    expect(staticBundle.files[0].mime).toBe('image/png')
    expect(staticBundle.files[0].metadataSummary).toBeUndefined()
    await staticBundle.cleanup()

    // 2. Multi-frame GIF triggers animated processor, replaces file, and removes original .gif
    const animGif = buildSyntheticGif([10, 10, 10, 10, 10, 10])
    const expandedBundle = await stager.stage([{ kind: 'sticker', data: animGif, label: '扭动猫猫' }])
    expect(calls).toEqual([{ format: 'gif', frameCount: 6, maxFrames: 16 }])
    expect(expandedBundle.files.length).toBe(1)
    expect(expandedBundle.files[0].kind).toBe('sticker')
    expect(expandedBundle.files[0].mime).toBe('image/png')
    expect(expandedBundle.files[0].localPath.endsWith('sticker_1_frames.png')).toBe(true)
    expect(expandedBundle.files[0].metadataSummary).toContain('动图关键帧序列')
    await expect(stat(join(expandedBundle.dir!, 'sticker_1.gif'))).rejects.toThrow()
    await expandedBundle.cleanup()

    // 3. expandAnimatedImages: false preserves raw animated GIF bytes (for sticker auto-collection)
    const rawBundle = await stager.stage([{ kind: 'sticker', data: animGif, label: '扭动猫猫' }], {
      expandAnimatedImages: false,
    })
    expect(calls.length).toBe(1)
    expect(rawBundle.files[0].mime).toBe('image/gif')
    expect(rawBundle.files[0].localPath.endsWith('sticker_1.gif')).toBe(true)
    expect((await readFile(rawBundle.files[0].localPath)).equals(animGif)).toBe(true)
    await rawBundle.cleanup()

    // 4. Fallback keeps original file with honest metadata note when conversion fails/unavailable
    const fallbackStager = new MediaStager(dir, undefined, {
      animatedImageProcessor: async () => undefined,
    })
    const fallbackBundle = await fallbackStager.stage([{ kind: 'image', data: animGif, label: '测试动图' }])
    expect(fallbackBundle.files[0].mime).toBe('image/gif')
    expect(fallbackBundle.files[0].localPath.endsWith('image_1.gif')).toBe(true)
    expect(fallbackBundle.files[0].metadataSummary).toContain('原动图')
    expect(fallbackBundle.files[0].metadataSummary).toContain('首帧')
    await fallbackBundle.cleanup()
  })

  it('converts real short GIF, long GIF, and APNG end-to-end with ffmpeg when installed', async () => {
    const hasFfmpeg = await probeFfmpegAvailable('ffmpeg')
    if (!hasFfmpeg) return

    const dir = await mkdtemp(join(tmpdir(), 'lg-anim-ffmpeg-'))
    cleanupDirs.push(dir)

    // Build a 12-frame 2.4s short GIF (contact sheet branch)
    const shortGifPath = join(dir, 'short.gif')
    await runFfmpegTestFixture([
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x120:rate=5:duration=2.4',
      shortGifPath,
    ])
    const shortGifBytes = await readFile(shortGifPath)

    // Build a 30-frame 6.0s long GIF (1fps paced MP4 branch)
    const longGifPath = join(dir, 'long.gif')
    await runFfmpegTestFixture([
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x120:rate=5:duration=6.0',
      longGifPath,
    ])
    const longGifBytes = await readFile(longGifPath)

    // Build a 3-frame 1.5s APNG (contact sheet branch)
    const apngPath = join(dir, 'anim.png')
    await runFfmpegTestFixture([
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=120x90:rate=2:duration=1.5',
      '-f',
      'apng',
      '-plays',
      '0',
      apngPath,
    ])
    const apngBytes = await readFile(apngPath)

    const stager = new MediaStager(dir, undefined, { ffmpegPath: 'ffmpeg' })
    const warnings: string[] = []
    const bundle = await stager.stage(
      [
        { kind: 'sticker', data: shortGifBytes, label: '短动图' },
        { kind: 'image', data: longGifBytes, label: '长动图' },
        { kind: 'image', data: apngBytes, label: '动态PNG' },
      ],
      { onWarn: (msg) => warnings.push(msg) },
    )

    expect(warnings).toEqual([])
    expect(bundle.files.length).toBe(3)

    // 1. Short GIF -> contact-sheet PNG
    const shortStaged = bundle.files[0]
    expect(shortStaged.mime).toBe('image/png')
    expect(shortStaged.localPath.endsWith('sticker_1_frames.png')).toBe(true)
    expect(shortStaged.metadataSummary).toContain('动图关键帧序列')
    expect(sniffMimeAndExt(await readFile(shortStaged.localPath)).mime).toBe('image/png')
    await expect(stat(join(bundle.dir!, 'sticker_1.gif'))).rejects.toThrow()

    // 2. Long GIF -> 1fps paced MP4
    const longStaged = bundle.files[1]
    expect(longStaged.mime).toBe('video/mp4')
    expect(longStaged.localPath.endsWith('image_2_anim.mp4')).toBe(true)
    expect(longStaged.metadataSummary).toContain('动图转视频')
    expect(longStaged.metadataSummary).toContain('1fps')
    expect(sniffMimeAndExt(await readFile(longStaged.localPath)).mime).toBe('video/mp4')
    await expect(stat(join(bundle.dir!, 'image_2.gif'))).rejects.toThrow()

    // 3. APNG -> contact-sheet PNG
    const apngStaged = bundle.files[2]
    expect(apngStaged.mime).toBe('image/png')
    expect(apngStaged.localPath.endsWith('image_3_frames.png')).toBe(true)
    expect(apngStaged.metadataSummary).toContain('原APNG')
    expect(sniffMimeAndExt(await readFile(apngStaged.localPath)).mime).toBe('image/png')

    // Prompt renders metadataSummary clearly for agy-cli
    const assembled = assembleChatPrompt({
      persona: DEFAULT_PERSONA,
      style: DEFAULT_STYLE,
      workingMessages: [],
      triggerMessage: { userId: 'u1', userName: '测试员', content: '看看这几张动图' },
      stagedMedia: bundle.files,
    })
    expect(assembled.prompt).toContain('动图关键帧序列')
    expect(assembled.prompt).toContain('动图转视频')
    expect(assembled.prompt).toContain('动图已预处理为关键帧序列图或视频')

    await bundle.cleanup()
  })

  it('resolves Windows ffmpeg even when inherited process PATH is stale, while respecting explicit custom paths', async () => {
    resetFfmpegProbeCache()
    expect(await resolveUsableFfmpegPath('__definitely_missing_ffmpeg_binary__')).toBeUndefined()

    if (process.platform === 'win32' && (await probeFfmpegAvailable('ffmpeg'))) {
      resetFfmpegProbeCache()
      const originalPath = process.env.PATH
      const originalPathKey = process.env.Path
      try {
        // Simulate a long-running desktop host (e.g. LuckyLillia-Desktop) whose inherited PATH lacks FFmpeg.
        process.env.PATH = 'C:\\Windows\\System32'
        process.env.Path = 'C:\\Windows\\System32'
        const resolved = await resolveUsableFfmpegPath('ffmpeg')
        expect(resolved).toBeTruthy()
        expect(resolved!.toLowerCase()).toContain('ffmpeg')
      } finally {
        if (originalPath !== undefined) process.env.PATH = originalPath
        if (originalPathKey !== undefined) process.env.Path = originalPathKey
        resetFfmpegProbeCache()
      }
    }
  })

  it('recovers recent unquoted animated images when user asks about 动图/GIF and keeps raw GIF bytes during auto-collection', async () => {
    const app = await createTestApp()
    const capturedRequests: AgyRunRequest[] = []
    const mockExecutor: AgyExecutor = {
      async run(req) {
        capturedRequests.push(req)
        return { text: '看清整个动图啦', model: 'mock', durationMs: 5, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true },
      chat: {
        passiveReplyProbability: 0,
        cooldownMs: 0,
        autoCollectStickers: true,
      },
      presence: { enabled: false },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
      bilibili: { ffmpegPath: '__nonexistent_ffmpeg__' },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor: mockExecutor }))
    await new Promise((r) => setTimeout(r, 60))

    const bot = app.bot({ platform: 'luckylillia', selfId: '88888' })
    const animGif = buildSyntheticGif([15, 15, 15, 15])
    const animGifDataUrl = `data:image/gif;base64,${animGif.toString('base64')}`

    // Step 1: User posts a standalone animated sticker (observed + auto-collected)
    await bot.receive(`<img src="${animGifDataUrl}" subType="1" summary="跳舞猫"/>`, {
      guildId: 'g-anim',
      userId: 'u-1',
      name: '小陈',
    })
    await new Promise((r) => setTimeout(r, 80))

    // Verify auto-collected sticker preserved the raw animated GIF bytes intact
    const globalDir = await app.ctx.storage.dir('global')
    const stickerMgr = new StickerManager(globalDir)
    const collected = await stickerMgr.list()
    expect(collected.length).toBe(1)
    expect(collected[0].mime).toBe('image/gif')
    const savedSticker = await stickerMgr.readStickerFile(collected[0].id)
    expect(savedSticker?.bytes.equals(animGif)).toBe(true)

    // Step 2: Unquoted follow-up mentioning "动图" recovers the cached GIF
    await bot.receive('<at id="88888"/> 刚才那个动图啥意思', {
      guildId: 'g-anim',
      userId: 'u-1',
      name: '小陈',
    })
    expect(capturedRequests.length).toBe(1)
    expect(capturedRequests[0].addDirs?.length).toBe(1)
    expect(capturedRequests[0].prompt).toContain('原动图（共4帧')

    // Step 3: Case-insensitive "GIF" also triggers media recovery
    await bot.receive('<at id="88888"/> 这个 GIF 好魔性', {
      guildId: 'g-anim',
      userId: 'u-1',
      name: '小陈',
    })
    expect(capturedRequests.length).toBe(2)
    expect(capturedRequests[1].addDirs?.length).toBe(1)

    await app.dispose()
  })
})
