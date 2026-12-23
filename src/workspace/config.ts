import { join } from 'node:path'
import type { AffectConfig } from '../bot/affect.js'
import type { PresenceConfig } from '../bot/presence.js'
import type { Config } from '../config.js'
import { DEFAULT_BILIBILI_CONFIG, type BilibiliConfig } from '../media/bilibili.js'
import type { MemorySystemConfig } from '../memory/types.js'
import { normalizeStylePartial, resolvePersonaAndStyleLayers } from '../persona/presets.js'
import type { LanguageStyleConfig, PersonaConfig, PersonaPreset } from '../persona/types.js'
import { atomicWriteFile, isSafeObjectKey, readJsonFileSafely } from '../utils/fs.js'

const DEFAULT_FLUSH_DEBOUNCE_MS = 1000
const MAX_SCOPE_ALIAS_HOPS = 6
const WORKSPACE_DIR_NAME = 'workspaces'
const WORKSPACE_FILE_NAME = 'groups.json'
const DIRECT_SCOPE_PREFIX = 'direct:'
const SCOPE_PREFIXES = ['group:', 'channel:', 'direct:'] as const

const OVERRIDE_SECTIONS = ['persona', 'style', 'presence', 'affect', 'chat', 'memory'] as const
type OverrideSection = (typeof OVERRIDE_SECTIONS)[number]
type TriStateToggle = 'inherit' | 'on' | 'off'

/** Per-group chat behavior overrides layered on top of global `config.chat`. */
export interface GroupChatOverride {
  enabled?: boolean
  replyOnMention?: boolean
  replyOnQuoteSelf?: boolean
  replyOnNameMention?: boolean
  cooldownMs?: number
  quoteReply?: boolean
  multiBubbleDelayMs?: number
  respondToPoke?: boolean
  respondToReaction?: boolean
  reactionReplyProbability?: number
  allowModelReactions?: boolean
  allowModelStickers?: boolean
  bilibiliEnabled?: boolean
}

/** Per-group memory overrides layered on top of global `config.memory`. */
export interface GroupMemoryOverride {
  enabled?: boolean
  forgettingRateMultiplier?: number
  maxRecalledMemories?: number
  globalPromotionEnabled?: boolean
  globalRecallEnabled?: boolean
  globalPrivacyGuardEnabled?: boolean
  allowDirectAutoPromotion?: boolean
  strictGlobalParticipantIsolation?: boolean
}

/** Sparse per-group workspace override stored in config or persisted runtime JSON. */
export interface GroupWorkspaceOverride {
  scopeId: string
  label?: string
  presetId?: string
  persona?: Partial<PersonaConfig>
  stylePresetId?: string
  style?: Partial<LanguageStyleConfig>
  presence?: Partial<PresenceConfig>
  affect?: Partial<AffectConfig>
  chat?: GroupChatOverride
  memory?: GroupMemoryOverride
  updatedAt?: number
}

/** Fully resolved effective configuration for a single workspace scope. */
export interface ResolvedWorkspaceConfig {
  scopeId?: string
  hasOverride: boolean
  overrideKeys: string[]
  chat: Config['chat']
  bilibili: BilibiliConfig
  presence: PresenceConfig
  affect: AffectConfig
  memory: MemorySystemConfig
  persona: PersonaConfig
  style: LanguageStyleConfig
}

interface PersistedWorkspaceFile {
  version: 1
  groups: Record<string, GroupWorkspaceOverride>
  /** Optional cross-platform scope aliases (e.g. `group:<openid>` -> `group:<uin>`, `direct:<openid>` -> `direct:<uin>`) */
  scopeAliases?: Record<string, string>
}

/**
 * Normalizes a group identifier into a canonical workspace scopeId.
 * Accepts raw group IDs like `"12345"` (normalized to `"group:12345"`),
 * or already-prefixed scopes like `"group:12345"`, `"channel:12345"`, `"direct:10001"`.
 */
