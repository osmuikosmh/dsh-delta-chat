import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OukCore } from '../lib/core.js'
import { loopbackAdapter } from './adapters/loopback.mjs'

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

async function waitFor(check, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('condition not met in time')
}

test('a transport registers a factory and the core owns the lifecycle', async () => {
  process.env.DSH_HOME = tempDir('ouk-registry-')
  const core = new OukCore({ logger: { warn() {} } })
  const created = []
  const factory = async () => {
    const adapter = loopbackAdapter({ id: 'loopback' })
    created.push(adapter)
    return adapter
  }
  core.registerAdapter('loopback', factory)
  await core.start()
  assert.equal(created.length, 1, 'the core creates the transport after loading state')
  assert.equal(core.adapters.get('loopback')?.state, 'up')

  await core.setAdapterEnabled('loopback', false)
  assert.equal(core.adapters.get('loopback')?.state, 'disabled', 'switching it off stops the transport')
  await core.setAdapterEnabled('loopback', true)
  assert.equal(core.adapters.get('loopback')?.state, 'up', 'switching it on starts it again')
  assert.equal(created.length, 1, 'the same transport instance is reused')
  await core.stop()
})

test('registering after the core is up starts the transport immediately', async () => {
  process.env.DSH_HOME = tempDir('ouk-registry-')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const off = core.registerAdapter('late', async () => loopbackAdapter({ id: 'late' }))
  await waitFor(() => core.adapters.get('late')?.state === 'up')
  off()
  await waitFor(() => !core.adapters.has('late'))
  await core.stop()
})

test('one failing adapter factory does not keep the core or later adapters down', async () => {
  process.env.DSH_HOME = tempDir('ouk-registry-fail-')
  const core = new OukCore({ logger: { warn() {} } })
  core.registerAdapter('broken', async () => { throw new Error('factory failed') })
  core.registerAdapter('loopback', async () => loopbackAdapter({ id: 'loopback' }))
  await core.start()
  assert.equal(core.running, true)
  assert.equal(core.adapters.get('loopback')?.state, 'up')
  const audit = fs.readFileSync(core.auditFile, 'utf8')
  assert.match(audit, /"event":"adapter.instantiate_failed".*"adapterId":"broken"/)
  await core.stop()
})
