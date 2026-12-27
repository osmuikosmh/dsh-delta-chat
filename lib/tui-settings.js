import { CORE_SETTINGS, CORE_SETTING_CATEGORIES } from './settings.js'

export const TUI_SETTINGS_NAMESPACE = 'dsh-ouk-settings'

const CATEGORY_TITLES = {
  basic: 'Basic',
  memory: 'Memory',
  evolve: 'Self-evolution',
  agent: 'Agents',
  retry: 'Adapter retries',
  model: 'Model (advanced)',
}

export const TUI_SETTING_GROUPS = [
  ...CORE_SETTING_CATEGORIES.map((category) => ({
    id: category.id,
    title: CATEGORY_TITLES[category.id] || category.id,
    descriptions: { zh: category.label },
    mode: 'page',
  })),
  {
    id: 'model',
    title: CATEGORY_TITLES.model,
    descriptions: { zh: '模型（高级）' },
    mode: 'page',
  },
]

export const TUI_SETTING_SPECS = CORE_SETTINGS.filter((spec) => spec.key !== 'avatarHash')

function formatSetting(core, spec) {
  const value = core.setting?.(spec.key)
  if (value === undefined || value === null) return ''
  return String(value)
}

function parseSetting(spec, text) {
  const raw = String(text ?? '')
  if (spec.kind === 'bool') {
    const value = raw.trim().toLowerCase()
    if (value === 'true' || value === '1') return { kind: 'set', value: true }
    if (value === 'false' || value === '0') return { kind: 'set', value: false }
    return undefined
  }
  if (spec.kind === 'number') {
    const value = raw.trim()
    if (value === '') return { kind: 'set', value: spec.fallback }
    const number = Number(value)
    if (!Number.isFinite(number)) return undefined
    return { kind: 'set', value: number }
  }
  return { kind: 'set', value: raw.trim() === '' ? spec.fallback : raw }
}

export function createTuiSettingsSection(core, ns = TUI_SETTINGS_NAMESPACE) {
  const fields = TUI_SETTING_SPECS.map((spec) => {
    const field = {
      path: [spec.key],
      label: spec.label,
      descriptions: { zh: spec.label },
      group: spec.category,
      kind: spec.kind === 'bool' ? 'boolean' : spec.kind,
      format() {
        return formatSetting(core, spec)
      },
      parse(text) {
        return parseSetting(spec, text)
      },
    }
    if (spec.hint) {
      field.hint = spec.hint
      field.hintDescriptions = { zh: spec.hint }
    }
    return field
  })
  return {
    ns,
    title: 'Ouk kernel settings',
    descriptions: { zh: 'Ouk 内核设置' },
    page: { id: 'ouk', title: 'Ouk', descriptions: { zh: 'Ouk' } },
    groups: TUI_SETTING_GROUPS,
    fields,
  }
}

export function settingsConfigSnapshot(config) {
  const values = {}
  for (const spec of TUI_SETTING_SPECS) {
    const field = config?.[spec.key]
    values[spec.key] = field && typeof field.get === 'function' ? field.get() : field
  }
  return values
}

export function settingsConfigPatch(previous, next) {
  const patch = {}
  for (const spec of TUI_SETTING_SPECS) {
    const before = previous?.[spec.key]
    const after = next?.[spec.key]
    if (after === before) continue
    patch[spec.key] = after === undefined || after === null ? spec.fallback : after
  }
  return patch
}

export async function applySettingsPatch(core, patch) {
  const rest = { ...patch }
  const hasEnabled = Object.hasOwn(rest, 'enabled')
  const enabled = rest.enabled
  delete rest.enabled
  if (hasEnabled) await core.setEnabled(Boolean(enabled))
  if (Object.keys(rest).length) await core.saveSettings(rest)
}
