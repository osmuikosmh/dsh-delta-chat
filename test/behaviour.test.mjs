import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { createBrain } = await import('../lib/brain.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

function fresh(prefix) {
  const home = tempDir(prefix)
  process.env.DSH_HOME = home
  return new OukCore({ logger: { warn() {} } })
}

test('a cut-off reply is continued, settings say how many times', async () => {
  const core = fresh('ouk-cont-')
  await core.start()
  await core.attachAdapter(loopbackAdapter())
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '朋友' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', personId: person.personId })
  const prompts = []
  const brain = createBrain(core, {
    ask: async ({ prompt }) => {
      prompts.push(prompt)
      return prompts.length === 1 ? '我最近在写一个工具，' : '叫 ouk，用来把聊天接到内核。'
    },
  })
  const reply = await brain({ message: { text: '在忙什么？' } }, { conversation, person: core.person(person.personId) })
  assert.equal(reply.length, 1)
  assert.match(reply[0], /工具，叫 ouk/)
  assert.equal(prompts.length, 2, 'one continuation turn')

  await core.saveSettings({ continueRetries: 0 })
  const quietCore = createBrain(core, { ask: async () => '半句话，' })
  const single = await quietCore({ message: { text: '嗯？' } }, { conversation, person: core.person(person.personId) })
  assert.equal(single[0], '半句话，', 'no continuation when retries are 0')
  await core.stop()
})

test('quiet hours understand windows that cross midnight', async () => {
  const core = fresh('ouk-quiet-')
  await core.start()
  await core.saveSettings({ quietStart: '23:00', quietEnd: '07:00' })
  const at = (hours, minutes) => new Date(2026, 11, 12, hours, minutes)
  assert.equal(core.inQuietHours(at(2, 30)), true)
  assert.equal(core.inQuietHours(at(12, 0)), false)
  assert.equal(core.inQuietHours(at(23, 30)), true)
  await core.saveSettings({ quietStart: '', quietEnd: '' })
  assert.equal(core.inQuietHours(at(2, 30)), false, 'empty window means off')
  await core.stop()
})

test('a failing adapter is retried up to retryMax', async () => {
  const core = fresh('ouk-retry-')
  await core.start()
  let attempts = 0
  const flaky = {
    id: 'flaky',
    displayName: 'Flaky',
    capabilities: {},
    async start() {
      attempts += 1
      if (attempts <= 2) throw new Error('not yet')
    },
    async stop() {},
    async send() { return { messageId: 'x' } },
  }
  await core.attachAdapter(flaky)
  assert.equal(attempts, 1)
  assert.equal(core.adapters.get('flaky').state, 'down')
  await core.retryAdapter('flaky')
  assert.equal(attempts, 2)
  await core.retryAdapter('flaky')
  assert.equal(attempts, 3)
  assert.equal(core.adapters.get('flaky').state, 'up')
  await core.stop()
})
