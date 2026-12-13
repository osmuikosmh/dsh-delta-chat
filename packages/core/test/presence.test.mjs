import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')

const quiet = { logger: { warn() {} } }

async function setup() {
  const home = tempDir('ouk-presence-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const calls = []
  await core.attachAdapter({
    id: 'fake',
    displayName: 'Fake',
    capabilities: { presence: true },
    setOnline: async (online, extra) => { calls.push({ online, extra }) },
  })
  return { core, calls }
}

test('presence flips are handed to the adapter, not interpreted by the core', async () => {
  const { core, calls } = await setup()
  await core.setPresence(true, { reason: 'talking' })
  assert.deepEqual(calls.map((item) => item.online), [true])
  assert.equal(core.status().presence.online, true)
  assert.match(core.statusText(), /在线：在线/)
  await core.setPresence(false, { reason: 'idle' })
  assert.deepEqual(calls.map((item) => item.online), [true, false])
  await core.stop()
})

test('presence can be switched off in the settings file', async () => {
  const { core, calls } = await setup()
  await core.settings.save({ presence: false })
  await core.setPresence(true, { reason: 'talking' })
  assert.equal(calls.length, 0)
  assert.equal(core.status().presence.online, true)
  await core.stop()
})