export function normalizeWorkspaceScopeId(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (SCOPE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    return trimmed
  }
  return `group:${trimmed}`
}

function parseTriState(value: TriStateToggle | undefined): boolean | undefined {
  if (!value || value === 'inherit') return undefined
  return value === 'on'
}

function stripUndefined<T extends object>(record: T | undefined): Partial<T> | undefined {
  if (!record) return undefined
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) cleaned[key] = value
  }
  return Object.keys(cleaned).length > 0 ? (cleaned as Partial<T>) : undefined
}

function mergePartialRecord<T extends object>(
  base?: Partial<T>,
  extra?: Partial<T>,
): Partial<T> | undefined {
  const cleanBase = stripUndefined(base)
  const cleanExtra = stripUndefined(extra)
  if (!cleanBase && !cleanExtra) return undefined
  return { ...(cleanBase ?? {}), ...(cleanExtra ?? {}) } as Partial<T>
}

function isOverrideEmpty(override: GroupWorkspaceOverride): boolean {
  if (override.presetId || override.stylePresetId) return false
  return OVERRIDE_SECTIONS.every((section) => override[section] === undefined)
}

function mergeOverrideLayer(
  base: GroupWorkspaceOverride | undefined,
  extra: GroupWorkspaceOverride | undefined,
  scopeId: string,
): GroupWorkspaceOverride | undefined {
  if (!base && !extra) return undefined
  const merged: GroupWorkspaceOverride = {
    scopeId,
    ...(base?.label ? { label: base.label } : {}),
    ...(extra?.label ? { label: extra.label } : {}),
    ...(base?.presetId ? { presetId: base.presetId } : {}),
    ...(extra?.presetId ? { presetId: extra.presetId } : {}),
    ...(base?.stylePresetId ? { stylePresetId: base.stylePresetId } : {}),
    ...(extra?.stylePresetId ? { stylePresetId: extra.stylePresetId } : {}),
  }

  for (const section of OVERRIDE_SECTIONS) {
    const mergedSection = mergePartialRecord(
      base?.[section] as Record<string, unknown> | undefined,
      extra?.[section] as Record<string, unknown> | undefined,
    )
    if (mergedSection) {
      ;(merged as unknown as Record<string, unknown>)[section] = mergedSection
    }
  }

  const updatedAt = Math.max(base?.updatedAt ?? 0, extra?.updatedAt ?? 0)
  if (updatedAt > 0) merged.updatedAt = updatedAt

  return isOverrideEmpty(merged) ? undefined : merged
}

function listOverrideKeys(override?: GroupWorkspaceOverride): string[] {
  if (!override) return []
  const keys: string[] = []
  if (override.presetId) keys.push('persona.preset')
  if (override.stylePresetId) keys.push('style.preset')
  for (const section of OVERRIDE_SECTIONS) {
    const sectionValue = override[section]
    if (!sectionValue) continue
    for (const field of Object.keys(sectionValue)) {
      keys.push(`${section}.${field}`)
    }
  }
  return keys
}

type StaticGroupEntry = NonNullable<NonNullable<Config['workspaces']>['groups']>[number]

