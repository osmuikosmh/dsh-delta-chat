import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { createBrain } = await import('../lib/brain.js')
const { Engine } = await import('../lib/engine.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')
const { buildGroupRelatedContext, buildPrivateGroupContext } = await import('../lib/related.js')
const { pendingAiHandoffs } = await import('../lib/ai-handoff.js')

const quiet = { logger: { warn() {} } }

function fakeCtx() {
  const tools = new Map()
  return {
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    toolsMap: tools,
  }
}

async function setup() {
  const home = tempDir('ouk-handoff-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.writePrompt('persona', '你是一只说话很短的鲸鱼。')
  await core.attachAdapter(loopbackAdapter())
  const alice = core.resolvePerson({ adapterId: 'loopback', address: 'alice@x', name: 'Alice' })
  const bob = core.resolvePerson({ adapterId: 'loopback', address: 'bob@x', name: 'Bob' })
  const members = [
    { id: 'u-a', address: 'alice@x', name: 'Alice' },
    { id: 'u-b', address: 'bob@x', name: 'Bob' },
  ]
  core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'g1', name: '周末群', isGroup: true, members },
    sender: { id: 'u-a', address: 'alice@x', name: 'Alice' },
    message: { id: 'g-m1', text: '群里聊火锅', at: Date.now(), addressed: true },
  })
  const groupConv = core.conversation('loopback', 'g1')
  const group = core.person(groupConv.personId)
  const privA = core.ensureConversation({ adapterId: 'loopback', chatId: 'p-a', name: 'Alice', personId: alice.personId })
  const privB = core.ensureConversation({ adapterId: 'loopback', chatId: 'p-b', name: 'Bob', personId: bob.personId })
  privA.history.push({ role: 'friend', name: 'Alice', text: '私下的秘密', ts: Date.now(), seq: 1 })
  core.setConversationSession(privA.key, 'sess-a')
  core.setConversationSession(privB.key, 'sess-b')
  core.setConversationSession(groupConv.key, 'sess-g')
  const wakes = []
  core.engine = {
    wakeHandoff(key, id) {
      wakes.push({ key, id })
      return Promise.resolve([])
    },
  }
  const ctx = fakeCtx()
  registerCoreTools(ctx, core)
  return { core, ctx, wakes, alice, bob, group, groupConv, privA, privB }
}

test('private and group contexts advertise related AI handoff targets', async () => {
  const { core, alice, bob, group } = await setup()
  const privateContext = buildPrivateGroupContext({ core, person: core.person(alice.personId) })
  assert.match(privateContext, /\[AI handoff\]/)
  assert.ok(privateContext.includes(`to="${group.id}"`))
  const groupContext = buildGroupRelatedContext({ core, group })
  assert.match(groupContext, /\[AI handoff\]/)
  assert.ok(groupContext.includes(`to="${bob.personId}"`))
  assert.ok(groupContext.includes(`to="${alice.personId}"`))
  await core.stop()
})

test('handoff sends to a related AI without writing a human chat message', async () => {
  const { core, ctx, wakes, groupConv, privA } = await setup()
  const handoff = ctx.toolsMap.get('ouk_handoff')
  const execA = { agent: { session: { id: 'sess-a' } } }
  const beforeHistory = privA.history.length
  const beforeGroupHistory = groupConv.history.length
  const result = await handoff.execute({ to: '周末群', message: '告诉群里我晚点到' }, execA)
  assert.equal(result.ok, true)
  const entries = pendingAiHandoffs(groupConv)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].fromConversationKey, privA.key)
  assert.equal(entries[0].message, '告诉群里我晚点到')
  assert.equal(entries[0].deliveredAt, null)
  assert.equal(privA.history.length, beforeHistory)
  assert.equal(groupConv.history.length, beforeGroupHistory)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(wakes[0], { key: groupConv.key, id: entries[0].id })
  await core.stop()
})

