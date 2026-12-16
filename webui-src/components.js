import { createElement as h, useState } from 'react'
import { Icon, SchemaForm } from '@luckylillia/plugin-sdk/webui'
import { COLORS, PILL_TONES, ROW_BETWEEN_STYLE, ROW_STYLE, STACK_SM_STYLE } from './styles.js'

/** Compact rounded pill badge supporting semantic color tones. */
export function PillBadge({ label, tone = 'neutral' }) {
  const palette = PILL_TONES[tone] ?? PILL_TONES.neutral
  return h(
    'span',
    {
      className: 'rounded-full text-xs font-medium',
      style: {
        padding: '2px 10px',
        background: palette.bg,
        color: palette.fg,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        whiteSpace: 'nowrap',
      },
    },
    label,
  )
}

/** Summary metric card displayed in workbench header grids. */
export function KpiCard({ icon, label, value, sub }) {
  return h(
    'div',
    {
      className: 'rounded-xl bg-theme-item border border-theme-divider',
      style: { padding: 14, display: 'grid', gap: 6, minWidth: 0 },
    },
    h(
      'div',
      { style: { ...ROW_STYLE, justifyContent: 'space-between' } },
      h('span', { className: 'text-xs text-theme-muted' }, label),
      h(Icon, { name: icon, size: 15, className: 'text-theme-secondary' }),
    ),
    h('div', { className: 'text-lg font-semibold text-theme', style: { overflowWrap: 'anywhere' } }, value),
    sub && h('div', { className: 'text-xs text-theme-muted' }, sub),
  )
}

/** Clickable feature toggle card showing status badge and description. */
export function ToggleCard({ icon, title, desc, isChecked, onToggle }) {
  return h(
    'button',
    {
      type: 'button',
      onClick: () => onToggle(!isChecked),
      className: 'rounded-xl border border-theme-divider text-left',
      style: {
        padding: '12px 14px',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        cursor: 'pointer',
        background: isChecked ? COLORS.greenSoft : 'transparent',
        borderColor: isChecked ? COLORS.greenBorder : undefined,
        transition: 'all 0.15s ease',
      },
    },
    h(
      'div',
      {
        className: 'rounded-lg',
        style: {
          width: 32,
          height: 32,
          display: 'grid',
          placeItems: 'center',
          flexShrink: 0,
          background: isChecked ? COLORS.greenIconBg : COLORS.neutralTint,
          color: isChecked ? COLORS.green : 'inherit',
        },
      },
      h(Icon, { name: icon, size: 16 }),
    ),
    h(
      'div',
      { style: { flex: 1, minWidth: 0 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h('span', { className: 'text-sm font-medium text-theme' }, title),
        h(PillBadge, { label: isChecked ? '已开启' : '已关闭', tone: isChecked ? 'green' : 'neutral' }),
      ),
      h('div', { className: 'text-xs text-theme-muted', style: { marginTop: 4, lineHeight: 1.5 } }, desc),
    ),
  )
}

/** Segmented tab switcher bar with icons. */
export function TabBar({ tabs, active, onSelect }) {
  return h(
    'div',
    {
      className: 'rounded-xl bg-theme-item border border-theme-divider',
      style: { padding: 4, display: 'flex', gap: 4, flexWrap: 'wrap' },
    },
    ...tabs.map((tab) => {
      const isActive = tab.id === active
      return h(
        'button',
        {
          key: tab.id,
          type: 'button',
          onClick: () => onSelect(tab.id),
          className: isActive ? 'btn-primary text-sm' : 'btn-glass text-sm',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '7px 14px',
            borderRadius: 10,
            border: isActive ? undefined : 'none',
            boxShadow: isActive ? undefined : 'none',
          },
        },
        h(Icon, { name: tab.icon, size: 15 }),
        tab.label,
      )
    }),
  )
}

/** Collapsible accordion wrapper around LLBot `SchemaForm` for advanced config sections. */
export function CollapsibleSchemaSection({
  title,
  isDefaultOpen = false,
  schema,
  value,
  onChange,
  errors,
  fields,
}) {
  const [isOpen, setIsOpen] = useState(isDefaultOpen)
  return h(
    'div',
    { className: 'rounded-xl border border-theme-divider', style: { padding: 14 } },
    h(
      'button',
      {
        type: 'button',
        className: 'btn-glass text-sm',
        onClick: () => setIsOpen((wasOpen) => !wasOpen),
        style: { width: '100%', justifyContent: 'space-between', display: 'flex' },
      },
      h('span', null, title),
      h(Icon, { name: isOpen ? 'chevron-up' : 'chevron-down', size: 16 }),
    ),
    isOpen &&
      h(
        'div',
        { style: { marginTop: 14 } },
        h(SchemaForm, { schema, value, onChange, errors, fields }),
      ),
  )
}

/** Two-step inline confirmation button used for destructive or irreversible actions. */
export function ConfirmActionButton({
  actionKey,
  confirmKey,
  setConfirmKey,
  label,
  confirmLabel = '确认删除',
  icon,
  isBusy,
  isDanger = true,
  onConfirm,
}) {
  if (confirmKey === actionKey) {
    return h(
      'span',
      { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
      h(
        'button',
        {
          type: 'button',
          className: 'btn-primary text-xs',
          disabled: isBusy,
          style: { background: COLORS.red, borderColor: COLORS.red },
          onClick: onConfirm,
        },
        confirmLabel,
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-xs',
          disabled: isBusy,
          onClick: () => setConfirmKey(null),
        },
        '取消',
      ),
    )
  }

  return h(
    'button',
    {
      type: 'button',
      className: isDanger ? 'btn-glass text-xs text-red-500' : 'btn-glass text-xs',
      disabled: isBusy,
      onClick: () => setConfirmKey(actionKey),
    },
    icon && h(Icon, { name: icon, size: 13 }),
    label,
  )
}

/** Labeled field container supporting either `<label>` or `<div>` wrappers. */
export function FormField({ label, children, isLabelElement = true }) {
  return h(
    isLabelElement ? 'label' : 'div',
    { style: STACK_SM_STYLE },
    h('span', { className: 'text-xs text-theme-muted' }, label),
    children,
  )
}

/** Pill selector bar with a leading "custom" option followed by selectable preset items. */
export function PresetPillSelector({
  title,
  customLabel,
  activeId,
  items,
  getLabel,
  onSelectCustom,
  onSelectItem,
}) {
  return h(
    'div',
    { style: STACK_SM_STYLE },
    h('span', { className: 'text-xs text-theme-muted' }, title),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      h(
        'button',
        {
          type: 'button',
          className: activeId === 'custom' ? 'btn-primary text-xs' : 'btn-glass text-xs',
          style: { padding: '5px 12px', borderRadius: 999 },
          onClick: onSelectCustom,
        },
        customLabel,
      ),
      ...items.map((item) =>
        h(
          'button',
          {
            key: item.id,
            type: 'button',
            className: activeId === item.id ? 'btn-primary text-xs' : 'btn-glass text-xs',
            style: { padding: '5px 12px', borderRadius: 999 },
            onClick: () => onSelectItem(item),
          },
          getLabel(item),
        ),
      ),
    ),
  )
}