function buildStaticGroupOverride(item: StaticGroupEntry): GroupWorkspaceOverride | undefined {
  if (!item || item.enabled === false) return undefined
  const scopeId = normalizeWorkspaceScopeId(item.groupId)
  if (!scopeId) return undefined

  const presence = stripUndefined<Partial<PresenceConfig>>({
    enabled: parseTriState(item.presenceEnabled),
    lurkTickIntervalSec: item.lurkTickIntervalSec > 0 ? item.lurkTickIntervalSec : undefined,
    lurkBaseScanProbability:
      item.lurkBaseScanProbability >= 0 ? item.lurkBaseScanProbability : undefined,
    lurkMaxScanProbability:
      item.lurkMaxScanProbability >= 0 ? item.lurkMaxScanProbability : undefined,
    circadianProfile: item.circadianProfile === 'inherit' ? undefined : item.circadianProfile,
    lurkBoredomMaxMultiplier:
      item.lurkBoredomMaxMultiplier >= 1 ? item.lurkBoredomMaxMultiplier : undefined,
    lurkColdGroupThresholdMinutes:
      item.lurkColdGroupThresholdMinutes > 0 ? item.lurkColdGroupThresholdMinutes : undefined,
    activeIdleTimeoutMinutes:
      item.activeIdleTimeoutMinutes > 0 ? item.activeIdleTimeoutMinutes : undefined,
    activeDebounceMs: item.activeDebounceMs >= 0 ? item.activeDebounceMs : undefined,
    activeMaxSilentScans: item.activeMaxSilentScans >= 0 ? item.activeMaxSilentScans : undefined,
  })

  const affect = stripUndefined<Partial<AffectConfig>>({
    enabled: parseTriState(item.affectEnabled),
    affinityEnabled: parseTriState(item.affinityEnabled),
    baselineMood: item.baselineMood >= 0 ? item.baselineMood : undefined,
    baselineInterest: item.baselineInterest >= 0 ? item.baselineInterest : undefined,
    frequencyImpactStrength:
      item.frequencyImpactStrength >= 0 ? item.frequencyImpactStrength : undefined,
    globalInfluenceWeight:
      item.globalInfluenceWeight >= 0 ? item.globalInfluenceWeight : undefined,
    globalSpilloverRatio:
      item.globalSpilloverRatio >= 0 ? item.globalSpilloverRatio : undefined,
  })

  const chat = stripUndefined<GroupChatOverride>({
    enabled: parseTriState(item.chatEnabled),
    allowModelReactions: parseTriState(item.allowModelReactions),
    allowModelStickers: parseTriState(item.allowModelStickers),
    respondToPoke: parseTriState(item.respondToPoke),
    bilibiliEnabled: parseTriState(item.bilibiliEnabled),
  })

  const memory = stripUndefined<GroupMemoryOverride>({
    globalPromotionEnabled: parseTriState(item.globalPromotionEnabled),
    globalRecallEnabled: parseTriState(item.globalRecallEnabled),
  })

  const override: GroupWorkspaceOverride = {
    scopeId,
    ...(item.label?.trim() ? { label: item.label.trim() } : {}),
    ...(item.personaPreset?.trim() ? { presetId: item.personaPreset.trim() } : {}),
    ...(item.stylePreset?.trim() ? { stylePresetId: item.stylePreset.trim() } : {}),
    ...(presence ? { presence } : {}),
    ...(affect ? { affect } : {}),
    ...(chat ? { chat } : {}),
    ...(memory ? { memory } : {}),
  }

  return isOverrideEmpty(override) ? undefined : override
}

/**
 * Manages global + per-group workspace configuration with clean inheritance:
 *   Global Config -> Static `config.workspaces.groups` -> Persisted Runtime Overrides (`workspaces/groups.json`).
 * Any omitted field in a group workspace seamlessly inherits from the global workspace.
 */
export class WorkspaceConfigManager {
  private readonly dirResolver?: () => Promise<string>
  private config: Config
  private filePresets: Map<string, PersonaPreset>
  private readonly staticOverrides = new Map<string, GroupWorkspaceOverride>()
  private readonly runtimeOverrides = new Map<string, GroupWorkspaceOverride>()
  private readonly staticAliases = new Map<string, string>()
  private readonly runtimeAliases = new Map<string, string>()
  private isLoaded = false
  private loadPromise?: Promise<void>
  private isReadOnly = false
  private isDirty = false
  private flushTimer?: ReturnType<typeof setTimeout>
  private writeChain: Promise<void> = Promise.resolve()
  private readonly debounceMs: number
  private readonly logger?: { warn?: (message: string) => void }
  private onOverridesChanged?: () => void

