import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { SettingsFile, CORE_SETTINGS, CORE_SETTING_CATEGORIES } = await import('../lib/settings.js')
const { OukCore } = await import('../lib/core.js')

test('settings fall back to defaults, clamp numbers, and persist', async () => {
  const home = tempDir('oukset-')
  const file = path.join(home, 'settings.json')
  const settings = new SettingsFile(file)
  assert.equal(settings.get('wakeEveryMinutes'), 20)
  assert.equal(settings.get('displayName'), '大肥鱼')
  await settings.save({ wakeEveryMinutes: 9999, displayName: '阿鱼', nope: 1 })
  assert.equal(settings.get('wakeEveryMinutes'), 1440, 'clamped to the schema max')
  assert.equal(settings.get('displayName'), '阿鱼')
  assert.equal(settings.get('nope'), undefined, 'unknown keys are not invented')
  const again = new SettingsFile(file)
  assert.equal(again.get('wakeEveryMinutes'), 1440, 'survives a reload')
  assert.deepEqual(Object.keys(again.all()).sort(), CORE_SETTINGS.map((item) => item.key).sort())
})

test('changing displayName notifies adapters that can sync their own name', async () => {
  const home = tempDir('oukset-name-')
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const seen = []
  try {
    const core = new OukCore({ logger: { warn() {} } })
    await core.start()
    await core.attachAdapter({
      id: 'namer',
      displayName: 'Namer',
      capabilities: {},
      async start() {},
      async stop() {},
      async syncDisplayName(name) { seen.push(name) },
    })
    await core.saveSettings({ displayName: '深酱' })
    assert.deepEqual(seen, ['深酱'])
    assert.equal(core.displayName(), '深酱')
    await core.stop()
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
})

test('core displayName follows the settings file', async () => {
  const home = tempDir('oukset2-')
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const core = new OukCore({ logger: { warn() {} } })
    assert.equal(core.displayName(), '大肥鱼')
    await core.saveSettings({ displayName: '小鲸鱼' })
    assert.equal(core.displayName(), '小鲸鱼')
    assert.equal(core.setting('transcriptLimit'), 16)
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
})

test('group settings have defaults, categories and clamp', async () => {
  const home = tempDir('oukgroup-set-')
  const settings = new SettingsFile(path.join(home, 'settings.json'))
  assert.equal(settings.get('groupWaitSeconds'), 5)
  assert.equal(settings.get('groupNameWaitSeconds'), 5)
  assert.equal(settings.get('groupSteerWaitSeconds'), 5)
  assert.equal(settings.get('groupThinkEvery'), 6)
  await settings.save({ groupWaitSeconds: 999, groupNameWaitSeconds: -2, groupSteerWaitSeconds: 7.4, groupThinkEvery: 0 })
  assert.equal(settings.get('groupWaitSeconds'), 120)
  assert.equal(settings.get('groupNameWaitSeconds'), 0)
  assert.equal(settings.get('groupSteerWaitSeconds'), 7)
  assert.equal(settings.get('groupThinkEvery'), 1)
  const categories = new Map(CORE_SETTING_CATEGORIES.map((item) => [item.id, item.label]))
  const groupFields = CORE_SETTINGS.filter((item) => item.category === 'group')
  assert.deepEqual(groupFields.map((item) => item.key), ['groupWaitSeconds', 'groupNameWaitSeconds', 'groupSteerWaitSeconds', 'groupThinkEvery'])
  assert.equal(categories.get('group'), '群聊')
  assert.ok(CORE_SETTINGS.filter((item) => !item.hidden).every((item) => categories.has(item.category)), 'every visible setting belongs to a category')
})
