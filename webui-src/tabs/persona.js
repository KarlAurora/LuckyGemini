import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon, SchemaForm, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { getErrorMessage, readBrowserFileAsText } from '../api.js'
import { PresetPillSelector } from '../components.js'
import { CARD_SECTION_STYLE, ROW_BETWEEN_STYLE, ROW_STYLE, STACK_STYLE } from '../styles.js'

const JSON_EXT_REGEX = /\.json$/i
const DEFAULT_STYLE_MAX_CHARS_HINT = 140

const PERSONA_CONTENT_FIELDS = [
  'name',
  'aliases',
  'description',
  'personality',
  'scenario',
  'systemPrompt',
  'postHistoryInstructions',
  'exampleDialogues',
]

const STYLE_CONTENT_FIELDS = [
  'name',
  'tone',
  'verbosity',
  'maxCharsHint',
  'catchphrases',
  'avoidPhrases',
  'formattingRules',
  'shouldAvoidAiCliche',
  'multiBubbleDelimiter',
]

function hasSectionFieldsChanged(previousSection, nextSection, fields) {
  for (const key of fields) {
    if (JSON.stringify(previousSection?.[key] ?? null) !== JSON.stringify(nextSection?.[key] ?? null)) {
      return true
    }
  }
  return false
}

function mergePersonaPreset(currentDraft, presetObj) {
  if (!currentDraft || !presetObj) return currentDraft
  const persona = presetObj.persona ?? {}
  const nextPersona = {
    ...(currentDraft.persona ?? {}),
    preset: presetObj.id,
    name: typeof persona.name === 'string' ? persona.name : '',
    aliases: Array.isArray(persona.aliases) ? [...persona.aliases] : [],
    description: typeof persona.description === 'string' ? persona.description : '',
    personality: typeof persona.personality === 'string' ? persona.personality : '',
    scenario: typeof persona.scenario === 'string' ? persona.scenario : '',
    systemPrompt: typeof persona.systemPrompt === 'string' ? persona.systemPrompt : '',
    postHistoryInstructions:
      typeof persona.postHistoryInstructions === 'string' ? persona.postHistoryInstructions : '',
    exampleDialogues: Array.isArray(persona.exampleDialogues)
      ? persona.exampleDialogues.map((pair) => ({
          user: String(pair?.user ?? ''),
          assistant: String(pair?.assistant ?? ''),
        }))
      : [],
  }

  let nextStyle = currentDraft.style ?? {}
  if (presetObj.style && typeof presetObj.style === 'object') {
    const style = presetObj.style
    const shouldAvoidAiCliche =
      typeof style.shouldAvoidAiCliche === 'boolean' ? style.shouldAvoidAiCliche : undefined
    nextStyle = {
      ...nextStyle,
      preset: 'custom',
      ...(typeof style.name === 'string' ? { name: style.name } : {}),
      ...(typeof style.tone === 'string' ? { tone: style.tone } : {}),
      ...(typeof style.verbosity === 'string' ? { verbosity: style.verbosity } : {}),
      ...(typeof style.maxCharsHint === 'number' ? { maxCharsHint: style.maxCharsHint } : {}),
      ...(Array.isArray(style.catchphrases) ? { catchphrases: [...style.catchphrases] } : {}),
      ...(Array.isArray(style.avoidPhrases) ? { avoidPhrases: [...style.avoidPhrases] } : {}),
      ...(typeof style.formattingRules === 'string' ? { formattingRules: style.formattingRules } : {}),
      ...(shouldAvoidAiCliche !== undefined ? { shouldAvoidAiCliche } : {}),
      multiBubbleDelimiter:
        typeof style.multiBubbleDelimiter === 'string' ? style.multiBubbleDelimiter : '',
    }
  }

  return { ...currentDraft, persona: nextPersona, style: nextStyle }
}

function mergeStylePreset(currentDraft, styleObj) {
  if (!currentDraft || !styleObj) return currentDraft
  return {
    ...currentDraft,
    style: {
      ...(currentDraft.style ?? {}),
      preset: styleObj.id,
      name: styleObj.name ?? '',
      tone: styleObj.tone ?? '',
      verbosity: styleObj.verbosity ?? 'concise',
      maxCharsHint:
        typeof styleObj.maxCharsHint === 'number'
          ? styleObj.maxCharsHint
          : DEFAULT_STYLE_MAX_CHARS_HINT,
      catchphrases: Array.isArray(styleObj.catchphrases) ? [...styleObj.catchphrases] : [],
      avoidPhrases: Array.isArray(styleObj.avoidPhrases) ? [...styleObj.avoidPhrases] : [],
      formattingRules: styleObj.formattingRules ?? '',
      shouldAvoidAiCliche: styleObj.shouldAvoidAiCliche !== false,
      multiBubbleDelimiter:
        typeof styleObj.multiBubbleDelimiter === 'string' ? styleObj.multiBubbleDelimiter : '',
    },
  }
}

