import { spawn } from 'node:child_process'
import { rm, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { FFmpegAPI } from '@luckylillia/plugin-sdk'
import { formatErrorMessage } from '../utils/text.js'
import { resolveUsableFfmpegPath } from './bilibili/wbi-api.js'

const DEFAULT_FFMPEG_BIN = 'ffmpeg'
const AUDIO_FFMPEG_TIMEOUT_MS = 25_000
const SIGKILL_GRACE_MS = 1_500
const MAX_FFMPEG_STDERR_CHARS = 2_000
const PCM_WAV_SAMPLE_RATE = 24_000
const PCM_WAV_CHANNELS = 1
const PCM_WAV_BITS_PER_SAMPLE = 16
const WAV_HEADER_BYTES = 44

const SILK_V3_SIGNATURE = '#!SILK_V3'
const AMR_NB_SIGNATURE = '#!AMR\n'
const AMR_NB_MC_SIGNATURE = '#!AMR_MC1.0\n'
const AMR_WB_SIGNATURE = '#!AMR-WB\n'
const AMR_WB_MC_SIGNATURE = '#!AMR-WB_MC1.0\n'
const OGG_OPUS_SCAN_BYTES = 64

/** Audio file extensions natively accepted by `agy-cli`'s `read_file` audio channel. */
export const AGY_SUPPORTED_AUDIO_EXTS = new Set([
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.flac',
])

/** Normalized MIME types natively accepted by `agy-cli`'s `read_file` audio channel. */
export const AGY_SUPPORTED_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/x-aac',
  'audio/ogg',
  'audio/opus',
  'audio/flac',
  'audio/x-flac',
])

/** Recognized audio container / codec identifiers for incoming QQ voice & audio messages. */
export type AudioFormatKind =
  | 'silk'
  | 'amr'
  | 'amr-wb'
  | 'mp3'
  | 'wav'
  | 'm4a'
  | 'aac'
  | 'ogg'
  | 'opus'
  | 'flac'
  | 'webm'
  | 'wma'
  | 'spx'
  | 'unknown'

/** Container-level metadata inferred from leading magic bytes or MIME/filename hints. */
export interface AudioContainerInfo {
  format: AudioFormatKind
  mime: string
  ext: string
  /** True when `agy-cli`'s `read_file` can listen to this format directly without transcoding. */
  agySupported: boolean
}

/** Transcoded audio file produced for `agy-cli` native audio inspection. */
export interface ConvertedAudioFile {
  outputPath: string
  mime: 'audio/mpeg' | 'audio/wav'
  sizeBytes: number
  durationSec?: number
  metadataSummary: string
}

/** Injectable audio transcoder signature used by `MediaStager` (enabling deterministic unit tests). */
export type AudioProcessor = (params: {
  sourcePath: string
  turnDir: string
  baseName: string
  info: AudioContainerInfo
  durationSec?: number
  label?: string
  maxBytes: number
  ffmpegPlugin?: FFmpegAPI
  ffmpegPath: string
  onWarn?: (message: string) => void
}) => Promise<ConvertedAudioFile | undefined>

