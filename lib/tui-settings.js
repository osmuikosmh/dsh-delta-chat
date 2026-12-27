import { CORE_SETTINGS } from './settings.js'
import {
  MODEL_SELECT_DEFS,
  PERMISSION_OPTIONS,
  modelSelectOptions,
  modelSelectValue,
  splitModelToken,
} from './tui-choices.js'

export const TUI_SETTINGS_NAMESPACE = 'dsh-ouk-settings'

export const TUI_SETTING_PAGES = Object.freeze([
  { id: 'basic', namespace: 'dsh-ouk-settings', page: 'ouk-basic', title: 'Ouk Basic', zh: 'Ouk 基础' },
  { id: 'memory', namespace: 'dsh-ouk-memory', page: 'ouk-memory', title: 'Ouk Memory', zh: 'Ouk 记忆' },
  { id: 'evolve', namespace: 'dsh-ouk-evolve', page: 'ouk-evolve', title: 'Ouk Evolution', zh: 'Ouk 进化' },
  { id: 'agent', namespace: 'dsh-ouk-agent', page: 'ouk-agent', title: 'Ouk Agents', zh: 'Ouk 代理' },
  { id: 'retry', namespace: 'dsh-ouk-retry', page: 'ouk-retry', title: 'Ouk Retry', zh: 'Ouk 重试' },
  { id: 'model', namespace: 'dsh-ouk-model', page: 'ouk-model', title: 'Ouk Model', zh: 'Ouk 模型' },
])

export const TUI_SETTING_SPECS = CORE_SETTINGS.filter((spec) => spec.key !== 'avatarHash')

const PAGE_BY_ID = new Map(TUI_SETTING_PAGES.map((page) => [page.id, page]))

function pageFor(pageId) {
  return PAGE_BY_ID.get(pageId) || TUI_SETTING_PAGES[0]
}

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

function parseChoice(text, options) {
  const value = String(text ?? '')
  if (!options.some((option) => String(option.value) === value)) return undefined
  return { kind: 'set', value }
}

function choiceFieldOptions(core, spec) {
  const value = formatSetting(core, spec)
  if (PERMISSION_OPTIONS.some((option) => option.value === value)) return PERMISSION_OPTIONS
  const label = value ? `${value}（不可用）` : '（空）'
  return [...PERMISSION_OPTIONS, { value, label, descriptions: { zh: label } }]
}

function settingField(core, spec) {
  const field = {
    path: [spec.key],
    label: spec.label,
    descriptions: { zh: spec.label },
    kind: spec.key === 'friendPermissions'
      ? 'select'
      : spec.kind === 'bool' ? 'boolean' : spec.kind,
    format() {
      return formatSetting(core, spec)
    },
    parse(text) {
      if (spec.key === 'friendPermissions') {
        return parseChoice(text, choiceFieldOptions(core, spec))
      }
      return parseSetting(spec, text)
    },
  }
  if (spec.key === 'friendPermissions') {
    field.options = choiceFieldOptions(core, spec)
  }
  if (spec.hint) {
    field.hint = spec.hint
    field.hintDescriptions = { zh: spec.hint }
  }
  return field
}

function modelField(core, def, choices) {
  const current = modelSelectValue(core, def)
  const options = modelSelectOptions(def, current, choices)
  return {
    path: [def.key],
    label: def.label,
    descriptions: { zh: def.label },
    kind: 'select',
    options,
    format() {
      return modelSelectValue(core, def)
    },
    parse(text) {
      return parseChoice(text, modelSelectOptions(def, modelSelectValue(core, def), choices))
    },
  }
}

export function createTuiSettingsSection(core, options = {}) {
  const page = pageFor(options.page)
  const ns = options.ns || page.namespace
  const choices = options.choices || {}
  const fields = page.id === 'model'
    ? MODEL_SELECT_DEFS.map((def) => modelField(core, def, choices))
    : CORE_SETTINGS
      .filter((spec) => spec.category === page.id && spec.key !== 'avatarHash')
      .filter((spec) => page.id === 'basic' || !spec.hidden)
      .map((spec) => settingField(core, spec))
  return {
    ns,
    title: 'Ouk kernel settings',
    descriptions: { zh: 'Ouk 内核设置' },
    page: { id: page.page, title: page.title, descriptions: { zh: page.zh } },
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
  for (const [key, role] of [
    ['chatModel', 'chat'],
    ['utilityModel', 'utility'],
    ['prefilterModel', 'prefilter'],
  ]) {
    if (!Object.hasOwn(rest, key)) continue
    const { provider, model } = splitModelToken(rest[key])
    delete rest[key]
    rest[`${role}Provider`] = provider
    rest[`${role}Model`] = model
  }
  const hasEnabled = Object.hasOwn(rest, 'enabled')
  const enabled = rest.enabled
  delete rest.enabled
  if (hasEnabled) await core.setEnabled(Boolean(enabled))
  if (Object.keys(rest).length) await core.saveSettings(rest)
}
