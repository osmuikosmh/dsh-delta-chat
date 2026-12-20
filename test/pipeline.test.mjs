import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { Engine, normalizeReply } = await import('../lib/engine.js')
const { loopbackAdapter, drain } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

function freshHome() {
  const dir = tempDir('ouk-pipe-')
  process.env.DSH_HOME = dir
  return dir
}

async function setup({ brain = async () => null } = {}) {
  freshHome()
  const core = new OukCore(quiet)
  await core.start()
  await core.saveSettings({ groupWaitSeconds: 0 })
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const engine = new Engine(core, { brain, gapMs: 0, logger: quiet.logger })
  engine.start()
  return { core, adapter, engine }
}

function inbound(core, { id = 'in1', text = 'hello', chatId = 'c1', address = 'a@b' } = {}) {
  return core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: chatId, name: 'Chat' },
    sender: { id: 'u1', address, name: 'A' },
    message: { id, text, at: Date.now() },
  })
}

test('a message becomes a reply through the adapter', async () => {
  const { core, adapter, engine } = await setup({ brain: async (msg) => `echo: ${msg.message.text}` })
  const msg = inbound(core)
  await drain(engine, msg.conversationKey)
  assert.equal(adapter.sent.length, 1)
  assert.equal(adapter.sent[0].text, 'echo: hello')
  assert.equal(adapter.sent[0].chatId, 'c1')
  assert.deepEqual(adapter.typingCalls, [['c1', true], ['c1', false]])

  const conversation = core.conversation('loopback', 'c1')
  assert.equal(conversation.history.length, 2)
  assert.equal(conversation.history[0].role, 'friend')
  assert.equal(conversation.history[1].role, 'me')
  assert.equal(conversation.lastReplyAt > 0, true)
  assert.equal(engine.turns, 1)
  await core.stop()
})

test('the adapter echoing our own message back is ignored', async () => {
  const { core, adapter, engine } = await setup({ brain: async () => 'pong' })
  const msg = inbound(core)
  await drain(engine, msg.conversationKey)
  assert.equal(adapter.sent.length, 1)

  const echo = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: 'Chat' },
    sender: { id: 'u1', address: 'a@b', name: 'A' },
    message: { id: adapter.sent[0].messageId, text: 'pong', at: Date.now() },
  })
  assert.equal(echo, null)
  assert.equal(core.conversation('loopback', 'c1').history.length, 2)
  assert.equal(engine.turns, 1)
  await core.stop()
})

test('reply files are sent through the adapter', async () => {
  const { core, adapter, engine } = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@b', name: 'A' })
  const inbox = path.join(core.personDir(person.personId), 'workspace', 'inbox')
  fs.mkdirSync(inbox, { recursive: true })
  fs.writeFileSync(path.join(inbox, 'report.pdf'), 'pdf')
  engine.setBrain(async () => {
    const messages = ['报告发你了']
    Object.defineProperty(messages, 'files', { value: [{ path: 'inbox/report.pdf', caption: '报告' }], enumerable: false })
    return messages
  })
  const msg = inbound(core)
  await drain(engine, msg.conversationKey)
  assert.equal(adapter.sent[0].text, '报告发你了')
  assert.equal(adapter.files.length, 1)
  assert.equal(adapter.files[0].path, path.join(inbox, 'report.pdf'))
  assert.equal(adapter.files[0].caption, '报告')
  await core.stop()
})

test('a quiet brain sends nothing and is not an error', async () => {
  const { core, adapter, engine } = await setup({ brain: async () => null })
  const msg = inbound(core)
  await drain(engine, msg.conversationKey)
  assert.equal(adapter.sent.length, 0)
  assert.equal(core.conversation('loopback', 'c1').history.length, 1)
  await core.stop()
})

