import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { Engine } = await import('../lib/engine.js')
const { MemoryKeeper } = await import('../lib/memory.js')
const { fadeMood, EMOTIONS } = await import('../lib/mood.js')
const { loopbackAdapter, drain } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

async function setup() {
  const home = tempDir('ouk-mm-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.saveSettings({ groupWaitSeconds: 0 })
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  return { core, adapter }
}

test('a stale mood fades away', () => {
  const now = Date.now()
  const old = fadeMood('mood-happy', Math.floor((now - 40 * 3600e3) / 1000), now)
  assert.equal(old.faded, true)
  assert.equal(old.mood, '')
  const fresh = fadeMood('mood-happy', Math.floor((now - 60e3) / 1000), now)
  assert.equal(fresh.faded, false)
  assert.equal(fresh.mood, 'mood-happy')
  assert.deepEqual(fadeMood('', 0, now), { mood: '', moodAt: 0, faded: false })
})

test('anger may swear and default persona allows natural profanity', () => {
  assert.match(EMOTIONS.anger.cue, /swearing is fine/)
  assert.match(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts', 'persona.md'), 'utf8'), /允许自然带脏话/)
})

test('engine keeps the last window verbatim and folds the rest into longMemory', async () => {
  const { core, adapter } = await setup()
  const asked = []
  await core.saveSettings({ memoryAuto: true })
  const memory = new MemoryKeeper({ ask: async (prompt) => { asked.push(prompt); return '他是写代码的，喜欢猫。' } })
  const engine = new Engine(core, { brain: async () => null, memory, gapMs: 0, logger: quiet.logger })
  engine.start()
  for (let i = 0; i < 26; i++) {
    const msg = core.receiveMessage({
      adapterId: 'loopback',
      chat: { id: 'm1', name: '小明' },
      sender: { id: 'u', address: 'a@b', name: '小明' },
      message: { id: `m${i}`, text: `第${i}句`, at: Date.now() + i },
    })
    await drain(engine, msg.conversationKey)
  }
  const conversation = core.conversation('loopback', 'm1')
  assert.ok(asked.length >= 1)
  assert.equal(conversation.longMemory, '', 'the summary now lives on the person, not the transcript')
  assert.equal(core.person(conversation.personId).longMemory, '他是写代码的，喜欢猫。')
  assert.ok(conversation.history.length >= 16)
  // memoryPrompt shape: old memory + transcript lines
  assert.match(asked[0], /第0句|第1句/)
  await core.stop()
})
