import { spawn } from 'node:child_process'
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { probeFfmpegAvailable } from './bilibili/wbi-api.js'
import { clamp } from '../utils/math.js'

/** Default maximum number of keyframes adaptively extracted from an animated image. */
export const DEFAULT_ANIMATED_MAX_FRAMES = 16

/** Default duration threshold (ms) above which multi-frame animations switch from contact-sheet PNG to paced MP4. */
export const DEFAULT_LONG_ANIMATION_THRESHOLD_MS = 4_000

/** Minimum frame count required to prefer paced MP4 over a contact-sheet PNG for long animations. */
const MIN_MP4_FRAME_COUNT = 5

const MIN_EXTRACTED_FRAMES = 2
const MAX_EXTRACTED_FRAMES_HARD_CAP = 16
const MAX_CONTAINER_ITERATIONS = 50_000
const DEFAULT_FRAME_DELAY_MS = 100
const MIN_GIF_DELAY_CS = 2
const CENTISECONDS_TO_MS = 10
const DEFAULT_FFMPEG_BIN = 'ffmpeg'
const ANIMATED_FFMPEG_TIMEOUT_MS = 20_000
const SIGKILL_GRACE_MS = 1_500
const MAX_FFMPEG_STDERR_CHARS = 2_000
const SHEET_PADDING_PX = 6
const SHEET_MARGIN_PX = 6
const SHEET_BG_HEX = '0xd0d0d0'
const ALPHA_BACKDROP_HEX = '0xf0f0f0@1'
const MP4_MAX_DIMENSION_PX = 720
const MP4_CRF = '24'
const SHORT_TARGET_FPS = 4
const LONG_TARGET_FPS = 1.5
const MIN_SHORT_SAMPLED_FRAMES = 4
const MIN_LONG_SAMPLED_FRAMES = 6

const CLEAN_SHEET_BUCKETS = [4, 6, 9, 12, 16] as const

/** Supported animated raster container formats detected from binary headers. */
export type AnimatedImageFormat = 'gif' | 'webp' | 'apng'

/** Container-level metadata extracted from a raster image without pixel decoding. */
export interface AnimatedImageInfo {
  isAnimated: boolean
  format: AnimatedImageFormat
  frameCount: number
  /** Total loop duration in milliseconds (0 when container omits or zeros frame delays). */
  durationMs: number
  width?: number
  height?: number
}

/** Output mode selected by the Option C hybrid animated image strategy. */
export type AnimatedExtractionMode = 'contact_sheet' | 'mp4'

/** Deterministic extraction plan produced for a detected multi-frame animated image. */
export interface AnimatedExtractionPlan {
  mode: AnimatedExtractionMode
  targetFrames: number
  /** Strictly increasing 0-based frame indices spanning first..last frame. */
  frameIndices: number[]
  /** Grid dimensions for `contact_sheet` mode (also computed as fallback layout for `mp4`). */
  grid: { cols: number; rows: number }
}

/** Result returned after converting a staged animated image for multimodal model inspection. */
export interface ConvertedAnimatedImage {
  mode: AnimatedExtractionMode
  outputPath: string
  mime: 'image/png' | 'video/mp4'
  sizeBytes: number
  extractedFrames: number
  grid?: { cols: number; rows: number }
  metadataSummary: string
}

/** Injectable processor signature used by `MediaStager` (allowing fast deterministic unit tests). */
export type AnimatedImageProcessor = (params: {
  sourcePath: string
  turnDir: string
  baseName: string
  info: AnimatedImageInfo
  label?: string
  maxBytes: number
  maxFrames: number
  longDurationThresholdMs: number
  ffmpegPath: string
  onWarn?: (message: string) => void
}) => Promise<ConvertedAnimatedImage | undefined>

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  )
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  )
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
}

function skipGifSubBlocks(bytes: Uint8Array, startOffset: number): number {
  let offset = startOffset
  let guard = 0
  while (offset < bytes.length && guard++ < MAX_CONTAINER_ITERATIONS) {
    const blockSize = bytes[offset++]
    if (blockSize === 0) break
    offset += blockSize
  }
  return Math.min(offset, bytes.length)
}

