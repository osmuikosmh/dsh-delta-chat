import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { SettingsFile, CORE_SETTINGS } = await import('../lib/settings.js')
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
