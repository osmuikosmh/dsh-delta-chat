import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { Engine } = await import('../lib/engine.js')
const { createBrain } = await import('../lib/brain.js')
const { FreeTimeClock } = await import('../lib/free-time.js')
const { loopbackAdapter, drain } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

async function setup() {
  const home = tempDir('ouk-free-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小明' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '小明', personId: person.personId })
  conversation.history.push({ role: 'friend', text: '早', seq: 1, ts: Math.floor(Date.now() / 1000) })
  return { core, adapter, person, conversation }
}

test('free time clock initializes a chat clock and asks only when due', async () => {
  const clock = { t: 10_000_000 }
  const { core, conversation } = await setup()
  const free = new FreeTimeClock(core, { now: () => clock.t, logger: quiet.logger })
  const asks = []
  free.start({
    handler: (target, idleMinutes) => {
      asks.push({ key: target.key, idleMinutes })
    },
    intervalMs: 3600_000,
  })
  assert.equal(await free.tick(), 0)
  assert.equal(conversation.wakeAt, clock.t + 20 * 60_000)
  assert.equal(asks.length, 0)
  clock.t = conversation.wakeAt + 1
  conversation.lastIncomingAt = clock.t - 60 * 60_000
  conversation.lastReplyAt = conversation.lastIncomingAt
  assert.equal(await free.tick(), 1)
  assert.deepEqual(asks.map((item) => item.key), [conversation.key])
  assert.equal(Math.round(asks[0].idleMinutes), 60)
  assert.ok(conversation.wakeAt >= clock.t + 20 * 60_000 - 1)
  assert.equal(conversation.lastProactiveAskAt, clock.t)
  free.stop()
  await core.stop()
})

test('free time clock defers after a recent exchange and while the chat is busy', async () => {
  const clock = { t: 20_000_000 }
  const { core, conversation } = await setup()
  const free = new FreeTimeClock(core, { now: () => clock.t, logger: quiet.logger })
  const asks = []
  let busy = false
  free.start({
    handler: (target) => { asks.push(target.key) },
    isBusy: () => busy,
    intervalMs: 3600_000,
  })
  conversation.wakeAt = clock.t - 1
  conversation.lastIncomingAt = clock.t - 60_000
  conversation.lastReplyAt = 0
  assert.equal(await free.tick(), 0)
  assert.equal(asks.length, 0)
  assert.ok(conversation.wakeAt > clock.t)
  conversation.wakeAt = clock.t - 1
  conversation.lastIncomingAt = clock.t - 2 * 60 * 60_000
  busy = true
  assert.equal(await free.tick(), 0)
  assert.equal(asks.length, 0)
  assert.ok(conversation.wakeAt <= clock.t)
  busy = false
  assert.equal(await free.tick(), 1)
  assert.equal(asks.length, 1)
  free.stop()
  await core.stop()
})

test('free time clock schedules the latest chat per person, including groups', async () => {
  const clock = { t: 30_000_000 }
  const { core, person, conversation } = await setup()
  conversation.lastIncomingAt = 100
  const newer = core.ensureConversation({ adapterId: 'loopback', chatId: 'c2', name: '小明', personId: person.personId })
  newer.lastIncomingAt = 200
  newer.history.push({ role: 'friend', text: '新消息', seq: 1 })
  const group = core.ensureConversation({ adapterId: 'loopback', chatId: 'g1', name: '周末群', isGroup: true })
  group.history.push({ role: 'friend', text: '群里', seq: 1 })
  const asks = []
  const free = new FreeTimeClock(core, { now: () => clock.t, logger: quiet.logger })
  free.start({ handler: (target) => { asks.push(target.key) }, intervalMs: 3600_000 })
  assert.equal(await free.tick(), 0)
  assert.equal(conversation.wakeAt, undefined)
  assert.equal(newer.wakeAt, clock.t + 20 * 60_000)
  assert.equal(group.wakeAt, clock.t + 20 * 60_000)
  assert.ok(!asks.includes(conversation.key))
  free.stop()
  await core.stop()
})