function inspectGif(bytes: Uint8Array): AnimatedImageInfo | undefined {
  if (bytes.length < 13) return undefined
  if (
    bytes[0] !== 0x47 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x38 ||
    (bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
    bytes[5] !== 0x61
  ) {
    return undefined
  }

  const width = readU16LE(bytes, 6)
  const height = readU16LE(bytes, 8)
  const packed = bytes[10]
  let offset = 13

  if ((packed & 0x80) !== 0) {
    const colorTableEntries = 1 << ((packed & 0x07) + 1)
    offset += colorTableEntries * 3
  }

  let frameCount = 0
  let totalDurationMs = 0
  let pendingDelayMs: number | undefined
  let iterations = 0

  while (offset < bytes.length && iterations++ < MAX_CONTAINER_ITERATIONS) {
    const introducer = bytes[offset++]
    if (introducer === 0x3b) {
      // GIF Trailer
      break
    }

    if (introducer === 0x21) {
      // Extension block
      if (offset >= bytes.length) break
      const label = bytes[offset++]
      if (label === 0xf9 && offset + 5 <= bytes.length && bytes[offset] === 4) {
        // Graphic Control Extension: blockSize(1), packed(1), delayTime(2 LE), transparentIdx(1), terminator(1)
        const delayCs = readU16LE(bytes, offset + 2)
        pendingDelayMs =
          delayCs < MIN_GIF_DELAY_CS ? DEFAULT_FRAME_DELAY_MS : delayCs * CENTISECONDS_TO_MS
        offset = skipGifSubBlocks(bytes, offset)
      } else {
        offset = skipGifSubBlocks(bytes, offset)
      }
      continue
    }

    if (introducer === 0x2c) {
      // Image Descriptor (9 bytes following introducer)
      if (offset + 9 > bytes.length) break
      const localPacked = bytes[offset + 8]
      offset += 9
      if ((localPacked & 0x80) !== 0) {
        const localTableEntries = 1 << ((localPacked & 0x07) + 1)
        offset += localTableEntries * 3
      }
      if (offset >= bytes.length) break
      // Skip LZW minimum code size + image data sub-blocks
      offset++
      offset = skipGifSubBlocks(bytes, offset)
      frameCount++
      totalDurationMs += pendingDelayMs ?? DEFAULT_FRAME_DELAY_MS
      pendingDelayMs = undefined
      continue
    }

    // Unexpected byte in stream; stop scanning safely
    break
  }

  return {
    isAnimated: frameCount > 1,
    format: 'gif',
    frameCount,
    durationMs: frameCount > 1 ? totalDurationMs : 0,
    width: width || undefined,
    height: height || undefined,
  }
}

function inspectWebp(bytes: Uint8Array): AnimatedImageInfo | undefined {
  if (bytes.length < 16) return undefined
  if (readAscii4(bytes, 0) !== 'RIFF' || readAscii4(bytes, 8) !== 'WEBP') {
    return undefined
  }

  let offset = 12
  let frameCount = 0
  let totalDurationMs = 0
  let width: number | undefined
  let height: number | undefined
  let iterations = 0

  while (offset + 8 <= bytes.length && iterations++ < MAX_CONTAINER_ITERATIONS) {
    const fourCc = readAscii4(bytes, offset)
    const chunkSize = readU32LE(bytes, offset + 4)
    const payloadOffset = offset + 8
    if (payloadOffset + chunkSize > bytes.length) break

    if (fourCc === 'VP8X' && chunkSize >= 10) {
      width = readU24LE(bytes, payloadOffset + 4) + 1
      height = readU24LE(bytes, payloadOffset + 7) + 1
    } else if (fourCc === 'ANMF' && chunkSize >= 16) {
      frameCount++
      const frameDurationMs = readU24LE(bytes, payloadOffset + 12)
      totalDurationMs += frameDurationMs > 0 ? frameDurationMs : DEFAULT_FRAME_DELAY_MS
    }

    const paddedSize = chunkSize + (chunkSize & 1)
    offset = payloadOffset + paddedSize
  }

  const isAnimated = frameCount > 1
  return {
    isAnimated,
    format: 'webp',
    frameCount: frameCount > 0 ? frameCount : 1,
    durationMs: isAnimated ? totalDurationMs : 0,
    width,
    height,
  }
}

function inspectApng(bytes: Uint8Array): AnimatedImageInfo | undefined {
  if (bytes.length < 33) return undefined
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return undefined
  }

  let offset = 8
  let width: number | undefined
  let height: number | undefined
  let acTlFrames = 0
  let fcTlCount = 0
  let totalDurationMs = 0
  let iterations = 0

  while (offset + 12 <= bytes.length && iterations++ < MAX_CONTAINER_ITERATIONS) {
    const chunkLen = readU32BE(bytes, offset)
    const chunkType = readAscii4(bytes, offset + 4)
    const payloadOffset = offset + 8
    const nextOffset = payloadOffset + chunkLen + 4
    if (nextOffset > bytes.length) break

    if (chunkType === 'IHDR' && chunkLen >= 8) {
      width = readU32BE(bytes, payloadOffset)
      height = readU32BE(bytes, payloadOffset + 4)
    } else if (chunkType === 'acTL' && chunkLen >= 8) {
      acTlFrames = readU32BE(bytes, payloadOffset)
    } else if (chunkType === 'fcTL' && chunkLen >= 26) {
      fcTlCount++
      const delayNum = readU16BE(bytes, payloadOffset + 20)
      const rawDen = readU16BE(bytes, payloadOffset + 22)
      const delayDen = rawDen === 0 ? 100 : rawDen
      const delayMs = Math.round((delayNum / delayDen) * 1000)
      totalDurationMs += delayMs <= 10 ? DEFAULT_FRAME_DELAY_MS : delayMs
    } else if (chunkType === 'IEND') {
      break
    }

    offset = nextOffset
  }

  const effectiveFrames = acTlFrames > 0 ? acTlFrames : fcTlCount
  const isAnimated = effectiveFrames > 1
  return {
    isAnimated,
    format: 'apng',
    frameCount: effectiveFrames > 0 ? effectiveFrames : 1,
    durationMs: isAnimated ? totalDurationMs : 0,
    width,
    height,
  }
}

