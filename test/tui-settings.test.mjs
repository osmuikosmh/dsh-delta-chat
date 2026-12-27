import assert from 'node:assert/strict'
import test from 'node:test'

const {
  applySettingsPatch,
  createTuiSettingsSection,
  settingsConfigPatch,
  settingsConfigSnapshot,
  TUI_SETTINGS_NAMESPACE,
  TUI_SETTING_PAGES,
  TUI_SETTING_SPECS,
} = await import('../lib/tui-settings.js')

function fakeConfig(values = {}, extra = {}) {
  return {
    ...Object.fromEntries(TUI_SETTING_SPECS.map((spec) => [spec.key, { get: () => values[spec.key] }])),
    ...extra,
  }
}

test('tui settings pages map every Ouk category to a dedicated Tab page', () => {
  assert.equal(TUI_SETTING_PAGES.length, 6)
  assert.equal(new Set(TUI_SETTING_PAGES.map((page) => page.namespace)).size, 6)
  assert.equal(new Set(TUI_SETTING_PAGES.map((page) => page.page)).size, 6)
  const values = {
    enabled: false,
    displayName: '测试',
    replyDebounceMs: 1200,
    friendPermissions: 'workspace-write',
  }
  const core = { setting: (key) => values[key] }
  const basic = createTuiSettingsSection(core, { page: 'basic' })
  assert.equal(basic.ns, TUI_SETTINGS_NAMESPACE)
  assert.equal(basic.page.id, 'ouk-basic')
  assert.equal(basic.groups, undefined)
  assert.equal(basic.fields.some((field) => field.path[0] === 'avatarHash'), false)
  assert.equal(basic.fields.some((field) => field.path[0] === 'enabled'), true)
  assert.equal(basic.fields.some((field) => field.path[0] === 'chatModel'), false)
  assert.equal(basic.fields.find((field) => field.path[0] === 'enabled').kind, 'boolean')
  assert.equal(basic.fields.find((field) => field.path[0] === 'replyDebounceMs').kind, 'number')

  const agent = createTuiSettingsSection(core, { page: 'agent' })
  const permissions = agent.fields.find((field) => field.path[0] === 'friendPermissions')
  assert.equal(agent.page.id, 'ouk-agent')
  assert.equal(permissions.kind, 'select')
  assert.deepEqual(permissions.options.map((option) => option.value), [
    'read-only',
    'workspace-write',
    'danger-full-access',
  ])
  assert.deepEqual(permissions.parse('read-only'), { kind: 'set', value: 'read-only' })
  assert.equal(permissions.parse('all'), undefined)
  assert.equal(permissions.format(), 'workspace-write')
})

test('the model page uses selectors derived from the model catalog and presets', () => {
  const values = {
    chatProvider: 'deepseek',
    chatModel: 'chat',
    chatEffort: 'low',
    utilityProvider: 'openai',
    utilityModel: 'gpt',
    utilityEffort: 'high',
    utilityPreset: 'minimal',
    prefilterProvider: '',
    prefilterModel: '',
    prefilterEffort: 'low',
    prefilterPreset: 'chat',
  }
  const choices = {
    catalog: {
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{
          id: 'chat',
          name: 'Chat',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
        }],
      }, {
        id: 'openai',
        name: 'OpenAI',
        models: [{
          id: 'gpt',
          name: 'GPT',
          reasoning: { efforts: [{ id: 'high', name: 'High' }] },
        }],
      }],
    },
    presets: [{ id: 'chat', name: 'Chat' }, { id: 'minimal', name: 'Minimal' }],
  }
  const section = createTuiSettingsSection({ setting: (key) => values[key] }, { page: 'model', choices })
  assert.equal(section.ns, 'dsh-ouk-model')
  assert.equal(section.page.id, 'ouk-model')
  assert.deepEqual(section.fields.map((field) => field.path[0]), [
    'chatModel',
    'chatEffort',
    'agentPreset',
    'utilityModel',
    'utilityEffort',
    'utilityPreset',
    'prefilterModel',
    'prefilterEffort',
    'prefilterPreset',
  ])
  assert.equal(section.fields.every((field) => field.kind === 'select'), true)
  const field = (key) => section.fields.find((item) => item.path[0] === key)
  assert.equal(field('chatModel').format(), 'deepseek::chat')
  assert.ok(field('chatModel').options.some((option) => option.value === 'deepseek::chat'))
  assert.ok(field('chatModel').options.some((option) => option.value === 'openai::gpt'))
  assert.deepEqual(field('chatModel').parse('openai::gpt'), { kind: 'set', value: 'openai::gpt' })
  assert.equal(field('chatModel').parse('missing::model'), undefined)
  assert.ok(field('chatEffort').options.some((option) => option.value === 'high'))
  assert.ok(field('agentPreset').options.some((option) => option.value === 'chat'))
  assert.equal(field('utilityPreset').format(), 'minimal')
})

