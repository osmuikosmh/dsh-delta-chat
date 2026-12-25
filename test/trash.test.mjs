import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { registerCoreApi } = await import('../lib/api.js')
const { memoryItems } = await import('../lib/memory-ops.js')
const { listTrash, restoreTrashEntry } = await import('../lib/trash.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')
const { ScheduleBook } = await import('../lib/schedule.js')
const { runCommand } = await import('../lib/commands.js')

function fakeWebServer() {
  const routes = new Map()
  return {
    register(def) {
      routes.set(def.path, def.handler)
      return () => routes.delete(def.path)
    },
    handler: (p) => routes.get(p),
  }
}

function request(handler, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {}
    const req = {
      method,
      url: '/dsh-ouk/api',
      headers: { 'sec-fetch-site': 'same-origin' },
      on(event, cb) { listeners[event] = cb; return req },
      destroy() {},
    }
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(text) { resolve({ code: this.statusCode, body: JSON.parse(text) }) },
    }
    const run = async () => {
      const pending = handler(req, res)
      if (body !== null) {
        setTimeout(() => {
          listeners.data?.(Buffer.from(JSON.stringify(body)))
          listeners.end?.()
        }, 0)
      }
      await pending.catch(reject)
    }
    run()
  })
}

async function setup() {
  const home = tempDir('ouk-trash-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const calls = []
  const adapter = loopbackAdapter()
  adapter.deleteUser = async (payload) => {
    calls.push(payload)
    return { deleted: 1, missing: 0 }
  }
  await core.attachAdapter(adapter)
  return { core, calls, adapter, home }
}

test('merged users can be split apart while keeping memories and files', async () => {
  const { core } = await setup()
  const a = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小A' })
  const b = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小B' })
  const c = core.resolvePerson({ adapterId: 'loopback', address: 'c@x', name: '小C' })
  const convA = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: 'A' })
  const convB = core.ensureConversation({ adapterId: 'loopback', chatId: 'c2', name: 'B' })
  const convC = core.ensureConversation({ adapterId: 'loopback', chatId: 'c3', name: 'C' })
  convA.personId = a.personId
  convB.personId = b.personId
  convC.personId = c.personId
  const pa = core.person(a.personId)
  const pb = core.person(b.personId)
  pa.memory = 'A 的记忆'
  pb.memory = 'B 的记忆'
  pa.longMemory = 'A 的长期'
  pb.longMemory = 'B 的长期'
  pa.tags = ['A']
  pb.tags = ['B']
  for (const [person, letter] of [[pa, 'a'], [pb, 'b'], [core.person(c.personId), 'c']]) {
    await core.ensurePersonDir(person.id)
    fs.mkdirSync(path.join(core.personDir(person.id), 'workspace'), { recursive: true })
    fs.writeFileSync(path.join(core.personDir(person.id), 'workspace', `${letter}.txt`), letter)
  }
  await core.mergePeople({ fromId: b.personId, toId: a.personId })
  await core.mergePeople({ fromId: c.personId, toId: a.personId })
  assert.deepEqual(core.person(a.personId).mergedUsers.map((item) => item.id), [b.personId, c.personId])
  const result = await core.splitPeople({ personId: a.personId, fromIds: [b.personId, c.personId] })
  assert.equal(result.separated.length, 2)
  const main = core.person(a.personId)
  const backB = core.person(b.personId)
  const backC = core.person(c.personId)
  assert.ok(main)
  assert.deepEqual(main.identities, [{ adapterId: 'loopback', address: 'a@x' }])
  assert.deepEqual(backB.identities, [{ adapterId: 'loopback', address: 'b@x' }])
  assert.deepEqual(backC.identities, [{ adapterId: 'loopback', address: 'c@x' }])
  assert.equal(main.mergedUsers.length, 0)
  assert.equal(convA.personId, a.personId)
  assert.equal(convB.personId, b.personId)
  assert.equal(convC.personId, c.personId)
  assert.match(backB.memory, /A 的记忆/)
  assert.match(backB.memory, /B 的记忆/)
  assert.deepEqual(backB.tags, ['A', 'B'])
  const wsB = path.join(core.personDir(b.personId), 'workspace')
  assert.equal(fs.readFileSync(path.join(wsB, 'b.txt'), 'utf8'), 'b')
  assert.ok(fs.readdirSync(wsB).some((name) => name.startsWith('a')), 'files from the merged workspace are copied to the separated user')
  assert.deepEqual(listTrash(core), [])
  await core.stop()
})

