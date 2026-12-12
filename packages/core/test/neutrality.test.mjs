import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { friendPrompt } = await import('../lib/persona.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const DELTA_WORDS = /delta|chatmail|dcaccount|vcard/i

test('friend prompt names the transport it is actually on', () => {
  const chat = { name: '小红', memory: '', isGroup: false, history: [], mood: '' }
  const prompt = friendPrompt({ chat, items: [{ text: '在吗', name: '小红' }], transport: 'Signal' })
  assert.match(prompt, /You are on Signal/)
  assert.doesNotMatch(prompt, DELTA_WORDS)
})

test('core exposes the adapter label and no delta words leak into its status', async () => {
  const home = tempDir('ouk-neutral-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const adapter = { ...loopbackAdapter(), displayName: 'Loopback 测试线' }
  await core.attachAdapter(adapter)
  assert.equal(core.adapterLabel('loopback'), 'Loopback 测试线')
  assert.equal(core.adapterLabel('missing'), 'a messenger')
  const brief = core.transportBrief()
  assert.match(brief.label, /Loopback/)
  assert.doesNotMatch(brief.label, DELTA_WORDS)
})