/**
 * Inspects raw image bytes to detect multi-frame animated images (GIF, Animated WebP, APNG)
 * and extract exact frame count and loop duration without decoding pixel data.
 */
export function inspectAnimatedImage(bytes: Uint8Array): AnimatedImageInfo | undefined {
  return inspectGif(bytes) ?? inspectWebp(bytes) ?? inspectApng(bytes)
}

/**
 * Computes a visually balanced contact-sheet grid `(cols × rows)` for `frameCount` tiles.
 */
export function computeContactSheetGrid(frameCount: number): { cols: number; rows: number } {
  const safeCount = Math.max(1, Math.floor(frameCount))
  if (safeCount <= 3) return { cols: safeCount, rows: 1 }
  if (safeCount === 4) return { cols: 2, rows: 2 }
  if (safeCount <= 6) return { cols: 3, rows: 2 }
  if (safeCount <= 9) return { cols: 3, rows: 3 }
  if (safeCount <= 12) return { cols: 4, rows: 3 }
  if (safeCount <= 16) return { cols: 4, rows: 4 }
  const cols = Math.ceil(Math.sqrt(safeCount))
  return { cols, rows: Math.ceil(safeCount / cols) }
}

/**
 * Selects `targetFrames` evenly-spaced, strictly increasing 0-based frame indices
 * from `[0, frameCount - 1]`, always preserving both the first and final frames.
 */
export function selectAdaptiveFrameIndices(frameCount: number, targetFrames: number): number[] {
  const safeTotal = Math.max(1, Math.floor(frameCount))
  const safeTarget = clamp(Math.floor(targetFrames), 1, safeTotal)
  if (safeTarget === 1) return [0]

  const indices: number[] = []
  for (let i = 0; i < safeTarget; i++) {
    const candidate = Math.round((i * (safeTotal - 1)) / (safeTarget - 1))
    indices.push(candidate)
  }
  return indices
}

function snapToCleanSheetCount(desired: number, maxFrames: number): number {
  const capped = clamp(desired, MIN_EXTRACTED_FRAMES, maxFrames)
  for (const bucket of CLEAN_SHEET_BUCKETS) {
    if (bucket > maxFrames) break
    if (capped <= bucket) return bucket
  }
  return capped
}