test('legacy merges split by keeping the absorbed identities in merge order', async () => {
  const { core } = await setup()
  const a = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小A' })
  const b = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小B' })
  const c = core.resolvePerson({ adapterId: 'loopback', address: 'c@x', name: '小C' })
  await core.mergePeople({ fromId: b.personId, toId: a.personId })
  await core.mergePeople({ fromId: c.personId, toId: a.personId })
  delete core.person(a.personId).mergedProfiles
  await core.splitPeople({ personId: a.personId, fromIds: [b.personId] })
  assert.deepEqual(core.person(b.personId).identities, [{ adapterId: 'loopback', address: 'b@x' }])
  assert.deepEqual(core.person(a.personId).identities.map((item) => item.address), ['a@x', 'c@x'])
  await core.splitPeople({ personId: a.personId, fromIds: [c.personId] })
  assert.deepEqual(core.person(c.personId).identities, [{ adapterId: 'loopback', address: 'c@x' }])
  assert.deepEqual(core.person(a.personId).identities.map((item) => item.address), ['a@x'])
  await core.stop()
})

test('deleting a merged group requires choosing one user or the whole group', async () => {
  const { core, calls } = await setup()
  const a = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小A' })
  const b = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小B' })
  const convB = core.ensureConversation({ adapterId: 'loopback', chatId: 'c2', name: 'B' })
  convB.personId = b.personId
  await core.mergePeople({ fromId: b.personId, toId: a.personId })
  await assert.rejects(
    () => core.deletePerson({ personId: a.personId, scope: 'all', confirm: true }),
    /合并用户组/,
  )
  const removed = await core.deletePerson({ personId: a.personId, scope: 'all', confirm: true, memberId: b.personId })
  assert.equal(removed.trashId !== null, true)
  assert.ok(core.person(a.personId))
  assert.equal(core.person(b.personId), null)
  assert.deepEqual(core.person(a.personId).identities, [{ adapterId: 'loopback', address: 'a@x' }])
  assert.equal(calls.at(-1).identities[0].address, 'b@x')
  const removedEntry = listTrash(core).find((entry) => entry.kind === 'person')
  assert.ok(removedEntry)
  await restoreTrashEntry(core, removedEntry.id)
  assert.ok(core.person(b.personId))
  assert.deepEqual(core.person(b.personId).identities, [{ adapterId: 'loopback', address: 'b@x' }])
  assert.ok(core.state.conversations[convB.key].personId === b.personId)

  await core.mergePeople({ fromId: b.personId, toId: a.personId })
  const groupResult = await core.deletePerson({ personId: a.personId, scope: 'all', confirm: true, mergeScope: 'group' })
  assert.equal(groupResult.kernel.deleted, true)
  assert.equal(core.person(a.personId), null)
  assert.equal(core.person(b.personId), null)
  const groupEntry = listTrash(core).find((entry) => entry.id === groupResult.trashId)
  assert.ok(groupEntry)
  await restoreTrashEntry(core, groupEntry.id)
  assert.ok(core.person(a.personId))
  assert.ok(core.person(a.personId).mergedUsers.some((item) => item.id === b.personId))
  await core.stop()
})

test('deleting the primary user of a merged group separates the others first', async () => {
  const { core } = await setup()
  const a = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小A' })
  const b = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小B' })
  await core.mergePeople({ fromId: b.personId, toId: a.personId })
  const result = await core.deletePerson({ personId: a.personId, scope: 'all', confirm: true, memberId: a.personId })
  assert.equal(result.kernel.deleted, true)
  assert.equal(core.person(a.personId), null)
  assert.ok(core.person(b.personId))
  assert.deepEqual(core.person(b.personId).identities, [{ adapterId: 'loopback', address: 'b@x' }])
  assert.equal(core.person(b.personId).mergedUsers.length, 0)
  const entry = listTrash(core).find((item) => item.id === result.trashId)
  assert.ok(entry)
  await restoreTrashEntry(core, entry.id)
  assert.ok(core.person(a.personId))
  assert.ok(core.person(b.personId))
  await core.stop()
})

test('/delete can pick a merged user or the whole merged group', async () => {
  const { core, adapter } = await setup()
  const owner = core.resolvePerson({ adapterId: 'loopback', address: 'owner@x', name: '主人' })
  await core.setOwner(owner.personId)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '主人', personId: owner.personId })
  const a = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小A' })
  const b = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小B' })
  await core.mergePeople({ fromId: b.personId, toId: a.personId })

  await runCommand(core, { conversation, person: core.person(owner.personId), text: '/delete 小A' })
  assert.match(adapter.sent.at(-1).text, /删除整个合并用户组/)
  assert.match(adapter.sent.at(-1).text, /delete group confirm/)

  await runCommand(core, { conversation, person: core.person(owner.personId), text: `/delete confirm ${b.personId}` })
  assert.equal(core.person(b.personId), null)
  assert.ok(core.person(a.personId))

  const b2 = core.resolvePerson({ adapterId: 'loopback', address: 'b2@x', name: '小B2' })
  await core.mergePeople({ fromId: b2.personId, toId: a.personId })
  await runCommand(core, { conversation, person: core.person(owner.personId), text: `/delete group confirm ${a.personId}` })
  assert.equal(core.person(a.personId), null)
  assert.ok(listTrash(core).some((entry) => entry.kind === 'person' && entry.label.includes('小B2')))
  await core.stop()
})