  constructor(params: {
    config: Config
    dataDir?: string | (() => Promise<string>)
    filePresets?: Map<string, PersonaPreset>
    flushDebounceMs?: number
    logger?: { warn?: (message: string) => void }
    onOverridesChanged?: () => void
  }) {
    this.config = params.config
    this.filePresets = params.filePresets ?? new Map()
    this.debounceMs = params.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
    this.logger = params.logger
    this.onOverridesChanged = params.onOverridesChanged
    if (params.dataDir !== undefined) {
      const base = params.dataDir
      this.dirResolver = typeof base === 'function' ? base : async () => base
    }
    this.syncStaticOverridesFromConfig(params.config)
  }

  /** Registers or replaces the listener notified whenever runtime overrides change. */
  setOnOverridesChanged(listener?: () => void): void {
    this.onOverridesChanged = listener
  }

  /** Replaces the global plugin configuration and re-syncs static workspace overrides and aliases. */
  updateGlobalConfig(next: Config): void {
    this.config = next
    this.syncStaticOverridesFromConfig(next)
  }

  /** Updates the loaded disk persona presets map used during persona/style resolution. */
  setFilePresets(presets: Map<string, PersonaPreset>): void {
    this.filePresets = presets
  }

  private syncStaticOverridesFromConfig(config: Config): void {
    this.staticOverrides.clear()
    this.staticAliases.clear()

    const aliasEntries = config.workspaces?.scopeAliases
    if (aliasEntries) {
      for (const item of aliasEntries) {
        if (!item?.alias?.trim() || !item?.target?.trim()) continue
        const fromScope = normalizeWorkspaceScopeId(item.alias)
        const toScope = normalizeWorkspaceScopeId(item.target)
        if (fromScope && toScope && fromScope !== toScope) {
          this.staticAliases.set(fromScope, toScope)
        }
      }
    }

    const groupEntries = config.workspaces?.groups
    if (groupEntries) {
      for (const item of groupEntries) {
        const override = buildStaticGroupOverride(item)
        if (override) {
          this.staticOverrides.set(override.scopeId, override)
        }
      }
    }
  }

