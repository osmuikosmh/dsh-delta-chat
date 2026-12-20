import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { utilityCallConfig } = await import('../lib/model-call.js')

function fresh() {
  process.env.DSH_HOME = tempDir('ouk-model-')
  return new OukCore({ logger: { warn() {} }, llm: undefined })
}

test('default model comes from settings and ignores legacy per-person overrides', async () => {
  const core = fresh()
  await core.start()
  assert.equal(core.defaultSelection(), null)
  await core.saveSettings({ chatProvider: 'p', chatModel: 'm', chatEffort: 'high' })
  assert.deepEqual(core.defaultSelection(), { provider: 'p', model: 'm', reasoningEffort: 'high' })

  const person = core.resolvePerson({ adapterId: 'x', address: 'a@b', name: 'A' })
  assert.deepEqual(core.selectionFor(core.person(person.personId)), { provider: 'p', model: 'm', reasoningEffort: 'high' })

  core.person(person.personId).model = { provider: 'q', model: 'n', reasoningEffort: 'low' }
  assert.deepEqual(core.selectionFor(core.person(person.personId)), { provider: 'p', model: 'm', reasoningEffort: 'high' })

  await core.saveSettings({ chatModel: 'm2', chatEffort: 'low' })
  assert.deepEqual(core.selectionFor(core.person(person.personId)), { provider: 'p', model: 'm2', reasoningEffort: 'low' })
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

test('first-stage filter model follows the chat model and defaults to low reasoning', async () => {
  process.env.DSH_HOME = tempDir('ouk-prefilter-')
  const llm = {
    listProviders: () => [{ id: 'p', name: 'Provider P' }],
    listModels: async (id) => id === 'p' ? [{ id: 'm', name: 'M' }, { id: 'n', name: 'N' }] : [],
    resolveModelInfo: async (provider) => provider === 'p'
      ? { reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } }
      : null,
  }
  const ctx = {
    logger: { warn() {} },
    llm,
    get(name) { return name === 'llm' ? llm : undefined },
  }
  const core = new OukCore(ctx)
  await core.start()
  await core.saveSettings({ chatProvider: 'p', chatModel: 'm', chatEffort: 'high' })
  assert.equal(core.prefilterSelection(), null)
  assert.deepEqual(await core.resolvePrefilterSelection(), { provider: 'p', model: 'm', reasoningEffort: 'low' })

  await core.setPrefilter({ provider: 'p', model: 'n', reasoningEffort: 'high' })
  assert.deepEqual(core.prefilterSelection(), { provider: 'p', model: 'n', reasoningEffort: 'high' })
  assert.deepEqual(await core.resolvePrefilterSelection(), { provider: 'p', model: 'n', reasoningEffort: 'high' })

  await core.setPrefilter({ provider: 'p', model: 'n' })
  assert.deepEqual(await core.resolvePrefilterSelection(), { provider: 'p', model: 'n', reasoningEffort: 'low' })
  assert.deepEqual(
    await utilityCallConfig(llm, { provider: 'p', model: 'm', reasoningEffort: 'low' }),
    { provider: 'p', model: 'm', reasoningEffort: 'low' },
    'explicit reasoning effort is not overwritten by off',
  )
  await core.stop()
})