/**
 * Builds an Option C hybrid extraction plan for a multi-frame animated image:
 * - Short animations (≤ 4s) or very low-frame slideshows (≤ 4 frames) -> contact-sheet PNG grid.
 * - Longer animations (> 4s and ≥ 5 frames) -> 1 FPS keyframe-paced H.264 MP4.
 * In both branches, frame extraction adapts to frame count & duration up to `maxFrames` (default 16).
 */
export function planAnimatedImageExtraction(
  info: AnimatedImageInfo,
  options: { maxFrames?: number; longDurationThresholdMs?: number } = {},
): AnimatedExtractionPlan {
  const maxFrames = clamp(
    Math.floor(options.maxFrames ?? DEFAULT_ANIMATED_MAX_FRAMES),
    MIN_EXTRACTED_FRAMES,
    MAX_EXTRACTED_FRAMES_HARD_CAP,
  )
  const longThresholdMs = Math.max(
    1_000,
    Math.floor(options.longDurationThresholdMs ?? DEFAULT_LONG_ANIMATION_THRESHOLD_MS),
  )

  const totalFrames = Math.max(2, info.frameCount)
  const durationSec = info.durationMs > 0 ? info.durationMs / 1000 : 0
  const useMp4 = info.durationMs > longThresholdMs && totalFrames >= MIN_MP4_FRAME_COUNT
  const mode: AnimatedExtractionMode = useMp4 ? 'mp4' : 'contact_sheet'

  let targetFrames: number
  if (mode === 'mp4') {
    const desired = clamp(Math.round(durationSec * LONG_TARGET_FPS), MIN_LONG_SAMPLED_FRAMES, maxFrames)
    targetFrames = Math.min(totalFrames, desired)
  } else if (totalFrames <= 4) {
    targetFrames = totalFrames
  } else if (durationSec > 0) {
    const desired = clamp(
      Math.ceil(durationSec * SHORT_TARGET_FPS),
      MIN_SHORT_SAMPLED_FRAMES,
      maxFrames,
    )
    const snapped = snapToCleanSheetCount(desired, maxFrames)
    targetFrames = Math.min(totalFrames, snapped)
  } else {
    const fallbackDesired =
      totalFrames <= 6 ? totalFrames : totalFrames <= 12 ? 6 : totalFrames <= 24 ? 9 : totalFrames <= 48 ? 12 : maxFrames
    targetFrames = Math.min(totalFrames, maxFrames, fallbackDesired)
  }

  targetFrames = clamp(targetFrames, MIN_EXTRACTED_FRAMES, Math.min(totalFrames, maxFrames))
  const frameIndices = selectAdaptiveFrameIndices(totalFrames, targetFrames)
  const grid = computeContactSheetGrid(frameIndices.length)

  return {
    mode,
    targetFrames: frameIndices.length,
    frameIndices,
    grid,
  }
}

function getContactSheetTileMaxSide(cols: number): number {
  if (cols <= 2) return 512
  if (cols === 3) return 448
  return 384
}

function buildSelectExpr(frameIndices: number[]): string {
  return frameIndices.map((index) => `eq(n,${index})`).join('+')
}

function buildContactSheetFilter(plan: AnimatedExtractionPlan): string {
  const selectExpr = buildSelectExpr(plan.frameIndices)
  const maxTileSide = getContactSheetTileMaxSide(plan.grid.cols)
  return (
    `select='${selectExpr}',format=rgba,` +
    `scale=w='min(${maxTileSide},iw)':h='min(${maxTileSide},ih)':force_original_aspect_ratio=decrease,` +
    `split[fg][bg];[bg]drawbox=x=0:y=0:w=iw:h=ih:color=${ALPHA_BACKDROP_HEX}:t=fill[bg2];` +
    `[bg2][fg]overlay=format=auto,` +
    `tile=${plan.grid.cols}x${plan.grid.rows}:padding=${SHEET_PADDING_PX}:margin=${SHEET_MARGIN_PX}:color=${SHEET_BG_HEX}`
  )
}