  /** Loads persisted runtime overrides and scope aliases from `workspaces/groups.json`. */
  async load(): Promise<void> {
    if (this.isLoaded || !this.dirResolver) return
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk().finally(() => {
        if (!this.isLoaded) this.loadPromise = undefined
      })
    }
    await this.loadPromise
  }

  private async loadFromDisk(): Promise<void> {
    if (!this.dirResolver) return
    let hasMigrated = false
    const root = await this.dirResolver()
    const filePath = join(root, WORKSPACE_DIR_NAME, WORKSPACE_FILE_NAME)
    const readResult = await readJsonFileSafely<PersistedWorkspaceFile>(filePath, 'WorkspaceConfig')

    if (readResult.status === 'missing') {
      this.isReadOnly = false
      this.isLoaded = true
      return
    }
    if (readResult.status !== 'ok') {
      this.isReadOnly = true
      this.isLoaded = true
      this.logger?.warn?.(
        `Failed to load persisted workspace config (${readResult.status}); switched to read-only protection`,
      )
      return
    }

    const parsed = readResult.data
    if (parsed && parsed.version === 1 && parsed.groups && typeof parsed.groups === 'object') {
      for (const [key, rawOverride] of Object.entries(parsed.groups)) {
        if (!isSafeObjectKey(key) || !rawOverride || typeof rawOverride !== 'object') continue
        const scopeId = normalizeWorkspaceScopeId(rawOverride.scopeId || key)
        if (!scopeId) continue
        const styleMigration = normalizeStylePartial(
          rawOverride.style as Record<string, unknown> | undefined,
        )
        if (styleMigration.wasMigrated) hasMigrated = true
        const migratedOverride: GroupWorkspaceOverride = {
          ...rawOverride,
          scopeId,
          ...(styleMigration.style ? { style: styleMigration.style } : {}),
        }
        const normalized = mergeOverrideLayer(undefined, migratedOverride, scopeId)
        if (!normalized) continue
        // Preserve any newer in-memory override mutated during cold start before disk load finished.
        const existingInMemory = this.runtimeOverrides.get(scopeId)
        const merged = existingInMemory
          ? mergeOverrideLayer(normalized, existingInMemory, scopeId)
          : normalized
        if (merged) {
          this.runtimeOverrides.set(scopeId, merged)
        }
      }
    }

    if (parsed && parsed.scopeAliases && typeof parsed.scopeAliases === 'object') {
      for (const [aliasRaw, targetRaw] of Object.entries(parsed.scopeAliases)) {
        if (!isSafeObjectKey(aliasRaw)) continue
        const fromScope = normalizeWorkspaceScopeId(aliasRaw)
        const toScope = normalizeWorkspaceScopeId(String(targetRaw ?? ''))
        if (fromScope && toScope && fromScope !== toScope && !this.runtimeAliases.has(fromScope)) {
          this.runtimeAliases.set(fromScope, toScope)
        }
      }
    }

    this.isReadOnly = false
    this.isLoaded = true
    if (hasMigrated) {
      this.markDirty()
    }
  }

  private markDirty(): void {
    if (!this.dirResolver || this.isReadOnly) return
    this.isDirty = true
    if (this.debounceMs <= 0) {
      void this.flush().catch(() => {})
      return
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        void this.flush().catch(() => {})
      }, this.debounceMs)
      this.flushTimer.unref?.()
    }
  }

  private notifyOverridesChanged(): void {
    this.onOverridesChanged?.()
  }

  /** Atomically persists any pending runtime overrides and aliases to `workspaces/groups.json`. */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    if (!this.dirResolver || !this.isDirty || this.isReadOnly) {
      await this.writeChain.catch(() => {})
      return
    }
    this.isDirty = false
    const payload: PersistedWorkspaceFile = {
      version: 1,
      groups: Object.fromEntries(this.runtimeOverrides.entries()),
      ...(this.runtimeAliases.size > 0
        ? { scopeAliases: Object.fromEntries(this.runtimeAliases.entries()) }
        : {}),
    }
    const serialized = JSON.stringify(payload, null, 2)
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        const root = await this.dirResolver!()
        const filePath = join(root, WORKSPACE_DIR_NAME, WORKSPACE_FILE_NAME)
        try {
          await atomicWriteFile(filePath, serialized)
        } catch (error) {
          this.isDirty = true
          throw error
        }
      })
    await this.writeChain
  }

  /**
   * Resolves a scopeId through any configured cross-platform alias mappings
   * (e.g. QQ Official Bot `group:<32-hex-openid>` -> NTQQ `group:<uin>`),
   * safely guarding against cycles.
   */
  resolveCanonicalScopeId(scopeId: string): string {
    const start = normalizeWorkspaceScopeId(scopeId)
    if (!start) return ''
    let current = start
    const visited = new Set<string>([current])
    for (let hop = 0; hop < MAX_SCOPE_ALIAS_HOPS; hop++) {
      const next = this.runtimeAliases.get(current) ?? this.staticAliases.get(current)
      if (!next || visited.has(next)) break
      visited.add(next)
      current = next
    }
    return current
  }

  /**
   * Resolves a userId via any `direct:<alias> -> direct:<canonical>` alias mapping.
   */
  resolveCanonicalUserId(userId: string): string {
    const trimmed = userId.trim()
    if (!trimmed) return ''
    const canonicalDirect = this.resolveCanonicalScopeId(`${DIRECT_SCOPE_PREFIX}${trimmed}`)
    if (canonicalDirect.startsWith(DIRECT_SCOPE_PREFIX)) {
      return canonicalDirect.slice(DIRECT_SCOPE_PREFIX.length)
    }
    return trimmed
  }

  /** Adds or updates a runtime cross-platform scope alias mapping. */
  setScopeAlias(alias: string, target: string): { alias: string; target: string } | undefined {
    const fromScope = normalizeWorkspaceScopeId(alias)
    const toScope = this.resolveCanonicalScopeId(target)
    if (!fromScope || !toScope || fromScope === toScope) return undefined
    this.runtimeAliases.set(fromScope, toScope)
    this.markDirty()
    return { alias: fromScope, target: toScope }
  }

  /** Removes a runtime scope alias mapping. */
  removeScopeAlias(alias: string): boolean {
    const fromScope = normalizeWorkspaceScopeId(alias)
    const existed = this.runtimeAliases.delete(fromScope)
    if (existed) this.markDirty()
    return existed
  }

  /** Lists all active scope aliases (static config overlaid by runtime aliases). */
  listScopeAliases(): Array<{ alias: string; target: string; source: 'runtime' | 'config' }> {
    const merged = new Map<string, { alias: string; target: string; source: 'runtime' | 'config' }>()
    for (const [alias, target] of this.staticAliases) {
      merged.set(alias, { alias, target, source: 'config' })
    }
    for (const [alias, target] of this.runtimeAliases) {
      merged.set(alias, { alias, target, source: 'runtime' })
    }
    return [...merged.values()].sort((a, b) => a.alias.localeCompare(b.alias))
  }

  /**
   * Returns the combined sparse override (static config + runtime override) for a group workspace.
   */
  getOverride(scopeId?: string): GroupWorkspaceOverride | undefined {
    if (!scopeId) return undefined
    const canonicalScope = this.resolveCanonicalScopeId(scopeId)
    return mergeOverrideLayer(
      this.staticOverrides.get(canonicalScope),
      this.runtimeOverrides.get(canonicalScope),
      canonicalScope,
    )
  }

  /**
   * Merges partial overrides into a group's runtime workspace config and persists it.
   */
  setGroupOverride(
    scopeId: string,
    patch: Omit<GroupWorkspaceOverride, 'scopeId' | 'updatedAt'>,
  ): GroupWorkspaceOverride | undefined {
    const canonicalScope = this.resolveCanonicalScopeId(scopeId)
    if (!canonicalScope) return undefined
    const styleMigration = normalizeStylePartial(patch.style as Record<string, unknown> | undefined)
    const normalizedPatch = styleMigration.style ? { ...patch, style: styleMigration.style } : patch
    const previous = this.runtimeOverrides.get(canonicalScope)
    const next = mergeOverrideLayer(
      previous,
      { ...normalizedPatch, scopeId: canonicalScope, updatedAt: Date.now() },
      canonicalScope,
    )
    if (next) {
      this.runtimeOverrides.set(canonicalScope, next)
    } else {
      this.runtimeOverrides.delete(canonicalScope)
    }
    this.markDirty()
    this.notifyOverridesChanged()
    return this.getOverride(canonicalScope)
  }

  /**
   * Replaces a group's runtime override wholesale (useful for WebUI workspace editor).
   */
  replaceGroupOverride(
    scopeId: string,
    nextOverride: Omit<GroupWorkspaceOverride, 'scopeId' | 'updatedAt'> | undefined,
  ): GroupWorkspaceOverride | undefined {
    const canonicalScope = this.resolveCanonicalScopeId(scopeId)
    if (!canonicalScope) return undefined
    if (!nextOverride) {
      this.runtimeOverrides.delete(canonicalScope)
    } else {
      const styleMigration = normalizeStylePartial(
        nextOverride.style as Record<string, unknown> | undefined,
      )
      const normalizedOverride = styleMigration.style
        ? { ...nextOverride, style: styleMigration.style }
        : nextOverride
      const cleaned = mergeOverrideLayer(
        undefined,
        { ...normalizedOverride, scopeId: canonicalScope, updatedAt: Date.now() },
        canonicalScope,
      )
      if (cleaned) this.runtimeOverrides.set(canonicalScope, cleaned)
      else this.runtimeOverrides.delete(canonicalScope)
    }
    this.markDirty()
    this.notifyOverridesChanged()
    return this.getOverride(canonicalScope)
  }

  /**
   * Removes a specific nested override key (e.g. `presence.lurkBaseScanProbability`) from runtime overrides.
   */
  unsetGroupOverrideField(
    scopeId: string,
    section: OverrideSection,
    field?: string,
  ): boolean {
    const canonicalScope = this.resolveCanonicalScopeId(scopeId)
    const previous = this.runtimeOverrides.get(canonicalScope)
    if (!previous) return false

    if (!field) {
      delete (previous as unknown as Record<string, unknown>)[section]
      if (section === 'persona') delete previous.presetId
      if (section === 'style') delete previous.stylePresetId
    } else if (previous[section] && field in (previous[section] as Record<string, unknown>)) {
      delete (previous[section] as Record<string, unknown>)[field]
      if (Object.keys(previous[section] as Record<string, unknown>).length === 0) {
        delete (previous as unknown as Record<string, unknown>)[section]
      }
    } else {
      return false
    }

    if (isOverrideEmpty(previous)) {
      this.runtimeOverrides.delete(canonicalScope)
    } else {
      previous.updatedAt = Date.now()
      this.runtimeOverrides.set(canonicalScope, previous)
    }
    this.markDirty()
    this.notifyOverridesChanged()
    return true
  }

  /**
   * Resets all runtime overrides for a group so it cleanly inherits global (and static config) settings.
   */
  resetGroupOverride(scopeId: string): boolean {
    const canonicalScope = this.resolveCanonicalScopeId(scopeId)
    const existed = this.runtimeOverrides.delete(canonicalScope)
    if (existed) {
      this.markDirty()
      this.notifyOverridesChanged()
    }
    return existed
  }

  /** Lists all canonical scope IDs that have static or runtime workspace overrides. */
  listConfiguredScopeIds(): string[] {
    return [...new Set([...this.staticOverrides.keys(), ...this.runtimeOverrides.keys()])].sort()
  }

  /** Resolves effective presence configuration for `scopeId`. */
  resolvePresence(scopeId?: string): PresenceConfig {
    const override = this.getOverride(scopeId)?.presence
    return override ? { ...this.config.presence, ...override } : { ...this.config.presence }
  }

  /** Resolves effective affect configuration for `scopeId`. */
  resolveAffect(scopeId?: string): AffectConfig {
    const override = this.getOverride(scopeId)?.affect
    return override ? { ...this.config.affect, ...override } : { ...this.config.affect }
  }

  /** Resolves effective chat behavior configuration for `scopeId`. */
  resolveChat(scopeId?: string): Config['chat'] {
    const override = this.getOverride(scopeId)?.chat
    return override ? { ...this.config.chat, ...override } : { ...this.config.chat }
  }

  /** Resolves effective Bilibili video parsing & cache configuration for `scopeId`. */
  resolveBilibili(scopeId?: string): BilibiliConfig {
    const base: BilibiliConfig = { ...DEFAULT_BILIBILI_CONFIG, ...(this.config.bilibili ?? {}) }
    const overrideEnabled = this.getOverride(scopeId)?.chat?.bilibiliEnabled
    return overrideEnabled !== undefined ? { ...base, enabled: overrideEnabled } : base
  }

  /** Resolves effective memory system configuration for `scopeId`. */
  resolveMemory(scopeId?: string): MemorySystemConfig {
    const override = this.getOverride(scopeId)?.memory
    return override ? { ...this.config.memory, ...override } : { ...this.config.memory }
  }

  /** Resolves effective persona and language style for `scopeId` across global and scoped presets. */
  resolvePersonaAndStyle(scopeId?: string): { persona: PersonaConfig; style: LanguageStyleConfig } {
    return resolvePersonaAndStyleLayers({
      basePersona: this.config.persona,
      baseStyle: this.config.style,
      globalPersonaPresetId: this.config.persona.preset,
      globalStylePresetId: this.config.style.preset,
      filePresets: this.filePresets,
      override: this.getOverride(scopeId),
    })
  }

  /**
   * Resolves the full effective workspace configuration for a group (inheriting global config for all unset fields).
   */
  resolve(scopeId?: string): ResolvedWorkspaceConfig {
    const override = this.getOverride(scopeId)
    const { persona, style } = this.resolvePersonaAndStyle(scopeId)
    const overrideKeys = listOverrideKeys(override)
    return {
      scopeId: scopeId ? this.resolveCanonicalScopeId(scopeId) : undefined,
      hasOverride: overrideKeys.length > 0,
      overrideKeys,
      chat: this.resolveChat(scopeId),
      bilibili: this.resolveBilibili(scopeId),
      presence: this.resolvePresence(scopeId),
      affect: this.resolveAffect(scopeId),
      memory: this.resolveMemory(scopeId),
      persona,
      style,
    }
  }

  /**
   * Exports persisted runtime workspace overrides and cross-platform scope aliases.
   */
  async exportRuntimeSnapshot(): Promise<{
    version: 1
    groups: Record<string, GroupWorkspaceOverride>
    scopeAliases: Record<string, string>
  }> {
    await this.load()
    await this.flush()
    return {
      version: 1,
      groups: structuredClone(Object.fromEntries(this.runtimeOverrides.entries())),
      scopeAliases: Object.fromEntries(this.runtimeAliases.entries()),
    }
  }

  /**
   * Imports persisted runtime workspace overrides and scope aliases in either `replace` or `merge` mode.
   */
  async importRuntimeSnapshot(
    snapshot: {
      groups?: Record<string, unknown>
      scopeAliases?: Record<string, unknown>
    },
    mode: 'replace' | 'merge',
  ): Promise<{ groupsImported: number; aliasesImported: number }> {
    await this.load()
    await this.flush()

    if (mode === 'replace') {
      this.isReadOnly = false
      this.runtimeOverrides.clear()
      this.runtimeAliases.clear()
    }

    let groupsImported = 0
    if (snapshot.groups && typeof snapshot.groups === 'object' && !Array.isArray(snapshot.groups)) {
      for (const [key, rawValue] of Object.entries(snapshot.groups)) {
        if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) continue
        const rawOverride = rawValue as GroupWorkspaceOverride
        const scopeId = normalizeWorkspaceScopeId(rawOverride.scopeId || key)
        if (!scopeId) continue
        const styleMigration = normalizeStylePartial(
          rawOverride.style as Record<string, unknown> | undefined,
        )
        const migratedOverride: GroupWorkspaceOverride = {
          ...structuredClone(rawOverride),
          scopeId,
          ...(styleMigration.style ? { style: styleMigration.style } : {}),
        }
        const merged = mergeOverrideLayer(
          mode === 'merge' ? this.runtimeOverrides.get(scopeId) : undefined,
          migratedOverride,
          scopeId,
        )
        if (merged) {
          this.runtimeOverrides.set(scopeId, merged)
          groupsImported++
        }
      }
    }

    let aliasesImported = 0
    if (
      snapshot.scopeAliases &&
      typeof snapshot.scopeAliases === 'object' &&
      !Array.isArray(snapshot.scopeAliases)
    ) {
      for (const [aliasRaw, targetRaw] of Object.entries(snapshot.scopeAliases)) {
        const fromScope = normalizeWorkspaceScopeId(aliasRaw)
        const toScope = normalizeWorkspaceScopeId(String(targetRaw ?? ''))
        if (fromScope && toScope && fromScope !== toScope) {
          this.runtimeAliases.set(fromScope, toScope)
          aliasesImported++
        }
      }
    }

    this.markDirty()
    await this.flush()
    this.notifyOverridesChanged()
    return { groupsImported, aliasesImported }
  }
}