test('group free time wake uses the group free prompt with members and reaches out', async () => {
  const clock = { t: 50_000_000 }
  const home = tempDir('ouk-free-group-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const adapter = loopbackAdapter({ capabilities: { groups: true } })
  await core.attachAdapter(adapter)
  const event = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'g2', name: '周末群', isGroup: true, members: [{ id: 'u-a', address: 'a@x', name: '小明' }] },
    sender: { id: 'u-a', address: 'a@x', name: '小明' },
    message: { id: 'g1', text: '周末去爬山吗', at: Date.now(), addressed: false },
  })
  const conversation = core.conversation('loopback', 'g2')
  conversation.history.push({ role: 'friend', name: '小明', personId: event.personId, text: '周末去爬山吗', seq: 1, ts: Math.floor(Date.now() / 1000) })
  conversation.historySeq = 1
  const prompts = []
  const engine = new Engine(core, {
    brain: createBrain(core, {
      ask: async ({ prompt }) => {
        prompts.push(prompt)
        return '大家好'
      },
    }),
    logger: quiet.logger,
    gapMs: 0,
  })
  const free = new FreeTimeClock(core, { now: () => clock.t, logger: quiet.logger })
  free.start({
    handler: (target, idleMinutes) => engine.wake({ conversationKey: target.key, free: true, idleMinutes }),
    isBusy: (key) => engine.isBusy(key),
    intervalMs: 3600_000,
  })
  assert.equal(await free.tick(), 0)
  assert.equal(conversation.wakeAt, clock.t + 20 * 60_000)
  clock.t = conversation.wakeAt + 1
  conversation.lastIncomingAt = clock.t - 2 * 60 * 60_000
  conversation.lastReplyAt = conversation.lastIncomingAt
  assert.equal(await free.tick(), 1)
  await drain(engine, conversation.key)
  assert.equal(conversation.lastProactiveAskAt, clock.t)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /\[Your own time\]/)
  assert.match(prompts[0], /Last exchange in the group "周末群"/)
  assert.match(prompts[0], /\[Group chat\].*周末群/)
  assert.match(prompts[0], /小明/)
  assert.doesNotMatch(prompts[0], /\[Just received\]/)
  assert.equal(adapter.sent.at(-1).text, '大家好')
  free.stop()
  await engine.stop()
  await core.stop()
})

test('free time wake uses the free prompt and goes through the normal outbound path', async () => {
  const clock = { t: 40_000_000 }
  const { core, adapter, conversation } = await setup()
  const seen = []
  const engine = new Engine(core, {
    brain: async (_message, options) => {
      seen.push(options)
      return '主动打个招呼'
    },
    logger: quiet.logger,
    gapMs: 0,
  })
  const free = new FreeTimeClock(core, { now: () => clock.t, logger: quiet.logger })
  free.start({
    handler: (target, idleMinutes) => engine.wake({ conversationKey: target.key, free: true, idleMinutes }),
    isBusy: (key) => engine.isBusy(key),
    intervalMs: 3600_000,
  })
  assert.equal(await free.tick(), 0)
  clock.t = conversation.wakeAt + 1
  conversation.lastIncomingAt = clock.t - 2 * 60 * 60_000
  conversation.lastReplyAt = conversation.lastIncomingAt
  assert.equal(await free.tick(), 1)
  await drain(engine, conversation.key)
  assert.equal(adapter.sent.at(-1).text, '主动打个招呼')
  assert.equal(seen.at(-1).wakeKind, 'free')
  assert.equal(Math.round(seen.at(-1).idleMinutes), 120)
  assert.equal(typeof seen.at(-1).onChunk, 'function')
  assert.ok(conversation.lastProactiveAt > 0)
  free.stop()
  await core.stop()
})

test('brain free mode uses freeTimePrompt rather than the just-received prompt', async () => {
  const { core, conversation, person } = await setup()
  const prompts = []
  const brain = createBrain(core, {
    ask: async ({ prompt }) => {
      prompts.push(prompt)
      return '我在想事情'
    },
  })
  await brain({ message: { text: '' } }, {
    conversation,
    person: core.person(person.personId),
    wakeKind: 'free',
    idleMinutes: 150,
  })
  assert.match(prompts[0], /\[Your own time\]/)
  assert.match(prompts[0], /Last exchange with 小明: 3 hours ago/)
  assert.doesNotMatch(prompts[0], /\[Just received\]/)
  assert.match(prompts[0], /ouk_end_turn is optional/)
  assert.doesNotMatch(prompts[0], /Then, in this order: ouk_wakeup/)
  assert.match(prompts[0], /if you still want to keep browsing or working, do not call it yet/)
  await core.stop()
})
