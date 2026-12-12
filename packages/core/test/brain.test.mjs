import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { Engine } = await import('../lib/engine.js')
const { createBrain, parseReplyText, normalizeMessages, conversationView } = await import('../lib/brain.js')
const { loopbackAdapter, drain } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

async function setup() {
  const home = tempDir('ouk-brain-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.writePrompt('persona', '你是一只说话很短的鲸鱼。')
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  return { core, adapter }
}

test('reply parsing follows 1.x master: blank lines bubble, single newlines do not', () => {
  assert.deepEqual(parseReplyText('一\n\n二\n\n三\n\n四').messages, ['一', '二', '三', '四'])
  assert.deepEqual(parseReplyText('a\nb\nc').messages, ['a\nb\nc'])
  assert.deepEqual(parseReplyText('好呀\n\n[不回]').messages, [])
  assert.deepEqual(parseReplyText('   ').messages, [])
  assert.deepEqual(parseReplyText('[心情] 困').messages, [])
})

test('long lines are cut at punctuation like master, not mid-sentence', () => {
  const long = '这是第一句话。'.repeat(20)
  const messages = normalizeMessages(long)
  assert.ok(messages.length > 1)
  assert.ok(messages.every((part) => part.length <= 91))
  assert.ok(messages.every((part) => part.endsWith('。')))
})

test('brain builds a prompt with persona, memory and the new message', async () => {
  const { core } = await setup()
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '小明' })
  conversation.memory = '小明喜欢猫'
  conversation.history.push({ role: 'friend', text: '昨天那只猫', ts: Date.now() / 1000 })
  const person = core.person(conversation.personId) || core.resolvePerson({ adapterId: 'loopback', address: 'a@b', name: '小明' })
  conversation.personId ||= person.personId

  const seen = []
  const brain = createBrain(core, {
    ask: async ({ prompt, system }) => {
      seen.push({ prompt, system })
      return '在呢\n\n刚睡醒'
    },
  })
  const texts = await brain({ message: { text: '在吗' }, personId: person.personId }, {
    conversation,
    person: core.person(person.personId),
  })
  assert.deepEqual(texts, ['在呢', '刚睡醒'])
  assert.equal(seen.length, 1)
  assert.match(seen[0].system, /说话很短的鲸鱼/)
  assert.match(seen[0].prompt, /小明喜欢猫/)
  assert.match(seen[0].prompt, /在吗/)
  assert.match(seen[0].prompt, /昨天那只猫/)
  await core.stop()
})

test('owner gets the owner note in the system prompt', async () => {
  const { core } = await setup()
  const owner = core.bindOwner({ adapterId: 'loopback', address: 'boss@x', name: '主人' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c2', name: '主人', personId: owner.id })
  const seen = []
  const brain = createBrain(core, { ask: async ({ system }) => { seen.push(system); return '好' } })
  await brain({ message: { text: '早' } }, { conversation, person: owner })
  assert.match(seen[0], /主人/)
  await core.stop()
})

test('conversationView carries memory, mood and group flag', () => {
  const view = conversationView(
    { chatId: '9', name: 'G', isGroup: true, history: [], memory: 'm', mood: 'calm', moodAt: 1, address: 'g@x' },
    { name: 'G', isOwner: false },
  )
  assert.equal(view.isGroup, true)
  assert.equal(view.memory, 'm')
  assert.equal(view.mood, 'calm')
})

test('engine + brain + loopback adapter: a full turn writes history and sends', async () => {
  const { core, adapter } = await setup()
  const engine = new Engine(core, {
    brain: createBrain(core, { ask: async () => '好呀' }),
    gapMs: 0,
    logger: quiet.logger,
  })
  engine.start()
  const msg = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c3', name: '小明' },
    sender: { id: 'u', address: 'a@b', name: '小明' },
    message: { id: 'm1', text: '吃了吗', at: Date.now() },
  })
  await drain(engine, msg.conversationKey)
  assert.equal(adapter.sent.length, 1)
  assert.equal(adapter.sent[0].text, '好呀')
  assert.equal(core.conversation('loopback', 'c3').history.length, 2)
  await core.stop()
})

test('a brain answer shaped as an object still sends its text', async () => {
  const { core } = await setup()
  // Mirror what AgentBridge.ask returns; the old code stringified the whole
  // object and Delta Chat showed "[object Object]".
  const brain = createBrain(core, { ask: async () => ({ text: '在的', tools: [], interrupted: false }) })
  const replies = await brain({ message: { text: '在吗' }, chat: { id: 't' } }, {
    conversation: { key: 'loopback:t', history: [], memory: '' },
    person: null,
  })
  assert.deepEqual(replies, ['在的'])
  await core.stop()
})

test('normalizeReply unwraps objects inside arrays and keeps strings', async () => {
  const { normalizeReply } = await import('../lib/engine.js')
  assert.deepEqual(normalizeReply([{ text: '一' }, '二', { nope: true }]), ['一', '二'])
})

test('a four-bubble answer stays four bubbles; the fifth joins the fourth', async () => {
  const { core } = await setup()
  const brain = createBrain(core, { ask: async () => '一\n\n二\n\n三\n\n四\n\n五' })
  const replies = await brain({ message: { text: '说五句' }, chat: { id: 't' } }, {
    conversation: { key: 'loopback:t', history: [], memory: '' },
    person: null,
  })
  assert.deepEqual(replies, ['一', '二', '三', '四 五'])
  await core.stop()
})

test('without blank-line splitting one assistant message stays one bubble', async () => {
  const { parseReplyText } = await import('../lib/brain.js')
  assert.deepEqual(parseReplyText('在呢\n\n刚睡醒', { splitParagraphs: false }).messages, ['在呢\n\n刚睡醒'])
  assert.deepEqual(parseReplyText('在呢\n\n刚睡醒').messages, ['在呢', '刚睡醒'])
})

test('agent replies keep blank lines in one bubble, length does not split them', async () => {
  const { parseReplyText } = await import('../lib/brain.js')
  const long = `${'第一段'.repeat(20)}\n\n${'第二段'.repeat(20)}`
  assert.deepEqual(parseReplyText(long, { splitParagraphs: false, splitLong: false }).messages, [long])
})

test('U+2028 paragraph separators become real newlines and stay one bubble', async () => {
  const { sanitizeOutgoing, parseReplyText } = await import('../lib/brain.js')
  assert.equal(sanitizeOutgoing('第一段\u2028第二段').includes('\n'), true)
  const text = 'a\u2028b\u2028c\u2028d'
  const messages = parseReplyText(sanitizeOutgoing(text), { splitParagraphs: false, splitLong: false }).messages
  assert.deepEqual(messages, ['a\nb\nc\nd'])
})
