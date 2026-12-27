import assert from 'node:assert/strict'
import test from 'node:test'

const {
  createTuiSettingsSection,
  settingsConfigPatch,
  settingsConfigSnapshot,
  TUI_SETTINGS_NAMESPACE,
  TUI_SETTING_GROUPS,
  TUI_SETTING_SPECS,
} = await import('../lib/tui-settings.js')

test('tui settings section mirrors Ouk settings as a dedicated page', () => {
  const values = {
    enabled: false,
    displayName: '测试',
    replyDebounceMs: 1200,
    chatProvider: 'deepseek',
  }
  const section = createTuiSettingsSection({ setting: (key) => values[key] })
  assert.equal(section.ns, TUI_SETTINGS_NAMESPACE)
  assert.equal(section.page.id, 'ouk')
  assert.deepEqual(section.groups.map((group) => group.id), ['basic', 'memory', 'evolve', 'agent', 'retry', 'model'])
  assert.deepEqual(TUI_SETTING_GROUPS.map((group) => group.mode), ['page', 'page', 'page', 'page', 'page', 'page'])
  assert.equal(section.fields.length, TUI_SETTING_SPECS.length)
  assert.equal(section.fields.some((field) => field.path[0] === 'avatarHash'), false)
  assert.equal(section.fields.some((field) => field.path[0] === 'enabled'), true)
  assert.equal(section.fields.some((field) => field.path[0] === 'chatProvider'), true)
  assert.equal(section.fields.find((field) => field.path[0] === 'enabled').kind, 'boolean')
  assert.equal(section.fields.find((field) => field.path[0] === 'replyDebounceMs').kind, 'number')
  assert.equal(section.fields.find((field) => field.path[0] === 'enabled').format('ignored'), 'false')
  assert.equal(section.fields.find((field) => field.path[0] === 'displayName').format('ignored'), '测试')
  assert.equal(section.fields.find((field) => field.path[0] === 'chatProvider').group, 'model')
})

test('tui settings field parsing keeps Ouk fallbacks and rejects invalid input', () => {
  const section = createTuiSettingsSection({ setting: () => undefined })
  const field = (key) => section.fields.find((item) => item.path[0] === key)
  assert.deepEqual(field('replyDebounceMs').parse(''), { kind: 'set', value: 1200 })
  assert.deepEqual(field('replyDebounceMs').parse('30'), { kind: 'set', value: 30 })
  assert.equal(field('replyDebounceMs').parse('abc'), undefined)
  assert.deepEqual(field('displayName').parse(''), { kind: 'set', value: '大肥鱼' })
  assert.deepEqual(field('displayName').parse(' 新名字 '), { kind: 'set', value: ' 新名字 ' })
  assert.deepEqual(field('enabled').parse('true'), { kind: 'set', value: true })
  assert.deepEqual(field('enabled').parse('false'), { kind: 'set', value: false })
  assert.equal(field('enabled').parse('maybe'), undefined)
})

test('config snapshots only produce patches for changed post-start fields', () => {
  const values = {}
  const config = Object.fromEntries(TUI_SETTING_SPECS.map((spec) => [spec.key, { get: () => values[spec.key] }]))
  const first = settingsConfigSnapshot(config)
  assert.equal(first.displayName, undefined)
  values.displayName = '新名字'
  values.replyDebounceMs = 3000
  values.enabled = false
  const second = settingsConfigSnapshot(config)
  assert.deepEqual(settingsConfigPatch(first, second), {
    displayName: '新名字',
    replyDebounceMs: 3000,
    enabled: false,
  })
  delete values.replyDebounceMs
  const third = settingsConfigSnapshot(config)
  assert.deepEqual(settingsConfigPatch(second, third), { replyDebounceMs: 1200 })
})

test('tui settings bridge applies DSH config changes to the Ouk kernel', async () => {
  const plugin = await import('../packages/tui-settings/index.js')
  assert.equal(plugin.name, 'dsh-ouk-settings')
  assert.deepEqual(plugin.inject, ['oukCore', 'tuiSettingsSections'])
  assert.equal(plugin.Config.dict.avatarHash, undefined)
  assert.equal(plugin.Config.dict.replyDebounceMs.meta.volatile, true)
  assert.equal(plugin.Config.dict.replyDebounceMs.meta.min, 0)
  assert.equal(plugin.Config.dict.replyDebounceMs.meta.max, 10_000)
  assert.throws(() => plugin.Config({ replyDebounceMs: 99999 }), /10000/)
  const empty = plugin.Config({})
  assert.equal(empty.displayName.get(), undefined)

  const values = { displayName: '旧名字', enabled: true, replyDebounceMs: 1200 }
  const config = Object.fromEntries(TUI_SETTING_SPECS.map((spec) => [spec.key, { get: () => values[spec.key] }]))
  const saved = []
  const enabledCalls = []
  const audits = []
  let registeredSection
  let listener
  let disposeEffect
  let configured
  const fiber = {}
  const core = {
    setting: (key) => values[key],
    saveSettings: async (patch) => { saved.push(patch) },
    setEnabled: async (next) => { enabledCalls.push(next); values.enabled = next },
    audit: (event, data) => { audits.push([event, data]) },
  }
  const ctx = {
    oukCore: core,
    fiber,
    tuiSettingsSections: {
      register(section) {
        registeredSection = section
        return () => { registeredSection = null }
      },
    },
    effect(fn) { disposeEffect = fn() },
    on(event, fn) { assert.equal(event, 'loader/volatile-update'); listener = fn; return () => {} },
    inject(deps, run) {
      assert.deepEqual(deps, ['settings'])
      const child = {
        effect(fn) { child.dispose = fn() },
        settings: { configure(presentation, owner) { configured = { presentation, owner }; return () => {} } },
      }
      run(child)
    },
  }
  plugin.apply(ctx, config)
  assert.equal(registeredSection.ns, TUI_SETTINGS_NAMESPACE)
  assert.deepEqual(configured, { presentation: { auto: false }, owner: fiber })
  assert.equal(saved.length, 0, 'initial config values must not overwrite Ouk settings')
  values.enabled = false
  values.displayName = '新名字'
  values.replyDebounceMs = 3000
  listener()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(enabledCalls, [false])
  assert.deepEqual(saved, [{ displayName: '新名字', replyDebounceMs: 3000 }])
  delete values.replyDebounceMs
  listener()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(saved, [{ displayName: '新名字', replyDebounceMs: 3000 }, { replyDebounceMs: 1200 }])
  assert.deepEqual(audits, [])
  disposeEffect()
  assert.equal(registeredSection, null)
})
