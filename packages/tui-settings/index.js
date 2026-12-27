import z from '@deepseek-ai/schemastery'
import { loadTuiChoices } from '../../lib/tui-choices.js'
import {
  applySettingsPatch,
  createTuiSettingsSection,
  settingsConfigPatch,
  settingsConfigSnapshot,
  TUI_SETTING_SPECS,
  TUI_SETTINGS_NAMESPACE,
} from '../../lib/tui-settings.js'

export const name = 'dsh-ouk-settings'
export const inject = ['oukCore', 'tuiSettingsSections']

function settingSchema(spec) {
  let schema
  if (spec.kind === 'bool') {
    schema = z.boolean()
  } else if (spec.kind === 'number') {
    schema = z.number()
    if (spec.min !== undefined) schema = schema.min(spec.min)
    if (spec.max !== undefined) schema = schema.max(spec.max)
  } else {
    schema = z.string()
  }
  return schema.volatile()
}

export const Config = z.object({
  page: z.string().default('basic'),
  namespace: z.string().default(TUI_SETTINGS_NAMESPACE),
  ...Object.fromEntries(
    TUI_SETTING_SPECS.map((spec) => [spec.key, settingSchema(spec)]),
  ),
})

function configString(config, key, fallback) {
  const field = config?.[key]
  const value = field && typeof field.get === 'function' ? field.get() : field
  return value === undefined || value === null || value === '' ? fallback : String(value)
}

export function apply(ctx, config) {
  const core = ctx.oukCore
  const page = configString(config, 'page', 'basic')
  const namespace = configString(config, 'namespace', TUI_SETTINGS_NAMESPACE)
  let disposeSection = null
  let lastChoices = null
  let hasLast = false
  let disposed = false
  let waitTimer = null

  const register = (choices) => {
    if (disposed) return
    const section = createTuiSettingsSection(core, { page, ns: namespace, choices })
    const previous = disposeSection
    disposeSection = null
    previous?.()
    try {
      disposeSection = ctx.tuiSettingsSections.register(section)
      lastChoices = choices
      hasLast = true
    } catch (error) {
      core.audit?.('settings.tui_section_failed', {
        page,
        namespace,
        error: String(error?.message || error).slice(0, 200),
      })
      if (hasLast) {
        try {
          disposeSection = ctx.tuiSettingsSections.register(
            createTuiSettingsSection(core, { page, ns: namespace, choices: lastChoices }),
          )
        } catch {}
      }
    }
  }

  ctx.effect(() => {
    register(null)
    if (page === 'model') {
      const waitLoaded = () => new Promise((resolve) => {
        const started = Date.now()
        const check = () => {
          if (disposed) return resolve(false)
          if (core.loaded === true || Date.now() - started > 15_000) return resolve(true)
          waitTimer = setTimeout(check, 100)
        }
        check()
      })
      waitLoaded()
        .then((ok) => {
          if (!ok) return null
          return loadTuiChoices(core)
        })
        .then((choices) => {
          if (disposed || !choices) return
          register(choices)
        })
        .catch((error) => {
          core.audit?.('settings.tui_choices_failed', {
            page,
            error: String(error?.message || error).slice(0, 200),
          })
        })
    }
    return () => {
      disposed = true
      if (waitTimer) clearTimeout(waitTimer)
      disposeSection?.()
      disposeSection = null
    }
  })
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
    })
  }

  let previous = settingsConfigSnapshot(config)
  let pending = Promise.resolve()
  ctx.on('loader/volatile-update', () => {
    const next = settingsConfigSnapshot(config)
    const patch = settingsConfigPatch(previous, next)
    previous = next
    if (!Object.keys(patch).length) return
    pending = pending
      .then(() => applySettingsPatch(core, patch))
      .catch((error) => {
        core.audit?.('settings.tui_bridge_failed', {
          keys: Object.keys(patch),
          error: String(error?.message || error).slice(0, 200),
        })
      })
  })
}
