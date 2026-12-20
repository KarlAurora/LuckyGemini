import { createElement as h } from 'react'
import { SelectInput } from '@luckylillia/plugin-sdk/webui'
import { isBlockedClaudeModel, useAis } from './api.js'
import { ERROR_TEXT_STYLE, STACK_SM_STYLE } from './styles.js'

/** Schema field renderer for `.role('ai')` allowing other plugins to pick an AI service. */
export function AiField({ value, onChange, error }) {
  const providerListState = useAis()
  const providers = (providerListState?.ais ?? []).filter(
    (provider) => !isBlockedClaudeModel(provider?.name),
  )
  const options = [
    { value: '', label: '跟随默认服务' },
    ...providers.map((provider) => ({ value: provider.name, label: provider.name })),
  ]
  return h(
    'div',
    { style: STACK_SM_STYLE },
    h(SelectInput, { value: value ?? '', options, onChange, disabled: !providerListState }),
    error && h('span', { style: ERROR_TEXT_STYLE }, error),
  )
}

/** Schema field renderer for `.role('ai-model')` allowing selection of both service and model. */
export function AiModelField({ value, onChange, error }) {
  const providerListState = useAis()
  const selection =
    typeof value === 'string' ? { ai: value, model: '' } : value ?? { ai: '', model: '' }
  const providers = (providerListState?.ais ?? []).filter(
    (provider) => !isBlockedClaudeModel(provider?.name),
  )
  const activeName = selection.ai || providerListState?.default || providers[0]?.name || ''
  const activeProvider = providers.find((entry) => entry.name === activeName)
  const models = (Array.isArray(activeProvider?.models) ? activeProvider.models : []).filter(
    (modelId) => !isBlockedClaudeModel(modelId),
  )
  const providerOptions = [
    { value: '', label: '跟随默认服务' },
    ...providers.map((entry) => ({ value: entry.name, label: entry.name })),
  ]
  const modelOptions = [
    { value: '', label: '使用默认模型' },
    ...models.map((modelId) => ({ value: modelId, label: modelId })),
  ]

  return h(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 } },
    h(SelectInput, {
      value: selection.ai ?? '',
      options: providerOptions,
      onChange: (ai) => onChange({ ...selection, ai }),
      disabled: !providerListState,
    }),
    h(SelectInput, {
      value: selection.model ?? '',
      options: modelOptions,
      onChange: (model) => onChange({ ...selection, model }),
      disabled: !providerListState,
    }),
    error && h('span', { style: ERROR_TEXT_STYLE }, error),
  )
}
