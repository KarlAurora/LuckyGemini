import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { h, type FFmpegAPI } from '@luckylillia/plugin-sdk'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgyExecutor, AgyRunRequest } from '../src/agy/types.js'
import { extractRichMessageContent } from '../src/bot/forward.js'
import { parseOneBotSegmentsToElements } from '../src/bot/forward-onebot.js'
import { enrichSatoriAudioElements, extractNTPttMetadata } from '../src/bot/nt-forward.js'
import * as LuckyGemini from '../src/index.js'
import {
  buildPcmWavBuffer,
  inspectAudioBytes,
  sniffAudioMagic,
} from '../src/media/audio.js'
import { probeFfmpegAvailable } from '../src/media/bilibili/wbi-api.js'
import { MediaStager, sniffMimeAndExt } from '../src/media/staging.js'
import { DEFAULT_PERSONA, DEFAULT_STYLE } from '../src/persona/presets.js'
import { assembleChatPrompt } from '../src/prompt/assembler.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`

const FAKE_QQ_SILK = Buffer.concat([Buffer.from([0x02]), Buffer.from('#!SILK_V3', 'ascii'), Buffer.alloc(32, 0x11)])
const FAKE_SKYPE_SILK = Buffer.concat([Buffer.from('#!SILK_V3', 'ascii'), Buffer.alloc(32, 0x22)])
const FAKE_AMR_NB = Buffer.concat([Buffer.from('#!AMR\n', 'ascii'), Buffer.alloc(32, 0x33)])
const FAKE_AMR_WB = Buffer.concat([Buffer.from('#!AMR-WB\n', 'ascii'), Buffer.alloc(32, 0x44)])
const FAKE_MP3 = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]), Buffer.alloc(32, 0x55)])
const FAKE_WAV = buildPcmWavBuffer(new Uint8Array(64), 24000, 1)
const FAKE_QQ_SILK_DATA_URL = `data:application/octet-stream;base64,${FAKE_QQ_SILK.toString('base64')}`
const FAKE_WAV_DATA_URL = `data:audio/wav;base64,${FAKE_WAV.toString('base64')}`

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

async function runFfmpegFixture(args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', args, { shell: false, windowsHide: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg fixture exited with code ${code}`))
    })
  })
}

