export const PERMISSION_OPTIONS = Object.freeze([
  { value: 'read-only', label: 'Read-only', descriptions: { zh: '仅可查看' } },
  { value: 'workspace-write', label: 'Workspace write', descriptions: { zh: '工作区内修改' } },
  { value: 'danger-full-access', label: 'Full access', descriptions: { zh: '完全权限' } },
])

export const MODEL_SELECT_DEFS = Object.freeze([
  { key: 'chatModel', label: '默认对话模型', role: 'chat', source: 'model', emptyLabel: '跟随 DSH 默认' },
  { key: 'chatEffort', label: '默认思考等级', role: 'chat', source: 'effort' },
  { key: 'agentPreset', label: 'Agent 预设（空=DSH 默认）', source: 'preset', emptyLabel: 'DSH 默认' },
  { key: 'utilityModel', label: '判断模型', role: 'utility', source: 'model', emptyLabel: '跟随对话模型' },
  { key: 'utilityEffort', label: '判断模型 · 思考等级', role: 'utility', source: 'effort' },
  { key: 'utilityPreset', label: '判断模型 · Agent 预设', source: 'preset', emptyLabel: '不用预设' },
  { key: 'prefilterModel', label: '第一层过滤模型', role: 'prefilter', source: 'model', emptyLabel: '跟随对话模型' },
  { key: 'prefilterEffort', label: '第一层过滤模型 · 思考等级', role: 'prefilter', source: 'effort' },
  { key: 'prefilterPreset', label: '第一层过滤模型 · Agent 预设', source: 'preset', emptyLabel: '不用预设' },
])

const MODEL_SELECT_BY_KEY = new Map(MODEL_SELECT_DEFS.map((def) => [def.key, def]))

export function choiceLabel(option) {
  if (!option) return ''
  return String(option.descriptions?.zh || option.label || option.value || '')
}

export function withCurrentOption(options, current) {
  const value = String(current ?? '')
  if (options.some((option) => String(option.value) === value)) return options
  const label = value ? `${value}（不可用）` : '（空）'
  return [...options, { value, label, descriptions: { zh: label } }]
}

export function modelToken(provider, model) {
  const p = String(provider ?? '').trim()
  const m = String(model ?? '').trim()
  return p && m ? `${p}::${m}` : ''
}

export function splitModelToken(token) {
  const raw = String(token ?? '')
  const index = raw.indexOf('::')
  if (index <= 0 || index >= raw.length - 2) return { provider: '', model: '' }
  return { provider: raw.slice(0, index), model: raw.slice(index + 2) }
}

function modelOptionValues(catalog, emptyLabel) {
  const options = [{ value: '', label: emptyLabel, descriptions: { zh: emptyLabel } }]
  for (const group of catalog?.groups || []) {
    const provider = String(group?.id ?? '')
    const providerName = String(group?.name || provider)
    for (const model of group?.models || []) {
      const id = String(model?.id ?? '')
      if (!provider || !id) continue
      const label = `${providerName} · ${model?.name || id}`
      options.push({ value: modelToken(provider, id), label, descriptions: { zh: label } })
    }
  }
  return options
}

function effortOptionValues(catalog) {
  const seen = new Set()
  const options = []
  for (const group of catalog?.groups || []) {
    for (const model of group?.models || []) {
      for (const effort of model?.reasoning?.efforts || []) {
        const value = String(effort?.id ?? '')
        if (!value || seen.has(value)) continue
        seen.add(value)
        const label = String(effort?.name || value)
        options.push({ value, label, descriptions: { zh: label } })
      }
    }
  }
  return options
}

function presetOptionValues(presets, emptyLabel) {
  const options = [{ value: '', label: emptyLabel, descriptions: { zh: emptyLabel } }]
  for (const preset of presets || []) {
    const value = String(preset?.id ?? '')
    if (!value) continue
    const label = String(preset?.name || value)
    options.push({ value, label, descriptions: { zh: label } })
  }
  return options
}

export function modelSelectValue(core, def) {
  if (def.source === 'model') {
    return modelToken(core.setting?.(`${def.role}Provider`), core.setting?.(`${def.role}Model`))
  }
  return String(core.setting?.(def.key) ?? '')
}

export function modelSelectOptions(def, value, choices = {}) {
  let options
  if (def.source === 'model') options = modelOptionValues(choices.catalog, def.emptyLabel)
  else if (def.source === 'effort') options = effortOptionValues(choices.catalog)
  else options = presetOptionValues(choices.presets, def.emptyLabel)
  return withCurrentOption(options, value)
}

export function modelSelectItems(core, choices = {}) {
  return MODEL_SELECT_DEFS.map((def) => {
    const value = modelSelectValue(core, def)
    return {
      kind: 'select',
      key: def.key,
      label: def.label,
      value,
      options: modelSelectOptions(def, value, choices),
      spec: {
        key: def.key,
        label: def.label,
        kind: 'select',
        hidden: true,
      },
    }
  })
}

export async function applyModelSelect(core, key, token) {
  const def = MODEL_SELECT_BY_KEY.get(key)
  if (!def || def.source !== 'model') return false
  const { provider, model } = splitModelToken(token)
  await core.saveSettings({
    [`${def.role}Provider`]: provider,
    [`${def.role}Model`]: model,
  })
  return true
}

export async function loadTuiChoices(core) {
  const [catalog, presets] = await Promise.all([
    Promise.resolve().then(() => core?.modelCatalog?.()).catch(() => null),
    Promise.resolve().then(() => core?.agentPresetChoices?.()).catch(() => null),
  ])
  return {
    catalog: catalog && Array.isArray(catalog.groups) ? catalog : { groups: [] },
    presets: Array.isArray(presets?.options) ? presets.options : [],
  }
}
