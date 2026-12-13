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
