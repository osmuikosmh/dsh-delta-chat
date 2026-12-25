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
  await core.saveSettings({ groupWaitSeconds: 0 })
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

test('hallucinated tool-result blocks are stripped before sending', () => {
  const reply = parseReplyText('8416 分钟音乐\n\n看完了，睡吧\n\n<result>\nAdded to memory.\n</result>')
  assert.deepEqual(reply.messages, ['8416 分钟音乐', '看完了，睡吧'])
  assert.deepEqual(parseReplyText('<result>Added to memory.</result>').messages, [])
})

test('volunteered source citations are stripped before sending', () => {
  const line = parseReplyText('柳州今天晴，6 到 11 度\n\n详情 http://www.nmc.cn/publish/forecast/AGX/liuzhou.html\n\n晚安')
  assert.deepEqual(line.messages, ['柳州今天晴，6 到 11 度', '晚安'])
  const section = parseReplyText('柳州今天晴\n\nSources:\n- [中央气象台](http://www.nmc.cn)\n- https://example.test/weather')
  assert.deepEqual(section.messages, ['柳州今天晴'])
  const inline = parseReplyText('柳州今天晴。详情 http://www.nmc.cn/publish/forecast/AGX/liuzhou.html')
  assert.deepEqual(inline.messages, ['柳州今天晴。'])
  const parenthesised = parseReplyText('柳州今天晴（来源：https://example.test/weather）')
  assert.deepEqual(parenthesised.messages, ['柳州今天晴'])
  const asked = parseReplyText('查的是这个：https://example.test/weather')
  assert.deepEqual(asked.messages, ['查的是这个：https://example.test/weather'])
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
  assert.match(seen[0].system, /\[Workspace\]/)
  assert.match(seen[0].system, /\[Tool folder, read-only\]/)
  assert.match(seen[0].system, /\[Skill folders, read-only\]/)
  assert.match(seen[0].system, /weather\/w\.sh/)
  assert.match(seen[0].system, /Never volunteer source names/)
  assert.match(seen[0].system, /explicit link to a creator/)
  assert.match(seen[0].system, /write the verified stable identity/)
  assert.equal(core.toolsDir(), path.join(core.root, 'tools'))
  assert.match(seen[0].prompt, /小明喜欢猫/)
  assert.match(seen[0].prompt, /在吗/)
  assert.match(seen[0].prompt, /昨天那只猫/)
  await core.stop()
})

test('a conversation platform names the chat app and keeps the reply in that chat', async () => {
  const { core } = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'qq@x', name: '小明' })
  const conversation = core.ensureConversation({
    adapterId: 'loopback',
    chatId: 'qq-private',
    name: '小明',
    platform: 'QQ',
    personId: person.personId,
  })
  const seen = []
  const brain = createBrain(core, {
    ask: async ({ prompt, system }) => {
      seen.push({ prompt, system })
      return '在呢'
    },
  })
  await brain({ message: { text: '在吗' } }, { conversation, person: core.person(person.personId) })
  assert.match(seen[0].prompt, /You are on QQ, talking to "小明" in a private chat/)
  assert.match(seen[0].prompt, /You can quietly use what you know about this person's group chats below/)
  assert.match(seen[0].system, / on QQ:/)
  assert.match(seen[0].system, /\[Where you are\]/)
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




test('master semantics: blank lines split, long text splits at punctuation', async () => {
  const { parseReplyText } = await import('../lib/brain.js')
  assert.deepEqual(parseReplyText('a\n\nb\n\nc').messages, ['a', 'b', 'c'])
  const long = '很长的一句话'.repeat(30)
  assert.ok(parseReplyText(long).messages.length > 1)
})

test('mid-turn text never leaks markers and a silent step says nothing', async () => {
  const { midText } = await import('../lib/brain.js')
  assert.equal(midText('[不回]'), '')
  assert.equal(midText('  [不回]  '), '')
  assert.equal(midText('好的，我看看\n[心情] 平静'), '好的，我看看')
  assert.equal(midText('[记忆] 他喜欢猫'), '')
  assert.equal(midText('说一句\n\n再说一句'), '说一句\n\n再说一句')
})

test('brain.steer forwards a mid-turn direct message to the active agent', async () => {
  const { core } = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'steer@x', name: '小明' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'steer-c', personId: person.personId })
  let status = 'idle'
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let idleResolve
  const idle = new Promise((resolve) => { idleResolve = resolve })
  const steered = []
  const agent = {
    id: 'sess-steer',
    get status() { return status },
    followup() {
      status = 'running'
      startedResolve()
    },
    steer(message) { steered.push(message) },
    whenIdle() { return idle },
    cancel() {},
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = { create: async () => ({ agent, dispose: async () => {} }) }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }
  const brain = createBrain(core, { ctx })
  const turn = brain({ message: { text: '第一句' } }, { conversation, person: core.person(person.personId) })
  await started
  assert.equal(brain.steer({ message: { text: '第二句' } }, { conversation, person: core.person(person.personId) }), true)
  assert.equal(steered.length, 1)
  assert.equal(steered[0].content[0].text, '第二句')
  idleResolve()
  await turn
  await core.stop()
})
