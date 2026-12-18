import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')

test('the same fingerprint is one person, even from a new address', async () => {
  const home = tempDir('ouk-id-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const first = core.resolvePerson({ adapterId: 'delta-chat', address: 'a@x', name: '小明', fingerprint: 'AA BB CC' })
  assert.equal(first.known, false)
  assert.deepEqual(core.person(first.personId).fingerprints, ['AABBCC'])
  const second = core.resolvePerson({ adapterId: 'delta-chat', address: 'b@y', name: '小明的另一个号', fingerprint: 'aa:bb:cc' })
  assert.equal(second.personId, first.personId)
  assert.equal(second.known, true)
  assert.equal(Object.keys(core.state.people).length, 1)
})

test('a known person follows the adapter latest display name', async () => {
  const home = tempDir('ouk-id-name-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const first = core.resolvePerson({ adapterId: 'delta-chat', address: 'name@x', name: '小明' })
  const second = core.resolvePerson({ adapterId: 'delta-chat', address: 'name@x', name: '明明' })
  assert.equal(second.personId, first.personId)
  assert.equal(core.person(first.personId).name, '明明')
  await core.stop()
})
