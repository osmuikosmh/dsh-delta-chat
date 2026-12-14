import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')

function fresh(home = tempDir('ouk-toggle-')) {
  process.env.DSH_HOME = home
  return new OukCore({ logger: { warn() {} } })
}

function countingAdapter(log) {
  return {
    id: 'plain',
    displayName: 'Plain',
    capabilities: { typing: false },
    start: async () => { log.push('start') },
    stop: async () => { log.push('stop') },
  }
}

test('switched-off adapter is registered but never started', async () => {
  const core = fresh()
  await core.start()
  await core.setAdapterEnabled('plain', false)
  const log = []
  const status = await core.attachAdapter(countingAdapter(log))
  assert.equal(status.state, 'disabled')
  assert.equal(status.enabled, false)
  assert.deepEqual(log, [])

  // The preference is persisted, so a restarted core stays quiet too.
  await core.save()
  const again = fresh(process.env.DSH_HOME)
  await again.start()
  const second = []
  const restarted = await again.attachAdapter(countingAdapter(second))
  assert.equal(restarted.state, 'disabled')
  assert.deepEqual(second, [])
  await again.stop()
  await core.stop()
})

test('switching an attached adapter off stops it and on starts it again', async () => {
  const core = fresh()
  await core.start()
  const log = []
  const status = await core.attachAdapter(countingAdapter(log))
  assert.equal(status.state, 'up')
  assert.deepEqual(log, ['start'])

  const off = await core.setAdapterEnabled('plain', false)
  assert.equal(off.state, 'disabled')
  assert.deepEqual(log, ['start', 'stop'])

  const on = await core.setAdapterEnabled('plain', true)
  assert.equal(on.state, 'up')
  assert.deepEqual(log, ['start', 'stop', 'start'])
  await core.stop()
})

test('kernel master switch off pauses every adapter and keeps the preference', async () => {
  const core = fresh()
  await core.start()
  const log = []
  const status = await core.attachAdapter(countingAdapter(log))
  assert.equal(status.state, 'up')

  await core.setEnabled(false)
  const record = core.adapters.get('plain')
  assert.equal(record.state, 'disabled')
  assert.equal(record.status.enabled, false)
  assert.equal(core.isAdapterEnabled('plain'), true, 'the adapter keeps its own preference')

  // Toggling the adapter while the kernel is off must not start the transport.
  const off = await core.setAdapterEnabled('plain', false)
  assert.equal(off.state, 'disabled')
  const on = await core.setAdapterEnabled('plain', true)
  assert.equal(on.state, 'disabled')
  assert.equal(core.adapters.get('plain').state, 'disabled')
  assert.deepEqual(log, ['start', 'stop'], 'no start while the kernel is off')

  await core.setEnabled(true)
  assert.equal(core.adapters.get('plain').state, 'up')
  assert.equal(core.adapters.get('plain').status.enabled, true)
  await core.stop()
})

test('an adapter switched off before the kernel comes back stays off', async () => {
  const core = fresh()
  await core.start()
  const log = []
  await core.attachAdapter(countingAdapter(log))
  await core.setEnabled(false)
  await core.setAdapterEnabled('plain', false)
  await core.setEnabled(true)
  assert.equal(core.adapters.get('plain').state, 'disabled')
  assert.deepEqual(log, ['start', 'stop'])
  await core.stop()
})