function buildPacedMp4Filter(plan: AnimatedExtractionPlan): string {
  const selectExpr = buildSelectExpr(plan.frameIndices)
  return (
    `select='${selectExpr}',setpts=N/TB,format=rgba,` +
    `scale=w='min(${MP4_MAX_DIMENSION_PX},iw)':h='min(${MP4_MAX_DIMENSION_PX},ih)':force_original_aspect_ratio=decrease,` +
    `scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)',` +
    `split[fg][bg];[bg]drawbox=x=0:y=0:w=iw:h=ih:color=${ALPHA_BACKDROP_HEX}:t=fill[bg2];` +
    `[bg2][fg]overlay=format=auto,format=yuv420p`
  )
}

async function runFfmpegArgs(ffmpegPath: string, args: string[]): Promise<void> {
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
      reject(new Error(`ffmpeg animated conversion timed out after ${ANIMATED_FFMPEG_TIMEOUT_MS}ms`))
    }, ANIMATED_FFMPEG_TIMEOUT_MS)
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

function formatFormatLabel(format: AnimatedImageFormat): string {
  if (format === 'gif') return 'GIF'
  if (format === 'apng') return 'APNG'
  return 'WebP'
}

function formatAnimatedMetadataSummary(params: {
  mode: AnimatedExtractionMode
  info: AnimatedImageInfo
  extractedFrames: number
  grid?: { cols: number; rows: number }
  label?: string
}): string {
  const formatTag = formatFormatLabel(params.info.format)
  const durationPart =
    params.info.durationMs > 0 ? `/约${(params.info.durationMs / 1000).toFixed(1)}秒` : ''
  const cleanLabel = params.label?.trim()
  const labelSuffix =
    cleanLabel && cleanLabel !== '图片' && cleanLabel !== '表情包' && cleanLabel !== '图片附件'
      ? `；${cleanLabel}`
      : ''

  if (params.mode === 'mp4') {
    return `动图转视频（原${formatTag} ${params.info.frameCount}帧${durationPart}，已抽取${params.extractedFrames}个关键帧按1fps依次播放${labelSuffix}）`
  }

  const gridLabel = params.grid ? `${params.grid.cols}x${params.grid.rows}` : ''
  return `动图关键帧序列（原${formatTag} ${params.info.frameCount}帧${durationPart}，抽${params.extractedFrames}帧按${gridLabel}从左到右、从上到下排列${labelSuffix}）`
}

const ffmpegAvailabilityCache = new Map<string, boolean>()

/** Clears the cached `ffmpeg` availability probe results (useful after config updates or tests). */
export function resetAnimatedFfmpegProbeCache(): void {
  ffmpegAvailabilityCache.clear()
}

async function isFfmpegUsable(ffmpegPath: string): Promise<boolean> {
  const cached = ffmpegAvailabilityCache.get(ffmpegPath)
  if (cached !== undefined) return cached
  const available = await probeFfmpegAvailable(ffmpegPath)
  ffmpegAvailabilityCache.set(ffmpegPath, available)
  return available
}

async function renderContactSheetPng(params: {
  ffmpegPath: string
  sourcePath: string
  outputPath: string
  plan: AnimatedExtractionPlan
  maxBytes: number
}): Promise<number | undefined> {
  const args = [
    '-y',
    '-loglevel',
    'error',
    '-i',
    params.sourcePath,
    '-vf',
    buildContactSheetFilter(params.plan),
    '-vsync',
    'vfr',
    '-frames:v',
    '1',
    '-update',
    '1',
    params.outputPath,
  ]
  await runFfmpegArgs(params.ffmpegPath, args)
  const fileStats = await stat(params.outputPath).catch(() => undefined)
  if (!fileStats?.isFile() || fileStats.size <= 0 || fileStats.size > params.maxBytes) {
    await rm(params.outputPath, { force: true }).catch(() => {})
    return undefined
  }
  return fileStats.size
}