test('group AI can hand off to a member private AI and reply by handoff id', async () => {
  const { core, ctx, alice, privA, privB } = await setup()
  const handoff = ctx.toolsMap.get('ouk_handoff')
  const execA = { agent: { session: { id: 'sess-a' } } }
  const execB = { agent: { session: { id: 'sess-b' } } }
  const first = await handoff.execute({ to: '周末群', message: '告诉群里我晚点到' }, execA)
  assert.equal(first.ok, true)
  const groupConv = core.conversation('loopback', 'g1')
  const original = pendingAiHandoffs(groupConv)[0]
  const newerA = core.ensureConversation({ adapterId: 'loopback', chatId: 'p-a-new', name: 'Alice', personId: alice.personId })
  newerA.lastIncomingAt = Date.now() + 5000
  core.setConversationSession(newerA.key, 'sess-a-new')
  const execG = { agent: { session: { id: 'sess-g' } } }
  const reply = await handoff.execute({ replyTo: original.id, message: '收到，我去群里说' }, execG)
  assert.equal(reply.ok, true)
  const back = pendingAiHandoffs(privA).find((entry) => entry.replyTo === original.id)
  assert.ok(back)
  assert.equal(back.fromConversationKey, groupConv.key)
  assert.equal(back.depth, 1)
  assert.equal(back.message, '收到，我去群里说')
  assert.equal(pendingAiHandoffs(newerA).length, 0)
  const unrelated = await handoff.execute({ replyTo: original.id, message: '冒充回复' }, execB)
  assert.equal(unrelated.ok, false)
  await core.stop()
})

test('wakeHandoff wakes exactly the target conversation with the handoff prompt', async () => {
  const { core, ctx, privB, bob } = await setup()
  const handoff = ctx.toolsMap.get('ouk_handoff')
  const execG = { agent: { session: { id: 'sess-g' } } }
  const sent = await handoff.execute({ to: 'Bob', message: '提醒带伞', wake: false }, execG)
  assert.equal(sent.ok, true)
  const entry = pendingAiHandoffs(privB)[0]
  const newer = core.ensureConversation({ adapterId: 'loopback', chatId: 'p-b-new', name: 'Bob', personId: bob.personId })
  newer.lastIncomingAt = Date.now() + 1000
  core.setConversationSession(newer.key, 'sess-b-new')

  const prompts = []
  const conversations = []
  const brain = createBrain(core, {
    ask: async ({ prompt, conversation }) => {
      prompts.push(prompt)
      conversations.push(conversation.key)
      return '[不回]'
    },
  })
  const engine = new Engine(core, { brain, gapMs: 0, logger: quiet.logger })
  core.engine = engine
  await engine.wakeHandoff(privB.key, entry.id)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /\[AI handoff\]/)
  assert.match(prompts[0], /提醒带伞/)
  assert.deepEqual(conversations, [privB.key])
  assert.equal(pendingAiHandoffs(privB).length, 0)
  await engine.wakeHandoff(privB.key, entry.id)
  assert.equal(prompts.length, 1)
  await core.stop()
})

test('the target AI sees pending handoffs and marks them delivered after a turn', async () => {
  const { core, ctx, group, groupConv, privB, bob } = await setup()
  const handoff = ctx.toolsMap.get('ouk_handoff')
  const execG = { agent: { session: { id: 'sess-g' } } }
  const sent = await handoff.execute({ to: 'Bob', message: '提醒 Bob 明天带伞', wake: false }, execG)
  assert.equal(sent.ok, true)
  assert.equal(pendingAiHandoffs(privB).length, 1)

  const seen = []
  const brain = createBrain(core, { ask: async ({ prompt }) => { seen.push(prompt); return '[不回]' } })
  await brain({ message: { text: '在吗' } }, { conversation: privB, person: bob })
  assert.match(seen[0], /\[AI handoffs waiting\]/)
  assert.match(seen[0], /提醒 Bob 明天带伞/)
  assert.match(seen[0], /internal messages from another Ouk AI/)
  assert.equal(pendingAiHandoffs(privB).length, 0)
  assert.ok(privB.aiHandoffs.at(-1).deliveredAt > 0)

  const seenGroup = []
  const groupBrain = createBrain(core, { ask: async ({ prompt }) => { seenGroup.push(prompt); return '[不回]' } })
  await handoff.execute({ to: '周末群', message: '群里有人问起我' }, { agent: { session: { id: 'sess-a' } } })
  await groupBrain({ message: { text: '' } }, { conversation: groupConv, person: group, wakeKind: 'handoff' })
  assert.match(seenGroup[0], /\[AI handoff\]/)
  assert.match(seenGroup[0], /群里有人问起我/)
  assert.equal(pendingAiHandoffs(groupConv).length, 0)
  await core.stop()
})
