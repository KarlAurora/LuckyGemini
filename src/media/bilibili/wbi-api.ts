import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { MS_PER_SECOND } from '../../utils/math.js'
import type { BilibiliDashPayload, BilibiliDashStream, BilibiliMaxQuality } from './types.js'

export const QUALITY_TO_QN: Record<BilibiliMaxQuality, number> = {
  1080: 80,
  720: 64,
  480: 32,
  360: 16,
}

export const QN_TO_LABEL: Record<number, string> = {
  80: '1080P',
  64: '720P',
  32: '480P',
  16: '360P',
}

export const DEFAULT_MAX_QN = 80
export const MAX_PROGRESSIVE_QN = 64
export const DEFAULT_PROGRESSIVE_FALLBACK_QN = 32
export const FNVAL_DASH = 16
export const FNVAL_PROGRESSIVE = 1

const WBI_MIXIN_KEY_LENGTH = 32
const WBI_FILTER_CHARS_REGEX = /[!'()*]/g
const CODEC_ID_AVC = 7
const CODEC_ID_HEVC = 12
const CODEC_ID_AV1 = 13
const BITS_PER_BYTE = 8
const DASH_CONTAINER_OVERHEAD_FACTOR = 1.05
const MP4_HEADER_PROBE_BYTES = 16
const MP4_FTYP_MIN_BYTES = 8
const FFMPEG_TIMEOUT_MS = 90_000
const FFMPEG_PROBE_TIMEOUT_MS = 5_000
const MAX_FFMPEG_STDERR_CHARS = 2_000

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
] as const

/** Computes Bilibili's 32-character WBI mixin key from `imgKey` and `subKey`. */
export function computeWbiMixinKey(imgKey: string, subKey: string): string {
  const raw = `${imgKey}${subKey}`
  let mixed = ''
  for (const index of WBI_MIXIN_KEY_ENC_TAB) {
    if (index < raw.length) mixed += raw[index]
  }
  return mixed.slice(0, WBI_MIXIN_KEY_LENGTH)
}