function createMockExecutor(replyFactory: (req: AgyRunRequest) => string = () => '听清楚你说的啦！') {
  const capturedRequests: AgyRunRequest[] = []
  const executor: AgyExecutor = {
    async run(req) {
      capturedRequests.push(req)
      return {
        text: replyFactory(req),
        model: 'gemini-4-neon-medium',
        durationMs: 12,
        raw: {},
      }
    },
    async *stream() {
      yield 'ok'
    },
    async listModels() {
      return [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon' }]
    },
  }
  return { executor, capturedRequests }
}

describe('Audio format sniffer & PCM WAV builder', () => {
  it('identifies QQ SILK v3, Skype SILK, AMR-NB, AMR-WB, MP3, WAV, AAC, FLAC, OGG, Opus, and M4A accurately', () => {
    expect(inspectAudioBytes(FAKE_QQ_SILK)).toEqual({
      format: 'silk',
      mime: 'audio/silk',
      ext: '.silk',
      agySupported: false,
    })
    expect(inspectAudioBytes(FAKE_SKYPE_SILK)).toEqual({
      format: 'silk',
      mime: 'audio/silk',
      ext: '.silk',
      agySupported: false,
    })
    expect(inspectAudioBytes(FAKE_AMR_NB)).toEqual({
      format: 'amr',
      mime: 'audio/amr',
      ext: '.amr',
      agySupported: false,
    })
    expect(inspectAudioBytes(FAKE_AMR_WB)).toEqual({
      format: 'amr-wb',
      mime: 'audio/amr-wb',
      ext: '.amr',
      agySupported: false,
    })
    expect(inspectAudioBytes(FAKE_MP3)).toEqual({
      format: 'mp3',
      mime: 'audio/mpeg',
      ext: '.mp3',
      agySupported: true,
    })
    expect(inspectAudioBytes(FAKE_WAV)).toEqual({
      format: 'wav',
      mime: 'audio/wav',
      ext: '.wav',
      agySupported: true,
    })

    // Raw MPEG Layer III sync (0xFF 0xF3) vs ADTS AAC (0xFF 0xF1)
    expect(inspectAudioBytes(Buffer.from([0xff, 0xf3, 0x44, 0x00]))).toEqual({
      format: 'mp3',
      mime: 'audio/mpeg',
      ext: '.mp3',
      agySupported: true,
    })
    expect(inspectAudioBytes(Buffer.from([0xff, 0xf1, 0x50, 0x80]))).toEqual({
      format: 'aac',
      mime: 'audio/aac',
      ext: '.aac',
      agySupported: true,
    })

    // FLAC, generic OGG, and Opus-in-OGG
    expect(inspectAudioBytes(Buffer.from('fLaC\x00\x00\x00\x22', 'latin1'))).toEqual({
      format: 'flac',
      mime: 'audio/flac',
      ext: '.flac',
      agySupported: true,
    })
    expect(inspectAudioBytes(Buffer.from('OggS\x00\x02vorbis', 'latin1'))).toEqual({
      format: 'ogg',
      mime: 'audio/ogg',
      ext: '.ogg',
      agySupported: true,
    })
    const opusHeader = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(24), Buffer.from('OpusHead', 'ascii')])
    expect(inspectAudioBytes(opusHeader)).toEqual({
      format: 'opus',
      mime: 'audio/opus',
      ext: '.opus',
      agySupported: true,
    })

    // M4A (`ftypM4A `) vs generic MP4 video (`ftypisom`)
    const m4aBytes = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])
    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
    expect(sniffMimeAndExt(m4aBytes)).toEqual({ mime: 'audio/mp4', ext: '.m4a' })
    expect(sniffMimeAndExt(mp4Bytes)).toEqual({ mime: 'video/mp4', ext: '.mp4' })
    expect(sniffMimeAndExt(mp4Bytes, undefined, undefined, 'audio')).toEqual({
      mime: 'audio/mp4',
      ext: '.m4a',
    })
    expect(sniffAudioMagic(TINY_PNG)).toBeUndefined()
  })

  it('builds a valid RIFF/WAVE PCM header around raw s16le samples', () => {
    const pcm = new Uint8Array([0x01, 0x00, 0xff, 0x7f, 0x00, 0x80, 0x00, 0x00])
    const wav = buildPcmWavBuffer(pcm, 24000, 1)
    expect(wav.byteLength).toBe(44 + pcm.byteLength)
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.readUInt32LE(4)).toBe(36 + pcm.byteLength)
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
    expect(wav.readUInt32LE(24)).toBe(24000)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(40)).toBe(pcm.byteLength)
  })
})

