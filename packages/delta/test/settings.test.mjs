import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from '../../core/test/tmp.mjs'

const { AdapterSettings, DELTA_SETTINGS } = await import('../lib/settings.js')

test('adapter settings clamp, persist and ignore unknown keys', async () => {
  const dir = tempDir('oukdelta-')
  const file = path.join(dir, 'settings.json')
  const settings = new AdapterSettings(file)
  assert.equal(settings.get('pollIntervalMs'), 2500)
  await settings.save({ pollIntervalMs: 1, selfStatus: '在摸鱼', unknown: 'x' })
  assert.equal(settings.get('pollIntervalMs'), 500, 'clamped to the schema minimum')
  assert.equal(settings.get('unknown'), undefined)
  const again = new AdapterSettings(file)
  assert.equal(again.get('selfStatus'), '在摸鱼')
  assert.deepEqual(Object.keys(again.all()).sort(), DELTA_SETTINGS.map((item) => item.key).sort())
})