test('private arrivals wait one fixed window and reach the brain as one batch', async () => {
  const calls = []
  const { core, engine } = await setup({
    brain: async (message, context) => {
      calls.push({ text: message.message.text, batch: (context.batch || []).map((item) => item.text) })
      return '收到'
    },
  })
  await core.saveSettings({ groupWaitSeconds: 1 })
  const started = Date.now()
  const first = inbound(core, { id: 'b1', text: '第一句' })
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(calls.length, 0, 'a private message must wait before reaching the brain')
  inbound(core, { id: 'b2', text: '第二句' })
  await drain(engine, first.conversationKey, { timeoutMs: 3000 })
  const elapsed = Date.now() - started
  assert.equal(calls.length, 1)
  assert.equal(calls[0].batch.length, 2)
  assert.deepEqual(calls[0].batch, ['第一句', '第二句'])
  assert.ok(elapsed < 1600, `a later private arrival must not reset the fixed wait (took ${elapsed}ms)`)
  await core.stop()
})

test('multiple lines go out one by one and the queue serialises turns', async () => {
  let inBrain = 0
  let maxInBrain = 0
  const { core, adapter, engine } = await setup({
    brain: async () => {
      inBrain += 1
      maxInBrain = Math.max(maxInBrain, inBrain)
      await new Promise((resolve) => setTimeout(resolve, 20))
      inBrain -= 1
      return ['one', 'two']
    },
  })
  const a = inbound(core, { id: 'x1', text: 'a' })
  const b = inbound(core, { id: 'x2', text: 'b' })
  await drain(engine, a.conversationKey)
  await drain(engine, b.conversationKey)
  assert.equal(maxInBrain, 1)
  assert.deepEqual(adapter.sent.map((item) => item.text), ['one', 'two', 'one', 'two'])
  assert.equal(engine.turns, 2)
  await core.stop()
})

test('a send failure is retried and then surfaces', async () => {
  const { core, adapter, engine } = await setup({ brain: async () => 'x' })
  let calls = 0
  adapter.send = async () => {
    calls += 1
    throw new Error('network down')
  }
  const msg = inbound(core)
  await drain(engine, msg.conversationKey)
  assert.equal(calls, 2)
  const audit = fs.readFileSync(path.join(process.env.DSH_HOME, 'ouk', 'audit.jsonl'), 'utf8')
  assert.match(audit, /out\.failed/)
  assert.match(audit, /turn\.error/)
  await core.stop()
})

test('normalizeReply accepts the shapes a brain is likely to return', () => {
  assert.deepEqual(normalizeReply('hi'), ['hi'])
  assert.deepEqual(normalizeReply([' a ', '', 'b']), ['a', 'b'])
  assert.deepEqual(normalizeReply({ texts: ['x'] }), ['x'])
  assert.deepEqual(normalizeReply({ text: 'y' }), ['y'])
  assert.deepEqual(normalizeReply(null), [])
  assert.deepEqual(normalizeReply('   '), [])
})

test('incoming messages are marked read when the transport supports it', async () => {
  const { core, adapter, engine } = await setup({ brain: async () => null })
  const msg = inbound(core, { id: 'r1' })
  await drain(engine, msg.conversationKey)
  assert.deepEqual(adapter.readCalls, [['c1', ['r1']]])
  await core.stop()
})

test('attachments are copied into the sender workspace inbox', async () => {
  const { core, engine } = await setup({ brain: async () => null })
  const source = path.join(process.env.DSH_HOME, 'incoming.bin')
  fs.writeFileSync(source, 'payload')
  const event = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c2', name: 'Chat' },
    sender: { id: 'u1', address: 'att@x', name: 'A' },
    message: { id: 'a1', text: 'see file', at: Date.now(), attachments: [{ path: source, name: 'incoming.bin', size: 7 }] },
  })
  await drain(engine, event.conversationKey)
  const conv = core.conversation('loopback', 'c2')
  const target = path.join(core.personDir(conv.personId), 'workspace', 'inbox', 'incoming.bin')
  assert.equal(fs.readFileSync(target, 'utf8'), 'payload')
  await core.stop()
})

test('sending through a detached adapter fails with a clear message', async () => {
  const { core } = await setup()
  const conv = core.ensureConversation({ adapterId: 'loopback', chatId: 'c9', personId: null })
  await core.detachAdapter('loopback')
  await assert.rejects(() => core.outbound.say(conv, 'hi'), /未安装|不可用/)
  await core.stop()
})