test('tui settings field parsing keeps Ouk fallbacks and rejects invalid input', () => {
  const section = createTuiSettingsSection({ setting: () => undefined }, { page: 'basic' })
  const field = (key) => section.fields.find((item) => item.path[0] === key)
  assert.deepEqual(field('replyDebounceMs').parse(''), { kind: 'set', value: 1200 })
  assert.deepEqual(field('replyDebounceMs').parse('30'), { kind: 'set', value: 30 })
  assert.equal(field('replyDebounceMs').parse('abc'), undefined)
  assert.deepEqual(field('displayName').parse(''), { kind: 'set', value: '大肥鱼' })
  assert.deepEqual(field('displayName').parse(' 新名字 '), { kind: 'set', value: ' 新名字 ' })
  assert.deepEqual(field('enabled').parse('true'), { kind: 'set', value: true })
  assert.deepEqual(field('enabled').parse('false'), { kind: 'set', value: false })
  assert.equal(field('enabled').parse('maybe'), undefined)
  const agent = createTuiSettingsSection({ setting: () => undefined }, { page: 'agent' })
  assert.equal(agent.fields.find((item) => item.path[0] === 'friendPermissions').parse('bogus'), undefined)
})

test('config snapshots only produce patches for changed post-start fields', () => {
  const values = {}
  const config = fakeConfig(values)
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

test('combined model selectors split provider and model when applied', async () => {
  const saved = []
  const core = { saveSettings: async (patch) => { saved.push(patch) } }
  await applySettingsPatch(core, {
    chatModel: 'deepseek::chat',
    utilityModel: '',
    prefilterModel: 'openai::gpt',
    utilityEffort: 'high',
  })
  assert.deepEqual(saved, [{
    chatProvider: 'deepseek',
    chatModel: 'chat',
    utilityProvider: '',
    utilityModel: '',
    prefilterProvider: 'openai',
    prefilterModel: 'gpt',
    utilityEffort: 'high',
  }])
})

test('the TUI settings plugin exposes page/namespace config and applies DSH changes', async () => {
  const plugin = await import('../packages/tui-settings/index.js')
  assert.equal(plugin.name, 'dsh-ouk-settings')
  assert.deepEqual(plugin.inject, ['oukCore', 'tuiSettingsSections'])
  assert.equal(plugin.Config.dict.avatarHash, undefined)
  assert.equal(plugin.Config({}).page, 'basic')
  assert.equal(plugin.Config({}).namespace, TUI_SETTINGS_NAMESPACE)
  assert.equal(plugin.Config.dict.replyDebounceMs.meta.volatile, true)
  assert.equal(plugin.Config.dict.replyDebounceMs.meta.min, 0)
  assert.equal(plugin.Config.dict.replyDebounceMs.meta.max, 10_000)
  assert.throws(() => plugin.Config({ replyDebounceMs: 99999 }), /10000/)
  assert.equal(plugin.Config({}).displayName.get(), undefined)

  const values = { displayName: '旧名字', enabled: true, replyDebounceMs: 1200 }
  const config = fakeConfig(values, { page: 'memory', namespace: 'dsh-ouk-memory' })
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
  assert.equal(registeredSection.ns, 'dsh-ouk-memory')
  assert.equal(registeredSection.page.id, 'ouk-memory')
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

test('the model page refreshes its options asynchronously without losing registration', async () => {
  const plugin = await import('../packages/tui-settings/index.js')
  const values = { chatProvider: 'deepseek', chatModel: 'chat' }
  const config = fakeConfig(values, { page: 'model', namespace: 'dsh-ouk-model' })
  const sections = []
  let disposeEffect
  const core = {
    loaded: true,
    setting: (key) => values[key],
    saveSettings: async () => {},
    modelCatalog: async () => ({
      groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] }],
    }),
    agentPresetChoices: async () => ({ available: true, options: [{ id: 'chat', name: 'Chat' }] }),
    audit: () => {},
  }
  const ctx = {
    oukCore: core,
    tuiSettingsSections: {
      register(section) {
        sections.push(section)
        return () => {
          const index = sections.indexOf(section)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
    effect(fn) { disposeEffect = fn() },
    on() {},
    inject() {},
  }
  plugin.apply(ctx, config)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].page.id, 'ouk-model')
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sections.length, 1)
  const chatModel = sections[0].fields.find((field) => field.path[0] === 'chatModel')
  assert.ok(chatModel.options.some((option) => option.value === 'deepseek::chat'))
  disposeEffect()
  assert.equal(sections.length, 0)
})
