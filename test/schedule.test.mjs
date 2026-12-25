import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { ScheduleBook } = await import('../lib/schedule.js')
const { Engine } = await import('../lib/engine.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

async function setup({ now } = {}) {
  const home = tempDir('ouk-sched-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const book = new ScheduleBook(core, now ? { now } : {})
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 's1', name: '小明' })
  core.setConversationSession(conversation.key, 'sess-1')
  const tools = new Map()
  const ctx = { tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } } }
  registerCoreTools(ctx, core, { book, config: { wakeEveryMinutes: 20, wakeMinMinutes: 1 } })
  return { core, adapter, book, conversation, tools, exec: { agent: { session: { id: 'sess-1' } } } }
}

test('schedule add/list/cancel round-trips through state', async () => {
  const { core, book, conversation, tools, exec } = await setup()
  const add = tools.get('ouk_schedule')
  const made = await add.execute({ text: '提醒他喝水', afterSeconds: 60 }, exec)
  assert.equal(made.ok, true)
  const list = book.list(conversation.key)
  assert.equal(list.length, 1)
  assert.equal(list[0].text, '提醒他喝水')
  const shown = await tools.get('ouk_schedules').execute({}, exec)
  assert.match(shown.text, /提醒他喝水/)
  const cancelled = await tools.get('ouk_schedule_cancel').execute({ id: list[0].id.slice(0, 8) })
  assert.equal(cancelled.ok, true)
  assert.equal(book.list(conversation.key).length, 0)
  await core.stop()
})

test('a due schedule wakes the brain and its reply goes out', async () => {
  const clock = { t: 1_000_000 }
  const { core, adapter, book, conversation } = await setup({ now: () => clock.t })
  const seen = []
  const engine = new Engine(core, { brain: async (msg) => { seen.push(msg.message.text); return '该喝水了' }, gapMs: 0, logger: quiet.logger })
  book.start({ handler: (entry) => engine.wake(entry), intervalMs: 3600_000 })
  const entry = book.add({ conversationKey: conversation.key, adapterId: 'loopback', chatId: 's1', text: '喝水', afterSeconds: 30 })
  clock.t += 31_000
  assert.equal(await book.tick(), 1)
  assert.equal(adapter.sent.at(-1).text, '该喝水了')
  assert.match(seen.at(-1), /自定日程/)
  assert.equal(book.list(conversation.key).length, 0)
  book.stop()
  await core.stop()
})

test('a schedule wake sends mid-turn text when the final reply is silent', async () => {
  const clock = { t: 1_000_000 }
  const { core, adapter, book, conversation } = await setup({ now: () => clock.t })
  const audited = []
  const audit = core.audit.bind(core)
  core.audit = (event, data) => { audited.push(event); return audit(event, data) }
  const engine = new Engine(core, {
    brain: async (_message, { onChunk }) => {
      await onChunk('今晚的日程到点了，先提醒一句')
      return ''
    },
    gapMs: 0,
    logger: quiet.logger,
  })
  book.start({ handler: (entry) => engine.wake(entry), intervalMs: 3600_000 })
  book.add({ conversationKey: conversation.key, adapterId: 'loopback', chatId: 's1', text: '提醒', afterSeconds: 30 })
  clock.t += 31_000
  assert.equal(await book.tick(), 1)
  assert.equal(adapter.sent.at(-1).text, '今晚的日程到点了，先提醒一句')
  assert.ok(audited.includes('wake.streamed'))
  assert.ok(!audited.includes('wake.quiet'))
  book.stop()
  await core.stop()
})

test('proactive wakes use the adapter the user last used', async () => {
  const clock = { t: 1_000_000 }
  const { core, adapter, book, conversation } = await setup({ now: () => clock.t })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小明' })
  conversation.personId = person.personId
  conversation.lastIncomingAt = 100
  const qq = loopbackAdapter({ id: 'dsh-im', displayName: 'QQ' })
  await core.setAdapterEnabled('dsh-im', true)
  await core.attachAdapter(qq)
  const qqConversation = core.ensureConversation({ adapterId: 'dsh-im', chatId: 'qq:1', name: '小明', personId: person.personId })
  qqConversation.lastIncomingAt = 200
  const targets = []
  const engine = new Engine(core, {
    brain: async (_message, { conversation: target }) => {
      targets.push(target.key)
      return '该喝水了'
    },
    gapMs: 0,
    logger: quiet.logger,
  })
  book.start({ handler: (entry) => engine.wake(entry), intervalMs: 3600_000 })
  book.add({ conversationKey: conversation.key, adapterId: 'loopback', chatId: 's1', text: '喝水', afterSeconds: 30 })
  clock.t += 31_000
  assert.equal(await book.tick(), 1)
  assert.deepEqual(targets, [qqConversation.key])
  assert.equal(qq.sent.at(-1).text, '该喝水了')
  assert.equal(adapter.sent.length, 0)
  book.stop()
  await core.stop()
})

test('repeating schedules reschedule themselves', async () => {
  const clock = { t: 2_000_000 }
  const { core, book, conversation } = await setup({ now: () => clock.t })
  book.start({ handler: async () => {}, intervalMs: 3600_000 })
  const entry = book.add({ conversationKey: conversation.key, text: '每天问早', afterSeconds: 10, everySeconds: 60 })
  clock.t += 11_000
  await book.tick()
  const still = book.list(conversation.key)[0]
  assert.equal(still.id, entry.id)
  assert.equal(still.at, clock.t + 60_000)
  book.stop()
  await core.stop()
})

test('wakeup tool sets the next free moment from chosen minutes and remembers the rhythm', async () => {
  const { core, conversation, tools, exec } = await setup()
  const wake = tools.get('ouk_wakeup')
  const before = Date.now()
  const seven = await wake.execute({ minutes: 7 }, exec)
  assert.equal(seven.ok, true)
  assert.equal(conversation.wakeEveryMinutes, 7)
  assert.ok(conversation.wakeAt >= before + 6 * 60_000)
  assert.ok(conversation.wakeAt <= Date.now() + 7 * 60_000)
  await wake.execute({ minutes: 95 }, exec)
  assert.equal(conversation.wakeEveryMinutes, 95)
  const invalid = await wake.execute({ direction: 'sooner' }, exec)
  assert.equal(invalid.ok, false)
  await wake.execute({ minutes: 0.2 }, exec)
  assert.equal(conversation.wakeEveryMinutes, 1)
  await core.saveSettings({ wakeEveryMinutes: 40, wakeMinMinutes: 2 })
  await wake.execute({ minutes: 1 }, exec)
  assert.equal(conversation.wakeEveryMinutes, 2, 'clamps to the live minimum')
  await core.stop()
})

test('ouk_session_search is owner-only', async () => {
  const { core, tools, exec, conversation } = await setup()
  conversation.history.push({ role: 'friend', text: 'OA日志第42行', seq: 1 })
  const search = tools.get('ouk_session_search')
  assert.equal((await search.execute({ query: 'OA日志' }, exec)).ok, false)
  const owner = core.bindOwner({ adapterId: 'loopback', address: 'boss@x', name: '主人' })
  conversation.personId = owner.id
  const hit = await search.execute({ query: 'OA日志' }, exec)
  assert.equal(hit.ok, true)
  assert.match(hit.text, /42/)
  await core.stop()
})
