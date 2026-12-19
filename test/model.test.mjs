import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')

function fresh() {
  process.env.DSH_HOME = tempDir('ouk-model-')
  return new OukCore({ logger: { warn() {} }, llm: undefined })
}

test('default model comes from settings; a person can override it', async () => {
  const core = fresh()
  await core.start()
  assert.equal(core.defaultSelection(), null)
  await core.saveSettings({ chatProvider: 'p', chatModel: 'm', chatEffort: 'high' })
  assert.deepEqual(core.defaultSelection(), { provider: 'p', model: 'm', reasoningEffort: 'high' })

  const person = core.resolvePerson({ adapterId: 'x', address: 'a@b', name: 'A' })
  assert.deepEqual(core.selectionFor(core.person(person.personId)), { provider: 'p', model: 'm', reasoningEffort: 'high' })

  await core.setPersonModel(person.personId, { provider: 'q', model: 'n', reasoningEffort: 'low' })
  assert.deepEqual(core.selectionFor(core.person(person.personId)), { provider: 'q', model: 'n', reasoningEffort: 'low' })

  await core.setPersonModel(person.personId, null)
  assert.equal(core.selectionFor(core.person(person.personId)).provider, 'p')
  await core.stop()
})

test('the catalog degrades to a failure note instead of throwing', async () => {
  const core = fresh()
  await core.start()
  const catalog = await core.modelCatalog()
  assert.ok(Array.isArray(catalog.groups))
  assert.ok(catalog.failures.length >= 1)
  await core.stop()
})

test('agent preset choices follow the DSH registry and the setting persists', async () => {
  process.env.DSH_HOME = tempDir('ouk-agent-preset-')
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name !== 'agentPresets') return undefined
      return {
        list: async () => [
          { id: 'standard', name: 'Standard', order: 1 },
          { id: 'chat', name: 'Chat', broken: 'missing plugin' },
          { id: 'minimal' },
        ],
      }
    },
  }
  const core = new OukCore(ctx)
  await core.start()
  assert.deepEqual(await core.agentPresetChoices(), {
    available: true,
    options: [{ id: 'standard', name: 'Standard' }, { id: 'minimal', name: 'minimal' }],
  })
  await core.saveSettings({ agentPreset: 'standard' })
  assert.equal(core.setting('agentPreset'), 'standard')
  await core.stop()

  const missing = new OukCore({ logger: { warn() {} } })
  await missing.start()
  assert.deepEqual(await missing.agentPresetChoices(), {
    available: false,
    options: [],
    error: 'DSH Agent 预设服务不可用',
  })
  await missing.stop()
})