function applyPresetSwitch(nextDraft, displayDraft, presets) {
  const nextPersonaPreset = nextDraft.persona?.preset ?? 'custom'
  const previousPersonaPreset = displayDraft.persona?.preset ?? 'custom'
  if (nextPersonaPreset !== previousPersonaPreset) {
    const matchedPersona =
      nextPersonaPreset !== 'custom'
        ? presets.personas.find((item) => item.id === nextPersonaPreset)
        : undefined
    return {
      isHandled: true,
      nextValue: matchedPersona ? mergePersonaPreset(nextDraft, matchedPersona) : nextDraft,
      shouldBumpRevision: Boolean(matchedPersona),
    }
  }

  const nextStylePreset = nextDraft.style?.preset ?? 'custom'
  const previousStylePreset = displayDraft.style?.preset ?? 'custom'
  if (nextStylePreset !== previousStylePreset) {
    const matchedStyle =
      nextStylePreset !== 'custom'
        ? presets.styles.find((item) => item.id === nextStylePreset)
        : undefined
    return {
      isHandled: true,
      nextValue: matchedStyle ? mergeStylePreset(nextDraft, matchedStyle) : nextDraft,
      shouldBumpRevision: Boolean(matchedStyle),
    }
  }

  return { isHandled: false, nextValue: nextDraft, shouldBumpRevision: false }
}

function resolveAutoCustomSwitch(nextDraft, displayDraft, activePersonaObj) {
  const previousPersonaPreset = displayDraft.persona?.preset ?? 'custom'
  const previousStylePreset = displayDraft.style?.preset ?? 'custom'
  let adjustedDraft = nextDraft

  const isPersonaEdited = hasSectionFieldsChanged(
    displayDraft.persona,
    nextDraft.persona,
    PERSONA_CONTENT_FIELDS,
  )
  const isStyleEdited = hasSectionFieldsChanged(
    displayDraft.style,
    nextDraft.style,
    STYLE_CONTENT_FIELDS,
  )

  if (isPersonaEdited && previousPersonaPreset !== 'custom') {
    adjustedDraft = { ...adjustedDraft, persona: { ...adjustedDraft.persona, preset: 'custom' } }
  }
  if (isStyleEdited) {
    if (previousStylePreset !== 'custom') {
      adjustedDraft = { ...adjustedDraft, style: { ...adjustedDraft.style, preset: 'custom' } }
    }
    if (previousPersonaPreset !== 'custom' && activePersonaObj?.style) {
      adjustedDraft = { ...adjustedDraft, persona: { ...adjustedDraft.persona, preset: 'custom' } }
    }
  }
  return adjustedDraft
}