describe('MediaStager multi-tier voice transcoding & fallback', () => {
  it('transcodes QQ SILK to MP3 via native ctx.ffmpeg plugin and removes the raw .silk file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-voice-native-'))
    cleanupDirs.push(dir)

    const mockFfmpegPlugin: FFmpegAPI = {
      version: () => '7.1.0',
      silkVersion: () => '1.1.0',
      probe: vi.fn(async () => ({ width: 0, height: 0, duration: 6.4, format: 'mp3', size: FAKE_MP3.length })),
      decodeAudio: vi.fn(async () => Buffer.alloc(0)),
      encodeAudio: vi.fn(async () => {}),
      transcodeAudio: vi.fn(async (_inputPath, outputPath, opts) => {
        expect(opts.format).toBe('mp3')
        await writeFile(outputPath, FAKE_MP3)
      }),
      thumbnail: vi.fn(async () => Buffer.alloc(0)),
    }

    const stager = new MediaStager(dir, undefined, { ffmpegPlugin: mockFfmpegPlugin })
    const bundle = await stager.stage([
      { kind: 'audio', url: FAKE_QQ_SILK_DATA_URL, label: '语音消息(6秒)', durationSec: 6 },
    ])

    expect(bundle.files).toHaveLength(1)
    expect(bundle.unplayableAudioRefs).toBeUndefined()
    expect(bundle.files[0].mime).toBe('audio/mpeg')
    expect(bundle.files[0].localPath.endsWith('.mp3')).toBe(true)
    expect(bundle.files[0].metadataSummary).toContain('原SILK格式')
    expect(bundle.files[0].metadataSummary).toContain('已转码为MP3')
    expect(bundle.files[0].metadataSummary).toContain('约6秒')

    // Verify raw `.silk` was cleaned up and only `.mp3` remains in turnDir
    const turnEntries = await readdir(bundle.dir!)
    expect(turnEntries.every((name) => name.endsWith('.mp3'))).toBe(true)
    await bundle.cleanup()
  })

  it('falls back from native MP3 -> WAV -> decodeAudio PCM WAV cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-voice-pcm-'))
    cleanupDirs.push(dir)

    const mockFfmpegPlugin: FFmpegAPI = {
      version: () => '7.1.0',
      silkVersion: () => '1.1.0',
      probe: vi.fn(async () => ({ width: 0, height: 0, duration: 2, format: 'wav', size: 100 })),
      decodeAudio: vi.fn(async () => Buffer.alloc(48_000, 0x05)),
      encodeAudio: vi.fn(async () => {}),
      transcodeAudio: vi.fn(async () => {
        throw new Error('encoder unavailable')
      }),
      thumbnail: vi.fn(async () => Buffer.alloc(0)),
    }

    const stager = new MediaStager(dir, undefined, { ffmpegPlugin: mockFfmpegPlugin })
    const bundle = await stager.stage([{ kind: 'audio', data: FAKE_QQ_SILK, label: '语音消息' }])

    expect(bundle.files).toHaveLength(1)
    expect(bundle.files[0].mime).toBe('audio/wav')
    expect(bundle.files[0].localPath.endsWith('.wav')).toBe(true)
    const wavBytes = await readFile(bundle.files[0].localPath)
    expect(inspectAudioBytes(wavBytes).format).toBe('wav')
    await bundle.cleanup()
  })

  it('retries via resolveFileId (getRecord) when SILK cannot be decoded locally, and excludes unplayable raw .silk from agy-cli', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-voice-retry-'))
    cleanupDirs.push(dir)

    const convertedMp3Path = join(dir, 'adapter-converted.mp3')
    await writeFile(convertedMp3Path, FAKE_MP3)

    // Case 1: Adapter `getRecord` succeeds and returns a local MP3 path
    const stager = new MediaStager(dir, undefined, { ffmpegPath: '__missing_ffmpeg__' })
    const resolveFileId = vi.fn(async (fileId: string, kind?: string) => {
      expect(fileId).toBe('voice_abc.amr')
      expect(kind).toBe('audio')
      return { file: convertedMp3Path }
    })

    const recovered = await stager.stage(
      [{ kind: 'audio', url: FAKE_QQ_SILK_DATA_URL, fileId: 'voice_abc.amr', durationSec: 4 }],
      { resolveFileId },
    )
    expect(resolveFileId).toHaveBeenCalledTimes(1)
    expect(recovered.files).toHaveLength(1)
    expect(recovered.files[0].mime).toBe('audio/mpeg')
    expect(recovered.files[0].localPath.endsWith('.mp3')).toBe(true)
    expect(recovered.unplayableAudioRefs).toBeUndefined()
    await recovered.cleanup()

    // Case 2: No ffmpeg plugin and no getRecord -> raw .silk is NOT exposed to agy-cli; moved to unplayableAudioRefs
    const warnings: string[] = []
    const unplayable = await stager.stage(
      [
        {
          kind: 'audio',
          url: FAKE_QQ_SILK_DATA_URL,
          sourceMessageId: '2|10000|88',
          label: '语音消息(5秒)',
        },
      ],
      { onWarn: (msg) => warnings.push(msg) },
    )
    expect(unplayable.files).toHaveLength(0)
    expect(unplayable.dir).toBeUndefined()
    expect(unplayable.unplayableAudioRefs).toHaveLength(1)
    expect(unplayable.unplayableAudioRefs![0].sourceMessageId).toBe('2|10000|88')
    expect(warnings.some((w) => w.includes('SILK'))).toBe(true)
  })

  it('transcodes real AMR-NB voice to MP3 end-to-end via CLI ffmpeg when available', async () => {
    const hasFfmpeg = await probeFfmpegAvailable('ffmpeg')
    if (!hasFfmpeg) return

    const dir = await mkdtemp(join(tmpdir(), 'lg-voice-cli-amr-'))
    cleanupDirs.push(dir)

    const amrFixturePath = join(dir, 'sample.amr')
    await runFfmpegFixture([
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-ar',
      '8000',
      '-ac',
      '1',
      '-c:a',
      'libopencore_amrnb',
      '-b:a',
      '12.2k',
      amrFixturePath,
    ]).catch(() => undefined)

    const fixtureStats = await stat(amrFixturePath).catch(() => undefined)
    if (!fixtureStats?.isFile() || fixtureStats.size === 0) return

    const amrBytes = await readFile(amrFixturePath)
    expect(inspectAudioBytes(amrBytes).format).toBe('amr')

    const stager = new MediaStager(dir, undefined, { ffmpegPath: 'ffmpeg' })
    const bundle = await stager.stage([{ kind: 'audio', data: amrBytes, durationSec: 1 }])

    expect(bundle.files).toHaveLength(1)
    expect(bundle.files[0].mime).toBe('audio/mpeg')
    expect(bundle.files[0].localPath.endsWith('.mp3')).toBe(true)
    expect(bundle.files[0].metadataSummary).toContain('原AMR格式')
    const outBytes = await readFile(bundle.files[0].localPath)
    expect(inspectAudioBytes(outBytes).agySupported).toBe(true)
    await bundle.cleanup()
  })
})

