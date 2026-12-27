const KNOWN_PERMISSIONS = new Map([
  ['read-only', {
    value: 'read-only',
    label: '仅可查看',
    description: '只能读取文件，不能修改或执行写入。',
    descriptions: { zh: '仅可查看' },
  }],
  ['workspace-write', {
    value: 'workspace-write',
    label: '工作区内修改',
    description: '可以在工作区内修改文件。',
    descriptions: { zh: '工作区内修改' },
  }],
  ['danger-full-access', {
    value: 'danger-full-access',
    label: '完全权限',
    description: '不限制文件和命令权限。',
    descriptions: { zh: '完全权限' },
  }],
  ['auto', {
    value: 'auto',
    label: '自动审查',
    badge: 'EXP',
    description: '无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型进行实验性审查。',
    descriptions: { zh: '自动审查 EXP' },
  }],
])

const FALLBACK_VALUES = ['read-only', 'workspace-write', 'danger-full-access']

/** Options shown when DSH's permission catalog cannot be read. */
export function fallbackPermissionOptions() {
  return FALLBACK_VALUES.map((value) => ({ ...KNOWN_PERMISSIONS.get(value) }))
}

/**
 * Turn the DSH permission catalog into the labels Ouk uses. Configured
 * presets keep their catalog order; Auto is present only while DSH's Auto
 * review integration is live.
 */
export function permissionOptionsFromCatalog(catalog) {
  const rows = Array.isArray(catalog?.options) ? catalog.options : []
  const seen = new Set()
  const options = []
  for (const row of rows) {
    const value = String(row?.value || '').trim()
    if (!value || value === 'custom' || seen.has(value)) continue
    seen.add(value)
    const known = KNOWN_PERMISSIONS.get(value)
    const catalogName = String(row?.name || value)
    const catalogDescription = String(row?.description || '')
    const label = known?.label || catalogName
    const description = known?.description || catalogDescription
    const option = {
      value,
      label,
      ...(description ? { description } : {}),
      ...(known?.badge || value === 'auto' ? { badge: known?.badge || 'EXP' } : {}),
      descriptions: { zh: known?.descriptions?.zh || `${label}${value === 'auto' ? ' EXP' : ''}` },
    }
    options.push(option)
  }
  return options.length ? options : fallbackPermissionOptions()
}

export function permissionOptionsForCore(core) {
  try {
    const options = core?.permissionOptions?.()
    if (Array.isArray(options) && options.length) return options
  } catch {}
  return fallbackPermissionOptions()
}

export function permissionSetting(core, key, fallback) {
  const value = String(core?.setting?.(key) ?? '').trim()
  const options = permissionOptionsForCore(core)
  if (value && options.some((option) => option.value === value)) return value
  return fallback
}
