import z from '@deepseek-ai/schemastery'
import {
  applySettingsPatch,
  createTuiSettingsSection,
  settingsConfigPatch,
  settingsConfigSnapshot,
  TUI_SETTING_SPECS,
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

export const Config = z.object(Object.fromEntries(
  TUI_SETTING_SPECS.map((spec) => [spec.key, settingSchema(spec)]),
))

export function apply(ctx, config) {
  const core = ctx.oukCore
  const section = createTuiSettingsSection(core)
  ctx.effect(() => ctx.tuiSettingsSections.register(section))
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