async function renderPacedMp4(params: {
  ffmpegPath: string
  sourcePath: string
  outputPath: string
  plan: AnimatedExtractionPlan
  maxBytes: number
}): Promise<number | undefined> {
  const args = [
    '-y',
    '-loglevel',
    'error',
    '-i',
    params.sourcePath,
    '-vf',
    buildPacedMp4Filter(params.plan),
    '-r',
    '1',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    MP4_CRF,
    '-movflags',
    '+faststart',
    params.outputPath,
  ]
  await runFfmpegArgs(params.ffmpegPath, args)
  const fileStats = await stat(params.outputPath).catch(() => undefined)
  if (!fileStats?.isFile() || fileStats.size <= 0 || fileStats.size > params.maxBytes) {
    await rm(params.outputPath, { force: true }).catch(() => {})
    return undefined
  }
  return fileStats.size
}

/**
 * Default Option C hybrid animated image converter backed by `ffmpeg`:
 * - Short animations (≤ 4s) or ≤ 4 frames -> tiled keyframe contact-sheet PNG.
 * - Long animations (> 4s and ≥ 5 frames) -> 1 FPS keyframe-paced MP4 (automatically falls back
 *   to contact-sheet PNG if H.264 encoding is unavailable or exceeds `maxBytes`).
 * - Gracefully returns `undefined` (preserving the original file) when `ffmpeg` is missing
 *   or cannot decode the container (e.g. animated WebP on ffmpeg builds without animated WebP decode).
 */
export const defaultAnimatedImageProcessor: AnimatedImageProcessor = async (params) => {
  const effectiveFfmpeg = params.ffmpegPath.trim() || DEFAULT_FFMPEG_BIN
  if (!(await isFfmpegUsable(effectiveFfmpeg))) {
    params.onWarn?.(
      `Animated ${formatFormatLabel(params.info.format)} (${params.info.frameCount} frames) could not be expanded because ffmpeg ("${effectiveFfmpeg}") is unavailable; falling back to original file`,
    )
    return undefined
  }

  const plan = planAnimatedImageExtraction(params.info, {
    maxFrames: params.maxFrames,
    longDurationThresholdMs: params.longDurationThresholdMs,
  })

  if (plan.mode === 'mp4') {
    const mp4Path = join(params.turnDir, `${params.baseName}_anim.mp4`)
    try {
      const sizeBytes = await renderPacedMp4({
        ffmpegPath: effectiveFfmpeg,
        sourcePath: params.sourcePath,
        outputPath: mp4Path,
        plan,
        maxBytes: params.maxBytes,
      })
      if (sizeBytes !== undefined) {
        return {
          mode: 'mp4',
          outputPath: mp4Path,
          mime: 'video/mp4',
          sizeBytes,
          extractedFrames: plan.targetFrames,
          metadataSummary: formatAnimatedMetadataSummary({
            mode: 'mp4',
            info: params.info,
            extractedFrames: plan.targetFrames,
            label: params.label,
          }),
        }
      }
    } catch (error) {
      await rm(mp4Path, { force: true }).catch(() => {})
      params.onWarn?.(
        `Animated ${formatFormatLabel(params.info.format)} MP4 transcoding failed (${error instanceof Error ? error.message : String(error)}); falling back to keyframe contact sheet`,
      )
    }
  }

  // Contact-sheet PNG path (primary for short animations, automatic fallback for MP4 failures)
  const sheetPath = join(params.turnDir, `${params.baseName}_frames.png`)
  try {
    const sizeBytes = await renderContactSheetPng({
      ffmpegPath: effectiveFfmpeg,
      sourcePath: params.sourcePath,
      outputPath: sheetPath,
      plan,
      maxBytes: params.maxBytes,
    })
    if (sizeBytes !== undefined) {
      return {
        mode: 'contact_sheet',
        outputPath: sheetPath,
        mime: 'image/png',
        sizeBytes,
        extractedFrames: plan.targetFrames,
        grid: plan.grid,
        metadataSummary: formatAnimatedMetadataSummary({
          mode: 'contact_sheet',
          info: params.info,
          extractedFrames: plan.targetFrames,
          grid: plan.grid,
          label: params.label,
        }),
      }
    }
  } catch (error) {
    await rm(sheetPath, { force: true }).catch(() => {})
    params.onWarn?.(
      `Animated ${formatFormatLabel(params.info.format)} frame extraction failed (${error instanceof Error ? error.message : String(error)}); falling back to original file`,
    )
  }

  return undefined
}