test('the settings API can split a merged user', async () => {
  const { core } = await setup()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const a = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小A' })
  const b = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小B' })
  await core.mergePeople({ fromId: b.personId, toId: a.personId })
  const response = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'splitPeople', personId: a.personId, fromIds: [b.personId] },
  })
  assert.equal(response.body.ok, true)
  assert.equal(response.body.separated[0].id, b.personId)
  assert.ok(core.person(b.personId))
  assert.equal(core.person(a.personId).mergedUsers.length, 0)
  await core.stop()
})

test('expired trash entries are removed automatically', async () => {
  const { core } = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'old@x', name: '旧用户' })
  await core.deletePerson({ personId: person.personId, scope: 'all', confirm: true })
  const entry = core.state.trash[0]
  assert.ok(entry)
  const folder = path.join(core.root, 'trash', entry.id)
  assert.ok(fs.existsSync(folder))
  entry.deletedAt = Date.now() - 8 * 24 * 60 * 60 * 1000
  const removed = await core.purgeTrash()
  assert.equal(removed, 1)
  assert.equal(core.state.trash.length, 0)
  assert.equal(fs.existsSync(folder), false)
  await core.stop()
})

test('the settings API moves memory, history, schedules and users through trash', async () => {
  const { core } = await setup()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const post = (body) => request(web.handler('/dsh-ouk/api'), { method: 'POST', body })
  const get = async () => (await request(web.handler('/dsh-ouk/api'))).body
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'p@x', name: '阿P' })
  core.person(person.personId).memories = { version: 2, items: [{ id: 'm1', text: '记住这条' }] }
  core.person(person.personId).memoryVersion = 1
  core.person(person.personId).tags = ['朋友']
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '阿P' })
  conversation.personId = person.personId
  conversation.history = [{ seq: 1, role: 'me', text: '原文一条' }]
  conversation.historySeq = 1
  core.schedules = new ScheduleBook(core)
  core.state.schedules.push({
    id: 's1', conversationKey: conversation.key, adapterId: 'loopback', chatId: 'c1',
    text: '提醒一下', note: '', at: Date.now() + 60000, everySeconds: null, createdAt: Date.now(),
  })
  await core.save()

  const savedConfig = await post({ action: 'saveConfig', values: { trashRetentionDays: 3 } })
  assert.equal(savedConfig.body.ok, true)
  assert.equal(savedConfig.body.state.config.trashRetentionDays, 3)
  assert.equal(savedConfig.body.state.settings.find((field) => field.key === 'trashRetentionDays').category, 'basic')

  const memoryDelete = await post({ action: 'deleteMemoryItem', personId: person.personId, id: 'm1' })
  assert.equal(memoryDelete.body.ok, true)
  assert.equal(memoryItems(core.person(person.personId)).length, 0)
  let trash = (await get()).trash
  assert.equal(trash.length, 1)
  assert.equal(trash[0].kind, 'memoryItem')
  let restored = await post({ action: 'restoreTrash', id: trash[0].id })
  assert.equal(restored.body.ok, true)
  assert.equal(memoryItems(core.person(person.personId))[0].id, 'm1')

  const historyDelete = await post({ action: 'deleteHistoryEntry', personId: person.personId, conversationKey: conversation.key, seq: 1 })
  assert.equal(historyDelete.body.ok, true)
  assert.equal(core.state.conversations[conversation.key].history.length, 0)
  trash = (await get()).trash
  await post({ action: 'restoreTrash', id: trash.find((entry) => entry.kind === 'historyEntry').id })
  assert.equal(core.state.conversations[conversation.key].history.length, 1)

  const scheduleDelete = await post({ action: 'cancelSchedule', id: 's1' })
  assert.equal(scheduleDelete.body.ok, true)
  assert.equal(core.state.schedules.length, 0)
  trash = scheduleDelete.body.state.trash
  await post({ action: 'restoreTrash', id: trash.find((entry) => entry.kind === 'schedule').id })
  assert.equal(core.state.schedules.length, 1)

  const personDelete = await post({ action: 'deletePerson', personId: person.personId, scope: 'all', confirm: true })
  assert.equal(personDelete.body.ok, true)
  assert.equal(core.person(person.personId), null)
  trash = personDelete.body.state.trash
  const personTrash = trash.find((entry) => entry.kind === 'person')
  assert.ok(personTrash)
  restored = await post({ action: 'restoreTrash', id: personTrash.id })
  assert.equal(restored.body.ok, true)
  assert.ok(core.person(person.personId))
  assert.deepEqual(core.person(person.personId).tags, ['朋友'])
  const again = await post({ action: 'deletePerson', personId: person.personId, scope: 'all', confirm: true })
  const purgeId = again.body.state.trash.find((entry) => entry.kind === 'person').id
  const purged = await post({ action: 'purgeTrash', id: purgeId })
  assert.equal(purged.body.ok, true)
  assert.equal(purged.body.state.trash.some((entry) => entry.id === purgeId), false)
  await core.stop()
})
