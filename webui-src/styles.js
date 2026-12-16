/** Shared visual design tokens and reusable inline style objects for the LuckyGemini WebUI. */

export const COLORS = {
  green: 'rgb(16,185,129)',
  greenTint: 'rgba(16,185,129,0.14)',
  greenSoft: 'rgba(16,185,129,0.09)',
  greenBorder: 'rgba(16,185,129,0.45)',
  greenIconBg: 'rgba(16,185,129,0.18)',
  amber: 'rgb(245,158,11)',
  amberDark: 'rgb(217,119,6)',
  amberTint: 'rgba(245,158,11,0.16)',
  purple: 'rgb(139,92,246)',
  purpleTint: 'rgba(139,92,246,0.15)',
  blue: 'rgb(59,130,246)',
  blueTint: 'rgba(59,130,246,0.15)',
  red: 'rgb(239,68,68)',
  redTint: 'rgba(239,68,68,0.15)',
  neutralTint: 'rgba(148,163,184,0.14)',
  trackBg: 'rgba(148,163,184,0.2)',
  surfaceSubtle: 'rgba(148,163,184,0.08)',
  borderSubtle: 'var(--border-color, rgba(148,163,184,0.18))',
  borderInput: 'var(--border-color, rgba(148,163,184,0.3))',
}

export const PILL_TONES = {
  green: { bg: COLORS.greenTint, fg: COLORS.green },
  amber: { bg: COLORS.amberTint, fg: COLORS.amberDark },
  purple: { bg: COLORS.purpleTint, fg: COLORS.purple },
  blue: { bg: COLORS.blueTint, fg: COLORS.blue },
  red: { bg: COLORS.redTint, fg: COLORS.red },
  neutral: { bg: COLORS.neutralTint, fg: 'inherit' },
}

export const STACK_STYLE = { display: 'grid', gap: 16, minWidth: 0 }
export const STACK_SM_STYLE = { display: 'grid', gap: 8, minWidth: 0 }
export const ROW_STYLE = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
export const ROW_BETWEEN_STYLE = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  flexWrap: 'wrap',
}
export const ERROR_TEXT_STYLE = { color: COLORS.red, fontSize: 12, overflowWrap: 'anywhere' }
export const INPUT_STYLE = {
  width: '100%',
  padding: '8px 12px',
  borderRadius: 10,
  border: `1px solid ${COLORS.borderInput}`,
  background: 'transparent',
  color: 'inherit',
  fontSize: 13,
  outline: 'none',
}
export const TEXTAREA_STYLE = {
  ...INPUT_STYLE,
  resize: 'vertical',
  minHeight: 68,
  lineHeight: 1.5,
  fontFamily: 'inherit',
}
export const CARD_SECTION_STYLE = { padding: 16, display: 'grid', gap: 12 }
export const CHECKBOX_LABEL_STYLE = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  cursor: 'pointer',
}
