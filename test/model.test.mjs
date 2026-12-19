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

test('model presets save, update, apply and delete', async () => {
  const core = fresh()
  await core.start()
  assert.deepEqual(core.listModelPresets(), [])
  await assert.rejects(() => core.saveModelPreset({ name: ' ', selection: { provider: 'p', model: 'm' } }), /预设名字不能为空/)
  await assert.rejects(() => core.saveModelPreset({ name: '快速', selection: null }), /先选择一个对话模型/)

  const fast = await core.saveModelPreset({ name: '快速', selection: { provider: 'p', model: 'm', reasoningEffort: 'low' } })
  assert.deepEqual(fast, { id: 'mp-1', name: '快速', provider: 'p', model: 'm', reasoningEffort: 'low' })
  await core.saveModelPreset({ name: '快速', selection: { provider: 'q', model: 'n' } })
  assert.equal(core.listModelPresets().length, 1)
  assert.deepEqual(core.listModelPresets()[0], { id: 'mp-1', name: '快速', provider: 'q', model: 'n' })
  const deep = await core.saveModelPreset({ name: '深度', selection: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
  assert.equal(deep.id, 'mp-2')

  await core.applyModelPreset(fast.id)
  assert.deepEqual(core.defaultSelection(), { provider: 'q', model: 'n' })
  await core.stop()

  const again = new OukCore({ logger: { warn() {} }, llm: undefined })
  await again.start()
  assert.equal(again.listModelPresets().length, 2)
  await again.applyModelPreset(deep.id)
  assert.deepEqual(again.defaultSelection(), { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal((await again.deleteModelPreset(fast.id)).name, '快速')
  assert.equal(again.listModelPresets().length, 1)
  await assert.rejects(() => again.deleteModelPreset('missing'), /找不到这个预设/)
  await assert.rejects(() => again.applyModelPreset('missing'), /找不到这个预设/)
  await again.stop()
})