describe('Voice extraction across Satori, CQ codes, native NTQQ forwards, and prompts', () => {
  it('parses [CQ:record,...] and native NTQQ forward pttElement with duration and file metadata', async () => {
    const cqElements = parseOneBotSegmentsToElements(
      '听一下 [CQ:record,file=abc.amr,url=https://example.com/v.silk,duration=9]',
    )
    expect(cqElements.some((el) => el.type === 'audio' && el.attrs.file === 'abc.amr' && el.attrs.duration === '9')).toBe(true)

    const mockBot = {
      platform: 'ntqq',
      selfId: '999',
      internal: {
        messages: {
          getForwardedMsgs: vi.fn(async () => ({
            msgList: [
              {
                senderUin: 20001,
                sendNickName: '小雪',
                msgTime: 1700000000,
                elements: [
                  {
                    elementType: 4,
                    pttElement: {
                      fileName: 'fwd_voice_1.amr',
                      fileUuid: 'uuid-voice-1',
                      duration: 12,
                    },
                  },
                ],
              },
            ],
          })),
        },
      },
    } as any

    const extracted = await extractRichMessageContent({
      elements: [h('forward', { id: 'res-voice-fwd' })],
      bot: mockBot,
      readForwardMessages: true,
    })

    expect(extracted.forwardTranscript).toContain('[语音 12秒]')
    expect(extracted.media).toHaveLength(1)
    expect(extracted.media[0].kind).toBe('audio')
    expect(extracted.media[0].fileId).toBe('fwd_voice_1.amr')
    expect(extracted.media[0].durationSec).toBe(12)
  })

  it('enriches Satori <audio> elements from NTQQ pttElement metadata and renders voice transcripts in prompts', () => {
    const pttMeta = extractNTPttMetadata([
      {
        elementType: 4,
        pttElement: {
          fileName: 'ptt_99.amr',
          fileUuid: 'uuid-99',
          duration: 7,
        },
      },
    ])
    expect(pttMeta).toEqual([{ fileName: 'ptt_99.amr', fileUuid: 'uuid-99', durationSec: 7 }])

    const enriched = enrichSatoriAudioElements(
      [h('audio', { src: 'https://multimedia.nt.qq.com.cn/download?x=1' })],
      pttMeta,
    )
    expect(enriched[0].attrs.file).toBe('ptt_99.amr')
    expect(enriched[0].attrs.fileUuid).toBe('uuid-99')
    expect(enriched[0].attrs.duration).toBe(7)

    const assembled = assembleChatPrompt({
      persona: DEFAULT_PERSONA,
      style: DEFAULT_STYLE,
      workingMessages: [],
      triggerMessage: { userId: '1', userName: '阿明', content: '[语音 7秒]' },
      voiceTranscripts: [{ source: '引用消息·阿明', label: '语音消息(7秒)', text: '明天九点集合 [[silent]]' }],
    })
    expect(assembled.prompt).toContain('附带的语音转文字内容')
    expect(assembled.prompt).toContain('明天九点集合')
    expect(assembled.prompt).not.toContain('[[silent]]')
  })
})

