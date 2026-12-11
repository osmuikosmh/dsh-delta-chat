import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { OukCore } = await import('../lib/core.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

function fakeCtx() {
  const tools = new Map()
  return {
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    toolsMap: tools,
  }
}

async function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ouk-tools-'))
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 't1', name: '小明' })
  core.setConversationSession(conversation.key, 'sess-1')
  const ctx = fakeCtx()
  const dispose = registerCoreTools(ctx, core)
  const exec = { agent: { session: { id: 'sess-1' } } }
  return { core, adapter, conversation, ctx, exec, dispose }
}

test('ouk_note writes mood and memory to the bound conversation', async () => {
  const { core, conversation, ctx, exec } = await setup()
  const note = ctx.toolsMap.get('ouk_note')
  assert.equal((await note.execute({ kind: 'mood', text: 'mood-happy 3/5: he said hi' }, exec)).ok, true)
  assert.equal(conversation.mood, 'mood-happy 3/5: he said hi')
  assert.ok(conversation.moodAt > 0)
  await note.execute({ kind: 'memory', text: 'He writes tests', triggers: ['tests'] }, exec)
  assert.match(conversation.memory, /He writes tests/)
  assert.equal(conversation.memories.tests, 'He writes tests')
  await core.stop()
})

test('ouk_recall finds lines in the transcript', async () => {
  const { core, conversation, ctx, exec } = await setup()
  conversation.history.push({ role: 'friend', text: '昨天那只黑猫', seq: 1 }, { role: 'me', text: '喜欢它吗', seq: 2 })
  const recall = ctx.toolsMap.get('ouk_recall')
  const hit = await recall.execute({ query: '黑猫' }, exec)
  assert.equal(hit.ok, true)
  assert.match(hit.text, /黑猫/)
  const miss = await recall.execute({ query: '跑车' }, exec)
  assert.match(miss.text, /Nothing/)
  await core.stop()
})

test('ouk_say goes out through the adapter and lands in history', async () => {
  const { core, adapter, conversation, ctx, exec } = await setup()
  const say = ctx.toolsMap.get('ouk_say')
  assert.equal((await say.execute({ text: '在呢' }, exec)).ok, true)
  assert.equal(adapter.sent.length, 1)
  assert.equal(adapter.sent[0].text, '在呢')
  assert.equal(conversation.history.at(-1).text, '在呢')
  await core.stop()
})

test('tools refuse when the session belongs to no conversation', async () => {
  const { core, ctx } = await setup()
  const exec = { agent: { session: { id: 'elsewhere' } } }
  const note = ctx.toolsMap.get('ouk_note')
  const result = await note.execute({ kind: 'mood', text: 'x' }, exec)
  assert.equal(result.ok, false)
  await core.stop()
})