const AUDIO_MIME_MAP: Record<string, AudioContainerInfo> = {
  'audio/silk': { format: 'silk', mime: 'audio/silk', ext: '.silk', agySupported: false },
  'audio/x-silk': { format: 'silk', mime: 'audio/silk', ext: '.silk', agySupported: false },
  'audio/amr': { format: 'amr', mime: 'audio/amr', ext: '.amr', agySupported: false },
  'audio/amr-wb': { format: 'amr-wb', mime: 'audio/amr-wb', ext: '.amr', agySupported: false },
  'audio/mpeg': { format: 'mp3', mime: 'audio/mpeg', ext: '.mp3', agySupported: true },
  'audio/mp3': { format: 'mp3', mime: 'audio/mpeg', ext: '.mp3', agySupported: true },
  'audio/wav': { format: 'wav', mime: 'audio/wav', ext: '.wav', agySupported: true },
  'audio/x-wav': { format: 'wav', mime: 'audio/wav', ext: '.wav', agySupported: true },
  'audio/wave': { format: 'wav', mime: 'audio/wav', ext: '.wav', agySupported: true },
  'audio/mp4': { format: 'm4a', mime: 'audio/mp4', ext: '.m4a', agySupported: true },
  'audio/x-m4a': { format: 'm4a', mime: 'audio/mp4', ext: '.m4a', agySupported: true },
  'audio/m4a': { format: 'm4a', mime: 'audio/mp4', ext: '.m4a', agySupported: true },
  'audio/aac': { format: 'aac', mime: 'audio/aac', ext: '.aac', agySupported: true },
  'audio/x-aac': { format: 'aac', mime: 'audio/aac', ext: '.aac', agySupported: true },
  'audio/ogg': { format: 'ogg', mime: 'audio/ogg', ext: '.ogg', agySupported: true },
  'audio/opus': { format: 'opus', mime: 'audio/opus', ext: '.opus', agySupported: true },
  'audio/flac': { format: 'flac', mime: 'audio/flac', ext: '.flac', agySupported: true },
  'audio/x-flac': { format: 'flac', mime: 'audio/flac', ext: '.flac', agySupported: true },
  'audio/webm': { format: 'webm', mime: 'audio/webm', ext: '.webm', agySupported: false },
  'audio/x-ms-wma': { format: 'wma', mime: 'audio/x-ms-wma', ext: '.wma', agySupported: false },
  'audio/wma': { format: 'wma', mime: 'audio/x-ms-wma', ext: '.wma', agySupported: false },
  'audio/speex': { format: 'spx', mime: 'audio/speex', ext: '.spx', agySupported: false },
}

const AUDIO_EXT_MAP: Record<string, AudioContainerInfo> = {
  '.silk': { format: 'silk', mime: 'audio/silk', ext: '.silk', agySupported: false },
  '.slk': { format: 'silk', mime: 'audio/silk', ext: '.silk', agySupported: false },
  '.amr': { format: 'amr', mime: 'audio/amr', ext: '.amr', agySupported: false },
  '.mp3': { format: 'mp3', mime: 'audio/mpeg', ext: '.mp3', agySupported: true },
  '.wav': { format: 'wav', mime: 'audio/wav', ext: '.wav', agySupported: true },
  '.m4a': { format: 'm4a', mime: 'audio/mp4', ext: '.m4a', agySupported: true },
  '.aac': { format: 'aac', mime: 'audio/aac', ext: '.aac', agySupported: true },
  '.ogg': { format: 'ogg', mime: 'audio/ogg', ext: '.ogg', agySupported: true },
  '.opus': { format: 'opus', mime: 'audio/opus', ext: '.opus', agySupported: true },
  '.flac': { format: 'flac', mime: 'audio/flac', ext: '.flac', agySupported: true },
  '.webm': { format: 'webm', mime: 'audio/webm', ext: '.webm', agySupported: false },
  '.wma': { format: 'wma', mime: 'audio/x-ms-wma', ext: '.wma', agySupported: false },
  '.spx': { format: 'spx', mime: 'audio/speex', ext: '.spx', agySupported: false },
}

const M4A_MAJOR_BRANDS = new Set(['M4A ', 'M4B ', 'M4P '])

function matchesAsciiAt(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (bytes.length < offset + ascii.length) return false
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false
  }
  return true
}

function readAsciiRange(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return ''
  return Buffer.from(bytes.subarray(offset, offset + length)).toString('ascii')
}

/** Returns `true` if `ext` is directly readable by `agy-cli`'s `read_file` audio channel. */
export function isAgySupportedAudioExt(ext: string): boolean {
  return AGY_SUPPORTED_AUDIO_EXTS.has(ext.trim().toLowerCase())
}