/** Signs Bilibili WBI query parameters with `wts` and MD5 `w_rid`. */
export function signWbiParams(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
  wtsSec = Math.floor(Date.now() / MS_PER_SECOND),
): URLSearchParams {
  const mixinKey = computeWbiMixinKey(imgKey, subKey)
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    merged[key] = String(value).replace(WBI_FILTER_CHARS_REGEX, '')
  }
  merged.wts = String(wtsSec)

  const sortedKeys = Object.keys(merged).sort()
  const query = sortedKeys
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(merged[key])}`)
    .join('&')
  const wRid = createHash('md5').update(`${query}${mixinKey}`).digest('hex')

  const searchParams = new URLSearchParams()
  for (const key of sortedKeys) {
    searchParams.set(key, merged[key])
  }
  searchParams.set('w_rid', wRid)
  return searchParams
}

/** Collects deduplicated primary and backup CDN URLs from a DASH stream descriptor. */
export function getStreamUrls(stream: BilibiliDashStream): string[] {
  const candidates: string[] = []
  const primary = stream.baseUrl ?? stream.base_url
  if (typeof primary === 'string' && primary.trim()) candidates.push(primary.trim())
  const backups = stream.backupUrl ?? stream.backup_url
  if (Array.isArray(backups)) {
    for (const url of backups) {
      if (typeof url === 'string' && url.trim() && !candidates.includes(url.trim())) {
        candidates.push(url.trim())
      }
    }
  }
  return candidates
}

function getCodecRank(codecid?: number): number {
  if (codecid === CODEC_ID_AVC) return 3 // AVC / H.264 — best cross-platform & Gemini compatibility
  if (codecid === CODEC_ID_HEVC) return 2
  if (codecid === CODEC_ID_AV1) return 1
  return 0
}

/**
 * Picks the highest-quality DASH video stream up to `maxQuality` (capped at 1080p / `qn=80`)
 * plus a matching audio stream, preferring H.264 and stepping down resolution when estimated size
 * would exceed `maxBytes`. Falls back to the lowest-bitrate pair if every combination exceeds `maxBytes`.
 */
export function selectDashStreams(
  dash: BilibiliDashPayload,
  maxQuality: BilibiliMaxQuality,
  maxBytes: number,
  durationSec: number,
): { video: BilibiliDashStream; audio: BilibiliDashStream } | undefined {
  const maxQn = QUALITY_TO_QN[maxQuality] ?? DEFAULT_MAX_QN
  const videoCandidates = (dash.video ?? []).filter(
    (stream) =>
      getStreamUrls(stream).length > 0 &&
      stream.id <= maxQn &&
      (stream.height === undefined || stream.height <= maxQuality),
  )
  const audioCandidates = (dash.audio ?? []).filter((stream) => getStreamUrls(stream).length > 0)

  if (videoCandidates.length === 0 || audioCandidates.length === 0) return undefined

  const sortedAudios = [...audioCandidates].sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))
  const sortedVideos = [...videoCandidates].sort((a, b) => {
    if (b.id !== a.id) return b.id - a.id
    const codecDiff = getCodecRank(b.codecid) - getCodecRank(a.codecid)
    if (codecDiff !== 0) return codecDiff
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  if (durationSec <= 0 || maxBytes <= 0) {
    return { video: sortedVideos[0], audio: sortedAudios[0] }
  }

  for (const video of sortedVideos) {
    const videoBps = video.bandwidth ?? 0
    for (const audio of sortedAudios) {
      const audioBps = audio.bandwidth ?? 0
      if (videoBps === 0 && audioBps === 0) return { video, audio }
      const estimatedBytes =
        ((videoBps + audioBps) / BITS_PER_BYTE) * durationSec * DASH_CONTAINER_OVERHEAD_FACTOR
      if (estimatedBytes <= maxBytes) {
        return { video, audio }
      }
    }
  }

  return {
    video: sortedVideos[sortedVideos.length - 1],
    audio: sortedAudios[sortedAudios.length - 1],
  }
}

/** Verifies that `filePath` begins with an ISO-BMFF MP4 `ftyp` header. */
export async function hasMp4MagicHeader(filePath: string): Promise<boolean> {
  try {
    const handle = await open(filePath, 'r')
    try {
      const buffer = Buffer.alloc(MP4_HEADER_PROBE_BYTES)
      const { bytesRead } = await handle.read(buffer, 0, MP4_HEADER_PROBE_BYTES, 0)
      if (bytesRead < MP4_FTYP_MIN_BYTES) return false
      return buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

/** Losslessly remuxes separate DASH video & audio `.m4s` files into a faststart `.mp4` via ffmpeg. */
export async function defaultMuxDashWithFfmpeg(params: {
  ffmpegPath: string
  videoPath: string
  audioPath: string
  outputPath: string
}): Promise<void> {
  const args = [
    '-y',
    '-loglevel',
    'error',
    '-i',
    params.videoPath,
    '-i',
    params.audioPath,
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    params.outputPath,
  ]

  await new Promise<void>((resolve, reject) => {
    const child = spawn(params.ffmpegPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })

    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_FFMPEG_STDERR_CHARS) stderr += chunk.toString('utf8')
    })

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already-exited process
      }
      reject(new Error(`ffmpeg mux timed out after ${FFMPEG_TIMEOUT_MS}ms`))
    }, FFMPEG_TIMEOUT_MS)
    timer.unref?.()

    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })

    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`))
    })
  })
}

/** Probes whether `ffmpegPath` is runnable on the host. */
export async function probeFfmpegAvailable(ffmpegPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(ffmpegPath, ['-version'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore already-exited process
        }
        resolve(false)
      }, FFMPEG_PROBE_TIMEOUT_MS)
      timer.unref?.()
      child.once('error', () => {
        clearTimeout(timer)
        resolve(false)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        resolve(code === 0)
      })
    } catch {
      resolve(false)
    }
  })
}
