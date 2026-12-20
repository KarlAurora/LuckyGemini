import { useEffect, useState } from 'react'
import { usePluginContext } from '@luckylillia/plugin-sdk/webui'

const AI_LIST_CACHE_TTL_MS = 5_000
const BYTES_PER_KB = 1024
const BYTES_PER_MB = 1024 * 1024
const BLOB_REVOKE_DELAY_MS = 1_000
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g
const CLAUDE_DIRECT_RE = /claude|anthropic/i
const CLAUDE_FAMILY_RE = /(?:^|[^a-z])(?:sonnet|opus|haiku)(?:[^a-z]|$)/i

/** Returns true if a model ID or provider name belongs to Claude / Anthropic (blocked by MITNC-1.0). */
export function isBlockedClaudeModel(value) {
  if (typeof value !== 'string') return false
  const normalized = value.normalize('NFKC').replace(ZERO_WIDTH_RE, '').trim()
  if (!normalized) return false
  return CLAUDE_DIRECT_RE.test(normalized) || CLAUDE_FAMILY_RE.test(normalized)
}

/** Extracts a concise error message string from an unknown thrown value. */
export function getErrorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function readBrowserFile(file, mode, fallbackErrorMessage) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error(fallbackErrorMessage))
    if (mode === 'data-url') {
      reader.readAsDataURL(file)
    } else {
      reader.readAsText(file, 'utf-8')
    }
  })
}

/** Reads a browser `File` object as UTF-8 text. */
export function readBrowserFileAsText(file) {
  return readBrowserFile(file, 'text', '读取文件失败')
}

/** Reads a browser `File` object as a base64 `data:` URL. */
export function readBrowserFileAsDataUrl(file) {
  return readBrowserFile(file, 'data-url', '读取图片失败')
}

/** Formats a byte count into a human-readable B/KB/MB label. */
export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < BYTES_PER_KB) return `${bytes} B`
  if (bytes < BYTES_PER_MB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`
  return `${(bytes / BYTES_PER_MB).toFixed(2)} MB`
}

/** Formats a timestamp as a locale date-time string. */
export function formatDateTime(timestampMs) {
  if (!timestampMs) return '—'
  try {
    return new Date(timestampMs).toLocaleString()
  } catch {
    return String(timestampMs)
  }
}

/** Formats a timestamp into a compact `MM/DD HH:mm` string in zh-CN locale. */
export function formatShortTime(timestampMs) {
  if (!timestampMs) return ''
  try {
    return new Date(timestampMs).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

/** Triggers a browser file download for an in-memory `Blob` and revokes the object URL afterwards. */
export function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), BLOB_REVOKE_DELAY_MS)
}

// ── Shared AI provider list cache (used by `.role('ai')` / `.role('ai-model')` fields) ──

let cachedAiList = { fetchedAt: 0, promise: undefined }

/** Clears the cached `/api/aiprovider/ais` promise so the next field render refreshes live services. */
export function invalidateAisCache() {
  cachedAiList = { fetchedAt: 0, promise: undefined }
}

/** Fetches the registered AI provider list with a short in-memory TTL cache. */
export function fetchAis(ctx, shouldForceRefresh = false) {
  const isCacheExpired = Date.now() - cachedAiList.fetchedAt > AI_LIST_CACHE_TTL_MS
  if (shouldForceRefresh || !cachedAiList.promise || isCacheExpired) {
    const requestPromise = ctx.api('/api/aiprovider/ais')
    cachedAiList = { fetchedAt: Date.now(), promise: requestPromise }
    requestPromise.catch(() => {
      if (cachedAiList.promise === requestPromise) {
        invalidateAisCache()
      }
    })
  }
  return cachedAiList.promise
}

/** React hook loading the available AI provider list for custom schema fields. */
export function useAis() {
  const ctx = usePluginContext()
  const [providerListState, setProviderListState] = useState(null)
  useEffect(() => {
    fetchAis(ctx, false).then(setProviderListState, () => setProviderListState({ ais: [] }))
  }, [ctx])
  return providerListState
}