test('text already streamed mid-turn is not sent again by the final reply', async () => {
  const long = '有啊，你这个人的工作区就在我这边\n\n现在里面是空的\n\n不过这会儿给我开的是只读模式'
  const { core, adapter, engine } = await setup({
    brain: async (_msg, { onChunk }) => {
      await onChunk(long)
      return long.split(/\n{2,}/)
    },
  })
  const msg = inbound(core)
  await drain(engine, msg.conversationKey)
  assert.deepEqual(adapter.sent.map((item) => item.text), [long],
    'the streamed message is the whole answer; the split parts must not follow it')
})

test('a turn with a live session refreshes the title and keeps its workspace attached', async () => {
  const { core, adapter, engine } = await setup({ brain: async () => ['在的'] })
  await core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c9', name: 'Chat' },
    sender: { id: 'u9', address: 'z@b', name: 'Z' },
    message: { id: 'in9', text: '在吗', at: Date.now() },
  })
  await drain(engine, 'loopback:c9')
  const conversation = core.state.conversations['loopback:c9']
  conversation.agentSessionId = 's-live'
  const called = []
  core.ensureSessionWorkspace = (sessionId, personId) => called.push(['workspace', sessionId, personId])
  core.refreshSessionTitle = (sessionId, options) => called.push(['title', sessionId, options.kind])
  const before = adapter.sent.length
  await core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c9', name: 'Chat' },
    sender: { id: 'u9', address: 'z@b', name: 'Z' },
    message: { id: 'in10', text: '还在吗', at: Date.now() },
  })
  await drain(engine, 'loopback:c9')
  assert.deepEqual(called[0], ['workspace', 's-live', conversation.personId])
  assert.equal(called[1][0], 'title')
  assert.ok(adapter.sent.length > before)
})

test('slash commands leave no trace in the transcript', async () => {
  const { core, adapter, engine } = await setup()
  await inbound(core, { text: '/help' })
  await drain(engine, 'loopback:c1')
  const conversation = Object.values(core.state.conversations)[0]
  assert.equal((conversation.history || []).length, 0, 'neither the command nor its help text is stored')
  assert.ok((adapter.sent || []).length > 0, 'the reply still went out')
  engine.stop()
  await core.stop()
})

test('a direct message arriving mid-turn is steered into the running turn', async () => {
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let releaseTurn
  const release = new Promise((resolve) => { releaseTurn = resolve })
  const brainCalls = []
  const steered = []
  const brain = async (message) => {
    brainCalls.push(message.message.text)
    startedResolve()
    await release
    return 'combined'
  }
  brain.steer = (message) => {
    steered.push(message.message.text)
    return true
  }
  const { core, adapter, engine } = await setup({ brain })
  const first = inbound(core, { id: 's1', text: '第一句' })
  await started
  inbound(core, { id: 's2', text: '第二句' })
  for (let i = 0; i < 20 && !steered.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(steered, ['第二句'])
  const conversation = core.conversation('loopback', 'c1')
  assert.deepEqual(conversation.history.map((item) => item.text), ['第一句', '第二句'])
  releaseTurn()
  await drain(engine, first.conversationKey)
  assert.deepEqual(brainCalls, ['第一句'])
  assert.equal(adapter.sent.length, 1)
  assert.equal(adapter.sent[0].text, 'combined')
  assert.equal(engine.turns, 1)
  await core.stop()
})

test('a message stays queued when the active turn cannot take steering', async () => {
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let releaseTurn
  const release = new Promise((resolve) => { releaseTurn = resolve })
  const brainCalls = []
  const brain = async (message) => {
    brainCalls.push(message.message.text)
    if (brainCalls.length === 1) {
      startedResolve()
      await release
      return 'first'
    }
    return 'second'
  }
  brain.steer = () => false
  const { core, adapter, engine } = await setup({ brain })
  const first = inbound(core, { id: 'q1', text: 'a' })
  await started
  inbound(core, { id: 'q2', text: 'b' })
  assert.equal(adapter.sent.length, 0)
  releaseTurn()
  await drain(engine, first.conversationKey)
  assert.deepEqual(brainCalls, ['a', 'b'])
  assert.deepEqual(adapter.sent.map((item) => item.text), ['first', 'second'])
  assert.equal(engine.turns, 2)
  await core.stop()
})