/** Returns `true` if `mime` is directly readable by `agy-cli`'s `read_file` audio channel. */
export function isAgySupportedAudioMime(mime: string): boolean {
  const clean = mime.split(';')[0].trim().toLowerCase()
  return AGY_SUPPORTED_AUDIO_MIMES.has(clean)
}

/**
 * Pure magic-byte audio format sniffer (returns `undefined` when leading bytes do not match
 * a recognized audio container signature).
 */
export function sniffAudioMagic(
  bytes: Uint8Array,
  options: { preferAudioForAmbiguousContainers?: boolean } = {},
): AudioContainerInfo | undefined {
  if (bytes.length < 4) return undefined

  // Tencent QQ SILK v3 (optional leading 0x02 byte) & Skype SILK v3
  if (
    (bytes[0] === 0x02 && matchesAsciiAt(bytes, 1, SILK_V3_SIGNATURE)) ||
    matchesAsciiAt(bytes, 0, SILK_V3_SIGNATURE)
  ) {
    return { format: 'silk', mime: 'audio/silk', ext: '.silk', agySupported: false }
  }

  // AMR-WB / AMR-NB (common in QQ group voice messages)
  if (
    matchesAsciiAt(bytes, 0, AMR_WB_SIGNATURE) ||
    matchesAsciiAt(bytes, 0, AMR_WB_MC_SIGNATURE)
  ) {
    return { format: 'amr-wb', mime: 'audio/amr-wb', ext: '.amr', agySupported: false }
  }
  if (
    matchesAsciiAt(bytes, 0, AMR_NB_SIGNATURE) ||
    matchesAsciiAt(bytes, 0, AMR_NB_MC_SIGNATURE)
  ) {
    return { format: 'amr', mime: 'audio/amr', ext: '.amr', agySupported: false }
  }

  // RIFF WAVE
  if (
    bytes.length >= 12 &&
    matchesAsciiAt(bytes, 0, 'RIFF') &&
    matchesAsciiAt(bytes, 8, 'WAVE')
  ) {
    return { format: 'wav', mime: 'audio/wav', ext: '.wav', agySupported: true }
  }

  // FLAC
  if (matchesAsciiAt(bytes, 0, 'fLaC')) {
    return { format: 'flac', mime: 'audio/flac', ext: '.flac', agySupported: true }
  }

  // Ogg container (Opus vs Vorbis/generic OGG)
  if (matchesAsciiAt(bytes, 0, 'OggS')) {
    const headChunk = Buffer.from(
      bytes.subarray(0, Math.min(bytes.length, OGG_OPUS_SCAN_BYTES)),
    ).toString('latin1')
    if (headChunk.includes('OpusHead')) {
      return { format: 'opus', mime: 'audio/opus', ext: '.opus', agySupported: true }
    }
    return { format: 'ogg', mime: 'audio/ogg', ext: '.ogg', agySupported: true }
  }

  // MP3 with ID3v2 header
  if (matchesAsciiAt(bytes, 0, 'ID3')) {
    return { format: 'mp3', mime: 'audio/mpeg', ext: '.mp3', agySupported: true }
  }

  // Raw ADTS AAC frame sync (0xFFF0 / 0xFFF1 / 0xFFF8 / 0xFFF9; layer bits === 00)
  if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) {
    return { format: 'aac', mime: 'audio/aac', ext: '.aac', agySupported: true }
  }

  // Raw MPEG Audio frame sync (MPEG 1/2/2.5, Layer I/II/III; excludes reserved version 01 & layer 00)
  if (
    bytes[0] === 0xff &&
    (bytes[1] & 0xe0) === 0xe0 &&
    (bytes[1] & 0x18) !== 0x08 &&
    (bytes[1] & 0x06) !== 0x00
  ) {
    return { format: 'mp3', mime: 'audio/mpeg', ext: '.mp3', agySupported: true }
  }

  // ISO-BMFF (`ftyp`) — M4A/M4B/M4P are unambiguously audio; generic MP4 only when audio context is preferred
  if (bytes.length >= 12 && matchesAsciiAt(bytes, 4, 'ftyp')) {
    const majorBrand = readAsciiRange(bytes, 8, 4)
    if (M4A_MAJOR_BRANDS.has(majorBrand) || options.preferAudioForAmbiguousContainers) {
      return { format: 'm4a', mime: 'audio/mp4', ext: '.m4a', agySupported: true }
    }
  }

  if (options.preferAudioForAmbiguousContainers) {
    // EBML / WebM audio
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return { format: 'webm', mime: 'audio/webm', ext: '.webm', agySupported: false }
    }
    // ASF / WMA
    if (bytes[0] === 0x30 && bytes[1] === 0x26 && bytes[2] === 0xb2 && bytes[3] === 0x75) {
      return { format: 'wma', mime: 'audio/x-ms-wma', ext: '.wma', agySupported: false }
    }
  }

  return undefined
}