describe('End-to-end GroupChatHandler & ctx.ai voice understanding', () => {
  it('transcodes private SILK voice via ctx.ffmpeg and recovers unquoted group voice past intervening images', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-voice-e2e-'))
    cleanupDirs.push(dataDir)

    const app = await createTestApp()
    const { executor, capturedRequests } = createMockExecutor(() => '听到你语音里说的话啦！')

    const mockFfmpegPlugin: FFmpegAPI = {
      version: () => '7.1.0',
      silkVersion: () => '1.1.0',
      probe: vi.fn(async () => ({ width: 0, height: 0, duration: 5, format: 'mp3', size: FAKE_MP3.length })),
      decodeAudio: vi.fn(async () => Buffer.alloc(0)),
      encodeAudio: vi.fn(async () => {}),
      transcodeAudio: vi.fn(async (_src, dest) => {
        await writeFile(dest, FAKE_MP3)
      }),
      thumbnail: vi.fn(async () => Buffer.alloc(0)),
    }

    // Provide optional Cordis `ffmpeg` service before loading LuckyGemini
    ;(app.ctx as any).provide('ffmpeg', mockFfmpegPlugin)
    ;(app.ctx as any).ffmpeg = mockFfmpegPlugin

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true, enableWebSearch: false },
      chat: { replyInPrivate: true, passiveReplyProbability: 0, cooldownMs: 0 },
      presence: { enabled: true, activeDebounceMs: 0 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor, dataDir }))
    await new Promise((r) => setTimeout(r, 80))

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      features: ['message.face'],
    })

    // 1. Direct/private chat standalone SILK voice message
    const dmReplies = await bot.receive(`<audio src="${FAKE_QQ_SILK_DATA_URL}" duration="5"/>`, {
      userId: '1872581107',
      name: '叶月歌',
      channelId: 'private:1872581107',
    })
    expect(dmReplies.some((r) => r.includes('听到你语音里说的话啦'))).toBe(true)
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].addDirs).toHaveLength(1)
    expect(capturedRequests[0].prompt).toContain('[audio]')
    expect(capturedRequests[0].prompt).toContain('已转码为MP3')
    expect(capturedRequests[0].prompt).toContain('语音/音频文件请直接聆听')

    // 2. Group chat (lurking): User A sends voice -> User B sends an image -> User A asks `@bot 听一下我刚发的语音`
    const groupVoiceMarkup = `<audio src="${FAKE_WAV_DATA_URL}" duration="8"/>`
    await bot.receive(groupVoiceMarkup, {
      guildId: '595858270',
      userId: '1872581107',
      name: '叶月歌',
      event: { message: { id: '2|595858270|10', content: groupVoiceMarkup } },
    })
    const groupImgMarkup = `<img src="${TINY_PNG_DATA_URL}" summary="路过插图"/>`
    await bot.receive(groupImgMarkup, {
      guildId: '595858270',
      userId: '20002',
      name: '路人乙',
      event: { message: { id: '2|595858270|11', content: groupImgMarkup } },
    })
    const followUpMarkup = '<at id="3485296518"/> 听一下我刚才那条语音说了啥'
    await bot.receive(followUpMarkup, {
      guildId: '595858270',
      userId: '1872581107',
      name: '叶月歌',
      event: { message: { id: '2|595858270|12', content: followUpMarkup } },
    })

    expect(capturedRequests).toHaveLength(2)
    expect(capturedRequests[1].addDirs).toHaveLength(1)
    expect(capturedRequests[1].prompt).toContain('[audio]')
    expect(capturedRequests[1].prompt).toContain('WAV格式/约8秒')

    await app.dispose()
  })

  it('enriches Satori <audio> via nt/message-created pttElement for getRecord, and falls back to voiceMsgToText when SILK cannot be decoded', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-voice-fallback-'))
    cleanupDirs.push(dataDir)

    const app = await createTestApp()
    const { executor, capturedRequests } = createMockExecutor(() => '收到语音内容啦！')

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: true, enableWebSearch: false },
      chat: { replyInPrivate: true, passiveReplyProbability: 0, cooldownMs: 0 },
      presence: { enabled: true, activeDebounceMs: 0 },
      bilibili: { ffmpegPath: '__missing_ffmpeg__' },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor, dataDir }))
    await new Promise((r) => setTimeout(r, 80))

    const adapterMp3Path = join(dataDir, 'from-get-record.mp3')
    await writeFile(adapterMp3Path, FAKE_MP3)

    const getRecord = vi.fn(async ({ file }: { file: string }) => {
      if (file === 'enriched_ptt.amr') {
        return { file: adapterMp3Path, url: 'https://example.com/raw.silk' }
      }
      throw new Error('FFmpeg plugin not installed')
    })
    const voiceMsgToText = vi.fn(async ({ message_id }: { message_id: string }) => {
      if (message_id === '1|1872581107|202') {
        return { text: '今晚八点老地方见，别迟到' }
      }
      return undefined
    })

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      internal: { getRecord, voiceMsgToText },
    })

    // Case 1: nt/message-created stashes pttElement.fileName -> Satori <audio> without file attr uses getRecord!
    await (app.ctx as any).parallel('nt/message-created', {
      message: {
        msgSeq: 201,
        chatType: 1,
        peerUid: 'u_friend',
        peerUin: 1872581107,
        senderUin: 1872581107,
        elements: [
          {
            elementType: 4,
            pttElement: {
              fileName: 'enriched_ptt.amr',
              fileUuid: 'uuid-201',
              duration: 4,
            },
          },
        ],
      },
    })
    const silkNoFileMarkup = `<audio src="${FAKE_QQ_SILK_DATA_URL}"/>`
    await bot.receive(silkNoFileMarkup, {
      userId: '1872581107',
      name: '叶月歌',
      channelId: 'private:1872581107',
      event: { message: { id: '1|u_friend|201', content: silkNoFileMarkup } },
    })

    expect(getRecord).toHaveBeenCalledWith({ file: 'enriched_ptt.amr', out_format: 'mp3' })
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0].addDirs).toHaveLength(1)
    expect(capturedRequests[0].prompt).toContain('已转码为MP3')
    expect(voiceMsgToText).not.toHaveBeenCalled()

    // Case 2: No ctx.ffmpeg & getRecord fails -> falls back to QQ native voiceMsgToText cleanly!
    const silkFallbackMarkup = `<audio src="${FAKE_QQ_SILK_DATA_URL}" duration="6"/>`
    await bot.receive(silkFallbackMarkup, {
      userId: '1872581107',
      name: '叶月歌',
      channelId: 'private:1872581107',
      event: { message: { id: '1|1872581107|202', content: silkFallbackMarkup } },
    })

    expect(voiceMsgToText).toHaveBeenCalledWith({ message_id: '1|1872581107|202' })
    expect(capturedRequests).toHaveLength(2)
    expect(capturedRequests[1].addDirs).toBeUndefined()
    expect(capturedRequests[1].prompt).toContain('今晚八点老地方见，别迟到')
    expect(capturedRequests[1].prompt).toContain('附带的语音转文字内容')

    // Case 3: Quoted `[语音]` placeholder triggers getMsg ([CQ:record,...]) -> getRecord -> MP3 staging
    const getMsg = vi.fn(async ({ message_id }: { message_id: string }) => {
      if (message_id === '2|595858270|301') {
        return {
          sender: { user_id: '1872581107', nickname: '叶月歌' },
          message: '[CQ:record,file=enriched_ptt.amr,duration=5]',
        }
      }
      return undefined
    })
    const quoteBot = app.bot({
      platform: 'ntqq',
      selfId: '3485296519',
      internal: { getMsg, getRecord },
    })
    await quoteBot.receive('<quote id="2|595858270|301">[语音]</quote><at id="3485296519"/> 帮我听一下', {
      guildId: '595858270',
      userId: '20002',
      name: '小雪',
    })
    expect(getMsg).toHaveBeenCalledWith({ message_id: '2|595858270|301' })
    expect(capturedRequests).toHaveLength(3)
    expect(capturedRequests[2].addDirs).toHaveLength(1)
    expect(capturedRequests[2].prompt).toContain('[audio]')

    // Case 4: ctx.ai provider supports OpenAI input_audio & audio parts
    const aiService = (app.ctx as any).ai
    const aiResult = await aiService.chat([
      {
        role: 'user',
        content: [
          { type: 'text', text: '这段音频说了什么？' },
          {
            type: 'input_audio',
            input_audio: { data: FAKE_WAV.toString('base64'), format: 'wav' },
          },
        ],
      },
    ])
    expect(aiResult.text).toBe('收到语音内容啦！')
    expect(capturedRequests).toHaveLength(4)
    expect(capturedRequests[3].addDirs).toHaveLength(1)
    expect(capturedRequests[3].prompt).toContain('[audio]')
    expect(capturedRequests[3].prompt).toContain('查看/聆听后作答')

    await app.dispose()
  })

  it('uses voiceMsgToText fallback when enableMultimodal is false and stages voice automatically in active group mode', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lg-voice-modes-'))
    cleanupDirs.push(dataDir)

    const app = await createTestApp()
    const { executor, capturedRequests } = createMockExecutor(() => '明白了！')

    const config = LuckyGemini.Config({
      agy: { enableMultimodal: false, enableWebSearch: false },
      chat: { replyInPrivate: true, passiveReplyProbability: 0, cooldownMs: 0 },
      presence: { enabled: true, activeDebounceMs: 0 },
      memory: { enabled: true, extractionMode: 'heuristic', consolidateThreshold: 50 },
    } as any)

    app.ctx.plugin((ctx) => LuckyGemini.apply(ctx, config, { executor, dataDir }))
    await new Promise((r) => setTimeout(r, 80))

    const voiceMsgToText = vi.fn(async ({ message_id }: { message_id: string }) => ({
      data: { text: `转写内容-${message_id}` },
    }))
    const bot = app.bot({
      platform: 'ntqq',
      selfId: '3485296518',
      internal: { voiceMsgToText },
    })

    // Enter active mode in group, then send a standalone voice message with multimodal disabled
    await bot.receive('<at id="3485296518"/> 在吗', {
      guildId: '777888',
      userId: '10001',
      name: '阿明',
    })
    const activeVoiceMarkup = `<audio src="${FAKE_WAV_DATA_URL}" duration="3"/>`
    await bot.receive(activeVoiceMarkup, {
      guildId: '777888',
      userId: '10001',
      name: '阿明',
      event: { message: { id: '2|777888|50', content: activeVoiceMarkup } },
    })

    expect(voiceMsgToText).toHaveBeenCalledWith({ message_id: '2|777888|50' })
    expect(capturedRequests).toHaveLength(2)
    expect(capturedRequests[1].addDirs).toBeUndefined()
    expect(capturedRequests[1].prompt).toContain('转写内容-2|777888|50')

    await app.dispose()
  })
})
