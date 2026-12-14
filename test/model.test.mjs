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