/**
 * Inspects audio bytes with fallback to `hintMime` and `hintName` extension, returning
 * normalized format metadata and whether `agy-cli` can read it directly without transcoding.
 */
export function inspectAudioBytes(
  bytes: Uint8Array,
  hintMime?: string,
  hintName?: string,
): AudioContainerInfo {
  const fromMagic = sniffAudioMagic(bytes, { preferAudioForAmbiguousContainers: true })
  if (fromMagic) return fromMagic

  if (hintMime) {
    const cleanMime = hintMime.split(';')[0].trim().toLowerCase()
    const mapped = AUDIO_MIME_MAP[cleanMime]
    if (mapped) return mapped
  }

  if (hintName) {
    const extension = extname(hintName.split('?')[0]).toLowerCase()
    const mapped = AUDIO_EXT_MAP[extension]
    if (mapped) return mapped
  }

  return {
    format: 'unknown',
    mime: 'application/octet-stream',
    ext: '.bin',
    agySupported: false,
  }
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a standard 44-byte RIFF/WAVE container.
 */
export function buildPcmWavBuffer(
  pcm: Uint8Array,
  sampleRate = PCM_WAV_SAMPLE_RATE,
  channels = PCM_WAV_CHANNELS,
  bitsPerSample = PCM_WAV_BITS_PER_SAMPLE,
): Buffer {
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  const header = Buffer.alloc(WAV_HEADER_BYTES)

  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.byteLength, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16) // PCM fmt chunk size
  header.writeUInt16LE(1, 20) // PCM linear quantization
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.byteLength, 40)

  return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)])
}

function formatAudioFormatLabel(format: AudioFormatKind): string {
  switch (format) {
    case 'silk':
      return 'SILK'
    case 'amr':
      return 'AMR'
    case 'amr-wb':
      return 'AMR-WB'
    case 'mp3':
      return 'MP3'
    case 'wav':
      return 'WAV'
    case 'm4a':
      return 'M4A'
    case 'aac':
      return 'AAC'
    case 'ogg':
      return 'OGG'
    case 'opus':
      return 'Opus'
    case 'flac':
      return 'FLAC'
    case 'webm':
      return 'WebM'
    case 'wma':
      return 'WMA'
    case 'spx':
      return 'Speex'
    default:
      return '音频'
  }
}

/**
 * Formats a concise human-readable metadata summary appended to staged audio prompts.
 */