/** Tab 2: Persona & language style preset selector, SillyTavern card importer, and schema form. */
export function PersonaTab({ draft, patchDraft, schema, errors }) {
  const ctx = usePluginContext()
  const [presets, setPresets] = useState({ personas: [], styles: [] })
  const [isImporting, setIsImporting] = useState(false)
  const [formRevision, setFormRevision] = useState(0)
  const fileInputRef = useRef(null)
  const syncedPresetSignatureRef = useRef('')

  const loadPresets = useCallback(() => {
    ctx.api('/api/luckygemini/presets').then(setPresets, () => {})
  }, [ctx])

  useEffect(() => {
    loadPresets()
  }, [loadPresets])

  const activePersonaPreset = draft?.persona?.preset ?? 'custom'
  const activeStylePreset = draft?.style?.preset ?? 'custom'

  const activePersonaObj = useMemo(
    () =>
      activePersonaPreset !== 'custom'
        ? presets.personas.find((item) => item.id === activePersonaPreset)
        : undefined,
    [presets.personas, activePersonaPreset],
  )
  const activeStyleObj = useMemo(
    () =>
      activeStylePreset !== 'custom'
        ? presets.styles.find((item) => item.id === activeStylePreset)
        : undefined,
    [presets.styles, activeStylePreset],
  )

  const displayDraft = useMemo(() => {
    if (!draft) return draft
    let resolvedDraft = draft
    if (activePersonaObj) resolvedDraft = mergePersonaPreset(resolvedDraft, activePersonaObj)
    if (activeStyleObj) resolvedDraft = mergeStylePreset(resolvedDraft, activeStyleObj)
    return resolvedDraft
  }, [draft, activePersonaObj, activeStyleObj])

  useEffect(() => {
    const signature = `${activePersonaObj?.id ?? ''}|${activeStyleObj?.id ?? ''}`
    if (signature !== syncedPresetSignatureRef.current) {
      syncedPresetSignatureRef.current = signature
      if (activePersonaObj || activeStyleObj) {
        setFormRevision((revision) => revision + 1)
      }
    }
  }, [activePersonaObj, activeStyleObj])

  const selectPersonaPreset = (preset) => {
    patchDraft((currentDraft) => mergePersonaPreset(currentDraft, preset))
    setFormRevision((revision) => revision + 1)
  }

  const selectStylePreset = (style) => {
    patchDraft((currentDraft) => mergeStylePreset(currentDraft, style))
    setFormRevision((revision) => revision + 1)
  }

  const handleImportFile = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    setIsImporting(true)
    try {
      const content = await readBrowserFileAsText(file)
      const response = await ctx.api('/api/luckygemini/presets/import', {
        method: 'POST',
        body: { filename: file.name.replace(JSON_EXT_REGEX, ''), content },
      })
      if (response?.persona) {
        patchDraft((currentDraft) => mergePersonaPreset(currentDraft, response))
        setFormRevision((revision) => revision + 1)
      }
      ctx.toast(`已导入并载入人设预设「${response.label}」(ID: ${response.id})`, 'success')
      loadPresets()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleSchemaChange = (nextDraft) => {
    if (!nextDraft || !displayDraft) {
      patchDraft(() => nextDraft)
      return
    }
    const presetSwitch = applyPresetSwitch(nextDraft, displayDraft, presets)
    if (presetSwitch.isHandled) {
      patchDraft(() => presetSwitch.nextValue)
      if (presetSwitch.shouldBumpRevision) setFormRevision((revision) => revision + 1)
      return
    }
    patchDraft(() => resolveAutoCustomSwitch(nextDraft, displayDraft, activePersonaObj))
  }

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '快速切换人设与语言风格预设'),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '支持直接导入 LuckyGemini JSON 预设或 SillyTavern Character Card V2 角色卡 JSON；选择预设后会自动将内容填入下方表单，直接修改字段会自动切换为自定义模式。',
          ),
        ),
        h(
          'div',
          { style: ROW_STYLE },
          h('input', {
            ref: fileInputRef,
            type: 'file',
            accept: '.json,application/json',
            style: { display: 'none' },
            onChange: handleImportFile,
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-sm',
              disabled: isImporting,
              onClick: () => fileInputRef.current?.click(),
            },
            h(Icon, { name: 'upload', size: 14 }),
            isImporting ? '导入中…' : '导入角色卡 JSON',
          ),
        ),
      ),
      h(PresetPillSelector, {
        title: '人设预设：',
        customLabel: '自定义下方表单',
        activeId: activePersonaPreset,
        items: presets.personas,
        getLabel: (item) => `${item.label}${item.source === 'file' ? ' (文件)' : ''}`,
        onSelectCustom: () =>
          patchDraft(() => ({
            ...displayDraft,
            persona: { ...(displayDraft?.persona ?? {}), preset: 'custom' },
          })),
        onSelectItem: selectPersonaPreset,
      }),
      h(PresetPillSelector, {
        title: '语言风格预设：',
        customLabel: '自定义风格',
        activeId: activeStylePreset,
        items: presets.styles,
        getLabel: (item) => item.name,
        onSelectCustom: () =>
          patchDraft(() => ({
            ...displayDraft,
            style: { ...(displayDraft?.style ?? {}), preset: 'custom' },
          })),
        onSelectItem: selectStylePreset,
      }),
    ),
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 16 } },
      h(SchemaForm, {
        key: `persona-form-${formRevision}`,
        schema,
        value: displayDraft,
        onChange: handleSchemaChange,
        errors,
        fields: ['persona', 'style'],
      }),
    ),
  )
}
