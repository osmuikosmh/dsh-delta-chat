import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const {
  fallbackPermissionOptions,
  permissionOptionsFromCatalog,
  permissionSetting,
} = await import('../lib/permissions.js')
const { OukCore } = await import('../lib/core.js')

test('permission options follow the DSH catalog and add the Auto review label', () => {
  const options = permissionOptionsFromCatalog({
    options: [
      { value: 'read-only', name: 'read-only' },
      { value: 'workspace-write', name: 'workspace-write' },
      { value: 'danger-full-access', name: 'danger-full-access' },
      { value: 'auto', name: 'auto' },
      { value: 'review-team', name: 'Team review', description: 'A custom preset' },
      { value: 'custom', name: 'Custom' },
    ],
  })
  assert.deepEqual(options.map((option) => option.value), [
    'read-only', 'workspace-write', 'danger-full-access', 'auto', 'review-team',
  ])
  const auto = options.find((option) => option.value === 'auto')
  assert.equal(auto.label, '自动审查')
  assert.equal(auto.badge, 'EXP')
  assert.match(auto.description, /实验性审查/)
  assert.equal(auto.descriptions.zh, '自动审查 EXP')
  const custom = options.find((option) => option.value === 'review-team')
  assert.equal(custom.label, 'Team review')
  assert.equal(custom.description, 'A custom preset')
})

test('permission options fall back to the configured standard presets without Auto', () => {
  const options = fallbackPermissionOptions()
  assert.deepEqual(options.map((option) => option.value), ['read-only', 'workspace-write', 'danger-full-access'])
  assert.ok(options.every((option) => !option.badge))
})

test('permission settings accept only values offered by the current catalog', () => {
  const catalog = permissionOptionsFromCatalog({ options: [{ value: 'read-only' }, { value: 'auto' }] })
  const values = { ownerPermissions: 'auto', friendPermissions: 'read-only' }
  const core = {
    setting: (key) => values[key],
    permissionOptions: () => catalog,
  }
  assert.equal(permissionSetting(core, 'ownerPermissions', 'danger-full-access'), 'auto')
  assert.equal(permissionSetting(core, 'friendPermissions', 'danger-full-access'), 'read-only')
  values.friendPermissions = 'stale-preset'
  assert.equal(permissionSetting(core, 'friendPermissions', 'danger-full-access'), 'danger-full-access')
  core.permissionOptions = () => fallbackPermissionOptions()
  assert.equal(permissionSetting(core, 'ownerPermissions', 'danger-full-access'), 'danger-full-access')
})

test('OukCore reads the live permission catalog from DSH', () => {
  const home = tempDir('ouk-permissions-')
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const catalog = {
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'auto', name: 'auto' },
      ],
    }
    const core = new OukCore({
      logger: { warn() {} },
      get: (name) => (name === 'permissionPresets' ? { catalog: () => catalog } : null),
    })
    assert.deepEqual(core.permissionOptions().map((option) => option.value), ['read-only', 'auto'])
    assert.equal(core.permissionCatalog(), catalog)
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
})