export function formatAudioMetadataSummary(params: {
  sourceFormat: AudioFormatKind
  targetFormat?: 'mp3' | 'wav'
  durationSec?: number
  label?: string
  wasTranscoded: boolean
}): string {
  const sourceLabel = formatAudioFormatLabel(params.sourceFormat)
  const durationPart =
    typeof params.durationSec === 'number' && Number.isFinite(params.durationSec) && params.durationSec > 0
      ? `/约${Math.max(1, Math.round(params.durationSec))}秒`
      : ''
  const cleanLabel = params.label?.trim()
  const labelSuffix =
    cleanLabel && cleanLabel !== '语音消息' && !cleanLabel.startsWith('语音消息(')
      ? `；${cleanLabel}`
      : ''

  if (params.wasTranscoded) {
    const targetLabel = (params.targetFormat ?? 'mp3').toUpperCase()
    return `语音消息（原${sourceLabel}格式${durationPart}，已转码为${targetLabel}${labelSuffix}）`
  }

  return `语音消息（${sourceLabel}格式${durationPart}${labelSuffix}）`
}

async function runCliFfmpeg(ffmpegPath: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })

    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_FFMPEG_STDERR_CHARS) {
        stderr += chunk.toString('utf8')
      }
    })

    let killTimer: ReturnType<typeof setTimeout> | undefined
    const timeoutTimer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Process already exited
        }
      }, SIGKILL_GRACE_MS)
      killTimer.unref?.()
      reject(new Error(`ffmpeg audio transcoding timed out after ${AUDIO_FFMPEG_TIMEOUT_MS}ms`))
    }, AUDIO_FFMPEG_TIMEOUT_MS)
    timeoutTimer.unref?.()

    const cleanupTimers = () => {
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
    }

    child.once('error', (error) => {
      cleanupTimers()
      reject(error)
    })

    child.once('close', (code) => {
      cleanupTimers()
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`))
    })
  })
}

async function verifySizedOutput(outputPath: string, maxBytes: number): Promise<number | undefined> {
  const fileStats = await stat(outputPath).catch(() => undefined)
  if (!fileStats?.isFile() || fileStats.size <= 0 || fileStats.size > maxBytes) {
    await rm(outputPath, { force: true }).catch(() => {})
    return undefined
  }
  return fileStats.size
}

async function tryProbeDurationSec(
  ffmpegPlugin: FFmpegAPI,
  filePath: string,
  knownDurationSec?: number,
): Promise<number | undefined> {
  if (knownDurationSec && knownDurationSec > 0) return knownDurationSec
  try {
    const info = await ffmpegPlugin.probe(filePath)
    if (typeof info?.duration === 'number' && Number.isFinite(info.duration) && info.duration > 0) {
      return info.duration
    }
  } catch {
    // Non-fatal metadata lookup
  }
  return undefined
}

async function transcodeViaNativePlugin(params: {
  ffmpegPlugin: FFmpegAPI
  sourcePath: string
  turnDir: string
  baseName: string
  info: AudioContainerInfo
  durationSec?: number
  label?: string
  maxBytes: number
  onWarn?: (message: string) => void
}): Promise<ConvertedAudioFile | undefined> {
  const { ffmpegPlugin } = params
  if (params.info.format === 'silk' && typeof ffmpegPlugin.silkVersion !== 'function') {
    params.onWarn?.(
      'Installed @luckylillia-dev/plugin-ffmpeg does not expose silkVersion(); update to v1.1+ to decode QQ SILK voice messages locally',
    )
    return undefined
  }

  // 1. Prefer compact MP3 via native transcodeAudio
  const mp3Path = join(params.turnDir, `${params.baseName}_decoded.mp3`)
  try {
    await ffmpegPlugin.transcodeAudio(params.sourcePath, mp3Path, { format: 'mp3' })
    const sizeBytes = await verifySizedOutput(mp3Path, params.maxBytes)
    if (sizeBytes !== undefined) {
      const durationSec = await tryProbeDurationSec(ffmpegPlugin, mp3Path, params.durationSec)
      return {
        outputPath: mp3Path,
        mime: 'audio/mpeg',
        sizeBytes,
        durationSec,
        metadataSummary: formatAudioMetadataSummary({
          sourceFormat: params.info.format,
          targetFormat: 'mp3',
          durationSec,
          label: params.label,
          wasTranscoded: true,
        }),
      }
    }
  } catch (error) {
    await rm(mp3Path, { force: true }).catch(() => {})
    params.onWarn?.(
      `Native ffmpeg plugin MP3 transcoding failed (${formatErrorMessage(error)}); trying WAV fallback`,
    )
  }

  // 2. Fallback to WAV via native transcodeAudio
  const wavPath = join(params.turnDir, `${params.baseName}_decoded.wav`)
  try {
    await ffmpegPlugin.transcodeAudio(params.sourcePath, wavPath, { format: 'wav' })
    const sizeBytes = await verifySizedOutput(wavPath, params.maxBytes)
    if (sizeBytes !== undefined) {
      const durationSec = await tryProbeDurationSec(ffmpegPlugin, wavPath, params.durationSec)
      return {
        outputPath: wavPath,
        mime: 'audio/wav',
        sizeBytes,
        durationSec,
        metadataSummary: formatAudioMetadataSummary({
          sourceFormat: params.info.format,
          targetFormat: 'wav',
          durationSec,
          label: params.label,
          wasTranscoded: true,
        }),
      }
    }
  } catch (error) {
    await rm(wavPath, { force: true }).catch(() => {})
    params.onWarn?.(
      `Native ffmpeg plugin WAV transcoding failed (${formatErrorMessage(error)}); trying PCM decode fallback`,
    )
  }

  // 3. Final native plugin fallback: decodeAudio -> wrap raw s16le PCM into standard RIFF/WAVE
  try {
    const pcm = await ffmpegPlugin.decodeAudio(params.sourcePath, {
      sampleRate: PCM_WAV_SAMPLE_RATE,
      channels: PCM_WAV_CHANNELS,
    })
    if (pcm && pcm.byteLength > 0) {
      const wavBuffer = buildPcmWavBuffer(pcm, PCM_WAV_SAMPLE_RATE, PCM_WAV_CHANNELS)
      if (wavBuffer.byteLength <= params.maxBytes) {
        await writeFile(wavPath, wavBuffer)
        const estimatedDurationSec =
          params.durationSec ??
          pcm.byteLength / (PCM_WAV_SAMPLE_RATE * PCM_WAV_CHANNELS * (PCM_WAV_BITS_PER_SAMPLE / 8))
        return {
          outputPath: wavPath,
          mime: 'audio/wav',
          sizeBytes: wavBuffer.byteLength,
          durationSec: estimatedDurationSec,
          metadataSummary: formatAudioMetadataSummary({
            sourceFormat: params.info.format,
            targetFormat: 'wav',
            durationSec: estimatedDurationSec,
            label: params.label,
            wasTranscoded: true,
          }),
        }
      }
    }
  } catch (error) {
    await rm(wavPath, { force: true }).catch(() => {})
    params.onWarn?.(
      `Native ffmpeg plugin PCM decode failed (${formatErrorMessage(error)})`,
    )
  }

  return undefined
}

async function transcodeViaCliFfmpeg(params: {
  sourcePath: string
  turnDir: string
  baseName: string
  info: AudioContainerInfo
  durationSec?: number
  label?: string
  maxBytes: number
  ffmpegPath: string
  onWarn?: (message: string) => void
}): Promise<ConvertedAudioFile | undefined> {
  // Stock CLI ffmpeg cannot decode Tencent SILK v3; skip spawning a doomed process.
  if (params.info.format === 'silk') {
    params.onWarn?.(
      'Unable to decode QQ SILK voice locally without @luckylillia-dev/plugin-ffmpeg (v1.1+); will try adapter getRecord / voiceMsgToText fallback',
    )
    return undefined
  }

  const requestedFfmpeg = params.ffmpegPath.trim() || DEFAULT_FFMPEG_BIN
  const effectiveFfmpeg = await resolveUsableFfmpegPath(requestedFfmpeg)
  if (!effectiveFfmpeg) {
    params.onWarn?.(
      `Unable to transcode ${formatAudioFormatLabel(params.info.format)} audio because neither @luckylillia-dev/plugin-ffmpeg nor CLI ffmpeg ("${requestedFfmpeg}") is available`,
    )
    return undefined
  }

  // 1. Prefer compact mono MP3
  const mp3Path = join(params.turnDir, `${params.baseName}_decoded.mp3`)
  try {
    await runCliFfmpeg(effectiveFfmpeg, [
      '-y',
      '-loglevel',
      'error',
      '-i',
      params.sourcePath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(PCM_WAV_SAMPLE_RATE),
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      mp3Path,
    ])
    const sizeBytes = await verifySizedOutput(mp3Path, params.maxBytes)
    if (sizeBytes !== undefined) {
      return {
        outputPath: mp3Path,
        mime: 'audio/mpeg',
        sizeBytes,
        durationSec: params.durationSec,
        metadataSummary: formatAudioMetadataSummary({
          sourceFormat: params.info.format,
          targetFormat: 'mp3',
          durationSec: params.durationSec,
          label: params.label,
          wasTranscoded: true,
        }),
      }
    }
  } catch (error) {
    await rm(mp3Path, { force: true }).catch(() => {})
    params.onWarn?.(
      `CLI ffmpeg MP3 transcoding failed (${formatErrorMessage(error)}); trying WAV fallback`,
    )
  }

  // 2. Fallback to 16 kHz mono PCM WAV (works even on ffmpeg builds without libmp3lame)
  const wavPath = join(params.turnDir, `${params.baseName}_decoded.wav`)
  try {
    await runCliFfmpeg(effectiveFfmpeg, [
      '-y',
      '-loglevel',
      'error',
      '-i',
      params.sourcePath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      wavPath,
    ])
    const sizeBytes = await verifySizedOutput(wavPath, params.maxBytes)
    if (sizeBytes !== undefined) {
      return {
        outputPath: wavPath,
        mime: 'audio/wav',
        sizeBytes,
        durationSec: params.durationSec,
        metadataSummary: formatAudioMetadataSummary({
          sourceFormat: params.info.format,
          targetFormat: 'wav',
          durationSec: params.durationSec,
          label: params.label,
          wasTranscoded: true,
        }),
      }
    }
  } catch (error) {
    await rm(wavPath, { force: true }).catch(() => {})
    params.onWarn?.(
      `CLI ffmpeg WAV transcoding failed (${formatErrorMessage(error)})`,
    )
  }

  return undefined
}

/**
 * Default multi-tier audio transcoder for incoming QQ voice messages:
 * 1. Optional LLBot native `@luckylillia-dev/plugin-ffmpeg` (`ctx.ffmpeg`, with native SILK v3 + AMR decoding).
 * 2. CLI `ffmpeg` fallback for non-SILK formats (AMR, AMR-WB, WMA, WebM, Speex, etc.).
 * Returns `undefined` if transcoding is unavailable so `MediaStager` can retry via `getRecord`
 * or hand off to QQ native `voiceMsgToText` fallback.
 */
export const defaultAudioProcessor: AudioProcessor = async (params) => {
  if (params.ffmpegPlugin) {
    const converted = await transcodeViaNativePlugin({
      ffmpegPlugin: params.ffmpegPlugin,
      sourcePath: params.sourcePath,
      turnDir: params.turnDir,
      baseName: params.baseName,
      info: params.info,
      durationSec: params.durationSec,
      label: params.label,
      maxBytes: params.maxBytes,
      onWarn: params.onWarn,
    })
    if (converted) return converted
  }

  return transcodeViaCliFfmpeg({
    sourcePath: params.sourcePath,
    turnDir: params.turnDir,
    baseName: params.baseName,
    info: params.info,
    durationSec: params.durationSec,
    label: params.label,
    maxBytes: params.maxBytes,
    ffmpegPath: params.ffmpegPath,
    onWarn: params.onWarn,
  })
}
